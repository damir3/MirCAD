//! Rectangular, circular and path patterns.

use std::collections::HashSet;

use solidcore_ops::sweep::Curve as SweepCurve;
use solidcore_record::brep::Brep;
use solidcore_record::{Plane, Vec3};

use crate::model::at;
use crate::pattern::{
    CircularAxis, CircularPatternStep, GlobalAxis, PathPatternStep, PatternAxis, PatternObject,
    RectangularPatternStep, SampledPath, circular_pattern_transforms, path_pattern_transforms,
    pattern_faces_on_body_with_transforms, pattern_offsets, perpendicular_axis,
};

use super::axes::surface_axis;
use super::math::{cross, dot, magnitude, rodrigues, unit};
use super::naming::finish_body;
use super::projection::straight_edge_points;
use super::steps::{FaceKey, FacePick, Operation, SweepPathItem};
use super::sweep::{assemble_sweep_path, eval_sweep_curve, reverse_sweep_curve, sweep_curve_ends};
use super::transform::CopyTransforms;
use super::{BodyId, BodyKind, MISSING_PATTERN_REFERENCE, MirrorResult, Part};

impl Part {
    fn resolve_pattern_axis(&self, axis: &PatternAxis) -> Result<Vec3, String> {
        match axis {
            PatternAxis::Global { axis } => Ok(axis.direction()),
            PatternAxis::Edge { body, edge } => {
                let target = self.body(*body)?;
                let (record, _) = target
                    .solid
                    .body
                    .to_record()
                    .map_err(at("Read pattern axis edge"))?;
                let index = target
                    .edge_index(&record, edge)
                    .ok_or(MISSING_PATTERN_REFERENCE)?;
                let [a, b] = straight_edge_points(&record, &record.edges[index])
                    .ok_or("Choose a straight edge for the pattern axis.")?;
                unit(b - a).ok_or_else(|| "Pattern axis edge has zero length.".into())
            }
            PatternAxis::Direction { direction } => {
                if !direction.iter().all(|v| v.is_finite()) {
                    return Err("Pattern axis direction must be finite.".into());
                }
                unit(Vec3::from(*direction))
                    .ok_or_else(|| "Pattern axis direction cannot be zero.".into())
            }
        }
    }

    fn resolve_circular_axis(&self, axis: &CircularAxis) -> Result<([f64; 3], [f64; 3]), String> {
        match axis {
            CircularAxis::Global { axis } => {
                let d = axis.direction();
                Ok(([0.0, 0.0, 0.0], [d.x, d.y, d.z]))
            }
            CircularAxis::Edge { body, edge } => {
                let target = self.body(*body)?;
                let (record, _) = target
                    .solid
                    .body
                    .to_record()
                    .map_err(at("Read pattern axis edge"))?;
                let index = target
                    .edge_index(&record, edge)
                    .ok_or(MISSING_PATTERN_REFERENCE)?;
                let [a, b] = straight_edge_points(&record, &record.edges[index])
                    .ok_or("Choose a straight edge for the pattern axis.")?;
                let d = unit(b - a)
                    .ok_or_else(|| String::from("Pattern axis edge has zero length."))?;
                Ok(([a.x, a.y, a.z], [d.x, d.y, d.z]))
            }
            CircularAxis::Face { body, face } => {
                let target = self.body(*body)?;
                let (record, _) = target
                    .solid
                    .body
                    .to_record()
                    .map_err(at("Read pattern axis face"))?;
                let index = target.face_index(face).ok_or(MISSING_PATTERN_REFERENCE)?;
                let (role, origin, dir) = surface_axis(&record, &record.faces[index])
                    .ok_or("Choose a cylindrical or conical face for the pattern axis.")?;
                if role == "planar" {
                    return Err("Choose a cylindrical or conical face for the pattern axis.".into());
                }
                let d = unit(dir)
                    .ok_or_else(|| String::from("Pattern axis direction cannot be zero."))?;
                Ok(([origin.x, origin.y, origin.z], [d.x, d.y, d.z]))
            }
            CircularAxis::Line { origin, direction } => {
                if !origin.iter().all(|v| v.is_finite()) || !direction.iter().all(|v| v.is_finite())
                {
                    return Err("Pattern axis must be finite.".into());
                }
                let d = unit(Vec3::from(*direction))
                    .ok_or_else(|| String::from("Pattern axis direction cannot be zero."))?;
                Ok((*origin, [d.x, d.y, d.z]))
            }
        }
    }

