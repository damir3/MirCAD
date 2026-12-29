use solidcore::kernel::{Kernel, UpstreamFixes};
use solidcore_ops::Body;
use solidcore_ops::prism::extrude_planar_regions;
use solidcore_record::{Plane, Region2};
use solidcore_step::write::product::{Header, solidcore_bodies};
use solidcore_tess::{Mesh, MeshTolerance, plan};
use std::fmt::Display;
use std::sync::Once;

use crate::timeline::BodyKind;

pub(crate) fn enable_kernel_fixes() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        let _ = solidcore_ops::session::set_fixes(UpstreamFixes::NAMES.iter().copied());
    });
}

pub(crate) fn new_kernel() -> Kernel {
    enable_kernel_fixes();
    let mut kernel = Kernel::default();
    kernel.fixes = UpstreamFixes::all();
    kernel
}

pub struct Solid {
    pub(crate) body: Body,
}

impl Solid {
    pub fn extrude(region: Region2, depth: f64) -> Result<Self, String> {
        enable_kernel_fixes();
        if !depth.is_finite() || depth <= 0.0 {
            return Err("Depth must be positive".into());
        }
        let body = extrude_planar_regions(&Plane::XY, &[region], 0.0, depth)
            .map_err(at("Extrude sketch"))?;
        Ok(Self { body })
    }

    pub fn volume(&self) -> Result<f64, String> {
        self.body.volume(1e-8).map_err(at("Measure volume"))
    }

    pub fn mesh(&self) -> Result<Mesh, String> {
        mesh_body(&self.body)
    }

    pub fn step(&self) -> Result<String, String> {
        write_step(&[("MirCAD part", &self.body)], "MirCAD part")
    }
}

pub(crate) fn mesh_body(body: &Body) -> Result<Mesh, String> {
    mesh_within(body, &MeshTolerance::display_of(body_size(body)?))
}

pub(crate) fn mesh_within(body: &Body, tolerance: &MeshTolerance) -> Result<Mesh, String> {
    let (record, _) = body.to_record().map_err(at("Read B-rep"))?;
    let size = body_size(body)?;
    let (tessellation, stats) = plan(&record, tolerance, size).map_err(at("Plan tessellation"))?;
    let (mesh, refused) = tessellation.evaluate();
    if !stats.unmeshed.is_empty() || !refused.is_empty() {
        return Err(format!(
            "Incomplete tessellation: {:?}, {refused:?}",
            stats.unmeshed
        ));
    }
    if mesh.triangles.is_empty()
        || mesh.triangles.len() != mesh.tri_face.len()
        || mesh.positions.len() != mesh.normals.len()
        || mesh
            .triangles
            .iter()
            .flatten()
            .any(|&i| i as usize >= mesh.positions.len())
        || mesh
            .tri_face
            .iter()
            .any(|&i| i as usize >= record.faces.len())
    {
        return Err("Inconsistent tessellation buffers".into());
    }
    Ok(mesh)
}

/// Whether a body is a surface: faces that enclose no material.
pub(crate) fn is_surface(body: &Body) -> Result<bool, String> {
    let (record, _) = body.to_record().map_err(at("Read B-rep"))?;
    Ok(BodyKind::of(&record) == BodyKind::Surface)
}

pub(crate) fn body_size(body: &Body) -> Result<f64, String> {
    let ([x0, y0, z0], [x1, y1, z1]) = body.bounds().map_err(at("Measure bounds"))?;
    Ok((x1 - x0).hypot(y1 - y0).hypot(z1 - z0))
}

pub(crate) fn write_step(bodies: &[(&str, &Body)], name: &str) -> Result<String, String> {
    let header = Header {
        // The product's id in the file.
        part_number: name.into(),
        file_name: format!("{name}.step"),
        originating_system: "MirCAD".into(),
        ..Header::default()
    };
    solidcore_bodies(bodies, &header).map_err(at("Write STEP"))
}

pub(crate) fn at<E: Display>(operation: &str) -> impl FnOnce(E) -> String + '_ {
    move |error| format!("{operation}: {error}")
}

#[cfg(test)]
mod tests {
    use super::Solid;

    #[test]
    fn extrudes_the_browser_profile_with_an_exact_hole() {
        let profile = r#"{
            "outer":{"segs":[
                {"type":"line","a":[0,0],"b":[60,0]},
                {"type":"line","a":[60,0],"b":[60,40]},
                {"type":"line","a":[60,40],"b":[0,40]},
                {"type":"line","a":[0,40],"b":[0,0]}
            ]},
            "holes":[{"segs":[
                {"type":"arc","center":[18,20],"radius":8,"start":0,"sweep":-3.141592653589793},
                {"type":"arc","center":[18,20],"radius":8,"start":-3.141592653589793,"sweep":-3.141592653589793}
            ]}]
        }"#;

        let region = serde_json::from_str(profile).unwrap();
        let solid = Solid::extrude(region, 12.0).unwrap();
        let expected = (2400.0 - 64.0 * std::f64::consts::PI) * 12.0;
        assert!((solid.volume().unwrap() - expected).abs() < 1e-3);
        assert!(!solid.mesh().unwrap().triangles.is_empty());
    }
}
