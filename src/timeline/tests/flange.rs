//! Walls bent up from the edges of a sheet.

use std::f64::consts::PI;

use serde_json::{Value, json};
use solidcore_ops::check::CheckLevel;

use crate::sheet_metal::FlatSheet;
use crate::timeline::steps::{EdgeKey, Step};
use crate::timeline::{ModelBody, Part};

const T: f64 = 2.0;
const R: f64 = 2.0;
/// The section of a right bend of the usual sheet.
const BEND: f64 = 0.25 * PI * 12.0;

/// A sheet 2 thick with these corners, counterclockwise; its narrow sides are `side:0` and on.
fn sheet(points: &[[f64; 2]]) -> Value {
    let next = |i: usize| points[(i + 1) % points.len()];
    let segs: Vec<Value> = (0..points.len())
        .map(|i| json!({ "type": "line", "a": points[i], "b": next(i) }))
        .collect();
    let sides: Vec<Value> = (0..points.len())
        .map(|i| json!({ "id": i.to_string(), "a": points[i], "b": next(i) }))
        .collect();
    json!({
        "kind": "extrusion", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "profile": { "outer": { "segs": segs }, "holes": [] }, "sides": sides,
        "depth": T, "taperAngle": 0.0, "operation": "new", "target": null, "reverse": false,
    })
}

fn plate(x: f64, y: f64) -> Value {
    sheet(&[[0.0, 0.0], [x, 0.0], [x, y], [0.0, y]])
}

/// The edge between two faces, by their operations and roles.
fn edge(a: (u32, &str), b: (u32, &str)) -> Value {
    let mut faces = [a, b];
    faces.sort();
    json!({ "body": 1, "edge": {
        "faces": faces.map(|(feature, role)| json!({ "feature": feature, "role": role })),
    } })
}

fn top(side: usize) -> Value {
    edge((1, "end"), (1, &format!("side:{side}")))
}

fn bottom(side: usize) -> Value {
    edge((1, "start"), (1, &format!("side:{side}")))
}

fn flange(id: u32, edges: &[Value], more: Value) -> Value {
    let none = json!({ "shape": "none", "size": 2.0 });
    let mut step = json!({
        "kind": "flange", "id": id, "edges": edges, "length": 20.0, "measure": "outer",
        "angle": 90.0, "radius": R, "position": "inside", "offsets": [0.0, 0.0], "gap": 1.0,
        "corner": "miter", "cornerRelief": none, "bendRelief": none,
    });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn build(steps: Vec<Value>) -> Result<Part, String> {
    Part::build(
        steps
            .into_iter()
            .map(|step| serde_json::from_value::<Step>(step).unwrap())
            .collect(),
    )
}

#[track_caller]
fn one(steps: Vec<Value>) -> ModelBody {
    let mut part = build(steps).unwrap();
    let body = part.bodies.pop().unwrap();
    assert!(part.bodies.is_empty());
    assert!(body.solid.body.check(CheckLevel::All).unwrap().is_valid());
    body
}

#[track_caller]
fn refused(steps: Vec<Value>, part: &str) {
    let error = build(steps).err().expect("should be refused");
    assert!(error.contains(part), "{error}");
}

fn volume(body: &ModelBody) -> f64 {
    body.solid.body.volume(1e-9).unwrap()
}

fn bounds(body: &ModelBody) -> [[f64; 3]; 2] {
    let (low, high) = body.solid.body.bounds().unwrap();
    [low, high]
}

fn roles(body: &ModelBody) -> Vec<String> {
    let mut roles: Vec<String> = body
        .face_keys()
        .into_iter()
        .map(|key| key.expect("every face has a name").role)
        .collect();
    roles.sort();
    roles
}

#[track_caller]
fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-4,
        "{actual} is not {expected}"
    );
}

