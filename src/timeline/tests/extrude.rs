use solidcore_ops::PointClass;
use solidcore_record::brep::{Curve, Surface};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::chamfer::{ChamferCornerType, ChamferParameters};
use crate::fillet::{FilletCornerType, FilletParameters};
use crate::timeline::Part;
use crate::timeline::combine::split_body_id;
use crate::timeline::math::{cross, dot, magnitude, unit};
use crate::timeline::profile::{Side, profile_line_sides};
use crate::timeline::projection::edge_arc_center;
use crate::timeline::steps::{
    ChamferStep, CombineOperation, CombineStep, DatumAxis, DatumPlane, ExtrudeDirection,
    ExtrusionExtents, ExtrusionStep, FaceKey, FilletEdge, FilletStep, Operation, ProfilePlane,
    Step,
};

use super::{circle_loop, new_solid, rectangle};

#[test]
fn extrudes_offset_datum_planes_and_keeps_their_caps_as_sketch_supports() {
    let end = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    for (axis, z_up, normal, inside) in [
        (DatumAxis::Xy, false, Vec3::Z, Vec3::new(3.0, 4.0, 0.0)),
        (DatumAxis::Xz, false, Vec3::Y, Vec3::new(3.0, 0.0, -4.0)),
        (DatumAxis::Xz, true, -Vec3::Y, Vec3::new(3.0, 0.0, 4.0)),
        (DatumAxis::Yz, false, Vec3::X, Vec3::new(0.0, 3.0, 4.0)),
    ] {
        for offset in [-7.5, 19.0] {
            let origin = if z_up { Vec3::Y } else { normal } * offset;
            let base = Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane { axis, offset, z_up })),
                profile: Some(rectangle(0.0, 0.0, 12.0, 10.0)),
                depth: 5.0,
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
            });
            let join = Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(end.clone()),
                plane: None,
                profile: Some(rectangle(2.0, 3.0, 3.0, 3.0)),
                depth: 2.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
                curve_sides: vec![],
            });
            let part = Part::build(vec![base, join]).unwrap();
            let solid = &part.body(1).unwrap().solid;
            assert!((solid.volume().unwrap() - 618.0).abs() < 1e-3);
            let joined = origin + inside + normal * 6.0;
            assert_eq!(
                solid
                    .body
                    .classify_point([joined.x, joined.y, joined.z])
                    .unwrap(),
                PointClass::Inside
            );
            let projection = part.face_projection(&end).unwrap();
            assert_eq!(projection.frame.origin, origin + normal * 5.0);
            assert!(!projection.edges.is_empty());
        }
    }
}

#[test]
fn joins_and_cuts_on_stable_caps_after_base_depth_changes() {
    let top = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    for depth in [12.0, 20.0] {
        let steps = vec![
            ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(rectangle(0.0, 0.0, 60.0, 40.0)),
                depth,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![Side {
                    id: "Line-1".into(),
                    a: Vec2::ZERO,
                    b: Vec2::new(60.0, 0.0),
                }],
                circular_sides: vec![],
                curve_sides: vec![],
            },
            ExtrusionStep {
                id: 2,
                support: Some(top.clone()),
                plane: None,
                profile: Some(rectangle(40.0, 6.0, 12.0, 12.0)),
                depth: 5.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
                curve_sides: vec![],
            },
            ExtrusionStep {
                id: 3,
                support: Some(top.clone()),
                plane: None,
                profile: Some(rectangle(8.0, 8.0, 6.0, 6.0)),
                depth: 30.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Cut,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
                curve_sides: vec![],
            },
        ];
        let part = Part::build(steps.into_iter().map(Step::Extrusion).collect()).unwrap();
        let expected = (60.0 * 40.0 - 36.0) * depth + 720.0;
        assert!((part.bodies[0].solid.volume().unwrap() - expected).abs() < 1e-3);
        assert_eq!(
            part.bodies[0]
                .solid
                .body
                .classify_point([46.0, 12.0, depth + 2.0])
                .unwrap(),
            PointClass::Inside
        );
        assert_eq!(
            part.bodies[0]
                .solid
                .body
                .classify_point([10.0, 10.0, depth / 2.0])
                .unwrap(),
            PointClass::Outside
        );
        assert!(
            part.bodies[0]
                .faces
                .iter()
                .flatten()
                .any(|face| face.key.role == "side:Line-1")
        );
        assert!(
            part.bodies[0]
                .faces
                .iter()
                .flatten()
                .any(|face| face.key.feature == 2 && face.key.role == "end")
        );
    }
}

