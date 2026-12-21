//! Face names that outlast small edits to the sketches the faces were made from.

use std::f64::consts::{FRAC_PI_2, FRAC_PI_4};

use solidcore_record::brep::Surface;
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::{new_solid, rectangle};
use crate::timeline::math::{dot, magnitude};
use crate::timeline::profile::{CircularSide, CurveSide, Side, profile_line_sides};
use crate::timeline::steps::{ExtrusionExtents, ExtrusionStep, FaceKey, Operation, Step};
use crate::timeline::{ModelBody, Part};

const RECTANGLE: [&str; 4] = ["Line-1", "Line-2", "Line-3", "Line-4"];

fn key(feature: u32, role: &str) -> FaceKey {
    FaceKey {
        feature,
        role: role.into(),
    }
}

/// The profile's straight sides, named in loop order.
fn named_sides(profile: &Region2, names: &[&str]) -> Vec<Side> {
    profile_line_sides(profile)
        .into_iter()
        .zip(names)
        .map(|(side, name)| Side {
            id: (*name).into(),
            ..side
        })
        .collect()
}

/// A plate 10 thick on the profile, its straight sides named as given.
fn plate(profile: Region2, names: &[&str], curves: Vec<CurveSide>) -> Step {
    let Step::Extrusion(mut step) = new_solid(1, profile.clone(), 10.0) else {
        unreachable!()
    };
    step.sides = named_sides(&profile, names);
    step.curve_sides = curves;
    Step::Extrusion(step)
}

/// Pockets 5 deep from the top of the plate, one for each circle `(x, y, radius, id)`.
fn pockets(holes: &[(f64, f64, f64, &str)]) -> Step {
    Step::Extrusion(ExtrusionStep {
        id: 2,
        support: Some(key(1, "end")),
        plane: None,
        profile: None,
        profiles: holes
            .iter()
            .map(|&(x, y, radius, _)| Region2 {
                outer: Loop2::circle(Vec2::new(x, y), radius),
                holes: vec![],
            })
            .collect(),
        faces: vec![],
        depth: 5.0,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Cut,
        target: Some(1),
        reverse: false,
        sides: vec![],
        circular_sides: holes
            .iter()
            .map(|&(x, y, radius, id)| CircularSide {
                id: id.into(),
                center: Vec2::new(x, y),
                radius,
            })
            .collect(),
        curve_sides: vec![],
    })
}

/// A circular pocket 1 deep on the face `support` of `part`, at `(x, y)` on the plate's top.
fn pocket_on(part: &Part, id: u32, support: FaceKey, x: f64, y: f64) -> Step {
    let top = part.support(&key(1, "end")).unwrap().2.frame;
    let frame = part.support(&support).unwrap().2.frame;
    let world = top.origin + top.x * x + top.y * y;
    let (x, y) = (
        dot(world - frame.origin, frame.x),
        dot(world - frame.origin, frame.y),
    );
    let Step::Extrusion(mut step) = pockets(&[(x, y, 1.0, "Circle-9")]) else {
        unreachable!()
    };
    step.id = id;
    step.support = Some(support);
    step.depth = 1.0;
    Step::Extrusion(step)
}

fn body(part: &Part) -> &ModelBody {
    &part.bodies[0]
}

/// The face the name gives, which must be one face.
fn named(part: &Part, name: &FaceKey) -> usize {
    body(part)
        .face_index(name)
        .unwrap_or_else(|| panic!("no face is named {}:{}", name.feature, name.role))
}

/// The center of the circle around a pocket floor, in the coordinates of the plate's top.
fn floor_center(part: &Part, face: usize) -> Vec2 {
    let frame = part.support(&key(1, "end")).unwrap().2.frame;
    let region = body(part).face_region(face, frame).unwrap();
    let [Seg2::Arc { center, .. }] = region.outer.segs.as_slice() else {
        panic!("the floor is not round");
    };
    *center
}

