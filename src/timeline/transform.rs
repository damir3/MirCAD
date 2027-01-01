//! Move, Scale and Mirror, and the Boolean copies that Mirror shares with the patterns.

use std::collections::HashSet;

use solidcore_ops::BooleanOp;
use solidcore_ops::boolean::boolean;
use solidcore_ops::history::{FaceOrigin, History};
use solidcore_ops::prism::EXTRUDE_TOLERANCE;
use solidcore_record::{Plane, Vec3};

use crate::mirror::{self as mirror_tool, MirrorPlane, MirrorStep, mirror_body_geometry};
use crate::model::{Solid, at};
use crate::move_copy::{
    MoveObject, MoveStep, apply_point, apply_vector, move_body_geometry, step_motion,
};
use crate::scale::{
    ScaleStep, apply_normal, is_identity_scale, resolved_factors, scale_body_geometry, scale_matrix,
};

use super::axes::{
    FaceAxis, clear_ambiguous_axes, oriented_surface_axis, populate_axis_boundaries,
};
use super::combine::split_body_id;
use super::math::{cross, dot, unit};
use super::naming::{
    carried_borders, clear_ambiguous_faces, copied_role, oriented_face, reference_topology_edges,
    reference_topology_faces, surface_plane, topology_signature,
};
use super::steps::{DatumPlane, FaceKey, Operation};
use super::{BodyId, MISSING_MIRROR_PLANE, MirrorResult, ModelBody, NamedFace, Part};

#[derive(Clone, Copy)]
pub(super) enum CopyTransforms<'a> {
    Pattern(&'a [solidcore_ops::affine::Matrix]),
    Mirror(&'a solidcore_ops::affine::Matrix),
}

impl<'a> CopyTransforms<'a> {
    pub(super) fn matrices(self) -> &'a [solidcore_ops::affine::Matrix] {
        match self {
            Self::Pattern(matrices) => matrices,
            Self::Mirror(matrix) => std::slice::from_ref(matrix),
        }
    }
}

impl Part {
    pub(crate) fn move_bodies(&self, step: &MoveStep) -> Result<Vec<ModelBody>, String> {
        if step.object != MoveObject::Bodies {
            return Err("Move step does not target bodies.".into());
        }
        if step.bodies.is_empty() {
            return Err("Select at least one body to move.".into());
        }
        let mut seen = HashSet::new();
        if !step.bodies.iter().all(|id| seen.insert(*id)) {
            return Err("A body can only be selected once.".into());
        }
        let (matrix, moving) = step_motion(step)?;
        let mut results = Vec::with_capacity(step.bodies.len());
        for (index, &body_id) in step.bodies.iter().enumerate() {
            let source = self.body(body_id)?;
            let copy_index = step.create_copy.then_some(index);
            results.push(source.move_body(
                step.id,
                copy_index,
                &matrix,
                moving,
                step.source_names,
            )?);
        }
        Ok(results)
    }

    pub(crate) fn scale_bodies(&self, step: &ScaleStep) -> Result<Vec<ModelBody>, String> {
        if step.bodies.is_empty() {
            return Err("Select at least one body to scale.".into());
        }
        let mut seen = HashSet::new();
        if !step.bodies.iter().all(|id| seen.insert(*id)) {
            return Err("A body can only be selected once.".into());
        }
        let point = match step.point {
            Some(point) => point,
            None => {
                let first = self.body(step.bodies[0])?;
                let (min, max) = first
                    .solid
                    .body
                    .bounds()
                    .map_err(at("Read scale body bounds"))?;
                [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, min[2]]
            }
        };
        let factors = resolved_factors(step);
        let matrix = scale_matrix(point, factors)?;
        let apply_transform = !is_identity_scale(factors);
        let mut results = Vec::with_capacity(step.bodies.len());
        for &body_id in &step.bodies {
            let source = self.body(body_id)?;
            results.push(source.scale_body(step.id, &matrix, factors, apply_transform)?);
        }
        Ok(results)
    }

