//! Sheets that cross and go into slots of each other.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::tab_slot::{body, build, close, edge, face, flat, names, new, refused, volume, with};
use crate::timeline::steps::Step;

/// Along X, 100 × 40 × 2, and along Y.
fn sheets() -> Vec<Value> {
    vec![along_x(1, 40.0), along_y(2, 20.0)]
}

fn along_x(id: u32, y: f64) -> Value {
    new(id, [0.0, y - 1.0, 0.0], [100.0, y + 1.0, 40.0])
}

fn along_y(id: u32, x: f64) -> Value {
    new(id, [x - 1.0, 0.0, 0.0], [x + 1.0, 100.0, 40.0])
}

fn slots(bodies: &[u32], more: Value) -> Value {
    let step = json!({ "kind": "cross_slot", "id": 20, "bodies": bodies, "clearance": 0.1 });
    with(step, more)
}

fn crossed(mut all: Vec<Value>, more: Value) -> Vec<Value> {
    let ids: Vec<u32> = (all.iter())
        .map(|step| step["id"].as_u64().unwrap() as u32)
        .collect();
    all.push(slots(&ids, more));
    all
}

/// The lowest and the highest point of a face of a slot.
fn heights(part: &crate::timeline::Part, id: u64, role: &str) -> [f64; 2] {
    let body = body(part, id);
    let index = (body.face_keys().iter())
        .position(|key| key.as_ref().is_some_and(|key| key.role == role))
        .unwrap_or_else(|| panic!("no {role}"));
    let (record, _) = body.solid.body.to_record().unwrap();
    let points: BTreeSet<i64> = (record.edges.iter())
        .filter(|edge| edge.uses.iter().any(|used| used.face as usize == index))
        .flat_map(|edge| edge.vertices)
        .map(|vertex| (record.vertices[vertex as usize].point[2] * 1e4).round() as i64)
        .collect();
    [points.first(), points.last()].map(|z| *z.unwrap() as f64 / 1e4)
}

#[test]
fn two_sheets_go_half_way_into_each_other() {
    let part = build(crossed(sheets(), json!({})));
    // Each slot is 2.2 wide and a little deeper than half, for the clearance between their ends.
    let left = 8000.0 - 2.2 * 20.05 * 2.0;
    close(volume(&part, 1), left);
    close(volume(&part, 2), left);
    let made = &part.cross_slots[&20];
    assert!(made.warnings.is_empty());
    let [crossing] = made.crossings.as_slice() else {
        panic!("one crossing");
    };
    assert_eq!(crossing.bodies, [1, 2]);
    assert_eq!(crossing.line, [0.0, 0.0, 1.0]);
    for (found, expected) in crossing.middle.iter().zip([20.0, 40.0, 20.0]) {
        close(*found, expected);
    }
    for [width, depth] in crossing.slots {
        close(width, 2.2);
        close(depth, 20.05);
    }
    // The first is cut from above.
    assert_eq!(heights(&part, 1, "cross:2:0/start"), [19.95, 19.95]);
    assert_eq!(heights(&part, 1, "cross:2:0/front"), [19.95, 40.0]);
    assert_eq!(heights(&part, 2, "cross:1:0/start"), [20.05, 20.05]);
    assert_eq!(heights(&part, 2, "cross:1:0/back"), [0.0, 20.05]);

    let flipped = build(crossed(sheets(), json!({ "flip": true })));
    assert_eq!(heights(&flipped, 1, "cross:2:0/front"), [0.0, 20.05]);
    assert_eq!(heights(&flipped, 2, "cross:1:0/front"), [19.95, 40.0]);
    assert_eq!(flipped.cross_slots[&20].crossings[0].bodies, [2, 1]);
}

