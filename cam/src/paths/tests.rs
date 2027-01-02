//! Each operation is cut out of a block, and what is left is compared with what should be.

use std::f64::consts::PI;

use serde_json::{Value, json};

use super::{Planned, plan};
use crate::player::Simulation;
use crate::stock::Stock;
use crate::toolpath::{Move, Shape, Toolpath, read_tool};

const FLAT6: [f64; 4] = [0.0, 6.0, 0.0, 0.0];

fn planned(tool: [f64; 4], stepdown: f64, work: Value) -> Planned {
    let job = json!({
        "tool": tool,
        "feeds": { "cut": 600, "plunge": 200, "ramp": 300 },
        "heights": { "clearance": 15, "retract": 5 },
        "stepdown": stepdown,
        "work": work,
    });
    plan(&job.to_string(), &[]).unwrap()
}

/// How much a path takes off a block from its lowest corner up to z = 0, in mm³.
/// Also checks that no rapid move takes anything.
fn cut(planned: &Planned, tool: [f64; 4], corner: [f64; 3], size: [f64; 2]) -> f64 {
    let size = [size[0], size[1], -corner[2]];
    let path = Toolpath::new(vec![read_tool(&tool).unwrap()], planned.moves.clone()).unwrap();
    let mut player = Simulation::new(Stock::block(corner, size, 0.1).unwrap(), path);
    let volume =
        |player: &Simulation| (0..3).map(|axis| player.stock().volume(axis)).sum::<f64>() / 3.0;
    let whole = volume(&player);
    let mut before = whole;
    for (index, step) in planned.moves.iter().enumerate() {
        if step.feed.is_none() {
            player.seek(index as f64, usize::MAX);
            before = volume(&player);
        }
        player.seek((index + 1) as f64, usize::MAX);
        if step.feed.is_none() {
            let taken = before - volume(&player);
            assert!(
                taken < 1e-3,
                "rapid move {index} to {:?} takes {taken} mm³",
                step.to
            );
        }
    }
    whole - volume(&player)
}

fn near(actual: f64, expected: f64, tolerance: f64) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} is not {expected} ± {tolerance}"
    );
}

/// A 40 × 30 plate around the middle, with the tool outside of it.
fn plate() -> Value {
    json!({ "closed": true, "vertices": [[-20, -15, 0], [-20, 15, 0], [20, 15, 0], [20, -15, 0]] })
}

fn round(x: f64, y: f64, radius: f64, inside: bool) -> Value {
    let bulge = if inside { 1 } else { -1 };
    json!({ "closed": true, "vertices": [[x - radius, y, bulge], [x + radius, y, bulge]] })
}

fn contour(walls: Value, entry: &str, more: Value) -> Value {
    let mut work = json!({
        "kind": "contour", "walls": walls, "top": 0, "bottom": -8, "leave": 0, "climb": true,
        "entry": entry, "angle": 3, "lead": 2, "tabs": null,
    });
    for (key, value) in more.as_object().unwrap() {
        work[key] = value.clone();
    }
    work
}

/// The slot that a 6 mm tool leaves around the plate.
const AROUND: f64 = 140.0 * 6.0 + PI * 36.0;

fn lowest(moves: &[Move]) -> f64 {
    moves.iter().map(|step| step.to[2]).fold(0.0, f64::min)
}

#[test]
fn goes_around_a_plate_without_touching_it() {
    for entry in ["ramp", "plunge"] {
        for climb in [true, false] {
            let path = planned(
                FLAT6,
                3.0,
                contour(
                    json!([plate()]),
                    entry,
                    json!({ "climb": climb, "lead": 0 }),
                ),
            );
            assert!(path.notes.is_empty());
            near(
                cut(&path, FLAT6, [-30.0, -25.0, -8.0], [60.0, 50.0]),
                AROUND * 8.0,
                15.0,
            );
            let clockwise = path.moves.iter().any(|step| {
                matches!(
                    step.shape,
                    Shape::Arc {
                        clockwise: true,
                        ..
                    }
                )
            });
            assert_eq!(clockwise, climb);
        }
    }
}

#[test]
fn leads_and_helixes_stay_beside_the_wall() {
    for entry in ["ramp", "plunge", "helix"] {
        for climb in [true, false] {
            let path = planned(
                FLAT6,
                3.0,
                contour(json!([plate()]), entry, json!({ "climb": climb })),
            );
            // The stock ends at the slot: whatever more is taken is taken from the plate.
            let taken = cut(&path, FLAT6, [-20.0, -15.0, -8.0], [40.0, 30.0]);
            near(taken, 0.0, 0.5);
            // Its height changes along the helix or the wall, never straight down in the material.
            if entry != "plunge" {
                assert!(path.moves.windows(2).all(|pair| {
                    let [a, b] = [pair[0].to, pair[1].to];
                    pair[1].feed.is_none()
                        || b[2] >= a[2] - 1e-6
                        || a[2] > 1.0 - 1e-6
                        || (a[0] - b[0]).hypot(a[1] - b[1]) > 1e-3
                        || matches!(pair[1].shape, Shape::Arc { .. })
                }));
            }
        }
    }
}