fn near(a: Vec2, x: f64, y: f64) -> bool {
    (a.x - x).hypot(a.y - y) < 1e-6
}

#[test]
fn round_walls_keep_their_names_when_the_profile_gains_a_curve() {
    let hole = || pockets(&[(20.0, 20.0, 5.0, "Circle-1")]);
    let before = Part::build(vec![
        plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
        hole(),
    ])
    .unwrap();
    // A chamfer at a corner of the plate adds a line before the pocket's faces.
    let chamfered = Region2 {
        outer: Loop2::polygon(
            &[
                [0.0, 0.0],
                [55.0, 0.0],
                [60.0, 5.0],
                [60.0, 40.0],
                [0.0, 40.0],
            ]
            .map(Vec2::from),
        ),
        holes: vec![],
    };
    let after = Part::build(vec![
        plate(
            chamfered,
            &["Line-1", "Line-5", "Line-2", "Line-3", "Line-4"],
            vec![],
        ),
        hole(),
    ])
    .unwrap();
    let wall = key(2, "side:Circle-1");
    for part in [&before, &after] {
        let (record, _) = body(part).solid.body.to_record().unwrap();
        let face = named(part, &wall);
        assert!(matches!(
            record.faces[face].surface,
            Surface::Cylinder { .. }
        ));
        assert_eq!(body(part).face_keys()[face].as_ref(), Some(&wall));
    }
}

#[test]
fn edges_of_a_later_profile_are_named_by_its_faces() {
    let part = Part::build(vec![
        plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
        pockets(&[(20.0, 20.0, 5.0, "Circle-1"), (45.0, 20.0, 5.0, "Circle-2")]),
    ])
    .unwrap();
    let (record, _) = body(&part).solid.body.to_record().unwrap();
    let keys = body(&part).edge_keys(&record);
    let rim = crate::timeline::EdgeKey::Faces {
        faces: [key(2, "end:Circle-2"), key(2, "side:Circle-2")],
    };
    let index = body(&part).edge_index(&record, &rim).unwrap();
    assert_eq!(keys[index].as_ref(), Some(&rim));
}

#[test]
fn a_new_profile_does_not_take_the_name_of_the_first_profile_end() {
    let one = Part::build(vec![
        plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
        pockets(&[(20.0, 20.0, 5.0, "Circle-1")]),
    ])
    .unwrap();
    let two = Part::build(vec![
        plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
        pockets(&[(20.0, 20.0, 5.0, "Circle-1"), (45.0, 20.0, 5.0, "Circle-2")]),
    ])
    .unwrap();
    let floor = key(2, "end");
    assert!(near(floor_center(&one, named(&one, &floor)), 20.0, 20.0));
    assert!(near(floor_center(&two, named(&two, &floor)), 20.0, 20.0));
    let second = key(2, "end:Circle-2");
    assert!(near(floor_center(&two, named(&two, &second)), 45.0, 20.0));

    // Features on either floor build by those names.
    for (support, x) in [(floor, 20.0), (second, 45.0)] {
        let part = Part::build(vec![
            plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
            pockets(&[(20.0, 20.0, 5.0, "Circle-1"), (45.0, 20.0, 5.0, "Circle-2")]),
            pocket_on(&two, 3, support, x, 20.0),
        ])
        .unwrap();
        assert!(near(
            floor_center(&part, named(&part, &key(3, "end"))),
            x,
            20.0
        ));
    }
}

