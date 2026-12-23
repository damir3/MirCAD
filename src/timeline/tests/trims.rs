//! Trim, Untrim, Extend and Offset.

use std::f64::consts::{PI, TAU};

use serde_json::{Value, json};

use super::sheets::{
    area, borders, build, close, error, faces, ids, lid, line, rectangle, solid_box, stitch,
    volume, walls,
};
use crate::timeline::steps::{RegionPick, Step};
use crate::timeline::{BodyId, BodyKind, ModelBody, Part};

fn arc(id: &str, center: [f64; 2], radius: f64, start: f64, sweep: f64) -> Value {
    json!({ "id": id, "segments": [{ "type": "arc", "center": center, "radius": radius,
        "start": start, "sweep": sweep }] })
}

/// A flat square with its corner at the origin.
fn square(id: u32, size: f64) -> Value {
    lid(id, &rectangle(0.0, size, size), 0.0)
}

/// A pipe through the plane of [`square`].
fn pipe(id: u32, center: [f64; 2], radius: f64) -> Value {
    json!({ "kind": "surface_extrusion", "id": id, "plane": { "axis": "XY", "offset": -5.0 },
        "curves": [arc("C", center, radius, 0.0, TAU)], "depth": 10.0 })
}

fn trim(id: u32, target: BodyId, tool: Value, remove: &[RegionPick]) -> Value {
    json!({ "kind": "trim", "id": id, "target": target, "tool": tool, "remove": remove })
}

fn whole(body: BodyId) -> Value {
    json!({ "kind": "body", "body": body })
}

/// A tool square to the XY plane, along `segments` in it.
fn curve(segments: Value) -> Value {
    json!({ "kind": "sketch", "support": null, "plane": { "axis": "XY", "offset": 0.0 },
        "segments": segments })
}

fn cut_line(a: [f64; 2], b: [f64; 2]) -> Value {
    curve(json!([{ "type": "line", "a": a, "b": b }]))
}

/// The pieces a step cuts, as the panel lists them: the pick of each and its area.
fn pieces(steps: &[Value], step: &Value) -> Vec<(RegionPick, f64)> {
    let part = build(steps).unwrap();
    let step: Step = serde_json::from_value(step.clone()).unwrap();
    let preview = part.preview_sheets(&step).unwrap();
    let info = serde_json::to_value(&preview.trim_pieces).unwrap();
    let info = info.as_array().unwrap();
    assert_eq!(info.len(), preview.bodies.len());
    info.iter()
        .zip(&preview.bodies)
        .map(|(info, body)| {
            assert!(info["removed"].is_null());
            let pick = serde_json::from_value(info["pick"].clone()).unwrap();
            (pick, area(body))
        })
        .collect()
}

/// The piece of about this area.
fn piece(steps: &[Value], step: &Value, size: f64) -> RegionPick {
    let mut found = pieces(steps, step);
    found.retain(|(_, area)| (area - size).abs() < 1e-3);
    assert_eq!(found.len(), 1, "no single piece of {size}");
    found.pop().unwrap().0
}

fn body(part: &Part, id: BodyId) -> &ModelBody {
    part.bodies.iter().find(|body| body.id == id).unwrap()
}

fn with(steps: &[Value], step: Value) -> Vec<Value> {
    steps.iter().cloned().chain([step]).collect()
}

/// The open edge of face `role` of step `feature` that `border` names.
fn edge(body: BodyId, feature: u32, role: &str, border: &str) -> Value {
    json!({ "body": body, "edge": { "face": { "feature": feature, "role": role },
        "border": border } })
}

fn extend(id: u32, edges: &[Value], mode: &str, distance: f64) -> Value {
    json!({ "kind": "extend", "id": id, "edges": edges, "mode": mode, "distance": distance })
}

fn untrim(id: u32, body: BodyId, mode: &str) -> Value {
    json!({ "kind": "untrim", "id": id, "mode": mode,
        "faces": [{ "body": body, "face": { "feature": 1, "role": "patch" } }] })
}

