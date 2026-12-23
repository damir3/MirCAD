//! The steps for solids that work on surfaces too: Split, Fillet, Chamfer, Mirror and patterns.

use serde_json::{Value, json};

use super::sheets::{
    area, borders, build, close, error, faces, ids, key, lid, line, normal, rectangle, solid_box,
    stitch, volume, walls,
};
use crate::timeline::{BodyId, BodyKind};

/// A box of 10 without its lid, stitched as body 1.
fn tray() -> Vec<Value> {
    let sides = rectangle(0.0, 10.0, 10.0);
    vec![
        walls(1, &sides, 10.0),
        lid(2, &sides, 0.0),
        stitch(3, &[1, 2], 0.01),
    ]
}

fn with(steps: &[Value], step: Value) -> Vec<Value> {
    steps.iter().cloned().chain([step]).collect()
}

fn split(id: u32, bodies: &[BodyId], tool: Value) -> Value {
    json!({ "kind": "split_body", "id": id, "bodies": bodies, "tool": tool, "extendTool": true })
}

fn whole(body: BodyId) -> Value {
    json!({ "kind": "body", "body": body })
}

/// The edge between two faces, each a feature and a role.
fn edge(body: BodyId, a: (u32, &str), b: (u32, &str)) -> Value {
    json!({ "body": body, "edge": { "faces": [
        { "feature": a.0, "role": a.1 }, { "feature": b.0, "role": b.1 }] } })
}

fn upright() -> Value {
    edge(1, (1, "side:L0"), (1, "side:L1"))
}

fn blend(kind: &str, edges: &[Value], parameters: Value, corner: Option<&str>) -> Value {
    let mut step = json!({ "kind": kind, "id": 4, "tangentChain": false,
        "parameters": parameters, "edges": edges });
    if let Some(corner) = corner {
        step["cornerType"] = json!(corner);
    }
    step
}

/// A box of 10 as a solid without the area of its top, and the tray it matches, each with the
/// same edges blended.
fn alike(kind: &str, picks: usize, parameters: &Value, corner: Option<&str>) {
    let name = format!("{kind} {parameters} {corner:?} {picks}");
    let tray_edges = [
        upright(),
        edge(1, (1, "side:L0"), (2, "patch")),
        edge(1, (1, "side:L1"), (2, "patch")),
    ];
    let box_edges = [
        edge(1, (1, "side:L0"), (1, "side:L1")),
        edge(1, (1, "side:L0"), (1, "start")),
        edge(1, (1, "side:L1"), (1, "start")),
    ];
    let blended = |steps: &[Value], edges: &[Value]| {
        build(&with(
            steps,
            blend(kind, &edges[..picks], parameters.clone(), corner),
        ))
        .unwrap_or_else(|error| panic!("{name}: {error}"))
    };
    let solid = blended(&[solid_box(1, [10.0; 3])], &box_edges);
    let solid = &solid.bodies[0];
    let (_, order) = solid.solid.body.to_record().unwrap();
    let top = solid.face_index(&key(1, "end")).unwrap();
    let areas = solid.solid.body.planar_face_areas(&order).unwrap();
    let part = blended(&tray(), &tray_edges);
    assert_eq!(ids(&part), [1], "{name}");
    let sheet = &part.bodies[0];
    assert_eq!(sheet.kind, BodyKind::Surface, "{name}");
    let expected = area(solid) - areas[top].1;
    assert!((area(sheet) - expected).abs() < 1e-4, "{name}");
    assert_eq!(sheet.faces.len() + 1, solid.faces.len(), "{name}");
    // The floor still faces the way it did.
    let before = build(&tray()).unwrap();
    let floor = key(2, "patch");
    assert_eq!(
        normal(sheet, &floor),
        normal(&before.bodies[0], &floor),
        "{name}"
    );
}

#[test]
fn a_blend_of_a_surface_is_that_of_the_solid_it_matches() {
    let distance = json!({ "type": "equal_distance", "distance": 1.0 });
    let round = json!({ "type": "constant", "radius": 2.0 });
    for picks in 1..=3 {
        for corner in ["rolling_ball", "setback"] {
            alike("fillet", picks, &round, Some(corner));
        }
        alike(
            "fillet",
            picks,
            &json!({ "type": "chord", "length": 2.0 }),
            None,
        );
        for corner in ["miter", "chamfer", "blend", "smooth_blend"] {
            alike("chamfer", picks, &distance, Some(corner));
        }
    }
    for picks in [1, 3] {
        for (kind, parameters) in [
            (
                "fillet",
                json!({ "type": "asymmetric", "offset1": 1.0, "offset2": 2.0 }),
            ),
            (
                "chamfer",
                json!({ "type": "two_distances", "distance1": 1.0, "distance2": 2.0 }),
            ),
            (
                "chamfer",
                json!({ "type": "distance_angle", "distance": 1.0, "angle": 30.0 }),
            ),
        ] {
            alike(kind, picks, &parameters, None);
        }
    }
}

