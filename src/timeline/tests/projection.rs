use solidcore_record::{Loop2, Region2, Seg2, Vec2, Vec3};

use crate::shell::ShellParameters;
use crate::timeline::Part;
use crate::timeline::math::cross;
use crate::timeline::profile::{CircularSide, Side, profile_line_sides, reverse_loop};
use crate::timeline::projection::ProjectedEdge;
use crate::timeline::steps::{
    ExtrusionExtents, ExtrusionStep, FaceKey, Operation, ProfilePlane, RevolutionAxis, ShellStep,
    Step,
};

use super::{new_solid, rectangle, revolution};

#[test]
fn projected_edge_follows_the_same_side_when_the_base_widens() {
    let mut measured = Vec::new();
    for width in [60.0, 80.0] {
        let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rectangle(0.0, 0.0, width, 40.0)),
            depth: 12.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![Side {
                id: "right".into(),
                a: Vec2::new(width, 0.0),
                b: Vec2::new(width, 40.0),
            }],
            circular_sides: vec![],
            curve_sides: vec![],
        })])
        .unwrap();
        let projection = part
            .face_projection(&FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default(),
            })
            .unwrap();
        assert_eq!(projection.frame.origin, Vec3::new(0.0, 0.0, 12.0));
        let side = part
            .face_projection(&FaceKey {
                feature: 1,
                role: "side:right".into(),
                place: Default::default(),
            })
            .unwrap();
        assert_eq!(side.frame.origin.x, width);
        assert_eq!(side.frame.x.x, 0.0);
        assert_eq!(side.frame.y.x, 0.0);
        let projection = projection.edges;
        assert_eq!(projection.len(), 4);
        let corners = [[0.0, 0.0], [width, 0.0], [width, 40.0], [0.0, 40.0]];
        for corner in corners {
            assert!(
                projection
                    .iter()
                    .any(|edge| edge.vertices.contains(&corner))
            );
        }
        let line = projection
            .iter()
            .filter_map(|edge| edge.line.as_ref())
            .next()
            .unwrap();
        assert_eq!(line.neighbour.role, "side:right");
        assert!((line.a[0] - width).abs() < 1e-7 && (line.b[0] - width).abs() < 1e-7);
        measured.push([line.a[1], line.b[1]]);
    }
    assert_eq!(measured[0], measured[1]);
}

#[test]
fn projects_the_solid_boundary_and_the_exact_circular_hole() {
    let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
    profile.holes.push(Loop2 {
        segs: vec![Seg2::Arc {
            center: Vec2::new(18.0, 20.0),
            radius: 5.0,
            start: 0.0,
            sweep: -std::f64::consts::TAU,
        }],
    });
    let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: Some(profile),
        depth: 12.0,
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
    })])
    .unwrap();
    let edges = part
        .projection(&FaceKey {
            feature: 1,
            role: "end".into(),
            place: Default::default(),
        })
        .unwrap();
    assert!(
        edges
            .iter()
            .all(|edge| !edge.approximate && !edge.segments.is_empty())
    );
    assert_eq!(
        edges
            .iter()
            .flat_map(|edge| &edge.segments)
            .filter(|seg| matches!(seg, Seg2::Line { .. }))
            .count(),
        4
    );
    assert!(
        edges
            .iter()
            .flat_map(|edge| &edge.segments)
            .any(|seg| matches!(seg, Seg2::Arc { radius, .. } if (*radius - 5.0).abs() < 1e-7))
    );
}

