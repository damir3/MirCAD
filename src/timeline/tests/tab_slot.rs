//! Tabs on the edges of sheets, and slots in the walls they face.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use solidcore_ops::check::CheckLevel;

use crate::timeline::steps::Step;
use crate::timeline::{ModelBody, Part};

const K: f64 = 0.44;

/// A block between two corners, as a new body or to join or to cut one.
pub(super) fn block(id: u32, [a, b]: [[f64; 3]; 2], way: &str, target: Value) -> Value {
    let points = [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];
    let sides: Vec<Value> = (0..4)
        .map(|i| json!({ "id": i.to_string(), "a": points[i], "b": points[(i + 1) % 4] }))
        .collect();
    let segs: Vec<Value> = sides
        .iter()
        .map(|side| json!({ "type": "line", "a": side["a"], "b": side["b"] }))
        .collect();
    json!({
        "kind": "extrusion", "id": id, "plane": { "axis": "XY", "offset": a[2] },
        "profile": { "outer": { "segs": segs }, "holes": [] }, "sides": sides,
        "depth": b[2] - a[2], "taperAngle": 0.0, "operation": way, "target": target,
        "reverse": way == "cut",
    })
}

pub(super) fn new(id: u32, a: [f64; 3], b: [f64; 3]) -> Value {
    block(id, [a, b], "new", Value::Null)
}

/// A plate 100 × 60 on XY.
fn plate() -> Value {
    new(1, [0.0; 3], [100.0, 60.0, 2.0])
}

/// A sheet 60 wide and 40 high that stands `gap` over the plate.
fn standing(gap: f64) -> Value {
    new(3, [20.0, 30.0, 2.0 + gap], [80.0, 32.0, 42.0 + gap])
}

pub(super) fn face(feature: u32, role: &str) -> Value {
    json!({ "feature": feature, "role": role })
}

pub(super) fn edge(body: u32, a: Value, b: Value) -> Value {
    json!({ "body": body, "edge": { "faces": [a, b] } })
}

/// The lower edge of the standing sheet, on its front.
fn lower() -> Value {
    edge(3, face(3, "side:0"), face(3, "start"))
}

fn joint(edge: Value) -> Value {
    json!({ "edge": edge })
}

pub(super) fn with(mut step: Value, more: Value) -> Value {
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn tabs(joints: &[Value], more: Value) -> Value {
    let step = json!({
        "kind": "tab_slot", "id": 20, "joints": joints, "make": "both", "count": null,
        "width": null, "offsets": [0.0, 0.0], "protrusion": 0.0, "clearance": 0.1,
    });
    with(step, more)
}

pub(super) fn flat(id: u32, body: u32, face: Value) -> Value {
    json!({ "kind": "flat_pattern", "id": id, "kFactor": K, "face": { "body": body, "face": face } })
}

/// Walls 25 high on sides 1 and 0 of the plate. That on side 1 goes over the end of the other.
fn corner(gap: f64, length: f64) -> Value {
    let none = json!({ "shape": "none", "size": 2.0 });
    let edges: Vec<Value> = [1, 0]
        .iter()
        .map(|side| edge(1, face(1, "end"), face(1, &format!("side:{side}"))))
        .collect();
    json!({
        "kind": "flange", "id": 2, "edges": edges, "length": length, "measure": "outer",
        "angle": 90.0, "radius": 2.0, "position": "inside", "offsets": [0.0, 0.0], "gap": gap,
        "corner": "overlap", "cornerRelief": none, "bendRelief": none,
    })
}

fn wall(side: usize, role: &str) -> Value {
    face(2, &format!("edge:1:end|1:side:{side}/{role}"))
}

/// The end of the wall on side 0, which faces the other one.
fn rim() -> Value {
    edge(1, wall(0, "end"), wall(0, "wall"))
}

fn steps(values: Vec<Value>) -> Vec<Step> {
    values
        .into_iter()
        .map(|step| serde_json::from_value(step).unwrap())
        .collect()
}

#[track_caller]
pub(super) fn build(values: Vec<Value>) -> Part {
    let part = Part::build(steps(values)).unwrap();
    for body in &part.bodies {
        assert!(body.solid.body.check(CheckLevel::All).unwrap().is_valid());
    }
    part
}

#[track_caller]
pub(super) fn refused(values: Vec<Value>, text: &str) {
    let error = Part::build(steps(values)).err().expect("should be refused");
    assert!(error.contains(text), "{error}");
}

pub(super) fn body(part: &Part, id: u64) -> &ModelBody {
    part.bodies.iter().find(|body| body.id == id).unwrap()
}

pub(super) fn volume(part: &Part, id: u64) -> f64 {
    body(part, id).solid.body.volume(1e-9).unwrap()
}

#[track_caller]
pub(super) fn close(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-3,
        "{actual} is not {expected}"
    );
}

fn size(part: &Part, pattern: u64) -> [f64; 2] {
    let [low, high] = part.flat_patterns[&pattern].bounds;
    [high.x - low.x, high.y - low.y]
}

pub(super) fn names(part: &Part, id: u64) -> BTreeSet<String> {
    body(part, id)
        .face_keys()
        .into_iter()
        .map(|key| key.expect("every face has a name"))
        .filter(|key| key.feature == 20)
        .map(|key| key.role)
        .collect()
}

fn shelf(more: Value) -> Vec<Value> {
    vec![plate(), standing(0.0), tabs(&[joint(lower())], more)]
}

