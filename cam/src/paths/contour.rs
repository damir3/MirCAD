//! Along walls, beside them by the radius of the tool.

use cavalier_contours::polyline::{PlineSource, Polyline};
use serde::Deserialize;

use crate::linking::{Raised, Writer, levels};
use crate::region::offset;
use crate::track::{Piece, Point2, TINY, Track, distance, polyline};

use super::{Entry, Planned, Shared, Tab, Vertices};

#[derive(Deserialize)]
pub struct Contour {
    walls: Vec<Wall>,
    top: f64,
    bottom: f64,
    /// How much material stays on the walls.
    leave: f64,
    /// The tool goes with the wall to its right: with a spindle that turns clockwise, it climbs.
    climb: bool,
    entry: Entry,
    /// The steepest way down along the wall or a helix, in degrees.
    angle: f64,
    /// The radius of the arcs that lead to the wall and away from it.
    lead: f64,
    tabs: Option<Tabs>,
}

#[derive(Deserialize)]
struct Wall {
    /// The tool is to the left of the way these go.
    vertices: Vertices,
    closed: bool,
    /// Where its tabs are, from 0 at the first vertex to 1. Without these they are spread evenly.
    tabs: Option<Vec<f64>>,
}

#[derive(Deserialize)]
struct Tabs {
    /// How many each closed wall gets.
    count: usize,
    width: f64,
    /// From the bottom of the cut.
    height: f64,
}

/// A wall as it was given, and where the tool goes beside it.
struct Side {
    track: Track,
    /// It goes around the outside of something.
    outer: bool,
    raised: Vec<Raised>,
}

const NARROW: &str = "Some of the contour is too narrow for the tool.";
const NO_TABS: &str = "Some tabs do not fit their contour.";
const NO_HELIX: &str = "There is no room for a helix, so the tool goes down along the contour.";

impl Contour {
    pub fn plan(
        &self,
        shared: &Shared,
        out: &mut Writer,
        planned: &mut Planned,
    ) -> Result<(), String> {
        let radius = shared.tool.radius();
        let away = radius + self.leave;
        if away <= TINY || away.is_nan() {
            return Err("The tool would go inside of the wall.".into());
        }
        if !(self.angle > 0.0 && self.angle <= 90.0) {
            return Err("The angle of the way down must be from 0° to 90°.".into());
        }
        let lines: Vec<Option<Polyline<f64>>> = self
            .walls
            .iter()
            .map(|wall| polyline(&wall.vertices, wall.closed))
            .collect();
        let walls: Vec<Track> = lines.iter().flatten().filter_map(Track::read).collect();
        let tabs = self.place_tabs(&lines, radius, planned);
        let mut sides = self.sides(&lines, away, planned);
        for tab in &tabs {
            let mut met = false;
            for side in &mut sides {
                met |= self.raise(side, tab, away, radius);
            }
            if !met {
                planned.note(NO_TABS);
            }
        }
        planned.tabs = tabs;
        for side in &mut sides {
            if !self.climb {
                side.turn_around();
            }
            if side.track.closed {
                side.start_well();
            }
        }
        for index in order(&sides) {
            self.cut(shared, &sides[index], &walls, away, out, planned);
        }
        Ok(())
    }

    /// Where the middle of the tool goes: to the left of every wall, and no nearer to any of them.
    fn sides(
        &self,
        lines: &[Option<Polyline<f64>>],
        away: f64,
        planned: &mut Planned,
    ) -> Vec<Side> {
        let mut result = Vec::new();
        let mut closed = Vec::new();
        for (wall, line) in self.walls.iter().zip(lines) {
            let Some(line) = line else { continue };
            let own = line.parallel_offset(away);
            if own.is_empty() {
                planned.note(NARROW);
            }
            if wall.closed {
                closed.push(line.clone());
            } else {
                result.extend(own);
            }
        }
        if !closed.is_empty() {
            let borders: Vec<Track> = closed.iter().filter_map(Track::read).collect();
            let (loops, all) = offset(&closed, &borders, away);
            if !all {
                planned.note(NARROW);
            }
            result.extend(loops.into_iter().map(|one| one.line));
        }
        result
            .iter()
            .filter_map(|line| {
                let track = Track::read(line)?;
                Some(Side {
                    outer: track.closed && !track.turns_left(),
                    track,
                    raised: Vec::new(),
                })
            })
            .collect()
    }

