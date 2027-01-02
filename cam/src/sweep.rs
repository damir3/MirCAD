//! What a tool takes away on its way along a straight line.
//!
//! The tool is convex, with everything above it, and so is the space that it sweeps on a straight
//! way. A ray therefore meets that space in one interval, and each end of it is the least value of
//! a convex function of the place on the way.

use crate::tool::{Facing, Tool, Wall};
use crate::toolpath::Point;
use crate::track::long;

/// An end of the interval on a ray, and the part of the way where the tool was when it left it.
#[derive(Clone, Copy, Debug)]
pub struct Hit {
    pub at: f64,
    pub when: f64,
}

pub struct Sweep<'a> {
    tool: &'a Tool,
    from: Point,
    way: Point,
    /// The length of the way seen from above, squared.
    across: f64,
}

/// What is left of a slope before a move counts as level, in mm.
const LEVEL: f64 = 1e-9;

impl<'a> Sweep<'a> {
    pub fn new(tool: &'a Tool, from: Point, to: Point) -> Self {
        let mut from = from;
        let mut way = [0, 1, 2].map(|axis| to[axis] - from[axis]);
        if way[2].abs() < LEVEL {
            way[2] = 0.0;
        }
        let mut across = way[0] * way[0] + way[1] * way[1];
        if across < LEVEL * LEVEL {
            // Straight up or down: the lowest place has it all.
            from[2] = from[2].min(to[2]);
            way = [0.0; 3];
            across = 0.0;
        }
        Self {
            tool,
            from,
            way,
            across,
        }
    }

    /// The least and the greatest coordinate of the tip along an axis, with a margin around them.
    pub fn range(&self, axis: usize, margin: f64) -> [f64; 2] {
        let (a, b) = (self.from[axis], self.from[axis] + self.way[axis]);
        [a.min(b) - margin, a.max(b) + margin]
    }

    /// How deep the sweep goes at a place seen from above.
    pub fn floor(&self, x: f64, y: f64) -> Option<Hit> {
        let radius = self.tool.radius();
        let (ex, ey) = (x - self.from[0], y - self.from[1]);
        let (dx, dy, dz) = (self.way[0], self.way[1], self.way[2]);
        if self.across == 0.0 {
            let distance = long(ex, ey);
            return (distance < radius).then(|| Hit {
                at: self.from[2] + self.tool.height_at(distance),
                when: 0.0,
            });
        }
        let along = (ex * dx + ey * dy) / self.across;
        let aside = ex * dy - ey * dx;
        let aside = aside * aside / self.across;
        let free = radius * radius - aside;
        if free <= 0.0 {
            return None;
        }
        let half = (free / self.across).sqrt();
        let (lo, hi) = ((along - half).max(0.0), (along + half).min(1.0));
        if lo >= hi {
            return None;
        }
        let distance = |t: f64| {
            (aside + self.across * (t - along).powi(2))
                .sqrt()
                .min(radius)
        };
        let height = |t: f64| t * dz + self.tool.height_at(distance(t));
        let t = if dz == 0.0 {
            along.clamp(lo, hi)
        } else {
            match self.tool.end_wall() {
                None | Some(Wall::Cylinder) => {
                    if dz > 0.0 {
                        lo
                    } else {
                        hi
                    }
                }
                Some(Wall::Sphere) => {
                    let steep = dz * dz / self.across;
                    let back = (free * steep / (1.0 + steep) / self.across).sqrt();
                    (along - back * dz.signum()).clamp(lo, hi)
                }
                Some(Wall::Cone { tip, slope }) => {
                    let level = (self.across / (slope * slope) - dz * dz) * self.across;
                    let back = if level > 0.0 {
                        (dz * dz * aside / level).sqrt()
                    } else {
                        f64::INFINITY
                    };
                    let inner = ((tip * tip - aside).max(0.0) / self.across).sqrt();
                    let best = (along - back * dz.signum()).clamp(lo, hi);
                    [(along - inner).clamp(lo, hi), (along + inner).clamp(lo, hi)]
                        .into_iter()
                        .fold(best, |a, b| if height(b) < height(a) { b } else { a })
                }
                Some(Wall::Torus) => least_convex(height, lo, hi),
            }
        };
        Some(Hit {
            at: self.from[2] + height(t),
            when: t,
        })
    }

    /// Which way the surface faces that `floor` found at a place.
    pub fn floor_normal(&self, x: f64, y: f64, when: f64) -> [f64; 3] {
        let toward = [
            self.from[0] + when * self.way[0] - x,
            self.from[1] + when * self.way[1] - y,
        ];
        let distance = (toward[0] * toward[0] + toward[1] * toward[1]).sqrt();
        let inward = if distance > 0.0 {
            toward.map(|value| value / distance)
        } else {
            [0.0; 2]
        };
        let distance = distance.min(self.tool.radius());
        self.normal(when, inward, self.tool.facings_at_distance(distance))
    }

