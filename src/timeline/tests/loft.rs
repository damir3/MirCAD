use solidcore_record::Region2;

use crate::timeline::Part;
use crate::timeline::steps::{FaceKey, LoftProfile, LoftStep, Operation, Step};

use super::{circle_loop, loft_sketch_profile, new_solid, rectangle};

#[test]
fn loft_two_rectangles_and_three_smooth_sections() {
    // Frustum from 20x20 at z=0 to 10x10 at z=15: V = h/3 * (A1 + A2 + sqrt(A1*A2)) = 5 * (400 + 100 + 200) = 3500
    let part = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![
            loft_sketch_profile(0.0, rectangle(-10.0, -10.0, 20.0, 20.0)),
            loft_sketch_profile(15.0, rectangle(-5.0, -5.0, 10.0, 10.0)),
        ],
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let body = part.body(1).unwrap();
    let vol = body.solid.volume().unwrap();
    assert!((vol - 3500.0).abs() < 1e-2, "frustum volume={vol}");
    assert!(body.solid.body.is_manifold_solid().unwrap());
    assert!(!body.solid.mesh().unwrap().triangles.is_empty());
    // Start and end caps should be named so subsequent sketches/lofts can attach to them.
    assert!(body.faces.iter().flatten().any(|f| f.key
        == FaceKey {
            feature: 1,
            role: "start".into(),
            place: Default::default()
        }));
    assert!(body.faces.iter().flatten().any(|f| f.key
        == FaceKey {
            feature: 1,
            role: "end".into(),
            place: Default::default()
        }));

    // 3-section smooth loft: square -> larger circle -> smaller square
    let circle = Region2 {
        outer: circle_loop(0.0, 0.0, 12.0, true),
        holes: vec![],
    };
    let smooth = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![
            loft_sketch_profile(0.0, rectangle(-8.0, -8.0, 16.0, 16.0)),
            loft_sketch_profile(10.0, circle),
            loft_sketch_profile(20.0, rectangle(-5.0, -5.0, 10.0, 10.0)),
        ],
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let smooth_body = smooth.body(1).unwrap();
    assert!(smooth_body.solid.body.is_manifold_solid().unwrap());
    // The shape of a saved loft must not change with the kernel.
    let volume = smooth_body.solid.volume().unwrap();
    assert!((volume - 7222.805).abs() < 1e-2, "volume={volume}");
    assert!(!smooth_body.solid.mesh().unwrap().triangles.is_empty());
}

#[test]
fn loft_hollow_when_all_profiles_have_matching_holes_and_solid_otherwise() {
    use std::f64::consts::PI;
    // Single circular hole in both profiles:
    // Outer frustum: 20x20 -> 16x16 over h=12: V_out = 4 * (400 + 256 + 320) = 3904
    // Inner cone frustum: r=4 -> r=2 over h=12: V_in = 4 * PI * (16 + 4 + 8) = 112 * PI
    let mut p0 = rectangle(-10.0, -10.0, 20.0, 20.0);
    p0.holes.push(circle_loop(0.0, 0.0, 4.0, false));
    let mut p1 = rectangle(-8.0, -8.0, 16.0, 16.0);
    p1.holes.push(circle_loop(0.0, 0.0, 2.0, false));

    let hollow = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![
            loft_sketch_profile(0.0, p0.clone()),
            loft_sketch_profile(12.0, p1.clone()),
        ],
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let hollow_vol = hollow.body(1).unwrap().solid.volume().unwrap();
    let expected_hollow = 3904.0 - 112.0 * PI;
    assert!(
        (hollow_vol - expected_hollow).abs() < 1.0,
        "hollow_vol={hollow_vol}, expected={expected_hollow}"
    );
    assert!(
        hollow
            .body(1)
            .unwrap()
            .solid
            .body
            .is_manifold_solid()
            .unwrap()
    );

    // Multiple holes (2 holes in each profile, even in reversed order in the second profile):
    let mut m0 = rectangle(-20.0, -10.0, 40.0, 20.0);
    m0.holes.push(circle_loop(-10.0, 0.0, 3.0, false));
    m0.holes.push(circle_loop(10.0, 0.0, 3.0, false));
    let mut m1 = rectangle(-20.0, -10.0, 40.0, 20.0);
    // Reversed order to verify centroid matching!
    m1.holes.push(circle_loop(10.0, 0.0, 3.0, false));
    m1.holes.push(circle_loop(-10.0, 0.0, 3.0, false));
    let multi = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![loft_sketch_profile(0.0, m0), loft_sketch_profile(10.0, m1)],
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let multi_vol = multi.body(1).unwrap().solid.volume().unwrap();
    let expected_multi = (40.0 * 20.0 - 2.0 * PI * 9.0) * 10.0;
    assert!(
        (multi_vol - expected_multi).abs() < 1.0,
        "multi_vol={multi_vol}, expected={expected_multi}"
    );

    // Only first profile has a hole -> falls back to solid outer loft:
    let solid_fallback = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![
            loft_sketch_profile(0.0, p0),
            loft_sketch_profile(12.0, rectangle(-8.0, -8.0, 16.0, 16.0)),
        ],
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let solid_vol = solid_fallback.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (solid_vol - 3904.0).abs() < 1e-2,
        "solid_vol={solid_vol}, expected=3904"
    );

    // 3-section smooth hollow loft (outer square -> circle -> square, inner circular hole in all 3)
    let mut s0 = rectangle(-10.0, -10.0, 20.0, 20.0);
    s0.holes.push(circle_loop(0.0, 0.0, 4.0, false));
    let mut s1 = Region2 {
        outer: circle_loop(0.0, 0.0, 14.0, true),
        holes: vec![circle_loop(0.0, 0.0, 6.0, false)],
    };
    let mut s2 = rectangle(-8.0, -8.0, 16.0, 16.0);
    s2.holes.push(circle_loop(0.0, 0.0, 3.0, false));
    let smooth_hollow = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![
            loft_sketch_profile(0.0, s0),
            loft_sketch_profile(10.0, s1.clone()),
            loft_sketch_profile(20.0, s2),
        ],
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let sh_body = smooth_hollow.body(1).unwrap();
    assert!(sh_body.solid.body.is_manifold_solid().unwrap());
    assert!(!sh_body.solid.mesh().unwrap().triangles.is_empty());
    // Compare against solid 3-section loft: hollow volume must be strictly smaller.
    s1.holes.clear();
    let smooth_solid = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![
            loft_sketch_profile(0.0, rectangle(-10.0, -10.0, 20.0, 20.0)),
            loft_sketch_profile(10.0, s1),
            loft_sketch_profile(20.0, rectangle(-8.0, -8.0, 16.0, 16.0)),
        ],
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    assert!(
        sh_body.solid.volume().unwrap()
            < smooth_solid.body(1).unwrap().solid.volume().unwrap() - 500.0
    );
}

