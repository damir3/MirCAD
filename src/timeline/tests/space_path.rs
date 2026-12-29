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
fn a_spline_with_a_bad_point_or_as_the_side_of_a_surface_is_refused() {
    let mut path = through(&S_SHAPE, false);
    path[1] = [[1.0, 1.0, 1.0]; 4];
    assert_eq!(
        build(vec![pipe(&path, 4.0, None)]).err().unwrap(),
        "Operation 1: The spline of the path has a segment of no length."
    );
    let path = through(&S_SHAPE, true);
    let patch =
        json!({ "kind": "patch", "id": 1, "boundary": [{ "kind": "space", "segments": path }] });
    let error = build(vec![patch]).err().unwrap();
    assert!(
        error.contains("A surface cannot go through a spline"),
        "{error}"
    );
}