#[test]
fn a_blend_names_its_face_and_the_edge_it_leaves_open() {
    let round = json!({ "type": "constant", "radius": 2.0 });
    let part = build(&with(&tray(), blend("fillet", &[upright()], round, None))).unwrap();
    assert_eq!(
        faces(&part.bodies[0]),
        [
            "1:side:L0",
            "1:side:L1",
            "1:side:L2",
            "1:side:L3",
            "2:patch",
            "4:edge:1:side:L0|1:side:L1"
        ]
    );
    assert_eq!(
        borders(&part.bodies[0]),
        [
            "edge:1:side:L0|1:side:L1 end",
            "side:L0 end",
            "side:L1 end",
            "side:L2 end",
            "side:L3 end"
        ]
    );
}

#[test]
fn a_variable_radius_rounds_a_surface() {
    let radii = json!({ "type": "variable", "startRadius": 1.0, "endRadius": 2.0 });
    let part = build(&with(&tray(), blend("fillet", &[upright()], radii, None))).unwrap();
    // Between what the smaller and the larger radius take off.
    assert!((490.0..496.0).contains(&area(&part.bodies[0])));
    assert_eq!(borders(&part.bodies[0]).len(), 5);
}

#[test]
fn an_open_edge_is_not_blended() {
    let open = json!({ "body": 1, "edge": {
        "face": { "feature": 1, "role": "side:L0" }, "border": "end" } });
    for (kind, size) in [
        ("fillet", json!({ "type": "constant", "radius": 1.0 })),
        (
            "chamfer",
            json!({ "type": "equal_distance", "distance": 1.0 }),
        ),
    ] {
        let refused = error(&with(&tray(), blend(kind, &[open.clone()], size, None)));
        assert!(refused.contains("An open edge has only one"), "{refused}");
    }
}

#[test]
fn a_surface_of_several_faces_splits_a_solid() {
    // A corner of two walls cuts a quarter off the box, all through it.
    let corner = [
        line("L0", [5.0, -5.0], [5.0, 5.0]),
        line("L1", [5.0, 5.0], [15.0, 5.0]),
    ];
    let steps = [solid_box(1, [10.0; 3]), walls(2, &corner, 20.0)];
    let cut = with(&steps, split(3, &[1], whole(2)));
    let part = build(&cut).unwrap();
    assert_eq!(part.bodies.len(), 3);
    let mut volumes: Vec<f64> = part.solids().map(volume).collect();
    volumes.sort_by(f64::total_cmp);
    close(volumes[0], 250.0);
    close(volumes[1], 750.0);
    assert_eq!(
        area(&part.bodies[1]),
        area(&build(&steps).unwrap().bodies[1])
    );

    let refused = error(&with(
        &[solid_box(1, [10.0; 3]), solid_box(2, [5.0, 5.0, 20.0])],
        split(3, &[1], whole(2)),
    ));
    assert!(refused.contains("cannot split another one"), "{refused}");
    // A tool that is gone is asked for again.
    let refused = error(&with(&steps, split(3, &[1], whole(9))));
    assert!(refused.contains("is missing or ambiguous"), "{refused}");
    let refused = error(&with(&steps, split(3, &[2], whole(2))));
    assert!(
        refused.contains("other than the surface itself"),
        "{refused}"
    );
}

#[test]
fn a_surface_is_split_and_keeps_all_its_pieces() {
    let middle = json!({ "kind": "datum", "axis": "XY" });
    let sides = rectangle(0.0, 10.0, 10.0);
    let mut ring = walls(1, &sides, 10.0);
    ring["plane"]["offset"] = json!(-4.0);
    let part = build(&[ring.clone(), split(2, &[1], middle.clone())]).unwrap();
    assert_eq!(part.bodies.len(), 2);
    assert_eq!(part.bodies[0].id, 1);
    assert_eq!(part.split_sources.get(&part.bodies[1].id), Some(&1));
    close(area(&part.bodies[0]), 160.0);
    close(area(&part.bodies[1]), 240.0);
    // Both can be worked on: every face and every open edge has a name of its own.
    for body in &part.bodies {
        assert_eq!(body.kind, BodyKind::Surface);
        assert_eq!(faces(body).len(), 4);
        assert_eq!(borders(body).len(), 8);
    }

    // One tool divides solids and surfaces together, and takes in only what it crosses.
    let part = build(&[
        ring,
        solid_box(2, [4.0, 4.0, 4.0]),
        split(
            3,
            &[1, 2],
            json!({ "kind": "frame", "plane": {
            "origin": [2.0, 0.0, 0.0], "x_dir": [0.0, 1.0, 0.0],
            "y_dir": [0.0, 0.0, 1.0] } }),
        ),
    ])
    .unwrap();
    assert_eq!(part.bodies.len(), 4);
    assert_eq!(part.solids().count(), 2);
    for solid in part.solids() {
        close(volume(solid), 32.0);
    }
}

