//! Boundary Fill.

use std::f64::consts::{PI, TAU};

use serde_json::{Value, json};

use super::sheets::{
    build, close, error, faces, ids, key, lid, normal, rectangle, solid_box, volume, walls,
};
use crate::timeline::steps::{CellPick, Step};
use crate::timeline::{BodyKind, Part};

fn body(id: u64) -> Value {
    json!({ "kind": "body", "body": id })
}

/// A plane across `axis` at `at`.
fn plane(axis: usize, at: f64) -> Value {
    let unit = |axis: usize| {
        let mut unit = [0.0; 3];
        unit[axis % 3] = 1.0;
        unit
    };
    let origin = unit(axis).map(|v| v * at);
    json!({ "kind": "frame", "plane": { "origin": origin,
        "x_dir": unit(axis + 1), "y_dir": unit(axis + 2) } })
}

fn fill(id: u32, tools: &[Value], cells: &[CellPick]) -> Value {
    json!({ "kind": "boundary_fill", "id": id, "tools": tools, "cells": cells,
        "operation": "new" })
}

fn with(steps: &[Value], step: Value) -> Vec<Value> {
    steps.iter().cloned().chain([step]).collect()
}

/// The cells a step cuts, as the panel lists them, the smallest first: the pick of each, its
/// volume and which pick of the step fills it.
fn cells(steps: &[Value], step: &Value) -> Vec<(CellPick, f64, Option<u64>)> {
    let part = if steps.is_empty() {
        Part::default()
    } else {
        build(steps).unwrap()
    };
    let step: Step = serde_json::from_value(step.clone()).unwrap();
    let preview = part.preview_sheets(&step).unwrap();
    let info = serde_json::to_value(&preview.fill_cells).unwrap();
    let info = info.as_array().unwrap();
    assert_eq!(info.len(), preview.bodies.len());
    let mut cells: Vec<_> = info
        .iter()
        .zip(&preview.bodies)
        .map(|(info, body)| {
            let pick = serde_json::from_value(info["pick"].clone()).unwrap();
            (pick, volume(body), info["chosen"].as_u64())
        })
        .collect();
    cells.sort_by(|a, b| a.1.total_cmp(&b.1));
    cells
}

fn volumes(cells: &[(CellPick, f64, Option<u64>)]) -> Vec<f64> {
    cells.iter().map(|cell| cell.1.round()).collect()
}

/// A floor, a lid and four walls of a box of 10, no two of them joined.
fn loose() -> Vec<Value> {
    let sides = rectangle(0.0, 10.0, 10.0);
    let mut steps = vec![lid(1, &sides, 0.0), lid(2, &sides, 10.0)];
    for (index, side) in sides.into_iter().enumerate() {
        steps.push(walls(3 + index as u32, &[side], 10.0));
    }
    steps
}

#[test]
fn loose_surfaces_that_meet_are_filled() {
    let tools: Vec<Value> = (1..=6).map(body).collect();
    let found = cells(&loose(), &fill(7, &tools, &[]));
    assert_eq!(volumes(&found), [1000.0]);
    let filled = fill(7, &tools, &[found[0].0.clone()]);
    let part = build(&with(&loose(), filled.clone())).unwrap();
    assert_eq!(part.bodies.len(), 7);
    let solid = &part.bodies[6];
    close(volume(solid), 1000.0);
    assert_eq!(
        faces(solid),
        [
            "7:fill:0:1:patch",
            "7:fill:0:2:patch",
            "7:fill:0:3:side:L0",
            "7:fill:0:4:side:L1",
            "7:fill:0:5:side:L2",
            "7:fill:0:6:side:L3"
        ]
    );
    // The faces look out of the solid, whichever way the surfaces looked.
    assert_eq!(normal(solid, &key(7, "fill:0:1:patch")), [0.0, 0.0, -1.0]);
    assert_eq!(normal(solid, &key(7, "fill:0:2:patch")), [0.0, 0.0, 1.0]);

    let mut used = filled;
    used["removeTools"] = json!(true);
    let part = build(&with(&loose(), used)).unwrap();
    assert_eq!(part.bodies.len(), 1);
    assert_eq!(part.bodies[0].kind, BodyKind::Solid);
}

#[test]
fn a_surface_and_planes_past_its_ends_make_cells() {
    let pipe = json!({ "kind": "surface_extrusion", "id": 1,
        "plane": { "axis": "XY", "offset": -5.0 }, "depth": 10.0,
        "curves": [{ "id": "C", "segments": [{ "type": "arc", "center": [0.0, 0.0],
            "radius": 3.0, "start": 0.0, "sweep": TAU }] }] });
    let steps = [pipe];
    let tools = [
        body(1),
        plane(2, -2.0),
        plane(2, 4.0),
        json!({ "kind": "datum", "axis": "YZ" }),
    ];
    let found = cells(&steps, &fill(2, &tools, &[]));
    assert_eq!(found.len(), 2);
    for (_, volume, _) in &found {
        assert!((volume - 27.0 * PI).abs() < 1e-3, "{volume}");
    }
    let part = build(&with(&steps, fill(2, &tools, &[found[1].0.clone()]))).unwrap();
    assert_eq!(part.bodies.len(), 2);
    let names = faces(&part.bodies[1]);
    for name in ["2:fill:0:plane:1", "2:fill:0:plane:2", "2:fill:0:plane:3"] {
        assert!(names.contains(&name.to_owned()), "{names:?}");
    }
}