#[test]
fn half_revolution_projected_boundary_keys_and_orientations_survive_dimension_changes() {
    let support = FaceKey {
        feature: 2,
        role: "start".into(),
        place: Default::default(),
    };
    let build_revolve = |r: f64, w: f64, dx1: f64, dx2: f64, dx3: f64, dx4: f64| {
        let p1 = Vec2::new(dx1, 0.0);
        let p2 = Vec2::new(r + dx2, 0.0);
        let p3 = Vec2::new(r + dx3, w);
        let p4 = Vec2::new(dx4, w);
        let profile = Region2 {
            outer: Loop2::polygon(&[p1, p2, p3, p4]),
            holes: vec![],
        };
        let mut step = revolution(profile, 0.0, 180.0);
        step.axis = RevolutionAxis::Line {
            a: Vec3::new(p2.x, p2.y, 0.0),
            b: Vec3::new(p3.x, p3.y, 0.0),
        };
        step.profile_sides = vec![vec![
            Side {
                id: "1:Line-1".into(),
                a: p1,
                b: p2,
            },
            Side {
                id: "1:Line-2".into(),
                a: p2,
                b: p3,
            },
            Side {
                id: "1:Line-3".into(),
                a: p3,
                b: p4,
            },
            Side {
                id: "1:Line-4".into(),
                a: p4,
                b: p1,
            },
        ]];
        Step::Revolution(step)
    };
    let edge_map = |edges: &[ProjectedEdge]| -> std::collections::BTreeMap<String, [f64; 2]> {
        edges
            .iter()
            .map(|edge| {
                let (a, b) = if let Some(line) = &edge.line {
                    (Vec2::from(line.a), Vec2::from(line.b))
                } else {
                    let Seg2::Line { a, b } = edge.segments[0] else {
                        panic!("expected line segment");
                    };
                    (a, b)
                };
                let d = b - a;
                let len = (d.x * d.x + d.y * d.y).sqrt();
                (edge.key.clone(), [d.x / len, d.y / len])
            })
            .collect()
    };

    // Include solver-like 1e-8 coordinate noise that can make the cylindrical wall a slight cone
    // and rotate merge_faces loop order across rebuilds.
    let baseline = Part::build(vec![build_revolve(
        25.0, 25.0, -4.7e-8, -1.2e-7, -1.1e-7, -8.8e-8,
    )])
    .unwrap();
    let base_proj = baseline.face_projection(&support).unwrap();
    assert_eq!(base_proj.edges.len(), 4);
    let base_map = edge_map(&base_proj.edges);
    assert!(base_map.contains_key("face:2:radial:0:seg:0:0"));
    assert!(base_map.contains_key("face:2:radial:0:seg:0:2"));
    assert!(base_map.contains_key("edge:face:2:revolve:1:Line-4"));
    assert!(base_map.contains_key("edge:face:2:revolve:1:Line-4:2"));

    for (r, w, noise) in [
        (25.0, 25.0, [0.0, 0.0, 0.0, 0.0]),
        (35.0, 25.0, [0.0, -2.5e-7, -2.3e-7, 0.0]),
        (25.0, 40.0, [0.0, 2.5e-7, 2.3e-7, 0.0]),
        (18.0, 18.0, [0.0, 1.7e-7, 1.6e-7, 0.0]),
        (50.0, 10.0, [0.0, -1.0e-6, -5.0e-7, -1.0e-6]),
        (20.0, 30.0, [0.0, 7.4e-7, 6.9e-7, 1.0e-6]),
    ] {
        let [dx1, dx2, dx3, dx4] = noise;
        let part = Part::build(vec![build_revolve(r, w, dx1, dx2, dx3, dx4)]).unwrap();
        let proj = part.face_projection(&support).unwrap();
        let current = edge_map(&proj.edges);
        let base_keys: Vec<_> = base_map.keys().collect();
        let cur_keys: Vec<_> = current.keys().collect();
        assert_eq!(cur_keys, base_keys, "keys changed for r={r}, w={w}");
        for (key, expected_dir) in &base_map {
            let dir = current[key];
            assert!(
                (dir[0] - expected_dir[0]).abs() < 1e-5 && (dir[1] - expected_dir[1]).abs() < 1e-5,
                "edge {key} flipped orientation for r={r}, w={w}: {dir:?} vs {expected_dir:?}"
            );
        }
        // Verify joining the 1mm inward offset rim succeeds after resizing.
        let mut rim = rectangle(0.0, -w, 2.0 * r, w);
        rim.holes.push(reverse_loop(
            rectangle(1.0, -w + 1.0, 2.0 * r - 2.0, w - 2.0).outer,
        ));
        let joined = Part::build(vec![
            build_revolve(r, w, dx1, dx2, dx3, dx4),
            Step::Extrusion(ExtrusionStep {
                id: 4,
                support: None,
                plane: Some(ProfilePlane::Frame(proj.frame)),
                profile: None,
                profiles: vec![rim],
                faces: vec![],
                depth: 1.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(2),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
                curve_sides: vec![],
            }),
        ])
        .unwrap();
        let rev_vol = std::f64::consts::PI * r * r * w / 2.0;
        let rim_vol = 2.0 * r * w - (2.0 * r - 2.0) * (w - 2.0);
        let actual = joined.body(2).unwrap().solid.volume().unwrap();
        assert!(
            (actual - (rev_vol + rim_vol)).abs() < 1e-2,
            "r={r}, w={w}: expected {}, got {actual}",
            rev_vol + rim_vol
        );
    }
}

