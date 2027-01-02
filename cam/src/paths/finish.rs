//! What the finishing passes over a part of any shape have in common: where the tool may be, where it
//! has something to do, and how it gets from one pass to the next.

use serde::Deserialize;

use crate::ground::{Bit, Ground, Touch};
use crate::heights::{thinned, trace};
use crate::linking::{APPROACH, Writer};
use crate::toolpath::Point;
use crate::track::{Point2, distance};

use super::Shared;

#[derive(Deserialize)]
pub struct Finish {
    /// The tip goes no lower.
    pub bottom: f64,
    /// What stays on the part.
    pub leave: f64,
    /// How steep the part is at most where the passes go along it, or at least where they go around
    /// it, in degrees.
    pub slope: f64,
    /// How far the lines may be from the part, in mm.
    pub tolerance: f64,
    /// The highest ridge between passes of a ball. Where the part bends in, there are more of them.
    pub scallop: Option<f64>,
    /// What the roughing left. Without it the tool goes down slowly from where it moves fast.
    pub over: Option<Over>,
    /// Only on these triangles of the part, as ranges.
    pub only: Option<Vec<[usize; 2]>>,
    /// Only where a larger tool did not get to.
    pub rest: Option<Larger>,
}

#[derive(Clone, Copy, Deserialize)]
pub struct Over {
    /// All around the part, and how high the steps between the levels are.
    leave: f64,
    step: f64,
}

#[derive(Clone, Copy, Deserialize)]
pub struct Larger {
    diameter: f64,
    corner: f64,
}

/// What counts as near to a chosen face, in mm.
const NEAR: f64 = 0.05;
/// A larger tool left nothing where it left less than this, in mm.
const LEFT: f64 = 0.02;
/// Ridges may be this much higher before there is another pass.
const HIGHER: f64 = 1.1;

pub struct Finisher<'a> {
    pub ground: &'a Ground,
    /// The tool with what stays around it.
    pub bit: Bit,
    pub set: &'a Finish,
    chosen: Option<Ground>,
}

impl<'a> Finisher<'a> {
    pub fn new(
        set: &'a Finish,
        shared: &Shared,
        ground: &'a Ground,
        part: &[[Point; 3]],
    ) -> Result<Self, String> {
        let bit = shared.bit();
        if bit.corner < 1e-6 {
            return Err("Finishing a shape needs a ball or a bull nose tool.".into());
        }
        if !(set.leave >= 0.0 && set.leave.is_finite()) {
            return Err("The stock to leave must be 0 or more.".into());
        }
        if !(set.tolerance > 0.0 && set.tolerance <= 1.0) {
            return Err("The tolerance must be above 0 and up to 1 mm.".into());
        }
        if !(0.0..=90.0).contains(&set.slope) {
            return Err("The slope must be from 0° to 90°.".into());
        }
        if set.scallop.is_some() && bit.flat > 1e-6 {
            return Err("Only a ball leaves ridges of a given height.".into());
        }
        let chosen = match &set.only {
            None => None,
            Some(ranges) => {
                let own: Vec<_> = ranges
                    .iter()
                    .filter_map(|&[from, to]| part.get(from..to))
                    .flatten()
                    .copied()
                    .collect();
                Some(
                    Ground::new(&own, bit.radius())
                        .ok_or("No tool from above touches the faces.")?,
                )
            }
        };
        Ok(Self {
            ground,
            bit: bit.grown(set.leave),
            set,
            chosen,
        })
    }

    pub fn touch(&self, place: Point2) -> Option<Touch> {
        let touch = self.ground.touch(&self.bit, place)?;
        Some(Touch {
            z: touch.z + self.set.leave,
            ..touch
        })
    }

    /// The lowest the tip may be at a place. Nothing where there is no part.
    pub fn height(&self, place: Point2) -> Option<f64> {
        self.touch(place).map(|touch| touch.z.max(self.set.bottom))
    }

    /// The middle of a ball whose tip is at a place.
    pub fn middle(&self, [x, y, z]: Point) -> Point {
        [x, y, z + self.bit.corner - self.set.leave]
    }

    /// Whether a tool there is on a chosen face, and takes what a larger one left.
    pub fn wanted(&self, touch: &Touch) -> bool {
        let near = self
            .chosen
            .as_ref()
            .is_none_or(|chosen| chosen.is_near(touch.at, NEAR));
        near && self
            .set
            .rest
            .as_ref()
            .is_none_or(|rest| !self.reached(rest, touch))
    }

