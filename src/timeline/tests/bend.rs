//! Sheets bent along a line, and hems, which are flanges folded flat over the edge.

use std::f64::consts::PI;

use serde_json::{Value, json};
use solidcore_ops::check::CheckLevel;
use solidcore_record::{Seg2, Vec2};

use crate::sheet_metal::FlatSheet;
use crate::timeline::steps::Step;
use crate::timeline::{ModelBody, Part};

const T: f64 = 2.0;
const R: f64 = 2.0;
const K: f64 = 0.44;

/// How much of the flat sheet a bend of so many degrees takes.
fn allowance(angle: f64) -> f64 {
    angle.to_radians() * (R + K * T)
}

/// The area of its section.
fn section(angle: f64) -> f64 {
    0.5 * angle.to_radians() * ((R + T).powi(2) - R * R)
}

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

/// A round hole through the plate.
fn hole([x, y]: [f64; 2], radius: f64) -> Value {
    json!({
        "kind": "extrusion", "id": 5, "plane": { "axis": "XY", "offset": -10.0 },
        "profile": { "outer": { "segs": [
            { "type": "arc", "center": [x, y], "radius": radius, "start": 0.0, "sweep": 2.0 * PI },
        ] }, "holes": [] },
        "depth": 30.0, "taperAngle": 0.0, "operation": "cut", "target": 1, "reverse": true,
    })
}