    pub(crate) fn mirror(&self, step: &MirrorStep) -> Result<MirrorResult, String> {
        let (origin, normal) = match &step.plane {
            MirrorPlane::Datum { axis } => {
                let plane = DatumPlane {
                    axis: *axis,
                    offset: 0.0,
                    z_up: false,
                }
                .frame()?;
                (plane.origin, cross(plane.x, plane.y))
            }
            MirrorPlane::Frame { plane } => {
                let plane = plane.frame()?;
                (plane.origin, cross(plane.x, plane.y))
            }
            MirrorPlane::Face { body, face } => {
                let reference = self.body(*body)?;
                let index = reference.face_index(face).ok_or(MISSING_MIRROR_PLANE)?;
                let (record, _) = reference
                    .solid
                    .body
                    .to_record()
                    .map_err(at("Read mirror plane"))?;
                surface_plane(&record.faces[index].surface)
                    .ok_or("The mirror face must be planar.")?
            }
        };
        let matrix = mirror_tool::reflection_matrix(origin, normal)?;
        self.apply_object_pattern_transforms(
            step.id,
            step.object,
            &step.bodies,
            &step.faces,
            &step.features,
            step.operation,
            step.target,
            CopyTransforms::Mirror(&matrix),
            step.source_names,
        )
    }

