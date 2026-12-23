//! Smooth patches, Ruled, and Loft and Sweep as surfaces.

use std::collections::HashSet;
use std::f64::consts::{FRAC_PI_2, PI, TAU};

use serde_json::{Value, json};
use solidcore_ops::continuity::ContinuityTolerances;

use crate::timeline::steps::{EdgeKey, Step};
use crate::timeline::{BodyKind, ModelBody, open_edges};

use super::sheets::{area, build, error, lid, line, rectangle, solid_box, stitch, walls};
use super::surface_create::{arc, borders, faces, side};

fn close(value: f64, expected: f64, within: f64) {
    assert!(
        (value - expected).abs() <= within,
        "{value} is not {expected}"
    );
}

fn front(y: f64) -> Value {
    json!({ "origin": [0.0, y, 0.0], "x_dir": [1.0, 0.0, 0.0], "y_dir": [0.0, 0.0, 1.0] })
}

fn level(z: f64) -> Value {
    json!({ "axis": "XY", "offset": z })
}

/// A hill over a square of 20.
pub(super) fn hill() -> Value {
    let bend = |name: &str, plane: Value| {
        json!({ "name": name, "kind": "sketch", "support": null, "plane": plane, "segments": [
            { "type": "cubic", "p0": [0.0, 0.0], "p1": [7.0, 4.0], "p2": [13.0, 4.0],
              "p3": [20.0, 0.0] }] })
    };
    let across = |x: f64| json!({ "origin": [x, 0.0, 0.0], "x_dir": [0.0, 1.0, 0.0], "y_dir": [0.0, 0.0, 1.0] });
    json!({ "kind": "patch", "id": 1, "boundary": [
        bend("A", front(0.0)), bend("B", across(20.0)), bend("C", front(20.0)),
        bend("D", across(0.0)) ] })
}

/// A quarter of a pipe of radius 12 along Y.
pub(super) fn vault() -> Value {
    json!({ "kind": "surface_extrusion", "id": 1, "plane": front(-5.0),
        "curves": [arc("C", [10.0, -5.0], 12.0, 0.2, 2.7)], "depth": 30.0, "reverse": true })
}

/// `base` with a hole through `corners`, cut by surface 2 as step 3; and the hole's edges.
pub(super) fn holed(base: Value, corners: &[[f64; 2]]) -> (Vec<Value>, Vec<Value>) {
    let count = corners.len();
    let sides: Vec<Value> = (0..count)
        .map(|i| line(&format!("K{i}"), corners[i], corners[(i + 1) % count]))
        .collect();
    let mut steps = vec![base, walls(2, &sides, 30.0)];
    let trim = |remove: Value| {
        json!({ "kind": "trim", "id": 3, "target": 1, "tool": { "kind": "body", "body": 2 },
            "extendTool": false, "remove": remove })
    };
    let step: Step = serde_json::from_value(trim(json!([]))).unwrap();
    let preview = build(&steps).unwrap().preview_sheets(&step).unwrap();
    let pieces = serde_json::to_value(&preview.trim_pieces).unwrap();
    let hole = (0..preview.bodies.len())
        .min_by(|&a, &b| area(&preview.bodies[a]).total_cmp(&area(&preview.bodies[b])))
        .unwrap();
    steps.push(trim(json!([pieces[hole]["pick"]])));
    let part = build(&steps).unwrap();
    let body = &part.bodies[0];
    let edges = open_keys(body)
        .into_iter()
        .filter(|key| matches!(key, EdgeKey::Border { border, .. } if border.contains("cut")))
        .map(|key| json!({ "kind": "edge", "body": 1, "edge": key }))
        .collect();
    (steps, edges)
}

fn open_keys(body: &ModelBody) -> Vec<EdgeKey> {
    let (record, _) = body.solid.body.to_record().unwrap();
    let keys = body.edge_keys(&record);
    open_edges(&record)
        .into_iter()
        .map(|edge| keys[edge].clone().expect("an open edge has a name"))
        .collect()
}

pub(super) fn patch(id: u32, edges: &[Value], continuity: &[&str], weight: f64) -> Value {
    let boundary: Vec<Value> = edges
        .iter()
        .zip(continuity.iter().cycle())
        .map(|(edge, continuity)| {
            let mut side = edge.clone();
            side["continuity"] = json!(continuity);
            side["weight"] = json!(weight);
            side
        })
        .collect();
    json!({ "kind": "patch", "id": id, "boundary": boundary })
}

