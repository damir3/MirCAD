//! Walls bent up from straight edges of a sheet: what each takes off the sheet, and what it adds.
//!
//! Everything is laid out from the edge: `u` runs along it from one of its ends, `w` goes from it
//! into the sheet and `v` up the wall from the end of the bend.

use std::f64::consts::{FRAC_PI_2, PI};

use solidcore_ops::Body;
use solidcore_ops::boolean::union_all;
use solidcore_ops::prism::extrude_planar_regions;
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use super::recognize::Bend;
use crate::model::at;
use crate::timeline::{cross, dot, reverse_seg2};

/// What is shorter, in mm, is no length.
pub(super) const SHORT: f64 = 1e-3;
/// How much of an angle, in radians, does not count.
const EVEN: f64 = 1e-6;
/// Between a hem and the sheet it lies on, in mm: sides that touch would make them one.
const CLEAR: f64 = 0.01;

/// Up to where the length of a wall is measured.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlangeMeasure {
    /// The whole side, outside, with the thickness and the bend.
    Outer,
    /// The side from the inner face of the sheet.
    Inner,
    /// The straight part alone.
    Wall,
}

/// Where the wall stands to the edge it is bent from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlangePosition {
    /// Its outer side is where the edge was.
    Inside,
    /// Its inner side is.
    Outside,
    /// The bend begins at the edge.
    Adjacent,
}

/// How two walls meet at a corner of the sheet.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlangeCorner {
    /// Both go up to the plane half way between them.
    Miter,
    /// The one chosen first goes over the end of the other.
    Overlap,
    /// Each is as wide as its bend.
    Open,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReliefShape {
    None,
    Round,
    Square,
}

#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct Relief {
    pub shape: ReliefShape,
    pub size: f64,
}

impl Relief {
    /// How wide it is, if there is one.
    fn width(&self) -> Option<f64> {
        (self.shape != ReliefShape::None).then_some(self.size)
    }
}

/// How an edge is folded over the sheet. All but the open one end `CLEAR` above it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HemShape {
    /// Flat on the sheet, whatever the radius is.
    Flat,
    /// Along the sheet, two radii above it.
    Open,
    /// Round alone, by the angle.
    Rolled,
    /// Round past half a turn, until the end of the straight part meets the sheet.
    Teardrop,
    /// Round a loop and down onto the sheet, with the straight part along it.
    Rope,
}

/// The sizes the walls of one operation share. Angles are in degrees.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlangeSizes {
    pub length: f64,
    pub measure: FlangeMeasure,
    pub angle: f64,
    pub radius: f64,
    pub position: FlangePosition,
    /// From the start and the end of each edge.
    pub offsets: [f64; 2],
    pub gap: f64,
    pub corner: FlangeCorner,
    pub corner_relief: Relief,
    pub bend_relief: Relief,
    /// What makes it a hem. The angle then counts for a rolled one alone.
    #[serde(default)]
    pub hem: Option<HemShape>,
}

/// An edge of the sheet that gets a wall.
#[derive(Clone)]
pub(crate) struct Site {
    /// The start of the edge, on the side of the sheet the wall turns to.
    pub origin: Vec3,
    /// To the end of the edge.
    pub along: Vec3,
    /// Out of the sheet over the edge.
    pub out: Vec3,
    /// Off the side of the sheet the wall turns to.
    pub up: Vec3,
    pub length: f64,
    pub thickness: f64,
    pub ends: [End; 2],
}

/// The sheet at one end of an edge.
#[derive(Clone, Copy, Debug)]
pub(crate) struct End {
    /// The angle of the sheet there, in radians.
    pub angle: f64,
    /// Whether the sheet goes on smoothly past the end, into a bend.
    pub joined: bool,
    /// The wall on the next edge.
    pub next: Option<Next>,
    /// Where there is none, but a wall on another part of the sheet comes up to this one.
    pub facing: Option<Facing>,
}

/// The plane half way between two walls whose edges do not touch, as those on the ends of walls
/// that are mitered themselves.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Facing {
    pub point: Vec3,
    /// To the side this wall is on.
    pub normal: Vec3,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Next {
    /// Which end of the site `site` is here.
    pub site: usize,
    pub end: usize,
    /// Whether it turns the same way.
    pub same: bool,
}

/// Where a wall and its bend go, for a handle on them.
#[derive(Clone, Copy, Debug, serde::Serialize)]
pub(crate) struct FlangeFrame {
    /// On the axis of the bend, half way along the wall.
    pub center: Vec3,
    pub along: Vec3,
    pub out: Vec3,
    pub up: Vec3,
    pub thickness: f64,
    /// Of the straight part.
    pub straight: f64,
    /// Where the straight part of a hem begins, in the middle of the sheet, and the way it goes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fold: Option<[Vec3; 2]>,
}

/// What one wall takes off the sheet and adds to it.
pub(crate) struct Made {
    pub cutters: Vec<Body>,
    pub wall: Body,
    pub frame: FlangeFrame,
    section: Section,
    /// The angles round the bend where the pieces of its two ends meet.
    cuts: [Vec<f64>; 2],
}

/// A bound of the wall at one end, as far from there as `at + slope * v`.
#[derive(Clone, Copy)]
struct Bound {
    at: f64,
    slope: f64,
}

