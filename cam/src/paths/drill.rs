//! Holes, one by one from above.

use serde::Deserialize;

use crate::linking::{Writer, nearest_order};

use super::{Cycle, Planned};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CycleKind {
    /// Down in one go.
    Drill,
    /// Out of the hole after each peck, to clear the chips.
    Peck,
    /// A little up after each peck, to break the chips.
    Chip,
    /// In and out at the pitch of the thread.
    Tap,
}

#[derive(Deserialize)]
pub struct Drill {
    holes: Vec<Hole>,
    cycle: CycleKind,
    /// How deep each peck goes.
    peck: f64,
}

#[derive(Deserialize)]
struct Hole {
    x: f64,
    y: f64,
    /// Where the material starts, and how far down the tip goes.
    top: f64,
    bottom: f64,
}

/// How far over the last depth a rapid move back into the hole stops, and how far up a chip is broken.
const PECK_GAP: f64 = 0.5;

impl Drill {
    pub fn plan(&self, out: &mut Writer, planned: &mut Planned) -> Result<(), String> {
        let pecks = matches!(self.cycle, CycleKind::Peck | CycleKind::Chip);
        if pecks && !(self.peck.is_finite() && self.peck > 0.0) {
            return Err("The depth of a peck must be above zero.".into());
        }
        let places: Vec<_> = self.holes.iter().map(|hole| [hole.x, hole.y]).collect();
        let Some(&corner) = places
            .iter()
            .min_by(|a, b| (a[0] + a[1]).total_cmp(&(b[0] + b[1])))
        else {
            return Ok(());
        };
        let feed = out.feeds.plunge;
        for index in nearest_order(&places, corner) {
            let &Hole { x, y, top, bottom } = &self.holes[index];
            let from = out.heights.approach(top);
            out.go([x, y], from);
            let first = out.moves.len();
            let step = self.peck.max(PECK_GAP / 10.0);
            let gap = PECK_GAP.min(step / 2.0);
            // Controls count the pecks of a cycle from where the feed starts, not from the material.
            let mut depth = from;
            while pecks && depth - step > bottom + 1e-6 {
                depth -= step;
                out.line([x, y, depth], feed);
                if self.cycle == CycleKind::Peck {
                    out.rapid([x, y, from]);
                    out.rapid([x, y, depth + gap]);
                } else {
                    out.rapid([x, y, depth + gap]);
                }
            }
            out.line([x, y, bottom], feed);
            if self.cycle == CycleKind::Tap {
                out.line([x, y, from], feed);
            } else {
                out.rapid([x, y, from]);
            }
            planned.cycles.push(Cycle {
                kind: self.cycle,
                place: [x, y, bottom],
                from,
                peck: if pecks { step } else { 0.0 },
                feed,
                first,
                count: out.moves.len() - first,
            });
        }
        Ok(())
    }
}
