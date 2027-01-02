//! Lines and arcs in the plane, measured along their length.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use cavalier_contours::polyline::{PlineSource, PlineSourceMut, PlineVertex, Polyline};

pub type Point2 = [f64; 2];

/// Shorter pieces are left out, in mm.
pub const TINY: f64 = 1e-6;

/// How long a way is. `hypot` guards against numbers that no part has, and takes WebAssembly many times longer.
pub fn long(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}

pub fn distance(a: Point2, b: Point2) -> f64 {
    long(a[0] - b[0], a[1] - b[1])
}

#[derive(Clone, Copy, Debug)]
pub enum Piece {
    Line {
        from: Point2,
        to: Point2,
    },
    /// `sweep` is counterclockwise if positive.
    Arc {
        center: Point2,
        radius: f64,
        start: f64,
        sweep: f64,
    },
}

impl Piece {
    pub fn length(&self) -> f64 {
        match *self {
            Piece::Line { from, to } => distance(from, to),
            Piece::Arc { radius, sweep, .. } => radius * sweep.abs(),
        }
    }

    /// The point and the direction at a share of the length.
    pub fn at(&self, t: f64) -> (Point2, Point2) {
        match *self {
            Piece::Line { from, to } => {
                let length = distance(from, to).max(TINY);
                let along = [to[0] - from[0], to[1] - from[1]];
                (
                    [from[0] + along[0] * t, from[1] + along[1] * t],
                    along.map(|value| value / length),
                )
            }
            Piece::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let (sin, cos) = (start + sweep * t).sin_cos();
                let way = sweep.signum();
                (
                    [center[0] + radius * cos, center[1] + radius * sin],
                    [-sin * way, cos * way],
                )
            }
        }
    }

    /// The share of the length that is nearest to a point, and how far that is.
    pub fn nearest(&self, point: Point2) -> (f64, f64) {
        let t = match *self {
            Piece::Line { from, to } => {
                let along = [to[0] - from[0], to[1] - from[1]];
                let square = along[0] * along[0] + along[1] * along[1];
                ((point[0] - from[0]) * along[0] + (point[1] - from[1]) * along[1])
                    / square.max(TINY * TINY)
            }
            Piece::Arc {
                center,
                start,
                sweep,
                ..
            } => {
                let angle = (point[1] - center[1]).atan2(point[0] - center[0]);
                let turn = ((angle - start) * sweep.signum()).rem_euclid(TAU);
                let share = turn / sweep.abs();
                // Past the end, the nearer end is meant.
                if share > 1.0 && TAU - turn < turn - sweep.abs() {
                    0.0
                } else {
                    share
                }
            }
        }
        .clamp(0.0, 1.0);
        (t, distance(self.at(t).0, point))
    }

    /// How often a ray from a point along x goes through it.
    fn crossings(&self, [x, y]: Point2) -> usize {
        match *self {
            Piece::Line { from, to } => {
                let crosses = (from[1] <= y) != (to[1] <= y);
                let at = || from[0] + (to[0] - from[0]) * (y - from[1]) / (to[1] - from[1]);
                usize::from(crosses && at() > x)
            }
            Piece::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                // In parts that only go up or only go down, each on one side of the center.
                let (low, high) = (start.min(start + sweep), start.max(start + sweep));
                let mut from = low;
                let mut count = 0;
                while from < high - 1e-12 {
                    let quarter = ((from + 1e-12 - FRAC_PI_2) / PI).floor();
                    let to = high.min((quarter + 1.0) * PI + FRAC_PI_2);
                    let height = |angle: f64| center[1] + radius * angle.sin();
                    if (height(from) <= y) != (height(to) <= y) {
                        let aside = (radius * radius - (y - center[1]).powi(2)).max(0.0).sqrt();
                        let side = ((from + to) / 2.0).cos().signum();
                        count += usize::from(center[0] + side * aside > x);
                    }
                    from = to;
                }
                count
            }
        }
    }

    /// The lowest and the highest corner of the box around it.
    pub fn bounds(&self) -> [Point2; 2] {
        let (a, b) = (self.at(0.0).0, self.at(1.0).0);
        let mut result = [
            [a[0].min(b[0]), a[1].min(b[1])],
            [a[0].max(b[0]), a[1].max(b[1])],
        ];
        if let Piece::Arc {
            center,
            radius,
            start,
            sweep,
        } = *self
        {
            for quarter in 0..4 {
                let angle = f64::from(quarter) * FRAC_PI_2;
                if ((angle - start) * sweep.signum()).rem_euclid(TAU) < sweep.abs() {
                    let point = [
                        center[0] + radius * angle.cos(),
                        center[1] + radius * angle.sin(),
                    ];
                    for axis in 0..2 {
                        result[0][axis] = result[0][axis].min(point[axis]);
                        result[1][axis] = result[1][axis].max(point[axis]);
                    }
                }
            }
        }
        result
    }

    fn part(&self, from: f64, to: f64) -> Self {
        match *self {
            Piece::Line { .. } => Piece::Line {
                from: self.at(from).0,
                to: self.at(to).0,
            },
            Piece::Arc {
                center,
                radius,
                start,
                sweep,
            } => Piece::Arc {
                center,
                radius,
                start: start + sweep * from,
                sweep: sweep * (to - from),
            },
        }
    }

    pub fn reversed(&self) -> Self {
        match *self {
            Piece::Line { from, to } => Piece::Line { from: to, to: from },
            Piece::Arc {
                center,
                radius,
                start,
                sweep,
            } => Piece::Arc {
                center,
                radius,
                start: start + sweep,
                sweep: -sweep,
            },
        }
    }
}