#[test]
fn extrudes_disjoint_regions_and_intersects_each_tool_with_the_target() {
    let Step::Extrusion(mut extrusion) = new_solid(2, rectangle(1.0, 1.0, 2.0, 3.0), 8.0) else {
        unreachable!()
    };
    extrusion.profiles.push(rectangle(7.0, 1.0, 2.0, 3.0));
    let mut part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 5.0),
        Step::Extrusion(extrusion),
        new_solid(3, rectangle(30.0, 30.0, 2.0, 2.0), 3.0),
    ])
    .unwrap();
    let second_extrusion = split_body_id(2, 2, 1);
    for (body_id, role) in [(2, "end:body:0"), (second_extrusion, "end:body:1")] {
        let body = part.body(body_id).unwrap();
        assert!((body.solid.volume().unwrap() - 48.0).abs() < 1e-3);
        assert_eq!(
            part.projection(&FaceKey {
                feature: 2,
                role: role.into(),
                place: Default::default()
            })
            .unwrap()
            .len(),
            4
        );
    }
    let combine = CombineStep {
        id: 4,
        target: 1,
        tools: vec![2, second_extrusion, 3],
        operation: CombineOperation::Intersect,
        offset: 0.0,
        keep_tools: false,
    };
    let expected = [1, split_body_id(1, 4, 1)];
    let preview = part.combine(&combine).unwrap();
    assert_eq!(
        preview.iter().map(|body| body.id).collect::<Vec<_>>(),
        expected
    );
    assert!(
        part.body(second_extrusion).is_ok(),
        "preview changed the inputs"
    );
    part.apply_step(Step::Combine(combine)).unwrap();
    assert_eq!(
        part.bodies.iter().map(|body| body.id).collect::<Vec<_>>(),
        expected
    );
    assert!(
        part.bodies
            .iter()
            .all(|body| (body.solid.volume().unwrap() - 30.0).abs() < 1e-3)
    );
}

#[test]
fn extrudes_with_positive_and_negative_taper_angles() {
    // 20x20 base, height 5, +45 deg flares outward to 30x30: V = 5/3 * (400 + 900 + 600)
    let outward = Part::build(vec![Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
        depth: 5.0,
        profiles: vec![],
        faces: vec![],
        taper_angle: 45.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    })])
    .unwrap();
    let expected_outward = 5.0 / 3.0 * (400.0 + 900.0 + 600.0);
    assert!((outward.body(1).unwrap().solid.volume().unwrap() - expected_outward).abs() < 1e-2);

    // 20x20 base, height 5, -45 deg tapers inward to 10x10: V = 5/3 * (400 + 100 + 200)
    let inward = Part::build(vec![Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
        depth: 5.0,
        profiles: vec![],
        faces: vec![],
        taper_angle: -45.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    })])
    .unwrap();
    let expected_inward = 5.0 / 3.0 * (400.0 + 100.0 + 200.0);
    assert!((inward.body(1).unwrap().solid.volume().unwrap() - expected_inward).abs() < 1e-2);
}

