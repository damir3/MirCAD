//! Booleans between bodies, Split Body, and adding the result of a feature to the part.

use std::collections::{HashMap, HashSet};

use solidcore_ops::boolean::{boolean, union_all, union_copies};
use solidcore_ops::history::{FaceOrigin, History, Made, recorded_into};
use solidcore_ops::offset::offset_faces;
use solidcore_ops::{Body, BooleanOp, Error};
use solidcore_record::Plane;

use crate::model::at;
use crate::split_body::{
    self as split_tool, MISSING_SPLIT_TOOL, ResolvedSplitTool, SplitBodyStep, SplitTool,
};

use super::axes::{FaceAxis, clear_ambiguous_axes, populate_axis_boundaries};
use super::naming::{clear_ambiguous_faces, finish_body, lies_on_plane, oriented_face};
use super::steps::{CombineOperation, CombineStep, DatumPlane, Operation};
use super::trims::{Bounds, MISSING_TRIM_TOOL};
use super::{BodyId, BodyKind, ModelBody, Part};

// Extra bodies from one feature live above the u32 feature ID range. Keep this encoding in
// sync with splitBodyOwner in the frontend, and within JavaScript's safe integer range.
pub(super) const SPLIT_BODY_BASE: BodyId = 1 << 32;

pub(super) const SPLIT_BODY_STRIDE: BodyId = 1 << 20;

pub(crate) struct SplitBodyResult {
    pub updated: Vec<ModelBody>,
    pub created: Vec<(ModelBody, BodyId)>,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub seam_edges: HashMap<BodyId, Vec<usize>>,
}

