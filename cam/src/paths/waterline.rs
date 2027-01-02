//! Passes around the part at one height after another, for what is steep.

use serde::Deserialize;

use crate::fit::fit;
use crate::ground::{Ground, Touch};
use crate::heights::{Sheet, trace};
use crate::linking::{Writer, levels};
use crate::toolpath::Point;
use crate::track::{Piece, Point2, Track, distance};

use super::finish::{Finish, Finisher, away, spans};
use super::{Planned, Shared};

#[derive(Deserialize)]
pub struct Waterline {
    #[serde(flatten)]
    finish: Finish,
    climb: bool,
}

const NOTHING: &str = "No tool from above touches anything here that is steep enough.";
const MOST_LEVELS: f64 = 20_000.0;
/// What is a little less steep belongs to it too, so that nothing stays beside other passes.
const SHARED: f64 = 3.0;

/// One way around at a height, or a part of it.
struct Turn {
    z: f64,
    track: Track,
    /// The middles of the balls along it.
    middles: Vec<Point>,
}

struct Climber<'a> {
    finisher: Finisher<'a>,
    sheet: Sheet,
    /// The normal of a place that is just steep enough goes up by this.
    up: f64,
    step: f64,
}

impl Waterline {
    pub fn plan(
        &self,
        shared: &Shared,
        ground: &Ground,
        part: &[[Point; 3]],
        out: &mut Writer,
        planned: &mut Planned,
    ) -> Result<(), String> {
        let finisher = Finisher::new(&self.finish, shared, ground, part)?;
        let radius = finisher.bit.radius();
        let low = ground.low.map(|value| value - radius);
        let high = ground.high.map(|value| value + radius);
        let up = (finisher.set.slope - SHARED).max(0.0).to_radians().cos();
        let top = std::cell::Cell::new(f64::NEG_INFINITY);
        let sheet = Sheet::new(low, high, (radius * 0.25).min(1.5), &|place| {
            let touch = finisher.touch(place)?;
            if touch.z > top.get()
                && touch.normal[2] <= up + 1e-9
                && (finisher.set.rest.is_some() || finisher.wanted(&touch))
            {
                top.set(touch.z);
            }
            Some(touch.z)
        });
        let (top, bottom) = (top.get(), finisher.set.bottom);
        if top <= bottom {
            planned.note(NOTHING);
            return Ok(());
        }
        if (top - bottom) / shared.stepdown > MOST_LEVELS {
            return Err("There are too many levels. Take a larger stepdown.".into());
        }
        let climber = Climber {
            finisher,
            sheet,
            up,
            step: shared.stepdown,
        };
        let mut turns: Vec<Turn> = Vec::new();
        let mut last: Option<(f64, Vec<Turn>)> = None;
        for z in levels(top, bottom, shared.stepdown) {
            let own = climber.turns(z, None);
            if let Some((above, before)) = last.take() {
                let mut between = Vec::new();
                climber.fill([above, z], [&before, &own], 3, &mut between);
                turns.extend(before);
                turns.extend(between);
            }
            last = Some((z, own));
        }
        turns.extend(last.into_iter().flat_map(|(_, own)| own));
        if turns.is_empty() {
            planned.note(NOTHING);
        }
        climber.write(turns, self.climb, out);
        Ok(())
    }
}

