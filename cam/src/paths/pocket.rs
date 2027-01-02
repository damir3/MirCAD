//! Clearing areas between walls: along them from the inside out, or in layers the tool can take.

use serde::Deserialize;

use crate::linking::{Writer, levels};
use crate::peel::{Before, Limits, peel};
use crate::region::{Area, Region, away};
use crate::rings::{Reach, Ring, rings};
use crate::track::{Piece, TINY, Track};

use super::runs::{Run, Runs, Start, edge};
use super::{Entry, Planned, Shared};

#[derive(Deserialize)]
pub struct Pocket {
    areas: Vec<Area>,
    top: f64,
    bottom: f64,
    /// How far the rings are apart or, in layers, how thick these are at most.
    stepover: f64,
    /// How much material stays on the walls.
    leave: f64,
    climb: bool,
    entry: Entry,
    /// The steepest way down, in degrees.
    angle: f64,
    /// In layers that never take more than the stepover.
    layers: bool,
    /// Only what an earlier tool left.
    rest: Option<Rest>,
}

#[derive(Deserialize)]
struct Rest {
    diameter: f64,
    /// What it left on the walls besides.
    leave: f64,
    /// When it kept its load, and did not get everywhere.
    #[serde(default)]
    layers: Option<Layers>,
}

/// How an earlier tool went in layers.
#[derive(Deserialize)]
struct Layers {
    stepover: f64,
    climb: bool,
}

const NARROW: &str = "Some of the pocket is too narrow for the tool and stays.";
const CORNERS: &str = "Some corners are too tight for the tool.";
const LOADED: &str =
    "Some of the pocket is too narrow to keep the load and stays. Clear it with Pocket.";
const NO_HELIX: &str = "There is no room for a helix, so the tool goes down along the pocket.";
const NOTHING: &str = "The earlier tool left nothing that this one can reach.";

impl Rest {
    fn cleared(&self, area: &Area, climb: bool) -> Result<Before, String> {
        let radius = self.diameter / 2.0;
        let away = radius + self.leave;
        let read = |climb: bool| Region::read(area, !climb).ok_or("There is nothing to clear.");
        let region = read(climb)?;
        let Some(layers) = &self.layers else {
            return Ok(Before::everywhere(&region, away, radius));
        };
        let own = read(layers.climb)?;
        let limits = Limits {
            radius,
            away,
            edge: edge(layers.stepover, radius),
        };
        Before::in_layers(&[(region, own)], layers.climb != climb, &limits, None)
    }
}

impl Pocket {
    pub fn plan(
        &self,
        shared: &Shared,
        out: &mut Writer,
        planned: &mut Planned,
    ) -> Result<(), String> {
        let (radius, flat) = (shared.tool.radius(), shared.tool.flat_radius());
        let off = radius + self.leave;
        if off <= TINY || off.is_nan() {
            return Err("The tool would go inside of the wall.".into());
        }
        if !(self.angle > 0.0 && self.angle <= 90.0) {
            return Err("The angle of the way down must be from 0° to 90°.".into());
        }
        if self.layers && flat < radius - TINY {
            return Err("Adaptive clearing needs a tool with a flat end.".into());
        }
        if !(self.stepover > 0.0 && self.stepover <= flat + 1e-9) {
            return Err(
                "The stepover must not be more than half of the flat end of the tool.".into(),
            );
        }
        if let Some(rest) = &self.rest
            && rest.diameter / 2.0 <= radius + TINY
        {
            return Err("The earlier tool must be wider than this one.".into());
        }
        let mut regions: Vec<(Region, &Area)> = self
            .areas
            .iter()
            .filter_map(|area| Some((Region::read(area, !self.climb)?, area)))
            .collect();
        if regions.is_empty() {
            return Err("There is nothing to clear.".into());
        }
        let ways = Runs {
            climb: self.climb,
            angle: self.angle,
        };
        let mut found = false;
        while !regions.is_empty() {
            // The nearest one is next.
            let from = out
                .place()
                .map(|[x, y, _]| [if self.climb { x } else { -x }, y]);
            let next = from.map_or(0, |from| {
                (0..regions.len())
                    .min_by(|&a, &b| {
                        let far = |index: usize| regions[index].0.clearance(from);
                        far(a).total_cmp(&far(b))
                    })
                    .unwrap_or(0)
            });
            let (region, area) = regions.remove(next);
            self.look(&region, off, planned);
            let before = match &self.rest {
                Some(rest) => Some(rest.cleared(area, self.climb)?),
                None => None,
            };
            let runs = if self.layers {
                self.in_layers(&region, shared, off, before.as_ref(), planned)?
            } else {
                let found = rings(&region, off, self.stepover, radius, before.as_ref());
                self.in_rings(&region, shared, off, found, planned)
            };
            found |= !runs.is_empty();
            let mut above = self.top;
            for z in levels(self.top, self.bottom, shared.stepdown) {
                for run in &runs {
                    ways.write(run, above, z, out);
                }
                above = z;
            }
        }
        if !found && self.rest.is_some() {
            planned.note(NOTHING);
        }
        Ok(())
    }

