//! Parts of any shape are cut out of a block, and what is left is measured.

use serde_json::{Value, json};

use super::{Planned, plan};
use crate::ground::tests::block;
use crate::player::Simulation;
use crate::stock::Stock;
use crate::toolpath::{Point, Toolpath, read_tool};

type Shape = fn(f64, f64) -> f64;

const FLAT8: [f64; 4] = [0.0, 8.0, 0.0, 0.0];
const BALL6: [f64; 4] = [1.0, 6.0, 0.0, 0.0];
const SIZE: f64 = 40.0;
const TOP: f64 = 20.0;

/// A dome of radius 14 on a plate at 5.
fn dome(x: f64, y: f64) -> f64 {
    let square = 196.0 - (x - 20.0).powi(2) - (y - 20.0).powi(2);
    5.0 + square.max(0.0).sqrt()
}

/// A bowl of radius 16 in a block as high as the stock.
fn bowl(x: f64, y: f64) -> f64 {
    let square = 256.0 - (x - 20.0).powi(2) - (y - 20.0).powi(2);
    TOP - square.max(0.0).sqrt()
}

fn part(shape: Shape) -> Vec<[Point; 3]> {
    block([0.0, 0.0, SIZE, SIZE], 200, 0.0, shape)
}

fn planned(tool: [f64; 4], stepdown: f64, work: Value, part: &[[Point; 3]]) -> Planned {
    let job = json!({
        "tool": tool,
        "feeds": { "cut": 1000, "plunge": 300, "ramp": 500 },
        "heights": { "clearance": 30, "retract": 22 },
        "stepdown": stepdown,
        "work": work,
    });
    plan(&job.to_string(), part).unwrap()
}

fn rough(more: Value) -> Value {
    let mut work = json!({
        "kind": "rough", "stock": [[0, 0, 0], [40, 0, 0], [40, 40, 0], [0, 40, 0]],
        "top": TOP, "bottom": 1, "stepover": 2, "leave": 0.3, "climb": true, "angle": 3,
    });
    for (key, value) in more.as_object().unwrap() {
        work[key] = value.clone();
    }
    work
}

fn finish(kind: &str, more: Value) -> Value {
    let mut work = json!({
        "kind": kind, "bottom": 1, "leave": 0, "slope": 45, "tolerance": 0.005, "scallop": 0.02,
        "over": null, "angle": 30, "one_way": false, "climb": true,
        // Of a ball of 6 mm, by the scallop.
        "stepover": 0.692 * 45f64.to_radians().cos(),
    });
    for (key, value) in more.as_object().unwrap() {
        work[key] = value.clone();
    }
    work
}

/// How far down the levels of a waterline are apart for the same scallop.
const STEP: f64 = 0.692 * std::f64::consts::FRAC_1_SQRT_2;

/// Cut a block with paths one after the other. Rapid moves must not take anything.
fn cut(paths: &[(&Planned, [f64; 4])], step: f64) -> Simulation {
    let tools = paths
        .iter()
        .map(|(_, tool)| read_tool(tool).unwrap())
        .collect();
    let moves: Vec<_> = paths
        .iter()
        .enumerate()
        .flat_map(|(index, (planned, _))| {
            planned.moves.iter().map(move |&one| crate::toolpath::Move {
                operation: index as u16,
                ..one
            })
        })
        .collect();
    let path = Toolpath::new(tools, moves.clone()).unwrap();
    let stock = Stock::block([0.0; 3], [SIZE, SIZE, TOP], step).unwrap();
    let mut player = Simulation::new(stock, path);
    let mut before = player.stock().volume(2);
    for (index, one) in moves.iter().enumerate() {
        if one.feed.is_some() {
            continue;
        }
        player.seek(index as f64, usize::MAX);
        let volume = player.stock().volume(2);
        player.seek((index + 1) as f64, usize::MAX);
        before = before.min(volume);
        let taken = volume - player.stock().volume(2);
        assert!(
            // A hair may stand where two tools meet.
            taken < 0.1,
            "rapid move {index} to {:?} takes {taken}",
            one.to
        );
    }
    player.seek(moves.len() as f64, usize::MAX);
    player
}

/// The height of what is left at places that `here` takes.
fn tops(player: &Simulation, here: impl Fn(f64, f64) -> bool) -> Vec<Point> {
    let stock = player.stock();
    let mut result = Vec::new();
    for v in 0..stock.count[1] {
        for u in 0..stock.count[0] {
            let (x, y) = (stock.place(0, u), stock.place(1, v));
            if here(x, y)
                && let Some(span) = stock.ray(2, u, v).spans().last()
            {
                result.push([x, y, f64::from(span[1].at)]);
            }
        }
    }
    result
}

fn range(values: impl Iterator<Item = f64>) -> [f64; 2] {
    values.fold([f64::INFINITY, f64::NEG_INFINITY], |[low, high], value| {
        [low.min(value), high.max(value)]
    })
}