#[test]
fn a_grid_goes_together_in_any_order() {
    let grid = |order: [usize; 5]| {
        let all = [
            along_x(1, 20.0),
            along_x(2, 50.0),
            along_x(3, 80.0),
            along_y(4, 30.0),
            along_y(5, 70.0),
        ];
        crossed(order.map(|index| all[index].clone()).to_vec(), json!({}))
    };
    for order in [[0, 1, 2, 3, 4], [0, 3, 1, 4, 2]] {
        let part = build(grid(order));
        assert_eq!(part.cross_slots[&20].crossings.len(), 6);
        for id in 1..=3 {
            close(volume(&part, id), 8000.0 - 2.0 * 2.2 * 20.05 * 2.0);
            assert_eq!(heights(&part, id, "cross:4:0/front")[1], 40.0);
        }
        for id in 4..=5 {
            close(volume(&part, id), 8000.0 - 3.0 * 2.2 * 20.05 * 2.0);
            assert_eq!(heights(&part, id, "cross:2:0/front")[0], 0.0);
        }
    }
}

#[test]
fn slots_go_to_the_edge_of_a_taller_sheet() {
    // They share 10 to 40, so that the slots meet at 25.
    let part = build(crossed(
        vec![
            along_x(1, 40.0),
            new(2, [18.0, 0.0, 10.0], [22.0, 100.0, 70.0]),
        ],
        json!({ "clearance": 0.0 }),
    ));
    let [crossing] = part.cross_slots[&20].crossings.as_slice() else {
        panic!("one crossing");
    };
    assert_eq!(crossing.slots, [[4.0, 15.0], [2.0, 15.0]]);
    close(volume(&part, 1), 8000.0 - 4.0 * 15.0 * 2.0);
    close(volume(&part, 2), 24000.0 - 2.0 * 15.0 * 4.0);

    let flipped = build(crossed(
        vec![
            along_x(1, 40.0),
            new(2, [18.0, 0.0, 10.0], [22.0, 100.0, 70.0]),
        ],
        json!({ "clearance": 0.0, "flip": true }),
    ));
    assert_eq!(
        flipped.cross_slots[&20].crossings[0].slots,
        [[2.0, 45.0], [4.0, 25.0]]
    );
}

#[test]
fn a_cutter_has_room_at_the_ends_of_the_slots() {
    let left = |shape: &str| {
        let more = json!({ "slotRelief": { "shape": shape, "cutter": 2.0 } });
        let part = build(crossed(sheets(), more));
        close(part.cross_slots[&20].crossings[0].slots[0][1], 20.05);
        volume(&part, 1)
    };
    let sharp = 8000.0 - 2.2 * 20.05 * 2.0;
    let round = std::f64::consts::PI / 2.0 + 0.2;
    close(left("rounded"), sharp - 2.0 * round);
    assert!(left("dogbone") < sharp - 1.0);
    let more = json!({ "slotRelief": { "shape": "dogbone", "cutter": 3.0 } });
    refused(crossed(sheets(), more), "2.20 mm wide");
}

#[test]
fn slots_follow_sheets_turned_in_space() {
    let turned = json!({
        "kind": "move", "id": 10, "object": "bodies", "bodies": [1, 2], "translation": [5.0, -3.0, 8.0],
        "rotation": [25.0, 40.0, 10.0], "pivot": [0.0, 0.0, 0.0],
    });
    let mut all = sheets();
    all.push(turned);
    all.push(slots(&[1, 2], json!({})));
    let part = build(all);
    close(volume(&part, 1), 8000.0 - 2.2 * 20.05 * 2.0);
    close(volume(&part, 2), 8000.0 - 2.2 * 20.05 * 2.0);
}

