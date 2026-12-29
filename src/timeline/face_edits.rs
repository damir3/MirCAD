//! Steps that change chosen faces and edges of a body: Fillet, Chamfer, Pull, Move, Shell, Draft and Remove.

use std::collections::{HashMap, HashSet};

use solidcore_ops::blend::tangent_chain;
#[cfg(any(test, target_arch = "wasm32"))]
use solidcore_ops::history::FaceOrigin;
use solidcore_ops::history::History;
use solidcore_record::Vec3;
use solidcore_record::brep::Brep;

use crate::chamfer::{ChamferFrame, chamfer_edge_frame};
#[cfg(any(test, target_arch = "wasm32"))]
use crate::draft::DraftFrame;
use crate::draft::{self as draft_tool, DraftNeutralPlane, DraftStep};
use crate::model::at;
use crate::move_copy::{self as move_tool, MoveObject, MoveStep};
use crate::pull::{PullFrame, pull_face_frame, pull_faces, validate_pull_distance};
use crate::remove::{RemovePick, RemoveStep, remove_faces};
#[cfg(target_arch = "wasm32")]
use crate::shell::ShellFrame;
use crate::shell::hollow;

use super::axes::surface_axis;
use super::math::{cross, dot};
use super::naming::{edge_key_index, finish_body, surface_plane};
use super::steps::{
    ChamferStep, DatumPlane, EdgeKey, FaceKey, FacePick, FilletEdge, FilletStep, PullStep,
    ShellStep,
};
use super::{BodyId, MISSING_DRAFT_FACE, MISSING_SHELL_FACE, ModelBody, Part};

pub(crate) struct PulledBody {
    pub body: ModelBody,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub moved_faces: Vec<usize>,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub face_map: Vec<Option<usize>>,
}

pub(crate) struct ShelledBody {
    pub body: ModelBody,
    #[cfg(target_arch = "wasm32")]
    pub frame: ShellFrame,
    #[cfg(target_arch = "wasm32")]
    pub opened_faces: Vec<usize>,
    #[cfg(target_arch = "wasm32")]
    pub face_map: Vec<Option<usize>>,
}

/// Bodies a fillet or chamfer rounded, and how many of its edges were not found.
pub(crate) struct Rounded {
    pub bodies: Vec<RoundedBody>,
    pub missing: usize,
}

pub(crate) struct RoundedBody {
    pub body: ModelBody,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub chain: Vec<usize>,
}

pub(crate) struct DraftInput<'a> {
    source: &'a ModelBody,
    record: Brep,
    order: solidcore_ops::Order,
    pub indices: Vec<usize>,
    origin: Vec3,
    neutral: Vec3,
    pull: Vec3,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub frame: DraftFrame,
}

impl Part {
    /// The fillet on the edges still found, or none when none is.
    pub(crate) fn fillet(&self, step: &FilletStep) -> Result<Option<Rounded>, String> {
        if step.edges.is_empty() {
            return Err("Select edges to fillet.".into());
        }
        step.parameters.validate(step.edges.len())?;
        let mut groups = std::collections::BTreeMap::<BodyId, Vec<&EdgeKey>>::new();
        for pick in &step.edges {
            let edges = groups.entry(pick.body).or_default();
            if edges.contains(&&pick.edge) {
                return Err("An edge can only be selected once.".into());
            }
            edges.push(&pick.edge);
        }
        let mut results = Vec::with_capacity(groups.len());
        let mut missing = 0;
        for (id, edges) in groups {
            let (body, lost) = self.body(id)?.fillet(step, &edges)?;
            missing += lost;
            results.extend(body);
        }
        Ok((!results.is_empty()).then_some(Rounded {
            bodies: results,
            missing,
        }))
    }

    /// The chamfer on the edges still found, or none when none is.
    pub(crate) fn chamfer(&self, step: &ChamferStep) -> Result<Option<Rounded>, String> {
        if step.edges.is_empty() {
            return Err("Select edges to chamfer.".into());
        }
        step.parameters.validate()?;
        let mut groups = std::collections::BTreeMap::<BodyId, Vec<&EdgeKey>>::new();
        for pick in &step.edges {
            let edges = groups.entry(pick.body).or_default();
            if edges.contains(&&pick.edge) {
                return Err("An edge can only be selected once.".into());
            }
            edges.push(&pick.edge);
        }
        let mut results = Vec::with_capacity(groups.len());
        let mut missing = 0;
        for (id, edges) in groups {
            let (body, lost) = self.body(id)?.chamfer(step, &edges)?;
            missing += lost;
            results.extend(body);
        }
        Ok((!results.is_empty()).then_some(Rounded {
            bodies: results,
            missing,
        }))
    }

