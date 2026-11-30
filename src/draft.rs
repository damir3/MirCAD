use serde::{Deserialize, Serialize};
use solidcore::Kernel;
use solidcore::surface::face_surface::analytic_label;
use solidcore_ops::history::{History, Made, recorded};
use solidcore_ops::offset::draft;
use solidcore_ops::{Body, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::{Brep, Surface};

use crate::model::at;
use crate::timeline::{BodyId, DatumAxis, FaceKey, ProfilePlane, cross, dot, surface_plane, unit};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DraftNeutralPlane {
    Face { body: BodyId, face: FaceKey },
    Datum { axis: DatumAxis },
    Frame { plane: ProfilePlane },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftStep {
    pub id: u32,
    pub target: BodyId,
    pub faces: Vec<FaceKey>,
    pub neutral_plane: DraftNeutralPlane,
    #[serde(default)]
    pub angle: f64,
    #[serde(default = "default_tangent_chain")]
    pub tangent_chain: bool,
}

fn default_tangent_chain() -> bool {
    true
}

#[derive(Clone, Copy, Serialize)]
pub struct DraftFrame {
    pub origin: [f64; 3],
    pub axis: [f64; 3],
    pub radial: [f64; 3],
}

pub(crate) fn valid_angle(angle: f64) -> bool {
    angle.is_finite() && angle.abs() <= 89.9
}

pub(crate) fn apply(
    base: &Body,
    order: &Order,
    record: Brep,
    indices: &[usize],
    origin: Vec3,
    neutral: Vec3,
    pull: Vec3,
    angle: f64,
) -> Result<(Body, History), String> {
    if !valid_angle(angle) || angle == 0.0 {
        return Err("Enter a nonzero draft angle between −89.9° and 89.9°.".into());
    }
    let pull = planar_pull(&record, indices, pull);
    let (body, order) = copy_for_draft(base, order, record, indices)?;
    let history = recorded(&body, &order, Made::Local { moved: indices }, || {
        draft(
            &body,
            &order,
            indices,
            array(origin),
            array(neutral),
            array(pull),
            // SolidCore's positive angle tapers inward.
            -angle.to_radians(),
        )
    })
    .map_err(at("Draft"))?;
    Ok((body, history))
}

fn planar_pull(record: &Brep, indices: &[usize], pull: Vec3) -> Vec3 {
    let normals = indices
        .iter()
        .map(|&index| surface_plane(&record.faces[index].surface).map(|(_, normal)| normal))
        .collect::<Option<Vec<_>>>();
    let Some(normals) = normals else { return pull };
    let Some(tilted) = normals
        .iter()
        .find(|&&normal| dot(normal, pull).abs() > 1e-9)
    else {
        return pull;
    };

    // SolidCore requires the pull to lie in each selected planar face. Project it
    // into the tilted face to apply another rotation about the same neutral hinge.
    unit(pull - *tilted * dot(*tilted, pull))
        .filter(|&adjusted| {
            normals
                .iter()
                .all(|&normal| dot(normal, adjusted).abs() <= 1e-9)
        })
        .unwrap_or(pull)
}

fn copy_for_draft(
    base: &Body,
    order: &Order,
    mut record: Brep,
    indices: &[usize],
) -> Result<(Body, Order), String> {
    let mut kernel = None;
    let mut promoted = false;
    for &index in indices {
        let face = &mut record.faces[index];
        if !matches!(
            face.surface,
            Surface::Spline { .. } | Surface::RationalSpline { .. }
        ) {
            continue;
        }
        // Extrusions of arcs can carry their exact cylindrical shape as a NURBS.
        // Keep the same net and trim parameters, and let the kernel prove the analytic support.
        let kernel = kernel.get_or_insert_with(|| {
            let mut kernel = Kernel::default();
            for name in solidcore_ops::session::fixes() {
                if let Some(enabled) = kernel.fixes.flag_mut(name) {
                    *enabled = true;
                }
            }
            kernel
        });
        let net = solidcore_convert::surface(&face.surface).map_err(at("Read draft surface"))?;
        let label = analytic_label(kernel, &net, face.domain)
            .map_err(at("Read draft surface"))?
            .map(solidcore_convert::record_surface)
            .transpose()
            .map_err(at("Read draft surface"))?;
        if let Some(label @ (Surface::Cylinder { .. } | Surface::Cone { .. })) = label {
            face.nurbs = Some(std::mem::replace(&mut face.surface, label));
            promoted = true;
        }
    }
    if promoted {
        Body::from_record(&record, true).map_err(at("Read analytic draft faces"))
    } else {
        base.copy_with_order(order).map_err(at("Copy draft target"))
    }
}

pub(crate) fn frame(
    point: Vec3,
    normal: Vec3,
    origin: Vec3,
    pull: Vec3,
    surface_axis: Option<Vec3>,
) -> Option<DraftFrame> {
    let radial = normal - pull * dot(normal, pull);
    if dot(radial, radial) < 1e-12 {
        return None;
    }
    let radial = unit(radial)?;
    let axis = unit(cross(radial, pull))?;
    let generator = if let Some(surface_axis) = surface_axis {
        if dot(surface_axis, pull).abs() < 1.0 - 1e-9 {
            return None;
        }
        pull - radial * (dot(normal, pull) / dot(normal, radial))
    } else {
        pull - normal * dot(normal, pull)
    };
    let hinge = point + generator * (dot(origin - point, pull) / dot(generator, pull));
    // The zero arm extends along the selected face, away from the body.
    let zero_arm = unit(generator * -1.0)?;
    Some(DraftFrame {
        origin: array(hinge),
        axis: array(axis),
        radial: array(zero_arm),
    })
}

fn array(point: Vec3) -> [f64; 3] {
    [point.x, point.y, point.z]
}
