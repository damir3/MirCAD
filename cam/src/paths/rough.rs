//! Clearing a stock down to a part of any shape, one level after another, in layers the tool can take.
//!
//! The part with what stays on it is a shape that a ball of the corner of the tool rolls over. Where
//! the tip of that ball is no higher than a level, the flat end of the tool may be: that is an area
//! with walls, as a pocket is, only that the stock ends somewhere in it.

use serde::Deserialize;

use crate::fit::fit;
use crate::ground::{Bit, Ground};
use crate::heights::Sheet;
use crate::linking::{Writer, levels};
use crate::peel::{Before, Limits, peel};
use crate::region::{Area, Region, Vertices, inside};
use crate::toolpath::{Point, Shape};
use crate::track::{Piece, Point2, TINY, Track, distance};

use super::runs::{Run, Runs, edge};
use super::{Planned, Shared};

#[derive(Deserialize)]
pub struct Rough {
    /// Its outline from above.
    stock: Vertices,
    top: f64,
    bottom: f64,
    /// The thickest layer.
    stepover: f64,
    /// What stays on the part everywhere.
    leave: f64,
    climb: bool,
    /// The steepest way down, in degrees.
    angle: f64,
    /// Only what an earlier tool left.
    rest: Option<Rest>,
}

/// How an earlier tool roughed the same part.
#[derive(Deserialize)]
struct Rest {
    diameter: f64,
    corner: f64,
    leave: f64,
    top: f64,
    bottom: f64,
    stepdown: f64,
    stepover: f64,
    climb: bool,
}

/// How far the levels' walls may be from the part with what stays on it, in mm.
const WALLS: f64 = 0.01;
/// What may be cut of what stays on the part without trying again on a finer grid, in mm.
const SPARE: f64 = 0.03;
/// The smallest edge that rolls over the part. Without one its corners would have no end.
const LEAST: f64 = 0.02;
/// How far outside of the stock the tool may go, besides its own size, in mm.
const MARGIN: f64 = 0.5;

const NARROW: &str = "Some places are too narrow to keep the load and stay.";
const NOTHING: &str = "The earlier tool left nothing that this one can reach.";
const DONE: &str = "There is nothing to clear between the top and the bottom.";

/// A tool at work on a part.
struct Mill<'a> {
    ground: &'a Ground,
    stock: &'a Vertices,
    bit: Bit,
    leave: f64,
    sheet: Sheet,
}

impl<'a> Mill<'a> {
    fn new(ground: &'a Ground, stock: &'a Vertices, bit: Bit, leave: f64, share: f64) -> Self {
        let roll = roll(&bit, leave);
        let out = roll.corner + 1e-3;
        let low = ground.low.map(|value| value - out);
        let high = ground.high.map(|value| value + out);
        let sheet = Sheet::new(low, high, bit.radius() * share, &|place| {
            height(ground, &roll, leave, place)
        });
        Self {
            ground,
            stock,
            bit,
            leave,
            sheet,
        }
    }

    /// Where the flat end of the tool may be at a level, each connected place with what is in it.
    fn areas(&self, level: f64) -> Vec<Area> {
        let roll = roll(&self.bit, self.leave);
        let over = |place: Point2| height(self.ground, &roll, self.leave, place);
        let out = self.bit.radius() + self.bit.flat + MARGIN;
        let Some(around) = Region::around(self.stock, out) else {
            return Vec::new();
        };
        let mut outers: Vec<(Area, f64, Option<Track>)> = vec![(
            Area {
                outer: around,
                islands: Vec::new(),
            },
            f64::INFINITY,
            None,
        )];
        let mut islands = Vec::new();
        for mut points in self.sheet.contours(level, WALLS, &over) {
            let size = area(&points);
            if size.abs() < 1e-4 {
                continue;
            }
            points.push(points[0]);
            let pieces = fit(&points, WALLS);
            let vertices: Vertices = pieces.iter().map(vertex).collect();
            let Some(track) = Track::new(pieces, true) else {
                continue;
            };
            if size > 0.0 {
                outers.push((
                    Area {
                        outer: vertices,
                        islands: Vec::new(),
                    },
                    size,
                    Some(track),
                ));
            } else {
                islands.push((vertices, points[0]));
            }
        }
        for (vertices, place) in islands {
            let holder = outers
                .iter_mut()
                .filter(|(_, _, track)| track.as_ref().is_none_or(|track| inside([track], place)))
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((area, _, _)) = holder {
                area.islands.push(vertices);
            }
        }
        outers.into_iter().map(|(area, _, _)| area).collect()
    }

