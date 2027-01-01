//! Sheets unfolded where they are, cut, and folded back.

use std::f64::consts::PI;

use serde_json::{Value, json};
use solidcore_ops::Body;
use solidcore_ops::check::CheckLevel;

use crate::sheet_metal::FlatSheet;
use crate::timeline::steps::{FaceKey, Step};
use crate::timeline::{ModelBody, Part};

const T: f64 = 2.0;
const R: f64 = 2.0;
const K: f64 = 0.44;

/// How much of the flat sheet a bend of so many degrees takes.
fn allowance(angle: f64) -> f64 {
    angle.to_radians() * (R + K * T)
}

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

fn with(mut step: Value, more: Value) -> Value {
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn edge(role: &str) -> Value {
    json!({ "body": 1, "edge": { "faces": [
        { "feature": 1, "role": "end" }, { "feature": 1, "role": role },
    ] } })
}

/// Walls 25 high up from these sides of the plate.
fn walls(sides: &[usize], more: Value) -> Value {
    let none = json!({ "shape": "none", "size": 2.0 });
    let edges: Vec<Value> = sides
        .iter()
        .map(|side| edge(&format!("side:{side}")))
        .collect();
    let step = json!({
        "kind": "flange", "id": 2, "edges": edges, "length": 25.0, "measure": "outer",
        "angle": 90.0, "radius": R, "position": "inside", "offsets": [0.0, 0.0], "gap": 0.0,
        "corner": "open", "cornerRelief": none, "bendRelief": none,
    });
    with(step, more)
}

/// The name of a face of the wall at a side of the plate.
fn of(side: usize, role: &str) -> Value {
    json!({ "feature": 2, "role": format!("edge:1:end|1:side:{side}/{role}") })
}

fn unfold(id: u32, face: Value, more: Value) -> Value {
    let step = json!({
        "kind": "unfold", "id": id, "face": { "body": 1, "face": face }, "bends": null, "kFactor": K,
    });
    with(step, more)
}

fn end() -> Value {
    json!({ "feature": 1, "role": "end" })
}

fn refold(id: u32, unfold: u32) -> Value {
    json!({ "kind": "refold", "id": id, "unfold": unfold })
}

/// A round cut or boss along Z, from `from` and `depth` up.
fn round(id: u32, [x, y]: [f64; 2], radius: f64, [from, depth]: [f64; 2], way: &str) -> Value {
    json!({
        "kind": "extrusion", "id": id, "plane": { "axis": "XY", "offset": from },
        "profile": { "outer": { "segs": [
            { "type": "arc", "center": [x, y], "radius": radius, "start": 0.0, "sweep": 2.0 * PI },
        ] }, "holes": [] },
        "circularSides": [{ "id": "c", "center": [x, y], "radius": radius }],
        "depth": depth, "taperAngle": 0.0, "operation": way, "target": 1, "reverse": way == "cut",
    })
}

fn block(id: u32, [a, b]: [[f64; 2]; 2], [from, depth]: [f64; 2], way: &str) -> Value {
    let points = [a, [b[0], a[1]], b, [a[0], b[1]]];
    let sides: Vec<Value> = (0..4)
        .map(|i| json!({ "id": format!("b{i}"), "a": points[i], "b": points[(i + 1) % 4] }))
        .collect();
    let segs: Vec<Value> = sides
        .iter()
        .map(|side| json!({ "type": "line", "a": side["a"], "b": side["b"] }))
        .collect();
    json!({
        "kind": "extrusion", "id": id, "plane": { "axis": "XY", "offset": from },
        "profile": { "outer": { "segs": segs }, "holes": [] }, "sides": sides,
        "depth": depth, "taperAngle": 0.0, "operation": way, "target": 1, "reverse": way == "cut",
    })
}

fn steps(steps: &[Value]) -> Vec<Step> {
    steps
        .iter()
        .map(|step| serde_json::from_value(step.clone()).unwrap_or_else(|e| panic!("{e}: {step}")))
        .collect()
}

#[track_caller]
fn one(list: &[Value]) -> ModelBody {
    let mut part = Part::build(steps(list)).unwrap();
    let body = part.bodies.pop().unwrap();
    assert!(part.bodies.is_empty());
    assert_eq!(body.id, 1);
    let report = body.solid.body.check(CheckLevel::All).unwrap();
    assert!(report.is_valid());
    // It can be measured, exported and put into an assembly, which read it from its record.
    let (record, _) = body.solid.body.to_record().unwrap();
    Body::from_record(&record, true).unwrap();
    body
}

#[track_caller]
fn refused(list: &[Value], part: &str) {
    let error = Part::build(steps(list))
        .err()
        .unwrap_or_else(|| panic!("not refused: {part}"));
    assert!(error.contains(part), "{error}");
}

fn volume(body: &ModelBody) -> f64 {
    body.solid.body.volume(1e-9).unwrap()
}

#[track_caller]
fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-3,
        "{actual} is not {expected}"
    );
}