/// The sheet laid flat from its face `role`: how large, how many bends.
#[track_caller]
fn flat(body: &ModelBody, role: &str) -> (f64, usize) {
    let face = body
        .face_keys()
        .iter()
        .position(|key| key.as_ref().is_some_and(|key| key.role == role))
        .unwrap();
    let (_, flat) = FlatSheet::unroll(&body.solid.body, face, 0.44)
        .unwrap_or_else(|trouble| panic!("{}", trouble.message));
    let area = solidcore_ops::prism::region_area(&flat.region).unwrap();
    (area.value, flat.bends.len())
}

#[test]
fn a_wall_of_the_usual_size() {
    let body = one(vec![plate(60.0, 40.0), flange(2, &[top(0)], json!({}))]);
    assert_eq!(body.id, 1);
    close(volume(&body), 60.0 * (36.0 * T + 16.0 * T + BEND));
    assert!((volume(&body) - 6805.5).abs() < 0.05);
    // Its outer side is where the edge was, and its length is measured outside.
    let [low, high] = bounds(&body);
    for (axis, (from, to)) in [(0.0, 60.0), (0.0, 40.0), (0.0, 20.0)]
        .into_iter()
        .enumerate()
    {
        close(low[axis], from);
        close(high[axis], to);
    }
    let (area, bends) = flat(&body, "start");
    assert_eq!(bends, 1);
    close(area, 60.0 * (36.0 + 16.0 + 0.5 * PI * (R + 0.44 * T)));
}

#[test]
fn the_wall_turns_to_the_side_of_its_edge_or_away() {
    for (edge, flip, up) in [
        (top(0), false, true),
        (top(0), true, false),
        (bottom(0), false, false),
        (bottom(0), true, true),
    ] {
        let body = one(vec![
            plate(60.0, 40.0),
            flange(2, &[edge], json!({ "flip": flip })),
        ]);
        close(volume(&body), 60.0 * (52.0 * T + BEND));
        let [low, high] = bounds(&body);
        close(low[2], if up { 0.0 } else { -18.0 });
        close(high[2], if up { 20.0 } else { 2.0 });
    }
}

#[test]
fn any_angle_at_any_place() {
    for position in ["inside", "outside", "adjacent"] {
        for angle in [5.0_f64, 45.0, 90.0, 135.0, 180.0] {
            for flip in [false, true] {
                let body = one(vec![
                    plate(60.0, 40.0),
                    flange(
                        2,
                        &[top(0)],
                        json!({ "position": position, "angle": angle, "flip": flip }),
                    ),
                ]);
                let turn = angle.to_radians();
                let reach = if angle < 90.0 {
                    (0.5 * turn).tan()
                } else {
                    1.0
                };
                let setback = match position {
                    "inside" => (R + T) * reach,
                    "outside" => R * reach,
                    _ => 0.0,
                };
                let straight = 20.0 - (R + T) * reach;
                close(
                    volume(&body),
                    60.0 * ((40.0 - setback + straight) * T + 0.5 * turn * 12.0),
                );
                assert_eq!(flat(&body, "start").1, 1);
            }
        }
    }
}

#[test]
fn a_length_can_be_measured_inside_or_along_the_wall() {
    for (measure, height) in [("outer", 20.0), ("inner", 22.0), ("wall", 24.0)] {
        let body = one(vec![
            plate(60.0, 40.0),
            flange(2, &[top(0)], json!({ "measure": measure })),
        ]);
        close(bounds(&body)[1][2], height);
    }
    // The point a flatter wall is measured from is where its sides would meet the sheet's.
    let body = one(vec![
        plate(60.0, 40.0),
        flange(2, &[top(0)], json!({ "angle": 45.0 })),
    ]);
    close(bounds(&body)[1][2], (20.0 + T) * 0.5_f64.sqrt());
}

