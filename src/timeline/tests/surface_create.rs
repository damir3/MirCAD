//! Revolve as a surface, and Patch.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use serde_json::{Value, json};
use solidcore_record::Vec3;

use crate::timeline::steps::Step;
use crate::timeline::{BodyKind, EdgeKey, ModelBody, Part, open_edges};

fn step(value: Value) -> Step {
    serde_json::from_value(value).unwrap()
}

fn build(steps: &[Value]) -> Result<Part, String> {
    Part::build(steps.iter().cloned().map(step).collect())
}

fn line(id: &str, a: [f64; 2], b: [f64; 2]) -> Value {
    json!({ "id": id, "segments": [{ "type": "line", "a": a, "b": b }] })
}

pub(super) fn arc(id: &str, center: [f64; 2], radius: f64, start: f64, sweep: f64) -> Value {
    json!({ "id": id, "segments": [{ "type": "arc", "center": center, "radius": radius,
        "start": start, "sweep": sweep }] })
}

/// Turned about the sketch's Y axis, which is the model's.
fn revolution(curves: &[Value], start: f64, sweep: f64) -> Value {
    json!({ "kind": "surface_revolution", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "curves": curves, "startAngle": start, "sweepAngle": sweep,
        "axis": { "kind": "line", "a": [0.0, 0.0, 0.0], "b": [0.0, 1.0, 0.0] } })
}

/// The face and the name of each open edge, which must name only that edge.
pub(super) fn borders(body: &ModelBody) -> Vec<String> {
    let (record, _) = body.solid.body.to_record().unwrap();
    assert_eq!(BodyKind::of(&record), BodyKind::Surface);
    let keys = body.edge_keys(&record);
    let mut names: Vec<String> = open_edges(&record)
        .into_iter()
        .map(|index| {
            let key = keys[index].as_ref().expect("an open edge has no name");
            assert_eq!(body.edge_index(&record, key), Some(index), "{key:?}");
            let EdgeKey::Border { face, border } = key else {
                panic!("an open edge is named {key:?}");
            };
            format!("{} {border}", face.role)
        })
        .collect();
    names.sort();
    names
}

pub(super) fn faces(body: &ModelBody) -> Vec<String> {
    let mut names: Vec<String> = body
        .face_keys()
        .into_iter()
        .map(|key| key.expect("a face has no name").role)
        .collect();
    names.sort();
    names
}

fn area(body: &ModelBody) -> f64 {
    body.solid.body.area(1e-8).unwrap()
}

fn close(value: f64, expected: f64, within: f64) {
    assert!(
        (value - expected).abs() < within,
        "{value} is not {expected}"
    );
}

#[test]
fn curves_turn_into_walls_and_name_their_open_edges() {
    // A flat ring, a cylinder, a quarter of a torus and a cone.
    let curves = [
        line("Line-1", [4.0, 0.0], [10.0, 0.0]),
        line("Line-2", [10.0, 0.0], [10.0, 5.0]),
        arc("Arc-3", [8.0, 5.0], 2.0, 0.0, FRAC_PI_2),
        line("Line-4", [8.0, 7.0], [5.0, 11.0]),
    ];
    let expected =
        PI * (100.0 - 16.0) + TAU * 10.0 * 5.0 + TAU * (8.0 * PI + 4.0) + PI * (8.0 + 5.0) * 5.0;
    let whole = build(&[revolution(&curves, 0.0, 360.0)]).unwrap();
    close(area(&whole.bodies[0]), expected, 1e-4);
    let walls = ["side:Arc-3", "side:Line-1", "side:Line-2", "side:Line-4"];
    assert_eq!(faces(&whole.bodies[0]), walls);
    assert_eq!(
        borders(&whole.bodies[0]),
        ["side:Line-1 from", "side:Line-4 to"]
    );

    for start in [0.0, -45.0, 200.0] {
        let part = build(&[revolution(&curves, start, 90.0)]).unwrap();
        close(area(&part.bodies[0]), expected / 4.0, 1e-4);
        assert_eq!(faces(&part.bodies[0]), walls);
        let mut names: Vec<String> = walls
            .iter()
            .flat_map(|wall| ["start", "end"].map(|border| format!("{wall} {border}")))
            .collect();
        names.extend(["side:Line-1 from".into(), "side:Line-4 to".into()]);
        names.sort();
        assert_eq!(borders(&part.bodies[0]), names);
    }
}