/// The last step waits for a new choice: the build names it instead of failing in it.
fn waits(steps: &[Value]) {
    let refused = error(steps);
    assert!(refused.contains("is missing or ambiguous"), "{refused}");
}

#[test]
fn a_pipe_trims_a_hole_that_untrim_fills() {
    let steps = [square(1, 20.0), pipe(2, [10.0, 10.0], 3.0)];
    let hole = piece(&steps, &trim(3, 1, whole(2), &[]), 9.0 * PI);
    assert!(hole.borders.is_empty());
    let steps = with(&steps, trim(3, 1, whole(2), &[hole]));
    let part = build(&steps).unwrap();
    assert_eq!(ids(&part), [1, 2]);
    let sheet = body(&part, 1);
    close(area(sheet), 400.0 - 9.0 * PI);
    assert_eq!(faces(sheet), ["1:patch"]);
    // The hole is named by the tool, and the outline as before.
    let names = borders(sheet);
    assert_eq!(names.len(), 5);
    assert!(
        names.iter().any(|name| name.starts_with("patch cut:3:2:")),
        "{names:?}"
    );
    for side in ["L0", "L1", "L2", "L3"] {
        assert!(names.contains(&format!("patch {side}")), "{names:?}");
    }

    for mode in ["all", "internal"] {
        let part = build(&with(&steps, untrim(4, 1, mode))).unwrap();
        close(area(body(&part, 1)), 400.0);
        assert_eq!(borders(body(&part, 1)).len(), 4);
    }
    let rim = names.iter().find(|name| name.contains("cut")).unwrap();
    let rim = edge(1, 1, "patch", rim.strip_prefix("patch ").unwrap());
    let manual =
        |edge: Value| json!({ "kind": "untrim", "id": 4, "mode": "manual", "edges": [edge] });
    let part = build(&with(&steps, manual(rim))).unwrap();
    close(area(body(&part, 1)), 400.0);
    let refused = error(&with(&steps, manual(edge(1, 1, "patch", "L0"))));
    assert!(refused.contains("not of the outline"), "{refused}");
}

#[test]
fn a_piece_is_found_again_when_the_model_changes() {
    let at = |size: f64, center: [f64; 2], radius: f64| [square(1, size), pipe(2, center, radius)];
    let step = trim(3, 1, whole(2), &[]);
    let hole = piece(&at(20.0, [10.0, 10.0], 3.0), &step, 9.0 * PI);
    let rest = piece(&at(20.0, [10.0, 10.0], 3.0), &step, 400.0 - 9.0 * PI);
    // The hole moves away from where it was, and the point of the pick falls outside it.
    let moved = at(50.0, [40.0, 40.0], 2.0);
    let part = build(&with(&moved, trim(3, 1, whole(2), &[hole]))).unwrap();
    close(area(body(&part, 1)), 2500.0 - 4.0 * PI);
    let part = build(&with(&moved, trim(3, 1, whole(2), &[rest]))).unwrap();
    close(area(body(&part, 1)), 4.0 * PI);
}

#[test]
fn a_piece_that_fits_two_is_asked_for_again() {
    // The legs of a staple cut two holes, alike but for where they are.
    let corners = [
        [2.0, -5.0],
        [5.0, -5.0],
        [5.0, 5.0],
        [15.0, 5.0],
        [15.0, -5.0],
        [18.0, -5.0],
        [18.0, 8.0],
        [2.0, 8.0],
    ];
    let outline: Vec<Value> = (0..corners.len())
        .map(|i| json!({ "type": "line", "a": corners[i], "b": corners[(i + 1) % corners.len()] }))
        .collect();
    let staple = json!({ "kind": "extrusion", "id": 2, "operation": "new", "reverse": false,
        "plane": { "origin": [0.0, 14.0, 0.0], "x_dir": [1.0, 0.0, 0.0], "y_dir": [0.0, 0.0, 1.0] },
        "profile": { "outer": { "segs": outline }, "holes": [] }, "sides": [], "depth": 8.0 });
    let steps = [square(1, 20.0), staple];
    let step = trim(3, 1, whole(2), &[]);
    let mut holes = pieces(&steps, &step);
    holes.retain(|(_, area)| (area - 24.0).abs() < 1e-3);
    assert_eq!(holes.len(), 2);
    let part = build(&with(&steps, trim(3, 1, whole(2), &[holes[0].0.clone()]))).unwrap();
    close(area(body(&part, 1)), 376.0);

    let mut between = holes[0].0.clone();
    between.point = [10.0, 10.0, 0.0];
    waits(&with(&steps, trim(3, 1, whole(2), &[between])));
}

