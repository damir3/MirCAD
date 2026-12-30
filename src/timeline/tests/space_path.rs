//! Paths through a spline in space.

use serde_json::{Value, json};
use solidcore_ops::{Body, CheckLevel};
use solidcore_record::Vec3;

use crate::primitive::PipeStep;
use crate::timeline::math::{dot, magnitude};
use crate::timeline::projection::straight_edge_points;
use crate::timeline::steps::{Operation, Step, SweepPathItem};
use crate::timeline::{ModelBody, Part};

use super::{new_solid, rectangle};

type Cubic = [[f64; 3]; 4];

const S_SHAPE: [[f64; 3]; 5] = [
    [0.0, 0.0, 0.0],
    [30.0, 0.0, 10.0],
    [40.0, 30.0, 20.0],
    [10.0, 45.0, 35.0],
    [0.0, 20.0, 50.0],
];

/// A smooth spline through `points` that lies in no plane if they do not.
fn through(points: &[[f64; 3]], closed: bool) -> Vec<Cubic> {
    let count = points.len();
    let handle = |i: usize| {
        let [before, after] = if closed {
            [points[(i + count - 1) % count], points[(i + 1) % count]]
        } else {
            [points[i.saturating_sub(1)], points[(i + 1).min(count - 1)]]
        };
        [0, 1, 2].map(|axis| (after[axis] - before[axis]) / 6.0)
    };
    (0..if closed { count } else { count - 1 })
        .map(|i| {
            let (a, b) = (points[i], points[(i + 1) % count]);
            let (leaves, arrives) = (handle(i), handle((i + 1) % count));
            [
                a,
                [0, 1, 2].map(|axis| a[axis] + leaves[axis]),
                [0, 1, 2].map(|axis| b[axis] - arrives[axis]),
                b,
            ]
        })
        .collect()
}

fn length(path: &[Cubic]) -> f64 {
    const STEPS: u32 = 2000;
    path.iter()
        .map(|[a, b, c, d]| {
            let at = |t: f64| {
                let s = 1.0 - t;
                Vec3::from([0, 1, 2].map(|axis| {
                    s * s * s * a[axis]
                        + 3.0 * s * s * t * b[axis]
                        + 3.0 * s * t * t * c[axis]
                        + t * t * t * d[axis]
                }))
            };
            (0..STEPS)
                .map(|i| {
                    let step = |i: u32| at(f64::from(i) / f64::from(STEPS));
                    magnitude(step(i + 1) - step(i))
                })
                .sum::<f64>()
        })
        .sum()
}

fn build(steps: Vec<Value>) -> Result<Part, String> {
    Part::build(
        steps
            .into_iter()
            .map(|step| serde_json::from_value(step).unwrap())
            .collect(),
    )
}

fn pipe(path: &[Cubic], diameter: f64, wall: Option<f64>) -> Value {
    json!({ "kind": "pipe", "id": 1, "diameter": diameter, "wall": wall, "operation": "new",
        "target": null, "chainSelection": true, "path": [{ "kind": "space", "segments": path }] })
}

/// A section square to a path that nowhere outgrows a bend sweeps its area times the length.
fn assert_swept(body: &ModelBody, area: f64, length: f64) {
    let base: &Body = &body.solid.body;
    assert!(base.is_manifold_solid().unwrap());
    let volume = body.solid.volume().unwrap();
    let expected = area * length;
    assert!(
        (volume / expected - 1.0).abs() < 1e-3,
        "volume={volume}, expected={expected}"
    );
    assert!(!body.solid.mesh().unwrap().triangles.is_empty());
}

#[test]
fn a_pipe_follows_open_and_closed_splines_in_space() {
    use std::f64::consts::PI;
    let ring: Vec<[f64; 3]> = (0..6)
        .map(|i| {
            let angle = f64::from(i) * PI / 3.0;
            [
                30.0 * angle.cos(),
                30.0 * angle.sin(),
                if i % 2 == 0 { 4.0 } else { -4.0 },
            ]
        })
        .collect();
    for path in [through(&S_SHAPE, false), through(&ring, true)] {
        for (wall, area) in [(None, 4.0 * PI), (Some(0.5), (4.0 - 2.25) * PI)] {
            let part = build(vec![pipe(&path, 4.0, wall)]).unwrap();
            assert_swept(part.body(1).unwrap(), area, length(&path));
        }
    }
}

