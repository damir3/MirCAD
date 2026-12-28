//! Emboss: sketch profiles wrapped onto a flat, cylindrical or conical wall, and raised from it
//! or sunk into it.
//!
//! A wrap keeps lengths: the profile lies on the wall as paper would. The solid it makes is
//! bounded by two pieces of the wall moved along its normal and by side walls that run along
//! that normal between them.

use std::f64::consts::{PI, TAU};

use serde::Deserialize;
use solidcore_ops::Body;
use solidcore_ops::check::CheckLevel;
use solidcore_ops::prism::{RegionPlace, extrude_planar_regions, region_place, segment_point};
use solidcore_ops::stitch::sew;
use solidcore_ops::surface::ruled;
use solidcore_ops::sweep::{Curve, planar_faces, revolve};
use solidcore_ops::trim::{Region, remove_faces, split_face_by_curves};
use solidcore_record::brep::Curve as RecordCurve;
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::at;
use crate::timeline::{cross, dot, unit};

/// How far a wrapped curve may be from the true one, and a cut from its curve.
const FIT: f64 = 1e-5;
/// How close the pieces of a wrapped solid must come to be sewn.
const SEW: f64 = 1e-4;
/// How far a wrapped curve may leave the true one between the points it goes through. Cutting the
/// wall along a curve much further off it takes many times longer.
const OFF_CURVE: f64 = 1e-6;
/// The most spans a wrapped curve is made of.
const MOST_SPANS: usize = 400;

/// Where the profiles go on the face, from where their middle projects to: a turn about it, in
/// degrees, then a shift, both along the sketch.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EmbossAlignment {
    pub horizontal: f64,
    pub vertical: f64,
    pub angle: f64,
    /// Project to the other side of a round wall.
    pub flip: bool,
}

/// The surface profiles are laid on.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Wall {
    Flat {
        origin: Vec3,
        normal: Vec3,
    },
    /// A cylinder or a cone: at the height `h` along the unit `axis` from `origin` its radius is
    /// `radius + slope * h`.
    Round {
        origin: Vec3,
        axis: Vec3,
        radius: f64,
        slope: f64,
    },
}

impl Wall {
    /// The wall's normal at `point` on it, away from the axis of a round one.
    pub(crate) fn normal(&self, point: Vec3) -> Option<Vec3> {
        match *self {
            Self::Flat { normal, .. } => Some(normal),
            Self::Round {
                origin,
                axis,
                slope,
                ..
            } => {
                let p = point - origin;
                unit(unit(p - axis * dot(p, axis))? - axis * slope)
            }
        }
    }

    /// Whether `other` is the same surface, within `tolerance` over `reach` along it.
    pub(crate) fn same(&self, other: &Self, reach: f64, tolerance: f64) -> bool {
        let parallel = |a: Vec3, b: Vec3| {
            let across = cross(a, b);
            dot(across, across).sqrt() * reach <= tolerance
        };
        match (self, other) {
            (
                Self::Flat { origin, normal },
                Self::Flat {
                    origin: o,
                    normal: n,
                },
            ) => parallel(*normal, *n) && dot(*o - *origin, *normal).abs() <= tolerance,
            (
                Self::Round {
                    origin,
                    axis,
                    radius,
                    slope,
                },
                Self::Round {
                    origin: o,
                    axis: a,
                    radius: r,
                    slope: s,
                },
            ) => {
                let height = dot(*o - *origin, *axis);
                let off = *o - *origin - *axis * height;
                let s = s * dot(*a, *axis).signum();
                parallel(*axis, *a)
                    && dot(off, off).sqrt() <= tolerance
                    && (radius + slope * height - r).abs() <= tolerance
                    && (slope - s).abs() * reach <= tolerance
            }
            _ => false,
        }
    }