    fn apply_body_pattern_transforms(
        &self,
        step_id: u32,
        bodies: &[BodyId],
        operation: Operation,
        target: Option<BodyId>,
        transforms: CopyTransforms<'_>,
        source_names: bool,
    ) -> Result<MirrorResult, String> {
        if bodies.is_empty() {
            return Err("Select at least one body to pattern.".into());
        }
        let mut seen = HashSet::new();
        if !bodies.iter().all(|id| seen.insert(*id)) {
            return Err("A body can only be selected once.".into());
        }
        // Reflections need the mirror naming and orientation rules, including whole-body features.
        if let CopyTransforms::Mirror(matrix) = transforms {
            let mut mirrored = Vec::with_capacity(bodies.len());
            for (index, &id) in bodies.iter().enumerate() {
                mirrored.push((
                    id,
                    self.body(id)?
                        .mirror_body(step_id, index, matrix, source_names)?,
                ));
            }
            return self.apply_boolean_copies(
                step_id,
                operation,
                target,
                mirrored,
                "Mirrored body",
            );
        }
        let transforms = transforms.matrices();
        let mut copies = Vec::with_capacity(bodies.len() * transforms.len());
        let mut copy_index = 0usize;
        for matrix in transforms {
            for &body_id in bodies {
                let source = self.body(body_id)?;
                let moved =
                    source.move_body(step_id, Some(copy_index), matrix, true, source_names)?;
                copies.push((body_id, moved));
                copy_index += 1;
            }
        }
        self.apply_boolean_copies(step_id, operation, target, copies, "Pattern copy")
    }