    pub fn chamfer_frame(
        &self,
        edges: &[FilletEdge],
        tangent_chain_enabled: bool,
    ) -> Result<Option<ChamferFrame>, String> {
        let Some(last) = edges.last() else {
            return Ok(None);
        };
        let body = self.body(last.body)?;
        let same_body: Vec<&EdgeKey> = edges
            .iter()
            .filter(|pick| pick.body == last.body)
            .map(|pick| &pick.edge)
            .collect();
        body.chamfer_frame(&same_body, tangent_chain_enabled)
    }

    pub(crate) fn pull(&self, step: &PullStep) -> Result<Option<Vec<PulledBody>>, String> {
        if step.faces.is_empty() {
            return Err("Select faces to pull.".into());
        }
        validate_pull_distance(step.distance)?;
        let mut groups = std::collections::BTreeMap::<BodyId, Vec<&FaceKey>>::new();
        for pick in &step.faces {
            let faces = groups.entry(pick.body).or_default();
            if faces.contains(&&pick.face) {
                return Err("A face can only be selected once.".into());
            }
            faces.push(&pick.face);
        }
        let mut results = Vec::with_capacity(groups.len());
        for (id, faces) in groups {
            let Some(body) = self.body(id)?.pull(step, &faces)? else {
                return Ok(None);
            };
            results.push(body);
        }
        Ok(Some(results))
    }

    pub(super) fn remove(&mut self, step: RemoveStep) -> Result<(), String> {
        if step.selection.is_empty() {
            return Err("Select faces or bodies to remove.".into());
        }
        let mut groups = std::collections::BTreeMap::<BodyId, Vec<FaceKey>>::new();
        let mut removed_bodies = HashSet::new();
        for pick in step.selection {
            match pick {
                RemovePick::Body { body } => {
                    self.body(body)?;
                    if !removed_bodies.insert(body) {
                        return Err("A body can only be selected once.".into());
                    }
                }
                RemovePick::Face { body, face } => {
                    let faces = groups.entry(body).or_default();
                    if faces.contains(&face) {
                        return Err("A face can only be selected once.".into());
                    }
                    faces.push(face);
                }
            }
        }
        let mut replacements = HashMap::new();
        for (id, faces) in groups {
            if removed_bodies.contains(&id) {
                return Err("Select either a whole body or individual faces of that body.".into());
            }
            let body = self.body(id)?;
            let names = body.face_keys();
            let indices = faces
                .iter()
                .map(|face| body.find_face(&names, face))
                .collect::<Option<Vec<_>>>()
                .ok_or("A remove face is missing or ambiguous. Select it again.")?;
            let (record, _) = body
                .solid
                .body
                .to_record()
                .map_err(at("Read remove target"))?;
            let (healed, history) = remove_faces(&record, &indices)?;
            replacements.insert(
                id,
                finish_body(id, healed, Some((body, &history)), step.id, &[])?,
            );
        }
        // Publish the entire selection only after every target has been checked.
        self.bodies
            .retain(|body| !removed_bodies.contains(&body.id));
        for body in &mut self.bodies {
            if let Some(replacement) = replacements.remove(&body.id) {
                *body = replacement;
            }
        }
        Ok(())
    }

    pub(crate) fn move_faces(&self, step: &MoveStep) -> Result<Option<Vec<PulledBody>>, String> {
        if step.object != MoveObject::Faces {
            return Err("Move step does not target faces.".into());
        }
        if step.create_copy {
            return Err("Copy is only supported when moving bodies.".into());
        }
        if step.matrix.is_some() {
            return Err("A move matrix only applies to bodies.".into());
        }
        if step.faces.is_empty() {
            return Err("Select faces to move.".into());
        }
        let mut groups = std::collections::BTreeMap::<BodyId, Vec<&FaceKey>>::new();
        for pick in &step.faces {
            let faces = groups.entry(pick.body).or_default();
            if faces.contains(&&pick.face) {
                return Err("A face can only be selected once.".into());
            }
            faces.push(&pick.face);
        }
        let mut results = Vec::with_capacity(groups.len());
        for (id, faces) in groups {
            let Some(body) = self.body(id)?.move_faces(step, &faces)? else {
                return Ok(None);
            };
            results.push(body);
        }
        Ok(Some(results))
    }