impl Climber<'_> {
    /// Where the tool touches the part when it goes along it at a height, with the part to its right.
    fn beside(&self, place: Point2, way: Point2, z: f64) -> Touch {
        let right = [way[1], -way[0]];
        let bit = &self.finisher.bit;
        let inside = self.finisher.set.tolerance * 2.0;
        let near = [place[0] + right[0] * inside, place[1] + right[1] * inside];
        let tip = [place[0], place[1], z - self.finisher.set.leave];
        if let Some(touch) = self.finisher.touch(near) {
            let own = bit.tip(touch.at, touch.normal);
            let off: f64 = (0..3).map(|axis| (own[axis] - tip[axis]).powi(2)).sum();
            if off < (0.1 + inside).powi(2) {
                return Touch { z, ..touch };
            }
        }
        // Along an upright wall it is far down to where it stands, or far up.
        let radius = bit.radius();
        Touch {
            z,
            at: [
                place[0] + right[0] * radius,
                place[1] + right[1] * radius,
                tip[2] + bit.corner,
            ],
            normal: [-right[0], -right[1], 0.0],
        }
    }

    /// The ways around at a height. With those above and below, only where the ridge is high.
    fn turns(&self, z: f64, between: Option<[&[Turn]; 2]>) -> Vec<Turn> {
        let tolerance = self.finisher.set.tolerance * 0.5;
        let over = |place: Point2| self.finisher.touch(place).map(|touch| touch.z);
        let mut result = Vec::new();
        for mut points in self.sheet.contours(z, tolerance, &over) {
            points.push(points[0]);
            let Some(track) = Track::new(fit(&points, tolerance), true) else {
                continue;
            };
            let length = track.length();
            let step = (self.finisher.bit.corner * 0.15).min(self.step.max(0.1));
            let count = (length / step).ceil().max(8.0) as usize;
            let at = |index: usize| length * index as f64 / count as f64;
            let marked: Vec<bool> = (0..count)
                .map(|index| {
                    let (place, way) = track.at(at(index));
                    let touch = self.beside(place, way, z);
                    touch.normal[2] <= self.up + 1e-9
                        && self.finisher.wanted(&touch)
                        && between.is_none_or(|turns| {
                            let far = turns
                                .iter()
                                .flat_map(|turns| turns.iter())
                                .map(|turn| away(&turn.middles, touch.at))
                                .fold(f64::INFINITY, f64::min);
                            self.finisher.is_high(far)
                        })
                })
                .collect();
            let middles = |from: f64, to: f64| -> Vec<Point> {
                let count = ((to - from) / step).ceil().max(1.0) as usize;
                (0..=count)
                    .map(|index| {
                        let [x, y] = track.at(from + (to - from) * index as f64 / count as f64).0;
                        self.finisher.middle([x, y, z])
                    })
                    .collect()
            };
            // A little farther on both sides.
            let more = (self.step / step).ceil().max(1.0) as usize;
            let wide: Vec<bool> = (0..count)
                .map(|index| {
                    (0..=2 * more)
                        .any(|off| marked[(index + count * (more + 1) + off - more) % count])
                })
                .collect();
            let Some(start) = (0..count).find(|&index| !wide[index]) else {
                result.push(Turn {
                    z,
                    middles: middles(0.0, length),
                    track,
                });
                continue;
            };
            let turned: Vec<bool> = (0..count)
                .map(|index| wide[(start + index) % count])
                .collect();
            for [from, to] in spans(&turned) {
                let (from, to) = (at(start + from), at(start + to));
                if let Some(part) = Track::new(track.between(from, to), false) {
                    result.push(Turn {
                        z,
                        middles: middles(from, to),
                        track: part,
                    });
                }
            }
        }
        result
    }

    fn fill(
        &self,
        [above, below]: [f64; 2],
        turns: [&[Turn]; 2],
        depth: usize,
        out: &mut Vec<Turn>,
    ) {
        if depth == 0 || self.finisher.set.scallop.is_none() {
            return;
        }
        let z = (above + below) / 2.0;
        let own = self.turns(z, Some(turns));
        if own.is_empty() {
            return;
        }
        self.fill([above, z], [turns[0], &own], depth - 1, out);
        self.fill([z, below], [&own, turns[1]], depth - 1, out);
        out.extend(own);
    }

    /// From the top down, staying at a wall as long as it goes on.
    fn write(&self, mut turns: Vec<Turn>, climb: bool, out: &mut Writer) {
        turns.sort_by(|a, b| b.z.total_cmp(&a.z));
        let near = (self.step * 3.0).max(self.finisher.bit.radius());
        while !turns.is_empty() {
            let from = out.place();
            let far = |turn: &Turn, [x, y, _]: Point| {
                if turn.track.closed {
                    turn.track.nearest([x, y]).1
                } else {
                    let end = if climb { 0.0 } else { turn.track.length() };
                    distance(turn.track.at(end).0, [x, y])
                }
            };
            let next = from
                .and_then(|from| {
                    // The next one down that is near.
                    let first = turns.partition_point(|turn| turn.z > from[2] + 1e-6);
                    let last = turns.partition_point(|turn| turn.z >= from[2] - self.step * 2.0);
                    (first..last).find(|&index| far(&turns[index], from) <= near)
                })
                .or_else(|| {
                    let same = turns.partition_point(|turn| turn.z >= turns[0].z - 1e-6);
                    (0..same).min_by(|&a, &b| {
                        let far = |index: usize| from.map_or(0.0, |from| far(&turns[index], from));
                        far(a).total_cmp(&far(b))
                    })
                })
                .unwrap_or(0);
            let Turn { z, track, .. } = turns.remove(next);
            let track = if track.closed {
                let start = from.map_or(0.0, |[x, y, _]| track.nearest([x, y]).0);
                track.started_at(start)
            } else {
                track
            };
            let mut pieces: Vec<Piece> = track.pieces().map(|(_, piece)| *piece).collect();
            if !climb {
                pieces = pieces.iter().rev().map(Piece::reversed).collect();
            }
            let [x, y] = pieces[0].at(0.0).0;
            self.finisher.reach([x, y, z], near, out);
            for piece in &pieces {
                self.go(piece, z, out);
            }
        }
    }

    /// Along a piece, and up where the part is in the way after all.
    fn go(&self, piece: &Piece, z: f64, out: &mut Writer) {
        let feed = out.feeds.cut;
        let step = self.finisher.bit.corner * 0.1;
        let tolerance = self.finisher.set.tolerance;
        let over = |place: Point2| self.finisher.height(place);
        let count = (piece.length() / step).ceil().max(1.0) as usize;
        let at = |index: usize| piece.at(index as f64 / count as f64).0;
        // A hair less all around, as beside an upright wall the heights change at once.
        let (bit, leave) = (&self.finisher.bit, self.finisher.set.leave);
        let within = bit.grown(-2.0 * tolerance);
        let free = |place: Point2| {
            self.finisher
                .ground
                .touch(&within, place)
                .is_none_or(|touch| touch.z + within.corner <= z - leave + bit.corner)
        };
        if (0..=count).all(|index| free(at(index))) {
            out.piece(piece, z, feed);
            return;
        }
        let raised = |place: Point2| Some(over(place).unwrap_or(z).max(z));
        for index in 0..count {
            if let Some(way) = trace(at(index), at(index + 1), step, tolerance, &raised) {
                for &place in &way[1..] {
                    out.line(place, feed);
                }
            }
        }
    }
}