    /// Where the line through `from` along `direction` meets the wall, nearest first; of two
    /// places equally near, the one ahead of `from` comes first.
    pub(crate) fn hits(&self, from: Vec3, direction: Vec3) -> Vec<Vec3> {
        let mut at: Vec<f64> = match *self {
            Self::Flat { origin, normal } => {
                let rate = dot(direction, normal);
                if rate.abs() < 1e-3 {
                    return Vec::new();
                }
                vec![dot(origin - from, normal) / rate]
            }
            Self::Round {
                origin,
                axis,
                radius,
                slope,
            } => {
                let (p, h) = (from - origin, dot(from - origin, axis));
                let (across, along) = (p - axis * h, dot(direction, axis));
                let sideways = direction - axis * along;
                let r = radius + slope * h;
                let a = dot(sideways, sideways) - (slope * along).powi(2);
                let b = dot(across, sideways) - r * slope * along;
                let c = dot(across, across) - r * r;
                if a.abs() < 1e-6 {
                    return Vec::new();
                }
                let root = b * b - a * c;
                if root < 0.0 {
                    return Vec::new();
                }
                [(-b + root.sqrt()) / a, (-b - root.sqrt()) / a]
                    .into_iter()
                    .filter(|t| r + slope * along * t > 0.0)
                    .collect()
            }
        };
        let size = at.iter().fold(1.0f64, |size, t| size.max(t.abs()));
        at.sort_by(|a, b| {
            if (a.abs() - b.abs()).abs() <= size * 1e-6 {
                b.total_cmp(a)
            } else {
                a.abs().total_cmp(&b.abs())
            }
        });
        at.into_iter().map(|t| from + direction * t).collect()
    }
}

/// The most a profile may go round a wall: it must not meet itself.
pub(crate) const MOST_TURN: f64 = TAU - 0.02;

/// A round wall unrolled about a place on it. A flat point is `u` round the wall and `v` up it,
/// both true to length; a cone unrolls to a sector about its apex.
#[derive(Clone, Copy, Debug)]
struct Unrolled {
    origin: Vec3,
    axis: Vec3,
    /// From the axis to the place, and round the wall from there.
    out: Vec3,
    round: Vec3,
    height: f64,
    radius: f64,
    /// Of the angle between the wall and the axis, positive where the radius grows.
    sin: f64,
    cos: f64,
    /// The turn round the axis to the middle of what is laid, about which angles are read back.
    middle: f64,
}

impl Unrolled {
    fn at(origin: Vec3, axis: Vec3, radius: f64, slope: f64, place: Vec3) -> Option<Self> {
        let height = dot(place - origin, axis);
        let out = unit(place - origin - axis * height)?;
        let cos = 1.0 / slope.hypot(1.0);
        Some(Self {
            origin,
            axis,
            out,
            round: cross(axis, out),
            height,
            radius: radius + slope * height,
            sin: slope * cos,
            cos,
            middle: 0.0,
        })
    }

    fn cylinder(&self) -> bool {
        self.sin.abs() < 1e-9
    }

    /// The angle round the axis, the height and the radius of the flat point `p`, `lift` off the
    /// wall away from the axis.
    fn polar(&self, p: Vec2, lift: f64) -> [f64; 3] {
        if self.cylinder() {
            return [p.x / self.radius, self.height + p.y, self.radius + lift];
        }
        let (side, sin) = (self.sin.signum(), self.sin.abs());
        let apex = self.radius / sin;
        let toward = apex + side * p.y;
        let reach = p.x.hypot(toward);
        [
            p.x.atan2(toward) / sin,
            self.height + side * (reach - apex) * self.cos - lift * self.sin,
            reach * sin + lift * self.cos,
        ]
    }

    fn point(&self, [angle, height, radius]: [f64; 3]) -> Vec3 {
        let (sin, cos) = angle.sin_cos();
        self.origin + self.axis * height + (self.out * cos + self.round * sin) * radius
    }