#[test]
fn suggests_extrusion_operation_from_exact_contacts() {
    let mut frame = rectangle(0.0, 0.0, 20.0, 20.0);
    frame.holes.push(rectangle(7.0, 7.0, 6.0, 6.0).outer);
    let part = Part::build(vec![
        new_solid(1, frame, 10.0),
        new_solid(2, rectangle(40.0, 0.0, 10.0, 10.0), 10.0),
    ])
    .unwrap();
    let check = |profile, offset, depth2, operation| {
        let Step::Extrusion(mut step) = new_solid(3, profile, 5.0) else {
            unreachable!()
        };
        step.extents = ExtrusionExtents {
            direction: ExtrudeDirection::Two,
            depth2,
            offset,
            ..Default::default()
        };
        step.operation = operation;
        part.extrusion_targets(step).unwrap()
    };
    let pad = || rectangle(1.0, 1.0, 2.0, 2.0);
    assert_eq!(check(pad(), 15.0, 0.0, Operation::Join), ("new", vec![]));
    assert_eq!(check(pad(), 10.0, 0.0, Operation::Join), ("join", vec![1]));
    assert_eq!(check(pad(), 2.0, 0.0, Operation::Join), ("join", vec![1]));
    assert_eq!(check(pad(), 12.0, 0.0, Operation::Cut), ("cut", vec![1]));
    assert_eq!(check(pad(), 15.0, 0.0, Operation::Cut), ("join", vec![1]));
    assert_eq!(check(pad(), 12.0, 3.0, Operation::Join), ("join", vec![1]));
    assert_eq!(
        check(rectangle(8.0, 8.0, 2.0, 2.0), 1.0, 0.0, Operation::Join),
        ("new", vec![])
    );
    assert_eq!(
        check(rectangle(41.0, 1.0, 2.0, 2.0), 10.0, 0.0, Operation::Join),
        ("join", vec![2])
    );
}

#[test]
fn extrudes_both_sides_of_the_offset_profile_plane() {
    let cases = [
        ("one", 5.0, 0.0, 0.0, 0.0, true, [3.0, -2.0], 2000.0),
        ("two", 5.0, 3.0, 0.0, 0.0, true, [6.0, -2.0], 3200.0),
        ("two", 0.0, 3.0, 0.0, 45.0, false, [0.0, 3.0], 1596.0),
        (
            "two",
            5.0,
            3.0,
            45.0,
            -45.0,
            false,
            [0.0, 8.0],
            876.0 + 9500.0 / 3.0,
        ),
        (
            "symmetric",
            5.0,
            0.0,
            45.0,
            0.0,
            false,
            [-2.0, 8.0],
            19000.0 / 3.0,
        ),
    ];
    for (direction, depth, depth2, taper, taper2, reverse, [start, end], volume) in cases {
        let mut step: ExtrusionStep = serde_json::from_value(serde_json::json!({
            "id": 1,
            "direction": direction,
            "depth": depth,
            "depth2": depth2,
            "taperAngle": taper,
            "taperAngle2": taper2,
            "offset": 3.0,
            "operation": "new",
            "reverse": reverse,
        }))
        .unwrap();
        let profile = rectangle(0.0, 0.0, 20.0, 20.0);
        step.sides = profile_line_sides(&profile);
        step.profile = Some(profile);
        let part = Part::build(vec![Step::Extrusion(step)])
            .unwrap_or_else(|err| panic!("{direction}: {err}"));
        let body = part.body(1).unwrap();
        assert_eq!(body.solid.body.solid_count().unwrap(), 1);
        let measured = body.solid.volume().unwrap();
        assert!(
            (measured - volume).abs() < 1e-2,
            "{direction}: got volume {measured}, expected {volume}"
        );
        for (role, z) in [("start", start), ("end", end)] {
            let key = FaceKey {
                feature: 1,
                role: role.into(),
                place: Default::default(),
            };
            assert!((part.face_projection(&key).unwrap().frame.origin.z - z).abs() < 1e-7);
        }
    }
}

#[test]
fn extrudes_a_spline_profile_with_taper() {
    let mut profile = rectangle(0.0, 0.0, 20.0, 20.0);
    let Seg2::Line { a, b } = profile.outer.segs[2] else {
        unreachable!()
    };
    profile.outer.segs[2] = Seg2::Cubic {
        p0: a,
        p1: a + (b - a) * (1.0 / 3.0) + Vec2::new(0.0, 4.0),
        p2: a + (b - a) * (2.0 / 3.0) + Vec2::new(0.0, 4.0),
        p3: b,
    };
    for (taper_angle, reverse) in [(-10.0, false), (10.0, false), (-10.0, true)] {
        let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(profile.clone()),
            depth: 5.0,
            profiles: vec![],
            faces: vec![],
            taper_angle,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse,
            sides: profile_line_sides(&profile),
            circular_sides: vec![],
            curve_sides: vec![],
        })])
        .unwrap_or_else(|err| panic!("Taper {taper_angle}: {err}"));
        let solid = &part.body(1).unwrap().solid;
        // The straight volume is (400 + 40) * 5, including the area under the cubic.
        assert!((solid.volume().unwrap() - 2200.0) * taper_angle > 0.0);
        solid.mesh().unwrap();
        let cap = part
            .face_projection(&FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default(),
            })
            .unwrap();
        let cap_height = if reverse { -5.0 } else { 5.0 };
        assert!((cap.frame.origin.z - cap_height).abs() < 1e-6);
    }
}