    pub(super) fn apply_boolean_copies(
        &self,
        step_id: u32,
        operation: Operation,
        explicit_target: Option<BodyId>,
        copies: Vec<(BodyId, ModelBody)>,
        copy_noun: &str,
    ) -> Result<MirrorResult, String> {
        match operation {
            Operation::New => Ok(MirrorResult {
                updated: Vec::new(),
                sources: copies
                    .iter()
                    .map(|(source, body)| (body.id, *source))
                    .collect(),
                created: copies.into_iter().map(|(_, body)| body).collect(),
            }),
            Operation::Join => {
                let mut updated = std::collections::BTreeMap::<BodyId, ModelBody>::new();
                for (source_id, copy) in copies {
                    let target_id = if let Some(explicit) = explicit_target {
                        let target_body = updated.get(&explicit).unwrap_or(self.body(explicit)?);
                        if !copy
                            .solid
                            .body
                            .meets(&target_body.solid.body, EXTRUDE_TOLERANCE)
                            .map_err(at("Check join contact"))?
                        {
                            return Err(format!(
                                "{copy_noun} does not touch the target body to join. Use New Body instead."
                            ));
                        }
                        explicit
                    } else {
                        let source_body = updated
                            .get(&source_id)
                            .unwrap_or_else(|| self.body(source_id).unwrap());
                        if copy
                            .solid
                            .body
                            .meets(&source_body.solid.body, EXTRUDE_TOLERANCE)
                            .map_err(at("Check join contact"))?
                        {
                            source_id
                        } else {
                            let mut touching = Vec::new();
                            for body in self.solids() {
                                if body.id == source_id {
                                    continue;
                                }
                                let candidate = updated.get(&body.id).unwrap_or(body);
                                if copy
                                    .solid
                                    .body
                                    .meets(&candidate.solid.body, EXTRUDE_TOLERANCE)
                                    .map_err(at("Check join contact"))?
                                {
                                    touching.push(body.id);
                                }
                            }
                            match touching.as_slice() {
                                [single] => *single,
                                [] => {
                                    return Err(format!(
                                        "{copy_noun} does not touch an existing body to join. Use New Body instead."
                                    ));
                                }
                                _ => {
                                    return Err(format!(
                                        "{copy_noun} touches multiple bodies. Choose a Target Body or use New Body."
                                    ));
                                }
                            }
                        }
                    };
                    let target = updated
                        .get(&target_id)
                        .unwrap_or_else(|| self.body(target_id).unwrap());
                    let mut joined =
                        target.combine_bodies(step_id, &[&copy], BooleanOp::Union, 0.0, false)?;
                    joined.name_generated_faces(step_id, false)?;
                    updated.insert(target_id, joined);
                }
                Ok(MirrorResult {
                    updated: updated.into_values().collect(),
                    created: Vec::new(),
                    sources: Vec::new(),
                })
            }
            Operation::Cut | Operation::Intersect => {
                let mut tools_by_target = std::collections::BTreeMap::<BodyId, Vec<usize>>::new();
                if let Some(explicit) = explicit_target {
                    let target_body = self.body(explicit)?;
                    let base = &target_body.solid.body;
                    for (tool_index, (_, copy)) in copies.iter().enumerate() {
                        if !base
                            .meets(&copy.solid.body, EXTRUDE_TOLERANCE)
                            .map_err(at("Check boolean contact"))?
                        {
                            continue;
                        }
                        if boolean(
                            base.copy().map_err(at("Copy boolean target"))?,
                            copy.solid.body.copy().map_err(at("Copy boolean tool"))?,
                            BooleanOp::Intersect,
                        )
                        .map_err(at("Check boolean intersection"))?
                        .is_some()
                        {
                            tools_by_target
                                .entry(explicit)
                                .or_default()
                                .push(tool_index);
                        }
                    }
                    if !tools_by_target.contains_key(&explicit) {
                        return Err(if matches!(operation, Operation::Cut) {
                            format!("{copy_noun} does not intersect the target body to cut.")
                        } else {
                            format!("{copy_noun} does not intersect the target body.")
                        });
                    }
                } else {
                    for (tool_index, (_, copy)) in copies.iter().enumerate() {
                        let mut matched = false;
                        for body in self.solids() {
                            let base = &body.solid.body;
                            if !base
                                .meets(&copy.solid.body, EXTRUDE_TOLERANCE)
                                .map_err(at("Check boolean contact"))?
                            {
                                continue;
                            }
                            if boolean(
                                base.copy().map_err(at("Copy boolean target"))?,
                                copy.solid.body.copy().map_err(at("Copy boolean tool"))?,
                                BooleanOp::Intersect,
                            )
                            .map_err(at("Check boolean intersection"))?
                            .is_some()
                            {
                                tools_by_target.entry(body.id).or_default().push(tool_index);
                                matched = true;
                            }
                        }
                        if !matched {
                            return Err(if matches!(operation, Operation::Cut) {
                                format!("{copy_noun} does not intersect an existing body to cut.")
                            } else {
                                format!("{copy_noun} does not intersect an existing body.")
                            });
                        }
                    }
                }
                let mut updated = Vec::new();
                let mut created = Vec::new();
                let mut sources = Vec::new();
                let mut next_split_index = 1usize;
                for (target_id, tool_indices) in tools_by_target {
                    let target = self.body(target_id)?;
                    let tools: Vec<&ModelBody> =
                        tool_indices.iter().map(|&idx| &copies[idx].1).collect();
                    if matches!(operation, Operation::Cut) {
                        let mut cut = target.combine_bodies(
                            step_id,
                            &tools,
                            BooleanOp::Subtract,
                            0.0,
                            false,
                        )?;
                        cut.name_generated_faces(step_id, false)?;
                        updated.push(cut);
                    } else {
                        let mut pieces = target.intersect_bodies(step_id, &tools)?.into_iter();
                        if let Some(primary) = pieces.next() {
                            updated.push(primary);
                        }
                        for mut extra in pieces {
                            extra.id = split_body_id(target.id, step_id, next_split_index);
                            next_split_index += 1;
                            sources.push((extra.id, target.id));
                            created.push(extra);
                        }
                    }
                }
                Ok(MirrorResult {
                    updated,
                    created,
                    sources,
                })
            }
        }
    }
}

/// The lists of names a copy is given, by face.
struct CopiedNames<'a> {
    faces: &'a mut [Option<NamedFace>],
    axes: &'a mut [Option<FaceAxis>],
    edge_faces: &'a mut [Option<FaceKey>],
    sources: &'a mut [Option<FaceKey>],
}

