//! Sheets bent along sketch curves.

use std::collections::BTreeSet;
use std::f64::consts::{FRAC_PI_2, PI};

use serde_json::{Value, json};

use crate::sheet_metal::FlatSheet;
use crate::timeline::Part;
use crate::timeline::steps::Step;

fn line(id: &str, a: [f64; 2], b: [f64; 2]) -> Value {
    json!({ "id": id, "segments": [{ "type": "line", "a": a, "b": b }] })
}

fn arc(id: &str, center: [f64; 2], radius: f64, start: f64, sweep: f64) -> Value {
    json!({ "id": id, "segments": [{ "type": "arc", "center": center, "radius": radius, "start": start, "sweep": sweep }] })
}

/// A channel 60 wide and 40 high, its lines run counterclockwise about the inside.
fn channel() -> Vec<Value> {
    vec![
        line("left", [0.0, 40.0], [0.0, 0.0]),
        line("floor", [0.0, 0.0], [60.0, 0.0]),
        line("right", [60.0, 0.0], [60.0, 40.0]),
    ]
}

fn flange(curves: &[Value], more: Value) -> Result<Part, String> {
    let mut step = json!({
        "kind": "contour_flange", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "curves": curves, "thickness": 2.0, "radius": 2.0, "length": 50.0,
    });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    Part::build(vec![serde_json::from_value::<Step>(step).unwrap()])
}

fn volume(part: &Part) -> f64 {
    let [body] = part.bodies.as_slice() else {
        panic!("one body")
    };
    body.solid.body.volume(1e-9).unwrap()
}

fn bounds(part: &Part) -> [[f64; 3]; 2] {
    let (record, _) = part.bodies[0].solid.body.to_record().unwrap();
    let mut bounds = [[f64::MAX; 3], [f64::MIN; 3]];
    for vertex in &record.vertices {
        let at = vertex.point;
        for axis in 0..3 {
            bounds[0][axis] = bounds[0][axis].min(at[axis]);
            bounds[1][axis] = bounds[1][axis].max(at[axis]);
        }
    }
    bounds
}

fn names(part: &Part) -> BTreeSet<String> {
    part.bodies[0]
        .face_keys()
        .into_iter()
        .map(|key| key.expect("every face has a name").role)
        .collect()
}

#[track_caller]
fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "{actual} is not {expected}"
    );
}

/// The section of the channel: three walls and two bends.
const CHANNEL: f64 = (36.0 + 52.0 + 36.0) * 2.0 + 2.0 * 0.25 * PI * (16.0 - 4.0);

#[test]
fn the_lines_of_a_channel_are_its_outer_side() {
    let part = flange(&channel(), json!({})).unwrap();
    close(volume(&part), 50.0 * CHANNEL);
    assert!((volume(&part) - 13_342.5).abs() < 0.05);
    let [low, high] = bounds(&part);
    close(high[0] - low[0], 60.0);
    close(high[1] - low[1], 40.0);
    close(low[2], 0.0);
    close(high[2], 50.0);
}

#[test]
fn a_flipped_sheet_lies_outside_its_lines() {
    let part = flange(&channel(), json!({ "flipSide": true })).unwrap();
    // Now the lines are the inner side: the bends take 2 mm of each line.
    let section = (38.0 + 56.0 + 38.0) * 2.0 + 2.0 * 0.25 * PI * (16.0 - 4.0);
    close(volume(&part), 50.0 * section);
    let [low, high] = bounds(&part);
    close(high[0] - low[0], 64.0);
}

#[test]
fn the_length_goes_either_way_or_both() {
    for (more, from, to) in [
        (json!({ "reverse": true }), -50.0, 0.0),
        (json!({ "symmetric": true }), -25.0, 25.0),
    ] {
        let part = flange(&channel(), more).unwrap();
        close(volume(&part), 50.0 * CHANNEL);
        let [low, high] = bounds(&part);
        close(low[2], from);
        close(high[2], to);
    }
}

#[test]
fn every_face_takes_its_name_from_the_lines() {
    let part = flange(&channel(), json!({})).unwrap();
    let expected = [
        "start",
        "end",
        "side:from",
        "side:to",
        "side:left",
        "side:left/back",
        "side:left+floor",
        "side:left+floor/back",
        "side:floor",
        "side:floor/back",
        "side:floor+right",
        "side:floor+right/back",
        "side:right",
        "side:right/back",
    ];
    assert_eq!(names(&part), expected.map(String::from).into());
    // The names stay when the sheet changes.
    let thicker = flange(&channel(), json!({ "thickness": 3.0, "radius": 4.0 })).unwrap();
    assert_eq!(names(&thicker), names(&part));
}