    /// The flat point below `point`, and how far off the wall it is, away from the axis.
    fn flat(&self, point: Vec3) -> (Vec2, f64) {
        let p = point - self.origin;
        let (x, y) = (dot(p, self.out), dot(p, self.round));
        let (height, radius, angle) = (dot(p, self.axis), x.hypot(y), y.atan2(x));
        let angle = angle + TAU * ((self.middle - angle) / TAU).round();
        let wall = self.radius + self.sin / self.cos * (height - self.height);
        let lift = (radius - wall) * self.cos;
        if self.cylinder() {
            return (Vec2::new(angle * self.radius, height - self.height), lift);
        }
        let (side, sin) = (self.sin.signum(), self.sin.abs());
        let (reach, turn) = ((radius - lift * self.cos) / sin, angle * sin);
        (
            Vec2::new(
                reach * turn.sin(),
                side * (reach * turn.cos() - self.radius / sin),
            ),
            lift,
        )
    }
}

/// Where sketch profiles lie on a wall.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Wrap {
    laid: Laid,
    /// 1 where the open side of the wall is along the laid surface's normal, or else -1.
    open: f64,
    /// Where the wall was unrolled about.
    place: Vec3,
}

#[derive(Clone, Copy, Debug)]
enum Laid {
    /// The sketch's own axes, moved onto a flat face, and the face's outward normal.
    Flat(Plane, Vec3),
    /// The unrolled wall, with the sketch's origin and axes on it.
    Round(Unrolled, [Vec2; 3]),
}

impl Wrap {
    /// Lays the sketch on `plane` onto `wall` at `place`, the projection of the sketch point
    /// `middle`. `open` is 1 where the wall's normal (a round wall's away from its axis) leads
    /// away from the material, or else -1.
    pub(crate) fn new(
        wall: &Wall,
        plane: Plane,
        middle: Vec2,
        place: Vec3,
        open: f64,
        alignment: &EmbossAlignment,
    ) -> Option<Self> {
        let facing = unit(cross(plane.x, plane.y))?;
        let normal = wall.normal(place)?;
        // Turn the sketch onto the wall the shortest way, its lengths kept.
        let toward = normal * dot(facing, normal).signum();
        let (across, along) = (cross(facing, toward), dot(facing, toward));
        if along < 1e-3 {
            return None;
        }
        let turned = |v: Vec3| {
            let once = cross(across, v);
            v + once + cross(across, once) / (1.0 + along)
        };
        let (x, y) = (turned(plane.x), turned(plane.y));
        let (sin, cos) = alignment.angle.to_radians().sin_cos();
        let (across, up) = (x * cos + y * sin, y * cos - x * sin);
        let shift = x * alignment.horizontal + y * alignment.vertical;
        // Where the sketch's origin lies, once its middle is at the place.
        let origin = shift - across * middle.x - up * middle.y;
        Self::laid(wall, place, [across, up], origin, open)
    }

    /// Lays the sketch with its axes along `x` and `y`, which are tangent to `wall` at `place`,
    /// and its origin `origin` from there.
    pub(crate) fn laid(
        wall: &Wall,
        place: Vec3,
        [x, y]: [Vec3; 2],
        origin: Vec3,
        open: f64,
    ) -> Option<Self> {
        let laid = match *wall {
            Wall::Flat { normal, .. } => Laid::Flat(
                Plane {
                    origin: place + origin,
                    x,
                    y,
                },
                normal * open,
            ),
            Wall::Round {
                origin: base,
                axis,
                radius,
                slope,
            } => {
                let unrolled = Unrolled::at(base, axis, radius, slope, place)?;
                let climb = unrolled.axis * unrolled.cos + unrolled.out * unrolled.sin;
                let on = |v: Vec3| Vec2::new(dot(v, unrolled.round), dot(v, climb));
                Laid::Round(unrolled, [on(origin), on(x), on(y)])
            }
        };
        Some(Self { laid, open, place })
    }