#[test]
fn makes_openings_from_the_inside_and_before_the_outline() {
    let walls = json!([plate(), round(0.0, 0.0, 8.0, true)]);
    for entry in ["ramp", "helix", "plunge"] {
        let path = planned(FLAT6, 3.0, contour(walls.clone(), entry, json!({})));
        let inside = PI * (64.0 - 4.0) * 8.0;
        let taken = cut(&path, FLAT6, [-20.0, -15.0, -8.0], [40.0, 30.0]);
        // A lead or a helix takes some of the middle, too.
        assert!(
            taken > inside - 8.0 && taken < PI * 64.0 * 8.0 + 2.0,
            "{entry}: {taken}"
        );
        let first = path.moves[0].to;
        assert!(first[0].hypot(first[1]) < 8.0);
    }
}

#[test]
fn leaves_tabs_of_the_given_size() {
    let tabs = json!({ "count": 4, "width": 5, "height": 2 });
    for (entry, climb) in [("ramp", true), ("plunge", false), ("helix", true)] {
        let path = planned(
            FLAT6,
            3.0,
            contour(
                json!([plate()]),
                entry,
                json!({ "tabs": tabs.clone(), "climb": climb, "lead": 0 }),
            ),
        );
        assert_eq!(path.tabs.len(), 4);
        assert!(path.notes.is_empty());
        // Between two round ends, 5 mm apart where they are nearest.
        let tab = (11.0 * 6.0 - PI * 9.0) * 2.0;
        let taken = cut(&path, FLAT6, [-30.0, -25.0, -8.0], [60.0, 50.0]);
        if entry != "helix" {
            near(taken, AROUND * 8.0 - 4.0 * tab, 16.0);
        }
        near(lowest(&path.moves), -8.0, 1e-9);
    }
    // Where the user put them.
    let mut wall = plate();
    wall["tabs"] = json!([0.1, 0.6]);
    let path = planned(
        FLAT6,
        3.0,
        contour(json!([wall]), "ramp", json!({ "tabs": tabs })),
    );
    assert_eq!(
        path.tabs.iter().map(|tab| tab.at).collect::<Vec<_>>(),
        [0.1, 0.6]
    );
    near(path.tabs[0].place[0], -20.0, 1e-9);
    near(path.tabs[0].place[2], -6.0, 1e-9);
}

#[test]
fn says_what_does_not_fit() {
    let narrow = planned(
        FLAT6,
        3.0,
        contour(json!([round(0.0, 0.0, 2.9, true)]), "ramp", json!({})),
    );
    assert!(narrow.moves.is_empty());
    assert!(narrow.notes[0].contains("too narrow"));
    let tight = planned(
        FLAT6,
        3.0,
        contour(json!([round(0.0, 0.0, 3.3, true)]), "helix", json!({})),
    );
    assert!(tight.notes[0].contains("helix"));
    near(lowest(&tight.moves), -8.0, 1e-9);
    let small = contour(
        json!([round(0.0, 0.0, 4.0, true)]),
        "ramp",
        json!({ "tabs": { "count": 3, "width": 5, "height": 2 } }),
    );
    assert!(planned(FLAT6, 3.0, small).notes[0].contains("tabs"));
}

#[test]
fn two_posts_near_each_other_keep_their_shape() {
    // 4 mm apart: the 6 mm tool does not go between them.
    let walls = json!([round(-7.0, 0.0, 5.0, false), round(7.0, 0.0, 5.0, false)]);
    let path = planned(FLAT6, 3.0, contour(walls, "ramp", json!({})));
    let taken = cut(&path, FLAT6, [-20.0, -15.0, -8.0], [40.0, 30.0]);
    let free: f64 = 40.0 * 30.0 * 8.0 - 2.0 * PI * 25.0 * 8.0;
    assert!(taken < free);
    let Some(closest) = path
        .moves
        .iter()
        .filter(|step| step.to[2] < 0.0)
        .map(|step| (step.to[0].abs() - 7.0).hypot(step.to[1]))
        .min_by(f64::total_cmp)
    else {
        panic!()
    };
    assert!(closest > 8.0 - 1e-4, "{closest}");
}

#[test]
fn an_open_wall_is_cut_from_end_to_end() {
    // Along X from 0 to 30 with the tool over it, then around a corner of radius 5.
    let wall = json!([{ "closed": false, "vertices": [[0, 0, 0], [20, 0, 0.41421356237309503], [25, 5, 0], [25, 12, 0]] }]);
    for entry in ["ramp", "plunge"] {
        for climb in [true, false] {
            let path = planned(
                FLAT6,
                3.0,
                contour(wall.clone(), entry, json!({ "climb": climb })),
            );
            // Beyond the wall nothing is taken.
            near(
                cut(&path, FLAT6, [-5.0, -10.0, -8.0], [20.0, 10.0]),
                0.0,
                0.5,
            );
            near(cut(&path, FLAT6, [25.0, 0.0, -8.0], [8.0, 20.0]), 0.0, 0.5);
            // All of the strip beside its straight part is.
            near(cut(&path, FLAT6, [3.0, 0.0, -8.0], [10.0, 6.0]), 480.0, 3.0);
        }
    }
}