    /// The sweep at the height `z`, for rays along X (`axis` 0) or Y (1). Nothing if it is all higher.
    pub fn level(&self, axis: usize, z: f64) -> Option<Level<'_>> {
        let mut level = Level {
            sweep: self,
            axis,
            over: z - self.from[2],
            aside: self.way[1 - axis],
            pace: self.way[axis],
            parts: [None, None],
        };
        let joint = self.tool.end_height();
        let part = |wall, low, high| {
            let [lo, hi] = level.between(low, high)?;
            Some(Part {
                lo,
                hi,
                chord: level.chord(wall),
            })
        };
        let parts = [
            part(Wall::Cylinder, joint, f64::INFINITY),
            self.tool.end_wall().and_then(|wall| part(wall, 0.0, joint)),
        ];
        level.parts = parts;
        level.parts.iter().any(Option::is_some).then_some(level)
    }

    /// The widest that the sweep is at a height, from the axis of the tool.
    pub fn reach(&self, z: f64) -> f64 {
        let lowest = self.from[2] + self.way[2].min(0.0);
        self.tool.radius_at((z - lowest).max(0.0))
    }

    /// Where the surface faces that the tool leaves at `t`, with its axis in the direction `inward`.
    /// An edge of the tool leaves a surface along its way, between the two that meet there.
    fn normal(&self, t: f64, inward: [f64; 2], facings: [Facing; 2]) -> [f64; 3] {
        let [a, b] = facings.map(|[side, up]| [inward[0] * side, inward[1] * side, up]);
        let along = |normal: [f64; 3]| (0..3).map(|i| normal[i] * self.way[i]).sum::<f64>();
        let (on_a, on_b) = (along(a), along(b));
        let normal = if facings[0] != facings[1] && t > 0.0 && t < 1.0 && on_a * on_b < 0.0 {
            [0, 1, 2].map(|i| a[i] * on_b.abs() + b[i] * on_a.abs())
        } else {
            a
        };
        let length = normal.iter().map(|value| value * value).sum::<f64>().sqrt();
        if length > 0.0 {
            normal.map(|value| value / length)
        } else {
            [0.0, 0.0, 1.0]
        }
    }
}

pub struct Level<'a> {
    sweep: &'a Sweep<'a>,
    axis: usize,
    /// How high it is above the tip at the start of the way.
    over: f64,
    /// How far the way goes across the rays, and along them.
    aside: f64,
    pace: f64,
    /// The cylinder of the tool, and its end.
    parts: [Option<Part>; 2],
}

/// The part of the way on which a level is at one wall of the tool.
struct Part {
    lo: f64,
    hi: f64,
    chord: Chord,
}

/// Half of the chord that a ray through the axis of the tool has in it, by the place on the way.
enum Chord {
    /// Squared, as a + b t + c t², with what the way goes aside already taken off c.
    Square {
        a: f64,
        b: f64,
        c: f64,
        turn: f64,
    },
    Torus,
}

/// A value and the place on the way where it is.
type Least = (f64, f64);

