//! Ways of a tool at one depth, and how it gets down to them.

use std::f64::consts::{PI, TAU};

use crate::fit::fit;
use crate::linking::Writer;
use crate::peel::{Lane, Way};
use crate::track::{Piece, Point2, TINY, Track, distance};

/// How the tool gets down to a depth or on at it.
pub enum Start {
    Helix {
        center: Point2,
        radius: f64,
    },
    /// Down along the closed way that follows.
    Ramp,
    /// Straight down: into the air, or into the material where nothing else fits.
    Down,
    /// Over what is clear.
    Clear(Vec<Point2>),
    On,
}

pub struct Run {
    pub start: Start,
    pub pieces: Vec<Piece>,
}

/// How much the tool goes up on its way over what is clear, in mm.
const LIFT: f64 = 0.2;
/// What a machine does without cutting, in mm/min, to tell which way is faster.
const RAPID: f64 = 3000.0;

/// How far lines and arcs may be from the steps of a tool in layers, in mm.
const STEPS: f64 = 0.004;

/// The part of a tool's edge that cuts a layer, in radians.
pub fn edge(layer: f64, radius: f64) -> f64 {
    (1.0 - layer / radius).clamp(-1.0, 1.0).acos()
}

impl From<Lane> for Run {
    fn from(lane: Lane) -> Self {
        Self {
            start: match lane.way {
                Way::Helix { center, radius } => Start::Helix { center, radius },
                Way::Over => Start::Down,
                Way::Along(points) => Start::Clear(points),
            },
            pieces: fit(&lane.points, STEPS),
        }
    }
}

/// What all runs of an operation have in common.
pub struct Runs {
    /// Runs are as they are in climb milling, and are turned over the y axis for the other way.
    pub climb: bool,
    /// The steepest way down, in degrees.
    pub angle: f64,
}

impl Runs {
    /// Turned back over the y axis if the region was.
    fn turned<T: Turn>(&self, what: T) -> T {
        if self.climb { what } else { what.over() }
    }

    /// Go through a run at a depth, where everything above another one is clear.
    pub fn write(&self, run: &Run, above: f64, z: f64, out: &mut Writer) {
        let feeds = out.feeds;
        let approach = out.heights.approach(above);
        let slope = self.angle.to_radians().tan();
        let first = run.pieces.first().map(|piece| self.turned(piece.at(0.0).0));
        match &run.start {
            Start::Helix { center, radius } => {
                let start = first.map_or(0.0, |[x, y]| {
                    let center = self.turned(*center);
                    (y - center[1]).atan2(x - center[0])
                });
                // With no way after it, it starts to the right.
                let start = if first.is_some() {
                    start
                } else if self.climb {
                    0.0
                } else {
                    PI
                };
                let center = self.turned(*center);
                let circle = Piece::Arc {
                    center,
                    radius: *radius,
                    start,
                    sweep: if self.climb { TAU } else { -TAU },
                };
                out.go(circle.at(0.0).0, approach);
                let turns = ((approach - z) / (TAU * radius * slope)).ceil().max(1.0) as usize;
                for turn in 1..=turns {
                    let down = approach + (z - approach) * turn as f64 / turns as f64;
                    out.piece(&circle, down, feeds.ramp);
                }
                out.piece(&circle, z, feeds.cut);
            }
            Start::Ramp => {
                let pieces: Vec<Piece> =
                    run.pieces.iter().map(|piece| self.turned(*piece)).collect();
                // What closes the way, without the last step off the wall.
                let closing = pieces.iter().position(|piece| {
                    first.is_some_and(|first| distance(piece.at(1.0).0, first) < 1e-4)
                });
                let Some(track) =
                    closing.and_then(|last| Track::new(pieces[..=last].to_vec(), true))
                else {
                    return;
                };
                out.go(track.at(0.0).0, approach);
                let reach = (approach - z) / slope;
                out.follow(&track, [0.0, reach], [approach, z], &[], feeds.ramp);
                // Around once more at the depth, and on to where the next one starts.
                let length = track.length();
                let end = ((reach + length) / length - 1e-9).ceil() * length;
                out.follow(&track, [reach, end], [z, z], &[], feeds.cut);
                return;
            }
            Start::Down => {
                if let Some(place) = first {
                    out.go(place, approach);
                    out.line([place[0], place[1], z], feeds.plunge);
                }
            }
            Start::Clear(points) => {
                let (Some(from), Some(place)) = (out.place(), first) else {
                    return;
                };
                let along: f64 = points
                    .windows(2)
                    .map(|pair| distance(pair[0], pair[1]))
                    .sum();
                let apart = distance([from[0], from[1]], place);
                let over = (2.0 * (out.heights.retract - z) + apart) / RAPID
                    + (approach - z) / feeds.plunge;
                if along / feeds.cut > over {
                    out.go(place, approach);
                    out.line([place[0], place[1], z], feeds.plunge);
                } else if along > TINY {
                    let up = (z + LIFT).min(above.max(z));
                    out.line([from[0], from[1], up], feeds.cut);
                    for &point in points {
                        let [x, y] = self.turned(point);
                        out.line([x, y, up], feeds.cut);
                    }
                    out.line([place[0], place[1], up], feeds.cut);
                    out.line([place[0], place[1], z], feeds.cut);
                }
            }
            Start::On => {}
        }
        for piece in &run.pieces {
            out.piece(&self.turned(*piece), z, feeds.cut);
        }
    }
}

trait Turn {
    fn over(self) -> Self;
}

impl Turn for Point2 {
    fn over(self) -> Self {
        [-self[0], self[1]]
    }
}

impl Turn for Piece {
    fn over(self) -> Self {
        match self {
            Piece::Line { from, to } => Piece::Line {
                from: from.over(),
                to: to.over(),
            },
            Piece::Arc {
                center,
                radius,
                start,
                sweep,
            } => Piece::Arc {
                center: center.over(),
                radius,
                start: PI - start,
                sweep: -sweep,
            },
        }
    }
}