#[test]
fn a_curve_that_ends_on_the_axis_leaves_no_edge_there() {
    let half = arc("Arc-1", [0.0, 0.0], 6.0, -FRAC_PI_2, FRAC_PI_2);
    let part = build(&[revolution(&[half], 0.0, 360.0)]).unwrap();
    close(area(&part.bodies[0]), TAU * 36.0, 1e-4);
    assert_eq!(borders(&part.bodies[0]), ["side:Arc-1 to"]);

    // On the other side of the axis the names are the same.
    let cone = line("Line-1", [0.0, 8.0], [-6.0, 0.0]);
    let part = build(&[revolution(&[cone], 0.0, 360.0)]).unwrap();
    close(area(&part.bodies[0]), PI * 60.0, 1e-4);
    assert_eq!(borders(&part.bodies[0]), ["side:Line-1 to"]);
}

#[test]
fn curves_that_cannot_turn_about_the_axis_are_refused() {
    let error = |curves: &[Value], sweep: f64| {
        build(&[revolution(curves, 0.0, sweep)])
            .err()
            .expect("should be refused")
    };
    let across = line("Line-1", [-3.0, 0.0], [4.0, 2.0]);
    assert!(error(&[across], 90.0).contains("cannot cross the curves"));
    let on = line("Line-1", [0.0, 0.0], [0.0, 5.0]);
    let off = line("Line-2", [0.0, 5.0], [4.0, 5.0]);
    assert!(error(&[on, off.clone()], 90.0).contains("lies on the axis"));
    assert!(error(&[], 90.0).contains("Choose sketch curves to revolve."));
    let apart = line("Line-3", [7.0, 5.0], [9.0, 5.0]);
    assert!(error(&[off.clone(), apart], 90.0).contains("The curves to revolve must join"));
    assert!(error(&[off], 0.0).contains("more than 0°"));
    let ball = arc("Arc-1", [0.0, 0.0], 5.0, -FRAC_PI_2, PI);
    assert!(error(&[ball], 360.0).contains("close into a solid"));
}

pub(super) fn side(name: &str, curve: &Value, plane: Value) -> Value {
    json!({ "name": name, "kind": "sketch", "support": null, "plane": plane,
        "segments": curve["segments"] })
}

fn patch(id: u32, boundary: &[Value]) -> Value {
    json!({ "kind": "patch", "id": id, "boundary": boundary })
}

/// The sides of a polygon through `points`, each a line in space.
fn polygon(points: &[[f64; 3]]) -> Vec<Value> {
    (0..points.len())
        .map(|index| {
            let [a, b] = [index, (index + 1) % points.len()].map(|i| Vec3::from(points[i]));
            let along = b - a;
            let length = (along.x * along.x + along.y * along.y + along.z * along.z).sqrt();
            let x = along * (1.0 / length);
            // Any direction square to the line.
            let y = if x.x.abs() + x.y.abs() > 1e-9 {
                Vec3::new(-x.y, x.x, 0.0) * (1.0 / x.x.hypot(x.y))
            } else {
                Vec3::X
            };
            let list = |v: Vec3| json!([v.x, v.y, v.z]);
            side(
                &format!("L{index}"),
                &line("", [0.0, 0.0], [length, 0.0]),
                json!({ "origin": list(a), "x_dir": list(x), "y_dir": list(y) }),
            )
        })
        .collect()
}

