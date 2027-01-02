//! Writing moves: what is between the cuts of an operation, and how the tool gets down to them.

use crate::toolpath::{Move, Point, Shape};
use crate::track::{Piece, Point2, TINY, Track, distance};

/// How far over the top of the material a rapid move down ends, in mm.
pub const APPROACH: f64 = 1.0;

/// Feeds in mm/min.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct Feeds {
    pub cut: f64,
    pub plunge: f64,
    /// Going down along the cut.
    pub ramp: f64,
}

/// Heights in the coordinates of the program.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct Heights {
    /// Where the tool comes from and goes back to.
    pub clearance: f64,
    /// Where it moves between cuts.
    pub retract: f64,
}

impl Heights {
    /// The lowest place a rapid move down to this material ends.
    pub fn approach(&self, top: f64) -> f64 {
        self.retract.min(top + APPROACH)
    }
}

/// Part of a track over which the tool stays above a height, for a tab.
#[derive(Clone, Copy, Debug)]
pub struct Raised {
    pub from: f64,
    pub to: f64,
    pub height: f64,
}

pub struct Writer {
    pub moves: Vec<Move>,
    pub feeds: Feeds,
    pub heights: Heights,
}

impl Writer {
    pub fn new(feeds: Feeds, heights: Heights) -> Self {
        Self {
            moves: Vec::new(),
            feeds,
            heights,
        }
    }

    pub fn place(&self) -> Option<Point> {
        self.moves.last().map(|step| step.to)
    }

    fn push(&mut self, to: Point, shape: Shape, feed: Option<f64>) {
        // An arc that ends where it starts is a full turn.
        let still = self
            .place()
            .is_some_and(|from| (0..3).all(|axis| (from[axis] - to[axis]).abs() < TINY));
        if !still || matches!(shape, Shape::Arc { .. }) {
            self.moves.push(Move {
                to,
                shape,
                feed,
                operation: 0,
            });
        }
    }

    pub fn rapid(&mut self, to: Point) {
        self.push(to, Shape::Line, None);
    }

    pub fn line(&mut self, to: Point, feed: f64) {
        self.push(to, Shape::Line, Some(feed));
    }

    /// Go over to another place, and down to a height in the air.
    pub fn go(&mut self, [x, y]: Point2, down_to: f64) {
        match self.place() {
            None => self.rapid([x, y, self.heights.clearance]),
            Some([from_x, from_y, _]) => {
                self.rapid([from_x, from_y, self.heights.retract]);
                self.rapid([x, y, self.heights.retract]);
            }
        }
        self.rapid([x, y, down_to]);
    }

    /// The tool leaves the work.
    pub fn leave(&mut self) {
        if let Some([x, y, _]) = self.place() {
            self.rapid([x, y, self.heights.clearance]);
        }
    }

    pub fn piece(&mut self, piece: &Piece, z: f64, feed: f64) {
        let ([x, y], _) = piece.at(1.0);
        match *piece {
            Piece::Line { .. } => self.line([x, y, z], feed),
            Piece::Arc { center, sweep, .. } => {
                let shape = Shape::Arc {
                    center,
                    clockwise: sweep < 0.0,
                };
                self.push([x, y, z], shape, Some(feed));
            }
        }
    }

    /// Follow a track between two places while the height changes evenly from one to the other.
    pub fn follow(
        &mut self,
        track: &Track,
        [from, to]: [f64; 2],
        [start, end]: [f64; 2],
        raised: &[Raised],
        feed: f64,
    ) {
        let height = |at: f64| {
            if to - from > TINY {
                start + (end - start) * ((at - from) / (to - from)).clamp(0.0, 1.0)
            } else {
                end
            }
        };
        let mut cuts = vec![from, to];
        let length = track.length();
        // The raised parts as they come on every lap.
        let laps = if track.closed {
            ((from / length).floor() as i64 - 1)..=((to / length).ceil() as i64)
        } else {
            0..=0
        };
        let mut spans: Vec<Raised> = Vec::new();
        for lap in laps {
            for tab in raised {
                let shift = lap as f64 * length;
                let (a, b) = (tab.from + shift, tab.to + shift);
                if b <= from + TINY || a >= to - TINY {
                    continue;
                }
                spans.push(Raised {
                    from: a,
                    to: b,
                    height: tab.height,
                });
                cuts.extend([a, b]);
                // Where the tool comes down to the height of the tab on its way.
                if (start - end).abs() > TINY {
                    cuts.push(from + (to - from) * (start - tab.height) / (start - end));
                }
            }
        }
        cuts.retain(|at| (from..=to).contains(at));
        cuts.sort_by(f64::total_cmp);
        for pair in cuts.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            if b - a <= TINY {
                continue;
            }
            let middle = (a + b) / 2.0;
            let floor = spans
                .iter()
                .filter(|tab| tab.from < middle && middle < tab.to)
                .map(|tab| tab.height)
                .fold(f64::NEG_INFINITY, f64::max);
            let first = height(a).max(floor);
            if let Some([x, y, z]) = self.place() {
                // Up or down beside a tab.
                if (z - first).abs() > TINY {
                    self.line([x, y, first], self.feeds.plunge);
                }
            }
            let pieces = track.between(a, b);
            let mut at = a;
            for piece in &pieces {
                at += piece.length();
                self.piece(piece, height(at.min(b)).max(floor), feed);
            }
        }
    }
}

/// Depths from the top to the bottom, none deeper than `step` under the one before.
pub fn levels(top: f64, bottom: f64, step: f64) -> Vec<f64> {
    let depth = top - bottom;
    if depth <= TINY {
        return vec![bottom];
    }
    let count = (depth / step - 1e-6).ceil().max(1.0) as usize;
    (1..=count)
        .map(|index| {
            if index == count {
                bottom
            } else {
                top - depth * index as f64 / count as f64
            }
        })
        .collect()
}

/// An order of visiting places that goes to the nearest one left each time.
pub fn nearest_order(places: &[Point2], mut from: Point2) -> Vec<usize> {
    let mut left: Vec<usize> = (0..places.len()).collect();
    let mut order = Vec::with_capacity(left.len());
    while let Some(next) = left
        .iter()
        .enumerate()
        .min_by(|a, b| distance(places[*a.1], from).total_cmp(&distance(places[*b.1], from)))
        .map(|(at, _)| at)
    {
        let index = left.remove(next);
        from = places[index];
        order.push(index);
    }
    order
}

#[cfg(test)]
mod tests {
    use super::{levels, nearest_order};

    #[test]
    fn levels_are_even_and_end_at_the_bottom() {
        assert_eq!(levels(1.0, -5.0, 2.0), [-1.0, -3.0, -5.0]);
        assert_eq!(levels(0.0, -5.0, 2.0).len(), 3);
        assert_eq!(levels(0.0, -5.0, 9.0), [-5.0]);
        assert_eq!(levels(0.0, 0.0, 1.0), [0.0]);
    }

    #[test]
    fn goes_to_the_nearest_place() {
        let places = [[9.0, 0.0], [1.0, 0.0], [5.0, 0.0]];
        assert_eq!(nearest_order(&places, [0.0, 0.0]), [1, 2, 0]);
    }
}