#[test]
fn facing_takes_the_whole_top() {
    let square = json!([[-20, -15, 0], [20, -15, 0], [20, 15, 0], [-20, 15, 0]]);
    let disc = json!([[-15, 0, 1], [15, 0, 1]]);
    for (area, size) in [(square, 40.0 * 30.0), (disc, 40.0 * 30.0)] {
        for (angle, one_way) in [(0, false), (90, true), (30, false)] {
            let path = planned(
                FLAT6,
                1.0,
                json!({
                    "kind": "face", "area": area.clone(), "top": 0, "bottom": -1.5, "stepover": 4, "angle": angle, "one_way": one_way,
                }),
            );
            let taken = cut(&path, FLAT6, [-20.0, -15.0, -5.0], [40.0, 30.0]);
            if area.as_array().unwrap().len() == 4 {
                near(taken, size * 1.5, 1.0);
            } else {
                assert!(taken > PI * 225.0 * 1.5 - 1.0);
            }
            near(lowest(&path.moves), -1.5, 1e-9);
        }
    }
}

#[test]
fn every_point_of_a_disc_is_faced() {
    let disc = json!([[-15, 0, 1], [15, 0, 1]]);
    let path = planned(
        FLAT6,
        2.0,
        json!({
            "kind": "face", "area": disc, "top": 0, "bottom": -1, "stepover": 5.9, "angle": 0, "one_way": false,
        }),
    );
    let lines: Vec<_> = path
        .moves
        .windows(2)
        .filter(|pair| pair[1].to[2] < 0.0 && pair[0].to[2] < 0.0)
        .map(|pair| [pair[0].to, pair[1].to])
        .collect();
    for ring in [3.0, 9.0, 14.99] {
        for index in 0..360 {
            let (sin, cos) = (f64::from(index) * PI / 180.0).sin_cos();
            let point = [ring * cos, ring * sin];
            let reached = lines.iter().any(|[a, b]| {
                let t = ((point[0] - a[0]) * (b[0] - a[0]) + (point[1] - a[1]) * (b[1] - a[1]))
                    / (b[0] - a[0]).hypot(b[1] - a[1]).powi(2);
                let t = t.clamp(0.0, 1.0);
                (a[0] + (b[0] - a[0]) * t - point[0]).hypot(a[1] + (b[1] - a[1]) * t - point[1])
                    <= 3.0 + 1e-6
            });
            assert!(reached, "{point:?}");
        }
    }
}

#[test]
fn drills_to_the_depth_in_each_way() {
    let holes = json!([{ "x": 10, "y": 0, "top": 0, "bottom": -7 }, { "x": 0, "y": 0, "top": 0, "bottom": -7 }]);
    for (cycle, moves) in [("drill", 2), ("peck", 8), ("chip", 6), ("tap", 2)] {
        let path = planned(
            FLAT6,
            1.0,
            json!({ "kind": "drill", "holes": holes.clone(), "cycle": cycle, "peck": 3 }),
        );
        assert_eq!(path.cycles.len(), 2);
        assert!(
            path.cycles.iter().all(|entry| entry.count == moves),
            "{cycle}: {:?}",
            path.cycles
        );
        // The one nearer to the corner is first.
        near(path.cycles[0].place[0], 0.0, 1e-9);
        near(
            cut(&path, FLAT6, [-5.0, -5.0, -10.0], [20.0, 10.0]),
            2.0 * PI * 9.0 * 7.0,
            1.5,
        );
        for entry in &path.cycles {
            let last = &path.moves[entry.first + entry.count - 1];
            near(last.to[2], entry.from, 1e-9);
            assert_eq!(last.feed.is_some(), cycle == "tap");
        }
    }
}

#[test]
fn refuses_what_makes_no_sense() {
    let job = |change: fn(&mut Value)| {
        let mut job = json!({
            "tool": FLAT6, "feeds": { "cut": 600, "plunge": 200, "ramp": 300 }, "heights": { "clearance": 15, "retract": 5 },
            "stepdown": 2, "work": contour(json!([plate()]), "ramp", json!({})),
        });
        change(&mut job);
        plan(&job.to_string(), &[]).err()
    };
    assert_eq!(job(|_| {}), None);
    assert!(job(|job| job["stepdown"] = json!(0)).is_some());
    assert!(job(|job| job["feeds"]["ramp"] = json!(-1)).is_some());
    assert!(job(|job| job["work"]["leave"] = json!(-3)).is_some());
    assert!(job(|job| job["work"]["angle"] = json!(0)).is_some());
    assert!(job(|job| job["work"] = json!({ "kind": "saw" })).is_some());
}