impl ModelBody {
    /// Names the faces of `copy`, a `copy:<c>` or `mirror:<c>` that `feature` made of this body,
    /// after the faces they are copies of: `<copy>:of:<feature>:<role>`.
    ///
    /// The kernel may list the faces of one shape in another order when its sizes change, even by
    /// rounding: it sews an extrusion together from the vertex that comes first along a line, and
    /// two of them may be level there. So a face's number in the copy does not stay its own, while
    /// the name of its source does. A face whose source only the topology names keeps its number.
    fn name_copied(&self, feature: u32, copy: &str, history: &History, names: CopiedNames) {
        let (keys, named) = self.face_names();
        let after = |source: &FaceKey| FaceKey {
            feature,
            role: copied_role(copy, source),
            place: Default::default(),
        };
        for (index, entry) in history.faces.iter().enumerate() {
            let [FaceOrigin::Face(source)] = entry.origins.as_slice() else {
                continue;
            };
            let source = *source;
            if let (None, Some(axis), Some(old)) = (
                &names.faces[index],
                &mut names.axes[index],
                &self.face_axes[source],
            ) {
                axis.key = after(&old.key);
            }
            let Some(key) = keys[source]
                .as_ref()
                .filter(|key| self.topology_faces[source].as_ref() != Some(*key))
                .map(after)
            else {
                continue;
            };
            if let Some(face) = &mut names.faces[index] {
                face.key = key.clone();
                names.axes[index] = Some(FaceAxis::from(&*face));
            } else if named[source] {
                let list = match self.edge_faces[source] {
                    Some(_) => &mut *names.edge_faces,
                    None => &mut *names.sources,
                };
                list[index] = Some(key);
            }
        }
    }

    pub(super) fn move_body(
        &self,
        feature: u32,
        copy_index: Option<usize>,
        matrix: &solidcore_ops::affine::Matrix,
        apply_transform: bool,
        source_names: bool,
    ) -> Result<Self, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read move target"))?;
        let (body, history) = move_body_geometry(base, &order, matrix, apply_transform)?;
        let (record, new_order) = body.to_record().map_err(at("Read moved body"))?;
        let new_id = match copy_index {
            Some(index) => split_body_id(BodyId::from(feature), feature, index),
            None => self.id,
        };

        let transform_plane = |frame: Plane| -> Plane {
            let origin = apply_point(matrix, [frame.origin.x, frame.origin.y, frame.origin.z]);
            let x_raw = Vec3::from(apply_vector(matrix, [frame.x.x, frame.x.y, frame.x.z]));
            let y_raw = Vec3::from(apply_vector(matrix, [frame.y.x, frame.y.y, frame.y.z]));
            let x = unit(x_raw).unwrap_or(frame.x);
            let y = unit(y_raw - x * dot(y_raw, x)).unwrap_or(frame.y);
            Plane {
                origin: origin.into(),
                x,
                y,
            }
        };

        let mut faces = Vec::with_capacity(record.faces.len());
        let mut face_axes = Vec::with_capacity(record.faces.len());
        let mut edge_faces = Vec::with_capacity(record.faces.len());
        let mut face_sources = Vec::with_capacity(record.faces.len());
        let mut piece_faces = Vec::with_capacity(record.faces.len());

