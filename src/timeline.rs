//! The parametric history of a part: an ordered list of steps, replayed into bodies.
//!
//! This file holds the part, its bodies and the replay. Each module holds one family of steps.

mod axes;
mod boundary_fill;
mod cells;
mod combine;
mod cross_slot;
mod emboss;
mod emboss_faces;
mod extend;
mod extrude;
mod face_edits;
mod flat_pattern;
mod holes;
mod loft;
mod math;
mod naming;
mod patch;
mod patterns;
mod profile;
mod projection;
mod revolve;
mod ruled;
mod sheet_blend;
mod sheet_metal;
mod sheets;
mod skins;
mod smooth;
mod steps;
mod surfaces;
mod sweep;
mod tab_slot;
mod transform;
mod trims;
mod unfold;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use solidcore_record::Plane;

use crate::hole::MISSING_HOLE_REFERENCE;
use crate::model::{Solid, at, write_step};
use crate::move_copy::MoveObject;
use crate::primitive::{self, PrimitiveStep};
use crate::sheet_metal::Trouble;
use crate::sheet_metal::flange::FlangeFrame;
use crate::split_body::MISSING_SPLIT_TOOL;
use crate::thread::{MISSING_THREAD_REFERENCE, ThreadStep};

use combine::{SPLIT_BODY_BASE, SPLIT_BODY_STRIDE, split_body_id};
use cross_slot::CrossSlotsMade;
use emboss::MISSING_EMBOSS_FACE;
use face_edits::{PulledBody, RoundedBody};
use flat_pattern::MISSING_FLAT_FACE;
use tab_slot::TabSlotMade;
use unfold::{Followed, MISSING_UNFOLD_FACE, OpenSheet};

pub(crate) use axes::FaceAxis;
#[cfg(target_arch = "wasm32")]
pub(crate) use axes::{RoundSurface, edge_arc_normal, round_surface};
pub(crate) use emboss_faces::face_wall;
pub(crate) use flat_pattern::FlatPattern;
pub(crate) use math::{cross, dot, magnitude, rotation_mat, unit};
#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) use naming::open_edges;
pub(crate) use naming::{BodyKind, edge_key_index, surface_plane};
pub(crate) use profile::{normalize_region, reverse_seg2, seg_point};
#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) use projection::edge_arc_center;
pub(crate) use projection::editable_segments;
#[cfg(any(test, target_arch = "wasm32"))]
pub(crate) use projection::{FaceProjection, ProjectedEdge, straight_edge_points};
pub(crate) use sheets::surface_parts;
pub use steps::{
    ChamferStep, CombineOperation, CombineStep, DatumAxis, DatumPlane, EdgeKey, EmbossEffect,
    EmbossStep, ExtrudeDirection, ExtrusionExtents, ExtrusionStep, FaceKey, FacePick, FilletEdge,
    FilletStep, LoftProfile, LoftStep, Operation, ProfilePlane, PullStep, RevolutionAxis,
    RevolutionStep, ShellStep, Step, SweepOrientation, SweepPathItem, SweepStep,
};
pub(crate) use sweep::eval_sweep_curve;

pub type BodyId = u64;

pub(crate) const MISSING_SHELL_FACE: &str =
    "The shell face is missing or ambiguous. Select a face again.";

#[derive(Clone, Serialize)]
pub struct NamedFace {
    key: FaceKey,
    #[serde(skip)]
    frame: Plane,
}