#[test]
fn offsets_leave_the_ends_of_the_edge() {
    let steps = |more| vec![plate(60.0, 40.0), flange(2, &[top(0)], more)];
    let body = one(steps(json!({ "offsets": [10.0, 5.0] })));
    close(volume(&body), 4800.0 + 45.0 * (12.0 * T + BEND));
    let (keys, faces) = (body.face_keys(), &body.faces);
    let start = keys
        .iter()
        .position(|key| key.as_ref().is_some_and(|key| key.role.ends_with("/wall")))
        .unwrap();
    assert!(faces[start].is_some());

    // A slot 2 wide goes 1 mm past the bend.
    let slot = |area: f64| 4800.0 + 45.0 * (12.0 * T + BEND) - 2.0 * area * T;
    let relief = |shape: &str| json!({ "offsets": [10.0, 5.0], "bendRelief": { "shape": shape, "size": 2.0 } });
    let square = one(steps(relief("square")));
    close(volume(&square), slot(2.0 * 5.0));
    let round = one(steps(relief("round")));
    close(volume(&round), slot(2.0 * 4.0 + 0.5 * PI));
    for body in [&body, &square, &round] {
        assert_eq!(flat(body, "start").1, 1);
    }
    // Nothing is cut beside a bend that has nothing beside it.
    let whole = one(steps(
        json!({ "bendRelief": { "shape": "round", "size": 2.0 } }),
    ));
    close(volume(&whole), 60.0 * (52.0 * T + BEND));
}

/// The walls of a tray 100 × 60 × 25 along the bends, and the sum of what they are wider there.
fn tray(more: Value) -> ModelBody {
    let mut sizes = json!({ "length": 25.0 });
    for (key, value) in more.as_object().unwrap() {
        sizes[key] = value.clone();
    }
    one(vec![
        plate(100.0, 60.0),
        flange(2, &[top(0), top(1), top(2), top(3)], sizes),
    ])
}

fn tray_volume(walls: f64) -> f64 {
    92.0 * 52.0 * T + 288.0 * BEND + walls * 21.0 * T
}

#[test]
fn a_tray_in_one_operation() {
    let open = tray(json!({ "corner": "open" }));
    close(volume(&open), tray_volume(288.0));
    assert!((volume(&open) - 24_378.336).abs() < 1e-2);
    // Half of the gap is on each side of the plane between two walls.
    let half = 0.5_f64.sqrt();
    let miter = tray(json!({}));
    close(volume(&miter), tray_volume(320.0 - 8.0 * (T + half)));
    // The first wall goes over the end of the other.
    let overlap = tray(json!({ "corner": "overlap" }));
    close(volume(&overlap), tray_volume(320.0 - 4.0 * (T + 1.0)));
    let bend = 0.5 * PI * (R + 0.44 * T);
    for (body, walls) in [
        (&open, 288.0),
        (&miter, 320.0 - 8.0 * (T + half)),
        (&overlap, 308.0),
    ] {
        let [low, high] = bounds(body);
        for (axis, size) in [100.0, 60.0, 25.0].into_iter().enumerate() {
            close(low[axis], 0.0);
            close(high[axis], size);
        }
        let (area, bends) = flat(body, "start");
        assert_eq!(bends, 4);
        close(area, 92.0 * 52.0 + 288.0 * bend + walls * 21.0);
        assert_eq!(
            roles(body)
                .iter()
                .filter(|role| role.ends_with("/wall"))
                .count(),
            4
        );
    }
}

#[test]
fn a_corner_can_have_a_relief() {
    for (shape, corner, bend) in [
        // Three quarters of the disc were in the sheet that is left; the bends begin past it.
        ("round", 0.25 * PI * 9.0, 3.0),
        ("square", 9.0, 3.0),
    ] {
        let body = tray(json!({
            "corner": "open", "cornerRelief": { "shape": shape, "size": 6.0 },
        }));
        let along = 288.0 - 8.0 * bend;
        close(
            volume(&body),
            (92.0 * 52.0 - 4.0 * corner) * T + along * (BEND + 21.0 * T),
        );
        assert_eq!(flat(&body, "start").1, 4);
    }
}