#[test]
fn planes_and_sketch_curves_trim() {
    let steps = [square(1, 20.0)];
    // A plane that stands on the middle.
    let plane = json!({ "kind": "frame", "plane": { "origin": [5.0, 0.0, 0.0],
        "x_dir": [0.0, 1.0, 0.0], "y_dir": [0.0, 0.0, 1.0] } });
    let left = piece(&steps, &trim(2, 1, plane.clone(), &[]), 100.0);
    let part = build(&with(&steps, trim(2, 1, plane, &[left]))).unwrap();
    close(area(&part.bodies[0]), 300.0);
    assert_eq!(
        borders(&part.bodies[0]),
        ["patch L0", "patch L1", "patch L2", "patch cut:2"]
    );

    // A line that stops short cuts only once it is run on.
    let short = cut_line([5.0, 8.0], [5.0, 12.0]);
    let refused = error(&with(&steps, trim(2, 1, short.clone(), &[])));
    assert!(refused.contains("right across"), "{refused}");
    let mut long = trim(2, 1, short, &[]);
    long["extendTool"] = json!(true);
    let left = piece(&steps, &long, 100.0);
    long["remove"] = json!([left]);
    close(area(&build(&with(&steps, long)).unwrap().bodies[0]), 300.0);

    // A closed curve cuts a hole exactly.
    let ring = curve(arc("C", [10.0, 10.0], 3.0, 0.0, TAU)["segments"].clone());
    let hole = piece(&steps, &trim(2, 1, ring.clone(), &[]), 9.0 * PI);
    let part = build(&with(&steps, trim(2, 1, ring, &[hole]))).unwrap();
    close(area(&part.bodies[0]), 400.0 - 9.0 * PI);
}

#[test]
fn a_solid_trims_by_all_its_faces() {
    // Lifted off the floor of the box, so that its walls cross the surface.
    let steps = [
        lid(1, &rectangle(0.0, 20.0, 20.0), 4.0),
        solid_box(2, [5.0, 6.0, 8.0]),
    ];
    let corner = piece(&steps, &trim(3, 1, whole(2), &[]), 30.0);
    let part = build(&with(&steps, trim(3, 1, whole(2), &[corner]))).unwrap();
    let sheet = body(&part, 1);
    close(area(sheet), 370.0);
    let cuts: Vec<String> = borders(sheet)
        .into_iter()
        .filter(|name| name.contains("cut"))
        .collect();
    // Each cut by the wall that made it.
    assert_eq!(cuts, ["patch cut:3:2:side:L1", "patch cut:3:2:side:L2"]);
    assert_eq!(body(&part, 2).kind, BodyKind::Solid);
}

#[test]
fn what_falls_apart_becomes_bodies() {
    let steps = [square(1, 20.0)];
    let slot = curve(json!([
        { "type": "line", "a": [6.0, 30.0], "b": [6.0, -5.0] },
        { "type": "line", "a": [6.0, -5.0], "b": [10.0, -5.0] },
        { "type": "line", "a": [10.0, -5.0], "b": [10.0, 30.0] }
    ]));
    let step = trim(2, 1, slot, &[]);
    let middle = piece(&steps, &step, 80.0);
    let left = piece(&steps, &step, 120.0);
    let mut both = step.clone();
    both["remove"] = json!([middle]);
    let part = build(&with(&steps, both)).unwrap();
    assert_eq!(part.bodies.len(), 2);
    // The larger part is the surface still.
    assert_eq!(part.bodies[0].id, 1);
    close(area(&part.bodies[0]), 200.0);
    close(area(&part.bodies[1]), 120.0);
    assert_eq!(part.split_sources.get(&part.bodies[1].id), Some(&1));

    // Pieces that stay side by side are one face again.
    let mut side = step.clone();
    side["remove"] = json!([left]);
    let part = build(&with(&steps, side)).unwrap();
    close(area(&part.bodies[0]), 280.0);
    assert_eq!(faces(&part.bodies[0]), ["1:patch"]);
    assert_eq!(borders(&part.bodies[0]).len(), 4);

    let all: Vec<RegionPick> = pieces(&steps, &step)
        .into_iter()
        .map(|(pick, _)| pick)
        .collect();
    let mut none = step;
    none["remove"] = json!(all);
    let refused = error(&with(&steps, none));
    assert!(refused.contains("Leave at least one"), "{refused}");
}