/// A star-like outline of lines and arcs that never crosses itself.
fn blob(seed: &mut u64) -> Vec<[f64; 3]> {
    let mut random = || {
        // xorshift64
        *seed ^= *seed << 13;
        *seed ^= *seed >> 7;
        *seed ^= *seed << 17;
        (*seed >> 11) as f64 / (1_u64 << 53) as f64
    };
    let count = 5 + (random() * 8.0) as usize;
    (0..count)
        .map(|index| {
            let angle = index as f64 / count as f64 * 2.0 * PI;
            let radius = 12.0 + 18.0 * random();
            let bulge = if random() < 0.5 {
                0.0
            } else {
                random() * 0.3 - 0.1
            };
            [radius * angle.cos(), radius * angle.sin(), bulge]
        })
        .collect()
}

#[test]
fn never_comes_nearer_to_a_wall_than_its_radius() {
    use crate::track::{Track, polyline};
    let mut seed = 0x9e37_79b9_7f4a_7c15;
    let mut long = 0;
    for round in 0..300 {
        let mut vertices = blob(&mut seed);
        let inside = round % 2 == 0;
        if !inside {
            // The same outline the other way around.
            let count = vertices.len();
            vertices = (0..count)
                .rev()
                .map(|index| {
                    let [x, y, _] = vertices[index];
                    [x, y, -vertices[(index + count - 1) % count][2]]
                })
                .collect();
        }
        let wall = Track::read(&polyline(&vertices, true).unwrap()).unwrap();
        assert_eq!(wall.turns_left(), inside);
        let entry = ["ramp", "helix", "plunge"][round % 3];
        let tabs = if round % 4 < 2 {
            json!({ "count": 3, "width": 4, "height": 2 })
        } else {
            Value::Null
        };
        let path = planned(
            FLAT6,
            3.0,
            contour(
                json!([{ "closed": true, "vertices": vertices }]),
                entry,
                json!({ "climb": round % 5 < 3, "tabs": tabs, "leave": 0.2 }),
            ),
        );
        long += usize::from(path.moves.len() > 10);
        let path = Toolpath::new(vec![read_tool(&FLAT6).unwrap()], path.moves).unwrap();
        for index in 1..path.moves.len() {
            if path.moves[index].to[2] > 0.0 {
                continue;
            }
            for pair in path.points(index, 0.0, 1.0).windows(2) {
                for share in [0.0, 0.5, 1.0] {
                    let point =
                        [0, 1].map(|axis| pair[0][axis] + (pair[1][axis] - pair[0][axis]) * share);
                    let away = wall.nearest(point).1;
                    assert!(away > 3.2 - 2e-3, "round {round}, move {index}: {away}");
                }
            }
        }
    }
    assert!(long > 250, "{long}");
}

fn rectangle([x0, y0]: [f64; 2], [x1, y1]: [f64; 2]) -> Value {
    json!([[x0, y0, 0], [x1, y0, 0], [x1, y1, 0], [x0, y1, 0]])
}

fn pocket(areas: Value, more: Value) -> Value {
    let mut work = json!({
        "kind": "pocket", "areas": areas, "top": 0, "bottom": -6, "stepover": 2.4, "leave": 0, "climb": true,
        "entry": "helix", "angle": 3, "layers": false, "rest": null,
    });
    for (key, value) in more.as_object().unwrap() {
        work[key] = value.clone();
    }
    work
}

/// What a round tool leaves in the four corners of a rectangle.
fn corners(radius: f64) -> f64 {
    (4.0 - PI) * radius * radius
}

/// A pocket of 46 × 32 with a round island and a square one.
fn islands() -> Value {
    json!([{
        "outer": rectangle([-23.0, -16.0], [23.0, 16.0]),
        "islands": [[[-14, 0, 1], [-6, 0, 1]], rectangle([4.0, -4.0], [13.0, 6.0])],
    }])
}
const ISLANDS: f64 = 46.0 * 32.0 - PI * 16.0 - 90.0;
const AROUND_ISLANDS: ([f64; 3], [f64; 2]) = ([-26.0, -19.0, -6.0], [52.0, 38.0]);

#[test]
fn clears_a_pocket_and_nothing_beside_it() {
    for layers in [false, true] {
        for climb in [true, false] {
            for entry in ["helix", "ramp", "plunge"] {
                if layers && entry != "helix" {
                    continue;
                }
                let more = json!({ "layers": layers, "climb": climb, "entry": entry });
                let path = planned(FLAT6, 3.0, pocket(islands(), more));
                assert!(path.notes.is_empty(), "{:?}", path.notes);
                let (corner, size) = AROUND_ISLANDS;
                near(
                    cut(&path, FLAT6, corner, size),
                    (ISLANDS - corners(3.0)) * 6.0,
                    6.0,
                );
                near(lowest(&path.moves), -6.0, 1e-9);
            }
        }
    }
}