#[test]
fn a_flat_loop_makes_a_flat_patch() {
    let plane = json!({ "axis": "XY", "offset": 3.0 });
    // A rectangle with a round end, its sides neither in order nor all the same way round.
    let boundary = [
        side("top", &line("", [0.0, 6.0], [10.0, 6.0]), plane.clone()),
        side("bottom", &line("", [0.0, 0.0], [10.0, 0.0]), plane.clone()),
        side("left", &line("", [0.0, 0.0], [0.0, 6.0]), plane.clone()),
        side(
            "round",
            &arc("", [10.0, 3.0], 3.0, -FRAC_PI_2, PI),
            plane.clone(),
        ),
    ];
    let part = build(&[patch(1, &boundary)]).unwrap();
    close(area(&part.bodies[0]), 60.0 + 4.5 * PI, 1e-6);
    assert_eq!(faces(&part.bodies[0]), ["patch"]);
    assert_eq!(
        borders(&part.bodies[0]),
        ["patch bottom", "patch left", "patch round", "patch top"]
    );

    let circle = side("ring", &arc("", [0.0, 0.0], 5.0, 0.0, TAU), plane);
    let part = build(&[patch(1, &[circle])]).unwrap();
    close(area(&part.bodies[0]), 25.0 * PI, 1e-6);
    assert_eq!(borders(&part.bodies[0]), ["patch ring"]);
}

#[test]
fn a_loop_in_space_makes_a_blended_patch() {
    let saddle = [
        [0.0, 0.0, 0.0],
        [10.0, 0.0, 4.0],
        [10.0, 10.0, 0.0],
        [0.0, 10.0, 4.0],
    ];
    let part = build(&[patch(1, &polygon(&saddle))]).unwrap();
    assert_eq!(faces(&part.bodies[0]), ["patch"]);
    assert_eq!(
        borders(&part.bodies[0]),
        ["patch L0", "patch L1", "patch L2", "patch L3"]
    );
    assert!(area(&part.bodies[0]) > 100.0);

    // Five sides make a face in each corner; every side is an edge of two of them.
    let five = [
        [10.0, 0.0, 0.0],
        [3.0, 9.0, 2.0],
        [-8.0, 6.0, 0.0],
        [-8.0, -6.0, 3.0],
        [3.0, -9.0, 0.0],
    ];
    let part = build(&[patch(1, &polygon(&five))]).unwrap();
    assert_eq!(
        faces(&part.bodies[0]),
        [
            "patch:L0|L1",
            "patch:L0|L4",
            "patch:L1|L2",
            "patch:L2|L3",
            "patch:L3|L4"
        ]
    );
    assert_eq!(borders(&part.bodies[0]).len(), 10);
}

#[test]
fn a_patch_that_would_fold_is_refused() {
    let refused = |points: &[[f64; 3]]| {
        let error = build(&[patch(1, &polygon(points))]).err();
        let error = error.expect("should be refused");
        assert!(error.contains("would fold over itself"), "{error}");
    };
    // Round the inner corner of an L, and round a zigzag wall.
    refused(&[
        [0.0, 0.0, 0.0],
        [10.0, 0.0, 1.0],
        [10.0, 4.0, 0.0],
        [4.0, 4.0, 1.0],
        [4.0, 10.0, 0.0],
        [0.0, 10.0, 1.0],
    ]);
    let wall = [[0.0, 0.0], [10.0, 0.0], [10.0, 8.0], [20.0, 8.0]];
    let low = wall.iter().map(|&[x, y]| [x, y, 0.0]);
    let high = wall.iter().rev().map(|&[x, y]| [x, y, 5.0]);
    refused(&low.chain(high).collect::<Vec<_>>());
    // Six sides that only rise and fall make a sound patch.
    let six: Vec<[f64; 3]> = (0..6)
        .map(|k| (f64::from(k) * PI / 3.0, k % 2 == 0))
        .map(|(turn, up)| {
            [
                10.0 * turn.cos(),
                10.0 * turn.sin(),
                if up { 12.0 } else { 0.0 },
            ]
        })
        .collect();
    assert!(build(&[patch(1, &polygon(&six))]).is_ok());
}

/// A pipe's end cut by two planes: two half circles that lean away from each other.
fn bent_ring() -> [Value; 2] {
    let lean = 0.5_f64;
    [1.0, -1.0].map(|way| {
        side(
            if way > 0.0 { "right" } else { "left" },
            &arc("", [0.0, 0.0], 5.0, -FRAC_PI_2, PI),
            json!({ "origin": [0.0, 0.0, 0.0], "x_dir": [way * lean.cos(), 0.0, lean.sin()],
                "y_dir": [0.0, 1.0, 0.0] }),
        )
    })
}