#[test]
fn the_pieces_of_a_cut_edge_have_names_that_hold() {
    // A bite out of one side cuts it in two.
    let steps = |size: f64| [square(1, size), pipe(2, [10.0, 0.0], 3.0)];
    let bite = piece(&steps(20.0), &trim(3, 1, whole(2), &[]), 4.5 * PI);
    let named = |size: f64| {
        let part = build(&with(
            &steps(size),
            trim(3, 1, whole(2), std::slice::from_ref(&bite)),
        ))
        .unwrap();
        close(area(body(&part, 1)), size * size - 4.5 * PI);
        borders(body(&part, 1))
    };
    let names = named(20.0);
    assert!(names.contains(&"patch L0".to_owned()), "{names:?}");
    assert!(names.contains(&"patch L0:piece:1".to_owned()), "{names:?}");
    assert_eq!(names, named(33.0));
    // Which piece is which does not turn on their sizes.
    let far = |size: f64| {
        let steps = with(
            &with(
                &steps(size),
                trim(3, 1, whole(2), std::slice::from_ref(&bite)),
            ),
            extend(4, &[edge(1, 1, "patch", "L0:piece:1")], "natural", 2.0),
        );
        area(body(&build(&steps).unwrap(), 1)) - (size * size - 4.5 * PI)
    };
    let (small, large) = (far(18.0), far(33.0));
    close(small, 2.0 * 5.0);
    close(large, 2.0 * 20.0);
}

#[test]
fn a_missing_trim_tool_or_edge_waits_for_a_choice() {
    let steps = [square(1, 20.0)];
    let pick = json!({ "faces": [{ "feature": 1, "role": "gone" }], "borders": [], "point": [0.0, 0.0, 0.0] });
    let plane = json!({ "kind": "frame", "plane": { "origin": [5.0, 0.0, 0.0],
        "x_dir": [0.0, 1.0, 0.0], "y_dir": [0.0, 0.0, 1.0] } });
    let mut lost = trim(2, 1, plane, &[]);
    lost["remove"] = json!([pick]);
    for step in [
        trim(2, 1, whole(9), &[]),
        lost,
        extend(2, &[edge(1, 1, "patch", "L9")], "natural", 1.0),
        json!({ "kind": "untrim", "id": 2, "mode": "all",
            "faces": [{ "body": 1, "face": { "feature": 1, "role": "gone" } }] }),
    ] {
        waits(&with(&steps, step));
    }
    let refused = error(&with(&steps, trim(2, 1, whole(1), &[])));
    assert!(
        refused.contains("other than the surface itself"),
        "{refused}"
    );
}

#[test]
fn a_flat_surface_extends_and_keeps_its_names() {
    let steps = [square(1, 20.0)];
    let names = borders(&build(&steps).unwrap().bodies[0]);
    for mode in ["natural", "tangent"] {
        let step = extend(
            2,
            &[edge(1, 1, "patch", "L0"), edge(1, 1, "patch", "L1")],
            mode,
            5.0,
        );
        let part = build(&with(&steps, step)).unwrap();
        close(area(&part.bodies[0]), 625.0);
        assert_eq!(faces(&part.bodies[0]), ["1:patch"]);
        assert_eq!(borders(&part.bodies[0]), names);
    }
    let refused = error(&with(
        &steps,
        extend(2, &[edge(1, 1, "patch", "L0")], "natural", -5.0),
    ));
    assert!(refused.contains("more than zero"), "{refused}");
}