#[derive(Clone, Debug)]
pub struct Track {
    pieces: Vec<Piece>,
    /// Where each piece ends along the track.
    ends: Vec<f64>,
    pub closed: bool,
}

impl Track {
    pub fn new(pieces: Vec<Piece>, closed: bool) -> Option<Self> {
        let pieces: Vec<_> = pieces
            .into_iter()
            .filter(|piece| piece.length() > TINY)
            .collect();
        let mut total = 0.0;
        let ends = pieces
            .iter()
            .map(|piece| {
                total += piece.length();
                total
            })
            .collect();
        (!pieces.is_empty()).then_some(Self {
            pieces,
            ends,
            closed,
        })
    }

    pub fn read(line: &Polyline<f64>) -> Option<Self> {
        let pieces = line
            .iter_segments()
            .map(|(a, b)| {
                let (from, to) = ([a.x, a.y], [b.x, b.y]);
                let chord = distance(from, to);
                // An arc this flat is a line.
                if a.bulge.abs() * chord < 2e-6 {
                    return Piece::Line { from, to };
                }
                let sweep = 4.0 * a.bulge.atan();
                let radius = chord * (1.0 + a.bulge * a.bulge) / (4.0 * a.bulge.abs());
                // From the middle of the chord to the center, to its left if positive.
                let off = chord * (1.0 - a.bulge * a.bulge) / (4.0 * a.bulge);
                let center = [
                    (from[0] + to[0]) / 2.0 - (to[1] - from[1]) / chord * off,
                    (from[1] + to[1]) / 2.0 + (to[0] - from[0]) / chord * off,
                ];
                Piece::Arc {
                    center,
                    radius,
                    start: (from[1] - center[1]).atan2(from[0] - center[0]),
                    sweep,
                }
            })
            .collect();
        Self::new(pieces, line.is_closed())
    }

    pub fn length(&self) -> f64 {
        self.ends[self.ends.len() - 1]
    }

    pub fn pieces(&self) -> impl Iterator<Item = (f64, &Piece)> {
        self.pieces
            .iter()
            .zip(&self.ends)
            .map(|(piece, end)| (end - piece.length(), piece))
    }

    /// A place on the track; a closed one goes around as often as it has to.
    fn wrap(&self, at: f64) -> f64 {
        if self.closed {
            at.rem_euclid(self.length())
        } else {
            at.clamp(0.0, self.length())
        }
    }

    /// The point and the direction at a place.
    pub fn at(&self, at: f64) -> (Point2, Point2) {
        let at = self.wrap(at);
        let index = self
            .ends
            .partition_point(|&end| end <= at)
            .min(self.pieces.len() - 1);
        let piece = &self.pieces[index];
        let from = self.ends[index] - piece.length();
        piece.at(((at - from) / piece.length()).clamp(0.0, 1.0))
    }