#[track_caller]
fn spans(body: &ModelBody, expected: [[f64; 2]; 3]) {
    let (low, high) = body.solid.body.bounds().unwrap();
    for axis in 0..3 {
        close(low[axis], expected[axis][0]);
        close(high[axis], expected[axis][1]);
    }
}

fn keys(body: &ModelBody) -> Vec<FaceKey> {
    body.face_keys()
        .into_iter()
        .map(|key| key.expect("every face has a name"))
        .collect()
}

/// Whether the two have the same faces under the same names in the same places.
#[track_caller]
fn same(actual: &ModelBody, expected: &ModelBody) {
    close(volume(actual), volume(expected));
    let (before, after) = (keys(expected), keys(actual));
    let (_, order) = expected.solid.body.to_record().unwrap();
    let (_, now) = actual.solid.body.to_record().unwrap();
    for (index, key) in before.iter().enumerate() {
        let found = after
            .iter()
            .position(|other| other == key)
            .unwrap_or_else(|| panic!("{key:?} is not among {after:#?}"));
        close(
            actual.solid.body.face_area(&now, found, 1e-9).unwrap(),
            expected.solid.body.face_area(&order, index, 1e-9).unwrap(),
        );
        let point = expected
            .solid
            .body
            .face_internal_point(&order, index)
            .unwrap();
        let there = actual.solid.body.point_on_face(&now, found, point, 1e-5);
        assert!(there.unwrap().is_some(), "{key:?} has moved");
        let frames = [expected, actual].map(|body| {
            let face = keys(body).iter().position(|other| other == key).unwrap();
            body.planar_face(face).map(|face| face.frame)
        });
        if let [Some(a), Some(b)] = frames {
            for (a, b) in [(a.origin, b.origin), (a.x, b.x), (a.y, b.y)] {
                for (a, b) in <[f64; 3]>::from(a).into_iter().zip(<[f64; 3]>::from(b)) {
                    close(a, b);
                }
            }
        }
    }
    assert_eq!(before.len(), after.len(), "{after:#?}");
    let edges = |body: &ModelBody| body.edge_keys(&body.solid.body.to_record().unwrap().0);
    let now = edges(actual);
    for key in edges(expected).into_iter().flatten() {
        // Those between two faces with names of their own.
        if serde_json::to_string(&key).unwrap().contains("side:") {
            assert!(now.contains(&Some(key.clone())), "{key:?}");
        }
    }
}

/// Unfolds from the face, and folds back: nothing changes.
#[track_caller]
fn there_and_back(first: &[Value], face: Value, more: Value) -> ModelBody {
    let before = one(first);
    let mut list = first.to_vec();
    list.push(unfold(20, face, more));
    let flat = one(&list);
    keys(&flat);
    list.push(refold(21, 20));
    same(&one(&list), &before);
    flat
}

/// The outline of the sheet, from the face with this name.
#[track_caller]
fn unrolled(body: &ModelBody, name: &Value) -> FlatSheet {
    let key: FaceKey = serde_json::from_value(name.clone()).unwrap();
    let face = body.face_index(&key).unwrap();
    FlatSheet::unroll(&body.solid.body, face, K).unwrap().1
}

