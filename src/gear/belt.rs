//! Timing belts: a closed toothed belt around two pulleys whose axes are parallel.
//!
//! The belt's pitch line, `teeth * pitch` long, runs on the pitch circles of both pulleys and
//! straight between them, which sets the distance between their axes. The belt's inner face
//! lies [`Groove::pitch_line`] inside the pitch line, on the pulleys' outside circles, and its
//! teeth keep their shape whether they stand on a pulley or on a straight run.
//!
//! The belt's frame has its origin on the first pulley's axis; the second pulley's axis is
//! [`Belt::direction`] from there. Tooth 0 is the one nearest to the far side of the first
//! pulley, and the teeth count on counter-clockwise.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use solidcore_ops::Body;
use solidcore_ops::sweep::{Curve, DraftCorner, extrude};
use solidcore_record::{Plane, Seg2, Vec2};

use super::build::{GearKind, GearSpec};
use super::pulley::{Groove, Rim, across, along, angle_of, check, placed, side, sub};

/// A belt's sizes beyond its tooth count and width, mm.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Belt {
    /// The belt's tooth, told as the groove it would fill in a straight rack: `tip_radius`
    /// rounds its root and `root_radius` its tip.
    pub tooth: Groove,
    /// From the teeth's tips to the belt's back.
    pub thickness: f64,
    /// How far the inner face between the teeth stands into the pulleys, 0 for a belt that
    /// runs on them (see [`Belt::loosened`]).
    pub swell: f64,
    /// The teeth of the first pulley and of the second.
    pub pulleys: [u32; 2],
    /// Where the second pulley is from the first, radians from the x axis.
    pub direction: f64,
}

/// One of the four runs of the pitch line, counter-clockwise.
#[derive(Clone, Copy, Debug)]
enum Run {
    /// Around a pulley, from the angle `start`.
    Arc {
        center: [f64; 2],
        radius: f64,
        start: f64,
        length: f64,
    },
    /// A straight run from `from`, its outside in the direction `normal` (radians).
    Line {
        from: [f64; 2],
        normal: f64,
        length: f64,
    },
}

impl Belt {
    /// The belt with `play` about its teeth: each is narrower by it, half on each side, and
    /// lower by that half, and the band between them stays. A negative play makes the whole
    /// belt larger instead, by half of it all around its outline: cut out of a body, that
    /// leaves a slot the belt fits in.
    pub fn loosened(self, play: f64) -> Result<Self, String> {
        if !play.is_finite() {
            return Err("The backlash must be a number.".into());
        }
        let gap = play / 2.0;
        let swell = (-gap).max(0.0);
        let tooth = self.tooth.loosened(-play);
        // On the straight runs and around both pulleys.
        let flat = Rim::line([1.0, 0.0], 0.0);
        let around = self.radii().map(|radius| {
            let outside = radius - tooth.pitch_line;
            Rim::circle([-outside, 0.0], outside - swell)
        });
        let fits = |rim: &Rim| side(&tooth, &flat, rim).is_ok();
        if play > 0.0 && (check(&tooth, 0.0).is_err() || !fits(&flat) || !around.iter().all(fits)) {
            return Err("The backlash leaves no teeth on the belt: use less.".into());
        }
        Ok(Self {
            tooth,
            // The tips move by the gap, and so does the back of a larger belt.
            thickness: self.thickness - gap + swell,
            swell,
            ..self
        })
    }

    /// How far the inner face between the teeth is outside the pitch line: less than 0.
    fn inner(&self) -> f64 {
        -self.tooth.pitch_line - self.swell
    }
}

fn unit(angle: f64) -> [f64; 2] {
    [angle.cos(), angle.sin()]
}

impl Run {
    fn length(&self) -> f64 {
        match *self {
            Self::Arc { length, .. } | Self::Line { length, .. } => length,
        }
    }

    /// The point `s` along the run, and the direction to the belt's outside there, radians.
    fn at(&self, s: f64) -> ([f64; 2], f64) {
        match *self {
            Self::Arc {
                center,
                radius,
                start,
                ..
            } => {
                let angle = start + s / radius;
                (along(center, unit(angle), radius), angle)
            }
            Self::Line { from, normal, .. } => (along(from, unit(normal + FRAC_PI_2), s), normal),
        }
    }

    /// How far along the run `p` is, near `s`.
    fn along(&self, p: [f64; 2], s: f64) -> f64 {
        match *self {
            Self::Arc {
                center,
                radius,
                start,
                ..
            } => {
                let turn = angle_of(sub(p, center)) - start - s / radius;
                s + (turn - TAU * (turn / TAU).round()) * radius
            }
            Self::Line { from, normal, .. } => {
                let (d, t) = (sub(p, from), unit(normal + FRAC_PI_2));
                d[0] * t[0] + d[1] * t[1]
            }
        }
    }

    /// The curve `out` mm outside the run, between two places along it.
    fn curve(&self, out: f64, from: f64, to: f64) -> Seg2 {
        match *self {
            Self::Arc {
                center,
                radius,
                start,
                ..
            } => Seg2::Arc {
                center: Vec2::new(center[0], center[1]),
                radius: radius + out,
                start: start + from / radius,
                sweep: (to - from) / radius,
            },
            Self::Line { normal, .. } => {
                let point = |s| {
                    let p = along(self.at(s).0, unit(normal), out);
                    Vec2::new(p[0], p[1])
                };
                Seg2::Line {
                    a: point(from),
                    b: point(to),
                }
            }
        }
    }