    /// The place nearest to a point, and how far that is.
    pub fn nearest(&self, point: Point2) -> (f64, f64) {
        self.pieces()
            .map(|(from, piece)| {
                let (t, away) = piece.nearest(point);
                (from + t * piece.length(), away)
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .unwrap_or((0.0, f64::INFINITY))
    }

    /// How often a ray from a point along x goes through it: an odd number inside of a closed track.
    pub fn crossings(&self, point: Point2) -> usize {
        self.pieces.iter().map(|piece| piece.crossings(point)).sum()
    }

    /// The pieces between two places. On a closed track `to` may be laps ahead.
    pub fn between(&self, from: f64, to: f64) -> Vec<Piece> {
        let mut result = Vec::new();
        let mut at = from;
        while to - at > TINY {
            let place = self.wrap(at);
            // Just before the end of a piece the next one is meant.
            let mut index = self.ends.partition_point(|&end| end <= place + TINY / 2.0);
            let mut place = place;
            if index == self.pieces.len() {
                if !self.closed {
                    break;
                }
                (index, place) = (0, 0.0);
            }
            let piece = &self.pieces[index];
            let length = piece.length();
            let start = place - (self.ends[index] - length);
            let take = (length - start).min(to - at);
            let (a, b) = ((start / length).max(0.0), (start + take) / length);
            result.push(piece.part(a, if b > 1.0 - 1e-12 { 1.0 } else { b }));
            at += take;
        }
        result
    }

    /// The same closed track from another start.
    pub fn started_at(&self, at: f64) -> Self {
        let pieces = self.between(at, at + self.length());
        Self::new(pieces, self.closed).unwrap_or_else(|| self.clone())
    }

    pub fn reversed(&self) -> Self {
        let pieces = self.pieces.iter().rev().map(Piece::reversed).collect();
        Self::new(pieces, self.closed).unwrap_or_else(|| self.clone())
    }

    /// Twice the area inside of a closed track, positive when it goes counterclockwise.
    pub fn turns_left(&self) -> bool {
        let mut area = 0.0;
        for piece in &self.pieces {
            let (a, b) = (piece.at(0.0).0, piece.at(1.0).0);
            area += a[0] * b[1] - b[0] * a[1];
            if let Piece::Arc { radius, sweep, .. } = *piece {
                area += radius * radius * (sweep - sweep.sin());
            }
        }
        area > 0.0
    }
}

/// A polyline from its vertices: x, y and the bulge of the arc to the next one.
pub fn polyline(vertices: &[[f64; 3]], closed: bool) -> Option<Polyline<f64>> {
    if vertices.iter().flatten().any(|value| !value.is_finite()) {
        return None;
    }
    let mut line = if closed {
        Polyline::new_closed()
    } else {
        Polyline::new()
    };
    for &[x, y, bulge] in vertices {
        line.add_vertex(PlineVertex::new(x, y, bulge));
    }
    let line = line.remove_repeat_pos(1e-5).unwrap_or(line);
    (line.vertex_count() >= 2).then_some(line)
}

#[cfg(test)]
mod tests {
    use super::{Track, polyline};

    fn slot() -> Track {
        // A 20 mm long slot with round ends of radius 5, counterclockwise.
        Track::read(
            &polyline(
                &[
                    [0.0, -5.0, 0.0],
                    [20.0, -5.0, 1.0],
                    [20.0, 5.0, 0.0],
                    [0.0, 5.0, 1.0],
                ],
                true,
            )
            .unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn measures_lines_and_arcs() {
        use std::f64::consts::PI;
        let track = slot();
        assert!((track.length() - 40.0 - 10.0 * PI).abs() < 1e-9);
        let (point, way) = track.at(20.0 + 2.5 * PI);
        assert!((point[0] - 25.0).abs() < 1e-9 && point[1].abs() < 1e-9);
        assert!(way[0].abs() < 1e-9 && (way[1] - 1.0).abs() < 1e-9);
        assert!(track.turns_left() && !track.reversed().turns_left());
        let (at, away) = track.nearest([30.0, 0.0]);
        assert!((at - 20.0 - 2.5 * PI).abs() < 1e-9 && (away - 5.0).abs() < 1e-9);
    }

    #[test]
    fn goes_around_from_any_place() {
        let track = slot();
        for from in [0.0, 7.0, 20.0, 33.3, track.length() - 1e-9] {
            for laps in [0.3, 1.0, 2.4] {
                let pieces = track.between(from, from + laps * track.length());
                let length: f64 = pieces.iter().map(|piece| piece.length()).sum();
                assert!((length - laps * track.length()).abs() < 1e-4);
                for pair in pieces.windows(2) {
                    assert!(super::distance(pair[0].at(1.0).0, pair[1].at(0.0).0) < 1e-5);
                }
            }
            let turned = track.started_at(from);
            assert!(super::distance(turned.at(0.0).0, track.at(from).0) < 1e-5);
            assert!((turned.length() - track.length()).abs() < 1e-4);
        }
    }
}