        for (index, face) in record.faces.iter().enumerate() {
            let src = match history
                .faces
                .get(index)
                .map(|entry| entry.origins.as_slice())
            {
                Some([FaceOrigin::Face(src)]) => Some(*src),
                _ => None,
            };
            let named = match (copy_index, src.and_then(|i| self.faces[i].as_ref())) {
                (None, Some(old)) => oriented_face(
                    &body,
                    &new_order,
                    index,
                    old.key.clone(),
                    transform_plane(old.frame),
                )?,
                (Some(c), Some(old)) => {
                    let key = FaceKey {
                        feature,
                        role: format!("copy:{c}:face:{index}"),
                        place: Default::default(),
                    };
                    oriented_face(&body, &new_order, index, key, transform_plane(old.frame))?
                }
                (Some(c), None) => {
                    if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                        let key = FaceKey {
                            feature,
                            role: format!("copy:{c}:face:{index}"),
                            place: Default::default(),
                        };
                        let axis = FaceAxis {
                            key: key.clone(),
                            origin: plane_origin,
                            direction: plane_normal,
                            planar: true,
                            boundary: Vec::new(),
                        };
                        if let Some(plane) = axis.planar_face() {
                            oriented_face(&body, &new_order, index, plane.key, plane.frame)?
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
                (None, None) => None,
            };
            let axis = if let Some(named) = &named {
                Some(FaceAxis::from(named))
            } else if let (None, Some(old)) =
                (copy_index, src.and_then(|i| self.face_axes[i].as_ref()))
            {
                let origin = apply_point(matrix, [old.origin.x, old.origin.y, old.origin.z]).into();
                let dir_raw = Vec3::from(apply_vector(
                    matrix,
                    [old.direction.x, old.direction.y, old.direction.z],
                ));
                let direction = unit(dir_raw).unwrap_or(old.direction);
                Some(FaceAxis {
                    key: old.key.clone(),
                    origin,
                    direction,
                    planar: old.planar,
                    boundary: Vec::new(),
                })
            } else if let Some(c) = copy_index {
                oriented_surface_axis(
                    &body,
                    &new_order,
                    &record,
                    index,
                    face,
                    feature,
                    &format!("copy:{c}"),
                )
            } else {
                None
            };
            let (edge_face, face_source) = match src.filter(|_| copy_index.is_none()) {
                Some(i) => (self.edge_faces[i].clone(), self.face_sources[i].clone()),
                None => (None, None),
            };
            let piece = match (copy_index, src.and_then(|i| self.piece_faces[i].as_ref())) {
                (None, Some(old)) => oriented_face(
                    &body,
                    &new_order,
                    index,
                    old.key.clone(),
                    transform_plane(old.frame),
                )?,
                _ => None,
            };
            faces.push(named);
            face_axes.push(axis);
            edge_faces.push(edge_face);
            face_sources.push(face_source);
            piece_faces.push(piece);
        }

        if let (Some(c), true) = (copy_index, source_names) {
            self.name_copied(
                feature,
                &format!("copy:{c}"),
                &history,
                CopiedNames {
                    faces: &mut faces,
                    axes: &mut face_axes,
                    edge_faces: &mut edge_faces,
                    sources: &mut face_sources,
                },
            );
        }
        clear_ambiguous_faces(&mut faces);
        clear_ambiguous_axes(&mut face_axes);
        populate_axis_boundaries(&record, &mut face_axes);

        let signature = topology_signature(&record);
        let (topology_faces, topology_edges) = match copy_index {
            None => (
                reference_topology_faces(&record, &signature, feature, Some((self, &history))),
                reference_topology_edges(&record, &signature, feature, Some((self, &history))),
            ),
            Some(c) => {
                let copy_sig = if c == 0 {
                    signature
                } else {
                    format!("{signature}:{c}")
                };
                (
                    reference_topology_faces(&record, &copy_sig, feature, None),
                    reference_topology_edges(&record, &copy_sig, feature, None),
                )
            }
        };

        let border_names = carried_borders(&record, self, &history)?;
        Ok(ModelBody {
            step_paint: None,
            id: new_id,
            kind: self.kind,
            solid: Solid { body },
            faces,
            face_axes,
            edge_faces,
            face_sources,
            piece_faces,
            topology_faces,
            topology_edges,
            border_names,
        })
    }

    fn scale_body(
        &self,
        feature: u32,
        matrix: &solidcore_ops::affine::Matrix,
        factors: [f64; 3],
        apply_transform: bool,
    ) -> Result<Self, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read scale target"))?;
        let (body, history) = scale_body_geometry(base, &order, matrix, apply_transform)?;
        let (record, new_order) = body.to_record().map_err(at("Read scaled body"))?;

        let transform_plane = |frame: Plane| -> Plane {
            let origin = apply_point(matrix, [frame.origin.x, frame.origin.y, frame.origin.z]);
            let x_raw = Vec3::from(apply_vector(matrix, [frame.x.x, frame.x.y, frame.x.z]));
            let y_raw = Vec3::from(apply_vector(matrix, [frame.y.x, frame.y.y, frame.y.z]));
            let x = unit(x_raw).unwrap_or(frame.x);
            let y = unit(y_raw - x * dot(y_raw, x)).unwrap_or(frame.y);
            Plane {
                origin: origin.into(),
                x,
                y,
            }
        };

        let mut faces = Vec::with_capacity(record.faces.len());
        let mut face_axes = Vec::with_capacity(record.faces.len());
        let mut edge_faces = Vec::with_capacity(record.faces.len());
        let mut face_sources = Vec::with_capacity(record.faces.len());
        let mut piece_faces = Vec::with_capacity(record.faces.len());

        for (index, _face) in record.faces.iter().enumerate() {
            let src = match history
                .faces
                .get(index)
                .map(|entry| entry.origins.as_slice())
            {
                Some([FaceOrigin::Face(src)]) => Some(*src),
                _ => None,
            };
            let named = match src.and_then(|i| self.faces[i].as_ref()) {
                Some(old) => oriented_face(
                    &body,
                    &new_order,
                    index,
                    old.key.clone(),
                    transform_plane(old.frame),
                )?,
                None => None,
            };
            let axis = if let Some(named) = &named {
                Some(FaceAxis::from(named))
            } else if let Some(old) = src.and_then(|i| self.face_axes[i].as_ref()) {
                let origin = apply_point(matrix, [old.origin.x, old.origin.y, old.origin.z]).into();
                let dir_raw = if old.planar {
                    Vec3::from(apply_normal(
                        factors,
                        [old.direction.x, old.direction.y, old.direction.z],
                    ))
                } else {
                    Vec3::from(apply_vector(
                        matrix,
                        [old.direction.x, old.direction.y, old.direction.z],
                    ))
                };
                let direction = unit(dir_raw).unwrap_or(old.direction);
                Some(FaceAxis {
                    key: old.key.clone(),
                    origin,
                    direction,
                    planar: old.planar,
                    boundary: Vec::new(),
                })
            } else {
                None
            };
            let edge_face = src.and_then(|i| self.edge_faces[i].clone());
            let face_source = src.and_then(|i| self.face_sources[i].clone());
            let piece = match src.and_then(|i| self.piece_faces[i].as_ref()) {
                Some(old) => oriented_face(
                    &body,
                    &new_order,
                    index,
                    old.key.clone(),
                    transform_plane(old.frame),
                )?,
                None => None,
            };
            faces.push(named);
            face_axes.push(axis);
            edge_faces.push(edge_face);
            face_sources.push(face_source);
            piece_faces.push(piece);
        }

        clear_ambiguous_faces(&mut faces);
        clear_ambiguous_axes(&mut face_axes);
        populate_axis_boundaries(&record, &mut face_axes);

        let signature = topology_signature(&record);
        let topology_faces =
            reference_topology_faces(&record, &signature, feature, Some((self, &history)));
        let topology_edges =
            reference_topology_edges(&record, &signature, feature, Some((self, &history)));

        let border_names = carried_borders(&record, self, &history)?;
        Ok(ModelBody {
            step_paint: None,
            id: self.id,
            kind: self.kind,
            solid: Solid { body },
            faces,
            face_axes,
            edge_faces,
            face_sources,
            piece_faces,
            topology_faces,
            topology_edges,
            border_names,
        })
    }