#[test]
fn a_sheet_stands_in_a_plate() {
    let mut list = shelf(json!({}));
    list.push(flat(30, 1, face(1, "start")));
    list.push(flat(31, 3, face(3, "side:0")));
    let part = build(list);
    close(volume(&part, 1), 12_000.0 - 2.0 * 10.2 * 2.2 * 2.0);
    close(volume(&part, 3), 4_800.0 + 2.0 * 10.0 * 2.0 * 2.0);
    for (pattern, from) in [(30, 1), (31, 3)] {
        close(volume(&part, pattern), volume(&part, from));
        assert!(part.flat_patterns[&pattern].warnings.is_empty());
    }
    let [a, b] = size(&part, 30);
    close(a.max(b), 100.0);
    close(a.min(b), 60.0);
    let [a, b] = size(&part, 31);
    close(a.max(b), 60.0);
    close(a.min(b), 42.0);

    let made = &part.tab_slots[&20];
    assert!(made.warnings.is_empty(), "{:?}", made.warnings);
    let [joint] = made.joints.as_slice() else {
        panic!("one joint")
    };
    assert_eq!((joint.joint, joint.count, joint.width), (0, 2, 10.0));
    assert_eq!((joint.wall.body, joint.wall.face.role.as_str()), (1, "end"));
    assert!([20.0, 80.0].contains(&joint.start[0]) && joint.start[1..] == [30.0, 2.0]);
    close(joint.length, 2.0);
    close(joint.slot[0], 10.2);
    close(joint.slot[1], 2.2);
}

#[test]
fn the_wall_found_can_be_given() {
    let found = build(shelf(json!({}))).tab_slots[&20].joints[0]
        .wall
        .clone();
    let given = json!({ "edge": lower(), "wall": found });
    let part = build(vec![plate(), standing(0.0), tabs(&[given], json!({}))]);
    close(volume(&part, 1), 11_910.24);
    // A chosen one may be farther off than one that is looked for.
    let given = json!({ "edge": lower(), "wall": { "body": 1, "face": face(1, "end") } });
    let part = build(vec![plate(), standing(30.0), tabs(&[given], json!({}))]);
    close(volume(&part, 1), 11_910.24);
    close(volume(&part, 3), 4_800.0 + 2.0 * 10.0 * 2.0 * 32.0);
    refused(
        vec![plate(), standing(30.0), tabs(&[joint(lower())], json!({}))],
        "No wall faces this edge",
    );
}

#[test]
fn tabs_reach_through_a_gap_and_out_of_the_wall() {
    for (gap, protrusion, length) in [(0.0, 1.0, 3.0), (0.1, 0.0, 2.1), (4.0, -1.0, 5.0)] {
        let part = build(vec![
            plate(),
            standing(gap),
            tabs(&[joint(lower())], json!({ "protrusion": protrusion })),
        ]);
        close(volume(&part, 1), 11_910.24);
        close(volume(&part, 3), 4_800.0 + 2.0 * 10.0 * 2.0 * length);
        close(part.tab_slots[&20].joints[0].length, length);
    }
    refused(
        shelf(json!({ "protrusion": -2.0 })),
        "would not go into the wall",
    );
}

#[test]
fn a_thin_sheet_goes_through_a_thick_plate() {
    let part = build(vec![
        new(1, [0.0, 0.0, -4.0], [100.0, 60.0, 2.0]),
        new(3, [20.0, 30.0, 2.0], [80.0, 31.0, 42.0]),
        tabs(&[joint(lower())], json!({})),
    ]);
    // For a sheet 1 mm thick, there are four tabs 5 mm wide.
    close(volume(&part, 1), 36_000.0 - 4.0 * 5.2 * 1.2 * 6.0);
    close(volume(&part, 3), 2_400.0 + 4.0 * 5.0 * 1.0 * 6.0);
}

#[test]
fn either_side_can_be_left_out() {
    let part = build(shelf(json!({ "make": "tabs" })));
    close(volume(&part, 1), 12_000.0);
    close(volume(&part, 3), 4_880.0);
    let part = build(shelf(json!({ "make": "slots" })));
    close(volume(&part, 1), 11_910.24);
    close(volume(&part, 3), 4_800.0);
}

#[test]
fn walls_of_a_box_lock_at_the_corner() {
    for clearance in [0.1, 0.01] {
        let part = build(vec![
            plate(),
            corner(0.1, 25.0),
            tabs(
                &[joint(rim())],
                json!({ "width": 6.0, "clearance": clearance }),
            ),
            flat(30, 1, face(1, "start")),
        ]);
        // The slot is open at the side of the wall, so only one clearance is cut there.
        let slot = 2.0 * (2.0 + clearance) * (6.0 + 2.0 * clearance);
        let change = 2.0 * 2.1 * 6.0 - slot;
        close(volume(&part, 1), 18816.3663 + change);
        close(volume(&part, 30), 18759.0636 + change);
        assert!(part.flat_patterns[&30].warnings.is_empty());
    }
    let list = |gap: f64, more: Value| {
        vec![
            plate(),
            corner(gap, 25.0),
            tabs(&[joint(rim())], with(more, json!({ "width": 6.0 }))),
        ]
    };
    refused(list(0.1, json!({ "clearance": 0.0 })), "become one");
    refused(list(0.005, json!({})), "become one");
    // Slots alone do not join the walls.
    build(list(0.1, json!({ "clearance": 0.0, "make": "slots" })));
}

#[test]
fn walls_joined_by_a_tab_are_not_laid_flat_in_silence() {
    let part = Part::build(steps(vec![
        plate(),
        corner(0.1, 25.0),
        block(
            4,
            [[97.95, -1.0, 10.0], [101.0, 2.0, 16.0]],
            "cut",
            json!(1),
        ),
        block(5, [[97.0, 0.0, 10.0], [100.0, 2.0, 16.0]], "join", json!(1)),
        flat(30, 1, face(1, "start")),
    ]));
    match part {
        Ok(part) => assert!(!part.flat_patterns[&30].warnings.is_empty()),
        Err(error) => assert!(error.contains("Leave a gap"), "{error}"),
    }
}

#[test]
fn a_partition_goes_into_three_walls() {
    // A plate between a floor and two walls, each a body of its own.
    let list = |more: Value| {
        let sheet = |side: &str| joint(edge(3, face(3, "side:0"), face(3, side)));
        vec![
            plate(),
            new(4, [18.0, 0.0, 2.0], [20.0, 60.0, 42.0]),
            new(5, [80.0, 0.0, 2.0], [82.0, 60.0, 42.0]),
            standing(0.0),
            tabs(&[sheet("start"), sheet("side:1"), sheet("side:3")], more),
        ]
    };
    let part = build(list(json!({ "count": 2 })));
    close(volume(&part, 1), 11_910.24);
    for id in [4, 5] {
        close(volume(&part, id), 4_800.0 - 2.0 * 10.2 * 2.2 * 2.0);
    }
    close(volume(&part, 3), 4_800.0 + 6.0 * 40.0);
    let walls: Vec<u64> = (part.tab_slots[&20].joints.iter())
        .map(|joint| joint.wall.body)
        .collect();
    assert_eq!(walls, [1, 5, 4]);
}