    /// The sketch carried on over `wall`, which goes on smoothly from this one along `seam`, a
    /// ruling of both that lies under the sketch points `under`. `onward` leads from the seam
    /// into `wall`, square to it.
    pub(crate) fn onto(
        &self,
        wall: &Wall,
        seam: [Vec3; 2],
        under: [Vec2; 2],
        onward: Vec3,
        open: f64,
    ) -> Option<Self> {
        let along = unit(seam[1] - seam[0])?;
        let (flat, across) = self.seam_axes(under, onward)?;
        let axis = |e: f64, f: f64| along * e + onward * f;
        let (x, y) = (axis(flat.x, across.x), axis(flat.y, across.y));
        let middle = (under[0] + under[1]) * 0.5;
        Self::laid(
            wall,
            (seam[0] + seam[1]) * 0.5,
            [x, y],
            x * -middle.x - y * middle.y,
            open,
        )
    }

    /// The sketch directions along the seam under `under`, and square to it along `onward`.
    pub(crate) fn seam_axes(&self, [a, b]: [Vec2; 2], onward: Vec3) -> Option<(Vec2, Vec2)> {
        let length = (b - a).x.hypot((b - a).y);
        if length < 1e-9 {
            return None;
        }
        let along = (b - a) * (1.0 / length);
        let across = Vec2::new(-along.y, along.x);
        let middle = (a + b) * 0.5;
        let step = self.place(middle + across * 1e-3, 0.0) - self.place(middle, 0.0);
        Some((along, across * dot(step, onward).signum()))
    }

    /// The sketch points under `seam`, an edge of the face the sketch lies on, which stands on
    /// the side `inward` leads to; none if the sketch was not laid on that side of it.
    pub(crate) fn seam(&self, seam: [Vec3; 2], inward: Vec3) -> Option<[Vec2; 2]> {
        match &self.laid {
            Laid::Flat(..) => (dot(self.place - seam[0], inward) > -1e-6)
                .then(|| seam.map(|point| self.sketch(point).0)),
            Laid::Round(unrolled, _) => {
                let out = (seam[0] + seam[1]) * 0.5 - unrolled.origin;
                let side = dot(cross(unrolled.axis, out), inward).signum();
                // The face goes from the seam to the place of the sketch, so round the wall the
                // seam is less than a turn the other way.
                let read = self.about(-side * (PI - 1e-6));
                Some(seam.map(|point| read.sketch(point).0))
            }
        }
    }

    /// The same, angles round the wall read within half a turn of `middle`.
    fn about(mut self, middle: f64) -> Self {
        if let Laid::Round(unrolled, _) = &mut self.laid {
            unrolled.middle = middle;
        }
        self
    }

    /// The same, for reading back points that `regions` were laid on.
    pub(crate) fn over(self, regions: &[Region2]) -> Self {
        let mut angles = [f64::INFINITY, f64::NEG_INFINITY];
        for segment in regions.iter().flat_map(|region| &region.outer.segs) {
            for i in 0..8 {
                let p = segment_point(segment, f64::from(i) / 8.0);
                let angle = self.angle(p);
                angles = [angles[0].min(angle), angles[1].max(angle)];
            }
        }
        if angles[0] > angles[1] {
            return self;
        }
        self.about((angles[0] + angles[1]) / 2.0)
    }

    /// The sketch point the wall was unrolled about.
    pub(crate) fn rest(&self) -> Vec2 {
        self.about(0.0).sketch(self.place).0
    }

    /// How far round the wall the sketch point `p` lies; 0 on a flat one.
    pub(crate) fn angle(&self, p: Vec2) -> f64 {
        match &self.laid {
            Laid::Flat(..) => 0.0,
            Laid::Round(unrolled, _) => self.polar(unrolled, p, 0.0)[0],
        }
    }

