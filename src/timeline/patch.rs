//! Patch: a surface that closes a loop of sketch curves and edges.

use std::f64::consts::FRAC_PI_2;

use solidcore_ops::face_surface::FaceSurface;
use solidcore_ops::surface::boundary;
use solidcore_ops::sweep::{Curve as SweepCurve, planar_faces};
use solidcore_ops::{Body, Error};
use solidcore_record::brep::Curve;
use solidcore_record::{Plane, Vec3};

use crate::model::at;

use super::math::{cross, dot, magnitude, unit};
use super::naming::{finish_surface, is_open};
use super::projection::projected_edge_key;
use super::steps::{FaceKey, PatchContinuity, PatchStep, SurfaceCurve, SweepPathItem};
use super::sweep::{eval_sweep_curve, reverse_sweep_curve, sweep_curve_ends};
use super::{ModelBody, Part};

/// How far apart, in mm, the ends of curves that join may be.
const JOIN: f64 = 1e-3;
/// How far from one plane, in mm, the curves of a flat patch may run.
const FLAT: f64 = 1e-6;
/// How far, in mm, a spline that stands for an arc may leave it.
const ARC: f64 = 1e-7;

const APART: &str = "The patch curves must join end to end in one closed loop.";

const FOLDS: &str = "The patch would fold over itself in this outline. Divide the outline into parts \
                     of three or four sides, and patch each.";

/// A curve a surface is made from, or a part of one, and what it is named by.
pub(super) struct PatchSide {
    pub(super) name: String,
    pub(super) curve: SweepCurve,
    /// The number of the chosen curve it is of.
    pub(super) item: usize,
    /// Whether it runs the other way than that curve does.
    pub(super) reversed: bool,
}

impl PatchSide {
    /// A part of this side, `curve`.
    pub(super) fn part(&self, curve: SweepCurve) -> Self {
        PatchSide {
            name: self.name.clone(),
            curve,
            item: self.item,
            reversed: self.reversed,
        }
    }

    pub(super) fn ends(&self) -> Result<[Vec3; 2], String> {
        sweep_curve_ends(&self.curve)
            .map(|(a, b)| [a, b])
            .ok_or_else(|| "A patch curve could not be read.".into())
    }
}

impl Part {
    /// A surface through a closed loop of curves: flat when they lie in one plane, or else
    /// blended between them. Its open edges are named by the curves they run along. Where a side
    /// is to leave its face smoothly, see [`Part::smooth_patch`].
    pub(super) fn patch(&self, step: &PatchStep) -> Result<ModelBody, String> {
        let sides = in_a_loop(self.surface_curves(step.boundary.iter().map(|side| &side.curve))?)?;
        if step
            .boundary
            .iter()
            .any(|side| side.continuity != PatchContinuity::G0)
        {
            let (body, borders) = self.smooth_patch(step, &sides)?;
            let mut body = finish_surface(step.id.into(), body, None, step.id, &[], &borders)?;
            body.name_patch_faces(step.id)?;
            return Ok(body);
        }
        let curves: Vec<SweepCurve> = sides.iter().map(|side| side.curve.clone()).collect();

        let mut candidates = Vec::new();
        let body = if let Some(plane) = common_plane(&curves) {
            candidates.push(("patch".into(), plane));
            planar_faces(&curves).map_err(at("Fill the loop"))?
        } else {
            let curves: Vec<Curve> = at_least_three_sides(curves).iter().map(spline).collect();
            let rational = curves
                .iter()
                .any(|curve| matches!(curve, Curve::RationalSpline { .. }));
            if curves.len() > 4 && rational {
                return Err(
                    "A patch of more than four sides cannot follow an ellipse yet. \
                     Choose four curves or fewer, or a loop in one plane."
                        .into(),
                );
            }
            let record = boundary(&curves).map_err(|error| match error {
                Error::PastTolerance { .. } if curves.len() > 4 => FOLDS.into(),
                error => at("Fill the loop")(error),
            })?;
            let body = Body::from_record(&record, true)
                .map_err(at("Read the patch"))?
                .0;
            if curves.len() > 4 && folds(&body)? {
                return Err(FOLDS.into());
            }
            body
        };

        // A side may be cut in two, so it is named by points on both its halves.
        let borders: Vec<(String, Vec3)> = sides
            .iter()
            .flat_map(|side| {
                [0.125, 0.375, 0.625, 0.875]
                    .map(|s| (side.name.clone(), eval_sweep_curve(&side.curve, s).0))
            })
            .collect();
        let mut body = finish_surface(step.id.into(), body, None, step.id, &candidates, &borders)?;
        body.name_patch_faces(step.id)?;
        Ok(body)
    }

