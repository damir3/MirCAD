use solidcore_ops::PointClass;
use solidcore_record::brep::{Curve, Loop, Surface};
use solidcore_record::{Loop2, Region2, Seg2, Vec2, Vec3};

use crate::chamfer::{ChamferCornerType, ChamferParameters};
use crate::fillet::{FilletCornerType, FilletParameters};
use crate::timeline::Part;
use crate::timeline::math::{dot, magnitude};
use crate::timeline::naming::edge_key_index;
use crate::timeline::profile::profile_line_sides;
use crate::timeline::steps::{
    Beside, ChamferStep, EdgeKey, ExtrusionExtents, ExtrusionStep, FacePick, FilletEdge,
    FilletStep, Operation, PullStep, Step,
};

use super::{new_solid, rectangle, revolution};

#[test]
fn fillets_the_inner_floor_of_a_shell_from_a_nearly_rectangular_sketch() {
    // Sketch solver residuals in the horizontal sides of the original rectangle.
    let profile = Region2 {
        outer: Loop2::polygon(
            &[
                [0.0, -4.7304664121535184e-8],
                [100.0, -8.754641206621576e-8],
                [100.0, 79.99999988541877],
                [0.0, 79.99999987589469],
            ]
            .map(Vec2::from),
        ),
        holes: Vec::new(),
    };
    let Step::Extrusion(mut extrusion) = new_solid(2, profile.clone(), 20.0) else {
        unreachable!()
    };
    extrusion.sides = profile_line_sides(&profile);
    let mut steps = vec![Step::Extrusion(extrusion)];
    steps.extend(serde_json::from_str::<Vec<Step>>(r#"[
        {"kind":"chamfer","id":3,"edges":[
            {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:0"},{"feature":2,"role":"side:seg:0:3"}]}},
            {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:1"},{"feature":2,"role":"side:seg:0:2"}]}}
         ],"parameters":{"type":"equal_distance","distance":10},"tangentChain":true},
        {"kind":"fillet","id":4,"edges":[
            {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:2"},{"feature":2,"role":"side:seg:0:3"}]}},
            {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:0"},{"feature":2,"role":"side:seg:0:1"}]}}
         ],"parameters":{"type":"constant","radius":10},"tangentChain":true},
        {"kind":"shell","id":5,"target":2,"faces":[{"feature":2,"role":"end"}],
         "direction":"inside","insideThickness":6,"outsideThickness":2,"tangentChain":true}
    ]"#).unwrap());

    let mut part = Part::build(steps).unwrap();
    let base = part.body(2).unwrap();
    let (record, _) = base.solid.body.to_record().unwrap();
    let keys = base.edge_keys(&record);
    let edges: Vec<_> = record
        .edges
        .iter()
        .zip(&keys)
        .filter(|(edge, _)| {
            edge.vertices
                .iter()
                .all(|&vertex| (record.vertices[vertex as usize].point[2] - 6.0).abs() < 1e-6)
        })
        .map(|(_, key)| FilletEdge {
            body: 2,
            edge: key.clone().unwrap(),
        })
        .collect();
    assert_eq!(edges.len(), 8);
    let preserved_rim = keys[21].clone().unwrap();
    let step = FilletStep {
        id: 9,
        edges,
        parameters: FilletParameters::Constant { radius: 2.0 },
        tangent_chain: true,
        corner_type: FilletCornerType::RollingBall,
    };

    let preview = part.fillet(&step).unwrap().unwrap();
    assert!(
        !preview.bodies[0]
            .body
            .solid
            .mesh()
            .unwrap()
            .triangles
            .is_empty()
    );
    part.apply_step(Step::Fillet(step)).unwrap();
    let rounded = part.body(2).unwrap();
    let (record, _) = rounded.solid.body.to_record().unwrap();
    assert!(rounded.edge_keys(&record).contains(&Some(preserved_rim)));
    assert!(rounded.solid.body.is_manifold_solid().unwrap());
    let samples = [[93.75, 40.0, 6.25], [93.0, 40.0, 7.0]];
    let classes = rounded.solid.body.classify_points(&samples).unwrap();
    assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Inside);
    assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Outside);
}

#[test]
fn asymmetric_fillet_keeps_both_setbacks_on_circular_and_arc_rims() {
    const RADIUS: f64 = 15.0;
    const HEIGHT: f64 = 10.0;
    let semicircle = Loop2 {
        segs: vec![
            Seg2::Arc {
                center: Vec2::ZERO,
                radius: RADIUS,
                start: 0.0,
                sweep: std::f64::consts::PI,
            },
            Seg2::Line {
                a: Vec2::new(-RADIUS, 0.0),
                b: Vec2::new(RADIUS, 0.0),
            },
        ],
    };
    for outer in [Loop2::circle(Vec2::ZERO, RADIUS), semicircle] {
        let part = Part::build(vec![new_solid(
            2,
            Region2 {
                outer,
                holes: vec![],
            },
            HEIGHT,
        )])
        .unwrap();
        let target = part.body(2).unwrap();
        let (record, _) = target.solid.body.to_record().unwrap();
        let edge = record
            .edges
            .iter()
            .zip(target.edge_keys(&record))
            .find_map(|(edge, key)| {
                let on_top = edge
                    .vertices
                    .iter()
                    .all(|&v| (record.vertices[v as usize].point[2] - HEIGHT).abs() < 1e-6);
                (on_top && !matches!(edge.curve, Curve::Line { .. }))
                    .then_some(key)
                    .flatten()
            })
            .expect("upper curved edge");
        for flip in [false, true] {
            let rounded = part
                .fillet(&FilletStep {
                    id: 3,
                    edges: vec![FilletEdge {
                        body: 2,
                        edge: edge.clone(),
                    }],
                    parameters: FilletParameters::Asymmetric {
                        offset1: 1.0,
                        offset2: 2.0,
                        flip,
                    },
                    tangent_chain: true,
                    corner_type: FilletCornerType::RollingBall,
                })
                .unwrap()
                .unwrap()
                .bodies
                .pop()
                .unwrap()
                .body;
            let mesh = rounded.solid.mesh().unwrap();
            let cap_radius = mesh
                .positions
                .iter()
                .filter(|p| (p.z - HEIGHT).abs() < 1e-6)
                .map(|p| p.x.hypot(p.y))
                .fold(0.0, f64::max);
            let wall_height = mesh
                .positions
                .iter()
                .filter(|p| (p.x.hypot(p.y) - RADIUS).abs() < 1e-6)
                .map(|p| p.z)
                .fold(0.0, f64::max);
            let (cap_offset, wall_offset) = if flip { (2.0, 1.0) } else { (1.0, 2.0) };
            assert!(
                (cap_radius - (RADIUS - cap_offset)).abs() < 1e-5,
                "cap radius {cap_radius}"
            );
            assert!(
                (wall_height - (HEIGHT - wall_offset)).abs() < 1e-4,
                "wall height {wall_height}"
            );
        }
    }
}

#[test]
fn fillet_radius_types_build_distinct_sections_and_flip_swaps_the_rails() {
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let key = body
        .edge_keys(&record)
        .into_iter()
        .enumerate()
        .find_map(|(i, key)| {
            let on_top = record.edges[i].vertices.iter().all(|&j| {
                let [_, y, z] = record.vertices[j as usize].point;
                y.abs() < 1e-6 && (z - 12.0).abs() < 1e-6
            });
            if on_top { key } else { None }
        })
        .expect("front top edge");
    let make = |parameters| {
        base.fillet(&FilletStep {
            id: 2,
            edges: vec![FilletEdge {
                body: 1,
                edge: key.clone(),
            }],
            parameters,
            tangent_chain: false,
            corner_type: FilletCornerType::RollingBall,
        })
        .unwrap()
        .unwrap()
        .bodies
        .pop()
        .unwrap()
        .body
    };
    let exact = make(FilletParameters::Constant { radius: 2.0 })
        .solid
        .volume()
        .unwrap();
    let chord = make(FilletParameters::Chord {
        length: 2.0 * std::f64::consts::SQRT_2,
    });
    assert!((chord.solid.volume().unwrap() - exact).abs() < 1e-4);
    let small = make(FilletParameters::Constant { radius: 1.0 })
        .solid
        .volume()
        .unwrap();
    let variable = make(FilletParameters::Variable {
        start_radius: 1.0,
        end_radius: 2.0,
    });
    let volume = variable.solid.volume().unwrap();
    assert!(exact < volume && volume < small);
    let inset = |flip| {
        let rounded = make(FilletParameters::Asymmetric {
            offset1: 1.0,
            offset2: 3.0,
            flip,
        });
        let (record, _) = rounded.solid.body.to_record().unwrap();
        let top = record
            .vertices
            .iter()
            .filter(|v| (v.point[2] - 12.0).abs() < 1e-6)
            .map(|v| v.point[1])
            .fold(f64::INFINITY, f64::min);
        assert!(
            rounded
                .faces
                .iter()
                .flatten()
                .any(|face| face.key.role == "end")
        );
        assert!(!rounded.solid.mesh().unwrap().triangles.is_empty());
        top
    };
    let one = inset(false);
    let other = inset(true);
    assert!((one.min(other) - 1.0).abs() < 1e-5);
    assert!((one.max(other) - 3.0).abs() < 1e-5);
}

#[test]
fn tangent_chain_extends_an_edge_onto_smooth_neighbours() {
    use std::f64::consts::{FRAC_PI_2, PI};
    let outer = Loop2 {
        segs: vec![
            Seg2::Line {
                a: Vec2::new(0.0, -5.0),
                b: Vec2::new(20.0, -5.0),
            },
            Seg2::Arc {
                center: Vec2::new(20.0, 0.0),
                radius: 5.0,
                start: -FRAC_PI_2,
                sweep: PI,
            },
            Seg2::Line {
                a: Vec2::new(20.0, 5.0),
                b: Vec2::new(0.0, 5.0),
            },
            Seg2::Arc {
                center: Vec2::ZERO,
                radius: 5.0,
                start: FRAC_PI_2,
                sweep: PI,
            },
        ],
    };
    let base = Part::build(vec![new_solid(
        1,
        Region2 {
            outer,
            holes: vec![],
        },
        8.0,
    )])
    .unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let edge = body
        .edge_keys(&record)
        .into_iter()
        .enumerate()
        .find_map(|(i, key)| {
            let planar = record.edges[i]
                .vertices
                .iter()
                .all(|&j| (record.vertices[j as usize].point[2] - 8.0).abs() < 1e-6);
            if planar && matches!(record.edges[i].curve, Curve::Line { .. }) {
                key
            } else {
                None
            }
        })
        .expect("top tangent profile edge");
    let rounded = base
        .fillet(&FilletStep {
            id: 2,
            edges: vec![FilletEdge { body: 1, edge }],
            parameters: FilletParameters::Constant { radius: 1.0 },
            tangent_chain: true,
            corner_type: FilletCornerType::RollingBall,
        })
        .unwrap()
        .unwrap()
        .bodies
        .pop()
        .unwrap();
    assert_eq!(rounded.chain.len(), 3);
    assert!(rounded.body.solid.volume().unwrap() < body.solid.volume().unwrap());
}

#[test]
fn fillets_curved_edges_on_multiple_bodies_as_one_feature() {
    let a = Vec2::new(16.0, 0.0);
    let b = Vec2::new(-16.0, 0.0);
    let half_ellipse = || {
        vec![
            Seg2::Conic {
                a,
                apex: Vec2::new(16.0, 10.0),
                b: Vec2::new(0.0, 10.0),
                w: std::f64::consts::FRAC_1_SQRT_2,
            },
            Seg2::Conic {
                a: Vec2::new(0.0, 10.0),
                apex: Vec2::new(-16.0, 10.0),
                b,
                w: std::f64::consts::FRAC_1_SQRT_2,
            },
        ]
    };
    let arc = Loop2 {
        segs: vec![
            Seg2::Arc {
                center: Vec2::ZERO,
                radius: 16.0,
                start: 0.0,
                sweep: std::f64::consts::PI,
            },
            Seg2::Line { a: b, b: a },
        ],
    };
    let ellipse = Loop2 {
        segs: half_ellipse()
            .into_iter()
            .chain(half_ellipse().into_iter().map(|seg| match seg {
                Seg2::Conic { a, apex, b, w } => Seg2::Conic {
                    a: a * -1.0,
                    apex: apex * -1.0,
                    b: b * -1.0,
                    w,
                },
                _ => unreachable!(),
            }))
            .collect(),
    };
    let elliptical_arc = Loop2 {
        segs: half_ellipse()
            .into_iter()
            .chain([Seg2::Line { a: b, b: a }])
            .collect(),
    };
    let spline = Loop2 {
        segs: vec![
            Seg2::Cubic {
                p0: a,
                p1: Vec2::new(10.0, 12.0),
                p2: Vec2::new(-12.0, 16.0),
                p3: b,
            },
            Seg2::Line { a: b, b: a },
        ],
    };
    let steps = [
        arc,
        Loop2::circle(Vec2::ZERO, 16.0),
        ellipse,
        elliptical_arc,
        spline,
    ]
    .into_iter()
    .enumerate()
    .map(|(index, outer)| {
        new_solid(
            index as u32 + 1,
            Region2 {
                outer,
                holes: vec![],
            },
            12.0,
        )
    })
    .collect();
    let mut part = Part::build(steps).unwrap();
    let mut edges = Vec::new();
    let mut volumes = Vec::new();
    for body in &part.bodies {
        let (record, _) = body.solid.body.to_record().unwrap();
        let keys = body.edge_keys(&record);
        let edge = record
            .edges
            .iter()
            .enumerate()
            .find_map(|(i, edge)| {
                (!matches!(edge.curve, Curve::Line { .. }))
                    .then(|| keys[i].clone())
                    .flatten()
            })
            .expect("a curved edge can be referenced");
        edges.push(FilletEdge {
            body: body.id,
            edge,
        });
        volumes.push(body.solid.volume().unwrap());
    }
    part.apply_step(Step::Fillet(FilletStep {
        id: 6,
        edges,
        parameters: FilletParameters::Constant { radius: 0.4 },
        tangent_chain: false,
        corner_type: FilletCornerType::RollingBall,
    }))
    .unwrap();
    for (body, prior) in part.bodies.iter().zip(volumes) {
        assert!(
            (prior - body.solid.volume().unwrap()).abs() > 1e-3,
            "body {}",
            body.id
        );
    }
}

#[test]
fn fillets_named_edges_after_dimension_changes() {
    for circular in [false, true] {
        let build = |width| {
            if circular {
                Step::Revolution(revolution(rectangle(5.0, 0.0, width, 12.0), 0.0, 360.0))
            } else {
                let profile = rectangle(0.0, 0.0, width, 12.0);
                let Step::Extrusion(mut step) = new_solid(2, profile.clone(), 10.0) else {
                    unreachable!()
                };
                step.sides = profile_line_sides(&profile);
                Step::Extrusion(step)
            }
        };
        let base = Part::build(vec![build(10.0)]).unwrap();
        let body = base.body(2).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let edge = body
            .edge_keys(&record)
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let curve = &record.edges[i].curve;
                (if circular {
                    matches!(curve, Curve::Circle { .. })
                } else {
                    matches!(curve, Curve::Line { .. })
                })
                .then_some(key)
                .flatten()
            })
            .expect("pickable edge");
        for width in [10.0, 14.0] {
            let sharp = Part::build(vec![build(width)]).unwrap();
            let part = Part::build(vec![
                build(width),
                Step::Fillet(FilletStep {
                    id: 3,
                    edges: vec![FilletEdge {
                        body: 2,
                        edge: edge.clone(),
                    }],
                    parameters: FilletParameters::Constant { radius: 1.0 },
                    tangent_chain: false,
                    corner_type: FilletCornerType::RollingBall,
                }),
            ])
            .unwrap();
            let sharp = sharp.body(2).unwrap().solid.volume().unwrap();
            let rounded = &part.body(2).unwrap().solid;
            assert!((rounded.volume().unwrap() - sharp).abs() > 0.1);
            assert!(!rounded.mesh().unwrap().triangles.is_empty());
            assert!(part.step().unwrap().contains("MANIFOLD_SOLID_BREP"));
        }
        let missing = EdgeKey::Topology {
            feature: 2,
            signature: "gone".into(),
            index: 0,
            middle: Default::default(),
        };
        let (partial, failure) = Part::replay(vec![
            build(10.0),
            Step::Fillet(FilletStep {
                id: 3,
                edges: vec![FilletEdge {
                    body: 2,
                    edge: missing,
                }],
                parameters: FilletParameters::Constant { radius: 1.0 },
                tangent_chain: false,
                corner_type: FilletCornerType::RollingBall,
            }),
            new_solid(4, rectangle(90.0, 90.0, 2.0, 2.0), 2.0),
        ]);
        assert!(failure.is_none());
        let partial = partial.unwrap();
        assert_eq!(partial.blocked_fillets, [3]);
        assert_eq!(partial.bodies.len(), 2);
    }
}

#[test]
fn chamfer_types_build_exact_volumes_and_match_frame_directions() {
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
    let body = base.body(1).unwrap();
    let base_volume = body.solid.volume().unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let key = body
        .edge_keys(&record)
        .into_iter()
        .enumerate()
        .find_map(|(i, key)| {
            let on_top_front = record.edges[i].vertices.iter().all(|&j| {
                let [_, y, z] = record.vertices[j as usize].point;
                y.abs() < 1e-6 && (z - 12.0).abs() < 1e-6
            });
            if on_top_front { key } else { None }
        })
        .expect("front top edge");

    let pick = FilletEdge {
        body: 1,
        edge: key.clone(),
    };
    let frame = base.chamfer_frame(&[pick], false).unwrap().unwrap();
    assert!((frame.origin[0] - 15.0).abs() < 1e-5);
    assert!(frame.origin[1].abs() < 1e-5);
    assert!((frame.origin[2] - 12.0).abs() < 1e-5);
    assert!((frame.wedge - std::f64::consts::FRAC_PI_2).abs() < 1e-6);

    let make = |parameters| {
        base.chamfer(&ChamferStep {
            id: 2,
            edges: vec![FilletEdge {
                body: 1,
                edge: key.clone(),
            }],
            parameters,
            tangent_chain: false,
            corner_type: ChamferCornerType::Miter,
        })
        .unwrap()
        .unwrap()
        .bodies
        .pop()
        .unwrap()
        .body
    };

    // Equal distance: removes 0.5 * 2 * 2 * 30 = 60
    let equal = make(ChamferParameters::EqualDistance { distance: 2.0 });
    assert!((base_volume - equal.solid.volume().unwrap() - 60.0).abs() < 1e-3);
    assert!(!equal.solid.mesh().unwrap().triangles.is_empty());

    // Two distances: removes 0.5 * 1 * 3 * 30 = 45, with setback 1 along dir1 and 3 along dir2
    let two = make(ChamferParameters::TwoDistances {
        distance1: 1.0,
        distance2: 3.0,
    });
    assert!((base_volume - two.solid.volume().unwrap() - 45.0).abs() < 1e-3);
    let two_mesh = two.solid.mesh().unwrap();
    let project_max_setback = |mesh: &solidcore_tess::Mesh, dir: [f64; 3], other_dir: [f64; 3]| {
        let origin = Vec3::from(frame.origin);
        let d = Vec3::from(dir);
        let o = Vec3::from(other_dir);
        mesh.positions
            .iter()
            .filter(|p| {
                let delta = **p - origin;
                delta.x.abs() < 15.0 + 1e-5 && dot(delta, o).abs() < 1e-5 && dot(delta, d) > 1e-5
            })
            .map(|p| dot(*p - origin, d))
            .fold(f64::INFINITY, f64::min)
    };
    assert!((project_max_setback(&two_mesh, frame.dir1, frame.dir2) - 1.0).abs() < 1e-4);
    assert!((project_max_setback(&two_mesh, frame.dir2, frame.dir1) - 3.0).abs() < 1e-4);

    // Distance and angle: 2 mm along primary face, 30° -> second setback = 2 * tan(30°)
    let expected_d2 = 2.0 * 30.0_f64.to_radians().tan();
    let expected_removed = 0.5 * 2.0 * expected_d2 * 30.0;
    for flip in [false, true] {
        let angled = make(ChamferParameters::DistanceAngle {
            distance: 2.0,
            angle: 30.0,
            flip,
        });
        assert!((base_volume - angled.solid.volume().unwrap() - expected_removed).abs() < 1e-3);
        let mesh = angled.solid.mesh().unwrap();
        let (primary, secondary) = if flip {
            (frame.dir2, frame.dir1)
        } else {
            (frame.dir1, frame.dir2)
        };
        assert!((project_max_setback(&mesh, primary, secondary) - 2.0).abs() < 1e-4);
        assert!((project_max_setback(&mesh, secondary, primary) - expected_d2).abs() < 1e-4);
    }
}

#[test]
fn chamfer_tangent_chain_keeps_consistent_sides() {
    use std::f64::consts::{FRAC_PI_2, PI};
    let outer = Loop2 {
        segs: vec![
            Seg2::Line {
                a: Vec2::new(0.0, -5.0),
                b: Vec2::new(20.0, -5.0),
            },
            Seg2::Arc {
                center: Vec2::new(20.0, 0.0),
                radius: 5.0,
                start: -FRAC_PI_2,
                sweep: PI,
            },
            Seg2::Line {
                a: Vec2::new(20.0, 5.0),
                b: Vec2::new(0.0, 5.0),
            },
            Seg2::Arc {
                center: Vec2::ZERO,
                radius: 5.0,
                start: FRAC_PI_2,
                sweep: PI,
            },
        ],
    };
    let base = Part::build(vec![new_solid(
        1,
        Region2 {
            outer,
            holes: vec![],
        },
        8.0,
    )])
    .unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let edge = body
        .edge_keys(&record)
        .into_iter()
        .enumerate()
        .find_map(|(i, key)| {
            let planar = record.edges[i]
                .vertices
                .iter()
                .all(|&j| (record.vertices[j as usize].point[2] - 8.0).abs() < 1e-6);
            if planar && matches!(record.edges[i].curve, Curve::Line { .. }) {
                key
            } else {
                None
            }
        })
        .expect("top tangent profile edge");
    let bevelled = base
        .chamfer(&ChamferStep {
            id: 2,
            edges: vec![FilletEdge { body: 1, edge }],
            parameters: ChamferParameters::TwoDistances {
                distance1: 1.0,
                distance2: 2.0,
            },
            tangent_chain: true,
            corner_type: ChamferCornerType::Miter,
        })
        .unwrap()
        .unwrap()
        .bodies
        .pop()
        .unwrap();
    assert_eq!(bevelled.chain.len(), 3);
    assert!(bevelled.body.solid.volume().unwrap() < body.solid.volume().unwrap());
    assert!(!bevelled.body.solid.mesh().unwrap().triangles.is_empty());
}

#[test]
fn chamfer_corner_types_build_distinct_corner_geometries() {
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 20.0)]).unwrap();
    let body = base.body(1).unwrap();
    let base_vol = body.solid.volume().unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let keys = body.edge_keys(&record);
    // Three edges meeting at corner (40, 30, 20)
    let corner = [40.0, 30.0, 20.0];
    let corner_edges: Vec<FilletEdge> = record
        .edges
        .iter()
        .zip(&keys)
        .filter_map(|(edge, key)| {
            let touches = edge.vertices.iter().any(|&v| {
                let p = record.vertices[v as usize].point;
                (p[0] - corner[0]).abs() + (p[1] - corner[1]).abs() + (p[2] - corner[2]).abs()
                    < 1e-6
            });
            touches.then(|| FilletEdge {
                body: 1,
                edge: key.clone().unwrap(),
            })
        })
        .collect();
    assert_eq!(corner_edges.len(), 3);

    let build = |corner_type: ChamferCornerType| {
        base.chamfer(&ChamferStep {
            id: 2,
            edges: corner_edges.clone(),
            parameters: ChamferParameters::EqualDistance { distance: 2.0 },
            tangent_chain: false,
            corner_type,
        })
        .unwrap_or_else(|e| panic!("corner_type {corner_type:?} failed: {e}"))
        .unwrap()
        .bodies
        .pop()
        .unwrap()
        .body
    };

    // 1. Miter: 9 faces, removes 174
    let miter = build(ChamferCornerType::Miter);
    let miter_vol = miter.solid.volume().unwrap();
    assert!(
        (base_vol - miter_vol - 174.0).abs() < 1e-3,
        "miter removed {}",
        base_vol - miter_vol
    );
    assert_eq!(miter.faces.len(), 9);
    assert!(!miter.solid.mesh().unwrap().triangles.is_empty());

    // 2. Chamfer (Facet): 10 faces (triangular corner), removes 174 + 2/3
    let facet = build(ChamferCornerType::Chamfer);
    let facet_vol = facet.solid.volume().unwrap();
    assert!(
        (base_vol - facet_vol - (174.0 + 2.0 / 3.0)).abs() < 1e-3,
        "facet removed {}",
        base_vol - facet_vol
    );
    assert_eq!(facet.faces.len(), 10);
    assert!(!facet.solid.mesh().unwrap().triangles.is_empty());

    // 3. Blend (Hexagonal flat corner): 10 faces, removes more than Facet (plane u+v+w = 3d = 6)
    // Volume of pyramid u+v+w < 6 is 6^3/6 = 36, minus 3 outer tips? Wait: u+v+w < 6 minus the 3
    // chamfer wedges beyond u+v+w=6: let's verify exact closed form!
    // Compared to facet (u+v+w = 4), moving plane from 4 to 6 removes the frustum between
    // u+v+w = 4 and u+v+w = 6 inside the corner, strictly more volume than facet.
    let blend = build(ChamferCornerType::Blend);
    let blend_vol = blend.solid.volume().unwrap();
    assert!(
        blend_vol < facet_vol - 1.0,
        "blend_vol {blend_vol} vs facet_vol {facet_vol}"
    );
    assert_eq!(blend.faces.len(), 10);
    // Check the corner face has 6 edges (a hexagon!)
    let (blend_rec, _) = blend.solid.body.to_record().unwrap();
    let hex_face = blend_rec.faces.iter().enumerate().find(|(i, f)| {
        blend.faces[*i].is_none()
            && matches!(
                f.surface,
                Surface::Plane { .. } | Surface::PlaneThrough { .. }
            )
            && f.loops
                .iter()
                .any(|l| matches!(l, Loop::Edges { edges } if edges.len() == 6))
    });
    assert!(
        hex_face.is_some(),
        "expected hexagonal corner face in Blend mode"
    );
    assert!(!blend.solid.mesh().unwrap().triangles.is_empty());

    // 4. Smooth Blend (curved 6-sided setback patch)
    let smooth = build(ChamferCornerType::SmoothBlend);
    let smooth_vol = smooth.solid.volume().unwrap();
    assert!(
        smooth_vol < miter_vol,
        "smooth_vol {smooth_vol} vs miter_vol {miter_vol}"
    );
    assert!(
        smooth.faces.len() >= 10,
        "smooth faces {}",
        smooth.faces.len()
    );
    let (smooth_rec, _) = smooth.solid.body.to_record().unwrap();
    let curved_corner = smooth_rec.faces.iter().enumerate().any(|(i, f)| {
        smooth.faces[i].is_none()
            && !matches!(
                f.surface,
                Surface::Plane { .. } | Surface::PlaneThrough { .. }
            )
    });
    assert!(
        curved_corner,
        "expected curved corner patch in SmoothBlend mode"
    );
    assert!(!smooth.solid.mesh().unwrap().triangles.is_empty());

    // Also verify TwoDistances, DistanceAngle, and single-edge across all 4 corner types
    for corner_type in [
        ChamferCornerType::Miter,
        ChamferCornerType::Chamfer,
        ChamferCornerType::Blend,
        ChamferCornerType::SmoothBlend,
    ] {
        for params in [
            ChamferParameters::TwoDistances {
                distance1: 1.0,
                distance2: 2.0,
            },
            ChamferParameters::DistanceAngle {
                distance: 1.5,
                angle: 35.0,
                flip: false,
            },
        ] {
            let res = base
                .chamfer(&ChamferStep {
                    id: 2,
                    edges: corner_edges.clone(),
                    parameters: params,
                    tangent_chain: false,
                    corner_type,
                })
                .unwrap_or_else(|e| panic!("3-edge {corner_type:?} failed: {e}"))
                .unwrap()
                .bodies
                .pop()
                .unwrap()
                .body;
            assert!(!res.solid.mesh().unwrap().triangles.is_empty());
        }
        // Single edge (no 3-edge corner) must also succeed cleanly
        let single = base
            .chamfer(&ChamferStep {
                id: 2,
                edges: vec![corner_edges[0].clone()],
                parameters: ChamferParameters::EqualDistance { distance: 2.0 },
                tangent_chain: false,
                corner_type,
            })
            .unwrap_or_else(|e| panic!("1-edge {corner_type:?} failed: {e}"))
            .unwrap()
            .bodies
            .pop()
            .unwrap()
            .body;
        assert!(!single.solid.mesh().unwrap().triangles.is_empty());
    }
}

