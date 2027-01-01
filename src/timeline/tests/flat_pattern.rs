//! Sheets laid flat as bodies of their own.

use std::f64::consts::PI;

use serde_json::{Value, json};
use solidcore_ops::check::CheckLevel;
use solidcore_record::Seg2;

use crate::timeline::steps::Step;
use crate::timeline::{BodyKind, FlatPattern, Part};

const T: f64 = 2.0;
const K: f64 = 0.44;
/// The flat length of a right bend of the usual sheet.
const ALLOWANCE: f64 = 0.5 * PI * (2.0 + K * T);

/// A plate 2 thick on XY, its corner at the origin; its narrow sides are `side:0` and on.
fn plate(x: f64, y: f64) -> Value {
    let points = [[0.0, 0.0], [x, 0.0], [x, y], [0.0, y]];
    let sides: Vec<Value> = (0..4)
        .map(|i| json!({ "id": i.to_string(), "a": points[i], "b": points[(i + 1) % 4] }))
        .collect();
    let segs: Vec<Value> = sides
        .iter()
        .map(|side| json!({ "type": "line", "a": side["a"], "b": side["b"] }))
        .collect();
    json!({
        "kind": "extrusion", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "profile": { "outer": { "segs": segs }, "holes": [] }, "sides": sides,
        "depth": T, "taperAngle": 0.0, "operation": "new", "target": null, "reverse": false,
    })
}

/// Walls 25 high up from these sides of the plate.
fn walls(sides: &[usize]) -> Value {
    let none = json!({ "shape": "none", "size": 2.0 });
    let edges: Vec<Value> = sides
        .iter()
        .map(|side| {
            json!({ "body": 1, "edge": { "faces": [
                { "feature": 1, "role": "end" }, { "feature": 1, "role": format!("side:{side}") },
            ] } })
        })
        .collect();
    json!({
        "kind": "flange", "id": 2, "edges": edges, "length": 25.0, "measure": "outer",
        "angle": 90.0, "radius": 2.0, "position": "inside", "offsets": [0.0, 0.0], "gap": 0.0,
        "corner": "open", "cornerRelief": none, "bendRelief": none,
    })
}

fn flat(role: &str) -> Value {
    json!({
        "kind": "flat_pattern", "id": 9, "kFactor": K,
        "face": { "body": 1, "face": { "feature": 1, "role": role } },
    })
}

/// A round hole of radius 1.5 down through what is at the point.
fn hole(x: f64, y: f64) -> Value {
    json!({
        "kind": "extrusion", "id": 5, "plane": { "axis": "XY", "offset": -10.0 },
        "profile": { "outer": { "segs": [
            { "type": "arc", "center": [x, y], "radius": 1.5, "start": 0.0, "sweep": 2.0 * PI },
        ] }, "holes": [] },
        "depth": 60.0, "taperAngle": 0.0, "operation": "cut", "target": 1, "reverse": true,
    })
}

fn steps(steps: Vec<Value>) -> Vec<Step> {
    steps
        .into_iter()
        .map(|step| serde_json::from_value(step).unwrap())
        .collect()
}

fn build(values: Vec<Value>) -> Part {
    Part::build(steps(values)).unwrap()
}

fn refusal(values: Vec<Value>) -> String {
    Part::build(steps(values)).err().expect("a refusal")
}

fn pattern(part: &Part) -> &FlatPattern {
    &part.flat_patterns[&9]
}

fn size(pattern: &FlatPattern) -> [f64; 2] {
    let [low, high] = pattern.bounds;
    [high.x - low.x, high.y - low.y]
}

#[track_caller]
fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "{actual} is not {expected}"
    );
}

#[test]
fn a_tray_lies_flat_beside_itself() {
    let part = build(vec![
        plate(100.0, 60.0),
        walls(&[0, 1, 2, 3]),
        flat("start"),
    ]);
    let [tray, body] = part.bodies.as_slice() else {
        panic!("two bodies")
    };
    assert_eq!((tray.id, body.id), (1, 9));
    assert_eq!(body.kind, BodyKind::Solid);
    assert!(body.solid.body.check(CheckLevel::All).unwrap().is_valid());
    let pattern = pattern(&part);
    let wall = 2.0 * (25.0 - 4.0 + ALLOWANCE) - 8.0;
    let [a, b] = size(pattern);
    close(a.max(b), 100.0 + wall);
    close(a.min(b), 60.0 + wall);
    assert!((a.max(b) - 143.048).abs() < 1e-3 && (a.min(b) - 103.048).abs() < 1e-3);
    assert_eq!((pattern.source, pattern.thickness), (1, T));
    assert!(pattern.warnings.is_empty(), "{:?}", pattern.warnings);
    // It lies in the plane of the bottom, on its other side of the tray along X.
    let (low, high) = body.solid.body.bounds().unwrap();
    let (_, tray_high) = tray.solid.body.bounds().unwrap();
    close(low[2], 0.0);
    close(high[2], T);
    assert!(low[0] >= tray_high[0] + 9.99, "{}", low[0]);
}

