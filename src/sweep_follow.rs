//! Perpendicular sweeps along paths the kernel's single curve sweep cannot take: paths with
//! corners, joints that are only nearly tangent, and bends tighter than the profile is wide.
//!
//! The path is cut into stretches the kernel sweeps reliably. One rigid motion carries the
//! section from each stretch to the next, so neighbouring pieces share their end section
//! exactly, and the pieces are united. Runs meet at a corner on the plane halving it. In a
//! bend tighter than the profile, the part of the section past the bend's axis is left out:
//! it would only run backwards through material the rest of the path already covers.

use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::prism::{EXTRUDE_TOLERANCE, planar_regions_boolean};
use solidcore_ops::stitch::{gather, merge_faces, stitch};
use solidcore_ops::sweep::{Affine, Curve, Ends, SweepFrame, sweep_placed, sweep_stations};
use solidcore_ops::{Body, BooleanOp, CheckLevel, make_box};
use solidcore_record::{Loop2, Plane, Region2, Vec2, Vec3, brep};

use crate::model::at;
use crate::timeline::{cross, dot, eval_sweep_curve, magnitude, rotation_mat, unit};

/// Joints turning less than this (radians) are solver noise on a tangent joint, not corners.
const CORNER: f64 = 1e-4;
/// Corners sharper than this turn the path back on itself and have no usable mitre.
const MAX_CORNER: f64 = 175.0 * std::f64::consts::PI / 180.0;
/// A bend whose radius is below the profile's reach over this ratio is swept as clipped arcs.
const TIGHT: f64 = 0.97;
/// How far the arcs replacing a tight stretch of a spline may stray from it, in millimetres.
const ARC_TOLERANCE: f64 = 1e-3;
/// Sections skinned along a curve the kernel's own sweep refuses.
const STATIONS: u32 = 48;
const FOLDS: &str =
    "The profile folds over itself on this path. Use a smaller profile or a gentler path.";

pub(crate) const IDENTITY: Affine = Affine {
    m: [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
    t: [0.0; 3],
};

fn turn(motion: &Affine, v: Vec3) -> Vec3 {
    let [x, y, z] = motion.m.map(Vec3::from);
    x * v.x + y * v.y + z * v.z
}

pub(crate) fn place(motion: &Affine, p: Vec3) -> Vec3 {
    turn(motion, p) + Vec3::from(motion.t)
}

/// `second` after `first`.
fn then(first: &Affine, second: &Affine) -> Affine {
    Affine {
        m: first.m.map(|axis| turn(second, axis.into()).into()),
        t: place(second, first.t.into()).into(),
    }
}

pub(crate) fn rotation_about(point: Vec3, axis: Vec3, angle: f64) -> Affine {
    let m = rotation_mat(axis, angle).map(<[f64; 3]>::from);
    let turned = Affine { m, t: [0.0; 3] };
    Affine {
        t: (point - turn(&turned, point)).into(),
        ..turned
    }
}

fn placed_plane(plane: Plane, motion: &Affine) -> Plane {
    let scale = magnitude(motion.m[0].into());
    Plane {
        origin: place(motion, plane.origin),
        x: turn(motion, plane.x) / scale,
        y: turn(motion, plane.y) / scale,
    }
}

/// `curve` moved by a rotation, an even scale and a shift.
pub(crate) fn placed_curve(curve: &Curve, motion: &Affine) -> Curve {
    let scale = magnitude(motion.m[0].into());
    let point = |p: [f64; 3]| place(motion, p.into()).into();
    let direction = |v: [f64; 3]| (turn(motion, v.into()) / scale).into();
    match *curve {
        Curve::Line { start, end } => Curve::Line {
            start: point(start),
            end: point(end),
        },
        Curve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => Curve::Arc {
            center: point(center),
            axis: direction(axis),
            reference: direction(reference),
            radius: radius * scale,
            start,
            end,
        },
        Curve::Nurbs {
            degree,
            ref points,
            ref knots,
        } => Curve::Nurbs {
            degree,
            points: points
                .iter()
                .map(|&[x, y, z, w]| {
                    let [x, y, z]: [f64; 3] = point([x, y, z]);
                    [x, y, z, w]
                })
                .collect(),
            knots: knots.clone(),
        },
    }
}

fn loop_curves(lp: &Loop2, plane: Plane) -> Result<Vec<Curve>, String> {
    lp.segs
        .iter()
        .map(|seg| Curve::from_seg2(seg, &plane))
        .collect::<Option<_>>()
        .ok_or_else(|| "Unsupported curve segment in swept profile.".into())
}

fn angle_between(a: Vec3, b: Vec3) -> f64 {
    magnitude(cross(a, b)).atan2(dot(a, b))
}

/// The unit direction to the centre of curvature at `s`, and the curvature.
fn bend(curve: &Curve, s: f64) -> Option<(Vec3, f64)> {
    match curve {
        Curve::Line { .. } => None,
        Curve::Arc { center, radius, .. } => {
            let (point, _) = eval_sweep_curve(curve, s);
            Some((unit(Vec3::from(*center) - point)?, 1.0 / radius))
        }
        Curve::Nurbs { .. } => {
            const STEP: f64 = 1e-4;
            let (p0, t0) = eval_sweep_curve(curve, (s - STEP).max(0.0));
            let (p1, t1) = eval_sweep_curve(curve, (s + STEP).min(1.0));
            let length = magnitude(p1 - p0);
            let change = t1 - t0;
            let curvature = magnitude(change) / length;
            (length > 0.0 && curvature > 1e-9).then_some((unit(change)?, curvature))
        }
    }
}

fn scaling_about(point: Vec3, scale: f64) -> Affine {
    Affine {
        m: IDENTITY.m.map(|axis| axis.map(|v| v * scale)),
        t: (point * (1.0 - scale)).into(),
    }
}

/// A profile loop drawn in its plane, with points dense enough to tell how far it reaches.
struct Section<'a> {
    lp: &'a Loop2,
    plane: Plane,
    curves: Vec<Curve>,
    points: Vec<Vec3>,
}

