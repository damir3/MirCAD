//! How low a tool can go over a part before it touches it.
//!
//! The part is its triangles that look up. A tool comes down on one of them at a place inside of it,
//! on an edge or on a corner, and each of these has a formula, so the heights have no error of a grid.

use crate::toolpath::Point;
use crate::track::Point2;
use crate::track::long;

/// The end of a tool: a flat disc with a round edge. A ball has no flat part.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bit {
    pub flat: f64,
    pub corner: f64,
}

/// Where a tool touches the part.
#[derive(Clone, Copy, Debug)]
pub struct Touch {
    /// The height of its tip.
    pub z: f64,
    pub at: Point,
    /// Out of the part, of length 1.
    pub normal: Point,
}

impl Bit {
    pub fn radius(&self) -> f64 {
        self.flat + self.corner
    }

    /// The same tool with this much around it, or less if that is negative. Its tip is as much lower.
    pub fn grown(&self, by: f64) -> Self {
        let corner = self.corner + by;
        Self {
            flat: (self.flat + corner.min(0.0)).max(0.0),
            corner: corner.max(0.0),
        }
    }

    fn height_at(&self, distance: f64) -> f64 {
        let out = (distance - self.flat).clamp(0.0, self.corner);
        self.corner - (self.corner * self.corner - out * out).sqrt()
    }

    /// Where the tip is when the tool touches a place with this normal.
    pub fn tip(&self, at: Point, [nx, ny, nz]: Point) -> Point {
        let level = long(nx, ny);
        let out = if level > 1e-9 { self.flat / level } else { 0.0 } + self.corner;
        [
            at[0] + nx * out,
            at[1] + ny * out,
            at[2] + self.corner * (nz - 1.0),
        ]
    }

    /// The middle of the round edge where the tool touches, for a ball that of the ball itself.
    pub fn middle(&self, touch: &Touch) -> Point {
        [0, 1, 2].map(|axis| touch.at[axis] + touch.normal[axis] * self.corner)
    }
}

struct Triangle {
    corners: [Point; 3],
    normal: Point,
    low: Point2,
    high: Point2,
    /// The highest corner: the tip of no tool on this triangle is above it.
    top: f64,
    /// The cells it is in, from the first to the last.
    from: [usize; 2],
    to: [usize; 2],
}

pub struct Ground {
    triangles: Vec<Triangle>,
    origin: Point2,
    cell: f64,
    size: [usize; 2],
    /// The triangles of each cell, the highest first: from `starts[cell]` on.
    starts: Vec<u32>,
    lists: Vec<u32>,
    pub low: Point2,
    pub high: Point2,
    pub top: f64,
}

/// Touching a wall with the side of a tool is not standing on it.
const SIDE: f64 = 1e-6;

impl Ground {
    /// `radius` is about that of the tools to come.
    pub fn new(triangles: &[[Point; 3]], radius: f64) -> Option<Self> {
        let mut kept: Vec<Triangle> = triangles
            .iter()
            .filter_map(|&corners| {
                let [a, b, c] = corners;
                let (u, v) = (minus(b, a), minus(c, a));
                let normal = cross(u, v);
                let length = dot(normal, normal).sqrt();
                // Walls count with their upper edges.
                if length < 1e-12 || normal[2] < -1e-7 * length {
                    return None;
                }
                let of =
                    |pick: fn(f64, f64) -> f64, axis: usize| pick(pick(a[axis], b[axis]), c[axis]);
                Some(Triangle {
                    corners,
                    normal: normal.map(|value| value / length),
                    low: [of(f64::min, 0), of(f64::min, 1)],
                    high: [of(f64::max, 0), of(f64::max, 1)],
                    top: of(f64::max, 2),
                    from: [0; 2],
                    to: [0; 2],
                })
            })
            .collect();
        let mut low = [f64::INFINITY; 2];
        let mut high = [f64::NEG_INFINITY; 2];
        let mut top = f64::NEG_INFINITY;
        for triangle in &kept {
            for axis in 0..2 {
                low[axis] = low[axis].min(triangle.low[axis]);
                high[axis] = high[axis].max(triangle.high[axis]);
            }
            top = top.max(triangle.top);
        }
        if kept.is_empty() {
            return None;
        }
        let span = [high[0] - low[0], high[1] - low[1]];
        let cell = (radius * 0.5).max(span[0].max(span[1]) / 400.0).max(1e-3);
        let size = [0, 1].map(|axis| (span[axis] / cell) as usize + 1);
        let mut counts = vec![0u32; size[0] * size[1] + 1];
        kept.sort_by(|a, b| b.top.total_cmp(&a.top));
        for triangle in &mut kept {
            let index = |value: f64, axis: usize| {
                (((value - low[axis]) / cell).max(0.0) as usize).min(size[axis] - 1)
            };
            triangle.from = [0, 1].map(|axis| index(triangle.low[axis], axis));
            triangle.to = [0, 1].map(|axis| index(triangle.high[axis], axis));
            for row in triangle.from[1]..=triangle.to[1] {
                for column in triangle.from[0]..=triangle.to[0] {
                    counts[row * size[0] + column + 1] += 1;
                }
            }
        }
        for index in 1..counts.len() {
            counts[index] += counts[index - 1];
        }
        let mut lists = vec![0; counts[counts.len() - 1] as usize];
        let mut next = counts.clone();
        for (index, triangle) in kept.iter().enumerate() {
            for row in triangle.from[1]..=triangle.to[1] {
                for column in triangle.from[0]..=triangle.to[0] {
                    let at = &mut next[row * size[0] + column];
                    lists[*at as usize] = index as u32;
                    *at += 1;
                }
            }
        }
        Some(Self {
            triangles: kept,
            origin: low,
            cell,
            size,
            starts: counts,
            lists,
            low,
            high,
            top,
        })
    }