#[test]
fn extrudes_a_body_face_directly_with_taper() {
    let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
    profile.holes.push(Loop2 {
        segs: vec![Seg2::Arc {
            center: Vec2::new(18.0, 20.0),
            radius: 5.0,
            start: 0.0,
            sweep: -std::f64::consts::TAU,
        }],
    });
    let top = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let part = Part::build(vec![
        new_solid(1, profile, 12.0),
        Step::Extrusion(ExtrusionStep {
            id: 2,
            support: Some(top),
            plane: None,
            profile: None,
            depth: 4.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: -15.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Join,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        }),
    ])
    .unwrap();
    let base_vol = (2400.0 - 25.0 * std::f64::consts::PI) * 12.0;
    let total_vol = part.body(1).unwrap().solid.volume().unwrap();
    assert!(total_vol > base_vol);
    assert!(total_vol < base_vol + (2400.0 - 25.0 * std::f64::consts::PI) * 4.0);
    // All 4 tilted side faces plus the end cap of the direct face extrusion should be named.
    let feature_two_faces: Vec<_> = part
        .body(1)
        .unwrap()
        .faces
        .iter()
        .flatten()
        .filter(|face| face.key.feature == 2)
        .collect();
    assert!(
        feature_two_faces.iter().any(|face| face.key.role == "end"),
        "end cap missing"
    );
    let side_count = feature_two_faces
        .iter()
        .filter(|face| face.key.role.starts_with("side:"))
        .count();
    assert_eq!(
        side_count, 4,
        "expected 4 named tapered side faces, got {side_count}"
    );
}

#[test]
fn joining_three_rings_keeps_one_contact_arc_per_cylinder() {
    use std::f64::consts::{FRAC_PI_2, FRAC_PI_6, TAU};

    // Each corner of the plate wraps around a ring through 240 degrees.
    let corners = [
        (Vec2::new(0.0, 30.0 * 3.0_f64.sqrt()), FRAC_PI_6),
        (Vec2::new(-30.0, 0.0), 5.0 * FRAC_PI_6),
        (Vec2::new(30.0, 0.0), -FRAC_PI_2),
    ];
    let arc = |center, start, sweep| Seg2::Arc {
        center,
        radius: 10.0,
        start,
        sweep,
    };
    let mut segs = Vec::new();
    let mut rings = Vec::new();
    for (i, (center, start)) in corners.into_iter().enumerate() {
        let (next, angle) = corners[(i + 1) % corners.len()];
        let offset = Vec2::new(10.0 * angle.cos(), 10.0 * angle.sin());
        segs.push(arc(center, start, -2.0 * TAU / 3.0));
        segs.push(Seg2::Line {
            a: center + offset,
            b: next + offset,
        });
        rings.push(Region2 {
            outer: Loop2 {
                segs: vec![arc(center, start, TAU)],
            },
            holes: vec![circle_loop(center.x, center.y, 5.0, false)],
        });
    }
    let plate = Region2 {
        outer: Loop2 { segs },
        holes: vec![],
    };
    let Step::Extrusion(mut join) = new_solid(2, rings.pop().unwrap(), 15.0) else {
        unreachable!()
    };
    join.profiles = rings;
    join.operation = Operation::Join;
    join.target = Some(1);
    let part = Part::build(vec![new_solid(1, plate, 10.0), Step::Extrusion(join)]).unwrap();
    let (record, _) = part.body(1).unwrap().solid.body.to_record().unwrap();
    for (center, _) in corners {
        let expected = Vec3::new(center.x, center.y, 10.0);
        let count = record
            .edges
            .iter()
            .filter_map(edge_arc_center)
            .filter(|c| magnitude(*c - expected) < 1e-6)
            .count();
        assert_eq!(count, 1);
    }
}