    fn region(&self, area: &Area, climb: bool) -> Option<Region> {
        Region::read(area, !climb)
    }

    fn block(&self, climb: bool) -> Option<Region> {
        let area = Area {
            outer: self.stock.clone(),
            islands: Vec::new(),
        };
        self.region(&area, climb)
    }

    fn limits(&self, stepover: f64) -> Limits {
        let radius = self.bit.radius();
        Limits {
            radius,
            away: self.bit.flat,
            edge: edge(stepover, radius),
        }
    }
}

/// What rolls over the part in place of the tool: only its edge, with what stays around it.
fn roll(bit: &Bit, leave: f64) -> Bit {
    Bit {
        flat: 0.0,
        corner: (bit.corner + leave).max(LEAST),
    }
}

fn height(ground: &Ground, roll: &Bit, leave: f64, place: Point2) -> Option<f64> {
    Some(ground.touch(roll, place)?.z + leave)
}

fn area(points: &[Point2]) -> f64 {
    (0..points.len())
        .map(|index| {
            let (a, b) = (points[index], points[(index + 1) % points.len()]);
            (a[0] * b[1] - a[1] * b[0]) / 2.0
        })
        .sum()
}

fn vertex(piece: &Piece) -> [f64; 3] {
    let [x, y] = piece.at(0.0).0;
    match piece {
        Piece::Line { .. } => [x, y, 0.0],
        Piece::Arc { sweep, .. } => [x, y, (sweep / 4.0).tan()],
    }
}

/// From the top to the bottom, with a level on each level face of the part.
fn depths(
    ground: &Ground,
    radius: f64,
    leave: f64,
    [top, bottom]: [f64; 2],
    step: f64,
) -> Vec<f64> {
    let mut stops: Vec<f64> = ground
        .levels(radius * radius)
        .into_iter()
        .map(|z| z + leave)
        .filter(|&z| z < top - 1e-3 && z > bottom + 1e-3)
        .collect();
    stops.push(bottom);
    let mut result = Vec::new();
    let mut from = top;
    for stop in stops {
        result.extend(levels(from, stop, step));
        from = stop;
    }
    result
}

impl Rest {
    /// What the earlier tool cleared at one of its levels.
    fn cleared(&self, mill: &Mill, level: f64, climb: bool) -> Result<Before, String> {
        let limits = mill.limits(self.stepover);
        let regions: Vec<_> = mill
            .areas(level)
            .iter()
            .filter_map(|area| Some((mill.region(area, climb)?, mill.region(area, self.climb)?)))
            .collect();
        let air = mill
            .block(self.climb)
            .map(|stock| Before::only_stock(stock, limits.radius));
        Before::in_layers(&regions, self.climb != climb, &limits, air.as_ref())
    }
}

impl Rough {
    pub fn plan(
        &self,
        shared: &Shared,
        ground: &Ground,
        out: &mut Writer,
        planned: &mut Planned,
    ) -> Result<(), String> {
        let bit = shared.bit();
        if bit.flat < bit.radius() * 0.25 {
            return Err("Roughing needs a tool whose end is flat in its middle.".into());
        }
        if !(self.stepover > 0.0 && self.stepover <= bit.flat + 1e-9) {
            return Err(
                "The stepover must not be more than half of the flat end of the tool.".into(),
            );
        }
        if !(self.leave >= 0.0 && self.leave.is_finite()) {
            return Err("The stock to leave must be 0 or more.".into());
        }
        if self.top - self.bottom < TINY {
            return Err("The bottom must be below the top.".into());
        }
        // A grid may miss what is thinner than its cells, so what comes out is checked on the part.
        for share in [0.1, 0.05, 0.025] {
            let first = out.moves.len();
            let notes = planned.notes.len();
            self.clear(shared, ground, &bit, share, out, planned)?;
            if self.keeps_off(ground, &bit, out, first) {
                return Ok(());
            }
            out.moves.truncate(first);
            planned.notes.truncate(notes);
        }
        Err("The part has walls or pins that are too thin for this tool. Use a smaller one.".into())
    }

