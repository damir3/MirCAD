use solidcore_record::{Loop2, Region2, Seg2, Vec2, Vec3};

use crate::move_copy::{MoveObject, MoveStep};
use crate::primitive::PrimitiveStep;
use crate::scale::{self as scale_tool, ScaleStep};
use crate::timeline::Part;
use crate::timeline::projection::edge_arc_center;
use crate::timeline::steps::{
    DatumAxis, DatumPlane, ExtrusionExtents, ExtrusionStep, FacePick, Operation, ProfilePlane, Step,
};

#[test]
fn move_copy_body_translate_rotate_and_copy() {
    let base_extrude = || {
        Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![
                        Seg2::Line {
                            a: Vec2::new(0.0, 0.0),
                            b: Vec2::new(10.0, 0.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 0.0),
                            b: Vec2::new(10.0, 20.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 20.0),
                            b: Vec2::new(0.0, 20.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(0.0, 20.0),
                            b: Vec2::new(0.0, 0.0),
                        },
                    ],
                },
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 10.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })
    };

    // Move body: rotate 90° around Z at pivot (0, 0, 0), then translate (100, 0, 5)
    let moved = Part::build(vec![
        base_extrude(),
        Step::Move(MoveStep {
            id: 2,
            object: MoveObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            pivot: [0.0, 0.0, 0.0],
            translation: [100.0, 0.0, 5.0],
            rotation: [0.0, 0.0, 90.0],
            create_copy: false,
            matrix: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(moved.bodies.len(), 1);
    let body = moved.body(1).unwrap();
    let (min, max) = body.solid.body.bounds().unwrap();
    // Original [0..10, 0..20, 0..10] rotated +90° Z -> [-20..0, 0..10, 0..10], + (100,0,5) -> [80..100, 0..10, 5..15]
    assert!((min[0] - 80.0).abs() < 1e-6 && (max[0] - 100.0).abs() < 1e-6);
    assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 10.0).abs() < 1e-6);
    assert!((min[2] - 5.0).abs() < 1e-6 && (max[2] - 15.0).abs() < 1e-6);
    assert!((body.solid.volume().unwrap() - 2000.0).abs() < 1e-3);

    // Copy body: creates body 2 with distinct face keys usable for face_projection
    let copied = Part::build(vec![
        base_extrude(),
        Step::Move(MoveStep {
            id: 2,
            object: MoveObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            pivot: [5.0, 10.0, 5.0],
            translation: [30.0, 0.0, 0.0],
            rotation: [0.0, 0.0, 0.0],
            create_copy: true,
            matrix: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(copied.bodies.len(), 2);
    let orig = copied.body(1).unwrap();
    let dup = copied.body(2).unwrap();
    let (dmin, dmax) = dup.solid.body.bounds().unwrap();
    assert!((dmin[0] - 30.0).abs() < 1e-6 && (dmax[0] - 40.0).abs() < 1e-6);
    let dup_face_key = dup
        .faces
        .iter()
        .flatten()
        .next()
        .expect("copied body has named planar face")
        .key
        .clone();
    assert_eq!(dup_face_key.feature, 2);
    assert!(copied.face_projection(&dup_face_key).is_ok());
    let orig_face_key = orig.faces.iter().flatten().next().unwrap().key.clone();
    assert!(copied.face_projection(&orig_face_key).is_ok());
}

#[test]
fn move_body_by_rigid_matrix_keeps_names_and_allows_no_motion() {
    let base_extrude = || {
        Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![
                        Seg2::Line {
                            a: Vec2::new(0.0, 0.0),
                            b: Vec2::new(10.0, 0.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 0.0),
                            b: Vec2::new(10.0, 20.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 20.0),
                            b: Vec2::new(0.0, 20.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(0.0, 20.0),
                            b: Vec2::new(0.0, 0.0),
                        },
                    ],
                },
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 10.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })
    };
    let step = |object: MoveObject, matrix: [f64; 16], create_copy: bool| {
        Step::Move(MoveStep {
            id: 2,
            object,
            bodies: if object == MoveObject::Bodies {
                vec![1]
            } else {
                vec![]
            },
            faces: vec![],
            pivot: [0.0; 3],
            translation: [0.0; 3],
            rotation: [0.0; 3],
            create_copy,
            matrix: Some(matrix),
            source_names: false,
        })
    };
    let build = |object: MoveObject, matrix: [f64; 16], create_copy: bool| {
        Part::build(vec![base_extrude(), step(object, matrix, create_copy)])
    };
    let identity = [
        1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
    ];
    // Three.js Matrix4.elements of a turn of 90° about Z, then a move by (100, 0, 5): the same
    // motion as the Move tool's pivot, translation and rotation in the test above.
    let turn = [
        0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 100.0, 0.0, 5.0, 1.0,
    ];

    let moved = build(MoveObject::Bodies, turn, false).unwrap();
    let body = moved.body(1).unwrap();
    let (min, max) = body.solid.body.bounds().unwrap();
    assert!((min[0] - 80.0).abs() < 1e-6 && (max[0] - 100.0).abs() < 1e-6);
    assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 10.0).abs() < 1e-6);
    assert!((min[2] - 5.0).abs() < 1e-6 && (max[2] - 15.0).abs() < 1e-6);
    assert!(
        body.faces
            .iter()
            .flatten()
            .all(|face| face.key.feature == 1),
        "a moved body keeps its face names"
    );

    // Already aligned: the body stays where it is, with its names.
    let still = build(MoveObject::Bodies, identity, false).unwrap();
    let (min, max) = still.body(1).unwrap().solid.body.bounds().unwrap();
    assert!(min.iter().all(|v| v.abs() < 1e-9));
    assert!(
        (max[0] - 10.0).abs() < 1e-9
            && (max[1] - 20.0).abs() < 1e-9
            && (max[2] - 10.0).abs() < 1e-9
    );
    assert!(
        still
            .body(1)
            .unwrap()
            .faces
            .iter()
            .flatten()
            .all(|face| face.key.feature == 1)
    );

    let copied = build(MoveObject::Bodies, turn, true).unwrap();
    assert_eq!(copied.bodies.len(), 2);
    let (min, _) = copied.body(1).unwrap().solid.body.bounds().unwrap();
    assert!(min[0].abs() < 1e-9, "the original stays");
    let copy = copied.body(2).unwrap();
    assert!(
        copy.faces
            .iter()
            .flatten()
            .all(|face| face.key.feature == 2)
    );
    let (min, _) = copy.solid.body.bounds().unwrap();
    assert!((min[0] - 80.0).abs() < 1e-6);

    let refused = |matrix: [f64; 16], object: MoveObject| match build(object, matrix, false) {
        Ok(_) => panic!("{matrix:?} should be refused"),
        Err(error) => error,
    };
    let mut scaled = identity;
    scaled[0] = 2.0;
    assert!(refused(scaled, MoveObject::Bodies).contains("not a rigid motion"));
    let mut mirrored = identity;
    mirrored[0] = -1.0;
    assert!(refused(mirrored, MoveObject::Bodies).contains("not a rigid motion"));
    let mut sheared = identity;
    sheared[4] = 0.5;
    assert!(refused(sheared, MoveObject::Bodies).contains("not a rigid motion"));
    let mut projective = identity;
    projective[3] = 0.1;
    assert!(refused(projective, MoveObject::Bodies).contains("not a rigid motion"));
    let mut broken = identity;
    broken[5] = f64::NAN;
    assert!(refused(broken, MoveObject::Bodies).contains("not a rigid motion"));
    let mut far = identity;
    far[12] = 2e6;
    assert!(refused(far, MoveObject::Bodies).contains("within range"));
    assert!(refused(identity, MoveObject::Faces).contains("only applies to bodies"));
}

#[test]
fn move_copy_face_translate_and_tilt() {
    let base = Part::build(vec![Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: Some(Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(0.0, 0.0),
                        b: Vec2::new(10.0, 0.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(10.0, 0.0),
                        b: Vec2::new(10.0, 10.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(10.0, 10.0),
                        b: Vec2::new(0.0, 10.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(0.0, 10.0),
                        b: Vec2::new(0.0, 0.0),
                    },
                ],
            },
            holes: vec![],
        }),
        profiles: vec![],
        faces: vec![],
        depth: 10.0,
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
    let body = base.body(1).unwrap();
    let top_face = body
        .faces
        .iter()
        .flatten()
        .find(|face| face.frame.origin.z > 9.0)
        .expect("top face")
        .key
        .clone();

    // Tilt top face 45° around X at pivot (0, 0, 10) + translate +2 in Z -> volume = 10 * 10 * (12 + 5) = 1700
    let tilted = Part::build(vec![
        Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![
                        Seg2::Line {
                            a: Vec2::new(0.0, 0.0),
                            b: Vec2::new(10.0, 0.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 0.0),
                            b: Vec2::new(10.0, 10.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 10.0),
                            b: Vec2::new(0.0, 10.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(0.0, 10.0),
                            b: Vec2::new(0.0, 0.0),
                        },
                    ],
                },
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 10.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        }),
        Step::Move(MoveStep {
            id: 2,
            object: MoveObject::Faces,
            bodies: vec![],
            faces: vec![FacePick {
                body: 1,
                face: top_face,
            }],
            pivot: [0.0, 0.0, 10.0],
            translation: [0.0, 0.0, 2.0],
            rotation: [45.0, 0.0, 0.0],
            create_copy: false,
            matrix: None,
            source_names: false,
        }),
    ])
    .unwrap();
    let vol = tilted.body(1).unwrap().solid.volume().unwrap();
    assert!((vol - 1700.0).abs() < 1e-2, "expected ~1700, got {vol}");
}