#[test]
fn two_curves_in_space_are_enough_for_a_patch() {
    let part = build(&[patch(1, &bent_ring())]).unwrap();
    assert_eq!(BodyKind::Surface, part.bodies[0].kind);
    assert!(area(&part.bodies[0]) > 0.8 * 25.0 * PI);
    assert!(part.bodies[0].solid.mesh().is_ok());
}

#[test]
fn arcs_bound_a_patch_of_five_sides() {
    let mut boundary = polygon(&[
        [5.0, 0.0, 0.0],
        [8.0, 6.0, 3.0],
        [0.0, 9.0, 4.0],
        [-8.0, 6.0, 3.0],
        [-5.0, 0.0, 0.0],
    ]);
    boundary[4] = side(
        "arc",
        &arc("", [0.0, 0.0], 5.0, PI, PI),
        json!({ "axis": "XY", "offset": 0.0 }),
    );
    let part = build(&[patch(1, &boundary)]).unwrap();
    assert_eq!(borders(&part.bodies[0]).len(), 10);
}

#[test]
fn a_patch_closes_the_open_edges_of_a_surface() {
    let curves = [
        line("Line-1", [0.0, 0.0], [10.0, 0.0]),
        line("Line-2", [10.0, 0.0], [10.0, 8.0]),
        line("Line-3", [10.0, 8.0], [0.0, 8.0]),
        line("Line-4", [0.0, 8.0], [0.0, 0.0]),
    ];
    let edges: Vec<Value> = ["Line-1", "Line-2", "Line-3", "Line-4"]
        .iter()
        .map(|name| {
            json!({ "kind": "edge", "body": 1, "edge": {
                "face": { "feature": 1, "role": format!("side:{name}") }, "border": "end" } })
        })
        .collect();
    for depth in [5.0, 12.5] {
        let walls = json!({ "kind": "surface_extrusion", "id": 1,
            "plane": { "axis": "XY", "offset": 0.0 }, "curves": curves, "depth": depth });
        let part = build(&[walls, patch(2, &edges)]).unwrap();
        assert_eq!(part.bodies.len(), 2);
        close(area(&part.bodies[1]), 80.0, 1e-6);
        assert_eq!(
            borders(&part.bodies[1])[0],
            "patch 1:edge:border:1:side:Line-1:end"
        );
        // A patch takes no name from the surface it closes, so a sketch can stand on it.
        assert!(part.bodies[1].planar_face(0).is_some());
    }
    let walls = json!({ "kind": "surface_extrusion", "id": 1,
        "plane": { "axis": "XY", "offset": 0.0 }, "curves": curves[..2], "depth": 5.0 });
    let error = build(&[walls, patch(2, &edges)]).err().unwrap();
    assert!(
        error.contains("An edge of the surface is unavailable."),
        "{error}"
    );
}

#[test]
fn loops_that_do_not_close_are_refused() {
    let error = |boundary: &[Value]| build(&[patch(1, boundary)]).err().unwrap();
    let square = polygon(&[
        [0.0, 0.0, 0.0],
        [4.0, 0.0, 0.0],
        [4.0, 4.0, 0.0],
        [0.0, 4.0, 0.0],
    ]);
    assert!(error(&square[..3]).contains("one closed loop"));
    assert!(error(&[]).contains("make a closed loop"));
    let mut two = square.clone();
    two.extend(polygon(&[
        [9.0, 0.0, 0.0],
        [12.0, 0.0, 0.0],
        [9.0, 4.0, 0.0],
    ]));
    assert!(error(&two).contains("one closed loop"));
    let mut branched = square;
    branched.extend(polygon(&[
        [4.0, 0.0, 0.0],
        [8.0, 0.0, 0.0],
        [8.0, 4.0, 0.0],
    ]));
    assert!(error(&branched).contains("without branches"));
}