impl<'a> Section<'a> {
    fn new(lp: &'a Loop2, plane: Plane) -> Result<Self, String> {
        let curves = loop_curves(lp, plane)?;
        let points = curves
            .iter()
            .flat_map(|curve| {
                let steps = if matches!(curve, Curve::Line { .. }) {
                    1
                } else {
                    64
                };
                (0..=steps).map(move |i| eval_sweep_curve(curve, f64::from(i) / f64::from(steps)).0)
            })
            .collect();
        Ok(Self {
            lp,
            plane,
            curves,
            points,
        })
    }

    fn curves(&self, motion: &Affine) -> Vec<Curve> {
        self.curves
            .iter()
            .map(|c| placed_curve(c, motion))
            .collect()
    }

    /// The farthest the moved section gets from `point`.
    fn reach(&self, motion: &Affine, point: Vec3) -> f64 {
        self.points
            .iter()
            .map(|&p| magnitude(place(motion, p) - point))
            .fold(0.0, f64::max)
    }

    /// The least and greatest distance of the moved section from `origin` along `direction`.
    fn span(&self, motion: &Affine, origin: Vec3, direction: Vec3) -> [f64; 2] {
        self.points
            .iter()
            .map(|&p| dot(place(motion, p) - origin, direction))
            .fold([f64::INFINITY, f64::NEG_INFINITY], |[lo, hi], d| {
                [lo.min(d), hi.max(d)]
            })
    }

    /// The moved section without its part past `limit` from `origin` along `direction`.
    fn clipped(
        &self,
        motion: &Affine,
        origin: Vec3,
        direction: Vec3,
        limit: f64,
    ) -> Result<Vec<Vec<Curve>>, String> {
        let plane = placed_plane(self.plane, motion);
        let normal = Vec2::new(dot(plane.x, direction), dot(plane.y, direction));
        let steep = normal.x.hypot(normal.y);
        if steep < 0.1 {
            return Err(FOLDS.into());
        }
        let normal = normal * (1.0 / steep);
        let along = Vec2::new(-normal.y, normal.x);
        let edge = normal * ((limit - dot(plane.origin - origin, direction)) / steep);
        let size = 4.0
            * self
                .points
                .iter()
                .map(|&p| magnitude(p - self.plane.origin))
                .fold(edge.x.hypot(edge.y), f64::max);
        let kept = Region2 {
            outer: Loop2::polygon(&[
                edge + along * size,
                edge + along * size - normal * (2.0 * size),
                edge - along * size - normal * (2.0 * size),
                edge - along * size,
            ]),
            holes: vec![],
        };
        let profile = Region2 {
            outer: self.lp.clone(),
            holes: vec![],
        };
        planar_regions_boolean(&[profile], &[kept], BooleanOp::Intersect, EXTRUDE_TOLERANCE)
            .map_err(at("Trim sweep profile at a tight bend"))?
            .iter()
            .map(|region| loop_curves(&region.outer, plane))
            .collect()
    }
}

/// A stretch of a smooth run.
enum Stretch {
    Regular(Vec<Curve>),
    /// An arc whose axis passes through the section.
    Tight(Curve),
}