    /// Say what the tool does not get to.
    fn look(&self, region: &Region, off: f64, planned: &mut Planned) {
        let loops = region.inset(off);
        for (_, piece) in region.borders().flat_map(Track::pieces) {
            if away(loops.iter().map(|one| &one.track), piece.at(0.5).0) > off + 0.05 {
                planned.note(if matches!(piece, Piece::Line { .. }) {
                    NARROW
                } else {
                    CORNERS
                });
            }
        }
    }

    fn in_layers(
        &self,
        region: &Region,
        shared: &Shared,
        off: f64,
        before: Option<&Before>,
        planned: &mut Planned,
    ) -> Result<Vec<Run>, String> {
        let radius = shared.tool.radius();
        let limits = Limits {
            radius,
            away: off,
            edge: edge(self.stepover, radius),
        };
        let peeled = peel(region, &limits, before)?;
        // Slivers in the corners of the grid are not worth a word.
        if peeled.left > radius * radius * 0.1 {
            planned.note(LOADED);
        }
        Ok(peeled.lanes.into_iter().map(Run::from).collect())
    }

    fn in_rings(
        &self,
        region: &Region,
        shared: &Shared,
        off: f64,
        rings: Vec<Ring>,
        planned: &mut Planned,
    ) -> Vec<Run> {
        let radius = shared.tool.radius();
        let count = rings.len();
        let goes_on: Vec<bool> = (0..count)
            .map(|index| {
                rings
                    .get(index + 1)
                    .is_some_and(|next| next.reach == Reach::On)
            })
            .collect();
        rings
            .into_iter()
            .zip(goes_on)
            .map(|(ring, goes_on)| {
                let Ring {
                    reach,
                    link,
                    track,
                    wall,
                } = ring;
                let (place, way) = track.at(0.0);
                let start = match reach {
                    Reach::On => Start::On,
                    Reach::Over => Start::Down,
                    Reach::Down if self.entry == Entry::Plunge || self.angle > 89.9 => Start::Down,
                    Reach::Down => {
                        // A circle that touches the ring from its inside.
                        let mut helix = if self.entry == Entry::Helix {
                            radius * 0.8
                        } else {
                            0.0
                        };
                        let center =
                            |helix: f64| [place[0] - way[1] * helix, place[1] + way[0] * helix];
                        while helix > 0.0 && region.clearance(center(helix)) < helix + off - 1e-4 {
                            helix = if helix > radius * 0.25 {
                                helix * 0.8
                            } else {
                                0.0
                            };
                        }
                        if helix > 0.0 {
                            Start::Helix {
                                center: center(helix),
                                radius: helix,
                            }
                        } else {
                            if self.entry == Entry::Helix {
                                planned.note(NO_HELIX);
                            }
                            Start::Ramp
                        }
                    }
                };
                let mut pieces = link;
                pieces.extend(track.pieces().map(|(_, piece)| *piece));
                // Off the wall before the tool goes up, where there is room.
                if wall && track.closed && !goes_on {
                    let away = [
                        place[0] - way[1] * radius * 0.2,
                        place[1] + way[0] * radius * 0.2,
                    ];
                    if region.clearance(away) >= off {
                        pieces.push(Piece::Line {
                            from: place,
                            to: away,
                        });
                    }
                }
                Run { start, pieces }
            })
            .collect()
    }
}