    /// The tabs on the walls, those without a place spread evenly and, if they can be, on straight pieces.
    fn place_tabs(
        &self,
        lines: &[Option<Polyline<f64>>],
        radius: f64,
        planned: &mut Planned,
    ) -> Vec<Tab> {
        let Some(tabs) = &self.tabs else {
            return Vec::new();
        };
        let top = (self.bottom + tabs.height).min(self.top);
        let mut result = Vec::new();
        for (index, (wall, line)) in self.walls.iter().zip(lines).enumerate() {
            let Some(track) = line.as_ref().and_then(Track::read) else {
                continue;
            };
            if !wall.closed {
                continue;
            }
            let length = track.length();
            let places = wall
                .tabs
                .clone()
                .unwrap_or_else(|| spread(&track, tabs.count, tabs.width + 2.0 * radius));
            if places.is_empty() && tabs.count > 0 {
                planned.note(NO_TABS);
            }
            for at in places {
                let ([x, y], _) = track.at(at * length);
                result.push(Tab {
                    wall: index,
                    at,
                    place: [x, y, top],
                });
            }
        }
        result
    }

    /// Keep the tool up over a tab if it is beside this track.
    fn raise(&self, side: &mut Side, tab: &Tab, away: f64, radius: f64) -> bool {
        let half = self.tabs.as_ref().map_or(0.0, |tabs| tabs.width) / 2.0 + radius;
        let [x, y, height] = tab.place;
        let (at, distance) = side.track.nearest([x, y]);
        // In a sharp corner the tool is farther from the wall.
        let beside = distance <= away * 1.5 + 0.01 && side.track.length() > 2.0 * half;
        if beside {
            side.raised.push(Raised {
                from: at - half,
                to: at + half,
                height,
            });
        }
        beside
    }

    /// The largest radius up to `wanted` with which the tool can turn beside the start of the cut.
    fn room(&self, wanted: f64, [point, way]: [Point2; 2], walls: &[Track], away: f64) -> f64 {
        let mut radius = wanted;
        while radius > 0.1 {
            let center = beside(point, way, self.free() * radius);
            if walls
                .iter()
                .all(|wall| wall.nearest(center).1 >= radius + away - 1e-4)
            {
                return radius;
            }
            radius *= 0.7;
        }
        0.0
    }

    /// The side without the wall: 1 is to the left.
    fn free(&self) -> f64 {
        if self.climb { 1.0 } else { -1.0 }
    }

    /// A quarter of a turn that ends at a place of the cut, or starts there.
    fn lead(&self, [point, way]: [Point2; 2], radius: f64, entering: bool) -> Piece {
        let free = self.free();
        let center = beside(point, way, free * radius);
        let angle = (point[1] - center[1]).atan2(point[0] - center[0]);
        let quarter = free * std::f64::consts::FRAC_PI_2;
        Piece::Arc {
            center,
            radius,
            start: if entering { angle - quarter } else { angle },
            sweep: quarter,
        }
    }