#[test]
fn a_bracket_unfolds_and_folds_back() {
    let bracket = [plate(60.0, 40.0), walls(&[1], json!({}))];
    let flat = there_and_back(&bracket, end(), json!({}));
    let length = 56.0 + allowance(90.0) + 21.0;
    spans(&flat, [[0.0, length], [0.0, 40.0], [0.0, T]]);
    close(volume(&flat), length * 40.0 * T);
    // One plate again, under the names of the face that stayed.
    assert_eq!(keys(&flat).len(), 6, "{:?}", keys(&flat));
    assert!(
        keys(&flat)
            .iter()
            .any(|key| key.feature == 1 && key.role == "end")
    );

    // From the wall, which stays where it is, and from below.
    let flat = there_and_back(&bracket, of(1, "wall"), json!({}));
    spans(&flat, [[58.0, 60.0], [0.0, 40.0], [25.0 - length, 25.0]]);
    there_and_back(
        &bracket,
        json!({ "feature": 1, "role": "start" }),
        json!({}),
    );
}

#[test]
fn bends_of_any_angle_fold_back() {
    for angle in [5.0, 45.0, 135.0, 180.0] {
        for flip in [false, true] {
            let sizes =
                json!({ "angle": angle, "flip": flip, "position": "adjacent", "measure": "wall" });
            let flat = there_and_back(&[plate(60.0, 40.0), walls(&[1], sizes)], end(), json!({}));
            spans(
                &flat,
                [[0.0, 85.0 + allowance(angle)], [0.0, 40.0], [0.0, T]],
            );
        }
    }
}

#[test]
fn a_tray_unfolds_whole_or_by_the_bends_chosen() {
    let tray = [plate(100.0, 60.0), walls(&[0, 1, 2, 3], json!({}))];
    let reach = 21.0 + allowance(90.0) - 4.0;
    let flat = there_and_back(&tray, end(), json!({}));
    spans(
        &flat,
        [[-reach, 100.0 + reach], [-reach, 60.0 + reach], [0.0, T]],
    );
    // Either side of a bend names it.
    let two = json!({ "bends": [
        { "body": 1, "face": of(1, "bend") }, { "body": 1, "face": of(3, "bend/back") },
    ] });
    let flat = there_and_back(&tray, end(), two.clone());
    spans(&flat, [[-reach, 100.0 + reach], [0.0, 60.0], [0.0, 25.0]]);
    // From a wall that a chosen bend joins to the plate, the plate turns with the rest.
    let flat = there_and_back(&tray, of(1, "wall"), two);
    let (low, high) = flat.solid.body.bounds().unwrap();
    close(high[2], 25.0);
    close(low[2], 25.0 - 100.0 - 2.0 * reach);
}

#[test]
fn walls_on_walls_hems_and_bent_plates_fold_back() {
    let hem = json!({
        "kind": "flange", "id": 3, "length": 8.0, "measure": "wall", "angle": 180.0, "radius": 1.0,
        "position": "adjacent", "offsets": [0.0, 0.0], "gap": 1.0, "corner": "miter",
        "cornerRelief": { "shape": "none", "size": 1.0 },
        "bendRelief": { "shape": "none", "size": 1.0 },
        "edges": [{ "body": 1, "edge": { "faces": [of(1, "tip"), of(1, "wall")] } }],
    });
    let list = [plate(60.0, 40.0), walls(&[1], json!({})), hem];
    let flat = there_and_back(&list, end(), json!({}));
    let hem = PI * (1.0 + K * T) + 8.0;
    spans(
        &flat,
        [[0.0, 77.0 + allowance(90.0) + hem], [0.0, 40.0], [0.0, T]],
    );

    let bend = json!({
        "kind": "bend", "id": 2, "body": 1, "support": end(), "plane": null,
        "curves": [{ "id": "a", "segments": [{ "type": "line", "a": [60, 0], "b": [60, 60] }] }],
        "angle": 90.0, "radius": R, "kFactor": K, "line": "center",
    });
    let flat = there_and_back(&[plate(100.0, 60.0), bend], end(), json!({}));
    spans(&flat, [[0.0, 100.0], [0.0, 60.0], [0.0, T]]);
    close(volume(&flat), 12_000.0);
}