#[test]
fn a_pipe_follows_a_spline_of_two_points() {
    let path = through(&[[1.0, 2.0, 3.0], [11.0, 12.0, 8.0]], false);
    let part = build(vec![pipe(&path, 2.0, None)]).unwrap();
    assert_swept(part.body(1).unwrap(), std::f64::consts::PI, 15.0);
}

#[test]
fn a_pipe_too_wide_for_a_bend_of_its_spline_says_so() {
    let path = through(
        &[
            [0.0, 0.0, 0.0],
            [20.0, 0.0, 3.0],
            [22.0, 8.0, 5.0],
            [1.0, 16.0, 9.0],
        ],
        false,
    );
    // The tightest bend has a radius of nearly 4 mm.
    for diameter in [1.0, 7.0] {
        let part = build(vec![pipe(&path, diameter, None)]).unwrap();
        let area = std::f64::consts::PI * diameter * diameter / 4.0;
        assert_swept(part.body(1).unwrap(), area, length(&path));
    }
    // Wider ones overlap themselves inside the bend, and either build whole or are refused.
    let part = build(vec![pipe(&path, 14.0, None)]).unwrap();
    let body = &part.body(1).unwrap().solid.body;
    assert!(body.is_manifold_solid().unwrap());
    assert!(body.check(CheckLevel::All).unwrap().is_valid());
    for diameter in [10.0, 20.0] {
        let error = build(vec![pipe(&path, diameter, None)]).err().unwrap();
        assert!(error.contains("folds over itself"), "{error}");
    }
}

#[test]
fn a_spline_carries_on_from_an_edge() {
    let base = || new_solid(2, rectangle(0.0, 0.0, 20.0, 20.0), 10.0);
    let part = Part::build(vec![base()]).unwrap();
    let body = part.body(2).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let edge = record
        .edges
        .iter()
        .zip(body.edge_keys(&record))
        .find_map(|(edge, key)| {
            straight_edge_points(&record, edge)?
                .iter()
                .all(|point| point.x.abs() < 1e-6 && point.y.abs() < 1e-6)
                .then_some(key)?
        })
        .unwrap();
    // It leaves the end of the edge the way the edge runs.
    let spline: Cubic = [
        [0.0, 0.0, 10.0],
        [0.0, 0.0, 20.0],
        [-10.0, 5.0, 30.0],
        [-25.0, 15.0, 30.0],
    ];
    let along = length(&[spline]) + 10.0;
    let part = Part::build(vec![
        base(),
        Step::Pipe(PipeStep {
            id: 1,
            diameter: 4.0,
            wall: None,
            operation: Operation::New,
            target: None,
            chain_selection: false,
            path: vec![
                SweepPathItem::Space {
                    segments: vec![spline],
                },
                SweepPathItem::Edge { body: 2, edge },
            ],
        }),
    ])
    .unwrap();
    assert_swept(part.body(1).unwrap(), 4.0 * std::f64::consts::PI, along);
}

#[test]
fn a_profile_and_a_curve_sweep_along_a_spline_in_space() {
    let path = through(&S_SHAPE, false);
    // The profile stands square to the start of the path.
    let [a, b, ..] = path[0];
    let along = Vec3::from(b) - Vec3::from(a);
    let along = along * (1.0 / magnitude(along));
    let side = Vec3::new(-along.y, along.x, 0.0);
    let side = if magnitude(side) < 1e-9 {
        Vec3::Y
    } else {
        side * (1.0 / magnitude(side))
    };
    let up = Vec3::new(
        along.y * side.z - along.z * side.y,
        along.z * side.x - along.x * side.z,
        along.x * side.y - along.y * side.x,
    );
    assert!(dot(up, along).abs() < 1e-9);
    let plane =
        json!({ "origin": a, "x_dir": [side.x, side.y, side.z], "y_dir": [up.x, up.y, up.z] });
    let common = |kind: &str| {
        json!({ "kind": kind, "id": 1, "plane": plane, "chainSelection": true, "orientation": "perpendicular",
            "twist": 0.0, "endScale": 1.0, "operation": "new", "target": null,
            "path": [{ "kind": "space", "segments": path }] })
    };
    let mut sweep = common("sweep");
    sweep["profiles"] = json!([rectangle(-1.5, -1.0, 3.0, 2.0)]);
    let part = build(vec![sweep]).unwrap();
    assert_swept(part.body(1).unwrap(), 6.0, length(&path));

    let mut surface = common("surface_sweep");
    surface["curves"] =
        json!([{ "id": "A", "segments": [{ "type": "line", "a": [-1.5, 0.0], "b": [1.5, 0.0] }] }]);
    let part = build(vec![surface]).unwrap();
    let mesh = part.body(1).unwrap().solid.mesh().unwrap();
    assert!(!mesh.triangles.is_empty());
}