/// The path's curve from `a` to `b` of its range (0 to 1).
fn part(curve: &Curve, a: f64, b: f64) -> Result<Curve, String> {
    match *curve {
        Curve::Line { .. } => Ok(Curve::Line {
            start: eval_sweep_curve(curve, a).0.into(),
            end: eval_sweep_curve(curve, b).0.into(),
        }),
        Curve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => Ok(Curve::Arc {
            center,
            axis,
            reference,
            radius,
            start: start + (end - start) * a,
            end: start + (end - start) * b,
        }),
        Curve::Nurbs {
            degree,
            ref points,
            ref knots,
        } => {
            let (k0, k1) = (knots[degree], knots[points.len()]);
            let knots = knots.clone();
            let spline = if points.iter().all(|point| point[3] == 1.0) {
                brep::Curve::Spline {
                    knots,
                    points: points.iter().map(|&[x, y, z, _]| [x, y, z]).collect(),
                }
            } else {
                brep::Curve::RationalSpline {
                    knots,
                    homogeneous: points
                        .iter()
                        .map(|&[x, y, z, w]| [x * w, y * w, z * w, w])
                        .collect(),
                }
            };
            let knot = |s: f64| k0 + (k1 - k0) * s;
            Curve::from_record(&spline, [knot(a), knot(b)])
                .map_err(at("Split sweep path"))?
                .pop()
                .ok_or_else(|| "Split sweep path: nothing left.".into())
        }
    }
}

/// The arc from `p` along the unit tangent `t` to `q`.
fn arc_through(p: Vec3, t: Vec3, q: Vec3) -> Option<Curve> {
    let chord = q - p;
    let across = chord - t * dot(chord, t);
    let normal = unit(across)?;
    let radius = dot(chord, chord) / (2.0 * dot(chord, normal));
    let center = p + normal * radius;
    let axis = cross(t, normal);
    let reference = normal * -1.0;
    let angle = 2.0 * dot(chord, normal).atan2(dot(chord, t));
    (radius.is_finite() && angle > 0.0).then(|| Curve::Arc {
        center: center.into(),
        axis: axis.into(),
        reference: reference.into(),
        radius,
        start: 0.0,
        end: angle,
    })
}

/// Two arcs from `a` to `b` of `curve`, tangent to it at both ends and to each other.
fn biarc(curve: &Curve, a: f64, b: f64) -> Option<[Curve; 2]> {
    let (p0, t0) = eval_sweep_curve(curve, a);
    let (p1, t1) = eval_sweep_curve(curve, b);
    let v = p1 - p0;
    let t = t0 + t1;
    let along = dot(v, t);
    let bend = 2.0 * (1.0 - dot(t0, t1));
    let d = dot(v, v) / (along + (along * along + bend * dot(v, v)).sqrt());
    let middle = (p0 + p1 + (t0 - t1) * d) * 0.5;
    let first = arc_through(p0, t0, middle)?;
    let (_, tangent) = eval_sweep_curve(&first, 1.0);
    Some([first, arc_through(middle, tangent, p1)?])
}

fn distance_to_arc(arc: &Curve, p: Vec3) -> f64 {
    let Curve::Arc {
        center,
        axis,
        radius,
        ..
    } = arc
    else {
        return f64::INFINITY;
    };
    let offset = p - Vec3::from(*center);
    let height = dot(offset, (*axis).into());
    (magnitude(offset - Vec3::from(*axis) * height) - radius).hypot(height)
}

/// The fewest even arcs that follow `curve` from `a` to `b`.
fn arcs(curve: &Curve, a: f64, b: f64) -> Result<Vec<Curve>, String> {
    const MAX_BIARCS: u32 = 32;
    'count: for count in 1..=MAX_BIARCS {
        let mut found = Vec::new();
        for i in 0..count {
            let at = |k: f64| a + (b - a) * (f64::from(i) + k) / f64::from(count);
            let Some(pair) = biarc(curve, at(0.0), at(1.0)) else {
                continue 'count;
            };
            let strays = (1..16).any(|k| {
                let (p, _) = eval_sweep_curve(curve, at(f64::from(k) / 16.0));
                pair.iter()
                    .map(|arc| distance_to_arc(arc, p))
                    .fold(f64::INFINITY, f64::min)
                    > ARC_TOLERANCE
            });
            if strays {
                continue 'count;
            }
            found.extend(pair);
        }
        return Ok(found);
    }
    Err(FOLDS.into())
}