#[test]
fn a_box_with_mitered_lips_folds_back() {
    let lips = with(
        walls(&[], json!({ "length": 20.0, "angle": 120.0, "gap": 1.0 })),
        json!({
            "id": 3,
            "edges": (0..4)
                .map(|side| json!({ "body": 1, "edge": {
                    "faces": [of(side, "tip"), of(side, "wall")],
                } }))
                .collect::<Vec<_>>(),
        }),
    );
    let sizes = json!({ "angle": 60.0, "gap": 1.0, "corner": "miter" });
    let list = [plate(100.0, 60.0), walls(&[0, 1, 2, 3], sizes), lips];
    let before = one(&list);
    let there = [&list[..], &[unfold(20, end(), json!({}))]].concat();
    let back = [&there[..], &[refold(21, 20)]].concat();
    keys(&one(&there));
    // The slanted ends of the bends come back in pieces, as other curved cuts do, but where they
    // were.
    let after = one(&back);
    keys(&after);
    assert!((volume(&after) - volume(&before)).abs() < 1e-2);
    let [now, then] = [&after, &before].map(|body| body.solid.body.bounds().unwrap());
    for (a, b) in now
        .0
        .into_iter()
        .chain(now.1)
        .zip(then.0.into_iter().chain(then.1))
    {
        close(a, b);
    }
}

#[test]
fn a_narrow_wall_beside_its_plate_folds_back() {
    for relief in ["none", "square", "round"] {
        let sizes =
            json!({ "offsets": [10.0, 8.0], "bendRelief": { "shape": relief, "size": 1.5 } });
        let list = [plate(60.0, 40.0), walls(&[1], sizes)];
        let flat = there_and_back(&list, end(), json!({}));
        spans(
            &flat,
            [[0.0, 77.0 + allowance(90.0)], [0.0, 40.0], [0.0, T]],
        );
    }
}

#[test]
fn a_round_hole_across_a_bend_goes_round_it() {
    let bracket = [plate(60.0, 40.0), walls(&[1], json!({}))];
    let middle = 56.0 + allowance(90.0) / 2.0;
    let mut list = bracket.to_vec();
    list.push(unfold(20, end(), json!({})));
    list.push(round(5, [middle, 20.0], 5.0, [-1.0, 4.0], "cut"));
    let cut = one(&list);
    list.push(refold(21, 20));
    let folded = one(&list);
    let whole = one(&bracket);
    spans(&folded, [[0.0, 60.0], [0.0, 40.0], [0.0, 25.0]]);
    let taken = volume(&whole) - volume(&folded);
    assert!(taken > 0.9 * PI * 25.0 * T && taken < 1.1 * PI * 25.0 * T);
    // Laid flat again, it is the same round hole.
    let area = |body: &ModelBody| {
        solidcore_ops::prism::region_area(&unrolled(body, &end()).region)
            .unwrap()
            .value
    };
    close(area(&folded), area(&cut));
    let names = keys(&folded);
    for key in keys(&whole) {
        assert!(names.contains(&key), "{key:?}");
    }
    assert!(names.iter().any(|key| key.feature == 5), "{names:#?}");

    // And it can be unfolded again.
    list.push(unfold(22, end(), json!({})));
    let again = one(&list);
    close(volume(&again), volume(&cut));
    list.push(refold(23, 22));
    let last = one(&list);
    close(volume(&last), volume(&folded));
    let names = keys(&last);
    for key in keys(&whole) {
        assert!(names.contains(&key), "{key:?}");
    }
}

