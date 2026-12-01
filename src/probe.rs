use std::f64::consts::{PI, TAU};

use solidcore_ops::boolean::boolean;
use solidcore_ops::prism::extrude_planar_regions;
use solidcore_ops::{BooleanOp, CheckLevel, PointClass, make_box, make_cylinder};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2};
use solidcore_tess::Mesh;

use crate::model::{at, enable_kernel_fixes, mesh_body, write_step};

pub struct KernelProbe {
    /// Volumes in cubic millimetres after extrude, union and cut, in that order.
    pub volumes: [f64; 3],
    pub mesh: Mesh,
    pub step: String,
}

pub fn run_probe() -> Result<KernelProbe, String> {
    enable_kernel_fixes();
    let profile = Region2 {
        outer: Loop2::polygon(&[
            Vec2::new(0.0, 0.0),
            Vec2::new(60.0, 0.0),
            Vec2::new(60.0, 40.0),
            Vec2::new(0.0, 40.0),
        ]),
        holes: vec![Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: 0.0,
                sweep: -TAU,
            }],
        }],
    };
    let base =
        extrude_planar_regions(&Plane::XY, &[profile], 0.0, 12.0).map_err(at("Extrude profile"))?;
    let base_volume = base.volume(1e-8).map_err(at("Measure extrusion"))?;

    let boss = make_box([42.0, 6.0, 10.0], [12.0, 12.0, 7.0]).map_err(at("Create boss"))?;
    let joined = boolean(base, boss, BooleanOp::Union)
        .map_err(at("Join boss"))?
        .ok_or("Join boss returned an empty body")?;
    let joined_volume = joined.volume(1e-8).map_err(at("Measure union"))?;

    let tool = make_cylinder([42.0, 29.0, -1.0], 3.0, 14.0).map_err(at("Create cutter"))?;
    let part = boolean(joined, tool, BooleanOp::Subtract)
        .map_err(at("Cut hole"))?
        .ok_or("Cut hole returned an empty body")?;
    let cut_volume = part.volume(1e-8).map_err(at("Measure cut"))?;
    let volumes = [base_volume, joined_volume, cut_volume];

    let base_expected = (60.0 * 40.0 - PI * 5.0_f64.powi(2)) * 12.0;
    let joined_expected = base_expected + 12.0 * 12.0 * 5.0;
    let cut_expected = joined_expected - PI * 3.0_f64.powi(2) * 12.0;
    for (actual, expected) in
        volumes
            .into_iter()
            .zip([base_expected, joined_expected, cut_expected])
    {
        if !actual.is_finite() || (actual - expected).abs() > 1e-3 {
            return Err(format!(
                "Unexpected volume: {actual:.6}, expected {expected:.6} mm³"
            ));
        }
    }
    if !part.is_manifold_solid().map_err(at("Check solid"))?
        || !part
            .check(CheckLevel::Geometry)
            .map_err(at("Check geometry"))?
            .is_valid()
    {
        return Err("The result must be a valid closed manifold solid".into());
    }

    let mut samples = vec![([48.0, 12.0, 15.0], PointClass::Inside)];
    // A circular sweep can be represented by rational NURBS faces. Check the actual hole
    // walls instead of requiring a particular surface label in the B-rep.
    for ([x, y], radius) in [([18.0, 20.0], 5.0), ([42.0, 29.0], 3.0)] {
        for z in [1.0, 6.0, 11.0] {
            samples.push(([x, y, z], PointClass::Outside));
            for angle in [0.21_f64, 2.12, 4.23] {
                let (sine, cosine) = angle.sin_cos();
                for (offset, class) in [(-1e-4, PointClass::Outside), (1e-4, PointClass::Inside)] {
                    let r = radius + offset;
                    samples.push(([x + r * cosine, y + r * sine, z], class));
                }
            }
        }
    }
    let points = samples.iter().map(|(point, _)| *point).collect::<Vec<_>>();
    let classes = part
        .classify_points(&points)
        .map_err(at("Classify sample points"))?;
    for ((point, expected), class) in samples.into_iter().zip(classes) {
        if class.map_err(at("Classify sample point"))? != expected {
            return Err(format!("Incorrect material at {point:?}"));
        }
    }

    let mesh = mesh_body(&part)?;
    let step = write_step(&[("mircad-kernel-probe", &part)], "mircad-kernel-probe")?;
    Ok(KernelProbe {
        volumes,
        mesh,
        step,
    })
}

#[cfg(test)]
mod tests {
    use super::run_probe;

    #[test]
    fn models_a_valid_part_and_exports_step() {
        let probe = run_probe().expect("closed part with two through-holes");
        assert!(probe.volumes[1] > probe.volumes[0]);
        assert!(probe.volumes[2] < probe.volumes[1]);
        assert!(probe.step.starts_with("ISO-10303-21;"));
        assert!(probe.step.contains("CYLINDRICAL_SURFACE"));
    }
}