#[test]
fn copies_go_along_a_spline_in_space() {
    let path = through(&S_SHAPE, false);
    let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 1.0, 1.0), 1.0)]).unwrap();
    let items: Vec<SweepPathItem> =
        serde_json::from_value(json!([{ "kind": "space", "segments": path }])).unwrap();
    let sampled = part.sample_path(&items, true, None).unwrap();
    assert!((sampled.length / length(&path) - 1.0).abs() < 1e-3);
    assert_eq!(sampled.points.first(), Some(&S_SHAPE[0]));
    assert!(!sampled.closed);
}

#[test]
fn a_surface_loft_joins_two_splines_in_space() {
    let profile = |name: &str, shift: f64| {
        let points = S_SHAPE.map(|[x, y, z]| [x + shift, y, z]);
        json!({ "curves": [{ "kind": "space", "name": name, "segments": through(&points, false) }] })
    };
    let loft = json!({ "kind": "surface_loft", "id": 1,
        "profiles": [profile("lower", 0.0), profile("upper", 10.0)] });
    let part = build(vec![loft]).unwrap();
    let mesh = part.body(1).unwrap().solid.mesh().unwrap();
    assert!(!mesh.triangles.is_empty());
}

fn space(name: &str, path: &[Cubic]) -> Value {
    json!({ "kind": "space", "name": name, "segments": path })
}

fn assert_surface(steps: Value) {
    let part = build(vec![steps]).unwrap();
    let mesh = part.body(1).unwrap().solid.mesh().unwrap();
    assert!(!mesh.triangles.is_empty());
}

#[test]
fn a_patch_closes_one_spline_or_several_in_space() {
    let ring = [
        [30.0, 0.0, 4.0],
        [0.0, 30.0, -4.0],
        [-30.0, 0.0, 4.0],
        [0.0, -30.0, -4.0],
    ];
    assert_surface(json!({ "kind": "patch", "id": 1,
        "boundary": [space("ring", &through(&ring, true))] }));

    let (start, end) = (S_SHAPE[0], S_SHAPE[4]);
    let back = through(&[end, [-25.0, 0.0, 20.0], start], false);
    assert_surface(json!({ "kind": "patch", "id": 1,
        "boundary": [space("out", &through(&S_SHAPE, false)), space("back", &back)] }));
}

#[test]
fn a_ruled_surface_goes_from_a_spline_along_an_axis() {
    let path = through(&S_SHAPE, false);
    assert_surface(
        json!({ "kind": "ruled", "id": 1, "mode": "direction", "distance": 12.0,
        "axis": { "kind": "line", "a": [0.0, 0.0, 0.0], "b": [0.0, 0.0, 1.0] },
        "edges": [space("rim", &path)] }),
    );
}

#[test]
fn a_spline_with_a_bad_point_or_asked_for_a_face_is_refused() {
    let mut path = through(&S_SHAPE, false);
    path[1] = [[1.0, 1.0, 1.0]; 4];
    assert_eq!(
        build(vec![pipe(&path, 4.0, None)]).err().unwrap(),
        "Operation 1: The spline of the path has a segment of no length."
    );
    let path = through(&S_SHAPE, true);
    let mut side = space("ring", &path);
    side["continuity"] = json!("g1");
    let smooth = json!({ "kind": "patch", "id": 1, "boundary": [side] });
    let ruled = json!({ "kind": "ruled", "id": 1, "mode": "normal", "distance": 5.0,
        "edges": [space("ring", &path)] });
    for step in [smooth, ruled] {
        let error = build(vec![step]).err().unwrap();
        assert!(error.contains("a spline has no face"), "{error}");
    }
}

fn turned(path: &[Cubic], sweep: f64) -> Value {
    json!({ "kind": "surface_revolution", "id": 1, "startAngle": 0.0, "sweepAngle": sweep,
        "profile": [space("rim", path)],
        "axis": { "kind": "line", "a": [0.0, 0.0, 0.0], "b": [0.0, 0.0, 1.0] } })
}

fn roles(part: &Part) -> Vec<String> {
    let body = part.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let mut roles: Vec<String> = body
        .face_keys()
        .into_iter()
        .take(record.faces.len())
        .map(|key| key.map_or("?".into(), |key| key.role))
        .collect();
    roles.sort();
    roles
}