#[test]
fn two_sheets_share_a_plate() {
    let second = |x: f64| new(4, [x, 40.0, 2.0], [x + 60.0, 42.0, 42.0]);
    let other = joint(edge(4, face(4, "side:0"), face(4, "start")));
    let part = build(vec![
        plate(),
        standing(0.0),
        second(30.0),
        tabs(&[joint(lower()), other], json!({})),
    ]);
    close(volume(&part, 1), 12_000.0 - 4.0 * 10.2 * 2.2 * 2.0);
    close(volume(&part, 3), 4_880.0);
    close(volume(&part, 4), 4_880.0);
}

#[test]
fn slots_that_meet_are_refused() {
    // The second sheet stands right behind the first.
    let behind = new(4, [20.0, 32.1, 2.0], [80.0, 34.1, 42.0]);
    let other = joint(edge(4, face(4, "side:0"), face(4, "start")));
    refused(
        vec![
            plate(),
            standing(0.0),
            behind,
            tabs(&[joint(lower()), other], json!({})),
        ],
        "run into each other",
    );
}

#[test]
fn it_works_anywhere_in_space() {
    let turn = json!({
        "kind": "move", "id": 10, "object": "bodies", "bodies": [1, 3], "pivot": [3.0, 7.0, 1.0],
        "translation": [11.0, -5.0, 3.0], "rotation": [20.0, 35.0, 50.0],
    });
    let part = build(vec![
        plate(),
        standing(0.0),
        turn,
        tabs(&[joint(lower())], json!({})),
    ]);
    close(volume(&part, 1), 11_910.24);
    close(volume(&part, 3), 4_880.0);
}

#[test]
fn either_edge_of_the_narrow_side_gives_the_same() {
    for side in ["side:0", "side:2"] {
        let part = build(vec![
            plate(),
            standing(0.0),
            tabs(
                &[joint(edge(3, face(3, side), face(3, "start")))],
                json!({}),
            ),
        ]);
        close(volume(&part, 1), 11_910.24);
        let (low, high) = body(&part, 3).solid.body.bounds().unwrap();
        close(low[1], 30.0);
        close(high[1], 32.0);
        close(low[2], 0.0);
    }
}

#[test]
fn faces_are_named_by_the_edge_and_their_place() {
    let part = build(shelf(json!({})));
    let of = |kind: &str, roles: &[&str]| -> BTreeSet<String> {
        (0..2)
            .flat_map(|place| {
                roles
                    .iter()
                    .map(move |role| format!("edge:3:side:0|3:start/{kind}:{place}/{role}"))
            })
            .collect()
    };
    assert_eq!(names(&part, 3), of("tab", &["start", "end", "tip"]));
    assert_eq!(
        names(&part, 1),
        of("slot", &["start", "end", "front", "back"])
    );
    // The large faces keep theirs.
    let large = |id: u64, feature: u32, role: &str| {
        (body(&part, id).face_keys().iter().flatten())
            .any(|key| key.feature == feature && key.role == role)
    };
    assert!(large(3, 3, "side:0") && large(3, 3, "side:2"));
    assert!(large(1, 1, "start") && large(1, 1, "end"));
}

#[test]
fn slots_keep_to_the_wall() {
    let with_cut = |from: [f64; 3], to: [f64; 3]| {
        let mut list = shelf(json!({}));
        list.insert(1, block(6, [from, to], "cut", json!(1)));
        list
    };
    // The slots are at 30 to 40 and 60 to 70.
    refused(
        with_cut([38.0, 28.0, -1.0], [45.0, 36.0, 3.0]),
        "Slot 1 runs",
    );
    refused(
        with_cut([25.0, 25.0, -1.0], [45.0, 36.0, 3.0]),
        "Slot 1 is not on the wall",
    );
    // A pocket makes the wall thinner, from either side.
    refused(
        with_cut([55.0, 25.0, 1.0], [75.0, 36.0, 3.0]),
        "Slot 2 runs into a hole",
    );
    refused(
        with_cut([55.0, 25.0, -1.0], [75.0, 36.0, 1.0]),
        "Slot 2 is where the wall has another thickness",
    );
    // One that is off the slots does no harm.
    let part = build(with_cut([5.0, 5.0, -1.0], [15.0, 15.0, 1.0]));
    close(volume(&part, 1), 11_910.24 - 100.0);
    // The sheet stands over the end of the plate.
    let over = new(3, [70.0, 30.0, 2.0], [130.0, 32.0, 42.0]);
    refused(
        vec![plate(), over, tabs(&[joint(lower())], json!({}))],
        "Slot 2 is not on the wall",
    );
    let over = new(3, [65.0, 30.0, 2.0], [125.0, 32.0, 42.0]);
    let one = json!({ "count": 1, "width": 20.0 });
    refused(
        vec![plate(), over, tabs(&[joint(lower())], one)],
        "runs past the end of the wall",
    );
}

#[test]
fn a_slot_may_be_open_at_a_side() {
    for (y, left) in [(0.0, 2.1), (58.0, 2.1), (-1.0, 1.1)] {
        let sheet = new(3, [20.0, y, 2.0], [80.0, y + 2.0, 42.0]);
        let part = build(vec![plate(), sheet, tabs(&[joint(lower())], json!({}))]);
        close(volume(&part, 1), 12_000.0 - 2.0 * 10.2 * left * 2.0);
        assert!(part.tab_slots[&20].warnings.is_empty());
    }
}