/// A closed `path` started where it passes through the profile's `plane` nearest `center`, so
/// the profile is carried on from where it is drawn. A path that never passes stays as it is.
pub(crate) fn start_at_profile(
    mut path: Vec<Curve>,
    plane: Plane,
    center: Vec3,
) -> Result<Vec<Curve>, String> {
    const STEPS: u32 = 64;
    const JOINT: f64 = 1e-6;
    let Some(normal) = unit(cross(plane.x, plane.y)) else {
        return Ok(path);
    };
    let height = |curve: &Curve, s: f64| dot(eval_sweep_curve(curve, s).0 - plane.origin, normal);
    let mut nearest: Option<(f64, usize, f64)> = None;
    for (index, curve) in path.iter().enumerate() {
        for i in 0..STEPS {
            let [mut a, mut b] = [i, i + 1].map(|i| f64::from(i) / f64::from(STEPS));
            let [low, high] = [a, b].map(|s| height(curve, s));
            let s = if low.abs() < JOINT {
                a
            } else if high.abs() < JOINT {
                b
            } else if low * high < 0.0 {
                for _ in 0..60 {
                    let middle = 0.5 * (a + b);
                    if height(curve, middle) * low > 0.0 {
                        a = middle;
                    } else {
                        b = middle;
                    }
                }
                0.5 * (a + b)
            } else {
                continue;
            };
            let (point, tangent) = eval_sweep_curve(curve, s);
            let distance = magnitude(point - center);
            // a path running within the plane does not pass through it
            if dot(tangent, normal).abs() > 1e-2
                && nearest.is_none_or(|(best, ..)| distance < best - JOINT)
            {
                nearest = Some((distance, index, s));
            }
        }
    }
    let Some((_, index, s)) = nearest else {
        return Ok(path);
    };
    let (point, _) = eval_sweep_curve(&path[index], s);
    let near = |s: f64| magnitude(eval_sweep_curve(&path[index], s).0 - point) < JOINT;
    if near(0.0) && s < 0.5 {
        path.rotate_left(index);
    } else if near(1.0) && s > 0.5 {
        path.rotate_left(index + 1);
    } else {
        path.rotate_left(index);
        let curve = path.remove(0);
        path.insert(0, part(&curve, s, 1.0)?);
        path.push(part(&curve, 0.0, s)?);
    }
    Ok(path)
}

/// How the section turns about the path and grows along the whole of it, evenly by length.
#[derive(Clone, Copy)]
pub(crate) struct Laws {
    /// Radians.
    pub twist: f64,
    pub end_scale: f64,
}

impl Laws {
    fn is_plain(&self) -> bool {
        self.twist.abs() < 1e-9 && (self.end_scale - 1.0).abs() < 1e-9
    }

    fn scale(&self, at: f64) -> f64 {
        1.0 + (self.end_scale - 1.0) * at
    }
}

struct Builder<'a> {
    section: Section<'a>,
    motion: Affine,
    bodies: Vec<Body>,
    /// Whether a bend was tighter than the section, so that the section was clipped there.
    tight: bool,
}