#[test]
fn extrudes_multiple_profiles_in_one_operation() {
    let top = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 60.0, 40.0), 10.0),
        Step::Extrusion(ExtrusionStep {
            id: 2,
            support: Some(top),
            plane: None,
            profile: None,
            profiles: vec![
                rectangle(5.0, 5.0, 10.0, 10.0),
                rectangle(35.0, 15.0, 12.0, 8.0),
            ],
            faces: vec![],
            depth: 5.0,
            taper_angle: -15.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Join,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        }),
    ])
    .unwrap();
    let base_vol = 60.0 * 40.0 * 10.0;
    let straight_add = (100.0 + 96.0) * 5.0;
    let vol = part.body(1).unwrap().solid.volume().unwrap();
    assert!(vol > base_vol);
    assert!(vol < base_vol + straight_add);
}

#[test]
fn extrudes_tapered_arcs_holes_tilted_planes_and_touching_profiles() {
    use std::f64::consts::{FRAC_PI_2, PI};

    // 1. Rounded rectangle (lines + arcs) with positive and negative taper.
    let (w, h, r, depth) = (40.0_f64, 30.0_f64, 5.0_f64, 10.0_f64);
    let rounded = Region2 {
        outer: Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(r, 0.0),
                    b: Vec2::new(w - r, 0.0),
                },
                Seg2::Arc {
                    center: Vec2::new(w - r, r),
                    radius: r,
                    start: -FRAC_PI_2,
                    sweep: FRAC_PI_2,
                },
                Seg2::Line {
                    a: Vec2::new(w, r),
                    b: Vec2::new(w, h - r),
                },
                Seg2::Arc {
                    center: Vec2::new(w - r, h - r),
                    radius: r,
                    start: 0.0,
                    sweep: FRAC_PI_2,
                },
                Seg2::Line {
                    a: Vec2::new(w - r, h),
                    b: Vec2::new(r, h),
                },
                Seg2::Arc {
                    center: Vec2::new(r, h - r),
                    radius: r,
                    start: FRAC_PI_2,
                    sweep: FRAC_PI_2,
                },
                Seg2::Line {
                    a: Vec2::new(0.0, h - r),
                    b: Vec2::new(0.0, r),
                },
                Seg2::Arc {
                    center: Vec2::new(r, r),
                    radius: r,
                    start: PI,
                    sweep: FRAC_PI_2,
                },
            ],
        },
        holes: vec![],
    };
    let base_area = w * h - (4.0 - PI) * r * r;
    let base_perim = 2.0 * (w + h - 4.0 * r) + 2.0 * PI * r;
    for taper_angle in [-10.0_f64, 10.0_f64] {
        let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rounded.clone()),
            depth,
            profiles: vec![],
            faces: vec![],
            taper_angle,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })])
        .unwrap();
        let d = depth * taper_angle.to_radians().tan();
        // Parallel offset of a convex rounded rectangle by `s`: A(s) = A0 + P0*s + pi*s^2
        let expected = depth * (base_area + 0.5 * base_perim * d + (PI / 3.0) * d * d);
        let solid = &part.body(1).unwrap().solid;
        let measured = solid.volume().unwrap();
        assert!(
            (measured - expected).abs() < 1e-3,
            "rounded taper {taper_angle}: got {measured}, expected {expected}"
        );
        solid.mesh().unwrap();
    }

    // 2. Rectangle with circular hole: hole tapers opposite to the outer wall.
    let mut with_hole = rectangle(0.0, 0.0, 60.0, 40.0);
    with_hole.holes.push(Loop2 {
        segs: vec![
            Seg2::Arc {
                center: Vec2::new(30.0, 20.0),
                radius: 8.0,
                start: 0.0,
                sweep: -PI,
            },
            Seg2::Arc {
                center: Vec2::new(30.0, 20.0),
                radius: 8.0,
                start: -PI,
                sweep: -PI,
            },
        ],
    });
    for taper_angle in [-10.0_f64, 10.0_f64] {
        let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(with_hole.clone()),
            depth,
            profiles: vec![],
            faces: vec![],
            taper_angle,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })])
        .unwrap();
        let d = depth * taper_angle.to_radians().tan();
        // Parallel offset of a WxH rectangle by `s`: A(s) = W*H + 2*(W+H)*s + 4*s^2
        let outer_vol = depth * (60.0 * 40.0 + (60.0 + 40.0) * d + (4.0 / 3.0) * d * d);
        let r0 = 8.0_f64;
        let r1 = r0 - d;
        let hole_vol = (PI * depth / 3.0) * (r0 * r0 + r0 * r1 + r1 * r1);
        let expected = outer_vol - hole_vol;
        let measured = part.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (measured - expected).abs() < 1e-3,
            "hole taper {taper_angle}: got {measured}, expected {expected}"
        );
    }

    // 3. Gently tilted plane (5 deg from XY, where |normal.z| > 0.98) must keep exact normal.
    let tilt = 5.0_f64.to_radians();
    let tilted_plane = Plane {
        origin: Vec3::new(1.0, 2.0, 3.0),
        x: Vec3::new(tilt.cos(), 0.0, tilt.sin()),
        y: Vec3::new(0.0, 1.0, 0.0),
    };
    let tilted_normal = cross(tilted_plane.x, tilted_plane.y);
    let tilted = Part::build(vec![Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: Some(ProfilePlane::Frame(tilted_plane)),
        profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
        depth: 10.0,
        profiles: vec![],
        faces: vec![],
        taper_angle: -10.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    })])
    .unwrap();
    let top_side = 20.0 - 2.0 * 10.0 * 10.0_f64.to_radians().tan();
    let expected_tilted = 10.0 / 3.0 * (400.0 + top_side * top_side + 20.0 * top_side);
    let measured_tilted = tilted.body(1).unwrap().solid.volume().unwrap();
    assert!((measured_tilted - expected_tilted).abs() < 1e-3);
    let cap = tilted
        .face_projection(&FaceKey {
            feature: 1,
            role: "end".into(),
            place: Default::default(),
        })
        .unwrap();
    let expected_origin = tilted_plane.origin + tilted_normal * 10.0;
    assert!(magnitude(cap.frame.origin - expected_origin) < 1e-6);

    // 4. Touching/overlapping multi-profiles unite into one solid with exact volume.
    let merged = Part::build(vec![Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: None,
        profiles: vec![
            rectangle(0.0, 0.0, 10.0, 20.0),
            rectangle(10.0, 0.0, 10.0, 20.0),
        ],
        faces: vec![],
        depth: 5.0,
        taper_angle: -45.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    })])
    .unwrap();
    assert_eq!(merged.bodies.len(), 1);
    let expected_merged = 5.0 / 3.0 * (400.0 + 100.0 + 200.0);
    assert!((merged.body(1).unwrap().solid.volume().unwrap() - expected_merged).abs() < 1e-2);
}