#[test]
fn little_room_is_warned_of() {
    let warnings = |y: f64| {
        let sheet = new(3, [20.0, y, 2.0], [80.0, y + 2.0, 42.0]);
        let part = build(vec![plate(), sheet, tabs(&[joint(lower())], json!({}))]);
        part.tab_slots[&20].warnings.clone()
    };
    assert!(warnings(5.0).is_empty());
    let found = warnings(1.0);
    assert!(
        found.len() == 1 && found[0].starts_with("Only 0.90 mm"),
        "{found:?}"
    );

    // The bend of a wall on side 1 begins 4 mm from the end of the plate.
    let near = |x: f64| {
        let bent = with(
            corner(0.1, 25.0),
            json!({ "edges": [edge(1, face(1, "end"), face(1, "side:1"))] }),
        );
        let sheet = new(3, [x, 10.0, 2.0], [x + 2.0, 50.0, 42.0]);
        let lower = edge(3, face(3, "side:1"), face(3, "start"));
        vec![plate(), bent, sheet, tabs(&[joint(lower)], json!({}))]
    };
    assert!(build(near(85.0)).tab_slots[&20].warnings.is_empty());
    let found = build(near(92.0)).tab_slots[&20].warnings.clone();
    assert!(
        found.len() == 1 && found[0].starts_with("A slot is 1.90 mm from a bend"),
        "{found:?}"
    );
    refused(near(93.95), "runs into a hole, a bend");
}

#[test]
fn walls_that_do_not_fit_say_why() {
    let given = |wall: Value, more: Value| {
        let joint = json!({ "edge": lower(), "wall": wall });
        vec![plate(), standing(0.0), tabs(&[joint], more)]
    };
    refused(
        given(json!({ "body": 1, "face": face(1, "start") }), json!({})),
        "faces away",
    );
    refused(
        given(json!({ "body": 1, "face": face(1, "side:0") }), json!({})),
        "at 0.0° to the wall. Tabs need at least 30°",
    );
    let sunk = new(3, [20.0, 30.0, 1.0], [80.0, 32.0, 42.0]);
    let wall = json!({ "body": 1, "face": face(1, "end") });
    refused(
        vec![
            plate(),
            sunk,
            tabs(&[json!({ "edge": lower(), "wall": wall })], json!({})),
        ],
        "runs into the wall already",
    );
    let turned = |rotation: [f64; 3]| {
        let turn = json!({
            "kind": "move", "id": 10, "object": "bodies", "bodies": [3], "pivot": [20.0, 30.0, 2.0],
            "translation": [0.0, 0.0, 3.0], "rotation": rotation,
        });
        let wall = json!({ "edge": lower(), "wall": { "body": 1, "face": face(1, "end") } });
        vec![plate(), standing(0.0), turn, tabs(&[wall], json!({}))]
    };
    // Turned about its nearest edge the wrong way, the other one goes into the plate.
    let mut sunk = leaning(30.0, 0.0, json!({}));
    sunk[2]["rotation"] = json!([-30.0, 0.0, 0.0]);
    refused(sunk, "runs into the wall already");
    refused(turned([65.0, 0.0, 0.0]), "at 25.0° to the wall");
    refused(turned([-65.0, 0.0, 0.0]), "at 25.0° to the wall");
    refused(turned([0.0, -2.0, 0.0]), "farther from the wall");
}

#[test]
fn bad_sizes_are_refused() {
    for (more, text) in [
        (json!({ "count": 0 }), "from 1 to 200"),
        (json!({ "count": 201 }), "from 1 to 200"),
        (json!({ "width": 0.0 }), "mm wide"),
        (json!({ "width": 70.0 }), "wider than its edge"),
        (json!({ "count": 6, "width": 10.0 }), "At most 5 do"),
        (json!({ "offsets": [30.0, 30.0] }), "no room"),
        (json!({ "offsets": [-1.0, 0.0] }), "offsets must be zero"),
        (json!({ "clearance": -1.0 }), "more than -1.00 mm"),
        // Tabs must not touch, however tight their slots are.
        (
            json!({ "count": 6, "width": 10.0, "clearance": -0.1 }),
            "At most 5 do",
        ),
    ] {
        refused(shelf(more), text);
    }
    refused(
        vec![plate(), standing(0.0), tabs(&[], json!({}))],
        "Select edges",
    );
    refused(
        vec![
            plate(),
            standing(0.0),
            tabs(&[joint(lower()), joint(lower())], json!({})),
        ],
        "only be selected once",
    );
}

#[test]
fn lost_edges_and_walls_are_told_of() {
    let gone = edge(3, face(3, "side:9"), face(3, "start"));
    let other = json!({ "edge": edge(3, face(3, "side:0"), face(3, "end")),
        "wall": { "body": 1, "face": face(1, "side:9") } });
    let list = |joints: &[Value]| steps(vec![plate(), standing(0.0), tabs(joints, json!({}))]);
    let part = Part::build(list(&[joint(gone.clone()), joint(lower()), other.clone()])).unwrap();
    assert_eq!(part.lost_edges, [(20, 2, 3)]);
    assert_eq!(part.tab_slots[&20].joints[0].joint, 1);
    close(volume(&part, 1), 11_910.24);

    let (part, failure) = Part::replay(list(&[joint(gone), other]));
    assert!(failure.is_none());
    let part = part.unwrap();
    assert_eq!(part.blocked_fillets, [20]);
    close(volume(&part, 1), 12_000.0);
}

#[test]
fn it_follows_changes_before_it() {
    // Once found, the wall is kept, and the joint moves with the walls.
    let pick = json!({ "body": 1, "face": wall(1, "wall") });
    let joint = json!({ "edge": rim(), "wall": pick });
    for (length, count) in [(25.0, 1), (64.0, 2)] {
        let part = build(vec![
            plate(),
            corner(0.1, length),
            tabs(std::slice::from_ref(&joint), json!({})),
        ]);
        let before = build(vec![plate(), corner(0.1, length)]);
        let made = &part.tab_slots[&20].joints[0];
        assert_eq!(made.count, count);
        close(made.width, 10.0);
        let change = f64::from(count) * (2.0 * 2.1 * 10.0 - 2.0 * 2.1 * 10.2);
        close(volume(&part, 1), volume(&before, 1) + change);
    }
}

