use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::primitive::PrimitiveStep;
use crate::split_body::{SplitBodyStep, SplitTool};
use crate::timeline::Part;
use crate::timeline::combine::split_body_id;
use crate::timeline::naming::surface_plane;
use crate::timeline::steps::{
    DatumAxis, DatumPlane, ExtrusionExtents, ExtrusionStep, Operation, ProfilePlane, Step,
};

#[test]
fn split_body_by_planes_and_miss_guard() {
    let box_step = |id: u32, x: f64, y: f64, w: f64, h: f64, d: f64| {
        Step::Extrusion(ExtrusionStep {
            id,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![
                        Seg2::Line {
                            a: Vec2::new(x, y),
                            b: Vec2::new(x + w, y),
                        },
                        Seg2::Line {
                            a: Vec2::new(x + w, y),
                            b: Vec2::new(x + w, y + h),
                        },
                        Seg2::Line {
                            a: Vec2::new(x + w, y + h),
                            b: Vec2::new(x, y + h),
                        },
                        Seg2::Line {
                            a: Vec2::new(x, y + h),
                            b: Vec2::new(x, y),
                        },
                    ],
                },
                holes: vec![],
            }),
            depth: d,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
            reverse: false,
        })
    };

    // 1. Datum plane (YZ at x = 0) splits [-5..5] x [0..10] x [0..10] into two 500 mm^3 halves
    let datum_split = Part::build(vec![
        box_step(1, -5.0, 0.0, 10.0, 10.0, 10.0),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Datum {
                axis: DatumAxis::Yz,
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(datum_split.bodies.len(), 2);
    let created_id = split_body_id(1, 2, 1);
    assert_eq!(datum_split.split_sources.get(&created_id), Some(&1));
    let v1 = datum_split.body(1).unwrap().solid.volume().unwrap();
    let v2 = datum_split
        .body(created_id)
        .unwrap()
        .solid
        .volume()
        .unwrap();
    assert!(
        (v1 - 500.0).abs() < 1e-3 && (v2 - 500.0).abs() < 1e-3,
        "{v1} + {v2}"
    );
    assert!(
        !datum_split
            .body(1)
            .unwrap()
            .solid
            .mesh()
            .unwrap()
            .triangles
            .is_empty()
    );
    assert!(
        !datum_split
            .body(created_id)
            .unwrap()
            .solid
            .mesh()
            .unwrap()
            .triangles
            .is_empty()
    );
    let preview_check = Part::build(vec![box_step(1, -5.0, 0.0, 10.0, 10.0, 10.0)])
        .unwrap()
        .split_body(&SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Datum {
                axis: DatumAxis::Yz,
            },
            extend_tool: true,
        })
        .unwrap();
    assert_eq!(preview_check.seam_edges.get(&1).map(Vec::len), Some(4));
    assert_eq!(
        preview_check.seam_edges.get(&created_id).map(Vec::len),
        Some(4)
    );

    // 2. Frame plane at x = 3 splits [0..10]^3 into 300 + 700
    let frame_split = Part::build(vec![
        box_step(1, 0.0, 0.0, 10.0, 10.0, 10.0),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Frame {
                plane: ProfilePlane::Frame(Plane {
                    origin: Vec3::new(3.0, 0.0, 0.0),
                    x: Vec3::Y,
                    y: Vec3::Z,
                }),
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(frame_split.bodies.len(), 2);
    let mut vols: Vec<f64> = frame_split
        .bodies
        .iter()
        .map(|b| b.solid.volume().unwrap())
        .collect();
    vols.sort_by(f64::total_cmp);
    assert!(
        (vols[0] - 300.0).abs() < 1e-3 && (vols[1] - 700.0).abs() < 1e-3,
        "{vols:?}"
    );

    // 3. Missed plane must fail instead of duplicating the body
    let missed = Part::build(vec![
        box_step(1, 0.0, 0.0, 10.0, 10.0, 10.0),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Frame {
                plane: ProfilePlane::Frame(Plane {
                    origin: Vec3::new(25.0, 0.0, 0.0),
                    x: Vec3::Y,
                    y: Vec3::Z,
                }),
            },
            extend_tool: true,
        }),
    ]);
    assert!(missed.is_err(), "missed plane must error");
}

#[test]
fn split_body_u_shape_and_own_face_extend() {
    // U-shape in XY: [0..30] x [0..20] minus [10..20] x [5..20], extruded z=0..10 (area = 600 - 150 = 450, vol = 4500)
    let u_profile = Region2 {
        outer: Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(30.0, 0.0),
                },
                Seg2::Line {
                    a: Vec2::new(30.0, 0.0),
                    b: Vec2::new(30.0, 20.0),
                },
                Seg2::Line {
                    a: Vec2::new(30.0, 20.0),
                    b: Vec2::new(20.0, 20.0),
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 20.0),
                    b: Vec2::new(20.0, 5.0),
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 5.0),
                    b: Vec2::new(10.0, 5.0),
                },
                Seg2::Line {
                    a: Vec2::new(10.0, 5.0),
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
    };
    let u_extrude = Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: Some(ProfilePlane::Datum(DatumPlane {
            axis: DatumAxis::Xy,
            offset: 0.0,
            z_up: false,
        })),
        profile: Some(u_profile),
        depth: 10.0,
        profiles: vec![],
        faces: vec![],
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
        reverse: false,
    });

    // Plane y = 10 cuts both arms -> 3 separate solids: base (2500) + two arm tips (1000 each)
    let u_split = Part::build(vec![
        u_extrude,
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Frame {
                plane: ProfilePlane::Frame(Plane {
                    origin: Vec3::new(0.0, 10.0, 0.0),
                    x: Vec3::X,
                    y: Vec3::Z,
                }),
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(u_split.bodies.len(), 3);
    let mut vols: Vec<f64> = u_split
        .bodies
        .iter()
        .map(|b| b.solid.volume().unwrap())
        .collect();
    vols.sort_by(f64::total_cmp);
    assert!(
        (vols[0] - 1000.0).abs() < 1e-2
            && (vols[1] - 1000.0).abs() < 1e-2
            && (vols[2] - 2500.0).abs() < 1e-2,
        "{vols:?}"
    );

    // L-shape in XY: [0..20]x[0..10] U [0..10]x[10..20], extruded z=0..10 (vol = 3000)
    // Inner vertical face at x = 10 (y in [10..20]) splits base into [0..10]x[0..20] (2000) + [10..20]x[0..10] (1000)
    let make_l = || {
        Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![
                        Seg2::Line {
                            a: Vec2::new(0.0, 0.0),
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
                        Seg2::Line {
                            a: Vec2::new(10.0, 10.0),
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
            depth: 10.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
            reverse: false,
        })
    };
    let l_base = Part::build(vec![make_l()]).unwrap();
    let body1 = l_base.body(1).unwrap();
    let (rec, _) = body1.solid.body.to_record().unwrap();
    let inner_face = body1
        .face_keys()
        .into_iter()
        .enumerate()
        .find_map(|(i, key)| {
            let (orig, normal) = surface_plane(&rec.faces[i].surface)?;
            if normal.x.abs() > 0.99 && (orig.x - 10.0).abs() < 1e-6 {
                key
            } else {
                None
            }
        })
        .expect("find inner x=10 face");

    // With extend_tool = true -> splits into 1000 and 2000
    let l_extended = Part::build(vec![
        make_l(),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Face {
                body: 1,
                face: inner_face.clone(),
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(l_extended.bodies.len(), 2);
    let mut l_vols: Vec<f64> = l_extended
        .bodies
        .iter()
        .map(|b| b.solid.volume().unwrap())
        .collect();
    l_vols.sort_by(f64::total_cmp);
    assert!(
        (l_vols[0] - 1000.0).abs() < 1e-2 && (l_vols[1] - 2000.0).abs() < 1e-2,
        "{l_vols:?}"
    );

    // With extend_tool = false -> inner face doesn't cut through base, must fail
    let l_bounded = Part::build(vec![
        make_l(),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Face {
                body: 1,
                face: inner_face,
            },
            extend_tool: false,
        }),
    ]);
    assert!(
        l_bounded.is_err(),
        "unextended own face should not split L-body"
    );
}

#[test]
fn split_body_by_curved_faces_and_sketch_curves() {
    let make_cube = |id: u32| {
        Step::Primitive(PrimitiveStep {
            id,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            point: Vec3::new(5.0, 5.0, 0.0),
            plane_point: None,
            point_offset: 0.0,
            operation: Operation::New,
            target: None,
            shape: crate::PrimitiveShape::Box {
                length: 10.0,
                width: 10.0,
                height: 10.0,
            },
        })
    };

    // 1. Curved face: sphere inside cube splits cube into sphere + hollowed cube
    let make_sphere = || {
        Step::Primitive(PrimitiveStep {
            id: 2,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            point: Vec3::new(5.0, 5.0, 5.0),
            plane_point: None,
            point_offset: 0.0,
            operation: Operation::New,
            target: None,
            shape: crate::PrimitiveShape::Sphere { radius: 3.0 },
        })
    };
    let sphere_base = Part::build(vec![make_cube(1), make_sphere()]).unwrap();
    let sphere_face = sphere_base
        .body(2)
        .unwrap()
        .face_keys()
        .into_iter()
        .flatten()
        .next()
        .expect("sphere face key");
    let sphere_split = Part::build(vec![
        make_cube(1),
        make_sphere(),
        Step::SplitBody(SplitBodyStep {
            id: 3,
            bodies: vec![1],
            tool: SplitTool::Face {
                body: 2,
                face: sphere_face,
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(sphere_split.bodies.len(), 3); // 2 pieces of cube + original sphere
    let expected_sphere_v = 4.0 / 3.0 * std::f64::consts::PI * 27.0;
    let created_id = split_body_id(1, 3, 1);
    let mut pair = [
        sphere_split.body(1).unwrap().solid.volume().unwrap(),
        sphere_split
            .body(created_id)
            .unwrap()
            .solid
            .volume()
            .unwrap(),
    ];
    pair.sort_by(f64::total_cmp);
    assert!((pair[0] - expected_sphere_v).abs() < 0.2, "{pair:?}");
    assert!((pair[0] + pair[1] - 1000.0).abs() < 0.2, "{pair:?}");

    // 2. Sketch line (short line inside cube: extend=true succeeds, extend=false fails)
    let short_line = SplitTool::Sketch {
        support: None,
        plane: Some(ProfilePlane::Datum(DatumPlane {
            axis: DatumAxis::Xy,
            offset: 0.0,
            z_up: false,
        })),
        segments: vec![Seg2::Line {
            a: Vec2::new(4.0, 2.0),
            b: Vec2::new(4.0, 8.0),
        }],
    };
    let line_ext = Part::build(vec![
        make_cube(1),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: short_line.clone(),
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(line_ext.bodies.len(), 2);
    let mut lv: Vec<f64> = line_ext
        .bodies
        .iter()
        .map(|b| b.solid.volume().unwrap())
        .collect();
    lv.sort_by(f64::total_cmp);
    assert!(
        (lv[0] - 400.0).abs() < 1e-2 && (lv[1] - 600.0).abs() < 1e-2,
        "{lv:?}"
    );

    assert!(
        Part::build(vec![
            make_cube(1),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: short_line,
                extend_tool: false,
            }),
        ])
        .is_err(),
        "short unextended sketch line should not split cube"
    );

    // 3. Sketch circle splits cube into core cylinder + outer shell
    let circle_split = Part::build(vec![
        make_cube(1),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Sketch {
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                segments: vec![Seg2::Arc {
                    center: Vec2::new(5.0, 5.0),
                    radius: 3.0,
                    start: 0.0,
                    sweep: std::f64::consts::TAU,
                }],
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(circle_split.bodies.len(), 2);
    let cyl_v = std::f64::consts::PI * 9.0 * 10.0;
    let mut cv: Vec<f64> = circle_split
        .bodies
        .iter()
        .map(|b| b.solid.volume().unwrap())
        .collect();
    cv.sort_by(f64::total_cmp);
    assert!(
        (cv[0] - cyl_v).abs() < 1e-2 && (cv[0] + cv[1] - 1000.0).abs() < 1e-2,
        "{cv:?}"
    );

    // 4. Open sketch arc with extend=true (tangent wings)
    let arc_split = Part::build(vec![
        make_cube(1),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Sketch {
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                segments: vec![Seg2::Arc {
                    center: Vec2::new(5.0, 2.0),
                    radius: 3.0,
                    start: 0.4,
                    sweep: 1.5,
                }],
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(arc_split.bodies.len(), 2);
    let av: f64 = arc_split
        .bodies
        .iter()
        .map(|b| b.solid.volume().unwrap())
        .sum();
    assert!((av - 1000.0).abs() < 1e-2, "{av}");

    // 5. Sketch cubic spline with extend=true
    let spline_split = Part::build(vec![
        make_cube(1),
        Step::SplitBody(SplitBodyStep {
            id: 2,
            bodies: vec![1],
            tool: SplitTool::Sketch {
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                segments: vec![Seg2::Cubic {
                    p0: Vec2::new(1.0, 5.0),
                    p1: Vec2::new(4.0, 7.0),
                    p2: Vec2::new(6.0, 3.0),
                    p3: Vec2::new(9.0, 5.0),
                }],
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(spline_split.bodies.len(), 2);
    let sv: f64 = spline_split
        .bodies
        .iter()
        .map(|b| b.solid.volume().unwrap())
        .sum();
    assert!((sv - 1000.0).abs() < 1e-2, "{sv}");

    // 6. Multiple bodies split in one step + accurate split_sources mapping
    let box2 = Step::Primitive(PrimitiveStep {
        id: 2,
        support: None,
        plane: Some(ProfilePlane::Datum(DatumPlane {
            axis: DatumAxis::Xy,
            offset: 0.0,
            z_up: false,
        })),
        point: Vec3::new(25.0, 5.0, 0.0),
        plane_point: None,
        point_offset: 0.0,
        operation: Operation::New,
        target: None,
        shape: crate::PrimitiveShape::Box {
            length: 10.0,
            width: 10.0,
            height: 10.0,
        },
    });
    let multi = Part::build(vec![
        make_cube(1),
        box2,
        Step::SplitBody(SplitBodyStep {
            id: 3,
            bodies: vec![1, 2],
            tool: SplitTool::Frame {
                plane: ProfilePlane::Frame(Plane {
                    origin: Vec3::new(0.0, 5.0, 0.0),
                    x: Vec3::X,
                    y: Vec3::Z,
                }),
            },
            extend_tool: true,
        }),
    ])
    .unwrap();
    assert_eq!(multi.bodies.len(), 4);
    assert_eq!(multi.split_sources.get(&split_body_id(1, 3, 1)), Some(&1));
    assert_eq!(multi.split_sources.get(&split_body_id(2, 3, 2)), Some(&2));
}