    /// The curves chosen for a surface, each in as few pieces as it can be.
    pub(super) fn surface_curves<'a>(
        &self,
        chosen: impl IntoIterator<Item = &'a SurfaceCurve>,
    ) -> Result<Vec<PatchSide>, String> {
        let mut sides = Vec::new();
        for (item, chosen) in chosen.into_iter().enumerate() {
            let pieces = self
                .sweep_path(std::slice::from_ref(&chosen.curve), false)
                .map_err(|error| match &chosen.curve {
                    SweepPathItem::Edge { .. } => {
                        "An edge of the surface is unavailable. Choose it again.".to_owned()
                    }
                    SweepPathItem::Sketch { .. } | SweepPathItem::Space { .. } => error,
                })?;
            let name = chosen.name()?;
            sides.extend(joined(pieces).into_iter().map(|curve| PatchSide {
                name: name.clone(),
                curve,
                item,
                reversed: false,
            }));
        }
        Ok(sides)
    }
}

impl SurfaceCurve {
    pub(super) fn name(&self) -> Result<String, String> {
        match &self.curve {
            SweepPathItem::Edge { body, edge } => {
                Ok(format!("{body}:{}", projected_edge_key(edge)))
            }
            SweepPathItem::Sketch { .. } => self
                .name
                .clone()
                .ok_or_else(|| "A sketch curve of the surface has no name.".into()),
            SweepPathItem::Space { .. } => Err(
                "A surface cannot go through a spline in space. Use the spline as a path.".into(),
            ),
        }
    }
}

impl ModelBody {
    /// Names the faces of a patch: `patch` for the only one, or else `patch:<a>|<b>` for the
    /// face in the corner of the curves `a` and `b`.
    fn name_patch_faces(&mut self, feature: u32) -> Result<(), String> {
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read patch faces"))?;
        for index in self.unnamed_faces(feature, &record) {
            let role = if record.faces.len() == 1 {
                "patch".to_owned()
            } else {
                let mut names: Vec<&str> = record
                    .edges
                    .iter()
                    .zip(&self.border_names)
                    .filter(|(edge, _)| is_open(edge) && edge.uses[0].face as usize == index)
                    .filter_map(|(_, name)| name.as_deref())
                    .collect();
                names.sort_unstable();
                names.dedup();
                if names.is_empty() {
                    continue;
                }
                format!("patch:{}", names.join("|"))
            };
            self.face_sources[index] = Some(FaceKey {
                feature,
                role,
                place: Default::default(),
            });
        }
        Ok(())
    }
}

/// Whether a face of a patch turns back over itself: its direction swings past a right angle
/// between places near each other. A patch of many sides does so where its outline runs in.
fn folds(body: &Body) -> Result<bool, String> {
    const STEPS: usize = 10;
    let (record, _) = body.to_record().map_err(at("Read the patch"))?;
    for face in 0..record.faces.len() {
        let surface = FaceSurface::of(&record, face).map_err(at("Read the patch"))?;
        let [u, v] = surface.domain();
        let along = |[a, b]: [f64; 2], k: usize| a + (b - a) * k as f64 / STEPS as f64;
        let mut before: Vec<Option<Vec3>> = vec![None; STEPS + 1];
        for i in 0..=STEPS {
            let mut last = None;
            for (j, before) in before.iter_mut().enumerate() {
                // At a point of the outline the surface may have no direction.
                let normal = surface
                    .normal([along(u, i), along(v, j)])
                    .ok()
                    .map(Vec3::from);
                let turned = |other: Option<Vec3>| {
                    normal
                        .zip(other)
                        .is_some_and(|(own, other)| dot(own, other) < 0.0)
                };
                if turned(last) || turned(*before) {
                    return Ok(true);
                }
                last = normal;
                *before = normal;
            }
        }
    }
    Ok(false)
}

/// `sides` in the order they run round their loop, each turned to run on from the one before.
/// The first keeps its way.
pub(super) fn in_a_loop(sides: Vec<PatchSide>) -> Result<Vec<PatchSide>, String> {
    let near = |a: Vec3, b: Vec3| magnitude(a - b) <= JOIN;
    let mut left = sides.into_iter();
    let first = left
        .next()
        .ok_or("Choose curves or edges that make a closed loop.")?;
    let mut left: Vec<PatchSide> = left.collect();
    let [begin, mut end] = first.ends()?;
    let mut ordered = vec![first];
    while !left.is_empty() {
        let mut next = None;
        for (index, side) in left.iter().enumerate() {
            let [a, b] = side.ends()?;
            for (at, reversed) in [(a, false), (b, true)] {
                if near(at, end) && next.replace((index, reversed)).is_some() {
                    return Err("The patch curves must make one loop without branches.".into());
                }
            }
        }
        let (index, reversed) = next.ok_or(APART)?;
        let mut side = left.remove(index);
        if reversed {
            reverse_sweep_curve(&mut side.curve);
            side.reversed = true;
        }
        end = side.ends()?[1];
        ordered.push(side);
        if near(end, begin) && !left.is_empty() {
            return Err(APART.into());
        }
    }
    if near(end, begin) {
        Ok(ordered)
    } else {
        Err(APART.into())
    }
}