    pub(crate) fn shell(&self, step: &ShellStep, preview: bool) -> Result<ShelledBody, String> {
        let source = self.body(step.target)?;
        let base = &source.solid.body;
        let (record, order) = base.to_record().map_err(at("Read shell target"))?;
        let names = source.face_keys();
        let mut indices = Vec::with_capacity(step.faces.len());
        for face in &step.faces {
            let index = source.find_face(&names, face).ok_or(MISSING_SHELL_FACE)?;
            if indices.contains(&index) {
                return Err("A face can only be selected once.".into());
            }
            indices.push(index);
        }
        let result = hollow(base, &record, &order, &indices, &step.parameters, preview)?;
        #[cfg(target_arch = "wasm32")]
        let face_map = result
            .history
            .faces
            .iter()
            .map(|entry| match entry.origins.as_slice() {
                [FaceOrigin::Face(source) | FaceOrigin::OffsetOf(source)] => Some(*source),
                _ => None,
            })
            .collect();
        let body = finish_body(
            step.target,
            result.body,
            Some((source, &result.history)),
            step.id,
            &[],
        )?;
        Ok(ShelledBody {
            body,
            #[cfg(target_arch = "wasm32")]
            frame: result.frame,
            #[cfg(target_arch = "wasm32")]
            opened_faces: result.opened,
            #[cfg(target_arch = "wasm32")]
            face_map,
        })
    }

    pub(crate) fn draft_input(&self, step: &DraftStep) -> Result<DraftInput<'_>, String> {
        let source = self.body(step.target)?;
        let base = &source.solid.body;
        let (record, order) = base.to_record().map_err(at("Read draft target"))?;
        let names = source.face_keys();
        let mut indices = Vec::with_capacity(step.faces.len());
        for face in &step.faces {
            let index = source.find_face(&names, face).ok_or(MISSING_DRAFT_FACE)?;
            if indices.contains(&index) {
                return Err("A face can only be selected once.".into());
            }
            indices.push(index);
        }
        let last = *indices.last().ok_or("Select faces to draft.")?;
        let (origin, neutral) = match step.neutral_plane {
            DraftNeutralPlane::Datum { axis } => {
                let plane = DatumPlane {
                    axis,
                    offset: 0.0,
                    z_up: false,
                }
                .frame()?;
                (plane.origin, cross(plane.x, plane.y))
            }
            DraftNeutralPlane::Frame { plane } => {
                let plane = plane.frame()?;
                (plane.origin, cross(plane.x, plane.y))
            }
            DraftNeutralPlane::Face { body, ref face } => {
                let reference = self.body(body)?;
                let index = reference.face_index(face).ok_or(MISSING_DRAFT_FACE)?;
                if body == step.target && indices.contains(&index) {
                    return Err("Choose a different face for the neutral plane.".into());
                }
                let (record, _) = reference
                    .solid
                    .body
                    .to_record()
                    .map_err(at("Read neutral plane"))?;
                surface_plane(&record.faces[index].surface)
                    .ok_or("The neutral face must be planar.")?
            }
        };
        let (min, max) = base.bounds().map_err(at("Measure draft target"))?;
        let center = (Vec3::from(min) + Vec3::from(max)) * 0.5;
        // Pick the side of the neutral plane from the body. Reordering the face
        // selection should move the gizmo without changing the taper direction.
        let pull = if dot(center - origin, neutral) < -record.tolerance.max(1e-7) {
            neutral * -1.0
        } else {
            neutral
        };
        let sample = pull_face_frame(base, &record, &order, last)?;
        let (point, normal) = (Vec3::from(sample.origin), Vec3::from(sample.normal));
        let face = &record.faces[last];
        let axis = if surface_plane(&face.surface).is_some() {
            None
        } else {
            let (_, _, axis) = surface_axis(&record, face)
                .filter(|(kind, _, _)| matches!(*kind, "cylinder" | "cone"))
                .ok_or("Draft requires planar, cylindrical or conical faces.")?;
            Some(axis)
        };
        let frame =
            draft_tool::frame(point, normal, origin, pull, axis).ok_or(if axis.is_some() {
                "Choose a neutral plane perpendicular to the drafted cylinder or cone axis."
            } else {
                "The drafted face and the neutral plane must intersect."
            })?;
        #[cfg(not(any(test, target_arch = "wasm32")))]
        let _ = frame;
        if step.tangent_chain {
            indices =
                solidcore_ops::tangent::tangent_face_chain_ordered(base, &order, &indices, 1e-3)
                    .map_err(at("Find tangent faces"))?
                    .members;
        }
        Ok(DraftInput {
            source,
            record,
            order,
            indices,
            origin,
            neutral,
            pull,
            #[cfg(any(test, target_arch = "wasm32"))]
            frame,
        })
    }

    pub(crate) fn draft_body(
        input: DraftInput<'_>,
        step: &DraftStep,
    ) -> Result<(ModelBody, History), String> {
        let (body, history) = draft_tool::apply(
            &input.source.solid.body,
            &input.order,
            input.record,
            &input.indices,
            input.origin,
            input.neutral,
            input.pull,
            step.angle,
        )?;
        let body = finish_body(
            step.target,
            body,
            Some((input.source, &history)),
            step.id,
            &[],
        )?;
        Ok((body, history))
    }

    pub fn pull_frame(&self, faces: &[FacePick]) -> Result<Option<PullFrame>, String> {
        let Some(last) = faces.last() else {
            return Ok(None);
        };
        self.body(last.body)?.pull_frame(&last.face)
    }

    pub fn edge_tangent_chain(
        &self,
        edges: &[FilletEdge],
    ) -> Result<Vec<(BodyId, Vec<usize>)>, String> {
        let mut groups = std::collections::BTreeMap::<BodyId, Vec<&EdgeKey>>::new();
        for pick in edges {
            let group = groups.entry(pick.body).or_default();
            if !group.contains(&&pick.edge) {
                group.push(&pick.edge);
            }
        }
        let mut result = Vec::with_capacity(groups.len());
        for (body_id, keys) in groups {
            let body = self.body(body_id)?;
            let base = &body.solid.body;
            let (record, order) = base.to_record().map_err(at("Read body edges"))?;
            let edge_keys = body.edge_keys(&record);
            let indices: Vec<usize> = keys
                .iter()
                .filter_map(|edge| edge_key_index(&edge_keys, edge))
                .collect();
            if indices.is_empty() {
                continue;
            }
            let picked = indices.len();
            let expanded = tangent_chain(base, Some(&order), &indices, &[], 1e-3)
                .map(|chain| chain.members)
                .unwrap_or(indices);
            let extra: Vec<usize> = expanded.into_iter().skip(picked).collect();
            if !extra.is_empty() {
                result.push((body_id, extra));
            }
        }
        Ok(result)
    }
}