impl Level<'_> {
    /// Where the sweep starts and ends on the ray at `across` on the other axis.
    pub fn sides(&self, across: f64) -> Option<[Hit; 2]> {
        let from = self.sweep.from;
        let e = across - from[1 - self.axis];
        let [cylinder, end] = &self.parts;
        let ends = |part: &Option<Part>| part.as_ref().and_then(|part| self.ends(part, e));
        let least = match (ends(cylinder), ends(end)) {
            (Some(a), Some(b)) => [0, 1].map(|side| {
                if b[side].0 < a[side].0 {
                    b[side]
                } else {
                    a[side]
                }
            }),
            (Some(one), None) | (None, Some(one)) => one,
            (None, None) => return None,
        };
        let [(first, t), (last, u)] = least;
        Some([
            Hit {
                at: from[self.axis] + first,
                when: t,
            },
            Hit {
                at: from[self.axis] - last,
                when: u,
            },
        ])
    }

    /// Which way the surface faces at the start (`sign` 1) or the end (-1) that `sides` found.
    pub fn normal(&self, across: f64, sign: f64, when: f64) -> [f64; 3] {
        let sweep = self.sweep;
        let height = (self.over - when * sweep.way[2]).max(0.0);
        let radius = sweep.tool.radius_at(height);
        let e = across - sweep.from[1 - self.axis] - when * self.aside;
        let chord = (radius * radius - e * e).max(0.0).sqrt();
        let mut inward = [0.0; 2];
        if radius > 0.0 {
            inward[self.axis] = sign * chord / radius;
            inward[1 - self.axis] = -e / radius;
        }
        sweep.normal(when, inward, sweep.tool.facings_at_height(height))
    }

    /// The part of the way on which the level is between two heights above the tip.
    fn between(&self, low: f64, high: f64) -> Option<[f64; 2]> {
        let dz = self.sweep.way[2];
        if dz == 0.0 {
            return (self.over >= low && self.over <= high).then_some([0.0, 1.0]);
        }
        let (a, b) = ((self.over - low) / dz, (self.over - high) / dz);
        let (lo, hi) = (a.min(b).max(0.0), a.max(b).min(1.0));
        (lo <= hi).then_some([lo, hi])
    }

    fn chord(&self, wall: Wall) -> Chord {
        let tool = self.sweep.tool;
        let (radius, h, dz) = (tool.radius(), self.over, self.sweep.way[2]);
        let (a, b, grows) = if dz == 0.0 {
            (tool.radius_at(h.max(0.0)).powi(2), 0.0, 0.0)
        } else {
            match wall {
                Wall::Cylinder => (radius * radius, 0.0, 0.0),
                Wall::Sphere => {
                    let down = radius - h;
                    (radius * radius - down * down, -2.0 * down * dz, -dz * dz)
                }
                Wall::Cone { tip, slope } => {
                    let (start, by) = (tip + h * slope, -dz * slope);
                    (start * start, 2.0 * start * by, by * by)
                }
                Wall::Torus => return Chord::Torus,
            }
        };
        // A cone that goes down as fast as it goes aside has no square: what is left is rounding.
        let falls = self.aside * self.aside;
        let mut c = grows - falls;
        if c.abs() < 1e-9 * (grows.abs() + falls) {
            c = 0.0;
        }
        let turn = self.pace / (self.pace * self.pace - c).max(f64::MIN_POSITIVE).sqrt();
        Chord::Square { a, b, c, turn }
    }

    /// The least of the way along the ray less half the chord, going on and going back.
    /// `e` is how far the axis of the tool is from the ray at the start of the way.
    fn ends(&self, part: &Part, e: f64) -> Option<[Least; 2]> {
        let &Part { lo, hi, ref chord } = part;
        let &Chord::Square { a, b, c, turn } = chord else {
            return self.torus_ends(lo, hi, e);
        };
        let (a, b) = (a - e * e, b + 2.0 * e * self.aside);
        if c >= 0.0 {
            return Some([
                least_under_root(self.pace, [a, b, c], lo, hi)?,
                least_under_root(-self.pace, [a, b, c], lo, hi)?,
            ]);
        }
        // The usual case: the chord is there between two places, and is longest in the middle of them.
        let bend = b * b - 4.0 * a * c;
        if bend < 0.0 {
            return None;
        }
        let by = -0.5 / c;
        let (middle, half) = (b * by, bend.sqrt() * by);
        let (lo, hi) = (lo.max(middle - half), hi.min(middle + half));
        if lo > hi {
            return None;
        }
        let least = |pace: f64, t: f64| {
            let t = t.clamp(lo, hi);
            (pace * t - (a + t * (b + t * c)).max(0.0).sqrt(), t)
        };
        let back = half * turn;
        Some([
            least(self.pace, middle - back),
            least(-self.pace, middle + back),
        ])
    }

    fn torus_ends(&self, lo: f64, hi: f64, e: f64) -> Option<[Least; 2]> {
        let (tool, dz) = (self.sweep.tool, self.sweep.way[2]);
        let radius = |t: f64| tool.radius_at((self.over - t * dz).max(0.0));
        let off = |t: f64| e - t * self.aside;
        let room = |t: f64| radius(t) - off(t).abs();
        let inside = least_convex(|t| -room(t), lo, hi);
        if room(inside) <= 0.0 {
            return None;
        }
        let edge = |mut out: f64| {
            if room(out) >= 0.0 {
                return out;
            }
            let mut within = inside;
            for _ in 0..30 {
                let middle = (out + within) / 2.0;
                if room(middle) >= 0.0 {
                    within = middle;
                } else {
                    out = middle;
                }
            }
            within
        };
        let (lo, hi) = (edge(lo), edge(hi));
        Some([self.pace, -self.pace].map(|pace| {
            let value = |t: f64| pace * t - (radius(t).powi(2) - off(t).powi(2)).max(0.0).sqrt();
            let t = least_convex(value, lo, hi);
            (value(t), t)
        }))
    }
}