impl Bound {
    fn square(at: f64) -> Self {
        Self { at, slope: 0.0 }
    }
}

/// A bound of the bend, by the angle round it: `a + b cos + c sin`.
#[derive(Clone, Copy, Debug)]
struct Wave([f64; 3]);

impl Wave {
    fn at(&self, angle: f64) -> f64 {
        self.0[0] + self.turned(angle)
    }

    fn turned(&self, angle: f64) -> f64 {
        let (sin, cos) = angle.sin_cos();
        self.0[1] * cos + self.0[2] * sin
    }
}

/// A piece of the end of a bend that is cut at a slant.
#[derive(Clone, Copy, Debug)]
struct Slant {
    /// The angles round the bend it is between, and where it begins at each.
    span: [f64; 2],
    ends: [f64; 2],
    wave: Wave,
}

impl Slant {
    /// The one that goes evenly from the start of `slants` to their end, and is nowhere before
    /// them.
    fn even(slants: &[Self]) -> Self {
        const STEPS: usize = 64;
        let (first, last) = (slants[0], slants[slants.len() - 1]);
        let (span, ends) = ([first.span[0], last.span[1]], [first.ends[0], last.ends[1]]);
        let short = slants
            .iter()
            .flat_map(|slant| {
                let [from, to] = slant.span;
                (1..STEPS).map(move |i| {
                    let angle = from + (to - from) * i as f64 / STEPS as f64;
                    let part = (angle - span[0]) / (span[1] - span[0]);
                    slant.wave.at(angle) - ends[0] - (ends[1] - ends[0]) * part
                })
            })
            .fold(0.0, f64::max);
        Self {
            span,
            ends: ends.map(|at| at + short),
            wave: Wave([ends[0] + short, 0.0, 0.0]),
        }
    }

    /// The curve, with `place` of its points: the angle, and how far from the end of the edge.
    /// Its first four derivatives at both ends are those of the wave, which leaves less than
    /// 1e-4 of the height of the wave between them.
    fn curve(&self, place: impl Fn(Vec2) -> Vec2) -> Seg2 {
        const DEGREE: usize = 9;
        let [from, to] = self.span;
        let mut heights = [0.0; DEGREE + 1];
        for (angle, way) in [(from, 1.0), (to, -1.0)] {
            let step = way * (to - from);
            let mut differences = [0.0; 5];
            let mut scale = 1.0;
            for (order, difference) in differences.iter_mut().enumerate() {
                *difference = if order == 0 {
                    self.wave.at(angle)
                } else {
                    scale *= step / (DEGREE + 1 - order) as f64;
                    scale * self.wave.turned(angle + order as f64 * FRAC_PI_2)
                };
            }
            // The points of the curve from their differences at this end.
            for index in 0..5 {
                let mut choose = 1.0;
                let mut height = 0.0;
                for (order, difference) in differences.iter().enumerate().take(index + 1) {
                    height += choose * difference;
                    choose *= (index - order) as f64 / (order + 1) as f64;
                }
                heights[if way > 0.0 { index } else { DEGREE - index }] = height;
            }
        }
        // What little the ends are off is spread along the curve.
        let off = [self.ends[0] - heights[0], self.ends[1] - heights[DEGREE]];
        let mut points = [Vec2::ZERO; DEGREE + 1];
        for (index, point) in points.iter_mut().enumerate() {
            let t = index as f64 / DEGREE as f64;
            let height = heights[index] + off[0] * (1.0 - t) + off[1] * t;
            *point = place(Vec2::new(from + (to - from) * t, height));
        }
        if heights
            .iter()
            .all(|height| (height - heights[0]).abs() < EVEN)
        {
            return line(points[0], points[DEGREE]);
        }
        Seg2::Bezier {
            n: DEGREE as u8,
            p: points,
        }
    }
}

/// One end of a wall, measured from that end of the edge.
struct Finish {
    /// Where the bend begins: at the sheet, and at its other end.
    bend: [f64; 2],
    /// The way between the two, if it is not straight along the bend.
    slants: Vec<Slant>,
    wall: Vec<Bound>,
    /// Where the strip taken off the sheet begins, over the way into the sheet.
    trim: Bound,
    /// Where a slot beside the bend begins and ends.
    slot: Option<[f64; 2]>,
    /// Whether to round or square off the corner of the sheet, for one of the two walls at it.
    corner: bool,
}

/// The sizes of one wall worked out: its section, across the edge.
#[derive(Clone, Copy, Debug)]
struct Section {
    thickness: f64,
    radius: f64,
    /// In radians.
    angle: f64,
    /// How far a second bend of the same radius, right after the first, turns back.
    back: f64,
    /// How far from the edge the bend begins.
    setback: f64,
    /// The straight part, or 0 if there is none.
    straight: f64,
}