#[test]
fn a_locked_box_unfolds_and_folds_back() {
    let list = vec![
        plate(),
        corner(0.1, 25.0),
        tabs(&[joint(rim())], json!({ "width": 6.0 })),
    ];
    let before = build(list.clone());
    let mut more = list;
    more.push(json!({
        "kind": "unfold", "id": 40, "face": { "body": 1, "face": face(1, "end") },
        "bends": null, "kFactor": K,
    }));
    let flat = build(more.clone());
    close(volume(&flat, 1), 18758.2236);
    more.push(json!({ "kind": "refold", "id": 41, "unfold": 40 }));
    let after = build(more);
    close(volume(&after, 1), volume(&before, 1));
    assert_eq!(names(&after, 1), names(&before, 1));
}

#[test]
fn flat_patterns_are_left_alone() {
    let mut list = shelf(json!({}));
    // The pattern lies beside the plate, where a sheet over it finds no wall.
    list[1] = new(3, [120.0, 30.0, 2.0], [180.0, 32.0, 42.0]);
    list.insert(1, flat(30, 1, face(1, "start")));
    refused(list, "No wall faces this edge");
}

#[test]
fn a_preview_has_the_bodies_and_the_walls() {
    let part = build(vec![plate(), standing(0.0)]);
    let step = serde_json::from_value(tabs(&[joint(lower())], json!({}))).unwrap();
    let shown = part.preview_sheets(&step).unwrap();
    let ids: Vec<u64> = shown.bodies.iter().map(|body| body.id).collect();
    assert_eq!(ids, [1, 3]);
    assert_eq!(shown.tab_slots[&20].joints[0].wall.body, 1);
}

/// A channel 60 wide, 40 high and 50 long on XY, whose end is one face around its bends.
fn channel() -> Value {
    let points = [[0.0, 40.0], [0.0, 0.0], [60.0, 0.0], [60.0, 40.0]];
    let curves: Vec<Value> = (0..3)
        .map(|i| {
            let line = json!({ "type": "line", "a": points[i], "b": points[i + 1] });
            json!({ "id": i.to_string(), "segments": [line] })
        })
        .collect();
    json!({
        "kind": "contour_flange", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "curves": curves, "thickness": 2.0, "radius": 2.0, "length": 50.0,
    })
}

#[test]
fn walls_that_share_an_end_face_each_get_tabs() {
    let side = new(3, [-5.0, -5.0, -2.0], [65.0, 45.0, 0.0]);
    let end = |line: usize| edge(1, face(1, &format!("side:{line}/back")), face(1, "start"));
    let joints = [0, 2].map(|line| joint(end(line)));
    let more = json!({ "count": 2, "width": 8.0 });
    let whole = build(vec![channel(), side.clone()]);
    let part = build(vec![channel(), side, tabs(&joints, more)]);
    assert_eq!(part.tab_slots[&20].joints.len(), 2);
    close(volume(&part, 1) - volume(&whole, 1), 4.0 * 8.0 * 2.0 * 2.0);
    close(volume(&whole, 3) - volume(&part, 3), 4.0 * 8.2 * 2.2 * 2.0);
}

/// How much more than a slot 10.2 × 2.2 a cutter 2 mm across takes, for each mm of depth.
fn dogbone() -> f64 {
    let (inset, half) = (0.5_f64.sqrt(), 1.1);
    // On each half of a short side, the part of the circle beyond it, and all of it on a long one.
    let over = |y: f64| 0.5 * (y * (1.0 - y * y).sqrt() + y.asin());
    let short = over(half - inset) + over(inset) - half * inset;
    let long = 2.0 * over(inset) - 2.0 * inset * inset;
    4.0 * (short + long)
}

fn relief(shape: &str, cutter: f64) -> Value {
    json!({ "slotRelief": { "shape": shape, "cutter": cutter } })
}

#[test]
fn corners_of_tabs_are_cut_or_round() {
    let quarter = 1.0 - std::f64::consts::FRAC_PI_4;
    for (shape, size, less) in [
        ("none", 1.0, 0.0),
        ("chamfer", 1.0, 0.5),
        ("fillet", 1.0, quarter),
        ("fillet", 1.5, 2.25 * quarter),
        // They go all the way to the sheet.
        ("chamfer", 2.0, 2.0),
        ("fillet", 2.0, 4.0 * quarter),
    ] {
        let corners = json!({ "shape": shape, "size": size });
        let mut list = shelf(json!({ "tabCorners": corners }));
        list.push(flat(31, 3, face(3, "side:0")));
        let part = build(list);
        let whole = 4_880.0 - 4.0 * less * 2.0;
        close(volume(&part, 3), whole);
        close(volume(&part, 31), whole);
        close(volume(&part, 1), 11_910.24);
        let roles = names(&part, 3);
        let sides = if size < 2.0 { 2 } else { 0 };
        let round = if less > 0.0 { 2 } else { 0 };
        assert_eq!(roles.len(), 2 * (1 + sides + round), "{roles:?}");
        let corner = "edge:3:side:0|3:start/tab:1/start-corner";
        assert_eq!(roles.contains(corner), less > 0.0);
    }
    // A half circle has no flat tip left.
    let round = json!({ "width": 4.0, "protrusion": 1.0, "tabCorners": { "shape": "fillet", "size": 2.0 } });
    let part = build(shelf(round));
    close(
        volume(&part, 3),
        4_800.0 + 2.0 * 2.0 * (4.0 + 2.0 * std::f64::consts::PI),
    );
}