#[test]
fn leaves_what_it_is_told_on_the_walls() {
    for layers in [false, true] {
        let more = json!({ "layers": layers, "leave": 0.5 });
        let path = planned(
            FLAT6,
            6.0,
            pocket(
                json!([{ "outer": rectangle([0.0, 0.0], [30.0, 20.0]), "islands": [] }]),
                more,
            ),
        );
        let taken = cut(&path, FLAT6, [-3.0, -3.0, -6.0], [36.0, 26.0]);
        near(taken, (29.0 * 19.0 - corners(3.0)) * 6.0, 4.0);
    }
}

#[test]
fn takes_only_what_an_earlier_tool_left() {
    const FLAT3: [f64; 4] = [0.0, 3.0, 0.0, 0.0];
    for layers in [false, true] {
        let more =
            json!({ "layers": layers, "stepover": 1, "rest": { "diameter": 10, "leave": 0 } });
        let path = planned(FLAT3, 3.0, pocket(islands(), more));
        // Both tools one after the other leave what the small one leaves alone.
        let first = planned(
            [0.0, 10.0, 0.0, 0.0],
            3.0,
            pocket(islands(), json!({ "stepover": 4 })),
        );
        let (corner, size) = AROUND_ISLANDS;
        let large = cut(&first, [0.0, 10.0, 0.0, 0.0], corner, size);
        let mut moves = first.moves.clone();
        let count = moves.len();
        moves.extend(path.moves.iter().map(|step| Move {
            operation: 1,
            ..*step
        }));
        let tools = vec![
            read_tool(&[0.0, 10.0, 0.0, 0.0]).unwrap(),
            read_tool(&FLAT3).unwrap(),
        ];
        let size = [size[0], size[1], 6.0];
        let stock = Stock::block(corner, size, 0.1).unwrap();
        let mut player = Simulation::new(stock, Toolpath::new(tools, moves).unwrap());
        let whole = player.stock().volume(2);
        player.seek((count + path.moves.len()) as f64, usize::MAX);
        let taken = whole - player.stock().volume(2);
        near(taken, (ISLANDS - corners(1.5)) * 6.0, 6.0);
        assert!(taken - large > 60.0);
        // Far less way than for the whole pocket.
        let whole = planned(
            FLAT3,
            3.0,
            pocket(islands(), json!({ "layers": layers, "stepover": 1 })),
        );
        assert!(length(&path.moves) < length(&whole.moves) * 0.5);
    }
}

/// A tool that keeps its load does not get through necks that it only just fits in.
#[test]
fn takes_what_an_earlier_tool_left_to_keep_its_load() {
    const FLAT10: [f64; 4] = [0.0, 10.0, 0.0, 0.0];
    let area = json!([{
        "outer": [[0, 0, 0], [30, 0, 0], [30, 10, 0], [50, 10, 0], [50, 0, 0], [80, 0, 0], [80, 30, 0], [50, 30, 0], [50, 21, 0], [30, 21, 0], [30, 30, 0], [0, 30, 0]],
        "islands": [],
    }]);
    let whole = 2.0 * 900.0 + 20.0 * 11.0;
    for earlier in [true, false] {
        let first = planned(
            FLAT10,
            6.0,
            pocket(
                area.clone(),
                json!({ "layers": true, "stepover": 1, "climb": earlier }),
            ),
        );
        let large = cut(&first, FLAT10, [-2.0, -2.0, -6.0], [84.0, 34.0]);
        assert!(
            large < (whole - 50.0) * 6.0,
            "The neck is too wide for the test: {large}"
        );
        for layers in [false, true] {
            let rest = json!({ "diameter": 10, "leave": 0, "layers": { "stepover": 1, "climb": earlier } });
            let more = json!({ "layers": layers, "stepover": 1, "rest": rest });
            let second = planned(FLAT6, 6.0, pocket(area.clone(), more));
            let mut moves = first.moves.clone();
            moves.extend(second.moves.iter().map(|step| Move {
                operation: 1,
                ..*step
            }));
            let count = moves.len();
            let tools = vec![read_tool(&FLAT10).unwrap(), read_tool(&FLAT6).unwrap()];
            let stock = Stock::block([-2.0, -2.0, -6.0], [84.0, 34.0, 6.0], 0.1).unwrap();
            let mut player = Simulation::new(stock, Toolpath::new(tools, moves).unwrap());
            let before = player.stock().volume(2);
            player.seek(count as f64, usize::MAX);
            // All but the eight corners; the four of the neck that stand out are sharp.
            near(
                before - player.stock().volume(2),
                (whole - 2.0 * corners(3.0)) * 6.0,
                if layers { 14.0 } else { 6.0 },
            );
        }
    }
}