/// Walls on every edge of `points`, whatever the corners between them, their places and angles.
/// `flatten` if the sheet has to unroll.
fn walls_all_round(points: &[[f64; 2]], flatten: bool) {
    let mut reliefs = ["none", "round", "square"].into_iter().cycle();
    for corner in ["miter", "overlap", "open"] {
        for (position, turn) in [
            ("inside", 30.0),
            ("inside", 90.0),
            ("inside", 120.0),
            ("outside", 90.0),
            ("outside", 120.0),
            ("adjacent", 30.0),
            ("adjacent", 90.0),
        ] {
            let edges: Vec<Value> = (0..points.len()).map(top).collect();
            let more = json!({
                "corner": corner, "position": position, "angle": turn, "length": 12.0,
                "cornerRelief": { "shape": reliefs.next(), "size": 3.0 },
            });
            let part = build(vec![sheet(points), flange(2, &edges, more.clone())])
                .unwrap_or_else(|error| panic!("{more}: {error}"));
            let body = &part.bodies[0];
            let report = body.solid.body.check(CheckLevel::All).unwrap();
            assert!(report.is_valid(), "{more}");
            if flatten {
                assert_eq!(flat(body, "start").1, points.len(), "{more}");
            }
        }
    }
}

#[test]
fn walls_meet_at_sharp_and_blunt_corners() {
    let h = 40.0 * 0.75_f64.sqrt();
    walls_all_round(&[[0.0, 0.0], [100.0, 0.0], [80.0, h], [20.0, h]], true);
}

/// Such walls would lie on one another when flat, but they can be bent of two sheets.
#[test]
fn walls_meet_at_an_inward_corner() {
    let points = [
        [0.0, 0.0],
        [80.0, 0.0],
        [80.0, 30.0],
        [30.0, 30.0],
        [30.0, 70.0],
        [0.0, 70.0],
    ];
    walls_all_round(&points, false);
}

#[test]
fn the_preview_says_where_the_last_wall_is() {
    let part = build(vec![plate(60.0, 40.0)]).unwrap();
    let preview = |edges: &[Value]| {
        let step = flange(2, edges, json!({ "offsets": [10.0, 0.0] }));
        part.preview_sheets(&serde_json::from_value(step).unwrap())
    };
    let made = preview(&[top(0), top(1)]).unwrap();
    assert_eq!(made.bodies.len(), 1);
    let frame = made.flange_frame.unwrap();
    // The edge at x = 60 runs from y = 0 to y = 40; its wall begins 10 from there.
    let expected = [
        [56.0, 25.0, 4.0],
        [0.0, 1.0, 0.0],
        [1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0],
    ];
    for (own, expected) in [frame.center, frame.along, frame.out, frame.up]
        .into_iter()
        .zip(expected)
    {
        let own: [f64; 3] = own.into();
        for axis in 0..3 {
            close(own[axis], expected[axis]);
        }
    }
    close(frame.straight, 16.0);
    close(frame.thickness, T);
    let gone = preview(&[edge((1, "end"), (1, "side:9"))]);
    assert!(gone.err().unwrap().contains("Select it again"));
}

#[test]
fn a_flange_on_a_flange_outlives_new_sizes() {
    let outer = "edge:1:end|1:side:0";
    let lip = |edges: &[(u32, String, u32, String)]| -> Vec<Value> {
        edges
            .iter()
            .map(|(a, one, b, two)| edge((*a, one), (*b, two)))
            .collect()
    };
    let tip = [(2, format!("{outer}/tip"), 2, format!("{outer}/wall"))];
    for (x, length, radius) in [(60.0, 20.0, 2.0), (85.0, 31.0, 2.0), (40.0, 20.0, 5.0)] {
        let body = one(vec![
            plate(x, 40.0),
            flange(2, &[top(0)], json!({ "length": length, "radius": radius })),
            flange(3, &lip(&tip), json!({ "length": 10.0 })),
        ]);
        let first = 0.25 * PI * ((radius + T).powi(2) - radius * radius);
        let walls = (40.0 - radius - T) + (length - radius - T - 4.0) + 6.0;
        close(volume(&body), x * (walls * T + first + BEND));
        assert_eq!(flat(&body, "start").1, 2);
        // The lip comes back over the sheet.
        close(bounds(&body)[1][2], length);
        close(bounds(&body)[0][1], 0.0);
    }
}