#[test]
fn slots_have_room_for_a_cutter() {
    let ends = |cutter: f64| {
        let radius = 0.5 * cutter;
        2.0 * radius * (2.2 - cutter) + std::f64::consts::PI * radius * radius
    };
    for (shape, cutter, more, faces) in [
        ("dogbone", 2.0, dogbone(), 6),
        ("rounded", 2.0, ends(2.0), 8),
        ("rounded", 2.2, ends(2.2), 6),
        ("rounded", 1.0, ends(1.0), 8),
    ] {
        let mut list = shelf(relief(shape, cutter));
        list.push(flat(30, 1, face(1, "start")));
        let part = build(list);
        let left = 12_000.0 - 2.0 * (10.2 * 2.2 + more) * 2.0;
        close(volume(&part, 1), left);
        close(volume(&part, 30), left);
        close(volume(&part, 3), 4_880.0);
        assert!(part.flat_patterns[&30].warnings.is_empty());
        let roles = names(&part, 1);
        assert_eq!(roles.len(), 2 * faces, "{shape} {cutter}: {roles:?}");
        assert!(roles.contains("edge:3:side:0|3:start/slot:0/end-back"));
        // The slot is told of as the tab needs it.
        close(part.tab_slots[&20].joints[0].slot[0], 10.2);
    }
    // It is the same wherever the sheets are, and from the other edge of the narrow side.
    let turn = json!({
        "kind": "move", "id": 10, "object": "bodies", "bodies": [1, 3], "pivot": [3.0, 7.0, 1.0],
        "translation": [11.0, -5.0, 3.0], "rotation": [20.0, 35.0, 50.0],
    });
    let other = joint(edge(3, face(3, "side:2"), face(3, "start")));
    let part = build(vec![
        plate(),
        standing(0.0),
        turn,
        tabs(&[other], relief("dogbone", 2.0)),
    ]);
    close(
        volume(&part, 1),
        12_000.0 - 2.0 * (10.2 * 2.2 + dogbone()) * 2.0,
    );
}

#[test]
fn a_slot_with_room_for_a_cutter_may_be_open_at_a_side() {
    let list = |y: f64, more: Value| {
        let sheet = new(3, [20.0, y, 2.0], [80.0, y + 2.0, 42.0]);
        vec![plate(), sheet, tabs(&[joint(lower())], more)]
    };
    // The side of the plate goes through the middle of the slot, which is its own mirror image.
    for y in [-1.0, 59.0] {
        let part = build(list(y, relief("dogbone", 2.0)));
        let half = 10.2 * 1.1 + 0.5 * dogbone();
        close(volume(&part, 1), 12_000.0 - 2.0 * half * 2.0);
    }
    // Only the corners would go past the side.
    refused(
        list(0.3, relief("dogbone", 2.0)),
        "runs past the end of the wall",
    );
    build(list(0.3, relief("rounded", 2.0)));
    let hole = block(6, [[40.2, 28.0, -1.0], [41.0, 36.0, 3.0]], "cut", json!(1));
    let with_hole = |more: Value| {
        let mut list = shelf(more);
        list.insert(1, hole.clone());
        list
    };
    build(with_hole(json!({})));
    refused(with_hole(relief("rounded", 2.0)), "Slot 1 runs");
}

#[test]
fn corners_and_cutters_that_do_not_fit_are_refused() {
    let corners = |size: f64| json!({ "tabCorners": { "shape": "chamfer", "size": size } });
    refused(shelf(corners(2.5)), "up to 2.00 mm");
    refused(shelf(corners(0.0)), "corners of the tabs must be");
    refused(shelf(relief("dogbone", 2.3)), "2.20 mm wide");
    refused(shelf(relief("rounded", 2.3)), "2.20 mm wide");
    refused(shelf(relief("dogbone", 0.0)), "cutter must be");
    // What is not made does not count.
    build(shelf(with(corners(2.5), json!({ "make": "slots" }))));
    build(shelf(with(
        relief("dogbone", 2.3),
        json!({ "make": "tabs" }),
    )));
}

/// Two sheets of a box, 60 long, of which the standing one is flush with the end of the plate.
fn box_corner(length: f64) -> Vec<Value> {
    vec![
        new(1, [0.0; 3], [length, 60.0, 2.0]),
        new(3, [0.0, 0.0, 2.0], [60.0, 2.0, 42.0]),
    ]
}

fn fingers(ends: &str, count: Value) -> Value {
    json!({ "layout": "fingers", "ends": ends, "count": count })
}

#[test]
fn fingers_join_two_sheets_over_all_of_the_edge() {
    let joined = |length: f64, more: Value| {
        let mut all = box_corner(length);
        all.push(tabs(&[joint(lower())], more));
        build(all)
    };
    // Five parts of 12: a gap, a finger, a gap and so on. The notches are open at the side, where
    // no clearance is cut.
    let part = joined(60.0, fingers("gaps", json!(2)));
    let made = &part.tab_slots[&20];
    assert_eq!((made.joints[0].count, made.joints[0].width), (2, 12.0));
    close(volume(&part, 3), 60.0 * 40.0 * 2.0 + 2.0 * 12.0 * 4.0);
    close(volume(&part, 1), 7200.0 - 2.0 * 12.2 * 2.1 * 2.0);
    assert!(made.warnings.is_empty(), "{:?}", made.warnings);

    // With fingers at the ends, the outer notches are open there too.
    let part = joined(60.0, fingers("fingers", json!(3)));
    close(volume(&part, 3), 4800.0 + 3.0 * 12.0 * 4.0);
    close(volume(&part, 1), 7200.0 - (12.2 + 2.0 * 12.1) * 2.1 * 2.0);
    let names = names(&part, 1);
    assert!(names.iter().any(|name| name.ends_with("slot:0/end")));
    assert!(!names.iter().any(|name| name.ends_with("slot:0/start")));

    // Where the wall goes on past the edge, they are not.
    let part = joined(80.0, fingers("fingers", json!(3)));
    close(volume(&part, 1), 9600.0 - (2.0 * 12.2 + 12.1) * 2.1 * 2.0);
}