    fn cut(
        &self,
        shared: &Shared,
        side: &Side,
        walls: &[Track],
        away: f64,
        out: &mut Writer,
        planned: &mut Planned,
    ) {
        let track = &side.track;
        let length = track.length();
        let start = <[Point2; 2]>::from(track.at(0.0));
        let feeds = out.feeds;
        let approach = out.heights.approach(self.top);
        let slope = self.angle.to_radians().tan();
        let depths = levels(self.top, self.bottom, shared.stepdown);
        let lead = self.room(self.lead, start, walls, away);
        let mut helix = 0.0;
        if self.entry == Entry::Helix && track.closed {
            helix = self.room(shared.tool.radius() * 0.8, start, walls, away);
            // A circle much smaller than the tool is as bad as a plunge.
            if helix < shared.tool.radius() * 0.25 {
                helix = 0.0;
                planned.note(NO_HELIX);
            }
        }
        let plunge = self.entry == Entry::Plunge || self.angle > 89.9;
        let lead_in = |out: &mut Writer, z: f64| {
            if lead > 0.0 {
                out.piece(&self.lead(start, lead, true), z, feeds.cut);
            }
        };
        let entrance = if lead > 0.0 && plunge {
            self.lead(start, lead, true).at(0.0).0
        } else {
            start[0]
        };

        if !track.closed {
            let end = <[Point2; 2]>::from(track.at(length));
            let after = self.room(self.lead, end, walls, away);
            let mut above = approach;
            for &z in &depths {
                out.go(entrance, approach);
                let [x, y] = entrance;
                if plunge {
                    out.line([x, y, z], feeds.plunge);
                    lead_in(out, z);
                } else {
                    out.line([x, y, above], feeds.plunge);
                    // Down on the way there and back.
                    let mut from = above;
                    while from - z > TINY {
                        let reach = ((from - z) / slope / 2.0).min(length);
                        let to = (from - 2.0 * reach * slope).max(z);
                        let middle = (from + to) / 2.0;
                        out.follow(track, [0.0, reach], [from, middle], &[], feeds.ramp);
                        let back = track.reversed();
                        out.follow(
                            &back,
                            [length - reach, length],
                            [middle, to],
                            &[],
                            feeds.ramp,
                        );
                        from = to;
                    }
                }
                out.follow(track, [0.0, length], [z, z], &[], feeds.cut);
                if after > 0.0 {
                    out.piece(&self.lead(end, after, false), z, feeds.cut);
                }
                above = z;
            }
            return;
        }

        out.go(entrance, approach);
        let mut at = 0.0;
        let mut from = approach;
        if plunge {
            for (index, &z) in depths.iter().enumerate() {
                let floor = floor_at(side, at, z);
                if let Some([x, y, _]) = out.place() {
                    out.line([x, y, floor], feeds.plunge);
                }
                if index == 0 {
                    lead_in(out, floor);
                }
                out.follow(track, [at, at + length], [z, z], &side.raised, feeds.cut);
            }
        } else if helix > 0.0 {
            let center = beside(start[0], start[1], self.free() * helix);
            let angle = (start[0][1] - center[1]).atan2(start[0][0] - center[0]);
            let lap = std::f64::consts::TAU * helix;
            for &z in &depths {
                let turns = ((from - z) / (lap * slope)).ceil().max(1.0) as usize;
                for turn in 1..=turns {
                    let piece = Piece::Arc {
                        center,
                        radius: helix,
                        start: angle,
                        sweep: self.free() * std::f64::consts::TAU,
                    };
                    let down = from + (z - from) * turn as f64 / turns as f64;
                    out.piece(&piece, down, feeds.ramp);
                }
                out.follow(track, [at, at + length], [z, z], &side.raised, feeds.cut);
                from = z;
            }
        } else if length * slope <= shared.stepdown {
            // A lap is not longer than the way down of one pass: go down without a stop.
            let reach = (from - self.bottom) / slope;
            out.follow(
                track,
                [0.0, reach],
                [from, self.bottom],
                &side.raised,
                feeds.ramp,
            );
            at = reach;
            let z = self.bottom;
            out.follow(track, [at, at + length], [z, z], &side.raised, feeds.cut);
        } else {
            for &z in &depths {
                let reach = (from - z) / slope;
                out.follow(track, [at, at + reach], [from, z], &side.raised, feeds.ramp);
                at += reach;
                out.follow(track, [at, at + length], [z, z], &side.raised, feeds.cut);
                from = z;
            }
        }
        let end = <[Point2; 2]>::from(track.at(at));
        let after = self.room(self.lead, end, walls, away);
        if after > 0.0 {
            let z = out.place().map_or(self.bottom, |place| place[2]);
            out.piece(&self.lead(end, after, false), z, feeds.cut);
        }
    }
}