#[test]
fn what_stands_on_a_wall_goes_with_it() {
    let length = 56.0 + allowance(90.0);
    let chamfer = json!({
        "kind": "chamfer", "id": 6, "tangentChain": false,
        "edges": [{ "body": 1, "edge": { "faces": [end(), { "feature": 1, "role": "side:3" }] } }],
        "parameters": { "type": "equal_distance", "distance": 0.5 },
    });
    let mut list = vec![plate(60.0, 40.0), walls(&[1], json!({})), chamfer];
    let before = one(&list);
    list.push(unfold(20, end(), json!({})));
    // A boss on the wall while it is flat, and a pocket that does not go through.
    list.push(round(5, [length + 10.0, 20.0], 3.0, [1.0, 6.0], "join"));
    list.push(round(7, [30.0, 20.0], 3.0, [1.0, 6.0], "cut"));
    list.push(refold(21, 20));
    let after = one(&list);
    close(volume(&after), volume(&before) + PI * 9.0 * 5.0 - PI * 9.0);
    spans(&after, [[0.0, 60.0], [0.0, 40.0], [0.0, 25.0]]);
    let tip: Value = json!({ "feature": 5, "role": "end" });
    let index = after
        .face_index(&serde_json::from_value(tip).unwrap())
        .unwrap();
    let frame = after.planar_face(index).unwrap().frame;
    close(frame.origin.x, 53.0);
}

#[test]
fn a_wall_cut_off_while_flat_stays_off() {
    let length = 56.0 + allowance(90.0);
    let mut list = vec![plate(60.0, 40.0), walls(&[1, 3], json!({}))];
    list.push(unfold(20, end(), json!({})));
    list.push(block(
        5,
        [[55.0, -1.0], [length + 30.0, 41.0]],
        [-1.0, 4.0],
        "cut",
    ));
    list.push(refold(21, 20));
    let body = one(&list);
    spans(&body, [[0.0, 55.0], [0.0, 40.0], [0.0, 25.0]]);
}

#[test]
fn a_moved_sheet_folds_back_where_it_is() {
    let bracket = [plate(60.0, 40.0), walls(&[1], json!({}))];
    let place = json!({
        "kind": "move", "id": 8, "object": "bodies", "bodies": [1], "pivot": [3.0, 1.0, 0.0],
        "translation": [5.0, -7.0, 11.0], "rotation": [20.0, 30.0, 40.0],
    });
    let mut plain = bracket.to_vec();
    plain.push(place.clone());
    let mut list = bracket.to_vec();
    list.extend([unfold(20, of(1, "wall"), json!({})), place, refold(21, 20)]);
    same(&one(&list), &one(&plain));
}

#[test]
fn the_last_unfold_folds_back_first() {
    let tray = [plate(100.0, 60.0), walls(&[1, 3], json!({}))];
    let only = |side: usize| json!({ "bends": [{ "body": 1, "face": of(side, "bend") }] });
    let mut list = tray.to_vec();
    list.push(unfold(20, end(), only(1)));
    list.push(unfold(22, of(3, "wall"), only(3)));
    let mut early = list.clone();
    early.push(refold(21, 20));
    refused(&early, "Refold the later Unfold first");
    list.extend([refold(23, 22), refold(21, 20)]);
    same(&one(&list), &one(&tray));
    list.push(refold(24, 20));
    refused(&list, "no unfolded sheet");
}

#[test]
fn what_cannot_unfold_says_why() {
    let bracket = || vec![plate(60.0, 40.0), walls(&[1], json!({}))];
    let push = |step: Value| {
        let mut list = bracket();
        list.push(step);
        list
    };
    refused(
        &[plate(60.0, 40.0), unfold(20, end(), json!({}))],
        "no bends",
    );
    refused(
        &push(unfold(20, end(), json!({ "bends": [] }))),
        "Select bends",
    );
    refused(
        &push(unfold(
            20,
            end(),
            json!({ "bends": [{ "body": 1, "face": of(1, "wall") }] }),
        )),
        "not a bend",
    );
    refused(
        &push(unfold(20, end(), json!({ "kFactor": 2.0 }))),
        "K factor",
    );
    refused(&push(unfold(20, of(1, "bend"), json!({}))), "flat face");
    // A hole drilled down through the bend, and a boss on it.
    let mut drilled = push(round(5, [58.5, 20.0], 1.0, [-1.0, 9.0], "cut"));
    drilled.push(unfold(20, end(), json!({})));
    refused(&drilled, "square through a bend");
    let mut lost = push(unfold(
        20,
        end(),
        json!({ "bends": [{ "body": 1, "face": of(2, "bend") }] }),
    ));
    let (part, failure) = Part::replay(steps(&lost));
    assert_eq!(failure, None);
    assert_eq!(part.unwrap().blocked_fillets, [20]);
    lost.push(refold(21, 20));
    refused(&lost, "no unfolded sheet");
}

