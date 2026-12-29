use solidcore_ops::PointClass;
use solidcore_ops::prism::region_area;
use solidcore_record::{Loop2, Plane, Region2, Vec2, Vec3};

use crate::fillet::{FilletCornerType, FilletParameters};
use crate::timeline::Part;
use crate::timeline::naming::lies_on_plane;
use crate::timeline::profile::profile_line_sides;
use crate::timeline::projection::straight_edge_points;
use crate::timeline::steps::{
    EdgeKey, FaceKey, FilletEdge, FilletStep, Operation, RevolutionAxis, RevolutionStep, Step,
};

use super::{new_solid, rectangle, revolution};

#[test]
fn revolves_partial_and_full_profiles_with_a_boundary_on_the_axis() {
    for (start, sweep) in [(0.0, 90.0), (-30.0, 105.0), (-45.0, 90.0), (0.0, 360.0)] {
        let part = Part::build(vec![Step::Revolution(revolution(
            rectangle(0.0, 0.0, 4.0, 8.0),
            start,
            sweep,
        ))])
        .unwrap();
        let body = part.body(2).unwrap();
        let expected = std::f64::consts::PI * 4.0_f64.powi(2) * 8.0 * sweep / 360.0;
        assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
        if sweep < 360.0 {
            for role in ["start", "end"] {
                let key = FaceKey {
                    feature: 2,
                    role: role.into(),
                    place: Default::default(),
                };
                assert!(part.face_projection(&key).unwrap().region.is_some());
            }
        }
    }
}

#[test]
fn half_revolution_merges_the_caps_along_the_axis() {
    for start in [0.0, -45.0] {
        let mut step = revolution(rectangle(0.0, 0.0, 25.0, 25.0), start, 180.0);
        step.axis = RevolutionAxis::Line {
            a: Vec3::new(25.0, 0.0, 0.0),
            b: Vec3::new(25.0, 25.0, 0.0),
        };
        let part = Part::build(vec![Step::Revolution(step)]).unwrap();
        let body = part.body(2).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        assert_eq!(record.faces.len(), 4);

        let key = FaceKey {
            feature: 2,
            role: "start".into(),
            place: Default::default(),
        };
        let projection = part.face_projection(&key).unwrap();
        let area = region_area(&projection.region.unwrap()).unwrap().value;
        assert!((area - 1250.0).abs() < 1e-7);
        let expected_volume = std::f64::consts::PI * 25.0_f64.powi(3) / 2.0;
        assert!((body.solid.volume().unwrap() - expected_volume).abs() < 1e-3);
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
    }
}

#[test]
fn half_revolution_keeps_disjoint_caps() {
    let part = Part::build(vec![Step::Revolution(revolution(
        rectangle(2.0, 0.0, 4.0, 8.0),
        0.0,
        180.0,
    ))])
    .unwrap();
    let (record, _) = part.body(2).unwrap().solid.body.to_record().unwrap();
    let caps = record
        .faces
        .iter()
        .filter(|face| lies_on_plane(&record, &face.surface, &Plane::XY))
        .count();
    assert_eq!(caps, 2);
}

#[test]
fn revolves_using_a_cylindrical_face_and_supports_boolean_operations() {
    let mut part = Part::build(vec![Step::Revolution(revolution(
        rectangle(0.0, 0.0, 6.0, 6.0),
        0.0,
        360.0,
    ))])
    .unwrap();
    let body = part.body(2).unwrap();
    let cylinder = body
        .face_axes
        .iter()
        .position(|axis| {
            axis.as_ref()
                .is_some_and(|axis| axis.key.role.starts_with("axis:cylinder:"))
        })
        .unwrap();
    let axis = body.face_keys()[cylinder].clone().unwrap();
    let start_volume = part.body(2).unwrap().solid.volume().unwrap();
    for (id, operation, profile, expected) in [
        (
            3,
            Operation::Intersect,
            rectangle(0.0, 0.0, 4.0, 6.0),
            4.0_f64.powi(2) * 6.0,
        ),
        (
            4,
            Operation::Cut,
            rectangle(0.0, 0.0, 2.0, 6.0),
            (4.0_f64.powi(2) - 2.0_f64.powi(2)) * 6.0,
        ),
        (
            5,
            Operation::Join,
            rectangle(1.0, 0.0, 4.0, 6.0),
            (5.0_f64.powi(2) - 1.0) * 6.0,
        ),
    ] {
        let mut step = revolution(profile, 0.0, 360.0);
        step.id = id;
        step.axis = if id == 3 {
            RevolutionAxis::Face {
                face: axis.clone(),
                intersection: false,
                boundary: None,
            }
        } else {
            step.axis
        };
        step.operation = operation;
        step.target = Some(2);
        part.apply_step(Step::Revolution(step)).unwrap();
        let volume = part.body(2).unwrap().solid.volume().unwrap();
        assert!(
            (volume - expected * std::f64::consts::PI).abs() < 1e-3,
            "operation {id}"
        );
    }
    assert!((start_volume - 216.0 * std::f64::consts::PI).abs() < 1e-3);
    assert!(part.step().unwrap().contains("ISO-10303-21"));
}