impl Part {
    pub(crate) fn split_body(&self, step: &SplitBodyStep) -> Result<SplitBodyResult, String> {
        if step.bodies.is_empty() {
            return Err("Select at least one body to split.".into());
        }
        let mut seen = HashSet::new();
        if !step.bodies.iter().all(|id| seen.insert(*id)) {
            return Err("A body can only be selected once.".into());
        }
        let mut min = [f64::INFINITY; 3];
        let mut max = [f64::NEG_INFINITY; 3];
        for &body_id in &step.bodies {
            let source = self.body(body_id)?;
            let (b_min, b_max) = source
                .solid
                .body
                .bounds()
                .map_err(at("Measure split target bounds"))?;
            for i in 0..3 {
                min[i] = min[i].min(b_min[i]);
                max[i] = max[i].max(b_max[i]);
            }
        }
        let bounds = (min, max);
        // Solids and surfaces are cut by one tool, made for each of them in its own way.
        let has = |kind: BodyKind| -> Result<bool, String> {
            for &id in &step.bodies {
                if self.body(id)?.kind == kind {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        let solid_tool = has(BodyKind::Solid)?
            .then(|| self.solid_split_tool(step, bounds))
            .transpose()?;
        let sheet_tool = has(BodyKind::Surface)?
            .then(|| {
                self.cut_tool(&step.tool, step.extend_tool, step.id, &step.bodies, bounds)
                    .map_err(|error| match error.as_str() {
                        MISSING_TRIM_TOOL => MISSING_SPLIT_TOOL.into(),
                        _ => error,
                    })
            })
            .transpose()?;

        let mut updated = Vec::with_capacity(step.bodies.len());
        let mut created = Vec::new();
        #[cfg(any(test, target_arch = "wasm32"))]
        let mut seam_edges = HashMap::new();
        let mut extra_index = 0usize;
        for &body_id in &step.bodies {
            let source = self.body(body_id)?;
            let mut next_id = |piece: usize| {
                if piece == 0 {
                    return Ok(body_id);
                }
                extra_index += 1;
                if extra_index as u64 > SPLIT_BODY_STRIDE {
                    return Err("Split Body produced too many separate bodies.".to_owned());
                }
                Ok(split_body_id(body_id, step.id, extra_index))
            };
            let pieces = match (source.kind, &solid_tool, &sheet_tool) {
                (BodyKind::Surface, _, Some(tool)) => source.split_by(tool, step.id, next_id)?,
                (BodyKind::Solid, Some(tool), _) => {
                    split_tool::split_single_body(&source.solid.body, tool)?
                        .into_iter()
                        .enumerate()
                        .map(|(piece, (solid, history, seams))| {
                            let previous = Some((source, &history));
                            let mut built =
                                finish_body(next_id(piece)?, solid, previous, step.id, &[])?;
                            built.name_generated_faces(step.id, true)?;
                            Ok((built, seams))
                        })
                        .collect::<Result<Vec<_>, String>>()?
                }
                _ => return Err(MISSING_SPLIT_TOOL.into()),
            };
            for (piece, (built, seams)) in pieces.into_iter().enumerate() {
                #[cfg(any(test, target_arch = "wasm32"))]
                seam_edges.insert(built.id, seams);
                #[cfg(not(any(test, target_arch = "wasm32")))]
                let _ = seams;
                if piece == 0 {
                    updated.push(built);
                } else {
                    created.push((built, body_id));
                }
            }
        }
        Ok(SplitBodyResult {
            updated,
            created,
            #[cfg(any(test, target_arch = "wasm32"))]
            seam_edges,
        })
    }

    /// What the tool of `step` cuts solids within `bounds` with.
    fn solid_split_tool(
        &self,
        step: &SplitBodyStep,
        bounds: Bounds,
    ) -> Result<ResolvedSplitTool, String> {
        Ok(match &step.tool {
            SplitTool::Body { body } => {
                let tool = self
                    .bodies
                    .iter()
                    .find(|other| other.id == *body)
                    .ok_or(MISSING_SPLIT_TOOL)?;
                if tool.kind != BodyKind::Surface {
                    return Err(
                        "A solid cannot split another one. Choose a surface, a face or a plane, \
                         or use Combine."
                            .into(),
                    );
                }
                let sheet = tool
                    .solid
                    .body
                    .copy()
                    .map_err(at("Copy splitting surface"))?;
                let (_, order) = sheet.to_record().map_err(at("Read splitting surface"))?;
                ResolvedSplitTool::Sheet {
                    body: sheet,
                    order,
                    face: 0,
                }
            }
            SplitTool::Datum { axis } => {
                let plane = DatumPlane {
                    axis: *axis,
                    offset: 0.0,
                    z_up: false,
                }
                .frame()?;
                split_tool::plane_tool_for_bounds(plane.origin, plane.x, plane.y, bounds)?
            }
            SplitTool::Frame { plane } => {
                let plane = plane.frame()?;
                split_tool::plane_tool_for_bounds(plane.origin, plane.x, plane.y, bounds)?
            }
            SplitTool::Face { body, face } => {
                let reference = self.body(*body)?;
                let index = reference.face_index(face).ok_or(MISSING_SPLIT_TOOL)?;
                split_tool::face_tool_for_bounds(
                    &reference.solid.body,
                    index,
                    bounds,
                    step.extend_tool,
                )?
            }
            SplitTool::Sketch {
                support,
                plane,
                segments,
            } => {
                if support.is_some() && plane.is_some() {
                    return Err("A face sketch cannot also use a separate plane.".into());
                }
                let frame = if let Some(key) = support.as_ref() {
                    self.support(key)
                        .map_err(|_| MISSING_SPLIT_TOOL.to_string())?
                        .2
                        .frame
                } else {
                    self.profile_plane(None, *plane, &[])?
                };
                split_tool::sketch_tool_for_bounds(&frame, segments, bounds, step.extend_tool)?
            }
        })
    }

    pub(crate) fn combine(&self, step: &CombineStep) -> Result<Vec<ModelBody>, String> {
        if step.tools.is_empty() {
            return Err("Select at least one tool body.".into());
        }
        let mut seen = HashSet::from([step.target]);
        if !step.tools.iter().all(|id| seen.insert(*id)) {
            return Err("Select distinct target and tool bodies.".into());
        }
        let operation = match step.operation {
            CombineOperation::Join => BooleanOp::Union,
            CombineOperation::Cut => BooleanOp::Subtract,
            CombineOperation::Intersect => BooleanOp::Intersect,
        };
        let offset = if matches!(step.operation, CombineOperation::Cut) {
            if !step.offset.is_finite() {
                return Err("Cut offset must be finite.".into());
            }
            step.offset
        } else {
            0.0
        };
        let target = self.body(step.target)?;
        let tools = step
            .tools
            .iter()
            .map(|&id| self.body(id))
            .collect::<Result<Vec<_>, _>>()?;
        if matches!(step.operation, CombineOperation::Intersect) {
            return target.intersect_bodies(step.id, &tools);
        }
        let mut result =
            target.combine_bodies(step.id, &tools, operation, offset, step.keep_tools)?;
        result.name_generated_faces(step.id, false)?;
        Ok(vec![result])
    }

    pub(super) fn finish_feature(
        &self,
        feature: u32,
        operation: Operation,
        target: Option<BodyId>,
        tool: Body,
        candidates: &[(String, Plane)],
    ) -> Result<ModelBody, String> {
        self.finish_feature_with_retry(feature, operation, target, tool, candidates, || None)
    }

    pub(super) fn finish_feature_with_retry(
        &self,
        feature: u32,
        operation: Operation,
        target: Option<BodyId>,
        tool: Body,
        candidates: &[(String, Plane)],
        retry: impl FnOnce() -> Option<Body>,
    ) -> Result<ModelBody, String> {
        let op = match operation {
            Operation::New => return finish_body(feature.into(), tool, None, feature, candidates),
            Operation::Cut => BooleanOp::Subtract,
            Operation::Join => BooleanOp::Union,
            Operation::Intersect => BooleanOp::Intersect,
        };
        let target = self.body(target.ok_or("Choose a target body.")?)?;
        let base = &target.solid.body;
        let (_, order) = base.to_record().map_err(at("Read Boolean input"))?;
        let combine = |tool| {
            recorded_into(base, &order, Made::Plain, || {
                boolean(base.copy()?, tool, op)?.ok_or(Error::Empty)
            })
        };
        let (body, history) = match combine(tool) {
            Err(error)
                if matches!(operation, Operation::Join)
                    && (error == Error::NotSolid || error.is_generic_kernel_failure()) =>
            {
                retry().and_then(|tool| combine(tool).ok()).ok_or(error)
            }
            result => result,
        }
        .map_err(at("Combine with target"))?;
        finish_body(
            target.id,
            body,
            Some((target, &history)),
            feature,
            candidates,
        )
    }
}

impl ModelBody {
    pub(super) fn union(&self, feature: u32, source: &Self) -> Result<Self, String> {
        self.combine_bodies(feature, &[source], BooleanOp::Union, 0.0, false)
    }

    pub(super) fn combine_bodies(
        &self,
        feature: u32,
        tools: &[&Self],
        operation: BooleanOp,
        offset: f64,
        keep_tools: bool,
    ) -> Result<Self, String> {
        let (body, history) = self.boolean_bodies(tools, operation, offset)?;
        let mut candidates = Vec::new();
        if !keep_tools && matches!(operation, BooleanOp::Union) {
            for source in tools {
                let (source_record, _) = source
                    .solid
                    .body
                    .to_record()
                    .map_err(at("Read Combine tool"))?;
                // The kernel reports history for the target. Match source planes only where the
                // source itself has a single face on that plane.
                candidates.extend(source.faces.iter().flatten().filter_map(|named| {
                    let count = source_record
                        .faces
                        .iter()
                        .filter(|face| lies_on_plane(&source_record, &face.surface, &named.frame))
                        .count();
                    (count == 1).then_some((named.key.clone(), named.frame))
                }));
            }
        }
        let mut built = finish_body(self.id, body, Some((self, &history)), feature, &[])?;
        if candidates.is_empty() {
            return Ok(built);
        }
        let (record, order) = built
            .solid
            .body
            .to_record()
            .map_err(at("Read Combine result"))?;
        for ((index, output), origin) in built.faces.iter_mut().enumerate().zip(&history.faces) {
            if !origin.origins.is_empty() {
                continue;
            }
            let mut matching = candidates
                .iter()
                .filter(|(_, plane)| lies_on_plane(&record, &record.faces[index].surface, plane));
            if let (Some((key, frame)), None) = (matching.next(), matching.next()) {
                *output = oriented_face(&built.solid.body, &order, index, key.clone(), *frame)?;
                if let Some(named) = output {
                    built.face_axes[index] = Some(FaceAxis::from(&*named));
                }
            }
        }
        clear_ambiguous_faces(&mut built.faces);
        clear_ambiguous_axes(&mut built.face_axes);
        populate_axis_boundaries(&record, &mut built.face_axes);
        Ok(built)
    }

    fn boolean_bodies(
        &self,
        tools: &[&Self],
        operation: BooleanOp,
        offset: f64,
    ) -> Result<(Body, History), String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read Combine target"))?;
        let mut operands = Vec::with_capacity(tools.len());
        for source in tools {
            let body = &source.solid.body;
            let moved = if offset != 0.0 {
                let moved = body.copy().map_err(at("Copy tool body"))?;
                let (record, order) = moved.to_record().map_err(at("Read tool faces"))?;
                let faces = (0..record.faces.len()).collect::<Vec<_>>();
                offset_faces(&moved, &order, &faces, offset)
                    .map_err(at(&format!("Offset tool body {}", source.id)))?;
                Some(moved)
            } else {
                None
            };
            operands.push((body, moved));
        }
        recorded_into(base, &order, Made::Plain, || {
            if matches!(operation, BooleanOp::Intersect) {
                let tools = operands
                    .into_iter()
                    .map(|(source, _)| source.copy())
                    .collect::<Result<Vec<_>, _>>()?;
                let tools = union_all(tools)?;
                return boolean(base.copy()?, tools, operation)?.ok_or(Error::Empty);
            }
            let mut result = None;
            for (source, moved) in operands {
                result = Some(
                    if matches!(operation, BooleanOp::Union) {
                        union_copies(result.as_ref().unwrap_or(base), source)?
                    } else {
                        let target = match result.take() {
                            Some(target) => target,
                            None => base.copy()?,
                        };
                        let tool = match moved {
                            Some(tool) => tool,
                            None => source.copy()?,
                        };
                        boolean(target, tool, operation)?
                    }
                    .ok_or(Error::Empty)?,
                );
            }
            result.ok_or(Error::Empty)
        })
        .map_err(at("Combine bodies"))
    }

    pub(super) fn intersect_bodies(
        &self,
        feature: u32,
        tools: &[&Self],
    ) -> Result<Vec<Self>, String> {
        let (body, history) = self.boolean_bodies(tools, BooleanOp::Intersect, 0.0)?;
        if body
            .solid_count()
            .map_err(at("Count Intersection solids"))?
            == 1
        {
            let mut result = finish_body(self.id, body, Some((self, &history)), feature, &[])?;
            result.name_generated_faces(feature, false)?;
            return Ok(vec![result]);
        }

        separate_solids(&body, Some((self, &history)))?
            .into_iter()
            .enumerate()
            .map(|(index, (solid, history))| {
                let id = split_body_id(self.id, feature, index);
                let mut result = finish_body(
                    id,
                    solid,
                    history.as_ref().map(|history| (self, history)),
                    feature,
                    &[],
                )?;
                result.name_generated_faces(feature, true)?;
                Ok(result)
            })
            .collect()
    }
}

pub(super) fn split_body_id(primary: BodyId, feature: u32, index: usize) -> BodyId {
    if index == 0 {
        primary
    } else {
        SPLIT_BODY_BASE + BodyId::from(feature) * SPLIT_BODY_STRIDE + index as BodyId - 1
    }
}

/// One of the solids of a body, and the faces and edges of that body its own come from.
pub(super) struct SolidPart {
    pub body: Body,
    pub faces: Vec<usize>,
    pub edges: Vec<usize>,
}

pub(super) fn solid_parts(body: &Body) -> Result<Vec<SolidPart>, String> {
    let (record, _) = body.to_record().map_err(at("Read solid components"))?;
    let regions = record.material_regions();
    if regions.is_empty() || regions.len() as u64 > SPLIT_BODY_STRIDE {
        return Err("The operation returned an invalid number of solids.".into());
    }
    regions
        .into_iter()
        .map(|region| {
            let part = record
                .part(&[region])
                .map_err(at("Separate solid component"))?;
            let (body, imported) =
                Body::from_record(&part.brep, true).map_err(at("Build solid component"))?;
            let (_, order) = body
                .to_record()
                .map_err(at("Read solid component topology"))?;
            let faces: HashMap<_, _> = imported.faces.into_iter().zip(part.faces).collect();
            let edges: HashMap<_, _> = imported.edges.into_iter().zip(part.edges).collect();
            Ok(SolidPart {
                faces: order
                    .faces
                    .iter()
                    .map(|face| faces[face] as usize)
                    .collect(),
                edges: order
                    .edges
                    .iter()
                    .map(|edge| edges[edge] as usize)
                    .collect(),
                body,
            })
        })
        .collect()
}

pub(super) fn separate_solids(
    body: &Body,
    previous: Option<(&ModelBody, &History)>,
) -> Result<Vec<(Body, Option<History>)>, String> {
    let face_uses = previous.map(|(source, history)| {
        let mut uses = vec![0; source.faces.len()];
        for entry in &history.faces {
            if let [FaceOrigin::Face(index)] = entry.origins.as_slice() {
                uses[*index] += 1;
            }
        }
        uses
    });
    let mut solids = Vec::new();
    for part in solid_parts(body)? {
        let history = if let (Some((_, history)), Some(face_uses)) = (previous, &face_uses) {
            let faces = part
                .faces
                .iter()
                .map(|&face| {
                    let mut entry = history.faces[face].clone();
                    if let [FaceOrigin::Face(source)] = entry.origins.as_slice() {
                        if face_uses[*source] > 1 {
                            entry.origins.clear();
                        }
                    }
                    entry
                })
                .collect();
            let edges = part
                .edges
                .iter()
                .map(|&edge| history.edges[edge].clone())
                .collect();
            Some(History { faces, edges })
        } else {
            None
        };
        let solid = part.body;
        let (min, max) = solid.bounds().map_err(at("Measure solid component"))?;
        solids.push((min, max, solid, history));
    }
    // Use spatial order so replay keeps the same IDs even if the kernel enumerates regions differently.
    solids.sort_by(|a, b| {
        a.0.iter()
            .chain(&a.1)
            .zip(b.0.iter().chain(&b.1))
            .map(|(a, b)| a.total_cmp(b))
            .find(|order| !order.is_eq())
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(solids
        .into_iter()
        .map(|(_, _, solid, history)| (solid, history))
        .collect())
}
