//! Steps that make surfaces: bodies of faces with open edges, which hold no material.

use solidcore_ops::sweep::{Curve as SweepCurve, DraftCorner, extrude, revolve};
use solidcore_record::{Loop2, Plane, Seg2, Vec2, Vec3};

use crate::model::{at, is_surface};

use super::math::{cross, dot, rotate_plane, unit};
use super::naming::{edge_samples, face_candidates, finish_surface};
use super::profile::{
    CurveSide, Side, merge_curve_arcs, nearest_on_curve, reverse_seg2, seg_point,
};
use super::revolve::crosses_axis;
use super::steps::{
    ExtrudeDirection, Operation, Step, SurfaceExtrusionStep, SurfaceRevolutionStep,
};
use super::{BodyId, BodyKind, ModelBody, Part};
use crate::move_copy::MoveObject;
use crate::pattern::PatternObject;
use crate::remove::RemovePick;
use crate::thread::ThreadOperation;

/// How far apart, in mm, the ends of curves that join may be.
const JOIN: f64 = 1e-3;

impl Part {
    /// Refuses a step that would change a surface as if it were a solid. Surfaces can be moved,
    /// scaled, copied and removed whole; their edges and faces can place other geometry.
    ///
    /// A flat pattern follows its part, so nothing changes or copies one.
    pub(super) fn check_solids(&self, step: &Step) -> Result<(), String> {
        if !self.flat_patterns.is_empty()
            && let Some(id) = moved_or_cut(step)
                .into_iter()
                .chain(changed_solids(step))
                .find(|id| self.flat_patterns.contains_key(id))
        {
            return Err(format!(
                "Body #{id} is a flat pattern. Change the part that it is made from."
            ));
        }
        let surface = changed_solids(step).into_iter().find(|&id| {
            self.bodies
                .iter()
                .any(|body| body.id == id && body.kind == BodyKind::Surface)
        });
        match surface {
            Some(id) => Err(format!(
                "Body #{id} is a surface. This operation works on solids only."
            )),
            None => Ok(()),
        }
    }

    /// The bodies a Mirror or a pattern would make or change, for a preview.
    pub fn preview_copies(&self, step: &Step) -> Result<Vec<ModelBody>, String> {
        self.check_solids(step)?;
        Ok(match step {
            Step::Mirror(step) => self.mirror(step)?.into_bodies(),
            Step::RectangularPattern(step) => self.rectangular_pattern(step)?.into_bodies(),
            Step::CircularPattern(step) => self.circular_pattern(step)?.into_bodies(),
            Step::PathPattern(step) => self.path_pattern(step)?.into_bodies(),
            _ => return Err("This step makes no copies.".into()),
        })
    }

