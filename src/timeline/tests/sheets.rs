//! Stitch, Unstitch, Reverse Normal and Thicken.

use std::collections::HashSet;
use std::f64::consts::{PI, TAU};

use serde_json::{Value, json};
use solidcore_record::Vec3;

use crate::timeline::steps::{FaceKey, Step};
use crate::timeline::{BodyId, BodyKind, EdgeKey, ModelBody, Part, open_edges};

pub(super) fn build(steps: &[Value]) -> Result<Part, String> {
    let part = Part::build(
        steps
            .iter()
            .cloned()
            .map(|step| serde_json::from_value::<Step>(step).unwrap())
            .collect(),
    )?;
    for body in &part.bodies {
        let mesh = body.solid.mesh()?;
        assert!(!mesh.triangles.is_empty());
    }
    Ok(part)
}

pub(super) fn error(steps: &[Value]) -> String {
    build(steps).err().expect("should be refused")
}

pub(super) fn line(id: &str, a: [f64; 2], b: [f64; 2]) -> Value {
    json!({ "id": id, "segments": [{ "type": "line", "a": a, "b": b }] })
}

/// The sides of a `width` by `depth` rectangle, its corner at `x`, 0.
pub(super) fn rectangle(x: f64, width: f64, depth: f64) -> [Value; 4] {
    let corners = [[x, 0.0], [x + width, 0.0], [x + width, depth], [x, depth]];
    [0, 1, 2, 3].map(|i| line(&format!("L{i}"), corners[i], corners[(i + 1) % 4]))
}

pub(super) fn walls(id: u32, curves: &[Value], height: f64) -> Value {
    json!({ "kind": "surface_extrusion", "id": id, "plane": { "axis": "XY", "offset": 0.0 },
        "curves": curves, "depth": height })
}

/// A flat lid over `curves` at `z`.
pub(super) fn lid(id: u32, curves: &[Value], z: f64) -> Value {
    let boundary: Vec<Value> = curves
        .iter()
        .map(|curve| {
            json!({ "name": curve["id"], "kind": "sketch", "support": null,
                "plane": { "axis": "XY", "offset": z }, "segments": curve["segments"] })
        })
        .collect();
    json!({ "kind": "patch", "id": id, "boundary": boundary })
}

pub(super) fn stitch(id: u32, bodies: &[BodyId], tolerance: f64) -> Value {
    json!({ "kind": "stitch", "id": id, "bodies": bodies, "tolerance": tolerance })
}

/// Four walls, a floor and a lid, stitched as operation 4 unless `tolerance` is none.
fn case(height: f64, gap: f64, tolerance: f64) -> Vec<Value> {
    let sides = rectangle(0.0, 10.0, 10.0);
    vec![
        walls(1, &sides, height),
        lid(2, &sides, 0.0),
        lid(3, &sides, height + gap),
        stitch(4, &[1, 2, 3], tolerance),
    ]
}

pub(super) fn solid_box(id: u32, size: [f64; 3]) -> Value {
    let outline = rectangle(0.0, size[0], size[1]).map(|side| side["segments"][0].clone());
    let sides: Vec<Value> = outline
        .iter()
        .enumerate()
        .map(|(i, side)| json!({ "id": format!("L{i}"), "a": side["a"], "b": side["b"] }))
        .collect();
    json!({ "kind": "extrusion", "id": id, "plane": { "axis": "XY", "offset": 0.0 },
        "profile": { "outer": { "segs": outline }, "holes": [] }, "sides": sides,
        "depth": size[2], "operation": "new", "reverse": false })
}

pub(super) fn volume(body: &ModelBody) -> f64 {
    assert_eq!(body.kind, BodyKind::Solid);
    body.solid.volume().unwrap()
}

pub(super) fn area(body: &ModelBody) -> f64 {
    body.solid.body.area(1e-8).unwrap()
}

pub(super) fn close(value: f64, expected: f64) {
    assert!((value - expected).abs() < 1e-3, "{value} is not {expected}");
}

pub(super) fn ids(part: &Part) -> Vec<BodyId> {
    part.bodies.iter().map(|body| body.id).collect()
}