#[test]
fn fillet_corner_types_build_rolling_ball_and_setback() {
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 20.0)]).unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let keys = body.edge_keys(&record);
    let corner = [40.0, 30.0, 20.0];
    let corner_edges: Vec<FilletEdge> = record
        .edges
        .iter()
        .zip(&keys)
        .filter_map(|(edge, key)| {
            let touches = edge.vertices.iter().any(|&v| {
                let p = record.vertices[v as usize].point;
                (p[0] - corner[0]).abs() + (p[1] - corner[1]).abs() + (p[2] - corner[2]).abs()
                    < 1e-6
            });
            touches.then(|| FilletEdge {
                body: 1,
                edge: key.clone().unwrap(),
            })
        })
        .collect();
    assert_eq!(corner_edges.len(), 3);

    // Verify ChamferFrame also returns valid start_point / end_point along the edge
    let frame = base
        .chamfer_frame(&corner_edges[..1], false)
        .expect("chamfer_frame result")
        .expect("chamfer_frame for fillet gizmo");
    let span = Vec3::from(frame.end_point) - Vec3::from(frame.start_point);
    assert!(magnitude(span) > 10.0);

    let build =
        |parameters: FilletParameters, corner_type: FilletCornerType, edges: Vec<FilletEdge>| {
            base.fillet(&FilletStep {
                id: 2,
                edges,
                parameters,
                tangent_chain: false,
                corner_type,
            })
            .unwrap_or_else(|e| panic!("fillet {parameters:?} {corner_type:?} failed: {e}"))
            .unwrap()
            .bodies
            .pop()
            .unwrap()
            .body
        };

    // Constant radius: RollingBall (3-sided spherical corner) vs Setback (6-sided setback patch)
    let rolling = build(
        FilletParameters::Constant { radius: 2.0 },
        FilletCornerType::RollingBall,
        corner_edges.clone(),
    );
    let setback = build(
        FilletParameters::Constant { radius: 2.0 },
        FilletCornerType::Setback,
        corner_edges.clone(),
    );
    let rolling_vol = rolling.solid.volume().unwrap();
    let setback_vol = setback.solid.volume().unwrap();
    assert!(
        (rolling_vol - setback_vol).abs() > 0.1,
        "expected distinct volumes: rolling={rolling_vol}, setback={setback_vol}"
    );
    assert!(!rolling.solid.mesh().unwrap().triangles.is_empty());
    assert!(!setback.solid.mesh().unwrap().triangles.is_empty());

    let (setback_rec, _) = setback.solid.body.to_record().unwrap();
    let has_six_sided_corner = setback_rec.faces.iter().enumerate().any(|(i, f)| {
        setback.faces[i].is_none()
            && f.loops
                .iter()
                .any(|l| matches!(l, Loop::Edges { edges } if edges.len() == 6))
    });
    assert!(has_six_sided_corner, "expected 6-sided setback corner face");

    // Chord and Asymmetric on 3-edge corner for both RollingBall and Setback
    for corner_type in [FilletCornerType::RollingBall, FilletCornerType::Setback] {
        for params in [
            FilletParameters::Chord { length: 3.0 },
            FilletParameters::Asymmetric {
                offset1: 1.5,
                offset2: 2.5,
                flip: false,
            },
        ] {
            let res = build(params, corner_type, corner_edges.clone());
            assert!(!res.solid.mesh().unwrap().triangles.is_empty());
        }
        // Single edge must succeed cleanly in both modes
        let single = build(
            FilletParameters::Constant { radius: 2.0 },
            corner_type,
            vec![corner_edges[0].clone()],
        );
        assert!(!single.solid.mesh().unwrap().triangles.is_empty());
    }
}