/// A plate 100 × 60 with walls 30 high along its long sides, and a partition across both.
fn channel(partition: [f64; 2]) -> Vec<Value> {
    let none = json!({ "shape": "none", "size": 2.0 });
    let [low, high] = partition;
    let edges = [0, 2].map(|side| edge(1, face(1, "end"), face(1, &format!("side:{side}"))));
    vec![
        new(1, [0.0; 3], [100.0, 60.0, 2.0]),
        json!({
            "kind": "flange", "id": 2,
            "edges": edges,
            "length": 30.0, "measure": "outer", "angle": 90.0, "radius": 2.0,
            "position": "inside", "offsets": [0.0, 0.0], "gap": 0.1, "corner": "overlap",
            "cornerRelief": none, "bendRelief": none,
        }),
        new(3, [49.0, -10.0, low], [51.0, 70.0, high]),
    ]
}

#[test]
fn a_partition_goes_into_both_walls_of_a_channel() {
    let mut all = channel([10.0, 40.0]);
    all.push(slots(&[1, 3], json!({})));
    all.push(flat(21, 1, face(1, "start")));
    let part = build(all);
    let made = &part.cross_slots[&20];
    assert_eq!(made.crossings.len(), 2);
    for crossing in &made.crossings {
        assert_eq!(crossing.bodies, [1, 3]);
        close(crossing.middle[2], 20.0);
    }
    assert!(names(&part, 1).contains("cross:3:1/start"));
    assert_eq!(part.flat_patterns.len(), 1);

    // From below, the wall would be cut through its bend.
    let mut all = channel([10.0, 40.0]);
    all.push(slots(&[1, 3], json!({ "flip": true })));
    refused(all, "Flip the slots");
}

#[test]
fn what_is_close_to_a_slot_is_warned_of() {
    let part = build(crossed(vec![along_x(1, 40.0), along_y(2, 2.0)], json!({})));
    let warnings = &part.cross_slots[&20].warnings;
    assert!(
        warnings[0].contains("Only 0.90 mm of the sheet"),
        "{warnings:?}"
    );
    // At the corner of a box, the slots are open at the side.
    let part = build(crossed(vec![along_x(1, 1.0), along_y(2, 1.0)], json!({})));
    assert!(part.cross_slots[&20].warnings.is_empty());
    close(volume(&part, 1), 8000.0 - 2.1 * 20.05 * 2.0);
}

#[test]
fn sheets_that_do_not_fit_say_why() {
    let pair = |second: Value| crossed(vec![along_x(1, 40.0), second], json!({}));
    refused(pair(along_x(2, 80.0)), "Body #1 crosses none");
    // It only touches the other, or ends within it.
    refused(
        pair(new(2, [20.0, 41.0, 0.0], [22.0, 100.0, 40.0])),
        "crosses none",
    );
    refused(
        pair(new(2, [20.0, 40.0, 0.0], [22.0, 100.0, 40.0])),
        "ends inside the other",
    );
    refused(slanted(65.0, json!({})), "cross at 25.0°");
    // Three ways at once.
    let level = new(3, [0.0, 0.0, 19.0], [100.0, 100.0, 21.0]);
    let mut all = sheets();
    all.push(level);
    refused(crossed(all, json!({})), "cannot all go together");

    refused(
        vec![along_x(1, 40.0), slots(&[1], json!({}))],
        "two or more sheets",
    );
    let mut all = sheets();
    all.push(slots(&[1, 2, 1], json!({})));
    refused(all, "once");
    refused(
        crossed(sheets(), json!({ "clearance": -1.0 })),
        "more than -1.00 mm",
    );
}

