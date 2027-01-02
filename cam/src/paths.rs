//! The moves of each kind of operation.

mod bore;
mod contour;
mod drill;
mod face;
mod finish;
mod parallel;
mod pocket;
mod rough;
mod runs;
#[cfg(test)]
mod shape_tests;
#[cfg(test)]
mod tests;
mod waterline;

use serde::Deserialize;

use crate::ground::{Bit, Ground};
use crate::linking::{Feeds, Heights, Writer};
use crate::region::Vertices;
use crate::tool::Tool;
use crate::toolpath::{Move, Point, Shape, TOOL_FIELDS, arc, read_tool};

/// An operation with everything it needs, in the coordinates of the program. `camJob.ts` writes it.
#[derive(Deserialize)]
struct Job {
    tool: [f64; TOOL_FIELDS],
    feeds: Feeds,
    heights: Heights,
    /// The deepest that one pass goes under the one before.
    stepdown: f64,
    work: Work,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Work {
    Face(face::Face),
    Contour(contour::Contour),
    Drill(drill::Drill),
    Pocket(pocket::Pocket),
    Bore(bore::Bore),
    Rough(rough::Rough),
    Parallel(parallel::Parallel),
    Waterline(waterline::Waterline),
}

/// How the tool gets down into the material.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Entry {
    /// Down along the wall.
    Ramp,
    /// Around a circle beside the wall; where there is no room for one, along the wall.
    Helix,
    Plunge,
}

/// A hole made by a canned cycle, which some controls write as one block.
#[derive(Clone, Copy, Debug)]
pub struct Cycle {
    pub kind: drill::CycleKind,
    pub place: Point,
    /// Where the feed down starts.
    pub from: f64,
    /// How deep each peck goes, if it pecks.
    pub peck: f64,
    pub feed: f64,
    /// The moves that stand for it.
    pub first: usize,
    pub count: usize,
}

impl Cycle {
    pub fn packed(&self) -> [f64; 9] {
        let [x, y, z] = self.place;
        [
            f64::from(self.kind as u8),
            x,
            y,
            z,
            self.from,
            self.peck,
            self.feed,
            self.first as f64,
            self.count as f64,
        ]
    }
}

pub struct Tab {
    /// Which contour it is on, and where: 0 at its first vertex, 1 back there.
    pub wall: usize,
    pub at: f64,
    /// The middle of its top, at the wall.
    pub place: Point,
}

#[derive(Default)]
pub struct Planned {
    pub moves: Vec<Move>,
    pub cycles: Vec<Cycle>,
    pub tabs: Vec<Tab>,
    pub notes: Vec<String>,
}

impl Planned {
    /// Say something once.
    fn note(&mut self, text: &str) {
        if !self.notes.iter().any(|note| note == text) {
            self.notes.push(text.into());
        }
    }
}

struct Shared {
    tool: Tool,
    stepdown: f64,
}

impl Shared {
    fn bit(&self) -> Bit {
        let flat = self.tool.flat_radius();
        Bit {
            flat,
            corner: self.tool.radius() - flat,
        }
    }
}

/// Places along an arc that are at most `step` from each other, without its start.
fn along_arc(from: Point, step_to: &Move, step: f64) -> impl Iterator<Item = Point> {
    let (center, clockwise) = match step_to.shape {
        Shape::Arc { center, clockwise } => (center, clockwise),
        Shape::Line => ([0.0; 2], false),
    };
    let (radius, first, sweep) = arc(from, step_to.to, center, clockwise);
    let count = (radius * sweep.abs() / step).ceil().max(1.0) as usize;
    let to = step_to.to;
    (1..=count).map(move |index| {
        let t = index as f64 / count as f64;
        let (sin, cos) = (first + sweep * t).sin_cos();
        [
            center[0] + radius * cos,
            center[1] + radius * sin,
            from[2] + (to[2] - from[2]) * t,
        ]
    })
}

/// `part` is the triangles of the part, which the operations in three dimensions go by.
pub fn plan(job: &str, part: &[[Point; 3]]) -> Result<Planned, String> {
    let job: Job = serde_json::from_str(job).map_err(|error| format!("Read operation: {error}"))?;
    let positive = |value: f64| value.is_finite() && value > 0.0;
    let Feeds { cut, plunge, ramp } = job.feeds;
    if ![cut, plunge, ramp, job.stepdown].into_iter().all(positive) {
        return Err("Feeds and the depth of a pass must be above zero.".into());
    }
    let shared = Shared {
        tool: read_tool(&job.tool)?,
        stepdown: job.stepdown,
    };
    let mut writer = Writer::new(job.feeds, job.heights);
    let mut planned = Planned::default();
    let ground =
        || Ground::new(part, shared.tool.radius()).ok_or("There is no part to go by.".to_string());
    match job.work {
        Work::Face(face) => face.plan(&shared, &mut writer)?,
        Work::Contour(contour) => contour.plan(&shared, &mut writer, &mut planned)?,
        Work::Drill(drill) => drill.plan(&mut writer, &mut planned)?,
        Work::Pocket(pocket) => pocket.plan(&shared, &mut writer, &mut planned)?,
        Work::Bore(bore) => bore.plan(&shared, &mut writer)?,
        Work::Rough(rough) => rough.plan(&shared, &ground()?, &mut writer, &mut planned)?,
        Work::Parallel(parallel) => {
            parallel.plan(&shared, &ground()?, part, &mut writer, &mut planned)?;
        }
        Work::Waterline(waterline) => {
            waterline.plan(&shared, &ground()?, part, &mut writer, &mut planned)?;
        }
    }
    writer.leave();
    planned.moves = writer.moves;
    Ok(planned)
}
