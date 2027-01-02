//! Holes wider than the tool, made by going around in them.

use std::f64::consts::TAU;

use serde::Deserialize;

use crate::linking::{Writer, nearest_order};
use crate::track::Piece;

use super::Shared;

#[derive(Deserialize)]
pub struct Bore {
    holes: Vec<Hole>,
    /// How far down each turn goes.
    pitch: f64,
    /// How far one way around is from the next one out.
    stepover: f64,
    /// How much material stays on the walls.
    leave: f64,
    /// The diameter that is open already.
    open: f64,
    climb: bool,
}

#[derive(Deserialize)]
struct Hole {
    x: f64,
    y: f64,
    top: f64,
    bottom: f64,
    diameter: f64,
}

impl Bore {
    pub fn plan(&self, shared: &Shared, out: &mut Writer) -> Result<(), String> {
        let (radius, flat) = (shared.tool.radius(), shared.tool.flat_radius());
        if !(self.pitch > 0.0 && self.stepover > 0.0 && self.stepover <= 2.0 * flat + 1e-9) {
            return Err(
                "The stepover must be above 0 and not more than the flat end of the tool.".into(),
            );
        }
        let places: Vec<_> = self.holes.iter().map(|hole| [hole.x, hole.y]).collect();
        let from = places.first().copied().unwrap_or([0.0; 2]);
        for index in nearest_order(&places, from) {
            let hole = &self.holes[index];
            let last = hole.diameter / 2.0 - radius - self.leave;
            if last < 0.01 {
                return Err("The tool must be narrower than the holes.".into());
            }
            // In solid material the tool clears its own middle. Around what is open it takes one step more.
            let middle = if self.open > 0.0 {
                (self.open / 2.0 - radius + self.stepover).max(self.stepover.min(flat))
            } else {
                flat * 0.95
            }
            .min(last);
            let count = ((last - middle) / self.stepover - 1e-6).ceil().max(0.0) as usize;
            let approach = out.heights.approach(hole.top);
            for step in 0..=count {
                let around = if count == 0 {
                    last
                } else {
                    middle + (last - middle) * step as f64 / count as f64
                };
                let circle = Piece::Arc {
                    center: [hole.x, hole.y],
                    radius: around,
                    start: 0.0,
                    sweep: if self.climb { TAU } else { -TAU },
                };
                out.go([hole.x + around, hole.y], approach);
                let turns = ((approach - hole.bottom) / self.pitch - 1e-6)
                    .ceil()
                    .max(1.0) as usize;
                for turn in 1..=turns {
                    let down = approach + (hole.bottom - approach) * turn as f64 / turns as f64;
                    out.piece(&circle, down, out.feeds.ramp);
                }
                out.piece(&circle, hole.bottom, out.feeds.cut);
                // Off the wall before the tool goes up.
                let inside = around - radius.min(around) * 0.5;
                out.line([hole.x + inside, hole.y, hole.bottom], out.feeds.cut);
            }
        }
        Ok(())
    }
}