impl ModelBody {
    pub(super) fn pull(
        &self,
        step: &PullStep,
        faces: &[&FaceKey],
    ) -> Result<Option<PulledBody>, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read pull target"))?;
        let names = self.face_keys();
        let Some(indices) = faces
            .iter()
            .map(|face| self.find_face(&names, face))
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(None);
        };
        let (body, history) = pull_faces(base, &order, &indices, step.distance)?;
        #[cfg(any(test, target_arch = "wasm32"))]
        let (moved_faces, face_map) = {
            let picked: HashSet<usize> = indices.iter().copied().collect();
            let mut moved = Vec::new();
            let mut map = Vec::with_capacity(history.faces.len());
            for (result_idx, entry) in history.faces.iter().enumerate() {
                let source = match entry.origins.as_slice() {
                    [FaceOrigin::Face(src)] => Some(*src),
                    _ => None,
                };
                if entry.origins.iter().any(|origin| match origin {
                    FaceOrigin::Face(src) | FaceOrigin::OffsetOf(src) => picked.contains(src),
                    FaceOrigin::AlongEdge(_) => false,
                }) {
                    moved.push(result_idx);
                }
                map.push(source);
            }
            (moved, map)
        };
        let body = finish_body(self.id, body, Some((self, &history)), step.id, &[])?;
        Ok(Some(PulledBody {
            body,
            #[cfg(any(test, target_arch = "wasm32"))]
            moved_faces,
            #[cfg(any(test, target_arch = "wasm32"))]
            face_map,
        }))
    }

    pub(super) fn move_faces(
        &self,
        step: &MoveStep,
        faces: &[&FaceKey],
    ) -> Result<Option<PulledBody>, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read move target"))?;
        let names = self.face_keys();
        let Some(indices) = faces
            .iter()
            .map(|face| self.find_face(&names, face))
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(None);
        };
        let (body, history) = move_tool::move_faces(
            base,
            &order,
            &indices,
            step.pivot,
            step.translation,
            step.rotation,
        )?;
        #[cfg(any(test, target_arch = "wasm32"))]
        let (moved_faces, face_map) = {
            let picked: HashSet<usize> = indices.iter().copied().collect();
            let mut moved = Vec::new();
            let mut map = Vec::with_capacity(history.faces.len());
            for (result_idx, entry) in history.faces.iter().enumerate() {
                let source = match entry.origins.as_slice() {
                    [FaceOrigin::Face(src)] => Some(*src),
                    _ => None,
                };
                if entry.origins.iter().any(|origin| match origin {
                    FaceOrigin::Face(src) | FaceOrigin::OffsetOf(src) => picked.contains(src),
                    FaceOrigin::AlongEdge(_) => false,
                }) {
                    moved.push(result_idx);
                }
                map.push(source);
            }
            (moved, map)
        };
        let body = finish_body(self.id, body, Some((self, &history)), step.id, &[])?;
        Ok(Some(PulledBody {
            body,
            #[cfg(any(test, target_arch = "wasm32"))]
            moved_faces,
            #[cfg(any(test, target_arch = "wasm32"))]
            face_map,
        }))
    }

    pub(super) fn pull_frame(&self, face: &FaceKey) -> Result<Option<PullFrame>, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read pull target"))?;
        let Some(face_idx) = self.face_index(face) else {
            return Ok(None);
        };
        pull_face_frame(base, &record, &order, face_idx).map(Some)
    }

    /// The body with the fillet on the `edges` it still has, and how many it no longer has.
    pub(super) fn fillet(
        &self,
        step: &FilletStep,
        edges: &[&EdgeKey],
    ) -> Result<(Option<RoundedBody>, usize), String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read fillet target"))?;
        let keys = self.edge_keys(&record);
        let mut indices: Vec<_> = edges
            .iter()
            .filter_map(|edge| edge_key_index(&keys, edge))
            .collect();
        let missing = edges.len() - indices.len();
        if indices.is_empty() {
            return Ok((None, missing));
        }
        #[cfg(any(test, target_arch = "wasm32"))]
        let picked = indices.len();
        if step.tangent_chain {
            indices = tangent_chain(base, Some(&order), &indices, &[], 1e-3)
                .map_err(at("Find tangent chain"))?
                .members;
        }
        let (body, history) =
            self.blended(&record, &order, &indices, |body, record, order, edges| {
                step.parameters
                    .round(body, record, order, edges, step.corner_type)
            })?;
        let mut body = self.finish_blend(body, &history, step.id)?;
        body.name_blend_faces(self, &record, &history, &indices, step.id)?;
        let rounded = RoundedBody {
            body,
            #[cfg(any(test, target_arch = "wasm32"))]
            chain: indices.into_iter().skip(picked).collect(),
        };
        Ok((Some(rounded), missing))
    }

    /// The body with the chamfer on the `edges` it still has, and how many it no longer has.
    pub(super) fn chamfer(
        &self,
        step: &ChamferStep,
        edges: &[&EdgeKey],
    ) -> Result<(Option<RoundedBody>, usize), String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read chamfer target"))?;
        let keys = self.edge_keys(&record);
        let mut indices: Vec<_> = edges
            .iter()
            .filter_map(|edge| edge_key_index(&keys, edge))
            .collect();
        let missing = edges.len() - indices.len();
        if indices.is_empty() {
            return Ok((None, missing));
        }
        #[cfg(any(test, target_arch = "wasm32"))]
        let picked = indices.len();
        if step.tangent_chain {
            indices = tangent_chain(base, Some(&order), &indices, &[], 1e-3)
                .map_err(at("Find tangent chain"))?
                .members;
        }
        let (body, history) =
            self.blended(&record, &order, &indices, |body, record, order, edges| {
                step.parameters
                    .bevel(body, record, order, edges, step.corner_type)
            })?;
        let mut body = self.finish_blend(body, &history, step.id)?;
        body.name_blend_faces(self, &record, &history, &indices, step.id)?;
        let rounded = RoundedBody {
            body,
            #[cfg(any(test, target_arch = "wasm32"))]
            chain: indices.into_iter().skip(picked).collect(),
        };
        Ok((Some(rounded), missing))
    }

    pub(super) fn chamfer_frame(
        &self,
        edges: &[&EdgeKey],
        tangent_chain_enabled: bool,
    ) -> Result<Option<ChamferFrame>, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read chamfer target"))?;
        let keys = self.edge_keys(&record);
        let Some(mut indices) = edges
            .iter()
            .map(|edge| edge_key_index(&keys, edge))
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(None);
        };
        if indices.is_empty() {
            return Ok(None);
        }
        let focus_pos = indices.len() - 1;
        if tangent_chain_enabled {
            indices = tangent_chain(base, Some(&order), &indices, &[], 1e-3)
                .map_err(at("Find tangent chain"))?
                .members;
        }
        chamfer_edge_frame(&record, &indices, focus_pos).map(Some)
    }
}