    /// The curve `out` mm outside the run as a rim, seen from `origin` with the x axis turned
    /// to `angle`.
    fn rim(&self, out: f64, origin: [f64; 2], angle: f64) -> Rim {
        let local = |d: [f64; 2]| {
            let (s, c) = angle.sin_cos();
            [d[0] * c + d[1] * s, d[1] * c - d[0] * s]
        };
        match *self {
            Self::Arc { center, radius, .. } => {
                Rim::circle(local(sub(center, origin)), radius + out)
            }
            Self::Line { from, normal, .. } => {
                let (d, n) = (local(sub(from, origin)), unit(normal - angle));
                Rim::line(n, d[0] * n[0] + d[1] * n[1] + out)
            }
        }
    }
}

/// The names of the belt's back along the four runs.
const BACK: [&str; 4] = ["back:second", "back:run:ccw", "back:first", "back:run:cw"];

struct Path {
    runs: [Run; 4],
    /// Where tooth 0 is along the pitch line, from the start of the first run.
    first: f64,
    pitch: f64,
    teeth: u32,
}

/// How long a belt around pulleys of pitch radii `r` at `distance` is.
fn length(r: [f64; 2], distance: f64) -> f64 {
    let step = r[1] - r[0];
    2.0 * (distance * distance - step * step).sqrt()
        + PI * (r[0] + r[1])
        + 2.0 * step * (step / distance).asin()
}

impl Belt {
    fn radii(&self) -> [f64; 2] {
        self.pulleys
            .map(|teeth| f64::from(teeth) * self.tooth.pitch / TAU)
    }

    /// The distance between the pulleys' axes for a belt of `teeth` teeth.
    pub fn distance(&self, teeth: u32) -> Result<f64, String> {
        let (r, pitch) = (self.radii(), self.tooth.pitch);
        let total = f64::from(teeth) * pitch;
        // Any closer, and the pulleys would touch.
        let least = length(r, r[0] + r[1]);
        if total < least {
            return Err(format!(
                "The belt is too short for its pulleys: it needs at least {} teeth.",
                (least / pitch).ceil()
            ));
        }
        let (mut low, mut high) = (r[0] + r[1], total / 2.0);
        for _ in 0..100 {
            let middle = (low + high) / 2.0;
            if length(r, middle) < total {
                low = middle;
            } else {
                high = middle;
            }
        }
        Ok((low + high) / 2.0)
    }

    /// The way of the pitch line, with a tooth at the angle `phase` about the first pulley.
    fn path(&self, teeth: u32, phase: f64) -> Result<Path, String> {
        let [r1, r2] = self.radii();
        let distance = self.distance(teeth)?;
        // The direction square to the run that goes back from the second pulley to the first.
        let lean = FRAC_PI_2 + ((r2 - r1) / distance).asin();
        let second = along([0.0, 0.0], unit(self.direction), distance);
        let straight = (distance * distance - (r2 - r1) * (r2 - r1)).sqrt();
        let arc = |center, radius, start: f64, sweep: f64| Run::Arc {
            center,
            radius,
            start: self.direction + start,
            length: radius * sweep,
        };
        let line = |center, radius, normal: f64| Run::Line {
            from: along(center, unit(self.direction + normal), radius),
            normal: self.direction + normal,
            length: straight,
        };
        let runs = [
            arc(second, r2, -lean, 2.0 * lean),
            line(second, r2, lean),
            arc([0.0, 0.0], r1, lean, TAU - 2.0 * lean),
            line([0.0, 0.0], r1, -lean),
        ];
        let step = self.tooth.pitch / r1;
        let off = phase - self.direction - PI;
        let far = PI - lean + off - step * (off / step).round();
        Ok(Path {
            runs,
            first: runs[0].length() + runs[1].length() + far * r1,
            pitch: self.tooth.pitch,
            teeth,
        })
    }

    /// The distance between the axes, and an angle about the second pulley's axis at which the
    /// belt has a tooth, for a tooth at `phase` about the first's.
    pub fn second(&self, teeth: u32, phase: f64) -> Result<(f64, f64), String> {
        let path = self.path(teeth, phase)?;
        // The first tooth that has come round to the second pulley.
        let s = path.first.rem_euclid(path.pitch);
        Ok((self.distance(teeth)?, path.runs[0].at(s).1))
    }
}

/// A place on the pitch line: a run, and how far along it.
type Place = (usize, f64);

/// The pieces of the belt's inner face that belong to one tooth, with their names.
struct Tooth {
    curves: Vec<(Seg2, String)>,
    /// Where the tooth's rounded roots run into the inner face.
    ends: [Place; 2],
}

