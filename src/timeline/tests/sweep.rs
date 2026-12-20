use solidcore_ops::PointClass;
use solidcore_ops::sweep::Curve as SweepCurve;
use solidcore_record::{Plane, Seg2, Vec2, Vec3};

use crate::primitive::PipeStep;
use crate::sweep_follow::{Laws, check_bends};
use crate::timeline::Part;
use crate::timeline::projection::straight_edge_points;
use crate::timeline::steps::{Operation, Step, SweepOrientation, SweepPathItem, SweepStep};
use crate::timeline::sweep::eval_sweep_curve;

use super::{assert_volume, circle_loop, new_solid, path_line, rectangle, swept, xz_plane};

#[test]
fn pipe_builds_solid_and_hollow_sections_along_straight_and_circular_paths() {
    use std::f64::consts::{FRAC_PI_2, PI, TAU};

    for (segment, length) in [
        (
            Seg2::Line {
                a: Vec2::new(0.0, 0.0),
                b: Vec2::new(20.0, 0.0),
            },
            20.0,
        ),
        (
            Seg2::Arc {
                center: Vec2::new(0.0, 0.0),
                radius: 20.0,
                start: 0.0,
                sweep: FRAC_PI_2,
            },
            20.0 * FRAC_PI_2,
        ),
        (
            Seg2::Arc {
                center: Vec2::new(0.0, 0.0),
                radius: 20.0,
                start: 0.0,
                sweep: TAU,
            },
            20.0 * TAU,
        ),
    ] {
        for wall in [None, Some(1.0)] {
            let part = Part::build(vec![Step::Pipe(PipeStep {
                id: 1,
                diameter: 10.0,
                wall,
                operation: Operation::New,
                target: None,
                chain_selection: true,
                path: vec![SweepPathItem::Sketch {
                    support: None,
                    plane: None,
                    segments: vec![segment.clone()],
                }],
            })])
            .unwrap();
            let solid = &part.body(1).unwrap().solid;
            let expected = (if wall.is_some() { 9.0 } else { 25.0 }) * PI * length;
            let volume = solid.volume().unwrap();
            assert!((volume / expected - 1.0).abs() < 1e-4, "volume = {volume}");
            solid.mesh().unwrap();
        }
    }
}