#[test]
fn walls_that_touch_unfold_only_together() {
    let corner = |gap: f64| walls(&[1, 0], json!({ "corner": "overlap", "gap": gap }));
    let (far, near) = (
        with(walls(&[3], json!({})), json!({ "id": 3 })),
        corner(0.0),
    );
    let bend = |feature: u32, side: usize| {
        let mut face = of(side, "bend");
        face["feature"] = json!(feature);
        json!({ "bends": [{ "body": 1, "face": face }] })
    };
    let sheet = [plate(100.0, 60.0), near, far];
    for more in [json!({}), bend(2, 0), bend(2, 1)] {
        for role in ["start", "end"] {
            let mut list = sheet.to_vec();
            list.push(unfold(
                20,
                json!({ "feature": 1, "role": role }),
                more.clone(),
            ));
            refused(&list, "Leave a gap between them");
        }
    }
    // Both stay on the plate.
    there_and_back(&sheet, end(), bend(3, 3));
    there_and_back(&[plate(100.0, 60.0), corner(1e-3)], end(), json!({}));
}

#[test]
fn what_cannot_fold_back_says_why() {
    let start = 56.0;
    let after = |steps: &[Value], message: &str| {
        let mut list = vec![
            plate(60.0, 40.0),
            walls(&[1], json!({})),
            unfold(20, end(), json!({})),
        ];
        list.extend_from_slice(steps);
        one(&list);
        list.push(refold(21, 20));
        refused(&list, message);
        // The faces to blame are told to a preview.
        let last = list.pop().unwrap();
        let part = Part::build(steps_of(&list)).unwrap();
        let shown = part
            .preview_sheets(&serde_json::from_value(last).unwrap())
            .unwrap();
        assert!(shown.bodies.is_empty());
        shown.flat_trouble.unwrap()
    };
    fn steps_of(list: &[Value]) -> Vec<Step> {
        steps(list)
    }
    let pocket = after(
        &[round(5, [start + 2.0, 20.0], 1.0, [1.0, 6.0], "cut")],
        "off the bends",
    );
    assert_eq!(pocket.faces.len(), 1);
    after(
        &[round(5, [start + 2.0, 20.0], 1.0, [1.0, 6.0], "join")],
        "off the bends",
    );
    let scale = json!({
        "kind": "scale", "id": 8, "bodies": [1], "scaleFactor": 1.5,
    });
    after(&[scale], "scaled");
    let line = |x: f64| {
        json!({
            "kind": "bend", "id": 8, "body": 1, "support": end(), "plane": null,
            "curves": [{ "id": "a", "segments": [{ "type": "line", "a": [x, 0], "b": [x, 40] }] }],
            "angle": 90.0, "radius": R, "kFactor": K, "line": "center", "otherSide": true,
        })
    };
    after(&[line(20.0)], "Bend turned");
    // Something tall on the wall runs into the plate once the wall is up.
    after(
        &[
            round(5, [start + 18.0, 20.0], 3.0, [1.0, 65.0], "join"),
            round(6, [20.0, 20.0], 3.0, [1.0, 40.0], "join"),
        ],
        "runs into itself",
    );
}

