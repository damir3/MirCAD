//! Timeline tests by step family, and the helpers they share.

mod analysis;
mod bend;
mod blends;
mod boundary_fill;
mod cells;
mod combine;
mod copies;
mod cross_slot;
mod draft_pull;
mod emboss;
mod extrude;
mod flange;
mod flat_pattern;
mod loft;
mod mirror;
mod naming;
mod patterns;
mod primitives;
mod projection;
mod remove;
mod revolve;
mod sheet_edits;
mod sheet_metal;
mod sheets;
mod shell;
mod space_path;
mod split_body;
mod surface;
mod surface_create;
mod surface_extrude;
mod surface_form;
mod sweep;
mod tab_slot;
mod transform;
mod trims;
mod unfold;

use solidcore_ops::Body;
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::remove::RemovePick;
use crate::timeline::steps::{
    DatumAxis, DatumPlane, ExtrusionExtents, ExtrusionStep, FaceKey, LoftProfile, Operation,
    ProfilePlane, RevolutionAxis, RevolutionStep, Step, SweepOrientation, SweepPathItem, SweepStep,
};
use crate::timeline::{BodyId, Part};

fn rectangle(x: f64, y: f64, w: f64, h: f64) -> Region2 {
    Region2 {
        outer: Loop2::polygon(&[[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(Vec2::from)),
        holes: vec![],
    }
}

fn revolution(profile: Region2, start_angle: f64, sweep_angle: f64) -> RevolutionStep {
    RevolutionStep {
        id: 2,
        support: None,
        plane: None,
        profiles: vec![profile],
        faces: vec![],
        axis: RevolutionAxis::Line {
            a: Vec3::ZERO,
            b: Vec3::Y,
        },
        start_angle,
        sweep_angle,
        profile_sides: vec![],
        operation: Operation::New,
        target: None,
    }
}

fn remove_feature_faces(part: &Part, body: BodyId, feature: u32) -> Vec<RemovePick> {
    let selection: Vec<_> = part
        .body(body)
        .unwrap()
        .face_keys()
        .into_iter()
        .flatten()
        .filter(|face| face.feature == feature)
        .map(|face| RemovePick::Face { body, face })
        .collect();
    assert!(
        !selection.is_empty(),
        "feature {feature} made no selectable faces"
    );
    selection
}

fn new_solid(id: u32, profile: Region2, depth: f64) -> Step {
    Step::Extrusion(ExtrusionStep {
        id,
        support: None,
        plane: None,
        profile: Some(profile),
        depth,
        profiles: vec![],
        faces: vec![],
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    })
}

fn cut(id: u32, support: FaceKey, target: BodyId, profile: Region2) -> Step {
    Step::Extrusion(ExtrusionStep {
        id,
        support: Some(support),
        plane: None,
        profile: Some(profile),
        depth: 30.0,
        profiles: vec![],
        faces: vec![],
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Cut,
        target: Some(target),
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    })
}

fn circle_loop(cx: f64, cy: f64, r: f64, ccw: bool) -> Loop2 {
    use std::f64::consts::TAU;
    Loop2 {
        segs: vec![Seg2::Arc {
            center: Vec2::new(cx, cy),
            radius: r,
            start: 0.0,
            sweep: if ccw { TAU } else { -TAU },
        }],
    }
}

fn loft_sketch_profile(offset: f64, profile: Region2) -> LoftProfile {
    LoftProfile::Sketch {
        support: None,
        plane: Some(ProfilePlane::Datum(DatumPlane {
            axis: DatumAxis::Xy,
            offset,
            z_up: false,
        })),
        profile,
    }
}

fn xz_plane() -> ProfilePlane {
    ProfilePlane::Datum(DatumPlane {
        axis: DatumAxis::Xz,
        offset: 0.0,
        z_up: false,
    })
}

fn swept(profile: Loop2, at: Plane, path: Vec<Seg2>, twist: f64, end_scale: f64) -> Body {
    let custom = |plane: Plane| Some(ProfilePlane::Frame(plane));
    let mut part = Part::build(vec![Step::Sweep(SweepStep {
        id: 1,
        support: None,
        plane: custom(at),
        profiles: vec![Region2 {
            outer: profile,
            holes: vec![],
        }],
        faces: vec![],
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: custom(Plane {
                origin: Vec3::ZERO,
                x: Vec3::Y,
                y: Vec3::Z,
            }),
            segments: path,
        }],
        chain_selection: true,
        orientation: SweepOrientation::Perpendicular,
        twist,
        end_scale,
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let body = part.bodies.remove(0);
    assert!(body.solid.body.is_manifold_solid().unwrap());
    assert!(!body.solid.mesh().unwrap().triangles.is_empty());
    body.solid.body
}

fn path_line(a: [f64; 2], b: [f64; 2]) -> Seg2 {
    Seg2::Line {
        a: a.into(),
        b: b.into(),
    }
}

fn assert_volume(body: &Body, expected: f64) {
    let volume = body.volume(1e-8).unwrap();
    assert!(
        (volume / expected - 1.0).abs() < 1e-6,
        "volume={volume}, expected={expected}"
    );
}

/// A grid on the 100 × 60 mm plate: cells of 12 mm, about forty, keep the kernel's
/// booleans quick; a test that counts cells names its own size.
fn cell_grid(extra: serde_json::Value) -> Step {
    let mut step = serde_json::json!({
        "kind": "cell_grid",
        "id": 2,
        "profiles": [rectangle(0.0, 0.0, 100.0, 60.0)],
        "shape": "hexagon",
        "cellSize": 12.0,
        "web": 1.5,
        "margin": 2.0,
    });
    for (key, value) in extra.as_object().unwrap() {
        step[key] = value.clone();
    }
    serde_json::from_value(step).unwrap()
}

fn cell_plan(step: &Step) -> crate::cell_grid::step::PlannedGrid {
    let Step::CellGrid(step) = step else { panic!() };
    step.plan().unwrap()
}

fn plate_with(grid: Step) -> Result<Part, String> {
    Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0),
        grid,
    ])
}