/// A right bend up along a line on the top of the plate.
fn bend(id: u32, a: [f64; 2], b: [f64; 2], more: Value) -> Value {
    let mut step = json!({
        "kind": "bend", "id": id, "body": 1, "support": { "feature": 1, "role": "end" },
        "plane": null, "curves": [{ "id": "a", "segments": [{ "type": "line", "a": a, "b": b }] }],
        "angle": 90.0, "radius": R, "kFactor": K, "line": "center",
    });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn flange(id: u32, role: &str, more: Value) -> Value {
    let none = json!({ "shape": "none", "size": 2.0 });
    let mut step = json!({
        "kind": "flange", "id": id, "length": 20.0, "measure": "outer", "angle": 90.0, "radius": R,
        "position": "inside", "offsets": [0.0, 0.0], "gap": 1.0, "corner": "miter",
        "cornerRelief": none, "bendRelief": none,
        "edges": [{ "body": 1, "edge": { "faces": [
            { "feature": 1, "role": "end" }, { "feature": 1, "role": role },
        ] } }],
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
    assert_eq!(body.id, 1);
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

#[track_caller]
fn spans(body: &ModelBody, expected: [[f64; 2]; 3]) {
    let (low, high) = body.solid.body.bounds().unwrap();
    for axis in 0..3 {
        close(low[axis], expected[axis][0]);
        close(high[axis], expected[axis][1]);
    }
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

#[track_caller]
fn flat(body: &ModelBody, role: &str) -> FlatSheet {
    let face = body
        .face_keys()
        .iter()
        .position(|key| key.as_ref().is_some_and(|key| key.role == role))
        .unwrap();
    FlatSheet::unroll(&body.solid.body, face, K)
        .unwrap_or_else(|trouble| panic!("{}", trouble.message))
        .1
}

fn distance(a: Vec2, b: Vec2) -> f64 {
    (a.x - b.x).hypot(a.y - b.y)
}

fn area(flat: &FlatSheet) -> f64 {
    solidcore_ops::prism::region_area(&flat.region)
        .unwrap()
        .value
}

#[test]
fn a_plate_keeps_its_flat_length() {
    let body = one(vec![
        plate(100.0, 60.0),
        bend(2, [60.0, 0.0], [60.0, 60.0], json!({})),
    ]);
    close(
        volume(&body),
        60.0 * ((100.0 - allowance(90.0)) * T + section(90.0)),
    );
    assert!((volume(&body) - 12_022.6).abs() < 0.05);
    // The part on the left is larger and stays; the line is in the middle of the bend.
    let half = 0.5 * allowance(90.0);
    spans(
        &body,
        [
            [0.0, 60.0 - half + R + T],
            [0.0, 60.0],
            [0.0, T + R + 40.0 - half],
        ],
    );
    let flat = flat(&body, "end");
    assert_eq!(flat.region.outer.segs.len(), 4);
    close(area(&flat), 6000.0);
    let [line] = flat.bends.as_slice() else {
        panic!("one bend")
    };
    assert!(line.up);
    close(line.angle.to_degrees(), 90.0);
    close(line.radius, R);
    close(distance(line.ends[0], line.ends[1]), 60.0);
}

#[test]
fn the_line_is_at_the_start_the_middle_or_the_end_of_the_bend() {
    let width = allowance(90.0);
    for (line, before) in [("start", 0.0), ("center", 0.5), ("end", 1.0)] {
        for (x, still, turned) in [(60.0, 60.0, 40.0), (40.0, 60.0, 60.0 - 20.0)] {
            // Whichever part is larger stays, and the bend goes from it.
            let body = one(vec![
                plate(100.0, 60.0),
                bend(2, [x, 0.0], [x, 60.0], json!({ "line": line })),
            ]);
            let (low, high) = body.solid.body.bounds().unwrap();
            close(high[0] - low[0], still - before * width + R + T);
            close(high[2], T + R + turned - (1.0 - before) * width);
            close(area(&flat(&body, "end")), 6000.0);
        }
    }
}

#[test]
fn it_bends_to_either_side_and_turns_either_part() {
    let half = 0.5 * allowance(90.0);
    let built = |more| {
        one(vec![
            plate(100.0, 60.0),
            bend(2, [60.0, 0.0], [60.0, 60.0], more),
        ])
    };
    spans(
        &built(json!({ "flip": true })),
        [
            [0.0, 60.0 - half + R + T],
            [0.0, 60.0],
            [-R - 40.0 + half, T],
        ],
    );
    spans(
        &built(json!({ "otherSide": true })),
        [
            [60.0 + half - R - T, 100.0],
            [0.0, 60.0],
            [0.0, T + R + 60.0 - half],
        ],
    );
    // Of two even parts, each can be turned too.
    let middle = |other: bool| {
        let body = one(vec![
            plate(100.0, 60.0),
            bend(2, [50.0, 0.0], [50.0, 60.0], json!({ "otherSide": other })),
        ]);
        body.solid.body.bounds().unwrap().0[0]
    };
    let mut lows = [middle(false), middle(true)];
    lows.sort_by(f64::total_cmp);
    close(lows[0], 0.0);
    close(lows[1], 50.0 + half - R - T);
}

#[test]
fn any_angle_along_any_line_lays_flat_again() {
    for angle in [5.0, 45.0, 90.0, 135.0, 180.0] {
        for flip in [false, true] {
            let body = one(vec![
                plate(100.0, 60.0),
                bend(
                    2,
                    [80.0, -5.0],
                    [50.0, 70.0],
                    json!({ "angle": angle, "flip": flip }),
                ),
            ]);
            let length = 60.0 / 75.0 * 30.0_f64.hypot(75.0);
            close(
                volume(&body),
                12_000.0 + length * (section(angle) - T * allowance(angle)),
            );
            let flat = flat(&body, "end");
            close(area(&flat), 6000.0);
            assert_eq!(flat.region.outer.segs.len(), 4);
            assert_eq!(flat.bends.len(), 1);
            assert_eq!(flat.bends[0].up, !flip);
            close(flat.bends[0].angle.to_degrees(), angle);
        }
    }
}

#[test]
fn a_hole_across_the_bend_stays_round_on_the_flat_sheet() {
    for radius in [1.5, 5.0] {
        let body = one(vec![
            plate(100.0, 60.0),
            hole([60.0, 25.0], radius),
            bend(2, [60.0, 0.0], [60.0, 60.0], json!({})),
        ]);
        let flat = flat(&body, "end");
        assert!((area(&flat) - (6000.0 - PI * radius * radius)).abs() < 1e-3);
        let [ring] = flat.region.holes.as_slice() else {
            panic!("one hole")
        };
        let middle = flat.plane.origin;
        let center = Vec2::new(60.0 - middle.x, 25.0 - middle.y);
        for segment in &ring.segs {
            if let Seg2::Cubic { p0, .. } = segment {
                assert!((distance(*p0, center) - radius).abs() < 1e-3);
            }
        }
    }
}

#[test]
fn the_part_that_stays_keeps_the_names() {
    let body = one(vec![
        plate(100.0, 60.0),
        bend(2, [60.0, 0.0], [60.0, 60.0], json!({})),
    ]);
    let roles = roles(&body);
    for role in [
        "start",
        "end",
        "side:0",
        "side:1",
        "side:2",
        "side:3",
        "start:piece:1",
        "end:piece:1",
        "bend",
        "bend/back",
    ] {
        assert!(roles.iter().any(|other| other == role), "{role}: {roles:?}");
    }
    let keys = body.face_keys();
    let (_, order) = body.solid.body.to_record().unwrap();
    for (role, side) in [("end", 2), ("end:piece:1", 0), ("side:1", 2)] {
        let face = keys
            .iter()
            .position(|key| key.as_ref().is_some_and(|key| key.role == role))
            .unwrap();
        let normal = body
            .solid
            .body
            .face_plane_normal(&order, face)
            .unwrap()
            .unwrap()
            .value;
        assert!(normal[side].abs() > 1.0 - 1e-9, "{role}: {normal:?}");
        let frame = body.planar_face(face).unwrap().frame;
        let out = crate::timeline::cross(frame.x, frame.y);
        close(<[f64; 3]>::from(out)[side], normal[side]);
    }
}

#[test]
fn a_bent_part_is_bent_and_flanged_again() {
    // A line on the part that turned, in the frame the top had, carried along with it.
    let bent = |more: Vec<Value>| {
        let mut steps = vec![
            plate(100.0, 60.0),
            bend(2, [60.0, 0.0], [60.0, 60.0], json!({})),
        ];
        steps.extend(more);
        one(steps)
    };
    let again = bend(
        3,
        [80.0, 0.0],
        [80.0, 60.0],
        json!({ "support": { "feature": 1, "role": "end:piece:1" } }),
    );
    let body = bent(vec![again.clone()]);
    let flat_sheet = flat(&body, "end");
    close(area(&flat_sheet), 6000.0);
    assert_eq!(flat_sheet.bends.len(), 2);
    let names = roles(&body);
    assert!(
        names.contains(&"end:piece:1".into()) && names.contains(&"end:piece:1:piece:1".into()),
        "{names:?}"
    );

    // One more on the part that stayed, and a wall at the edge that came round.
    let body = bent(vec![
        again,
        bend(4, [20.0, 0.0], [20.0, 60.0], json!({ "flip": true })),
        flange(
            6,
            "side:1",
            json!({ "edges": [{ "body": 1, "edge": { "faces": [
                { "feature": 1, "role": "end:piece:1:piece:1" }, { "feature": 1, "role": "side:1" },
            ] } }] }),
        ),
    ]);
    assert_eq!(flat(&body, "end").bends.len(), 4);
}

#[test]
fn only_the_arm_the_line_crosses_bends() {
    // A plate with two arms up along Y.
    let arms = sheet(&[
        [0.0, 0.0],
        [60.0, 0.0],
        [60.0, 50.0],
        [40.0, 50.0],
        [40.0, 20.0],
        [20.0, 20.0],
        [20.0, 50.0],
        [0.0, 50.0],
    ]);
    let both = one(vec![
        arms.clone(),
        bend(2, [0.0, 35.0], [60.0, 35.0], json!({})),
    ]);
    let width = allowance(90.0);
    let change = section(90.0) - T * width;
    let whole = 2.0 * (60.0 * 20.0 + 2.0 * 20.0 * 30.0);
    close(volume(&both), whole + 40.0 * change);
    let left = one(vec![arms, bend(2, [5.0, 35.0], [15.0, 35.0], json!({}))]);
    close(volume(&left), whole + 20.0 * change);
    let flat = flat(&left, "end");
    assert_eq!(flat.bends.len(), 1);
    close(area(&flat), whole / T);
}

#[test]
fn a_wall_of_a_flange_bends_with_what_is_on_it() {
    let body = one(vec![
        plate(60.0, 40.0),
        flange(2, "side:0", json!({ "length": 40.0 })),
        // The frame of the wall starts at the end of its bend and leads along the edge and down.
        bend(
            3,
            [0.0, -18.0],
            [60.0, -18.0],
            json!({ "support": { "feature": 2, "role": "edge:1:end|1:side:0/wall" } }),
        ),
    ]);
    let flat = flat(&body, "end");
    assert_eq!(flat.bends.len(), 2);
    close(area(&flat), 60.0 * (36.0 + allowance(90.0) + 36.0));

    // A flange at the far end goes along with the part that turns.
    let body = one(vec![
        plate(100.0, 60.0),
        flange(2, "side:1", json!({ "length": 15.0 })),
        bend(3, [70.0, 0.0], [70.0, 60.0], json!({ "flip": true })),
    ]);
    let (low, high) = body.solid.body.bounds().unwrap();
    assert!(low[2] < -20.0, "{low:?}");
    // It stood 15 up from the bottom of the sheet, which now looks back.
    close(high[0], 70.0 - 0.5 * allowance(90.0) + R + 15.0);
}

#[test]
fn a_line_that_cannot_bend_the_sheet_is_told_of() {
    let on = |steps: Vec<Value>, a, b, more| {
        let mut steps = steps;
        steps.push(bend(7, a, b, more));
        steps
    };
    let base = || vec![plate(100.0, 60.0)];
    refused(
        on(base(), [120.0, 0.0], [120.0, 60.0], json!({})),
        "not on the sheet",
    );
    refused(
        on(
            base(),
            [50.0, 0.0],
            [50.0, 60.0],
            json!({ "support": null, "plane": { "axis": "XY", "offset": 9.0 } }),
        ),
        "not on the sheet",
    );
    refused(
        on(base(), [99.0, 0.0], [99.0, 60.0], json!({})),
        "does not fit",
    );
    // A hole parts the strip, and the line reaches one side of it only.
    let holed = || vec![plate(100.0, 60.0), hole([60.0, 30.0], 8.0)];
    refused(
        on(holed(), [60.0, 0.0], [60.0, 10.0], json!({})),
        "all the way across",
    );
    one(on(holed(), [60.0, 0.0], [60.0, 60.0], json!({})));
    // The walls of a tray stop it.
    let walled = vec![plate(100.0, 60.0), flange(2, "side:0", json!({}))];
    refused(
        on(walled, [50.0, 0.0], [50.0, 60.0], json!({})),
        "in its way",
    );
    // So does a wall it would run into.
    let faced = vec![
        plate(100.0, 60.0),
        flange(2, "side:3", json!({ "length": 40.0 })),
    ];
    refused(
        on(
            faced,
            [47.0, 0.0],
            [47.0, 60.0],
            json!({ "angle": 180.0, "radius": 3.0 }),
        ),
        "runs into",
    );
    for (more, part) in [
        (json!({ "angle": 190.0 }), "The angle"),
        (json!({ "radius": 0.0 }), "The bend radius"),
        (json!({ "kFactor": 1.5 }), "The K factor"),
        (json!({ "curves": [] }), "Select one line"),
        (json!({ "body": 4 }), "4"),
    ] {
        refused(on(base(), [50.0, 0.0], [50.0, 60.0], more), part);
    }
}

#[test]
fn the_sheet_is_found_under_the_line() {
    let body = one(vec![
        plate(100.0, 60.0),
        // On the plane the plate was drawn on: its bottom, which bends down.
        bend(
            2,
            [60.0, 0.0],
            [60.0, 60.0],
            json!({ "body": null, "support": null, "plane": { "axis": "XY", "offset": 0.0 } }),
        ),
    ]);
    let (low, high) = body.solid.body.bounds().unwrap();
    assert!(low[2] < -30.0);
    close(high[2], T);
}

/// A hem: the edge folded over by half a turn, with all of the sheet kept.
fn hem(id: u32, sides: &[usize], more: Value) -> Value {
    let edges: Vec<Value> = sides
        .iter()
        .map(|side| {
            json!({ "body": 1, "edge": { "faces": [
                { "feature": 1, "role": "end" }, { "feature": 1, "role": format!("side:{side}") },
            ] } })
        })
        .collect();
    let mut step = flange(
        id,
        "side:0",
        json!({
            "edges": edges, "length": 10.0, "measure": "wall", "angle": 180.0,
            "position": "adjacent", "radius": 1.0,
        }),
    );
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

#[test]
fn a_hem_folds_an_edge_over() {
    let body = one(vec![
        plate(60.0, 40.0),
        flange(2, "side:0", json!({})),
        hem(3, &[2], json!({})),
    ]);
    assert!((volume(&body) - 8759.5).abs() < 0.05, "{}", volume(&body));
    let flat = flat(&body, "end");
    assert_eq!(flat.bends.len(), 2);
    let length = 36.0 + allowance(90.0) + 16.0 + PI * (1.0 + K * T) + 10.0;
    assert!((length - 72.43).abs() < 0.005);
    close(area(&flat), 60.0 * length);
}

#[test]
fn hems_round_a_plate_keep_clear_of_each_other() {
    for flip in [false, true] {
        let body = one(vec![
            plate(60.0, 40.0),
            hem(3, &[0, 1, 2, 3], json!({ "flip": flip })),
        ]);
        let (low, high) = body.solid.body.bounds().unwrap();
        close(high[2] - low[2], 2.0 * (T + 1.0));
        close(high[0] - low[0], 60.0 + 2.0 * (T + 1.0));
        assert_eq!(
            flat(&body, if flip { "start" } else { "end" }).bends.len(),
            4
        );
    }
    // Two of them cannot both reach past the middle.
    refused(
        vec![
            plate(60.0, 40.0),
            hem(3, &[0, 2], json!({ "length": 25.0 })),
        ],
        "runs into",
    );
}