    /// The walls straight over a chain of sketch curves. Each is named by its curve
    /// (`side:<curve>`), as a wall of a solid is, and its open edges by where they are on it:
    /// `start` and `end` as the ends of a solid extrusion, `from` and `to` where the chain
    /// stops at the first or the last point of the curve.
    pub(super) fn extrude_surface(&self, step: SurfaceExtrusionStep) -> Result<ModelBody, String> {
        let depth2 = match step.direction {
            ExtrudeDirection::One => 0.0,
            ExtrudeDirection::Two => step.depth2,
            ExtrudeDirection::Symmetric => step.depth,
        };
        if !step.depth.is_finite()
            || !depth2.is_finite()
            || step.depth < 0.0
            || depth2 < 0.0
            || (step.depth == 0.0 && depth2 == 0.0)
        {
            return Err("At least one extrusion distance must be positive.".into());
        }
        if !step.offset.is_finite() {
            return Err("Extrusion offset must be finite.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let sketch = self.profile_plane(step.support.as_ref(), step.plane, &[])?;
        let normal = cross(sketch.x, sketch.y);
        let plane = Plane {
            origin: sketch.origin + normal * step.offset,
            ..sketch
        };
        let curves: Vec<CurveSide> = step.curves.into_iter().map(merge_curve_arcs).collect();
        let chain = chain(&curves, "extrude")?;

        let sign = if step.reverse { -1.0 } else { 1.0 };
        let [end, start] = [sign * step.depth, -sign * depth2];
        let base = Plane {
            origin: plane.origin + normal * start,
            ..plane
        };
        let profile = placed(&chain.segments(&curves), &base)?;
        let along = normal * sign;
        let body = extrude(
            &profile,
            [along.x, along.y, along.z],
            step.depth + depth2,
            0.0,
            DraftCorner::Tangent,
            false,
        )
        .map_err(at("Extrude curves"))?;

        let point =
            |at: Vec2, level: f64| plane.origin + plane.x * at.x + plane.y * at.y + normal * level;
        let mut borders: Vec<(String, Vec3)> = Vec::new();
        for segment in curves.iter().flat_map(|curve| &curve.segments) {
            let middle = seg_point(segment, 0.5);
            borders.push(("start".into(), point(middle, start)));
            borders.push(("end".into(), point(middle, end)));
        }
        for stop in chain.stops.iter().flatten() {
            let [from, to] = ends(&curves[stop.curve]);
            let (name, at) = if stop.last {
                ("to", to)
            } else {
                ("from", from)
            };
            borders.push((name.into(), point(at, 0.5 * (start + end))));
        }
        let (lines, others): (Vec<CurveSide>, Vec<CurveSide>) =
            curves.iter().cloned().partition(|curve| {
                curve
                    .segments
                    .iter()
                    .all(|segment| matches!(segment, Seg2::Line { .. }))
            });
        let sides: Vec<Side> = lines.iter().filter_map(CurveSide::line).collect();
        let candidates = face_candidates(plane, end, &sides).split_off(2);
        let mut body = finish_surface(step.id.into(), body, None, step.id, &candidates, &borders)?;
        body.name_curve_walls(step.id, plane, &others, &lines)?;
        Ok(body)
    }

    /// The walls a chain of sketch curves sweeps about an axis. The names are those of
    /// [`Self::extrude_surface`]: `start` and `end` are the open edges where a turn that is not
    /// whole begins and stops.
    pub(super) fn revolve_surface(&self, step: SurfaceRevolutionStep) -> Result<ModelBody, String> {
        if !step.start_angle.is_finite()
            || !step.sweep_angle.is_finite()
            || !(1e-6..=360.0).contains(&step.sweep_angle)
        {
            return Err("The revolution must sweep more than 0° and at most 360°.".into());
        }
        if !step.profile.is_empty() {
            return self.revolve_spatial(step);
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &[])?;
        let (origin, axis) = self.revolution_axis(step.axis, plane)?;
        let normal = cross(plane.x, plane.y);
        let radial = cross(axis, normal);
        let curves: Vec<CurveSide> = step.curves.into_iter().map(merge_curve_arcs).collect();
        let chain = chain(&curves, "revolve")?;
        let segments = chain.segments(&curves);
        if crosses_axis(
            &Loop2 {
                segs: segments.clone(),
            },
            plane,
            origin,
            radial,
        ) {
            return Err(
                "The axis cannot cross the curves. Move the axis or choose other curves.".into(),
            );
        }
        let point = |at: Vec2| plane.origin + plane.x * at.x + plane.y * at.y;
        let away = |at: Vec2| dot(point(at) - origin, radial);
        // A line on the axis sweeps no wall.
        if curves.iter().any(|curve| {
            curve.segments.iter().all(|segment| {
                [0.0, 0.5, 1.0]
                    .iter()
                    .all(|&t| away(seg_point(segment, t)).abs() <= JOIN)
            })
        }) {
            return Err("A curve to revolve lies on the axis. Leave it out.".into());
        }

        let (start, sweep) = (step.start_angle.to_radians(), step.sweep_angle.to_radians());
        let turned = |angle: f64| rotate_plane(plane, origin, axis, angle);
        let body = revolve(
            &placed(&segments, &turned(start))?,
            origin.into(),
            axis.into(),
            sweep,
            false,
        )
        .map_err(at("Revolve curves"))?;
        if !is_surface(&body)? {
            return Err("These curves close into a solid. Revolve their profile in Model.".into());
        }

        let on = |plane: Plane, at: Vec2| plane.origin + plane.x * at.x + plane.y * at.y;
        let mut borders: Vec<(String, Vec3)> = Vec::new();
        if step.sweep_angle < 360.0 {
            for segment in &segments {
                let middle = seg_point(segment, 0.5);
                borders.push(("start".into(), on(turned(start), middle)));
                borders.push(("end".into(), on(turned(start + sweep), middle)));
            }
        }
        for stop in chain.stops.iter().flatten() {
            let [from, to] = ends(&curves[stop.curve]);
            let (name, at) = if stop.last {
                ("to", to)
            } else {
                ("from", from)
            };
            borders.push((name.into(), on(turned(start + 0.5 * sweep), at)));
        }

        // A line square to the axis sweeps a flat ring, which its plane names.
        let across = turned(start);
        let ring_x = cross(axis, cross(across.x, across.y));
        let rings: Vec<(String, Plane)> = curves
            .iter()
            .filter_map(|curve| {
                let side = curve.line()?;
                let [a, b] = [point(side.a), point(side.b)];
                let along = unit(b - a)?;
                (dot(along, axis).abs() <= 1e-9).then(|| {
                    let frame = Plane {
                        origin: origin + axis * dot(axis, a - origin),
                        x: ring_x,
                        y: cross(axis, ring_x),
                    };
                    (format!("side:{}", curve.id), frame)
                })
            })
            .collect();
        let mut body = finish_surface(step.id.into(), body, None, step.id, &rings, &borders)?;

        // Turned back about the axis, the edges round a wall lie on the curve it was swept by.
        let side = segments
            .iter()
            .map(|segment| away(seg_point(segment, 0.5)))
            .max_by(|a, b| a.abs().total_cmp(&b.abs()))
            .map_or(1.0, f64::signum);
        let back = |at: Vec3| {
            let along = dot(at - origin, axis);
            let off = at - origin - axis * along;
            let at = origin + axis * along + radial * (side * dot(off, off).sqrt()) - plane.origin;
            Vec2::new(dot(at, plane.x), dot(at, plane.y))
        };
        let (record, _) = body
            .solid
            .body
            .to_record()
            .map_err(at("Read revolved faces"))?;
        let tolerance = record.tolerance.max(1e-5) * 10.0;
        let mut walls = Vec::new();
        for index in body.unnamed_faces(step.id, &record) {
            let samples: Vec<Vec2> = edge_samples(&record, &record.faces[index])
                .into_iter()
                .map(back)
                .collect();
            if samples.is_empty() {
                continue;
            }
            let mut holding = curves.iter().enumerate().filter_map(|(curve, side)| {
                let mut along = 0.0;
                for &sample in &samples {
                    let (distance, at) = nearest_on_curve(&side.segments, sample);
                    if distance > tolerance {
                        return None;
                    }
                    along += at;
                }
                Some((curve, along / samples.len() as f64))
            });
            if let (Some((curve, at)), None) = (holding.next(), holding.next()) {
                walls.push((index, curve, at));
            }
        }
        let ids: Vec<&str> = curves.iter().map(|curve| curve.id.as_str()).collect();
        body.name_walls(step.id, walls, &ids);
        Ok(body)
    }
}

/// A curve in a chain, run from its last point to its first when `reversed`.
struct Link {
    curve: usize,
    reversed: bool,
}

/// Where a chain stops: at the last point of a curve, or at its first.
pub(super) struct Stop {
    pub(super) curve: usize,
    pub(super) last: bool,
}

pub(super) struct Chain {
    links: Vec<Link>,
    /// Its two ends; none of a closed chain.
    pub(super) stops: Option<[Stop; 2]>,
}

impl Chain {
    /// The segments of its curves in the order and the way it runs.
    pub(super) fn segments(&self, curves: &[CurveSide]) -> Vec<Seg2> {
        self.walk(curves).map(|(_, _, segment)| segment).collect()
    }

    /// As [`Self::segments`], each with its curve and its place in that curve.
    pub(super) fn walk<'a>(
        &'a self,
        curves: &'a [CurveSide],
    ) -> impl Iterator<Item = (&'a CurveSide, usize, Seg2)> {
        self.links.iter().flat_map(move |link| {
            let curve = &curves[link.curve];
            let count = curve.segments.len();
            (0..count).map(move |place| {
                if link.reversed {
                    let place = count - 1 - place;
                    (curve, place, reverse_seg2(curve.segments[place]))
                } else {
                    (curve, place, curve.segments[place])
                }
            })
        })
    }
}

pub(super) fn placed(segments: &[Seg2], plane: &Plane) -> Result<Vec<SweepCurve>, String> {
    segments
        .iter()
        .map(|segment| SweepCurve::from_seg2(segment, plane))
        .collect::<Option<_>>()
        .ok_or_else(|| "A curve of the sketch could not be read.".into())
}

pub(super) fn ends(curve: &CurveSide) -> [Vec2; 2] {
    let first = curve.segments.first();
    let last = curve.segments.last();
    [
        first.map_or(Vec2::default(), |segment| seg_point(segment, 0.0)),
        last.map_or(Vec2::default(), |segment| seg_point(segment, 1.0)),
    ]
}

/// The one chain `curves` join in end to end. It runs the way its first curve does, so
/// the sides of the surface do not swap when curves are added to it. `act` is what the
/// operation does to them, for the messages.
pub(super) fn chain(curves: &[CurveSide], act: &str) -> Result<Chain, String> {
    if curves.is_empty() || curves.iter().any(|curve| curve.segments.is_empty()) {
        return Err(format!("Choose sketch curves to {act}."));
    }
    let apart = || format!("The curves to {act} must join end to end in one chain.");
    let ends: Vec<[Vec2; 2]> = curves.iter().map(ends).collect();
    let near = |a: Vec2, b: Vec2| (a.x - b.x).hypot(a.y - b.y) <= JOIN;
    // The other curve ends at an end of a curve.
    let joined = |curve: usize, last: bool| -> Vec<(usize, bool)> {
        let at = ends[curve][usize::from(last)];
        (0..curves.len())
            .flat_map(|other| [(other, false), (other, true)])
            .filter(|&(other, end)| {
                (other, end) != (curve, last) && near(ends[other][usize::from(end)], at)
            })
            .collect()
    };
    // Goes on from an end of the first curve until the chain stops or comes round to it.
    let follow = |last: bool| -> Result<(Vec<Link>, Option<Stop>), String> {
        let mut links = Vec::new();
        let mut at = (0, last);
        loop {
            match joined(at.0, at.1).as_slice() {
                [] => {
                    let stop = Stop {
                        curve: at.0,
                        last: at.1,
                    };
                    return Ok((links, Some(stop)));
                }
                [(0, _)] => return Ok((links, None)),
                &[(next, end)] => {
                    links.push(Link {
                        curve: next,
                        reversed: end,
                    });
                    at = (next, !end);
                }
                _ => return Err(format!("The curves to {act} must not branch.")),
            }
        }
    };
    let (after, finish) = follow(true)?;
    let mut links = vec![Link {
        curve: 0,
        reversed: false,
    }];
    let mut stops = None;
    if let Some(finish) = finish {
        let (before, Some(begin)) = follow(false)? else {
            return Err(apart());
        };
        links = before
            .into_iter()
            .rev()
            .map(|link| Link {
                reversed: !link.reversed,
                ..link
            })
            .chain(links)
            .collect();
        stops = Some([begin, finish]);
    }
    links.extend(after);
    if links.len() != curves.len() {
        return Err(apart());
    }
    Ok(Chain { links, stops })
}

/// The bodies `step` moves, copies or cuts, whether solids or surfaces.
fn moved_or_cut(step: &Step) -> Vec<BodyId> {
    match step {
        Step::Flange(step) => step.edges.iter().map(|pick| pick.body).collect(),
        Step::TabSlot(step) => (step.joints.iter())
            .flat_map(|joint| {
                [
                    Some(joint.edge.body),
                    joint.wall.as_ref().map(|wall| wall.body),
                ]
            })
            .flatten()
            .collect(),
        Step::CrossSlot(step) => step.bodies.clone(),
        Step::Bend(step) => step.body.into_iter().collect(),
        Step::FlatPattern(step) => vec![step.face.body],
        Step::Unfold(step) => vec![step.face.body],
        Step::Fillet(step) => step.edges.iter().map(|pick| pick.body).collect(),
        Step::Chamfer(step) => step.edges.iter().map(|pick| pick.body).collect(),
        Step::SplitBody(step) => step.bodies.clone(),
        Step::Scale(step) => step.bodies.clone(),
        Step::Move(step) => step.bodies.clone(),
        Step::Mirror(step) => step.bodies.clone(),
        Step::RectangularPattern(step) => step.bodies.clone(),
        Step::CircularPattern(step) => step.bodies.clone(),
        Step::PathPattern(step) => step.bodies.clone(),
        _ => Vec::new(),
    }
}

/// The bodies `step` changes or combines as solids.
fn changed_solids(step: &Step) -> Vec<BodyId> {
    let target = |operation: Operation, target: Option<BodyId>| {
        target
            .filter(|_| !matches!(operation, Operation::New))
            .into_iter()
            .collect::<Vec<_>>()
    };
    let copies = |object: PatternObject,
                  bodies: &[BodyId],
                  faces: &[super::FacePick],
                  operation: Operation,
                  to: Option<BodyId>| {
        match object {
            PatternObject::Bodies if matches!(operation, Operation::New) => Vec::new(),
            PatternObject::Bodies => bodies.iter().copied().chain(to).collect(),
            PatternObject::Faces => faces.iter().map(|pick| pick.body).collect(),
            PatternObject::Features => Vec::new(),
        }
    };
    match step {
        Step::NativeImport { .. }
        | Step::ContourFlange(_)
        | Step::Flange(_)
        | Step::TabSlot(_)
        | Step::CrossSlot(_)
        | Step::Bend(_)
        | Step::FlatPattern(_)
        | Step::Unfold(_)
        | Step::Refold(_)
        | Step::SurfaceExtrusion(_)
        | Step::SurfaceRevolution(_)
        | Step::Patch(_)
        | Step::Ruled(_)
        | Step::SurfaceLoft(_)
        | Step::SurfaceSweep(_)
        | Step::Stitch(_)
        | Step::Unstitch(_)
        | Step::ReverseNormal(_)
        | Step::Trim(_)
        | Step::Extend(_)
        | Step::Untrim(_)
        | Step::OffsetSurface(_)
        | Step::Fillet(_)
        | Step::Chamfer(_)
        | Step::SplitBody(_)
        | Step::Scale(_) => Vec::new(),
        Step::Thicken(step) => target(step.operation, step.target),
        Step::BoundaryFill(step) => target(step.operation, step.target),
        Step::Extrusion(step) => target(step.operation, step.target),
        Step::Revolution(step) => target(step.operation, step.target),
        Step::Loft(step) => target(step.operation, step.target),
        Step::Sweep(step) => target(step.operation, step.target),
        Step::Primitive(step) => target(step.operation, step.target),
        Step::Pipe(step) => target(step.operation, step.target),
        Step::Emboss(step) => vec![step.target],
        Step::Pull(step) => step.faces.iter().map(|pick| pick.body).collect(),
        Step::Shell(step) => vec![step.target],
        Step::Hole(step) => vec![step.target],
        Step::Thread(ThreadOperation::Multiple { targets, .. }) => {
            targets.iter().map(|target| target.target).collect()
        }
        Step::Thread(ThreadOperation::Single(step)) => vec![step.target],
        Step::Draft(step) => vec![step.target],
        Step::Move(step) => match step.object {
            MoveObject::Bodies => Vec::new(),
            MoveObject::Faces => step.faces.iter().map(|pick| pick.body).collect(),
        },
        Step::Mirror(step) => copies(
            step.object,
            &step.bodies,
            &step.faces,
            step.operation,
            step.target,
        ),
        Step::RectangularPattern(step) => copies(
            step.object,
            &step.bodies,
            &step.faces,
            step.operation,
            step.target,
        ),
        Step::CircularPattern(step) => copies(
            step.object,
            &step.bodies,
            &step.faces,
            step.operation,
            step.target,
        ),
        Step::PathPattern(step) => copies(
            step.object,
            &step.bodies,
            &step.faces,
            step.operation,
            step.target,
        ),
        Step::Remove(step) => step
            .selection
            .iter()
            .filter_map(|pick| match pick {
                RemovePick::Face { body, .. } => Some(*body),
                RemovePick::Body { .. } => None,
            })
            .collect(),
        Step::Combine(step) => step.tools.iter().copied().chain([step.target]).collect(),
        Step::CellGrid(step) => step.targets.clone(),
        Step::Union { target, source, .. } => vec![*target, *source],
    }
}