/// The least continuity of the seams between faces of a body: 0 to 4.
fn seams(body: &ModelBody) -> Vec<usize> {
    let base = &body.solid.body;
    let (record, order) = base.to_record().unwrap();
    let shared: Vec<usize> = (0..record.edges.len())
        .filter(|&edge| record.edges[edge].uses.len() == 2)
        .collect();
    let report = base
        .continuity_report(
            &order,
            &shared,
            33,
            ContinuityTolerances {
                gap_mm: 1e-3,
                angle_rad: 1e-3,
                curvature_per_mm: 1e-3,
                curvature_change_per_mm2: 1.0,
                curvature_change_rate_per_mm3: 1.0,
            },
        )
        .unwrap();
    assert!(report.unmeasured.is_empty());
    report
        .seams
        .iter()
        .map(|seam| seam.order_at_stations.expect("the faces should meet"))
        .collect()
}

fn stitched(steps: &[Value], patch: Value) -> ModelBody {
    let mut steps = steps.to_vec();
    steps.extend([patch, stitch(5, &[1, 4], 0.01)]);
    let mut part = build(&steps).unwrap();
    let place = part.bodies.iter().position(|body| body.id == 1).unwrap();
    part.bodies.swap_remove(place)
}

pub(super) const SKEW: [[f64; 2]; 4] = [[6.0, 7.0], [14.0, 5.0], [12.0, 14.0], [7.0, 12.0]];

#[test]
fn a_smooth_patch_leaves_its_faces_tangent_to_them() {
    for (name, base) in [("hill", hill()), ("vault", vault())] {
        let (steps, edges) = holed(base, &SKEW);
        assert_eq!(edges.len(), 4, "{name}");
        let body = stitched(&steps, patch(4, &edges, &["g1"], 1.0));
        let orders = seams(&body);
        assert_eq!(orders.len(), 4, "{name}");
        assert!(orders.iter().all(|&order| order >= 1), "{name}: {orders:?}");
        // A patch that only touches the faces meets them at an angle.
        let body = stitched(&steps, patch(4, &edges, &["g0"], 1.0));
        let plain = seams(&body);
        assert!(plain.contains(&0), "{name}: {plain:?}");
        // The names are those of the curves round it, as of a plain patch.
        let mut named = Vec::new();
        for continuity in ["g0", "g1"] {
            let mut steps = steps.clone();
            steps.push(patch(4, &edges, &[continuity], 1.0));
            let part = build(&steps).unwrap();
            let made = part.bodies.iter().find(|body| body.id == 4).unwrap();
            assert_eq!(borders(made).len(), 4);
            named.push((borders(made), faces(made)));
        }
        assert_eq!(named[0], named[1]);
    }
}

#[test]
fn a_patch_keeps_the_curvature_across_two_sides() {
    let square = [[7.0, 7.0], [13.0, 7.0], [13.0, 13.0], [7.0, 13.0]];
    let (steps, edges) = holed(vault(), &square);
    let body = stitched(&steps, patch(4, &edges, &["g2", "g0"], 1.0));
    assert!(seams(&body).iter().filter(|&&order| order >= 2).count() >= 2);
    let refused = |continuity: &[&str], weight: f64| {
        let mut steps = steps.clone();
        steps.push(patch(4, &edges, continuity, weight));
        error(&steps)
    };
    assert!(refused(&["g2"], 1.0).contains("two opposite sides only"));
    assert!(refused(&["g1"], 9.0).contains("The weight must be between"));
}

#[test]
fn the_weight_changes_a_smooth_patch() {
    let (steps, edges) = holed(hill(), &SKEW);
    let made = |weight: f64| {
        let mut steps = steps.clone();
        steps.push(patch(4, &edges, &["g1"], weight));
        let part = build(&steps).unwrap();
        area(part.bodies.iter().find(|body| body.id == 4).unwrap())
    };
    assert!((made(0.3) - made(1.0)).abs() > 1e-4);
}