    /// Whether a larger tool gets to where this one touches the part.
    fn reached(&self, larger: &Larger, touch: &Touch) -> bool {
        let bit = Bit {
            flat: larger.diameter / 2.0 - larger.corner,
            corner: larger.corner,
        };
        let [x, y, z] = bit.tip(touch.at, touch.normal);
        let up = touch.normal[2];
        let clear = |place: Point2| {
            let lift = self
                .ground
                .touch(&bit, place)
                .map_or(0.0, |found| (found.z - z).max(0.0));
            // On a wall, going up a little changes little.
            let left = lift * up + lift * lift / (2.0 * bit.corner.max(1e-3)) * (1.0 - up);
            left <= LEFT
        };
        if bit.flat > 0.0 && up > 1.0 - 1e-6 {
            // Anywhere under its flat end.
            return (0..=8).any(|index| {
                let (sin, cos) = (f64::from(index) * std::f64::consts::FRAC_PI_4).sin_cos();
                let out = if index == 8 { 0.0 } else { bit.flat * 0.95 };
                clear([x + out * cos, y + out * sin])
            });
        }
        clear([x, y])
    }

    /// Whether the ridge at a place would be too high with the balls of passes this far from it.
    pub fn is_high(&self, away: f64) -> bool {
        self.set
            .scallop
            .is_some_and(|most| away - self.bit.corner > most * HIGHER + self.set.tolerance)
    }

    /// Go to the start of a pass: over the part if it is near, and else from above.
    pub fn reach(&self, to: Point, near: f64, out: &mut Writer) {
        let feeds = out.feeds;
        if let Some(from) = out.place()
            && distance([from[0], from[1]], [to[0], to[1]]) <= near
            && let Some(way) = self.slide(from, to)
        {
            for &place in &way[1..] {
                out.line(place, feeds.cut);
            }
            return;
        }
        let place = [to[0], to[1]];
        let retract = out.heights.retract;
        let clear = self.set.over.map_or(retract, |over| {
            let around = self.bit.grown(over.leave);
            let top = self
                .ground
                .touch(&around, place)
                .map_or(to[2], |touch| touch.z + self.set.leave + over.leave);
            retract.min(top.max(to[2]) + over.step + APPROACH)
        });
        out.go(place, clear);
        out.line(to, feeds.plunge);
    }

    /// A way over the part that is nowhere lower than straight from one place to the other.
    fn slide(&self, from: Point, to: Point) -> Option<Vec<Point>> {
        let (a, b) = ([from[0], from[1]], [to[0], to[1]]);
        let length = distance(a, b);
        if length < 1e-6 {
            return Some(vec![from, to]);
        }
        let over = |place: Point2| {
            let t = (distance(a, place) / length).clamp(0.0, 1.0);
            Some(
                self.height(place)
                    .unwrap_or(f64::NEG_INFINITY)
                    .max(from[2] + (to[2] - from[2]) * t),
            )
        };
        let mut way = trace(a, b, self.bit.corner * 0.2, self.set.tolerance, &over)?;
        way[0] = from;
        way.push(to);
        // Not over a hill.
        let top = way.iter().map(|place| place[2]).fold(from[2], f64::max);
        (top - from[2].max(to[2]) <= self.bit.corner)
            .then(|| thinned(&way, self.set.tolerance * 0.5))
    }
}

/// Runs of places that are marked, each from its first to its last.
pub fn spans(marked: &[bool]) -> Vec<[usize; 2]> {
    let mut result = Vec::new();
    let mut from = None;
    for index in 0..=marked.len() {
        match (from, marked.get(index).copied().unwrap_or(false)) {
            (None, true) => from = Some(index),
            (Some(start), false) => {
                result.push([start, index - 1]);
                from = None;
            }
            _ => {}
        }
    }
    result
}

/// How far a place is from a line through others.
pub fn away(points: &[Point], place: Point) -> f64 {
    points
        .windows(2)
        .map(|pair| {
            let along = [0, 1, 2].map(|axis| pair[1][axis] - pair[0][axis]);
            let off = [0, 1, 2].map(|axis| place[axis] - pair[0][axis]);
            let square: f64 = along.iter().map(|value| value * value).sum();
            let t = ((0..3).map(|axis| off[axis] * along[axis]).sum::<f64>() / square.max(1e-18))
                .clamp(0.0, 1.0);
            (0..3)
                .map(|axis| (off[axis] - along[axis] * t).powi(2))
                .sum::<f64>()
        })
        .fold(f64::INFINITY, f64::min)
        .sqrt()
}