/// The least of `pace * t - sqrt(a + b t + c t²)` between `lo` and `hi`, where the root is real, and its `t`.
/// `c` must not be negative.
fn least_under_root(pace: f64, [a, b, c]: [f64; 3], lo: f64, hi: f64) -> Option<(f64, f64)> {
    let under = |t: f64| a + t * (b + t * c);
    let value = |t: f64| pace * t - under(t).max(0.0).sqrt();
    if b == 0.0 && c == 0.0 {
        let t = if pace > 0.0 { lo } else { hi };
        return (a >= 0.0).then(|| (value(t), t));
    }
    let bend = b * b - 4.0 * a * c;
    // On a steep cone the root grows both ways: compare all places where the least can be.
    let mut places = [Some(lo), Some(hi), None, None, None, None];
    if c > 0.0 {
        let middle = -b / (2.0 * c);
        if bend >= 0.0 {
            let half = bend.sqrt() / (2.0 * c);
            (places[2], places[3]) = (Some(middle - half), Some(middle + half));
        }
        let level = bend / (pace * pace - c);
        if level >= 0.0 {
            let back = pace.abs() * level.sqrt() / (2.0 * c);
            (places[4], places[5]) = (Some(middle - back), Some(middle + back));
        }
    } else {
        places[2] = Some(-a / b);
        if pace != 0.0 {
            places[3] = Some((b * b / (4.0 * pace * pace) - a) / b);
        }
    }
    let slack = 1e-9 * (1.0 + a.abs());
    places
        .into_iter()
        .flatten()
        .filter(|&t| t >= lo && t <= hi && under(t) >= -slack)
        .map(|t| (value(t), t))
        .min_by(|a, b| a.0.total_cmp(&b.0))
}

/// Where a convex function is least, by golden section.
fn least_convex(value: impl Fn(f64) -> f64, mut lo: f64, mut hi: f64) -> f64 {
    const GOLDEN: f64 = 0.618_033_988_749_894_9;
    let (first, last) = (lo, hi);
    let mut a = hi - GOLDEN * (hi - lo);
    let mut b = lo + GOLDEN * (hi - lo);
    let (mut at_a, mut at_b) = (value(a), value(b));
    for _ in 0..26 {
        if at_a < at_b {
            (hi, b, at_b) = (b, a, at_a);
            a = hi - GOLDEN * (hi - lo);
            at_a = value(a);
        } else {
            (lo, a, at_a) = (a, b, at_b);
            b = lo + GOLDEN * (hi - lo);
            at_b = value(b);
        }
    }
    [(lo + hi) / 2.0, first, last]
        .into_iter()
        .min_by(|a, b| value(*a).total_cmp(&value(*b)))
        .unwrap_or(first)
}

#[cfg(test)]
mod tests {
    use super::Sweep;
    use crate::tool::Tool;

    fn tools() -> Vec<Tool> {
        [
            Tool::flat(6.0),
            Tool::ball(6.0),
            Tool::bull(6.0, 1.0),
            Tool::cone(6.0, 90.0, 0.0),
            Tool::cone(6.0, 60.0, 1.0),
            Tool::cone(6.0, 118.0, 0.0),
        ]
        .map(Result::unwrap)
        .to_vec()
    }

    const WAYS: [[[f64; 3]; 2]; 10] = [
        [[0.0, 0.0, 0.0], [10.0, 0.0, 0.0]],
        [[1.0, 2.0, 0.0], [7.0, 9.0, 0.0]],
        [[0.0, 0.0, 0.0], [8.0, 5.0, -3.0]],
        [[0.0, 0.0, -2.0], [6.0, -7.0, 2.5]],
        [[0.0, 0.0, 0.0], [0.0, 5.0, 4.0]],
        [[0.0, 0.0, 3.0], [1.0, 0.5, -4.0]],
        [[0.0, 0.0, 3.0], [0.0, 0.0, -4.0]],
        [[0.0, 0.0, 0.0], [0.7, -0.2, 0.01]],
        // As steep as the side of a 90° cone, across each axis.
        [[0.0, 0.0, 0.0], [1.0, 6.0, -1.0]],
        [[0.0, 0.0, -2.0], [6.0, -1.5, 1.5]],
    ];

    fn places(way: [[f64; 3]; 2]) -> Vec<[f64; 3]> {
        const COUNT: usize = 20_000;
        (0..=COUNT)
            .map(|step| {
                let t = step as f64 / COUNT as f64;
                [0, 1, 2].map(|axis| way[0][axis] + (way[1][axis] - way[0][axis]) * t)
            })
            .collect()
    }