    pub(super) fn mirror_body(
        &self,
        feature: u32,
        copy_index: usize,
        matrix: &solidcore_ops::affine::Matrix,
        source_names: bool,
    ) -> Result<Self, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read mirror target"))?;
        let (body, history) = mirror_body_geometry(base, &order, matrix)?;
        let (record, new_order) = body.to_record().map_err(at("Read mirrored body"))?;
        let new_id = split_body_id(BodyId::from(feature), feature, copy_index);

        let transform_plane = |frame: Plane| -> Plane {
            let origin = apply_point(matrix, [frame.origin.x, frame.origin.y, frame.origin.z]);
            let x_raw = Vec3::from(apply_vector(matrix, [frame.x.x, frame.x.y, frame.x.z]));
            let y_raw = Vec3::from(apply_vector(matrix, [frame.y.x, frame.y.y, frame.y.z]));
            let x = unit(x_raw).unwrap_or(frame.x);
            let y = unit(y_raw - x * dot(y_raw, x)).unwrap_or(frame.y);
            Plane {
                origin: origin.into(),
                x,
                y,
            }
        };

        let mut faces = Vec::with_capacity(record.faces.len());
        let mut face_axes = Vec::with_capacity(record.faces.len());
        let mut edge_faces = vec![None; record.faces.len()];
        let mut face_sources = vec![None; record.faces.len()];
        let piece_faces = vec![None; record.faces.len()];