impl Section {
    fn new(sizes: &FlangeSizes, thickness: f64) -> Result<Self, String> {
        if let Some(shape) = sizes.hem {
            return Self::hem(sizes, shape, thickness);
        }
        let angle = sizes.angle.to_radians();
        let radius = sizes.radius;
        // How far a bend of radius 1 reaches before the point its sides meet at, and past a right
        // angle before its outermost line.
        let reach = if angle < FRAC_PI_2 {
            (0.5 * angle).tan()
        } else {
            1.0
        };
        let setback = match sizes.position {
            FlangePosition::Inside => (radius + thickness) * reach,
            FlangePosition::Outside => radius * reach,
            FlangePosition::Adjacent => 0.0,
        };
        let bend = match sizes.measure {
            FlangeMeasure::Outer => (radius + thickness) * reach,
            FlangeMeasure::Inner => radius * reach,
            FlangeMeasure::Wall => 0.0,
        };
        let straight = sizes.length - bend;
        if straight < SHORT {
            return Err(format!(
                "The length must be more than {bend:.3} mm, which the bend takes. Make it longer or the bend radius smaller."
            ));
        }
        Ok(Self {
            thickness,
            radius,
            angle,
            back: 0.0,
            setback,
            straight,
        })
    }

    fn hem(sizes: &FlangeSizes, shape: HemShape, thickness: f64) -> Result<Self, String> {
        let radius = match shape {
            HemShape::Flat => 0.5 * CLEAR,
            _ => sizes.radius,
        };
        if matches!(shape, HemShape::Teardrop | HemShape::Rope) && radius < CLEAR {
            return Err(
                "The bend radius must be at least 0.01 mm. For less, choose a flat hem.".into(),
            );
        }
        let mut back = 0.0;
        let mut straight = sizes.length;
        let angle = match shape {
            HemShape::Flat | HemShape::Open => PI,
            HemShape::Rolled => {
                straight = 0.0;
                // Its outer side comes back to the sheet.
                let most = 2.0 * PI - ((radius - CLEAR) / (radius + thickness)).acos();
                let angle = sizes.angle.to_radians();
                if angle > most + EVEN {
                    return Err(format!(
                        "The hem runs into the sheet. With this radius, its angle can be up to {:.1}°.",
                        (most.to_degrees() * 10.0).floor() / 10.0
                    ));
                }
                angle
            }
            HemShape::Teardrop => {
                // The inner side ends where radius × (1 + cos past) = straight × sin past + CLEAR.
                let past =
                    ((CLEAR - radius) / radius.hypot(straight)).acos() - straight.atan2(radius);
                if past > FRAC_PI_2 - 0.1 {
                    return Err(format!(
                        "The length is too short to come back to the sheet. Make it more than {:.3} mm or the bend radius smaller.",
                        1.11 * radius
                    ));
                }
                PI + past
            }
            HemShape::Rope => {
                // Down from the loop, its inner side is the outer one of the bend back.
                back = ((thickness + CLEAR) / (2.0 * radius + thickness)).acos();
                PI + back
            }
        };
        Ok(Self {
            thickness,
            radius,
            angle,
            back,
            setback: match sizes.position {
                FlangePosition::Inside => radius + thickness,
                FlangePosition::Outside => radius,
                FlangePosition::Adjacent => 0.0,
            },
            straight,
        })
    }

    /// The centers of the bend and of the one back, out over the edge and up.
    fn centers(&self) -> [Vec2; 2] {
        let center = Vec2::new(-self.setback, self.radius);
        let (sin, cos) = self.angle.sin_cos();
        let between = 2.0 * self.radius + self.thickness;
        [center, center + Vec2::new(sin, -cos) * between]
    }

    /// Where the straight part begins, on the inner side or the outer one.
    fn foot(&self, outer: bool) -> Vec2 {
        let [center, other] = self.centers();
        let (sin, cos) = self.heading().sin_cos();
        if self.back > 0.0 {
            let radius = self.radius + if outer { 0.0 } else { self.thickness };
            other - Vec2::new(sin, -cos) * radius
        } else {
            let radius = self.radius + if outer { self.thickness } else { 0.0 };
            center + Vec2::new(sin, -cos) * radius
        }
    }

    /// The angle of the straight part to the sheet.
    fn heading(&self) -> f64 {
        self.angle - self.back
    }

    /// The point of the wall `v` up from the bend, on its inner side or its outer one: how far
    /// into the sheet it is from the edge, and how far over it.
    fn wall(&self, v: f64, outer: bool) -> [f64; 2] {
        let foot = self.foot(outer);
        let (sin, cos) = self.heading().sin_cos();
        [-foot.x - v * cos, foot.y + v * sin]
    }

    /// The way out of the outer side of the straight part, and the way it goes.
    fn ways(&self, site: &Site) -> [Vec3; 2] {
        let (sin, cos) = self.heading().sin_cos();
        [
            site.out * sin - site.up * cos,
            site.out * cos + site.up * sin,
        ]
    }

    /// The least a bound may be for both sides of the wall to keep to `least`, which must be
    /// linear in the place it is given.
    fn bound(&self, least: impl Fn([f64; 2]) -> f64) -> Bound {
        let at = [false, true].map(|outer| least(self.wall(0.0, outer)));
        // A roll reaches the farthest over the sheet before its end.
        let past = if self.angle > 1.5 * PI {
            least([self.setback + self.radius + self.thickness, self.radius])
        } else {
            f64::NEG_INFINITY
        };
        Bound {
            at: at[0].max(at[1]).max(past),
            slope: least(self.wall(1.0, false)) - at[0],
        }
    }