#[test]
fn a_pipe_extends_past_its_rim() {
    let steps = [pipe(2, [0.0, 0.0], 3.0)];
    let role = "side:C";
    let part = build(&steps).unwrap();
    assert_eq!(faces(&part.bodies[0]), [format!("2:{role}")]);
    let part = build(&with(
        &steps,
        extend(3, &[edge(2, 2, role, "end")], "natural", 4.0),
    ))
    .unwrap();
    close(area(&part.bodies[0]), 14.0 * 6.0 * PI);
    // Square to it the rim gets a flange, outside or inside.
    for (distance, size) in [(2.0, 25.0 - 9.0), (-2.0, 9.0 - 1.0)] {
        let step = extend(3, &[edge(2, 2, role, "end")], "perpendicular", distance);
        let part = build(&with(&steps, step)).unwrap();
        close(area(&part.bodies[0]), 60.0 * PI + size * PI);
        assert_eq!(
            faces(&part.bodies[0]),
            [format!("2:{role}"), format!("3:extend:2:{role}:end")]
        );
        assert_eq!(borders(&part.bodies[0]).len(), 2);
    }
}

#[test]
fn walls_that_meet_extend_together_and_apart() {
    let steps = [walls(1, &rectangle(0.0, 10.0, 20.0), 8.0)];
    let side = |i: usize| edge(1, 1, &format!("side:L{i}"), "end");
    let names = borders(&build(&steps).unwrap().bodies[0]);
    let part = build(&with(
        &steps,
        extend(2, &[side(0), side(1), side(2), side(3)], "natural", 2.0),
    ))
    .unwrap();
    close(area(&part.bodies[0]), 600.0);
    assert_eq!(faces(&part.bodies[0]).len(), 4);
    assert_eq!(borders(&part.bodies[0]), names);
    // One wall alone stands out above the others.
    let part = build(&with(&steps, extend(2, &[side(0)], "natural", 2.0))).unwrap();
    close(area(&part.bodies[0]), 500.0);
    assert_eq!(faces(&part.bodies[0]).len(), 4);
    // Square to the walls, the new faces join at the corners.
    let part = build(&with(
        &steps,
        extend(
            2,
            &[side(0), side(1), side(2), side(3)],
            "perpendicular",
            2.0,
        ),
    ))
    .unwrap();
    assert_eq!(faces(&part.bodies[0]).len(), 8);
    let gained = area(&part.bodies[0]) - 480.0;
    assert!(
        (gained - 136.0).abs() < 1e-3 || (gained - 104.0).abs() < 1e-3,
        "{gained}"
    );
}

#[test]
fn surfaces_extended_and_trimmed_by_each_other_stitch() {
    // A floor short of the walls round it, and walls that run below it.
    let steps = [
        walls(1, &rectangle(0.0, 10.0, 10.0), 10.0),
        lid(
            2,
            &[
                line("L0", [2.0, 2.0], [8.0, 2.0]),
                line("L1", [8.0, 2.0], [8.0, 8.0]),
                line("L2", [8.0, 8.0], [2.0, 8.0]),
                line("L3", [2.0, 8.0], [2.0, 2.0]),
            ],
            3.0,
        ),
        lid(3, &rectangle(0.0, 10.0, 10.0), 10.0),
    ];
    let sides: Vec<Value> = (0..4)
        .map(|i| edge(2, 2, "patch", &format!("L{i}")))
        .collect();
    // Past the walls, then back to them.
    let steps = with(&steps, extend(4, &sides, "natural", 4.0));
    let outside = piece(&steps, &trim(5, 2, whole(1), &[]), 96.0);
    let steps = with(&steps, trim(5, 2, whole(1), &[outside]));
    let below = piece(&steps, &trim(6, 1, whole(2), &[]), 120.0);
    let steps = with(&steps, trim(6, 1, whole(2), &[below]));
    let steps = with(&steps, stitch(7, &[1, 2, 3], 0.01));
    let part = build(&steps).unwrap();
    assert_eq!(ids(&part), [1]);
    close(volume(&part.bodies[0]), 700.0);
    assert_eq!(faces(&part.bodies[0]).len(), 6);
}

