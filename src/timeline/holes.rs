//! Holes and threads.

use std::collections::HashSet;

use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::history::{Made, recorded_into};
use solidcore_ops::{Body, BooleanOp, Error};
use solidcore_record::brep::{Curve, Loop};
use solidcore_record::{Plane, Vec2, Vec3};

use crate::hole::{self, HolePosition, HoleStep, MISSING_HOLE_REFERENCE};
use crate::model::at;
use crate::thread::{
    self, LocatedThreadGuide, MISSING_THREAD_REFERENCE, ThreadFace, ThreadSpan, ThreadStep,
    ThreadStock,
};

use super::axes::{FaceAxis, populate_axis_boundaries};
use super::math::{cross, dot, magnitude};
use super::naming::{finish_body, oriented_face};
use super::projection::straight_edge_points;
use super::revolve::RevolvedSide;
use super::steps::{FaceKey, Operation};
use super::{BodyId, ModelBody, Part};

impl Part {
    pub(crate) fn thread_face(&self, target: BodyId, face: &FaceKey) -> Result<ThreadFace, String> {
        let source = self.body(target).map_err(|_| MISSING_THREAD_REFERENCE)?;
        let keys = source.face_keys();
        let mut indices = keys
            .iter()
            .enumerate()
            .filter_map(|(index, key)| (key.as_ref() == Some(face)).then_some(index));
        let index = indices.next().ok_or(MISSING_THREAD_REFERENCE)?;
        if indices.next().is_some() {
            return Err(MISSING_THREAD_REFERENCE.into());
        }
        let base = &source.solid.body;
        let (record, order) = base.to_record().map_err(at("Read the thread wall"))?;
        ThreadFace::measure(base, &record, &order, index, &source.edge_keys(&record))
    }

    fn thread_span(&self, step: &ThreadStep) -> Result<(ThreadSpan, ThreadStock), String> {
        let support = self.thread_face(step.target, &step.face)?;
        let (span, stock) = support.span(step)?;
        thread::check_span(&span, stock.threaded_radii(span.length))?;
        Ok((span, stock))
    }