#[test]
fn a_fillet_in_the_sketch_keeps_its_radius() {
    let curves = [
        line("a", [0.0, 0.0], [40.0, 0.0]),
        arc("round", [40.0, 10.0], 10.0, -FRAC_PI_2, FRAC_PI_2),
        line("b", [50.0, 10.0], [50.0, 30.0]),
    ];
    let part = flange(&curves, json!({})).unwrap();
    close(
        volume(&part),
        50.0 * (2.0 * 60.0 + 0.25 * PI * (100.0 - 64.0)),
    );
    assert!(names(&part).contains("side:round/back"));
    // On its other side the sheet goes round it.
    let part = flange(&curves, json!({ "flipSide": true })).unwrap();
    close(
        volume(&part),
        50.0 * (2.0 * 60.0 + 0.25 * PI * (144.0 - 100.0)),
    );
}

#[test]
fn bends_go_both_ways_in_one_sheet() {
    // A step: up at the first corner, on at the second.
    let curves = [
        line("a", [0.0, 0.0], [30.0, 0.0]),
        line("b", [30.0, 0.0], [30.0, 25.0]),
        line("c", [30.0, 25.0], [55.0, 25.0]),
    ];
    let part = flange(&curves, json!({})).unwrap();
    let bends = 2.0 * 0.25 * PI * (16.0 - 4.0);
    close(volume(&part), 50.0 * (2.0 * (26.0 + 19.0 + 23.0) + bends));
}

#[test]
fn a_bent_sheet_unrolls_to_the_length_of_its_neutral_layer() {
    let part = flange(&channel(), json!({})).unwrap();
    let body = &part.bodies[0];
    let floor = body
        .face_keys()
        .iter()
        .position(|key| key.as_ref().is_some_and(|key| key.role == "side:floor"))
        .unwrap();
    let (_, flat) = FlatSheet::unroll(&body.solid.body, floor, 0.44).unwrap();
    let [low, high] = flat.bounds();
    let mut size = [high.x - low.x, high.y - low.y];
    size.sort_by(f64::total_cmp);
    close(size[0], 50.0);
    close(
        size[1],
        36.0 + 52.0 + 36.0 + 2.0 * FRAC_PI_2 * (2.0 + 0.44 * 2.0),
    );
}

#[test]
fn a_line_drawn_in_pieces_bends_as_one() {
    let mut curves = channel();
    curves[1] = line("floor", [0.0, 0.0], [20.0, 0.0]);
    curves.push(line("more", [20.0, 0.0], [60.0, 0.0]));
    let part = flange(&curves, json!({})).unwrap();
    close(volume(&part), 50.0 * CHANNEL);
    assert_eq!(names(&part).len(), 14);
}

#[test]
fn a_flat_strip_needs_only_one_line() {
    let part = flange(&[line("a", [0.0, 0.0], [30.0, 0.0])], json!({})).unwrap();
    close(volume(&part), 30.0 * 2.0 * 50.0);
}

#[test]
fn what_cannot_be_bent_says_why() {
    let refused = |curves: &[Value], more: Value, part: &str| {
        let error = flange(curves, more).err().expect("should be refused");
        assert!(error.contains(part), "{error}");
    };
    let mut closed = channel();
    closed.push(line("lid", [60.0, 40.0], [0.0, 40.0]));
    refused(&closed, json!({}), "close into a loop");
    refused(
        &channel(),
        json!({ "radius": 40.0 }),
        "too short for its bends",
    );
    refused(&channel(), json!({ "radius": 0.0 }), "bend radius");
    refused(&channel(), json!({ "thickness": 0.0 }), "thickness");
    refused(&channel(), json!({ "length": 0.0 }), "length");
    refused(
        &[channel()[0].clone(), channel()[2].clone()],
        json!({}),
        "join end to end",
    );
    refused(
        &[
            line("a", [0.0, 0.0], [40.0, 0.0]),
            arc("round", [40.0, 1.5], 1.5, -FRAC_PI_2, FRAC_PI_2),
        ],
        json!({}),
        "too tight",
    );
    refused(
        &[
            line("a", [0.0, 0.0], [40.0, 0.0]),
            arc("round", [50.0, 0.0], 10.0, PI, FRAC_PI_2),
        ],
        json!({}),
        "tangent",
    );
    // Walls 3 mm apart cannot both be 2 mm thick.
    refused(
        &[
            line("a", [0.0, 0.0], [40.0, 0.0]),
            arc("turn", [40.0, 1.5], 1.5, -FRAC_PI_2, PI),
            line("b", [40.0, 3.0], [0.0, 3.0]),
        ],
        json!({ "flipSide": false }),
        "too tight",
    );
    // A line that comes back across the first one.
    refused(
        &[
            line("a", [0.0, 0.0], [60.0, 0.0]),
            line("b", [60.0, 0.0], [60.0, 30.0]),
            line("c", [60.0, 30.0], [30.0, 30.0]),
            line("d", [30.0, 30.0], [30.0, -30.0]),
        ],
        json!({}),
        "runs into itself",
    );
    refused(
        &[
            json!({ "id": "s", "segments": [{ "type": "cubic", "p0": [0, 0], "p1": [10, 10], "p2": [20, 10], "p3": [30, 0] }] }),
        ],
        json!({}),
        "lines and arcs only",
    );
}