#[test]
fn pulls_fillet_face_and_curved_spline_face() {
    // 1. Fillet face on a box
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 15.0)]).unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let top_front_edge = body
        .edge_keys(&record)
        .into_iter()
        .enumerate()
        .find_map(|(i, key)| {
            let matches = record.edges[i].vertices.iter().all(|&j| {
                let [_, y, z] = record.vertices[j as usize].point;
                y.abs() < 1e-6 && (z - 15.0).abs() < 1e-6
            });
            matches.then_some(key).flatten()
        })
        .expect("top-front edge");
    let filleted = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 15.0),
        Step::Fillet(FilletStep {
            id: 2,
            edges: vec![FilletEdge {
                body: 1,
                edge: top_front_edge.clone(),
            }],
            parameters: FilletParameters::Constant { radius: 4.0 },
            tangent_chain: false,
            corner_type: FilletCornerType::RollingBall,
        }),
    ])
    .unwrap();
    let fbody = filleted.body(1).unwrap();
    let (frecord, _) = fbody.solid.body.to_record().unwrap();
    let fkeys = fbody.face_keys();
    let fillet_idx = frecord
        .faces
        .iter()
        .position(|f| {
            !matches!(
                f.surface,
                Surface::Plane { .. } | Surface::PlaneThrough { .. }
            )
        })
        .expect("fillet face");
    let fillet_key = fkeys[fillet_idx].clone().expect("fillet face key");
    let fframe = filleted
        .pull_frame(&[FacePick {
            body: 1,
            face: fillet_key.clone(),
        }])
        .unwrap()
        .expect("fillet pull frame");
    assert!(
        fframe.normal[1] < -0.5 && fframe.normal[2] > 0.5,
        "fillet normal should point outward along (-Y, +Z), got {:?}",
        fframe.normal
    );
    let pulled_fillet = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 15.0),
        Step::Fillet(FilletStep {
            id: 2,
            edges: vec![FilletEdge {
                body: 1,
                edge: top_front_edge,
            }],
            parameters: FilletParameters::Constant { radius: 4.0 },
            tangent_chain: false,
            corner_type: FilletCornerType::RollingBall,
        }),
        Step::Pull(PullStep {
            id: 3,
            faces: vec![FacePick {
                body: 1,
                face: fillet_key,
            }],
            distance: -1.0,
        }),
    ])
    .unwrap();
    let vol_before = fbody.solid.volume().unwrap();
    let vol_after = pulled_fillet.body(1).unwrap().solid.volume().unwrap();
    assert!(
        vol_after < vol_before,
        "pulling fillet inward should shrink volume: before={vol_before}, after={vol_after}"
    );

    // 2. Curved spline-extruded face
    let curved = Region2 {
        outer: Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(20.0, 0.0),
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 0.0),
                    b: Vec2::new(20.0, 12.0),
                },
                Seg2::Cubic {
                    p0: Vec2::new(20.0, 12.0),
                    p1: Vec2::new(14.0, 18.0),
                    p2: Vec2::new(6.0, 18.0),
                    p3: Vec2::new(0.0, 12.0),
                },
                Seg2::Line {
                    a: Vec2::new(0.0, 12.0),
                    b: Vec2::new(0.0, 0.0),
                },
            ],
        },
        holes: vec![],
    };
    let sbase = Part::build(vec![new_solid(1, curved.clone(), 10.0)]).unwrap();
    let sbody = sbase.body(1).unwrap();
    let (srecord, _) = sbody.solid.body.to_record().unwrap();
    let skeys = sbody.face_keys();
    let spline_idx = srecord
        .faces
        .iter()
        .position(|f| {
            matches!(
                f.surface,
                Surface::Spline { .. } | Surface::RationalSpline { .. }
            )
        })
        .expect("spline curved face");
    let spline_key = skeys[spline_idx].clone().expect("spline face key");
    let sframe = sbase
        .pull_frame(&[FacePick {
            body: 1,
            face: spline_key.clone(),
        }])
        .unwrap()
        .expect("spline pull frame");
    assert!(
        sframe.normal[1] > 0.9 && (sframe.origin[2] - 5.0).abs() < 1e-2,
        "spline normal should point +Y at mid-height: origin={:?}, normal={:?}",
        sframe.origin,
        sframe.normal
    );

    // 3. Conical curved face (tapered cylinder)
    let cone_step = Step::Extrusion(ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: Some(Region2 {
            outer: Loop2 {
                segs: vec![Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 10.0,
                    start: 0.0,
                    sweep: std::f64::consts::TAU,
                }],
            },
            holes: vec![],
        }),
        profiles: vec![],
        faces: vec![],
        depth: 15.0,
        taper_angle: -10.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    });
    let cbase = Part::build(vec![cone_step]).unwrap();
    let cbody = cbase.body(1).unwrap();
    let (crecord, _) = cbody.solid.body.to_record().unwrap();
    let ckeys = cbody.face_keys();
    let cone_idx = crecord
        .faces
        .iter()
        .position(|f| {
            !matches!(
                f.surface,
                Surface::Plane { .. } | Surface::PlaneThrough { .. }
            )
        })
        .expect("conical face");
    let cone_key = ckeys[cone_idx].clone().expect("cone face key");
    let cframe = cbase
        .pull_frame(&[FacePick {
            body: 1,
            face: cone_key.clone(),
        }])
        .unwrap()
        .expect("cone pull frame");
    assert!(
        cframe.normal[2] > 0.1,
        "tapered cone outward normal should tilt upward (+Z), got {:?}",
        cframe.normal
    );
    let cpulled = Part::build(vec![
        Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![Seg2::Arc {
                        center: Vec2::new(0.0, 0.0),
                        radius: 10.0,
                        start: 0.0,
                        sweep: std::f64::consts::TAU,
                    }],
                },
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 15.0,
            taper_angle: -10.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        }),
        Step::Pull(PullStep {
            id: 2,
            faces: vec![FacePick {
                body: 1,
                face: cone_key,
            }],
            distance: 2.0,
        }),
    ])
    .unwrap();
    assert!(
        cpulled.body(1).unwrap().solid.volume().unwrap() > cbody.solid.volume().unwrap(),
        "pulling conical face outward should increase volume"
    );
}