#[test]
fn projected_circular_hole_key_survives_dimension_changes() {
    let build = |width: f64, hole_x: f64, hole_r: f64| {
        let mut profile = rectangle(0.0, 0.0, width, 40.0);
        profile.holes.push(Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(hole_x, 20.0),
                radius: hole_r,
                start: 0.0,
                sweep: -std::f64::consts::TAU,
            }],
        });
        let Step::Extrusion(mut step) = new_solid(1, profile.clone(), 12.0) else {
            unreachable!()
        };
        step.sides = profile_line_sides(&profile);
        Part::build(vec![Step::Extrusion(step)]).unwrap()
    };
    let end = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let circle_key = |part: &Part| {
        let edge = part
            .projection(&end)
            .unwrap()
            .into_iter()
            .find(|edge| {
                edge.segments
                    .iter()
                    .any(|seg| matches!(seg, Seg2::Arc { .. }))
            })
            .expect("circular hole edge");
        edge.key
    };
    let key_a = circle_key(&build(60.0, 18.0, 5.0));
    let key_b = circle_key(&build(80.0, 24.0, 8.0));
    assert_eq!(key_a, key_b);
    assert!(!key_a.starts_with("boundary:"));
}

#[test]
fn extruded_circular_side_key_survives_dimension_and_topology_changes() {
    let build = |width: f64, holes: &[(f64, f64, f64, &str)]| {
        let mut profile = rectangle(0.0, 0.0, width, 40.0);
        let mut circular_sides = Vec::new();
        for &(cx, cy, r, id) in holes {
            profile.holes.push(Loop2 {
                segs: vec![Seg2::Arc {
                    center: Vec2::new(cx, cy),
                    radius: r,
                    start: 0.0,
                    sweep: -std::f64::consts::TAU,
                }],
            });
            circular_sides.push(CircularSide {
                id: id.into(),
                center: Vec2::new(cx, cy),
                radius: r,
            });
        }
        let Step::Extrusion(mut step) = new_solid(1, profile.clone(), 12.0) else {
            unreachable!()
        };
        step.sides = profile_line_sides(&profile);
        step.circular_sides = circular_sides;
        Part::build(vec![Step::Extrusion(step)]).unwrap()
    };
    let end = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let arc_keys = |part: &Part| -> Vec<String> {
        let mut keys: Vec<_> = part
            .projection(&end)
            .unwrap()
            .into_iter()
            .filter(|edge| {
                edge.segments
                    .iter()
                    .any(|seg| matches!(seg, Seg2::Arc { .. }))
            })
            .map(|edge| edge.key)
            .collect();
        keys.sort();
        keys
    };

    let one_hole = build(60.0, &[(18.0, 20.0, 5.0, "Circle-1")]);
    assert_eq!(arc_keys(&one_hole), vec!["edge:face:1:side:Circle-1"]);

    // Change dimensions AND add a second hole (topology changes completely).
    let two_holes = build(
        90.0,
        &[(24.0, 20.0, 8.0, "Circle-1"), (66.0, 20.0, 6.0, "Circle-2")],
    );
    assert_eq!(
        arc_keys(&two_holes),
        vec!["edge:face:1:side:Circle-1", "edge:face:1:side:Circle-2"]
    );

    // Verify Cut extrusion also names its circular walls and survives adding a second cut hole.
    let build_cut = |holes: &[(f64, f64, f64, &str)]| {
        let base = new_solid(1, rectangle(0.0, 0.0, 80.0, 40.0), 12.0);
        let profiles: Vec<Region2> = holes
            .iter()
            .map(|&(cx, cy, r, _)| Region2 {
                outer: Loop2::circle(Vec2::new(cx, cy), r),
                holes: vec![],
            })
            .collect();
        let circular_sides: Vec<CircularSide> = holes
            .iter()
            .map(|&(cx, cy, r, id)| CircularSide {
                id: id.into(),
                center: Vec2::new(cx, cy),
                radius: r,
            })
            .collect();
        let cut = Step::Extrusion(ExtrusionStep {
            id: 2,
            support: Some(end.clone()),
            plane: None,
            profile: None,
            profiles,
            faces: vec![],
            depth: 12.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Cut,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides,
            curve_sides: vec![],
        });
        Part::build(vec![base, cut]).unwrap()
    };
    assert_eq!(
        arc_keys(&build_cut(&[(20.0, 20.0, 5.0, "CutCircle-1")])),
        vec!["edge:face:2:side:CutCircle-1"]
    );
    assert_eq!(
        arc_keys(&build_cut(&[
            (20.0, 20.0, 6.0, "CutCircle-1"),
            (60.0, 20.0, 7.0, "CutCircle-2"),
        ])),
        vec![
            "edge:face:2:side:CutCircle-1",
            "edge:face:2:side:CutCircle-2",
        ]
    );
}