    /// The most that `least`, linear in the place it is given, comes to on the bend.
    fn most(&self, least: impl Fn([f64; 2]) -> f64) -> f64 {
        let zero = least([0.0, 0.0]);
        // Out over the edge and up.
        let slope = Vec2::new(zero - least([1.0, 0.0]), least([0.0, 1.0]) - zero);
        let steepest = slope.y.atan2(slope.x);
        let [center, other] = self.centers();
        let past = self.angle - FRAC_PI_2;
        let mut most = f64::NEG_INFINITY;
        for (center, from, to) in [
            (center, -FRAC_PI_2, past),
            (other, past + PI - self.back, past + PI),
        ]
        .into_iter()
        .take(if self.back > 0.0 { 2 } else { 1 })
        {
            let steepest = from + (steepest - from).rem_euclid(2.0 * PI);
            for angle in [from, to, steepest].into_iter().filter(|&at| at <= to) {
                for radius in [self.radius, self.radius + self.thickness] {
                    let p = center + Vec2::new(angle.cos(), angle.sin()) * radius;
                    most = most.max(least([-p.x, p.y]));
                }
            }
        }
        most
    }

    /// Where the bend begins all the way round it: past `least`, which must be linear in the place
    /// it is given, and not before `start`. It goes on from a sheet that ends at `least` as well.
    fn slant(&self, start: f64, least: impl Fn([f64; 2]) -> f64) -> Vec<Slant> {
        const STEPS: usize = 256;
        /// Pieces of the bend shorter than this, in radians, go with the next one.
        const BRIEF: f64 = 1e-3;
        /// How far round one curve goes at most.
        const FAR: f64 = 0.8 * PI;
        let zero = least([0.0, 0.0]);
        let slope = Vec2::new(zero - least([1.0, 0.0]), least([0.0, 1.0]) - zero);
        let [center, _] = self.centers();
        let flat = Wave([start, 0.0, 0.0]);
        let mut waves = [self.radius, self.radius + self.thickness]
            .map(|radius| {
                Wave([
                    zero + slope.x * center.x + slope.y * center.y,
                    -radius * slope.y,
                    radius * slope.x,
                ])
            })
            .to_vec();
        let most = |waves: &[Wave], angle: f64| {
            let values = waves.iter().map(|wave| wave.at(angle));
            values
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .unwrap_or((0, start))
        };
        let on = (most(&waves, 0.0).1 - start).abs() < EVEN;
        if !on || most(&waves, self.angle).1 < start + EVEN {
            waves.push(flat);
        }

        // Where another of the waves becomes the highest.
        let mut cuts = vec![(0.0, most(&waves, 0.5 * self.angle / STEPS as f64).0)];
        for step in 1..STEPS {
            let at = |step: f64| self.angle * (step + 0.5) / STEPS as f64;
            let (mut low, mut high) = (at(step as f64 - 1.0), at(step as f64));
            let (before, after) = (most(&waves, low).0, most(&waves, high).0);
            if before == after {
                continue;
            }
            for _ in 0..50 {
                let middle = 0.5 * (low + high);
                if most(&waves, middle).0 == before {
                    low = middle;
                } else {
                    high = middle;
                }
            }
            if high - cuts[cuts.len() - 1].0 < BRIEF {
                cuts.pop();
                cuts.push((if cuts.is_empty() { 0.0 } else { high }, after));
            } else if self.angle - high > BRIEF {
                cuts.push((high, after));
            }
        }
        let mut slants = Vec::new();
        for (index, &(from, wave)) in cuts.iter().enumerate() {
            let to = cuts.get(index + 1).map_or(self.angle, |&(to, _)| to);
            let parts = ((to - from) / FAR).ceil().max(1.0);
            for part in 0..parts as usize {
                let span = [0.0, 1.0].map(|i| from + (to - from) * (part as f64 + i) / parts);
                slants.push(Slant {
                    span,
                    ends: span.map(|angle| most(&waves, angle).1),
                    wave: waves[wave],
                });
            }
        }
        slants
    }

    /// The bend with ends that begin where `ends` say, each from its own end of the edge. They
    /// are square to the sheet all the way, as if they were cut while it was flat.
    fn strip(&self, site: &Site, ends: [&[Slant]; 2]) -> Result<Body, String> {
        let [center, _] = self.centers();
        let radius = self.radius + self.thickness;
        let axis = cross(site.out, site.up);
        let bend = Bend {
            origin: site.origin + site.out * center.x + site.up * center.y,
            axis,
            out: site.up * -1.0,
            radius,
            inner: self.radius,
            neutral: radius,
            open: 1.0,
            turn: self.angle,
            span: [0.0, site.length],
            seam: Vec2::ZERO,
            across: Vec2::X,
            along: Vec2::Y * dot(axis, site.along).signum(),
            middle: 0.5 * self.angle,
        };
        let place = |p: Vec2| Vec2::new(p.x * radius, p.y);
        let other = |p: Vec2| Vec2::new(p.x * radius, site.length - p.y);
        let from: Vec<Seg2> = ends[0].iter().map(|slant| slant.curve(place)).collect();
        let to = ends[1].iter().rev().map(|slant| slant.curve(other));
        let corner = |end: usize, last: bool| {
            let slants = ends[end];
            let slant = &slants[if last { slants.len() - 1 } else { 0 }];
            let p = Vec2::new(slant.span[usize::from(last)], slant.ends[usize::from(last)]);
            if end == 0 { place(p) } else { other(p) }
        };
        let mut segs = from;
        segs.push(line(corner(0, true), corner(1, true)));
        segs.extend(to.map(reverse_seg2));
        segs.push(line(corner(1, false), corner(0, false)));
        bend.solid(&region(segs), self.thickness)
    }