impl Builder<'_> {
    /// Whether the bend at `s` of `curve` has its axis within `ratio` of the section.
    fn is_tight(&self, motion: &Affine, curve: &Curve, s: f64, ratio: f64) -> bool {
        let Some((direction, curvature)) = bend(curve, s) else {
            return false;
        };
        let (point, _) = eval_sweep_curve(curve, s);
        let [near, far] = self.section.span(motion, point, direction);
        far * curvature > ratio && near * curvature < 2.0 - ratio
    }

    /// The motion of the section from the start of `curve` to each of `steps` even stops.
    fn motions(&self, start: &Affine, curve: &Curve, steps: u32) -> Vec<Affine> {
        let mut motion = *start;
        let (mut point, mut tangent) = eval_sweep_curve(curve, 0.0);
        let mut motions = vec![motion];
        for i in 1..=steps {
            let (next, direction) = eval_sweep_curve(curve, f64::from(i) / f64::from(steps));
            if let Some(axis) = unit(cross(tangent, direction)) {
                let angle = angle_between(tangent, direction);
                motion = then(&motion, &rotation_about(point, axis, angle));
            }
            let mut shift = IDENTITY;
            shift.t = (next - point).into();
            motion = then(&motion, &shift);
            (point, tangent) = (next, direction);
            motions.push(motion);
        }
        motions
    }

    /// The smooth `run` cut where its bends are tighter than the section is wide.
    fn stretches(&self, run: &[Curve], ratio: f64) -> Result<(Vec<Stretch>, bool), String> {
        const STEPS: u32 = 128;
        let mut stretches: Vec<Stretch> = Vec::new();
        let mut tight = false;
        let regular = |stretches: &mut Vec<Stretch>, curve: Curve| match stretches.last_mut() {
            Some(Stretch::Regular(curves)) => curves.push(curve),
            _ => stretches.push(Stretch::Regular(vec![curve])),
        };
        let mut start = self.motion;
        for curve in run {
            match curve {
                Curve::Line { .. } => regular(&mut stretches, curve.clone()),
                // an arc bends evenly: it is tight all along, and only where its axis cuts in
                Curve::Arc { .. } => {
                    if self.is_tight(&start, curve, 0.0, 1.0 + 1e-9) {
                        tight = true;
                        stretches.push(Stretch::Tight(curve.clone()));
                    } else {
                        regular(&mut stretches, curve.clone());
                    }
                }
                Curve::Nurbs { .. } => {
                    let motions = self.motions(&start, curve, STEPS);
                    let flags: Vec<bool> = (0..=STEPS)
                        .zip(&motions)
                        .map(|(i, motion)| {
                            self.is_tight(motion, curve, f64::from(i) / f64::from(STEPS), ratio)
                        })
                        .collect();
                    // a step counts as tight when either of its ends is
                    let step = |i: usize| flags[i] || flags[i + 1];
                    let mut from = 0;
                    while from < STEPS as usize {
                        let kind = step(from);
                        let to = (from + 1..STEPS as usize)
                            .find(|&i| step(i) != kind)
                            .unwrap_or(STEPS as usize);
                        let [a, b] = [from, to].map(|i| i as f64 / f64::from(STEPS));
                        if kind {
                            tight = true;
                            stretches.extend(arcs(curve, a, b)?.into_iter().map(Stretch::Tight));
                        } else {
                            regular(&mut stretches, part(curve, a, b)?);
                        }
                        from = to;
                    }
                }
            }
            start = self.motions(&start, curve, 16)[16];
        }
        Ok((stretches, tight))
    }

    fn sweep(&mut self, curves: &[Curve]) -> Result<(), solidcore_ops::Error> {
        let section = self.section.curves(&self.motion);
        let (body, placed, _) = sweep_placed(&section, curves, SweepFrame::Follow, true)?;
        self.bodies.push(body);
        self.motion = then(&self.motion, &placed[2]);
        Ok(())
    }

    fn sweep_regular(&mut self, curves: &[Curve]) -> Result<(), String> {
        if self.sweep(curves).is_ok() {
            return Ok(());
        }
        // Sketch solvers leave joints a hair off tangent, which the kernel takes for corners.
        // Each curve alone has no joint, and the section is carried across as it is.
        for curve in curves {
            if self.sweep(std::slice::from_ref(curve)).is_err() {
                self.skin(self.motions(&self.motion, curve, STATIONS))?;
            }
        }
        Ok(())
    }

    /// The solid skinned through the section at each of `motions`.
    fn skin(&mut self, motions: Vec<Affine>) -> Result<(), String> {
        let body = sweep_stations(&self.section.curves, &motions, Ends::Capped)
            .map_err(at("Sweep profile"))?;
        if !body
            .check(CheckLevel::All)
            .is_ok_and(|report| report.is_valid())
        {
            return Err(FOLDS.into());
        }
        self.bodies.push(body);
        self.motion = motions[motions.len() - 1];
        Ok(())
    }

    /// The section's motions along `curve`, which runs from `from` to `to` of the path's
    /// length, turning and scaling by `laws`.
    fn motions_by_laws(
        &self,
        start: &Affine,
        curve: &Curve,
        [from, to]: [f64; 2],
        laws: Laws,
    ) -> Result<Vec<Affine>, String> {
        const STATION_TURN: f64 = std::f64::consts::PI / 36.0;
        let twist = laws.twist * (to - from);
        let steps = if matches!(curve, Curve::Line { .. }) && twist.abs() < 1e-9 {
            1
        } else {
            STATIONS.max((twist.abs() / STATION_TURN).ceil() as u32)
        };
        let normal = cross(self.section.plane.x, self.section.plane.y);
        let mut motions = self.motions(start, curve, steps);
        for (i, motion) in (0..=steps).zip(&mut motions) {
            let s = f64::from(i) / f64::from(steps);
            let (point, tangent) = eval_sweep_curve(curve, s);
            let axis = unit(turn(motion, normal)).ok_or("Invalid profile plane.")?;
            let axis = axis * dot(axis, tangent).signum();
            let grown = laws.scale(from + (to - from) * s) / laws.scale(from);
            let turned = rotation_about(point, axis, twist * s);
            *motion = then(&then(motion, &turned), &scaling_about(point, grown));
            if self.is_tight(motion, curve, s, 1.0) {
                return Err(FOLDS.into());
            }
        }
        Ok(motions)
    }

    fn sweep_tight(&mut self, arc: &Curve) -> Result<(), String> {
        self.tight = true;
        let path = std::slice::from_ref(arc);
        let (point, _) = eval_sweep_curve(arc, 0.0);
        let (direction, curvature) = bend(arc, 0.0).ok_or(FOLDS)?;
        let [near, far] = self.section.span(&self.motion, point, direction);
        let radius = 1.0 / curvature;
        let sections = if near < radius && far > radius {
            self.section
                .clipped(&self.motion, point, direction, radius)?
        } else {
            vec![self.section.curves(&self.motion)]
        };
        for section in sections {
            let (body, _, _) = sweep_placed(&section, path, SweepFrame::Follow, true)
                .map_err(at("Sweep profile round a tight bend"))?;
            self.bodies.push(body);
        }
        if let Curve::Arc {
            center,
            axis,
            start,
            end,
            ..
        } = *arc
        {
            let turned = rotation_about(center.into(), axis.into(), end - start);
            self.motion = then(&self.motion, &turned);
        }
        Ok(())
    }

    fn sweep_run(&mut self, run: &[Curve]) -> Result<(), String> {
        let (stretches, tight) = self.stretches(run, 1.0)?;
        if !tight && self.sweep(run).is_ok() {
            return Ok(());
        }
        let stretches = if tight || run.iter().any(|c| matches!(c, Curve::Nurbs { .. })) {
            self.stretches(run, TIGHT)?.0
        } else {
            stretches
        };
        for stretch in stretches {
            match stretch {
                Stretch::Regular(curves) => self.sweep_regular(&curves)?,
                Stretch::Tight(arc) => self.sweep_tight(&arc)?,
            }
        }
        Ok(())
    }

    /// Carries the section round a corner at `point` from tangent `t0` to `t1`, filling the
    /// outside of it up to the plane halving it.
    fn turn_corner(&mut self, point: Vec3, t0: Vec3, t1: Vec3) -> Result<(), String> {
        let angle = angle_between(t0, t1);
        if angle > MAX_CORNER {
            return Err("The sweep path turns back on itself.".into());
        }
        let axis = unit(cross(t0, t1)).ok_or("Invalid sweep path corner.")?;
        let halving = unit(t0 + t1).ok_or("Invalid sweep path corner.")?;
        let turned = then(&self.motion, &rotation_about(point, axis, angle));
        for (motion, along, side) in [
            (self.motion, t0, halving),
            (turned, t1 * -1.0, halving * -1.0),
        ] {
            // How far the section must run on to reach the halving plane everywhere.
            let [near, _] = self.section.span(&motion, point, side);
            let length = -near / dot(along, side);
            if length < 1e-6 {
                continue;
            }
            let size = 4.0 * (length + self.section.reach(&motion, point));
            let path = Curve::Line {
                start: point.into(),
                end: (point + along * (length + size * 0.1)).into(),
            };
            let (prism, _, _) = sweep_placed(
                &self.section.curves(&motion),
                &[path],
                SweepFrame::Follow,
                true,
            )
            .map_err(at("Extend sweep to a path corner"))?;
            let past = make_box([-size, -size, 0.0], [2.0 * size, 2.0 * size, size])
                .map_err(at("Mitre sweep corner"))?;
            let across = axis;
            let up = cross(side, across);
            let row = |v: Vec3, w: f64| [v.x, v.y, v.z, w];
            past.transform(&[
                row(across, 0.0),
                row(up, 0.0),
                row(side, 0.0),
                row(point, 1.0),
            ])
            .map_err(at("Mitre sweep corner"))?;
            if let Some(wedge) =
                boolean(prism, past, BooleanOp::Subtract).map_err(at("Mitre sweep corner"))?
            {
                self.bodies.push(wedge);
            }
        }
        self.motion = turned;
        Ok(())
    }
}