#[test]
fn a_bend_on_the_part_that_stays_folds_back_with_it() {
    let bend = json!({
        "kind": "bend", "id": 8, "body": 1, "support": end(), "plane": null, "flip": true,
        "curves": [{ "id": "a", "segments": [{ "type": "line", "a": [70, 0], "b": [70, 40] }] }],
        "angle": 90.0, "radius": R, "kFactor": K, "line": "center",
    });
    let list = [
        plate(60.0, 40.0),
        walls(&[1], json!({})),
        unfold(20, end(), json!({})),
        bend,
        refold(21, 20),
    ];
    let body = one(&list);
    // The wall goes up, and its end out.
    let (_, high) = body.solid.body.bounds().unwrap();
    assert!(high[0] > 65.0 && high[2] < 20.0, "{high:?}");
}

#[test]
fn walls_joined_past_a_bend_do_not_fold_back() {
    let sizes =
        json!({ "offsets": [10.0, 10.0], "bendRelief": { "shape": "square", "size": 3.0 } });
    let list = [
        plate(60.0, 40.0),
        walls(&[1], sizes),
        unfold(20, end(), json!({})),
        block(5, [[50.0, 2.0], [70.0, 12.0]], [0.0, T], "join"),
        refold(21, 20),
    ];
    refused(&list, "joined past a bend");
}

#[test]
fn bent_profiles_fold_back() {
    let line = |id: &str, a: [f64; 2], b: [f64; 2]| json!({ "id": id, "segments": [{ "type": "line", "a": a, "b": b }] });
    let arc = |id: &str, center: [f64; 2], start: f64| {
        json!({ "id": id, "segments": [
            { "type": "arc", "center": center, "radius": 10.0, "start": start, "sweep": PI / 2.0 },
        ] })
    };
    let profile = |curves: Value| {
        json!({
            "kind": "contour_flange", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
            "curves": curves, "thickness": T, "radius": R, "length": 50.0,
        })
    };
    // Two bends the opposite ways, with nothing flat in between.
    let wave = profile(json!([
        line("a", [0.0, 0.0], [40.0, 0.0]),
        arc("b", [40.0, 10.0], -PI / 2.0),
        arc("c", [60.0, 10.0], PI / 2.0),
        line("d", [60.0, 20.0], [90.0, 20.0]),
    ]));
    let side = |id: &str| json!({ "feature": 1, "role": format!("side:{id}") });
    let first = one(std::slice::from_ref(&wave));
    let names = keys(&first);
    let named = |id: &str| names.iter().any(|key| key.role == format!("side:{id}"));
    assert!(named("a") && named("d"), "{names:#?}");
    let flat = there_and_back(std::slice::from_ref(&wave), side("a"), json!({}));
    assert_eq!(keys(&flat).len(), 6, "{:#?}", keys(&flat));

    let channel = profile(json!([
        line("left", [0.0, 40.0], [0.0, 0.0]),
        line("floor", [0.0, 0.0], [60.0, 0.0]),
        line("right", [60.0, 0.0], [60.0, 40.0]),
    ]));
    let flat = there_and_back(std::slice::from_ref(&channel), side("floor"), json!({}));
    assert_eq!(keys(&flat).len(), 6, "{:#?}", keys(&flat));
    there_and_back(&[channel], side("left"), json!({}));
}

#[test]
fn a_notch_across_a_bend_folds_back() {
    let length = 56.0 + allowance(90.0);
    let mut list = vec![plate(60.0, 40.0), walls(&[1], json!({}))];
    list.push(unfold(20, end(), json!({})));
    // Open at the edge of the sheet, and straight across the bend.
    list.push(block(
        5,
        [[50.0, -1.0], [length + 5.0, 12.0]],
        [-1.0, 4.0],
        "cut",
    ));
    let cut = one(&list);
    list.push(refold(21, 20));
    let folded = one(&list);
    spans(&folded, [[0.0, 60.0], [0.0, 40.0], [0.0, 25.0]]);
    let gone = (6.0 + 5.0) * 12.0 * T + PI / 4.0 * (16.0 - 4.0) * 12.0;
    close(volume(&folded), volume(&one(&list[..2])) - gone);
    // It is square, so the sheet unfolds again, and it is the same sheet.
    list.push(unfold(22, end(), json!({})));
    close(volume(&one(&list)), volume(&cut));
    list.push(refold(23, 22));
    same(&one(&list), &folded);
}