/// How far what is left is from a ball, out of it where the part is the ball.
fn off(places: &[Point], center: Point, radius: f64) -> [f64; 2] {
    range(places.iter().map(|place| {
        let far: f64 = (0..3)
            .map(|axis| (place[axis] - center[axis]).powi(2))
            .sum();
        far.sqrt() - radius
    }))
}

#[test]
fn a_ball_keeps_the_scallop_on_a_dome() {
    let part = part(dome);
    let flat = planned(BALL6, 1.0, finish("parallel", json!({})), &part);
    let steep = planned(BALL6, STEP, finish("waterline", json!({})), &part);
    let player = cut(&[(&flat, BALL6), (&steep, BALL6)], 0.1);
    // Below the ball there is the corner that it cannot reach.
    let places = tops(&player, |x, y| (x - 20.0).hypot(y - 20.0) < 13.4);
    let [low, high] = off(&places, [20.0, 20.0, 5.0], 14.0);
    assert!(low > -0.012 && high < 0.03, "{low} {high}");
}

#[test]
fn a_ball_keeps_the_scallop_in_a_bowl() {
    let part = part(bowl);
    let flat = planned(BALL6, 1.0, finish("parallel", json!({})), &part);
    let steep = planned(BALL6, STEP, finish("waterline", json!({})), &part);
    let player = cut(&[(&flat, BALL6), (&steep, BALL6)], 0.1);
    let places = tops(&player, |x, y| (x - 20.0).hypot(y - 20.0) < 15.5);
    // The material is outside.
    let [low, high] = off(&places, [20.0, 20.0, TOP], 16.0);
    assert!(high < 0.012 && low > -0.032, "{low} {high}");
}

#[test]
fn roughing_leaves_what_it_should() {
    for shape in [dome as Shape, bowl] {
        let part = part(shape);
        for climb in [true, false] {
            let path = planned(FLAT8, 3.0, rough(json!({ "climb": climb })), &part);
            assert!(path.notes.is_empty(), "{:?}", path.notes);
            let player = cut(&[(&path, FLAT8)], 0.2);
            let places = tops(&player, |x, y| (x - 20.0).hypot(y - 20.0) < 15.5);
            let [low, high] = range(places.iter().map(|[x, y, z]| z - shape(*x, *y)));
            // A level stands up to a stepdown over the part, and on a slope it is beside it by more.
            assert!(low > 0.25, "{low}");
            assert!(shape(20.0, 20.0) < 5.0 || high < 9.0, "{high}");
            let plate = tops(&player, |x, y| {
                shape(20.0, 20.0) > 5.0 && (x - 20.0).hypot(y - 20.0) > 15.0 && x < 39.5 && y < 39.5
            });
            for place in plate {
                assert!((place[2] - 5.3).abs() < 1e-3, "{place:?}");
            }
        }
    }
}

#[test]
fn finishing_after_roughing_leaves_the_scallop_only() {
    let part = part(dome);
    let over = json!({ "over": { "leave": 0.3, "step": 3 }, "bottom": 5 });
    let first = planned(FLAT8, 3.0, rough(json!({})), &part);
    let flat = planned(BALL6, 1.0, finish("parallel", over.clone()), &part);
    let steep = planned(BALL6, STEP, finish("waterline", over), &part);
    let player = cut(&[(&first, FLAT8), (&flat, BALL6), (&steep, BALL6)], 0.1);
    let places = tops(&player, |x, y| (x - 20.0).hypot(y - 20.0) < 13.4);
    let [low, high] = off(&places, [20.0, 20.0, 5.0], 14.0);
    assert!(low > -0.012 && high < 0.03, "{low} {high}");
    let plate = tops(&player, |x, y| (x - 20.0).hypot(y - 20.0) > 17.0);
    let [low, high] = range(plate.iter().map(|place| place[2] - 5.0));
    assert!(low > -0.012 && high < 0.03, "{low} {high}");
}