#[test]
fn the_bends_say_how_to_fold_it() {
    let up = |role| {
        let part = build(vec![plate(100.0, 60.0), walls(&[0, 1, 2, 3]), flat(role)]);
        let pattern = pattern(&part);
        assert_eq!(pattern.bends.len(), 4);
        for bend in &pattern.bends {
            close(bend.angle, 90.0);
            close(bend.radius, 2.0);
            close(bend.width, ALLOWANCE);
            // Both sides of the sheet show it.
            assert_eq!(bend.faces.len(), 2);
            let way = bend.ends[1] - bend.ends[0];
            let length = way.x.hypot(way.y);
            assert!(
                (length - 92.0).abs() < 1e-6 || (length - 52.0).abs() < 1e-6,
                "{length}"
            );
        }
        pattern.bends[0].up
    };
    // The walls go up, away from the bottom.
    assert!(!up("start"));
    assert!(up("end"));
}

#[test]
fn either_side_gives_one_outline() {
    let sized = |role| {
        let part = build(vec![plate(60.0, 40.0), walls(&[1]), flat(role)]);
        let mut size = size(pattern(&part));
        size.sort_by(f64::total_cmp);
        size
    };
    let (below, above) = (sized("start"), sized("end"));
    close(below[0], above[0]);
    close(below[1], above[1]);
    close(below[1], 56.0 + ALLOWANCE + 21.0);
}

#[test]
fn the_offset_moves_it_along_its_face() {
    let place = |offset: Value| {
        let mut step = flat("end");
        step["offset"] = offset;
        let part = build(vec![plate(60.0, 40.0), step]);
        let (low, _) = part.bodies[1].solid.body.bounds().unwrap();
        low
    };
    let (own, moved) = (place(json!([0.0, 0.0])), place(json!([15.0, -5.0])));
    close(moved[0] - own[0], 15.0);
    close(moved[1] - own[1], -5.0);
}

#[test]
fn a_hole_in_a_wall_stays_a_circle() {
    let part = build(vec![
        plate(60.0, 40.0),
        walls(&[1]),
        hole(20.0, 20.0),
        flat("end"),
    ]);
    let outline = &pattern(&part).outline;
    assert_eq!(outline.holes.len(), 1);
    assert!(
        outline.holes[0].segs.iter().all(
            |segment| matches!(segment, Seg2::Arc { radius, .. } if (radius - 1.5).abs() < 1e-9)
        )
    );
}

#[test]
fn an_uneven_rim_is_told_of() {
    // A cut that leans leaves one side of the plate shorter than the other.
    let cut = json!({
        "kind": "chamfer", "id": 4, "tangentChain": false,
        "edges": [{ "body": 1, "edge": { "faces": [
            { "feature": 1, "role": "end" }, { "feature": 1, "role": "side:3" },
        ] } }],
        "parameters": { "type": "equal_distance", "distance": 1.0 },
    });
    let part = build(vec![plate(60.0, 40.0), cut, flat("start")]);
    let warnings = &pattern(&part).warnings;
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("1.00 mm"), "{warnings:?}");
}

#[test]
fn a_part_behind_a_sharp_corner_is_told_of() {
    let wall = json!({
        "kind": "extrusion", "id": 4, "plane": { "axis": "XY", "offset": 0.0 },
        "profile": { "outer": { "segs": [
            { "type": "line", "a": [60.0, 0.0], "b": [62.0, 0.0] },
            { "type": "line", "a": [62.0, 0.0], "b": [62.0, 40.0] },
            { "type": "line", "a": [62.0, 40.0], "b": [60.0, 40.0] },
            { "type": "line", "a": [60.0, 40.0], "b": [60.0, 0.0] },
        ] }, "holes": [] },
        "depth": 30.0, "taperAngle": 0.0, "operation": "join", "target": 1, "reverse": false,
    });
    let part = build(vec![plate(60.0, 40.0), wall, flat("start")]);
    let pattern = pattern(&part);
    assert!(
        pattern
            .warnings
            .iter()
            .any(|text| text.contains("left out")),
        "{:?}",
        pattern.warnings
    );
}

/// A plate with two walls that meet at a corner.
fn corner(sides: &[usize], corner: &str, gap: f64) -> Vec<Value> {
    let mut walls = walls(sides);
    walls["corner"] = json!(corner);
    walls["gap"] = json!(gap);
    vec![plate(100.0, 60.0), walls]
}