/// `sides` in the order they run along their one chain, each turned to run on from the one
/// before; and whether the chain closes.
pub(super) fn in_a_chain(mut sides: Vec<PatchSide>) -> Result<(Vec<PatchSide>, bool), String> {
    const APART: &str = "the curves must join end to end in one chain.";
    let ends = sides
        .iter()
        .map(PatchSide::ends)
        .collect::<Result<Vec<_>, _>>()?;
    let near = |a: Vec3, b: Vec3| magnitude(a - b) <= JOIN;
    let lone = |index: usize, last: usize| {
        !ends.iter().enumerate().any(|(other, own)| {
            (0..2).any(|end| (other, end) != (index, last) && near(own[end], ends[index][last]))
        })
    };
    let start = [0, 1].into_iter().find_map(|last| {
        (0..sides.len())
            .find(|&index| lone(index, last))
            .map(|index| (index, last))
    });
    let Some((index, last)) = start else {
        return in_a_loop(sides)
            .map(|sides| (sides, true))
            .map_err(|_| APART.into());
    };
    let mut first = sides.remove(index);
    if last == 1 {
        reverse_sweep_curve(&mut first.curve);
        first.reversed = true;
    }
    let mut end = first.ends()?[1];
    let mut ordered = vec![first];
    while !sides.is_empty() {
        let mut next = None;
        for (index, side) in sides.iter().enumerate() {
            for (at, reversed) in side.ends()?.into_iter().zip([false, true]) {
                if near(at, end) && next.replace((index, reversed)).is_some() {
                    return Err("the curves must not branch.".into());
                }
            }
        }
        let (index, reversed) = next.ok_or(APART)?;
        let mut side = sides.remove(index);
        if reversed {
            reverse_sweep_curve(&mut side.curve);
            side.reversed = true;
        }
        end = side.ends()?[1];
        ordered.push(side);
    }
    Ok((ordered, false))
}

/// The plane all the curves lie in, facing the way they turn round it.
pub(super) fn common_plane(curves: &[SweepCurve]) -> Option<Plane> {
    let points: Vec<Vec3> = curves
        .iter()
        .flat_map(|curve| (0..16).map(|k| eval_sweep_curve(curve, f64::from(k) / 16.0).0))
        .collect();
    let origin = points[0];
    let mut turning = Vec3::new(0.0, 0.0, 0.0);
    for (index, &point) in points.iter().enumerate() {
        let next = points[(index + 1) % points.len()];
        turning = turning + cross(point - origin, next - origin);
    }
    let normal = unit(turning)?;
    if points
        .iter()
        .any(|&point| dot(point - origin, normal).abs() > FLAT)
    {
        return None;
    }
    let far = points
        .iter()
        .copied()
        .max_by(|&a, &b| magnitude(a - origin).total_cmp(&magnitude(b - origin)))?;
    let x = unit(far - origin)?;
    let x = unit(x - normal * dot(x, normal))?;
    Some(Plane {
        origin,
        x,
        y: cross(normal, x),
    })
}

/// The kernel blends between three curves or more, so the longest are halved until there are
/// four. A closed curve is quartered this way.
fn at_least_three_sides(mut curves: Vec<SweepCurve>) -> Vec<SweepCurve> {
    if curves.len() > 2 {
        return curves;
    }
    while curves.len() < 4 {
        let longest = (0..curves.len())
            .max_by(|&a, &b| length(&curves[a]).total_cmp(&length(&curves[b])))
            .unwrap_or(0);
        let halves = cut_in_two(&curves[longest], 0.5);
        curves.splice(longest..=longest, halves);
    }
    curves
}

/// About how long a curve is.
pub(super) fn length(curve: &SweepCurve) -> f64 {
    (0..32)
        .map(|k| {
            let at = |k: i32| eval_sweep_curve(curve, f64::from(k) / 32.0).0;
            magnitude(at(k + 1) - at(k))
        })
        .sum()
}