/// Behind a neck that is too narrow for the load the tool goes down again.
#[test]
fn layers_clear_both_sides_of_a_neck() {
    const FLAT10: [f64; 4] = [0.0, 10.0, 0.0, 0.0];
    let area = json!([{
        "outer": [[0, 0, 0], [30, 0, 0], [30, 10, 0], [50, 10, 0], [50, 0, 0], [80, 0, 0], [80, 30, 0], [50, 30, 0], [50, 21, 0], [30, 21, 0], [30, 30, 0], [0, 30, 0]],
        "islands": [],
    }]);
    let path = planned(
        FLAT10,
        6.0,
        pocket(area, json!({ "layers": true, "stepover": 1 })),
    );
    let taken = cut(&path, FLAT10, [-2.0, -2.0, -6.0], [84.0, 34.0]);
    assert!(
        taken > (2.0 * (900.0 - corners(5.0)) - 20.0) * 6.0,
        "{taken}"
    );
    let (most, over) = load(
        &path.moves,
        -6.0,
        5.0,
        [[0.0, 0.0], [80.0, 30.0]],
        0.8_f64.acos().to_degrees() + 3.0,
    );
    assert!(over < 0.002, "{most}° {over}");
}

/// Where the tool is after a share of a move, seen from above.
fn along(step: &Move, from: [f64; 3], t: f64) -> [f64; 2] {
    let Shape::Arc { center, clockwise } = step.shape else {
        return [0, 1].map(|axis| from[axis] + (step.to[axis] - from[axis]) * t);
    };
    let angle = |place: [f64; 3]| (place[1] - center[1]).atan2(place[0] - center[0]);
    let way = if clockwise { -1.0 } else { 1.0 };
    let mut turn = ((angle(step.to) - angle(from)) * way).rem_euclid(2.0 * PI);
    if turn < 1e-9 {
        turn = 2.0 * PI;
    }
    let (sin, cos) = (angle(from) + way * turn * t).sin_cos();
    let radius = (from[0] - center[0]).hypot(from[1] - center[1]);
    [center[0] + radius * cos, center[1] + radius * sin]
}

/// How near the middle of a tool comes to the walls below the top, below zero outside of them, and in which move.
fn nearest(path: &Planned, region: &crate::region::Region) -> (f64, Option<Move>) {
    let mut least = (f64::INFINITY, None);
    let mut from = [0.0_f64, 0.0, 1.0];
    for step in &path.moves {
        if from[2].min(step.to[2]) < -1e-6 {
            for part in 0..=40 {
                let place = along(step, from, f64::from(part) / 40.0);
                let side = if region.contains(place) { 1.0 } else { -1.0 };
                let off = region.clearance(place) * side;
                if off < least.0 {
                    least = (off, Some(*step));
                }
            }
        }
        from = step.to;
    }
    least
}

/// All that the tool does below the top stays off the walls, also where it only just fits in.
#[test]
fn keeps_off_the_walls_where_it_only_just_fits() {
    const FLAT10: [f64; 4] = [0.0, 10.0, 0.0, 0.0];
    let round = (PI / 8.0).tan();
    for gap in [9.9, 9.9999, 10.0, 10.00005, 10.0002, 10.02, 10.3, 12.0] {
        // An island of 14 × 12 with round corners, a gap below the upper wall, and another one on the left.
        let (top, r) = (48.0 - gap, 3.5);
        let (low, left, right) = (top - 12.0, 24.0, 38.0);
        let island = json!([
            [left, low + r, 0],
            [left, top - r, -round],
            [left + r, top, 0],
            [right - r, top, -round],
            [right, top - r, 0],
            [right, low + r, -round],
            [right - r, low, 0],
            [left + r, low, -round]
        ]);
        let area = json!([{
            "outer": [[0, 0, 0], [50, 0, 0], [50, 48, 0], [0, 48, 0]],
            "islands": [island, [[gap, 14, -1], [gap + 12.0, 14, -1]]],
        }]);
        let parsed: Vec<crate::region::Area> = serde_json::from_value(area.clone()).unwrap();
        let region = crate::region::Region::read(&parsed[0], false).unwrap();
        for layers in [false, true] {
            for climb in [false, true] {
                let more = json!({ "layers": layers, "stepover": 2, "climb": climb });
                let path = planned(FLAT10, 6.0, pocket(area.clone(), more));
                let (off, step) = nearest(&path, &region);
                assert!(
                    off > 4.985,
                    "{gap} {layers} {climb}: {off} from a wall in {step:?}"
                );
            }
        }
    }
}

const POCKETS: usize = 20;