    fn clear(
        &self,
        shared: &Shared,
        ground: &Ground,
        bit: &Bit,
        share: f64,
        out: &mut Writer,
        planned: &mut Planned,
    ) -> Result<(), String> {
        let mill = Mill::new(ground, &self.stock, *bit, self.leave, share);
        let limits = mill.limits(self.stepover);
        let ways = Runs {
            climb: self.climb,
            angle: self.angle,
        };
        let earlier = self.rest.as_ref().map(|rest| {
            let bit = Bit {
                flat: rest.diameter / 2.0 - rest.corner,
                corner: rest.corner,
            };
            let mill = Mill::new(ground, &self.stock, bit, rest.leave, share);
            let span = [rest.top, rest.bottom];
            let levels = depths(ground, bit.radius(), rest.leave, span, rest.stepdown);
            (rest, mill, levels)
        });
        // What was there before is the same down to the next level of the earlier tool.
        let mut before: Option<(Option<usize>, Before)> = None;
        let mut above = self.top;
        let (mut found, mut left) = (false, 0.0);
        let span = [self.top, self.bottom];
        for level in depths(ground, bit.radius(), self.leave, span, shared.stepdown) {
            let reached = earlier
                .as_ref()
                .and_then(|(_, _, levels)| levels.iter().position(|&z| z <= level + 1e-4));
            if before.as_ref().is_none_or(|(known, _)| *known != reached) {
                let stock = mill.block(self.climb).ok_or("The stock has no outline.")?;
                let made = match (&earlier, reached) {
                    (Some((rest, earlier, levels)), Some(index)) => rest
                        .cleared(earlier, levels[index], self.climb)?
                        .with_stock(stock),
                    _ => Before::only_stock(stock, limits.radius),
                };
                before = Some((reached, made));
            }
            let before = before.as_ref().map(|(_, before)| before);
            let mut areas = mill.areas(level);
            while !areas.is_empty() {
                // The nearest one is next.
                let next = out.place().map_or(0, |[x, y, _]| {
                    (0..areas.len())
                        .min_by(|&a, &b| {
                            let far = |index: usize| {
                                areas[index]
                                    .outer
                                    .iter()
                                    .map(|at| distance([at[0], at[1]], [x, y]))
                                    .fold(f64::INFINITY, f64::min)
                            };
                            far(a).total_cmp(&far(b))
                        })
                        .unwrap_or(0)
                });
                let area = areas.remove(next);
                let Some(region) = mill.region(&area, self.climb) else {
                    continue;
                };
                let peeled = peel(&region, &limits, before)?;
                left += peeled.left;
                for lane in peeled.lanes {
                    found = true;
                    ways.write(&Run::from(lane), above, level, out);
                }
            }
            above = level;
        }
        if left > bit.radius().powi(2) * 0.5 {
            planned.note(NARROW);
        }
        if !found {
            planned.note(if self.rest.is_some() { NOTHING } else { DONE });
        }
        Ok(())
    }

    /// Whether no cut goes into what has to stay.
    fn keeps_off(&self, ground: &Ground, bit: &Bit, out: &Writer, first: usize) -> bool {
        let within = bit.grown(self.leave - SPARE);
        let step = bit.radius() * 0.1;
        let free = |[x, y, z]: Point| {
            z >= ground.top + self.leave
                || ground
                    .touch(&within, [x, y])
                    .is_none_or(|touch| touch.z + self.leave <= z + 2.0 * SPARE)
        };
        let moves = &out.moves[first..];
        let mut from = first.checked_sub(1).map(|index| out.moves[index].to);
        for step_to in moves {
            if let Some(from) = from
                && step_to.feed.is_some()
            {
                let length = (0..3)
                    .map(|axis| (step_to.to[axis] - from[axis]).powi(2))
                    .sum::<f64>()
                    .sqrt();
                let fits = match step_to.shape {
                    Shape::Line => {
                        let count = (length / step).ceil().max(1.0) as usize;
                        (1..=count).all(|index| {
                            let t = index as f64 / count as f64;
                            free(
                                [0, 1, 2]
                                    .map(|axis| from[axis] + (step_to.to[axis] - from[axis]) * t),
                            )
                        })
                    }
                    Shape::Arc { .. } => super::along_arc(from, step_to, step).all(free),
                };
                if !fits {
                    return false;
                }
            }
            from = Some(step_to.to);
        }
        true
    }
}