impl Path {
    fn tooth(&self, belt: &Belt, k: u32) -> Result<Tooth, String> {
        let total: f64 = self.runs.iter().map(Run::length).sum();
        let mut s = (self.first + f64::from(k) * self.pitch).rem_euclid(total);
        let mut index = 0;
        while index < 3 && s > self.runs[index].length() {
            s -= self.runs[index].length();
            index += 1;
        }
        let (point, angle) = self.runs[index].at(s);
        let origin = along(point, unit(angle), -belt.tooth.pitch_line);
        // The tooth is that of a straight belt; its root runs into the inner face where that
        // is, which may be past the end of this run.
        let form = Rim::line([1.0, 0.0], 0.0);
        let half = |sign: f64| {
            let on = |index: usize, near: f64| {
                let run = &self.runs[index];
                let rim = run.rim(belt.inner(), origin, angle);
                let rim = if sign < 0.0 { rim.mirrored() } else { rim };
                let half = side(&belt.tooth, &form, &rim)?;
                let [x, y] = half.ends[2];
                let (n, t) = (unit(angle), unit(angle + FRAC_PI_2));
                let edge = along(along(origin, n, x), t, sign * y);
                let place = run.along(edge, near);
                Ok::<_, String>((half, (index, place)))
            };
            let here = on(index, s)?;
            let place = here.1.1;
            if place > self.runs[index].length() {
                return on((index + 1) % 4, 0.0);
            }
            if place < 0.0 {
                let before = (index + 3) % 4;
                return on(before, self.runs[before].length());
            }
            Ok(here)
        };
        let (low, from) = half(-1.0)?;
        let (high, to) = half(1.0)?;
        let parts = |half: &super::pulley::Side| [half.corner, Some(half.side), half.tip];
        let curves = across(parts(&low), parts(&high), low.flat, -belt.tooth.depth);
        // The names from the root up, over the tip and down again.
        let count = curves.len();
        let present = parts(&low).iter().flatten().count();
        let round = low.flat <= 1e-9 && low.corner.is_some();
        let names: Vec<&str> = ["round", "flank", "fillet"]
            .into_iter()
            .zip(parts(&low))
            .filter_map(|(name, part)| part.map(|_| name))
            .skip(usize::from(round))
            .collect();
        let sides = present - usize::from(round);
        let curves = curves
            .iter()
            .enumerate()
            .map(|(i, seg)| {
                let name = if i < sides {
                    format!("tooth{k}:{}:cw", names[sides - 1 - i])
                } else if i >= count - sides {
                    format!("tooth{k}:{}:ccw", names[i + sides - count])
                } else {
                    format!("tooth{k}:tip")
                };
                (placed(seg, angle, origin), name)
            })
            .collect();
        Ok(Tooth {
            curves,
            ends: [from, to],
        })
    }

    /// The inner face from the end of tooth `k` to the start of the next.
    fn space(
        &self,
        belt: &Belt,
        k: u32,
        from: Place,
        to: Place,
    ) -> Result<Vec<(Seg2, String)>, String> {
        let joined = || "The belt's teeth run into each other on these pulleys.".to_string();
        let mut curves = Vec::new();
        let (mut index, mut s) = from;
        let mut left = self.pitch;
        loop {
            let last = index == to.0 && to.1 >= s;
            let end = if last {
                to.1
            } else {
                self.runs[index].length()
            };
            left -= end - s;
            if left <= 0.0 {
                return Err(joined());
            }
            // A run may end right where a tooth does.
            if end - s > 1e-7 {
                let more = if curves.is_empty() { "" } else { ":next" };
                let curve = self.runs[index].curve(belt.inner(), s, end);
                curves.push((curve, format!("space{k}:root{more}")));
            }
            if last {
                return if curves.is_empty() {
                    Err(joined())
                } else {
                    Ok(curves)
                };
            }
            (index, s) = ((index + 1) % 4, 0.0);
        }
    }

    /// The belt's back, with its names.
    fn back(&self, belt: &Belt) -> Vec<(Seg2, String)> {
        let out = belt.thickness - belt.tooth.depth - belt.tooth.pitch_line;
        self.runs
            .iter()
            .zip(BACK)
            .map(|(run, name)| (run.curve(out, 0.0, run.length()), name.to_string()))
            .collect()
    }
}

fn check_belt(belt: &Belt) -> Result<(), String> {
    check(&belt.tooth, 0.0)?;
    let out = belt.thickness - belt.tooth.depth - belt.tooth.pitch_line;
    if !out.is_finite() || out <= 0.0 {
        return Err("The belt's profile is not valid.".into());
    }
    if !belt.direction.is_finite() {
        return Err("The mesh position must be a number.".into());
    }
    for (radius, name) in belt.radii().into_iter().zip(["first", "second"]) {
        if radius - belt.tooth.pitch_line - belt.tooth.depth <= 0.0 {
            return Err(format!("The {name} pulley of the belt needs more teeth."));
        }
    }
    Ok(())
}

/// The belt's outline: its back, then its inner face with the teeth, both counter-clockwise.
fn outline(belt: &Belt, teeth: u32, phase: f64) -> Result<[Vec<Seg2>; 2], String> {
    check_belt(belt)?;
    let path = belt.path(teeth, phase)?;
    let teeth = (0..path.teeth)
        .map(|k| path.tooth(belt, k))
        .collect::<Result<Vec<_>, _>>()?;
    let mut inner = Vec::new();
    for (k, tooth) in teeth.iter().enumerate() {
        let next = &teeth[(k + 1) % teeth.len()];
        inner.extend(tooth.curves.iter().map(|(seg, _)| *seg));
        let space = path.space(belt, k as u32, tooth.ends[1], next.ends[0])?;
        inner.extend(space.into_iter().map(|(seg, _)| seg));
    }
    let back = path.back(belt).into_iter().map(|(seg, _)| seg).collect();
    Ok([back, inner])
}