/// A spline that leaves the axis Z behind and climbs a part of a turn about it.
const CLIMB: [[f64; 3]; 4] = [
    [20.0, 0.0, 0.0],
    [26.0, 8.0, 10.0],
    [20.0, 14.0, 20.0],
    [28.0, 12.0, 30.0],
];

#[test]
fn a_spline_in_space_turns_about_an_axis() {
    let path = through(&CLIMB, false);
    for sweep in [120.0, 360.0] {
        let part = build(vec![turned(&path, sweep)]).unwrap();
        assert!(
            !part
                .body(1)
                .unwrap()
                .solid
                .mesh()
                .unwrap()
                .triangles
                .is_empty()
        );
        assert_eq!(roles(&part), ["side:rim"], "sweep {sweep}");
    }
    // Two splines that join end to end, and a ring turned less than all the way.
    let back = through(&[CLIMB[3], [32.0, 0.0, 18.0]], false);
    let mut two = turned(&path, 90.0);
    two["profile"] = json!([space("rim", &path), space("back", &back)]);
    assert_eq!(roles(&build(vec![two]).unwrap()), ["side:back", "side:rim"]);
    let ring = [
        [30.0, 0.0, 0.0],
        [20.0, 0.0, 10.0],
        [10.0, 0.0, 0.0],
        [20.0, 0.0, -10.0],
    ];
    build(vec![turned(&through(&ring, true), 270.0)]).unwrap();
}

#[test]
fn a_spline_that_would_turn_into_no_surface_is_refused() {
    let flat_ring = [
        [30.0, 0.0, 5.0],
        [0.0, 30.0, 5.0],
        [-30.0, 0.0, 5.0],
        [0.0, -30.0, 5.0],
    ];
    let up = [[0.0, 0.0, 0.0], [0.0, 0.0, 10.0]];
    let across = [[-10.0, 0.0, 0.0], [10.0, 0.0, 5.0]];
    let torus = [
        [30.0, 0.0, 0.0],
        [20.0, 0.0, 10.0],
        [10.0, 0.0, 0.0],
        [20.0, 0.0, -10.0],
    ];
    // Out and back at the same distances and heights, a quarter turn further round.
    let twice = [
        [20.0, 0.0, 0.0],
        [30.0, 0.0, 10.0],
        [7.0, 33.0, 12.0],
        [0.0, 30.0, 0.0],
        [0.0, 20.0, 10.0],
    ];
    for (path, sweep, message) in [
        (through(&up, false), 90.0, "lies on the axis"),
        (through(&across, false), 90.0, "cannot cross"),
        (through(&flat_ring, true), 90.0, "run through itself"),
        (through(&torus, true), 360.0, "close into a solid"),
        (through(&twice, false), 180.0, "run through itself"),
    ] {
        let error = build(vec![turned(&path, sweep)]).err().unwrap();
        assert!(error.contains(message), "{message}: {error}");
    }
}

fn carried(section: &[Cubic], orientation: &str, path: Value) -> Value {
    json!({ "kind": "surface_sweep", "id": 1, "support": null, "plane": null,
        "profile": [space("section", section)], "path": path, "orientation": orientation })
}

#[test]
fn a_spline_in_space_sweeps_along_a_path() {
    let section = through(
        &[[-10.0, 0.0, 0.0], [0.0, 6.0, 3.0], [10.0, 0.0, 0.0]],
        false,
    );
    let rail = through(
        &[[0.0, 6.0, 3.0], [5.0, 8.0, 30.0], [20.0, 12.0, 55.0]],
        false,
    );
    let path = json!([{ "kind": "space", "segments": rail }]);
    for orientation in ["parallel", "perpendicular"] {
        let step = carried(&section, orientation, path.clone());
        let part = build(vec![step.clone()]).unwrap();
        assert_eq!(roles(&part), ["side:section"], "{orientation}");
        let mut twisted = step;
        twisted["twist"] = json!(90.0);
        twisted["endScale"] = json!(0.5);
        build(vec![twisted]).unwrap();
    }
    // A closed ring as the path, and a path with a corner.
    let ring = [
        [40.0, 0.0, 0.0],
        [0.0, 40.0, 0.0],
        [-40.0, 0.0, 0.0],
        [0.0, -40.0, 0.0],
    ];
    let across = through(
        &[[34.0, 0.0, -4.0], [40.0, 0.0, 3.0], [46.0, 0.0, 0.0]],
        false,
    );
    let ring = json!([{ "kind": "space", "segments": through(&ring, true) }]);
    build(vec![carried(&across, "perpendicular", ring)]).unwrap();
    let corner = json!([{ "kind": "sketch", "support": null, "plane": { "axis": "XZ", "offset": 0.0 },
        "segments": [
            { "type": "line", "a": [0.0, 0.0], "b": [0.0, 30.0] },
            { "type": "line", "a": [0.0, 30.0], "b": [30.0, 40.0] },
        ] }]);
    build(vec![carried(&section, "parallel", corner.clone())]).unwrap();
    let error = build(vec![carried(&section, "perpendicular", corner)])
        .err()
        .unwrap();
    assert!(error.contains("without corners"), "{error}");
}