/// The edges at the tips of the walls of operation 2, on their inner side or the outer one.
fn tips(count: usize, side: &str) -> Vec<Value> {
    (0..count)
        .map(|i| {
            let wall = format!("edge:1:end|1:side:{i}");
            edge((2, &format!("{wall}/tip")), (2, &format!("{wall}/{side}")))
        })
        .collect()
}

/// How far the flat faces of operation 3 at the ends of its walls are from the nearest other one
/// that faces them.
fn clearances(body: &ModelBody) -> Vec<f64> {
    let (record, order) = body.solid.body.to_record().unwrap();
    let ends: Vec<_> = body
        .face_keys()
        .into_iter()
        .enumerate()
        .filter(|(_, key)| {
            key.as_ref().is_some_and(|key| {
                key.feature == 3
                    && !key.role.contains("/bend/")
                    && (key.role.ends_with("/start") || key.role.ends_with("/end"))
            })
        })
        .map(|(face, _)| {
            let normal = body.solid.body.face_plane_normal(&order, face);
            let normal: [f64; 3] = normal.unwrap().unwrap().value;
            let solidcore_record::brep::Loop::Edges { edges } = &record.faces[face].loops[0] else {
                panic!("a face of a wall has edges");
            };
            let vertex = record.edges[edges[0].edge as usize].vertices[0] as usize;
            (normal, record.vertices[vertex].point)
        })
        .collect();
    let dot = |a: [f64; 3], b: [f64; 3]| (0..3).map(|i| a[i] * b[i]).sum::<f64>();
    ends.iter()
        .map(|&(normal, point)| {
            ends.iter()
                .filter(|&&(other, _)| dot(normal, other) < -1.0 + 1e-9)
                .map(|&(_, at)| dot(normal, at) - dot(normal, point))
                .filter(|&gap| gap > 0.0)
                .fold(f64::INFINITY, f64::min)
        })
        .collect()
}

#[test]
fn lips_of_mitered_walls_are_mitered_too() {
    let (x, y) = (111.5, 67.0);
    let walls = flange(
        2,
        &[top(0), top(1), top(2), top(3)],
        json!({ "length": 30.0, "angle": 60.0 }),
    );
    for (length, gap) in [(10.0, 1.0), (30.0, 1.0), (30.0, 3.0), (30.0, 0.2)] {
        let lips = json!({ "length": length, "angle": 120.0, "gap": gap });
        let body = one(vec![
            plate(x, y),
            walls.clone(),
            flange(3, &tips(4, "wall"), lips),
        ]);
        // Level, over the sheet, and as far from each other as the gap says.
        let gaps = clearances(&body);
        assert_eq!(gaps.len(), 8);
        for own in gaps {
            close(own, gap);
        }
        assert_eq!(flat(&body, "start").1, 8);
    }
}

/// Points all along the edges of the faces of operation 3 whose names go on from `name`.
fn along(body: &ModelBody, name: &str) -> Vec<[f64; 3]> {
    let (record, _) = body.solid.body.to_record().unwrap();
    let faces: Vec<bool> = body
        .face_keys()
        .iter()
        .map(|key| {
            key.as_ref()
                .is_some_and(|key| key.feature == 3 && key.role.contains(name))
        })
        .collect();
    let mut points = Vec::new();
    for edge in &record.edges {
        if !edge.uses.iter().any(|used| faces[used.face as usize]) {
            continue;
        }
        let curve = solidcore_convert::curve(edge.nurbs.as_deref().unwrap_or(&edge.curve)).unwrap();
        let curve = solidcore::eval::CurveEval::new(&curve).unwrap();
        let [a, b] = edge.interval;
        points.extend((0..=32).map(|i| {
            let point = curve.point(a + (b - a) * f64::from(i) / 32.0).unwrap();
            <[f64; 3]>::from(solidcore_convert::record_vec3(point))
        }));
    }
    points
}