#[test]
fn revolves_a_planar_body_face_and_exposes_the_flat_result_faces() {
    let top = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
    step.profiles.clear();
    step.faces.push(top);
    step.axis = RevolutionAxis::Line {
        a: Vec3::new(0.0, 0.0, 3.0),
        b: Vec3::new(0.0, 1.0, 3.0),
    };
    let part = Part::build(vec![
        new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0),
        Step::Revolution(step),
    ])
    .unwrap();
    let body = part.body(2).unwrap();
    assert!((body.solid.volume().unwrap() - 72.0 * std::f64::consts::PI).abs() < 1e-3);
    let caps = body
        .faces
        .iter()
        .flatten()
        .filter(|face| face.key.role.starts_with("radial:"));
    assert_eq!(caps.count(), 2);
}

#[test]
fn revolves_about_a_straight_body_edge() {
    let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
    let body = part.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let axis = record
        .edges
        .iter()
        .zip(body.edge_keys(&record))
        .find_map(|(edge, key)| {
            let points = straight_edge_points(&record, edge)?;
            let on_axis = points
                .iter()
                .all(|p| (p.x - 2.0).abs() < 1e-7 && (p.z - 3.0).abs() < 1e-7);
            key.filter(|_| on_axis)
        })
        .expect("the left edge of the top face");
    let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
    step.profiles.clear();
    step.faces.push(FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    });
    step.axis = RevolutionAxis::Edge {
        body: 1,
        edge: axis,
    };
    part.apply_step(Step::Revolution(step)).unwrap();
    let expected = std::f64::consts::PI * 4.0 * 6.0;
    assert!((part.body(2).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
}

#[test]
fn revolves_a_body_face_about_the_intersection_with_another_face() {
    let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
    let top = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let side = part
        .body(1)
        .unwrap()
        .face_axes
        .iter()
        .flatten()
        .find(|face| {
            face.planar && face.direction.x.abs() > 0.99 && (face.origin.x - 2.0).abs() < 1e-7
        })
        .unwrap()
        .key
        .clone();
    assert!(side.role.starts_with("axis:plane:"));
    for (id, profile, axis, radius) in [
        (2, top.clone(), side.clone(), 2.0_f64),
        (3, side, top, 3.0_f64),
    ] {
        let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
        step.id = id;
        step.profiles.clear();
        step.faces.push(profile);
        step.axis = RevolutionAxis::Face {
            face: axis,
            intersection: true,
            boundary: None,
        };
        part.apply_step(Step::Revolution(step)).unwrap();
        let expected = std::f64::consts::PI * radius.powi(2) * 6.0;
        assert!((part.body(id.into()).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
    }
}

#[test]
fn revolves_with_a_face_axis_parallel_to_the_profile_plane() {
    let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
    let top = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let axis = part
        .body(1)
        .unwrap()
        .face_axes
        .iter()
        .flatten()
        .find(|axis| axis.key == top)
        .unwrap();
    let edge = axis
        .boundary
        .iter()
        .find(|edge| (edge.a.x - 2.0).abs() < 1e-7 && (edge.b.x - 2.0).abs() < 1e-7)
        .expect("the cap supplies a straight boundary");
    let mut step = revolution(rectangle(2.0, 0.0, 2.0, 6.0), 0.0, 360.0);
    step.axis = RevolutionAxis::Face {
        face: top,
        intersection: true,
        boundary: Some(edge.key.clone()),
    };
    part.apply_step(Step::Revolution(step)).unwrap();
    let expected = std::f64::consts::PI * 4.0 * 6.0;
    assert!((part.body(2).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
}

#[test]
fn joins_a_full_revolution_of_a_rounded_body_face() {
    let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
    let mut sides = profile_line_sides(&profile);
    for (i, side) in sides.iter_mut().enumerate() {
        side.id = format!("Line-{}", i + 1);
    }
    profile
        .holes
        .push(Loop2::circle(Vec2::new(18.0, 20.0), 5.0));
    let mut base = new_solid(2, profile, 12.0);
    if let Step::Extrusion(step) = &mut base {
        step.sides = sides;
    }
    let face = |role: &str| FaceKey {
        feature: 2,
        role: role.into(),
        place: Default::default(),
    };
    let mut part = Part::build(vec![
        base,
        Step::Fillet(FilletStep {
            id: 3,
            edges: vec![FilletEdge {
                body: 2,
                edge: EdgeKey::Faces {
                    faces: [face("end"), face("side:Line-2")],
                },
            }],
            parameters: FilletParameters::Constant { radius: 8.0 },
            tangent_chain: true,
            corner_type: FilletCornerType::RollingBall,
        }),
    ])
    .unwrap();
    assert!(part.blocked_fillets.is_empty());
    let prior_volume = part.body(2).unwrap().solid.volume().unwrap();
    let profile_face = face("side:Line-3");
    part.apply_step(Step::Revolution(RevolutionStep {
        id: 4,
        support: Some(profile_face.clone()),
        plane: None,
        profiles: vec![],
        faces: vec![profile_face.clone()],
        axis: RevolutionAxis::Face {
            face: profile_face,
            intersection: true,
            boundary: Some("face:2:side:Line-4".into()),
        },
        start_angle: 0.0,
        sweep_angle: 360.0,
        profile_sides: vec![],
        operation: Operation::Join,
        target: Some(2),
    }))
    .unwrap();

    assert_eq!(part.bodies.len(), 1);
    let result = &part.body(2).unwrap().solid;
    assert!(result.volume().unwrap() > prior_volume);
    assert_eq!(
        result.body.classify_point([-20.0, 40.0, 4.0]).unwrap(),
        PointClass::Inside
    );
    assert!(!result.mesh().unwrap().triangles.is_empty());
}

#[test]
fn rejects_a_full_revolution_of_a_profile_crossed_by_the_axis() {
    for profile in [
        rectangle(-2.0, 0.0, 6.0, 8.0),
        Region2 {
            outer: Loop2::circle(Vec2::new(1.0, 4.0), 2.0),
            holes: vec![],
        },
    ] {
        let failure = Part::build(vec![Step::Revolution(revolution(profile, 0.0, 360.0))])
            .err()
            .unwrap();
        assert!(failure.contains("axis cannot cross"));
    }
}

#[test]
fn revolves_profiles_with_holes_and_rejects_an_out_of_plane_axis() {
    let mut profile = rectangle(2.0, 0.0, 6.0, 8.0);
    profile.holes.push(rectangle(3.0, 2.0, 2.0, 4.0).outer);
    let mut step = revolution(profile.clone(), 0.0, 120.0);
    step.axis = RevolutionAxis::Line {
        a: Vec3::ZERO,
        b: Vec3::Z,
    };
    assert!(
        Part::build(vec![Step::Revolution(step)])
            .err()
            .unwrap()
            .contains("plane")
    );
    let part = Part::build(vec![Step::Revolution(revolution(profile, 0.0, 120.0))]).unwrap();
    let expected = ((64.0 - 4.0) * 8.0 - (25.0 - 9.0) * 4.0) * std::f64::consts::PI / 3.0;
    let body = part.body(2).unwrap();
    assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
    assert!(!body.solid.mesh().unwrap().triangles.is_empty());
}

#[test]
fn round_faces_keep_their_exact_radius_and_slope() {
    use crate::timeline::axes::{edge_arc_normal, round_surface};

    // A tapered ring: straight inside, narrowing outside.
    let corners = [[5.0, 0.0], [11.0, 0.0], [8.0, 12.0], [5.0, 12.0]].map(Vec2::from);
    let profile = Region2 {
        outer: Loop2::polygon(&corners),
        holes: vec![],
    };
    for sweep in [360.0, 180.0] {
        let part = Part::build(vec![Step::Revolution(revolution(
            profile.clone(),
            0.0,
            sweep,
        ))])
        .unwrap();
        let (record, _) = part.body(2).unwrap().solid.body.to_record().unwrap();
        let mut rounds: Vec<_> = record
            .faces
            .iter()
            .filter_map(|face| round_surface(&record, face))
            .map(|round| (round.radius, round.slope.abs()))
            .collect();
        rounds.sort_by(|a, b| a.0.total_cmp(&b.0));
        rounds.dedup_by(|a, b| (a.0 - b.0).abs() < 1e-9);
        assert_eq!(rounds.len(), 2, "{rounds:?}");
        for (found, expected) in rounds.iter().zip([(5.0, 0.0), (9.5, 0.25)]) {
            assert!((found.0 - expected.0).abs() < 1e-9, "{rounds:?}");
            assert!((found.1 - expected.1).abs() < 1e-9, "{rounds:?}");
        }
        assert!(
            record
                .edges
                .iter()
                .any(|edge| edge_arc_normal(edge).is_some())
        );
    }
}