    /// The bend, with the wall on it if it is as wide: across the edge and up.
    fn outline(&self, straight: f64) -> Region2 {
        let [center, other] = self.centers();
        let (sin, cos) = self.heading().sin_cos();
        let up = Vec2::new(cos, sin) * straight;
        let ends = [self.foot(false), self.foot(true)];
        let (inner, outer) = (self.radius, self.radius + self.thickness);
        let arc = |center: Vec2, radius: f64, start: f64, sweep: f64| Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        };
        let mut segs = vec![arc(center, outer, -FRAC_PI_2, self.angle)];
        if self.back > 0.0 {
            segs.push(arc(other, inner, self.angle + FRAC_PI_2, -self.back));
        }
        if straight > 0.0 {
            segs.push(line(ends[1], ends[1] + up));
        }
        segs.push(line(ends[1] + up, ends[0] + up));
        if straight > 0.0 {
            segs.push(line(ends[0] + up, ends[0]));
        }
        if self.back > 0.0 {
            segs.push(arc(other, outer, self.heading() + FRAC_PI_2, self.back));
        }
        segs.push(arc(center, inner, self.angle - FRAC_PI_2, -self.angle));
        segs.push(line(center - Vec2::Y * inner, center - Vec2::Y * outer));
        region(segs)
    }
}

pub(super) fn line(a: Vec2, b: Vec2) -> Seg2 {
    Seg2::Line { a, b }
}

pub(super) fn region(segs: Vec<Seg2>) -> Region2 {
    Region2 {
        outer: Loop2 { segs },
        holes: Vec::new(),
    }
}

pub(super) fn polygon(points: &[Vec2]) -> Region2 {
    region(
        (0..points.len())
            .map(|i| line(points[i], points[(i + 1) % points.len()]))
            .collect(),
    )
}

fn cot(angle: f64) -> f64 {
    let (sin, cos) = angle.sin_cos();
    cos / sin
}

/// Says why the sizes cannot be used, whatever the sheet is.
pub(crate) fn check(sizes: &FlangeSizes) -> Result<(), String> {
    let above = |value: f64, name: &str| {
        if value.is_finite() && value >= SHORT {
            Ok(())
        } else {
            Err(format!("The {name} must be at least 0.001 mm."))
        }
    };
    above(sizes.length, "length")?;
    above(sizes.radius, "bend radius")?;
    match sizes.hem {
        None if !(5.0..=180.0).contains(&sizes.angle) => {
            return Err("The angle must be from 5° to 180°.".into());
        }
        Some(HemShape::Rolled) if !(180.0..=345.0).contains(&sizes.angle) => {
            return Err("The angle of a rolled hem must be from 180° to 345°.".into());
        }
        _ => {}
    }
    if sizes
        .offsets
        .iter()
        .any(|&offset| !(0.0..1e9).contains(&offset))
    {
        return Err("The offsets must be zero or more.".into());
    }
    if !(0.0..1e9).contains(&sizes.gap) {
        return Err("The gap must be zero or more.".into());
    }
    for (relief, name) in [
        (&sizes.corner_relief, "corner relief"),
        (&sizes.bend_relief, "bend relief"),
    ] {
        if let Some(width) = relief.width() {
            above(width, name)?;
        }
    }
    Ok(())
}