    /// The place of `p`, unless `lift` takes it past the axis of the wall.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn placed(&self, p: Vec2, lift: f64) -> Result<Vec3, String> {
        match &self.laid {
            Laid::Round(unrolled, _) if self.polar(unrolled, p, lift)[2] <= 0.0 => {
                Err(TOO_DEEP.into())
            }
            _ => Ok(self.place(p, lift)),
        }
    }

    /// The place of the sketch point `p`, `lift` off the wall on its open side.
    pub(crate) fn place(&self, p: Vec2, lift: f64) -> Vec3 {
        match &self.laid {
            Laid::Flat(plane, normal) => {
                plane.origin + plane.x * p.x + plane.y * p.y + *normal * lift
            }
            Laid::Round(unrolled, _) => unrolled.point(self.polar(unrolled, p, lift)),
        }
    }

    fn polar(&self, unrolled: &Unrolled, p: Vec2, lift: f64) -> [f64; 3] {
        let Laid::Round(_, [origin, x, y]) = self.laid else {
            unreachable!()
        };
        unrolled.polar(origin + x * p.x + y * p.y, lift * self.open)
    }

    /// The sketch point that lies under `point`, and how far off the wall `point` is on the
    /// open side.
    pub(crate) fn sketch(&self, point: Vec3) -> (Vec2, f64) {
        match &self.laid {
            Laid::Flat(plane, normal) => {
                let p = point - plane.origin;
                (Vec2::new(dot(p, plane.x), dot(p, plane.y)), dot(p, *normal))
            }
            Laid::Round(unrolled, [origin, x, y]) => {
                let (flat, lift) = unrolled.flat(point);
                let p = flat - *origin;
                (
                    Vec2::new(p.x * x.x + p.y * x.y, p.x * y.x + p.y * y.y),
                    lift * self.open,
                )
            }
        }
    }

    /// The solid over `region` between the lifts `from` and `to` off the wall.
    pub(crate) fn solid(&self, region: &Region2, from: f64, to: f64) -> Result<Body, String> {
        match &self.laid {
            Laid::Flat(plane, normal) => {
                let side = dot(cross(plane.x, plane.y), *normal).signum();
                let (a, b) = (from * side, to * side);
                extrude_planar_regions(plane, std::slice::from_ref(region), a.min(b), a.max(b))
                    .map_err(at("Extrude the emboss profile"))
            }
            Laid::Round(unrolled, _) => self.round_solid(unrolled, region, from, to),
        }
    }

    /// Cutting the wall along a wrapped curve can leave an edge the kernel's own check refuses,
    /// and a later boolean with it: another number of points through the curves moves the cut
    /// off that spot.
    fn round_solid(
        &self,
        unrolled: &Unrolled,
        region: &Region2,
        from: f64,
        to: f64,
    ) -> Result<Body, String> {
        let mut failure = String::new();
        for points in [8, 11, 15] {
            match self.sewn_solid(unrolled, region, [from, to], points) {
                Ok(body) => return Ok(body),
                Err(error) if error == TOO_DEEP || error == TOO_LONG => return Err(error),
                Err(error) => failure = error,
            }
        }
        Err(failure)
    }

    fn sewn_solid(
        &self,
        unrolled: &Unrolled,
        region: &Region2,
        lifts: [f64; 2],
        points: usize,
    ) -> Result<Body, String> {
        let loops: Vec<Vec<Seg2>> = region.loops().map(open_segments).collect();
        let segments: Vec<&Seg2> = loops.iter().flatten().collect();
        // The two edges of a side wall need the same spans.
        let spans: Vec<usize> = segments
            .iter()
            .map(|segment| {
                let spans = lifts.map(|lift| self.spans(unrolled, segment, lift, points));
                spans[0].max(spans[1])
            })
            .collect();
        let [low, high] = lifts.map(|lift| -> Result<_, String> {
            let sides = segments
                .iter()
                .zip(&spans)
                .map(|(segment, &spans)| self.side(unrolled, segment, lift, spans))
                .collect::<Result<Vec<_>, _>>()?;
            let cap = self.cap(unrolled, region, &sides, lift)?;
            Ok((sides, cap))
        });
        let ((below, floor), (above, roof)) = (low?, high?);
        let mut faces = vec![floor, roof];
        for (a, b) in below.iter().zip(&above) {
            faces.push(wall_between(a, b)?);
        }
        let sewn =
            sew(&faces.iter().collect::<Vec<_>>(), SEW).map_err(at("Close the wrapped profile"))?;
        if !sewn.closed {
            return Err("The wrapped profile does not close into a solid.".into());
        }
        let report = sewn
            .body
            .check(CheckLevel::All)
            .map_err(at("Check the wrapped profile"))?;
        if !report.is_valid() {
            return Err("The wrapped profile does not make a valid solid.".into());
        }
        Ok(sewn.body)
    }

    /// How many spans the curve of `segment` at `lift` takes, `least` or more.
    fn spans(&self, unrolled: &Unrolled, segment: &Seg2, lift: f64, least: usize) -> usize {
        let mut spans = least;
        while spans < MOST_SPANS {
            let (_, off) = spline(spans, |t| {
                unrolled.point(self.polar(unrolled, segment_point(segment, t), lift))
            });
            if off <= OFF_CURVE {
                break;
            }
            // The error falls with the fourth power of the spans.
            let more = (off / OFF_CURVE).powf(0.25).clamp(1.1, 4.0);
            spans = ((spans as f64 * more).ceil() as usize).min(MOST_SPANS);
        }
        spans
    }

    /// The sketch segment laid on the wall at `lift`, as a curve of so many `spans` if it is not
    /// a line or an arc there.
    fn side(
        &self,
        unrolled: &Unrolled,
        segment: &Seg2,
        lift: f64,
        spans: usize,
    ) -> Result<Wrapped, String> {
        let ends = [0.0, 1.0].map(|t| self.polar(unrolled, segment_point(segment, t), lift));
        if ends[0][2] <= 0.0 || ends[1][2] <= 0.0 {
            return Err(TOO_DEEP.into());
        }
        let ends_at = ends.map(|end| unrolled.point(end).into());
        let turn = ends[1][0] - ends[0][0];
        let straight = matches!(segment, Seg2::Line { .. });
        // A profile cut along a ruling follows it as closely as the cut does.
        if straight && turn.abs() * ends[0][2] < 1e-7 {
            return Ok(Wrapped {
                points: ends_at,
                shape: Shape::Line,
            });
        }
        if straight && unrolled.cylinder() && (ends[1][1] - ends[0][1]).abs() < 1e-9 {
            let [angle, height, radius] = ends[0];
            let axis = unrolled.axis * turn.signum();
            return Ok(Wrapped {
                points: ends_at,
                shape: Shape::Arc(Curve::Arc {
                    center: (unrolled.origin + unrolled.axis * height).into(),
                    axis: axis.into(),
                    reference: (unrolled.out * angle.cos() + unrolled.round * angle.sin()).into(),
                    radius,
                    start: 0.0,
                    end: turn.abs(),
                }),
            });
        }
        let (curve, _) = spline(spans, |t| {
            unrolled.point(self.polar(unrolled, segment_point(segment, t), lift))
        });
        Ok(Wrapped {
            points: ends_at,
            shape: Shape::Fitted(curve),
        })
    }

    /// The piece of the wall at `lift` that `sides` bound.
    fn cap(
        &self,
        unrolled: &Unrolled,
        region: &Region2,
        sides: &[Wrapped],
        lift: f64,
    ) -> Result<Body, String> {
        let mut angles = [f64::INFINITY, f64::NEG_INFINITY];
        let mut heights = angles;
        for segment in &region.outer.segs {
            for i in 0..=16 {
                let p = segment_point(segment, f64::from(i) / 16.0);
                let [angle, height, radius] = self.polar(unrolled, p, lift);
                if radius <= 0.0 {
                    return Err(TOO_DEEP.into());
                }
                angles = [angles[0].min(angle), angles[1].max(angle)];
                heights = [heights[0].min(height), heights[1].max(height)];
            }
        }
        let turn = angles[1] - angles[0];
        if turn > MOST_TURN {
            return Err(TOO_LONG.into());
        }
        // A patch a little larger than the profile, its own seam away from it.
        let aside = (0.1 + 0.1 * turn).min((TAU - turn) / 4.0);
        let rise = 0.1 * (heights[1] - heights[0]) + 0.1;
        let slope = unrolled.sin / unrolled.cos;
        let radius_at = |height: f64| {
            unrolled.radius + slope * (height - unrolled.height) + lift * self.open / unrolled.cos
        };
        let mut span = [heights[0] - rise, heights[1] + rise];
        // Stop short of a cone's apex.
        for (end, near) in span.iter_mut().zip(heights) {
            let floor = 0.5 * radius_at(near);
            if radius_at(*end) < floor {
                *end = near + (floor - radius_at(near)) / slope;
            }
        }
        let corner = |height| unrolled.point([angles[0] - aside, height, radius_at(height)]);
        let patch = revolve(
            &[Curve::Line {
                start: corner(span[0]).into(),
                end: corner(span[1]).into(),
            }],
            unrolled.origin.into(),
            unrolled.axis.into(),
            turn + 2.0 * aside,
            false,
        )
        .map_err(at("Build the wall under the profile"))?;
        let (_, order) = patch
            .to_record()
            .map_err(at("Read the wall under the profile"))?;
        let curves = sides
            .iter()
            .map(Wrapped::curve)
            .collect::<Result<Vec<_>, _>>()?;
        let (cut, pieces) = split_face_by_curves(&patch, &order, 0, &curves, FIT)
            .map_err(at("Cut the profile out of the wall"))?;
        let (inside, outside): (Vec<&Region>, Vec<&Region>) = pieces.iter().partition(|piece| {
            let (p, _) = self.sketch(piece.inside.into());
            matches!(region_place(region, p), Ok(RegionPlace::Inside))
        });
        if inside.len() != 1 {
            return Err("The profile does not cut one piece out of the wall.".into());
        }
        let (_, order) = cut
            .to_record()
            .map_err(at("Read the wall under the profile"))?;
        let outside: Vec<usize> = outside.iter().map(|piece| piece.face).collect();
        remove_faces(&cut, &order, &outside).map_err(at("Cut the profile out of the wall"))
    }
}