#[derive(Default)]
pub struct Part {
    pub bodies: Vec<ModelBody>,
    cosmetic_threads: Vec<ThreadStep>,
    used_ids: HashSet<u32>,
    pub(crate) blocked_fillets: Vec<u32>,
    /// Fillets and chamfers built without some of their edges, which were not found: the
    /// operation, and how many of how many edges.
    pub(crate) lost_edges: Vec<(u32, usize, usize)>,
    pub(crate) split_sources: HashMap<BodyId, BodyId>,
    /// Gears made so far, by step id, for gears that mesh with them.
    pub(crate) gears: HashMap<u32, primitive::PlacedGear>,
    /// What each body of a Trim preview is, in the order of the bodies.
    pub(crate) trim_pieces: Vec<trims::TrimPiece>,
    /// What each body of a Boundary Fill preview is, in the order of the bodies.
    pub(crate) fill_cells: Vec<boundary_fill::FillCell>,
    /// Where the last wall of a Flange preview is, or the bend of a Bend preview.
    pub(crate) flange_frame: Option<FlangeFrame>,
    /// What there is to know of each body that is a flat pattern.
    pub(crate) flat_patterns: HashMap<BodyId, FlatPattern>,
    /// What each Tab & Slot made, by its id.
    pub(crate) tab_slots: HashMap<u32, TabSlotMade>,
    /// What each Cross Slots made, by its id.
    pub(crate) cross_slots: HashMap<u32, CrossSlotsMade>,
    /// The sheets laid flat and not folded back yet, in the order they were.
    open_sheets: Vec<OpenSheet>,
    /// Why a Flat Pattern, Unfold or Refold preview has no body.
    pub(crate) flat_trouble: Option<Trouble>,
    #[cfg(target_arch = "wasm32")]
    pub(crate) split_seam_edges: HashMap<BodyId, Vec<usize>>,
}

pub(crate) const MISSING_DRAFT_FACE: &str =
    "A draft face or neutral plane is missing or ambiguous. Select it again.";

pub(crate) const MISSING_MIRROR_PLANE: &str =
    "The mirror plane face is missing or ambiguous. Select it again.";

pub(crate) const MISSING_PATTERN_REFERENCE: &str =
    "A pattern face, feature, or axis edge is missing or ambiguous. Select it again.";

pub(crate) struct MirrorResult {
    pub(crate) updated: Vec<ModelBody>,
    pub(crate) created: Vec<ModelBody>,
    /// For each created body, the body it was copied or cut from, so it can keep that body's look.
    pub(crate) sources: Vec<(BodyId, BodyId)>,
}

impl MirrorResult {
    pub(crate) fn into_bodies(mut self) -> Vec<ModelBody> {
        self.updated.extend(self.created);
        self.updated
    }
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct StepPaint {
    pub base: [f32; 3],
    pub paint: solidcore_record::brep::envelope::Paint,
}

pub struct ModelBody {
    pub(crate) step_paint: Option<StepPaint>,
    pub id: BodyId,
    pub(crate) kind: BodyKind,
    pub solid: Solid,
    /// Entries are in the same face order as the display mesh.
    pub faces: Vec<Option<NamedFace>>,
    pub face_axes: Vec<Option<FaceAxis>>,
    // Fillet references use source names for generated Revolve faces.
    edge_faces: Vec<Option<FaceKey>>,
    /// Names of faces by the profile or sketch curve they were made from, given after edge
    /// names were settled: they name the faces only, so the names of their edges, which saved
    /// references use, stay as they were.
    face_sources: Vec<Option<FaceKey>>,
    /// Flat faces a later operation cut apart from a named face, under that face's name and
    /// frame (see `name_pieces`). Kept apart from `faces` for the same reason as `face_sources`.
    piece_faces: Vec<Option<NamedFace>>,
    topology_faces: Vec<Option<FaceKey>>,
    topology_edges: Vec<Option<EdgeKey>>,
    /// Names of the open edges of a surface on their faces, by edge index, as the operation that
    /// made each gave it.
    border_names: Vec<Option<String>>,
}

pub(crate) const MISSING_FILLET_EDGE: &str =
    "The fillet edge is missing or ambiguous. Select an edge again.";

#[cfg(target_arch = "wasm32")]
pub(crate) const MISSING_CHAMFER_EDGE: &str =
    "The chamfer edge is missing or ambiguous. Select an edge again.";

#[cfg(target_arch = "wasm32")]
pub(crate) const MISSING_PULL_FACE: &str =
    "The pull face is missing or ambiguous. Select a face again.";

#[cfg(target_arch = "wasm32")]
pub(crate) const MISSING_MOVE_FACE: &str =
    "The move face is missing or ambiguous. Select a face again.";

impl Part {
    pub fn build(steps: Vec<Step>) -> Result<Self, String> {
        let (part, failure) = Self::replay(steps);
        if let Some(failure) = failure {
            return Err(failure);
        }
        let part = part.ok_or("Add an Extrude, Revolve, Loft or Sweep first")?;
        if let Some(id) = part.blocked_fillets.first() {
            return Err(format!("Operation {id}: {MISSING_FILLET_EDGE}"));
        }
        Ok(part)
    }