/// Lays out the end `end` of the wall on `sites[index]`. An `even` one of a bend cut at a slant is
/// a straight cut of the flat sheet.
fn finish(
    sizes: &FlangeSizes,
    section: &Section,
    sites: &[Site],
    index: usize,
    end: usize,
    even: bool,
) -> Finish {
    let site = &sites[index];
    let End {
        angle,
        joined,
        next,
        facing,
    } = site.ends[end];
    let offset = sizes.offsets[end];
    let over = 0.25 * site.thickness;

    // The strips of two walls run into each other at a corner, unless one of them stays off it.
    let shared = next.filter(|next| {
        let reach = section.setback * cot(0.5 * angle);
        let free = |offset: f64| offset > EVEN && offset >= reach;
        !free(offset) && !free(sizes.offsets[next.end])
    });
    let Some(next) = shared else {
        // Where the corner is sharp, the bend would begin off the sheet.
        let reach = if angle < FRAC_PI_2 - EVEN {
            section.setback * cot(angle)
        } else {
            0.0
        };
        let mut start = offset.max(reach);
        let mut beside = joined || angle > FRAC_PI_2 + EVEN || offset > reach + EVEN;
        let mut wall = Vec::new();
        let mut slants = Vec::new();
        let mut aside = 0.0;
        // Only what would go past the plane between the two walls is taken off.
        if let Some(Facing { point, normal }) = facing {
            let sign = if end == 0 { 1.0 } else { -1.0 };
            let from = site.origin + site.along * (site.length * end as f64) - point;
            let least = |[w, z]: [f64; 2]| {
                let p = from - site.out * w + site.up * z;
                (0.5 * sizes.gap - dot(p, normal)) / (sign * dot(site.along, normal))
            };
            wall.push(section.bound(least));
            let from = if section.back > 0.0 {
                // Each of two bends in a row would need a slant of its own.
                start.max(section.most(least))
            } else {
                slants = section.slant(start, least);
                if even {
                    slants = vec![Slant::even(&slants)];
                }
                if slants
                    .iter()
                    .all(|slant| slant.wave.0[1..] == [0.0, 0.0] && slant.ends[0] == slant.ends[1])
                {
                    slants.clear();
                }
                slants.first().map_or(start, |slant| slant.ends[0])
            };
            if from > start + EVEN {
                start = from;
                // No tooth is left in the corner, unless the edge was to be bent in part.
                beside = angle > 0.75 * PI
                    || offset > reach + EVEN
                    || beside && sizes.bend_relief.width().is_some();
                aside = cot(angle).min(0.0);
            }
        }
        let mut slot = None;
        let mut trim = if beside {
            Bound::square(start)
        } else {
            // Along the end of the sheet, where it gets wider.
            Bound {
                at: -over,
                slope: aside,
            }
        };
        if let Some(width) = sizes.bend_relief.width().filter(|_| beside) {
            start = start.max(width);
            slot = Some([start - width, start]);
            // Into the slot, so that the two are cut as one.
            trim = Bound::square(start - 0.5 * width);
        }
        // A slot moves all of the end.
        if let Some(first) = slants.first().map(|slant| slant.ends[0]) {
            for slant in &mut slants {
                slant.ends = slant.ends.map(|at| at + start - first);
                slant.wave.0[0] += start - first;
            }
        }
        let tip = slants.last().map_or(start, |slant| slant.ends[1]);
        wall.push(Bound::square(tip));
        return Finish {
            bend: [start, tip],
            slants,
            wall,
            trim,
            slot,
            corner: false,
        };
    };

    let (sin, cos) = (angle.sin(), angle.cos());
    let half = cot(0.5 * angle);
    let corner = section.setback * half;
    let mut start = corner.max(offset);
    let mut wall = Vec::new();
    if next.same {
        let gap = 0.5 * sizes.gap / (0.5 * angle).sin();
        let miter = section.bound(|[w, _]| gap + half * w);
        let (up, forward) = section.heading().sin_cos();
        // Nearly flat walls have no side to go over.
        let kind = match sizes.corner {
            FlangeCorner::Overlap if (up * sin).abs() < 0.1 => FlangeCorner::Miter,
            kind => kind,
        };
        let bound = match kind {
            FlangeCorner::Miter | FlangeCorner::Open => miter,
            FlangeCorner::Overlap => {
                // How far past the inner side of the other wall this one goes.
                let past = match (sin > 0.0, index < next.site) {
                    (true, true) => -site.thickness,
                    (true, false) => sizes.gap,
                    (false, true) => 0.0,
                    (false, false) => -site.thickness - sizes.gap,
                };
                let [inner, height] = section.wall(0.0, false);
                section
                    .bound(|[w, z]| ((past - forward * (z - height)) / up + inner + w * cos) / sin)
            }
        };
        if sin < 0.0 || angle > PI {
            // The bends turn towards each other.
            let nearest = section.setback
                - (section.radius + section.thickness) * section.angle.min(FRAC_PI_2).sin();
            start = start.max(gap + half * nearest);
        }
        start = start.max(bound.at);
        wall.push(bound);
        if offset > 0.0 {
            wall.push(Bound::square(offset));
        }
    }
    let relief = sizes.corner_relief.width();
    if let Some(width) = relief {
        start = start.max(corner + 0.5 * width);
    }
    if !next.same || sizes.corner == FlangeCorner::Open {
        wall.push(Bound::square(start));
    }
    Finish {
        bend: [start; 2],
        slants: Vec::new(),
        wall,
        // Where the corner goes in, the two strips meet at the plane between them.
        trim: if angle > PI {
            Bound {
                at: 0.0,
                slope: half,
            }
        } else {
            Bound::square(-over)
        },
        slot: None,
        corner: relief.is_some() && index < next.site,
    }
}

/// The part of the convex `points` where `keep` is not below zero. It must be linear.
fn clipped(points: &[Vec2], keep: impl Fn(Vec2) -> f64) -> Vec<Vec2> {
    let mut kept: Vec<Vec2> = Vec::with_capacity(points.len() + 1);
    let mut push = |point: Vec2| {
        if kept
            .last()
            .is_none_or(|last: &Vec2| (point.x - last.x).hypot(point.y - last.y) > 1e-7)
        {
            kept.push(point);
        }
    };
    for (i, &a) in points.iter().enumerate() {
        let b = points[(i + 1) % points.len()];
        let (from, to) = (keep(a), keep(b));
        if from >= 0.0 {
            push(a);
        }
        if (from > 0.0 && to < 0.0) || (from < 0.0 && to > 0.0) {
            push(a + (b - a) * (from / (from - to)));
        }
    }
    if let (Some(&first), Some(&last)) = (kept.first(), kept.last())
        && kept.len() > 1
        && (first.x - last.x).hypot(first.y - last.y) <= 1e-7
    {
        kept.pop();
    }
    kept
}

/// The wall on `sites[index]`.
pub(crate) fn wall(sizes: &FlangeSizes, sites: &[Site], index: usize) -> Result<Made, String> {
    // Round a tight bend, as that of a flat hem, the kernel may not take the exact ends.
    laid_out(sizes, sites, index, false)
        .or_else(|error| laid_out(sizes, sites, index, true).map_err(|_| error))
}

