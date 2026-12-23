//! Extrude as a surface.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use serde_json::{Value, json};
use solidcore_record::Vec3;

use crate::timeline::steps::Step;
use crate::timeline::{BodyKind, EdgeKey, ModelBody, Part, open_edges};

fn step(value: Value) -> Step {
    serde_json::from_value(value).unwrap()
}

fn point([x, y]: [f64; 2]) -> Value {
    json!([x, y])
}

fn line(id: &str, a: [f64; 2], b: [f64; 2]) -> Value {
    json!({ "id": id, "segments": [{ "type": "line", "a": point(a), "b": point(b) }] })
}

fn arc(id: &str, center: [f64; 2], radius: f64, pieces: &[[f64; 2]]) -> Value {
    let segments: Vec<Value> = pieces
        .iter()
        .map(|[start, sweep]| {
            json!({ "type": "arc", "center": point(center), "radius": radius,
                "start": start, "sweep": sweep })
        })
        .collect();
    json!({ "id": id, "segments": segments })
}

fn surface_step(curves: &[Value], more: Value) -> Value {
    let mut step = json!({
        "kind": "surface_extrusion", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "curves": curves, "depth": 20.0,
    });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn build(curves: &[Value], more: Value) -> Part {
    Part::build(vec![step(surface_step(curves, more))]).unwrap()
}

fn error(curves: &[Value], more: Value) -> String {
    Part::build(vec![step(surface_step(curves, more))])
        .err()
        .expect("should be refused")
}

/// The names of the open edges, each of which must name only its edge, with the lowest and the
/// highest corner of each edge.
fn borders(body: &ModelBody) -> Vec<(String, [[f64; 3]; 2])> {
    let (record, _) = body.solid.body.to_record().unwrap();
    assert_eq!(BodyKind::of(&record), BodyKind::Surface);
    let keys = body.edge_keys(&record);
    let mut named = Vec::new();
    for index in open_edges(&record) {
        let key = keys[index].as_ref().expect("an open edge has no name");
        assert_eq!(body.edge_index(&record, key), Some(index), "{key:?}");
        let EdgeKey::Border { face, border } = key else {
            panic!("an open edge is named {key:?}");
        };
        let mut ends = record.edges[index].vertices.map(|vertex| {
            let point = Vec3::from(record.vertices[vertex as usize].point);
            [point.x, point.y, point.z].map(|value| (value * 1e6).round() / 1e6 + 0.0)
        });
        ends.sort_by(|a, b| a.partial_cmp(b).unwrap());
        named.push((format!("{} {border}", face.role), ends));
    }
    named.sort_by(|a, b| a.0.cmp(&b.0));
    named
}

fn names(body: &ModelBody) -> Vec<String> {
    borders(body).into_iter().map(|(name, _)| name).collect()
}

fn area_of(body: &ModelBody) -> f64 {
    body.solid.body.area(1e-8).unwrap()
}

fn area(part: &Part) -> f64 {
    area_of(&part.bodies[0])
}

fn close(value: f64, expected: f64) {
    assert!((value - expected).abs() < 1e-5, "{value} is not {expected}");
}

/// A line, a quarter arc and a line, tangent where they join.
fn hook() -> [Value; 3] {
    [
        line("Line-1", [0.0, 0.0], [10.0, 0.0]),
        arc("Arc-2", [10.0, 5.0], 5.0, &[[-FRAC_PI_2, FRAC_PI_2]]),
        line("Line-3", [15.0, 5.0], [15.0, 12.0]),
    ]
}

#[test]
fn curves_raise_walls_and_name_their_open_edges() {
    let part = build(&hook(), json!({}));
    let expected = [
        "side:Arc-2 end",
        "side:Arc-2 start",
        "side:Line-1 end",
        "side:Line-1 from",
        "side:Line-1 start",
        "side:Line-3 end",
        "side:Line-3 start",
        "side:Line-3 to",
    ];
    assert_eq!(names(&part.bodies[0]), expected);
    let borders = borders(&part.bodies[0]);
    assert_eq!(borders[2].1, [[0.0, 0.0, 20.0], [10.0, 0.0, 20.0]]);
    assert_eq!(borders[3].1, [[0.0, 0.0, 0.0], [0.0, 0.0, 20.0]]);
    assert_eq!(borders[7].1, [[15.0, 12.0, 0.0], [15.0, 12.0, 20.0]]);
    close(area(&part), (17.0 + 5.0 * FRAC_PI_2) * 20.0);

    // Neither the order of the curves nor the way each is drawn changes the names of the walls.
    let [first, middle, last] = hook();
    let turned = line("Line-3", [15.0, 12.0], [15.0, 5.0]);
    let part = build(&[last.clone(), first.clone(), middle.clone()], json!({}));
    assert_eq!(names(&part.bodies[0]), expected);
    let part = build(&[first, middle, turned], json!({}));
    let mut expected = expected;
    expected[7] = "side:Line-3 from";
    expected[5..].sort_unstable();
    assert_eq!(names(&part.bodies[0]), expected);
}

#[test]
fn a_curve_added_to_the_chain_leaves_the_other_names() {
    let [first, middle, last] = hook();
    let more = line("Line-9", [15.0, 12.0], [30.0, 20.0]);
    let before = build(&[first.clone(), middle.clone(), last.clone()], json!({}));
    let after = build(&[more, first, middle, last], json!({ "depth": 8.0 }));
    let after = names(&after.bodies[0]);
    for name in names(&before.bodies[0]) {
        assert_eq!(after.contains(&name), name != "side:Line-3 to", "{name}");
    }
    assert_eq!(after.len(), 10);
}

#[test]
fn distances_go_both_ways_from_the_sketch() {
    let wall = [line("Line-1", [0.0, 0.0], [10.0, 0.0])];
    for (more, start, end) in [
        (json!({}), 0.0, 20.0),
        (json!({ "reverse": true }), 0.0, -20.0),
        (json!({ "direction": "two", "depth2": 5.0 }), -5.0, 20.0),
        (
            json!({ "direction": "two", "depth2": 5.0, "reverse": true, "offset": 1.0 }),
            6.0,
            -19.0,
        ),
        (
            json!({ "direction": "two", "depth2": 5.0, "depth": 0.0 }),
            -5.0,
            0.0,
        ),
        (json!({ "direction": "symmetric" }), -20.0, 20.0),
        (json!({ "offset": -3.0 }), -3.0, 17.0),
        // A second distance counts only for two directions.
        (json!({ "depth2": 5.0 }), 0.0, 20.0),
    ] {
        let part = build(&wall, more.clone());
        let borders = borders(&part.bodies[0]);
        let level = |name: &str| {
            borders
                .iter()
                .find(|(other, _)| other == &format!("side:Line-1 {name}"))
                .unwrap_or_else(|| panic!("{more}: no {name} in {borders:?}"))
                .1[0][2]
        };
        close(level("start"), start);
        close(level("end"), end);
        close(area(&part), 10.0 * (end - start).abs());
    }
}

#[test]
fn a_closed_curve_raises_a_wall_without_caps() {
    // However a circle is drawn, it is one wall with an open edge at each end.
    for pieces in [
        &[[0.0, TAU]][..],
        &[[0.0, PI], [PI, PI]],
        &[[1.0, -PI], [1.0 - PI, -PI]],
    ] {
        let part = build(&[arc("Circle-1", [3.0, 4.0], 6.0, pieces)], json!({}));
        assert_eq!(
            names(&part.bodies[0]),
            ["side:Circle-1 end", "side:Circle-1 start"]
        );
        close(area(&part), TAU * 6.0 * 20.0);
    }
    let square = [
        line("Line-1", [0.0, 0.0], [10.0, 0.0]),
        line("Line-2", [10.0, 0.0], [10.0, 10.0]),
        line("Line-3", [0.0, 10.0], [10.0, 10.0]),
        line("Line-4", [0.0, 10.0], [0.0, 0.0]),
    ];
    let part = build(&square, json!({}));
    assert_eq!(names(&part.bodies[0]).len(), 8);
    close(area(&part), 800.0);
}

#[test]
fn a_spline_and_lines_in_a_row_keep_their_names() {
    let spline = json!({ "id": "Spline-1", "segments": [
        { "type": "cubic", "p0": point([0.0, 0.0]), "p1": point([5.0, 8.0]),
          "p2": point([10.0, 8.0]), "p3": point([15.0, 0.0]) },
        { "type": "cubic", "p0": point([15.0, 0.0]), "p1": point([20.0, -8.0]),
          "p2": point([25.0, -8.0]), "p3": point([30.0, 0.0]) },
    ] });
    let part = build(&[spline], json!({}));
    let named = names(&part.bodies[0]);
    assert!(named.iter().all(|name| name.starts_with("side:Spline-1")));

    let row = [
        line("Line-1", [0.0, 0.0], [10.0, 0.0]),
        line("Line-2", [10.0, 0.0], [25.0, 0.0]),
    ];
    let part = build(&row, json!({}));
    assert_eq!(
        names(&part.bodies[0]),
        ["end", "from", "start"]
            .map(|name| format!("side:Line-1 {name}"))
            .into_iter()
            .chain(["end", "start", "to"].map(|name| format!("side:Line-2 {name}")))
            .collect::<Vec<_>>()
    );
}

#[test]
fn curves_that_are_no_single_chain_are_refused() {
    let a = line("Line-1", [0.0, 0.0], [10.0, 0.0]);
    let apart = line("Line-2", [30.0, 0.0], [40.0, 0.0]);
    let up = line("Line-3", [10.0, 0.0], [10.0, 10.0]);
    let down = line("Line-4", [10.0, 0.0], [10.0, -10.0]);
    let circle = arc("Circle-5", [50.0, 0.0], 5.0, &[[0.0, TAU]]);
    for (curves, message) in [
        (vec![], "Choose sketch curves"),
        (vec![a.clone(), apart], "one chain"),
        (vec![circle, a.clone()], "one chain"),
        (vec![a.clone(), up.clone(), down.clone()], "branch"),
        (vec![up, a.clone(), down], "branch"),
    ] {
        let error = error(&curves, json!({}));
        assert!(error.contains(message), "{error}");
    }
    let a = [a];
    assert!(error(&a, json!({ "depth": 0.0 })).contains("must be positive"));
    assert!(error(&a, json!({ "depth": -1.0 })).contains("must be positive"));
    assert!(error(&a, json!({ "direction": "two", "depth2": -1.0 })).contains("must be positive"));
}

#[test]
fn a_sketch_on_a_wall_of_the_surface_finds_the_wall() {
    let on_wall = json!({
        "kind": "surface_extrusion", "id": 2,
        "support": { "feature": 1, "role": "side:Line-3" },
        "curves": [line("Line-1", [1.0, 1.0], [4.0, 1.0])], "depth": 3.0,
    });
    let part = Part::build(vec![step(surface_step(&hook(), json!({}))), step(on_wall)]).unwrap();
    assert_eq!(part.bodies.len(), 2);
    let ([x, _, _], [far, _, _]) = part.bodies[1].solid.body.bounds().unwrap();
    close(far - x, 3.0);
    assert!((x - 15.0).abs() < 1e-5 || (far - 15.0).abs() < 1e-5);
}

/// Operations that need a solid, on the surface of [`hook`], body 1, beside the box of body 9.
fn solid_steps() -> Vec<(&'static str, Value)> {
    let face = json!({ "feature": 1, "role": "side:Line-1" });
    let border = json!({ "face": face, "border": "end" });
    let shared = json!({ "faces": [face, { "feature": 1, "role": "side:Arc-2" }] });
    let plane = json!({ "axis": "XY", "offset": 0.0 });
    let square = |at: f64| {
        json!({ "outer": { "segs": [
            { "type": "line", "a": point([at, at]), "b": point([12.0, at]) },
            { "type": "line", "a": point([12.0, at]), "b": point([12.0, 12.0]) },
            { "type": "line", "a": point([12.0, 12.0]), "b": point([at, 12.0]) },
            { "type": "line", "a": point([at, 12.0]), "b": point([at, at]) },
        ] }, "holes": [] })
    };
    let extrude = |operation: &str| {
        json!({ "kind": "extrusion", "id": 2, "support": null, "plane": plane,
            "profile": square(-1.0), "depth": 5.0, "operation": operation, "target": 1,
            "reverse": false })
    };
    let fillet = |edge: &Value| {
        json!({ "kind": "fillet", "id": 2, "edges": [{ "body": 1, "edge": edge }],
            "parameters": { "type": "constant", "radius": 1.0 }, "tangentChain": false })
    };
    let combine = |target: u32, tool: u32, operation: &str| {
        json!({ "kind": "combine", "id": 2, "target": target, "tools": [tool],
            "operation": operation })
    };
    vec![
        ("extrude join", extrude("join")),
        ("extrude cut", extrude("cut")),
        ("extrude intersect", extrude("intersect")),
        ("fillet open edge", fillet(&border)),
        ("fillet", fillet(&shared)),
        (
            "chamfer",
            json!({ "kind": "chamfer", "id": 2, "edges": [{ "body": 1, "edge": shared }],
                "parameters": { "type": "equal_distance", "distance": 1.0 },
                "tangentChain": false }),
        ),
        (
            "pull",
            json!({ "kind": "pull", "id": 2, "faces": [{ "body": 1, "face": face }],
                "distance": 2.0 }),
        ),
        (
            "shell",
            json!({ "kind": "shell", "id": 2, "target": 1, "faces": [face],
                "direction": "inside", "insideThickness": 1.0, "outsideThickness": 0.0,
                "tangentChain": false }),
        ),
        (
            "hole",
            json!({ "kind": "hole", "id": 2, "target": 1, "face": face,
                "position": { "kind": "face", "center": point([5.0, 5.0]), "references": [],
                    "anchor": null },
                "diameter": 2.0, "depth": null, "tipAngle": null, "threadDepth": null,
                "seat": { "kind": "simple" } }),
        ),
        (
            "draft",
            json!({ "kind": "draft", "id": 2, "target": 1, "faces": [face],
                "neutralPlane": { "kind": "datum", "axis": "XY" }, "angle": 5.0 }),
        ),
        (
            "split",
            json!({ "kind": "split_body", "id": 2, "bodies": [1],
                "tool": { "kind": "datum", "axis": "YZ" }, "extendTool": true }),
        ),
        ("combine surface with solid", combine(1, 9, "join")),
        ("combine solid with surface", combine(9, 1, "join")),
        ("cut solid by surface", combine(9, 1, "cut")),
        ("intersect", combine(9, 1, "intersect")),
        (
            "union",
            json!({ "kind": "union", "id": 2, "target": 9, "source": 1 }),
        ),
        (
            "move faces",
            json!({ "kind": "move", "id": 2, "object": "faces",
                "faces": [{ "body": 1, "face": face }], "pivot": [0.0, 0.0, 0.0],
                "translation": [0.0, 1.0, 0.0] }),
        ),
        (
            "remove a face",
            json!({ "kind": "remove", "id": 2,
                "selection": [{ "kind": "face", "body": 1, "face": face }] }),
        ),
        (
            "mirror and join",
            json!({ "kind": "mirror", "id": 2, "object": "bodies", "bodies": [1],
                "plane": { "kind": "datum", "axis": "YZ" }, "operation": "join" }),
        ),
        (
            "mirror a face",
            json!({ "kind": "mirror", "id": 2, "object": "faces",
                "faces": [{ "body": 1, "face": face }],
                "plane": { "kind": "datum", "axis": "YZ" }, "operation": "join" }),
        ),
        (
            "pattern and join",
            json!({ "kind": "rectangular_pattern", "id": 2, "object": "bodies", "bodies": [1],
                "axis1": { "kind": "global", "axis": "X" }, "quantity1": 2, "spacing1": 5.0,
                "quantity2": 1, "spacing2": 0.0, "operation": "join" }),
        ),
    ]
}

fn beside_a_box() -> Part {
    let plane = json!({ "axis": "XY", "offset": 0.0 });
    let solid = json!({ "kind": "primitive", "id": 9, "support": null, "plane": plane,
        "point": [0.0, 0.0, 0.0],
        "shape": { "type": "box", "length": 12.0, "width": 12.0, "height": 12.0 },
        "operation": "new", "target": null });
    Part::build(vec![step(surface_step(&hook(), json!({}))), step(solid)]).unwrap()
}

#[test]
fn tools_for_solids_refuse_a_surface() {
    for (name, value) in solid_steps() {
        let mut part = beside_a_box();
        let before: Vec<_> = part.bodies.iter().map(|body| area_of(body)).collect();
        let error = part.apply_step(step(value)).err();
        assert_eq!(
            error.as_deref(),
            Some("Operation 2: Body #1 is a surface. This operation works on solids only."),
            "{name}"
        );
        assert!(part.blocked_fillets.is_empty(), "{name}");
        let after: Vec<_> = part.bodies.iter().map(|body| area_of(body)).collect();
        assert_eq!(before, after, "{name}");
    }
}

#[test]
fn a_preview_of_copies_refuses_to_join_a_surface() {
    let part = beside_a_box();
    let mirror = |operation: &str| {
        step(
            json!({ "kind": "mirror", "id": 2, "object": "bodies", "bodies": [1],
            "plane": { "kind": "datum", "axis": "YZ" }, "operation": operation, "target": 9 }),
        )
    };
    let Err(message) = part.preview_copies(&mirror("join")) else {
        panic!("a surface was joined to a solid");
    };
    assert_eq!(
        message,
        "Body #1 is a surface. This operation works on solids only."
    );
    let copies = part.preview_copies(&mirror("new")).unwrap();
    assert_eq!(copies.len(), 1);
    assert_eq!(copies[0].kind, BodyKind::Surface);
}

#[test]
fn a_surface_is_moved_scaled_copied_and_removed_whole() {
    let first = area_of(&beside_a_box().bodies[0]);
    let x = json!({ "kind": "global", "axis": "X" });
    for (name, value, areas) in [
        (
            "move",
            json!({ "kind": "move", "id": 2, "object": "bodies", "bodies": [1],
                "pivot": [0.0, 0.0, 0.0], "translation": [0.0, 1.0, 0.0],
                "rotation": [0.0, 30.0, 0.0] }),
            vec![first],
        ),
        (
            "copy",
            json!({ "kind": "move", "id": 2, "object": "bodies", "bodies": [1],
                "pivot": [0.0, 0.0, 0.0], "translation": [0.0, 1.0, 0.0], "createCopy": true }),
            vec![first; 2],
        ),
        (
            "scale",
            json!({ "kind": "scale", "id": 2, "bodies": [1], "scaleFactor": 2.0 }),
            vec![4.0 * first],
        ),
        (
            "mirror",
            json!({ "kind": "mirror", "id": 2, "object": "bodies", "bodies": [1],
                "plane": { "kind": "datum", "axis": "YZ" }, "operation": "new" }),
            vec![first; 2],
        ),
        (
            "pattern",
            json!({ "kind": "rectangular_pattern", "id": 2, "object": "bodies", "bodies": [1],
                "axis1": x, "quantity1": 3, "spacing1": 50.0,
                "quantity2": 1, "spacing2": 0.0, "operation": "new" }),
            vec![first; 3],
        ),
        (
            "remove",
            json!({ "kind": "remove", "id": 2, "selection": [{ "kind": "body", "body": 1 }] }),
            vec![],
        ),
    ] {
        let mut part = beside_a_box();
        part.apply_step(step(value))
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        let surfaces: Vec<_> = part
            .bodies
            .iter()
            .filter(|body| body.kind == BodyKind::Surface)
            .collect();
        assert_eq!(surfaces.len(), areas.len(), "{name}");
        for (surface, expected) in surfaces.into_iter().zip(areas) {
            close(area_of(surface), expected);
            // A copy of a round wall has no name of its curve, as on a solid, so the topology
            // names its open edges.
            let (record, _) = surface.solid.body.to_record().unwrap();
            let keys = surface.edge_keys(&record);
            let open = open_edges(&record);
            assert_eq!(open.len(), 8, "{name}");
            for index in open {
                let key = keys[index].as_ref().expect("an open edge has no name");
                assert_eq!(
                    surface.edge_index(&record, key),
                    Some(index),
                    "{name}: {key:?}"
                );
            }
        }
        assert_eq!(part.solids().count(), 1, "{name}");
    }
}

#[test]
fn operations_that_find_their_targets_pass_by_a_surface() {
    // The box reaches the surface, which must not count as something to join or cut.
    let part = beside_a_box();
    let square = json!({ "outer": { "segs": [
        { "type": "line", "a": [2.0, 2.0], "b": [20.0, 2.0] },
        { "type": "line", "a": [20.0, 2.0], "b": [20.0, 8.0] },
        { "type": "line", "a": [20.0, 8.0], "b": [2.0, 8.0] },
        { "type": "line", "a": [2.0, 8.0], "b": [2.0, 2.0] },
    ] }, "holes": [] });
    for operation in ["cut", "join"] {
        let Step::Extrusion(step) = step(json!({ "kind": "extrusion", "id": 2, "support": null,
            "plane": { "axis": "XY", "offset": 0.0 }, "profile": square, "depth": 5.0,
            "operation": operation, "target": null, "reverse": operation == "cut" }))
        else {
            unreachable!()
        };
        assert_eq!(part.extrusion_targets(step).unwrap(), (operation, vec![9]));
    }
}

/// A surface over an L of two lines, and a box apart from it.
fn sheet_and_box() -> Part {
    let curves = [
        line("Line-1", [0.0, 0.0], [10.0, 0.0]),
        line("Line-2", [10.0, 0.0], [10.0, 5.0]),
    ];
    Part::build(vec![
        step(surface_step(&curves, json!({}))),
        step(json!({
            "kind": "primitive", "id": 2, "point": [30, 0, 0], "operation": "new",
            "plane": { "axis": "XY", "offset": 0 },
            "shape": { "type": "box", "length": 10, "width": 10, "height": 10 },
        })),
    ])
    .unwrap()
}

#[test]
fn a_surface_measures_an_area_and_no_volume() {
    let part = sheet_and_box();
    let measured = |body: u64| {
        let picks = serde_json::from_value(json!([{ "kind": "body", "body": body }])).unwrap();
        let picks: Vec<crate::measure::Pick> = picks;
        serde_json::to_value(crate::measure::measure(Some(&part), &picks).unwrap()).unwrap()["items"][0]
            .clone()
    };
    let sheet = measured(1);
    close(sheet["area"].as_f64().unwrap(), 300.0);
    assert!(sheet["volume"].is_null() && sheet["centerOfMass"].is_null());
    let solid = measured(2);
    close(solid["volume"].as_f64().unwrap(), 1000.0);
    assert!(solid["area"].is_null());
}

#[test]
fn a_surface_is_kept_by_its_record_and_by_step_and_not_printed() {
    use crate::print_mesh::print_mesh;
    use solidcore_ops::Body;

    let part = sheet_and_box();
    let sheet = &part.bodies[0].solid.body;
    let (record, _) = sheet.to_record().unwrap();
    let bytes = crate::step_import::encode_record(record).unwrap();
    let saved = solidcore_record::native::decode(&bytes).unwrap();
    let (read, _) = Body::from_record(&saved.solid, true).unwrap();
    assert!(crate::model::is_surface(&read).unwrap());
    close(read.area(1e-8).unwrap(), 300.0);

    let text = part.step().unwrap();
    assert!(
        text.contains("OPEN_SHELL"),
        "the surface is not in the STEP file"
    );
    assert!(
        text.contains("MANIFOLD_SOLID_BREP"),
        "the box is not in the STEP file"
    );

    let Err(message) = print_mesh(sheet) else {
        panic!("a surface was printed");
    };
    assert_eq!(message, "A surface cannot be printed. Export a solid.");
    assert!(print_mesh(&part.bodies[1].solid.body).is_ok());
}

#[test]
fn interference_checks_solids_only() {
    let part = sheet_and_box();
    let pose = [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let [sheet, solid] = [0, 1].map(|index| &part.bodies[index].solid.body);
    for (a, b) in [(sheet, solid), (solid, sheet)] {
        let Err(message) = crate::interference(a, &pose, b, &pose) else {
            panic!("a surface was checked");
        };
        assert_eq!(message, "Interference checks solids only.");
    }
}

#[test]
fn an_assembly_with_a_surface_is_written_to_step() {
    let part = sheet_and_box();
    let bodies: Vec<_> = part
        .bodies
        .iter()
        .map(|body| body.solid.body.copy().unwrap())
        .collect();
    let spec: crate::AssemblySpec = serde_json::from_value(json!({
        "name": "Assembly",
        "parts": [{ "name": "Part", "bodies": [
            { "body": 0, "name": "Sheet", "color": [1.0, 0.0, 0.0, 1.0] }, { "body": 1, "name": "Box" },
        ] }],
        "components": [{ "part": 0, "name": "Part:1",
            "pose": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1] }],
    }))
    .unwrap();
    let text = crate::assembly_step(&spec, &bodies).unwrap();
    assert!(text.contains("OPEN_SHELL") && text.contains("MANIFOLD_SOLID_BREP"));
}