    pub(crate) fn replay(steps: Vec<Step>) -> (Option<Self>, Option<String>) {
        Self::replay_reporting(steps, &|| {})
    }

    /// Calls `built` after each operation, and after each body of an import instead, as one
    /// import may hold a whole file.
    pub(crate) fn replay_reporting(
        steps: Vec<Step>,
        built: &dyn Fn(),
    ) -> (Option<Self>, Option<String>) {
        crate::model::enable_kernel_fixes();
        let mut part = Self::default();
        let failure = steps
            .into_iter()
            .find_map(|step| part.apply_step_reporting(step, built).err());
        ((!part.used_ids.is_empty()).then_some(part), failure)
    }

    #[cfg(test)]
    pub(crate) fn apply_step(&mut self, step: Step) -> Result<(), String> {
        self.apply_step_reporting(step, &|| {})
    }

    /// As `replay_reporting`, for one operation.
    pub(crate) fn apply_step_reporting(
        &mut self,
        step: Step,
        built: &dyn Fn(),
    ) -> Result<(), String> {
        crate::model::enable_kernel_fixes();
        let id = step.id();
        if self.used_ids.contains(&id) {
            return Err(format!("Duplicate operation {id}"));
        }
        let import = matches!(step, Step::NativeImport { .. });
        let followed = Followed::of(&step);
        self.check_solids(&step)
            .and_then(|()| self.open_marks(&followed))
            .and_then(|marks| {
                self.apply(step, built)?;
                self.follow_open_sheets(&followed, marks)
            })
            .map_err(|message| format!("Operation {id}: {message}"))?;
        self.used_ids.insert(id);
        if !import {
            built();
        }
        Ok(())
    }

    pub(crate) fn body(&self, id: BodyId) -> Result<&ModelBody, String> {
        self.bodies
            .iter()
            .find(|body| body.id == id)
            .ok_or_else(|| format!("Body #{id} is unavailable. Choose an existing body."))
    }

    /// The bodies operations on material may take by themselves.
    fn solids(&self) -> impl Iterator<Item = &ModelBody> {
        self.bodies.iter().filter(|body| {
            body.kind == BodyKind::Solid && !self.flat_patterns.contains_key(&body.id)
        })
    }

    fn support(&self, key: &FaceKey) -> Result<(&ModelBody, usize, NamedFace), String> {
        // A face key identifies the feature that made it, independently of the body that owns it.
        let mut matches = self.bodies.iter().filter_map(|body| {
            let index = body.face_index(key)?;
            let mut face = body.planar_face(index)?;
            face.key = key.clone();
            Some((body, index, face))
        });
        match (matches.next(), matches.next()) {
            (Some(support), None) => Ok(support),
            _ => Err("The supporting face is missing or ambiguous.".into()),
        }
    }

    /// The model without its flat patterns, which are not material.
    pub fn step(&self) -> Result<String, String> {
        self.write_bodies(|body| !self.flat_patterns.contains_key(&body.id))
    }

    /// One body alone.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn body_step(&self, id: BodyId) -> Result<String, String> {
        self.body(id)?;
        self.write_bodies(|body| body.id == id)
    }