#[test]
fn extruding_example_box_with_split_circular_hole_produces_single_cylinder_face() {
    use std::f64::consts::{PI, TAU};
    let split_hole = Loop2 {
        segs: vec![
            Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: 0.0,
                sweep: -PI,
            },
            Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: PI,
                sweep: -PI,
            },
        ],
    };
    let whole_hole = Loop2 {
        segs: vec![Seg2::Arc {
            center: Vec2::new(18.0, 20.0),
            radius: 5.0,
            start: 0.0,
            sweep: -TAU,
        }],
    };
    let expected_volume = (60.0 * 40.0 - PI * 25.0) * 12.0;
    for hole in [split_hole, whole_hole] {
        let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
        profile.holes.push(hole);
        let part = Part::build(vec![new_solid(1, profile, 12.0)]).unwrap();
        let body = part.body(1).unwrap();
        let volume = body.solid.volume().unwrap();
        assert!((volume - expected_volume).abs() < 1e-3);
        assert!(body.solid.body.is_manifold_solid().unwrap());
        assert!(
            body.solid
                .body
                .check(solidcore_ops::CheckLevel::Geometry)
                .unwrap()
                .is_valid()
        );
        let (record, _) = body.solid.body.to_record().unwrap();
        assert_eq!(
            record.faces.len(),
            7,
            "expected 6 box faces + 1 whole cylinder face"
        );
        let cylinder_faces = record
            .faces
            .iter()
            .filter(|face| matches!(face.surface, Surface::Cylinder { .. }))
            .count();
        assert_eq!(
            cylinder_faces, 1,
            "hole wall must be one analytic cylinder face"
        );
        let circle_edges = record
            .edges
            .iter()
            .filter(|edge| matches!(edge.curve, Curve::Circle { .. }))
            .count();
        assert_eq!(
            circle_edges, 2,
            "expected one full top rim and one full bottom rim"
        );
        assert!(part.step().unwrap().contains("CYLINDRICAL_SURFACE"));
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());

        // Verify filleting and chamfering the single circular rim work cleanly.
        let top_rim = record
            .edges
            .iter()
            .zip(body.edge_keys(&record))
            .find_map(|(edge, key)| {
                let is_circle = matches!(edge.curve, Curve::Circle { .. });
                let on_top = edge
                    .vertices
                    .iter()
                    .all(|&v| (record.vertices[v as usize].point[2] - 12.0).abs() < 1e-6);
                (is_circle && on_top).then_some(key).flatten()
            })
            .expect("top circular rim edge");
        let filleted = body
            .fillet(
                &FilletStep {
                    id: 2,
                    edges: vec![FilletEdge {
                        body: 1,
                        edge: top_rim.clone(),
                    }],
                    parameters: FilletParameters::Constant { radius: 1.0 },
                    tangent_chain: false,
                    corner_type: FilletCornerType::RollingBall,
                },
                &[&top_rim],
            )
            .unwrap()
            .0
            .unwrap();
        assert!(filleted.body.solid.volume().unwrap() < volume);
        let chamfered = body
            .chamfer(
                &ChamferStep {
                    id: 2,
                    edges: vec![FilletEdge {
                        body: 1,
                        edge: top_rim.clone(),
                    }],
                    parameters: ChamferParameters::EqualDistance { distance: 1.0 },
                    tangent_chain: false,
                    corner_type: ChamferCornerType::Miter,
                },
                &[&top_rim],
            )
            .unwrap()
            .0
            .unwrap();
        assert!(chamfered.body.solid.volume().unwrap() < volume);
    }
}