fn tangent(curve: &Curve, s: f64) -> Vec3 {
    eval_sweep_curve(curve, s).1
}

fn is_corner(a: &Curve, b: &Curve) -> bool {
    angle_between(tangent(a, 1.0), tangent(b, 0.0)) > CORNER
}

/// Whether any joint of `path`, its closing one too, is a corner.
pub(crate) fn has_corners(path: &[Curve], is_closed: bool) -> bool {
    path.windows(2).any(|pair| is_corner(&pair[0], &pair[1]))
        || is_closed
            && matches!((path.first(), path.last()), (Some(first), Some(last)) if is_corner(last, first))
}

fn length(curve: &Curve) -> f64 {
    const STEPS: u32 = 64;
    let point = |i| eval_sweep_curve(curve, f64::from(i) / f64::from(STEPS)).0;
    (0..STEPS).map(|i| magnitude(point(i + 1) - point(i))).sum()
}

/// Refuses a section that, turning and scaling by `laws`, outgrows a bend of a smooth `path`.
pub(crate) fn check_bends(
    lp: &Loop2,
    plane: Plane,
    path: &[Curve],
    laws: Laws,
) -> Result<(), String> {
    let builder = Builder {
        section: Section::new(lp, plane)?,
        motion: IDENTITY,
        bodies: Vec::new(),
        tight: false,
    };
    let total: f64 = path.iter().map(length).sum();
    let (mut walked, mut motion) = (0.0, IDENTITY);
    for curve in path {
        let from = walked / total;
        walked += length(curve);
        let motions = builder.motions_by_laws(&motion, curve, [from, walked / total], laws)?;
        motion = motions[motions.len() - 1];
    }
    Ok(())
}