#[test]
fn shell_inner_planar_face_axis_and_projection_point_outward() {
    let mut part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 100.0, 80.0), 20.0),
        Step::Shell(ShellStep {
            id: 2,
            target: 1,
            faces: vec![FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default(),
            }],
            parameters: ShellParameters {
                direction: crate::shell::ShellDirection::Inside,
                inside_thickness: 6.0,
                outside_thickness: 2.0,
                tangent_chain: true,
            },
        }),
    ])
    .unwrap();
    let body = part.body(1).unwrap();
    // Saved documents refer to the walls by these names.
    let walls: Vec<_> = body
        .face_axes
        .iter()
        .flatten()
        .filter(|axis| axis.key.feature == 2)
        .map(|axis| {
            let direction = [axis.direction.x, axis.direction.y, axis.direction.z];
            (
                axis.key.role.as_str(),
                direction.map(|value| value.round() as i32),
            )
        })
        .collect();
    assert_eq!(
        walls,
        [
            ("axis:plane:6", [1, 0, 0]),
            ("axis:plane:7", [0, 0, 1]),
            ("axis:plane:8", [0, -1, 0]),
            ("axis:plane:9", [0, 1, 0]),
            ("axis:plane:10", [-1, 0, 0]),
        ]
    );
    let shelled_volume = body.solid.volume().unwrap();
    let inner_floor = body
        .face_axes
        .iter()
        .flatten()
        .find(|axis| {
            axis.planar
                && axis.key.feature == 2
                && axis.key.role.starts_with("axis:plane:")
                && (axis.origin.z - 6.0).abs() < 1e-6
        })
        .expect("shell inner floor axis");
    assert!(
        inner_floor.direction.z > 0.99,
        "expected outward +Z normal, got {:?}",
        inner_floor.direction
    );
    let projection = part.face_projection(&inner_floor.key).unwrap();
    let frame_normal = cross(projection.frame.x, projection.frame.y);
    assert!(
        frame_normal.z > 0.99,
        "expected outward +Z projection frame, got {frame_normal:?}"
    );

    let inner_key = inner_floor.key.clone();
    part.apply_step(Step::Extrusion(ExtrusionStep {
        id: 3,
        support: None,
        plane: None,
        profile: None,
        profiles: vec![],
        faces: vec![inner_key],
        depth: 4.0,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Join,
        target: Some(1),
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    }))
    .unwrap();
    let extruded_volume = part.body(1).unwrap().solid.volume().unwrap();
    let expected_added = 88.0 * 68.0 * 4.0;
    assert!(
        (extruded_volume - (shelled_volume + expected_added)).abs() < 1.0,
        "extruded_volume={extruded_volume}, expected={}",
        shelled_volume + expected_added
    );
}