/// Pockets with islands of round sizes, so that many of them are just as far from each other as the tool is wide.
#[test]
fn keeps_off_the_walls_of_any_pocket() {
    let mut seed = 12345_u64;
    let mut random = |low: f64, high: f64| {
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        low + (high - low) * ((seed >> 33) as f64 / (1_u64 << 31) as f64)
    };
    let round = |value: f64| (value * 2.0).round() / 2.0;
    for _ in 0..POCKETS {
        let (w, h) = (random(25.0, 70.0).round(), random(25.0, 50.0).round());
        let (mut islands, mut boxes): (Vec<Value>, Vec<[f64; 4]>) = (vec![], vec![]);
        for _ in 0..random(0.0, 5.0) as usize {
            let (x, y) = (round(random(2.0, w - 6.0)), round(random(2.0, h - 6.0)));
            let (right, top) = (round(x + random(3.0, 20.0)), round(y + random(3.0, 20.0)));
            // Within the slanted side of the pocket, and off the other islands.
            let beyond = (right - w) * h * 0.3 + (top - h * 0.7) * w * 0.2;
            let meets = |other: &[f64; 4]| {
                x < other[2] + 0.5
                    && other[0] < right + 0.5
                    && y < other[3] + 0.5
                    && other[1] < top + 0.5
            };
            if right > w - 1.0 || top > h - 1.0 || beyond > -5.0 || boxes.iter().any(meets) {
                continue;
            }
            boxes.push([x, y, right, top]);
            let size = (right - x).min(top - y);
            islands.push(match random(0.0, 3.0) as usize {
                0 => json!([[x, y + size / 2.0, -1], [x + size, y + size / 2.0, -1]]),
                1 => json!([[x, y, 0], [x, top, 0], [right, top, 0], [right, y, 0]]),
                _ => json!([[x, y, 0], [x + 1.0, top, 0], [right, y + 1.0, 0]]),
            });
        }
        let area = json!([{
            "outer": [[0, 0, 0], [w, 0, 0], [w, h * 0.7, 0], [w * 0.8, h, 0], [0, h, 0]],
            "islands": islands,
        }]);
        let parsed: Vec<crate::region::Area> = serde_json::from_value(area.clone()).unwrap();
        let region = crate::region::Region::read(&parsed[0], false).unwrap();
        for kind in 0..6 {
            let (layers, rest) = (kind % 2 == 1, kind / 2);
            let climb = random(0.0, 1.0) < 0.5;
            let leave = if random(0.0, 1.0) < 0.6 { 0.0 } else { 0.25 };
            let diameter = if rest > 0 {
                4.0
            } else {
                round(random(4.0, 10.0))
            };
            let stepover = diameter * random(0.1, 0.45);
            let mut more =
                json!({ "layers": layers, "stepover": stepover, "climb": climb, "leave": leave });
            if rest > 0 {
                more["rest"] = json!({ "diameter": 8, "leave": 0.2 });
            }
            if rest > 1 {
                more["rest"]["layers"] = json!({ "stepover": 1, "climb": !climb });
            }
            let path = planned(
                [0.0, diameter, 0.0, 0.0],
                6.0,
                pocket(area.clone(), more.clone()),
            );
            let (off, step) = nearest(&path, &region);
            assert!(
                off > diameter / 2.0 + leave - 0.015,
                "{off} with {diameter} in {step:?}: {more} {area}"
            );
        }
    }
}

/// How far the tool goes cutting, arcs taken as straight.
fn length(moves: &[Move]) -> f64 {
    moves
        .windows(2)
        .filter(|pair| pair[1].feed.is_some())
        .map(|pair| (pair[0].to[0] - pair[1].to[0]).hypot(pair[0].to[1] - pair[1].to[1]))
        .sum()
}

#[test]
fn says_what_is_too_narrow() {
    // Two rooms with a gap of 4 mm between them, and a corner of radius 2.
    let bulge = (PI / 8.0).tan();
    let area = json!([{
        "outer": [[0, 0, 0], [20, 0, 0], [20, 8, 0], [26, 8, 0], [26, 0, 0], [46, 0, 0], [46, 18, bulge], [44, 20, 0], [26, 20, 0], [26, 12, 0], [20, 12, 0], [20, 20, 0], [0, 20, 0]],
        "islands": [],
    }]);
    for layers in [false, true] {
        let path = planned(
            FLAT6,
            6.0,
            pocket(area.clone(), json!({ "layers": layers })),
        );
        assert_eq!(path.notes.len(), 2, "{:?}", path.notes);
        let taken = cut(&path, FLAT6, [-2.0, -2.0, -6.0], [50.0, 24.0]);
        // The round tool reaches a little into the gap from both sides.
        let into = 9.0 * (2.0_f64 / 3.0).asin() - 2.0 * 5.0_f64.sqrt();
        near(
            taken,
            2.0 * (400.0 - corners(3.0) + into) * 6.0, // Layers leave a sliver there.
            if layers { 14.0 } else { 6.0 },
        );
    }
    let narrow = planned(
        FLAT6,
        6.0,
        pocket(
            json!([{ "outer": rectangle([0.0, 0.0], [30.0, 6.3]), "islands": [] }]),
            json!({ "layers": true }),
        ),
    );
    assert!(
        narrow
            .notes
            .iter()
            .any(|note| note.contains("keep the load")),
        "{:?}",
        narrow.notes
    );
}