#[test]
fn a_smooth_patch_that_cannot_be_says_why() {
    // The walls of a box meet at right angles.
    let steps = [walls(1, &rectangle(0.0, 10.0, 10.0), 10.0)];
    let edge = |k: usize| {
        json!({ "kind": "edge", "body": 1, "edge": { "face": { "feature": 1,
            "role": format!("side:L{k}") }, "border": "end" } })
    };
    let top: Vec<Value> = (0..4).map(edge).collect();
    let refused = |patch: Value| {
        let mut steps = steps.to_vec();
        steps.push(patch);
        error(&steps)
    };
    let corner = refused(patch(2, &top, &["g1"], 1.0));
    assert!(corner.contains("meet at 90.0°"), "{corner}");
    let one = refused(patch(2, &top, &["g1", "g0", "g0", "g0"], 1.0));
    assert!(one.contains("Choose G0 for side 1"), "{one}");

    let curve = side("S", &line("", [0.0, 0.0], [10.0, 0.0]), level(10.0));
    let mut mixed = top.clone();
    mixed[0] = curve;
    let sketch = refused(patch(2, &mixed, &["g1"], 1.0));
    assert!(sketch.contains("has no face to run on from"), "{sketch}");

    // Of three sides one can be smooth.
    let (steps, edges) = holed(hill(), &[[6.0, 6.0], [14.0, 8.0], [9.0, 14.0]]);
    let mut three = steps.clone();
    three.push(patch(4, &edges, &["g1"], 1.0));
    let refused = error(&three);
    assert!(refused.contains("Only one side of three"), "{refused}");
    for smooth in 0..3 {
        let mut continuity = ["g0"; 3];
        continuity[smooth] = "g1";
        let orders = seams(&stitched(&steps, patch(4, &edges, &continuity, 1.0)));
        assert!(orders.iter().any(|&order| order >= 1), "{orders:?}");
    }

    let five: Vec<[f64; 2]> = (0..5)
        .map(|k| f64::from(k) * TAU / 5.0)
        .map(|turn| [10.0 + 4.0 * turn.cos(), 10.0 + 4.0 * turn.sin()])
        .collect();
    let (mut steps, edges) = holed(hill(), &five);
    steps.push(patch(4, &edges, &["g1"], 1.0));
    assert!(error(&steps).contains("this loop has 5"));
}