#[test]
fn the_bends_of_lips_go_from_the_walls_to_the_miter() {
    for (first, turn, position) in [
        (60.0, 120.0, "inside"),
        (60.0, 120.0, "outside"),
        (90.0, 90.0, "inside"),
        (90.0, 90.0, "adjacent"),
        (75.0, 60.0, "inside"),
    ] {
        let body = one(vec![
            plate(100.0, 60.0),
            flange(
                2,
                &[top(0), top(1), top(2), top(3)],
                json!({ "length": 30.0, "angle": first }),
            ),
            flange(
                3,
                &tips(4, "wall"),
                json!({ "length": 20.0, "angle": turn, "position": position }),
            ),
        ]);
        // Nowhere nearer to the plane through the corner than half of the gap, and as near
        // somewhere along the bend and along the wall.
        for role in ["side:0/wall/bend/start", "side:0/wall/start"] {
            let least = along(&body, role)
                .into_iter()
                .map(|[x, y, _]| (x - y) * 0.5_f64.sqrt())
                .fold(f64::INFINITY, f64::min);
            assert!(
                (least - 0.5).abs() < 2e-3,
                "{first} {turn} {position}: {least}"
            );
        }
        // The gap is even all along the inner side of the bend.
        let even = along(&body, "side:0/wall/bend/start")
            .into_iter()
            .filter(|[x, y, _]| ((x - y) * 0.5_f64.sqrt() - 0.5).abs() < 1e-4)
            .count();
        assert!(even >= 33, "{first} {turn} {position}: {even}");
        // The bends are as wide as the walls they stand on: nothing is left of the tips.
        let steps = roles(&body)
            .into_iter()
            .filter(|role| role.starts_with("edge:1:") && role.contains("/tip"))
            .count();
        assert_eq!(steps, 0, "{first} {turn} {position}");
        assert_eq!(flat(&body, "start").1, 8);
    }
}

#[test]
fn lips_that_do_not_meet_stay_whole() {
    let walls = |angle: f64| {
        flange(
            2,
            &[top(0), top(1), top(2), top(3)],
            json!({ "length": 30.0, "angle": angle }),
        )
    };
    // Out of a box, lips go away from each other: each is as wide as its wall.
    let body = one(vec![
        plate(100.0, 60.0),
        walls(90.0),
        flange(3, &tips(4, "wall/back"), json!({ "length": 10.0 })),
    ]);
    let wide = 320.0 - 8.0 * (T + 0.5_f64.sqrt());
    let sheet = 92.0 * 52.0 * T + 288.0 * BEND;
    close(volume(&body), sheet + wide * ((22.0 + 6.0) * T + BEND));
    assert_eq!(flat(&body, "start").1, 8);
    // On two walls that face each other there is no corner to miter.
    let opposite = [tips(4, "wall").remove(0), tips(4, "wall").remove(2)];
    let body = one(vec![
        plate(100.0, 60.0),
        walls(90.0),
        flange(3, &opposite, json!({ "length": 20.0 })),
    ]);
    assert_eq!(flat(&body, "start").1, 6);
}

#[test]
fn hems_of_mitered_walls_do_not_run_into_each_other() {
    std::thread::scope(|scope| {
        for (shape, radius) in [
            ("flat", 2.0),
            ("open", 1.0),
            ("rolled", 3.0),
            ("teardrop", 1.0),
            ("rope", 2.0),
        ] {
            scope.spawn(move || {
                for angle in [60.0, 90.0] {
                    for position in ["inside", "outside", "adjacent"] {
                        hems_round_a_box(shape, radius, angle, position);
                    }
                }
            });
        }
    });
}