    fn write_bodies(&self, written: impl Fn(&ModelBody) -> bool) -> Result<String, String> {
        let bodies: Vec<_> = self.bodies.iter().filter(|body| written(body)).collect();
        let names = bodies
            .iter()
            .map(|body| {
                if body.id <= u32::MAX.into() {
                    format!("Body {}", body.id)
                } else {
                    let index = body.id - SPLIT_BODY_BASE;
                    format!(
                        "Body {}.{}",
                        index / SPLIT_BODY_STRIDE,
                        index % SPLIT_BODY_STRIDE + 2
                    )
                }
            })
            .collect::<Vec<_>>();
        let bodies = names
            .iter()
            .zip(bodies)
            .map(|(name, body)| (name.as_str(), &body.solid.body))
            .collect::<Vec<_>>();
        write_step(&bodies, "MirCAD part")
    }

    fn apply(&mut self, step: Step, built: &dyn Fn()) -> Result<(), String> {
        let body = match step {
            Step::NativeImport { id, records, .. } => {
                if records.is_empty() || records.len() as BodyId > SPLIT_BODY_STRIDE {
                    return Err("The import has an invalid number of solids.".into());
                }
                // A single solid keeps the face names it always had.
                let split = records.len() > 1;
                let bodies = records
                    .iter()
                    .enumerate()
                    .map(|(index, record)| {
                        let saved = solidcore_record::native::decode(record)
                            .map_err(at("Read imported solid"))?;
                        let body_id = split_body_id(id.into(), id, index);
                        let mut body = ModelBody::import_as(body_id, id, &saved.solid, split)?;
                        if let (Some(base), Some(paint)) =
                            (saved.metadata.color, saved.metadata.paint)
                        {
                            body.step_paint = Some(StepPaint { base, paint });
                        }
                        built();
                        Ok(body)
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                for body in bodies {
                    if let Some(target) =
                        self.bodies.iter_mut().find(|present| present.id == body.id)
                    {
                        *target = body;
                    } else {
                        self.bodies.push(body);
                    }
                }
                return Ok(());
            }
            Step::Extrusion(step) => {
                let mut results = self.extrude(step)?;
                if results.len() > 1 {
                    self.bodies.extend(results);
                    return Ok(());
                }
                results.pop().unwrap()
            }
            Step::ContourFlange(step) => self.contour_flange(step)?,
            Step::Flange(step) => {
                let Some(flanged) = self.flange(&step)? else {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                };
                if flanged.missing > 0 {
                    let total = step.edges.len();
                    self.lost_edges.push((step.id, flanged.missing, total));
                }
                for flanged in flanged.bodies {
                    let target = self
                        .bodies
                        .iter_mut()
                        .find(|body| body.id == flanged.id)
                        .unwrap();
                    *target = flanged;
                }
                return Ok(());
            }
            Step::TabSlot(step) => {
                let Some(made) = self.tab_slot(&step)? else {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                };
                let (total, missing) = (step.joints.len(), made.missing);
                if missing > 0 {
                    self.lost_edges.push((step.id, missing, total));
                }
                self.take_tab_slot(step.id, made);
                return Ok(());
            }
            Step::CrossSlot(step) => {
                let (bodies, made) = self.cross_slot(&step)?;
                self.take_cross_slots(step.id, bodies, made);
                return Ok(());
            }
            Step::Bend(step) => self.bend(&step)?.0,
            Step::FlatPattern(step) => match self.flat_pattern(&step) {
                Ok((body, pattern)) => {
                    self.flat_patterns.insert(body.id, pattern);
                    body
                }
                Err(trouble) if trouble.message == MISSING_FLAT_FACE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(trouble) => return Err(trouble.message),
            },
            Step::Unfold(step) => match self.unfold(&step) {
                Ok((body, open)) => {
                    self.open_sheets.push(open);
                    body
                }
                Err(trouble) if trouble.message == MISSING_UNFOLD_FACE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(trouble) => return Err(trouble.message),
            },
            Step::Refold(step) => {
                let body = self.refold(&step).map_err(|trouble| trouble.message)?;
                self.open_sheets.retain(|sheet| !sheet.is_of(step.unfold));
                body
            }
            Step::SurfaceExtrusion(step) => self.extrude_surface(step)?,
            Step::SurfaceRevolution(step) => self.revolve_surface(step)?,
            Step::Patch(step) => self.patch(&step)?,
            Step::Ruled(step) => self.ruled(&step)?,
            Step::SurfaceLoft(step) => self.loft_surface(&step)?,
            Step::SurfaceSweep(step) => self.sweep_surface(&step)?,
            step @ (Step::Stitch(_)
            | Step::Unstitch(_)
            | Step::ReverseNormal(_)
            | Step::Thicken(_)
            | Step::Trim(_)
            | Step::BoundaryFill(_)
            | Step::Extend(_)
            | Step::Untrim(_)
            | Step::OffsetSurface(_)) => {
                let id = step.id();
                match self.changed_sheets(&step) {
                    Ok(change) => self.change_sheets(change),
                    Err(error) if sheets::MISSING.contains(&error.as_str()) => {
                        self.blocked_fillets.push(id);
                    }
                    Err(error) => return Err(error),
                }
                return Ok(());
            }
            Step::Emboss(step) => match self.emboss(&step) {
                Ok(body) => body,
                Err(error) if error == MISSING_EMBOSS_FACE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::Revolution(step) => self.revolve(step)?,
            Step::Loft(step) => self.loft(step)?,
            Step::Sweep(step) => self.sweep(step)?,
            Step::Primitive(PrimitiveStep {
                id,
                shape: primitive::PrimitiveShape::Gear(gear),
                operation,
                target,
                support,
                plane,
                point,
                plane_point,
                point_offset,
            }) => {
                let placed = if let Some(mate) = gear.mate {
                    let partner = self.gears.get(&mate.gear).ok_or(
                        "The gear to mesh with is missing or comes later in the timeline.",
                    )?;
                    gear.meshed(partner, mate.position)?
                } else {
                    if support.is_some() == plane.is_some() {
                        return Err("Choose a plane or a planar face for the primitive.".into());
                    }
                    let plane = self.profile_plane(support.as_ref(), plane, &[])?;
                    let normal = cross(plane.x, plane.y);
                    let origin = plane_point.map_or_else(
                        || point + normal * point_offset,
                        |p| plane.origin + plane.x * p.x + plane.y * p.y + normal * p.z,
                    );
                    gear.placed(Plane { origin, ..plane })?
                };
                let (tool, faces) = primitive::build_gear(&placed)?;
                let mut body = self.finish_feature(id, operation, target, tool, &faces)?;
                body.name_gear_faces(id, &placed)?;
                self.gears.insert(id, placed);
                body
            }
            Step::Primitive(step) => {
                if step.support.is_some() == step.plane.is_some() {
                    return Err("Choose a plane or a planar face for the primitive.".into());
                }
                let plane = self.profile_plane(step.support.as_ref(), step.plane, &[])?;
                let normal = cross(plane.x, plane.y);
                let point = step.plane_point.map_or_else(
                    || step.point + normal * step.point_offset,
                    |p| plane.origin + plane.x * p.x + plane.y * p.y + normal * p.z,
                );
                let (tool, faces) = primitive::build(plane, point, step.shape)?;
                let mut body =
                    self.finish_feature(step.id, step.operation, step.target, tool, &faces)?;
                body.name_round_walls(step.id)?;
                body
            }
            Step::Pipe(step) => self.pipe(step)?,
            Step::Fillet(step) => {
                if let Some(results) = self.fillet(&step)? {
                    if results.missing > 0 {
                        let total = step.edges.len();
                        self.lost_edges.push((step.id, results.missing, total));
                    }
                    for RoundedBody { body: rounded, .. } in results.bodies {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == rounded.id)
                            .unwrap();
                        *target = rounded;
                    }
                } else {
                    self.blocked_fillets.push(step.id);
                }
                return Ok(());
            }
            Step::Chamfer(step) => {
                if let Some(results) = self.chamfer(&step)? {
                    if results.missing > 0 {
                        let total = step.edges.len();
                        self.lost_edges.push((step.id, results.missing, total));
                    }
                    for RoundedBody { body: bevelled, .. } in results.bodies {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == bevelled.id)
                            .unwrap();
                        *target = bevelled;
                    }
                } else {
                    self.blocked_fillets.push(step.id);
                }
                return Ok(());
            }
            Step::Pull(step) => {
                if let Some(results) = self.pull(&step)? {
                    for PulledBody { body: pulled, .. } in results {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == pulled.id)
                            .unwrap();
                        *target = pulled;
                    }
                } else {
                    self.blocked_fillets.push(step.id);
                }
                return Ok(());
            }
            Step::Shell(step) => match self.shell(&step, false) {
                Ok(result) => result.body,
                Err(error) if error == MISSING_SHELL_FACE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::CellGrid(step) => {
                for body in self.cell_grid(&step)? {
                    match self.bodies.iter_mut().find(|slot| slot.id == body.id) {
                        Some(slot) => *slot = body,
                        None => self.bodies.push(body),
                    }
                }
                return Ok(());
            }
            Step::Hole(step) => match self.hole(&step) {
                Ok(body) => body,
                Err(error) if error == MISSING_HOLE_REFERENCE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::Thread(operation) => {
                let id = operation.id();
                let steps = operation.steps();
                match self.threads(&steps) {
                    Ok((guides, updated)) => {
                        self.cosmetic_threads.extend(
                            steps
                                .into_iter()
                                .zip(guides)
                                .filter(|(step, _)| !step.modeled)
                                .filter_map(|(step, located)| {
                                    match updated.iter().find(|body| body.id == step.target) {
                                        Some(body) => body.cosmetic_thread(step, &located.guide),
                                        None => Some(step),
                                    }
                                }),
                        );
                        for body in updated {
                            let target = self
                                .bodies
                                .iter_mut()
                                .find(|target| target.id == body.id)
                                .unwrap();
                            *target = body;
                        }
                    }
                    Err(error) if error == MISSING_THREAD_REFERENCE => {
                        self.blocked_fillets.push(id)
                    }
                    Err(error) => return Err(error),
                }
                return Ok(());
            }
            Step::Draft(step) => match self.draft_input(&step) {
                Ok(input) => Self::draft_body(input, &step)?.0,
                Err(error) if error == MISSING_DRAFT_FACE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::Move(step) => match step.object {
                MoveObject::Bodies => {
                    let results = self.move_bodies(&step)?;
                    if step.create_copy {
                        self.bodies.extend(results);
                    } else {
                        for moved in results {
                            let target = self
                                .bodies
                                .iter_mut()
                                .find(|body| body.id == moved.id)
                                .unwrap();
                            *target = moved;
                        }
                    }
                    return Ok(());
                }
                MoveObject::Faces => {
                    if let Some(results) = self.move_faces(&step)? {
                        for PulledBody { body: moved, .. } in results {
                            let target = self
                                .bodies
                                .iter_mut()
                                .find(|body| body.id == moved.id)
                                .unwrap();
                            *target = moved;
                        }
                    } else {
                        self.blocked_fillets.push(step.id);
                    }
                    return Ok(());
                }
            },
            Step::Scale(step) => {
                let results = self.scale_bodies(&step)?;
                for scaled in results {
                    let target = self
                        .bodies
                        .iter_mut()
                        .find(|body| body.id == scaled.id)
                        .unwrap();
                    *target = scaled;
                }
                return Ok(());
            }
            Step::Mirror(step) => match self.mirror(&step) {
                Ok(result) => {
                    for replaced in result.updated {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == replaced.id)
                            .unwrap();
                        *target = replaced;
                    }
                    self.split_sources.extend(result.sources);
                    self.bodies.extend(result.created);
                    return Ok(());
                }
                Err(error)
                    if error == MISSING_MIRROR_PLANE || error == MISSING_PATTERN_REFERENCE =>
                {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::RectangularPattern(step) => match self.rectangular_pattern(&step) {
                Ok(result) => {
                    for replaced in result.updated {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == replaced.id)
                            .unwrap();
                        *target = replaced;
                    }
                    self.split_sources.extend(result.sources);
                    self.bodies.extend(result.created);
                    return Ok(());
                }
                Err(error) if error == MISSING_PATTERN_REFERENCE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::CircularPattern(step) => match self.circular_pattern(&step) {
                Ok(result) => {
                    for replaced in result.updated {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == replaced.id)
                            .unwrap();
                        *target = replaced;
                    }
                    self.split_sources.extend(result.sources);
                    self.bodies.extend(result.created);
                    return Ok(());
                }
                Err(error) if error == MISSING_PATTERN_REFERENCE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::PathPattern(step) => match self.path_pattern(&step) {
                Ok(result) => {
                    for replaced in result.updated {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == replaced.id)
                            .unwrap();
                        *target = replaced;
                    }
                    self.split_sources.extend(result.sources);
                    self.bodies.extend(result.created);
                    return Ok(());
                }
                Err(error) if error == MISSING_PATTERN_REFERENCE => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::Remove(step) => return self.remove(step),
            Step::Combine(step) => {
                let mut results = self.combine(&step)?.into_iter();
                if !step.keep_tools {
                    self.bodies.retain(|body| !step.tools.contains(&body.id));
                }
                let target = self
                    .bodies
                    .iter_mut()
                    .find(|body| body.id == step.target)
                    .unwrap();
                *target = results.next().unwrap();
                self.bodies.extend(results);
                return Ok(());
            }
            Step::SplitBody(step) => match self.split_body(&step) {
                Ok(result) => {
                    for replaced in result.updated {
                        let target = self
                            .bodies
                            .iter_mut()
                            .find(|body| body.id == replaced.id)
                            .unwrap();
                        *target = replaced;
                    }
                    for (created, source_id) in result.created {
                        self.split_sources.insert(created.id, source_id);
                        self.bodies.push(created);
                    }
                    return Ok(());
                }
                Err(error) if error == MISSING_SPLIT_TOOL => {
                    self.blocked_fillets.push(step.id);
                    return Ok(());
                }
                Err(error) => return Err(error),
            },
            Step::Union { id, target, source } => {
                if target == source {
                    return Err("Choose two different bodies for Union.".into());
                }
                let joined = self.body(target)?.union(id, self.body(source)?)?;
                let target = self
                    .bodies
                    .iter_mut()
                    .find(|body| body.id == target)
                    .unwrap();
                *target = joined;
                self.bodies.retain(|body| body.id != source);
                return Ok(());
            }
        };
        if let Some(target) = self.bodies.iter_mut().find(|present| present.id == body.id) {
            *target = body;
        } else {
            self.bodies.push(body);
        }
        Ok(())
    }

    fn profile_plane(
        &self,
        support: Option<&FaceKey>,
        placement: Option<ProfilePlane>,
        faces: &[FaceKey],
    ) -> Result<Plane, String> {
        if let Some(key) = support {
            Ok(self.support(key)?.2.frame)
        } else if let Some(placement) = placement {
            placement.frame()
        } else if let Some(face) = faces.first() {
            Ok(self.support(face)?.2.frame)
        } else {
            Ok(Plane::XY)
        }
    }
}