#[test]
fn an_outline_joined_to_other_faces_stays() {
    let steps = [walls(1, &rectangle(0.0, 10.0, 10.0), 10.0)];
    let step = |mode: &str| {
        json!({ "kind": "untrim", "id": 2, "mode": mode,
        "faces": [{ "body": 1, "face": { "feature": 1, "role": "side:L0" } }] })
    };
    let refused = error(&with(&steps, step("all")));
    assert!(refused.contains("Unstitch the face first"), "{refused}");
    let refused = error(&with(&steps, step("internal")));
    assert!(refused.contains("no holes"), "{refused}");
}

#[test]
fn an_outline_goes_back_to_its_box() {
    // The slanted cut takes a corner off; the box of what is left is the square again.
    let steps = [square(1, 20.0)];
    let slant = json!({ "kind": "trim", "id": 2, "target": 1, "extendTool": true,
        "tool": cut_line([5.0, 0.0], [0.0, 5.0]) });
    let corner = piece(&steps, &slant, 12.5);
    let mut slant = slant;
    slant["remove"] = json!([corner]);
    let steps = with(&steps, slant);
    close(area(&build(&steps).unwrap().bodies[0]), 387.5);
    let part = build(&with(&steps, untrim(3, 1, "external"))).unwrap();
    close(area(&part.bodies[0]), 400.0);
    assert_eq!(borders(&part.bodies[0]).len(), 4);
    // The square fills its box, so there is nothing to put back.
    for mode in ["all", "external"] {
        let refused = error(&[square(1, 20.0), untrim(2, 1, mode)]);
        assert!(refused.contains("nothing to put back"), "{refused}");
    }
}

#[test]
fn faces_and_surfaces_are_offset_beside_their_bodies() {
    let steps = [solid_box(1, [10.0, 20.0, 30.0]), pipe(2, [50.0, 0.0], 3.0)];
    let step = |distance: f64| {
        json!({ "kind": "offset_surface", "id": 3, "bodies": [2],
        "faces": [{ "body": 1, "face": { "feature": 1, "role": "end" } },
            { "body": 1, "face": { "feature": 1, "role": "side:L0" } }],
        "distance": distance })
    };
    let part = build(&with(&steps, step(2.0))).unwrap();
    assert_eq!(part.bodies.len(), 4);
    close(volume(&part.bodies[0]), 6000.0);
    let [pipe, corner] = &part.bodies[2..] else {
        panic!()
    };
    assert_eq!(pipe.id, 3);
    // The normals of a pipe's faces run outward or inward, by how the curve was drawn.
    let pipe_area = area(pipe) / (20.0 * PI);
    assert!((pipe_area - 5.0).abs() < 1e-6 || (pipe_area - 1.0).abs() < 1e-6);
    // The two faces still meet, along a longer edge.
    close(area(corner), 10.0 * 22.0 + 10.0 * 32.0);
    assert_eq!(faces(corner), ["3:offset:1:end", "3:offset:1:side:L0"]);
    assert_eq!(borders(corner).len(), 6);
    // At no distance it copies them.
    let part = build(&with(&steps, step(0.0))).unwrap();
    close(area(&part.bodies[2]), 60.0 * PI);
    let all = json!({ "kind": "offset_surface", "id": 3, "bodies": [1], "distance": 1.0 });
    let refused = error(&with(&steps, all));
    assert!(refused.contains("close a space"), "{refused}");
}

#[test]
fn a_flat_offset_lies_beside_its_face() {
    let steps = [square(1, 20.0)];
    let step = json!({ "kind": "offset_surface", "id": 2, "bodies": [1], "distance": 3.0 });
    let part = build(&with(&steps, step)).unwrap();
    let face = part.bodies[1].planar_face(0).unwrap();
    assert_eq!(face.key.role, "offset:1:patch");
    close(face.frame.origin.z.abs(), 3.0);
    assert_eq!(
        borders(&part.bodies[1]),
        [
            "offset:1:patch L0",
            "offset:1:patch L1",
            "offset:1:patch L2",
            "offset:1:patch L3"
        ]
    );
}