    pub(crate) fn threads(
        &self,
        steps: &[ThreadStep],
    ) -> Result<(Vec<LocatedThreadGuide>, Vec<ModelBody>), String> {
        #[derive(Default)]
        struct ThreadTools {
            sizing: Vec<(Body, BooleanOp)>,
            grooves: Vec<Body>,
        }

        let feature = steps
            .first()
            .ok_or("Select at least one wall for Thread.")?
            .id;
        let mut seen = HashSet::new();
        let mut guides = Vec::with_capacity(steps.len());
        let mut prepared = Vec::with_capacity(steps.len());
        let mut groups = std::collections::BTreeMap::<BodyId, ThreadTools>::new();
        for step in steps {
            if !seen.insert((step.target, &step.face)) {
                return Err("A thread face can only be selected once.".into());
            }
            let (guide, stock) = self.thread_span(step)?;
            prepared.push((step, guide, stock));
            guides.push(LocatedThreadGuide {
                body: step.target,
                guide,
            });
        }
        for (step, guide, stock) in prepared {
            let group = groups.entry(step.target).or_default();
            group
                .sizing
                .extend(thread::sizing_tools(&guide, step.profile, &stock)?);
            if step.modeled {
                group
                    .grooves
                    .push(thread::bounded_groove(&guide, step.profile)?);
            }
        }
        let mut updated = Vec::with_capacity(groups.len());
        for (id, ThreadTools { sizing, grooves }) in groups {
            if sizing.is_empty() && grooves.is_empty() {
                continue;
            }
            let source = self.body(id)?;
            let base = &source.solid.body;
            let (_, order) = base.to_record().map_err(at("Read the thread target"))?;
            // Finish preparing every wall's diameter before cutting any helical grooves.
            let (additions, reductions): (Vec<_>, Vec<_>) = sizing
                .into_iter()
                .partition(|(_, operation)| matches!(operation, BooleanOp::Union));
            let (body, history) = recorded_into(base, &order, Made::Plain, || {
                let mut target = base.copy()?;
                for (tool, operation) in additions.into_iter().chain(reductions) {
                    target = boolean(target, tool, operation)?.ok_or(Error::Empty)?;
                }
                for groove in grooves {
                    target = boolean(target, groove, BooleanOp::Subtract)?.ok_or(Error::Empty)?;
                }
                Ok(target)
            })
            .map_err(at("Cut the thread"))?;
            updated.push(finish_body(
                id,
                body,
                Some((source, &history)),
                feature,
                &[],
            )?);
        }
        Ok((guides, updated))
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn thread_guides(&self, body: BodyId) -> Vec<ThreadSpan> {
        self.cosmetic_threads
            .iter()
            .filter(|step| step.target == body)
            .filter_map(|step| {
                let support = self.thread_face(step.target, &step.face).ok()?;
                let (mut span, stock) = support.span(step).ok()?;
                let radii = stock.threaded_radii(span.length);
                span.crest_radius = radii[0];
                span.slope = (radii[1] - radii[0]) / span.length;
                Some(span)
            })
            .collect()
    }

    pub(crate) fn hole(&self, step: &HoleStep) -> Result<ModelBody, String> {
        let source = self.body(step.target)?;
        let face_index = source
            .face_keys()
            .iter()
            .position(|key| key.as_ref() == Some(&step.face))
            .ok_or(MISSING_HOLE_REFERENCE)?;
        let face = source.faces[face_index]
            .clone()
            .or_else(|| source.face_axes[face_index].as_ref()?.planar_face())
            .ok_or(MISSING_HOLE_REFERENCE)?;
        let frame = face.frame;
        let world = |uv: Vec2| frame.origin + frame.x * uv.x + frame.y * uv.y;
        let local = |point: Vec3| {
            Vec2::new(
                dot(point - frame.origin, frame.x),
                dot(point - frame.origin, frame.y),
            )
        };
        let base = &source.solid.body;
        let (record, order) = base.to_record().map_err(at("Read Hole input"))?;
        let centers = match &step.position {
            HolePosition::Face {
                center,
                references,
                anchor,
            } => {
                let keys = source.edge_keys(&record);
                let lines = references
                    .iter()
                    .map(|reference| {
                        let index = keys
                            .iter()
                            .position(|key| key.as_ref() == Some(&reference.edge))
                            .ok_or(MISSING_HOLE_REFERENCE)?;
                        let edge = &record.edges[index];
                        if !edge
                            .uses
                            .iter()
                            .any(|usage| usage.face as usize == face_index)
                        {
                            return Err(MISSING_HOLE_REFERENCE);
                        }
                        let [a, b] =
                            straight_edge_points(&record, edge).ok_or(MISSING_HOLE_REFERENCE)?;
                        let a = local(a);
                        let b = local(b);
                        let len = (b.x - a.x).hypot(b.y - a.y);
                        if len <= 1e-8
                            || !reference.distance.is_finite()
                            || reference.distance < 0.0
                            || !reference.normal.x.is_finite()
                            || !reference.normal.y.is_finite()
                        {
                            return Err("Invalid Hole reference distance or direction.");
                        }
                        let mut normal = Vec2::new((a.y - b.y) / len, (b.x - a.x) / len);
                        if normal.x * reference.normal.x + normal.y * reference.normal.y < 0.0 {
                            normal = normal * -1.0;
                        }
                        Ok((normal, a.x * normal.x + a.y * normal.y + reference.distance))
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                let center = anchor.map_or(*center, local);
                vec![(
                    "center",
                    world(hole::reference_center(center, &lines)?),
                    anchor.is_some(),
                )]
            }
            HolePosition::Points { sites } => sites
                .iter()
                .map(|site| (site.key.as_str(), world(local(site.point)), true))
                .collect(),
        };
        let mut seen = HashSet::new();
        if centers.is_empty()
            || centers
                .iter()
                .any(|(key, point, _)| key.is_empty() || !point.is_finite() || !seen.insert(*key))
        {
            return Err("Select distinct points on the Hole entry face.".into());
        }
        let (min, max) = base.bounds().map_err(at("Measure Hole target"))?;
        let lead = (record.tolerance * 32.0).max(1e-4);
        let mut tools = Vec::with_capacity(centers.len());
        let mut profiles = Vec::with_capacity(centers.len());
        for (key, point, snapped) in centers {
            if profiles
                .iter()
                .any(|(_, other, _, _)| magnitude(point - *other) <= record.tolerance.max(1e-7))
            {
                return Err(
                    "Two Hole centers coincide. Select a distinct point for each hole.".into(),
                );
            }
            let (entry, axis) = hole_entry(base, &order, face_index, frame, point, step, snapped)?;
            let corner = Vec3::new(
                if axis.x >= 0.0 { max[0] } else { min[0] },
                if axis.y >= 0.0 { max[1] } else { min[1] },
                if axis.z >= 0.0 { max[2] } else { min[2] },
            );
            let profile = step.profile(dot(axis, corner - point) + lead, lead)?;
            if step.thread_depth.is_some() || !matches!(step.seat, hole::HoleSeat::Simple) {
                let probe = lead / 4.0;
                let exit = base
                    .fire_ray(&order, (entry + axis * probe).into(), axis.into())
                    .map_err(at("Measure Hole material depth"))?;
                let available = exit.map_or(0.0, |hit| probe + hit.distance);
                step.check_material_depth(&profile, available, record.tolerance.max(1e-7))?;
            }
            tools.push(hole::cutter(&profile, point, frame.x, axis)?);
            profiles.push((key, point, axis, profile));
        }
        let tool = union_all(tools).map_err(at("Combine Hole cutters"))?;
        let mut result =
            self.finish_feature(step.id, Operation::Cut, Some(step.target), tool, &[])?;
        result.name_hole_faces(step.id, frame, &profiles)?;
        Ok(result)
    }
}

impl ModelBody {
    pub(super) fn cosmetic_thread(
        &self,
        mut step: ThreadStep,
        guide: &ThreadSpan,
    ) -> Option<ThreadStep> {
        let body = &self.solid.body;
        let (record, order) = body.to_record().ok()?;
        let edges = self.edge_keys(&record);
        let tolerance = (record.tolerance * 4.0).max(step.profile.pitch * 1e-4);
        // Diameter changes can replace the selected wall and its rims in the B-rep.
        let (face, support, reverse, offset) =
            self.face_keys()
                .into_iter()
                .enumerate()
                .find_map(|(index, face)| {
                    let face = face?;
                    let support = ThreadFace::measure(body, &record, &order, index, &edges).ok()?;
                    let (reverse, offset) = support.locate_span(guide, tolerance)?;
                    Some((face, support, reverse, offset))
                })?;
        let length = dot(support.ends[1] - support.ends[0], guide.axis).abs();
        step.face = face;
        step.start_edge = support.edge_keys[usize::from(reverse)].first().cloned();
        step.reverse = reverse;
        step.offset = offset;
        step.length = Some(guide.length.min(length - offset));
        Some(step)
    }

    fn name_hole_faces(
        &mut self,
        feature: u32,
        frame: Plane,
        profiles: &[(&str, Vec3, Vec3, Vec<(Vec2, &str)>)],
    ) -> Result<(), String> {
        let (record, order) = self.solid.body.to_record().map_err(at("Read Hole faces"))?;
        let tolerance = record.tolerance.max(1e-5);
        for (site, center, axis, profile) in profiles {
            let mut sides = Vec::new();
            let mut levels = Vec::new();
            for segment in profile.windows(2).skip(1) {
                let [(a, kind), (b, _)] = segment else {
                    continue;
                };
                let role = format!("hole:{site}:{kind}");
                if a.y == b.y {
                    if a.y > 0.0 {
                        levels.push((a.y, role));
                    }
                } else {
                    sides.push(RevolvedSide {
                        role,
                        radii: [a.x, b.x],
                        span: [a.y, b.y],
                        tapered: Some((a.x - b.x).abs() > tolerance),
                    });
                }
            }
            self.name_revolution_faces_in_record(&record, feature, *center, *axis, &sides, &[]);
            for (index, face) in record.faces.iter().enumerate() {
                let Some(entry) = self.face_axes[index]
                    .as_ref()
                    .filter(|entry| entry.key.feature == feature && entry.planar)
                else {
                    continue;
                };
                if !face
                    .loops
                    .iter()
                    .filter_map(|ring| match ring {
                        Loop::Edges { edges } => Some(edges),
                        _ => None,
                    })
                    .flatten()
                    .any(|link| match &record.edges[link.edge as usize].curve {
                        Curve::Circle { frame, .. } => {
                            magnitude(cross(*axis, Vec3::from(frame.origin) - *center)) <= tolerance
                        }
                        _ => false,
                    })
                {
                    continue;
                }
                let Some((level, role)) = levels.iter().find(|(level, _)| {
                    (dot(*axis, entry.origin - *center) - level).abs() <= tolerance
                }) else {
                    continue;
                };
                let key = FaceKey {
                    feature,
                    role: role.clone(),
                };
                let named = oriented_face(
                    &self.solid.body,
                    &order,
                    index,
                    key,
                    Plane {
                        origin: *center + *axis * *level,
                        ..frame
                    },
                )?;
                if let Some(named) = named {
                    self.face_axes[index] = Some(FaceAxis::from(&named));
                    self.faces[index] = Some(named);
                }
            }
        }
        for (axis, named) in self.face_axes.iter_mut().zip(&self.edge_faces) {
            if let (Some(axis), Some(key)) = (axis, named) {
                if key.feature == feature {
                    axis.key = key.clone();
                }
            }
        }
        populate_axis_boundaries(&record, &mut self.face_axes);
        Ok(())
    }
}

fn hole_entry(
    body: &Body,
    order: &solidcore_ops::Order,
    face: usize,
    frame: Plane,
    center: Vec3,
    step: &HoleStep,
    snapped: bool,
) -> Result<(Vec3, Vec3), String> {
    let normal = |point: Vec3| {
        body.face_normal_at_point(order, face, point.into())
            .map_err(at("Find Hole entry normal"))
    };
    if let Some(normal) = normal(center)? {
        return Ok((center, Vec3::from(normal.value) * -1.0));
    }
    if snapped {
        // A snap at the center of a round opening can still cut the surrounding entry face.
        let diameter = match step.seat {
            hole::HoleSeat::Simple => step.diameter,
            hole::HoleSeat::Counterbore { diameter, .. }
            | hole::HoleSeat::Countersink { diameter, .. } => diameter,
        };
        for fraction in [0.96, 0.72, 0.4] {
            for i in 0..16 {
                let angle = std::f64::consts::TAU * f64::from(i) / 16.0;
                let radial = frame.x * angle.cos() + frame.y * angle.sin();
                let point = center + radial * (diameter * fraction / 2.0);
                if let Some(normal) = normal(point)? {
                    return Ok((point, Vec3::from(normal.value) * -1.0));
                }
            }
        }
    }
    Err("The Hole must enter material on the selected face.".into())
}