#[test]
fn a_surface_is_split_by_a_solid_and_a_sketch() {
    let sides = rectangle(0.0, 20.0, 20.0);
    let square = lid(1, &sides, 1.0);
    let part = build(&[
        square.clone(),
        solid_box(2, [5.0; 3]),
        split(3, &[1], whole(2)),
    ])
    .unwrap();
    let mut areas: Vec<f64> = part
        .bodies
        .iter()
        .filter(|body| body.kind == BodyKind::Surface)
        .map(area)
        .collect();
    areas.sort_by(f64::total_cmp);
    assert_eq!(areas.len(), 2);
    close(areas[0], 25.0);
    close(areas[1], 375.0);

    let sketch = json!({ "kind": "sketch", "support": null,
        "plane": { "axis": "XY", "offset": 0.0 },
        "segments": [{ "type": "line", "a": [8.0, 5.0], "b": [8.0, 15.0] }] });
    let part = build(&[square.clone(), split(3, &[1], sketch.clone())]).unwrap();
    let mut areas: Vec<f64> = part.bodies.iter().map(area).collect();
    areas.sort_by(f64::total_cmp);
    close(areas[0], 160.0);
    close(areas[1], 240.0);

    let mut short = split(3, &[1], sketch);
    short["extendTool"] = json!(false);
    let refused = error(&[square, short]);
    assert!(refused.contains("Operation 3"), "{refused}");
}

#[test]
fn copies_of_a_surface_name_their_faces_and_open_edges() {
    let x = json!({ "kind": "global", "axis": "X" });
    let mirror = json!({ "kind": "mirror", "id": 4, "object": "bodies", "bodies": [1],
        "plane": { "kind": "datum", "axis": "YZ" }, "operation": "new" });
    let row = json!({ "kind": "rectangular_pattern", "id": 4, "object": "bodies", "bodies": [1],
        "axis1": x, "quantity1": 3, "spacing1": 20.0, "quantity2": 1, "spacing2": 0.0,
        "operation": "new" });
    let ring = json!({ "kind": "circular_pattern", "id": 4, "object": "bodies", "bodies": [1],
        "axis": { "kind": "line", "origin": [30.0, 0.0, 0.0], "direction": [0.0, 0.0, 1.0] },
        "quantity": 4, "operation": "new" });
    for (step, count) in [(mirror, 2), (row, 3), (ring, 4)] {
        for object in ["bodies", "features"] {
            let mut step = step.clone();
            if object == "features" {
                step["object"] = json!(object);
                step["bodies"] = json!([]);
                step["features"] = json!([1, 2]);
            }
            let part = build(&with(&tray(), step.clone())).unwrap();
            assert_eq!(part.bodies.len(), count, "{step}");
            for body in &part.bodies {
                assert_eq!(body.kind, BodyKind::Surface);
                close(area(body), 500.0);
                assert_eq!(faces(body).len(), 5);
                assert_eq!(borders(body).len(), 4);
            }
            // A copy is a surface like any other: its corner can be rounded.
            let copy = &part.bodies[1];
            let (record, _) = copy.solid.body.to_record().unwrap();
            let inner = copy
                .edge_keys(&record)
                .into_iter()
                .zip(&record.edges)
                .find(|(_, edge)| edge.uses.len() == 2)
                .and_then(|(key, _)| key)
                .unwrap();
            let round = json!({ "kind": "fillet", "id": 5, "tangentChain": false,
                "parameters": { "type": "constant", "radius": 1.0 },
                "edges": [{ "body": copy.id, "edge": inner }] });
            let id = copy.id;
            let part = build(&with(&with(&tray(), step), round)).unwrap();
            let copy = part.bodies.iter().find(|body| body.id == id).unwrap();
            assert_eq!(copy.faces.len(), 6);
        }
    }
}

#[test]
fn features_that_are_a_part_of_a_surface_are_not_copied() {
    let step = json!({ "kind": "mirror", "id": 4, "object": "features", "features": [1],
        "plane": { "kind": "datum", "axis": "YZ" }, "operation": "new" });
    let refused = error(&with(&tray(), step));
    assert!(refused.contains("only a part of surface #1"), "{refused}");
}