    /// The formulas against the least over many places of the tool on its way.
    #[test]
    fn floor_matches_many_places_of_the_tool() {
        for tool in tools() {
            for way in WAYS {
                let sweep = Sweep::new(&tool, way[0], way[1]);
                let places = places(way);
                for (x, y) in [
                    (0.3, 0.4),
                    (2.9, 1.1),
                    (5.2, 4.3),
                    (-2.0, -1.0),
                    (1.3, 6.1),
                    (4.0, -4.4),
                ] {
                    let expected = places
                        .iter()
                        .filter_map(|place| {
                            let distance = (x - place[0]).hypot(y - place[1]);
                            (distance < tool.radius()).then(|| place[2] + tool.height_at(distance))
                        })
                        .min_by(f64::total_cmp);
                    let found = sweep.floor(x, y).map(|hit| hit.at);
                    match (found, expected) {
                        (None, None) => {}
                        (Some(found), Some(expected)) => assert!(
                            found < expected + 1e-6 && found > expected - 0.02,
                            "{tool:?} {way:?} at {x}, {y}: {found} for {expected}"
                        ),
                        other => panic!("{tool:?} {way:?} at {x}, {y}: {other:?}"),
                    }
                }
            }
        }
    }

    #[test]
    fn sides_match_many_places_of_the_tool() {
        for tool in tools() {
            for way in WAYS {
                let sweep = Sweep::new(&tool, way[0], way[1]);
                let places = places(way);
                for axis in 0..2 {
                    for (across, z) in [
                        (0.31, 0.12),
                        (2.1, 1.3),
                        (-1.7, 0.6),
                        (4.4, -1.1),
                        (-2.2, 5.0),
                        (3.0, 2.2),
                        (0.05, -3.4),
                    ] {
                        let ends = places.iter().filter_map(|place| {
                            let height = z - place[2];
                            let chord = (height >= 0.0).then(|| {
                                tool.radius_at(height).powi(2) - (across - place[1 - axis]).powi(2)
                            })?;
                            (chord >= 0.0)
                                .then(|| [place[axis] - chord.sqrt(), place[axis] + chord.sqrt()])
                        });
                        let expected = ends.reduce(|a, b| [a[0].min(b[0]), a[1].max(b[1])]);
                        let found = sweep
                            .level(axis, z)
                            .and_then(|level| level.sides(across))
                            .map(|hits| hits.map(|hit| hit.at));
                        match (found, expected) {
                            (Some(found), Some(expected)) => {
                                let what = format!(
                                    "{tool:?} {way:?} axis {axis} at {across}, {z}: {found:?} for {expected:?}"
                                );
                                assert!(
                                    found[0] < expected[0] + 1e-6 && found[0] > expected[0] - 0.02,
                                    "{what}"
                                );
                                assert!(
                                    found[1] > expected[1] - 1e-6 && found[1] < expected[1] + 0.02,
                                    "{what}"
                                );
                            }
                            (None, None) => {}
                            // A ray that only grazes the sweep may fall between the places.
                            (Some(found), None) if found[1] - found[0] < 0.1 => {}
                            other => {
                                panic!("{tool:?} {way:?} axis {axis} at {across}, {z}: {other:?}")
                            }
                        }
                    }
                }
            }
        }
    }

    /// Each normal against the slope between neighboring rays.
    #[test]
    fn normals_are_square_to_the_surface() {
        const STEP: f64 = 1e-4;
        for tool in tools() {
            for way in WAYS {
                let sweep = Sweep::new(&tool, way[0], way[1]);
                for (x, y) in [(0.3, 0.45), (2.9, 1.1), (4.1, 3.3), (1.3, 3.1)] {
                    let Some(hit) = sweep.floor(x, y) else {
                        continue;
                    };
                    let normal = sweep.floor_normal(x, y, hit.when);
                    let (Some(right), Some(back)) =
                        (sweep.floor(x + STEP, y), sweep.floor(x, y + STEP))
                    else {
                        continue;
                    };
                    let length = normal.iter().map(|value| value * value).sum::<f64>().sqrt();
                    assert!(
                        (length - 1.0).abs() < 1e-6,
                        "{tool:?} {way:?}: {:?}",
                        normal
                    );
                    for (axis, next) in [(0, right), (1, back)] {
                        let rise = (next.at - hit.at) / STEP;
                        let off = normal[axis] + normal[2] * rise;
                        assert!(
                            off.abs() < 0.01 * (1.0 + rise.abs()),
                            "{tool:?} {way:?} at {x}, {y}: {off}, {:?}",
                            normal
                        );
                    }
                }
            }
        }
    }
}