#[test]
fn slots_can_hold_the_sheets_tight() {
    // They are narrower, and as deep as half of the sheets, which come out flush.
    let part = build(crossed(sheets(), json!({ "clearance": -0.1 })));
    close(volume(&part, 1), 8000.0 - 1.8 * 20.0 * 2.0);
    close(volume(&part, 2), 8000.0 - 1.8 * 20.0 * 2.0);
    for [width, depth] in part.cross_slots[&20].crossings[0].slots {
        close(width, 1.8);
        close(depth, 20.0);
    }

    // At the end of a sheet the slot is open at the side, and leaves no thin strip there.
    let part = build(crossed(
        vec![along_x(1, 40.0), along_y(2, 99.0)],
        json!({ "clearance": -0.1 }),
    ));
    close(volume(&part, 1), 8000.0 - 1.9 * 20.0 * 2.0);
    close(volume(&part, 2), 8000.0 - 1.8 * 20.0 * 2.0);

    // Sheets that cross at an angle.
    let (sin, cos) = 30.0_f64.to_radians().sin_cos();
    let part = build(slanted(30.0, json!({ "clearance": -0.1 })));
    close(
        part.cross_slots[&20].crossings[0].slots[0][0],
        (2.0 + 2.0 * sin) / cos - 0.2,
    );
}

#[test]
fn a_hole_in_the_way_of_a_slot_does_not_matter() {
    let hole = |z: [f64; 2]| {
        super::tab_slot::block(5, [[19.5, 30.0, z[0]], [20.5, 50.0, z[1]]], "cut", json!(1))
    };
    let mut all = sheets();
    all.push(hole([30.0, 34.0]));
    all.push(slots(&[1, 2], json!({})));
    let part = build(all);
    close(volume(&part, 1), 8000.0 - 2.2 * 20.05 * 2.0);
}

#[test]
fn a_preview_has_the_sheets_and_the_sizes() {
    let part = build(sheets());
    let step: Step = serde_json::from_value(slots(&[1, 2], json!({}))).unwrap();
    let preview = part.preview_sheets(&step).unwrap();
    let ids: Vec<u64> = preview.bodies.iter().map(|body| body.id).collect();
    assert_eq!(ids, [1, 2]);
    assert_eq!(preview.cross_slots[&20].crossings.len(), 1);
}

/// The second of the two sheets turned so many degrees from square.
fn slanted(degrees: f64, more: Value) -> Vec<Value> {
    let turned = json!({
        "kind": "move", "id": 10, "object": "bodies", "bodies": [2], "translation": [0.0, 0.0, 0.0],
        "rotation": [0.0, 0.0, degrees], "pivot": [50.0, 40.0, 0.0],
    });
    vec![
        along_x(1, 40.0),
        along_y(2, 50.0),
        turned,
        slots(&[1, 2], more),
    ]
}

#[test]
fn sheets_that_cross_at_an_angle_get_wider_slots() {
    for degrees in [30.0_f64, -30.0, 60.0, 3.0] {
        let (sin, cos) = degrees.abs().to_radians().sin_cos();
        let width = (2.0 + 2.0 * sin) / cos + 0.2;
        for flip in [false, true] {
            let part = build(slanted(degrees, json!({ "flip": flip })));
            let [crossing] = part.cross_slots[&20].crossings.as_slice() else {
                panic!("one crossing");
            };
            close(crossing.angle, 90.0 - degrees.abs());
            for (found, expected) in crossing.middle.iter().zip([50.0, 40.0, 20.0]) {
                close(*found, expected);
            }
            for (id, [wide, deep]) in [1, 2].into_iter().zip(crossing.slots) {
                close(wide, width);
                close(deep, 20.05);
                close(volume(&part, id), 8000.0 - width * 20.05 * 2.0);
            }
        }
    }
    // Sheets of two thicknesses, one of which ends within the other.
    let short = |end: f64| {
        let mut all = slanted(30.0, json!({ "clearance": 0.0 }));
        all[1] = new(2, [48.5, 40.0 - end, 0.0], [51.5, 100.0, 40.0]);
        all
    };
    let part = build(short(30.0));
    let [crossing] = part.cross_slots[&20].crossings.as_slice() else {
        panic!("one crossing");
    };
    let cos = 30.0_f64.to_radians().cos();
    close(crossing.slots[0][0], (3.0 + 2.0 * 0.5) / cos);
    close(crossing.slots[1][0], (2.0 + 3.0 * 0.5) / cos);
    refused(short(1.0), "ends inside the other");
}