fn ruled(id: u32, edges: &[Value], mode: &str, distance: f64, more: Value) -> Value {
    let mut step = json!({ "kind": "ruled", "id": id, "edges": edges, "mode": mode,
        "distance": distance });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn floor_edges(count: usize) -> Vec<Value> {
    (0..count)
        .map(|k| {
            json!({ "kind": "edge", "body": 1, "edge": { "face": { "feature": 1,
                "role": "patch" }, "border": format!("L{k}") } })
        })
        .collect()
}

fn last(steps: &[Value]) -> ModelBody {
    build(steps).unwrap().bodies.pop().unwrap()
}

#[test]
fn ruled_strips_stand_on_edges_and_meet_at_corners() {
    let floor = lid(1, &rectangle(0.0, 10.0, 6.0), 0.0);
    let made = |count: usize, mode: &str, distance: f64, more: Value| {
        last(&[
            floor.clone(),
            ruled(2, &floor_edges(count), mode, distance, more),
        ])
    };
    // On from the floor, one strip and a whole frame with mitered corners.
    let one = made(1, "tangent", 2.0, json!({}));
    assert_eq!(one.kind, BodyKind::Surface);
    close(area(&one), 20.0, 1e-6);
    assert_eq!(faces(&one), ["ruled:1:edge:border:1:patch:L0"]);
    assert_eq!(borders(&one).len(), 4);
    close(area(&made(2, "tangent", 2.0, json!({}))), 36.0, 1e-6);
    let frame = made(4, "tangent", 2.0, json!({}));
    close(area(&frame), 14.0 * 10.0 - 60.0, 1e-6);
    assert_eq!(borders(&frame).len(), 8);
    let bounds = |body: &ModelBody| {
        let (record, _) = body.solid.body.to_record().unwrap();
        let mut size = [[f64::INFINITY; 3], [f64::NEG_INFINITY; 3]];
        for vertex in &record.vertices {
            for axis in 0..3 {
                size[0][axis] = size[0][axis].min(vertex.point[axis]);
                size[1][axis] = size[1][axis].max(vertex.point[axis]);
            }
        }
        size
    };
    assert_eq!(bounds(&frame), [[-2.0, -2.0, 0.0], [12.0, 8.0, 0.0]]);
    // Square to it, and leaning from there.
    let square = made(4, "normal", 3.0, json!({}));
    close(area(&square), 96.0, 1e-6);
    let leaning = made(4, "normal", 3.0, json!({ "angle": 30.0 }));
    close(bounds(&leaning)[1][0], 11.5, 1e-6);
    // Into the floor's own corner the frame would turn inside out.
    let mut steps = vec![floor.clone()];
    steps.push(ruled(2, &floor_edges(4), "tangent", -4.0, json!({})));
    assert!(error(&steps).contains("folds over itself"));
}

#[test]
fn a_ruled_surface_follows_curved_edges() {
    let disk = lid(1, &[arc("L0", [0.0, 0.0], 5.0, 0.0, TAU)], 0.0);
    let ring = last(&[
        disk.clone(),
        ruled(2, &floor_edges(1), "tangent", 2.0, json!({})),
    ]);
    close(area(&ring), PI * (49.0 - 25.0), 1e-3);
    let cone = last(&[
        disk,
        ruled(2, &floor_edges(1), "normal", 2.0, json!({ "angle": 45.0 })),
    ]);
    close(area(&cone), PI * (10.0 + 2.0_f64.sqrt()) * 2.0, 1e-3);

    let (mut steps, edges) = holed(hill(), &SKEW);
    steps.push(ruled(4, &edges[..1], "tangent", 1.0, json!({})));
    let strip = last(&steps);
    assert_eq!(strip.id, 4);
    // Stitched to the hill, it runs on from it smoothly.
    steps.push(stitch(5, &[1, 4], 0.01));
    let part = build(&steps).unwrap();
    let whole = part.bodies.iter().find(|body| body.id == 1).unwrap();
    assert!(seams(whole).iter().all(|&order| order >= 1));
}

#[test]
fn a_ruled_surface_goes_along_an_axis_from_any_curve() {
    let axis = json!({ "axis": { "kind": "line", "a": [0.0, 0.0, 0.0], "b": [0.0, 3.0, 4.0] } });
    let curves = [
        side("a", &line("", [0.0, 0.0], [5.0, 0.0]), level(0.0)),
        side(
            "b",
            &arc("", [5.0, 5.0], 5.0, -FRAC_PI_2, FRAC_PI_2),
            level(0.0),
        ),
    ];
    let strip = last(&[ruled(1, &curves, "direction", 5.0, axis.clone())]);
    assert_eq!(faces(&strip), ["ruled:a", "ruled:b"]);
    let refused = error(&[ruled(1, &curves, "direction", 5.0, json!({}))]);
    assert!(refused.contains("Choose an axis"), "{refused}");
    let refused = error(&[ruled(1, &curves, "tangent", 5.0, json!({}))]);
    assert!(refused.contains("no face beside it"), "{refused}");
    let along = json!({ "axis": { "kind": "line", "a": [0.0, 0.0, 0.0], "b": [1.0, 0.0, 0.0] } });
    let refused = error(&[ruled(1, &curves, "direction", 5.0, along)]);
    assert!(refused.contains("runs along an edge"), "{refused}");
    // Apart, the strips are no one surface.
    let far = side("c", &line("", [0.0, 9.0], [2.0, 9.0]), level(0.0));
    let refused = error(&[ruled(1, &[curves[0].clone(), far], "direction", 5.0, axis)]);
    assert!(refused.contains("do not join"), "{refused}");
}

#[test]
fn a_ruled_surface_goes_by_either_face_of_an_edge() {
    let base = solid_box(1, [10.0, 6.0, 4.0]);
    let part = build(std::slice::from_ref(&base)).unwrap();
    let (record, _) = part.bodies[0].solid.body.to_record().unwrap();
    let key = part.bodies[0]
        .edge_keys(&record)
        .into_iter()
        .flatten()
        .find(|key| {
            let key = serde_json::to_string(key).unwrap();
            key.contains("\"end\"") && key.contains("side:L0")
        })
        .unwrap();
    let edge = json!({ "kind": "edge", "body": 1, "edge": key });
    let tip = |alternate: bool| {
        let strip = last(&[
            base.clone(),
            ruled(
                2,
                std::slice::from_ref(&edge),
                "normal",
                2.0,
                json!({ "alternate": alternate }),
            ),
        ]);
        let (record, _) = strip.solid.body.to_record().unwrap();
        let far = |axis: usize| {
            record
                .vertices
                .iter()
                .map(|vertex| vertex.point[axis])
                .fold(f64::NEG_INFINITY, f64::max)
        };
        far(2)
    };
    let mut tips = [tip(false), tip(true)];
    tips.sort_by(f64::total_cmp);
    assert_eq!(tips, [4.0, 6.0]);
}

fn loft(id: u32, profiles: &[Vec<Value>]) -> Value {
    let profiles: Vec<Value> = profiles
        .iter()
        .map(|curves| json!({ "curves": curves }))
        .collect();
    json!({ "kind": "surface_loft", "id": id, "profiles": profiles })
}

/// The sides of a rectangle about the origin, at `z`.
fn frame(width: f64, depth: f64, z: f64) -> Vec<Value> {
    let (x, y) = (width / 2.0, depth / 2.0);
    let corners = [[-x, -y], [x, -y], [x, y], [-x, y]];
    (0..4)
        .map(|k| {
            let own = line("", corners[k], corners[(k + 1) % 4]);
            side(&format!("L{k}"), &own, level(z))
        })
        .collect()
}

#[test]
fn a_loft_of_open_curves_is_a_surface_with_named_edges() {
    let low = vec![
        side("a", &line("", [0.0, 0.0], [10.0, 0.0]), level(0.0)),
        side("b", &line("", [10.0, 0.0], [10.0, 6.0]), level(0.0)),
    ];
    // Drawn the other way, and one line for two.
    let high = vec![
        side("d", &line("", [10.0, 6.0], [10.0, 0.0]), level(5.0)),
        side("c", &line("", [10.0, 0.0], [0.0, 0.0]), level(5.0)),
    ];
    let body = last(&[loft(1, &[low.clone(), high])]);
    close(area(&body), 80.0, 1e-6);
    assert_eq!(faces(&body), ["side:a", "side:b"]);
    let mut names = borders(&body);
    names.sort();
    assert_eq!(
        names,
        [
            "side:a end",
            "side:a from",
            "side:a start",
            "side:b end",
            "side:b start",
            "side:b to"
        ]
    );

    let single = vec![side("c", &line("", [0.0, 0.0], [10.0, 6.0]), level(5.0))];
    let body = last(&[loft(1, &[low.clone(), single.clone()])]);
    assert_eq!(faces(&body), ["side:a", "side:b"]);
    // The first profile names the faces, however many the others make.
    let body = last(&[loft(1, &[single, low])]);
    assert_eq!(faces(&body), ["side:c:0", "side:c:1"]);
}

#[test]
fn a_loft_of_closed_curves_has_open_ends_and_does_not_twist() {
    let ring = |radius: f64, turn: f64, z: f64| {
        vec![side("r", &arc("", [0.0, 0.0], radius, turn, TAU), level(z))]
    };
    let cone = PI * (3.0 + 6.0) * (16.0_f64 + 9.0).sqrt();
    // Where the circles start does not matter.
    for turn in [0.0, 1.0, 3.0] {
        let body = last(&[loft(1, &[ring(3.0, 0.0, 0.0), ring(6.0, turn, 4.0)])]);
        close(area(&body), cone, 1e-3);
        assert_eq!(faces(&body), ["side:r"]);
        assert_eq!(borders(&body), ["side:r end", "side:r start"]);
    }
    // A square into a circle about it, from any start.
    let sizes: Vec<f64> = [0.0, 0.5, 2.0]
        .into_iter()
        .map(|turn| {
            area(&last(&[loft(
                1,
                &[frame(6.0, 6.0, 0.0), ring(3.0, turn, 8.0)],
            )]))
        })
        .collect();
    close(sizes[1], sizes[0], 1e-3);
    close(sizes[2], sizes[0], 1e-3);
    // Another side first does not turn the walls of a box.
    let mut turned = frame(6.0, 4.0, 5.0);
    turned.rotate_left(1);
    let body = last(&[loft(1, &[frame(6.0, 4.0, 0.0), turned])]);
    close(area(&body), 100.0, 1e-6);
    // Three sections run through smoothly; the ring goes out and in again.
    let body = last(&[loft(
        1,
        &[
            ring(3.0, 0.0, 0.0),
            ring(5.0, 1.0, 4.0),
            ring(3.0, 2.0, 8.0),
        ],
    )]);
    assert_eq!(faces(&body), ["side:r"]);
    // One flat ring.
    let body = last(&[loft(1, &[ring(3.0, 0.0, 0.0), ring(5.0, 1.0, 0.0)])]);
    close(area(&body), 16.0 * PI, 1e-3);
}

#[test]
fn a_loft_runs_between_edges_of_surfaces() {
    let steps = [
        walls(1, &rectangle(0.0, 10.0, 10.0), 4.0),
        walls(2, &rectangle(20.0, 10.0, 10.0), 4.0),
    ];
    let edge = |body: u32, side: &str| {
        vec![
            json!({ "kind": "edge", "body": body, "edge": { "face": { "feature": body,
            "role": side }, "border": "end" } }),
        ]
    };
    let mut steps = steps.to_vec();
    steps.push(loft(3, &[edge(1, "side:L1"), edge(2, "side:L3")]));
    let body = last(&steps);
    close(area(&body), 100.0, 1e-6);
}

#[test]
fn profiles_that_make_no_loft_are_refused() {
    let open = vec![side("a", &line("", [0.0, 0.0], [10.0, 0.0]), level(0.0))];
    let refused = error(&[loft(1, std::slice::from_ref(&open))]);
    assert!(refused.contains("at least two profiles"), "{refused}");
    let refused = error(&[loft(1, &[open.clone(), frame(4.0, 4.0, 5.0)])]);
    assert!(refused.contains("open profiles only"), "{refused}");
    let apart = vec![
        side("a", &line("", [0.0, 0.0], [1.0, 0.0]), level(5.0)),
        side("b", &line("", [2.0, 0.0], [3.0, 0.0]), level(5.0)),
    ];
    let refused = error(&[loft(1, &[open, apart])]);
    assert!(
        refused.contains("Profile 2: the curves must join"),
        "{refused}"
    );
}

fn sweep(curves: &[Value], path: &[Value], more: Value) -> Value {
    let mut step = json!({ "kind": "surface_sweep", "id": 1, "plane": level(0.0),
        "curves": curves, "path": path });
    for (key, value) in more.as_object().unwrap() {
        step[key] = value.clone();
    }
    step
}

fn path(segments: &[Value], plane: Value) -> Value {
    json!({ "kind": "sketch", "support": null, "plane": plane, "segments": segments })
}

#[test]
fn a_sweep_of_curves_is_a_surface_with_named_edges() {
    let hook = [
        line("a", [0.0, 0.0], [4.0, 0.0]),
        line("b", [4.0, 0.0], [4.0, 3.0]),
    ];
    let up = json!({ "type": "line", "a": [0.0, 0.0], "b": [0.0, 10.0] });
    for orientation in ["parallel", "perpendicular"] {
        let straight = path(std::slice::from_ref(&up), front(0.0));
        let more = json!({ "orientation": orientation });
        let body = last(&[sweep(&hook, &[straight], more)]);
        close(area(&body), 70.0, 1e-6);
        assert_eq!(faces(&body), ["side:a", "side:b"]);
        let mut names = borders(&body);
        names.sort();
        assert_eq!(
            names,
            [
                "side:a end",
                "side:a from",
                "side:a start",
                "side:b end",
                "side:b start",
                "side:b to"
            ]
        );
    }
    // The names do not turn with the order of the curves.
    let turned = [line("b", [4.0, 3.0], [4.0, 0.0]), hook[0].clone()];
    let body = last(&[sweep(
        &turned,
        &[path(std::slice::from_ref(&up), front(0.0))],
        json!({}),
    )]);
    let mut names = borders(&body);
    names.sort();
    assert!(names.contains(&"side:b from".to_owned()), "{names:?}");

    // Round a bend and round a corner.
    let bend = json!({ "type": "arc", "center": [20.0, 0.0], "radius": 20.0, "start": PI,
        "sweep": -FRAC_PI_2 });
    let flat = [line("a", [0.0, -1.0], [0.0, 3.0])];
    let body = last(&[sweep(
        &flat,
        &[path(&[bend], front(0.0))],
        json!({ "orientation": "perpendicular" }),
    )]);
    close(area(&body), 4.0 * 10.0 * PI, 1e-3);
    let over = json!({ "type": "line", "a": [0.0, 10.0], "b": [10.0, 10.0] });
    for orientation in ["perpendicular"] {
        let body = last(&[sweep(
            &flat,
            &[path(&[up.clone(), over.clone()], front(0.0))],
            json!({ "orientation": orientation }),
        )]);
        close(area(&body), 80.0, 1e-3);
        assert_eq!(faces(&body), ["side:a:0", "side:a:1"]);
        assert_eq!(borders(&body).len(), 6);
    }
}

#[test]
fn a_swept_surface_twists_and_scales() {
    let bar = [line("a", [-3.0, 0.0], [3.0, 0.0])];
    let up = json!({ "type": "line", "a": [0.0, 0.0], "b": [0.0, 10.0] });
    let along = [path(&[up], front(0.0))];
    let body = last(&[sweep(&bar, &along, json!({ "endScale": 0.5 }))]);
    close(area(&body), 45.0, 1e-6);
    let body = last(&[sweep(&bar, &along, json!({ "twist": 90.0 }))]);
    assert!(area(&body) > 60.1);
    assert_eq!(borders(&body).len(), 4);
}

#[test]
fn a_tube_is_swept_from_a_closed_curve() {
    let ring = [arc("a", [0.0, 0.0], 2.0, 0.0, TAU)];
    let up = json!({ "type": "line", "a": [0.0, 0.0], "b": [0.0, 10.0] });
    let body = last(&[sweep(&ring, &[path(&[up], front(0.0))], json!({}))]);
    close(area(&body), 40.0 * PI, 1e-3);
    assert_eq!(borders(&body), ["side:a end", "side:a start"]);

    // Round a closed path an open curve makes a surface, a closed one a solid.
    let round = json!({ "type": "arc", "center": [20.0, 0.0], "radius": 20.0, "start": PI,
        "sweep": TAU });
    let closed = [path(&[round], front(0.0))];
    let square = json!({ "orientation": "perpendicular" });
    let bar = [line("a", [-1.0, 0.0], [1.0, 0.0])];
    let body = last(&[sweep(&bar, &closed, square.clone())]);
    close(area(&body), 80.0 * PI, 1e-2);
    let mut names = borders(&body);
    names.sort();
    assert_eq!(names, ["side:a from", "side:a to"]);
    let refused = error(&[sweep(&ring, &closed, square)]);
    assert!(refused.contains("close into a solid"), "{refused}");
    let more = json!({ "orientation": "perpendicular", "twist": 360.0 });
    let refused = error(&[sweep(&bar, &closed, more)]);
    assert!(refused.contains("no Twist"), "{refused}");
}
#[test]
fn a_swept_surface_turns_the_corners_of_its_path() {
    let corner = |points: &[[f64; 2]], closed: bool| {
        let count = points.len();
        let segments: Vec<Value> = (0..if closed { count } else { count - 1 })
            .map(|i| json!({ "type": "line", "a": points[i], "b": points[(i + 1) % count] }))
            .collect();
        [path(&segments, front(0.0))]
    };
    let square = json!({ "orientation": "perpendicular" });
    // A bar across the path, half its width inside each corner and half outside.
    let bar = [line("a", [-1.0, 0.0], [1.0, 0.0])];
    let round = [
        [0.0, 0.0],
        [0.0, 8.0],
        [10.0, 8.0],
        [10.0, -4.0],
        [0.0, -4.0],
    ];
    let body = last(&[sweep(&bar, &corner(&round, true), square.clone())]);
    close(area(&body), 2.0 * 44.0, 1e-6);
    // The path starts between two corners of a side, so that side is in two parts.
    assert_eq!(faces(&body).len(), 5);
    // From a corner on, the walls meet there as they do at the others.
    let hook = [
        line("a", [-1.0, 0.0], [1.0, 0.0]),
        line("b", [1.0, 0.0], [1.0, 2.0]),
    ];
    let from_corner = [[0.0, 0.0], [0.0, 8.0], [10.0, 8.0], [10.0, 0.0]];
    let body = last(&[sweep(&hook, &corner(&from_corner, true), square.clone())]);
    assert_eq!(faces(&body).len(), 8);
    close(area(&body), 2.0 * 36.0 + 2.0 * 28.0, 1e-6);
    let names: HashSet<String> = borders(&body)
        .into_iter()
        .map(|name| name.split(' ').nth(1).unwrap().to_owned())
        .collect();
    assert_eq!(names, HashSet::from(["from".to_owned(), "to".to_owned()]));

    let refused =
        |points: &[[f64; 2]]| error(&[sweep(&bar, &corner(points, false), square.clone())]);
    let short = refused(&[[0.0, 0.0], [0.0, 8.0], [0.5, 8.0], [0.5, 2.0]]);
    assert!(short.contains("folds over itself"), "{short}");
    let back = refused(&[[0.0, 0.0], [0.0, 8.0], [0.01, 0.0]]);
    assert!(back.contains("turns back on itself"), "{back}");
    let bend = path(
        &[
            json!({ "type": "arc", "center": [20.0, 0.0], "radius": 20.0, "start": PI,
                "sweep": -FRAC_PI_2 }),
            json!({ "type": "line", "a": [20.0, 20.0], "b": [20.0, 40.0] }),
        ],
        front(0.0),
    );
    let beside = error(&[sweep(&bar, &[bend], square)]);
    assert!(beside.contains("a corner beside a bend"), "{beside}");
}

#[test]
fn a_curve_along_the_path_sweeps_no_surface() {
    let up = path(
        &[
            json!({ "type": "line", "a": [0.0, 0.0], "b": [0.0, 8.0] }),
            json!({ "type": "line", "a": [0.0, 8.0], "b": [8.0, 8.0] }),
        ],
        front(0.0),
    );
    let bar = [line("a", [-1.0, 0.0], [1.0, 0.0])];
    let refused = error(&[sweep(&bar, &[up.clone()], json!({}))]);
    assert!(refused.contains("runs along a straight part"), "{refused}");
    let square = last(&[sweep(
        &bar,
        &[up],
        json!({ "orientation": "perpendicular" }),
    )]);
    close(area(&square), 2.0 * 16.0, 1e-6);
}

#[test]
fn a_loft_pairs_the_corners_of_its_profiles() {
    // A rectangle under one with round corners: each round corner stands on a sharp one.
    let (x, y, r) = (5.0_f64, 3.0_f64, 1.0);
    let corners = [[x, -y], [x, y], [-x, y], [-x, -y]];
    let mut round = Vec::new();
    for (k, [cx, cy]) in corners.into_iter().enumerate() {
        let turn = k as f64 * FRAC_PI_2;
        let center = [cx - r * cx.signum(), cy - r * cy.signum()];
        let own = arc("", center, r, turn - FRAC_PI_2, FRAC_PI_2);
        round.push(side(&format!("A{k}"), &own, level(4.0)));
        let [nx, ny] = corners[(k + 1) % 4];
        let next = [nx - r * nx.signum(), ny - r * ny.signum()];
        let out = [turn.cos() * r, turn.sin() * r];
        let own = line(
            "",
            [center[0] + out[0], center[1] + out[1]],
            [next[0] + out[0], next[1] + out[1]],
        );
        round.push(side(&format!("S{k}"), &own, level(4.0)));
    }
    let body = last(&[loft(1, &[frame(10.0, 6.0, 0.0), round])]);
    assert_eq!(faces(&body).len(), 8);
    let size = area(&body);
    assert!((110.0..128.0).contains(&size), "{size}");
    // Four sections run through all of theirs.
    let sections: Vec<Vec<Value>> = [6.0, 8.0, 5.0, 7.0]
        .into_iter()
        .enumerate()
        .map(|(k, width)| frame(width, 4.0, 3.0 * k as f64))
        .collect();
    let body = last(&[loft(1, &sections)]);
    assert_eq!(faces(&body), ["side:L0", "side:L1", "side:L2", "side:L3"]);
    assert_eq!(borders(&body).len(), 8);
}