    /// Where a tool that comes down at a place stops. Nothing where there is no part below it.
    pub fn touch(&self, bit: &Bit, place: Point2) -> Option<Touch> {
        let radius = bit.radius();
        let mut range = [[0; 2]; 2];
        for axis in 0..2 {
            let low = (place[axis] - radius - self.origin[axis]) / self.cell;
            let high = (place[axis] + radius - self.origin[axis]) / self.cell;
            if high < 0.0 || low >= self.size[axis] as f64 {
                return None;
            }
            range[axis] = [
                low.max(0.0) as usize,
                (high as usize).min(self.size[axis] - 1),
            ];
        }
        let mut best = Touch {
            z: f64::NEG_INFINITY,
            at: [0.0; 3],
            normal: UP,
        };
        // The part is highest under the middle of most tools: then little of the rest is left to look at.
        let middle = [0, 1].map(|axis| {
            let index = (place[axis] - self.origin[axis]) / self.cell;
            (index.max(0.0) as usize).clamp(range[axis][0], range[axis][1])
        });
        self.stop_in(bit, place, middle, [middle; 2], &mut best);
        for row in range[1][0]..=range[1][1] {
            for column in range[0][0]..=range[0][1] {
                self.stop_in(
                    bit,
                    place,
                    [column, row],
                    [[range[0][0], range[1][0]], middle],
                    &mut best,
                );
            }
        }
        best.z.is_finite().then_some(best)
    }

    /// Go through one cell. A triangle counts in the first of its cells from `first` on, and is not
    /// looked at again when it is in `done`.
    fn stop_in(
        &self,
        bit: &Bit,
        place: Point2,
        [column, row]: [usize; 2],
        [first, done]: [[usize; 2]; 2],
        best: &mut Touch,
    ) {
        let cell = row * self.size[0] + column;
        let radius = bit.radius();
        for &index in &self.lists[self.starts[cell] as usize..self.starts[cell + 1] as usize] {
            let triangle = &self.triangles[index as usize];
            if triangle.top <= best.z {
                return;
            }
            let seen = first != done
                && (0..2)
                    .all(|axis| (triangle.from[axis]..=triangle.to[axis]).contains(&done[axis]));
            if seen
                || column != triangle.from[0].max(first[0])
                || row != triangle.from[1].max(first[1])
            {
                continue;
            }
            // As near to the middle of the tool as the triangle may be, so much is the tool above its tip.
            let [across, along] = [0, 1].map(|axis| {
                (triangle.low[axis] - place[axis])
                    .max(place[axis] - triangle.high[axis])
                    .max(0.0)
            });
            let away = long(across, along);
            if away < radius && triangle.top - bit.height_at(away) > best.z {
                triangle.stop(bit, place, best);
            }
        }
    }