#[test]
fn slots_can_be_tighter_than_the_tabs() {
    let part = build(shelf(
        json!({ "count": 2, "width": 10.0, "clearance": -0.1 }),
    ));
    let made = &part.tab_slots[&20];
    let [length, width] = made.joints[0].slot;
    close(length, 9.8);
    close(width, 1.8);
    close(volume(&part, 1), 12_000.0 - 2.0 * 9.8 * 1.8 * 2.0);
    close(volume(&part, 3), 4800.0 + 2.0 * 10.0 * 2.0 * 2.0);

    // A sheet that leans.
    let slot = |clearance: f64| {
        let part = build(leaning(45.0, 0.0, json!({ "clearance": clearance })));
        part.tab_slots[&20].joints[0].slot
    };
    for (tight, exact) in slot(-0.1).into_iter().zip(slot(0.0)) {
        close(tight, exact - 0.2);
    }

    // One sheet would become one with itself.
    let mut all = vec![plate(), corner(0.1, 25.0)];
    all.push(tabs(&[joint(rim())], json!({ "clearance": -0.1 })));
    refused(all, "become one");
}

#[test]
fn tight_slots_stay_open_where_the_wall_ends() {
    let taken = |length: f64, more: Value| {
        let mut all = box_corner(length);
        all.push(tabs(
            &[joint(lower())],
            with(more, json!({ "clearance": -0.1 })),
        ));
        let part = build(all);
        let warnings = &part.tab_slots[&20].warnings;
        assert!(warnings.is_empty(), "{warnings:?}");
        (length * 120.0 - volume(&part, 1)) / (1.9 * 2.0)
    };
    // The notches of a box joint get no thin strip at the side, and none at the ends.
    close(taken(60.0, fingers("gaps", json!(2))), 2.0 * 11.8);
    close(taken(60.0, fingers("fingers", json!(3))), 11.8 + 2.0 * 11.9);
    // Where the wall goes on, the last one is tight at both ends.
    close(taken(80.0, fingers("fingers", json!(3))), 2.0 * 11.8 + 11.9);
}

#[test]
fn fingers_have_room_for_a_cutter_at_the_ends() {
    for (ends, shape, clearance) in [
        ("fingers", "dogbone", 0.1),
        ("fingers", "dogbone", 0.0),
        ("fingers", "dogbone", -0.1),
        ("fingers", "rounded", 0.1),
        ("fingers", "rounded", -0.1),
        ("gaps", "dogbone", 0.1),
    ] {
        let mut all = box_corner(60.0);
        let more = with(
            fingers(ends, Value::Null),
            json!({ "clearance": clearance, "slotRelief": { "shape": shape, "cutter": 1.5 } }),
        );
        all.push(tabs(&[joint(lower())], more));
        let part = build(all);
        assert!(volume(&part, 1) < 7200.0);
    }
}

#[test]
fn fingers_lock_the_corner_of_one_sheet() {
    let part = build(vec![
        plate(),
        corner(0.1, 25.0),
        tabs(&[joint(rim())], fingers("gaps", Value::Null)),
        flat(21, 1, face(1, "start")),
    ]);
    let made = &part.tab_slots[&20];
    assert!(made.joints[0].count >= 1);
    assert!(part.flat_patterns.len() == 1);

    // The wall that goes over the corner has no bend below it there, so that a finger may be at the
    // very end.
    let part = build(vec![
        plate(),
        corner(0.1, 25.0),
        tabs(&[joint(rim())], fingers("fingers", Value::Null)),
        flat(21, 1, face(1, "start")),
    ]);
    assert_eq!(part.tab_slots[&20].joints[0].count, 2);
    assert!(part.flat_patterns.len() == 1);
}

#[test]
fn fingers_stay_out_of_bends() {
    // A partition between the bend of a wall and its top.
    let partition = |ends: &str| {
        let none = json!({ "shape": "none", "size": 2.0 });
        vec![
            plate(),
            json!({
                "kind": "flange", "id": 2, "edges": [edge(1, face(1, "end"), face(1, "side:1"))],
                "length": 25.0, "measure": "outer", "angle": 90.0, "radius": 2.0,
                "position": "inside", "offsets": [0.0, 0.0], "gap": 0.1, "corner": "overlap",
                "cornerRelief": none, "bendRelief": none,
            }),
            new(3, [50.0, 30.0, 4.0], [98.0, 32.0, 25.0]),
            tabs(
                &[joint(edge(3, face(3, "side:0"), face(3, "side:1")))],
                fingers(ends, Value::Null),
            ),
        ]
    };
    refused(partition("fingers"), "bend");
    let part = build(partition("gaps"));
    assert_eq!(part.tab_slots[&20].joints[0].count, 1);
}

#[test]
fn fingers_that_do_not_fit_are_refused() {
    let mut all = box_corner(60.0);
    all.push(tabs(&[joint(lower())], fingers("gaps", json!(200))));
    refused(all, "At most 148 do");
    // Tabs may still not go past the end of the wall.
    let mut all = box_corner(60.0);
    all.push(tabs(
        &[joint(lower())],
        json!({ "count": 1, "width": 60.0 }),
    ));
    refused(all, "past the end of the wall");
}

#[test]
fn thin_strips_between_slots_are_warned_of() {
    let mut all = box_corner(60.0);
    all.push(tabs(&[joint(lower())], fingers("gaps", json!(19))));
    let part = build(all);
    let warnings = &part.tab_slots[&20].warnings;
    assert!(warnings[0].contains("Only 1.34 mm"), "{warnings:?}");
}

/// The sheet over the plate, leaning so many degrees from upright, with its nearest edge `gap` off.
fn leaning(degrees: f64, gap: f64, more: Value) -> Vec<Value> {
    // It turns about the lower edge that stays the nearest.
    let pivot = [20.0, if degrees > 0.0 { 30.0 } else { 32.0 }, 2.0];
    let lean = json!({
        "kind": "move", "id": 10, "object": "bodies", "bodies": [3], "pivot": pivot,
        "translation": [0.0, 0.0, gap], "rotation": [degrees, 0.0, 0.0],
    });
    vec![plate(), standing(0.0), lean, tabs(&[joint(lower())], more)]
}

/// How much of one body is in another.
fn shared(part: &Part, a: u64, b: u64) -> f64 {
    let [a, b] = [a, b].map(|id| body(part, id).solid.body.copy().unwrap());
    let both = solidcore_ops::boolean::boolean(a, b, solidcore_ops::BooleanOp::Intersect);
    both.unwrap()
        .map_or(0.0, |piece| piece.volume(1e-9).unwrap())
}