    pub(crate) fn rectangular_pattern(
        &self,
        step: &RectangularPatternStep,
    ) -> Result<MirrorResult, String> {
        let u1 = match &step.axis1 {
            Some(axis) => self.resolve_pattern_axis(axis)?,
            None => GlobalAxis::X.direction(),
        };
        let u2 = match &step.axis2 {
            Some(axis) => self.resolve_pattern_axis(axis)?,
            None => perpendicular_axis(u1),
        };
        let offsets = pattern_offsets(step, u1, u2)?;
        let transforms = offsets
            .into_iter()
            .map(|offset| {
                solidcore_ops::affine::translation(offset).map_err(at("Pattern translation"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        self.apply_object_pattern_transforms(
            step.id,
            step.object,
            &step.bodies,
            &step.faces,
            &step.features,
            step.operation,
            step.target,
            CopyTransforms::Pattern(&transforms),
            step.source_names,
        )
    }

    pub(super) fn apply_object_pattern_transforms(
        &self,
        step_id: u32,
        object: PatternObject,
        bodies: &[BodyId],
        faces: &[FacePick],
        features: &[u32],
        operation: Operation,
        target: Option<BodyId>,
        transforms: CopyTransforms<'_>,
        source_names: bool,
    ) -> Result<MirrorResult, String> {
        match object {
            PatternObject::Bodies => self.apply_body_pattern_transforms(
                step_id,
                bodies,
                operation,
                target,
                transforms,
                source_names,
            ),
            PatternObject::Faces => {
                if faces.is_empty() {
                    return Err("Select faces to pattern.".into());
                }
                let mut groups = std::collections::BTreeMap::<BodyId, Vec<&FaceKey>>::new();
                for pick in faces {
                    let group = groups.entry(pick.body).or_default();
                    if group.contains(&&pick.face) {
                        return Err("A face can only be selected once.".into());
                    }
                    group.push(&pick.face);
                }
                let mut updated = Vec::with_capacity(groups.len());
                for (id, face_keys) in groups {
                    let source = self.body(id)?;
                    let base = &source.solid.body;
                    let (record, order) =
                        base.to_record().map_err(at("Read pattern face target"))?;
                    let names = source.face_keys();
                    let mut indices = Vec::with_capacity(face_keys.len());
                    for face in face_keys {
                        let index = source
                            .find_face(&names, face)
                            .ok_or(MISSING_PATTERN_REFERENCE)?;
                        indices.push(index);
                    }
                    let (body, history) = pattern_faces_on_body_with_transforms(
                        base,
                        &record,
                        &order,
                        &indices,
                        transforms.matrices(),
                    )?;
                    let mut built =
                        finish_body(source.id, body, Some((source, &history)), step_id, &[])?;
                    built.name_generated_faces(step_id, false)?;
                    updated.push(built);
                }
                Ok(MirrorResult {
                    updated,
                    created: Vec::new(),
                    sources: Vec::new(),
                })
            }
            PatternObject::Features => {
                if features.is_empty() {
                    return Err("Select features to pattern.".into());
                }
                let feature_set: HashSet<u32> = features.iter().copied().collect();
                if feature_set.len() != features.len() {
                    return Err("A feature can only be selected once.".into());
                }
                let mut missing = feature_set.clone();
                let mut updated = Vec::new();
                let mut whole_bodies = Vec::new();
                for source in &self.bodies {
                    let keys = source.face_keys();
                    let indices: Vec<usize> = keys
                        .iter()
                        .enumerate()
                        .filter_map(|(index, key)| {
                            key.as_ref()
                                .filter(|face| feature_set.contains(&face.feature))
                                .map(|face| {
                                    missing.remove(&face.feature);
                                    index
                                })
                        })
                        .collect();
                    if indices.is_empty() {
                        continue;
                    }
                    let base = &source.solid.body;
                    let (record, order) = base
                        .to_record()
                        .map_err(at("Read pattern feature target"))?;
                    if indices.len() == record.faces.len() {
                        whole_bodies.push(source.id);
                        continue;
                    }
                    if source.kind == BodyKind::Surface {
                        return Err(format!(
                            "The features make only a part of surface #{}. Select the whole body instead.",
                            source.id
                        ));
                    }
                    let (body, history) = pattern_faces_on_body_with_transforms(
                        base,
                        &record,
                        &order,
                        &indices,
                        transforms.matrices(),
                    )?;
                    let mut built =
                        finish_body(source.id, body, Some((source, &history)), step_id, &[])?;
                    built.name_generated_faces(step_id, false)?;
                    updated.push(built);
                }
                if !missing.is_empty() {
                    return Err(MISSING_PATTERN_REFERENCE.into());
                }
                let mut created = Vec::new();
                let mut sources = Vec::new();
                if !whole_bodies.is_empty() {
                    let body_result = self.apply_body_pattern_transforms(
                        step_id,
                        &whole_bodies,
                        Operation::New,
                        None,
                        transforms,
                        source_names,
                    )?;
                    updated.extend(body_result.updated);
                    created.extend(body_result.created);
                    sources.extend(body_result.sources);
                }
                if updated.is_empty() && created.is_empty() {
                    return Err(MISSING_PATTERN_REFERENCE.into());
                }
                Ok(MirrorResult {
                    updated,
                    created,
                    sources,
                })
            }
        }
    }

    pub(crate) fn circular_pattern(
        &self,
        step: &CircularPatternStep,
    ) -> Result<MirrorResult, String> {
        let (origin, direction) = self.resolve_circular_axis(&step.axis)?;
        let transforms = circular_pattern_transforms(step, origin, direction)?;
        self.apply_object_pattern_transforms(
            step.id,
            step.object,
            &step.bodies,
            &step.faces,
            &step.features,
            step.operation,
            step.target,
            CopyTransforms::Pattern(&transforms),
            step.source_names,
        )
    }

    fn face_center_in_record(record: &Brep, face_idx: usize) -> Option<Vec3> {
        let mut min = [f64::INFINITY; 3];
        let mut max = [f64::NEG_INFINITY; 3];
        let mut found = false;
        for edge in &record.edges {
            if !edge.uses.iter().any(|u| u.face as usize == face_idx) {
                continue;
            }
            for &v_idx in &edge.vertices {
                if let Some(v) = record.vertices.get(v_idx as usize) {
                    let p = v.point;
                    for axis in 0..3 {
                        min[axis] = min[axis].min(p[axis]);
                        max[axis] = max[axis].max(p[axis]);
                    }
                    found = true;
                }
            }
        }
        found.then(|| {
            Vec3::new(
                (min[0] + max[0]) * 0.5,
                (min[1] + max[1]) * 0.5,
                (min[2] + max[2]) * 0.5,
            )
        })
    }

    fn path_pattern_anchor(&self, step: &PathPatternStep) -> Option<Vec3> {
        let mut centers = Vec::new();
        match step.object {
            PatternObject::Bodies => {
                for &id in &step.bodies {
                    if let Ok(body) = self.body(id) {
                        if let Ok((min, max)) = body.solid.body.bounds() {
                            centers.push(Vec3::new(
                                (min[0] + max[0]) * 0.5,
                                (min[1] + max[1]) * 0.5,
                                (min[2] + max[2]) * 0.5,
                            ));
                        }
                    }
                }
            }
            PatternObject::Faces => {
                for pick in &step.faces {
                    if let Ok(body) = self.body(pick.body) {
                        if let Some(idx) = body.face_index(&pick.face) {
                            if let Ok((record, _)) = body.solid.body.to_record() {
                                if let Some(c) = Self::face_center_in_record(&record, idx) {
                                    centers.push(c);
                                }
                            }
                        }
                    }
                }
            }
            PatternObject::Features => {
                let feature_set: HashSet<u32> = step.features.iter().copied().collect();
                for body in &self.bodies {
                    let keys = body.face_keys();
                    let matched: Vec<usize> = keys
                        .iter()
                        .enumerate()
                        .filter_map(|(i, k)| {
                            k.as_ref()
                                .filter(|f| feature_set.contains(&f.feature))
                                .map(|_| i)
                        })
                        .collect();
                    if matched.is_empty() {
                        continue;
                    }
                    if let Ok((record, _)) = body.solid.body.to_record() {
                        for idx in matched {
                            if let Some(c) = Self::face_center_in_record(&record, idx) {
                                centers.push(c);
                            }
                        }
                    }
                }
            }
        }
        if centers.is_empty() {
            return None;
        }
        let n = centers.len() as f64;
        let sum = centers.into_iter().fold(Vec3::ZERO, |acc, c| acc + c);
        Some(sum * (1.0 / n))
    }

    pub(crate) fn sample_path(
        &self,
        path: &[SweepPathItem],
        chain_selection: bool,
        anchor: Option<[f64; 3]>,
    ) -> Result<SampledPath, String> {
        if path.is_empty() {
            return Err("Select a path for the pattern.".into());
        }
        let raw = self.sweep_path(path, chain_selection)?;
        let start = sweep_curve_ends(&raw[0]).ok_or("Invalid pattern path.")?.0;
        let (mut ordered, closed) = assemble_sweep_path(
            raw,
            Plane {
                origin: start,
                ..Plane::XY
            },
            start,
        )?;
        if !closed {
            if let Some(anchor_arr) = anchor {
                let anchor_vec = Vec3::from(anchor_arr);
                if let (Some((head, _)), Some((_, tail))) = (
                    sweep_curve_ends(ordered.first().unwrap()),
                    sweep_curve_ends(ordered.last().unwrap()),
                ) {
                    if magnitude(tail - anchor_vec) + 1e-4 < magnitude(head - anchor_vec) {
                        ordered.reverse();
                        for curve in &mut ordered {
                            reverse_sweep_curve(curve);
                        }
                    }
                }
            }
        }
        let mut points_vec: Vec<Vec3> = Vec::new();
        let mut tangents_vec: Vec<Vec3> = Vec::new();
        let mut distances: Vec<f64> = Vec::new();
        let mut acc = 0.0;
        for (pi, curve) in ordered.iter().enumerate() {
            let sub: usize = match curve {
                SweepCurve::Line { .. } => 2,
                _ => 64,
            };
            let start_k = if pi == 0 { 0 } else { 1 };
            for k in start_k..=sub {
                let (p, t) = eval_sweep_curve(curve, k as f64 / sub as f64);
                if let Some(&prev) = points_vec.last() {
                    acc += magnitude(p - prev);
                }
                points_vec.push(p);
                tangents_vec.push(t);
                distances.push(acc);
            }
        }
        if acc <= 1e-9 || points_vec.len() < 2 {
            return Err("The selected path has zero length.".into());
        }
        // Build Double-Reflection Rotation-Minimizing Frame (Wang et al. 2008).
        let t0 = tangents_vec[0];
        let seed = if dot(t0, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let u0 = unit(seed - t0 * dot(seed, t0)).ok_or("Invalid path tangent.")?;
        let mut normals_vec = Vec::with_capacity(points_vec.len());
        normals_vec.push(u0);
        let mut prev_p = points_vec[0];
        let mut prev_t = t0;
        let mut prev_u = u0;
        for i in 1..points_vec.len() {
            let cur_p = points_vec[i];
            let cur_t = tangents_vec[i];
            let v1 = cur_p - prev_p;
            let c1 = dot(v1, v1);
            let (t_l, u_l) = if c1 > 1e-18 {
                (
                    prev_t - v1 * (2.0 / c1 * dot(v1, prev_t)),
                    prev_u - v1 * (2.0 / c1 * dot(v1, prev_u)),
                )
            } else {
                (prev_t, prev_u)
            };
            let v2 = cur_t - t_l;
            let c2 = dot(v2, v2);
            let cur_u = if c2 > 1e-18 {
                unit(u_l - v2 * (2.0 / c2 * dot(v2, u_l))).unwrap_or(u_l)
            } else {
                u_l
            };
            let cur_u = unit(cur_u - cur_t * dot(cur_u, cur_t)).unwrap_or(cur_u);
            normals_vec.push(cur_u);
            prev_p = cur_p;
            prev_t = cur_t;
            prev_u = cur_u;
        }
        // Close any residual holonomy twist smoothly on closed 3D loops.
        if closed {
            let u_last = *normals_vec.last().unwrap();
            let t_last = *tangents_vec.last().unwrap();
            if dot(t_last, t0) > 1.0 - 1e-3 {
                let u0_proj = unit(u0 - t_last * dot(u0, t_last)).unwrap_or(u0);
                let twist = dot(cross(u_last, u0_proj), t_last)
                    .atan2(dot(u_last, u0_proj).clamp(-1.0, 1.0));
                if twist.abs() > 1e-6 {
                    for i in 1..normals_vec.len() {
                        let angle = twist * (distances[i] / acc);
                        normals_vec[i] = unit(rodrigues(normals_vec[i], tangents_vec[i], angle))
                            .unwrap_or(normals_vec[i]);
                    }
                }
            }
        }
        let sampled = SampledPath {
            points: points_vec.into_iter().map(|v| [v.x, v.y, v.z]).collect(),
            tangents: tangents_vec.into_iter().map(|v| [v.x, v.y, v.z]).collect(),
            normals: normals_vec.into_iter().map(|v| [v.x, v.y, v.z]).collect(),
            distances,
            length: acc,
            closed,
        };
        if closed {
            if let Some(anchor_arr) = anchor {
                return Ok(sampled.reanchor_closed(Vec3::from(anchor_arr)));
            }
        }
        Ok(sampled)
    }

    pub(crate) fn path_pattern(&self, step: &PathPatternStep) -> Result<MirrorResult, String> {
        let anchor = self.path_pattern_anchor(step);
        let sampled = self.sample_path(
            &step.path,
            step.tangent_chain,
            anchor.map(|v| [v.x, v.y, v.z]),
        )?;
        let sampled = if step.flip_direction {
            sampled.reversed()
        } else {
            sampled
        };
        let transforms = path_pattern_transforms(step, &sampled, anchor)?;
        self.apply_object_pattern_transforms(
            step.id,
            step.object,
            &step.bodies,
            &step.faces,
            &step.features,
            step.operation,
            step.target,
            CopyTransforms::Pattern(&transforms),
            step.source_names,
        )
    }
}