    /// Whether a place is on the surface, or nearer to it than this.
    pub fn is_near(&self, place: Point, within: f64) -> bool {
        let index = |axis: usize, by: f64| {
            let index = ((place[axis] + by - self.origin[axis]) / self.cell).floor();
            index.clamp(0.0, (self.size[axis] - 1) as f64) as usize
        };
        (index(1, -within)..=index(1, within)).any(|row| {
            (index(0, -within)..=index(0, within)).any(|column| {
                let cell = row * self.size[0] + column;
                self.lists[self.starts[cell] as usize..self.starts[cell + 1] as usize]
                    .iter()
                    .map(|&index| &self.triangles[index as usize])
                    .take_while(|triangle| triangle.top >= place[2] - within)
                    .any(|triangle| triangle.distance(place) <= within)
            })
        })
    }

    /// The heights of level faces that are larger than this, in mm².
    pub fn levels(&self, area: f64) -> Vec<f64> {
        let mut found: Vec<(f64, f64)> = Vec::new();
        for triangle in &self.triangles {
            if triangle.normal[2] < 1.0 - 1e-9 {
                continue;
            }
            let [a, b, c] = triangle.corners;
            let size = cross(minus(b, a), minus(c, a))[2] / 2.0;
            match found.iter_mut().find(|(z, _)| (*z - a[2]).abs() < 1e-4) {
                Some((_, sum)) => *sum += size,
                None => found.push((a[2], size)),
            }
        }
        found.retain(|&(_, sum)| sum > area);
        found.sort_by(|a, b| b.0.total_cmp(&a.0));
        found.into_iter().map(|(z, _)| z).collect()
    }
}

const UP: Point = [0.0, 0.0, 1.0];

impl Triangle {
    fn distance(&self, place: Point) -> f64 {
        let from = minus(place, self.corners[0]);
        let sides = [0, 1, 2].map(|index| {
            let (a, b) = (self.corners[index], self.corners[(index + 1) % 3]);
            (minus(b, a), minus(place, a))
        });
        if sides
            .iter()
            .all(|&(side, off)| dot(cross(side, off), self.normal) >= 0.0)
        {
            return dot(from, self.normal).abs();
        }
        sides
            .iter()
            .map(|&(side, off)| {
                let t = (dot(off, side) / dot(side, side).max(1e-18)).clamp(0.0, 1.0);
                let rest = [0, 1, 2].map(|axis| off[axis] - side[axis] * t);
                dot(rest, rest)
            })
            .fold(f64::INFINITY, f64::min)
            .sqrt()
    }

    /// Raise a tool until it does not reach into the triangle.
    fn stop(&self, bit: &Bit, [x, y]: Point2, best: &mut Touch) {
        let [nx, ny, nz] = self.normal;
        let radius = bit.radius();
        if nz > 1e-7 {
            let level = long(nx, ny);
            let out = if level > 1e-9 { bit.flat / level } else { 0.0 } + bit.corner;
            let at = [x - nx * out, y - ny * out];
            if self.holds(at) {
                let [a, _, _] = self.corners;
                let z = a[2] - (nx * (at[0] - a[0]) + ny * (at[1] - a[1])) / nz;
                let tip = z + bit.corner * (nz - 1.0);
                if tip > best.z {
                    *best = Touch {
                        z: tip,
                        at: [at[0], at[1], z],
                        normal: self.normal,
                    };
                }
                // A tool on the inside of a triangle touches none of its edges.
                return;
            }
        }
        for index in 0..3 {
            let (a, b) = (self.corners[index], self.corners[(index + 1) % 3]);
            if a[2].max(b[2]) <= best.z {
                continue;
            }
            let along = [b[0] - a[0], b[1] - a[1]];
            let length = long(along[0], along[1]);
            let (foot, aside, from, to, slope) = if length < 1e-9 {
                let higher = if a[2] > b[2] { a } else { b };
                let aside = long(higher[0] - x, higher[1] - y);
                (higher, aside, 0.0, 0.0, 0.0)
            } else {
                let way = [along[0] / length, along[1] / length];
                let at = (x - a[0]) * way[0] + (y - a[1]) * way[1];
                let slope = (b[2] - a[2]) / length;
                let foot = [a[0] + way[0] * at, a[1] + way[1] * at, a[2] + slope * at];
                let aside = long(foot[0] - x, foot[1] - y);
                (foot, aside, -at, length - at, slope)
            };
            let reach = radius - SIDE;
            if aside >= reach {
                continue;
            }
            // The part of the edge below the tool, from its place nearest to the axis.
            let half = (reach * reach - aside * aside).sqrt();
            let (from, to) = (from.max(-half), to.min(half));
            if from > to {
                continue;
            }
            let at = highest(bit, aside, slope, from, to);
            let away = long(aside, at);
            let tip = foot[2] + slope * at - bit.height_at(away);
            if tip <= best.z {
                continue;
            }
            let way = if length < 1e-9 {
                [0.0; 2]
            } else {
                [along[0] / length, along[1] / length]
            };
            let touched = [
                foot[0] + way[0] * at,
                foot[1] + way[1] * at,
                foot[2] + slope * at,
            ];
            let normal = if bit.corner > 1e-9 && away > bit.flat {
                let out = (away - bit.flat) / bit.corner / away;
                [
                    (x - touched[0]) * out,
                    (y - touched[1]) * out,
                    (tip + bit.corner - touched[2]) / bit.corner,
                ]
            } else {
                UP
            };
            *best = Touch {
                z: tip,
                at: touched,
                normal,
            };
        }
    }