/// `curve` cut at `s`, from 0 at its start to 1 at its end.
pub(super) fn cut_in_two(curve: &SweepCurve, s: f64) -> [SweepCurve; 2] {
    match curve {
        SweepCurve::Line { start, end } => {
            let middle: [f64; 3] = std::array::from_fn(|i| start[i] + (end[i] - start[i]) * s);
            [
                SweepCurve::Line {
                    start: *start,
                    end: middle,
                },
                SweepCurve::Line {
                    start: middle,
                    end: *end,
                },
            ]
        }
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => {
            let middle = start + (end - start) * s;
            [(*start, middle), (middle, *end)].map(|(start, end)| SweepCurve::Arc {
                center: *center,
                axis: *axis,
                reference: *reference,
                radius: *radius,
                start,
                end,
            })
        }
        SweepCurve::Nurbs {
            degree,
            points,
            knots,
        } => {
            // Put the knot in until the curve passes through a control point there.
            let degree = *degree;
            let middle = knots[degree] + (knots[points.len()] - knots[degree]) * s;
            // Weighted points blend as plain ones do.
            let mut points: Vec<[f64; 4]> = points
                .iter()
                .map(|p| [p[0] * p[3], p[1] * p[3], p[2] * p[3], p[3]])
                .collect();
            let mut knots = knots.clone();
            let present = knots.iter().filter(|&&knot| knot == middle).count();
            for _ in present..degree {
                let span = knots.partition_point(|&knot| knot <= middle) - 1;
                let next: Vec<[f64; 4]> = (0..=points.len())
                    .map(|i| {
                        let share = if i + degree <= span {
                            1.0
                        } else if i > span {
                            0.0
                        } else {
                            (middle - knots[i]) / (knots[i + degree] - knots[i])
                        };
                        std::array::from_fn(|axis| {
                            let here = points.get(i).map_or(0.0, |p| p[axis]);
                            let before = i.checked_sub(1).map_or(0.0, |i| points[i][axis]);
                            share * here + (1.0 - share) * before
                        })
                    })
                    .collect();
                points = next;
                knots.insert(span + 1, middle);
            }
            let last = knots.partition_point(|&knot| knot <= middle) - 1;
            let split = last - degree;
            let plain = |points: &[[f64; 4]]| {
                points
                    .iter()
                    .map(|p| [p[0] / p[3], p[1] / p[3], p[2] / p[3], p[3]])
                    .collect::<Vec<_>>()
            };
            let mut head = knots[..=last].to_vec();
            head.push(middle);
            let mut tail = vec![middle];
            tail.extend(&knots[last + 1 - degree..]);
            [
                SweepCurve::Nurbs {
                    degree,
                    points: plain(&points[..=split]),
                    knots: head,
                },
                SweepCurve::Nurbs {
                    degree,
                    points: plain(&points[split..]),
                    knots: tail,
                },
            ]
        }
    }
}

/// The pieces of one sketch curve or edge as one curve, where they are splines of one degree
/// that run on from each other.
pub(super) fn joined(pieces: Vec<SweepCurve>) -> Vec<SweepCurve> {
    let mut whole: Vec<SweepCurve> = Vec::with_capacity(pieces.len());
    for piece in pieces {
        if let (
            Some(SweepCurve::Nurbs {
                degree,
                points,
                knots,
            }),
            SweepCurve::Nurbs {
                degree: next_degree,
                points: next_points,
                knots: next_knots,
            },
        ) = (whole.last_mut(), &piece)
        {
            let gap = points
                .last()
                .zip(next_points.first())
                .map_or(f64::INFINITY, |(a, b)| {
                    (0..4).map(|i| (a[i] - b[i]).abs()).fold(0.0, f64::max)
                });
            if degree == next_degree && gap <= FLAT {
                let shift = knots[knots.len() - 1] - next_knots[0];
                knots.pop();
                knots.extend(next_knots[*degree + 1..].iter().map(|knot| knot + shift));
                points.extend(&next_points[1..]);
                continue;
            }
        }
        whole.push(piece);
    }
    whole
}

/// A curve as the kernel's patch takes it.
pub(super) fn spline(curve: &SweepCurve) -> Curve {
    match without_arcs(curve) {
        SweepCurve::Nurbs { points, knots, .. } => {
            let weight = points[0][3];
            if points.iter().all(|p| (p[3] - weight).abs() <= 1e-12) {
                Curve::Spline {
                    knots,
                    points: points.iter().map(|p| [p[0], p[1], p[2]]).collect(),
                }
            } else {
                Curve::RationalSpline {
                    knots,
                    homogeneous: points
                        .iter()
                        .map(|p| [p[0] * p[3], p[1] * p[3], p[2] * p[3], p[3]])
                        .collect(),
                }
            }
        }
        SweepCurve::Line { start, end } => Curve::Line { start, end },
        SweepCurve::Arc { .. } => unreachable!("arcs are splines by now"),
    }
}