fn hems_round_a_box(shape: &str, radius: f64, angle: f64, position: &str) {
    let name = format!("{shape} {position} on {angle}°");
    let hem = json!({
        "length": 8.0, "angle": 270.0, "hem": shape, "radius": radius, "position": position,
    });
    let walls = json!({ "length": 30.0, "angle": angle });
    let steps = vec![
        plate(100.0, 60.0),
        flange(2, &[top(0), top(1), top(2), top(3)], walls),
        flange(3, &tips(4, "wall"), hem),
    ];
    let part = build(steps).unwrap_or_else(|error| panic!("{name}: {error}"));
    let report = part.bodies[0].solid.body.check(CheckLevel::All).unwrap();
    assert!(report.is_valid(), "{name}");
    // Past the inner side of a hem, its outer side keeps the gap.
    if shape != "flat" {
        let second = roles(&part.bodies[0])
            .iter()
            .any(|role| role.contains("/wall/bend/start/2"));
        assert_eq!(second, shape != "rope", "{name}");
    }
}

/// Lips on the tips of the walls of a box with this outline, whichever way they go.
fn lips_all_round(points: &[[f64; 2]]) {
    std::thread::scope(|scope| {
        for corner in ["miter", "overlap", "open"] {
            scope.spawn(move || lips_all_round_with(points, corner));
        }
    });
}