#[test]
fn bores_holes_to_their_size() {
    for (diameter, open) in [
        (8.0, 0.0),
        (11.0, 0.0),
        (20.0, 0.0),
        (20.0, 12.0),
        (14.0, 5.0),
    ] {
        for climb in [true, false] {
            let work = json!({
                "kind": "bore", "pitch": 1.5, "stepover": 2.4, "leave": 0, "open": open, "climb": climb,
                "holes": [{ "x": 0, "y": 0, "top": 0, "bottom": -6, "diameter": diameter }],
            });
            let path = planned(FLAT6, 1.0, work);
            let taken = cut(&path, FLAT6, [-12.0, -12.0, -8.0], [24.0, 24.0]);
            // Where it should be open already, it may leave a core.
            let solid = PI * diameter * diameter / 4.0 * 6.0;
            if open == 0.0 {
                near(taken, solid, 2.0);
            } else {
                assert!(taken < solid + 2.0 && taken > solid - PI * open * open / 4.0 * 6.0 - 2.0);
            }
        }
    }
}

/// The largest part of the tool's edge in the material on its way at a depth, in degrees, and the
/// share of the way on which it is more than `limit`. Worked out apart from the planner, on a fine
/// grid. Material thinner than a fiftieth of the tool does not count.
fn load(
    moves: &[Move],
    depth: f64,
    radius: f64,
    [low, high]: [[f64; 2]; 2],
    limit: f64,
) -> (f64, f64) {
    const CELL: f64 = 0.05;
    let size = [0, 1].map(|axis| ((high[axis] - low[axis]) / CELL) as usize + 1);
    let mut solid = vec![true; size[0] * size[1]];
    let clear = |solid: &mut [bool], [x, y]: [f64; 2]| {
        for row in 0..size[1] {
            let off = low[1] + row as f64 * CELL - y;
            let half = (radius * radius - off * off).max(0.0).sqrt();
            let from = (((x - half - low[0]) / CELL).ceil().max(0.0) as usize).min(size[0]);
            let to = (((x + half - low[0]) / CELL).floor() + 1.0).max(0.0) as usize;
            if half > 0.0 && from < to.min(size[0]) {
                solid[row * size[0] + from..row * size[0] + to.min(size[0])].fill(false);
            }
        }
    };
    let (mut most, mut over, mut all): (f64, usize, usize) = (0.0, 0, 0);
    for pair in moves.windows(2) {
        let (from, to) = (pair[0].to, pair[1].to);
        if (to[2] - depth).abs() > 1e-6 || (from[2] - depth).abs() > 1e-6 {
            continue;
        }
        let at = |t: f64| along(&pair[1], from, t);
        let length: f64 = (0..32)
            .map(|index| {
                let (a, b) = (at(f64::from(index) / 32.0), at(f64::from(index + 1) / 32.0));
                (a[0] - b[0]).hypot(a[1] - b[1])
            })
            .sum();
        let count = (length / 0.15).ceil().max(1.0) as usize;
        // The circle at the end of a helix has its own rules.
        let helix = (from[0] - to[0]).hypot(from[1] - to[1]) < 1e-6;
        let mut last = at(0.0);
        for index in 1..=count {
            let place = at(index as f64 / count as f64);
            let way = (place[1] - last[1]).atan2(place[0] - last[0]);
            let edge = (-90..=90)
                .filter(|&angle| {
                    let (sin, cos) = (way + f64::from(angle).to_radians()).sin_cos();
                    let reach = radius * 0.98;
                    let column = ((place[0] + reach * cos - low[0]) / CELL).round();
                    let row = ((place[1] + reach * sin - low[1]) / CELL).round();
                    column >= 0.0
                        && row >= 0.0
                        && (column as usize) < size[0]
                        && (row as usize) < size[1]
                        && solid[row as usize * size[0] + column as usize]
                })
                .count() as f64;
            if !helix {
                most = most.max(edge);
                over += usize::from(edge > limit);
                all += 1;
            }
            clear(&mut solid, place);
            last = place;
        }
    }
    (most, over as f64 / all as f64)
}

#[test]
fn layers_keep_the_load_of_the_tool() {
    let bounds = [[-23.0, -16.0], [23.0, 16.0]];
    for (stepover, climb) in [(0.6, true), (1.5, true), (1.5, false)] {
        let limit = (1.0_f64 - stepover / 3.0).acos().to_degrees();
        let more = json!({ "layers": true, "stepover": stepover, "climb": climb });
        let path = planned(FLAT6, 6.0, pocket(islands(), more));
        let (most, over) = load(&path.moves, -6.0, 3.0, bounds, limit + 3.0);
        // Never near to the half of the tool that rings take in a corner or in full material.
        assert!(
            over < 0.002,
            "{stepover}: {most}° at most, over {limit}° for {over}"
        );
        assert!(
            most < limit + 30.0,
            "{stepover}: {most}° with a limit of {limit}°"
        );
        let rings = planned(
            FLAT6,
            6.0,
            pocket(islands(), json!({ "stepover": stepover })),
        );
        let (most, over) = load(&rings.moves, -6.0, 3.0, bounds, limit + 3.0);
        assert!(most > 90.0 && over > 0.01, "{most}° {over}");
    }
}
