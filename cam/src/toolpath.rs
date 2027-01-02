//! A toolpath as the viewer, the simulation and the posts share it: moves of the tip of a tool,
//! in the coordinates of the program.

use crate::tool::Tool;
use crate::track::long;

pub type Point = [f64; 3];

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shape {
    Line,
    /// Around a vertical axis through this point. The height changes evenly, so an arc may be a helix.
    /// An arc that ends where it starts is a full turn.
    Arc {
        center: [f64; 2],
        clockwise: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Move {
    pub to: Point,
    pub shape: Shape,
    /// In mm/min; nothing for a rapid move.
    pub feed: Option<f64>,
    /// Which operation it belongs to, by its place in the list of operations.
    pub operation: u16,
}

#[derive(Clone, Debug)]
pub struct Toolpath {
    /// The tool of each operation.
    pub tools: Vec<Tool>,
    pub moves: Vec<Move>,
}

/// Numbers per operation and per move in the flat form that JavaScript sends.
pub const TOOL_FIELDS: usize = 4;
pub const MOVE_FIELDS: usize = 8;

/// How many operations a mark on the stock can tell apart, with one number kept for the stock itself.
pub const MAX_OPERATIONS: usize = 4095;

/// How far the ends of an arc may differ in their distance from its center, in mm.
const ARC_TOLERANCE: f64 = 0.01;
/// How far the lines that stand for an arc may be from it, in mm.
const CHORD: f64 = 0.001;

/// A tool from its flat form.
pub fn read_tool(tool: &[f64; TOOL_FIELDS]) -> Result<Tool, String> {
    match tool[0] as u8 {
        0 => Tool::flat(tool[1]),
        1 => Tool::ball(tool[1]),
        2 => Tool::bull(tool[1], tool[2]),
        3 => Tool::cone(tool[1], tool[2], tool[3]),
        _ => Err("The toolpath has an unknown kind of tool.".into()),
    }
}

/// Moves in the flat form, as `Toolpath::read` takes them.
pub fn pack_moves(moves: &[Move]) -> Vec<f64> {
    moves
        .iter()
        .flat_map(|step| {
            let (kind, center) = match step.shape {
                Shape::Line if step.feed.is_none() => (0.0, [0.0; 2]),
                Shape::Line => (1.0, [0.0; 2]),
                Shape::Arc { center, clockwise } => (if clockwise { 2.0 } else { 3.0 }, center),
            };
            let [x, y, z] = step.to;
            [
                kind,
                x,
                y,
                z,
                center[0],
                center[1],
                step.feed.unwrap_or(0.0),
                f64::from(step.operation),
            ]
        })
        .collect()
}

impl Toolpath {
    /// Read the flat form. A tool is its kind (0 flat, 1 ball, 2 bull, 3 cone), its diameter and two
    /// numbers of that kind: the corner radius, or the angle and the diameter of the tip.
    /// A move is its kind (0 rapid, 1 line, 2 clockwise arc, 3 counterclockwise arc), its end x, y, z,
    /// the center x, y of an arc, the feed and the operation.
    pub fn read(tools: &[f64], moves: &[f64]) -> Result<Self, String> {
        if !tools.len().is_multiple_of(TOOL_FIELDS) || !moves.len().is_multiple_of(MOVE_FIELDS) {
            return Err("The toolpath is incomplete.".into());
        }
        let tools = tools
            .as_chunks::<TOOL_FIELDS>()
            .0
            .iter()
            .map(read_tool)
            .collect::<Result<Vec<_>, _>>()?;
        let moves = moves
            .as_chunks::<MOVE_FIELDS>()
            .0
            .iter()
            .map(|fields| {
                let arc = |clockwise| Shape::Arc {
                    center: [fields[4], fields[5]],
                    clockwise,
                };
                let (shape, rapid) = match fields[0] as u8 {
                    0 => (Shape::Line, true),
                    1 => (Shape::Line, false),
                    2 => (arc(true), false),
                    3 => (arc(false), false),
                    _ => return Err("The toolpath has an unknown kind of move.".to_string()),
                };
                Ok(Move {
                    to: [fields[1], fields[2], fields[3]],
                    shape,
                    feed: (!rapid).then_some(fields[6]),
                    operation: fields[7] as u16,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Self::new(tools, moves)
    }

    pub fn new(tools: Vec<Tool>, moves: Vec<Move>) -> Result<Self, String> {
        if tools.len() > MAX_OPERATIONS {
            return Err(format!("A toolpath has up to {MAX_OPERATIONS} operations."));
        }
        let mut from: Option<Point> = None;
        for (index, step) in moves.iter().enumerate() {
            let fail = |what: &str| Err(format!("Move {} {what}.", index + 1));
            if usize::from(step.operation) >= tools.len() {
                return fail("belongs to no operation");
            }
            if step.to.iter().any(|value| !value.is_finite()) {
                return fail("has no end");
            }
            if step
                .feed
                .is_some_and(|feed| !(feed.is_finite() && feed > 0.0))
            {
                return fail("needs a feed greater than zero");
            }
            if let Shape::Arc { center, .. } = step.shape {
                let Some(from) = from else {
                    return fail("is an arc without a start");
                };
                let radius = |point: Point| long(point[0] - center[0], point[1] - center[1]);
                let (start, end) = (radius(from), radius(step.to));
                if !(start > 0.0 && (start - end).abs() <= ARC_TOLERANCE) {
                    return fail("is an arc whose ends are not at one distance from its center");
                }
            }
            from = Some(step.to);
        }
        Ok(Self { tools, moves })
    }

    /// Where a move starts: where the one before ended. The first move of a tool has no start,
    /// as the tool comes down to its end from above.
    pub fn start(&self, index: usize) -> Option<Point> {
        let before = &self.moves[index.checked_sub(1)?];
        self.same_tool(before.operation, self.moves[index].operation)
            .then_some(before.to)
    }

    fn same_tool(&self, a: u16, b: u16) -> bool {
        a == b || self.tools[usize::from(a)] == self.tools[usize::from(b)]
    }

    /// The part of a move between two places on it, 0 at its start and 1 at its end, as points of straight lines.
    pub fn points(&self, index: usize, from: f64, to: f64) -> Vec<Point> {
        let step = &self.moves[index];
        let Some(start) = self.start(index) else {
            return vec![step.to, step.to];
        };
        let Shape::Arc { center, clockwise } = step.shape else {
            let at = |t: f64| {
                if t >= 1.0 {
                    step.to
                } else {
                    [0, 1, 2].map(|axis| start[axis] + (step.to[axis] - start[axis]) * t)
                }
            };
            return vec![at(from), at(to)];
        };
        let (radius, first, sweep) = arc(start, step.to, center, clockwise);
        let turn = 2.0 * (1.0 - (CHORD / radius).min(1.0)).acos();
        let count = (sweep.abs() * (to - from) / turn).ceil().max(1.0);
        (0..=count as usize)
            .map(|piece| {
                let t = from + (to - from) * piece as f64 / count;
                if t <= 0.0 {
                    return start;
                }
                if t >= 1.0 {
                    return step.to;
                }
                let angle = first + sweep * t;
                [
                    center[0] + radius * angle.cos(),
                    center[1] + radius * angle.sin(),
                    start[2] + (step.to[2] - start[2]) * t,
                ]
            })
            .collect()
    }
}

/// The radius of an arc, the angle it starts at and how far it turns, counterclockwise if positive.
pub(crate) fn arc(from: Point, to: Point, center: [f64; 2], clockwise: bool) -> (f64, f64, f64) {
    use std::f64::consts::TAU;
    let angle = |point: Point| (point[1] - center[1]).atan2(point[0] - center[0]);
    let first = angle(from);
    let mut sweep = (angle(to) - first).rem_euclid(TAU);
    if from[0] == to[0] && from[1] == to[1] {
        sweep = if clockwise { -TAU } else { TAU };
    } else if clockwise {
        sweep -= TAU;
    }
    let radius = long(from[0] - center[0], from[1] - center[1]);
    (radius, first, sweep)
}

#[cfg(test)]
mod tests {
    use super::{Move, Shape, Toolpath};
    use crate::tool::Tool;

    fn path(moves: &[(Shape, [f64; 3])]) -> Result<Toolpath, String> {
        let moves = moves
            .iter()
            .map(|&(shape, to)| Move {
                to,
                shape,
                feed: Some(600.0),
                operation: 0,
            })
            .collect();
        Toolpath::new(vec![Tool::flat(6.0).unwrap()], moves)
    }

    fn length(points: &[[f64; 3]]) -> f64 {
        points
            .windows(2)
            .map(|pair| (pair[1][0] - pair[0][0]).hypot(pair[1][1] - pair[0][1]))
            .sum()
    }

    #[test]
    fn arcs_turn_the_way_they_say() {
        use std::f64::consts::PI;
        let around = |clockwise| Shape::Arc {
            center: [0.0, 0.0],
            clockwise,
        };
        for (clockwise, to, turn) in [
            (false, [0.0, 10.0, 0.0], PI / 2.0),
            (true, [0.0, 10.0, 0.0], 1.5 * PI),
            (false, [10.0, 0.0, -2.0], 2.0 * PI),
            (true, [10.0, 0.0, -2.0], 2.0 * PI),
        ] {
            let path = path(&[(Shape::Line, [10.0, 0.0, 0.0]), (around(clockwise), to)]).unwrap();
            let points = path.points(1, 0.0, 1.0);
            assert!((length(&points) - 10.0 * turn).abs() < 0.01);
            assert_eq!(points.last(), Some(&to));
            assert_eq!(points[1][1] < 0.0, clockwise);
        }
    }

    #[test]
    fn refuses_broken_paths() {
        let arc = Shape::Arc {
            center: [0.0, 0.0],
            clockwise: false,
        };
        assert!(path(&[(arc, [1.0, 0.0, 0.0])]).is_err());
        assert!(path(&[(Shape::Line, [1.0, 0.0, 0.0]), (arc, [2.0, 0.0, 0.0])]).is_err());
        assert!(path(&[(Shape::Line, [f64::NAN, 0.0, 0.0])]).is_err());
        assert!(Toolpath::read(&[0.0, 6.0, 0.0, 0.0], &[1.0; 8]).is_err());
        assert!(Toolpath::read(&[0.0, 6.0, 0.0], &[]).is_err());
    }
}