    fn holds(&self, [x, y]: Point2) -> bool {
        (0..3).all(|index| {
            let (a, b) = (self.corners[index], self.corners[(index + 1) % 3]);
            (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= -1e-12
        })
    }
}

/// Where along a line that passes its axis at a distance a tool touches it first.
fn highest(bit: &Bit, aside: f64, slope: f64, from: f64, to: f64) -> f64 {
    if slope == 0.0 {
        return 0.0f64.clamp(from, to);
    }
    if bit.flat == 0.0 {
        let round = (bit.corner * bit.corner - aside * aside).max(0.0).sqrt();
        return (slope * round / long(slope, 1.0)).clamp(from, to);
    }
    // How much higher the line gets than the edge of the tool falls off with the way.
    let rises = |at: f64| {
        let away = long(aside, at);
        let out = away - bit.flat;
        if out <= 0.0 {
            return true;
        }
        let side = (bit.corner * bit.corner - out * out).max(0.0).sqrt();
        side > 0.0 && slope.abs() > out / side * at.abs() / away
    };
    let end = if slope > 0.0 { to } else { from };
    // Towards the lower end it only falls.
    if end * slope <= 0.0 || rises(end) {
        return end;
    }
    let start = 0.0f64.clamp(from, to);
    let (mut good, mut bad) = (start, end);
    for _ in 0..40 {
        let middle = (good + bad) / 2.0;
        if rises(middle) {
            good = middle;
        } else {
            bad = middle;
        }
    }
    good
}

fn minus(a: Point, b: Point) -> Point {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

fn dot(a: Point, b: Point) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross(a: Point, b: Point) -> Point {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{Bit, Ground};
    use crate::toolpath::Point;

    /// A surface over a rectangle as triangles, closed below by walls down to a floor.
    pub fn block(
        [x0, y0, x1, y1]: [f64; 4],
        count: usize,
        floor: f64,
        height: impl Fn(f64, f64) -> f64,
    ) -> Vec<[Point; 3]> {
        let place = |column: usize, row: usize| {
            let x = x0 + (x1 - x0) * column as f64 / count as f64;
            let y = y0 + (y1 - y0) * row as f64 / count as f64;
            [x, y, height(x, y)]
        };
        let low = |[x, y, _]: Point| [x, y, floor];
        let mut result = Vec::new();
        let mut quad = |a: Point, b: Point, c: Point, d: Point| {
            result.push([a, b, c]);
            result.push([a, c, d]);
        };
        for row in 0..count {
            for column in 0..count {
                let corners = [
                    place(column, row),
                    place(column + 1, row),
                    place(column + 1, row + 1),
                    place(column, row + 1),
                ];
                quad(corners[0], corners[1], corners[2], corners[3]);
                quad(
                    low(corners[3]),
                    low(corners[2]),
                    low(corners[1]),
                    low(corners[0]),
                );
            }
        }
        for index in 0..count {
            for (a, b) in [
                (place(index, 0), place(index + 1, 0)),
                (place(count, index), place(count, index + 1)),
                (place(count - index, count), place(count - index - 1, count)),
                (place(0, count - index), place(0, count - index - 1)),
            ] {
                quad(low(a), low(b), b, a);
            }
        }
        result
    }

    /// The lowest place by trying many points of the surface.
    fn tried(bit: &Bit, [x, y]: [f64; 2], height: impl Fn(f64, f64) -> f64) -> f64 {
        let mut best = f64::NEG_INFINITY;
        let radius = bit.radius();
        for ring in 0..=400 {
            let away = radius * f64::from(ring) / 400.0;
            for turn in 0..256 {
                let (sin, cos) = (f64::from(turn) * std::f64::consts::TAU / 256.0).sin_cos();
                let z = height(x + away * cos, y + away * sin) - bit.height_at(away);
                best = best.max(z);
            }
        }
        best
    }

    #[test]
    fn stands_on_faces_edges_and_corners() {
        // A roof with a ridge along y, on a floor.
        let roof = |x: f64, _: f64| 10.0 - (x - 10.0).abs() * 0.5;
        let ground = Ground::new(&block([0.0, 0.0, 20.0, 20.0], 2, 0.0, roof), 3.0).unwrap();
        for bit in [
            Bit {
                flat: 0.0,
                corner: 3.0,
            },
            Bit {
                flat: 2.0,
                corner: 1.0,
            },
            Bit {
                flat: 3.0,
                corner: 0.0,
            },
        ] {
            for place in [[10.0, 10.0], [10.7, 9.0], [5.0, 10.0], [14.0, 6.0]] {
                let z = ground.touch(&bit, place).unwrap().z;
                let expected = tried(&bit, place, roof);
                assert!(
                    (z - expected).abs() < 2e-3,
                    "{bit:?} at {place:?}: {z}, {expected}"
                );
            }
        }
        // Over the edge of the roof, beside its corner, and past it.
        let ball = Bit {
            flat: 0.0,
            corner: 3.0,
        };
        let beside = ground.touch(&ball, [22.0, 10.0]).unwrap();
        assert!((beside.z - (5.0 - 3.0 + 5.0f64.sqrt())).abs() < 1e-9);
        assert!((beside.normal[0] - 2.0 / 3.0).abs() < 1e-9 && (beside.at[0] - 20.0).abs() < 1e-9);
        let flat = Ground::new(&block([0.0, 0.0, 20.0, 20.0], 2, 0.0, |_, _| 5.0), 3.0).unwrap();
        let corner = flat.touch(&ball, [21.0, 21.0]).unwrap();
        assert!((corner.z - (5.0 - 3.0 + 7.0f64.sqrt())).abs() < 1e-9);
        assert!(ground.touch(&ball, [23.0, 10.0]).is_none());
        assert!(ground.touch(&ball, [90.0, 10.0]).is_none());
    }

    #[test]
    fn stands_on_waves_as_many_tries_say() {
        let waves = |x: f64, y: f64| 2.0 * (x * 0.6).sin() + 1.5 * (y * 0.5).cos() + 8.0;
        let ground = Ground::new(&block([0.0, 0.0, 30.0, 30.0], 240, 0.0, waves), 2.0).unwrap();
        for bit in [
            Bit {
                flat: 0.0,
                corner: 2.0,
            },
            Bit {
                flat: 1.5,
                corner: 1.0,
            },
        ] {
            for index in 0..40 {
                let place = [
                    5.0 + f64::from(index * 7 % 40) * 0.5,
                    5.0 + f64::from(index) * 0.5,
                ];
                let touch = ground.touch(&bit, place).unwrap();
                let expected = tried(&bit, place, waves);
                assert!(
                    (touch.z - expected).abs() < 6e-3,
                    "{bit:?} at {place:?}: {} {expected}",
                    touch.z
                );
                // On its flat end it may stand anywhere.
                let tip = bit.tip(touch.at, touch.normal);
                assert!(
                    touch.normal[2] == 1.0
                        || (0..2).all(|axis| (tip[axis] - place[axis]).abs() < 1e-6)
                            && (tip[2] - touch.z).abs() < 1e-6,
                    "{tip:?} {place:?} {touch:?}"
                );
            }
        }
    }

    #[test]
    fn finds_level_faces() {
        let steps = |x: f64, _: f64| if x < 9.9 { 5.0 } else { 8.0 };
        let ground = Ground::new(&block([0.0, 0.0, 20.0, 20.0], 20, 0.0, steps), 3.0).unwrap();
        let found = ground.levels(50.0);
        assert_eq!(found, [8.0, 5.0]);
    }
}