impl Side {
    fn turn_around(&mut self) {
        let length = self.track.length();
        self.track = self.track.reversed();
        for tab in &mut self.raised {
            (tab.from, tab.to) = (length - tab.to, length - tab.from);
        }
    }

    /// Start in the middle of the longest piece that is clear of the tabs.
    fn start_well(&mut self) {
        let length = self.track.length();
        let clear = |at: f64| {
            self.raised
                .iter()
                .map(|tab| {
                    let middle = (tab.from + tab.to) / 2.0;
                    let off = (at - middle).rem_euclid(length);
                    off.min(length - off) - (tab.to - tab.from) / 2.0
                })
                .fold(f64::INFINITY, f64::min)
        };
        let best = self
            .track
            .pieces()
            .flat_map(|(from, piece)| {
                let size = piece.length();
                // A straight piece is better to lead to than an arc.
                let worth = if matches!(piece, Piece::Line { .. }) {
                    size
                } else {
                    size / 4.0
                };
                [0.5, 0.25, 0.75, 0.1, 0.9].map(|share| {
                    let at = from + size * share;
                    let free = clear(at);
                    (
                        at,
                        if free > 0.0 {
                            worth * (1.0 - (share - 0.5).abs())
                        } else {
                            free
                        },
                    )
                })
            })
            .max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.total_cmp(&a.0)))
            .map_or(0.0, |(at, _)| at);
        self.track = self.track.started_at(best);
        for tab in &mut self.raised {
            tab.from -= best;
            tab.to -= best;
        }
    }
}

/// How deep the tool can go down at a place, over a tab there.
fn floor_at(side: &Side, at: f64, z: f64) -> f64 {
    let length = side.track.length();
    side.raised
        .iter()
        .filter(|tab| (at - tab.from).rem_euclid(length) < tab.to - tab.from)
        .map(|tab| tab.height)
        .fold(z, f64::max)
}

fn beside(point: Point2, way: Point2, left: f64) -> Point2 {
    [point[0] - way[1] * left, point[1] + way[0] * left]
}

/// Openings come before the outline that holds the part, and each time the nearest one is next.
fn order(sides: &[Side]) -> Vec<usize> {
    let first = |side: &Side| side.track.at(0.0).0;
    let mut from: Option<Point2> = None;
    let mut result = Vec::new();
    for outside in [false, true] {
        let mut left: Vec<usize> = (0..sides.len())
            .filter(|&index| sides[index].outer == outside)
            .collect();
        while !left.is_empty() {
            let next = match from {
                None => 0,
                Some(from) => (0..left.len())
                    .min_by(|&a, &b| {
                        distance(first(&sides[left[a]]), from)
                            .total_cmp(&distance(first(&sides[left[b]]), from))
                    })
                    .unwrap_or(0),
            };
            let index = left.remove(next);
            from = Some(first(&sides[index]));
            result.push(index);
        }
    }
    result
}

/// Middles of evenly spaced tabs as shares of the length. One near a corner moves to the straight piece beside it.
fn spread(track: &Track, count: usize, size: f64) -> Vec<f64> {
    let length = track.length();
    let count = count.min((length / (size * 1.5)) as usize);
    let gap = length / count.max(1) as f64;
    (0..count)
        .map(|index| {
            let wanted = gap * (index as f64 + 0.5);
            let moved = track
                .pieces()
                .filter(|(_, piece)| matches!(piece, Piece::Line { .. }) && piece.length() >= size)
                .map(|(from, piece)| {
                    wanted.clamp(from + size / 2.0, from + piece.length() - size / 2.0)
                })
                .min_by(|a, b| (a - wanted).abs().total_cmp(&(b - wanted).abs()))
                .filter(|at| (at - wanted).abs() < (gap - size) / 2.0);
            moved.unwrap_or(wanted) / length
        })
        .collect()
}