fn plane_at(z: f64) -> Value {
    json!({ "kind": "frame", "plane": { "origin": [0.0, 0.0, z], "x_dir": [1.0, 0.0, 0.0],
        "y_dir": [0.0, 1.0, 0.0] } })
}

#[test]
fn a_surface_of_many_faces_is_trimmed_as_one() {
    let steps = |height: f64| [walls(1, &rectangle(0.0, 10.0, 20.0), height)];
    let top = piece(&steps(8.0), &trim(2, 1, plane_at(5.0), &[]), 180.0);
    assert_eq!(top.faces.len(), 4);
    assert!(top.borders.iter().all(|border| border.border == "end"));
    for height in [8.0, 30.0] {
        let step = trim(2, 1, plane_at(5.0), std::slice::from_ref(&top));
        let part = build(&with(&steps(height), step)).unwrap();
        close(area(&part.bodies[0]), 300.0);
        assert_eq!(faces(&part.bodies[0]).len(), 4);
        let mut names = Vec::new();
        for side in 0..4 {
            names.push(format!("side:L{side} cut:2"));
            names.push(format!("side:L{side} start"));
        }
        assert_eq!(borders(&part.bodies[0]), names);
    }
    // The trimmed edges can be extended back.
    let step = trim(2, 1, plane_at(5.0), &[top]);
    let sides: Vec<Value> = (0..4)
        .map(|i| edge(1, 1, &format!("side:L{i}"), "cut:2"))
        .collect();
    let steps = with(&with(&steps(8.0), step), extend(3, &sides, "natural", 3.0));
    close(area(&build(&steps).unwrap().bodies[0]), 480.0);
}

/// A patch with nothing flat about it: two sides rise, two stay down.
fn hill(id: u32) -> Value {
    let side = |name: &str, plane: Value, a: [f64; 2], b: [f64; 2], c: [f64; 2], d: [f64; 2]| {
        json!({ "name": name, "kind": "sketch", "support": null, "plane": plane,
            "segments": [{ "type": "cubic", "p0": a, "p1": b, "p2": c, "p3": d }] })
    };
    let front = |y: f64| json!({ "origin": [0.0, y, 0.0], "x_dir": [1.0, 0.0, 0.0], "y_dir": [0.0, 0.0, 1.0] });
    let across = |x: f64| json!({ "origin": [x, 0.0, 0.0], "x_dir": [0.0, 1.0, 0.0], "y_dir": [0.0, 0.0, 1.0] });
    let (a, b, c, d) = ([0.0, 0.0], [7.0, 4.0], [13.0, 4.0], [20.0, 0.0]);
    json!({ "kind": "patch", "id": id, "boundary": [
        side("A", front(0.0), a, b, c, d), side("B", across(20.0), a, b, c, d),
        side("C", front(20.0), a, b, c, d), side("D", across(0.0), a, b, c, d) ] })
}

#[test]
fn a_curved_surface_is_trimmed_untrimmed_and_extended() {
    let steps = [
        hill(1),
        json!({ "kind": "surface_extrusion", "id": 2, "plane": { "axis": "XY", "offset": -5.0 },
            "curves": [arc("C", [10.0, 10.0], 3.0, 0.0, TAU)], "depth": 30.0 }),
    ];
    let before = area(&build(&steps).unwrap().bodies[0]);
    let cut = pieces(&steps, &trim(3, 1, whole(2), &[]));
    assert_eq!(cut.len(), 2);
    let hole = cut.iter().min_by(|a, b| a.1.total_cmp(&b.1)).unwrap();
    close(cut[0].1 + cut[1].1, before);
    let trimmed = with(&steps, trim(3, 1, whole(2), std::slice::from_ref(&hole.0)));
    let part = build(&trimmed).unwrap();
    close(area(body(&part, 1)), before - hole.1);
    let face = faces(body(&part, 1))[0]
        .strip_prefix("1:")
        .unwrap()
        .to_owned();
    let part = build(&with(
        &trimmed,
        json!({ "kind": "untrim", "id": 4, "mode": "all",
        "faces": [{ "body": 1, "face": { "feature": 1, "role": face } }] }),
    ))
    .unwrap();
    close(area(body(&part, 1)), before);
    assert_eq!(borders(body(&part, 1)).len(), 4);

    for mode in ["natural", "tangent"] {
        let step = |distance| extend(4, &[edge(1, 1, &face, "A")], mode, distance);
        let part = build(&with(&steps, step(2.0))).unwrap();
        assert!(area(body(&part, 1)) > before + 40.0);
        assert_eq!(borders(body(&part, 1)).len(), 4);
        // A trimmed one is refused in words that say what to do.
        let refused = error(&with(&trimmed, step(2.0)));
        assert!(
            refused.contains("Extend the surface first, then trim it"),
            "{refused}"
        );
    }
}