/// The belt's solid ([`GearKind::Belt`]).
pub(super) fn body(spec: &GearSpec) -> Result<Body, String> {
    let GearKind::Belt(belt) = spec.kind else {
        return Err("Not a belt.".into());
    };
    let curves = outline(&belt, spec.form.teeth, spec.phase)?
        .iter()
        .flatten()
        .map(|seg| Curve::from_seg2(seg, &Plane::XY))
        .collect::<Option<Vec<_>>>()
        .ok_or("Invalid belt outline.")?;
    extrude(
        &curves,
        [0.0, 0.0, 1.0],
        spec.width,
        0.0,
        DraftCorner::Curvature,
        true,
    )
    .map_err(|error| format!("Extrude belt: {error}"))
}

fn ends(seg: &Seg2) -> [[f64; 2]; 2] {
    match *seg {
        Seg2::Line { a, b } => [[a.x, a.y], [b.x, b.y]],
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => [start, start + sweep].map(|a| along([center.x, center.y], unit(a), radius)),
        _ => unreachable!("a belt has lines and arcs only"),
    }
}

/// The name of a side face of the belt (see [`super::faces`]): `tooth{k}:tip`, and on each side
/// `tooth{k}:round`, `:flank` and `:fillet`; `space{k}:root`, the inner face after tooth `k`, and
/// `space{k}:root:next` where that goes on from a pulley to a straight run or back; and `back:first`,
/// `back:second`, `back:run:ccw` and `back:run:cw`.
pub(super) fn face_role(
    spec: &GearSpec,
    belt: &Belt,
    vertices: &[[f64; 3]],
    tol: f64,
) -> Option<String> {
    // A side face stands on one curve of the outline: its corners are above that curve's ends.
    let near = |a: [f64; 2], b: [f64; 2]| (a[0] - b[0]).hypot(a[1] - b[1]) <= tol;
    let first = [vertices[0][0], vertices[0][1]];
    let other = vertices
        .iter()
        .map(|p| [p[0], p[1]])
        .find(|&p| !near(p, first))?;
    if vertices.iter().any(|p| {
        let p = [p[0], p[1]];
        !near(p, first) && !near(p, other)
    }) {
        return None;
    }
    let path = belt.path(spec.form.teeth, spec.phase).ok()?;
    let find = |curves: Vec<(Seg2, String)>| {
        curves.into_iter().find_map(|(seg, name)| {
            let [a, b] = ends(&seg);
            ((near(a, first) && near(b, other)) || (near(b, first) && near(a, other)))
                .then_some(name)
        })
    };
    if let Some(name) = find(path.back(belt)) {
        return Some(name);
    }
    // The teeth nearest to the face along the pitch line.
    let middle = [(first[0] + other[0]) / 2.0, (first[1] + other[1]) / 2.0];
    let mut before = 0.0;
    let (_, at) = path
        .runs
        .iter()
        .map(|run| {
            let s = run
                .along(middle, run.length() / 2.0)
                .clamp(0.0, run.length());
            let (p, _) = run.at(s);
            let place = before + s;
            before += run.length();
            ((p[0] - middle[0]).hypot(p[1] - middle[1]), place)
        })
        .min_by(|a, b| a.0.total_cmp(&b.0))?;
    let nearest = ((at - path.first) / path.pitch).round() as i64;
    let tooth = |k: i64| k.rem_euclid(i64::from(path.teeth)) as u32;
    (nearest - 1..=nearest + 1).find_map(|k| {
        let this = path.tooth(belt, tooth(k)).ok()?;
        let next = path.tooth(belt, tooth(k + 1)).ok()?;
        let space = path
            .space(belt, tooth(k), this.ends[1], next.ends[0])
            .ok()?;
        find(this.curves).or_else(|| find(space))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gear::involute::ToothForm;
    use crate::gear::pulley::{Sides, WidthAt};
    use solidcore_ops::BooleanOp;
    use solidcore_ops::boolean::boolean;

    /// ISO 5296, XL: tooth and thickness.
    const XL: (Groove, f64) = (
        Groove {
            pitch: 5.08,
            pitch_line: 0.254,
            depth: 1.27,
            tip_radius: 0.38,
            sides: Sides::Straight {
                angle: 25.0,
                width: 2.57,
                width_at: WidthAt::Top,
                root_radius: 0.38,
            },
        },
        2.3,
    );
    /// JB/T 7512.1, 5M.
    const HTD5: (Groove, f64) = (
        Groove {
            pitch: 5.0,
            pitch_line: 0.572,
            depth: 2.06,
            tip_radius: 0.42,
            sides: Sides::Round {
                radius: 1.49,
                width: 3.05,
            },
        },
        3.8,
    );
    const GT2: (Groove, f64) = (
        Groove {
            pitch: 2.0,
            pitch_line: 0.254,
            depth: 0.76,
            tip_radius: 0.15,
            sides: Sides::Arcs {
                radius: 1.0,
                offset: 0.4,
            },
        },
        1.52,
    );

    fn belt((tooth, thickness): (Groove, f64), pulleys: [u32; 2], direction: f64) -> Belt {
        Belt {
            tooth,
            thickness,
            swell: 0.0,
            pulleys,
            direction,
        }
    }

    fn build(belt: Belt, teeth: u32, width: f64, phase: f64) -> Result<Body, String> {
        crate::model::enable_kernel_fixes();
        crate::gear::build::build(&GearSpec {
            kind: GearKind::Belt(belt),
            form: ToothForm::standard(belt.tooth.pitch / PI, teeth),
            width,
            phase,
            helix: 0.0,
            herringbone: false,
        })
    }

    /// The direction the curve runs at its start and at its end, radians.
    fn directions(seg: &Seg2) -> [f64; 2] {
        match *seg {
            Seg2::Line { a, b } => [(b.y - a.y).atan2(b.x - a.x); 2],
            Seg2::Arc { start, sweep, .. } => {
                [start, start + sweep].map(|a| a + FRAC_PI_2 * sweep.signum())
            }
            _ => unreachable!(),
        }
    }

    /// The area a closed outline holds.
    fn area(outline: &[Seg2]) -> f64 {
        outline
            .iter()
            .map(|seg| {
                let [a, b] = ends(seg);
                let chord = (a[0] * b[1] - b[0] * a[1]) / 2.0;
                match *seg {
                    Seg2::Arc { radius, sweep, .. } => {
                        chord + radius * radius * (sweep - sweep.sin()) / 2.0
                    }
                    _ => chord,
                }
            })
            .sum()
    }

    #[test]
    fn belt_length_sets_the_distance_between_the_pulleys() {
        // Around equal pulleys, half of what does not lie on them.
        let equal = belt(GT2, [20, 20], 0.0);
        assert!((equal.distance(100).unwrap() - 80.0).abs() < 1e-9);
        let short = equal.distance(30).unwrap_err();
        assert!(short.contains("at least 33 teeth"), "{short}");
        assert!(equal.distance(33).is_ok() && equal.distance(32).is_err());
        // Around others, the length measured along the belt.
        for pulleys in [[16, 60], [60, 16], [20, 21]] {
            let belt = belt(GT2, pulleys, 0.7);
            let path = belt.path(150, 0.3).unwrap();
            let total: f64 = path.runs.iter().map(Run::length).sum();
            assert!((total - 300.0).abs() < 1e-9, "{pulleys:?}: {total}");
            // Each run starts where the one before ends, in the same direction.
            for i in 0..4 {
                let (run, next) = (&path.runs[i], &path.runs[(i + 1) % 4]);
                let ((p, a), (q, b)) = (run.at(run.length()), next.at(0.0));
                assert!((p[0] - q[0]).hypot(p[1] - q[1]) < 1e-9, "{pulleys:?} {i}");
                assert!(((a - b) / TAU - ((a - b) / TAU).round()).abs() < 1e-9);
            }
        }
    }

    #[test]
    fn belt_outline_is_closed_and_smooth() {
        for profile in [XL, HTD5, GT2] {
            for pulleys in [[20, 20], [12, 45], [45, 12], [17, 18]] {
                for teeth in 70..100 {
                    for phase in [0.0, 0.05, 0.31] {
                        let belt = belt(profile, pulleys, 0.4);
                        let outline = outline(&belt, teeth, phase).unwrap();
                        for (part, curves) in outline.iter().enumerate() {
                            for (i, seg) in curves.iter().enumerate() {
                                let next = &curves[(i + 1) % curves.len()];
                                let (a, b) = (ends(seg)[1], ends(next)[0]);
                                let at = format!("{pulleys:?} {teeth} {phase} {part} {i}");
                                assert!((a[0] - b[0]).hypot(a[1] - b[1]) < 2e-7, "{at}: gap");
                                let turn = (directions(next)[0] - directions(seg)[1]) / TAU;
                                assert!((turn - turn.round()).abs() < 1e-6, "{at}: turn {turn}");
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn play_leaves_an_even_gap_on_both_sides_of_the_belts_teeth() {
        for profile in [XL, HTD5, GT2] {
            for play in [0.1, 0.2] {
                let tight = belt(profile, [20, 30], 0.4);
                let loose = tight.loosened(play).unwrap();
                // The back stays where it was, and the band as thick as it was.
                let band = |belt: &Belt| belt.thickness - belt.tooth.depth;
                assert!((band(&tight) - band(&loose)).abs() < 1e-12);
                let path = tight.path(90, 0.1).unwrap();
                for k in 0..90 {
                    let part = |belt: &Belt, name: &str| -> Vec<Vec<[f64; 2]>> {
                        let tooth = path.tooth(belt, k).unwrap();
                        let named = |part: &&(Seg2, String)| part.1.ends_with(name);
                        tooth
                            .curves
                            .iter()
                            .filter(named)
                            .map(|(seg, _)| samples(seg).collect())
                            .collect()
                    };
                    let outline: Vec<_> = part(&tight, "").concat();
                    for name in ["flank:cw", "flank:ccw", "tip"] {
                        for p in part(&loose, name).concat() {
                            let gap = outline
                                .windows(2)
                                .map(|w| {
                                    let (d, to) = (sub(w[1], w[0]), sub(p, w[0]));
                                    let length = (d[0] * d[0] + d[1] * d[1]).max(1e-30);
                                    let t = (to[0] * d[0] + to[1] * d[1]) / length;
                                    let off = sub(p, along(w[0], d, t.clamp(0.0, 1.0)));
                                    off[0].hypot(off[1])
                                })
                                .fold(f64::INFINITY, f64::min);
                            // Straight sides move square to the tooth's middle.
                            let ratio = gap / (play / 2.0);
                            assert!((0.88..1.05).contains(&ratio), "{play} {k} {name}: {ratio}");
                        }
                    }
                }
                let volume = |belt| build(belt, 90, 6.0, 0.1).unwrap().volume(1e-7).unwrap();
                assert!(volume(loose) < volume(tight));
            }
            let none = belt(profile, [20, 30], 0.4).loosened(3.5).unwrap_err();
            assert!(none.contains("leaves no teeth"), "{none}");
            assert!(belt(profile, [20, 30], 0.4).loosened(f64::NAN).is_err());
        }
    }

    #[test]
    fn negative_play_leaves_room_all_around_the_belt() {
        for (profile, plays) in [
            (XL, [-0.1, -0.4]),
            (HTD5, [-0.1, -0.4]),
            (GT2, [-0.1, -0.3]),
        ] {
            for play in plays {
                let tight = belt(profile, [20, 30], 0.4);
                let large = tight.loosened(play).unwrap();
                let points = |belt: &Belt| {
                    outline(belt, 90, 0.1)
                        .unwrap()
                        .map(|part| part.iter().flat_map(samples).collect::<Vec<_>>())
                };
                for (own, around) in points(&tight).iter().zip(points(&large)) {
                    for &p in own.iter().step_by(37) {
                        let gap = around
                            .windows(2)
                            .map(|w| {
                                let (d, to) = (sub(w[1], w[0]), sub(p, w[0]));
                                let length = (d[0] * d[0] + d[1] * d[1]).max(1e-30);
                                let t = (to[0] * d[0] + to[1] * d[1]) / length;
                                let off = sub(p, along(w[0], d, t.clamp(0.0, 1.0)));
                                off[0].hypot(off[1])
                            })
                            .fold(f64::INFINITY, f64::min);
                        let ratio = gap / (-play / 2.0);
                        assert!((0.88..1.25).contains(&ratio), "{profile:?} {play}: {ratio}");
                    }
                }
                let [tight, large] = [tight, large].map(|b| build(b, 90, 6.0, 0.1).unwrap());
                assert!(large.is_manifold_solid().unwrap());
                assert!(large.volume(1e-7).unwrap() > tight.volume(1e-7).unwrap());
            }
        }
    }

    #[test]
    fn belt_is_a_solid_of_its_outline() {
        for (profile, pulleys, teeth) in [
            (XL, [20, 20], 70),
            (HTD5, [16, 40], 90),
            (GT2, [20, 60], 120),
        ] {
            let belt = belt(profile, pulleys, 0.4);
            let body = build(belt, teeth, 6.0, 0.1).unwrap();
            assert!(body.is_manifold_solid().unwrap());
            let [back, inner] = outline(&belt, teeth, 0.1).unwrap();
            let expected = (area(&back) - area(&inner)) * 6.0;
            let volume = body.volume(1e-7).unwrap();
            assert!(
                (volume - expected).abs() < 1e-4 * expected,
                "{volume} vs {expected}"
            );
            // The band alone, and the teeth on it: each a little more than its height times
            // its width at half of that.
            let band = (profile.1 - profile.0.depth) * f64::from(teeth) * profile.0.pitch * 6.0;
            assert!(
                volume > 1.1 * band && volume < 2.0 * band,
                "{volume} {band}"
            );
            crate::model::mesh_body(&body).unwrap();
            let step = crate::model::write_step(&[("Belt", &body)], "Belt").unwrap();
            assert!(step.contains("MANIFOLD_SOLID_BREP"));
        }
        assert!(build(belt((GT2.0, 1.0), [20, 20], 0.0), 100, 6.0, 0.0).is_err());
        assert!(build(belt(GT2, [20, 2], 0.0), 100, 6.0, 0.0).is_err());
    }

    /// Points along a curve.
    fn samples(seg: &Seg2) -> impl Iterator<Item = [f64; 2]> {
        let seg = *seg;
        (0..=40).map(move |i| {
            let t = f64::from(i) / 40.0;
            match seg {
                Seg2::Line { a, b } => [a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t],
                Seg2::Arc {
                    center,
                    radius,
                    start,
                    sweep,
                } => along([center.x, center.y], unit(start + sweep * t), radius),
                _ => unreachable!(),
            }
        })
    }

    /// How far `p` is inside the material beside a groove, whose outline `groove` runs
    /// counter-clockwise about the pulley with the material on its left.
    fn depth_in(groove: &[[f64; 2]], p: [f64; 2]) -> f64 {
        let nearest = groove
            .windows(2)
            .map(|w| {
                let (d, to) = (sub(w[1], w[0]), sub(p, w[0]));
                let length = d[0].hypot(d[1]).max(1e-12);
                let t = ((to[0] * d[0] + to[1] * d[1]) / (length * length)).clamp(0.0, 1.0);
                let off = sub(p, along(w[0], d, t));
                let side = (d[0] * to[1] - d[1] * to[0]).signum();
                (off[0].hypot(off[1]), side)
            })
            .min_by(|a, b| a.0.total_cmp(&b.0))
            .unwrap();
        nearest.0 * nearest.1
    }

    #[test]
    fn belt_teeth_fit_their_grooves() {
        // The pulleys' grooves for the belts above: ISO 5294, JB/T 7512.2 and GT's own.
        let xl = Groove {
            depth: 1.65,
            tip_radius: 0.64,
            sides: Sides::Straight {
                angle: 25.0,
                width: 1.32,
                width_at: WidthAt::Bottom,
                root_radius: 0.41,
            },
            ..XL.0
        };
        let htd = Groove {
            depth: 2.16,
            tip_radius: 0.5,
            sides: Sides::Round {
                radius: 1.56,
                width: 3.25,
            },
            ..HTD5.0
        };
        for (profile, groove) in [(XL, xl), (HTD5, htd), (GT2, GT2.0)] {
            for pulleys in [[16, 36], [20, 20], [40, 12]] {
                let (teeth, phase) = (90, 0.13);
                let belt = belt(profile, pulleys, 0.4);
                let path = belt.path(teeth, phase).unwrap();
                let (distance, second) = belt.second(teeth, phase).unwrap();
                let axes = [
                    ([0.0; 2], pulleys[0], phase, 2),
                    (along([0.0; 2], unit(0.4), distance), pulleys[1], second, 0),
                ];
                for (axis, count, tooth_at, run) in axes {
                    let step = TAU / f64::from(count);
                    let outside = f64::from(count) * groove.pitch / TAU - groove.pitch_line;
                    let rim = Rim::circle([-outside, 0.0], outside);
                    let half = side(&groove, &rim, &rim).unwrap();
                    let up = [half.corner, Some(half.side), half.tip];
                    let mut cut: Vec<_> = across(up, up, half.flat, -groove.depth)
                        .iter()
                        .flat_map(samples)
                        .map(|p| [p[0] + outside, p[1]])
                        .collect();
                    // Curves share their ends, and a step of no length has no side.
                    cut.dedup_by(|a, b| sub(*a, *b).iter().all(|d| d.abs() < 1e-9));
                    let (mut on, mut near) = (0, 0.0_f64);
                    for k in 0..teeth {
                        let tooth = path.tooth(&belt, k).unwrap();
                        let points: Vec<_> = tooth
                            .curves
                            .iter()
                            .flat_map(|(seg, _)| samples(seg))
                            .map(|p| sub(p, axis))
                            .filter(|p| p[0].hypot(p[1]) < outside - 1e-6)
                            .collect();
                        let deep = points
                            .iter()
                            .map(|&p| {
                                let r = p[0].hypot(p[1]);
                                let a = angle_of(p) - tooth_at;
                                depth_in(
                                    &cut,
                                    along([0.0; 2], unit(a - step * (a / step).round()), r),
                                )
                            })
                            .fold(f64::NEG_INFINITY, f64::max);
                        if tooth.ends.iter().all(|end| end.0 == run) {
                            on += 1;
                            assert!(deep < 2e-3, "{groove:?} {pulleys:?} {k}: {deep}");
                        } else {
                            near = near.max(deep);
                        }
                    }
                    assert!(on >= count / 3, "{on} of {count}");
                    // A tooth that is not on the pulley yet touches it a little: a real belt gives.
                    assert!(near < 0.06 * groove.pitch, "{near}");
                }
            }
        }
    }

    const GEAR: &str = r#""type":"gear","module":1,"pressureAngle":20,"shift":0,"addendum":1,
        "clearance":0.25,"rootRadius":0.38,"backlash":0.1,"operation":"new""#;
    const GROOVE: &str = r#"{"pitch":5,"pitchLine":0.572,"depth":2.16,"tipRadius":0.5,
        "sides":{"type":"round","radius":1.56,"width":3.25}}"#;
    const TOOTH: &str = r#"{"pitch":5,"pitchLine":0.572,"depth":2.06,"tipRadius":0.42,
        "sides":{"type":"round","radius":1.49,"width":3.05}}"#;

    fn step(id: u32, extra: &str) -> String {
        format!(
            r#"{{"kind":"primitive","id":{id},"plane":{{"axis":"XY","offset":0}},"point":[0,0,0],
              "shape":{{{GEAR},{extra}}},"operation":"new"}}"#
        )
    }

    /// Two pulleys with a flange each and a belt between them.
    fn drive(teeth: [u32; 2], length: u32, position: f64) -> Vec<String> {
        let pulley = |teeth: u32, width: u32, end: &str| {
            format!(
                r#""gearType":"pulley","teeth":{teeth},"width":{width},"groove":{GROOVE},
                "phase":7,"flanges":"{end}","flangeHeight":1.5,"flangeThickness":1"#
            )
        };
        vec![
            step(1, &pulley(teeth[0], 10, "start")),
            step(
                2,
                &format!(
                    r#""gearType":"belt","teeth":{length},"width":9,"mateTeeth":{},
                    "beltTooth":{TOOTH},"beltThickness":3.8,"mate":{{"gear":1,"position":{position}}}"#,
                    teeth[1]
                ),
            ),
            step(
                3,
                &format!(
                    r#"{},"mate":{{"gear":2,"position":0}}"#,
                    pulley(20, 12, "both")
                ),
            ),
        ]
    }

    fn part(steps: &[String]) -> Result<crate::Part, String> {
        crate::model::enable_kernel_fixes();
        crate::Part::build(serde_json::from_str(&format!("[{}]", steps.join(","))).unwrap())
    }

    #[test]
    fn belt_runs_on_both_pulleys_without_cutting_into_them() {
        for (teeth, length, position) in [([20, 20], 60, 0.0), ([16, 36], 71, 130.0)] {
            let part = part(&drive(teeth, length, position)).unwrap();
            let make =
                |gear: &crate::primitive::PlacedGear| crate::primitive::build_gear(gear).unwrap().0;
            let volume = |body: &Body| body.volume(1e-7).unwrap();
            let belt = belt(HTD5, teeth, f64::to_radians(position));
            let distance = belt.distance(length).unwrap();
            // The second pulley has the teeth the belt was made for.
            let gear = part.gears[&3];
            assert_eq!(gear.spec.form.teeth, teeth[1]);
            let at = gear.frame.origin;
            assert!((at.x.hypot(at.y) - distance).abs() < 1e-9);
            assert!((at.y.atan2(at.x) - belt.direction).abs() < 1e-9);
            // Both toothed rims have the belt in their middle: 1 to 11 and -0 to 12, less the
            // second pulley's flange.
            assert!((part.gears[&2].frame.origin.z - 1.5).abs() < 1e-9);
            assert!((at.z + 1.0).abs() < 1e-9);
            for id in [1, 3] {
                let common = boolean(
                    make(&part.gears[&2]),
                    make(&part.gears[&id]),
                    BooleanOp::Intersect,
                );
                let shared = common.unwrap().map_or(0.0, |body| volume(&body));
                // Only a tooth that is just coming onto a small pulley touches it a little: 1 mm³ is
                // about 0.3% of the teeth in mesh.
                assert!(shared < 1.0, "{teeth:?} {id}: {shared}");
                // Turned by half a tooth it would.
                let mut turned = part.gears[&id];
                turned.spec.phase += PI / f64::from(turned.spec.form.teeth);
                let common = boolean(make(&part.gears[&2]), make(&turned), BooleanOp::Intersect);
                assert!(volume(&common.unwrap().unwrap()) > 10.0);
            }
        }
    }

    #[test]
    fn belt_faces_are_named() {
        let part = part(&drive([16, 36], 71, 0.0)[..2]).unwrap();
        let body = part.body(2).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let roles: std::collections::HashSet<String> = body
            .edge_keys(&record)
            .into_iter()
            .flatten()
            .filter_map(|key| match key {
                crate::timeline::EdgeKey::Faces { faces } => Some(faces),
                _ => None,
            })
            .flat_map(|faces| faces.map(|face| face.role))
            .collect();
        for role in [
            "start",
            "end",
            "tooth0:tip",
            "tooth70:flank:cw",
            "space5:root",
        ]
        .into_iter()
        .chain(BACK)
        {
            assert!(roles.contains(role), "{role} missing from {roles:?}");
        }
        let count = |part: &str| roles.iter().filter(|role| role.contains(part)).count();
        assert_eq!(
            [":tip", ":flank", ":fillet"].map(count),
            [71, 142, 142],
            "{roles:?}"
        );
        assert!((71..=75).contains(&count(":root")));
    }

    #[test]
    fn belt_goes_on_pulleys_only() {
        let failure = |steps: &[String]| part(steps).err().unwrap_or_default();
        let drive = drive([20, 20], 60, 0.0);
        let [pulley, belt, second] = &drive[..] else {
            unreachable!()
        };
        let edit = |step: &String, from: &str, to: &str| {
            assert!(step.contains(from), "{from}");
            step.replace(from, to)
        };
        let alone = edit(belt, r#","mate":{"gear":1,"position":0}"#, "");
        assert!(failure(&[alone]).contains("Choose the pulley"));
        let gear = edit(pulley, "\"pulley\"", "\"spur\"");
        assert!(failure(&[gear, belt.clone()]).contains("goes on a belt pulley"));
        let gear = edit(second, "\"pulley\"", "\"spur\"");
        assert!(failure(&[pulley.clone(), belt.clone(), gear]).contains("Only a belt pulley"));
        let wide = edit(belt, "\"width\":9", "\"width\":11");
        assert!(failure(&[pulley.clone(), wide]).contains("wider than its pulley"));
        let narrow = edit(second, "\"width\":12", "\"width\":8");
        assert!(
            failure(&[pulley.clone(), belt.clone(), narrow]).contains("narrower than its belt")
        );
        let other = edit(belt, "\"pitch\":5", "\"pitch\":8");
        assert!(failure(&[pulley.clone(), other]).contains("different pitches"));
        let short = edit(belt, "\"teeth\":60", "\"teeth\":20");
        assert!(failure(&[pulley.clone(), short]).contains("too short"));
    }
}