/// The names of the faces, each of which must name only its face.
pub(super) fn faces(body: &ModelBody) -> Vec<String> {
    let mut names: Vec<String> = body
        .face_keys()
        .into_iter()
        .map(|key| {
            let key = key.expect("a face has no name");
            format!("{}:{}", key.feature, key.role)
        })
        .collect();
    names.sort();
    assert_eq!(names.iter().collect::<HashSet<_>>().len(), names.len());
    names
}

/// The names of the open edges, each of which must name only its edge.
pub(super) fn borders(body: &ModelBody) -> Vec<String> {
    let (record, _) = body.solid.body.to_record().unwrap();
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

pub(super) fn key(feature: u32, role: &str) -> FaceKey {
    FaceKey {
        feature,
        role: role.into(),
        place: Default::default(),
    }
}

/// The way the flat face `name` faces: by the kernel, and by the frame a sketch on it takes.
pub(super) fn normal(body: &ModelBody, name: &FaceKey) -> [f64; 3] {
    let index = body.face_index(name).expect("the face is not named");
    let (_, order) = body.solid.body.to_record().unwrap();
    let normal: Vec3 = body
        .solid
        .body
        .face_plane_normal(&order, index)
        .unwrap()
        .expect("the face is not flat")
        .value
        .into();
    let frame = body.planar_face(index).unwrap().frame;
    let up = crate::timeline::cross(frame.x, frame.y);
    assert!(
        crate::timeline::dot(up, normal) > 0.999,
        "the frame is over"
    );
    [normal.x, normal.y, normal.z].map(|v| v.round() + 0.0)
}

#[test]
fn surfaces_that_close_become_a_solid_that_keeps_their_names() {
    for height in [10.0, 25.0] {
        let part = build(&case(height, 0.0, 0.01)).unwrap();
        assert_eq!(ids(&part), [1]);
        close(volume(&part.bodies[0]), 100.0 * height);
        assert_eq!(
            faces(&part.bodies[0]),
            [
                "1:side:L0",
                "1:side:L1",
                "1:side:L2",
                "1:side:L3",
                "2:patch",
                "3:patch"
            ]
        );
        assert_eq!(normal(&part.bodies[0], &key(3, "patch")), [0.0, 0.0, 1.0]);
        assert_eq!(normal(&part.bodies[0], &key(2, "patch")), [0.0, 0.0, -1.0]);
        // A solid's edges are named by their faces, whichever surfaces those are from.
        let mut rounded = case(height, 0.0, 0.01);
        rounded.push(json!({ "kind": "fillet", "id": 5, "tangentChain": false,
            "parameters": { "type": "constant", "radius": 1.0 },
            "edges": [{ "body": 1, "edge": { "faces": [
                { "feature": 1, "role": "side:L0" }, { "feature": 3, "role": "patch" }] } }] }));
        let part = build(&rounded).unwrap();
        close(
            volume(&part.bodies[0]),
            100.0 * height - 10.0 * (1.0 - PI / 4.0),
        );
    }
}

#[test]
fn the_tolerance_decides_whether_a_gap_closes() {
    let part = build(&case(10.0, 0.05, 0.1)).unwrap();
    assert_eq!(ids(&part), [1]);
    assert!((volume(&part.bodies[0]) - 1000.0).abs() < 6.0);

    let part = build(&case(10.0, 0.05, 0.01)).unwrap();
    assert_eq!(ids(&part), [1, 3]);
    assert!(part.bodies.iter().all(|b| b.kind == BodyKind::Surface));
    assert_eq!(
        borders(&part.bodies[0]),
        ["side:L0 end", "side:L1 end", "side:L2 end", "side:L3 end"]
    );
    assert_eq!(
        borders(&part.bodies[1]),
        ["patch L0", "patch L1", "patch L2", "patch L3"]
    );
}

#[test]
fn a_case_that_closes_beside_loose_surfaces_becomes_a_solid() {
    let mut steps = case(10.0, 0.0, 0.01);
    steps.pop();
    let far = rectangle(40.0, 5.0, 5.0);
    steps.push(lid(7, &far, 0.0));
    steps.push(stitch(8, &[7, 3, 1, 2], 0.01));
    let part = build(&steps).unwrap();
    assert_eq!(ids(&part), [3, 7]);
    close(volume(&part.bodies[0]), 1000.0);
    assert_eq!(part.bodies[1].kind, BodyKind::Surface);
    close(area(&part.bodies[1]), 25.0);
}

#[test]
fn two_cases_stitched_at_once_are_two_solids() {
    let mut steps = Vec::new();
    for (first, x) in [(1, 0.0), (11, 30.0)] {
        let sides = rectangle(x, 10.0, 10.0);
        steps.push(walls(first, &sides, 10.0));
        steps.push(lid(first + 1, &sides, 0.0));
        steps.push(lid(first + 2, &sides, 10.0));
    }
    steps.push(stitch(20, &[11, 1, 2, 12, 3, 13], 0.01));
    let part = build(&steps).unwrap();
    assert_eq!(ids(&part), [1, 11]);
    for body in &part.bodies {
        close(volume(body), 1000.0);
    }
    assert!(faces(&part.bodies[1]).contains(&"11:side:L0".to_string()));
}

#[test]
fn surfaces_attached_to_a_closed_case_are_refused() {
    let mut steps = case(10.0, 0.0, 0.01);
    steps.pop();
    steps.push(walls(7, &[line("fin", [10.0, 0.0], [20.0, 0.0])], 10.0));
    steps.push(stitch(8, &[1, 2, 3, 7], 0.01));
    let error = error(&steps);
    assert!(error.contains("Leave out those attached"), "{error}");
}

#[test]
fn a_copied_surface_stitches_to_its_original() {
    // Half a tube and its copy turned about: every name of one is a name of the other.
    let half = json!({ "id": "arc", "segments": [{ "type": "arc", "center": [0.0, 0.0],
        "radius": 5.0, "start": 0.0, "sweep": PI }] });
    let turn = json!({ "kind": "mirror", "id": 2, "object": "bodies", "bodies": [1],
        "plane": { "kind": "datum", "axis": "XZ" }, "operation": "new" });
    let copied = build(&[walls(1, std::slice::from_ref(&half), 8.0), turn.clone()]).unwrap();
    let both = ids(&copied);
    assert_eq!(both.len(), 2);
    let part = build(&[walls(1, &[half], 8.0), turn, stitch(3, &both, 0.01)]).unwrap();
    assert_eq!(part.bodies.len(), 1);
    close(area(&part.bodies[0]), TAU * 5.0 * 8.0);
    assert_eq!(faces(&part.bodies[0]).len(), 2);
}

#[test]
fn stitch_refuses_what_it_cannot_join() {
    let sides = rectangle(0.0, 10.0, 10.0);
    let far = rectangle(40.0, 5.0, 5.0);
    let apart = [
        lid(1, &sides, 0.0),
        lid(2, &far, 0.0),
        solid_box(3, [1.0, 1.0, 1.0]),
    ];
    let with = |step: Value| error(&[&apart[..], &[step]].concat());
    assert!(with(stitch(4, &[1, 2], 0.01)).contains("No edges of these surfaces meet"));
    assert!(with(stitch(4, &[1, 3], 0.01)).contains("Body #3 is a solid"));
    assert!(with(stitch(4, &[], 0.01)).contains("Select surfaces"));
    assert!(with(stitch(4, &[1, 1], 0.01)).contains("only be selected once"));
    assert!(with(stitch(4, &[1, 2], 0.0)).contains("The tolerance must be"));
}

fn unstitch(id: u32, bodies: &[BodyId], faces: &[(BodyId, &str)]) -> Value {
    let faces: Vec<Value> = faces
        .iter()
        .map(|(body, role)| json!({ "body": body, "face": { "feature": 1, "role": role } }))
        .collect();
    json!({ "kind": "unstitch", "id": id, "bodies": bodies, "faces": faces })
}

#[test]
fn a_box_comes_apart_into_six_faces_and_goes_together_again() {
    let apart = [solid_box(1, [10.0, 20.0, 30.0]), unstitch(2, &[1], &[])];
    let part = build(&apart).unwrap();
    let pieces = ids(&part);
    assert_eq!(pieces.len(), 6);
    assert_eq!(pieces[0], 1);
    for body in &part.bodies {
        assert_eq!(body.kind, BodyKind::Surface);
        assert_eq!(borders(body).len(), 4);
        if body.id != 1 {
            assert_eq!(part.split_sources[&body.id], 1);
        }
    }
    close(part.bodies.iter().map(area).sum(), 2200.0);
    let [first, last] = apart;
    let part = build(&[first, last, stitch(3, &pieces, 0.01)]).unwrap();
    assert_eq!(ids(&part), [1]);
    close(volume(&part.bodies[0]), 6000.0);
    assert_eq!(
        faces(&part.bodies[0]),
        [
            "1:end",
            "1:side:L0",
            "1:side:L1",
            "1:side:L2",
            "1:side:L3",
            "1:start"
        ]
    );
}

#[test]
fn a_face_taken_off_leaves_edges_named_after_it() {
    for size in [[10.0, 20.0, 30.0], [4.0, 5.0, 6.0]] {
        let part = build(&[
            solid_box(1, size),
            unstitch(2, &[], &[(1, "end"), (1, "side:L0")]),
        ])
        .unwrap();
        assert_eq!(part.bodies.len(), 3);
        assert_eq!(part.bodies[0].id, 1);
        assert_eq!(faces(&part.bodies[0]).len(), 4);
        assert_eq!(
            borders(&part.bodies[0]),
            [
                "side:L1 by:1:end",
                "side:L1 by:1:side:L0",
                "side:L2 by:1:end",
                "side:L3 by:1:end",
                "side:L3 by:1:side:L0",
                "start by:1:side:L0"
            ]
        );
        assert_eq!(faces(&part.bodies[1]), ["1:end"]);
        assert_eq!(faces(&part.bodies[2]), ["1:side:L0"]);
        close(area(&part.bodies[1]), size[0] * size[1]);
    }
    // The two ends taken off leave one band; two walls across leave two pieces.
    let band = build(&[
        solid_box(1, [1.0, 2.0, 3.0]),
        unstitch(2, &[], &[(1, "start"), (1, "end")]),
    ])
    .unwrap();
    assert_eq!(band.bodies.len(), 3);
    let sides = rectangle(0.0, 10.0, 10.0);
    let open = [
        walls(1, &sides, 5.0),
        unstitch(2, &[], &[(1, "side:L0"), (1, "side:L2")]),
    ];
    assert_eq!(build(&open).unwrap().bodies.len(), 4);
}

#[test]
fn a_face_that_is_gone_stops_only_its_unstitch() {
    let steps = [solid_box(1, [1.0, 2.0, 3.0]), unstitch(2, &[], &[(1, "x")])];
    let (part, failure) = Part::replay(
        steps
            .iter()
            .cloned()
            .map(|step| serde_json::from_value(step).unwrap())
            .collect(),
    );
    assert_eq!(failure, None);
    let part = part.unwrap();
    assert_eq!(part.blocked_fillets, [2]);
    close(volume(&part.bodies[0]), 6.0);
    let sides = rectangle(0.0, 1.0, 1.0);
    let single = error(&[lid(1, &sides, 0.0), unstitch(2, &[1], &[])]);
    assert!(single.contains("a single face already"), "{single}");
}

#[test]
fn a_reversed_surface_faces_the_other_way() {
    let sides = rectangle(0.0, 10.0, 10.0);
    let bent = walls(1, &sides[..2], 5.0);
    let reverse = |id: u32| json!({ "kind": "reverse_normal", "id": id, "bodies": [1] });
    let wall = key(1, "side:L0");
    let before = build(std::slice::from_ref(&bent)).unwrap();
    let once = build(&[bent.clone(), reverse(2)]).unwrap();
    let twice = build(&[bent, reverse(2), reverse(3)]).unwrap();
    let way = normal(&before.bodies[0], &wall);
    assert_eq!(normal(&once.bodies[0], &wall), way.map(|value| 0.0 - value));
    assert_eq!(normal(&twice.bodies[0], &wall), way);
    assert_eq!(borders(&once.bodies[0]), borders(&before.bodies[0]));
    let solid = [solid_box(1, [1.0, 1.0, 1.0]), reverse(2)];
    assert!(error(&solid).contains("always faces outward"));
}

fn thicken(id: u32, thickness: f64, more: Value) -> Value {
    let mut step = json!({ "kind": "thicken", "id": id, "bodies": [1], "thickness": thickness,
        "operation": "new" });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn heights(body: &ModelBody) -> [f64; 2] {
    let ([_, _, low], [_, _, high]) = body.solid.body.bounds().unwrap();
    [low, high].map(|value| (value * 1e6).round() / 1e6 + 0.0)
}

#[test]
fn a_surface_gets_a_thickness_to_either_side_or_to_both() {
    for width in [10.0, 14.0] {
        let flat = lid(1, &rectangle(0.0, width, 20.0), 0.0);
        let mut reached = Vec::new();
        for (thickness, symmetric) in [(2.0, false), (-2.0, false), (2.0, true)] {
            let more = json!({ "symmetric": symmetric });
            let part = build(&[flat.clone(), thicken(2, thickness, more)]).unwrap();
            // The surface stays.
            assert_eq!(ids(&part), [1, 2]);
            close(volume(&part.bodies[1]), width * 40.0);
            assert_eq!(
                faces(&part.bodies[1]),
                [
                    "2:edge:1:patch:L0",
                    "2:edge:1:patch:L1",
                    "2:edge:1:patch:L2",
                    "2:edge:1:patch:L3",
                    "2:offset:1:patch",
                    "2:sheet:1:patch"
                ]
            );
            let [low, high] = heights(&part.bodies[1]);
            close(high - low, 2.0);
            reached.push(low);
            // A sketch can stand on the plate, facing out of it.
            normal(&part.bodies[1], &key(2, "offset:1:patch"));
            normal(&part.bodies[1], &key(2, "edge:1:patch:L0"));
        }
        reached.sort_by(f64::total_cmp);
        assert_eq!(reached, [-2.0, -1.0, 0.0]);
    }
}

#[test]
fn a_bent_surface_thickens_with_a_sharp_corner() {
    let sides = rectangle(0.0, 10.0, 10.0);
    let part = build(&[walls(1, &sides[..2], 20.0), thicken(2, 1.0, json!({}))]).unwrap();
    let inside = 20.0 * (10.0 + 10.0 - 1.0);
    let outside = 20.0 * (10.0 + 10.0 + 1.0);
    let made = volume(&part.bodies[1]);
    assert!((made - inside).abs() < 1e-3 || (made - outside).abs() < 1e-3);
    assert_eq!(faces(&part.bodies[1]).len(), 10);
}

#[test]
fn a_bent_surface_thickens_to_both_sides_under_the_same_names() {
    let sides = rectangle(0.0, 10.0, 10.0);
    let names = |more: Value| {
        let part = build(&[walls(1, &sides[..3], 20.0), thicken(2, 1.0, more)]).unwrap();
        (faces(&part.bodies[1]), volume(&part.bodies[1]))
    };
    let (one, _) = names(json!({}));
    let (both, made) = names(json!({ "symmetric": true }));
    assert_eq!(one, both);
    assert_eq!(one.len(), 3 + 3 + 8);
    close(made, 30.0 * 20.0);
}

#[test]
fn the_walls_of_a_cavity_come_apart_only_with_the_whole_body() {
    let mut hole = solid_box(2, [10.0, 10.0, 10.0]);
    hole["plane"] = json!({ "origin": [5.0, 5.0, 15.0], "x_dir": [1.0, 0.0, 0.0],
        "y_dir": [0.0, 1.0, 0.0] });
    hole["operation"] = json!("cut");
    hole["target"] = json!(1);
    let hollow = [solid_box(1, [20.0, 20.0, 20.0]), hole];
    let part = build(&hollow).unwrap();
    close(volume(&part.bodies[0]), 7000.0);
    let walls: Vec<Value> = part.bodies[0]
        .face_keys()
        .into_iter()
        .flatten()
        .filter(|key| key.feature == 2)
        .map(|face| json!({ "body": 1, "face": face }))
        .collect();
    assert_eq!(walls.len(), 6);
    let on = |step: Value| error(&[&hollow[..], &[step]].concat());
    let more = json!({ "bodies": [], "faces": walls });
    assert!(on(thicken(3, 1.0, more)).contains("Leave one of them out"));
    let taken = json!({ "kind": "unstitch", "id": 3, "bodies": [], "faces": [walls[0]] });
    assert!(on(taken).contains("has a cavity"));

    let more = json!({ "bodies": [], "faces": walls[..5] });
    let part = build(&[&hollow[..], &[thicken(3, 1.0, more)]].concat()).unwrap();
    assert!(volume(&part.bodies[1]) > 400.0);
    let part = build(&[&hollow[..], &[unstitch(3, &[1], &[])]].concat()).unwrap();
    assert_eq!(part.bodies.len(), 12);
}

#[test]
fn faces_of_a_solid_thicken_into_a_plate_or_onto_the_solid() {
    let on = |faces: Value, operation: &str| {
        thicken(
            2,
            2.0,
            json!({ "bodies": [], "faces": faces, "operation": operation,
                "target": (operation != "new").then_some(1) }),
        )
    };
    let end = json!([{ "body": 1, "face": { "feature": 1, "role": "end" } }]);
    let cube = solid_box(1, [10.0, 10.0, 10.0]);
    let part = build(&[cube.clone(), on(end.clone(), "new")]).unwrap();
    close(volume(&part.bodies[0]), 1000.0);
    close(volume(&part.bodies[1]), 200.0);
    assert_eq!(heights(&part.bodies[1]), [10.0, 12.0]);
    assert!(faces(&part.bodies[1]).contains(&"2:edge:1:end:by:1:side:L0".to_string()));

    let part = build(&[cube.clone(), on(end, "join")]).unwrap();
    assert_eq!(ids(&part), [1]);
    close(volume(&part.bodies[0]), 1200.0);

    // Two faces that do not touch make two plates.
    let both = json!([{ "body": 1, "face": { "feature": 1, "role": "end" } },
        { "body": 1, "face": { "feature": 1, "role": "start" } }]);
    let part = build(&[cube.clone(), on(both.clone(), "new")]).unwrap();
    assert_eq!(part.bodies.len(), 3);
    let part = build(&[cube, on(both, "join")]).unwrap();
    close(volume(&part.bodies[0]), 1400.0);
}

#[test]
fn a_thickened_surface_cuts_a_solid_and_names_the_cut() {
    let across = json!({ "kind": "surface_extrusion", "id": 2,
        "plane": { "axis": "XY", "offset": 6.0 }, "depth": 20.0,
        "curves": [line("cut", [-5.0, 4.0], [15.0, 4.0])] });
    for size in [10.0, 12.0] {
        let cut = thicken(
            3,
            1.0,
            json!({ "bodies": [2], "symmetric": true, "operation": "cut", "target": 1 }),
        );
        let part = build(&[solid_box(1, [size, size, size]), across.clone(), cut]).unwrap();
        assert_eq!(ids(&part), [1, 2]);
        close(volume(&part.bodies[0]), size.powi(3) - size * (size - 6.0));
        let names = faces(&part.bodies[0]);
        for name in [
            "3:sheet:2:side:cut",
            "3:offset:2:side:cut",
            "3:edge:2:side:cut:start",
        ] {
            assert!(names.contains(&name.to_string()), "{names:?}");
        }
    }
}

#[test]
fn thicken_refuses_what_has_no_side() {
    let flat = lid(1, &rectangle(0.0, 5.0, 5.0), 0.0);
    assert!(error(&[flat.clone(), thicken(2, 0.0, json!({}))]).contains("must not be zero"));
    let none = thicken(2, 1.0, json!({ "bodies": [] }));
    assert!(error(&[flat.clone(), none]).contains("Select surfaces or faces"));
    let whole = [solid_box(1, [1.0, 1.0, 1.0]), thicken(2, 1.0, json!({}))];
    assert!(error(&whole).contains("not all of them"));
    let onto = thicken(2, 1.0, json!({ "operation": "join", "target": 1 }));
    assert!(error(&[flat, onto]).contains("works on solids only"));
}

#[test]
fn a_surface_too_bent_for_the_thickness_is_refused_in_plain_words() {
    let half = json!({ "id": "arc", "segments": [{ "type": "arc", "center": [0.0, 0.0],
        "radius": 5.0, "start": 0.0, "sweep": PI }] });
    let round = walls(1, &[half], 4.0);
    let sides =
        [6.0, -6.0].map(|thickness| build(&[round.clone(), thicken(2, thickness, json!({}))]));
    let refused: Vec<String> = sides.into_iter().filter_map(Result::err).collect();
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert!(refused[0].contains("bends too sharply"), "{refused:?}");
    let both = error(&[round, thicken(2, 11.0, json!({ "symmetric": true }))]);
    assert!(both.contains("bends too sharply"), "{both}");
}