#[test]
fn planes_alone_make_cells_that_are_found_again() {
    let tools = |x: f64| -> Vec<Value> {
        (0..3)
            .flat_map(|axis| [plane(axis, 0.0), plane(axis, 10.0)])
            .chain([plane(0, x)])
            .collect()
    };
    let found = cells(&[], &fill(1, &tools(3.0), &[]));
    assert_eq!(volumes(&found), [300.0, 700.0]);
    let (small, large) = (found[0].0.clone(), found[1].0.clone());
    // Each lies between other planes, so it is itself wherever the middle one goes.
    let chosen = [large.clone(), small.clone()];
    let found = cells(&[], &fill(1, &tools(8.0), &chosen));
    assert_eq!(volumes(&found), [200.0, 800.0]);
    assert_eq!((found[0].2, found[1].2), (Some(0), Some(1)));

    let part = build(&[fill(1, &tools(3.0), &chosen)]).unwrap();
    assert_eq!(part.bodies.len(), 2);
    close(volume(&part.bodies[0]), 700.0);
    close(volume(&part.bodies[1]), 300.0);
    assert_eq!(faces(&part.bodies[0]).len(), 6);

    let refused = error(&[fill(1, &tools(3.0), &[small.clone(), small])]);
    assert!(refused.contains("only be selected once"), "{refused}");
}

#[test]
fn solids_divide_the_space_they_share() {
    let steps = [solid_box(1, [10.0; 3]), solid_box(2, [5.0, 5.0, 20.0])];
    let found = cells(&steps, &fill(3, &[body(1), body(2)], &[]));
    assert_eq!(volumes(&found), [250.0, 250.0, 750.0]);

    // One inside another leaves a cell with a cavity.
    let ball = |id: u32, radius: f64| {
        json!({ "kind": "primitive", "id": id, "support": null, "point": [0.0, 0.0, 0.0],
            "plane": { "axis": "XY", "offset": 0.0 }, "operation": "new", "target": null,
            "shape": { "type": "sphere", "radius": radius } })
    };
    let steps = [ball(1, 5.0), ball(2, 3.0)];
    let found = cells(&steps, &fill(3, &[body(1), body(2)], &[]));
    let sphere = |radius: f64| 4.0 / 3.0 * PI * radius.powi(3);
    assert_eq!(found.len(), 2);
    assert!((found[0].1 - sphere(3.0)).abs() < 1e-2);
    assert!((found[1].1 - (sphere(5.0) - sphere(3.0))).abs() < 1e-2);
    let part = build(&with(
        &steps,
        fill(3, &[body(1), body(2)], &[found[1].0.clone()]),
    ))
    .unwrap();
    assert!((volume(&part.bodies[2]) - (sphere(5.0) - sphere(3.0))).abs() < 1e-2);
}

#[test]
fn cells_join_and_cut_a_body() {
    // A tray without its lid, closed by a plane, over a slab.
    let sides = rectangle(0.0, 10.0, 10.0);
    let mut slab = solid_box(1, [20.0, 20.0, 5.0]);
    slab["plane"]["offset"] = json!(-3.0);
    let steps = [slab, lid(2, &sides, 0.0), walls(3, &sides, 10.0)];
    let tools = [body(2), body(3), plane(2, 6.0)];
    let found = cells(&steps, &fill(4, &tools, &[]));
    assert_eq!(volumes(&found), [600.0]);
    for (operation, expected) in [("join", 2400.0), ("cut", 1800.0), ("intersect", 200.0)] {
        let mut step = fill(4, &tools, &[found[0].0.clone()]);
        step["operation"] = json!(operation);
        step["target"] = json!(1);
        step["removeTools"] = json!(true);
        let part = build(&with(&steps, step.clone())).unwrap();
        assert_eq!(ids(&part), [1], "{operation}");
        close(volume(&part.bodies[0]), expected);
        step["target"] = json!(2);
        let refused = error(&with(&steps, step));
        assert!(refused.contains("works on solids only"), "{refused}");
    }
}

#[test]
fn boundary_fill_says_what_is_wrong() {
    let sides = rectangle(0.0, 10.0, 10.0);
    let open = [lid(1, &sides, 0.0), walls(2, &sides, 10.0)];
    let tools = [body(1), body(2)];
    let refused = error(&with(&open, fill(3, &tools, &[])));
    assert!(refused.contains("do not enclose any space"), "{refused}");
    let refused = error(&with(&open, fill(3, &[], &[])));
    assert!(refused.contains("Select the surfaces"), "{refused}");
    let closed = [body(1), body(2), plane(2, 5.0)];
    let refused = error(&with(&open, fill(3, &closed, &[])));
    assert!(refused.contains("Select the cells"), "{refused}");

    // What is gone is asked for again.
    let gone = CellPick {
        faces: vec!["9:patch".into()],
        point: [50.0, 0.0, 0.0],
    };
    for (tools, picks) in [(&closed[..], vec![gone]), (&[body(8)][..], vec![])] {
        let refused = error(&with(&open, fill(3, tools, &picks)));
        assert!(refused.contains("is missing or ambiguous"), "{refused}");
    }

    let many: Vec<Value> = (0..3)
        .flat_map(|axis| (0..7).map(move |at| plane(axis, f64::from(at))))
        .collect();
    let step: Step = serde_json::from_value(fill(1, &many, &[])).unwrap();
    let Err(refused) = Part::default().preview_sheets(&step) else {
        panic!("216 cells were made");
    };
    assert!(refused.contains("216 cells"), "{refused}");
}