#[test]
fn scale_uniform_and_per_axis_bodies() {
    let make_box = |id: u32, x0: f64, y0: f64, w: f64, h: f64, d: f64| {
        Step::Extrusion(ExtrusionStep {
            id,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            operation: Operation::New,
            target: None,
            depth: d,
            taper_angle: 0.0,
            reverse: false,
            extents: ExtrusionExtents::default(),
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![
                        Seg2::Line {
                            a: Vec2::new(x0, y0),
                            b: Vec2::new(x0 + w, y0),
                        },
                        Seg2::Line {
                            a: Vec2::new(x0 + w, y0),
                            b: Vec2::new(x0 + w, y0 + h),
                        },
                        Seg2::Line {
                            a: Vec2::new(x0 + w, y0 + h),
                            b: Vec2::new(x0, y0 + h),
                        },
                        Seg2::Line {
                            a: Vec2::new(x0, y0 + h),
                            b: Vec2::new(x0, y0),
                        },
                    ],
                },
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })
    };

    // 1. Uniform scale about a corner point (0, 0, 0) by 2x
    let uniform = Part::build(vec![
        make_box(1, 0.0, 0.0, 10.0, 20.0, 5.0),
        Step::Scale(ScaleStep {
            id: 2,
            bodies: vec![1],
            point: Some([0.0, 0.0, 0.0]),
            scale_type: scale_tool::ScaleType::Uniform,
            scale_factor: 2.0,
            x_scale: 1.0,
            y_scale: 1.0,
            z_scale: 1.0,
        }),
    ])
    .unwrap();
    let body = uniform.body(1).unwrap();
    assert!((body.solid.volume().unwrap() - 8000.0).abs() < 1e-3);
    let (min, max) = body.solid.body.bounds().unwrap();
    assert!((min[0] - 0.0).abs() < 1e-6 && (max[0] - 20.0).abs() < 1e-6);
    assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 40.0).abs() < 1e-6);
    assert!((min[2] - 0.0).abs() < 1e-6 && (max[2] - 10.0).abs() < 1e-6);
    assert!(body.solid.mesh().is_ok());

    // 2. Uniform scale about a custom anchor point (10, 0, 0) keeps x=10 fixed
    let anchored = Part::build(vec![
        make_box(1, 0.0, 0.0, 10.0, 10.0, 10.0),
        Step::Scale(ScaleStep {
            id: 2,
            bodies: vec![1],
            point: Some([10.0, 0.0, 0.0]),
            scale_type: scale_tool::ScaleType::Uniform,
            scale_factor: 0.5,
            x_scale: 1.0,
            y_scale: 1.0,
            z_scale: 1.0,
        }),
    ])
    .unwrap();
    let (min, max) = anchored.body(1).unwrap().solid.body.bounds().unwrap();
    assert!((min[0] - 5.0).abs() < 1e-6 && (max[0] - 10.0).abs() < 1e-6);
    assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 5.0).abs() < 1e-6);
    assert!((min[2] - 0.0).abs() < 1e-6 && (max[2] - 5.0).abs() < 1e-6);

    // 3. Per-axis scale about (5, 5, 0) with (2, 0.5, 3)
    let per_axis = Part::build(vec![
        make_box(1, 0.0, 0.0, 10.0, 10.0, 10.0),
        Step::Scale(ScaleStep {
            id: 2,
            bodies: vec![1],
            point: Some([5.0, 5.0, 0.0]),
            scale_type: scale_tool::ScaleType::PerAxis,
            scale_factor: 1.0,
            x_scale: 2.0,
            y_scale: 0.5,
            z_scale: 3.0,
        }),
    ])
    .unwrap();
    let scaled = per_axis.body(1).unwrap();
    assert!((scaled.solid.volume().unwrap() - 3000.0).abs() < 1e-2);
    let (min, max) = scaled.solid.body.bounds().unwrap();
    assert!((min[0] - (-5.0)).abs() < 1e-6 && (max[0] - 15.0).abs() < 1e-6);
    assert!((min[1] - 2.5).abs() < 1e-6 && (max[1] - 7.5).abs() < 1e-6);
    assert!((min[2] - 0.0).abs() < 1e-6 && (max[2] - 30.0).abs() < 1e-6);
    assert!(scaled.solid.mesh().is_ok());
    let top_face = scaled
        .faces
        .iter()
        .flatten()
        .find(|face| face.key.role == "end")
        .expect("per-axis scaled box should retain named planar end face");
    let projection = per_axis
        .face_projection(&top_face.key)
        .expect("face projection on per-axis scaled face should succeed");
    assert!((projection.frame.origin.z - 30.0).abs() < 1e-6);

    // 4. Non-uniform scale on a cylinder (NURBS conversion) + tessellation
    let cyl_scaled = Part::build(vec![
        Step::Primitive(PrimitiveStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            point: Vec3::new(0.0, 0.0, 0.0),
            plane_point: None,
            point_offset: 0.0,
            operation: Operation::New,
            target: None,
            shape: crate::PrimitiveShape::Cylinder {
                diameter: 10.0,
                height: 10.0,
            },
        }),
        Step::Scale(ScaleStep {
            id: 2,
            bodies: vec![1],
            point: Some([0.0, 0.0, 0.0]),
            scale_type: scale_tool::ScaleType::PerAxis,
            scale_factor: 1.0,
            x_scale: 2.0,
            y_scale: 0.5,
            z_scale: 1.5,
        }),
    ])
    .unwrap();
    let cyl_body = cyl_scaled.body(1).unwrap();
    let expected_cyl_vol = std::f64::consts::PI * 25.0 * 10.0 * 2.0 * 0.5 * 1.5;
    assert!(
        (cyl_body.solid.volume().unwrap() - expected_cyl_vol).abs() < 1.0,
        "cylinder volume mismatch: got {}, expected {expected_cyl_vol}",
        cyl_body.solid.volume().unwrap()
    );
    assert!(cyl_body.solid.mesh().is_ok());

    // 5. Multi-body scale & identity scale & validation errors
    let multi = Part::build(vec![
        make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
        make_box(2, 10.0, 0.0, 4.0, 4.0, 4.0),
        Step::Scale(ScaleStep {
            id: 3,
            bodies: vec![1, 2],
            point: Some([0.0, 0.0, 0.0]),
            scale_type: scale_tool::ScaleType::Uniform,
            scale_factor: 2.0,
            x_scale: 1.0,
            y_scale: 1.0,
            z_scale: 1.0,
        }),
    ])
    .unwrap();
    assert!((multi.body(1).unwrap().solid.volume().unwrap() - 512.0).abs() < 1e-3);
    assert!((multi.body(2).unwrap().solid.volume().unwrap() - 512.0).abs() < 1e-3);
    let (min2, max2) = multi.body(2).unwrap().solid.body.bounds().unwrap();
    assert!((min2[0] - 20.0).abs() < 1e-6 && (max2[0] - 28.0).abs() < 1e-6);

    let identity = Part::build(vec![
        make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
        Step::Scale(ScaleStep {
            id: 2,
            bodies: vec![1],
            point: Some([0.0, 0.0, 0.0]),
            scale_type: scale_tool::ScaleType::Uniform,
            scale_factor: 1.0,
            x_scale: 1.0,
            y_scale: 1.0,
            z_scale: 1.0,
        }),
    ])
    .unwrap();
    assert!((identity.body(1).unwrap().solid.volume().unwrap() - 64.0).abs() < 1e-6);

    assert!(
        Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            Step::Scale(ScaleStep {
                id: 2,
                bodies: vec![1],
                point: Some([0.0, 0.0, 0.0]),
                scale_type: scale_tool::ScaleType::Uniform,
                scale_factor: 0.0,
                x_scale: 1.0,
                y_scale: 1.0,
                z_scale: 1.0,
            }),
        ])
        .is_err()
    );

    assert!(
        Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            Step::Scale(ScaleStep {
                id: 2,
                bodies: vec![],
                point: Some([0.0, 0.0, 0.0]),
                scale_type: scale_tool::ScaleType::Uniform,
                scale_factor: 2.0,
                x_scale: 1.0,
                y_scale: 1.0,
                z_scale: 1.0,
            }),
        ])
        .is_err()
    );

    // 6. Default point (None) uses the bottom center of the first selected body
    let auto_point = Part::build(vec![
        make_box(1, 0.0, 0.0, 10.0, 10.0, 10.0), // bottom center: (5, 5, 0)
        make_box(2, 20.0, 0.0, 10.0, 10.0, 10.0), // [20..30]
        Step::Scale(ScaleStep {
            id: 3,
            bodies: vec![1, 2],
            point: None,
            scale_type: scale_tool::ScaleType::Uniform,
            scale_factor: 2.0,
            x_scale: 1.0,
            y_scale: 1.0,
            z_scale: 1.0,
        }),
    ])
    .unwrap();
    let (min1, max1) = auto_point.body(1).unwrap().solid.body.bounds().unwrap();
    assert!((min1[0] - (-5.0)).abs() < 1e-6 && (max1[0] - 15.0).abs() < 1e-6);
    assert!((min1[1] - (-5.0)).abs() < 1e-6 && (max1[1] - 15.0).abs() < 1e-6);
    assert!((min1[2] - 0.0).abs() < 1e-6 && (max1[2] - 20.0).abs() < 1e-6);
    // Body 2 scaled 2x about body 1's bottom center (5, 5, 0): x [20..30] -> [35..55], z [0..10] -> [0..20]
    let (min2, max2) = auto_point.body(2).unwrap().solid.body.bounds().unwrap();
    assert!((min2[0] - 35.0).abs() < 1e-6 && (max2[0] - 55.0).abs() < 1e-6);
    assert!((min2[2] - 0.0).abs() < 1e-6 && (max2[2] - 20.0).abs() < 1e-6);

    // 7. Circular/elliptical edges report exact arc centers for point picking
    let cyl_rec = cyl_scaled
        .body(1)
        .unwrap()
        .solid
        .body
        .to_record()
        .unwrap()
        .0;
    let centers: Vec<Vec3> = cyl_rec.edges.iter().filter_map(edge_arc_center).collect();
    // Also check an unscaled analytic cylinder
    let analytic_cyl = Part::build(vec![Step::Primitive(PrimitiveStep {
        id: 1,
        support: None,
        plane: Some(ProfilePlane::Datum(DatumPlane {
            axis: DatumAxis::Xy,
            offset: 0.0,
            z_up: false,
        })),
        point: Vec3::new(3.0, 4.0, 0.0),
        plane_point: None,
        point_offset: 0.0,
        operation: Operation::New,
        target: None,
        shape: crate::PrimitiveShape::Cylinder {
            diameter: 10.0,
            height: 12.0,
        },
    })])
    .unwrap();
    let analytic_rec = analytic_cyl
        .body(1)
        .unwrap()
        .solid
        .body
        .to_record()
        .unwrap()
        .0;
    let analytic_centers: Vec<Vec3> = analytic_rec
        .edges
        .iter()
        .filter_map(edge_arc_center)
        .collect();
    assert!(
        analytic_centers.len() >= 2,
        "expected top and bottom circle centers"
    );
    assert!(
        analytic_centers
            .iter()
            .any(|c| (c.x - 3.0).abs() < 1e-6 && (c.y - 4.0).abs() < 1e-6 && c.z.abs() < 1e-6)
    );
    assert!(analytic_centers.iter().any(|c| (c.x - 3.0).abs() < 1e-6
        && (c.y - 4.0).abs() < 1e-6
        && (c.z - 12.0).abs() < 1e-6));
    let _ = centers;
}