pub(crate) const TOO_LONG: &str = "The profile is too long to wrap round the face.";
const TOO_DEEP: &str = "The emboss reaches the axis of the face: use a smaller depth.";

/// A profile segment laid on a wall, between its ends.
struct Wrapped {
    points: [[f64; 3]; 2],
    shape: Shape,
}

enum Shape {
    Line,
    Arc(Curve),
    Fitted(RecordCurve),
}

impl Wrapped {
    fn curve(&self) -> Result<Curve, String> {
        match &self.shape {
            Shape::Line => Ok(line(self.points)),
            Shape::Arc(arc) => Ok(arc.clone()),
            Shape::Fitted(curve) => Curve::from_record(curve, [0.0, 1.0])
                .map_err(at("Read a wrapped curve"))?
                .pop()
                .ok_or_else(|| "A wrapped curve is empty.".into()),
        }
    }
}

fn line([start, end]: [[f64; 3]; 2]) -> Curve {
    Curve::Line { start, end }
}

/// The side wall between the same segment laid at two lifts.
fn wall_between(a: &Wrapped, b: &Wrapped) -> Result<Body, String> {
    if let (Shape::Fitted(a), Shape::Fitted(b)) = (&a.shape, &b.shape) {
        let record = ruled(a, b, false).map_err(at("Build a side of the emboss"))?;
        return Body::from_record(&record, false)
            .map(|(body, _)| body)
            .map_err(at("Build a side of the emboss"));
    }
    planar_faces(&[
        a.curve()?,
        line([a.points[1], b.points[1]]),
        b.curve()?,
        line([b.points[0], a.points[0]]),
    ])
    .map_err(at("Build a flat side of the emboss"))
}