fn laid_out(sizes: &FlangeSizes, sites: &[Site], index: usize, even: bool) -> Result<Made, String> {
    let site = &sites[index];
    let section = Section::new(sizes, site.thickness)?;
    let ends = [0, 1].map(|end| finish(sizes, &section, sites, index, end, even));
    // Each at the sheet and at the other end of the bend.
    let from = ends[0].bend;
    let to = ends[1].bend.map(|bend| site.length - bend);
    let taken = [0, 1].map(|i| ends[0].bend[i] + ends[1].bend[i]);
    let taken = taken[0].max(taken[1]);
    if site.length - taken < SHORT {
        return Err(format!(
            "An edge {:.3} mm long is too short to bend: its ends take {taken:.3} mm.",
            site.length
        ));
    }
    let straight = ends.iter().all(|end| end.slants.is_empty());

    // The straight part, along the edge and up the wall.
    let far = site.length + 4.0 * (section.straight + section.radius + section.thickness);
    let mut face = vec![
        Vec2::new(-far, 0.0),
        Vec2::new(site.length + far, 0.0),
        Vec2::new(site.length + far, section.straight),
        Vec2::new(-far, section.straight),
    ];
    for bound in &ends[0].wall {
        face = clipped(&face, |p| p.x - bound.at - bound.slope * p.y);
    }
    for bound in &ends[1].wall {
        face = clipped(&face, |p| site.length - p.x - bound.at - bound.slope * p.y);
    }
    let foot = face
        .iter()
        .filter(|p| p.y < 1e-7)
        .fold([f64::INFINITY, f64::NEG_INFINITY], |[low, high], p| {
            [low.min(p.x), high.max(p.x)]
        });
    let rolled = section.straight == 0.0;
    if !rolled && (face.len() < 3 || foot[1].min(to[1]) - foot[0].max(from[1]) < SHORT) {
        return Err("The walls leave no room for each other. Make the edge longer, the gap smaller or the angle less.".into());
    }
    let square = rolled
        || straight
            && face.len() == 4
            && face.iter().all(|p| {
                ((p.x - from[0]).abs() < 1e-7 || (p.x - to[0]).abs() < 1e-7)
                    && (p.y < 1e-7 || (p.y - section.straight).abs() < 1e-7)
            });

    // Extrusions go along x × y of their plane, which may be against the frame of the edge.
    let raise = |origin: Vec3, x: Vec3, y: Vec3, way: Vec3, region: Region2, span: [f64; 2]| {
        let hand = dot(cross(x, y), way).signum();
        let [a, b] = span.map(|value| value * hand);
        extrude_planar_regions(&Plane { origin, x, y }, &[region], a.min(b), a.max(b))
    };
    let bend = if straight {
        raise(
            site.origin,
            site.out,
            site.up,
            site.along,
            section.outline(if square { section.straight } else { 0.0 }),
            [from[0], to[0]],
        )
        .map_err(at("Build the bend"))?
    } else {
        let slants = [0, 1].map(|end| {
            let Finish { bend, slants, .. } = &ends[end];
            if slants.is_empty() {
                vec![Slant {
                    span: [0.0, section.angle],
                    ends: *bend,
                    wave: Wave([bend[0], 0.0, 0.0]),
                }]
            } else {
                slants.clone()
            }
        });
        section.strip(site, [&slants[0], &slants[1]])?
    };
    let place = |p: Vec2| site.origin + site.out * p.x + site.up * p.y;
    let [center, _] = section.centers().map(place);
    let foot = place(section.foot(false));
    let [away, way] = section.ways(site);
    let body = if square {
        bend
    } else {
        let straight = raise(
            foot,
            site.along,
            way,
            away,
            polygon(&face),
            [0.0, section.thickness],
        )
        .map_err(at("Build the wall"))?;
        union_all(vec![bend, straight]).map_err(at("Join the wall to its bend"))?
    };

    let over = 0.25 * site.thickness;
    let cut = |region: Region2| {
        raise(
            site.origin,
            site.along,
            site.out * -1.0,
            site.up,
            region,
            [-site.thickness - over, over],
        )
        .map_err(at("Cut the sheet for the bend"))
    };
    let mut cutters = Vec::new();
    if section.setback > 0.0 {
        let from = |w: f64| Vec2::new(ends[0].trim.at + ends[0].trim.slope * w, w);
        let to = |w: f64| Vec2::new(site.length - ends[1].trim.at - ends[1].trim.slope * w, w);
        let deep = section.setback;
        cutters.push(cut(polygon(&[
            from(-over),
            to(-over),
            to(deep),
            from(deep),
        ]))?);
    }
    for (end, finish) in ends.iter().enumerate() {
        let place = |u: f64, w: f64| Vec2::new(if end == 0 { u } else { site.length - u }, w);
        if let Some([a, b]) = finish.slot {
            let (low, high) = (place(a, 0.0).x, place(b, 0.0).x);
            let (low, high) = (low.min(high), low.max(high));
            let half = 0.5 * (high - low);
            let deep = section.setback;
            cutters.push(cut(if sizes.bend_relief.shape == ReliefShape::Round {
                region(vec![
                    line(Vec2::new(low, -over), Vec2::new(high, -over)),
                    line(Vec2::new(high, -over), Vec2::new(high, deep)),
                    Seg2::Arc {
                        center: Vec2::new(low + half, deep),
                        radius: half,
                        start: 0.0,
                        sweep: PI,
                    },
                    line(Vec2::new(low, deep), Vec2::new(low, -over)),
                ])
            } else {
                polygon(&[
                    Vec2::new(low, -over),
                    Vec2::new(high, -over),
                    Vec2::new(high, deep + half),
                    Vec2::new(low, deep + half),
                ])
            })?);
        }
        if finish.corner {
            let angle = site.ends[end].angle;
            let half = 0.5 * sizes.corner_relief.size;
            let [u, w] = [section.setback * cot(0.5 * angle), section.setback];
            cutters.push(cut(if sizes.corner_relief.shape == ReliefShape::Round {
                region(vec![Seg2::Arc {
                    center: place(u, w),
                    radius: half,
                    start: 0.0,
                    sweep: 2.0 * PI,
                }])
            } else {
                // Its sides run along the two bends.
                let (sin, cos) = angle.sin_cos();
                let mut points = [(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)]
                    .map(|(a, b)| place(u + half * (a + b * cos), w + half * b * sin));
                if (end == 1) != (sin < 0.0) {
                    points.reverse();
                }
                polygon(&points)
            })?);
        }
    }

    let middle = site.along * (0.5 * (from[0] + to[0]));
    Ok(Made {
        cutters,
        wall: body,
        section,
        cuts: ends.map(|end| {
            end.slants
                .iter()
                .skip(1)
                .map(|slant| slant.span[0])
                .collect()
        }),
        frame: FlangeFrame {
            center: center + middle,
            along: site.along,
            out: site.out,
            up: site.up,
            thickness: section.thickness,
            straight: section.straight,
            fold: sizes
                .hem
                .filter(|_| !rolled)
                .map(|_| [foot + middle + away * (0.5 * section.thickness), way]),
        },
    })
}