#[test]
fn an_edge_named_by_a_topology_is_found_where_it_was_when_the_kernel_lists_it_otherwise() {
    let solid = || new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 10.0);
    let keys = |part: &Part| {
        let body = part.body(1).unwrap();
        body.edge_keys(&body.solid.body.to_record().unwrap().0)
    };
    let first = keys(&Part::build(vec![solid()]).unwrap())
        .into_iter()
        .flatten()
        .next()
        .unwrap();
    let chamfer = || {
        Step::Chamfer(ChamferStep {
            id: 2,
            edges: vec![FilletEdge {
                body: 1,
                edge: first.clone(),
            }],
            parameters: ChamferParameters::EqualDistance { distance: 2.0 },
            tangent_chain: false,
            corner_type: ChamferCornerType::Miter,
        })
    };
    let names = keys(&Part::build(vec![solid(), chamfer()]).unwrap());
    let named = names
        .iter()
        .flatten()
        .find(|key| matches!(key, EdgeKey::Topology { feature: 2, .. }))
        .unwrap();
    let EdgeKey::Topology {
        signature: made,
        index: at,
        middle: Beside(Some(place)),
        ..
    } = named
    else {
        panic!("{named:?} has no middle");
    };
    let rounded = |signature: &str, index: usize, middle: Option<[f64; 3]>| {
        let edge = EdgeKey::Topology {
            feature: 2,
            signature: signature.into(),
            index,
            middle: Beside(middle),
        };
        let part = Part::build(vec![
            solid(),
            chamfer(),
            Step::Fillet(FilletStep {
                id: 3,
                edges: vec![FilletEdge { body: 1, edge }],
                parameters: FilletParameters::Constant { radius: 0.5 },
                tangent_chain: false,
                corner_type: FilletCornerType::RollingBall,
            }),
        ])?;
        part.body(1)?.solid.volume()
    };
    let expected = rounded(made, *at, None).unwrap();
    let other = "0123456789abcdef";
    let found = rounded(other, at + 1, Some(*place)).unwrap();
    assert!((found - expected).abs() < 1e-9, "{found} {expected}");
    // Nothing tells where it was, or no edge is there now.
    assert!(rounded(other, *at, None).is_err());
    let [x, y, z] = *place;
    assert!(rounded(other, *at, Some([x, y, z + 0.01])).is_err());
    // The topology is the same, so the edge is not in it.
    assert!(rounded(made, 999, Some(*place)).is_err());
    // Two edges are there.
    let twice = [names.clone(), names.clone()].concat();
    let lost = EdgeKey::Topology {
        feature: 2,
        signature: other.into(),
        index: *at,
        middle: Beside(Some(*place)),
    };
    assert!(edge_key_index(&names, &lost).is_some());
    assert_eq!(edge_key_index(&twice, &lost), None);
}