/// The cubic spline through `on` at `count` even steps of its parameter from 0 to 1, leaving
/// its ends as `on` does. The steps are the parameter's, not the length's, so that the same
/// segment laid at two lifts gives two curves whose points at one parameter lie on one normal.
/// With it, how far it is from `on` in the middle of its steps, where it is furthest.
pub(crate) fn spline(count: usize, on: impl Fn(f64) -> Vec3) -> (RecordCurve, f64) {
    let step = 1.0 / count as f64;
    let points: Vec<Vec3> = (0..=count).map(|i| on(i as f64 * step)).collect();
    let mut rates = vec![Vec3::ZERO; count + 1];
    for (at, next, end, probe) in [(0, 1, 0.0, 1e-4), (count, count - 1, 1.0, -1e-4)] {
        let rate = (on(end) * -3.0 + on(end + probe) * 4.0 - on(end + 2.0 * probe)) / (2.0 * probe);
        let chord = (points[next] - points[at]) * (probe.signum() / step);
        // A curve that starts at rest leaves along its first chord.
        rates[at] = if dot(rate, rate) > 1e-6 * dot(chord, chord) {
            rate
        } else {
            chord
        };
    }
    // The rates inside, for which the second derivative runs on through each point.
    let mut above = vec![0.0; count + 1];
    for i in 1..count {
        let pivot = 4.0 - above[i - 1];
        let slope = (points[i + 1] - points[i - 1]) * (3.0 / step);
        let last = if i + 1 == count {
            rates[count]
        } else {
            Vec3::ZERO
        };
        rates[i] = (slope - rates[i - 1] - last) / pivot;
        above[i] = 1.0 / pivot;
    }
    for i in (1..count.saturating_sub(1)).rev() {
        rates[i] = rates[i] - rates[i + 1] * above[i];
    }
    let off = (0..count)
        .map(|i| {
            let middle =
                (points[i] + points[i + 1]) * 0.5 + (rates[i] - rates[i + 1]) * (step / 8.0);
            let miss = middle - on((i as f64 + 0.5) * step);
            dot(miss, miss).sqrt()
        })
        .fold(0.0, f64::max);
    let mut poles = vec![points[0], points[0] + rates[0] * (step / 3.0)];
    for i in 1..count {
        let bend = (points[i + 1] - points[i]) * (6.0 / step) - rates[i] * 4.0 - rates[i + 1] * 2.0;
        poles.push(points[i] - bend * (step / 6.0));
    }
    poles.push(points[count] - rates[count] * (step / 3.0));
    poles.push(points[count]);
    let knots = [0.0; 4]
        .into_iter()
        .chain((1..count).map(|i| i as f64 * step))
        .chain([1.0; 4])
        .collect();
    let curve = RecordCurve::Spline {
        knots,
        points: poles.into_iter().map(Into::into).collect(),
    };
    (curve, off)
}

/// The segments of a loop, none of which closes on itself.
fn open_segments(ring: &Loop2) -> Vec<Seg2> {
    ring.segs
        .iter()
        .flat_map(|segment| match *segment {
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } if sweep.abs() > PI + 1e-9 => {
                let half = sweep / 2.0;
                [start, start + half]
                    .map(|start| Seg2::Arc {
                        center,
                        radius,
                        start,
                        sweep: half,
                    })
                    .to_vec()
            }
            other => vec![other],
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_spline_follows_its_curve() {
        let on = |t: f64| {
            let (sin, cos) = (2.0 * t).sin_cos();
            Vec3::new(5.0 * cos, 5.0 * sin, t * t * 3.0)
        };
        let (curve, off) = spline(25, on);
        assert!(off < 1e-6, "{off}");
        let curve = solidcore_convert::curve(&curve).unwrap();
        let curve = solidcore::eval::CurveEval::new(&curve).unwrap();
        for i in 0..=1000 {
            let t = f64::from(i) / 1000.0;
            let off = solidcore_convert::record_vec3(curve.point(t).unwrap()) - on(t);
            assert!(dot(off, off).sqrt() < 1e-6, "{off:?} at {t}");
        }
    }
}