/// One profile loop swept square to `path`, and the profile's plane at the end of an open one.
pub(crate) fn sweep_follow(
    lp: &Loop2,
    plane: Plane,
    path: &[Curve],
    is_closed: bool,
    laws: Laws,
) -> Result<(Body, Option<Plane>), String> {
    let mut builder = Builder {
        section: Section::new(lp, plane)?,
        motion: IDENTITY,
        bodies: Vec::new(),
        tight: false,
    };
    let (Some(first), Some(last)) = (path.first(), path.last()) else {
        return Err("Select a path to sweep along.".into());
    };
    if laws.is_plain() && !has_corners(path, is_closed) && !builder.stretches(path, 1.0)?.1 {
        let section = &builder.section.curves;
        if let Ok((body, placed, _)) = sweep_placed(section, path, SweepFrame::Follow, true) {
            return Ok((body, (!is_closed).then(|| placed_plane(plane, &placed[2]))));
        }
    }

    let total: f64 = path.iter().map(length).sum();
    let mut walked = 0.0;
    let runs: Vec<&[Curve]> = path.chunk_by(|a, b| !is_corner(a, b)).collect();
    for (i, run) in runs.iter().enumerate() {
        if laws.is_plain() {
            builder.sweep_run(run)?;
        } else {
            for curve in *run {
                let from = walked / total;
                walked += length(curve);
                let range = [from, walked / total];
                let motions = builder.motions_by_laws(&builder.motion, curve, range, laws)?;
                builder.skin(motions)?;
            }
        }
        let next = match runs.get(i + 1) {
            Some(next) => &next[0],
            None if is_closed && is_corner(last, first) => first,
            None => break,
        };
        let (point, t1) = eval_sweep_curve(next, 0.0);
        builder.turn_corner(point, tangent(&run[run.len() - 1], 1.0), t1)?;
    }
    if is_closed {
        let drift = builder
            .section
            .points
            .iter()
            .map(|&p| magnitude(place(&builder.motion, p) - p))
            .fold(0.0, f64::max);
        if drift > 1e-3 {
            return Err("The profile does not return to its start around this closed path.".into());
        }
    }
    let end = (!is_closed).then(|| placed_plane(plane, &builder.motion));
    let tight = builder.tight;
    let body = union_all(builder.bodies).map_err(|error| {
        if tight {
            FOLDS.into()
        } else {
            at("Join swept pieces")(error)
        }
    })?;
    let body = merge_pieces(body)?;
    // Pieces clipped at tight bends can join into a body that runs through itself.
    if tight
        && !body
            .check(CheckLevel::All)
            .is_ok_and(|report| report.is_valid())
    {
        return Err(FOLDS.into());
    }
    Ok((body, end))
}