/// An arc as a cubic spline that keeps within [`ARC`] of it. The kernel's patches take no arcs.
pub(super) fn without_arcs(curve: &SweepCurve) -> SweepCurve {
    let SweepCurve::Arc {
        center,
        axis,
        reference,
        radius,
        start,
        end,
    } = curve
    else {
        return curve.clone();
    };
    let span = end - start;
    // A cubic over a quarter turn leaves the arc by 2.8e-4 of its radius, and over a part of
    // one by the sixth power of that part less.
    let parts = (2.8e-4 * radius / ARC).powf(1.0 / 6.0).max(1.0) * span.abs() / FRAC_PI_2;
    let count = parts.ceil().max(1.0) as usize;
    let turn = span / count as f64;
    let center = Vec3::from(*center);
    let x = Vec3::from(*reference);
    let y = cross(Vec3::from(*axis), x);
    let reach = 4.0 / 3.0 * (turn / 4.0).tan();
    let on = |angle: f64| center + (x * angle.cos() + y * angle.sin()) * *radius;
    let along = |angle: f64| (y * angle.cos() - x * angle.sin()) * (*radius * reach);
    let plain = |p: Vec3| [p.x, p.y, p.z, 1.0];
    // Equal parts run on smoothly, so the points between them need not be control points.
    let mut points = vec![plain(on(*start))];
    let mut knots = vec![0.0; 4];
    for part in 0..count {
        let (from, to) = (start + turn * part as f64, start + turn * (part + 1) as f64);
        points.push(plain(on(from) + along(from)));
        points.push(plain(on(to) - along(to)));
        if part + 1 < count {
            knots.extend([(part + 1) as f64; 2]);
        }
    }
    points.push(plain(on(*end)));
    knots.extend([count as f64; 4]);
    SweepCurve::Nurbs {
        degree: 3,
        points,
        knots,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn far(a: Vec3, b: Vec3) -> f64 {
        magnitude(a - b)
    }

    #[test]
    fn a_spline_stands_for_an_arc_within_the_tolerance() {
        for (radius, end) in [(5.0, 6.0), (250.0, FRAC_PI_2), (0.1, 0.01)] {
            let arc = SweepCurve::Arc {
                center: [1.0, 2.0, 3.0],
                axis: [0.0, 0.0, 1.0],
                reference: [1.0, 0.0, 0.0],
                radius,
                start: 0.0,
                end,
            };
            let spline = without_arcs(&arc);
            for k in 0..=1000 {
                let at = eval_sweep_curve(&spline, f64::from(k) / 1000.0).0;
                let off = far(at, Vec3::new(1.0, 2.0, 3.0)) - radius;
                assert!(off.abs() < 2.0 * ARC, "{off} off a radius of {radius}");
            }
            for s in [0.0, 1.0] {
                assert!(far(eval_sweep_curve(&spline, s).0, eval_sweep_curve(&arc, s).0) < 1e-12);
            }
        }
    }

    #[test]
    fn the_parts_of_a_curve_make_the_whole() {
        let spline = SweepCurve::Nurbs {
            degree: 3,
            points: vec![
                [0.0, 0.0, 0.0, 1.0],
                [1.0, 3.0, 0.0, 2.0],
                [4.0, 3.0, 5.0, 0.5],
                [6.0, -1.0, 2.0, 1.0],
                [9.0, 0.0, 0.0, 1.5],
                [9.0, 4.0, 0.0, 1.0],
            ],
            knots: vec![0.0, 0.0, 0.0, 0.0, 1.0, 2.0, 4.0, 4.0, 4.0, 4.0],
        };
        // The middle of one is a knot already.
        let mut even = spline.clone();
        if let SweepCurve::Nurbs { knots, .. } = &mut even {
            knots[5] = 3.0;
        }
        for (curve, cut) in [(&spline, 0.5), (&even, 0.5), (&spline, 0.3), (&even, 0.8)] {
            let [head, tail] = cut_in_two(curve, cut);
            for k in 0..=20 {
                let s = f64::from(k) / 20.0;
                for (part, at) in [(&head, cut * s), (&tail, cut + (1.0 - cut) * s)] {
                    let gap = far(eval_sweep_curve(part, s).0, eval_sweep_curve(curve, at).0);
                    assert!(gap < 1e-9, "{gap} at {at}");
                }
            }
        }
    }
}