fn laid(mut sheet: Vec<Value>, role: &str) -> Part {
    sheet.push(flat(role));
    build(sheet)
}

#[test]
fn walls_that_touch_at_a_corner_do_not_lie_flat() {
    // The end of one wall lies in one plane with the other and would be taken for a part of it.
    for sides in [[1, 0], [0, 1]] {
        for role in ["start", "end"] {
            let mut sheet = corner(&sides, "overlap", 0.0);
            sheet.push(flat(role));
            let why = refusal(sheet);
            assert!(why.contains("Leave a gap between them"), "{why}");

            let part = laid(corner(&sides, "overlap", 1e-3), role);
            assert!(pattern(&part).warnings.is_empty());
            let volume = part.bodies[1].solid.body.volume(1e-9).unwrap();
            assert!((volume - 18763.2216).abs() < 1e-3, "{volume}");
        }
    }
    let part = build(corner(&[1, 0], "overlap", 0.0));
    let shown = part
        .preview_sheets(&serde_json::from_value(flat("start")).unwrap())
        .unwrap();
    assert_eq!(shown.flat_trouble.unwrap().faces.len(), 2);
}

#[test]
fn walls_that_meet_in_a_line_lie_flat() {
    for role in ["start", "end"] {
        let part = laid(corner(&[1, 0], "miter", 0.0), role);
        assert!(pattern(&part).warnings.is_empty());
        let volume = part.bodies[1].solid.body.volume(1e-9).unwrap();
        assert!((volume - 18679.2636).abs() < 1e-3, "{volume}");
    }
}

#[test]
fn walls_that_touch_on_the_other_side_are_told_of() {
    // A chamfer in the corner parts the walls on the inner side only.
    let face =
        |side: usize| json!({ "feature": 2, "role": format!("edge:1:end|1:side:{side}/wall") });
    let mut sheet = corner(&[1, 0], "overlap", 0.0);
    sheet.push(json!({
        "kind": "chamfer", "id": 4, "tangentChain": false,
        "edges": [{ "body": 1, "edge": { "faces": [face(0), face(1)] } }],
        "parameters": { "type": "equal_distance", "distance": 0.5 },
    }));
    let part = laid(sheet, "end");
    let warnings = &pattern(&part).warnings;
    assert!(
        warnings
            .iter()
            .any(|text| text.contains("Leave a gap between them")),
        "{warnings:?}"
    );
}

#[test]
fn a_preview_says_why_there_is_nothing() {
    let part = build(vec![plate(60.0, 40.0), walls(&[1])]);
    let mut pick = flat("side:0");
    pick["face"]["face"] = json!({ "feature": 1, "role": "gone" });
    let preview = part
        .preview_sheets(&serde_json::from_value(pick).unwrap())
        .unwrap();
    assert!(preview.bodies.is_empty());
    assert!(preview.flat_trouble.unwrap().message.contains("missing"));
}

#[test]
fn a_lost_face_leaves_the_model_without_it() {
    let (part, failure) = Part::replay(steps(vec![plate(60.0, 40.0), flat("gone")]));
    let part = part.unwrap();
    assert_eq!(failure, None);
    assert_eq!(part.blocked_fillets, [9]);
    assert_eq!(part.bodies.len(), 1);
}

#[test]
fn nothing_changes_a_flat_pattern() {
    let move_it = |id: u32| {
        json!({
            "kind": "move", "id": 12, "object": "bodies", "bodies": [id],
            "pivot": [0.0, 0.0, 0.0], "translation": [0.0, 0.0, 5.0],
        })
    };
    let first = || vec![plate(60.0, 40.0), flat("end")];
    let mut moved = first();
    moved.push(move_it(9));
    assert!(refusal(moved).contains("is a flat pattern"));
    let mut again = first();
    let mut second = flat("end");
    second["id"] = json!(10);
    second["face"] = json!({ "body": 9, "face": { "feature": 9, "role": "top" } });
    again.push(second);
    assert!(refusal(again).contains("is a flat pattern"));
    // The part itself goes on.
    let mut own = first();
    own.push(move_it(1));
    build(own);
}

#[test]
fn a_step_file_has_it_only_when_asked() {
    let part = build(vec![plate(60.0, 40.0), flat("end")]);
    let solids = |file: String| file.matches("MANIFOLD_SOLID_BREP").count();
    assert_eq!(solids(part.step().unwrap()), 1);
    let alone = part.body_step(9).unwrap();
    assert!(alone.contains("Body 9") && !alone.contains("Body 1'"));
    assert_eq!(solids(alone), 1);
}