/// A profile with a spline for its right side, `width` wide, its top left corner cut off
/// when `chamfer`.
fn spline_profile(width: f64, chamfer: bool) -> (Region2, Vec<&'static str>, CurveSide) {
    let spline = Seg2::Cubic {
        p0: Vec2::new(width, 0.0),
        p1: Vec2::new(width + 10.0, 10.0),
        p2: Vec2::new(width - 10.0, 30.0),
        p3: Vec2::new(width, 40.0),
    };
    let line = |a: [f64; 2], b: [f64; 2]| Seg2::Line {
        a: Vec2::from(a),
        b: Vec2::from(b),
    };
    let mut segs = vec![line([0.0, 0.0], [width, 0.0]), spline];
    let names = if chamfer {
        segs.extend([
            line([width, 40.0], [10.0, 40.0]),
            line([10.0, 40.0], [0.0, 30.0]),
            line([0.0, 30.0], [0.0, 0.0]),
        ]);
        vec!["Line-1", "Line-2", "Line-4", "Line-3"]
    } else {
        segs.extend([
            line([width, 40.0], [0.0, 40.0]),
            line([0.0, 40.0], [0.0, 0.0]),
        ]);
        vec!["Line-1", "Line-2", "Line-3"]
    };
    let profile = Region2 {
        outer: Loop2 { segs },
        holes: vec![],
    };
    let curve = CurveSide {
        id: "Spline-1".into(),
        segments: vec![spline],
    };
    (profile, names, curve)
}

#[test]
fn spline_walls_are_named_by_their_curve() {
    let wall = key(1, "side:Spline-1");
    for (width, chamfer) in [(60.0, false), (70.0, false), (60.0, true)] {
        let (profile, names, curve) = spline_profile(width, chamfer);
        let part = Part::build(vec![plate(profile, &names, vec![curve])]).unwrap();
        let (record, _) = body(&part).solid.body.to_record().unwrap();
        let face = named(&part, &wall);
        assert!(
            !matches!(record.faces[face].surface, Surface::Plane { .. }),
            "{width} {chamfer}"
        );
    }
}

#[test]
fn ellipse_walls_are_named_by_their_curve() {
    let (rx, ry) = (10.0, 5.0);
    let w = FRAC_PI_4.cos();
    let at = |t: f64, scale: f64| Vec2::new(scale * rx * t.cos(), scale * ry * t.sin());
    let segments: Vec<_> = (0..4)
        .map(|i| {
            let (t1, t2) = (f64::from(i) * FRAC_PI_2, f64::from(i + 1) * FRAC_PI_2);
            Seg2::Conic {
                a: at(t1, 1.0),
                apex: at(0.5 * (t1 + t2), 1.0 / w),
                b: at(t2, 1.0),
                w,
            }
        })
        .collect();
    let profile = Region2 {
        outer: Loop2 {
            segs: segments.clone(),
        },
        holes: vec![],
    };
    let curve = CurveSide {
        id: "Ellipse-1".into(),
        segments,
    };
    let part = Part::build(vec![plate(profile, &[], vec![curve])]).unwrap();
    let names = body(&part).face_keys();
    let walls: Vec<_> = names
        .iter()
        .flatten()
        .filter(|name| name.role.starts_with("side:Ellipse-1"))
        .collect();
    assert!(
        !walls.is_empty(),
        "{:?}",
        names.iter().flatten().map(|k| &k.role).collect::<Vec<_>>()
    );
}

/// A slot `depth` deep from the top of the plate, `rect` in the top's coordinates.
fn slot(id: u32, rect: Region2, depth: f64) -> Step {
    Step::Extrusion(ExtrusionStep {
        id,
        support: Some(key(1, "end")),
        plane: None,
        profile: Some(rect.clone()),
        profiles: vec![],
        faces: vec![],
        depth,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Cut,
        target: Some(1),
        reverse: false,
        sides: named_sides(&rect, &["Line-11", "Line-12", "Line-13", "Line-14"]),
        circular_sides: vec![],
        curve_sides: vec![],
    })
}

/// The least and greatest x of a face's outer loop, in the coordinates of the plate's top.
fn x_span(part: &Part, face: usize) -> (f64, f64) {
    let frame = part.support(&key(1, "end")).unwrap().2.frame;
    let region = body(part).face_region(face, frame).unwrap();
    region
        .outer
        .segs
        .iter()
        .filter_map(|seg| match seg {
            Seg2::Line { a, b } => Some([a.x, b.x]),
            _ => None,
        })
        .flatten()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), x| {
            (lo.min(x), hi.max(x))
        })
}