fn lips_all_round_with(points: &[[f64; 2]], corner: &str) {
    let mut failures = Vec::new();
    let mut tried = 0;
    for angle in [60.0, 90.0, 110.0] {
        let walls = flange(
            2,
            &(0..points.len()).map(top).collect::<Vec<_>>(),
            json!({ "length": 20.0, "angle": angle, "corner": corner }),
        );
        let part = build(vec![sheet(points), walls]).unwrap();
        for (side, turn, position) in [
            ("wall", 60.0, "inside"),
            ("wall", 90.0, "inside"),
            ("wall", 90.0, "outside"),
            ("wall", 120.0, "adjacent"),
            ("wall/back", 60.0, "inside"),
            ("wall/back", 90.0, "inside"),
        ] {
            let lips = flange(
                3,
                &tips(points.len(), side),
                json!({ "length": 10.0, "angle": turn, "position": position }),
            );
            tried += 1;
            let made = part
                .preview_sheets(&serde_json::from_value(lips).unwrap())
                .and_then(|made| {
                    let body = &made.bodies[0].solid.body;
                    let report = body.check(CheckLevel::All).map_err(|e| e.to_string())?;
                    report
                        .is_valid()
                        .then_some(())
                        .ok_or_else(|| "not valid".to_owned())
                });
            if let Err(error) = made {
                failures.push(format!(
                    "{} edges, {corner} {angle}°, {side} {turn}° {position}: {error}",
                    points.len()
                ));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {tried}:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

#[test]
fn lips_go_round_a_square_box() {
    lips_all_round(&[[0.0, 0.0], [100.0, 0.0], [100.0, 60.0], [0.0, 60.0]]);
}

#[test]
fn lips_go_round_a_box_with_sharp_and_blunt_corners() {
    let h = 40.0 * 0.75_f64.sqrt();
    lips_all_round(&[[0.0, 0.0], [130.0, 0.0], [110.0, h], [20.0, h]]);
}

#[test]
fn lips_go_round_a_box_with_an_inward_corner() {
    lips_all_round(&[
        [0.0, 0.0],
        [100.0, 0.0],
        [100.0, 50.0],
        [50.0, 50.0],
        [50.0, 100.0],
        [0.0, 100.0],
    ]);
}

#[test]
fn a_wall_can_stand_beside_a_bend() {
    // On the next edge of the sheet, after the first wall is there.
    let first = flange(2, &[top(0)], json!({}));
    let body = one(vec![
        plate(60.0, 40.0),
        first.clone(),
        flange(3, &[top(1)], json!({})),
    ]);
    let walls = 60.0 * 16.0 + 36.0 * 16.0;
    close(volume(&body), (56.0 * 36.0 + walls) * T + 96.0 * BEND);
    assert_eq!(flat(&body, "start").1, 2);
    // On the end of the wall itself, clear of the bend.
    let side = edge((1, "side:1"), (2, "edge:1:end|1:side:0/wall"));
    let body = one(vec![
        plate(60.0, 40.0),
        first,
        flange(3, &[side], json!({ "offsets": [2.0, 2.0] })),
    ]);
    let before = 60.0 * (52.0 * T + BEND);
    close(volume(&body), before + 12.0 * ((16.0 - 4.0) * T + BEND));
    assert_eq!(flat(&body, "start").1, 2);
}

#[test]
fn an_edge_that_is_gone_leaves_the_others() {
    let gone = edge((1, "end"), (1, "side:9"));
    let steps = [
        plate(60.0, 40.0),
        flange(2, &[top(0), gone.clone()], json!({})),
    ];
    let part = build(steps.to_vec()).unwrap();
    assert_eq!(part.lost_edges, [(2, 1, 2)]);
    refused(
        vec![plate(60.0, 40.0), flange(2, &[gone], json!({}))],
        "missing",
    );
}

#[test]
fn what_cannot_be_bent_up_says_why() {
    let sizes = |more: Value| vec![plate(60.0, 40.0), flange(2, &[top(0)], more)];
    refused(sizes(json!({ "length": 4.0 })), "more than 4.000 mm");
    refused(sizes(json!({ "angle": 4.0 })), "from 5° to 180°");
    refused(sizes(json!({ "radius": 0.0 })), "bend radius");
    refused(sizes(json!({ "offsets": [40.0, 20.0] })), "too short");
    refused(sizes(json!({ "gap": -1.0 })), "gap");
    let edges = |edges: &[Value]| vec![plate(60.0, 40.0), flange(2, edges, json!({}))];
    refused(edges(&[top(0), top(0)]), "only be selected once");
    refused(edges(&[top(0), bottom(0)]), "one narrow side");
    // An edge of the narrow side alone.
    refused(
        edges(&[edge((1, "side:0"), (1, "side:1"))]),
        "large flat face",
    );
    // Two walls that turn right back and meet over the sheet.
    refused(
        vec![
            plate(60.0, 40.0),
            flange(
                2,
                &[top(0), top(2)],
                json!({ "angle": 180.0, "length": 30.0 }),
            ),
        ],
        "runs into",
    );
}

#[test]
fn an_edge_key_reads_back() {
    let key: EdgeKey = serde_json::from_value(top(0)["edge"].clone()).unwrap();
    assert!(matches!(key, EdgeKey::Faces { .. }));
}

#[test]
fn walls_on_one_end_face_far_apart_do_not_meet() {
    let line = |a: [f64; 2], b: [f64; 2]| json!({ "type": "line", "a": a, "b": b });
    let curves = [
        line([0.0, 40.0], [0.0, 0.0]),
        line([0.0, 0.0], [60.0, 0.0]),
        line([60.0, 0.0], [60.0, 40.0]),
    ];
    let curves: Vec<Value> = curves
        .iter()
        .enumerate()
        .map(|(id, line)| json!({ "id": id.to_string(), "segments": [line] }))
        .collect();
    // The start of this channel is one face around both bends.
    let channel = json!({
        "kind": "contour_flange", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "curves": curves, "thickness": 2.0, "radius": 2.0, "length": 50.0,
    });
    let left = edge((1, "side:0/back"), (1, "start"));
    let right = edge((1, "side:2/back"), (1, "start"));
    let tip = edge((1, "side:2/back"), (1, "side:to"));
    for other in [right, tip] {
        let together = one(vec![
            channel.clone(),
            flange(2, &[left.clone(), other.clone()], json!({})),
        ]);
        let apart = one(vec![
            channel.clone(),
            flange(2, std::slice::from_ref(&left), json!({})),
            flange(3, &[other], json!({})),
        ]);
        close(volume(&together), volume(&apart));
    }
}