impl Made {
    /// What a face of the wall is, by a point inside it, the way out there and the points round
    /// it. None for the one it stands on.
    pub(crate) fn role(
        &self,
        site: &Site,
        (point, normal): (Vec3, Vec3),
        round: &[Vec3],
    ) -> Option<String> {
        let Self {
            section,
            frame,
            cuts,
            ..
        } = self;
        let from = point - frame.center;
        let near = |a: Vec3, b: Vec3| dot(a, b) > 1.0 - 1e-9;
        if near(normal, site.out * -1.0)
            && dot(from, site.out).abs() < 1e-6
            && dot(from, site.up) < 0.0
        {
            return None;
        }
        let [away, way] = section.ways(site);
        let place = |p: Vec2| {
            frame.center + site.out * (p.x + section.setback) + site.up * (p.y - section.radius)
        };
        let foot = place(section.foot(false));
        let half = [dot(from, site.along) < 0.0, dot(normal, site.along) < 0.0];
        if dot(normal, site.along).abs() > 1e-6 {
            // The straight part begins at the end of the bend. Both ends of a hem are there.
            let straight = |point: Vec3| {
                let p = point - foot;
                dot(p, way) > 1e-6 && (-1e-6..section.thickness + 1e-6).contains(&dot(p, away))
            };
            let bent = section.straight == 0.0 || !round.iter().any(|&point| straight(point));
            let name = if half[1] { "start" } else { "end" };
            if !bent {
                return Some(name.into());
            }
            let round = dot(from, site.out).atan2(-dot(from, site.up));
            let round = round.rem_euclid(2.0 * PI);
            let piece = cuts[usize::from(!half[1])]
                .iter()
                .filter(|&&cut| cut < round)
                .count();
            return Some(match piece {
                0 => format!("bend/{name}"),
                _ => format!("bend/{name}/{}", piece + 1),
            });
        }
        // Only the sides of a bend look straight at its axis or away from it, off its ends.
        let centers = section.centers().map(place);
        for (center, names) in centers
            .into_iter()
            .zip([["bend", "bend/back"], ["return/back", "return"]])
            .take(if section.back > 0.0 { 2 } else { 1 })
        {
            let p = point - center;
            let p = p - site.along * dot(p, site.along);
            let distance = dot(p, p).sqrt();
            let side = dot(normal, p) / distance;
            let on = [section.radius, section.radius + section.thickness]
                .iter()
                .any(|radius| (distance - radius).abs() < 1e-6);
            if on && side.abs() > 1.0 - 1e-9 {
                return Some(names[usize::from(side > 0.0)].into());
            }
        }
        let name = if near(normal, away) {
            "wall/back"
        } else if near(normal, away * -1.0) {
            "wall"
        } else if near(normal, way) {
            "tip"
        } else if half[0] {
            "foot/start"
        } else {
            "foot/end"
        };
        Some(name.into())
    }

    /// Where the inner side of the wall lies: along the edge from its start, and up from the bend.
    pub(crate) fn wall_plane(&self, site: &Site) -> Plane {
        let foot = self.section.foot(false);
        let [_, way] = self.section.ways(site);
        Plane {
            origin: site.origin + site.out * foot.x + site.up * foot.y,
            x: site.along,
            y: way,
        }
    }
}