        for (index, face) in record.faces.iter().enumerate() {
            let src = match history
                .faces
                .get(index)
                .map(|entry| entry.origins.as_slice())
            {
                Some([FaceOrigin::Face(src)]) => Some(*src),
                _ => None,
            };
            let named = match src.and_then(|i| self.faces[i].as_ref()) {
                Some(old) => {
                    let key = FaceKey {
                        feature,
                        role: format!("mirror:{copy_index}:face:{index}"),
                        place: Default::default(),
                    };
                    oriented_face(&body, &new_order, index, key, transform_plane(old.frame))?
                }
                None => {
                    if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                        let key = FaceKey {
                            feature,
                            role: format!("mirror:{copy_index}:face:{index}"),
                            place: Default::default(),
                        };
                        let axis = FaceAxis {
                            key: key.clone(),
                            origin: plane_origin,
                            direction: plane_normal,
                            planar: true,
                            boundary: Vec::new(),
                        };
                        if let Some(plane) = axis.planar_face() {
                            oriented_face(&body, &new_order, index, plane.key, plane.frame)?
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
            };
            let axis = if let Some(named) = &named {
                Some(FaceAxis::from(named))
            } else {
                oriented_surface_axis(
                    &body,
                    &new_order,
                    &record,
                    index,
                    face,
                    feature,
                    &format!("mirror:{copy_index}"),
                )
            };
            faces.push(named);
            face_axes.push(axis);
        }

        if source_names {
            self.name_copied(
                feature,
                &format!("mirror:{copy_index}"),
                &history,
                CopiedNames {
                    faces: &mut faces,
                    axes: &mut face_axes,
                    edge_faces: &mut edge_faces,
                    sources: &mut face_sources,
                },
            );
        }
        clear_ambiguous_faces(&mut faces);
        clear_ambiguous_axes(&mut face_axes);
        populate_axis_boundaries(&record, &mut face_axes);

        let signature = topology_signature(&record);
        let copy_sig = if copy_index == 0 {
            signature
        } else {
            format!("{signature}:{copy_index}")
        };
        let topology_faces = reference_topology_faces(&record, &copy_sig, feature, None);
        let topology_edges = reference_topology_edges(&record, &copy_sig, feature, None);

        let border_names = carried_borders(&record, self, &history)?;
        Ok(ModelBody {
            step_paint: None,
            id: new_id,
            kind: self.kind,
            solid: Solid { body },
            faces,
            face_axes,
            edge_faces,
            face_sources,
            piece_faces,
            topology_faces,
            topology_edges,
            border_names,
        })
    }
}