#[test]
fn a_smaller_tool_takes_what_the_larger_one_left() {
    // A cross of slots that are 6 wide, in the corners of which the larger tool does not get.
    let slots: Shape = |x, y| {
        if (x - 20.0).abs() < 7.0 && (y - 20.0).abs() < 7.0 || (x - 20.0).abs() < 2.99 {
            8.0
        } else {
            TOP
        }
    };
    let part = part(slots);
    let large = json!({ "bottom": 8, "leave": 0.2 });
    let first = planned(FLAT8, 3.0, rough(large.clone()), &part);
    let mut more = large;
    more["stepover"] = json!(0.8);
    more["rest"] = json!({ "diameter": 8, "corner": 0, "leave": 0.2, "top": TOP, "bottom": 8, "stepdown": 3, "stepover": 2, "climb": true });
    let small = [0.0, 4.0, 0.0, 0.0];
    let second = planned(small, 3.0, rough(more), &part);
    let player = cut(&[(&first, FLAT8), (&second, small)], 0.2);
    let floor = tops(&player, |x, y| {
        (x - 20.0).abs() < 2.5 || (x - 20.0).abs() < 4.5 && (y - 20.0).abs() < 4.5
    });
    let high = range(floor.iter().map(|place| place[2]))[1];
    assert!(high < 8.21, "{high}");
    let alone = planned(
        small,
        3.0,
        rough(json!({ "bottom": 8, "leave": 0.2, "stepover": 0.8 })),
        &part,
    );
    let length = |path: &Planned| path.moves.len();
    assert!(
        length(&second) < length(&alone),
        "{} {}",
        length(&second),
        length(&alone)
    );
}

#[test]
fn a_smaller_ball_goes_only_where_the_larger_one_did_not() {
    let part = part(dome);
    let rest = json!({ "rest": { "diameter": 6, "corner": 3 }, "slope": 0, "scallop": null });
    let ball2 = [1.0, 2.0, 0.0, 0.0];
    let path = planned(ball2, 0.3, finish("waterline", rest), &part);
    assert!(!path.moves.is_empty());
    for one in path.moves.iter().filter(|one| one.feed.is_some()) {
        // Only around the foot of the dome.
        let far = (one.to[0] - 20.0).hypot(one.to[1] - 20.0);
        assert!(
            (13.0..18.0).contains(&far) && one.to[2] < 9.0,
            "{:?}",
            one.to
        );
    }
}

#[test]
fn refuses_what_does_not_fit() {
    let part = part(dome);
    let problem = |tool: [f64; 4], work: Value, part: &[[Point; 3]]| {
        let job = json!({
            "tool": tool, "feeds": { "cut": 1000, "plunge": 300, "ramp": 500 },
            "heights": { "clearance": 30, "retract": 22 }, "stepdown": 1, "work": work,
        });
        plan(&job.to_string(), part).err()
    };
    assert!(problem(BALL6, rough(json!({})), &part).is_some());
    assert!(problem(FLAT8, finish("parallel", json!({})), &part).is_some());
    assert!(problem(FLAT8, rough(json!({})), &[]).is_some());
    assert!(problem(FLAT8, rough(json!({ "leave": -1 })), &part).is_some());
    assert!(problem(BALL6, finish("parallel", json!({ "tolerance": 0 })), &part).is_some());
}

/// A block from 10 to 30 up to 15, whose upper edges are 3 mm wide chamfers. Those come first.
fn chamfered() -> Vec<[Point; 3]> {
    let ring = |out: f64, z: f64| {
        [[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]]
            .map(|[x, y]: [f64; 2]| [20.0 + x * out, 20.0 + y * out, z])
    };
    let (low, edge, top) = (ring(10.0, 0.0), ring(10.0, 12.0), ring(7.0, 15.0));
    let quad = |a: Point, b: Point, c: Point, d: Point| [[a, b, c], [a, c, d]];
    let around = |low: [Point; 4], high: [Point; 4]| {
        (0..4).flat_map(move |index| {
            let next = (index + 1) % 4;
            quad(low[index], low[next], high[next], high[index])
        })
    };
    around(edge, top)
        .chain(around(low, edge))
        .chain(quad(top[0], top[1], top[2], top[3]))
        .collect()
}

#[test]
fn only_the_chosen_faces_are_finished() {
    let part = chamfered();
    let lowest = |made: &Planned| {
        made.moves
            .iter()
            .filter(|one| one.feed.is_some())
            .map(|one| one.to[2])
            .fold(f64::INFINITY, f64::min)
    };
    let all = planned(BALL6, STEP, finish("waterline", json!({})), &part);
    assert!((lowest(&all) - 1.0).abs() < 1e-6, "{}", lowest(&all));
    // A ball on the lower edge of a chamfer has its tip a radius below it.
    let only = json!({ "only": [[0, 8]] });
    let edges = planned(BALL6, STEP, finish("waterline", only.clone()), &part);
    assert!(
        (8.9 - 2.0 * STEP..9.5).contains(&lowest(&edges)),
        "{}",
        lowest(&edges)
    );
    // The upright walls are faces like others.
    let walls = json!({ "only": [[8, 16]] });
    let walls = planned(BALL6, STEP, finish("waterline", walls), &part);
    assert!((lowest(&walls) - 1.0).abs() < 1e-6);
    let passes = planned(BALL6, 1.0, finish("parallel", only), &part);
    let inside = passes
        .moves
        .iter()
        .filter(|one| one.feed.is_some() && (0..2).all(|axis| (one.to[axis] - 20.0).abs() < 4.0));
    assert_eq!(inside.count(), 0, "The flat top is not a chosen face");
}