#[test]
fn a_face_cut_in_two_keeps_its_name_on_the_larger_piece() {
    let plain = Part::build(vec![plate(
        rectangle(0.0, 0.0, 60.0, 40.0),
        &RECTANGLE,
        vec![],
    )])
    .unwrap();
    let top_frame = plain.support(&key(1, "end")).unwrap().2.frame;
    let mut piece_edges = Vec::new();
    for x in [30.0, 33.0] {
        // The slot runs across the top, leaving a wider piece on the left.
        let part = Part::build(vec![
            plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
            slot(2, rectangle(x, -5.0, 10.0, 50.0), 3.0),
        ])
        .unwrap();
        let top = named(&part, &key(1, "end"));
        let (lo, hi) = x_span(&part, top);
        assert!(lo.abs() < 1e-6 && (hi - x).abs() < 1e-6, "{x}: {lo}..{hi}");
        let rest = named(&part, &key(1, "end:piece:1"));
        let (lo, hi) = x_span(&part, rest);
        assert!(
            (lo - x - 10.0).abs() < 1e-6 && (hi - 60.0).abs() < 1e-6,
            "{x}: {lo}..{hi}"
        );
        // The larger piece keeps the face's frame, so what is sketched on it stays in place.
        let frame = part.support(&key(1, "end")).unwrap().2.frame;
        assert!(magnitude(frame.origin - top_frame.origin) < 1e-9);
        assert!(magnitude(frame.x - top_frame.x) < 1e-9);
        assert!(magnitude(frame.y - top_frame.y) < 1e-9);
        // The edges around the smaller piece are named by it, wherever the slot runs.
        let (record, _) = body(&part).solid.body.to_record().unwrap();
        let mut edges: Vec<_> = body(&part)
            .edge_keys(&record)
            .into_iter()
            .flatten()
            .filter(|edge| serde_json::to_string(edge).unwrap().contains("end:piece:1"))
            .map(|edge| serde_json::to_string(&edge).unwrap())
            .collect();
        edges.sort();
        assert_eq!(edges.len(), 4, "{edges:?}");
        piece_edges.push(edges);
    }
    assert_eq!(piece_edges[0], piece_edges[1]);
    // A pocket on the cut top builds where it did on the whole one.
    let part = Part::build(vec![
        plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
        slot(2, rectangle(30.0, -5.0, 10.0, 50.0), 3.0),
        Step::Extrusion(ExtrusionStep {
            id: 3,
            ..match pockets(&[(10.0, 20.0, 2.0, "Circle-9")]) {
                Step::Extrusion(step) => step,
                _ => unreachable!(),
            }
        }),
    ])
    .unwrap();
    assert!(near(
        floor_center(&part, named(&part, &key(3, "end"))),
        10.0,
        20.0
    ));
}

#[test]
fn a_round_wall_cut_in_two_keeps_its_name_on_the_larger_piece() {
    let part = Part::build(vec![
        plate(rectangle(0.0, 0.0, 60.0, 40.0), &RECTANGLE, vec![]),
        pockets(&[(30.0, 20.0, 8.0, "Circle-1")]),
        slot(3, rectangle(32.0, -5.0, 4.0, 50.0), 8.0),
    ])
    .unwrap();
    let (record, _) = body(&part).solid.body.to_record().unwrap();
    let larger = named(&part, &key(2, "side:Circle-1"));
    let smaller = named(&part, &key(2, "side:Circle-1:piece:1"));
    for face in [larger, smaller] {
        assert!(matches!(
            record.faces[face].surface,
            Surface::Cylinder { .. }
        ));
    }
    let area = |face| {
        body(&part)
            .solid
            .body
            .face_area(&body(&part).solid.body.to_record().unwrap().1, face, 1e-6)
            .unwrap()
    };
    assert!(area(larger) > area(smaller));
}