/// Curves in `plane` swept square to `path` as one surface without ends. At a corner the walls
/// meet on the plane halving it, which only the straight parts of a path can be cut to. Also
/// returns the map from the curves to where the surface starts, which is cut too when a closed
/// path starts at a corner.
pub(crate) fn sweep_follow_sheet(
    profile: &[Curve],
    plane: Plane,
    path: &[Curve],
    is_closed: bool,
) -> Result<(Body, Affine), String> {
    const FOLLOW: SweepFrame = SweepFrame::Follow;
    let (Some(first), Some(last)) = (path.first(), path.last()) else {
        return Err("Select a path to sweep along.".into());
    };
    if !has_corners(path, is_closed) {
        return sweep_placed(profile, path, FOLLOW, false)
            .map(|(body, ..)| (body, IDENTITY))
            .map_err(at("Sweep curves"));
    }
    let points: Vec<Vec3> = profile
        .iter()
        .flat_map(|curve| (0..=16).map(|i| eval_sweep_curve(curve, f64::from(i) / 16.0).0))
        .collect();
    // The corner between two curves: its point, and the direction square to the plane halving it.
    let corner = |a: &Curve, b: &Curve| -> Result<Option<(Vec3, Vec3)>, String> {
        if !is_corner(a, b) {
            return Ok(None);
        }
        let (t0, t1) = (tangent(a, 1.0), tangent(b, 0.0));
        if angle_between(t0, t1) > MAX_CORNER {
            return Err("The sweep path turns back on itself.".into());
        }
        let halving = unit(t0 + t1).ok_or("Invalid sweep path corner.")?;
        Ok(Some((eval_sweep_curve(b, 0.0).0, halving)))
    };
    let runs: Vec<&[Curve]> = path.chunk_by(|a, b| !is_corner(a, b)).collect();
    let mut bodies = Vec::new();
    let mut motion = IDENTITY;
    let mut start = IDENTITY;
    let mut before = if is_closed {
        corner(last, first)?
    } else {
        None
    };
    for (i, run) in runs.iter().enumerate() {
        let end = &run[run.len() - 1];
        let after = match runs.get(i + 1) {
            Some(next) => corner(end, &next[0])?,
            None if is_closed => corner(last, first)?,
            None => None,
        };
        // One straight piece, cut to the halving planes of the corners it runs between.
        let straight =
            |motion: &Affine, line: &Curve, from, to| -> Result<(Body, Affine, Affine), String> {
                let Curve::Line { start, end } = line else {
                    return Err(
                        "The path has a corner beside a bend. Put a straight piece between \
                            them, or round the corner."
                            .into(),
                    );
                };
                let mut shift = IDENTITY;
                shift.t = (Vec3::from(*end) - Vec3::from(*start)).into();
                let moved = then(motion, &shift);
                let along = tangent(line, 0.0);
                let cut = |motion: &Affine, to: Option<(Vec3, Vec3)>| match to {
                    Some((point, halving)) => cut_to(plane, motion, point, along, halving),
                    None => *motion,
                };
                let ends = [cut(motion, from), cut(&moved, to)];
                if points
                    .iter()
                    .any(|&p| dot(place(&ends[1], p) - place(&ends[0], p), along) < 1e-6)
                {
                    return Err(FOLDS.into());
                }
                let body =
                    sweep_stations(profile, &ends, Ends::Open).map_err(at("Sweep curves"))?;
                Ok((body, moved, ends[0]))
            };
        let mut smooth = *run;
        if before.is_some() || run.len() == 1 {
            let to = if run.len() == 1 { after } else { None };
            if before.is_some() || to.is_some() {
                let (body, moved, begun) = straight(&motion, &run[0], before, to)?;
                if i == 0 {
                    start = begun;
                }
                bodies.push(body);
                motion = moved;
                smooth = &run[1..];
            }
        }
        let closing = match smooth {
            [middle @ .., line] if after.is_some() => {
                smooth = middle;
                Some(line)
            }
            _ => None,
        };
        if !smooth.is_empty() {
            let section: Vec<Curve> = profile.iter().map(|c| placed_curve(c, &motion)).collect();
            let (body, placed, _) =
                sweep_placed(&section, smooth, FOLLOW, false).map_err(at("Sweep curves"))?;
            bodies.push(body);
            motion = then(&motion, &placed[2]);
        }
        if let Some(line) = closing {
            let (body, moved, _) = straight(&motion, line, None, after)?;
            bodies.push(body);
            motion = moved;
        }
        if let Some((point, _)) = after {
            let next = runs.get(i + 1).map_or(first, |next| &next[0]);
            let (t0, t1) = (tangent(end, 1.0), tangent(next, 0.0));
            let axis = unit(cross(t0, t1)).ok_or("Invalid sweep path corner.")?;
            motion = then(&motion, &rotation_about(point, axis, angle_between(t0, t1)));
        }
        before = after;
    }
    let drift = |&p: &Vec3| magnitude(place(&motion, p) - p);
    if is_closed && points.iter().map(drift).fold(0.0, f64::max) > 1e-3 {
        return Err("The curves do not return to their start around this closed path.".into());
    }
    let whole = gather(&bodies.iter().collect::<Vec<_>>()).map_err(at("Join swept pieces"))?;
    stitch(whole, 1e-3)
        .map(|(body, ..)| (body, start))
        .map_err(at("Join swept pieces"))
}

/// The map that takes what is drawn in `plane` where `motion` does, and from there along
/// `along` to the plane through `point` square to `halving`.
fn cut_to(plane: Plane, motion: &Affine, point: Vec3, along: Vec3, halving: Vec3) -> Affine {
    let slope = 1.0 / dot(along, halving);
    let flat = |v: Vec3| v - along * (dot(v, halving) * slope);
    let normal = cross(plane.x, plane.y);
    let origin = place(motion, plane.origin);
    let origin = origin + along * (dot(point - origin, halving) * slope);
    let (x, y) = (flat(turn(motion, plane.x)), flat(turn(motion, plane.y)));
    // Nothing is drawn off the plane; that direction only keeps the map regular.
    let turned = |v: Vec3| x * dot(v, plane.x) + y * dot(v, plane.y) + along * dot(v, normal);
    Affine {
        m: [Vec3::X, Vec3::Y, Vec3::Z].map(|axis| turned(axis).into()),
        t: (origin - turned(plane.origin)).into(),
    }
}

/// Faces the pieces split along one surface made whole again, where the kernel can.
fn merge_pieces(body: Body) -> Result<Body, String> {
    let copy = body.copy().map_err(at("Read swept pieces"))?;
    let order = copy.own_order();
    let merged = merge_faces(copy, &order, &[]).ok();
    Ok(merged.unwrap_or(body))
}