#[test]
fn extrudes_intersect_with_target_body() {
    // Base box 20x20x10 at [0,20] x [0,20] x [0,10]
    // Intersecting extrusion 20x20x10 at [10,30] x [0,20] x [0,10] => overlap 10x20x10 = 2000
    let part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0),
        Step::Extrusion(ExtrusionStep {
            id: 2,
            support: None,
            plane: None,
            profile: Some(rectangle(10.0, 0.0, 20.0, 20.0)),
            profiles: vec![],
            faces: vec![],
            depth: 10.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Intersect,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        }),
    ])
    .unwrap();
    let vol = part.body(1).unwrap().solid.volume().unwrap();
    assert!((vol - 2000.0).abs() < 1e-3, "intersect volume={vol}");

    // Reverse intersect from top cap (z=10) downward by 4mm over [5,15] x [5,15] => 10x10x4 = 400
    let reversed = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0),
        Step::Extrusion(ExtrusionStep {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default(),
            }),
            plane: None,
            profile: Some(rectangle(5.0, 5.0, 10.0, 10.0)),
            profiles: vec![],
            faces: vec![],
            depth: 4.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Intersect,
            target: Some(1),
            reverse: true,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        }),
    ])
    .unwrap();
    let rev_vol = reversed.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (rev_vol - 400.0).abs() < 1e-3,
        "reversed intersect volume={rev_vol}"
    );
}