#[test]
fn loft_supports_join_cut_intersect_and_face_profiles() {
    // Base box 20x20x10 at [-10,10] x [-10,10] x [0,10] (volume = 4000)
    let base = new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0);

    // Join a loft from the top face of base (z=10) to a smaller square at z=25:
    // Top face is 20x20, top profile is 10x10, height 15 => +3500 => total 7500.
    let joined = Part::build(vec![
        new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0),
        Step::Loft(LoftStep {
            rails: vec![],
            id: 2,
            profiles: vec![
                LoftProfile::Face {
                    face: FaceKey {
                        feature: 1,
                        role: "end".into(),
                        place: Default::default(),
                    },
                },
                loft_sketch_profile(25.0, rectangle(-5.0, -5.0, 10.0, 10.0)),
            ],
            operation: Operation::Join,
            target: Some(1),
        }),
    ])
    .unwrap();
    let join_vol = joined.body(1).unwrap().solid.volume().unwrap();
    assert!((join_vol - 7500.0).abs() < 1e-1, "join_vol={join_vol}");

    // Cut a tapered loft pocket through base (z=0..10): 8x8 at z=0 to 4x4 at z=10
    // Pocket volume = 10/3 * (64 + 16 + 32) = 1120/3 ≈ 373.333
    let cut = Part::build(vec![
        base,
        Step::Loft(LoftStep {
            rails: vec![],
            id: 2,
            profiles: vec![
                loft_sketch_profile(0.0, rectangle(-4.0, -4.0, 8.0, 8.0)),
                loft_sketch_profile(10.0, rectangle(-2.0, -2.0, 4.0, 4.0)),
            ],
            operation: Operation::Cut,
            target: Some(1),
        }),
    ])
    .unwrap();
    let cut_vol = cut.body(1).unwrap().solid.volume().unwrap();
    let expected_cut = 4000.0 - 1120.0 / 3.0;
    assert!(
        (cut_vol - expected_cut).abs() < 1.0,
        "cut_vol={cut_vol}, expected={expected_cut}"
    );

    // Intersect with base: keeps only the lofted frustum inside the box (1120/3)
    let intersected = Part::build(vec![
        new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0),
        Step::Loft(LoftStep {
            rails: vec![],
            id: 2,
            profiles: vec![
                loft_sketch_profile(0.0, rectangle(-4.0, -4.0, 8.0, 8.0)),
                loft_sketch_profile(10.0, rectangle(-2.0, -2.0, 4.0, 4.0)),
            ],
            operation: Operation::Intersect,
            target: Some(1),
        }),
    ])
    .unwrap();
    let intersect_vol = intersected.body(1).unwrap().solid.volume().unwrap();
    let expected_intersect = 1120.0 / 3.0;
    assert!(
        (intersect_vol - expected_intersect).abs() < 1.0,
        "intersect_vol={intersect_vol}, expected={expected_intersect}"
    );
}