#[test]
fn a_fillet_that_lost_some_edges_rounds_the_rest() {
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 10.0)]).unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let edge = body
        .edge_keys(&record)
        .into_iter()
        .flatten()
        .next()
        .unwrap();
    let lost = EdgeKey::Topology {
        feature: 1,
        signature: "gone".into(),
        index: 0,
        middle: Default::default(),
    };
    let fillet = |edges: Vec<EdgeKey>| {
        Step::Fillet(FilletStep {
            id: 2,
            edges: edges
                .into_iter()
                .map(|edge| FilletEdge { body: 1, edge })
                .collect(),
            parameters: FilletParameters::Constant { radius: 2.0 },
            tangent_chain: false,
            corner_type: FilletCornerType::RollingBall,
        })
    };
    let volume = |part: &Part| part.body(1).unwrap().solid.volume().unwrap();

    let whole = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 10.0),
        fillet(vec![edge.clone()]),
    ])
    .unwrap();
    let partial = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 10.0),
        fillet(vec![edge, lost.clone()]),
    ])
    .unwrap();
    assert!((volume(&partial) - volume(&whole)).abs() < 1e-6);
    assert!(volume(&partial) < volume(&base));
    assert_eq!(partial.lost_edges, vec![(2, 1, 2)]);
    assert!(partial.blocked_fillets.is_empty());

    // With none of its edges left the fillet is blocked, as before.
    let (none, failure) = Part::replay(vec![
        new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 10.0),
        fillet(vec![lost]),
    ]);
    let none = none.unwrap();
    assert!(failure.is_none());
    assert_eq!(none.blocked_fillets, vec![2]);
    assert!(none.lost_edges.is_empty());
}