#[test]
fn extrudes_a_chamfer_face() {
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    // Verify outward normal orientation on opposite edges (top-front and bottom-back).
    for (target_y, target_z, expected_out) in [
        (0.0, 12.0, unit(Vec3::new(0.0, -1.0, 1.0)).unwrap()),
        (20.0, 0.0, unit(Vec3::new(0.0, 1.0, -1.0)).unwrap()),
    ] {
        let edge_key = body
            .edge_keys(&record)
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let matches = record.edges[i].vertices.iter().all(|&j| {
                    let [_, y, z] = record.vertices[j as usize].point;
                    (y - target_y).abs() < 1e-6 && (z - target_z).abs() < 1e-6
                });
                if matches { key } else { None }
            })
            .expect("box edge");

        let make_chamfer = || {
            Step::Chamfer(ChamferStep {
                id: 2,
                edges: vec![FilletEdge {
                    body: 1,
                    edge: edge_key.clone(),
                }],
                parameters: ChamferParameters::EqualDistance { distance: 2.0 },
                tangent_chain: false,
                corner_type: ChamferCornerType::Miter,
            })
        };
        let chamfered = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
            make_chamfer(),
        ])
        .unwrap();
        let cbody = chamfered.body(1).unwrap();
        let bevel_axis = cbody
            .face_axes
            .iter()
            .flatten()
            .find(|axis| axis.key.feature == 2 && axis.planar)
            .expect("chamfer bevel planar face axis");
        assert!(
            dot(bevel_axis.direction, expected_out) > 0.999,
            "chamfer face normal at ({target_y}, {target_z}) should point outward {:?}, got {:?}",
            expected_out,
            bevel_axis.direction
        );
        let proj = chamfered.face_projection(&bevel_axis.key).unwrap();
        assert!(
            proj.region.is_some(),
            "chamfer face should produce a projected region"
        );

        let chamfered_vol = cbody.solid.volume().unwrap();
        let extruded = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
            make_chamfer(),
            Step::Extrusion(ExtrusionStep {
                id: 3,
                support: None,
                plane: None,
                profile: None,
                depth: 5.0,
                profiles: vec![],
                faces: vec![bevel_axis.key.clone()],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
                curve_sides: vec![],
            }),
        ])
        .unwrap();
        let vol = extruded.body(1).unwrap().solid.volume().unwrap();
        let expected = chamfered_vol + 300.0 * std::f64::consts::SQRT_2;
        assert!(
            (vol - expected).abs() < 1e-2,
            "at ({target_y}, {target_z}): vol={vol}, expected={expected}"
        );
    }
}

#[test]
fn extrudes_multiple_regions_with_collinear_zero_handle_cubics() {
    // Two adjacent rectangles sharing x = 10, where the shared and outer edges use
    // straight cubic Béziers with zero endpoint handles (p1 == p0, p2 == p3, or one-sided).
    let left = Region2 {
        outer: Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(10.0, 0.0),
                },
                Seg2::Cubic {
                    p0: Vec2::new(10.0, 0.0),
                    p1: Vec2::new(10.0, 0.0),
                    p2: Vec2::new(10.0, 10.0),
                    p3: Vec2::new(10.0, 10.0),
                },
                Seg2::Cubic {
                    p0: Vec2::new(10.0, 10.0),
                    p1: Vec2::new(7.5, 10.0),
                    p2: Vec2::new(0.0, 10.0),
                    p3: Vec2::new(0.0, 10.0),
                },
                Seg2::Line {
                    a: Vec2::new(0.0, 10.0),
                    b: Vec2::new(0.0, 0.0),
                },
            ],
        },
        holes: vec![],
    };
    let right = Region2 {
        outer: Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(10.0, 0.0),
                    b: Vec2::new(20.0, 0.0),
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 0.0),
                    b: Vec2::new(20.0, 10.0),
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 10.0),
                    b: Vec2::new(10.0, 10.0),
                },
                Seg2::Cubic {
                    p0: Vec2::new(10.0, 10.0),
                    p1: Vec2::new(10.0, 10.0),
                    p2: Vec2::new(10.0, 0.0),
                    p3: Vec2::new(10.0, 0.0),
                },
            ],
        },
        holes: vec![],
    };
    let step = Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: None,
        profiles: vec![left, right],
        faces: vec![],
        depth: 5.0,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    });
    let part = Part::build(vec![step]).unwrap();
    let body = part.body(1).unwrap();
    assert!(body.solid.body.is_manifold_solid().unwrap());
    assert!((body.solid.volume().unwrap() - 1000.0).abs() < 1e-3);
    assert!(!body.solid.mesh().unwrap().triangles.is_empty());
}