#[test]
fn slots_for_leaning_sheets_are_wider() {
    for degrees in [30.0_f64, -30.0, 45.0, -45.0, 60.0, -60.0, 5.0] {
        let (sin, cos) = degrees.abs().to_radians().sin_cos();
        // Far enough out, all of the tab goes through both sides of the wall.
        for (gap, protrusion) in [(0.0, 2.0), (1.5, 3.0)] {
            let mut all = leaning(degrees, gap, json!({ "protrusion": protrusion }));
            all.push(flat(30, 1, face(1, "start")));
            all.push(flat(31, 3, face(3, "side:0")));
            let part = build(all);
            let made = part.tab_slots[&20].joints[0].clone();
            close(made.angle, 90.0 - degrees.abs());
            close(made.gap, gap);
            close(made.length, (gap + 2.0 + protrusion) / cos);
            let width = 2.0 / cos + 2.0 * sin / cos + 0.2;
            close(made.slot[1], width);
            close(volume(&part, 1), 12_000.0 - 2.0 * 10.2 * width * 2.0);
            close(volume(&part, 3), 4_800.0 + 2.0 * 10.0 * 2.0 * made.length);
            // The tabs are clear of the wall, and come out of it as far as they should.
            assert!(shared(&part, 1, 3) < 1e-6);
            let (low, _) = body(&part, 3).solid.body.bounds().unwrap();
            close(low[2], -protrusion);
            for (pattern, from) in [(30, 1), (31, 3)] {
                close(volume(&part, pattern), volume(&part, from));
            }
        }
    }
}

#[test]
fn a_leaning_tab_may_end_within_the_wall() {
    for degrees in [30.0_f64, -30.0] {
        let (sin, cos) = degrees.abs().to_radians().sin_cos();
        // One edge of the tip is flush with the far side, and the other one has not come so far.
        let part = build(leaning(degrees, 0.0, json!({})));
        let width = 2.0 * cos + 2.0 * sin / cos + 0.2;
        close(part.tab_slots[&20].joints[0].slot[1], width);
        close(volume(&part, 1), 12_000.0 - 2.0 * 10.2 * width * 2.0);
        assert!(shared(&part, 1, 3) < 1e-6);
        let (low, _) = body(&part, 3).solid.body.bounds().unwrap();
        close(low[2], 0.0);
    }
}

#[test]
fn either_edge_of_a_leaning_sheet_gives_the_same() {
    for degrees in [25.0, -25.0] {
        let of = |side: &str| {
            let mut all = leaning(degrees, 0.5, json!({ "protrusion": 1.0 }));
            let edge = edge(3, face(3, side), face(3, "start"));
            *all.last_mut().unwrap() = tabs(&[joint(edge)], json!({ "protrusion": 1.0 }));
            let part = build(all);
            let made = part.tab_slots[&20].joints[0].clone();
            let (low, high) = body(&part, 3).solid.body.bounds().unwrap();
            [
                made.length,
                made.slot[1],
                made.gap,
                volume(&part, 1),
                low[1],
                high[1],
                low[2],
            ]
        };
        for (a, b) in of("side:0").into_iter().zip(of("side:2")) {
            close(a, b);
        }
    }
}

#[test]
fn leaning_sheets_take_the_other_choices() {
    let round = |shape: &str| {
        json!({
            "protrusion": 2.0, "tabCorners": { "shape": "chamfer", "size": 1.0 },
            "slotRelief": relief(shape, 2.0)["slotRelief"],
        })
    };
    for more in [
        round("dogbone"),
        round("rounded"),
        fingers("gaps", json!(3)),
        fingers("fingers", json!(3)),
        json!({ "make": "slots" }),
        json!({ "make": "tabs" }),
    ] {
        let part = build(leaning(-35.0, 0.0, more.clone()));
        let made = &part.tab_slots[&20];
        close(made.joints[0].angle, 55.0);
        let touching = shared(&part, 1, 3);
        // Without slots, the tabs run into the wall.
        assert_eq!(touching > 1.0, more["make"] == "tabs", "{more}");
    }
    // What is left of the wall is beside the slot, which goes farther to the side than the sheet.
    let near = json!({
        "kind": "move", "id": 11, "object": "bodies", "bodies": [3], "pivot": [0.0, 0.0, 0.0],
        "translation": [0.0, -26.0, 0.0], "rotation": [0.0, 0.0, 0.0],
    });
    let mut all = leaning(-45.0, 0.0, json!({ "protrusion": 2.0 }));
    all.insert(3, near);
    let part = build(all);
    let warnings = &part.tab_slots[&20].warnings;
    assert!(warnings[0].contains("Only 1.07 mm"), "{warnings:?}");
}

#[test]
fn a_level_shelf_goes_into_a_slanted_wall() {
    let none = json!({ "shape": "none", "size": 2.0 });
    let flange = json!({
        "kind": "flange", "id": 2, "edges": [edge(1, face(1, "end"), face(1, "side:2"))],
        "length": 40.0, "measure": "outer", "angle": 60.0, "radius": 2.0, "position": "inside",
        "offsets": [0.0, 0.0], "gap": 0.1, "corner": "overlap", "cornerRelief": none,
        "bendRelief": none,
    });
    let shelf = new(3, [20.0, 10.0, 20.0], [80.0, 66.0, 22.0]);
    let list = vec![
        plate(),
        flange,
        shelf,
        tabs(
            &[joint(edge(3, face(3, "side:2"), face(3, "start")))],
            json!({ "protrusion": 2.0 }),
        ),
        flat(30, 1, face(1, "start")),
    ];
    let part = build(list.clone());
    let made = &part.tab_slots[&20].joints[0];
    assert_eq!(made.wall.body, 1);
    close(made.angle, 60.0);
    let plain = build(list[..3].to_vec());
    let cut = volume(&plain, 1) - volume(&part, 1);
    close(cut, 2.0 * made.slot[0] * made.slot[1] * 2.0);
    assert!(shared(&part, 1, 3) < 1e-6);
    assert!(part.flat_patterns[&30].warnings.is_empty());
}