fn box_body() -> Step {
    new_solid(2, rectangle(0.0, 0.0, 20.0, 20.0), 10.0)
}

/// The edge of the box that runs from `a` to `b`, either way, as a curve of a profile.
fn box_edge(a: [f64; 3], b: [f64; 3]) -> Value {
    let part = Part::build(vec![box_body()]).unwrap();
    let body = part.body(2).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let edge = record
        .edges
        .iter()
        .zip(body.edge_keys(&record))
        .find_map(|(edge, key)| {
            let points = straight_edge_points(&record, edge)?;
            [a, b]
                .iter()
                .all(|&end| {
                    points
                        .iter()
                        .any(|&point| magnitude(point - Vec3::from(end)) < 1e-6)
                })
                .then_some(key)?
        })
        .unwrap();
    json!({ "kind": "edge", "body": 2, "edge": edge })
}

fn of_the_box(mut step: Value, profile: Value) -> Result<Part, String> {
    step["profile"] = profile;
    let step: Step = serde_json::from_value(step).unwrap();
    Part::build(vec![box_body(), step]).map_err(|error| error.to_string())
}

#[test]
fn edges_of_a_body_turn_and_sweep_alone_or_with_splines() {
    let upright = box_edge([20.0, 0.0, 0.0], [20.0, 0.0, 10.0]);
    let brim = box_edge([20.0, 0.0, 10.0], [20.0, 20.0, 10.0]);
    for sweep in [90.0, 360.0] {
        let part = of_the_box(turned(&[], sweep), json!([upright])).unwrap();
        assert_eq!(roles(&part).len(), 1, "sweep {sweep}");
        // Two edges that join end to end, taken in either order.
        let part = of_the_box(turned(&[], sweep), json!([brim, upright])).unwrap();
        assert_eq!(roles(&part).len(), 2, "sweep {sweep}");
    }
    // A spline goes on from the edge.
    let flare = through(
        &[[20.0, 0.0, 10.0], [24.0, 0.0, 16.0], [32.0, 2.0, 18.0]],
        false,
    );
    let part = of_the_box(turned(&[], 120.0), json!([upright, space("flare", &flare)])).unwrap();
    assert_eq!(roles(&part).len(), 2);
    assert!(
        roles(&part).contains(&"side:flare".to_owned()),
        "{part:?}",
        part = roles(&part)
    );

    let rail = through(
        &[[20.0, 0.0, 10.0], [24.0, -8.0, 30.0], [40.0, -12.0, 55.0]],
        false,
    );
    let rail = json!([{ "kind": "space", "segments": rail }]);
    for orientation in ["parallel", "perpendicular"] {
        let step = carried(&[], orientation, rail.clone());
        let part = of_the_box(step, json!([brim])).unwrap();
        assert_eq!(roles(&part).len(), 1, "{orientation}");
        assert!(
            !part
                .body(1)
                .unwrap()
                .solid
                .mesh()
                .unwrap()
                .triangles
                .is_empty()
        );
    }

    let axis_edge = box_edge([0.0, 0.0, 0.0], [0.0, 0.0, 10.0]);
    let error = of_the_box(turned(&[], 90.0), json!([axis_edge]))
        .err()
        .unwrap();
    assert!(error.contains("lies on the axis"), "{error}");
    let apart = json!([upright, box_edge([0.0, 20.0, 0.0], [0.0, 20.0, 10.0])]);
    let error = of_the_box(turned(&[], 90.0), apart).err().unwrap();
    assert!(error.contains("The profile:"), "{error}");
    let drawn = json!([{ "kind": "sketch", "name": "1:a", "support": null,
        "plane": { "axis": "XY", "offset": 0.0 },
        "segments": [{ "type": "line", "a": [5.0, 0.0], "b": [9.0, 0.0] }] }]);
    let error = of_the_box(turned(&[], 90.0), drawn).err().unwrap();
    assert!(error.contains("edges and splines"), "{error}");
}