#[test]
fn loft_rejects_fewer_than_two_or_consecutive_coplanar_profiles() {
    let one = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![loft_sketch_profile(0.0, rectangle(0.0, 0.0, 10.0, 10.0))],
        operation: Operation::New,
        target: None,
    })]);
    assert!(one.is_err());

    let coplanar = Part::build(vec![Step::Loft(LoftStep {
        rails: vec![],
        id: 1,
        profiles: vec![
            loft_sketch_profile(5.0, rectangle(0.0, 0.0, 10.0, 10.0)),
            loft_sketch_profile(5.0, rectangle(0.0, 0.0, 6.0, 6.0)),
        ],
        operation: Operation::New,
        target: None,
    })]);
    assert!(coplanar.is_err());
}

#[test]
fn loft_rails_follow_sketch_and_multispan_space_curves() {
    use super::super::steps::{ProfilePlane, SweepPathItem};
    use solidcore_record::{Seg2, Vec2};

    let build = |rails| {
        Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(0.0, rectangle(-10.0, -10.0, 20.0, 20.0)),
                loft_sketch_profile(20.0, rectangle(-10.0, -10.0, 20.0, 20.0)),
            ],
            rails,
            operation: Operation::New,
            target: None,
        })])
    };
    let baseline = build(vec![])
        .unwrap()
        .body(1)
        .unwrap()
        .solid
        .volume()
        .unwrap();
    let curved = SweepPathItem::Sketch {
        support: None,
        plane: Some(ProfilePlane::Frame(solidcore_record::Plane {
            origin: [0.0, 0.0, 0.0].into(),
            x: [1.0, 0.0, 0.0].into(),
            y: [0.0, 0.0, 1.0].into(),
        })),
        segments: vec![Seg2::Cubic {
            p0: Vec2::new(10.0, 0.0),
            p1: Vec2::new(18.0, 6.0),
            p2: Vec2::new(18.0, 14.0),
            p3: Vec2::new(10.0, 20.0),
        }],
    };
    let sketch = build(vec![curved.clone()]).unwrap();
    let volume = sketch.body(1).unwrap().solid.volume().unwrap();
    assert!(
        volume > baseline * 1.2,
        "The guide should bulge the loft: {volume} vs {baseline}"
    );
    assert!(
        sketch
            .body(1)
            .unwrap()
            .solid
            .body
            .is_manifold_solid()
            .unwrap()
    );

    // The same cubic split at t=1/2 must stay one rail, with no approximation.
    let space = SweepPathItem::Space {
        segments: vec![
            [
                [10.0, 0.0, 0.0],
                [14.0, 0.0, 3.0],
                [16.0, 0.0, 6.5],
                [16.0, 0.0, 10.0],
            ],
            [
                [16.0, 0.0, 10.0],
                [16.0, 0.0, 13.5],
                [14.0, 0.0, 17.0],
                [10.0, 0.0, 20.0],
            ],
        ],
    };
    let spatial = build(vec![space]).unwrap();
    let spatial_volume = spatial.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (spatial_volume - volume).abs() < 0.1,
        "{spatial_volume} vs {volume}"
    );
    assert!(
        spatial
            .body(1)
            .unwrap()
            .solid
            .body
            .is_manifold_solid()
            .unwrap()
    );

    let other = SweepPathItem::Space {
        segments: vec![[
            [-10.0, 0.0, 0.0],
            [-18.0, 0.0, 6.0],
            [-18.0, 0.0, 14.0],
            [-10.0, 0.0, 20.0],
        ]],
    };
    let pair = build(vec![curved.clone(), other]).unwrap();
    assert!((pair.body(1).unwrap().solid.volume().unwrap() - volume).abs() < 0.1);
    let reverse = SweepPathItem::Space {
        segments: vec![[
            [10.0, 0.0, 20.0],
            [18.0, 0.0, 14.0],
            [18.0, 0.0, 6.0],
            [10.0, 0.0, 0.0],
        ]],
    };
    assert!(
        (build(vec![reverse])
            .unwrap()
            .body(1)
            .unwrap()
            .solid
            .volume()
            .unwrap()
            - volume)
            .abs()
            < 0.1
    );

    // A guide cannot silently miss a section, stop before it, or be empty.
    let missed = SweepPathItem::Space {
        segments: vec![[
            [30.0, 0.0, 0.0],
            [35.0, 0.0, 6.0],
            [35.0, 0.0, 14.0],
            [30.0, 0.0, 20.0],
        ]],
    };
    assert!(build(vec![missed]).is_err());
    assert!(build(vec![SweepPathItem::Space { segments: vec![] }]).is_err());
    assert!(build(vec![curved; 17]).err().unwrap().contains("16"));
}