#[test]
fn sweeps_parallel_and_perpendicular_along_line_arc_and_spline() {
    use std::f64::consts::FRAC_PI_2;
    // 1. Straight vertical path along Z (in XZ plane, sketch y = -z so (0, 0) -> (0, -20) is z=0..20)
    // Profile: 4x4 square at [-2, 2] x [-2, 2] on XY => volume = 16 * 20 = 320
    let straight = Part::build(vec![Step::Sweep(SweepStep {
        id: 1,
        support: None,
        plane: None,
        profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
        faces: vec![],
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: Some(xz_plane()),
            segments: vec![Seg2::Line {
                a: Vec2::new(0.0, 0.0),
                b: Vec2::new(0.0, -20.0),
            }],
        }],
        chain_selection: true,
        orientation: SweepOrientation::Parallel,
        twist: 0.0,
        end_scale: 1.0,
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let vol = straight.body(1).unwrap().solid.volume().unwrap();
    assert!((vol - 320.0).abs() < 1e-2, "straight sweep volume={vol}");

    // 2. Quarter-circle arc of radius 20 in XZ plane (center at (20, 0), start (0, 0) going toward +Z):
    // With Perpendicular orientation, volume = area * arc_length = 16 * (20 * PI / 2) = 160 * PI ≈ 502.655
    let arc_perp = Part::build(vec![Step::Sweep(SweepStep {
        id: 1,
        support: None,
        plane: None,
        profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
        faces: vec![],
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: Some(xz_plane()),
            segments: vec![Seg2::Arc {
                center: Vec2::new(20.0, 0.0),
                radius: 20.0,
                start: std::f64::consts::PI,
                sweep: -FRAC_PI_2,
            }],
        }],
        chain_selection: true,
        orientation: SweepOrientation::Perpendicular,
        twist: 0.0,
        end_scale: 1.0,
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let arc_vol = arc_perp.body(1).unwrap().solid.volume().unwrap();
    let expected_arc = 16.0 * 20.0 * FRAC_PI_2;
    assert!(
        (arc_vol - expected_arc).abs() < 1.0,
        "arc_perp volume={arc_vol}, expected={expected_arc}"
    );

    // 3. Spline S-curve path in XZ plane with Parallel orientation + twist + end scale
    let spline_sweep = Part::build(vec![Step::Sweep(SweepStep {
        id: 1,
        support: None,
        plane: None,
        profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
        faces: vec![],
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: Some(xz_plane()),
            segments: vec![Seg2::Cubic {
                p0: Vec2::new(0.0, 0.0),
                p1: Vec2::new(8.0, -8.0),
                p2: Vec2::new(-8.0, -16.0),
                p3: Vec2::new(0.0, -24.0),
            }],
        }],
        chain_selection: true,
        orientation: SweepOrientation::Parallel,
        twist: 90.0,
        end_scale: 0.5,
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let sp_body = spline_sweep.body(1).unwrap();
    assert!(sp_body.solid.body.is_manifold_solid().unwrap());
    assert!(sp_body.solid.volume().unwrap() > 100.0);
    assert!(!sp_body.solid.mesh().unwrap().triangles.is_empty());
}

#[test]
fn sweeps_with_twist_end_scale_holes_and_boolean_operations() {
    use std::f64::consts::PI;
    // Twist 90 deg + End Scale 2.0 along Z=10 of 2x2 square (area 4):
    // Frustum volume = 4 * 10 * (1 + 2 + 4) / 3 = 280 / 3 ≈ 93.333
    let scaled = Part::build(vec![Step::Sweep(SweepStep {
        id: 1,
        support: None,
        plane: None,
        profiles: vec![rectangle(-1.0, -1.0, 2.0, 2.0)],
        faces: vec![],
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: Some(xz_plane()),
            segments: vec![Seg2::Line {
                a: Vec2::new(0.0, 0.0),
                b: Vec2::new(0.0, -10.0),
            }],
        }],
        chain_selection: true,
        orientation: SweepOrientation::Perpendicular,
        twist: 90.0,
        end_scale: 2.0,
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let scaled_vol = scaled.body(1).unwrap().solid.volume().unwrap();
    let expected_scaled = 4.0 * 10.0 * (1.0 + 2.0 + 4.0) / 3.0;
    assert!(
        (scaled_vol - expected_scaled).abs() < 0.5,
        "scaled_vol={scaled_vol}, expected={expected_scaled}"
    );

    // Profile with circular hole swept along Z=12:
    let mut hollow_profile = rectangle(-5.0, -5.0, 10.0, 10.0);
    hollow_profile.holes.push(circle_loop(0.0, 0.0, 2.0, false));
    let hollow = Part::build(vec![Step::Sweep(SweepStep {
        id: 1,
        support: None,
        plane: None,
        profiles: vec![hollow_profile],
        faces: vec![],
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: Some(xz_plane()),
            segments: vec![Seg2::Line {
                a: Vec2::new(0.0, 0.0),
                b: Vec2::new(0.0, -12.0),
            }],
        }],
        chain_selection: true,
        orientation: SweepOrientation::Parallel,
        twist: 0.0,
        end_scale: 1.0,
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let expected_hollow = (100.0 - PI * 4.0) * 12.0;
    let hollow_vol = hollow.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (hollow_vol - expected_hollow).abs() < 0.5,
        "hollow_vol={hollow_vol}, expected={expected_hollow}"
    );

    // Cut & Intersect & Join with base box 20x20x10 (vol 4000), sweeping 6x6 along Z=10 (vol 360)
    for (op, expected) in [
        (Operation::Cut, 4000.0 - 360.0),
        (Operation::Intersect, 360.0),
    ] {
        let part = Part::build(vec![
            new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0),
            Step::Sweep(SweepStep {
                id: 2,
                support: None,
                plane: None,
                profiles: vec![rectangle(-3.0, -3.0, 6.0, 6.0)],
                faces: vec![],
                path: vec![SweepPathItem::Sketch {
                    support: None,
                    plane: Some(xz_plane()),
                    segments: vec![Seg2::Line {
                        a: Vec2::new(0.0, 0.0),
                        b: Vec2::new(0.0, -10.0),
                    }],
                }],
                chain_selection: true,
                orientation: SweepOrientation::Parallel,
                twist: 0.0,
                end_scale: 1.0,
                operation: op,
                target: Some(1),
            }),
        ])
        .unwrap();
        let v = part.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (v - expected).abs() < 0.5,
            "op={op:?} vol={v}, expected={expected}"
        );
    }
}

#[test]
fn perpendicular_sweep_fills_a_bend_tighter_than_the_profile() {
    // A fit spline whose radius falls to 12 under a profile reaching 15 to each side.
    let cubic = |p: [[f64; 2]; 4]| Seg2::Cubic {
        p0: p[0].into(),
        p1: p[1].into(),
        p2: p[2].into(),
        p3: p[3].into(),
    };
    let path = vec![
        cubic([[0.0, 10.0], [0.0, 23.0], [7.84, 31.81], [15.6, 38.58]]),
        cubic([[15.6, 38.58], [23.36, 45.35], [40.2, 42.86], [47.89, 49.57]]),
        cubic([[47.89, 49.57], [55.58, 56.28], [55.1, 65.43], [55.1, 74.04]]),
    ];
    let plane = Plane {
        origin: Vec3::new(0.0, 0.0, 10.0),
        ..Plane::XY
    };
    let outline: Vec<[f64; 2]> = path
        .iter()
        .flat_map(|seg| {
            let curve = SweepCurve::from_seg2(
                seg,
                &Plane {
                    origin: Vec3::ZERO,
                    x: Vec3::Y,
                    y: Vec3::Z,
                },
            )
            .unwrap();
            (0..=400).map(move |i| {
                let (p, _) = eval_sweep_curve(&curve, f64::from(i) / 400.0);
                [p.y, p.z]
            })
        })
        .collect();
    let body = swept(
        rectangle(-10.0, -15.0, 20.0, 30.0).outer,
        plane,
        path,
        0.0,
        1.0,
    );

    // Between the end planes the solid is every point within the profile's reach of the path.
    let mut points = Vec::new();
    let mut expected = Vec::new();
    for i in 0..40 {
        for j in 0..32 {
            let [y, z] = [-18.0 + 2.3 * f64::from(i), 10.5 + 2.0 * f64::from(j)];
            let distance = outline
                .iter()
                .map(|p| (p[0] - y).hypot(p[1] - z))
                .fold(f64::INFINITY, f64::min);
            if (distance - 15.0).abs() > 0.05 {
                points.push([1.0, y, z]);
                expected.push(distance < 15.0);
            }
        }
    }
    let classes = body.classify_points(&points).unwrap();
    for ((point, class), inside) in points.iter().zip(classes).zip(expected) {
        let class = class.unwrap();
        assert_eq!(class == PointClass::Inside, inside, "{point:?} {class:?}");
    }
}

#[test]
fn perpendicular_sweep_mitres_path_corners() {
    let square = || rectangle(-10.0, -15.0, 20.0, 30.0).outer;
    let round = || circle_loop(0.0, 0.0, 3.0, true);
    let round_area = std::f64::consts::PI * 9.0;
    let zigzag = || {
        vec![
            path_line([0.0, 0.0], [0.0, 60.0]),
            path_line([0.0, 60.0], [60.0, 60.0]),
            path_line([60.0, 60.0], [60.0, 120.0]),
        ]
    };
    let body = swept(square(), Plane::XY, zigzag(), 0.0, 1.0);
    assert_volume(&body, 600.0 * 180.0);
    assert_eq!(body.counts().unwrap()[0], 10);
    assert_volume(
        &swept(round(), Plane::XY, zigzag(), 0.0, 1.0),
        round_area * 180.0,
    );

    let grown = swept(square(), Plane::XY, zigzag(), 0.0, 0.5);
    assert!(grown.volume(1e-8).unwrap() < 600.0 * 180.0 * 0.7);
    swept(square(), Plane::XY, zigzag(), 45.0, 1.0);

    let pipe = Part::build(vec![Step::Pipe(PipeStep {
        id: 1,
        diameter: 10.0,
        wall: Some(1.0),
        operation: Operation::New,
        target: None,
        chain_selection: true,
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: None,
            segments: zigzag(),
        }],
    })])
    .unwrap();
    let hollow = std::f64::consts::PI * (25.0 - 16.0);
    assert_volume(&pipe.body(1).unwrap().solid.body, hollow * 180.0);
}

#[test]
fn perpendicular_sweep_refuses_a_twist_round_a_bend_tighter_than_the_profile() {
    let refused = check_bends(
        &rectangle(-10.0, -15.0, 20.0, 30.0).outer,
        Plane::XY,
        &[SweepCurve::Arc {
            center: [0.0, 10.0, 0.0],
            axis: [-1.0, 0.0, 0.0],
            reference: [0.0, -1.0, 0.0],
            radius: 10.0,
            start: 0.0,
            end: 1.0,
        }],
        Laws {
            twist: 0.5,
            end_scale: 1.0,
        },
    );
    assert!(refused.unwrap_err().contains("folds over itself"));
}

#[test]
fn perpendicular_sweep_starts_a_closed_path_at_the_profile() {
    // The first curve drawn is the side opposite the profile.
    let path = vec![
        path_line([100.0, -50.0], [100.0, 50.0]),
        path_line([100.0, 50.0], [0.0, 50.0]),
        path_line([0.0, 50.0], [0.0, -50.0]),
        path_line([0.0, -50.0], [100.0, -50.0]),
    ];
    let frame = swept(
        rectangle(-10.0, -3.0, 20.0, 6.0).outer,
        Plane::XY,
        path,
        0.0,
        1.0,
    );
    assert_volume(&frame, 120.0 * 400.0);
    let (min, max) = frame.bounds().unwrap();
    assert!((min[1] + 3.0).abs() < 1e-6 && (max[1] - 103.0).abs() < 1e-6);
    assert!((min[2] + 53.0).abs() < 1e-6 && (max[2] - 53.0).abs() < 1e-6);
}

#[test]
fn perpendicular_sweep_takes_joints_a_solver_left_off_tangent() {
    use std::f64::consts::{FRAC_PI_2, PI};
    let path = vec![
        path_line([0.0, 0.0], [0.0, 20.0]),
        Seg2::Arc {
            center: Vec2::new(30.0 + 1e-7, 20.0),
            radius: 30.0,
            start: PI + 1e-7,
            sweep: -FRAC_PI_2 - 1e-7,
        },
        path_line([30.0, 50.0], [60.0, 50.0]),
    ];
    let body = swept(
        rectangle(-10.0, -15.0, 20.0, 30.0).outer,
        Plane::XY,
        path,
        0.0,
        1.0,
    );
    assert_volume(&body, 600.0 * (50.0 + 15.0 * PI));
    // Two caps, two whole flat sides and one wall for each curve of the path on the others.
    assert_eq!(body.counts().unwrap()[0], 10);
}

#[test]
fn sweeps_along_body_edge_path() {
    // Base box 20x20x10 at [0,20] x [0,20] x [0,10].
    // Pick vertical edge at (0, 0, 0) -> (0, 0, 10) and sweep a 4x4 square at [-2,2]x[-2,2] on XY -> Join or New.
    let base_part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0)]).unwrap();
    let body = base_part.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let edge_key = record
        .edges
        .iter()
        .zip(body.edge_keys(&record))
        .find_map(|(edge, key)| {
            let pts = straight_edge_points(&record, edge)?;
            let vertical = (pts[0].x.abs() < 1e-6 && pts[0].y.abs() < 1e-6)
                && (pts[1].x.abs() < 1e-6 && pts[1].y.abs() < 1e-6);
            vertical.then_some(key).flatten()
        })
        .expect("vertical corner edge at origin");

    let swept = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0),
        Step::Sweep(SweepStep {
            id: 2,
            support: None,
            plane: None,
            profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
            faces: vec![],
            path: vec![SweepPathItem::Edge {
                body: 1,
                edge: edge_key,
            }],
            chain_selection: true,
            orientation: SweepOrientation::Parallel,
            twist: 0.0,
            end_scale: 1.0,
            operation: Operation::New,
            target: None,
        }),
    ])
    .unwrap();
    let v = swept.body(2).unwrap().solid.volume().unwrap();
    assert!((v - 160.0).abs() < 1e-2, "body edge sweep vol={v}");
}