#[test]
fn a_cone_extends_no_farther_than_its_tip() {
    let steps = [
        json!({ "kind": "surface_revolution", "id": 1, "support": null,
        "plane": { "axis": "XY", "offset": 0.0 },
        "curves": [line("L", [10.0, 0.0], [5.0, 5.0])],
        "axis": { "kind": "line", "a": [0.0, 0.0, 0.0], "b": [0.0, 1.0, 0.0] },
        "startAngle": 0.0, "sweepAngle": 360.0 }),
    ];
    let part = build(&steps).unwrap();
    let name = faces(&part.bodies[0])[0]
        .strip_prefix("1:")
        .unwrap()
        .to_owned();
    let rims: Vec<String> = borders(&part.bodies[0])
        .iter()
        .map(|rim| rim.rsplit(' ').next().unwrap().to_owned())
        .collect();
    let messages: Vec<String> = rims
        .iter()
        .filter_map(|rim| {
            build(&with(
                &steps,
                extend(2, &[edge(1, 1, &name, rim)], "natural", 20.0),
            ))
            .err()
        })
        .collect();
    assert_eq!(messages.len(), 1);
    assert!(
        messages[0].contains("mm at most") || messages[0].contains("smaller distance"),
        "{messages:?}"
    );
}

#[test]
fn a_face_of_a_solid_trims_run_on_or_as_it_is() {
    let steps = [
        lid(1, &rectangle(0.0, 20.0, 20.0), 4.0),
        solid_box(2, [5.0, 6.0, 8.0]),
    ];
    let tool = json!({ "kind": "face", "body": 2, "face": { "feature": 2, "role": "side:L1" } });
    let refused = error(&with(&steps, trim(3, 1, tool.clone(), &[])));
    assert!(refused.contains("right across"), "{refused}");
    let mut step = trim(3, 1, tool, &[]);
    step["extendTool"] = json!(true);
    let left = piece(&steps, &step, 100.0);
    step["remove"] = json!([left]);
    let part = build(&with(&steps, step)).unwrap();
    close(area(body(&part, 1)), 300.0);
    assert!(borders(body(&part, 1)).contains(&"patch cut:3:2:side:L1".to_owned()));
}

#[test]
fn a_preview_says_which_pieces_go() {
    let steps = [square(1, 20.0), pipe(2, [10.0, 10.0], 3.0)];
    let hole = piece(&steps, &trim(3, 1, whole(2), &[]), 9.0 * PI);
    let gone = RegionPick {
        faces: Vec::new(),
        borders: hole.borders.clone(),
        point: hole.point,
    };
    let step: Step = serde_json::from_value(trim(3, 1, whole(2), &[gone, hole])).unwrap();
    let preview = build(&steps).unwrap().preview_sheets(&step).unwrap();
    let removed: Vec<Value> = preview
        .trim_pieces
        .iter()
        .map(|piece| serde_json::to_value(piece).unwrap()["removed"].clone())
        .collect();
    // The pick that is lost takes nothing away, and does not hide what the other one does.
    let hole = preview
        .bodies
        .iter()
        .position(|body| area(body) < 100.0)
        .unwrap();
    assert_eq!(removed[hole], json!(1));
    assert_eq!(removed[1 - hole], Value::Null);
}
