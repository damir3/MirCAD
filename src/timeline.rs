use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use solidcore_ops::blend::tangent_chain;
use solidcore_ops::boolean::{boolean, union_all, union_copies};
use solidcore_ops::history::{FaceOrigin, History, Made, recorded_into};
use solidcore_ops::offset::{draft, offset_faces};
use solidcore_ops::prism::{
    EXTRUDE_TOLERANCE, LoopPlacement, PlanarPiece, extrude_planar_regions, loop_placement,
    planar_edges, planar_regions_boolean, region_area,
};
use solidcore_ops::spline_projection::split_spline;
use solidcore_ops::stitch::merge_faces;
use solidcore_ops::sweep::controlled::{
    ControlledSweep, Orientation as ControlledOrientation, Piece as ControlledPiece,
    RailFit as ControlledRailFit, sweep_controlled,
};
use solidcore_ops::sweep::{
    Affine as SweepAffine, Curve as SweepCurve, DraftCorner, Ends as SweepEnds, LoftSection,
    SweepFrame, extrude as sweep_extrude, loft as sweep_loft, match_loft_sections,
    revolve as sweep_revolve, sweep_placed, sweep_stations,
};
use solidcore_ops::{Body, BooleanOp, Error};
use solidcore_record::brep::{Brep, Curve, Edge, Face, Loop, Surface};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::cell_grid::build::{Joining, batch_prisms};
use crate::cell_grid::lattice::CellShape;
use crate::cell_grid::step::{CellGridMode, CellGridStep};
use crate::chamfer::{ChamferCornerType, ChamferFrame, ChamferParameters, chamfer_edge_frame};
#[cfg(any(test, target_arch = "wasm32"))]
use crate::draft::DraftFrame;
use crate::draft::{self as draft_tool, DraftNeutralPlane, DraftStep};
use crate::fillet::{FilletCornerType, FilletParameters};
use crate::hole::{self, HolePosition, HoleStep, MISSING_HOLE_REFERENCE};
#[cfg(test)]
use crate::mirror::MirrorOperation;
use crate::mirror::{self as mirror_tool, MirrorPlane, MirrorStep, mirror_body_geometry};
use crate::model::{Solid, at, write_step};
use crate::move_copy::{
    self as move_tool, MoveObject, MoveStep, apply_point, apply_vector, move_body_geometry,
    step_motion,
};
#[cfg(test)]
use crate::pattern as pattern_tool;
use crate::pattern::{
    CircularAxis, CircularPatternStep, GlobalAxis, PathPatternStep, PatternAxis, PatternObject,
    RectangularPatternStep, SampledPath, circular_pattern_transforms, path_pattern_transforms,
    pattern_faces_on_body_with_transforms, pattern_offsets, perpendicular_axis,
};
use crate::primitive::{self, PipeStep, PrimitiveStep};
use crate::pull::{PullFrame, pull_face_frame, pull_faces, validate_pull_distance};
use crate::remove::{RemovePick, RemoveStep, remove_faces};
#[cfg(test)]
use crate::scale as scale_tool;
use crate::scale::{
    ScaleStep, apply_normal, is_identity_scale, resolved_factors, scale_body_geometry, scale_matrix,
};
#[cfg(target_arch = "wasm32")]
use crate::shell::ShellFrame;
use crate::shell::{ShellParameters, hollow};
use crate::split_body::{self as split_tool, MISSING_SPLIT_TOOL, SplitBodyStep, SplitTool};
use crate::sweep_follow::{Laws, check_bends, has_corners, start_at_profile, sweep_follow};
use crate::thread::{
    self, LocatedThreadGuide, MISSING_THREAD_REFERENCE, ThreadFace, ThreadOperation, ThreadSpan,
    ThreadStep, ThreadStock,
};

pub type BodyId = u64;

// Extra bodies from one feature live above the u32 feature ID range. Keep this encoding in
// sync with splitBodyOwner in the frontend, and within JavaScript's safe integer range.
const SPLIT_BODY_BASE: BodyId = 1 << 32;
const SPLIT_BODY_STRIDE: BodyId = 1 << 20;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FaceKey {
    pub feature: u32,
    pub role: String,
}

/// A blendable edge, identified by its adjacent faces or by its operation and topology.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EdgeKey {
    Faces {
        faces: [FaceKey; 2],
    },
    Topology {
        feature: u32,
        signature: String,
        index: usize,
    },
}

#[derive(Clone, Deserialize)]
pub struct FilletEdge {
    pub body: BodyId,
    pub edge: EdgeKey,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FacePick {
    pub body: BodyId,
    pub face: FaceKey,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullStep {
    pub id: u32,
    pub faces: Vec<FacePick>,
    pub distance: f64,
}

pub(crate) struct PulledBody {
    pub body: ModelBody,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub moved_faces: Vec<usize>,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub face_map: Vec<Option<usize>>,
}

#[derive(Deserialize)]
pub struct ShellStep {
    pub id: u32,
    pub target: BodyId,
    #[serde(default)]
    pub faces: Vec<FaceKey>,
    #[serde(flatten)]
    pub parameters: ShellParameters,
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

pub(crate) const MISSING_SHELL_FACE: &str =
    "The shell face is missing or ambiguous. Select a face again.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilletStep {
    pub id: u32,
    pub edges: Vec<FilletEdge>,
    pub parameters: FilletParameters,
    pub tangent_chain: bool,
    #[serde(default)]
    pub corner_type: FilletCornerType,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChamferStep {
    pub id: u32,
    pub edges: Vec<FilletEdge>,
    pub parameters: ChamferParameters,
    pub tangent_chain: bool,
    #[serde(default)]
    pub corner_type: ChamferCornerType,
}

pub(crate) struct RoundedBody {
    pub body: ModelBody,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub chain: Vec<usize>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    New,
    Join,
    Cut,
    Intersect,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum DatumAxis {
    Xy,
    Xz,
    Yz,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct DatumPlane {
    pub axis: DatumAxis,
    pub offset: f64,
    #[serde(default)]
    pub z_up: bool,
}

impl DatumPlane {
    fn frame(self) -> Result<Plane, String> {
        if !self.offset.is_finite() {
            return Err("Sketch plane offset must be finite.".into());
        }
        let mut plane = match self.axis {
            DatumAxis::Xy => Plane::XY,
            DatumAxis::Xz => Plane::XZ,
            DatumAxis::Yz => Plane::YZ,
        };
        // Datum offsets keep their world-axis sign when the sketch axes turn.
        plane.origin = cross(plane.x, plane.y) * self.offset;
        if matches!(self.axis, DatumAxis::Xz) && self.z_up {
            plane.y = Vec3::Z;
        }
        Ok(plane)
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(untagged)]
pub enum ProfilePlane {
    Datum(DatumPlane),
    Frame(Plane),
}

impl ProfilePlane {
    fn frame(self) -> Result<Plane, String> {
        let plane = match self {
            Self::Datum(datum) => return datum.frame(),
            Self::Frame(plane) => plane,
        };
        let finite = [plane.origin, plane.x, plane.y]
            .iter()
            .all(|v| v.x.is_finite() && v.y.is_finite() && v.z.is_finite());
        let orthonormal = (magnitude(plane.x) - 1.0).abs() <= 1e-8
            && (magnitude(plane.y) - 1.0).abs() <= 1e-8
            && dot(plane.x, plane.y).abs() <= 1e-8;
        if finite && orthonormal {
            Ok(plane)
        } else {
            Err("Sketch plane must have a finite origin and orthonormal axes.".into())
        }
    }
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExtrudeDirection {
    #[default]
    One,
    Two,
    Symmetric,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExtrusionExtents {
    pub direction: ExtrudeDirection,
    pub depth2: f64,
    pub taper_angle2: f64,
    pub offset: f64,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtrusionStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    #[serde(default)]
    pub profile: Option<Region2>,
    #[serde(default)]
    pub profiles: Vec<Region2>,
    #[serde(default)]
    pub faces: Vec<FaceKey>,
    pub depth: f64,
    #[serde(default)]
    pub taper_angle: f64,
    #[serde(flatten)]
    pub extents: ExtrusionExtents,
    pub operation: Operation,
    pub target: Option<BodyId>,
    pub reverse: bool,
    #[serde(default)]
    pub sides: Vec<Side>,
    #[serde(default)]
    pub circular_sides: Vec<CircularSide>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevolutionStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    pub profiles: Vec<Region2>,
    pub faces: Vec<FaceKey>,
    pub axis: RevolutionAxis,
    pub start_angle: f64,
    pub sweep_angle: f64,
    #[serde(default)]
    pub profile_sides: Vec<Vec<Side>>,
    pub operation: Operation,
    pub target: Option<BodyId>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RevolutionAxis {
    Line {
        a: Vec3,
        b: Vec3,
    },
    Edge {
        body: BodyId,
        edge: EdgeKey,
    },
    Face {
        face: FaceKey,
        #[serde(default)]
        intersection: bool,
        #[serde(default)]
        boundary: Option<String>,
    },
}

#[derive(Clone, Serialize)]
pub struct FaceAxis {
    pub key: FaceKey,
    origin: Vec3,
    direction: Vec3,
    planar: bool,
    boundary: Vec<AxisBoundary>,
}

#[derive(Clone, Serialize)]
struct AxisBoundary {
    key: String,
    a: Vec3,
    b: Vec3,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum LoftProfile {
    Sketch {
        support: Option<FaceKey>,
        plane: Option<ProfilePlane>,
        profile: Region2,
    },
    Face {
        face: FaceKey,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoftStep {
    pub id: u32,
    pub profiles: Vec<LoftProfile>,
    pub operation: Operation,
    pub target: Option<BodyId>,
}

fn default_true() -> bool {
    true
}

fn default_one() -> f64 {
    1.0
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SweepOrientation {
    #[default]
    Parallel,
    Perpendicular,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SweepPathItem {
    Sketch {
        support: Option<FaceKey>,
        plane: Option<ProfilePlane>,
        segments: Vec<Seg2>,
    },
    Edge {
        body: BodyId,
        edge: EdgeKey,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    #[serde(default)]
    pub profiles: Vec<Region2>,
    #[serde(default)]
    pub faces: Vec<FaceKey>,
    pub path: Vec<SweepPathItem>,
    #[serde(default = "default_true")]
    pub chain_selection: bool,
    #[serde(default)]
    pub orientation: SweepOrientation,
    #[serde(default)]
    pub twist: f64,
    #[serde(default = "default_one")]
    pub end_scale: f64,
    pub operation: Operation,
    pub target: Option<BodyId>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CombineOperation {
    Join,
    Cut,
    #[serde(alias = "intersection")]
    Intersect,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CombineStep {
    pub id: u32,
    pub target: BodyId,
    pub tools: Vec<BodyId>,
    pub operation: CombineOperation,
    #[serde(default)]
    pub offset: f64,
    #[serde(default)]
    pub keep_tools: bool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Step {
    #[serde(rename = "step_import")]
    StepImport {
        id: u32,
        record: String,
    },
    /// Imported solids as native records, one body each: the first takes the operation's id,
    /// the rest are its extra bodies. The records travel beside the JSON, `count` of them.
    #[serde(rename = "native_import")]
    NativeImport {
        id: u32,
        #[serde(default = "one")]
        count: usize,
        #[serde(skip)]
        records: Vec<Vec<u8>>,
    },
    Extrusion(ExtrusionStep),
    Revolution(RevolutionStep),
    Loft(LoftStep),
    Sweep(SweepStep),
    Primitive(PrimitiveStep),
    Pipe(PipeStep),
    Fillet(FilletStep),
    Chamfer(ChamferStep),
    Pull(PullStep),
    Shell(ShellStep),
    Hole(HoleStep),
    Thread(ThreadOperation),
    Draft(DraftStep),
    Move(MoveStep),
    Scale(ScaleStep),
    Mirror(MirrorStep),
    #[serde(rename = "rectangular_pattern")]
    RectangularPattern(RectangularPatternStep),
    #[serde(rename = "circular_pattern")]
    CircularPattern(CircularPatternStep),
    #[serde(rename = "path_pattern")]
    PathPattern(PathPatternStep),
    Remove(RemoveStep),
    Combine(CombineStep),
    #[serde(rename = "split_body")]
    SplitBody(SplitBodyStep),
    #[serde(rename = "cell_grid")]
    CellGrid(CellGridStep),
    Union {
        id: u32,
        target: BodyId,
        source: BodyId,
    },
}

impl Step {
    fn id(&self) -> u32 {
        match self {
            Self::StepImport { id, .. } | Self::NativeImport { id, .. } => *id,
            Self::Extrusion(step) => step.id,
            Self::Revolution(step) => step.id,
            Self::Loft(step) => step.id,
            Self::Sweep(step) => step.id,
            Self::Primitive(step) => step.id,
            Self::Pipe(step) => step.id,
            Self::Fillet(step) => step.id,
            Self::Chamfer(step) => step.id,
            Self::Pull(step) => step.id,
            Self::Shell(step) => step.id,
            Self::Hole(step) => step.id,
            Self::Thread(step) => step.id(),
            Self::Draft(step) => step.id,
            Self::Move(step) => step.id,
            Self::Scale(step) => step.id,
            Self::Mirror(step) => step.id,
            Self::RectangularPattern(step) => step.id,
            Self::CircularPattern(step) => step.id,
            Self::PathPattern(step) => step.id,
            Self::Remove(step) => step.id,
            Self::Combine(step) => step.id,
            Self::SplitBody(step) => step.id,
            Self::CellGrid(step) => step.id,
            Self::Union { id, .. } => *id,
        }
    }
}

#[derive(Clone, Deserialize)]
pub struct Side {
    id: String,
    a: Vec2,
    b: Vec2,
}

#[derive(Clone, Deserialize)]
pub struct CircularSide {
    id: String,
    center: Vec2,
    radius: f64,
}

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
    pub(crate) split_sources: HashMap<BodyId, BodyId>,
    /// Gears made so far, by step id, for gears that mesh with them.
    pub(crate) gears: HashMap<u32, primitive::PlacedGear>,
    #[cfg(target_arch = "wasm32")]
    pub(crate) split_seam_edges: HashMap<BodyId, Vec<usize>>,
}

pub(crate) struct SplitBodyResult {
    pub updated: Vec<ModelBody>,
    pub created: Vec<(ModelBody, BodyId)>,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub seam_edges: HashMap<BodyId, Vec<usize>>,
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

#[cfg(target_arch = "wasm32")]
impl MirrorResult {
    pub(crate) fn into_bodies(mut self) -> Vec<ModelBody> {
        self.updated.extend(self.created);
        self.updated
    }
}

pub struct ModelBody {
    pub id: BodyId,
    pub solid: Solid,
    /// Entries are in the same face order as the display mesh.
    pub faces: Vec<Option<NamedFace>>,
    pub face_axes: Vec<Option<FaceAxis>>,
    // Fillet references use source names for generated Revolve faces.
    edge_faces: Vec<Option<FaceKey>>,
    topology_faces: Vec<Option<FaceKey>>,
    topology_edges: Vec<Option<EdgeKey>>,
}

#[derive(Serialize)]
pub(crate) struct FaceProjection {
    pub frame: Plane,
    pub edges: Vec<ProjectedEdge>,
    pub region: Option<Region2>,
}

#[derive(Serialize)]
pub struct ProjectedEdge {
    key: String,
    segments: Vec<Seg2>,
    approximate: bool,
    vertices: [[f64; 2]; 2],
    points: Vec<[f64; 2]>,
    line: Option<ProjectedLine>,
    /// Projected on its own, not as a boundary edge of the supporting face.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    reference: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    construction: bool,
}

impl ProjectedEdge {
    pub(crate) fn reference(
        key: String,
        construction: bool,
        segments: Vec<Seg2>,
        approximate: bool,
        vertices: [[f64; 2]; 2],
        points: Vec<[f64; 2]>,
    ) -> Self {
        Self {
            key,
            segments,
            approximate,
            vertices,
            points,
            line: None,
            reference: true,
            construction,
        }
    }
}

#[derive(Serialize)]
pub struct ProjectedLine {
    neighbour: FaceKey,
    a: [f64; 2],
    b: [f64; 2],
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

#[derive(Clone, Copy)]
enum CopyTransforms<'a> {
    Pattern(&'a [solidcore_ops::affine::Matrix]),
    Mirror(&'a solidcore_ops::affine::Matrix),
}

impl<'a> CopyTransforms<'a> {
    fn matrices(self) -> &'a [solidcore_ops::affine::Matrix] {
        match self {
            Self::Pattern(matrices) => matrices,
            Self::Mirror(matrix) => std::slice::from_ref(matrix),
        }
    }
}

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
        crate::model::enable_kernel_fixes();
        let mut part = Self::default();
        let failure = steps
            .into_iter()
            .find_map(|step| part.apply_step(step).err());
        ((!part.used_ids.is_empty()).then_some(part), failure)
    }

    pub(crate) fn apply_step(&mut self, step: Step) -> Result<(), String> {
        crate::model::enable_kernel_fixes();
        let id = step.id();
        if self.used_ids.contains(&id) {
            return Err(format!("Duplicate operation {id}"));
        }
        self.apply(step)
            .map_err(|message| format!("Operation {id}: {message}"))?;
        self.used_ids.insert(id);
        Ok(())
    }

    pub(crate) fn fillet(&self, step: &FilletStep) -> Result<Option<Vec<RoundedBody>>, String> {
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
        for (id, edges) in groups {
            let Some(body) = self.body(id)?.fillet(step, &edges)? else {
                return Ok(None);
            };
            results.push(body);
        }
        Ok(Some(results))
    }

    pub(crate) fn chamfer(&self, step: &ChamferStep) -> Result<Option<Vec<RoundedBody>>, String> {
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
        for (id, edges) in groups {
            let Some(body) = self.body(id)?.chamfer(step, &edges)? else {
                return Ok(None);
            };
            results.push(body);
        }
        Ok(Some(results))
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

    fn remove(&mut self, step: RemoveStep) -> Result<(), String> {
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
            let keys = body.face_keys();
            let indices = faces
                .iter()
                .map(|face| {
                    let mut matches = keys
                        .iter()
                        .enumerate()
                        .filter(|(_, key)| key.as_ref() == Some(face));
                    let (index, _) = matches.next()?;
                    matches.next().is_none().then_some(index)
                })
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
            results.push(source.move_body(step.id, copy_index, &matrix, moving)?);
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
                let index = reference
                    .face_keys()
                    .iter()
                    .position(|key| key.as_ref() == Some(face))
                    .ok_or(MISSING_MIRROR_PLANE)?;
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
        )
    }

    fn apply_boolean_copies(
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
                            for body in &self.bodies {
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
                        for body in &self.bodies {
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
                    .edge_keys(&record)
                    .iter()
                    .position(|key| key.as_ref() == Some(edge))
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
                    .edge_keys(&record)
                    .iter()
                    .position(|key| key.as_ref() == Some(edge))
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
                let index = target
                    .face_keys()
                    .iter()
                    .position(|key| key.as_ref() == Some(face))
                    .ok_or(MISSING_PATTERN_REFERENCE)?;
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
                mirrored.push((id, self.body(id)?.mirror_body(step_id, index, matrix)?));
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
                let moved = source.move_body(step_id, Some(copy_index), matrix, true)?;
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
        )
    }

    fn apply_object_pattern_transforms(
        &self,
        step_id: u32,
        object: PatternObject,
        bodies: &[BodyId],
        faces: &[FacePick],
        features: &[u32],
        operation: Operation,
        target: Option<BodyId>,
        transforms: CopyTransforms<'_>,
    ) -> Result<MirrorResult, String> {
        match object {
            PatternObject::Bodies => {
                self.apply_body_pattern_transforms(step_id, bodies, operation, target, transforms)
            }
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
                    let keys = source.face_keys();
                    let mut indices = Vec::with_capacity(face_keys.len());
                    for face in face_keys {
                        let index = keys
                            .iter()
                            .position(|key| key.as_ref() == Some(face))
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
                        let keys = body.face_keys();
                        if let Some(idx) = keys.iter().position(|k| k.as_ref() == Some(&pick.face))
                        {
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
        )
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
        let keys = source.face_keys();
        let mut indices = Vec::with_capacity(step.faces.len());
        for face in &step.faces {
            let index = keys
                .iter()
                .position(|key| key.as_ref() == Some(face))
                .ok_or(MISSING_SHELL_FACE)?;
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
        let keys = source.face_keys();
        let mut indices = Vec::with_capacity(step.faces.len());
        for face in &step.faces {
            let index = keys
                .iter()
                .position(|key| key.as_ref() == Some(face))
                .ok_or(MISSING_DRAFT_FACE)?;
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
                let index = reference
                    .face_keys()
                    .iter()
                    .position(|key| key.as_ref() == Some(face))
                    .ok_or(MISSING_DRAFT_FACE)?;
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
                .filter_map(|edge| edge_keys.iter().position(|key| key.as_ref() == Some(*edge)))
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

    pub(crate) fn body(&self, id: BodyId) -> Result<&ModelBody, String> {
        self.bodies
            .iter()
            .find(|body| body.id == id)
            .ok_or_else(|| format!("Body #{id} is unavailable. Choose an existing body."))
    }

    fn support(&self, key: &FaceKey) -> Result<(&ModelBody, usize, NamedFace), String> {
        // A face key identifies the feature that made it, independently of the body that owns it.
        let mut matches = self.bodies.iter().flat_map(|body| {
            body.faces
                .iter()
                .zip(&body.face_axes)
                .enumerate()
                .filter_map(move |(index, (face, axis))| {
                    let named = face.as_ref().filter(|face| &face.key == key).cloned();
                    let face = named.or_else(|| {
                        // Expose additional planar profile faces without renaming old projected edges.
                        let axis = axis
                            .as_ref()
                            .filter(|axis| axis.planar && &axis.key == key)?;
                        axis.planar_face()
                    })?;
                    Some((body, index, face))
                })
        });
        match (matches.next(), matches.next()) {
            (Some(support), None) => Ok(support),
            _ => Err("The supporting face is missing or ambiguous.".into()),
        }
    }

    pub fn projection(&self, support: &FaceKey) -> Result<Vec<ProjectedEdge>, String> {
        Ok(self.face_projection(support)?.edges)
    }

    pub(crate) fn face_projection(&self, support: &FaceKey) -> Result<FaceProjection, String> {
        self.sketch_projection(support, false)
    }

    pub(crate) fn sketch_projection(
        &self,
        support: &FaceKey,
        z_up: bool,
    ) -> Result<FaceProjection, String> {
        let (body, index, mut support) = self.support(support)?;
        // Orient the frame before projecting curves so their local coordinates
        // and the outward normal stay consistent. Older sketches keep their axes.
        let frame = &mut support.frame;
        let normal = cross(frame.x, frame.y);
        if z_up && normal.z.abs() < 1e-8 {
            if let Some(right) = unit(cross(Vec3::Z, normal)) {
                frame.x = right;
                frame.y = cross(normal, right);
            }
        }
        Ok(FaceProjection {
            frame: support.frame,
            edges: body.projection(index, &support)?,
            region: body.face_region(index, support.frame).ok(),
        })
    }

    pub fn step(&self) -> Result<String, String> {
        let names = self
            .bodies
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
            .zip(&self.bodies)
            .map(|(name, body)| (name.as_str(), &body.solid.body))
            .collect::<Vec<_>>();
        write_step(&bodies, "MirCAD part")
    }

    fn apply(&mut self, step: Step) -> Result<(), String> {
        let body = match step {
            Step::StepImport { id, record } => {
                let record =
                    serde_json::from_str::<Brep>(&record).map_err(at("Read imported solid"))?;
                ModelBody::from_import(id, &record)?
            }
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
                        ModelBody::import_as(body_id, id, &saved.solid, split)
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
                self.finish_feature(step.id, step.operation, step.target, tool, &faces)?
            }
            Step::Pipe(step) => self.pipe(step)?,
            Step::Fillet(step) => {
                if let Some(results) = self.fillet(&step)? {
                    for RoundedBody { body: rounded, .. } in results {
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
                    for RoundedBody { body: bevelled, .. } in results {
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

    /// The cell grid step with its faces read into fields on its plane, and that plane. The
    /// faces' bodies are the ones cut when the step chooses none.
    fn cell_grid_fields(&self, step: &CellGridStep) -> Result<(CellGridStep, Plane), String> {
        let curved = step.faces.iter().any(|key| {
            self.bodies.iter().any(|body| {
                body.face_axes
                    .iter()
                    .flatten()
                    .any(|axis| &axis.key == key && !axis.planar)
            })
        });
        if curved {
            return Err("The cell grid needs planar faces: a chosen face is curved.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &step.faces)?;
        let mut step = step.clone();
        let mut bodies = Vec::new();
        for key in std::mem::take(&mut step.faces) {
            let (body, index, named) = self.support(&key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err(
                    "All the cell grid's profiles and faces must lie on the same plane.".into(),
                );
            }
            let region = body.face_region(index, plane)?;
            step.profiles.push(normalize_region(region));
            if !bodies.contains(&body.id) {
                bodies.push(body.id);
            }
        }
        if step.targets.is_empty() {
            step.targets = bodies;
        }
        step.check()?;
        Ok((step, plane))
    }

    /// The cell grid's outlines and counts, and the bodies it would cut, without building any
    /// solid.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn cell_grid_preview(
        &self,
        step: &CellGridStep,
    ) -> Result<crate::cell_grid::step::CellGridPreview, String> {
        let (step, plane) = self.cell_grid_fields(step)?;
        let step = &step;
        let grid = step.plan()?;
        let rounded = match step.shape {
            CellShape::Circle => false,
            CellShape::Sketch => step.cell_profile.as_ref().is_some_and(|profile| {
                profile
                    .outer
                    .segs
                    .iter()
                    .any(|seg| matches!(seg, Seg2::Arc { .. }))
            }),
            _ => step.corner_radius > 0.0,
        };
        let mut preview = crate::cell_grid::step::preview(&grid, &plane, rounded);
        let targets = self
            .cell_grid_targets(step, plane, &grid)
            .unwrap_or_default();
        preview.targets = match (step.mode, step.span()) {
            // Raised cells join only what they touch: worth extruding them to know.
            // Raised cells join only what they touch. One cell's prism touching a body is
            // enough, and much cheaper to find than the whole grid's.
            (CellGridMode::Raised, Some((start, end))) if step.targets.is_empty() => {
                let mut touched = Vec::new();
                for (body, _) in targets {
                    for cell in &grid.cells {
                        let prisms = batch_prisms(&plane, std::slice::from_ref(cell), start, end)?;
                        if !self
                            .touching(&prisms, vec![(body, [[0.0; 2]; 3])])?
                            .is_empty()
                        {
                            touched.push(body.id);
                            break;
                        }
                    }
                }
                touched
            }
            _ => targets.iter().map(|(body, _)| body.id).collect(),
        };
        Ok(preview)
    }

    /// The bodies a cell grid cuts, each with its box in plane coordinates: `(u, v)` across
    /// the sketch plane, `w` along its normal. Without chosen bodies, every body whose box
    /// meets the cells' box (and their depth, unless they go through all).
    fn cell_grid_targets(
        &self,
        step: &CellGridStep,
        plane: Plane,
        grid: &crate::cell_grid::step::PlannedGrid,
    ) -> Result<Vec<(&ModelBody, [[f64; 2]; 3])>, String> {
        let normal = cross(plane.x, plane.y);
        let local_box = |body: &ModelBody| -> Result<[[f64; 2]; 3], String> {
            let (min, max) = body
                .solid
                .body
                .bounds()
                .map_err(at("Measure cell grid target"))?;
            let mut span = [[f64::INFINITY, f64::NEG_INFINITY]; 3];
            for corner in 0..8 {
                let p = Vec3::new(
                    if corner & 1 == 0 { min[0] } else { max[0] },
                    if corner & 2 == 0 { min[1] } else { max[1] },
                    if corner & 4 == 0 { min[2] } else { max[2] },
                ) - plane.origin;
                for (axis, value) in [dot(p, plane.x), dot(p, plane.y), dot(p, normal)]
                    .into_iter()
                    .enumerate()
                {
                    span[axis][0] = span[axis][0].min(value);
                    span[axis][1] = span[axis][1].max(value);
                }
            }
            Ok(span)
        };
        let mut targets = Vec::new();
        if !step.targets.is_empty() {
            let mut seen = HashSet::new();
            for &id in &step.targets {
                if !seen.insert(id) {
                    return Err("A body can only be selected once.".into());
                }
                let body = self.body(id)?;
                targets.push((body, local_box(body)?));
            }
            return Ok(targets);
        }
        let mut cells_box = [[f64::INFINITY, f64::NEG_INFINITY]; 2];
        for cell in &grid.cells {
            let b = crate::cell_grid::build::region_box(cell)
                .ok_or("A cell outline has a segment other than a line or an arc.")?;
            cells_box[0] = [cells_box[0][0].min(b.min.x), cells_box[0][1].max(b.max.x)];
            cells_box[1] = [cells_box[1][0].min(b.min.y), cells_box[1][1].max(b.max.y)];
        }
        let span = step.span();
        // Raised cells join what they stand on: touching counts.
        let raised = step.mode == CellGridMode::Raised;
        let touch = if raised { EXTRUDE_TOLERANCE } else { 0.0 };
        for body in &self.bodies {
            let b = local_box(body)?;
            let across = (0..2).all(|k| b[k][0] <= cells_box[k][1] && cells_box[k][0] <= b[k][1]);
            let along =
                span.is_none_or(|(start, end)| b[2][0] < end + touch && start - touch < b[2][1]);
            if across && along {
                targets.push((body, b));
            }
        }
        if targets.is_empty() && !raised {
            return Err("No body lies under the cell grid.".into());
        }
        Ok(targets)
    }

    /// Cut the planned cells out of each target body. Cells are extruded in batches whose
    /// prisms lie apart, so the kernel builds each batch without booleans between cells.
    pub(crate) fn cell_grid(&self, step: &CellGridStep) -> Result<Vec<ModelBody>, String> {
        let (step, plane) = self.cell_grid_fields(step)?;
        let step = &step;
        let grid = step.plan()?;
        let targets = self.cell_grid_targets(step, plane, &grid)?;
        let span = step.span();
        if step.mode == CellGridMode::Raised {
            let (start, end) = span.ok_or("Raised cells need a height.")?;
            return self.raise_cells(step, &plane, &grid.cells, start, end, targets);
        }
        // Measured on a 100×60×3 plate (release): plain hexagons, Voronoi cells and
        // round-cornered triangles cut faster one batch at a time; other shapes united first.
        let joining = match step.shape {
            CellShape::Hexagon if step.corner_radius == 0.0 => Joining::SubtractEach,
            CellShape::Voronoi => Joining::SubtractEach,
            CellShape::Triangle if step.corner_radius > 0.0 => Joining::SubtractEach,
            _ => Joining::UniteThenSubtract,
        };
        targets
            .into_iter()
            .map(|(target, b)| {
                let (start, end) = span.unwrap_or_else(|| {
                    let pad = 1.0 + (b[2][1] - b[2][0]).abs() * 0.01;
                    (b[2][0].min(0.0) - pad, b[2][1].max(0.0) + pad)
                });
                let mut tools = batch_prisms(&plane, &grid.cells, start, end)?;
                if joining == Joining::UniteThenSubtract && tools.len() > 1 {
                    tools = vec![union_all(tools).map_err(at("Join cell prisms"))?];
                }
                let base = &target.solid.body;
                let (_, order) = base.to_record().map_err(at("Read cell grid target"))?;
                let (body, history) = recorded_into(base, &order, Made::Plain, || {
                    let mut body = base.copy()?;
                    for tool in tools {
                        body = boolean(body, tool, BooleanOp::Subtract)?.ok_or(Error::Empty)?;
                    }
                    Ok(body)
                })
                .map_err(at("Cut cells"))?;
                finish_body(target.id, body, Some((target, &history)), step.id, &[])
            })
            .collect()
    }

    /// The candidate bodies some of the cells' prisms touch.
    fn touching<'a>(
        &self,
        prisms: &[Body],
        candidates: Vec<(&'a ModelBody, [[f64; 2]; 3])>,
    ) -> Result<Vec<&'a ModelBody>, String> {
        let mut touched = Vec::new();
        for (body, _) in candidates {
            for prism in prisms {
                if prism
                    .meets(&body.solid.body, EXTRUDE_TOLERANCE)
                    .map_err(at("Check raised cells' contact"))?
                {
                    touched.push(body);
                    break;
                }
            }
        }
        Ok(touched)
    }

    /// Raised cells: their prisms joined into the one chosen body they stand on, or, with no
    /// body chosen, a body of their own when they make one connected solid.
    fn raise_cells(
        &self,
        step: &CellGridStep,
        plane: &Plane,
        cells: &[Region2],
        start: f64,
        end: f64,
        candidates: Vec<(&ModelBody, [[f64; 2]; 3])>,
    ) -> Result<Vec<ModelBody>, String> {
        let prisms = batch_prisms(plane, cells, start, end)?;
        // The step's bodies are the ones chosen, or those the preview found the cells touching;
        // with none, the cells are a body of their own.
        let targets = if step.targets.is_empty() {
            Vec::new()
        } else {
            let count = candidates.len();
            let touched = self.touching(&prisms, candidates)?;
            if touched.len() < count {
                return Err("The raised cells do not touch the chosen body.".into());
            }
            touched
        };
        let tool = if prisms.len() == 1 {
            prisms.into_iter().next().unwrap()
        } else {
            union_all(prisms).map_err(at("Join cell prisms"))?
        };
        let target = match targets.as_slice() {
            [] => None,
            [target] => Some(*target),
            _ => {
                return Err(
                    "The raised cells touch several bodies: choose one under Bodies.".into(),
                );
            }
        };
        let Some(target) = target else {
            if tool.solid_count().map_err(at("Count raised cells"))? != 1 {
                return Err(
                    "Raised cells must stand on a body: sketch the field on a body's \
                     face, or choose the body under Bodies."
                        .into(),
                );
            }
            return Ok(vec![finish_body(
                BodyId::from(step.id),
                tool,
                None,
                step.id,
                &[],
            )?]);
        };
        let base = &target.solid.body;
        let (_, order) = base.to_record().map_err(at("Read cell grid target"))?;
        let (body, history) = recorded_into(base, &order, Made::Plain, || {
            boolean(base.copy()?, tool, BooleanOp::Union)?.ok_or(Error::Empty)
        })
        .map_err(at("Raise cells"))?;
        Ok(vec![finish_body(
            target.id,
            body,
            Some((target, &history)),
            step.id,
            &[],
        )?])
    }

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
        let resolved_tool = match &step.tool {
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
                let index = reference
                    .face_keys()
                    .iter()
                    .position(|key| key.as_ref() == Some(face))
                    .ok_or(MISSING_SPLIT_TOOL)?;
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
        };

        let mut updated = Vec::with_capacity(step.bodies.len());
        let mut created = Vec::new();
        #[cfg(any(test, target_arch = "wasm32"))]
        let mut seam_edges = HashMap::new();
        let mut extra_index = 0usize;
        for &body_id in &step.bodies {
            let source = self.body(body_id)?;
            let pieces = split_tool::split_single_body(&source.solid.body, &resolved_tool)?;
            for (piece_idx, (solid, history, seams)) in pieces.into_iter().enumerate() {
                if piece_idx == 0 {
                    let mut built =
                        finish_body(body_id, solid, Some((source, &history)), step.id, &[])?;
                    built.name_generated_faces(step.id, true)?;
                    #[cfg(any(test, target_arch = "wasm32"))]
                    seam_edges.insert(body_id, seams);
                    #[cfg(not(any(test, target_arch = "wasm32")))]
                    let _ = seams;
                    updated.push(built);
                } else {
                    extra_index += 1;
                    if extra_index as u64 > SPLIT_BODY_STRIDE {
                        return Err("Split Body produced too many separate solids.".into());
                    }
                    let new_id = split_body_id(body_id, step.id, extra_index);
                    let mut built =
                        finish_body(new_id, solid, Some((source, &history)), step.id, &[])?;
                    built.name_generated_faces(step.id, true)?;
                    #[cfg(any(test, target_arch = "wasm32"))]
                    seam_edges.insert(new_id, seams);
                    #[cfg(not(any(test, target_arch = "wasm32")))]
                    let _ = seams;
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

    fn extrude(&self, step: ExtrusionStep) -> Result<Vec<ModelBody>, String> {
        let (id, operation, target) = (step.id, step.operation, step.target);
        let circular_sides = step.circular_sides.clone();
        let tapered = step.taper_angle.abs() > 1e-9
            || (matches!(step.extents.direction, ExtrudeDirection::Two)
                && step.extents.taper_angle2.abs() > 1e-9);
        let round_edge_retry = (matches!(operation, Operation::Join)
            && step.profile.is_none()
            && step.profiles.is_empty()
            && (step.faces.len() == 1 || (step.faces.is_empty() && step.support.is_some())))
        .then(|| step.clone());
        let (tool, candidates, plane) = self.extrusion_tool(step, false)?;
        if matches!(operation, Operation::New)
            && tool.solid_count().map_err(at("Count Extrude solids"))? > 1
        {
            return separate_solids(&tool, None)?
                .into_iter()
                .enumerate()
                .map(|(index, (solid, _))| {
                    let body_id = split_body_id(id.into(), id, index);
                    let named = candidates
                        .iter()
                        .map(|(role, frame)| (format!("{role}:body:{index}"), *frame))
                        .collect::<Vec<_>>();
                    let mut body = finish_body(body_id, solid, None, id, &named)?;
                    body.name_generated_faces(id, true)?;
                    body.name_extrusion_circles(id, plane, &circular_sides, tapered)?;
                    Ok(body)
                })
                .collect();
        }
        let mut body =
            self.finish_feature_with_retry(id, operation, target, tool, &candidates, || {
                self.extrusion_tool(round_edge_retry?, true)
                    .ok()
                    .map(|(tool, _, _)| tool)
            })?;
        body.name_extrusion_circles(id, plane, &circular_sides, tapered)?;
        Ok(vec![body])
    }

    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn extrusion_targets(
        &self,
        step: ExtrusionStep,
    ) -> Result<(&'static str, Vec<BodyId>), String> {
        let prefer_cut = matches!(step.operation, Operation::Cut);
        let (tool, _, _) = self.extrusion_tool(step, false)?;
        let mut joins = Vec::new();
        let mut cuts = Vec::new();
        for body in &self.bodies {
            let base = &body.solid.body;
            if !tool
                .meets(base, EXTRUDE_TOLERANCE)
                .map_err(at("Check extrusion contact"))?
            {
                continue;
            }
            if prefer_cut
                && boolean(
                    base.copy().map_err(at("Copy target body"))?,
                    tool.copy().map_err(at("Copy extrusion"))?,
                    BooleanOp::Intersect,
                )
                .map_err(at("Check extrusion intersection"))?
                .is_some()
            {
                cuts.push(body.id);
            } else {
                joins.push(body.id);
            }
        }
        Ok(if !cuts.is_empty() {
            ("cut", cuts)
        } else if !joins.is_empty() {
            ("join", joins)
        } else {
            ("new", joins)
        })
    }

    fn extrusion_tool(
        &self,
        step: ExtrusionStep,
        round_splines: bool,
    ) -> Result<(Body, Vec<(String, Plane)>, Plane), String> {
        let (depth2, taper_angle2) = match step.extents.direction {
            ExtrudeDirection::One => (0.0, 0.0),
            ExtrudeDirection::Two => (step.extents.depth2, step.extents.taper_angle2),
            ExtrudeDirection::Symmetric => (step.depth, step.taper_angle),
        };
        if !step.depth.is_finite()
            || !depth2.is_finite()
            || step.depth < 0.0
            || depth2 < 0.0
            || (step.depth == 0.0 && depth2 == 0.0)
        {
            return Err("At least one extrusion distance must be positive.".into());
        }
        if [step.taper_angle, taper_angle2]
            .into_iter()
            .any(|angle| !angle.is_finite() || angle.abs() >= 89.9)
        {
            return Err("Taper angle must be between -89° and +89°.".into());
        }
        if !step.extents.offset.is_finite() {
            return Err("Extrusion offset must be finite.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let mut profiles = step.profiles;
        if let Some(profile) = step.profile {
            profiles.push(profile);
        }
        let mut face_keys = step.faces;
        if profiles.is_empty() && face_keys.is_empty() {
            if let Some(key) = &step.support {
                face_keys.push(key.clone());
            }
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &face_keys)?;
        let mut sides = step.sides;
        let mut fitted_arc = false;
        for key in &face_keys {
            let (source_body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All extruded profiles and faces must lie on the same plane.".into());
            }
            let fit = round_splines
                && Some(source_body.id) == step.target
                && step.taper_angle.abs() < 1e-6
                && (depth2 == 0.0 || taper_angle2.abs() < 1e-6);
            let (region, fitted) = source_body.read_face_region(index, plane, fit)?;
            fitted_arc |= fitted;
            if sides.is_empty() || !face_keys.is_empty() {
                for side in source_body.face_sides(index, plane, &region) {
                    if !sides
                        .iter()
                        .any(|existing| same_line_segment(existing, &side))
                    {
                        sides.push(side);
                    }
                }
            }
            profiles.push(region);
        }
        if round_splines && !fitted_arc {
            return Err("No circular spline boundaries found for Extrude.".into());
        }
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to extrude.".into());
        }
        let profiles: Vec<Region2> = profiles.into_iter().map(normalize_region).collect();
        let negative = matches!(step.operation, Operation::Cut) ^ step.reverse;
        let normal = cross(plane.x, plane.y);
        let plane = Plane {
            origin: plane.origin + normal * step.extents.offset,
            ..plane
        };
        let sign = if negative { -1.0 } else { 1.0 };
        let (tool, candidates) = build_extrusion(
            plane,
            &profiles,
            &sides,
            [sign * step.depth, -sign * depth2],
            [step.taper_angle, taper_angle2],
        )?;
        Ok((tool, candidates, plane))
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

    fn revolve(&self, step: RevolutionStep) -> Result<ModelBody, String> {
        if !step.start_angle.is_finite()
            || !step.sweep_angle.is_finite()
            || !(1e-6..=360.0).contains(&step.sweep_angle)
        {
            return Err("The revolution must sweep more than 0° and at most 360°.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &step.faces)?;
        let (origin, direction) = match step.axis {
            RevolutionAxis::Line { a, b } => (a, b - a),
            RevolutionAxis::Edge { body, edge } => {
                let body = self.body(body)?;
                let (record, _) = body.solid.body.to_record().map_err(at("Read axis edge"))?;
                let index = body
                    .edge_keys(&record)
                    .iter()
                    .position(|key| key.as_ref() == Some(&edge))
                    .ok_or("The axis edge is unavailable.")?;
                let [a, b] = straight_edge_points(&record, &record.edges[index])
                    .ok_or("Choose a straight edge for the axis.")?;
                (a, b - a)
            }
            RevolutionAxis::Face {
                face,
                intersection,
                boundary,
            } => {
                let mut matches = self
                    .bodies
                    .iter()
                    .flat_map(|body| body.face_axes.iter().flatten())
                    .filter(|axis| axis.key == face);
                let axis = match (matches.next(), matches.next()) {
                    (Some(axis), None) => axis,
                    _ => return Err("The axis face is missing or ambiguous.".into()),
                };
                if intersection && axis.planar {
                    let normal = cross(plane.x, plane.y);
                    let direction = cross(normal, axis.direction);
                    let across = cross(direction, normal);
                    let scale = dot(across, axis.direction);
                    if scale >= 1e-12 {
                        let offset = dot(axis.origin - plane.origin, axis.direction) / scale;
                        (plane.origin + across * offset, direction)
                    } else {
                        let edge = boundary.as_ref()
                            .and_then(|key| axis.boundary.iter().find(|edge| &edge.key == key))
                            .ok_or("Choose an axis face with a straight edge or a face that intersects the profile plane.")?;
                        let project = |point| point - normal * dot(point - plane.origin, normal);
                        let origin = project(edge.a);
                        (origin, project(edge.b) - origin)
                    }
                } else {
                    (axis.origin, axis.direction)
                }
            }
        };
        let axis = unit(direction).ok_or("Choose a line with distinct endpoints for the axis.")?;
        if !origin.is_finite() {
            return Err("The axis origin must be finite.".into());
        }
        let normal = cross(plane.x, plane.y);
        if dot(normal, axis).abs() > 1e-8 || dot(normal, origin - plane.origin).abs() > 1e-6 {
            return Err("The axis must lie in the plane of the profiles.".into());
        }

        let mut profiles = step.profiles;
        let mut source_sides = step.profile_sides;
        source_sides.resize_with(profiles.len(), Vec::new);
        for key in &step.faces {
            let (body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All revolved profiles and faces must lie on the same plane.".into());
            }
            let region = body.face_region(index, plane)?;
            let mut sides = body.face_sides(index, plane, &region);
            for side in &mut sides {
                side.id = format!("face:{}:{}:{}", key.feature, key.role, side.id);
            }
            source_sides.push(sides);
            profiles.push(region);
        }
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to revolve.".into());
        }
        let profiles: Vec<Region2> = profiles.into_iter().map(normalize_region).collect();
        let radial = cross(axis, normal);
        if profiles
            .iter()
            .any(|profile| crosses_axis(&profile.outer, plane, origin, radial))
        {
            return Err(
                "The axis cannot cross a profile. Move the axis or choose another profile.".into(),
            );
        }
        let start = step.start_angle.to_radians();
        let sweep = step.sweep_angle.to_radians();
        let full_turn = step.sweep_angle == 360.0;
        let start_plane = rotate_plane(plane, origin, axis, start);
        let build_tool = |sweep_plane: Plane| {
            let revolve_loop = |ring: &Loop2| {
                let curves = ring
                    .segs
                    .iter()
                    .map(|segment| SweepCurve::from_seg2(segment, &sweep_plane))
                    .collect::<Option<Vec<_>>>()
                    .ok_or("Unsupported curve segment in revolved profile.")?;
                sweep_revolve(&curves, origin.into(), axis.into(), sweep, true)
                    .map_err(at("Revolve profile"))
            };
            let mut solids = Vec::with_capacity(profiles.len());
            for profile in &profiles {
                let mut solid = revolve_loop(&profile.outer)?;
                for hole in &profile.holes {
                    let void = revolve_loop(hole)?;
                    solid = boolean(solid, void, BooleanOp::Subtract)
                        .map_err(at("Revolve profile hole"))?
                        .ok_or("The profile hole removes the entire revolution.")?;
                }
                solids.push(solid);
            }
            union_all(solids).map_err(at("Combine revolved profiles"))
        };
        let mut tool = build_tool(start_plane)?;
        if step.sweep_angle == 180.0 {
            tool = merge_half_revolution_caps(tool, start_plane)?;
        }
        let mut candidates = Vec::new();
        if !full_turn {
            candidates.push(("start".into(), start_plane));
            let end = rotate_plane(plane, origin, axis, start + sweep);
            if !coplanar_planes(start_plane, end) {
                candidates.push(("end".into(), end));
            }
        }
        let cap_x = cross(axis, cross(start_plane.x, start_plane.y));
        let cap_y = cross(axis, cap_x);
        let mut revolved_sides = Vec::new();
        let mut radial_faces = Vec::new();
        for (index, profile) in profiles.iter().enumerate() {
            for side in profile_line_sides(profile) {
                let p0 = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
                let p1 = plane.origin + plane.x * side.b.x + plane.y * side.b.y;
                let direction = p1 - p0;
                let Some(tangent) = unit(direction) else {
                    continue;
                };
                let mut named = source_sides[index]
                    .iter()
                    .filter(|entry| same_line_segment(entry, &side));
                let role = match (named.next(), named.next()) {
                    (Some(src), None) => Some(src.id.clone()),
                    (None, _) if source_sides[index].is_empty() => {
                        Some(format!("{index}:{}", side.id))
                    }
                    _ => None,
                };
                let h0 = dot(axis, p0 - origin);
                let h1 = dot(axis, p1 - origin);
                if dot(axis, tangent).abs() <= 1e-5 {
                    let frame = Plane {
                        origin: origin + axis * (0.5 * (h0 + h1)),
                        x: cap_x,
                        y: cap_y,
                    };
                    if let Some(role) = role {
                        radial_faces.push((format!("revolve-cap:{role}"), frame));
                    }
                    if !candidates
                        .iter()
                        .any(|(_, prior)| coplanar_planes(*prior, frame))
                    {
                        candidates.push((format!("radial:{index}:{}", side.id), frame));
                    }
                    continue;
                }
                let r0 = magnitude(cross(axis, p0 - origin));
                let r1 = magnitude(cross(axis, p1 - origin));
                if r0.max(r1) > 1e-7 {
                    if let Some(role) = role {
                        revolved_sides.push(RevolvedSide {
                            role: format!("revolve:{role}"),
                            radii: [r0, r1],
                            span: [h0, h1],
                            tapered: None,
                        });
                    }
                }
            }
        }
        let finish =
            |tool| self.finish_feature(step.id, step.operation, step.target, tool, &candidates);
        let mut body = finish(tool).or_else(|error| {
            if !full_turn || matches!(step.operation, Operation::New) {
                return Err(error);
            }
            // A quarter turn relocates the seam of a periodic face while preserving the swept volume.
            let alternate = rotate_plane(plane, origin, axis, start + std::f64::consts::FRAC_PI_2);
            build_tool(alternate).and_then(finish).or(Err(error))
        })?;
        body.name_revolution_faces(step.id, origin, axis, &revolved_sides, &radial_faces)?;
        Ok(body)
    }

    fn loft(&self, step: LoftStep) -> Result<ModelBody, String> {
        if step.profiles.len() < 2 {
            return Err("Select at least two profiles to loft.".into());
        }
        let mut resolved: Vec<(Plane, Region2)> = Vec::with_capacity(step.profiles.len());
        for entry in step.profiles {
            let (plane, region) = match entry {
                LoftProfile::Sketch {
                    support,
                    plane,
                    profile,
                } => {
                    if support.is_some() && plane.is_some() {
                        return Err("A face sketch cannot also use a separate plane.".into());
                    }
                    let frame = self.profile_plane(support.as_ref(), plane, &[])?;
                    (frame, normalize_region(profile))
                }
                LoftProfile::Face { face } => {
                    let (body, index, named) = self.support(&face)?;
                    let region = normalize_region(body.face_region(index, named.frame)?);
                    (named.frame, region)
                }
            };
            if let Some((previous, _)) = resolved.last() {
                if coplanar_planes(*previous, plane) {
                    return Err("Consecutive loft profiles cannot lie on the same plane.".into());
                }
            }
            resolved.push((plane, region));
        }

        let outer_sections: Vec<(Plane, Loop2)> = resolved
            .iter()
            .map(|(plane, region)| (*plane, region.outer.clone()))
            .collect();
        let mut tool = loft_loops(&outer_sections)?;

        let hole_count = resolved[0].1.holes.len();
        if hole_count > 0
            && resolved
                .iter()
                .all(|(_, region)| region.holes.len() == hole_count)
        {
            for hole_sections in match_hole_chains(&resolved, hole_count) {
                let inner = loft_loops(&hole_sections)?;
                tool = boolean(tool, inner, BooleanOp::Subtract)
                    .map_err(at("Loft profile hole"))?
                    .ok_or("The profile hole removes the entire loft.")?;
            }
        }

        let first_plane = resolved[0].0;
        let last_plane = resolved.last().unwrap().0;
        let mut candidates = vec![("start".into(), first_plane)];
        if !coplanar_planes(first_plane, last_plane) {
            candidates.push(("end".into(), last_plane));
        }
        self.finish_feature(step.id, step.operation, step.target, tool, &candidates)
    }

    fn sweep(&self, step: SweepStep) -> Result<ModelBody, String> {
        if !step.twist.is_finite() || step.twist.abs() > 1440.0 {
            return Err("Twist must be between -1440° and +1440°.".into());
        }
        if !step.end_scale.is_finite() || !(0.01..=100.0).contains(&step.end_scale) {
            return Err("End scale must be between 0.01 and 100.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        if step.path.is_empty() {
            return Err("Select a path to sweep along.".into());
        }

        let plane = self.profile_plane(step.support.as_ref(), step.plane, &step.faces)?;
        let mut profiles = step.profiles;
        for key in &step.faces {
            let (body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All swept profiles and faces must lie on the same plane.".into());
            }
            profiles.push(body.face_region(index, plane)?);
        }
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to sweep.".into());
        }
        let profiles: Vec<Region2> = profiles.into_iter().map(normalize_region).collect();

        let raw_curves = self.sweep_path(&step.path, step.chain_selection)?;

        let centroid = loop_centroid_3d(plane, &profiles[0].outer);
        let (mut path_curves, is_closed) = assemble_sweep_path(raw_curves, plane, centroid)?;
        if is_closed {
            path_curves = start_at_profile(path_curves, plane, centroid)?;
        }

        let mut solids = Vec::with_capacity(profiles.len());
        let mut end_plane: Option<Plane> = None;
        for profile in &profiles {
            let (mut solid, maybe_end) = sweep_loop_along_path(
                &profile.outer,
                plane,
                &path_curves,
                is_closed,
                step.orientation,
                step.twist,
                step.end_scale,
            )?;
            if end_plane.is_none() {
                end_plane = maybe_end;
            }
            for hole in &profile.holes {
                let (void, _) = sweep_loop_along_path(
                    hole,
                    plane,
                    &path_curves,
                    is_closed,
                    step.orientation,
                    step.twist,
                    step.end_scale,
                )?;
                solid = boolean(solid, void, BooleanOp::Subtract)
                    .map_err(at("Sweep profile hole"))?
                    .ok_or("The profile hole removes the entire sweep.")?;
            }
            solids.push(solid);
        }
        let tool = union_all(solids).map_err(at("Combine swept profiles"))?;
        let mut candidates = Vec::new();
        if !is_closed {
            candidates.push(("start".into(), plane));
            if let Some(end) = end_plane {
                if !coplanar_planes(plane, end) {
                    candidates.push(("end".into(), end));
                }
            }
        }
        self.finish_feature(step.id, step.operation, step.target, tool, &candidates)
    }

    fn sweep_path(
        &self,
        path: &[SweepPathItem],
        chain_selection: bool,
    ) -> Result<Vec<SweepCurve>, String> {
        // Collect all 3D path curves from sketch segments and body edges.
        let mut raw_curves: Vec<SweepCurve> = Vec::new();
        let mut body_edges = std::collections::BTreeMap::<BodyId, Vec<EdgeKey>>::new();
        for item in path {
            match item {
                SweepPathItem::Sketch {
                    support,
                    plane: path_plane,
                    segments,
                } => {
                    if support.is_some() && path_plane.is_some() {
                        return Err("A face sketch cannot also use a separate plane.".into());
                    }
                    let frame = self.profile_plane(support.as_ref(), *path_plane, &[])?;
                    for seg in segments {
                        let curve = SweepCurve::from_seg2(seg, &frame)
                            .ok_or("Unsupported curve segment in sweep path.")?;
                        raw_curves.push(curve);
                    }
                }
                SweepPathItem::Edge { body, edge } => {
                    let list = body_edges.entry(*body).or_default();
                    if !list.contains(edge) {
                        list.push(edge.clone());
                    }
                }
            }
        }
        for (body_id, keys) in body_edges {
            let body = self.body(body_id)?;
            let base = &body.solid.body;
            let (record, order) = base.to_record().map_err(at("Read sweep path edge"))?;
            let edge_keys = body.edge_keys(&record);
            let mut indices = Vec::with_capacity(keys.len());
            for key in &keys {
                let index = edge_keys
                    .iter()
                    .position(|candidate| candidate.as_ref() == Some(key))
                    .ok_or("The sweep path edge is unavailable.")?;
                if !indices.contains(&index) {
                    indices.push(index);
                }
            }
            if chain_selection {
                if let Ok(chain) = tangent_chain(base, Some(&order), &indices, &[], 1e-3) {
                    indices = chain.members;
                }
            }
            for index in indices {
                let edge = &record.edges[index];
                let curve = edge.nurbs.as_ref().unwrap_or(&edge.curve);
                let pieces = SweepCurve::from_record(curve, edge.interval)
                    .map_err(at("Read sweep path curve"))?;
                raw_curves.extend(pieces);
            }
        }
        if raw_curves.is_empty() {
            return Err("Select a valid curve or edge for the sweep path.".into());
        }

        Ok(raw_curves)
    }

    fn pipe(&self, step: PipeStep) -> Result<ModelBody, String> {
        let radius = step.diameter / 2.0;
        if !radius.is_finite() || radius <= 0.0 {
            return Err("Pipe diameter must be positive.".into());
        }
        let inner = match step.wall {
            Some(wall) if wall.is_finite() && wall > 0.0 && wall < radius => Some(radius - wall),
            Some(_) => return Err("Pipe wall must be positive and less than the radius.".into()),
            None => None,
        };
        let raw = self.sweep_path(&step.path, step.chain_selection)?;
        let start = sweep_curve_ends(&raw[0]).ok_or("Invalid pipe path.")?.0;
        let (path, closed) = assemble_sweep_path(
            raw,
            Plane {
                origin: start,
                ..Plane::XY
            },
            start,
        )?;
        let (origin, direction) = eval_sweep_curve(&path[0], 0.0);
        let seed = if dot(direction, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let x =
            unit(seed - direction * dot(seed, direction)).ok_or("Invalid pipe path tangent.")?;
        let plane = Plane {
            origin,
            x,
            y: cross(direction, x),
        };
        let sweep = |radius| {
            sweep_loop_along_path(
                &primitive::circle(radius),
                plane,
                &path,
                closed,
                SweepOrientation::Perpendicular,
                0.0,
                1.0,
            )
        };
        let (mut tool, end) = sweep(radius)?;
        if let Some(inner) = inner {
            tool = boolean(tool, sweep(inner)?.0, BooleanOp::Subtract)
                .map_err(at("Hollow pipe"))?
                .ok_or("The pipe wall is empty.")?;
        }
        let mut faces = Vec::new();
        if !closed {
            faces.push(("start".into(), plane));
            if let Some(end) = end {
                faces.push(("end".into(), end));
            }
        }
        self.finish_feature(step.id, step.operation, step.target, tool, &faces)
    }

    fn finish_feature(
        &self,
        feature: u32,
        operation: Operation,
        target: Option<BodyId>,
        tool: Body,
        candidates: &[(String, Plane)],
    ) -> Result<ModelBody, String> {
        self.finish_feature_with_retry(feature, operation, target, tool, candidates, || None)
    }

    fn finish_feature_with_retry(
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

struct RevolvedSide {
    role: String,
    radii: [f64; 2],
    span: [f64; 2],
    tapered: Option<bool>,
}

fn merge_half_revolution_caps(body: Body, plane: Plane) -> Result<Body, String> {
    let (record, order) = body.to_record().map_err(at("Read revolution caps"))?;
    let cap_faces: Vec<_> = record
        .faces
        .iter()
        .map(|face| lies_on_plane(&record, &face.surface, &plane))
        .collect();
    // At 180°, the caps can share an edge when the profile has a boundary on the axis.
    let keep: Vec<_> = record
        .edges
        .iter()
        .enumerate()
        .filter_map(|(index, edge)| match edge.uses.as_slice() {
            [a, b]
                if a.face != b.face && cap_faces[a.face as usize] && cap_faces[b.face as usize] =>
            {
                None
            }
            _ => Some(index),
        })
        .collect();
    if keep.len() == record.edges.len() {
        return Ok(body);
    }
    merge_faces(body, &order, &keep).map_err(at("Merge revolution caps"))
}

impl ModelBody {
    pub(crate) fn from_import(id: u32, record: &Brep) -> Result<Self, String> {
        Self::import_as(id.into(), id, record, false)
    }

    /// An imported solid as body `id` of operation `feature`, one of several when `split`.
    fn import_as(id: BodyId, feature: u32, record: &Brep, split: bool) -> Result<Self, String> {
        let (body, _) = Body::from_record(record, true).map_err(at("Build imported solid"))?;
        let mut result = finish_body(id, body, None, feature, &[])?;
        result.name_generated_faces(feature, split)?;
        Ok(result)
    }

    pub(crate) fn face_keys(&self) -> Vec<Option<FaceKey>> {
        let mut keys: Vec<Option<FaceKey>> = (0..self.faces.len())
            .map(|index| {
                self.faces[index]
                    .as_ref()
                    .map(|face| face.key.clone())
                    .or_else(|| self.face_axes[index].as_ref().map(|axis| axis.key.clone()))
                    .or_else(|| self.topology_faces.get(index).and_then(Clone::clone))
            })
            .collect();
        let mut count = HashMap::new();
        for key in keys.iter().flatten() {
            *count.entry(key.clone()).or_insert(0) += 1;
        }
        for (index, key) in keys.iter_mut().enumerate() {
            if key.as_ref().is_none_or(|key| count[key] != 1) {
                *key = self.topology_faces.get(index).and_then(Clone::clone);
            }
        }
        keys
    }

    fn cosmetic_thread(&self, mut step: ThreadStep, guide: &ThreadSpan) -> Option<ThreadStep> {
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

    fn pull(&self, step: &PullStep, faces: &[&FaceKey]) -> Result<Option<PulledBody>, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read pull target"))?;
        let keys = self.face_keys();
        let Some(indices) = faces
            .iter()
            .map(|face| keys.iter().position(|key| key.as_ref() == Some(*face)))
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

    fn move_body(
        &self,
        feature: u32,
        copy_index: Option<usize>,
        matrix: &solidcore_ops::affine::Matrix,
        apply_transform: bool,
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
                    };
                    oriented_face(&body, &new_order, index, key, transform_plane(old.frame))?
                }
                (Some(c), None) => {
                    if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                        let key = FaceKey {
                            feature,
                            role: format!("copy:{c}:face:{index}"),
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
            let edge_face = if copy_index.is_none() {
                src.and_then(|i| self.edge_faces[i].clone())
            } else {
                None
            };
            faces.push(named);
            face_axes.push(axis);
            edge_faces.push(edge_face);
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

        Ok(ModelBody {
            id: new_id,
            solid: Solid { body },
            faces,
            face_axes,
            edge_faces,
            topology_faces,
            topology_edges,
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
            faces.push(named);
            face_axes.push(axis);
            edge_faces.push(edge_face);
        }

        clear_ambiguous_faces(&mut faces);
        clear_ambiguous_axes(&mut face_axes);
        populate_axis_boundaries(&record, &mut face_axes);

        let signature = topology_signature(&record);
        let topology_faces =
            reference_topology_faces(&record, &signature, feature, Some((self, &history)));
        let topology_edges =
            reference_topology_edges(&record, &signature, feature, Some((self, &history)));

        Ok(ModelBody {
            id: self.id,
            solid: Solid { body },
            faces,
            face_axes,
            edge_faces,
            topology_faces,
            topology_edges,
        })
    }

    fn mirror_body(
        &self,
        feature: u32,
        copy_index: usize,
        matrix: &solidcore_ops::affine::Matrix,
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
        let edge_faces = vec![None; record.faces.len()];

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
                    };
                    oriented_face(&body, &new_order, index, key, transform_plane(old.frame))?
                }
                None => {
                    if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                        let key = FaceKey {
                            feature,
                            role: format!("mirror:{copy_index}:face:{index}"),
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

        Ok(ModelBody {
            id: new_id,
            solid: Solid { body },
            faces,
            face_axes,
            edge_faces,
            topology_faces,
            topology_edges,
        })
    }

    fn move_faces(
        &self,
        step: &MoveStep,
        faces: &[&FaceKey],
    ) -> Result<Option<PulledBody>, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read move target"))?;
        let keys = self.face_keys();
        let Some(indices) = faces
            .iter()
            .map(|face| keys.iter().position(|key| key.as_ref() == Some(*face)))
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

    fn pull_frame(&self, face: &FaceKey) -> Result<Option<PullFrame>, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read pull target"))?;
        let keys = self.face_keys();
        let Some(face_idx) = keys.iter().position(|key| key.as_ref() == Some(face)) else {
            return Ok(None);
        };
        pull_face_frame(base, &record, &order, face_idx).map(Some)
    }

    pub(crate) fn edge_keys(&self, record: &Brep) -> Vec<Option<EdgeKey>> {
        let mut keys: Vec<_> = record
            .edges
            .iter()
            .map(|edge| {
                let [a, b] = edge.uses.as_slice() else {
                    return None;
                };
                if a.face == b.face {
                    return None;
                } // Periodic seam.
                let stable_face = |index: u32| {
                    self.edge_faces[index as usize]
                        .as_ref()
                        .or_else(|| self.faces[index as usize].as_ref().map(|face| &face.key))
                };
                let (a, b) = (stable_face(a.face)?, stable_face(b.face)?);
                let (a, b) = if (a.feature, &a.role) < (b.feature, &b.role) {
                    (a, b)
                } else {
                    (b, a)
                };
                (a != b).then(|| EdgeKey::Faces {
                    faces: [a.clone(), b.clone()],
                })
            })
            .collect();
        let mut count = HashMap::new();
        for key in keys.iter().flatten() {
            *count.entry(key.clone()).or_insert(0) += 1;
        }
        for (key, fallback) in keys.iter_mut().zip(&self.topology_edges) {
            if key.as_ref().is_none_or(|key| count[key] != 1) {
                *key = fallback.clone();
            }
        }
        keys
    }

    fn fillet(&self, step: &FilletStep, edges: &[&EdgeKey]) -> Result<Option<RoundedBody>, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read fillet target"))?;
        let keys = self.edge_keys(&record);
        let Some(mut indices) = edges
            .iter()
            .map(|edge| keys.iter().position(|key| key.as_ref() == Some(*edge)))
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(None);
        };
        #[cfg(any(test, target_arch = "wasm32"))]
        let picked = indices.len();
        if step.tangent_chain {
            indices = tangent_chain(base, Some(&order), &indices, &[], 1e-3)
                .map_err(at("Find tangent chain"))?
                .members;
        }
        let (body, history) =
            step.parameters
                .round(base, &record, &order, &indices, step.corner_type)?;
        let body = finish_body(self.id, body, Some((self, &history)), step.id, &[])?;
        Ok(Some(RoundedBody {
            body,
            #[cfg(any(test, target_arch = "wasm32"))]
            chain: indices.into_iter().skip(picked).collect(),
        }))
    }

    fn chamfer(
        &self,
        step: &ChamferStep,
        edges: &[&EdgeKey],
    ) -> Result<Option<RoundedBody>, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read chamfer target"))?;
        let keys = self.edge_keys(&record);
        let Some(mut indices) = edges
            .iter()
            .map(|edge| keys.iter().position(|key| key.as_ref() == Some(*edge)))
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(None);
        };
        #[cfg(any(test, target_arch = "wasm32"))]
        let picked = indices.len();
        if step.tangent_chain {
            indices = tangent_chain(base, Some(&order), &indices, &[], 1e-3)
                .map_err(at("Find tangent chain"))?
                .members;
        }
        let (body, history) =
            step.parameters
                .bevel(base, &record, &order, &indices, step.corner_type)?;
        let body = finish_body(self.id, body, Some((self, &history)), step.id, &[])?;
        Ok(Some(RoundedBody {
            body,
            #[cfg(any(test, target_arch = "wasm32"))]
            chain: indices.into_iter().skip(picked).collect(),
        }))
    }

    fn chamfer_frame(
        &self,
        edges: &[&EdgeKey],
        tangent_chain_enabled: bool,
    ) -> Result<Option<ChamferFrame>, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read chamfer target"))?;
        let keys = self.edge_keys(&record);
        let Some(mut indices) = edges
            .iter()
            .map(|edge| keys.iter().position(|key| key.as_ref() == Some(*edge)))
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

    fn name_revolution_faces(
        &mut self,
        feature: u32,
        origin: Vec3,
        axis: Vec3,
        sides: &[RevolvedSide],
        radial_faces: &[(String, Plane)],
    ) -> Result<(), String> {
        if sides.is_empty() && radial_faces.is_empty() {
            return Ok(());
        }
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read revolved edges"))?;
        self.name_revolution_faces_in_record(&record, feature, origin, axis, sides, radial_faces);
        Ok(())
    }

    fn name_revolution_faces_in_record(
        &mut self,
        record: &Brep,
        feature: u32,
        origin: Vec3,
        axis: Vec3,
        sides: &[RevolvedSide],
        radial_faces: &[(String, Plane)],
    ) {
        let tolerance = record.tolerance.max(1e-5);
        for (index, face) in record.faces.iter().enumerate() {
            let Some(entry) = self.face_axes[index]
                .as_ref()
                .filter(|entry| entry.key.feature == feature)
            else {
                continue;
            };
            if entry.planar {
                if entry.key.role.starts_with("radial:") {
                    if let Some((role, _)) = matching_plane(record, &face.surface, radial_faces) {
                        self.edge_faces[index] = Some(FaceKey {
                            feature,
                            role: role.clone(),
                        });
                    }
                }
                continue;
            }
            let circles: Vec<_> = face
                .loops
                .iter()
                .filter_map(|ring| match ring {
                    Loop::Edges { edges } => Some(edges.as_slice()),
                    _ => None,
                })
                .flatten()
                .filter_map(|link| match &record.edges[link.edge as usize].curve {
                    Curve::Circle { frame, radius } => {
                        let center = Vec3::from(frame.origin) - origin;
                        let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                        (magnitude(cross(axis, center)) <= tolerance
                            && magnitude(cross(axis, normal)) < 1e-5)
                            .then_some((*radius, dot(axis, center)))
                    }
                    _ => None,
                })
                .collect();
            if circles.is_empty() {
                continue;
            }
            // A single trim circle at the drill shoulder can match both the wall and the tip.
            let face_taper = match &face.surface {
                Surface::Cone { .. } => Some(true),
                Surface::Cylinder { .. } => Some(false),
                _ => None,
            };
            let mut matches = sides.iter().filter(|side| {
                let [h0, h1] = side.span;
                let [r0, r1] = side.radii;
                if side
                    .tapered
                    .zip(face_taper)
                    .is_some_and(|(expected, actual)| expected != actual)
                {
                    return false;
                }
                let (min_h, max_h) = (h0.min(h1), h0.max(h1));
                let dh = h1 - h0;
                circles.iter().all(|(r, h)| {
                    if *h < min_h - tolerance || *h > max_h + tolerance {
                        return false;
                    }
                    let expected_r = if dh.abs() > 1e-9 {
                        let t = ((*h - h0) / dh).clamp(0.0, 1.0);
                        r0 + (r1 - r0) * t
                    } else {
                        0.5 * (r0 + r1)
                    };
                    (*r - expected_r).abs() <= tolerance
                })
            });
            if let (Some(side), None) = (matches.next(), matches.next()) {
                self.edge_faces[index] = Some(FaceKey {
                    feature,
                    role: side.role.clone(),
                });
            }
        }
    }

    /// Names the faces a gear feature added by tooth, so references to them outlast changes
    /// to its parameters (see [`crate::gear::faces`]).
    fn name_gear_faces(
        &mut self,
        feature: u32,
        gear: &primitive::PlacedGear,
    ) -> Result<(), String> {
        use crate::gear::faces::{FaceKind, face_role};
        let (record, _) = self.solid.body.to_record().map_err(at("Read gear faces"))?;
        let frame = gear.frame;
        let axis = cross(frame.x, frame.y);
        let local = |p: Vec3| {
            let d = p - frame.origin;
            [dot(d, frame.x), dot(d, frame.y), dot(d, axis)]
        };
        let tolerance = record.tolerance.max(1e-5);
        let mut roles = Vec::new();
        for (index, face) in record.faces.iter().enumerate() {
            // Only the faces this feature made, and not those already named.
            let new = self.topology_faces[index]
                .as_ref()
                .is_some_and(|key| key.feature == feature && key.role.starts_with("face:"));
            if !new || self.faces[index].is_some() || self.edge_faces[index].is_some() {
                continue;
            }
            let kind = match &face.surface {
                Surface::Plane { .. } | Surface::PlaneThrough { .. } => FaceKind::Plane,
                Surface::Cylinder { frame: f, radius } => {
                    let normal = cross(f.x_axis.into(), f.y_axis.into());
                    let centre = Vec3::from(f.origin) - frame.origin;
                    if magnitude(cross(axis, normal)) < 1e-6
                        && magnitude(cross(axis, centre)) <= tolerance
                    {
                        FaceKind::Cylinder { radius: *radius }
                    } else {
                        FaceKind::Other
                    }
                }
                Surface::Cone { .. } => FaceKind::Cone,
                _ => FaceKind::Other,
            };
            let mut vertices: Vec<u32> = face
                .loops
                .iter()
                .flat_map(|ring| match ring {
                    Loop::Edges { edges } => edges
                        .iter()
                        .flat_map(|link| record.edges[link.edge as usize].vertices)
                        .collect::<Vec<_>>(),
                    Loop::Vertex { vertex } => vec![*vertex],
                })
                .collect();
            vertices.sort_unstable();
            vertices.dedup();
            let points: Vec<_> = vertices
                .iter()
                .map(|&v| local(Vec3::from(record.vertices[v as usize].point)))
                .collect();
            if let Some(role) = face_role(&gear.spec, gear.hole, kind, &points) {
                roles.push((index, role));
            }
        }
        let mut counts = HashMap::new();
        for (_, role) in &roles {
            *counts.entry(role.clone()).or_insert(0) += 1;
        }
        for (index, role) in roles {
            // A name two faces would share names neither.
            if counts[&role] == 1 {
                self.edge_faces[index] = Some(FaceKey { feature, role });
            }
        }
        Ok(())
    }

    fn name_extrusion_circles(
        &mut self,
        feature: u32,
        plane: Plane,
        circles: &[CircularSide],
        tapered: bool,
    ) -> Result<(), String> {
        if circles.is_empty() {
            return Ok(());
        }
        let Some(axis) = unit(cross(plane.x, plane.y)) else {
            return Ok(());
        };
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read extruded circular faces"))?;
        let tolerance = record.tolerance.max(1e-5);
        for (index, face) in record.faces.iter().enumerate() {
            let Some(_) = self.face_axes[index]
                .as_ref()
                .filter(|entry| entry.key.feature == feature && !entry.planar)
            else {
                continue;
            };
            let surface_sample: Option<(Vec3, Option<f64>)> = match &face.surface {
                Surface::Cylinder { frame, radius } => {
                    let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                    (magnitude(cross(axis, normal)) < 1e-5)
                        .then_some((Vec3::from(frame.origin), Some(*radius)))
                }
                Surface::Cone { frame, .. } => {
                    let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                    (magnitude(cross(axis, normal)) < 1e-5)
                        .then_some((Vec3::from(frame.origin), None))
                }
                _ => None,
            };
            let edge_circles: Vec<(Vec3, f64)> = if matches!(surface_sample, Some((_, Some(_)))) {
                Vec::new()
            } else {
                face.loops
                    .iter()
                    .filter_map(|ring| match ring {
                        Loop::Edges { edges } => Some(edges.as_slice()),
                        _ => None,
                    })
                    .flatten()
                    .filter_map(|link| match &record.edges[link.edge as usize].curve {
                        Curve::Circle { frame, radius } => {
                            let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                            (magnitude(cross(axis, normal)) < 1e-5)
                                .then_some((Vec3::from(frame.origin), *radius))
                        }
                        _ => None,
                    })
                    .collect()
            };
            if surface_sample.is_none() && edge_circles.is_empty() {
                continue;
            }
            let mut matches = circles.iter().filter(|circle| {
                let world_center =
                    plane.origin + plane.x * circle.center.x + plane.y * circle.center.y;
                if let Some((origin, radius)) = surface_sample {
                    if magnitude(cross(axis, origin - world_center)) > tolerance {
                        return false;
                    }
                    if let Some(r) = radius {
                        return (r - circle.radius).abs() <= tolerance;
                    }
                }
                if !edge_circles.is_empty() {
                    if !edge_circles.iter().all(|(origin, radius)| {
                        magnitude(cross(axis, *origin - world_center)) <= tolerance
                            && (tapered || (*radius - circle.radius).abs() <= tolerance)
                    }) {
                        return false;
                    }
                    if tapered {
                        let start_circles: Vec<_> = edge_circles
                            .iter()
                            .filter(|(origin, _)| {
                                dot(axis, *origin - plane.origin).abs() <= tolerance
                            })
                            .collect();
                        if !start_circles.is_empty()
                            && !start_circles
                                .iter()
                                .all(|(_, radius)| (*radius - circle.radius).abs() <= tolerance)
                        {
                            return false;
                        }
                    }
                    return true;
                }
                surface_sample.is_some()
            });
            if let (Some(circle), None) = (matches.next(), matches.next()) {
                self.edge_faces[index] = Some(FaceKey {
                    feature,
                    role: format!("side:{}", circle.id),
                });
            }
        }
        Ok(())
    }

    fn face_region(&self, index: usize, frame: Plane) -> Result<Region2, String> {
        self.read_face_region(index, frame, false)
            .map(|(region, _)| region)
    }

    fn read_face_region(
        &self,
        index: usize,
        frame: Plane,
        round_splines: bool,
    ) -> Result<(Region2, bool), String> {
        let (record, order) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read face boundary"))?;
        let face = record
            .faces
            .get(index)
            .ok_or_else(|| "Supporting face index is out of range.".to_string())?;
        let mut seen = HashSet::new();
        let indices: Vec<usize> = face
            .loops
            .iter()
            .flat_map(|boundary| match boundary {
                Loop::Edges { edges } => edges.as_slice(),
                _ => &[],
            })
            .map(|edge| edge.edge as usize)
            .filter(|edge| seen.insert(*edge))
            .collect();
        if indices.is_empty() {
            return Err("Face has no boundary edges.".into());
        }
        let exact = planar_edges(&self.solid.body, &order, &frame, &indices)
            .map_err(at("Project face boundary"))?;
        let mut mesh_cache = None;
        let project = |p: Vec3| {
            let p = p - frame.origin;
            Vec2::new(dot(frame.x, p), dot(frame.y, p))
        };
        let mut edge_segs: HashMap<usize, Vec<Seg2>> = HashMap::new();
        let mut fitted_arc = false;
        for (edge_id, pieces) in indices.into_iter().zip(exact.pieces) {
            if round_splines && matches!(pieces.as_deref(), Some([PlanarPiece::Spline(_)])) {
                let edge = &record.edges[edge_id];
                if let Some(segments) = fit_circular_face_edge(&record, edge, &frame) {
                    fitted_arc = true;
                    edge_segs.insert(edge_id, segments);
                    continue;
                }
            }
            let exact_segments = pieces
                .and_then(|pieces| {
                    pieces
                        .into_iter()
                        .map(editable_segments)
                        .collect::<Option<Vec<_>>>()
                        .map(|spans| spans.into_iter().flatten().collect::<Vec<_>>())
                })
                .filter(|segments| !segments.is_empty());
            let segments = if let Some(segments) = exact_segments {
                segments
            } else {
                let mesh = match &mesh_cache {
                    Some(mesh) => mesh,
                    None => mesh_cache.insert(self.solid.mesh()?),
                };
                let mut points: Vec<Vec2> = mesh
                    .edges
                    .get(edge_id)
                    .into_iter()
                    .flatten()
                    .copied()
                    .map(project)
                    .collect();
                if points.len() < 2 {
                    let edge = &record.edges[edge_id];
                    points = edge
                        .vertices
                        .iter()
                        .map(|&v| project(Vec3::from(record.vertices[v as usize].point)))
                        .collect();
                }
                points
                    .windows(2)
                    .filter(|pair| pair[0] != pair[1])
                    .map(|pair| Seg2::Line {
                        a: pair[0],
                        b: pair[1],
                    })
                    .collect()
            };
            edge_segs.insert(edge_id, segments);
        }

        let mut loops = Vec::new();
        for boundary in &face.loops {
            let Loop::Edges { edges } = boundary else {
                continue;
            };
            let mut segs = Vec::new();
            for oriented in edges {
                let Some(raw) = edge_segs.get(&(oriented.edge as usize)) else {
                    continue;
                };
                if oriented.forward {
                    segs.extend(raw.iter().copied());
                } else {
                    segs.extend(raw.iter().rev().copied().map(reverse_seg2));
                }
            }
            if segs.is_empty() {
                continue;
            }
            let lp = Loop2 { segs };
            let area = loop_signed_area(&lp);
            loops.push((area, lp));
        }
        if loops.is_empty() {
            return Err("Face has no closed boundary loops.".into());
        }
        let outer_index = loops
            .iter()
            .enumerate()
            .max_by(|(_, (a, _)), (_, (b, _))| a.abs().total_cmp(&b.abs()))
            .map(|(i, _)| i)
            .unwrap();
        let (outer_area, mut outer) = loops.remove(outer_index);
        if outer_area < 0.0 {
            outer = reverse_loop(outer);
        }
        let holes = loops
            .into_iter()
            .map(|(area, lp)| if area > 0.0 { reverse_loop(lp) } else { lp })
            .collect();
        Ok((Region2 { outer, holes }, fitted_arc))
    }

    fn face_sides(&self, index: usize, frame: Plane, profile: &Region2) -> Vec<Side> {
        let mut sides = Vec::new();
        if let Ok((record, _)) = self.solid.body.to_record() {
            if let Some(face) = record.faces.get(index) {
                let project = |p: Vec3| {
                    let p = p - frame.origin;
                    Vec2::new(dot(frame.x, p), dot(frame.y, p))
                };
                let mut neighbour_counts: HashMap<FaceKey, usize> = HashMap::new();
                let mut seen = HashSet::new();
                let mut raw_edges = Vec::new();
                for boundary in &face.loops {
                    let Loop::Edges { edges } = boundary else {
                        continue;
                    };
                    for oriented in edges {
                        let edge_id = oriented.edge as usize;
                        if !seen.insert(edge_id) {
                            continue;
                        }
                        let edge = &record.edges[edge_id];
                        let [v0, v1] = edge
                            .vertices
                            .map(|v| Vec3::from(record.vertices[v as usize].point));
                        let mut others = edge
                            .uses
                            .iter()
                            .filter(|usage| usage.face as usize != index);
                        let neighbour = others
                            .next()
                            .filter(|_| others.next().is_none())
                            .and_then(|usage| self.faces[usage.face as usize].as_ref());
                        if let Some(neighbour) = neighbour {
                            let tangent = cross(
                                cross(frame.x, frame.y),
                                cross(neighbour.frame.x, neighbour.frame.y),
                            );
                            if dot(tangent, tangent) >= 1e-12 && dot(v1 - v0, v1 - v0) >= 1e-14 {
                                *neighbour_counts.entry(neighbour.key.clone()).or_insert(0) += 1;
                                raw_edges.push((neighbour.key.clone(), project(v0), project(v1)));
                            }
                        }
                    }
                }
                for (key, a, b) in raw_edges {
                    if neighbour_counts.get(&key) == Some(&1) {
                        sides.push(Side {
                            id: format!("face:{}:{}", key.feature, key.role),
                            a,
                            b,
                        });
                    }
                }
            }
        }
        // Supplement any straight profile segments that did not come from a unique named neighbour.
        for candidate in profile_line_sides(profile) {
            let already = sides
                .iter()
                .any(|existing| same_line_segment(existing, &candidate));
            if !already {
                sides.push(candidate);
            }
        }
        sides
    }

    fn projection(&self, index: usize, support: &NamedFace) -> Result<Vec<ProjectedEdge>, String> {
        let (record, order) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read supporting face"))?;
        let mesh = self.solid.mesh()?;
        let frame = support.frame;
        let project = |p: Vec3| {
            let p = p - frame.origin;
            [dot(frame.x, p), dot(frame.y, p)]
        };
        let mut seen = HashSet::new();
        let indices: Vec<_> = record.faces[index]
            .loops
            .iter()
            .flat_map(|boundary| match boundary {
                Loop::Edges { edges } => edges.as_slice(),
                _ => &[],
            })
            .map(|edge| edge.edge as usize)
            .filter(|edge| seen.insert(*edge))
            .collect();
        let exact = planar_edges(&self.solid.body, &order, &frame, &indices)
            .map_err(at("Project boundary curves"))?;
        let edge_keys = self.edge_keys(&record);
        let mut result = Vec::new();
        for (&edge_id, pieces) in indices.iter().zip(exact.pieces) {
            let edge = &record.edges[edge_id];
            let world_vertices = edge
                .vertices
                .map(|vertex| Vec3::from(record.vertices[vertex as usize].point));
            let vertices = world_vertices.map(project);
            let mut points: Vec<_> = mesh
                .edges
                .get(edge_id)
                .into_iter()
                .flatten()
                .copied()
                .map(project)
                .collect();
            let mut others = edge
                .uses
                .iter()
                .filter(|usage| usage.face as usize != index);
            let neighbour = others
                .next()
                .and_then(|usage| self.faces[usage.face as usize].as_ref());
            let line = neighbour
                .filter(|_| others.next().is_none())
                .and_then(|neighbour| {
                    let tangent = cross(
                        cross(frame.x, frame.y),
                        cross(neighbour.frame.x, neighbour.frame.y),
                    );
                    if dot(tangent, tangent) < 1e-12 {
                        return None;
                    }
                    let [a, b] = world_vertices;
                    if dot(b - a, b - a) < 1e-14 {
                        return None;
                    }
                    let (a, b) = if dot(tangent, b - a) > 0.0 {
                        (a, b)
                    } else {
                        (b, a)
                    };
                    Some(ProjectedLine {
                        neighbour: neighbour.key.clone(),
                        a: project(a),
                        b: project(b),
                    })
                });
            if points.len() < 2 {
                points = vertices.to_vec();
            }
            let exact_segments = pieces
                .and_then(|pieces| {
                    pieces
                        .into_iter()
                        .map(editable_segments)
                        .collect::<Option<Vec<_>>>()
                        .map(|spans| spans.into_iter().flatten().collect::<Vec<_>>())
                })
                .filter(|segments| !segments.is_empty());
            let approximate = exact_segments.is_none();
            let segments = exact_segments.unwrap_or_else(|| {
                points
                    .windows(2)
                    .filter(|pair| pair[0] != pair[1])
                    .map(|pair| Seg2::Line {
                        a: pair[0].into(),
                        b: pair[1].into(),
                    })
                    .collect()
            });
            result.push(ProjectedEdge {
                key: String::new(),
                vertices,
                points,
                line,
                segments,
                approximate,
                reference: false,
                construction: false,
            });
        }
        let mut counts = HashMap::new();
        for line in result.iter().filter_map(|edge| edge.line.as_ref()) {
            *counts.entry(line.neighbour.clone()).or_insert(0) += 1;
        }
        let mut base_keys: Vec<String> = Vec::with_capacity(result.len());
        for (&edge_id, edge) in indices.iter().zip(&mut result) {
            if edge
                .line
                .as_ref()
                .is_some_and(|line| counts[&line.neighbour] > 1)
            {
                edge.line = None;
            }
            if let Some(line) = edge.line.as_ref() {
                base_keys.push(format!(
                    "face:{}:{}",
                    line.neighbour.feature, line.neighbour.role
                ));
                continue;
            }
            if edge.segments.len() == 1 {
                if let Seg2::Line { a, b } = edge.segments[0] {
                    let swap = if (a.y - b.y).abs() > 1e-6 {
                        a.y > b.y
                    } else {
                        a.x > b.x
                    };
                    if swap {
                        edge.segments[0] = Seg2::Line { a: b, b: a };
                    }
                }
            }
            let mut others = record.edges[edge_id]
                .uses
                .iter()
                .filter(|usage| usage.face as usize != index);
            let named_neighbour =
                others
                    .next()
                    .filter(|_| others.next().is_none())
                    .and_then(|usage| {
                        let face_idx = usage.face as usize;
                        self.edge_faces[face_idx]
                            .as_ref()
                            .or_else(|| self.faces[face_idx].as_ref().map(|face| &face.key))
                    });
            let stable = if let Some(neighbour) = named_neighbour {
                format!("edge:face:{}:{}", neighbour.feature, neighbour.role)
            } else {
                edge_keys
                    .get(edge_id)
                    .and_then(Option::as_ref)
                    .map(projected_edge_key)
                    .unwrap_or_else(|| geometry_key(&edge.segments))
            };
            base_keys.push(stable);
        }
        let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
        for (pos, base) in base_keys.iter().enumerate() {
            groups.entry(base.clone()).or_default().push(pos);
        }
        for (base, mut group) in groups {
            if group.len() > 1 {
                group.sort_by_key(|&pos| projected_edge_sort_key(&result[pos]));
            }
            for (rank, pos) in group.into_iter().enumerate() {
                result[pos].key = if rank == 0 {
                    base.clone()
                } else {
                    format!("{base}:{}", rank + 1)
                };
            }
        }
        Ok(result)
    }

    fn union(&self, feature: u32, source: &Self) -> Result<Self, String> {
        self.combine_bodies(feature, &[source], BooleanOp::Union, 0.0, false)
    }

    fn combine_bodies(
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

    fn intersect_bodies(&self, feature: u32, tools: &[&Self]) -> Result<Vec<Self>, String> {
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

    fn name_generated_faces(&mut self, feature: u32, split: bool) -> Result<(), String> {
        let body = &self.solid.body;
        let (record, order) = body.to_record().map_err(at("Read generated faces"))?;
        for (index, (face, axis)) in self.faces.iter_mut().zip(&mut self.face_axes).enumerate() {
            if face.is_some() {
                continue;
            }
            let Some(axis) = axis.as_mut().filter(|axis| axis.key.feature == feature) else {
                continue;
            };
            if split {
                axis.key.role = format!("{}:{}", axis.key.role, self.id);
            }
            if let Some(plane) = axis.planar_face() {
                *face = oriented_face(body, &order, index, plane.key, plane.frame)?;
                if let Some(named) = face {
                    axis.direction = cross(named.frame.x, named.frame.y);
                }
            }
        }
        if split {
            populate_axis_boundaries(&record, &mut self.face_axes);
        }
        Ok(())
    }
}

fn one() -> usize {
    1
}

fn split_body_id(primary: BodyId, feature: u32, index: usize) -> BodyId {
    if index == 0 {
        primary
    } else {
        SPLIT_BODY_BASE + BodyId::from(feature) * SPLIT_BODY_STRIDE + index as BodyId - 1
    }
}

fn separate_solids(
    body: &Body,
    previous: Option<(&ModelBody, &History)>,
) -> Result<Vec<(Body, Option<History>)>, String> {
    let (record, _) = body.to_record().map_err(at("Read solid components"))?;
    let regions = record.material_regions();
    if regions.is_empty() || regions.len() as u64 > SPLIT_BODY_STRIDE {
        return Err("The operation returned an invalid number of solids.".into());
    }
    let face_uses = previous.map(|(source, history)| {
        let mut uses = vec![0; source.faces.len()];
        for entry in &history.faces {
            if let [FaceOrigin::Face(index)] = entry.origins.as_slice() {
                uses[*index] += 1;
            }
        }
        uses
    });
    let mut solids = Vec::with_capacity(regions.len());
    for region in regions {
        let part = record
            .part(&[region])
            .map_err(at("Separate solid component"))?;
        let (solid, imported) =
            Body::from_record(&part.brep, true).map_err(at("Build solid component"))?;
        let history = if let (Some((_, history)), Some(face_uses)) = (previous, &face_uses) {
            let (_, order) = solid
                .to_record()
                .map_err(at("Read solid component topology"))?;
            let source_faces: HashMap<_, _> = imported.faces.into_iter().zip(part.faces).collect();
            let source_edges: HashMap<_, _> = imported.edges.into_iter().zip(part.edges).collect();
            let faces = order
                .faces
                .iter()
                .map(|face| {
                    let mut entry = history.faces[source_faces[face] as usize].clone();
                    if let [FaceOrigin::Face(source)] = entry.origins.as_slice() {
                        if face_uses[*source] > 1 {
                            entry.origins.clear();
                        }
                    }
                    entry
                })
                .collect();
            let edges = order
                .edges
                .iter()
                .map(|edge| history.edges[source_edges[edge] as usize].clone())
                .collect();
            Some(History { faces, edges })
        } else {
            None
        };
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

fn oriented_face(
    body: &Body,
    order: &solidcore_ops::Order,
    index: usize,
    key: FaceKey,
    frame: Plane,
) -> Result<Option<NamedFace>, String> {
    let normal = body
        .face_plane_normal(order, index)
        .map_err(at("Orient sketch plane"))?;
    Ok(normal.map(|normal| NamedFace {
        key,
        frame: orient(frame, normal.value.into()),
    }))
}

fn finish_body(
    id: BodyId,
    body: Body,
    previous: Option<(&ModelBody, &History)>,
    feature: u32,
    candidates: &[(String, Plane)],
) -> Result<ModelBody, String> {
    if body.solid_count().map_err(at("Count solids"))? != 1 {
        return Err("Each operation must leave its target as one connected solid.".into());
    }
    let (record, order) = body.to_record().map_err(at("Read operation faces"))?;
    let mut faces = Vec::with_capacity(record.faces.len());
    for (index, face) in record.faces.iter().enumerate() {
        let inherited = previous.and_then(|(previous, history)| {
            history
                .faces
                .get(index)
                .map(|face| (previous, face.origins.as_slice()))
        });
        let named = match inherited {
            Some((previous, [FaceOrigin::Face(src)])) => match &previous.faces[*src] {
                Some(old) => {
                    if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                        let offset = dot(plane_origin - old.frame.origin, plane_normal);
                        let tilted = dot(old.frame.x, plane_normal).abs() > 1e-9
                            || dot(old.frame.y, plane_normal).abs() > 1e-9;
                        if tilted || offset.abs() > 1e-9 {
                            let mut frame = old.frame;
                            frame.origin = frame.origin + plane_normal * offset;
                            if tilted {
                                let x = old.frame.x - plane_normal * dot(old.frame.x, plane_normal);
                                frame.x = unit(x)
                                    .filter(|_| magnitude(x) > 1e-9)
                                    .unwrap_or_else(|| cross(old.frame.y, plane_normal));
                                let normal =
                                    if dot(cross(old.frame.x, old.frame.y), plane_normal) < 0.0 {
                                        plane_normal * -1.0
                                    } else {
                                        plane_normal
                                    };
                                frame.y = cross(normal, frame.x);
                            }
                            oriented_face(&body, &order, index, old.key.clone(), frame)?
                        } else {
                            Some(old.clone())
                        }
                    } else {
                        Some(old.clone())
                    }
                }
                None => None,
            },
            Some((_, [_, ..])) => None,
            _ => {
                if let Some((role, frame)) = matching_plane(&record, &face.surface, candidates) {
                    oriented_face(&body, &order, index, FaceKey { feature, role }, frame)?
                } else {
                    None
                }
            }
        };
        faces.push(named);
    }
    clear_ambiguous_faces(&mut faces);
    let mut face_axes = Vec::with_capacity(record.faces.len());
    for (index, face) in record.faces.iter().enumerate() {
        let inherited = previous.and_then(|(old, history)| {
            match history.faces.get(index)?.origins.as_slice() {
                [FaceOrigin::Face(i)] => old.face_axes[*i].as_ref(),
                _ => None,
            }
        });
        let axis = if let Some(named) = &faces[index] {
            Some(FaceAxis::from(named))
        } else if let Some(old) = inherited {
            let mut next = old.clone();
            if next.planar {
                if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                    let offset = dot(plane_origin - next.origin, plane_normal);
                    if offset.abs() > 1e-9 || magnitude(cross(next.direction, plane_normal)) > 1e-9
                    {
                        next.origin = next.origin + plane_normal * offset;
                        if let Ok(Some(normal)) = body.face_plane_normal(&order, index) {
                            next.direction = normal.value.into();
                        }
                    }
                }
            }
            Some(next)
        } else if feature != 0 {
            oriented_surface_axis(&body, &order, &record, index, face, feature, "")
        } else {
            None
        };
        face_axes.push(axis);
    }
    clear_ambiguous_axes(&mut face_axes);
    populate_axis_boundaries(&record, &mut face_axes);
    let edge_faces = (0..record.faces.len())
        .map(|index| {
            let (previous, history) = previous?;
            let [FaceOrigin::Face(source)] = history.faces.get(index)?.origins.as_slice() else {
                return None;
            };
            previous.edge_faces[*source].clone()
        })
        .collect();
    let signature = topology_signature(&record);
    let topology_faces = reference_topology_faces(&record, &signature, feature, previous);
    let topology_edges = reference_topology_edges(&record, &signature, feature, previous);
    Ok(ModelBody {
        id,
        solid: Solid { body },
        faces,
        face_axes,
        edge_faces,
        topology_faces,
        topology_edges,
    })
}

/// Describe the B-rep connectivity, independent of tessellation and dimensions. A change in
/// this topology invalidates positional references; operations with kernel history carry
/// existing unique references across changes to the body.
fn topology_signature(record: &Brep) -> String {
    // Fixed-width values and explicit curve tags keep file references portable.
    let mut hash = 0xcbf29ce484222325u64;
    let mut write = |value: u32| {
        for byte in value.to_le_bytes() {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
    };
    write(record.faces.len() as u32);
    write(record.edges.len() as u32);
    write(record.vertices.len() as u32);
    for face in &record.faces {
        write(face.loops.len() as u32);
    }
    for edge in &record.edges {
        write(match edge.curve {
            Curve::Line { .. } => 0,
            Curve::Circle { .. } => 1,
            Curve::Ellipse { .. } => 2,
            Curve::Polyline { .. } => 3,
            Curve::Spline { .. } => 4,
            Curve::RationalSpline { .. } => 5,
            Curve::SurfaceIntersection { .. } => 6,
        });
        edge.vertices.iter().copied().for_each(&mut write);
        write(edge.uses.len() as u32);
        for use_ in &edge.uses {
            write(use_.face);
            write(use_.r#loop);
            write(use_.position);
        }
    }
    format!("{hash:016x}")
}

fn reference_topology_faces(
    record: &Brep,
    signature: &str,
    feature: u32,
    previous: Option<(&ModelBody, &History)>,
) -> Vec<Option<FaceKey>> {
    let mut counts = HashMap::new();
    if let Some((_, history)) = previous {
        for entry in &history.faces {
            if let [FaceOrigin::Face(i)] = entry.origins.as_slice() {
                *counts.entry(*i).or_insert(0) += 1;
            }
        }
    }
    (0..record.faces.len())
        .map(|index| {
            if let Some((body, history)) = previous {
                if let Some([FaceOrigin::Face(source)]) = history
                    .faces
                    .get(index)
                    .map(|entry| entry.origins.as_slice())
                {
                    if counts[source] == 1 {
                        if let Some(key) = body.topology_faces.get(*source).and_then(Clone::clone) {
                            return Some(key);
                        }
                    }
                }
            }
            Some(FaceKey {
                feature,
                role: format!("face:{signature}:{index}"),
            })
        })
        .collect()
}

fn reference_topology_edges(
    record: &Brep,
    signature: &str,
    feature: u32,
    previous: Option<(&ModelBody, &History)>,
) -> Vec<Option<EdgeKey>> {
    let mut counts = HashMap::new();
    if let Some((_, history)) = previous {
        for origin in &history.edges {
            if let [i] = origin.as_slice() {
                *counts.entry(*i).or_insert(0) += 1;
            }
        }
    }
    record
        .edges
        .iter()
        .enumerate()
        .map(|(index, edge)| {
            let [a, b] = edge.uses.as_slice() else {
                return None;
            };
            if a.face == b.face {
                return None;
            }
            if let Some((body, history)) = previous {
                if let Some([source]) = history.edges.get(index).map(Vec::as_slice) {
                    if counts[source] == 1 {
                        if let Some(key) = &body.topology_edges[*source] {
                            return Some(key.clone());
                        }
                    }
                }
            }
            Some(EdgeKey::Topology {
                feature,
                signature: signature.to_string(),
                index,
            })
        })
        .collect()
}

impl FaceAxis {
    fn planar_face(&self) -> Option<NamedFace> {
        if !self.planar {
            return None;
        }
        let normal = self.direction;
        let reference = if dot(normal, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let x = unit(reference - normal * dot(reference, normal))?;
        Some(NamedFace {
            key: self.key.clone(),
            frame: Plane {
                origin: self.origin,
                x,
                y: cross(normal, x),
            },
        })
    }
}

impl From<&NamedFace> for FaceAxis {
    fn from(named: &NamedFace) -> Self {
        Self {
            key: named.key.clone(),
            origin: named.frame.origin,
            direction: cross(named.frame.x, named.frame.y),
            planar: true,
            boundary: Vec::new(),
        }
    }
}

fn clear_ambiguous_axes(face_axes: &mut [Option<FaceAxis>]) {
    let mut counts = HashMap::new();
    for axis in face_axes.iter().flatten() {
        *counts.entry(axis.key.clone()).or_insert(0) += 1;
    }
    for axis in face_axes {
        if axis.as_ref().is_some_and(|axis| counts[&axis.key] != 1) {
            *axis = None;
        }
    }
}

pub(crate) fn straight_edge_points(record: &Brep, edge: &Edge) -> Option<[Vec3; 2]> {
    let [a, b] = edge
        .vertices
        .map(|i| Vec3::from(record.vertices[i as usize].point));
    let direction = unit(b - a)?;
    let tolerance = record.tolerance.max(1e-7);
    let on_line = |p: Vec3| {
        let offset = cross(direction, p - a);
        dot(offset, offset) <= tolerance * tolerance
    };
    let straight = match &edge.curve {
        Curve::Line { .. } => true,
        Curve::Spline { points, .. } | Curve::Polyline { points } => {
            points.iter().all(|p| on_line((*p).into()))
        }
        Curve::RationalSpline { homogeneous, .. } => homogeneous
            .iter()
            .all(|p| p[3] != 0.0 && on_line(Vec3::new(p[0], p[1], p[2]) / p[3])),
        _ => false,
    };
    straight.then_some([a, b])
}

pub(crate) fn edge_arc_center(edge: &Edge) -> Option<Vec3> {
    match &edge.curve {
        Curve::Circle { frame, .. } | Curve::Ellipse { frame, .. } => Some(frame.origin.into()),
        Curve::SurfaceIntersection { leader, .. } => match leader.as_ref() {
            Curve::Circle { frame, .. } | Curve::Ellipse { frame, .. } => Some(frame.origin.into()),
            _ => None,
        },
        _ => None,
    }
}

fn populate_axis_boundaries(record: &Brep, axes: &mut [Option<FaceAxis>]) {
    let keys: Vec<_> = axes
        .iter()
        .map(|axis| axis.as_ref().map(|axis| axis.key.clone()))
        .collect();
    for (index, axis) in axes.iter_mut().enumerate() {
        let Some(axis) = axis.as_mut().filter(|axis| axis.planar) else {
            continue;
        };
        axis.boundary.clear();
        for (loop_index, ring) in record.faces[index].loops.iter().enumerate() {
            let Loop::Edges { edges } = ring else {
                continue;
            };
            for (position, link) in edges.iter().enumerate() {
                let edge = &record.edges[link.edge as usize];
                let Some([a, b]) = straight_edge_points(record, edge) else {
                    continue;
                };
                let neighbour = edge
                    .uses
                    .iter()
                    .filter(|entry| entry.face as usize != index)
                    .find_map(|entry| keys[entry.face as usize].as_ref());
                let key = neighbour.map_or_else(
                    || format!("edge:{loop_index}:{position}"),
                    |key| format!("face:{}:{}", key.feature, key.role),
                );
                axis.boundary.push(AxisBoundary { key, a, b });
            }
        }
        let mut counts = HashMap::new();
        for edge in &mut axis.boundary {
            let count = counts.entry(edge.key.clone()).or_insert(0);
            *count += 1;
            if *count > 1 {
                edge.key = format!("{}:{}", edge.key, count);
            }
        }
    }
}

fn oriented_surface_axis(
    body: &Body,
    order: &solidcore_ops::Order,
    record: &Brep,
    index: usize,
    face: &Face,
    feature: u32,
    role_prefix: &str,
) -> Option<FaceAxis> {
    let (role, origin, mut direction) = surface_axis(record, face)?;
    let planar = role == "plane";
    if planar {
        if let Ok(Some(normal)) = body.face_plane_normal(order, index) {
            direction = normal.value.into();
        }
    }
    Some(FaceAxis {
        key: FaceKey {
            feature,
            role: if role_prefix.is_empty() {
                format!("axis:{role}:{index}")
            } else {
                format!("{role_prefix}:axis:{role}:{index}")
            },
        },
        origin,
        direction,
        planar,
        boundary: Vec::new(),
    })
}

fn surface_axis(record: &Brep, face: &Face) -> Option<(&'static str, Vec3, Vec3)> {
    if let Some((origin, normal)) = surface_plane(&face.surface) {
        return Some(("plane", origin, normal));
    }
    let (role, frame) = match &face.surface {
        Surface::PlacedRevolution {
            origin,
            axis,
            matrix,
            ..
        } => {
            let map = |v: &[f64; 3]| {
                Vec3::new(
                    matrix[0][0] * v[0] + matrix[1][0] * v[1] + matrix[2][0] * v[2],
                    matrix[0][1] * v[0] + matrix[1][1] * v[1] + matrix[2][1] * v[2],
                    matrix[0][2] * v[0] + matrix[1][2] * v[1] + matrix[2][2] * v[2],
                )
            };
            let translation = Vec3::new(matrix[3][0], matrix[3][1], matrix[3][2]);
            return Some(("revolution", map(origin) + translation, unit(map(axis))?));
        }
        Surface::Cylinder { frame, .. } => ("cylinder", frame),
        Surface::Cone { frame, .. } => ("cone", frame),
        Surface::Torus { frame, .. } => ("torus", frame),
        Surface::Spline { .. } | Surface::RationalSpline { .. } => {
            // Solidcore can publish an analytic sweep as a spline with exact circular trims.
            let mut circles = face
                .loops
                .iter()
                .flat_map(|boundary| match boundary {
                    Loop::Edges { edges } => edges.as_slice(),
                    _ => &[],
                })
                .filter_map(|edge| match &record.edges[edge.edge as usize].curve {
                    Curve::Circle { frame, .. } => Some((
                        Vec3::from(frame.origin),
                        unit(cross(frame.x_axis.into(), frame.y_axis.into()))?,
                    )),
                    _ => None,
                });
            let (origin, direction) = circles.next()?;
            let tolerance = record.tolerance.max(1e-7);
            for (center, normal) in circles {
                if dot(direction, normal).abs() < 1.0 - 1e-9
                    || dot(
                        cross(direction, center - origin),
                        cross(direction, center - origin),
                    ) > tolerance * tolerance
                {
                    return None;
                }
            }
            return Some(("cylinder", origin, direction));
        }
        _ => return None,
    };
    Some((
        role,
        frame.origin.into(),
        unit(cross(frame.x_axis.into(), frame.y_axis.into()))?,
    ))
}

fn crosses_axis(ring: &Loop2, plane: Plane, origin: Vec3, radial: Vec3) -> bool {
    const TOLERANCE: f64 = 1e-7;
    let distance = |p: Vec2| {
        dot(
            radial,
            plane.origin - origin + plane.x * p.x + plane.y * p.y,
        )
    };
    let reaches_side = |sign: f64| {
        let height = |p| sign * distance(p) - TOLERANCE;
        ring.segs.iter().any(|seg| match *seg {
            Seg2::Line { a, b } => height(a).max(height(b)) > 0.0,
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let angle = (sign * dot(radial, plane.y)).atan2(sign * dot(radial, plane.x));
                let from_start =
                    ((angle - start) * sweep.signum()).rem_euclid(std::f64::consts::TAU);
                let at = |angle: f64| height(center + Vec2::new(angle.cos(), angle.sin()) * radius);
                at(start).max(at(start + sweep)) > 0.0
                    || (from_start <= sweep.abs() && at(angle) > 0.0)
            }
            Seg2::Cubic { p0, p1, p2, p3 } => {
                bezier_has_positive_value(&[p0, p1, p2, p3].map(height), 0)
            }
            Seg2::Conic { a, apex, b, w } => {
                // With positive weights, test the sign of the homogeneous numerator.
                bezier_has_positive_value(&[height(a), height(apex) * w, height(b)], 0)
            }
            Seg2::Bezier { n, p } if usize::from(n) < p.len() => {
                bezier_has_positive_value(&p.map(height)[..=usize::from(n)], 0)
            }
            _ => false,
        })
    };
    reaches_side(1.0) && reaches_side(-1.0)
}

fn bezier_has_positive_value(points: &[f64], depth: u8) -> bool {
    let last = points.len() - 1;
    if points[0] > 0.0 || points[last] > 0.0 {
        return true;
    }
    if points.iter().all(|point| *point <= 0.0) {
        return false;
    }
    if depth == 24 {
        return true;
    }
    // Subdivide at the midpoint until the control polygon certifies the side.
    let mut work = [0.0; solidcore_record::profile::MAX_BEZIER_CTRL];
    let mut left = work;
    let mut right = work;
    work[..=last].copy_from_slice(points);
    left[0] = work[0];
    right[last] = work[last];
    for i in 1..=last {
        for j in 0..=(last - i) {
            work[j] = (work[j] + work[j + 1]) / 2.0;
        }
        left[i] = work[0];
        right[last - i] = work[last - i];
    }
    bezier_has_positive_value(&left[..=last], depth + 1)
        || bezier_has_positive_value(&right[..=last], depth + 1)
}

fn rotate_plane(plane: Plane, origin: Vec3, axis: Vec3, angle: f64) -> Plane {
    let (sin, cos) = angle.sin_cos();
    let rotate = |v| v * cos + cross(axis, v) * sin + axis * (dot(axis, v) * (1.0 - cos));
    Plane {
        origin: origin + rotate(plane.origin - origin),
        x: rotate(plane.x),
        y: rotate(plane.y),
    }
}

fn clear_ambiguous_faces(faces: &mut [Option<NamedFace>]) {
    let mut counts = HashMap::new();
    for face in faces.iter().flatten() {
        *counts.entry(face.key.clone()).or_insert(0) += 1;
    }
    for face in faces {
        if face.as_ref().is_some_and(|named| counts[&named.key] != 1) {
            *face = None;
        }
    }
}

// A rounded wall may leave a single spline on a planar face. Sweeping its individual
// Bézier spans creates several walls along that edge, which can defeat a face-to-face union.
fn fit_circular_face_edge(record: &Brep, edge: &Edge, plane: &Plane) -> Option<Vec<Seg2>> {
    use solidcore::curve::from_parameters::from_parameters;
    use solidcore::prism::read::{PlanarPiece as NativePlanarPiece, Run, circular_boundary};
    use solidcore_convert::{curve, plane as kernel_plane, record_seg2, record_vec3, vec2, vec3};
    use solidcore_ops::sketch_arc::three_point_circle;

    let tolerance = record.tolerance.min(edge.tolerance);
    if !matches!(edge.curve, Curve::Spline { .. }) || !(tolerance > 0.0 && tolerance.is_finite()) {
        return None;
    }
    let kernel = crate::model::new_kernel();
    let native = from_parameters(&kernel, &curve(&edge.curve).ok()?, edge.interval).ok()?;
    let ends = edge
        .vertices
        .map(|index| Vec3::from(record.vertices[index as usize].point));
    let mid_parameter = native.interval.min().midpoint(native.interval.max());
    let mid = native.curve.evaluate_point(&kernel, mid_parameter).ok()?;
    let project = |point: Vec3| {
        let offset = point - plane.origin;
        [dot(offset, plane.x), dot(offset, plane.y)]
    };
    let (center, radius, _) = three_point_circle(
        project(ends[0]),
        project(ends[1]),
        project(record_vec3(mid)),
    )?;
    let run = Run {
        curve: &native.curve,
        interval: native.interval,
        forward: true,
        ends: ends.map(|point| vec3(point).into()),
    };
    let mut work = 262_144;
    circular_boundary(
        &kernel,
        &run,
        &kernel_plane(plane),
        vec2(Vec2::new(center[0], center[1])),
        radius,
        tolerance,
        &mut work,
    )?
    .into_iter()
    .map(|piece| match piece {
        NativePlanarPiece::Seg(segment) => Some(record_seg2(&segment)),
        NativePlanarPiece::Spline(_) => None,
    })
    .collect()
}

pub(crate) fn editable_segments(piece: PlanarPiece) -> Option<Vec<Seg2>> {
    match piece {
        PlanarPiece::Seg(segment @ (Seg2::Line { .. } | Seg2::Arc { .. } | Seg2::Cubic { .. })) => {
            Some(vec![segment])
        }
        PlanarPiece::Spline(spline) if spline.degree <= 3 && spline.weights.is_empty() => {
            split_spline(&spline, spline.degree + 1)
                .ok()?
                .into_iter()
                .map(|span| match span.points.as_slice() {
                    [a, b] => Some(Seg2::Line { a: *a, b: *b }),
                    [a, m, b] => Some(Seg2::Cubic {
                        p0: *a,
                        p1: *a + (*m - *a) * (2.0 / 3.0),
                        p2: *b + (*m - *b) * (2.0 / 3.0),
                        p3: *b,
                    }),
                    [a, b, c, d] => Some(Seg2::Cubic {
                        p0: *a,
                        p1: *b,
                        p2: *c,
                        p3: *d,
                    }),
                    _ => None,
                })
                .collect()
        }
        _ => None,
    }
}

fn projected_edge_sort_key(edge: &ProjectedEdge) -> [i64; 6] {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut sum_x = 0.0;
    let mut sum_y = 0.0;
    let mut count = 0usize;
    let mut push = |x: f64, y: f64| {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
        sum_x += x;
        sum_y += y;
        count += 1;
    };
    let pts: &[[f64; 2]] = if edge.points.is_empty() {
        &edge.vertices
    } else {
        &edge.points
    };
    for &[x, y] in pts {
        push(x, y);
    }
    let (mx, my) = if count > 0 {
        (sum_x / count as f64, sum_y / count as f64)
    } else {
        (0.0, 0.0)
    };
    let q = |v: f64| (v * 1e4).round() as i64;
    [q(mx), q(my), q(min_x), q(min_y), q(max_x), q(max_y)]
}

fn projected_edge_key(edge_key: &EdgeKey) -> String {
    match edge_key {
        EdgeKey::Faces { faces: [a, b] } => {
            format!(
                "edge:faces:{}:{}:{}:{}",
                a.feature, a.role, b.feature, b.role
            )
        }
        EdgeKey::Topology {
            feature,
            signature,
            index,
        } => format!("edge:topo:{feature}:{signature}:{index}"),
    }
}

fn geometry_key(segments: &[Seg2]) -> String {
    let rounded = |value: f64| (value * 1e6).round() as i64;
    let coordinates = |point: Vec2| [rounded(point.x), rounded(point.y)];
    let mut pieces = Vec::new();
    for segment in segments {
        let mut values = match *segment {
            Seg2::Line { a, b } => vec![coordinates(a), coordinates(b)],
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                if sweep.abs() >= std::f64::consts::TAU - 1e-8 {
                    pieces.push(vec![coordinates(center), [rounded(radius), i64::MAX]]);
                    continue;
                }
                let at = |t: f64| coordinates(center + Vec2::new(t.cos(), t.sin()) * radius);
                vec![at(start), at(start + sweep / 2.0), at(start + sweep)]
            }
            Seg2::Cubic { p0, p1, p2, p3 } => vec![
                coordinates(p0),
                coordinates(p1),
                coordinates(p2),
                coordinates(p3),
            ],
            _ => continue,
        };
        if values.iter().rev().cmp(values.iter()).is_lt() {
            values.reverse();
        }
        pieces.push(values);
    }
    pieces.sort();
    let mut hash = 0xcbf29ce484222325_u64;
    for piece in pieces {
        for value in std::iter::once(piece.len() as i64).chain(piece.into_iter().flatten()) {
            for byte in value.to_le_bytes() {
                hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
            }
        }
    }
    format!("boundary:{hash:016x}")
}

fn sweep_tapered_loop(
    lp: &Loop2,
    plane: &Plane,
    dir: [f64; 3],
    depth: f64,
    draft_rad: f64,
) -> Result<Body, String> {
    let curves = lp
        .segs
        .iter()
        .map(|seg| SweepCurve::from_seg2(seg, plane))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "Unsupported curve segment in tapered profile.".to_string())?;
    // Curvature extension only handles lines and circular arcs at sharp corners.
    let corner = if curves
        .iter()
        .any(|curve| matches!(curve, SweepCurve::Nurbs { .. }))
    {
        DraftCorner::Tangent
    } else {
        DraftCorner::Curvature
    };
    sweep_extrude(&curves, dir, depth, draft_rad, corner, true).map_err(at("Tapered extrude"))
}

fn region_is_lines_and_arcs(region: &Region2) -> bool {
    region
        .loops()
        .flat_map(|lp| lp.segs.iter())
        .all(|seg| matches!(seg, Seg2::Line { .. } | Seg2::Arc { .. }))
}

fn place_from_xy(body: &Body, plane: Plane) -> Result<(), String> {
    if plane == Plane::XY {
        return Ok(());
    }
    let normal = unit(cross(plane.x, plane.y))
        .ok_or_else(|| "Invalid extrusion plane normal.".to_string())?;
    let x = [plane.x.x, plane.x.y, plane.x.z, 0.0];
    let y = [plane.y.x, plane.y.y, plane.y.z, 0.0];
    let z = [normal.x, normal.y, normal.z, 0.0];
    let o = [plane.origin.x, plane.origin.y, plane.origin.z, 1.0];
    body.transform(&[x, y, z, o])
        .map_err(at("Place tapered extrude"))
}

fn sweep_tapered_region(
    plane: Plane,
    profile: &Region2,
    end: f64,
    depth: f64,
    draft_rad: f64,
) -> Result<Body, String> {
    // Sweep on Plane::XY and transform into place: solidcore's taper sweep snaps
    // computed profile normals with |z| > 0.98 to ±Z, which would skew gently tilted planes.
    let dir = [0.0, 0.0, end.signum()];
    let mut body = sweep_tapered_loop(&profile.outer, &Plane::XY, dir, depth, draft_rad)?;
    for hole in &profile.holes {
        let plug = sweep_tapered_loop(hole, &Plane::XY, dir, depth, -draft_rad)?;
        body = boolean(body, plug, BooleanOp::Subtract)
            .map_err(at("Subtract tapered hole"))?
            .ok_or_else(|| "Tapered hole removed the entire extrusion.".to_string())?;
    }
    if body.is_manifold_solid().ok() != Some(true) || body.solid_count().ok().unwrap_or(0) == 0 {
        return Err("Tapered extrude did not produce a valid solid.".into());
    }
    place_from_xy(&body, plane)?;
    Ok(body)
}

fn coplanar_planes(a: Plane, b: Plane) -> bool {
    let Some(na) = unit(cross(a.x, a.y)) else {
        return false;
    };
    let Some(nb) = unit(cross(b.x, b.y)) else {
        return false;
    };
    dot(na, nb).abs() > 1.0 - 1e-6 && dot(na, b.origin - a.origin).abs() <= 1e-4
}

fn region_has_clean_holes(region: &Region2) -> bool {
    if region.holes.is_empty() {
        return true;
    }
    for (i, hole) in region.holes.iter().enumerate() {
        if loop_placement(hole, &region.outer, EXTRUDE_TOLERANCE) != Some(LoopPlacement::Inside) {
            return false;
        }
        for other in &region.holes[i + 1..] {
            if loop_placement(hole, other, EXTRUDE_TOLERANCE) != Some(LoopPlacement::Outside) {
                return false;
            }
        }
    }
    true
}

fn extrude_straight_region(plane: &Plane, region: &Region2, start: f64, end: f64) -> Option<Body> {
    let height = end - start;
    if !height.is_finite() || height <= 0.0 {
        return None;
    }
    let normal = unit(cross(plane.x, plane.y))?;
    let base_plane = Plane {
        origin: plane.origin + normal * start,
        ..*plane
    };
    let curves: Vec<SweepCurve> = region
        .loops()
        .flat_map(|lp| lp.segs.iter())
        .map(|seg| SweepCurve::from_seg2(seg, &base_plane))
        .collect::<Option<Vec<_>>>()?;
    let body = sweep_extrude(
        &curves,
        [normal.x, normal.y, normal.z],
        height,
        0.0,
        DraftCorner::Curvature,
        true,
    )
    .ok()?;
    if body.is_manifold_solid().ok() != Some(true) || body.solid_count().ok() != Some(1) {
        return None;
    }
    Some(body)
}

// Planar union can rotate a full circle's start into the middle of a contact arc.
// Preserve the sketch seam so joining the extrusion does not split that arc in two.
fn normalize_extrusion_region(region: Region2, profiles: &[Region2]) -> Region2 {
    use std::f64::consts::TAU;
    let mut region = normalize_region(region);
    for boundary in std::iter::once(&mut region.outer).chain(&mut region.holes) {
        let [
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            },
        ] = boundary.segs.as_mut_slice()
        else {
            continue;
        };
        if (sweep.abs() - TAU).abs() > 1e-8 {
            continue;
        }
        for source in profiles.iter().flat_map(|profile| profile.loops()) {
            if let [
                Seg2::Arc {
                    center: c,
                    radius: r,
                    start: angle,
                    sweep: span,
                },
            ] = source.segs.as_slice()
                && (span.abs() - TAU).abs() <= 1e-8
                && (*radius - r).abs() <= EXTRUDE_TOLERANCE
                && (center.x - c.x).hypot(center.y - c.y) <= EXTRUDE_TOLERANCE
            {
                *start = *angle;
                break;
            }
        }
    }
    region
}

fn extrude_straight_regions(
    plane: &Plane,
    profiles: &[Region2],
    start: f64,
    end: f64,
) -> Result<Body, String> {
    if profiles.len() == 1 && region_has_clean_holes(&profiles[0]) {
        if let Some(body) = extrude_straight_region(plane, &profiles[0], start, end) {
            return Ok(body);
        }
    } else if !profiles.is_empty() {
        let united = if profiles.len() == 1 {
            planar_regions_boolean(profiles, profiles, BooleanOp::Union, EXTRUDE_TOLERANCE)
        } else {
            planar_regions_boolean(
                &profiles[..1],
                &profiles[1..],
                BooleanOp::Union,
                EXTRUDE_TOLERANCE,
            )
        };
        if let Ok(regions) = united {
            if !regions.is_empty() {
                let normalized: Vec<_> = regions
                    .into_iter()
                    .map(|region| normalize_extrusion_region(region, profiles))
                    .collect();
                if let Some(solids) = normalized
                    .iter()
                    .map(|region| extrude_straight_region(plane, region, start, end))
                    .collect::<Option<Vec<_>>>()
                {
                    if let Ok(body) = union_all(solids) {
                        return Ok(body);
                    }
                }
            }
        }
    }
    extrude_planar_regions(plane, profiles, start, end).map_err(at("Extrude sketch"))
}

fn draft_tapered_regions(
    plane: Plane,
    profiles: &[Region2],
    end: f64,
    pull: Vec3,
    draft_rad: f64,
) -> Result<Body, String> {
    let tool = extrude_straight_regions(&plane, profiles, end.min(0.0), end.max(0.0))?;
    let (record, order) = tool.to_record().map_err(at("Read extrusion faces"))?;
    let end_plane = Plane {
        origin: plane.origin + cross(plane.x, plane.y) * end,
        ..plane
    };
    let side_faces: Vec<usize> = record
        .faces
        .iter()
        .enumerate()
        .filter(|(_, face)| {
            !lies_on_plane(&record, &face.surface, &plane)
                && !lies_on_plane(&record, &face.surface, &end_plane)
        })
        .map(|(index, _)| index)
        .collect();
    if side_faces.is_empty() {
        return Ok(tool);
    }
    let origin = [plane.origin.x, plane.origin.y, plane.origin.z];
    let dir = [pull.x, pull.y, pull.z];
    draft(&tool, &order, &side_faces, origin, dir, dir, draft_rad)
        .map_err(at("Tapered extrude"))?;
    Ok(tool)
}

fn build_single_tapered_tool(
    plane: Plane,
    profile: &Region2,
    end: f64,
    depth: f64,
    pull: Vec3,
    draft_rad: f64,
) -> Result<Body, String> {
    // For lines-and-arcs profiles, solidcore's native tapered sweep builds exact analytic
    // planes/cones directly and avoids the expensive local-operation reach solver in `draft`.
    // Spline profiles stay on `draft` first because `sweep_extrude` falls back to a B-spline
    // offset path that converts straight side walls to splines and splits corners.
    if region_is_lines_and_arcs(profile) && region_has_clean_holes(profile) {
        if let Ok(body) = sweep_tapered_region(plane, profile, end, depth, draft_rad) {
            return Ok(body);
        }
        return draft_tapered_regions(plane, std::slice::from_ref(profile), end, pull, draft_rad);
    }
    match draft_tapered_regions(plane, std::slice::from_ref(profile), end, pull, draft_rad) {
        Ok(tool) => Ok(tool),
        Err(_) => sweep_tapered_region(plane, profile, end, depth, draft_rad),
    }
}

fn build_extrusion(
    plane: Plane,
    profiles: &[Region2],
    sides: &[Side],
    ends: [f64; 2],
    angles: [f64; 2],
) -> Result<(Body, Vec<(String, Plane)>), String> {
    let [end, start] = ends;
    let normal = cross(plane.x, plane.y);
    let straight = ends
        .iter()
        .zip(angles)
        .all(|(&distance, angle)| distance == 0.0 || angle.abs() < 1e-6);
    let mut candidates = face_candidates(plane, end, if straight { sides } else { &[] });
    candidates[0].1.origin = plane.origin + normal * start;
    if straight {
        let tool = extrude_straight_regions(&plane, profiles, start.min(end), start.max(end))?;
        return Ok((tool, candidates));
    }

    let mut solids = Vec::with_capacity(2);
    for (i, (distance, angle)) in ends.into_iter().zip(angles).enumerate() {
        if distance == 0.0 {
            continue;
        }
        let pull = normal * distance.signum();
        let solid = build_extrusion_tool(plane, profiles, distance, distance.abs(), pull, angle)?;
        let frames = if angle.abs() < 1e-6 {
            face_candidates(plane, distance, sides)
        } else {
            drafted_face_candidates(&solid, plane, distance, sides)?
        };
        for (mut role, frame) in frames.into_iter().skip(2) {
            if i == 1 {
                // Opposite tapers can form a single coplanar wall across the profile plane.
                let normal = cross(frame.x, frame.y);
                if candidates.iter().skip(2).any(|(_, existing)| {
                    magnitude(cross(cross(existing.x, existing.y), normal)) < 1e-8
                        && dot(existing.origin - frame.origin, normal).abs() < 1e-7
                }) {
                    continue;
                }
                role.push_str(":2");
            }
            candidates.push((role, frame));
        }
        solids.push(solid);
    }
    let tool = if solids.len() == 1 {
        solids.pop().unwrap()
    } else {
        union_all(solids).map_err(at("Combine extrusion sides"))?
    };
    Ok((tool, candidates))
}

fn build_extrusion_tool(
    plane: Plane,
    profiles: &[Region2],
    end: f64,
    depth: f64,
    pull: Vec3,
    taper_angle: f64,
) -> Result<Body, String> {
    if taper_angle.abs() < 1e-6 {
        return extrude_straight_regions(&plane, profiles, end.min(0.0), end.max(0.0));
    }
    let draft_rad = -taper_angle.to_radians();
    if profiles.len() == 1 {
        return build_single_tapered_tool(plane, &profiles[0], end, depth, pull, draft_rad);
    }
    // Unite overlapping/touching profiles in 2D first so each disjoint region can use the
    // fast native tapered sweep instead of drafting a combined straight extrusion.
    if let Ok(regions) = planar_regions_boolean(
        &profiles[..1],
        &profiles[1..],
        BooleanOp::Union,
        EXTRUDE_TOLERANCE,
    ) {
        if !regions.is_empty() {
            let normalized: Vec<_> = regions
                .into_iter()
                .map(|region| normalize_extrusion_region(region, profiles))
                .collect();
            if let Ok(mut solids) = normalized
                .iter()
                .map(|region| build_single_tapered_tool(plane, region, end, depth, pull, draft_rad))
                .collect::<Result<Vec<_>, _>>()
            {
                if solids.len() == 1 {
                    return Ok(solids.pop().unwrap());
                }
                if let Ok(body) = union_all(solids) {
                    return Ok(body);
                }
            }
        }
    }
    if let Ok(tool) = draft_tapered_regions(plane, profiles, end, pull, draft_rad) {
        return Ok(tool);
    }
    let mut solids = Vec::with_capacity(profiles.len());
    for profile in profiles {
        solids.push(build_single_tapered_tool(
            plane, profile, end, depth, pull, draft_rad,
        )?);
    }
    union_all(solids).map_err(at("Combine tapered profiles"))
}

fn drafted_face_candidates(
    tool: &Body,
    plane: Plane,
    end: f64,
    sides: &[Side],
) -> Result<Vec<(String, Plane)>, String> {
    let normal = cross(plane.x, plane.y);
    let mut candidates = vec![
        ("start".into(), plane),
        (
            "end".into(),
            Plane {
                origin: plane.origin + normal * end,
                ..plane
            },
        ),
    ];
    if sides.is_empty() {
        return Ok(candidates);
    }
    let (record, _) = tool
        .to_record()
        .map_err(at("Read tapered extrusion faces"))?;
    let tol = record.tolerance.max(1e-6);
    for side in sides {
        let p_a = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
        let p_b = plane.origin + plane.x * side.b.x + plane.y * side.b.y;
        let Some(x) = unit(p_b - p_a) else {
            continue;
        };
        let mut matched: Option<Vec3> = None;
        let mut count = 0usize;
        for face in &record.faces {
            let Some((f_origin, f_normal)) = surface_plane(&face.surface) else {
                continue;
            };
            if dot(f_normal, normal).abs() > 1.0 - 1e-6 {
                continue;
            }
            if dot(f_normal, p_a - f_origin).abs() <= tol
                && dot(f_normal, p_b - f_origin).abs() <= tol
            {
                matched = Some(f_normal);
                count += 1;
            }
        }
        if count == 1 {
            if let Some(f_normal) = matched {
                if let Some(y) = unit(cross(f_normal, x)) {
                    candidates.push((format!("side:{}", side.id), Plane { origin: p_a, x, y }));
                }
            }
        }
    }
    Ok(candidates)
}

pub(crate) fn surface_plane(surface: &Surface) -> Option<(Vec3, Vec3)> {
    let (origin, u, v) = match *surface {
        Surface::Plane {
            origin,
            u_axis,
            v_axis,
        } => (origin.into(), u_axis.into(), v_axis.into()),
        Surface::PlaneThrough {
            origin,
            u_point,
            v_point,
        } => (
            origin.into(),
            Vec3::from(u_point) - Vec3::from(origin),
            Vec3::from(v_point) - Vec3::from(origin),
        ),
        _ => return None,
    };
    Some((origin, unit(cross(u, v))?))
}

fn reverse_seg2(seg: Seg2) -> Seg2 {
    match seg {
        Seg2::Line { a, b } => Seg2::Line { a: b, b: a },
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => Seg2::Arc {
            center,
            radius,
            start: start + sweep,
            sweep: -sweep,
        },
        Seg2::Cubic { p0, p1, p2, p3 } => Seg2::Cubic {
            p0: p3,
            p1: p2,
            p2: p1,
            p3: p0,
        },
        Seg2::Conic { a, apex, b, w } => Seg2::Conic {
            a: b,
            apex,
            b: a,
            w,
        },
        Seg2::Bezier { n, mut p } => {
            let count = (n as usize + 1).min(p.len());
            p[..count].reverse();
            Seg2::Bezier { n, p }
        }
    }
}

fn combine_arcs(a: Seg2, b: Seg2) -> Option<Seg2> {
    let (
        Seg2::Arc {
            center: c1,
            radius: r1,
            start: s1,
            sweep: w1,
        },
        Seg2::Arc {
            center: c2,
            radius: r2,
            start: s2,
            sweep: w2,
        },
    ) = (a, b)
    else {
        return None;
    };
    if !w1.is_finite() || !w2.is_finite() || w1 == 0.0 || w2 == 0.0 || (w1 > 0.0) != (w2 > 0.0) {
        return None;
    }
    let tol = r1.max(r2).mul_add(1e-6, 0.0).max(1e-6);
    if (c1.x - c2.x).hypot(c1.y - c2.y) > tol || (r1 - r2).abs() > tol {
        return None;
    }
    let tau = std::f64::consts::TAU;
    let diff = (s1 + w1 - s2).rem_euclid(tau);
    if diff.min(tau - diff) > 1e-5 {
        return None;
    }
    let mut sweep = w1 + w2;
    if sweep.abs() > tau + 1e-5 {
        return None;
    }
    if (sweep.abs() - tau).abs() <= 1e-5 {
        sweep = if sweep > 0.0 { tau } else { -tau };
    }
    Some(Seg2::Arc {
        center: c1,
        radius: r1,
        start: s1,
        sweep,
    })
}

fn merge_circular_arcs(lp: Loop2) -> Loop2 {
    let mut merged: Vec<Seg2> = Vec::with_capacity(lp.segs.len());
    for seg in lp.segs {
        if let Some(combined) = merged
            .last()
            .copied()
            .and_then(|prev| combine_arcs(prev, seg))
        {
            *merged.last_mut().unwrap() = combined;
        } else {
            merged.push(seg);
        }
    }
    while merged.len() > 1 {
        let Some(combined) = combine_arcs(*merged.last().unwrap(), merged[0]) else {
            break;
        };
        merged[0] = combined;
        merged.pop();
    }
    Loop2 { segs: merged }
}

fn simplify_straight_segment(seg: Seg2) -> Seg2 {
    let straight_basis = |a: Vec2, b: Vec2| -> Option<(f64, f64, f64)> {
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let len = dx.hypot(dy);
        if !len.is_finite() || len <= EXTRUDE_TOLERANCE {
            return None;
        }
        Some((dx / len, dy / len, len))
    };
    match seg {
        Seg2::Cubic { p0, p1, p2, p3 } => {
            let Some((ux, uy, len)) = straight_basis(p0, p3) else {
                return seg;
            };
            let off = |p: Vec2| ((p.x - p0.x) * uy - (p.y - p0.y) * ux).abs();
            let proj = |p: Vec2| ((p.x - p0.x) * ux + (p.y - p0.y) * uy) / len;
            let (t1, t2) = (proj(p1), proj(p2));
            let (t1c, t2c) = (t1.clamp(0.0, 1.0), t2.clamp(0.0, 1.0));
            let monotone = t1 >= -1e-7
                && t2 <= 1.0 + 1e-7
                && (t2 >= t1 - 1e-7 || (t1c - t2c) * (t1c - t2c) <= t1c * (1.0 - t2c) + 1e-12);
            if off(p1) <= EXTRUDE_TOLERANCE && off(p2) <= EXTRUDE_TOLERANCE && monotone {
                Seg2::Line { a: p0, b: p3 }
            } else {
                seg
            }
        }
        Seg2::Conic { a, apex, b, w } if w.is_finite() && w > 0.0 => {
            let Some((ux, uy, len)) = straight_basis(a, b) else {
                return seg;
            };
            let off = ((apex.x - a.x) * uy - (apex.y - a.y) * ux).abs();
            let t = ((apex.x - a.x) * ux + (apex.y - a.y) * uy) / len;
            if off <= EXTRUDE_TOLERANCE && (-1e-7..=1.0 + 1e-7).contains(&t) {
                Seg2::Line { a, b }
            } else {
                seg
            }
        }
        Seg2::Bezier { n, p } => {
            let count = usize::from(n) + 1;
            if !(2..=p.len()).contains(&count) {
                return seg;
            }
            let (a, b) = (p[0], p[count - 1]);
            let Some((ux, uy, len)) = straight_basis(a, b) else {
                return seg;
            };
            let mut prev_t = 0.0;
            for &pt in &p[1..count - 1] {
                let off = ((pt.x - a.x) * uy - (pt.y - a.y) * ux).abs();
                let t = ((pt.x - a.x) * ux + (pt.y - a.y) * uy) / len;
                if off > EXTRUDE_TOLERANCE || t < prev_t - 1e-7 || t > 1.0 + 1e-7 {
                    return seg;
                }
                prev_t = prev_t.max(t);
            }
            Seg2::Line { a, b }
        }
        _ => seg,
    }
}

fn normalize_loop(lp: Loop2) -> Loop2 {
    merge_circular_arcs(Loop2 {
        segs: lp.segs.into_iter().map(simplify_straight_segment).collect(),
    })
}

fn normalize_region(region: Region2) -> Region2 {
    Region2 {
        outer: normalize_loop(region.outer),
        holes: region.holes.into_iter().map(normalize_loop).collect(),
    }
}

fn loft_loops(sections: &[(Plane, Loop2)]) -> Result<Body, String> {
    const MAX_LOFT_MATCH_SEGMENTS: usize = 2048;
    if sections.len() < 2 {
        return Err("Select at least two profiles to loft.".into());
    }
    let mut first = sections[0].1.clone();
    if loop_signed_area(&first) < 0.0 {
        first = reverse_loop(first);
    }
    let loft_sections: Vec<LoftSection> = sections
        .iter()
        .enumerate()
        .map(|(index, (plane, lp))| LoftSection {
            plane: *plane,
            segs: if index == 0 {
                first.segs.clone()
            } else {
                lp.segs.clone()
            },
        })
        .collect();
    let matched_segs: Vec<Vec<Seg2>> =
        match match_loft_sections(&loft_sections, MAX_LOFT_MATCH_SEGMENTS)
            .map_err(at("Match loft profiles"))?
        {
            Some(matched) => matched.into_iter().map(|section| section.segs).collect(),
            None => loft_sections
                .into_iter()
                .map(|section| section.segs)
                .collect(),
        };
    let mut curve_sections = Vec::with_capacity(sections.len());
    for ((plane, _), segs) in sections.iter().zip(matched_segs) {
        let curves = segs
            .iter()
            .map(|seg| SweepCurve::from_seg2(seg, plane))
            .collect::<Option<Vec<_>>>()
            .ok_or("Unsupported curve segment in loft profile.")?;
        if curves.is_empty() {
            return Err("Each loft profile must contain at least one curve.".into());
        }
        curve_sections.push(curves);
    }
    let degree = (sections.len() - 1).min(3) as u32;
    sweep_loft(&curve_sections, degree, true).map_err(at("Loft profiles"))
}

fn loop_centroid_3d(plane: Plane, lp: &Loop2) -> Vec3 {
    let mut sum = Vec2::new(0.0, 0.0);
    let mut count = 0usize;
    let mut push = |p: Vec2| {
        sum = sum + p;
        count += 1;
    };
    for seg in &lp.segs {
        match *seg {
            Seg2::Line { a, b } => {
                push(a);
                push(b);
            }
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let steps = ((sweep.abs() / (std::f64::consts::FRAC_PI_4)).ceil() as usize).max(4);
                for i in 0..steps {
                    let t = start + sweep * (i as f64 / steps as f64);
                    push(center + Vec2::new(t.cos(), t.sin()) * radius);
                }
            }
            Seg2::Cubic { p0, p1, p2, p3 } => {
                push(p0);
                push(p1);
                push(p2);
                push(p3);
            }
            Seg2::Conic { a, b, .. } => {
                push(a);
                push(b);
            }
            Seg2::Bezier { n, p } => {
                for point in p.iter().take((n as usize).min(p.len())) {
                    push(*point);
                }
            }
        }
    }
    let center2 = if count > 0 {
        sum * (1.0 / count as f64)
    } else {
        Vec2::new(0.0, 0.0)
    };
    plane.origin + plane.x * center2.x + plane.y * center2.y
}

fn best_hole_assignment(prev: &[Vec3], next: &[Vec3]) -> Vec<usize> {
    let n = prev.len();
    let dist2 = |i: usize, j: usize| {
        let d = prev[i] - next[j];
        dot(d, d)
    };
    if n <= 1 {
        return (0..n).collect();
    }
    if n <= 6 {
        let mut current: Vec<usize> = (0..n).collect();
        let mut best = current.clone();
        let mut best_cost = f64::INFINITY;
        fn permute(
            start: usize,
            current: &mut [usize],
            best: &mut Vec<usize>,
            best_cost: &mut f64,
            dist2: &impl Fn(usize, usize) -> f64,
        ) {
            if start == current.len() {
                let cost: f64 = current.iter().enumerate().map(|(i, &j)| dist2(i, j)).sum();
                if cost < *best_cost {
                    *best_cost = cost;
                    *best = current.to_vec();
                }
                return;
            }
            for i in start..current.len() {
                current.swap(start, i);
                permute(start + 1, current, best, best_cost, dist2);
                current.swap(start, i);
            }
        }
        permute(0, &mut current, &mut best, &mut best_cost, &dist2);
        return best;
    }
    let mut pairs = Vec::with_capacity(n * n);
    for i in 0..n {
        for j in 0..n {
            pairs.push((dist2(i, j), i, j));
        }
    }
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut assignment = vec![usize::MAX; n];
    let mut used = vec![false; n];
    for (_, i, j) in pairs {
        if assignment[i] == usize::MAX && !used[j] {
            assignment[i] = j;
            used[j] = true;
        }
    }
    assignment
}

fn match_hole_chains(resolved: &[(Plane, Region2)], hole_count: usize) -> Vec<Vec<(Plane, Loop2)>> {
    let mut chains: Vec<Vec<(Plane, Loop2)>> = (0..hole_count)
        .map(|i| {
            let mut chain = Vec::with_capacity(resolved.len());
            chain.push((resolved[0].0, resolved[0].1.holes[i].clone()));
            chain
        })
        .collect();
    let mut prev_centroids: Vec<Vec3> = (0..hole_count)
        .map(|i| loop_centroid_3d(resolved[0].0, &resolved[0].1.holes[i]))
        .collect();
    for (plane, region) in resolved.iter().skip(1) {
        let next_centroids: Vec<Vec3> = region
            .holes
            .iter()
            .map(|hole| loop_centroid_3d(*plane, hole))
            .collect();
        let assignment = best_hole_assignment(&prev_centroids, &next_centroids);
        let mut updated = Vec::with_capacity(hole_count);
        for (chain_idx, &hole_idx) in assignment.iter().enumerate() {
            chains[chain_idx].push((*plane, region.holes[hole_idx].clone()));
            updated.push(next_centroids[hole_idx]);
        }
        prev_centroids = updated;
    }
    chains
}

fn sweep_curve_ends(curve: &SweepCurve) -> Option<(Vec3, Vec3)> {
    match curve {
        SweepCurve::Line { start, end } => Some((Vec3::from(*start), Vec3::from(*end))),
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => {
            let c = Vec3::from(*center);
            let ax = Vec3::from(*axis);
            let r = Vec3::from(*reference);
            let p = cross(ax, r);
            let at = |t: f64| c + (r * t.cos() + p * t.sin()) * *radius;
            Some((at(*start), at(*end)))
        }
        SweepCurve::Nurbs { points, .. } => {
            let a = points.first()?;
            let b = points.last()?;
            Some((Vec3::new(a[0], a[1], a[2]), Vec3::new(b[0], b[1], b[2])))
        }
    }
}

fn reverse_sweep_curve(curve: &mut SweepCurve) {
    match curve {
        SweepCurve::Line { start, end } => std::mem::swap(start, end),
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => {
            let c = Vec3::from(*center);
            let ax = Vec3::from(*axis);
            let r = Vec3::from(*reference);
            let p = cross(ax, r);
            let end_pt = c + (r * end.cos() + p * end.sin()) * *radius;
            if let Some(new_ref) = unit(end_pt - c) {
                *axis = [-ax.x, -ax.y, -ax.z];
                *reference = [new_ref.x, new_ref.y, new_ref.z];
                let span = *end - *start;
                *start = 0.0;
                *end = span;
            }
        }
        SweepCurve::Nurbs { points, knots, .. } => {
            points.reverse();
            if let (Some(&k0), Some(&k1)) = (knots.first(), knots.last()) {
                let sum = k0 + k1;
                *knots = knots.iter().rev().map(|&k| sum - k).collect();
            }
        }
    }
}

fn assemble_sweep_path(
    mut curves: Vec<SweepCurve>,
    plane: Plane,
    profile_centroid: Vec3,
) -> Result<(Vec<SweepCurve>, bool), String> {
    const GAP_TOL: f64 = 1e-3;
    if curves.is_empty() {
        return Err("Select a path to sweep along.".into());
    }
    let endpoints: Vec<(Vec3, Vec3)> = curves
        .iter()
        .map(sweep_curve_ends)
        .collect::<Option<Vec<_>>>()
        .ok_or("Invalid curve in sweep path.")?;

    let mut ordered = Vec::with_capacity(curves.len());
    let mut used = vec![false; curves.len()];

    // Start from an open endpoint (degree 1) if any exists, otherwise index 0.
    let near = |a: Vec3, b: Vec3| magnitude(a - b) <= GAP_TOL;
    let degree = |pt: Vec3| -> usize {
        endpoints
            .iter()
            .filter(|(s, e)| near(*s, pt) || near(*e, pt))
            .count()
    };
    let mut start_idx = 0usize;
    let mut start_rev = false;
    for (i, &(s, e)) in endpoints.iter().enumerate() {
        if degree(s) == 1 {
            start_idx = i;
            start_rev = false;
            break;
        }
        if degree(e) == 1 {
            start_idx = i;
            start_rev = true;
            break;
        }
    }

    used[start_idx] = true;
    let mut first = curves[start_idx].clone();
    if start_rev {
        reverse_sweep_curve(&mut first);
    }
    let (chain_start, mut tail) = sweep_curve_ends(&first).ok_or("Invalid curve in sweep path.")?;
    ordered.push(first);

    while ordered.len() < curves.len() {
        let mut next: Option<(usize, bool, f64)> = None;
        for (i, &(s, e)) in endpoints.iter().enumerate() {
            if used[i] {
                continue;
            }
            let ds = magnitude(s - tail);
            let de = magnitude(e - tail);
            let (d, rev) = if ds <= de { (ds, false) } else { (de, true) };
            if d <= GAP_TOL && next.is_none_or(|(_, _, best)| d < best) {
                next = Some((i, rev, d));
            }
        }
        let Some((idx, rev, _)) = next else {
            return Err("Sweep path curves must form a single connected chain.".into());
        };
        used[idx] = true;
        let mut piece = curves[idx].clone();
        if rev {
            reverse_sweep_curve(&mut piece);
        }
        tail = sweep_curve_ends(&piece)
            .ok_or("Invalid curve in sweep path.")?
            .1;
        ordered.push(piece);
    }

    // Reorder closed-chain start only if needed; for open chains orient start nearest the profile.
    let is_closed = magnitude(chain_start - tail) <= GAP_TOL;
    if !is_closed {
        let normal = unit(cross(plane.x, plane.y)).unwrap_or(Vec3::Z);
        let d_start_plane = dot(normal, chain_start - plane.origin).abs();
        let d_end_plane = dot(normal, tail - plane.origin).abs();
        let d_start_c = magnitude(chain_start - profile_centroid);
        let d_end_c = magnitude(tail - profile_centroid);
        let flip = if (d_end_plane - d_start_plane).abs() > 1e-4 {
            d_end_plane < d_start_plane
        } else {
            d_end_c + 1e-4 < d_start_c
        };
        if flip {
            ordered.reverse();
            for curve in &mut ordered {
                reverse_sweep_curve(curve);
            }
        }
    }
    curves.clear();
    Ok((ordered, is_closed))
}

fn rodrigues(v: Vec3, axis: Vec3, angle: f64) -> Vec3 {
    let (s, c) = angle.sin_cos();
    v * c + cross(axis, v) * s + axis * (dot(axis, v) * (1.0 - c))
}

fn mat_mul_vec(m: &[Vec3; 3], v: Vec3) -> Vec3 {
    m[0] * v.x + m[1] * v.y + m[2] * v.z
}

fn mat_compose(a: &[Vec3; 3], b: &[Vec3; 3]) -> [Vec3; 3] {
    [
        mat_mul_vec(a, b[0]),
        mat_mul_vec(a, b[1]),
        mat_mul_vec(a, b[2]),
    ]
}

pub(crate) fn rotation_mat(axis: Vec3, angle: f64) -> [Vec3; 3] {
    [
        rodrigues(Vec3::X, axis, angle),
        rodrigues(Vec3::Y, axis, angle),
        rodrigues(Vec3::Z, axis, angle),
    ]
}

fn eval_nurbs_point(degree: usize, points: &[[f64; 4]], knots: &[f64], t: f64) -> Vec3 {
    let n = points.len();
    if n == 0 || knots.len() < n + degree + 1 {
        return Vec3::ZERO;
    }
    let t_min = knots[degree];
    let t_max = knots[n];
    let u = t.clamp(t_min, t_max);
    let span = if u >= t_max {
        n - 1
    } else {
        let mut lo = degree;
        let mut hi = n;
        let mut mid = (lo + hi) / 2;
        while u < knots[mid] || u >= knots[mid + 1] {
            if u < knots[mid] {
                hi = mid;
            } else {
                lo = mid;
            }
            mid = (lo + hi) / 2;
        }
        mid
    };
    let mut basis = vec![0.0; degree + 1];
    let mut left = vec![0.0; degree + 1];
    let mut right = vec![0.0; degree + 1];
    basis[0] = 1.0;
    for j in 1..=degree {
        left[j] = u - knots[span + 1 - j];
        right[j] = knots[span + j] - u;
        let mut saved = 0.0;
        for r in 0..j {
            let denom = right[r + 1] + left[j - r];
            let temp = if denom.abs() > 1e-30 {
                basis[r] / denom
            } else {
                0.0
            };
            basis[r] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        basis[j] = saved;
    }
    let mut hx = 0.0;
    let mut hy = 0.0;
    let mut hz = 0.0;
    let mut hw = 0.0;
    for j in 0..=degree {
        let p = points[span - degree + j];
        let bw = basis[j] * p[3];
        hx += p[0] * bw;
        hy += p[1] * bw;
        hz += p[2] * bw;
        hw += bw;
    }
    if hw.abs() > 1e-30 {
        Vec3::new(hx / hw, hy / hw, hz / hw)
    } else {
        Vec3::ZERO
    }
}

/// The unit tangent of a rational spline at `t`, from its derivative's control points.
fn nurbs_tangent(degree: usize, points: &[[f64; 4]], knots: &[f64], t: f64) -> Option<Vec3> {
    let homogeneous: Vec<[f64; 4]> = points
        .iter()
        .map(|&[x, y, z, w]| [x * w, y * w, z * w, w])
        .collect();
    let slopes: Vec<[f64; 4]> = (1..points.len())
        .map(|i| {
            let span = knots[i + degree] - knots[i];
            let rate = if span > 0.0 {
                degree as f64 / span
            } else {
                0.0
            };
            std::array::from_fn(|k| (homogeneous[i][k] - homogeneous[i - 1][k]) * rate)
        })
        .collect();
    // eval_nurbs_point divides by the weight, so each coordinate is read with weight 1.
    let component = |values: &[[f64; 4]], degree: usize, knots: &[f64], k: usize| {
        let plain: Vec<[f64; 4]> = values.iter().map(|v| [v[k], 0.0, 0.0, 1.0]).collect();
        eval_nurbs_point(degree, &plain, knots, t).x
    };
    let inner = &knots[1..knots.len() - 1];
    let point = eval_nurbs_point(degree, points, knots, t);
    let slope = |k| component(&slopes, degree - 1, inner, k);
    let derivative = Vec3::new(slope(0), slope(1), slope(2)) - point * slope(3);
    let size = points
        .iter()
        .map(|&[x, y, z, _]| magnitude(Vec3::new(x, y, z) - point))
        .fold(0.0, f64::max);
    let domain = knots[points.len()] - knots[degree];
    (magnitude(derivative) * domain > size * 1e-6)
        .then(|| unit(derivative))
        .flatten()
}

pub(crate) fn eval_sweep_curve(curve: &SweepCurve, s: f64) -> (Vec3, Vec3) {
    let s = s.clamp(0.0, 1.0);
    match curve {
        SweepCurve::Line { start, end } => {
            let a = Vec3::from(*start);
            let b = Vec3::from(*end);
            let dir = unit(b - a).unwrap_or(Vec3::Z);
            (a + (b - a) * s, dir)
        }
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => {
            let c = Vec3::from(*center);
            let ax = Vec3::from(*axis);
            let r = Vec3::from(*reference);
            let p = cross(ax, r);
            let t = start + (end - start) * s;
            let pos = c + (r * t.cos() + p * t.sin()) * *radius;
            let tang = (p * t.cos() - r * t.sin()) * (end - start).signum();
            (pos, unit(tang).unwrap_or(Vec3::Z))
        }
        SweepCurve::Nurbs {
            degree,
            points,
            knots,
        } => {
            let t0 = knots[*degree];
            let t1 = knots[points.len()];
            let t = t0 + (t1 - t0) * s;
            let pos = eval_nurbs_point(*degree, points, knots, t);
            // The secant over a short step serves where the derivative vanishes.
            if let Some(tangent) = nurbs_tangent(*degree, points, knots, t) {
                return (pos, tangent);
            }
            let eps = ((t1 - t0) * 1e-5).max(1e-9);
            let ta = (t - eps).max(t0);
            let tb = (t + eps).min(t1);
            let pa = eval_nurbs_point(*degree, points, knots, ta);
            let pb = eval_nurbs_point(*degree, points, knots, tb);
            let tang = unit(pb - pa).unwrap_or(Vec3::Z);
            (pos, tang)
        }
    }
}

fn sample_path_stations(
    path: &[SweepCurve],
    station_count: usize,
) -> Result<Vec<(Vec3, Vec3, f64)>, String> {
    // Oversample densely to build an accurate arc-length table across all pieces.
    const SUB: usize = 64;
    let mut dense_pts: Vec<Vec3> = Vec::with_capacity(path.len() * SUB + 1);
    let mut dense_tans: Vec<Vec3> = Vec::with_capacity(path.len() * SUB + 1);
    let mut dense_s: Vec<f64> = Vec::with_capacity(path.len() * SUB + 1);
    let mut acc = 0.0;
    for (pi, curve) in path.iter().enumerate() {
        let start_k = if pi == 0 { 0 } else { 1 };
        for k in start_k..=SUB {
            let (p, t) = eval_sweep_curve(curve, k as f64 / SUB as f64);
            if let Some(&prev) = dense_pts.last() {
                acc += magnitude(p - prev);
            }
            dense_pts.push(p);
            dense_tans.push(t);
            dense_s.push(acc);
        }
    }
    if acc <= 1e-9 {
        return Err("The sweep path has zero length.".into());
    }
    let mut samples = Vec::with_capacity(station_count);
    let mut cursor = 0usize;
    for i in 0..station_count {
        let u = i as f64 / (station_count - 1) as f64;
        let target = u * acc;
        while cursor + 2 < dense_s.len() && dense_s[cursor + 1] < target {
            cursor += 1;
        }
        let s0 = dense_s[cursor];
        let s1 = dense_s[cursor + 1];
        let alpha = if s1 - s0 > 1e-12 {
            ((target - s0) / (s1 - s0)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let p = dense_pts[cursor] + (dense_pts[cursor + 1] - dense_pts[cursor]) * alpha;
        let t = unit(dense_tans[cursor] * (1.0 - alpha) + dense_tans[cursor + 1] * alpha)
            .unwrap_or(dense_tans[cursor]);
        samples.push((p, t, u));
    }
    Ok(samples)
}

fn sweep_to_controlled_pieces(path: &[SweepCurve]) -> Option<Vec<ControlledPiece>> {
    let mut pieces = Vec::with_capacity(path.len());
    for curve in path {
        match *curve {
            SweepCurve::Line { start, end } => {
                pieces.push(ControlledPiece::Line { a: start, b: end });
            }
            SweepCurve::Arc {
                center,
                axis,
                reference,
                radius,
                start,
                end,
            } => {
                let angle = end - start;
                if angle <= 0.0 {
                    return None;
                }
                let c = Vec3::from(center);
                let ax = Vec3::from(axis);
                let r = Vec3::from(reference);
                let p = cross(ax, r);
                let start_pt = c + (r * start.cos() + p * start.sin()) * radius;
                pieces.push(ControlledPiece::Arc {
                    centre: center,
                    axis,
                    start: [start_pt.x, start_pt.y, start_pt.z],
                    angle,
                });
            }
            SweepCurve::Nurbs { .. } => return None,
        }
    }
    Some(pieces)
}

fn sweep_with_stations(
    profile_curves: &[SweepCurve],
    plane: Plane,
    path: &[SweepCurve],
    is_closed: bool,
    orientation: SweepOrientation,
    twist_deg: f64,
    end_scale: f64,
) -> Result<(Body, Option<Plane>), String> {
    let twist_rad = twist_deg.to_radians();
    let count = ((twist_deg.abs() / 15.0).ceil() as usize * 2)
        .max(path.len() * 12)
        .clamp(16, 128)
        + 1;
    let samples = sample_path_stations(path, count)?;
    let (p0, t0, _) = samples[0];
    let normal = unit(cross(plane.x, plane.y)).ok_or("Invalid profile plane.")?;
    let twist_axis_0 = if dot(normal, t0) < 0.0 {
        -normal
    } else {
        normal
    };

    // Build rotation matrices R_i (identity for Parallel; Double-Reflection RMF for Perpendicular).
    let identity = [Vec3::X, Vec3::Y, Vec3::Z];
    let mut rotations: Vec<[Vec3; 3]> = Vec::with_capacity(samples.len());
    rotations.push(identity);

    if orientation == SweepOrientation::Perpendicular {
        // Carry an orthonormal frame (T_i, U_i, V_i) by double reflection (Wang et al. 2008).
        let seed = if dot(t0, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let u0 = unit(seed - t0 * dot(seed, t0)).ok_or("Invalid sweep path tangent.")?;
        let v0 = cross(t0, u0);
        let mut prev_p = p0;
        let mut prev_t = t0;
        let mut prev_u = u0;

        for &(cur_p, cur_t, _) in samples.iter().skip(1) {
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
            let cur_v = cross(cur_t, cur_u);

            // R maps [t0, u0, v0] -> [cur_t, cur_u, cur_v]: R * e = cur_t*(t0.e) + cur_u*(u0.e) + cur_v*(v0.e)
            let map = |e: Vec3| cur_t * dot(t0, e) + cur_u * dot(u0, e) + cur_v * dot(v0, e);
            rotations.push([map(Vec3::X), map(Vec3::Y), map(Vec3::Z)]);

            prev_p = cur_p;
            prev_t = cur_t;
            prev_u = cur_u;
        }
    } else {
        for &(_, t, _) in samples.iter().skip(1) {
            if dot(normal, t).abs() < 1e-3 {
                return Err(
                    "With Parallel orientation, the path cannot run tangent to the profile plane."
                        .into(),
                );
            }
            rotations.push(identity);
        }
    }

    let mut stations = Vec::with_capacity(samples.len());
    for (&(p, _, u), &rot) in samples.iter().zip(&rotations) {
        let local_axis = unit(mat_mul_vec(&rot, twist_axis_0)).unwrap_or(twist_axis_0);
        let twist_mat = if twist_rad.abs() > 1e-9 {
            rotation_mat(local_axis, twist_rad * u)
        } else {
            identity
        };
        let scale = 1.0 + (end_scale - 1.0) * u;
        let combined = mat_compose(&twist_mat, &rot);
        let m = [
            combined[0] * scale,
            combined[1] * scale,
            combined[2] * scale,
        ];
        let t = p - mat_mul_vec(&m, p0);
        stations.push(SweepAffine {
            m: [
                [m[0].x, m[0].y, m[0].z],
                [m[1].x, m[1].y, m[1].z],
                [m[2].x, m[2].y, m[2].z],
            ],
            t: [t.x, t.y, t.z],
        });
    }

    let end_mode = if is_closed {
        SweepEnds::Joined
    } else {
        SweepEnds::Capped
    };
    let body = sweep_stations(profile_curves, &stations, end_mode).map_err(at("Sweep profile"))?;
    let end_plane = if is_closed {
        None
    } else {
        let (p_end, _, _) = *samples.last().unwrap();
        let r_end = *rotations.last().unwrap();
        Some(Plane {
            origin: p_end + mat_mul_vec(&r_end, plane.origin - p0),
            x: mat_mul_vec(&r_end, plane.x),
            y: mat_mul_vec(&r_end, plane.y),
        })
    };
    Ok((body, end_plane))
}

fn plane_from_affine(plane: Plane, affine: &SweepAffine) -> Option<Plane> {
    let m = [
        Vec3::from(affine.m[0]),
        Vec3::from(affine.m[1]),
        Vec3::from(affine.m[2]),
    ];
    let t = Vec3::from(affine.t);
    let origin = mat_mul_vec(&m, plane.origin) + t;
    let x = unit(mat_mul_vec(&m, plane.x))?;
    let y_raw = mat_mul_vec(&m, plane.y);
    let y = unit(y_raw - x * dot(y_raw, x))?;
    Some(Plane { origin, x, y })
}

fn sweep_loop_along_path(
    lp: &Loop2,
    plane: Plane,
    path: &[SweepCurve],
    is_closed: bool,
    orientation: SweepOrientation,
    twist_deg: f64,
    end_scale: f64,
) -> Result<(Body, Option<Plane>), String> {
    let profile_curves = lp
        .segs
        .iter()
        .map(|seg| SweepCurve::from_seg2(seg, &plane))
        .collect::<Option<Vec<_>>>()
        .ok_or("Unsupported curve segment in swept profile.")?;
    let has_laws = twist_deg.abs() > 1e-6 || (end_scale - 1.0).abs() > 1e-6;

    if is_closed && has_laws {
        let turns = twist_deg / 360.0;
        if (end_scale - 1.0).abs() > 1e-6 || (turns - turns.round()).abs() > 1e-4 {
            return Err(
                "A closed sweep path requires End Scale = 1 and Twist as a multiple of 360°."
                    .into(),
            );
        }
    }

    let laws = Laws {
        twist: twist_deg.to_radians(),
        end_scale,
    };
    if has_laws && orientation == SweepOrientation::Perpendicular {
        if has_corners(path, is_closed) {
            return sweep_follow(lp, plane, path, is_closed, laws);
        }
        check_bends(lp, plane, path, laws)?;
    }

    if !has_laws {
        if orientation == SweepOrientation::Perpendicular {
            return sweep_follow(lp, plane, path, is_closed, laws);
        }
        if let Ok((body, placed, _)) =
            sweep_placed(&profile_curves, path, SweepFrame::Translate, true)
        {
            let end_plane = (!is_closed)
                .then(|| plane_from_affine(plane, &placed[2]))
                .flatten();
            return Ok((body, end_plane));
        }
        // Fallback to station sweep when sweep_placed declines (e.g. undecided curve shape).
        return sweep_with_stations(
            &profile_curves,
            plane,
            path,
            is_closed,
            orientation,
            0.0,
            1.0,
        );
    }

    if !is_closed {
        if let Some(pieces) = sweep_to_controlled_pieces(path) {
            let normal = unit(cross(plane.x, plane.y)).ok_or("Invalid profile plane.")?;
            let laws = ControlledSweep {
                orientation: match orientation {
                    SweepOrientation::Parallel => ControlledOrientation::Parallel,
                    SweepOrientation::Perpendicular => ControlledOrientation::Perpendicular,
                },
                twist: twist_deg.to_radians(),
                end_scale,
                rails: Vec::new(),
                rail_fit: ControlledRailFit::Scale,
            };
            if let Ok((body, _)) = sweep_controlled(
                &profile_curves,
                [normal.x, normal.y, normal.z],
                &pieces,
                &laws,
            ) {
                let (p0, _) = eval_sweep_curve(&path[0], 0.0);
                let (p_end, _) = eval_sweep_curve(path.last().unwrap(), 1.0);
                let end_plane = if orientation == SweepOrientation::Parallel {
                    Some(Plane {
                        origin: plane.origin + (p_end - p0),
                        ..plane
                    })
                } else {
                    // Estimate end plane from RMF stations for cap naming.
                    sample_path_stations(path, 32).ok().map(|samples| {
                        let (_, t0, _) = samples[0];
                        let (_, t_end, _) = *samples.last().unwrap();
                        let axis = cross(t0, t_end);
                        let sin = magnitude(axis);
                        let cos = dot(t0, t_end).clamp(-1.0, 1.0);
                        let rot = if let Some(ax) = unit(axis).filter(|_| sin > 1e-9) {
                            rotation_mat(ax, sin.atan2(cos))
                        } else {
                            [Vec3::X, Vec3::Y, Vec3::Z]
                        };
                        Plane {
                            origin: p_end + mat_mul_vec(&rot, plane.origin - p0),
                            x: mat_mul_vec(&rot, plane.x),
                            y: mat_mul_vec(&rot, plane.y),
                        }
                    })
                };
                return Ok((body, end_plane));
            }
        }
    }

    sweep_with_stations(
        &profile_curves,
        plane,
        path,
        is_closed,
        orientation,
        twist_deg,
        end_scale,
    )
}

fn reverse_loop(lp: Loop2) -> Loop2 {
    Loop2 {
        segs: lp.segs.into_iter().rev().map(reverse_seg2).collect(),
    }
}

fn loop_signed_area(lp: &Loop2) -> f64 {
    if let Ok(area) = region_area(&Region2 {
        outer: lp.clone(),
        holes: vec![],
    }) {
        return area.value;
    }
    let mut sum = 0.0;
    for seg in &lp.segs {
        match *seg {
            Seg2::Line { a, b } => sum += a.x * b.y - b.x * a.y,
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let steps = ((sweep.abs() / (std::f64::consts::PI / 16.0)).ceil() as usize).max(4);
                for i in 0..steps {
                    let t0 = start + sweep * (i as f64 / steps as f64);
                    let t1 = start + sweep * ((i + 1) as f64 / steps as f64);
                    let a = center + Vec2::new(t0.cos(), t0.sin()) * radius;
                    let b = center + Vec2::new(t1.cos(), t1.sin()) * radius;
                    sum += a.x * b.y - b.x * a.y;
                }
            }
            Seg2::Cubic { p0, p1, p2, p3 } => {
                let steps = 16;
                let mut prev = p0;
                for i in 1..=steps {
                    let t = i as f64 / steps as f64;
                    let mt = 1.0 - t;
                    let cur = p0 * (mt * mt * mt)
                        + p1 * (3.0 * mt * mt * t)
                        + p2 * (3.0 * mt * t * t)
                        + p3 * (t * t * t);
                    sum += prev.x * cur.y - cur.x * prev.y;
                    prev = cur;
                }
            }
            Seg2::Conic { a, b, .. } => sum += a.x * b.y - b.x * a.y,
            Seg2::Bezier { n, p } => {
                let a = p[0];
                let b = p[(n as usize).min(p.len() - 1)];
                sum += a.x * b.y - b.x * a.y;
            }
        }
    }
    0.5 * sum
}

fn profile_line_sides(profile: &Region2) -> Vec<Side> {
    let mut sides = Vec::new();
    for (loop_index, lp) in std::iter::once(&profile.outer)
        .chain(&profile.holes)
        .enumerate()
    {
        for (seg_index, seg) in lp.segs.iter().enumerate() {
            if let Seg2::Line { a, b } = *seg {
                if (b.x - a.x).hypot(b.y - a.y) > 1e-7 {
                    sides.push(Side {
                        id: format!("seg:{loop_index}:{seg_index}"),
                        a,
                        b,
                    });
                }
            }
        }
    }
    sides
}

fn same_line_segment(x: &Side, y: &Side) -> bool {
    let near = |p: Vec2, q: Vec2| (p.x - q.x).hypot(p.y - q.y) <= 1e-5;
    (near(x.a, y.a) && near(x.b, y.b)) || (near(x.a, y.b) && near(x.b, y.a))
}

fn face_candidates(plane: Plane, end: f64, sides: &[Side]) -> Vec<(String, Plane)> {
    let normal = cross(plane.x, plane.y);
    let mut candidates = vec![
        ("start".into(), plane),
        (
            "end".into(),
            Plane {
                origin: plane.origin + normal * end,
                ..plane
            },
        ),
    ];
    for side in sides {
        let direction = plane.x * (side.b.x - side.a.x) + plane.y * (side.b.y - side.a.y);
        if let Some(x) = unit(direction) {
            let origin = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
            candidates.push((
                format!("side:{}", side.id),
                Plane {
                    origin,
                    x,
                    y: normal,
                },
            ));
        }
    }
    candidates
}

fn matching_plane(
    record: &Brep,
    surface: &Surface,
    candidates: &[(String, Plane)],
) -> Option<(String, Plane)> {
    let mut matching = candidates
        .iter()
        .filter(|(_, plane)| lies_on_plane(record, surface, plane));
    let candidate = matching.next()?;
    if matching.next().is_some() {
        None
    } else {
        Some(candidate.clone())
    }
}

fn lies_on_plane(record: &Brep, surface: &Surface, candidate: &Plane) -> bool {
    let Some((origin, normal)) = surface_plane(surface) else {
        return false;
    };
    let tol = record.tolerance.max(1e-5);
    let candidate_normal = cross(candidate.x, candidate.y);
    dot(normal, candidate_normal).abs() > 1.0 - 1e-8
        && dot(normal, candidate.origin - origin).abs() <= tol
}

fn orient(mut frame: Plane, outward: Vec3) -> Plane {
    if dot(cross(frame.x, frame.y), outward) < 0.0 {
        frame.y = -frame.y;
    }
    frame
}

pub(crate) fn magnitude(v: Vec3) -> f64 {
    dot(v, v).sqrt()
}

pub(crate) fn dot(a: Vec3, b: Vec3) -> f64 {
    a.x * b.x + a.y * b.y + a.z * b.z
}
pub(crate) fn cross(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
    )
}
pub(crate) fn unit(a: Vec3) -> Option<Vec3> {
    let length = a.x.hypot(a.y).hypot(a.z);
    (length.is_finite() && length > 0.0).then(|| a / length)
}

#[cfg(test)]
mod tests {
    use super::*;
    use solidcore_ops::PointClass;
    use solidcore_record::Loop2;

    #[test]
    fn fillets_the_inner_floor_of_a_shell_from_a_nearly_rectangular_sketch() {
        // Sketch solver residuals in the horizontal sides of the original rectangle.
        let profile = Region2 {
            outer: Loop2::polygon(
                &[
                    [0.0, -4.7304664121535184e-8],
                    [100.0, -8.754641206621576e-8],
                    [100.0, 79.99999988541877],
                    [0.0, 79.99999987589469],
                ]
                .map(Vec2::from),
            ),
            holes: Vec::new(),
        };
        let Step::Extrusion(mut extrusion) = new_solid(2, profile.clone(), 20.0) else {
            unreachable!()
        };
        extrusion.sides = profile_line_sides(&profile);
        let mut steps = vec![Step::Extrusion(extrusion)];
        steps.extend(serde_json::from_str::<Vec<Step>>(r#"[
            {"kind":"chamfer","id":3,"edges":[
                {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:0"},{"feature":2,"role":"side:seg:0:3"}]}},
                {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:1"},{"feature":2,"role":"side:seg:0:2"}]}}
             ],"parameters":{"type":"equal_distance","distance":10},"tangentChain":true},
            {"kind":"fillet","id":4,"edges":[
                {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:2"},{"feature":2,"role":"side:seg:0:3"}]}},
                {"body":2,"edge":{"faces":[{"feature":2,"role":"side:seg:0:0"},{"feature":2,"role":"side:seg:0:1"}]}}
             ],"parameters":{"type":"constant","radius":10},"tangentChain":true},
            {"kind":"shell","id":5,"target":2,"faces":[{"feature":2,"role":"end"}],
             "direction":"inside","insideThickness":6,"outsideThickness":2,"tangentChain":true}
        ]"#).unwrap());

        let mut part = Part::build(steps).unwrap();
        let base = part.body(2).unwrap();
        let (record, _) = base.solid.body.to_record().unwrap();
        let keys = base.edge_keys(&record);
        let edges: Vec<_> = record
            .edges
            .iter()
            .zip(&keys)
            .filter(|(edge, _)| {
                edge.vertices
                    .iter()
                    .all(|&vertex| (record.vertices[vertex as usize].point[2] - 6.0).abs() < 1e-6)
            })
            .map(|(_, key)| FilletEdge {
                body: 2,
                edge: key.clone().unwrap(),
            })
            .collect();
        assert_eq!(edges.len(), 8);
        let preserved_rim = keys[21].clone().unwrap();
        let step = FilletStep {
            id: 9,
            edges,
            parameters: FilletParameters::Constant { radius: 2.0 },
            tangent_chain: true,
            corner_type: FilletCornerType::RollingBall,
        };

        let preview = part.fillet(&step).unwrap().unwrap();
        assert!(!preview[0].body.solid.mesh().unwrap().triangles.is_empty());
        part.apply_step(Step::Fillet(step)).unwrap();
        let rounded = part.body(2).unwrap();
        let (record, _) = rounded.solid.body.to_record().unwrap();
        assert!(rounded.edge_keys(&record).contains(&Some(preserved_rim)));
        assert!(rounded.solid.body.is_manifold_solid().unwrap());
        let samples = [[93.75, 40.0, 6.25], [93.0, 40.0, 7.0]];
        let classes = rounded.solid.body.classify_points(&samples).unwrap();
        assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Outside);
    }

    fn rectangle(x: f64, y: f64, w: f64, h: f64) -> Region2 {
        Region2 {
            outer: Loop2::polygon(
                &[[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(Vec2::from),
            ),
            holes: vec![],
        }
    }

    fn revolution(profile: Region2, start_angle: f64, sweep_angle: f64) -> RevolutionStep {
        RevolutionStep {
            id: 2,
            support: None,
            plane: None,
            profiles: vec![profile],
            faces: vec![],
            axis: RevolutionAxis::Line {
                a: Vec3::ZERO,
                b: Vec3::Y,
            },
            start_angle,
            sweep_angle,
            profile_sides: vec![],
            operation: Operation::New,
            target: None,
        }
    }

    fn remove_feature_faces(part: &Part, body: BodyId, feature: u32) -> Vec<RemovePick> {
        let selection: Vec<_> = part
            .body(body)
            .unwrap()
            .face_keys()
            .into_iter()
            .flatten()
            .filter(|face| face.feature == feature)
            .map(|face| RemovePick::Face { body, face })
            .collect();
        assert!(
            !selection.is_empty(),
            "feature {feature} made no selectable faces"
        );
        selection
    }

    #[test]
    fn remove_heals_fillets_and_chamfers() {
        for chamfer in [false, true] {
            let mut part = Part::build(vec![
                new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
                new_solid(4, rectangle(40.0, 0.0, 10.0, 10.0), 10.0),
            ])
            .unwrap();
            let body = part.body(1).unwrap();
            let (record, _) = body.solid.body.to_record().unwrap();
            let edge = body
                .edge_keys(&record)
                .into_iter()
                .flatten()
                .next()
                .unwrap();
            let edges = vec![FilletEdge { body: 1, edge }];
            let blend = if chamfer {
                Step::Chamfer(ChamferStep {
                    id: 2,
                    edges,
                    tangent_chain: false,
                    corner_type: ChamferCornerType::Miter,
                    parameters: ChamferParameters::EqualDistance { distance: 1.0 },
                })
            } else {
                Step::Fillet(FilletStep {
                    id: 2,
                    edges,
                    tangent_chain: false,
                    corner_type: FilletCornerType::RollingBall,
                    parameters: FilletParameters::Constant { radius: 1.0 },
                })
            };
            part.apply_step(blend).unwrap();
            let mut selection = remove_feature_faces(&part, 1, 2);
            selection.push(RemovePick::Body { body: 4 });
            part.apply_step(Step::Remove(RemoveStep { id: 3, selection }))
                .unwrap();
            assert!(part.body(4).is_err());
            let base = part.body(1).unwrap();
            assert!((base.solid.volume().unwrap() - 7200.0).abs() < 1e-5);
            assert_eq!(base.face_keys().len(), 6);
            assert!(!base.solid.mesh().unwrap().triangles.is_empty());
        }
    }

    #[test]
    fn remove_heals_extruded_bosses_pockets_and_through_holes() {
        for (operation, depth) in [
            (Operation::Join, 4.0),
            (Operation::Cut, 4.0),
            (Operation::Cut, 20.0),
        ] {
            let mut part =
                Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
            let profile = Region2 {
                outer: Loop2::circle(Vec2::new(10.0, 10.0), 3.0),
                holes: vec![],
            };
            let Step::Extrusion(mut extrude) = cut(
                2,
                FaceKey {
                    feature: 1,
                    role: "end".into(),
                },
                1,
                profile,
            ) else {
                unreachable!()
            };
            extrude.operation = operation;
            extrude.depth = depth;
            part.apply_step(Step::Extrusion(extrude)).unwrap();
            let selection = remove_feature_faces(&part, 1, 2);
            part.apply_step(Step::Remove(RemoveStep { id: 3, selection }))
                .unwrap();
            let base = part.body(1).unwrap();
            assert!((base.solid.volume().unwrap() - 7200.0).abs() < 1e-5);
            assert_eq!(base.face_keys().len(), 6);
            assert!(
                part.support(&FaceKey {
                    feature: 1,
                    role: "end".into()
                })
                .is_ok()
            );
            assert!(!base.solid.mesh().unwrap().triangles.is_empty());
        }
    }

    #[test]
    fn remove_applies_mixed_selection_atomically_and_can_replay_an_empty_part() {
        let mut part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
            new_solid(2, rectangle(20.0, 0.0, 10.0, 10.0), 10.0),
        ])
        .unwrap();
        let invalid = vec![
            RemovePick::Body { body: 1 },
            RemovePick::Face {
                body: 2,
                face: FaceKey {
                    feature: 2,
                    role: "missing".into(),
                },
            },
        ];
        assert!(
            part.apply_step(Step::Remove(RemoveStep {
                id: 3,
                selection: invalid
            }))
            .is_err()
        );
        assert_eq!(part.bodies.len(), 2);
        let (empty, failure) = Part::replay(vec![
            new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
            Step::Remove(RemoveStep {
                id: 2,
                selection: vec![RemovePick::Body { body: 1 }],
            }),
        ]);
        assert!(failure.is_none());
        let mut empty = empty.unwrap();
        assert!(empty.bodies.is_empty());
        empty
            .apply_step(new_solid(3, rectangle(0.0, 0.0, 10.0, 10.0), 10.0))
            .unwrap();
        assert_eq!(empty.bodies[0].id, 3);
    }

    #[test]
    fn asymmetric_fillet_keeps_both_setbacks_on_circular_and_arc_rims() {
        const RADIUS: f64 = 15.0;
        const HEIGHT: f64 = 10.0;
        let semicircle = Loop2 {
            segs: vec![
                Seg2::Arc {
                    center: Vec2::ZERO,
                    radius: RADIUS,
                    start: 0.0,
                    sweep: std::f64::consts::PI,
                },
                Seg2::Line {
                    a: Vec2::new(-RADIUS, 0.0),
                    b: Vec2::new(RADIUS, 0.0),
                },
            ],
        };
        for outer in [Loop2::circle(Vec2::ZERO, RADIUS), semicircle] {
            let part = Part::build(vec![new_solid(
                2,
                Region2 {
                    outer,
                    holes: vec![],
                },
                HEIGHT,
            )])
            .unwrap();
            let target = part.body(2).unwrap();
            let (record, _) = target.solid.body.to_record().unwrap();
            let edge = record
                .edges
                .iter()
                .zip(target.edge_keys(&record))
                .find_map(|(edge, key)| {
                    let on_top = edge
                        .vertices
                        .iter()
                        .all(|&v| (record.vertices[v as usize].point[2] - HEIGHT).abs() < 1e-6);
                    (on_top && !matches!(edge.curve, Curve::Line { .. }))
                        .then_some(key)
                        .flatten()
                })
                .expect("upper curved edge");
            for flip in [false, true] {
                let rounded = part
                    .fillet(&FilletStep {
                        id: 3,
                        edges: vec![FilletEdge {
                            body: 2,
                            edge: edge.clone(),
                        }],
                        parameters: FilletParameters::Asymmetric {
                            offset1: 1.0,
                            offset2: 2.0,
                            flip,
                        },
                        tangent_chain: true,
                        corner_type: FilletCornerType::RollingBall,
                    })
                    .unwrap()
                    .unwrap()
                    .pop()
                    .unwrap()
                    .body;
                let mesh = rounded.solid.mesh().unwrap();
                let cap_radius = mesh
                    .positions
                    .iter()
                    .filter(|p| (p.z - HEIGHT).abs() < 1e-6)
                    .map(|p| p.x.hypot(p.y))
                    .fold(0.0, f64::max);
                let wall_height = mesh
                    .positions
                    .iter()
                    .filter(|p| (p.x.hypot(p.y) - RADIUS).abs() < 1e-6)
                    .map(|p| p.z)
                    .fold(0.0, f64::max);
                let (cap_offset, wall_offset) = if flip { (2.0, 1.0) } else { (1.0, 2.0) };
                assert!(
                    (cap_radius - (RADIUS - cap_offset)).abs() < 1e-5,
                    "cap radius {cap_radius}"
                );
                assert!(
                    (wall_height - (HEIGHT - wall_offset)).abs() < 1e-4,
                    "wall height {wall_height}"
                );
            }
        }
    }

    #[test]
    fn fillet_radius_types_build_distinct_sections_and_flip_swaps_the_rails() {
        let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
        let body = base.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let key = body
            .edge_keys(&record)
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let on_top = record.edges[i].vertices.iter().all(|&j| {
                    let [_, y, z] = record.vertices[j as usize].point;
                    y.abs() < 1e-6 && (z - 12.0).abs() < 1e-6
                });
                if on_top { key } else { None }
            })
            .expect("front top edge");
        let make = |parameters| {
            base.fillet(&FilletStep {
                id: 2,
                edges: vec![FilletEdge {
                    body: 1,
                    edge: key.clone(),
                }],
                parameters,
                tangent_chain: false,
                corner_type: FilletCornerType::RollingBall,
            })
            .unwrap()
            .unwrap()
            .pop()
            .unwrap()
            .body
        };
        let exact = make(FilletParameters::Constant { radius: 2.0 })
            .solid
            .volume()
            .unwrap();
        let chord = make(FilletParameters::Chord {
            length: 2.0 * std::f64::consts::SQRT_2,
        });
        assert!((chord.solid.volume().unwrap() - exact).abs() < 1e-4);
        let small = make(FilletParameters::Constant { radius: 1.0 })
            .solid
            .volume()
            .unwrap();
        let variable = make(FilletParameters::Variable {
            start_radius: 1.0,
            end_radius: 2.0,
        });
        let volume = variable.solid.volume().unwrap();
        assert!(exact < volume && volume < small);
        let inset = |flip| {
            let rounded = make(FilletParameters::Asymmetric {
                offset1: 1.0,
                offset2: 3.0,
                flip,
            });
            let (record, _) = rounded.solid.body.to_record().unwrap();
            let top = record
                .vertices
                .iter()
                .filter(|v| (v.point[2] - 12.0).abs() < 1e-6)
                .map(|v| v.point[1])
                .fold(f64::INFINITY, f64::min);
            assert!(
                rounded
                    .faces
                    .iter()
                    .flatten()
                    .any(|face| face.key.role == "end")
            );
            assert!(!rounded.solid.mesh().unwrap().triangles.is_empty());
            top
        };
        let one = inset(false);
        let other = inset(true);
        assert!((one.min(other) - 1.0).abs() < 1e-5);
        assert!((one.max(other) - 3.0).abs() < 1e-5);
    }

    #[test]
    fn tangent_chain_extends_an_edge_onto_smooth_neighbours() {
        use std::f64::consts::{FRAC_PI_2, PI};
        let outer = Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(0.0, -5.0),
                    b: Vec2::new(20.0, -5.0),
                },
                Seg2::Arc {
                    center: Vec2::new(20.0, 0.0),
                    radius: 5.0,
                    start: -FRAC_PI_2,
                    sweep: PI,
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 5.0),
                    b: Vec2::new(0.0, 5.0),
                },
                Seg2::Arc {
                    center: Vec2::ZERO,
                    radius: 5.0,
                    start: FRAC_PI_2,
                    sweep: PI,
                },
            ],
        };
        let base = Part::build(vec![new_solid(
            1,
            Region2 {
                outer,
                holes: vec![],
            },
            8.0,
        )])
        .unwrap();
        let body = base.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let edge = body
            .edge_keys(&record)
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let planar = record.edges[i]
                    .vertices
                    .iter()
                    .all(|&j| (record.vertices[j as usize].point[2] - 8.0).abs() < 1e-6);
                if planar && matches!(record.edges[i].curve, Curve::Line { .. }) {
                    key
                } else {
                    None
                }
            })
            .expect("top tangent profile edge");
        let rounded = base
            .fillet(&FilletStep {
                id: 2,
                edges: vec![FilletEdge { body: 1, edge }],
                parameters: FilletParameters::Constant { radius: 1.0 },
                tangent_chain: true,
                corner_type: FilletCornerType::RollingBall,
            })
            .unwrap()
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(rounded.chain.len(), 3);
        assert!(rounded.body.solid.volume().unwrap() < body.solid.volume().unwrap());
    }

    #[test]
    fn fillets_curved_edges_on_multiple_bodies_as_one_feature() {
        let a = Vec2::new(16.0, 0.0);
        let b = Vec2::new(-16.0, 0.0);
        let half_ellipse = || {
            vec![
                Seg2::Conic {
                    a,
                    apex: Vec2::new(16.0, 10.0),
                    b: Vec2::new(0.0, 10.0),
                    w: std::f64::consts::FRAC_1_SQRT_2,
                },
                Seg2::Conic {
                    a: Vec2::new(0.0, 10.0),
                    apex: Vec2::new(-16.0, 10.0),
                    b,
                    w: std::f64::consts::FRAC_1_SQRT_2,
                },
            ]
        };
        let arc = Loop2 {
            segs: vec![
                Seg2::Arc {
                    center: Vec2::ZERO,
                    radius: 16.0,
                    start: 0.0,
                    sweep: std::f64::consts::PI,
                },
                Seg2::Line { a: b, b: a },
            ],
        };
        let ellipse = Loop2 {
            segs: half_ellipse()
                .into_iter()
                .chain(half_ellipse().into_iter().map(|seg| match seg {
                    Seg2::Conic { a, apex, b, w } => Seg2::Conic {
                        a: a * -1.0,
                        apex: apex * -1.0,
                        b: b * -1.0,
                        w,
                    },
                    _ => unreachable!(),
                }))
                .collect(),
        };
        let elliptical_arc = Loop2 {
            segs: half_ellipse()
                .into_iter()
                .chain([Seg2::Line { a: b, b: a }])
                .collect(),
        };
        let spline = Loop2 {
            segs: vec![
                Seg2::Cubic {
                    p0: a,
                    p1: Vec2::new(10.0, 12.0),
                    p2: Vec2::new(-12.0, 16.0),
                    p3: b,
                },
                Seg2::Line { a: b, b: a },
            ],
        };
        let steps = [
            arc,
            Loop2::circle(Vec2::ZERO, 16.0),
            ellipse,
            elliptical_arc,
            spline,
        ]
        .into_iter()
        .enumerate()
        .map(|(index, outer)| {
            new_solid(
                index as u32 + 1,
                Region2 {
                    outer,
                    holes: vec![],
                },
                12.0,
            )
        })
        .collect();
        let mut part = Part::build(steps).unwrap();
        let mut edges = Vec::new();
        let mut volumes = Vec::new();
        for body in &part.bodies {
            let (record, _) = body.solid.body.to_record().unwrap();
            let keys = body.edge_keys(&record);
            let edge = record
                .edges
                .iter()
                .enumerate()
                .find_map(|(i, edge)| {
                    (!matches!(edge.curve, Curve::Line { .. }))
                        .then(|| keys[i].clone())
                        .flatten()
                })
                .expect("a curved edge can be referenced");
            edges.push(FilletEdge {
                body: body.id,
                edge,
            });
            volumes.push(body.solid.volume().unwrap());
        }
        part.apply_step(Step::Fillet(FilletStep {
            id: 6,
            edges,
            parameters: FilletParameters::Constant { radius: 0.4 },
            tangent_chain: false,
            corner_type: FilletCornerType::RollingBall,
        }))
        .unwrap();
        for (body, prior) in part.bodies.iter().zip(volumes) {
            assert!(
                (prior - body.solid.volume().unwrap()).abs() > 1e-3,
                "body {}",
                body.id
            );
        }
    }

    #[test]
    fn fillets_named_edges_after_dimension_changes() {
        for circular in [false, true] {
            let build = |width| {
                if circular {
                    Step::Revolution(revolution(rectangle(5.0, 0.0, width, 12.0), 0.0, 360.0))
                } else {
                    let profile = rectangle(0.0, 0.0, width, 12.0);
                    let Step::Extrusion(mut step) = new_solid(2, profile.clone(), 10.0) else {
                        unreachable!()
                    };
                    step.sides = profile_line_sides(&profile);
                    Step::Extrusion(step)
                }
            };
            let base = Part::build(vec![build(10.0)]).unwrap();
            let body = base.body(2).unwrap();
            let (record, _) = body.solid.body.to_record().unwrap();
            let edge = body
                .edge_keys(&record)
                .into_iter()
                .enumerate()
                .find_map(|(i, key)| {
                    let curve = &record.edges[i].curve;
                    (if circular {
                        matches!(curve, Curve::Circle { .. })
                    } else {
                        matches!(curve, Curve::Line { .. })
                    })
                    .then_some(key)
                    .flatten()
                })
                .expect("pickable edge");
            for width in [10.0, 14.0] {
                let sharp = Part::build(vec![build(width)]).unwrap();
                let part = Part::build(vec![
                    build(width),
                    Step::Fillet(FilletStep {
                        id: 3,
                        edges: vec![FilletEdge {
                            body: 2,
                            edge: edge.clone(),
                        }],
                        parameters: FilletParameters::Constant { radius: 1.0 },
                        tangent_chain: false,
                        corner_type: FilletCornerType::RollingBall,
                    }),
                ])
                .unwrap();
                let sharp = sharp.body(2).unwrap().solid.volume().unwrap();
                let rounded = &part.body(2).unwrap().solid;
                assert!((rounded.volume().unwrap() - sharp).abs() > 0.1);
                assert!(!rounded.mesh().unwrap().triangles.is_empty());
                assert!(part.step().unwrap().contains("MANIFOLD_SOLID_BREP"));
            }
            let missing = EdgeKey::Topology {
                feature: 2,
                signature: "gone".into(),
                index: 0,
            };
            let (partial, failure) = Part::replay(vec![
                build(10.0),
                Step::Fillet(FilletStep {
                    id: 3,
                    edges: vec![FilletEdge {
                        body: 2,
                        edge: missing,
                    }],
                    parameters: FilletParameters::Constant { radius: 1.0 },
                    tangent_chain: false,
                    corner_type: FilletCornerType::RollingBall,
                }),
                new_solid(4, rectangle(90.0, 90.0, 2.0, 2.0), 2.0),
            ]);
            assert!(failure.is_none());
            let partial = partial.unwrap();
            assert_eq!(partial.blocked_fillets, [3]);
            assert_eq!(partial.bodies.len(), 2);
        }
    }

    #[test]
    fn revolves_partial_and_full_profiles_with_a_boundary_on_the_axis() {
        for (start, sweep) in [(0.0, 90.0), (-30.0, 105.0), (-45.0, 90.0), (0.0, 360.0)] {
            let part = Part::build(vec![Step::Revolution(revolution(
                rectangle(0.0, 0.0, 4.0, 8.0),
                start,
                sweep,
            ))])
            .unwrap();
            let body = part.body(2).unwrap();
            let expected = std::f64::consts::PI * 4.0_f64.powi(2) * 8.0 * sweep / 360.0;
            assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
            assert!(!body.solid.mesh().unwrap().triangles.is_empty());
            if sweep < 360.0 {
                for role in ["start", "end"] {
                    let key = FaceKey {
                        feature: 2,
                        role: role.into(),
                    };
                    assert!(part.face_projection(&key).unwrap().region.is_some());
                }
            }
        }
    }

    #[test]
    fn half_revolution_merges_the_caps_along_the_axis() {
        for start in [0.0, -45.0] {
            let mut step = revolution(rectangle(0.0, 0.0, 25.0, 25.0), start, 180.0);
            step.axis = RevolutionAxis::Line {
                a: Vec3::new(25.0, 0.0, 0.0),
                b: Vec3::new(25.0, 25.0, 0.0),
            };
            let part = Part::build(vec![Step::Revolution(step)]).unwrap();
            let body = part.body(2).unwrap();
            let (record, _) = body.solid.body.to_record().unwrap();
            assert_eq!(record.faces.len(), 4);

            let key = FaceKey {
                feature: 2,
                role: "start".into(),
            };
            let projection = part.face_projection(&key).unwrap();
            let area = region_area(&projection.region.unwrap()).unwrap().value;
            assert!((area - 1250.0).abs() < 1e-7);
            let expected_volume = std::f64::consts::PI * 25.0_f64.powi(3) / 2.0;
            assert!((body.solid.volume().unwrap() - expected_volume).abs() < 1e-3);
            assert!(!body.solid.mesh().unwrap().triangles.is_empty());
        }
    }

    #[test]
    fn half_revolution_keeps_disjoint_caps() {
        let part = Part::build(vec![Step::Revolution(revolution(
            rectangle(2.0, 0.0, 4.0, 8.0),
            0.0,
            180.0,
        ))])
        .unwrap();
        let (record, _) = part.body(2).unwrap().solid.body.to_record().unwrap();
        let caps = record
            .faces
            .iter()
            .filter(|face| lies_on_plane(&record, &face.surface, &Plane::XY))
            .count();
        assert_eq!(caps, 2);
    }

    #[test]
    fn revolves_using_a_cylindrical_face_and_supports_boolean_operations() {
        let mut part = Part::build(vec![Step::Revolution(revolution(
            rectangle(0.0, 0.0, 6.0, 6.0),
            0.0,
            360.0,
        ))])
        .unwrap();
        let axis = part
            .body(2)
            .unwrap()
            .face_axes
            .iter()
            .flatten()
            .find(|axis| axis.key.role.starts_with("axis:cylinder:"))
            .unwrap()
            .key
            .clone();
        let start_volume = part.body(2).unwrap().solid.volume().unwrap();
        for (id, operation, profile, expected) in [
            (
                3,
                Operation::Intersect,
                rectangle(0.0, 0.0, 4.0, 6.0),
                4.0_f64.powi(2) * 6.0,
            ),
            (
                4,
                Operation::Cut,
                rectangle(0.0, 0.0, 2.0, 6.0),
                (4.0_f64.powi(2) - 2.0_f64.powi(2)) * 6.0,
            ),
            (
                5,
                Operation::Join,
                rectangle(1.0, 0.0, 4.0, 6.0),
                (5.0_f64.powi(2) - 1.0) * 6.0,
            ),
        ] {
            let mut step = revolution(profile, 0.0, 360.0);
            step.id = id;
            step.axis = if id == 3 {
                RevolutionAxis::Face {
                    face: axis.clone(),
                    intersection: false,
                    boundary: None,
                }
            } else {
                step.axis
            };
            step.operation = operation;
            step.target = Some(2);
            part.apply_step(Step::Revolution(step)).unwrap();
            let volume = part.body(2).unwrap().solid.volume().unwrap();
            assert!(
                (volume - expected * std::f64::consts::PI).abs() < 1e-3,
                "operation {id}"
            );
        }
        assert!((start_volume - 216.0 * std::f64::consts::PI).abs() < 1e-3);
        assert!(part.step().unwrap().contains("ISO-10303-21"));
    }

    #[test]
    fn revolves_a_planar_body_face_and_exposes_the_flat_result_faces() {
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
        step.profiles.clear();
        step.faces.push(top);
        step.axis = RevolutionAxis::Line {
            a: Vec3::new(0.0, 0.0, 3.0),
            b: Vec3::new(0.0, 1.0, 3.0),
        };
        let part = Part::build(vec![
            new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0),
            Step::Revolution(step),
        ])
        .unwrap();
        let body = part.body(2).unwrap();
        assert!((body.solid.volume().unwrap() - 72.0 * std::f64::consts::PI).abs() < 1e-3);
        let caps = body
            .faces
            .iter()
            .flatten()
            .filter(|face| face.key.role.starts_with("radial:"));
        assert_eq!(caps.count(), 2);
    }

    #[test]
    fn revolves_about_a_straight_body_edge() {
        let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
        let body = part.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let axis = record
            .edges
            .iter()
            .zip(body.edge_keys(&record))
            .find_map(|(edge, key)| {
                let points = straight_edge_points(&record, edge)?;
                let on_axis = points
                    .iter()
                    .all(|p| (p.x - 2.0).abs() < 1e-7 && (p.z - 3.0).abs() < 1e-7);
                key.filter(|_| on_axis)
            })
            .expect("the left edge of the top face");
        let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
        step.profiles.clear();
        step.faces.push(FaceKey {
            feature: 1,
            role: "end".into(),
        });
        step.axis = RevolutionAxis::Edge {
            body: 1,
            edge: axis,
        };
        part.apply_step(Step::Revolution(step)).unwrap();
        let expected = std::f64::consts::PI * 4.0 * 6.0;
        assert!((part.body(2).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
    }

    #[test]
    fn revolves_a_body_face_about_the_intersection_with_another_face() {
        let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let side = part
            .body(1)
            .unwrap()
            .face_axes
            .iter()
            .flatten()
            .find(|face| {
                face.planar && face.direction.x.abs() > 0.99 && (face.origin.x - 2.0).abs() < 1e-7
            })
            .unwrap()
            .key
            .clone();
        assert!(side.role.starts_with("axis:plane:"));
        for (id, profile, axis, radius) in [
            (2, top.clone(), side.clone(), 2.0_f64),
            (3, side, top, 3.0_f64),
        ] {
            let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
            step.id = id;
            step.profiles.clear();
            step.faces.push(profile);
            step.axis = RevolutionAxis::Face {
                face: axis,
                intersection: true,
                boundary: None,
            };
            part.apply_step(Step::Revolution(step)).unwrap();
            let expected = std::f64::consts::PI * radius.powi(2) * 6.0;
            assert!(
                (part.body(id.into()).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3
            );
        }
    }

    #[test]
    fn revolves_with_a_face_axis_parallel_to_the_profile_plane() {
        let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let axis = part
            .body(1)
            .unwrap()
            .face_axes
            .iter()
            .flatten()
            .find(|axis| axis.key == top)
            .unwrap();
        let edge = axis
            .boundary
            .iter()
            .find(|edge| (edge.a.x - 2.0).abs() < 1e-7 && (edge.b.x - 2.0).abs() < 1e-7)
            .expect("the cap supplies a straight boundary");
        let mut step = revolution(rectangle(2.0, 0.0, 2.0, 6.0), 0.0, 360.0);
        step.axis = RevolutionAxis::Face {
            face: top,
            intersection: true,
            boundary: Some(edge.key.clone()),
        };
        part.apply_step(Step::Revolution(step)).unwrap();
        let expected = std::f64::consts::PI * 4.0 * 6.0;
        assert!((part.body(2).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
    }

    #[test]
    fn joins_a_full_revolution_of_a_rounded_body_face() {
        let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
        let mut sides = profile_line_sides(&profile);
        for (i, side) in sides.iter_mut().enumerate() {
            side.id = format!("Line-{}", i + 1);
        }
        profile
            .holes
            .push(Loop2::circle(Vec2::new(18.0, 20.0), 5.0));
        let mut base = new_solid(2, profile, 12.0);
        if let Step::Extrusion(step) = &mut base {
            step.sides = sides;
        }
        let face = |role: &str| FaceKey {
            feature: 2,
            role: role.into(),
        };
        let mut part = Part::build(vec![
            base,
            Step::Fillet(FilletStep {
                id: 3,
                edges: vec![FilletEdge {
                    body: 2,
                    edge: EdgeKey::Faces {
                        faces: [face("end"), face("side:Line-2")],
                    },
                }],
                parameters: FilletParameters::Constant { radius: 8.0 },
                tangent_chain: true,
                corner_type: FilletCornerType::RollingBall,
            }),
        ])
        .unwrap();
        assert!(part.blocked_fillets.is_empty());
        let prior_volume = part.body(2).unwrap().solid.volume().unwrap();
        let profile_face = face("side:Line-3");
        part.apply_step(Step::Revolution(RevolutionStep {
            id: 4,
            support: Some(profile_face.clone()),
            plane: None,
            profiles: vec![],
            faces: vec![profile_face.clone()],
            axis: RevolutionAxis::Face {
                face: profile_face,
                intersection: true,
                boundary: Some("face:2:side:Line-4".into()),
            },
            start_angle: 0.0,
            sweep_angle: 360.0,
            profile_sides: vec![],
            operation: Operation::Join,
            target: Some(2),
        }))
        .unwrap();

        assert_eq!(part.bodies.len(), 1);
        let result = &part.body(2).unwrap().solid;
        assert!(result.volume().unwrap() > prior_volume);
        assert_eq!(
            result.body.classify_point([-20.0, 40.0, 4.0]).unwrap(),
            PointClass::Inside
        );
        assert!(!result.mesh().unwrap().triangles.is_empty());
    }

    #[test]
    fn rejects_a_full_revolution_of_a_profile_crossed_by_the_axis() {
        for profile in [
            rectangle(-2.0, 0.0, 6.0, 8.0),
            Region2 {
                outer: Loop2::circle(Vec2::new(1.0, 4.0), 2.0),
                holes: vec![],
            },
        ] {
            let failure = Part::build(vec![Step::Revolution(revolution(profile, 0.0, 360.0))])
                .err()
                .unwrap();
            assert!(failure.contains("axis cannot cross"));
        }
    }

    #[test]
    fn revolves_profiles_with_holes_and_rejects_an_out_of_plane_axis() {
        let mut profile = rectangle(2.0, 0.0, 6.0, 8.0);
        profile.holes.push(rectangle(3.0, 2.0, 2.0, 4.0).outer);
        let mut step = revolution(profile.clone(), 0.0, 120.0);
        step.axis = RevolutionAxis::Line {
            a: Vec3::ZERO,
            b: Vec3::Z,
        };
        assert!(
            Part::build(vec![Step::Revolution(step)])
                .err()
                .unwrap()
                .contains("plane")
        );
        let part = Part::build(vec![Step::Revolution(revolution(profile, 0.0, 120.0))]).unwrap();
        let expected = ((64.0 - 4.0) * 8.0 - (25.0 - 9.0) * 4.0) * std::f64::consts::PI / 3.0;
        let body = part.body(2).unwrap();
        assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
    }

    #[test]
    fn extrudes_offset_datum_planes_and_keeps_their_caps_as_sketch_supports() {
        let end = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        for (axis, z_up, normal, inside) in [
            (DatumAxis::Xy, false, Vec3::Z, Vec3::new(3.0, 4.0, 0.0)),
            (DatumAxis::Xz, false, Vec3::Y, Vec3::new(3.0, 0.0, -4.0)),
            (DatumAxis::Xz, true, -Vec3::Y, Vec3::new(3.0, 0.0, 4.0)),
            (DatumAxis::Yz, false, Vec3::X, Vec3::new(0.0, 3.0, 4.0)),
        ] {
            for offset in [-7.5, 19.0] {
                let origin = if z_up { Vec3::Y } else { normal } * offset;
                let base = Step::Extrusion(ExtrusionStep {
                    id: 1,
                    support: None,
                    plane: Some(ProfilePlane::Datum(DatumPlane { axis, offset, z_up })),
                    profile: Some(rectangle(0.0, 0.0, 12.0, 10.0)),
                    depth: 5.0,
                    profiles: vec![],
                    faces: vec![],
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::New,
                    target: None,
                    reverse: false,
                    sides: vec![],
                    circular_sides: vec![],
                });
                let join = Step::Extrusion(ExtrusionStep {
                    id: 2,
                    support: Some(end.clone()),
                    plane: None,
                    profile: Some(rectangle(2.0, 3.0, 3.0, 3.0)),
                    depth: 2.0,
                    profiles: vec![],
                    faces: vec![],
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::Join,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                    circular_sides: vec![],
                });
                let part = Part::build(vec![base, join]).unwrap();
                let solid = &part.body(1).unwrap().solid;
                assert!((solid.volume().unwrap() - 618.0).abs() < 1e-3);
                let joined = origin + inside + normal * 6.0;
                assert_eq!(
                    solid
                        .body
                        .classify_point([joined.x, joined.y, joined.z])
                        .unwrap(),
                    PointClass::Inside
                );
                let projection = part.face_projection(&end).unwrap();
                assert_eq!(projection.frame.origin, origin + normal * 5.0);
                assert!(!projection.edges.is_empty());
            }
        }
    }

    #[test]
    fn joins_and_cuts_on_stable_caps_after_base_depth_changes() {
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        for depth in [12.0, 20.0] {
            let steps = vec![
                ExtrusionStep {
                    id: 1,
                    support: None,
                    plane: None,
                    profile: Some(rectangle(0.0, 0.0, 60.0, 40.0)),
                    depth,
                    profiles: vec![],
                    faces: vec![],
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::New,
                    target: None,
                    reverse: false,
                    sides: vec![Side {
                        id: "Line-1".into(),
                        a: Vec2::ZERO,
                        b: Vec2::new(60.0, 0.0),
                    }],
                    circular_sides: vec![],
                },
                ExtrusionStep {
                    id: 2,
                    support: Some(top.clone()),
                    plane: None,
                    profile: Some(rectangle(40.0, 6.0, 12.0, 12.0)),
                    depth: 5.0,
                    profiles: vec![],
                    faces: vec![],
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::Join,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                    circular_sides: vec![],
                },
                ExtrusionStep {
                    id: 3,
                    support: Some(top.clone()),
                    plane: None,
                    profile: Some(rectangle(8.0, 8.0, 6.0, 6.0)),
                    depth: 30.0,
                    profiles: vec![],
                    faces: vec![],
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::Cut,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                    circular_sides: vec![],
                },
            ];
            let part = Part::build(steps.into_iter().map(Step::Extrusion).collect()).unwrap();
            let expected = (60.0 * 40.0 - 36.0) * depth + 720.0;
            assert!((part.bodies[0].solid.volume().unwrap() - expected).abs() < 1e-3);
            assert_eq!(
                part.bodies[0]
                    .solid
                    .body
                    .classify_point([46.0, 12.0, depth + 2.0])
                    .unwrap(),
                PointClass::Inside
            );
            assert_eq!(
                part.bodies[0]
                    .solid
                    .body
                    .classify_point([10.0, 10.0, depth / 2.0])
                    .unwrap(),
                PointClass::Outside
            );
            assert!(
                part.bodies[0]
                    .faces
                    .iter()
                    .flatten()
                    .any(|face| face.key.role == "side:Line-1")
            );
            assert!(
                part.bodies[0]
                    .faces
                    .iter()
                    .flatten()
                    .any(|face| face.key.feature == 2 && face.key.role == "end")
            );
        }
    }

    #[test]
    fn unavailable_face_keeps_the_completed_prefix() {
        let base = ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rectangle(0.0, 0.0, 60.0, 40.0)),
            depth: 12.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        };
        let cut = ExtrusionStep {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "side:deleted".into(),
            }),
            plane: None,
            profile: Some(rectangle(8.0, 8.0, 6.0, 6.0)),
            depth: 30.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Cut,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        };
        let (part, failure) = Part::replay(vec![Step::Extrusion(base), Step::Extrusion(cut)]);
        assert!(failure.unwrap().contains("supporting face"));
        assert!((part.unwrap().bodies[0].solid.volume().unwrap() - 28_800.0).abs() < 1e-3);
    }

    #[test]
    fn projected_edge_follows_the_same_side_when_the_base_widens() {
        let mut measured = Vec::new();
        for width in [60.0, 80.0] {
            let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(rectangle(0.0, 0.0, width, 40.0)),
                depth: 12.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![Side {
                    id: "right".into(),
                    a: Vec2::new(width, 0.0),
                    b: Vec2::new(width, 40.0),
                }],
                circular_sides: vec![],
            })])
            .unwrap();
            let projection = part
                .face_projection(&FaceKey {
                    feature: 1,
                    role: "end".into(),
                })
                .unwrap();
            assert_eq!(projection.frame.origin, Vec3::new(0.0, 0.0, 12.0));
            let side = part
                .face_projection(&FaceKey {
                    feature: 1,
                    role: "side:right".into(),
                })
                .unwrap();
            assert_eq!(side.frame.origin.x, width);
            assert_eq!(side.frame.x.x, 0.0);
            assert_eq!(side.frame.y.x, 0.0);
            let projection = projection.edges;
            assert_eq!(projection.len(), 4);
            let corners = [[0.0, 0.0], [width, 0.0], [width, 40.0], [0.0, 40.0]];
            for corner in corners {
                assert!(
                    projection
                        .iter()
                        .any(|edge| edge.vertices.contains(&corner))
                );
            }
            let line = projection
                .iter()
                .filter_map(|edge| edge.line.as_ref())
                .next()
                .unwrap();
            assert_eq!(line.neighbour.role, "side:right");
            assert!((line.a[0] - width).abs() < 1e-7 && (line.b[0] - width).abs() < 1e-7);
            measured.push([line.a[1], line.b[1]]);
        }
        assert_eq!(measured[0], measured[1]);
    }

    #[test]
    fn projects_the_solid_boundary_and_the_exact_circular_hole() {
        let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
        profile.holes.push(Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: 0.0,
                sweep: -std::f64::consts::TAU,
            }],
        });
        let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(profile),
            depth: 12.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })])
        .unwrap();
        let edges = part
            .projection(&FaceKey {
                feature: 1,
                role: "end".into(),
            })
            .unwrap();
        assert!(
            edges
                .iter()
                .all(|edge| !edge.approximate && !edge.segments.is_empty())
        );
        assert_eq!(
            edges
                .iter()
                .flat_map(|edge| &edge.segments)
                .filter(|seg| matches!(seg, Seg2::Line { .. }))
                .count(),
            4
        );
        assert!(
            edges
                .iter()
                .flat_map(|edge| &edge.segments)
                .any(|seg| matches!(seg, Seg2::Arc { radius, .. } if (*radius - 5.0).abs() < 1e-7))
        );
    }

    fn new_solid(id: u32, profile: Region2, depth: f64) -> Step {
        Step::Extrusion(ExtrusionStep {
            id,
            support: None,
            plane: None,
            profile: Some(profile),
            depth,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })
    }

    fn cut(id: u32, support: FaceKey, target: BodyId, profile: Region2) -> Step {
        Step::Extrusion(ExtrusionStep {
            id,
            support: Some(support),
            plane: None,
            profile: Some(profile),
            depth: 30.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Cut,
            target: Some(target),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })
    }

    #[test]
    fn targets_one_body_and_replays_union_and_face_sketches_after_a_resize() {
        for width in [30.0, 32.0] {
            let second_cap = FaceKey {
                feature: 2,
                role: "end".into(),
            };
            let make_bodies = || {
                vec![
                    new_solid(1, rectangle(0.0, 0.0, width, 20.0), 12.0),
                    new_solid(2, rectangle(24.0, 4.0, 20.0, 10.0), 8.0),
                    // The tool passes through both volumes. Only body 1 may change.
                    cut(3, second_cap.clone(), 1, rectangle(25.0, 6.0, 2.0, 2.0)),
                ]
            };
            let part = Part::build(make_bodies()).unwrap();
            assert_eq!(
                part.bodies.iter().map(|body| body.id).collect::<Vec<_>>(),
                [1, 2]
            );
            assert!(
                (part.body(1).unwrap().solid.volume().unwrap() - (width * 240.0 - 32.0)).abs()
                    < 1e-3
            );
            assert!((part.body(2).unwrap().solid.volume().unwrap() - 1600.0).abs() < 1e-3);
            assert_eq!(part.projection(&second_cap).unwrap().len(), 4);
            let contents = part.step().unwrap();
            assert_eq!(contents.matches("MANIFOLD_SOLID_BREP(").count(), 2);
            assert!(
                contents.contains("MANIFOLD_SOLID_BREP('Body 1'")
                    && contents.contains("MANIFOLD_SOLID_BREP('Body 2'")
            );

            let mut steps = make_bodies();
            steps.push(Step::Union {
                id: 4,
                target: 1,
                source: 2,
            });
            steps.push(cut(5, second_cap, 1, rectangle(36.0, 6.0, 2.0, 2.0)));
            let joined = Part::build(steps).unwrap();
            assert_eq!(joined.bodies.len(), 1);
            assert_eq!(joined.bodies[0].id, 1);
            let expected = width * 240.0 + 1600.0 - (width - 24.0) * 80.0 - 32.0;
            assert!((joined.bodies[0].solid.volume().unwrap() - expected).abs() < 1e-3);
        }
    }

    #[test]
    fn a_union_that_cannot_connect_bodies_keeps_both_inputs() {
        let (part, failure) = Part::replay(vec![
            new_solid(1, rectangle(0.0, 0.0, 8.0, 6.0), 4.0),
            new_solid(2, rectangle(20.0, 0.0, 6.0, 5.0), 3.0),
            Step::Union {
                id: 3,
                target: 1,
                source: 2,
            },
        ]);
        assert!(failure.unwrap().contains("Operation 3"));
        let part = part.unwrap();
        assert_eq!(part.bodies.len(), 2);
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 192.0).abs() < 1e-3);
        assert!((part.body(2).unwrap().solid.volume().unwrap() - 90.0).abs() < 1e-3);
    }

    #[test]
    fn combines_multiple_bodies_and_keeps_the_target_id() {
        let join = serde_json::from_str(
            r#"{"kind":"combine","id":4,"target":1,"tools":[3,2],"operation":"join"}"#,
        )
        .unwrap();
        let joined = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
            new_solid(2, rectangle(8.0, 0.0, 8.0, 10.0), 10.0),
            new_solid(3, rectangle(14.0, 0.0, 8.0, 10.0), 10.0),
            join,
        ])
        .unwrap();
        assert_eq!(joined.bodies.len(), 1);
        assert!((joined.body(1).unwrap().solid.volume().unwrap() - 2200.0).abs() < 1e-3);

        let intersect = serde_json::from_str(
            r#"{"kind":"combine","id":4,"target":1,"tools":[2,3],"operation":"intersect","keepTools":true}"#,
        )
        .unwrap();
        let overlap = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
            new_solid(2, rectangle(4.0, 2.0, 8.0, 6.0), 8.0),
            new_solid(3, rectangle(6.0, 3.0, 6.0, 4.0), 6.0),
            intersect,
        ])
        .unwrap();
        assert_eq!(overlap.bodies.len(), 3);
        for (id, expected) in [(1, 288.0), (2, 384.0), (3, 144.0)] {
            assert!((overlap.body(id).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
        }
    }

    #[test]
    fn intersection_separates_disconnected_solids_for_later_operations() {
        let target = Region2 {
            outer: Loop2::polygon(
                &[
                    [0.0, 0.0],
                    [10.0, 0.0],
                    [10.0, 10.0],
                    [8.0, 10.0],
                    [8.0, 2.0],
                    [2.0, 2.0],
                    [2.0, 10.0],
                    [0.0, 10.0],
                ]
                .map(Vec2::from),
            ),
            holes: vec![],
        };
        let mut part = Part::build(vec![
            new_solid(1, target, 4.0),
            new_solid(2, rectangle(-1.0, 5.0, 12.0, 4.0), 3.0),
            Step::Combine(CombineStep {
                id: 3,
                target: 1,
                tools: vec![2],
                operation: CombineOperation::Intersect,
                offset: 0.0,
                keep_tools: false,
            }),
        ])
        .unwrap();
        let extra = SPLIT_BODY_BASE + 3 * SPLIT_BODY_STRIDE;
        assert_eq!(
            part.bodies.iter().map(|body| body.id).collect::<Vec<_>>(),
            [1, extra]
        );
        let mut keys = HashSet::new();
        for body in &part.bodies {
            assert!((body.solid.volume().unwrap() - 24.0).abs() < 1e-3);
            assert!(!body.solid.mesh().unwrap().triangles.is_empty());
            for face in body.faces.iter().flatten() {
                assert!(keys.insert(face.key.clone()));
                assert_eq!(part.projection(&face.key).unwrap().len(), 4);
            }
        }
        assert!(keys.len() >= 8);
        assert_eq!(
            part.step().unwrap().matches("MANIFOLD_SOLID_BREP(").count(),
            2
        );

        part.apply_step(new_solid(4, rectangle(9.0, 5.0, 2.0, 4.0), 3.0))
            .unwrap();
        part.apply_step(Step::Combine(CombineStep {
            id: 5,
            target: extra,
            tools: vec![4],
            operation: CombineOperation::Join,
            offset: 0.0,
            keep_tools: false,
        }))
        .unwrap();
        assert_eq!(part.bodies.len(), 2);
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 24.0).abs() < 1e-3);
        assert!((part.body(extra).unwrap().solid.volume().unwrap() - 36.0).abs() < 1e-3);
    }

    #[test]
    fn combine_cut_offsets_tool_copies_and_keeps_the_originals() {
        for (offset, expected_volume) in [(0.0, 920.0), (0.5, 820.0), (-0.5, 980.0)] {
            let cutters = [2.0, 6.0].into_iter().enumerate().map(|(index, xy)| {
                let Step::Extrusion(mut tool) =
                    new_solid(index as u32 + 2, rectangle(xy, xy, 2.0, 2.0), 16.0)
                else {
                    unreachable!()
                };
                tool.plane = Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: -3.0,
                    z_up: false,
                }));
                Step::Extrusion(tool)
            });
            let mut steps = vec![new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0)];
            steps.extend(cutters);
            steps.push(Step::Combine(CombineStep {
                id: 4,
                target: 1,
                tools: vec![2, 3],
                operation: CombineOperation::Cut,
                offset,
                keep_tools: true,
            }));
            let part = Part::build(steps).unwrap();
            assert_eq!(part.bodies.len(), 3);
            assert!((part.body(1).unwrap().solid.volume().unwrap() - expected_volume).abs() < 1e-3);
            assert!((part.body(2).unwrap().solid.volume().unwrap() - 64.0).abs() < 1e-3);
            assert!((part.body(3).unwrap().solid.volume().unwrap() - 64.0).abs() < 1e-3);
            let cut_face = part
                .body(1)
                .unwrap()
                .faces
                .iter()
                .flatten()
                .find(|face| face.key.feature == 4)
                .unwrap();
            assert_eq!(part.projection(&cut_face.key).unwrap().len(), 4);
        }
    }

    #[test]
    fn extrudes_disjoint_regions_and_intersects_each_tool_with_the_target() {
        let Step::Extrusion(mut extrusion) = new_solid(2, rectangle(1.0, 1.0, 2.0, 3.0), 8.0)
        else {
            unreachable!()
        };
        extrusion.profiles.push(rectangle(7.0, 1.0, 2.0, 3.0));
        let mut part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 5.0),
            Step::Extrusion(extrusion),
            new_solid(3, rectangle(30.0, 30.0, 2.0, 2.0), 3.0),
        ])
        .unwrap();
        let second_extrusion = split_body_id(2, 2, 1);
        for (body_id, role) in [(2, "end:body:0"), (second_extrusion, "end:body:1")] {
            let body = part.body(body_id).unwrap();
            assert!((body.solid.volume().unwrap() - 48.0).abs() < 1e-3);
            assert_eq!(
                part.projection(&FaceKey {
                    feature: 2,
                    role: role.into()
                })
                .unwrap()
                .len(),
                4
            );
        }
        let combine = CombineStep {
            id: 4,
            target: 1,
            tools: vec![2, second_extrusion, 3],
            operation: CombineOperation::Intersect,
            offset: 0.0,
            keep_tools: false,
        };
        let expected = [1, split_body_id(1, 4, 1)];
        let preview = part.combine(&combine).unwrap();
        assert_eq!(
            preview.iter().map(|body| body.id).collect::<Vec<_>>(),
            expected
        );
        assert!(
            part.body(second_extrusion).is_ok(),
            "preview changed the inputs"
        );
        part.apply_step(Step::Combine(combine)).unwrap();
        assert_eq!(
            part.bodies.iter().map(|body| body.id).collect::<Vec<_>>(),
            expected
        );
        assert!(
            part.bodies
                .iter()
                .all(|body| (body.solid.volume().unwrap() - 30.0).abs() < 1e-3)
        );
    }

    #[test]
    fn failed_combine_does_not_modify_or_consume_its_inputs() {
        let mut part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
            new_solid(2, rectangle(13.0, 13.0, 4.0, 4.0), 5.0),
            new_solid(3, rectangle(20.0, 20.0, 2.0, 2.0), 10.0),
        ])
        .unwrap();
        let step = Step::Combine(CombineStep {
            id: 4,
            target: 1,
            tools: vec![2, 3],
            operation: CombineOperation::Intersect,
            offset: 0.0,
            keep_tools: false,
        });
        assert!(part.apply_step(step).is_err());
        assert_eq!(part.bodies.len(), 3);
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 1000.0).abs() < 1e-3);
    }

    #[test]
    fn appending_an_operation_preserves_the_prefix_on_error() {
        let mut part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 8.0, 6.0), 4.0),
            new_solid(2, rectangle(20.0, 0.0, 6.0, 5.0), 3.0),
        ])
        .unwrap();
        let failure = part
            .apply_step(Step::Union {
                id: 3,
                target: 1,
                source: 2,
            })
            .unwrap_err();
        assert!(failure.starts_with("Operation 3:"));
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 192.0).abs() < 1e-3);
        assert!((part.body(2).unwrap().solid.volume().unwrap() - 90.0).abs() < 1e-3);

        part.apply_step(new_solid(3, rectangle(40.0, 0.0, 4.0, 4.0), 2.0))
            .unwrap();
        assert!((part.body(3).unwrap().solid.volume().unwrap() - 32.0).abs() < 1e-3);
        let duplicate = part
            .apply_step(new_solid(1, rectangle(60.0, 0.0, 2.0, 2.0), 2.0))
            .unwrap_err();
        assert_eq!(duplicate, "Duplicate operation 1");
    }

    #[test]
    fn joins_only_the_requested_body_when_the_tool_intersects_two() {
        let support = FaceKey {
            feature: 2,
            role: "end".into(),
        };
        let part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
            new_solid(2, rectangle(24.0, 4.0, 20.0, 10.0), 8.0),
            Step::Extrusion(ExtrusionStep {
                id: 3,
                support: Some(support),
                plane: None,
                profile: Some(rectangle(26.0, 6.0, 2.0, 2.0)),
                depth: 6.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(2),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            }),
        ])
        .unwrap();
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 7200.0).abs() < 1e-3);
        assert!((part.body(2).unwrap().solid.volume().unwrap() - 1624.0).abs() < 1e-3);
        assert_eq!(
            part.projection(&FaceKey {
                feature: 3,
                role: "end".into()
            })
            .unwrap()
            .len(),
            4
        );
    }

    #[test]
    fn extrudes_with_positive_and_negative_taper_angles() {
        // 20x20 base, height 5, +45 deg flares outward to 30x30: V = 5/3 * (400 + 900 + 600)
        let outward = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
            depth: 5.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 45.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })])
        .unwrap();
        let expected_outward = 5.0 / 3.0 * (400.0 + 900.0 + 600.0);
        assert!((outward.body(1).unwrap().solid.volume().unwrap() - expected_outward).abs() < 1e-2);

        // 20x20 base, height 5, -45 deg tapers inward to 10x10: V = 5/3 * (400 + 100 + 200)
        let inward = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
            depth: 5.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: -45.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })])
        .unwrap();
        let expected_inward = 5.0 / 3.0 * (400.0 + 100.0 + 200.0);
        assert!((inward.body(1).unwrap().solid.volume().unwrap() - expected_inward).abs() < 1e-2);
    }

    #[test]
    fn suggests_extrusion_operation_from_exact_contacts() {
        let mut frame = rectangle(0.0, 0.0, 20.0, 20.0);
        frame.holes.push(rectangle(7.0, 7.0, 6.0, 6.0).outer);
        let part = Part::build(vec![
            new_solid(1, frame, 10.0),
            new_solid(2, rectangle(40.0, 0.0, 10.0, 10.0), 10.0),
        ])
        .unwrap();
        let check = |profile, offset, depth2, operation| {
            let Step::Extrusion(mut step) = new_solid(3, profile, 5.0) else {
                unreachable!()
            };
            step.extents = ExtrusionExtents {
                direction: ExtrudeDirection::Two,
                depth2,
                offset,
                ..Default::default()
            };
            step.operation = operation;
            part.extrusion_targets(step).unwrap()
        };
        let pad = || rectangle(1.0, 1.0, 2.0, 2.0);
        assert_eq!(check(pad(), 15.0, 0.0, Operation::Join), ("new", vec![]));
        assert_eq!(check(pad(), 10.0, 0.0, Operation::Join), ("join", vec![1]));
        assert_eq!(check(pad(), 2.0, 0.0, Operation::Join), ("join", vec![1]));
        assert_eq!(check(pad(), 12.0, 0.0, Operation::Cut), ("cut", vec![1]));
        assert_eq!(check(pad(), 15.0, 0.0, Operation::Cut), ("join", vec![1]));
        assert_eq!(check(pad(), 12.0, 3.0, Operation::Join), ("join", vec![1]));
        assert_eq!(
            check(rectangle(8.0, 8.0, 2.0, 2.0), 1.0, 0.0, Operation::Join),
            ("new", vec![])
        );
        assert_eq!(
            check(rectangle(41.0, 1.0, 2.0, 2.0), 10.0, 0.0, Operation::Join),
            ("join", vec![2])
        );
    }

    #[test]
    fn extrudes_both_sides_of_the_offset_profile_plane() {
        let cases = [
            ("one", 5.0, 0.0, 0.0, 0.0, true, [3.0, -2.0], 2000.0),
            ("two", 5.0, 3.0, 0.0, 0.0, true, [6.0, -2.0], 3200.0),
            ("two", 0.0, 3.0, 0.0, 45.0, false, [0.0, 3.0], 1596.0),
            (
                "two",
                5.0,
                3.0,
                45.0,
                -45.0,
                false,
                [0.0, 8.0],
                876.0 + 9500.0 / 3.0,
            ),
            (
                "symmetric",
                5.0,
                0.0,
                45.0,
                0.0,
                false,
                [-2.0, 8.0],
                19000.0 / 3.0,
            ),
        ];
        for (direction, depth, depth2, taper, taper2, reverse, [start, end], volume) in cases {
            let mut step: ExtrusionStep = serde_json::from_value(serde_json::json!({
                "id": 1,
                "direction": direction,
                "depth": depth,
                "depth2": depth2,
                "taperAngle": taper,
                "taperAngle2": taper2,
                "offset": 3.0,
                "operation": "new",
                "reverse": reverse,
            }))
            .unwrap();
            let profile = rectangle(0.0, 0.0, 20.0, 20.0);
            step.sides = profile_line_sides(&profile);
            step.profile = Some(profile);
            let part = Part::build(vec![Step::Extrusion(step)])
                .unwrap_or_else(|err| panic!("{direction}: {err}"));
            let body = part.body(1).unwrap();
            assert_eq!(body.solid.body.solid_count().unwrap(), 1);
            let measured = body.solid.volume().unwrap();
            assert!(
                (measured - volume).abs() < 1e-2,
                "{direction}: got volume {measured}, expected {volume}"
            );
            for (role, z) in [("start", start), ("end", end)] {
                let key = FaceKey {
                    feature: 1,
                    role: role.into(),
                };
                assert!((part.face_projection(&key).unwrap().frame.origin.z - z).abs() < 1e-7);
            }
        }
    }

    #[test]
    fn extrudes_a_spline_profile_with_taper() {
        let mut profile = rectangle(0.0, 0.0, 20.0, 20.0);
        let Seg2::Line { a, b } = profile.outer.segs[2] else {
            unreachable!()
        };
        profile.outer.segs[2] = Seg2::Cubic {
            p0: a,
            p1: a + (b - a) * (1.0 / 3.0) + Vec2::new(0.0, 4.0),
            p2: a + (b - a) * (2.0 / 3.0) + Vec2::new(0.0, 4.0),
            p3: b,
        };
        for (taper_angle, reverse) in [(-10.0, false), (10.0, false), (-10.0, true)] {
            let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(profile.clone()),
                depth: 5.0,
                profiles: vec![],
                faces: vec![],
                taper_angle,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse,
                sides: profile_line_sides(&profile),
                circular_sides: vec![],
            })])
            .unwrap_or_else(|err| panic!("Taper {taper_angle}: {err}"));
            let solid = &part.body(1).unwrap().solid;
            // The straight volume is (400 + 40) * 5, including the area under the cubic.
            assert!((solid.volume().unwrap() - 2200.0) * taper_angle > 0.0);
            solid.mesh().unwrap();
            let cap = part
                .face_projection(&FaceKey {
                    feature: 1,
                    role: "end".into(),
                })
                .unwrap();
            let cap_height = if reverse { -5.0 } else { 5.0 };
            assert!((cap.frame.origin.z - cap_height).abs() < 1e-6);
        }
    }

    #[test]
    fn extrudes_a_body_face_directly_with_taper() {
        let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
        profile.holes.push(Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: 0.0,
                sweep: -std::f64::consts::TAU,
            }],
        });
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let part = Part::build(vec![
            new_solid(1, profile, 12.0),
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(top),
                plane: None,
                profile: None,
                depth: 4.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: -15.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            }),
        ])
        .unwrap();
        let base_vol = (2400.0 - 25.0 * std::f64::consts::PI) * 12.0;
        let total_vol = part.body(1).unwrap().solid.volume().unwrap();
        assert!(total_vol > base_vol);
        assert!(total_vol < base_vol + (2400.0 - 25.0 * std::f64::consts::PI) * 4.0);
        // All 4 tilted side faces plus the end cap of the direct face extrusion should be named.
        let feature_two_faces: Vec<_> = part
            .body(1)
            .unwrap()
            .faces
            .iter()
            .flatten()
            .filter(|face| face.key.feature == 2)
            .collect();
        assert!(
            feature_two_faces.iter().any(|face| face.key.role == "end"),
            "end cap missing"
        );
        let side_count = feature_two_faces
            .iter()
            .filter(|face| face.key.role.starts_with("side:"))
            .count();
        assert_eq!(
            side_count, 4,
            "expected 4 named tapered side faces, got {side_count}"
        );
    }

    #[test]
    fn joining_three_rings_keeps_one_contact_arc_per_cylinder() {
        use std::f64::consts::{FRAC_PI_2, FRAC_PI_6, TAU};

        // Each corner of the plate wraps around a ring through 240 degrees.
        let corners = [
            (Vec2::new(0.0, 30.0 * 3.0_f64.sqrt()), FRAC_PI_6),
            (Vec2::new(-30.0, 0.0), 5.0 * FRAC_PI_6),
            (Vec2::new(30.0, 0.0), -FRAC_PI_2),
        ];
        let arc = |center, start, sweep| Seg2::Arc {
            center,
            radius: 10.0,
            start,
            sweep,
        };
        let mut segs = Vec::new();
        let mut rings = Vec::new();
        for (i, (center, start)) in corners.into_iter().enumerate() {
            let (next, angle) = corners[(i + 1) % corners.len()];
            let offset = Vec2::new(10.0 * angle.cos(), 10.0 * angle.sin());
            segs.push(arc(center, start, -2.0 * TAU / 3.0));
            segs.push(Seg2::Line {
                a: center + offset,
                b: next + offset,
            });
            rings.push(Region2 {
                outer: Loop2 {
                    segs: vec![arc(center, start, TAU)],
                },
                holes: vec![circle_loop(center.x, center.y, 5.0, false)],
            });
        }
        let plate = Region2 {
            outer: Loop2 { segs },
            holes: vec![],
        };
        let Step::Extrusion(mut join) = new_solid(2, rings.pop().unwrap(), 15.0) else {
            unreachable!()
        };
        join.profiles = rings;
        join.operation = Operation::Join;
        join.target = Some(1);
        let part = Part::build(vec![new_solid(1, plate, 10.0), Step::Extrusion(join)]).unwrap();
        let (record, _) = part.body(1).unwrap().solid.body.to_record().unwrap();
        for (center, _) in corners {
            let expected = Vec3::new(center.x, center.y, 10.0);
            let count = record
                .edges
                .iter()
                .filter_map(edge_arc_center)
                .filter(|c| magnitude(*c - expected) < 1e-6)
                .count();
            assert_eq!(count, 1);
        }
    }

    #[test]
    fn extrudes_multiple_profiles_in_one_operation() {
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 60.0, 40.0), 10.0),
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(top),
                plane: None,
                profile: None,
                profiles: vec![
                    rectangle(5.0, 5.0, 10.0, 10.0),
                    rectangle(35.0, 15.0, 12.0, 8.0),
                ],
                faces: vec![],
                depth: 5.0,
                taper_angle: -15.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            }),
        ])
        .unwrap();
        let base_vol = 60.0 * 40.0 * 10.0;
        let straight_add = (100.0 + 96.0) * 5.0;
        let vol = part.body(1).unwrap().solid.volume().unwrap();
        assert!(vol > base_vol);
        assert!(vol < base_vol + straight_add);
    }

    #[test]
    fn extrudes_tapered_arcs_holes_tilted_planes_and_touching_profiles() {
        use std::f64::consts::{FRAC_PI_2, PI};

        // 1. Rounded rectangle (lines + arcs) with positive and negative taper.
        let (w, h, r, depth) = (40.0_f64, 30.0_f64, 5.0_f64, 10.0_f64);
        let rounded = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(r, 0.0),
                        b: Vec2::new(w - r, 0.0),
                    },
                    Seg2::Arc {
                        center: Vec2::new(w - r, r),
                        radius: r,
                        start: -FRAC_PI_2,
                        sweep: FRAC_PI_2,
                    },
                    Seg2::Line {
                        a: Vec2::new(w, r),
                        b: Vec2::new(w, h - r),
                    },
                    Seg2::Arc {
                        center: Vec2::new(w - r, h - r),
                        radius: r,
                        start: 0.0,
                        sweep: FRAC_PI_2,
                    },
                    Seg2::Line {
                        a: Vec2::new(w - r, h),
                        b: Vec2::new(r, h),
                    },
                    Seg2::Arc {
                        center: Vec2::new(r, h - r),
                        radius: r,
                        start: FRAC_PI_2,
                        sweep: FRAC_PI_2,
                    },
                    Seg2::Line {
                        a: Vec2::new(0.0, h - r),
                        b: Vec2::new(0.0, r),
                    },
                    Seg2::Arc {
                        center: Vec2::new(r, r),
                        radius: r,
                        start: PI,
                        sweep: FRAC_PI_2,
                    },
                ],
            },
            holes: vec![],
        };
        let base_area = w * h - (4.0 - PI) * r * r;
        let base_perim = 2.0 * (w + h - 4.0 * r) + 2.0 * PI * r;
        for taper_angle in [-10.0_f64, 10.0_f64] {
            let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(rounded.clone()),
                depth,
                profiles: vec![],
                faces: vec![],
                taper_angle,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })])
            .unwrap();
            let d = depth * taper_angle.to_radians().tan();
            // Parallel offset of a convex rounded rectangle by `s`: A(s) = A0 + P0*s + pi*s^2
            let expected = depth * (base_area + 0.5 * base_perim * d + (PI / 3.0) * d * d);
            let solid = &part.body(1).unwrap().solid;
            let measured = solid.volume().unwrap();
            assert!(
                (measured - expected).abs() < 1e-3,
                "rounded taper {taper_angle}: got {measured}, expected {expected}"
            );
            solid.mesh().unwrap();
        }

        // 2. Rectangle with circular hole: hole tapers opposite to the outer wall.
        let mut with_hole = rectangle(0.0, 0.0, 60.0, 40.0);
        with_hole.holes.push(Loop2 {
            segs: vec![
                Seg2::Arc {
                    center: Vec2::new(30.0, 20.0),
                    radius: 8.0,
                    start: 0.0,
                    sweep: -PI,
                },
                Seg2::Arc {
                    center: Vec2::new(30.0, 20.0),
                    radius: 8.0,
                    start: -PI,
                    sweep: -PI,
                },
            ],
        });
        for taper_angle in [-10.0_f64, 10.0_f64] {
            let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(with_hole.clone()),
                depth,
                profiles: vec![],
                faces: vec![],
                taper_angle,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })])
            .unwrap();
            let d = depth * taper_angle.to_radians().tan();
            // Parallel offset of a WxH rectangle by `s`: A(s) = W*H + 2*(W+H)*s + 4*s^2
            let outer_vol = depth * (60.0 * 40.0 + (60.0 + 40.0) * d + (4.0 / 3.0) * d * d);
            let r0 = 8.0_f64;
            let r1 = r0 - d;
            let hole_vol = (PI * depth / 3.0) * (r0 * r0 + r0 * r1 + r1 * r1);
            let expected = outer_vol - hole_vol;
            let measured = part.body(1).unwrap().solid.volume().unwrap();
            assert!(
                (measured - expected).abs() < 1e-3,
                "hole taper {taper_angle}: got {measured}, expected {expected}"
            );
        }

        // 3. Gently tilted plane (5 deg from XY, where |normal.z| > 0.98) must keep exact normal.
        let tilt = 5.0_f64.to_radians();
        let tilted_plane = Plane {
            origin: Vec3::new(1.0, 2.0, 3.0),
            x: Vec3::new(tilt.cos(), 0.0, tilt.sin()),
            y: Vec3::new(0.0, 1.0, 0.0),
        };
        let tilted_normal = cross(tilted_plane.x, tilted_plane.y);
        let tilted = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Frame(tilted_plane)),
            profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
            depth: 10.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: -10.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })])
        .unwrap();
        let top_side = 20.0 - 2.0 * 10.0 * 10.0_f64.to_radians().tan();
        let expected_tilted = 10.0 / 3.0 * (400.0 + top_side * top_side + 20.0 * top_side);
        let measured_tilted = tilted.body(1).unwrap().solid.volume().unwrap();
        assert!((measured_tilted - expected_tilted).abs() < 1e-3);
        let cap = tilted
            .face_projection(&FaceKey {
                feature: 1,
                role: "end".into(),
            })
            .unwrap();
        let expected_origin = tilted_plane.origin + tilted_normal * 10.0;
        assert!(magnitude(cap.frame.origin - expected_origin) < 1e-6);

        // 4. Touching/overlapping multi-profiles unite into one solid with exact volume.
        let merged = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: None,
            profiles: vec![
                rectangle(0.0, 0.0, 10.0, 20.0),
                rectangle(10.0, 0.0, 10.0, 20.0),
            ],
            faces: vec![],
            depth: 5.0,
            taper_angle: -45.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })])
        .unwrap();
        assert_eq!(merged.bodies.len(), 1);
        let expected_merged = 5.0 / 3.0 * (400.0 + 100.0 + 200.0);
        assert!((merged.body(1).unwrap().solid.volume().unwrap() - expected_merged).abs() < 1e-2);
    }

    #[test]
    fn chamfer_types_build_exact_volumes_and_match_frame_directions() {
        let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
        let body = base.body(1).unwrap();
        let base_volume = body.solid.volume().unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let key = body
            .edge_keys(&record)
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let on_top_front = record.edges[i].vertices.iter().all(|&j| {
                    let [_, y, z] = record.vertices[j as usize].point;
                    y.abs() < 1e-6 && (z - 12.0).abs() < 1e-6
                });
                if on_top_front { key } else { None }
            })
            .expect("front top edge");

        let pick = FilletEdge {
            body: 1,
            edge: key.clone(),
        };
        let frame = base.chamfer_frame(&[pick], false).unwrap().unwrap();
        assert!((frame.origin[0] - 15.0).abs() < 1e-5);
        assert!(frame.origin[1].abs() < 1e-5);
        assert!((frame.origin[2] - 12.0).abs() < 1e-5);
        assert!((frame.wedge - std::f64::consts::FRAC_PI_2).abs() < 1e-6);

        let make = |parameters| {
            base.chamfer(&ChamferStep {
                id: 2,
                edges: vec![FilletEdge {
                    body: 1,
                    edge: key.clone(),
                }],
                parameters,
                tangent_chain: false,
                corner_type: ChamferCornerType::Miter,
            })
            .unwrap()
            .unwrap()
            .pop()
            .unwrap()
            .body
        };

        // Equal distance: removes 0.5 * 2 * 2 * 30 = 60
        let equal = make(ChamferParameters::EqualDistance { distance: 2.0 });
        assert!((base_volume - equal.solid.volume().unwrap() - 60.0).abs() < 1e-3);
        assert!(!equal.solid.mesh().unwrap().triangles.is_empty());

        // Two distances: removes 0.5 * 1 * 3 * 30 = 45, with setback 1 along dir1 and 3 along dir2
        let two = make(ChamferParameters::TwoDistances {
            distance1: 1.0,
            distance2: 3.0,
        });
        assert!((base_volume - two.solid.volume().unwrap() - 45.0).abs() < 1e-3);
        let two_mesh = two.solid.mesh().unwrap();
        let project_max_setback =
            |mesh: &solidcore_tess::Mesh, dir: [f64; 3], other_dir: [f64; 3]| {
                let origin = Vec3::from(frame.origin);
                let d = Vec3::from(dir);
                let o = Vec3::from(other_dir);
                mesh.positions
                    .iter()
                    .filter(|p| {
                        let delta = **p - origin;
                        delta.x.abs() < 15.0 + 1e-5
                            && dot(delta, o).abs() < 1e-5
                            && dot(delta, d) > 1e-5
                    })
                    .map(|p| dot(*p - origin, d))
                    .fold(f64::INFINITY, f64::min)
            };
        assert!((project_max_setback(&two_mesh, frame.dir1, frame.dir2) - 1.0).abs() < 1e-4);
        assert!((project_max_setback(&two_mesh, frame.dir2, frame.dir1) - 3.0).abs() < 1e-4);

        // Distance and angle: 2 mm along primary face, 30° -> second setback = 2 * tan(30°)
        let expected_d2 = 2.0 * 30.0_f64.to_radians().tan();
        let expected_removed = 0.5 * 2.0 * expected_d2 * 30.0;
        for flip in [false, true] {
            let angled = make(ChamferParameters::DistanceAngle {
                distance: 2.0,
                angle: 30.0,
                flip,
            });
            assert!((base_volume - angled.solid.volume().unwrap() - expected_removed).abs() < 1e-3);
            let mesh = angled.solid.mesh().unwrap();
            let (primary, secondary) = if flip {
                (frame.dir2, frame.dir1)
            } else {
                (frame.dir1, frame.dir2)
            };
            assert!((project_max_setback(&mesh, primary, secondary) - 2.0).abs() < 1e-4);
            assert!((project_max_setback(&mesh, secondary, primary) - expected_d2).abs() < 1e-4);
        }
    }

    #[test]
    fn chamfer_tangent_chain_keeps_consistent_sides() {
        use std::f64::consts::{FRAC_PI_2, PI};
        let outer = Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(0.0, -5.0),
                    b: Vec2::new(20.0, -5.0),
                },
                Seg2::Arc {
                    center: Vec2::new(20.0, 0.0),
                    radius: 5.0,
                    start: -FRAC_PI_2,
                    sweep: PI,
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 5.0),
                    b: Vec2::new(0.0, 5.0),
                },
                Seg2::Arc {
                    center: Vec2::ZERO,
                    radius: 5.0,
                    start: FRAC_PI_2,
                    sweep: PI,
                },
            ],
        };
        let base = Part::build(vec![new_solid(
            1,
            Region2 {
                outer,
                holes: vec![],
            },
            8.0,
        )])
        .unwrap();
        let body = base.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let edge = body
            .edge_keys(&record)
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let planar = record.edges[i]
                    .vertices
                    .iter()
                    .all(|&j| (record.vertices[j as usize].point[2] - 8.0).abs() < 1e-6);
                if planar && matches!(record.edges[i].curve, Curve::Line { .. }) {
                    key
                } else {
                    None
                }
            })
            .expect("top tangent profile edge");
        let bevelled = base
            .chamfer(&ChamferStep {
                id: 2,
                edges: vec![FilletEdge { body: 1, edge }],
                parameters: ChamferParameters::TwoDistances {
                    distance1: 1.0,
                    distance2: 2.0,
                },
                tangent_chain: true,
                corner_type: ChamferCornerType::Miter,
            })
            .unwrap()
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(bevelled.chain.len(), 3);
        assert!(bevelled.body.solid.volume().unwrap() < body.solid.volume().unwrap());
        assert!(!bevelled.body.solid.mesh().unwrap().triangles.is_empty());
    }

    #[test]
    fn chamfer_corner_types_build_distinct_corner_geometries() {
        let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 20.0)]).unwrap();
        let body = base.body(1).unwrap();
        let base_vol = body.solid.volume().unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let keys = body.edge_keys(&record);
        // Three edges meeting at corner (40, 30, 20)
        let corner = [40.0, 30.0, 20.0];
        let corner_edges: Vec<FilletEdge> = record
            .edges
            .iter()
            .zip(&keys)
            .filter_map(|(edge, key)| {
                let touches = edge.vertices.iter().any(|&v| {
                    let p = record.vertices[v as usize].point;
                    (p[0] - corner[0]).abs() + (p[1] - corner[1]).abs() + (p[2] - corner[2]).abs()
                        < 1e-6
                });
                touches.then(|| FilletEdge {
                    body: 1,
                    edge: key.clone().unwrap(),
                })
            })
            .collect();
        assert_eq!(corner_edges.len(), 3);

        let build = |corner_type: ChamferCornerType| {
            base.chamfer(&ChamferStep {
                id: 2,
                edges: corner_edges.clone(),
                parameters: ChamferParameters::EqualDistance { distance: 2.0 },
                tangent_chain: false,
                corner_type,
            })
            .unwrap_or_else(|e| panic!("corner_type {corner_type:?} failed: {e}"))
            .unwrap()
            .pop()
            .unwrap()
            .body
        };

        // 1. Miter: 9 faces, removes 174
        let miter = build(ChamferCornerType::Miter);
        let miter_vol = miter.solid.volume().unwrap();
        assert!(
            (base_vol - miter_vol - 174.0).abs() < 1e-3,
            "miter removed {}",
            base_vol - miter_vol
        );
        assert_eq!(miter.faces.len(), 9);
        assert!(!miter.solid.mesh().unwrap().triangles.is_empty());

        // 2. Chamfer (Facet): 10 faces (triangular corner), removes 174 + 2/3
        let facet = build(ChamferCornerType::Chamfer);
        let facet_vol = facet.solid.volume().unwrap();
        assert!(
            (base_vol - facet_vol - (174.0 + 2.0 / 3.0)).abs() < 1e-3,
            "facet removed {}",
            base_vol - facet_vol
        );
        assert_eq!(facet.faces.len(), 10);
        assert!(!facet.solid.mesh().unwrap().triangles.is_empty());

        // 3. Blend (Hexagonal flat corner): 10 faces, removes more than Facet (plane u+v+w = 3d = 6)
        // Volume of pyramid u+v+w < 6 is 6^3/6 = 36, minus 3 outer tips? Wait: u+v+w < 6 minus the 3
        // chamfer wedges beyond u+v+w=6: let's verify exact closed form!
        // Compared to facet (u+v+w = 4), moving plane from 4 to 6 removes the frustum between
        // u+v+w = 4 and u+v+w = 6 inside the corner, strictly more volume than facet.
        let blend = build(ChamferCornerType::Blend);
        let blend_vol = blend.solid.volume().unwrap();
        assert!(
            blend_vol < facet_vol - 1.0,
            "blend_vol {blend_vol} vs facet_vol {facet_vol}"
        );
        assert_eq!(blend.faces.len(), 10);
        // Check the corner face has 6 edges (a hexagon!)
        let (blend_rec, _) = blend.solid.body.to_record().unwrap();
        let hex_face = blend_rec.faces.iter().enumerate().find(|(i, f)| {
            blend.faces[*i].is_none()
                && matches!(
                    f.surface,
                    Surface::Plane { .. } | Surface::PlaneThrough { .. }
                )
                && f.loops
                    .iter()
                    .any(|l| matches!(l, Loop::Edges { edges } if edges.len() == 6))
        });
        assert!(
            hex_face.is_some(),
            "expected hexagonal corner face in Blend mode"
        );
        assert!(!blend.solid.mesh().unwrap().triangles.is_empty());

        // 4. Smooth Blend (curved 6-sided setback patch)
        let smooth = build(ChamferCornerType::SmoothBlend);
        let smooth_vol = smooth.solid.volume().unwrap();
        assert!(
            smooth_vol < miter_vol,
            "smooth_vol {smooth_vol} vs miter_vol {miter_vol}"
        );
        assert!(
            smooth.faces.len() >= 10,
            "smooth faces {}",
            smooth.faces.len()
        );
        let (smooth_rec, _) = smooth.solid.body.to_record().unwrap();
        let curved_corner = smooth_rec.faces.iter().enumerate().any(|(i, f)| {
            smooth.faces[i].is_none()
                && !matches!(
                    f.surface,
                    Surface::Plane { .. } | Surface::PlaneThrough { .. }
                )
        });
        assert!(
            curved_corner,
            "expected curved corner patch in SmoothBlend mode"
        );
        assert!(!smooth.solid.mesh().unwrap().triangles.is_empty());

        // Also verify TwoDistances, DistanceAngle, and single-edge across all 4 corner types
        for corner_type in [
            ChamferCornerType::Miter,
            ChamferCornerType::Chamfer,
            ChamferCornerType::Blend,
            ChamferCornerType::SmoothBlend,
        ] {
            for params in [
                ChamferParameters::TwoDistances {
                    distance1: 1.0,
                    distance2: 2.0,
                },
                ChamferParameters::DistanceAngle {
                    distance: 1.5,
                    angle: 35.0,
                    flip: false,
                },
            ] {
                let res = base
                    .chamfer(&ChamferStep {
                        id: 2,
                        edges: corner_edges.clone(),
                        parameters: params,
                        tangent_chain: false,
                        corner_type,
                    })
                    .unwrap_or_else(|e| panic!("3-edge {corner_type:?} failed: {e}"))
                    .unwrap()
                    .pop()
                    .unwrap()
                    .body;
                assert!(!res.solid.mesh().unwrap().triangles.is_empty());
            }
            // Single edge (no 3-edge corner) must also succeed cleanly
            let single = base
                .chamfer(&ChamferStep {
                    id: 2,
                    edges: vec![corner_edges[0].clone()],
                    parameters: ChamferParameters::EqualDistance { distance: 2.0 },
                    tangent_chain: false,
                    corner_type,
                })
                .unwrap_or_else(|e| panic!("1-edge {corner_type:?} failed: {e}"))
                .unwrap()
                .pop()
                .unwrap()
                .body;
            assert!(!single.solid.mesh().unwrap().triangles.is_empty());
        }
    }

    #[test]
    fn fillet_corner_types_build_rolling_ball_and_setback() {
        let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 20.0)]).unwrap();
        let body = base.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let keys = body.edge_keys(&record);
        let corner = [40.0, 30.0, 20.0];
        let corner_edges: Vec<FilletEdge> = record
            .edges
            .iter()
            .zip(&keys)
            .filter_map(|(edge, key)| {
                let touches = edge.vertices.iter().any(|&v| {
                    let p = record.vertices[v as usize].point;
                    (p[0] - corner[0]).abs() + (p[1] - corner[1]).abs() + (p[2] - corner[2]).abs()
                        < 1e-6
                });
                touches.then(|| FilletEdge {
                    body: 1,
                    edge: key.clone().unwrap(),
                })
            })
            .collect();
        assert_eq!(corner_edges.len(), 3);

        // Verify ChamferFrame also returns valid start_point / end_point along the edge
        let frame = base
            .chamfer_frame(&corner_edges[..1], false)
            .expect("chamfer_frame result")
            .expect("chamfer_frame for fillet gizmo");
        let span = Vec3::from(frame.end_point) - Vec3::from(frame.start_point);
        assert!(magnitude(span) > 10.0);

        let build = |parameters: FilletParameters,
                     corner_type: FilletCornerType,
                     edges: Vec<FilletEdge>| {
            base.fillet(&FilletStep {
                id: 2,
                edges,
                parameters,
                tangent_chain: false,
                corner_type,
            })
            .unwrap_or_else(|e| panic!("fillet {parameters:?} {corner_type:?} failed: {e}"))
            .unwrap()
            .pop()
            .unwrap()
            .body
        };

        // Constant radius: RollingBall (3-sided spherical corner) vs Setback (6-sided setback patch)
        let rolling = build(
            FilletParameters::Constant { radius: 2.0 },
            FilletCornerType::RollingBall,
            corner_edges.clone(),
        );
        let setback = build(
            FilletParameters::Constant { radius: 2.0 },
            FilletCornerType::Setback,
            corner_edges.clone(),
        );
        let rolling_vol = rolling.solid.volume().unwrap();
        let setback_vol = setback.solid.volume().unwrap();
        assert!(
            (rolling_vol - setback_vol).abs() > 0.1,
            "expected distinct volumes: rolling={rolling_vol}, setback={setback_vol}"
        );
        assert!(!rolling.solid.mesh().unwrap().triangles.is_empty());
        assert!(!setback.solid.mesh().unwrap().triangles.is_empty());

        let (setback_rec, _) = setback.solid.body.to_record().unwrap();
        let has_six_sided_corner = setback_rec.faces.iter().enumerate().any(|(i, f)| {
            setback.faces[i].is_none()
                && f.loops
                    .iter()
                    .any(|l| matches!(l, Loop::Edges { edges } if edges.len() == 6))
        });
        assert!(has_six_sided_corner, "expected 6-sided setback corner face");

        // Chord and Asymmetric on 3-edge corner for both RollingBall and Setback
        for corner_type in [FilletCornerType::RollingBall, FilletCornerType::Setback] {
            for params in [
                FilletParameters::Chord { length: 3.0 },
                FilletParameters::Asymmetric {
                    offset1: 1.5,
                    offset2: 2.5,
                    flip: false,
                },
            ] {
                let res = build(params, corner_type, corner_edges.clone());
                assert!(!res.solid.mesh().unwrap().triangles.is_empty());
            }
            // Single edge must succeed cleanly in both modes
            let single = build(
                FilletParameters::Constant { radius: 2.0 },
                corner_type,
                vec![corner_edges[0].clone()],
            );
            assert!(!single.solid.mesh().unwrap().triangles.is_empty());
        }
    }

    #[test]
    fn extruding_example_box_with_split_circular_hole_produces_single_cylinder_face() {
        use std::f64::consts::{PI, TAU};
        let split_hole = Loop2 {
            segs: vec![
                Seg2::Arc {
                    center: Vec2::new(18.0, 20.0),
                    radius: 5.0,
                    start: 0.0,
                    sweep: -PI,
                },
                Seg2::Arc {
                    center: Vec2::new(18.0, 20.0),
                    radius: 5.0,
                    start: PI,
                    sweep: -PI,
                },
            ],
        };
        let whole_hole = Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: 0.0,
                sweep: -TAU,
            }],
        };
        let expected_volume = (60.0 * 40.0 - PI * 25.0) * 12.0;
        for hole in [split_hole, whole_hole] {
            let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
            profile.holes.push(hole);
            let part = Part::build(vec![new_solid(1, profile, 12.0)]).unwrap();
            let body = part.body(1).unwrap();
            let volume = body.solid.volume().unwrap();
            assert!((volume - expected_volume).abs() < 1e-3);
            assert!(body.solid.body.is_manifold_solid().unwrap());
            assert!(
                body.solid
                    .body
                    .check(solidcore_ops::CheckLevel::Geometry)
                    .unwrap()
                    .is_valid()
            );
            let (record, _) = body.solid.body.to_record().unwrap();
            assert_eq!(
                record.faces.len(),
                7,
                "expected 6 box faces + 1 whole cylinder face"
            );
            let cylinder_faces = record
                .faces
                .iter()
                .filter(|face| matches!(face.surface, Surface::Cylinder { .. }))
                .count();
            assert_eq!(
                cylinder_faces, 1,
                "hole wall must be one analytic cylinder face"
            );
            let circle_edges = record
                .edges
                .iter()
                .filter(|edge| matches!(edge.curve, Curve::Circle { .. }))
                .count();
            assert_eq!(
                circle_edges, 2,
                "expected one full top rim and one full bottom rim"
            );
            assert!(part.step().unwrap().contains("CYLINDRICAL_SURFACE"));
            assert!(!body.solid.mesh().unwrap().triangles.is_empty());

            // Verify filleting and chamfering the single circular rim work cleanly.
            let top_rim = record
                .edges
                .iter()
                .zip(body.edge_keys(&record))
                .find_map(|(edge, key)| {
                    let is_circle = matches!(edge.curve, Curve::Circle { .. });
                    let on_top = edge
                        .vertices
                        .iter()
                        .all(|&v| (record.vertices[v as usize].point[2] - 12.0).abs() < 1e-6);
                    (is_circle && on_top).then_some(key).flatten()
                })
                .expect("top circular rim edge");
            let filleted = body
                .fillet(
                    &FilletStep {
                        id: 2,
                        edges: vec![FilletEdge {
                            body: 1,
                            edge: top_rim.clone(),
                        }],
                        parameters: FilletParameters::Constant { radius: 1.0 },
                        tangent_chain: false,
                        corner_type: FilletCornerType::RollingBall,
                    },
                    &[&top_rim],
                )
                .unwrap()
                .unwrap();
            assert!(filleted.body.solid.volume().unwrap() < volume);
            let chamfered = body
                .chamfer(
                    &ChamferStep {
                        id: 2,
                        edges: vec![FilletEdge {
                            body: 1,
                            edge: top_rim.clone(),
                        }],
                        parameters: ChamferParameters::EqualDistance { distance: 1.0 },
                        tangent_chain: false,
                        corner_type: ChamferCornerType::Miter,
                    },
                    &[&top_rim],
                )
                .unwrap()
                .unwrap();
            assert!(chamfered.body.solid.volume().unwrap() < volume);
        }
    }

    fn circle_loop(cx: f64, cy: f64, r: f64, ccw: bool) -> Loop2 {
        use std::f64::consts::TAU;
        Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(cx, cy),
                radius: r,
                start: 0.0,
                sweep: if ccw { TAU } else { -TAU },
            }],
        }
    }

    fn loft_sketch_profile(offset: f64, profile: Region2) -> LoftProfile {
        LoftProfile::Sketch {
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset,
                z_up: false,
            })),
            profile,
        }
    }

    #[test]
    fn loft_two_rectangles_and_three_smooth_sections() {
        // Frustum from 20x20 at z=0 to 10x10 at z=15: V = h/3 * (A1 + A2 + sqrt(A1*A2)) = 5 * (400 + 100 + 200) = 3500
        let part = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(0.0, rectangle(-10.0, -10.0, 20.0, 20.0)),
                loft_sketch_profile(15.0, rectangle(-5.0, -5.0, 10.0, 10.0)),
            ],
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let body = part.body(1).unwrap();
        let vol = body.solid.volume().unwrap();
        assert!((vol - 3500.0).abs() < 1e-2, "frustum volume={vol}");
        assert!(body.solid.body.is_manifold_solid().unwrap());
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
        // Start and end caps should be named so subsequent sketches/lofts can attach to them.
        assert!(body.faces.iter().flatten().any(|f| f.key
            == FaceKey {
                feature: 1,
                role: "start".into(),
            }));
        assert!(body.faces.iter().flatten().any(|f| f.key
            == FaceKey {
                feature: 1,
                role: "end".into(),
            }));

        // 3-section smooth loft: square -> larger circle -> smaller square
        let circle = Region2 {
            outer: circle_loop(0.0, 0.0, 12.0, true),
            holes: vec![],
        };
        let smooth = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(0.0, rectangle(-8.0, -8.0, 16.0, 16.0)),
                loft_sketch_profile(10.0, circle),
                loft_sketch_profile(20.0, rectangle(-5.0, -5.0, 10.0, 10.0)),
            ],
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let smooth_body = smooth.body(1).unwrap();
        assert!(smooth_body.solid.body.is_manifold_solid().unwrap());
        assert!(smooth_body.solid.volume().unwrap() > 4000.0);
        assert!(!smooth_body.solid.mesh().unwrap().triangles.is_empty());
    }

    #[test]
    fn loft_hollow_when_all_profiles_have_matching_holes_and_solid_otherwise() {
        use std::f64::consts::PI;
        // Single circular hole in both profiles:
        // Outer frustum: 20x20 -> 16x16 over h=12: V_out = 4 * (400 + 256 + 320) = 3904
        // Inner cone frustum: r=4 -> r=2 over h=12: V_in = 4 * PI * (16 + 4 + 8) = 112 * PI
        let mut p0 = rectangle(-10.0, -10.0, 20.0, 20.0);
        p0.holes.push(circle_loop(0.0, 0.0, 4.0, false));
        let mut p1 = rectangle(-8.0, -8.0, 16.0, 16.0);
        p1.holes.push(circle_loop(0.0, 0.0, 2.0, false));

        let hollow = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(0.0, p0.clone()),
                loft_sketch_profile(12.0, p1.clone()),
            ],
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let hollow_vol = hollow.body(1).unwrap().solid.volume().unwrap();
        let expected_hollow = 3904.0 - 112.0 * PI;
        assert!(
            (hollow_vol - expected_hollow).abs() < 1.0,
            "hollow_vol={hollow_vol}, expected={expected_hollow}"
        );
        assert!(
            hollow
                .body(1)
                .unwrap()
                .solid
                .body
                .is_manifold_solid()
                .unwrap()
        );

        // Multiple holes (2 holes in each profile, even in reversed order in the second profile):
        let mut m0 = rectangle(-20.0, -10.0, 40.0, 20.0);
        m0.holes.push(circle_loop(-10.0, 0.0, 3.0, false));
        m0.holes.push(circle_loop(10.0, 0.0, 3.0, false));
        let mut m1 = rectangle(-20.0, -10.0, 40.0, 20.0);
        // Reversed order to verify centroid matching!
        m1.holes.push(circle_loop(10.0, 0.0, 3.0, false));
        m1.holes.push(circle_loop(-10.0, 0.0, 3.0, false));
        let multi = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![loft_sketch_profile(0.0, m0), loft_sketch_profile(10.0, m1)],
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let multi_vol = multi.body(1).unwrap().solid.volume().unwrap();
        let expected_multi = (40.0 * 20.0 - 2.0 * PI * 9.0) * 10.0;
        assert!(
            (multi_vol - expected_multi).abs() < 1.0,
            "multi_vol={multi_vol}, expected={expected_multi}"
        );

        // Only first profile has a hole -> falls back to solid outer loft:
        let solid_fallback = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(0.0, p0),
                loft_sketch_profile(12.0, rectangle(-8.0, -8.0, 16.0, 16.0)),
            ],
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let solid_vol = solid_fallback.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (solid_vol - 3904.0).abs() < 1e-2,
            "solid_vol={solid_vol}, expected=3904"
        );

        // 3-section smooth hollow loft (outer square -> circle -> square, inner circular hole in all 3)
        let mut s0 = rectangle(-10.0, -10.0, 20.0, 20.0);
        s0.holes.push(circle_loop(0.0, 0.0, 4.0, false));
        let mut s1 = Region2 {
            outer: circle_loop(0.0, 0.0, 14.0, true),
            holes: vec![circle_loop(0.0, 0.0, 6.0, false)],
        };
        let mut s2 = rectangle(-8.0, -8.0, 16.0, 16.0);
        s2.holes.push(circle_loop(0.0, 0.0, 3.0, false));
        let smooth_hollow = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(0.0, s0),
                loft_sketch_profile(10.0, s1.clone()),
                loft_sketch_profile(20.0, s2),
            ],
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let sh_body = smooth_hollow.body(1).unwrap();
        assert!(sh_body.solid.body.is_manifold_solid().unwrap());
        assert!(!sh_body.solid.mesh().unwrap().triangles.is_empty());
        // Compare against solid 3-section loft: hollow volume must be strictly smaller.
        s1.holes.clear();
        let smooth_solid = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(0.0, rectangle(-10.0, -10.0, 20.0, 20.0)),
                loft_sketch_profile(10.0, s1),
                loft_sketch_profile(20.0, rectangle(-8.0, -8.0, 16.0, 16.0)),
            ],
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        assert!(
            sh_body.solid.volume().unwrap()
                < smooth_solid.body(1).unwrap().solid.volume().unwrap() - 500.0
        );
    }

    #[test]
    fn loft_supports_join_cut_intersect_and_face_profiles() {
        // Base box 20x20x10 at [-10,10] x [-10,10] x [0,10] (volume = 4000)
        let base = new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0);

        // Join a loft from the top face of base (z=10) to a smaller square at z=25:
        // Top face is 20x20, top profile is 10x10, height 15 => +3500 => total 7500.
        let joined = Part::build(vec![
            new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0),
            Step::Loft(LoftStep {
                id: 2,
                profiles: vec![
                    LoftProfile::Face {
                        face: FaceKey {
                            feature: 1,
                            role: "end".into(),
                        },
                    },
                    loft_sketch_profile(25.0, rectangle(-5.0, -5.0, 10.0, 10.0)),
                ],
                operation: Operation::Join,
                target: Some(1),
            }),
        ])
        .unwrap();
        let join_vol = joined.body(1).unwrap().solid.volume().unwrap();
        assert!((join_vol - 7500.0).abs() < 1e-1, "join_vol={join_vol}");

        // Cut a tapered loft pocket through base (z=0..10): 8x8 at z=0 to 4x4 at z=10
        // Pocket volume = 10/3 * (64 + 16 + 32) = 1120/3 ≈ 373.333
        let cut = Part::build(vec![
            base,
            Step::Loft(LoftStep {
                id: 2,
                profiles: vec![
                    loft_sketch_profile(0.0, rectangle(-4.0, -4.0, 8.0, 8.0)),
                    loft_sketch_profile(10.0, rectangle(-2.0, -2.0, 4.0, 4.0)),
                ],
                operation: Operation::Cut,
                target: Some(1),
            }),
        ])
        .unwrap();
        let cut_vol = cut.body(1).unwrap().solid.volume().unwrap();
        let expected_cut = 4000.0 - 1120.0 / 3.0;
        assert!(
            (cut_vol - expected_cut).abs() < 1.0,
            "cut_vol={cut_vol}, expected={expected_cut}"
        );

        // Intersect with base: keeps only the lofted frustum inside the box (1120/3)
        let intersected = Part::build(vec![
            new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0),
            Step::Loft(LoftStep {
                id: 2,
                profiles: vec![
                    loft_sketch_profile(0.0, rectangle(-4.0, -4.0, 8.0, 8.0)),
                    loft_sketch_profile(10.0, rectangle(-2.0, -2.0, 4.0, 4.0)),
                ],
                operation: Operation::Intersect,
                target: Some(1),
            }),
        ])
        .unwrap();
        let intersect_vol = intersected.body(1).unwrap().solid.volume().unwrap();
        let expected_intersect = 1120.0 / 3.0;
        assert!(
            (intersect_vol - expected_intersect).abs() < 1.0,
            "intersect_vol={intersect_vol}, expected={expected_intersect}"
        );
    }

    #[test]
    fn loft_rejects_fewer_than_two_or_consecutive_coplanar_profiles() {
        let one = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![loft_sketch_profile(0.0, rectangle(0.0, 0.0, 10.0, 10.0))],
            operation: Operation::New,
            target: None,
        })]);
        assert!(one.is_err());

        let coplanar = Part::build(vec![Step::Loft(LoftStep {
            id: 1,
            profiles: vec![
                loft_sketch_profile(5.0, rectangle(0.0, 0.0, 10.0, 10.0)),
                loft_sketch_profile(5.0, rectangle(0.0, 0.0, 6.0, 6.0)),
            ],
            operation: Operation::New,
            target: None,
        })]);
        assert!(coplanar.is_err());
    }

    #[test]
    fn extrudes_intersect_with_target_body() {
        // Base box 20x20x10 at [0,20] x [0,20] x [0,10]
        // Intersecting extrusion 20x20x10 at [10,30] x [0,20] x [0,10] => overlap 10x20x10 = 2000
        let part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0),
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: None,
                plane: None,
                profile: Some(rectangle(10.0, 0.0, 20.0, 20.0)),
                profiles: vec![],
                faces: vec![],
                depth: 10.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Intersect,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            }),
        ])
        .unwrap();
        let vol = part.body(1).unwrap().solid.volume().unwrap();
        assert!((vol - 2000.0).abs() < 1e-3, "intersect volume={vol}");

        // Reverse intersect from top cap (z=10) downward by 4mm over [5,15] x [5,15] => 10x10x4 = 400
        let reversed = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0),
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(FaceKey {
                    feature: 1,
                    role: "end".into(),
                }),
                plane: None,
                profile: Some(rectangle(5.0, 5.0, 10.0, 10.0)),
                profiles: vec![],
                faces: vec![],
                depth: 4.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Intersect,
                target: Some(1),
                reverse: true,
                sides: vec![],
                circular_sides: vec![],
            }),
        ])
        .unwrap();
        let rev_vol = reversed.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (rev_vol - 400.0).abs() < 1e-3,
            "reversed intersect volume={rev_vol}"
        );
    }

    fn xz_plane() -> ProfilePlane {
        ProfilePlane::Datum(DatumPlane {
            axis: DatumAxis::Xz,
            offset: 0.0,
            z_up: false,
        })
    }

    #[test]
    fn pipe_builds_solid_and_hollow_sections_along_straight_and_circular_paths() {
        use std::f64::consts::{FRAC_PI_2, PI, TAU};

        for (segment, length) in [
            (
                Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(20.0, 0.0),
                },
                20.0,
            ),
            (
                Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 20.0,
                    start: 0.0,
                    sweep: FRAC_PI_2,
                },
                20.0 * FRAC_PI_2,
            ),
            (
                Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 20.0,
                    start: 0.0,
                    sweep: TAU,
                },
                20.0 * TAU,
            ),
        ] {
            for wall in [None, Some(1.0)] {
                let part = Part::build(vec![Step::Pipe(PipeStep {
                    id: 1,
                    diameter: 10.0,
                    wall,
                    operation: Operation::New,
                    target: None,
                    chain_selection: true,
                    path: vec![SweepPathItem::Sketch {
                        support: None,
                        plane: None,
                        segments: vec![segment.clone()],
                    }],
                })])
                .unwrap();
                let solid = &part.body(1).unwrap().solid;
                let expected = (if wall.is_some() { 9.0 } else { 25.0 }) * PI * length;
                let volume = solid.volume().unwrap();
                assert!((volume / expected - 1.0).abs() < 1e-4, "volume = {volume}");
                solid.mesh().unwrap();
            }
        }
    }

    #[test]
    fn primitive_box_is_centered_on_its_point_in_the_profile_frame() {
        let plane = Plane {
            origin: Vec3::new(1.0, 5.0, 2.0),
            x: Vec3::Z,
            y: Vec3::X,
        };
        let part = Part::build(vec![Step::Primitive(PrimitiveStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Frame(plane)),
            point: Vec3::ZERO,
            plane_point: Some(Vec3::new(4.0, 7.0, 2.0)),
            point_offset: 0.0,
            shape: primitive::PrimitiveShape::Box {
                length: 2.0,
                width: 3.0,
                height: 4.0,
            },
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let (min, max) = part.body(1).unwrap().solid.body.bounds().unwrap();
        assert_eq!(min, [6.5, 7.0, 5.0]);
        assert_eq!(max, [9.5, 11.0, 7.0]);
    }

    #[test]
    fn primitive_uses_its_reference_point_and_combines_with_the_target() {
        use crate::primitive::PrimitiveShape;

        let base = || {
            Step::Primitive(PrimitiveStep {
                id: 1,
                support: None,
                plane: Some(ProfilePlane::Frame(Plane::XY)),
                point: Vec3::new(10.0, 10.0, 0.0),
                plane_point: None,
                point_offset: 0.0,
                shape: PrimitiveShape::Box {
                    length: 20.0,
                    width: 20.0,
                    height: 10.0,
                },
                operation: Operation::New,
                target: None,
            })
        };
        let sphere = |operation, z, point_offset| {
            Step::Primitive(PrimitiveStep {
                id: 2,
                support: Some(FaceKey {
                    feature: 1,
                    role: "end".into(),
                }),
                plane: None,
                point: Vec3::new(10.0, 10.0, z),
                plane_point: None,
                point_offset,
                shape: PrimitiveShape::Sphere { radius: 5.0 },
                operation,
                target: (!matches!(operation, Operation::New)).then_some(1),
            })
        };
        let floating = Part::build(vec![base(), sphere(Operation::New, 21.0, 2.0)]).unwrap();
        let (min, max) = floating.body(2).unwrap().solid.body.bounds().unwrap();
        assert!((min[2] - 18.0).abs() < 1e-8);
        assert!((max[2] - 28.0).abs() < 1e-8);

        let half_sphere = 2.0 * std::f64::consts::PI * 125.0 / 3.0;
        for (operation, expected) in [
            (Operation::Join, 4000.0 + half_sphere),
            (Operation::Cut, 4000.0 - half_sphere),
            (Operation::Intersect, half_sphere),
        ] {
            let part = Part::build(vec![base(), sphere(operation, 12.0, -2.0)]).unwrap();
            let volume = part.body(1).unwrap().solid.volume().unwrap();
            assert!((volume - expected).abs() < 1e-3, "volume = {volume}");
        }
    }

    #[test]
    fn sweeps_parallel_and_perpendicular_along_line_arc_and_spline() {
        use std::f64::consts::FRAC_PI_2;
        // 1. Straight vertical path along Z (in XZ plane, sketch y = -z so (0, 0) -> (0, -20) is z=0..20)
        // Profile: 4x4 square at [-2, 2] x [-2, 2] on XY => volume = 16 * 20 = 320
        let straight = Part::build(vec![Step::Sweep(SweepStep {
            id: 1,
            support: None,
            plane: None,
            profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
            faces: vec![],
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: Some(xz_plane()),
                segments: vec![Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(0.0, -20.0),
                }],
            }],
            chain_selection: true,
            orientation: SweepOrientation::Parallel,
            twist: 0.0,
            end_scale: 1.0,
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let vol = straight.body(1).unwrap().solid.volume().unwrap();
        assert!((vol - 320.0).abs() < 1e-2, "straight sweep volume={vol}");

        // 2. Quarter-circle arc of radius 20 in XZ plane (center at (20, 0), start (0, 0) going toward +Z):
        // With Perpendicular orientation, volume = area * arc_length = 16 * (20 * PI / 2) = 160 * PI ≈ 502.655
        let arc_perp = Part::build(vec![Step::Sweep(SweepStep {
            id: 1,
            support: None,
            plane: None,
            profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
            faces: vec![],
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: Some(xz_plane()),
                segments: vec![Seg2::Arc {
                    center: Vec2::new(20.0, 0.0),
                    radius: 20.0,
                    start: std::f64::consts::PI,
                    sweep: -FRAC_PI_2,
                }],
            }],
            chain_selection: true,
            orientation: SweepOrientation::Perpendicular,
            twist: 0.0,
            end_scale: 1.0,
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let arc_vol = arc_perp.body(1).unwrap().solid.volume().unwrap();
        let expected_arc = 16.0 * 20.0 * FRAC_PI_2;
        assert!(
            (arc_vol - expected_arc).abs() < 1.0,
            "arc_perp volume={arc_vol}, expected={expected_arc}"
        );

        // 3. Spline S-curve path in XZ plane with Parallel orientation + twist + end scale
        let spline_sweep = Part::build(vec![Step::Sweep(SweepStep {
            id: 1,
            support: None,
            plane: None,
            profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
            faces: vec![],
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: Some(xz_plane()),
                segments: vec![Seg2::Cubic {
                    p0: Vec2::new(0.0, 0.0),
                    p1: Vec2::new(8.0, -8.0),
                    p2: Vec2::new(-8.0, -16.0),
                    p3: Vec2::new(0.0, -24.0),
                }],
            }],
            chain_selection: true,
            orientation: SweepOrientation::Parallel,
            twist: 90.0,
            end_scale: 0.5,
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let sp_body = spline_sweep.body(1).unwrap();
        assert!(sp_body.solid.body.is_manifold_solid().unwrap());
        assert!(sp_body.solid.volume().unwrap() > 100.0);
        assert!(!sp_body.solid.mesh().unwrap().triangles.is_empty());
    }

    #[test]
    fn sweeps_with_twist_end_scale_holes_and_boolean_operations() {
        use std::f64::consts::PI;
        // Twist 90 deg + End Scale 2.0 along Z=10 of 2x2 square (area 4):
        // Frustum volume = 4 * 10 * (1 + 2 + 4) / 3 = 280 / 3 ≈ 93.333
        let scaled = Part::build(vec![Step::Sweep(SweepStep {
            id: 1,
            support: None,
            plane: None,
            profiles: vec![rectangle(-1.0, -1.0, 2.0, 2.0)],
            faces: vec![],
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: Some(xz_plane()),
                segments: vec![Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(0.0, -10.0),
                }],
            }],
            chain_selection: true,
            orientation: SweepOrientation::Perpendicular,
            twist: 90.0,
            end_scale: 2.0,
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let scaled_vol = scaled.body(1).unwrap().solid.volume().unwrap();
        let expected_scaled = 4.0 * 10.0 * (1.0 + 2.0 + 4.0) / 3.0;
        assert!(
            (scaled_vol - expected_scaled).abs() < 0.5,
            "scaled_vol={scaled_vol}, expected={expected_scaled}"
        );

        // Profile with circular hole swept along Z=12:
        let mut hollow_profile = rectangle(-5.0, -5.0, 10.0, 10.0);
        hollow_profile.holes.push(circle_loop(0.0, 0.0, 2.0, false));
        let hollow = Part::build(vec![Step::Sweep(SweepStep {
            id: 1,
            support: None,
            plane: None,
            profiles: vec![hollow_profile],
            faces: vec![],
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: Some(xz_plane()),
                segments: vec![Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(0.0, -12.0),
                }],
            }],
            chain_selection: true,
            orientation: SweepOrientation::Parallel,
            twist: 0.0,
            end_scale: 1.0,
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let expected_hollow = (100.0 - PI * 4.0) * 12.0;
        let hollow_vol = hollow.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (hollow_vol - expected_hollow).abs() < 0.5,
            "hollow_vol={hollow_vol}, expected={expected_hollow}"
        );

        // Cut & Intersect & Join with base box 20x20x10 (vol 4000), sweeping 6x6 along Z=10 (vol 360)
        for (op, expected) in [
            (Operation::Cut, 4000.0 - 360.0),
            (Operation::Intersect, 360.0),
        ] {
            let part = Part::build(vec![
                new_solid(1, rectangle(-10.0, -10.0, 20.0, 20.0), 10.0),
                Step::Sweep(SweepStep {
                    id: 2,
                    support: None,
                    plane: None,
                    profiles: vec![rectangle(-3.0, -3.0, 6.0, 6.0)],
                    faces: vec![],
                    path: vec![SweepPathItem::Sketch {
                        support: None,
                        plane: Some(xz_plane()),
                        segments: vec![Seg2::Line {
                            a: Vec2::new(0.0, 0.0),
                            b: Vec2::new(0.0, -10.0),
                        }],
                    }],
                    chain_selection: true,
                    orientation: SweepOrientation::Parallel,
                    twist: 0.0,
                    end_scale: 1.0,
                    operation: op,
                    target: Some(1),
                }),
            ])
            .unwrap();
            let v = part.body(1).unwrap().solid.volume().unwrap();
            assert!(
                (v - expected).abs() < 0.5,
                "op={op:?} vol={v}, expected={expected}"
            );
        }
    }

    fn swept(profile: Loop2, at: Plane, path: Vec<Seg2>, twist: f64, end_scale: f64) -> Body {
        let custom = |plane: Plane| Some(ProfilePlane::Frame(plane));
        let mut part = Part::build(vec![Step::Sweep(SweepStep {
            id: 1,
            support: None,
            plane: custom(at),
            profiles: vec![Region2 {
                outer: profile,
                holes: vec![],
            }],
            faces: vec![],
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: custom(Plane {
                    origin: Vec3::ZERO,
                    x: Vec3::Y,
                    y: Vec3::Z,
                }),
                segments: path,
            }],
            chain_selection: true,
            orientation: SweepOrientation::Perpendicular,
            twist,
            end_scale,
            operation: Operation::New,
            target: None,
        })])
        .unwrap();
        let body = part.bodies.remove(0);
        assert!(body.solid.body.is_manifold_solid().unwrap());
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
        body.solid.body
    }

    fn path_line(a: [f64; 2], b: [f64; 2]) -> Seg2 {
        Seg2::Line {
            a: a.into(),
            b: b.into(),
        }
    }

    fn assert_volume(body: &Body, expected: f64) {
        let volume = body.volume(1e-8).unwrap();
        assert!(
            (volume / expected - 1.0).abs() < 1e-6,
            "volume={volume}, expected={expected}"
        );
    }

    #[test]
    fn perpendicular_sweep_fills_a_bend_tighter_than_the_profile() {
        // A fit spline whose radius falls to 12 under a profile reaching 15 to each side.
        let cubic = |p: [[f64; 2]; 4]| Seg2::Cubic {
            p0: p[0].into(),
            p1: p[1].into(),
            p2: p[2].into(),
            p3: p[3].into(),
        };
        let path = vec![
            cubic([[0.0, 10.0], [0.0, 23.0], [7.84, 31.81], [15.6, 38.58]]),
            cubic([[15.6, 38.58], [23.36, 45.35], [40.2, 42.86], [47.89, 49.57]]),
            cubic([[47.89, 49.57], [55.58, 56.28], [55.1, 65.43], [55.1, 74.04]]),
        ];
        let plane = Plane {
            origin: Vec3::new(0.0, 0.0, 10.0),
            ..Plane::XY
        };
        let outline: Vec<[f64; 2]> = path
            .iter()
            .flat_map(|seg| {
                let curve = SweepCurve::from_seg2(
                    seg,
                    &Plane {
                        origin: Vec3::ZERO,
                        x: Vec3::Y,
                        y: Vec3::Z,
                    },
                )
                .unwrap();
                (0..=400).map(move |i| {
                    let (p, _) = eval_sweep_curve(&curve, f64::from(i) / 400.0);
                    [p.y, p.z]
                })
            })
            .collect();
        let body = swept(
            rectangle(-10.0, -15.0, 20.0, 30.0).outer,
            plane,
            path,
            0.0,
            1.0,
        );

        // Between the end planes the solid is every point within the profile's reach of the path.
        let mut points = Vec::new();
        let mut expected = Vec::new();
        for i in 0..40 {
            for j in 0..32 {
                let [y, z] = [-18.0 + 2.3 * f64::from(i), 10.5 + 2.0 * f64::from(j)];
                let distance = outline
                    .iter()
                    .map(|p| (p[0] - y).hypot(p[1] - z))
                    .fold(f64::INFINITY, f64::min);
                if (distance - 15.0).abs() > 0.05 {
                    points.push([1.0, y, z]);
                    expected.push(distance < 15.0);
                }
            }
        }
        let classes = body.classify_points(&points).unwrap();
        for ((point, class), inside) in points.iter().zip(classes).zip(expected) {
            let class = class.unwrap();
            assert_eq!(class == PointClass::Inside, inside, "{point:?} {class:?}");
        }
    }

    #[test]
    fn perpendicular_sweep_mitres_path_corners() {
        let square = || rectangle(-10.0, -15.0, 20.0, 30.0).outer;
        let round = || circle_loop(0.0, 0.0, 3.0, true);
        let round_area = std::f64::consts::PI * 9.0;
        let zigzag = || {
            vec![
                path_line([0.0, 0.0], [0.0, 60.0]),
                path_line([0.0, 60.0], [60.0, 60.0]),
                path_line([60.0, 60.0], [60.0, 120.0]),
            ]
        };
        let body = swept(square(), Plane::XY, zigzag(), 0.0, 1.0);
        assert_volume(&body, 600.0 * 180.0);
        assert_eq!(body.counts().unwrap()[0], 10);
        assert_volume(
            &swept(round(), Plane::XY, zigzag(), 0.0, 1.0),
            round_area * 180.0,
        );

        let grown = swept(square(), Plane::XY, zigzag(), 0.0, 0.5);
        assert!(grown.volume(1e-8).unwrap() < 600.0 * 180.0 * 0.7);
        swept(square(), Plane::XY, zigzag(), 45.0, 1.0);

        let pipe = Part::build(vec![Step::Pipe(PipeStep {
            id: 1,
            diameter: 10.0,
            wall: Some(1.0),
            operation: Operation::New,
            target: None,
            chain_selection: true,
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: None,
                segments: zigzag(),
            }],
        })])
        .unwrap();
        let hollow = std::f64::consts::PI * (25.0 - 16.0);
        assert_volume(&pipe.body(1).unwrap().solid.body, hollow * 180.0);
    }

    #[test]
    fn perpendicular_sweep_refuses_a_twist_round_a_bend_tighter_than_the_profile() {
        let refused = check_bends(
            &rectangle(-10.0, -15.0, 20.0, 30.0).outer,
            Plane::XY,
            &[SweepCurve::Arc {
                center: [0.0, 10.0, 0.0],
                axis: [-1.0, 0.0, 0.0],
                reference: [0.0, -1.0, 0.0],
                radius: 10.0,
                start: 0.0,
                end: 1.0,
            }],
            Laws {
                twist: 0.5,
                end_scale: 1.0,
            },
        );
        assert!(refused.unwrap_err().contains("folds over itself"));
    }

    #[test]
    fn perpendicular_sweep_starts_a_closed_path_at_the_profile() {
        // The first curve drawn is the side opposite the profile.
        let path = vec![
            path_line([100.0, -50.0], [100.0, 50.0]),
            path_line([100.0, 50.0], [0.0, 50.0]),
            path_line([0.0, 50.0], [0.0, -50.0]),
            path_line([0.0, -50.0], [100.0, -50.0]),
        ];
        let frame = swept(
            rectangle(-10.0, -3.0, 20.0, 6.0).outer,
            Plane::XY,
            path,
            0.0,
            1.0,
        );
        assert_volume(&frame, 120.0 * 400.0);
        let (min, max) = frame.bounds().unwrap();
        assert!((min[1] + 3.0).abs() < 1e-6 && (max[1] - 103.0).abs() < 1e-6);
        assert!((min[2] + 53.0).abs() < 1e-6 && (max[2] - 53.0).abs() < 1e-6);
    }

    #[test]
    fn perpendicular_sweep_takes_joints_a_solver_left_off_tangent() {
        use std::f64::consts::{FRAC_PI_2, PI};
        let path = vec![
            path_line([0.0, 0.0], [0.0, 20.0]),
            Seg2::Arc {
                center: Vec2::new(30.0 + 1e-7, 20.0),
                radius: 30.0,
                start: PI + 1e-7,
                sweep: -FRAC_PI_2 - 1e-7,
            },
            path_line([30.0, 50.0], [60.0, 50.0]),
        ];
        let body = swept(
            rectangle(-10.0, -15.0, 20.0, 30.0).outer,
            Plane::XY,
            path,
            0.0,
            1.0,
        );
        assert_volume(&body, 600.0 * (50.0 + 15.0 * PI));
        // Two caps, two whole flat sides and one wall for each curve of the path on the others.
        assert_eq!(body.counts().unwrap()[0], 10);
    }

    #[test]
    fn sweeps_along_body_edge_path() {
        // Base box 20x20x10 at [0,20] x [0,20] x [0,10].
        // Pick vertical edge at (0, 0, 0) -> (0, 0, 10) and sweep a 4x4 square at [-2,2]x[-2,2] on XY -> Join or New.
        let base_part =
            Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0)]).unwrap();
        let body = base_part.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let edge_key = record
            .edges
            .iter()
            .zip(body.edge_keys(&record))
            .find_map(|(edge, key)| {
                let pts = straight_edge_points(&record, edge)?;
                let vertical = (pts[0].x.abs() < 1e-6 && pts[0].y.abs() < 1e-6)
                    && (pts[1].x.abs() < 1e-6 && pts[1].y.abs() < 1e-6);
                vertical.then_some(key).flatten()
            })
            .expect("vertical corner edge at origin");

        let swept = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 20.0, 20.0), 10.0),
            Step::Sweep(SweepStep {
                id: 2,
                support: None,
                plane: None,
                profiles: vec![rectangle(-2.0, -2.0, 4.0, 4.0)],
                faces: vec![],
                path: vec![SweepPathItem::Edge {
                    body: 1,
                    edge: edge_key,
                }],
                chain_selection: true,
                orientation: SweepOrientation::Parallel,
                twist: 0.0,
                end_scale: 1.0,
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        let v = swept.body(2).unwrap().solid.volume().unwrap();
        assert!((v - 160.0).abs() < 1e-2, "body edge sweep vol={v}");
    }

    #[test]
    fn extrudes_a_chamfer_face() {
        let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
        let body = base.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        // Verify outward normal orientation on opposite edges (top-front and bottom-back).
        for (target_y, target_z, expected_out) in [
            (0.0, 12.0, unit(Vec3::new(0.0, -1.0, 1.0)).unwrap()),
            (20.0, 0.0, unit(Vec3::new(0.0, 1.0, -1.0)).unwrap()),
        ] {
            let edge_key = body
                .edge_keys(&record)
                .into_iter()
                .enumerate()
                .find_map(|(i, key)| {
                    let matches = record.edges[i].vertices.iter().all(|&j| {
                        let [_, y, z] = record.vertices[j as usize].point;
                        (y - target_y).abs() < 1e-6 && (z - target_z).abs() < 1e-6
                    });
                    if matches { key } else { None }
                })
                .expect("box edge");

            let make_chamfer = || {
                Step::Chamfer(ChamferStep {
                    id: 2,
                    edges: vec![FilletEdge {
                        body: 1,
                        edge: edge_key.clone(),
                    }],
                    parameters: ChamferParameters::EqualDistance { distance: 2.0 },
                    tangent_chain: false,
                    corner_type: ChamferCornerType::Miter,
                })
            };
            let chamfered = Part::build(vec![
                new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
                make_chamfer(),
            ])
            .unwrap();
            let cbody = chamfered.body(1).unwrap();
            let bevel_axis = cbody
                .face_axes
                .iter()
                .flatten()
                .find(|axis| axis.key.feature == 2 && axis.planar)
                .expect("chamfer bevel planar face axis");
            assert!(
                dot(bevel_axis.direction, expected_out) > 0.999,
                "chamfer face normal at ({target_y}, {target_z}) should point outward {:?}, got {:?}",
                expected_out,
                bevel_axis.direction
            );
            let proj = chamfered.face_projection(&bevel_axis.key).unwrap();
            assert!(
                proj.region.is_some(),
                "chamfer face should produce a projected region"
            );

            let chamfered_vol = cbody.solid.volume().unwrap();
            let extruded = Part::build(vec![
                new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
                make_chamfer(),
                Step::Extrusion(ExtrusionStep {
                    id: 3,
                    support: None,
                    plane: None,
                    profile: None,
                    depth: 5.0,
                    profiles: vec![],
                    faces: vec![bevel_axis.key.clone()],
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::Join,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                    circular_sides: vec![],
                }),
            ])
            .unwrap();
            let vol = extruded.body(1).unwrap().solid.volume().unwrap();
            let expected = chamfered_vol + 300.0 * std::f64::consts::SQRT_2;
            assert!(
                (vol - expected).abs() < 1e-2,
                "at ({target_y}, {target_z}): vol={vol}, expected={expected}"
            );
        }
    }

    #[test]
    fn drafts_about_the_last_faces_neutral_hinge_and_updates_its_reference() {
        let blank = || new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0);
        let mut part = Part::build(vec![blank()]).unwrap();
        let target = part.body(1).unwrap();
        let keys = target.face_keys();
        let wall = |axis: Vec3| {
            target
                .face_axes
                .iter()
                .enumerate()
                .find_map(|(i, item)| {
                    let item = item.as_ref()?;
                    (item.planar && dot(item.direction, axis) > 0.99)
                        .then(|| keys[i].clone())
                        .flatten()
                })
                .unwrap()
        };
        let right = wall(Vec3::X);
        let back = wall(Vec3::Y);
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let mut step = DraftStep {
            id: 2,
            target: 1,
            faces: vec![back, right.clone()],
            neutral_plane: DraftNeutralPlane::Face {
                body: 1,
                face: top.clone(),
            },
            angle: 0.0,
            tangent_chain: true,
        };
        let input = part.draft_input(&step).unwrap();
        assert_eq!(input.indices.len(), 2);
        assert!((input.frame.origin[0] - 20.0).abs() < 1e-6);
        assert!((input.frame.origin[2] - 10.0).abs() < 1e-6);
        assert!(input.frame.radial[0].abs() < 1e-6 && input.frame.radial[2] > 0.999);
        assert!(input.frame.axis[1] > 0.999);

        step.faces.remove(0);
        for angle in [10.0_f64, -10.0] {
            step.angle = angle;
            let input = part.draft_input(&step).unwrap();
            let (body, _) = Part::draft_body(input, &step).unwrap();
            let expected = 2000.0 + 500.0 * angle.to_radians().tan();
            assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
        }
        step.angle = -10.0;
        part.apply_step(Step::Draft(step)).unwrap();
        let projection = part.face_projection(&right).unwrap();
        let normal = cross(projection.frame.x, projection.frame.y);
        assert!((normal.z + 10.0_f64.to_radians().sin()).abs() < 1e-6);

        let second = DraftStep {
            id: 3,
            target: 1,
            faces: vec![right.clone()],
            neutral_plane: DraftNeutralPlane::Face { body: 1, face: top },
            angle: -7.0,
            tangent_chain: true,
        };
        let input = part.draft_input(&second).unwrap();
        let original_hinge = [20.0, 5.0, 10.0];
        for (actual, expected) in input.frame.origin.into_iter().zip(original_hinge) {
            assert!((actual - expected).abs() < 1e-6);
        }
        assert!((dot(Vec3::from(input.frame.radial), normal)).abs() < 1e-6);
        assert!(input.frame.axis[1] > 0.999);
        part.apply_step(Step::Draft(second)).unwrap();
        let angle = -17.0_f64.to_radians();
        let expected = 2000.0 + 500.0 * angle.tan();
        assert!((part.body(1).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
        let projection = part.face_projection(&right).unwrap();
        assert!((cross(projection.frame.x, projection.frame.y).z - angle.sin()).abs() < 1e-6);
    }

    #[test]
    fn drafts_a_cylindrical_wall_about_its_circle_on_the_datum() {
        let part = Part::build(vec![new_solid(
            1,
            Region2 {
                outer: Loop2::circle(Vec2::ZERO, 10.0),
                holes: vec![],
            },
            12.0,
        )])
        .unwrap();
        let target = part.body(1).unwrap();
        let index = target
            .face_axes
            .iter()
            .position(|axis| axis.as_ref().is_some_and(|axis| !axis.planar))
            .unwrap();
        let step = DraftStep {
            id: 2,
            target: 1,
            faces: vec![target.face_keys()[index].clone().unwrap()],
            neutral_plane: DraftNeutralPlane::Datum {
                axis: DatumAxis::Xy,
            },
            angle: -8.0,
            tangent_chain: false,
        };
        let input = part.draft_input(&step).unwrap();
        let [x, y, z] = input.frame.origin;
        assert!((x.hypot(y) - 10.0).abs() < 1e-6 && z.abs() < 1e-6);
        let (body, _) = Part::draft_body(input, &step).unwrap();
        let r = 10.0 + 12.0 * step.angle.to_radians().tan();
        let expected = std::f64::consts::PI * 4.0 * (100.0 + 10.0 * r + r * r);
        assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
    }

    #[test]
    fn draft_tangent_chain_rotates_smooth_planar_and_cylindrical_walls_together() {
        use std::f64::consts::{FRAC_PI_2, PI};
        let outer = Loop2 {
            segs: vec![
                Seg2::Line {
                    a: Vec2::new(0.0, 0.0),
                    b: Vec2::new(20.0, 0.0),
                },
                Seg2::Arc {
                    center: Vec2::new(20.0, 5.0),
                    radius: 5.0,
                    start: -FRAC_PI_2,
                    sweep: PI,
                },
                Seg2::Line {
                    a: Vec2::new(20.0, 10.0),
                    b: Vec2::new(0.0, 10.0),
                },
                Seg2::Arc {
                    center: Vec2::new(0.0, 5.0),
                    radius: 5.0,
                    start: FRAC_PI_2,
                    sweep: PI,
                },
            ],
        };
        let part = Part::build(vec![new_solid(
            1,
            Region2 {
                outer,
                holes: vec![],
            },
            10.0,
        )])
        .unwrap();
        let target = part.body(1).unwrap();
        let wall = target
            .face_axes
            .iter()
            .position(|axis| {
                axis.as_ref()
                    .is_some_and(|axis| axis.planar && axis.direction.y < -0.99)
            })
            .unwrap();
        let mut step = DraftStep {
            id: 2,
            target: 1,
            faces: vec![target.face_keys()[wall].clone().unwrap()],
            neutral_plane: DraftNeutralPlane::Datum {
                axis: DatumAxis::Xy,
            },
            angle: -5.0,
            tangent_chain: false,
        };
        assert_eq!(part.draft_input(&step).unwrap().indices, [wall]);
        step.tangent_chain = true;
        let input = part.draft_input(&step).unwrap();
        assert_eq!(input.indices.len(), 4);
        let (result, _) = Part::draft_body(input, &step).unwrap();
        let r = 5.0 + 10.0 * step.angle.to_radians().tan();
        let expected = 200.0 * (5.0 + r) + 10.0 * PI / 3.0 * (25.0 + 5.0 * r + r * r);
        assert!((result.solid.volume().unwrap() - expected).abs() < 1e-3);
    }

    #[test]
    fn pulls_planar_faces_outward_inward_and_updates_support_plane() {
        let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0)]).unwrap();
        let top_key = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let frame = base
            .pull_frame(&[FacePick {
                body: 1,
                face: top_key.clone(),
            }])
            .unwrap()
            .expect("pull frame on top face");
        assert!((frame.origin[0] - 10.0).abs() < 1e-3);
        assert!((frame.origin[1] - 5.0).abs() < 1e-3);
        assert!((frame.origin[2] - 10.0).abs() < 1e-3);
        assert!((frame.normal[2] - 1.0).abs() < 1e-6);

        let preview = base
            .pull(&PullStep {
                id: 2,
                faces: vec![FacePick {
                    body: 1,
                    face: top_key.clone(),
                }],
                distance: 5.0,
            })
            .unwrap()
            .expect("pull preview");
        assert_eq!(preview.len(), 1);
        assert_eq!(preview[0].moved_faces.len(), 1);
        assert!(preview[0].face_map.iter().all(|entry| entry.is_some()));

        let pulled_out = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0),
            Step::Pull(PullStep {
                id: 2,
                faces: vec![FacePick {
                    body: 1,
                    face: top_key.clone(),
                }],
                distance: 5.0,
            }),
        ])
        .unwrap();
        let vol_out = pulled_out.body(1).unwrap().solid.volume().unwrap();
        assert!((vol_out - 3000.0).abs() < 1e-2, "vol_out={vol_out}");
        let proj = pulled_out.face_projection(&top_key).unwrap();
        assert!(
            (proj.frame.origin.z - 15.0).abs() < 1e-5,
            "moved face projection origin.z={}",
            proj.frame.origin.z
        );

        let pulled_in = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0),
            Step::Pull(PullStep {
                id: 2,
                faces: vec![FacePick {
                    body: 1,
                    face: top_key,
                }],
                distance: -4.0,
            }),
        ])
        .unwrap();
        let vol_in = pulled_in.body(1).unwrap().solid.volume().unwrap();
        assert!((vol_in - 1200.0).abs() < 1e-2, "vol_in={vol_in}");
    }

    #[test]
    fn pulls_cylindrical_wall_and_computes_surface_frame() {
        let circle = Region2 {
            outer: Loop2 {
                segs: vec![Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 10.0,
                    start: 0.0,
                    sweep: std::f64::consts::TAU,
                }],
            },
            holes: vec![],
        };
        let base = Part::build(vec![new_solid(1, circle.clone(), 20.0)]).unwrap();
        let body = base.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let keys = body.face_keys();
        let cyl_idx = record
            .faces
            .iter()
            .position(|f| matches!(f.surface, Surface::Cylinder { .. }))
            .expect("cylinder wall face");
        let cyl_key = keys[cyl_idx].clone().expect("cylinder face key");

        let frame = base
            .pull_frame(&[FacePick {
                body: 1,
                face: cyl_key.clone(),
            }])
            .unwrap()
            .expect("pull frame on cylinder wall");
        let radial = frame.origin[0].hypot(frame.origin[1]);
        assert!(
            (radial - 10.0).abs() < 1e-3,
            "origin on cylinder r={radial}"
        );
        assert!(
            (frame.origin[2] - 10.0).abs() < 1e-2,
            "origin at mid-height z={}",
            frame.origin[2]
        );
        let radial_dot =
            (frame.origin[0] * frame.normal[0] + frame.origin[1] * frame.normal[1]) / radial;
        assert!(
            radial_dot > 0.999 && frame.normal[2].abs() < 1e-5,
            "normal should point radially outward: {:?}",
            frame.normal
        );

        let pulled = Part::build(vec![
            new_solid(1, circle, 20.0),
            Step::Pull(PullStep {
                id: 2,
                faces: vec![FacePick {
                    body: 1,
                    face: cyl_key,
                }],
                distance: 3.0,
            }),
        ])
        .unwrap();
        let vol = pulled.body(1).unwrap().solid.volume().unwrap();
        let expected = std::f64::consts::PI * 13.0 * 13.0 * 20.0;
        assert!(
            (vol - expected).abs() < 1.0,
            "vol={vol}, expected={expected}"
        );
    }

    #[test]
    fn pulls_fillet_face_and_curved_spline_face() {
        // 1. Fillet face on a box
        let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 15.0)]).unwrap();
        let body = base.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let top_front_edge = body
            .edge_keys(&record)
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let matches = record.edges[i].vertices.iter().all(|&j| {
                    let [_, y, z] = record.vertices[j as usize].point;
                    y.abs() < 1e-6 && (z - 15.0).abs() < 1e-6
                });
                matches.then_some(key).flatten()
            })
            .expect("top-front edge");
        let filleted = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 15.0),
            Step::Fillet(FilletStep {
                id: 2,
                edges: vec![FilletEdge {
                    body: 1,
                    edge: top_front_edge.clone(),
                }],
                parameters: FilletParameters::Constant { radius: 4.0 },
                tangent_chain: false,
                corner_type: FilletCornerType::RollingBall,
            }),
        ])
        .unwrap();
        let fbody = filleted.body(1).unwrap();
        let (frecord, _) = fbody.solid.body.to_record().unwrap();
        let fkeys = fbody.face_keys();
        let fillet_idx = frecord
            .faces
            .iter()
            .position(|f| {
                !matches!(
                    f.surface,
                    Surface::Plane { .. } | Surface::PlaneThrough { .. }
                )
            })
            .expect("fillet face");
        let fillet_key = fkeys[fillet_idx].clone().expect("fillet face key");
        let fframe = filleted
            .pull_frame(&[FacePick {
                body: 1,
                face: fillet_key.clone(),
            }])
            .unwrap()
            .expect("fillet pull frame");
        assert!(
            fframe.normal[1] < -0.5 && fframe.normal[2] > 0.5,
            "fillet normal should point outward along (-Y, +Z), got {:?}",
            fframe.normal
        );
        let pulled_fillet = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 15.0),
            Step::Fillet(FilletStep {
                id: 2,
                edges: vec![FilletEdge {
                    body: 1,
                    edge: top_front_edge,
                }],
                parameters: FilletParameters::Constant { radius: 4.0 },
                tangent_chain: false,
                corner_type: FilletCornerType::RollingBall,
            }),
            Step::Pull(PullStep {
                id: 3,
                faces: vec![FacePick {
                    body: 1,
                    face: fillet_key,
                }],
                distance: -1.0,
            }),
        ])
        .unwrap();
        let vol_before = fbody.solid.volume().unwrap();
        let vol_after = pulled_fillet.body(1).unwrap().solid.volume().unwrap();
        assert!(
            vol_after < vol_before,
            "pulling fillet inward should shrink volume: before={vol_before}, after={vol_after}"
        );

        // 2. Curved spline-extruded face
        let curved = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(0.0, 0.0),
                        b: Vec2::new(20.0, 0.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(20.0, 0.0),
                        b: Vec2::new(20.0, 12.0),
                    },
                    Seg2::Cubic {
                        p0: Vec2::new(20.0, 12.0),
                        p1: Vec2::new(14.0, 18.0),
                        p2: Vec2::new(6.0, 18.0),
                        p3: Vec2::new(0.0, 12.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(0.0, 12.0),
                        b: Vec2::new(0.0, 0.0),
                    },
                ],
            },
            holes: vec![],
        };
        let sbase = Part::build(vec![new_solid(1, curved.clone(), 10.0)]).unwrap();
        let sbody = sbase.body(1).unwrap();
        let (srecord, _) = sbody.solid.body.to_record().unwrap();
        let skeys = sbody.face_keys();
        let spline_idx = srecord
            .faces
            .iter()
            .position(|f| {
                matches!(
                    f.surface,
                    Surface::Spline { .. } | Surface::RationalSpline { .. }
                )
            })
            .expect("spline curved face");
        let spline_key = skeys[spline_idx].clone().expect("spline face key");
        let sframe = sbase
            .pull_frame(&[FacePick {
                body: 1,
                face: spline_key.clone(),
            }])
            .unwrap()
            .expect("spline pull frame");
        assert!(
            sframe.normal[1] > 0.9 && (sframe.origin[2] - 5.0).abs() < 1e-2,
            "spline normal should point +Y at mid-height: origin={:?}, normal={:?}",
            sframe.origin,
            sframe.normal
        );

        // 3. Conical curved face (tapered cylinder)
        let cone_step = Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![Seg2::Arc {
                        center: Vec2::new(0.0, 0.0),
                        radius: 10.0,
                        start: 0.0,
                        sweep: std::f64::consts::TAU,
                    }],
                },
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 15.0,
            taper_angle: -10.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        });
        let cbase = Part::build(vec![cone_step]).unwrap();
        let cbody = cbase.body(1).unwrap();
        let (crecord, _) = cbody.solid.body.to_record().unwrap();
        let ckeys = cbody.face_keys();
        let cone_idx = crecord
            .faces
            .iter()
            .position(|f| {
                !matches!(
                    f.surface,
                    Surface::Plane { .. } | Surface::PlaneThrough { .. }
                )
            })
            .expect("conical face");
        let cone_key = ckeys[cone_idx].clone().expect("cone face key");
        let cframe = cbase
            .pull_frame(&[FacePick {
                body: 1,
                face: cone_key.clone(),
            }])
            .unwrap()
            .expect("cone pull frame");
        assert!(
            cframe.normal[2] > 0.1,
            "tapered cone outward normal should tilt upward (+Z), got {:?}",
            cframe.normal
        );
        let cpulled = Part::build(vec![
            Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2 {
                        segs: vec![Seg2::Arc {
                            center: Vec2::new(0.0, 0.0),
                            radius: 10.0,
                            start: 0.0,
                            sweep: std::f64::consts::TAU,
                        }],
                    },
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 15.0,
                taper_angle: -10.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            }),
            Step::Pull(PullStep {
                id: 2,
                faces: vec![FacePick {
                    body: 1,
                    face: cone_key,
                }],
                distance: 2.0,
            }),
        ])
        .unwrap();
        assert!(
            cpulled.body(1).unwrap().solid.volume().unwrap() > cbody.solid.volume().unwrap(),
            "pulling conical face outward should increase volume"
        );
    }

    #[test]
    fn move_copy_body_translate_rotate_and_copy() {
        let base_extrude = || {
            Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2 {
                        segs: vec![
                            Seg2::Line {
                                a: Vec2::new(0.0, 0.0),
                                b: Vec2::new(10.0, 0.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 0.0),
                                b: Vec2::new(10.0, 20.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 20.0),
                                b: Vec2::new(0.0, 20.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(0.0, 20.0),
                                b: Vec2::new(0.0, 0.0),
                            },
                        ],
                    },
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 10.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })
        };

        // Move body: rotate 90° around Z at pivot (0, 0, 0), then translate (100, 0, 5)
        let moved = Part::build(vec![
            base_extrude(),
            Step::Move(MoveStep {
                id: 2,
                object: MoveObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                pivot: [0.0, 0.0, 0.0],
                translation: [100.0, 0.0, 5.0],
                rotation: [0.0, 0.0, 90.0],
                create_copy: false,
                matrix: None,
            }),
        ])
        .unwrap();
        assert_eq!(moved.bodies.len(), 1);
        let body = moved.body(1).unwrap();
        let (min, max) = body.solid.body.bounds().unwrap();
        // Original [0..10, 0..20, 0..10] rotated +90° Z -> [-20..0, 0..10, 0..10], + (100,0,5) -> [80..100, 0..10, 5..15]
        assert!((min[0] - 80.0).abs() < 1e-6 && (max[0] - 100.0).abs() < 1e-6);
        assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 10.0).abs() < 1e-6);
        assert!((min[2] - 5.0).abs() < 1e-6 && (max[2] - 15.0).abs() < 1e-6);
        assert!((body.solid.volume().unwrap() - 2000.0).abs() < 1e-3);

        // Copy body: creates body 2 with distinct face keys usable for face_projection
        let copied = Part::build(vec![
            base_extrude(),
            Step::Move(MoveStep {
                id: 2,
                object: MoveObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                pivot: [5.0, 10.0, 5.0],
                translation: [30.0, 0.0, 0.0],
                rotation: [0.0, 0.0, 0.0],
                create_copy: true,
                matrix: None,
            }),
        ])
        .unwrap();
        assert_eq!(copied.bodies.len(), 2);
        let orig = copied.body(1).unwrap();
        let dup = copied.body(2).unwrap();
        let (dmin, dmax) = dup.solid.body.bounds().unwrap();
        assert!((dmin[0] - 30.0).abs() < 1e-6 && (dmax[0] - 40.0).abs() < 1e-6);
        let dup_face_key = dup
            .faces
            .iter()
            .flatten()
            .next()
            .expect("copied body has named planar face")
            .key
            .clone();
        assert_eq!(dup_face_key.feature, 2);
        assert!(copied.face_projection(&dup_face_key).is_ok());
        let orig_face_key = orig.faces.iter().flatten().next().unwrap().key.clone();
        assert!(copied.face_projection(&orig_face_key).is_ok());
    }

    #[test]
    fn move_body_by_rigid_matrix_keeps_names_and_allows_no_motion() {
        let base_extrude = || {
            Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2 {
                        segs: vec![
                            Seg2::Line {
                                a: Vec2::new(0.0, 0.0),
                                b: Vec2::new(10.0, 0.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 0.0),
                                b: Vec2::new(10.0, 20.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 20.0),
                                b: Vec2::new(0.0, 20.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(0.0, 20.0),
                                b: Vec2::new(0.0, 0.0),
                            },
                        ],
                    },
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 10.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })
        };
        let step = |object: MoveObject, matrix: [f64; 16], create_copy: bool| {
            Step::Move(MoveStep {
                id: 2,
                object,
                bodies: if object == MoveObject::Bodies {
                    vec![1]
                } else {
                    vec![]
                },
                faces: vec![],
                pivot: [0.0; 3],
                translation: [0.0; 3],
                rotation: [0.0; 3],
                create_copy,
                matrix: Some(matrix),
            })
        };
        let build = |object: MoveObject, matrix: [f64; 16], create_copy: bool| {
            Part::build(vec![base_extrude(), step(object, matrix, create_copy)])
        };
        let identity = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        // Three.js Matrix4.elements of a turn of 90° about Z, then a move by (100, 0, 5): the same
        // motion as the Move tool's pivot, translation and rotation in the test above.
        let turn = [
            0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 100.0, 0.0, 5.0, 1.0,
        ];

        let moved = build(MoveObject::Bodies, turn, false).unwrap();
        let body = moved.body(1).unwrap();
        let (min, max) = body.solid.body.bounds().unwrap();
        assert!((min[0] - 80.0).abs() < 1e-6 && (max[0] - 100.0).abs() < 1e-6);
        assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 10.0).abs() < 1e-6);
        assert!((min[2] - 5.0).abs() < 1e-6 && (max[2] - 15.0).abs() < 1e-6);
        assert!(
            body.faces
                .iter()
                .flatten()
                .all(|face| face.key.feature == 1),
            "a moved body keeps its face names"
        );

        // Already aligned: the body stays where it is, with its names.
        let still = build(MoveObject::Bodies, identity, false).unwrap();
        let (min, max) = still.body(1).unwrap().solid.body.bounds().unwrap();
        assert!(min.iter().all(|v| v.abs() < 1e-9));
        assert!(
            (max[0] - 10.0).abs() < 1e-9
                && (max[1] - 20.0).abs() < 1e-9
                && (max[2] - 10.0).abs() < 1e-9
        );
        assert!(
            still
                .body(1)
                .unwrap()
                .faces
                .iter()
                .flatten()
                .all(|face| face.key.feature == 1)
        );

        let copied = build(MoveObject::Bodies, turn, true).unwrap();
        assert_eq!(copied.bodies.len(), 2);
        let (min, _) = copied.body(1).unwrap().solid.body.bounds().unwrap();
        assert!(min[0].abs() < 1e-9, "the original stays");
        let copy = copied.body(2).unwrap();
        assert!(
            copy.faces
                .iter()
                .flatten()
                .all(|face| face.key.feature == 2)
        );
        let (min, _) = copy.solid.body.bounds().unwrap();
        assert!((min[0] - 80.0).abs() < 1e-6);

        let refused = |matrix: [f64; 16], object: MoveObject| match build(object, matrix, false) {
            Ok(_) => panic!("{matrix:?} should be refused"),
            Err(error) => error,
        };
        let mut scaled = identity;
        scaled[0] = 2.0;
        assert!(refused(scaled, MoveObject::Bodies).contains("not a rigid motion"));
        let mut mirrored = identity;
        mirrored[0] = -1.0;
        assert!(refused(mirrored, MoveObject::Bodies).contains("not a rigid motion"));
        let mut sheared = identity;
        sheared[4] = 0.5;
        assert!(refused(sheared, MoveObject::Bodies).contains("not a rigid motion"));
        let mut projective = identity;
        projective[3] = 0.1;
        assert!(refused(projective, MoveObject::Bodies).contains("not a rigid motion"));
        let mut broken = identity;
        broken[5] = f64::NAN;
        assert!(refused(broken, MoveObject::Bodies).contains("not a rigid motion"));
        let mut far = identity;
        far[12] = 2e6;
        assert!(refused(far, MoveObject::Bodies).contains("within range"));
        assert!(refused(identity, MoveObject::Faces).contains("only applies to bodies"));
    }

    #[test]
    fn move_copy_face_translate_and_tilt() {
        let base = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2 {
                    segs: vec![
                        Seg2::Line {
                            a: Vec2::new(0.0, 0.0),
                            b: Vec2::new(10.0, 0.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 0.0),
                            b: Vec2::new(10.0, 10.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(10.0, 10.0),
                            b: Vec2::new(0.0, 10.0),
                        },
                        Seg2::Line {
                            a: Vec2::new(0.0, 10.0),
                            b: Vec2::new(0.0, 0.0),
                        },
                    ],
                },
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 10.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        })])
        .unwrap();
        let body = base.body(1).unwrap();
        let top_face = body
            .faces
            .iter()
            .flatten()
            .find(|face| face.frame.origin.z > 9.0)
            .expect("top face")
            .key
            .clone();

        // Tilt top face 45° around X at pivot (0, 0, 10) + translate +2 in Z -> volume = 10 * 10 * (12 + 5) = 1700
        let tilted = Part::build(vec![
            Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2 {
                        segs: vec![
                            Seg2::Line {
                                a: Vec2::new(0.0, 0.0),
                                b: Vec2::new(10.0, 0.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 0.0),
                                b: Vec2::new(10.0, 10.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 10.0),
                                b: Vec2::new(0.0, 10.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(0.0, 10.0),
                                b: Vec2::new(0.0, 0.0),
                            },
                        ],
                    },
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 10.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            }),
            Step::Move(MoveStep {
                id: 2,
                object: MoveObject::Faces,
                bodies: vec![],
                faces: vec![FacePick {
                    body: 1,
                    face: top_face,
                }],
                pivot: [0.0, 0.0, 10.0],
                translation: [0.0, 0.0, 2.0],
                rotation: [45.0, 0.0, 0.0],
                create_copy: false,
                matrix: None,
            }),
        ])
        .unwrap();
        let vol = tilted.body(1).unwrap().solid.volume().unwrap();
        assert!((vol - 1700.0).abs() < 1e-2, "expected ~1700, got {vol}");
    }

    #[test]
    fn half_revolution_projected_boundary_keys_and_orientations_survive_dimension_changes() {
        let support = FaceKey {
            feature: 2,
            role: "start".into(),
        };
        let build_revolve = |r: f64, w: f64, dx1: f64, dx2: f64, dx3: f64, dx4: f64| {
            let p1 = Vec2::new(dx1, 0.0);
            let p2 = Vec2::new(r + dx2, 0.0);
            let p3 = Vec2::new(r + dx3, w);
            let p4 = Vec2::new(dx4, w);
            let profile = Region2 {
                outer: Loop2::polygon(&[p1, p2, p3, p4]),
                holes: vec![],
            };
            let mut step = revolution(profile, 0.0, 180.0);
            step.axis = RevolutionAxis::Line {
                a: Vec3::new(p2.x, p2.y, 0.0),
                b: Vec3::new(p3.x, p3.y, 0.0),
            };
            step.profile_sides = vec![vec![
                Side {
                    id: "1:Line-1".into(),
                    a: p1,
                    b: p2,
                },
                Side {
                    id: "1:Line-2".into(),
                    a: p2,
                    b: p3,
                },
                Side {
                    id: "1:Line-3".into(),
                    a: p3,
                    b: p4,
                },
                Side {
                    id: "1:Line-4".into(),
                    a: p4,
                    b: p1,
                },
            ]];
            Step::Revolution(step)
        };
        let edge_map = |edges: &[ProjectedEdge]| -> std::collections::BTreeMap<String, [f64; 2]> {
            edges
                .iter()
                .map(|edge| {
                    let (a, b) = if let Some(line) = &edge.line {
                        (Vec2::from(line.a), Vec2::from(line.b))
                    } else {
                        let Seg2::Line { a, b } = edge.segments[0] else {
                            panic!("expected line segment");
                        };
                        (a, b)
                    };
                    let d = b - a;
                    let len = (d.x * d.x + d.y * d.y).sqrt();
                    (edge.key.clone(), [d.x / len, d.y / len])
                })
                .collect()
        };

        // Include solver-like 1e-8 coordinate noise that can make the cylindrical wall a slight cone
        // and rotate merge_faces loop order across rebuilds.
        let baseline = Part::build(vec![build_revolve(
            25.0, 25.0, -4.7e-8, -1.2e-7, -1.1e-7, -8.8e-8,
        )])
        .unwrap();
        let base_proj = baseline.face_projection(&support).unwrap();
        assert_eq!(base_proj.edges.len(), 4);
        let base_map = edge_map(&base_proj.edges);
        assert!(base_map.contains_key("face:2:radial:0:seg:0:0"));
        assert!(base_map.contains_key("face:2:radial:0:seg:0:2"));
        assert!(base_map.contains_key("edge:face:2:revolve:1:Line-4"));
        assert!(base_map.contains_key("edge:face:2:revolve:1:Line-4:2"));

        for (r, w, noise) in [
            (25.0, 25.0, [0.0, 0.0, 0.0, 0.0]),
            (35.0, 25.0, [0.0, -2.5e-7, -2.3e-7, 0.0]),
            (25.0, 40.0, [0.0, 2.5e-7, 2.3e-7, 0.0]),
            (18.0, 18.0, [0.0, 1.7e-7, 1.6e-7, 0.0]),
            (50.0, 10.0, [0.0, -1.0e-6, -5.0e-7, -1.0e-6]),
            (20.0, 30.0, [0.0, 7.4e-7, 6.9e-7, 1.0e-6]),
        ] {
            let [dx1, dx2, dx3, dx4] = noise;
            let part = Part::build(vec![build_revolve(r, w, dx1, dx2, dx3, dx4)]).unwrap();
            let proj = part.face_projection(&support).unwrap();
            let current = edge_map(&proj.edges);
            let base_keys: Vec<_> = base_map.keys().collect();
            let cur_keys: Vec<_> = current.keys().collect();
            assert_eq!(cur_keys, base_keys, "keys changed for r={r}, w={w}");
            for (key, expected_dir) in &base_map {
                let dir = current[key];
                assert!(
                    (dir[0] - expected_dir[0]).abs() < 1e-5
                        && (dir[1] - expected_dir[1]).abs() < 1e-5,
                    "edge {key} flipped orientation for r={r}, w={w}: {dir:?} vs {expected_dir:?}"
                );
            }
            // Verify joining the 1mm inward offset rim succeeds after resizing.
            let mut rim = rectangle(0.0, -w, 2.0 * r, w);
            rim.holes.push(reverse_loop(
                rectangle(1.0, -w + 1.0, 2.0 * r - 2.0, w - 2.0).outer,
            ));
            let joined = Part::build(vec![
                build_revolve(r, w, dx1, dx2, dx3, dx4),
                Step::Extrusion(ExtrusionStep {
                    id: 4,
                    support: None,
                    plane: Some(ProfilePlane::Frame(proj.frame)),
                    profile: None,
                    profiles: vec![rim],
                    faces: vec![],
                    depth: 1.0,
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::Join,
                    target: Some(2),
                    reverse: false,
                    sides: vec![],
                    circular_sides: vec![],
                }),
            ])
            .unwrap();
            let rev_vol = std::f64::consts::PI * r * r * w / 2.0;
            let rim_vol = 2.0 * r * w - (2.0 * r - 2.0) * (w - 2.0);
            let actual = joined.body(2).unwrap().solid.volume().unwrap();
            assert!(
                (actual - (rev_vol + rim_vol)).abs() < 1e-2,
                "r={r}, w={w}: expected {}, got {actual}",
                rev_vol + rim_vol
            );
        }
    }

    #[test]
    fn projected_circular_hole_key_survives_dimension_changes() {
        let build = |width: f64, hole_x: f64, hole_r: f64| {
            let mut profile = rectangle(0.0, 0.0, width, 40.0);
            profile.holes.push(Loop2 {
                segs: vec![Seg2::Arc {
                    center: Vec2::new(hole_x, 20.0),
                    radius: hole_r,
                    start: 0.0,
                    sweep: -std::f64::consts::TAU,
                }],
            });
            let Step::Extrusion(mut step) = new_solid(1, profile.clone(), 12.0) else {
                unreachable!()
            };
            step.sides = profile_line_sides(&profile);
            Part::build(vec![Step::Extrusion(step)]).unwrap()
        };
        let end = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let circle_key = |part: &Part| {
            let edge = part
                .projection(&end)
                .unwrap()
                .into_iter()
                .find(|edge| {
                    edge.segments
                        .iter()
                        .any(|seg| matches!(seg, Seg2::Arc { .. }))
                })
                .expect("circular hole edge");
            edge.key
        };
        let key_a = circle_key(&build(60.0, 18.0, 5.0));
        let key_b = circle_key(&build(80.0, 24.0, 8.0));
        assert_eq!(key_a, key_b);
        assert!(!key_a.starts_with("boundary:"));
    }

    #[test]
    fn extruded_circular_side_key_survives_dimension_and_topology_changes() {
        let build = |width: f64, holes: &[(f64, f64, f64, &str)]| {
            let mut profile = rectangle(0.0, 0.0, width, 40.0);
            let mut circular_sides = Vec::new();
            for &(cx, cy, r, id) in holes {
                profile.holes.push(Loop2 {
                    segs: vec![Seg2::Arc {
                        center: Vec2::new(cx, cy),
                        radius: r,
                        start: 0.0,
                        sweep: -std::f64::consts::TAU,
                    }],
                });
                circular_sides.push(CircularSide {
                    id: id.into(),
                    center: Vec2::new(cx, cy),
                    radius: r,
                });
            }
            let Step::Extrusion(mut step) = new_solid(1, profile.clone(), 12.0) else {
                unreachable!()
            };
            step.sides = profile_line_sides(&profile);
            step.circular_sides = circular_sides;
            Part::build(vec![Step::Extrusion(step)]).unwrap()
        };
        let end = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let arc_keys = |part: &Part| -> Vec<String> {
            let mut keys: Vec<_> = part
                .projection(&end)
                .unwrap()
                .into_iter()
                .filter(|edge| {
                    edge.segments
                        .iter()
                        .any(|seg| matches!(seg, Seg2::Arc { .. }))
                })
                .map(|edge| edge.key)
                .collect();
            keys.sort();
            keys
        };

        let one_hole = build(60.0, &[(18.0, 20.0, 5.0, "Circle-1")]);
        assert_eq!(arc_keys(&one_hole), vec!["edge:face:1:side:Circle-1"]);

        // Change dimensions AND add a second hole (topology changes completely).
        let two_holes = build(
            90.0,
            &[(24.0, 20.0, 8.0, "Circle-1"), (66.0, 20.0, 6.0, "Circle-2")],
        );
        assert_eq!(
            arc_keys(&two_holes),
            vec!["edge:face:1:side:Circle-1", "edge:face:1:side:Circle-2"]
        );

        // Verify Cut extrusion also names its circular walls and survives adding a second cut hole.
        let build_cut = |holes: &[(f64, f64, f64, &str)]| {
            let base = new_solid(1, rectangle(0.0, 0.0, 80.0, 40.0), 12.0);
            let profiles: Vec<Region2> = holes
                .iter()
                .map(|&(cx, cy, r, _)| Region2 {
                    outer: Loop2::circle(Vec2::new(cx, cy), r),
                    holes: vec![],
                })
                .collect();
            let circular_sides: Vec<CircularSide> = holes
                .iter()
                .map(|&(cx, cy, r, id)| CircularSide {
                    id: id.into(),
                    center: Vec2::new(cx, cy),
                    radius: r,
                })
                .collect();
            let cut = Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(end.clone()),
                plane: None,
                profile: None,
                profiles,
                faces: vec![],
                depth: 12.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Cut,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides,
            });
            Part::build(vec![base, cut]).unwrap()
        };
        assert_eq!(
            arc_keys(&build_cut(&[(20.0, 20.0, 5.0, "CutCircle-1")])),
            vec!["edge:face:2:side:CutCircle-1"]
        );
        assert_eq!(
            arc_keys(&build_cut(&[
                (20.0, 20.0, 6.0, "CutCircle-1"),
                (60.0, 20.0, 7.0, "CutCircle-2"),
            ])),
            vec![
                "edge:face:2:side:CutCircle-1",
                "edge:face:2:side:CutCircle-2",
            ]
        );
    }

    #[test]
    fn mirror_new_body_across_datum_plane() {
        let base = new_solid(1, rectangle(10.0, 0.0, 20.0, 10.0), 10.0);
        let mirror = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::New,
            target: None,
        });
        let part = Part::build(vec![base, mirror]).unwrap();
        assert_eq!(part.bodies.len(), 2);
        let orig = part.body(1).unwrap();
        let copy = part.body(2).unwrap();
        let (min, max) = copy.solid.body.bounds().unwrap();
        assert!((min[0] - (-30.0)).abs() < 1e-4, "min={min:?}");
        assert!((max[0] - (-10.0)).abs() < 1e-4, "max={max:?}");
        assert!((min[1] - 0.0).abs() < 1e-4);
        assert!((max[1] - 10.0).abs() < 1e-4);
        assert!((min[2] - 0.0).abs() < 1e-4);
        assert!((max[2] - 10.0).abs() < 1e-4);
        assert!((orig.solid.volume().unwrap() - copy.solid.volume().unwrap()).abs() < 1e-3);
        assert!(copy.solid.mesh().is_ok());
        assert!(copy.face_keys().iter().all(|key| key.is_some()));
        // The copy remembers its source, so it keeps that body's material.
        assert_eq!(part.split_sources.get(&2), Some(&1));
    }

    #[test]
    fn mirror_join_across_own_planar_face() {
        let base = new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0);
        let built = Part::build(vec![base]).unwrap();
        let body = built.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let face_keys = body.face_keys();
        // Pick the +X planar face (x = 20).
        let plus_x_face = record
            .faces
            .iter()
            .enumerate()
            .find_map(|(i, face)| {
                let (origin, normal) = surface_plane(&face.surface)?;
                (normal.x.abs() > 0.9 && (origin.x - 20.0).abs() < 1e-4)
                    .then(|| face_keys[i].clone().unwrap())
            })
            .expect("+X face");
        let base_vol = body.solid.volume().unwrap();

        let base2 = new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0);
        let mirror = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Face {
                body: 1,
                face: plus_x_face,
            },
            operation: MirrorOperation::Join,
            target: None,
        });
        let part = Part::build(vec![base2, mirror]).unwrap();
        assert_eq!(part.bodies.len(), 1);
        let joined = part.body(1).unwrap();
        let (min, max) = joined.solid.body.bounds().unwrap();
        assert!((min[0] - 0.0).abs() < 1e-4, "min={min:?}");
        assert!((max[0] - 40.0).abs() < 1e-4, "max={max:?}");
        assert!((joined.solid.volume().unwrap() - base_vol * 2.0).abs() < 1e-2);
        assert!(joined.solid.mesh().is_ok());
    }

    #[test]
    fn mirror_multiple_bodies_across_custom_plane() {
        let b1 = new_solid(1, rectangle(5.0, 0.0, 10.0, 10.0), 10.0);
        let b2 = new_solid(2, rectangle(5.0, 20.0, 10.0, 10.0), 10.0);
        let mirror = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 3,
            bodies: vec![1, 2],
            plane: MirrorPlane::Frame {
                plane: ProfilePlane::Frame(Plane {
                    origin: Vec3::new(0.0, 0.0, 0.0),
                    x: Vec3::new(0.0, 1.0, 0.0),
                    y: Vec3::new(0.0, 0.0, 1.0),
                }),
            },
            operation: MirrorOperation::New,
            target: None,
        });
        let part = Part::build(vec![b1, b2, mirror]).unwrap();
        assert_eq!(part.bodies.len(), 4);
        let m1 = part.body(3).unwrap();
        let m2 = part.body(split_body_id(3, 3, 1)).unwrap();
        assert!((m1.solid.body.bounds().unwrap().0[0] - (-15.0)).abs() < 1e-4);
        assert!((m2.solid.body.bounds().unwrap().0[1] - 20.0).abs() < 1e-4);
    }

    #[test]
    fn mirror_join_non_touching_errors_and_touching_other_body_joins() {
        let b1 = new_solid(1, rectangle(10.0, 0.0, 10.0, 10.0), 10.0);
        let fail = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::Join,
            target: None,
        });
        let err = Part::build(vec![b1, fail]).err().expect("should fail");
        assert!(err.contains("does not touch"), "unexpected error: {err}");

        // Now add a central plate covering x in [-25, 25], and a separate lug at x in [10, 20], z in [10, 20]
        // Mirror the lug across YZ with Join -> joins onto the central plate (body 1).
        let plate = new_solid(1, rectangle(-25.0, -5.0, 50.0, 20.0), 10.0);
        let lug = Step::Extrusion(ExtrusionStep {
            id: 2,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 10.0,
                z_up: false,
            })),
            profile: Some(rectangle(10.0, 0.0, 10.0, 10.0)),
            profiles: vec![],
            faces: vec![],
            depth: 10.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        });
        let mirror = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 3,
            bodies: vec![2],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::Join,
            target: None,
        });
        let part = Part::build(vec![plate, lug, mirror]).unwrap();
        assert_eq!(part.bodies.len(), 2);
        let plate_body = part.body(1).unwrap();
        let (_, max) = plate_body.solid.body.bounds().unwrap();
        assert!(
            (max[2] - 20.0).abs() < 1e-4,
            "plate should now include mirrored lug: max={max:?}"
        );
    }

    #[test]
    fn mirror_curved_body_and_overlapping_join() {
        // Box with a circular hole mirrored across a tilted plane and a plane overlapping it.
        let profile = Region2 {
            outer: rectangle(5.0, 0.0, 20.0, 10.0).outer,
            holes: vec![Loop2::circle(Vec2::new(15.0, 5.0), 3.0)],
        };
        let base = new_solid(1, profile, 10.0);
        let mirror_new = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::New,
            target: None,
        });
        let part = Part::build(vec![base, mirror_new]).unwrap();
        let copy = part.body(2).unwrap();
        assert!(copy.solid.mesh().is_ok());
        assert!(
            (part.body(1).unwrap().solid.volume().unwrap() - copy.solid.volume().unwrap()).abs()
                < 1e-2
        );

        // Overlapping join: box x in [-5, 15], mirrored across YZ (x = 0) -> x in [-15, 15].
        let overlapping = new_solid(1, rectangle(-5.0, 0.0, 20.0, 10.0), 10.0);
        let mirror_join = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::Join,
            target: None,
        });
        let part = Part::build(vec![overlapping, mirror_join]).unwrap();
        assert_eq!(part.bodies.len(), 1);
        let (min, max) = part.body(1).unwrap().solid.body.bounds().unwrap();
        assert!((min[0] - (-15.0)).abs() < 1e-4, "min={min:?}");
        assert!((max[0] - 15.0).abs() < 1e-4, "max={max:?}");
    }

    #[test]
    fn mirror_cut_and_intersect_operations() {
        // Self-overlap cut: box x in [-5, 15] mirrored across YZ (x = 0) -> mirror is [-15, 5],
        // subtracting mirror leaves x in [5, 15].
        let base_cut = new_solid(1, rectangle(-5.0, 0.0, 20.0, 10.0), 10.0);
        let mirror_cut = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::Cut,
            target: None,
        });
        let cut_part = Part::build(vec![base_cut, mirror_cut]).unwrap();
        assert_eq!(cut_part.bodies.len(), 1);
        let (min, max) = cut_part.body(1).unwrap().solid.body.bounds().unwrap();
        assert!((min[0] - 5.0).abs() < 1e-4, "cut min={min:?}");
        assert!((max[0] - 15.0).abs() < 1e-4, "cut max={max:?}");
        assert!((cut_part.body(1).unwrap().solid.volume().unwrap() - 1000.0).abs() < 1e-2);

        // Self-overlap intersect: box x in [-5, 15] mirrored across YZ (x = 0) -> intersection is [-5, 5].
        let base_int = new_solid(1, rectangle(-5.0, 0.0, 20.0, 10.0), 10.0);
        let mirror_int = Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::Intersect,
            target: None,
        });
        let int_part = Part::build(vec![base_int, mirror_int]).unwrap();
        assert_eq!(int_part.bodies.len(), 1);
        let (min, max) = int_part.body(1).unwrap().solid.body.bounds().unwrap();
        assert!((min[0] - (-5.0)).abs() < 1e-4, "intersect min={min:?}");
        assert!((max[0] - 5.0).abs() < 1e-4, "intersect max={max:?}");
        assert!((int_part.body(1).unwrap().solid.volume().unwrap() - 1000.0).abs() < 1e-2);

        // Tool mirrored onto another body: plate x in [-25, 25], pin x in [10, 15], z in [0, 10]
        // Mirror pin across YZ with Cut -> subtracts pocket x in [-15, -10] from plate.
        let plate = new_solid(1, rectangle(-25.0, 0.0, 50.0, 20.0), 10.0);
        let pin = new_solid(2, rectangle(10.0, 5.0, 5.0, 10.0), 10.0);
        let plate_vol = Part::build(vec![new_solid(1, rectangle(-25.0, 0.0, 50.0, 20.0), 10.0)])
            .unwrap()
            .body(1)
            .unwrap()
            .solid
            .volume()
            .unwrap();
        let cut_plate = Part::build(vec![
            plate,
            pin,
            Step::Mirror(MirrorStep {
                object: PatternObject::Bodies,
                faces: vec![],
                features: vec![],
                id: 3,
                bodies: vec![2],
                plane: MirrorPlane::Datum {
                    axis: DatumAxis::Yz,
                },
                operation: MirrorOperation::Cut,
                target: Some(1),
            }),
        ])
        .unwrap();
        assert_eq!(cut_plate.bodies.len(), 2);
        assert!(
            (cut_plate.body(1).unwrap().solid.volume().unwrap() - (plate_vol - 500.0)).abs() < 1e-2
        );

        // Face-touching only (zero volume overlap) must report an intersection error for Cut / Intersect.
        let touching = new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0);
        let err = Part::build(vec![
            touching,
            Step::Mirror(MirrorStep {
                object: PatternObject::Bodies,
                faces: vec![],
                features: vec![],
                id: 2,
                bodies: vec![1],
                plane: MirrorPlane::Datum {
                    axis: DatumAxis::Yz,
                },
                operation: MirrorOperation::Cut,
                target: Some(1),
            }),
        ])
        .err()
        .expect("touching-only cut should error");
        assert!(
            err.contains("does not intersect"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn rectangular_pattern_bodies_grid_symmetric_suppression_and_zero_spacing() {
        // 1D pattern when spacing2 = 0 (quantity2 = 3 should collapse to 1).
        let base = new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0);
        let pat_1d = Step::RectangularPattern(RectangularPatternStep {
            features: vec![],
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            axis1: Some(PatternAxis::Global {
                axis: GlobalAxis::X,
            }),
            axis2: None,
            direction1: pattern_tool::PatternDirection::OneDirection,
            quantity1: 3,
            spacing1: 20.0,
            direction2: pattern_tool::PatternDirection::OneDirection,
            quantity2: 3,
            spacing2: 0.0,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
        });
        let part = Part::build(vec![base, pat_1d]).unwrap();
        // Original + 2 copies = 3 bodies total.
        assert_eq!(part.bodies.len(), 3);
        let c1 = part.body(2).unwrap().solid.body.bounds().unwrap();
        let c2 = part
            .body(split_body_id(2, 2, 1))
            .unwrap()
            .solid
            .body
            .bounds()
            .unwrap();
        assert!((c1.0[0] - 20.0).abs() < 1e-4);
        assert!((c2.0[0] - 40.0).abs() < 1e-4);
        // Every copy remembers its source, so it keeps that body's material.
        assert_eq!(part.split_sources.get(&2), Some(&1));
        assert_eq!(part.split_sources.get(&split_body_id(2, 2, 1)), Some(&1));

        // 2D symmetric pattern (3 x 2 = 6 total, 5 copies) with one copy suppressed -> 4 copies + 1 original = 5 bodies.
        let base2 = new_solid(1, rectangle(0.0, 0.0, 5.0, 5.0), 5.0);
        let pat_2d = Step::RectangularPattern(RectangularPatternStep {
            features: vec![],
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            axis1: None, // defaults to X
            axis2: None, // defaults to Y (perpendicular)
            direction1: pattern_tool::PatternDirection::Symmetric,
            quantity1: 3, // offsets: 0, +15, -15
            spacing1: 15.0,
            direction2: pattern_tool::PatternDirection::OneDirection,
            quantity2: 2, // offsets: 0, +20
            spacing2: 20.0,
            suppression: true,
            suppressed_indices: vec![2 * 1000 + 1], // suppress (i=2, j=1) => (-15, +20)
            operation: Operation::New,
            target: None,
        });
        let part2 = Part::build(vec![base2, pat_2d]).unwrap();
        assert_eq!(part2.bodies.len(), 5);
        let xs: Vec<f64> = part2
            .bodies
            .iter()
            .map(|b| b.solid.body.bounds().unwrap().0[0])
            .collect();
        assert!(xs.iter().any(|&x| (x - (-15.0)).abs() < 1e-4), "xs={xs:?}");
        assert!(xs.iter().any(|&x| (x - 15.0).abs() < 1e-4), "xs={xs:?}");
    }

    #[test]
    fn rectangular_pattern_bodies_join_cut_and_intersect() {
        // Join chained touching bricks: [0..10] patterned by +10 qty=3 -> single solid [0..30].
        let brick = new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0);
        let pat_join = Step::RectangularPattern(RectangularPatternStep {
            features: vec![],
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            axis1: Some(PatternAxis::Global {
                axis: GlobalAxis::X,
            }),
            axis2: None,
            direction1: pattern_tool::PatternDirection::OneDirection,
            quantity1: 3,
            spacing1: 10.0,
            direction2: pattern_tool::PatternDirection::OneDirection,
            quantity2: 1,
            spacing2: 0.0,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::Join,
            target: Some(1),
        });
        let joined = Part::build(vec![brick, pat_join]).unwrap();
        assert_eq!(joined.bodies.len(), 1);
        let (min, max) = joined.body(1).unwrap().solid.body.bounds().unwrap();
        assert!((min[0] - 0.0).abs() < 1e-4);
        assert!((max[0] - 30.0).abs() < 1e-4);
        assert!((joined.body(1).unwrap().solid.volume().unwrap() - 3000.0).abs() < 1e-2);

        // Cut patterned pins out of a plate: plate [0..60, 0..20, 0..10], pin [5..10, 5..15, 0..10]
        // Pattern pin along X spacing=20 qty=3 -> cuts all 3 pockets at [5..10], [25..30], and [45..50] from plate.
        let make_plate = || new_solid(1, rectangle(0.0, 0.0, 60.0, 20.0), 10.0);
        let make_pin = || new_solid(2, rectangle(5.0, 5.0, 5.0, 10.0), 10.0);
        let run_on_plate = |operation| {
            Part::build(vec![
                make_plate(),
                make_pin(),
                Step::RectangularPattern(RectangularPatternStep {
                    features: vec![],
                    id: 3,
                    object: PatternObject::Bodies,
                    bodies: vec![2],
                    faces: vec![],
                    axis1: Some(PatternAxis::Global {
                        axis: GlobalAxis::X,
                    }),
                    axis2: None,
                    direction1: pattern_tool::PatternDirection::OneDirection,
                    quantity1: 3,
                    spacing1: 20.0,
                    direction2: pattern_tool::PatternDirection::OneDirection,
                    quantity2: 1,
                    spacing2: 0.0,
                    suppression: false,
                    suppressed_indices: vec![],
                    operation,
                    target: Some(1),
                }),
            ])
            .unwrap()
        };
        let cut_part = run_on_plate(Operation::Cut);
        assert_eq!(cut_part.bodies.len(), 2);
        // Plate volume: 12000 - 3 * 500 = 10500
        assert!((cut_part.body(1).unwrap().solid.volume().unwrap() - 10500.0).abs() < 1e-1);

        let intersect_part = run_on_plate(Operation::Intersect);
        // 3 intersected pieces + original pin body (id 2).
        assert_eq!(intersect_part.bodies.len(), 4);
        let intersect_vol: f64 = intersect_part
            .bodies
            .iter()
            .filter(|b| b.id != 2)
            .map(|b| b.solid.volume().unwrap())
            .sum();
        assert!((intersect_vol - 1500.0).abs() < 1e-1);

        // Join protruding pins onto the plate: tall pin z=[0..20] adds 500 per pin above the plate.
        let tall_pin = new_solid(2, rectangle(5.0, 5.0, 5.0, 10.0), 20.0);
        let join_part = Part::build(vec![
            make_plate(),
            tall_pin,
            Step::RectangularPattern(RectangularPatternStep {
                features: vec![],
                id: 3,
                object: PatternObject::Bodies,
                bodies: vec![2],
                faces: vec![],
                axis1: Some(PatternAxis::Global {
                    axis: GlobalAxis::X,
                }),
                axis2: None,
                direction1: pattern_tool::PatternDirection::OneDirection,
                quantity1: 3,
                spacing1: 20.0,
                direction2: pattern_tool::PatternDirection::OneDirection,
                quantity2: 1,
                spacing2: 0.0,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::Join,
                target: Some(1),
            }),
        ])
        .unwrap();
        assert!((join_part.body(1).unwrap().solid.volume().unwrap() - 13500.0).abs() < 1e-1);
    }

    #[test]
    fn rectangular_pattern_faces_holes_and_bosses() {
        // 1. Plate with a single circular through-hole at (15, 15, r=3): pattern the hole wall across X and Y!
        let profile = Region2 {
            outer: rectangle(0.0, 0.0, 80.0, 60.0).outer,
            holes: vec![Loop2::circle(Vec2::new(15.0, 15.0), 3.0)],
        };
        let built = Part::build(vec![new_solid(1, profile.clone(), 10.0)]).unwrap();
        let body = built.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let face_keys = body.face_keys();
        let hole_face = record
            .faces
            .iter()
            .enumerate()
            .find_map(|(i, face)| {
                matches!(face.surface, Surface::Cylinder { .. })
                    .then(|| face_keys[i].clone().unwrap())
            })
            .expect("hole cylinder face");
        let vol_one_hole = body.solid.volume().unwrap();
        let hole_vol = std::f64::consts::PI * 9.0 * 10.0;

        let patterned_holes = Part::build(vec![
            new_solid(1, profile, 10.0),
            Step::RectangularPattern(RectangularPatternStep {
                features: vec![],
                id: 2,
                object: PatternObject::Faces,
                bodies: vec![],
                faces: vec![FacePick {
                    body: 1,
                    face: hole_face,
                }],
                axis1: Some(PatternAxis::Global {
                    axis: GlobalAxis::X,
                }),
                axis2: Some(PatternAxis::Global {
                    axis: GlobalAxis::Y,
                }),
                direction1: pattern_tool::PatternDirection::OneDirection,
                quantity1: 3,
                spacing1: 20.0,
                direction2: pattern_tool::PatternDirection::OneDirection,
                quantity2: 2,
                spacing2: 25.0,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        assert_eq!(patterned_holes.bodies.len(), 1);
        // 5 additional holes subtracted!
        let vol_six_holes = patterned_holes.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (vol_six_holes - (vol_one_hole - 5.0 * hole_vol)).abs() < 1.0,
            "expected {}, got {vol_six_holes}",
            vol_one_hole - 5.0 * hole_vol
        );

        // 2. Plate with a cylindrical boss on top: pattern the boss faces (cylinder + top cap)!
        let plate_step = new_solid(1, rectangle(0.0, 0.0, 80.0, 30.0), 10.0);
        let boss_step = Step::Extrusion(ExtrusionStep {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "end".into(),
            }),
            plane: None,
            profile: Some(Region2 {
                outer: Loop2::circle(Vec2::new(15.0, 15.0), 4.0),
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 8.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Join,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        });
        let with_boss = Part::build(vec![plate_step, boss_step]).unwrap();
        let boss_body = with_boss.body(1).unwrap();
        let (boss_rec, _) = boss_body.solid.body.to_record().unwrap();
        let boss_keys = boss_body.face_keys();
        // Select all faces belonging to the boss (feature 2: cylinder side + top cap at z = 18).
        let boss_faces: Vec<FacePick> = boss_rec
            .faces
            .iter()
            .enumerate()
            .filter_map(|(i, face)| {
                let is_boss = matches!(face.surface, Surface::Cylinder { .. })
                    || surface_plane(&face.surface)
                        .is_some_and(|(o, n)| n.z > 0.9 && (o.z - 18.0).abs() < 1e-4);
                is_boss.then(|| FacePick {
                    body: 1,
                    face: boss_keys[i].clone().unwrap(),
                })
            })
            .collect();
        assert_eq!(boss_faces.len(), 2);
        let vol_one_boss = boss_body.solid.volume().unwrap();
        let boss_vol = std::f64::consts::PI * 16.0 * 8.0;

        let plate_step2 = new_solid(1, rectangle(0.0, 0.0, 80.0, 30.0), 10.0);
        let boss_step2 = Step::Extrusion(ExtrusionStep {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "end".into(),
            }),
            plane: None,
            profile: Some(Region2 {
                outer: Loop2::circle(Vec2::new(15.0, 15.0), 4.0),
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 8.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Join,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        });
        let patterned_bosses = Part::build(vec![
            plate_step2,
            boss_step2,
            Step::RectangularPattern(RectangularPatternStep {
                features: vec![],
                id: 3,
                object: PatternObject::Faces,
                bodies: vec![],
                faces: boss_faces,
                axis1: Some(PatternAxis::Global {
                    axis: GlobalAxis::X,
                }),
                axis2: None,
                direction1: pattern_tool::PatternDirection::OneDirection,
                quantity1: 3,
                spacing1: 20.0,
                direction2: pattern_tool::PatternDirection::OneDirection,
                quantity2: 1,
                spacing2: 0.0,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        let vol_three_bosses = patterned_bosses.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (vol_three_bosses - (vol_one_boss + 2.0 * boss_vol)).abs() < 1.0,
            "expected {}, got {vol_three_bosses}",
            vol_one_boss + 2.0 * boss_vol
        );
    }

    #[test]
    fn circular_pattern_bodies_full_partial_symmetric_and_suppression() {
        let off_center_box = new_solid(1, rectangle(17.0, -3.0, 6.0, 6.0), 6.0);

        // Full 360° with quantity 4 -> 3 copies at 90°, 180°, 270° around Z.
        let full = Part::build(vec![
            off_center_box,
            Step::CircularPattern(CircularPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                axis: CircularAxis::Global {
                    axis: GlobalAxis::Z,
                },
                distribution: pattern_tool::CircularDistribution::Full,
                total_angle: 180.0,
                quantity: 4,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        assert_eq!(full.bodies.len(), 4);
        let b90 = full.body(2).unwrap().solid.body.bounds().unwrap();
        assert!((b90.0[0] + 3.0).abs() < 1e-2 && (b90.0[1] - 17.0).abs() < 1e-2);
        let b180 = full
            .body(split_body_id(2, 2, 1))
            .unwrap()
            .solid
            .body
            .bounds()
            .unwrap();
        assert!((b180.0[0] + 23.0).abs() < 1e-2 && (b180.0[1] + 3.0).abs() < 1e-2);

        // Symmetric 180° with quantity 3 and k=2 suppressed -> only +90° copy remains.
        let off_center_box2 = new_solid(1, rectangle(17.0, -3.0, 6.0, 6.0), 6.0);
        let sym = Part::build(vec![
            off_center_box2,
            Step::CircularPattern(CircularPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                axis: CircularAxis::Global {
                    axis: GlobalAxis::Z,
                },
                distribution: pattern_tool::CircularDistribution::Symmetric,
                total_angle: 180.0,
                quantity: 3,
                suppression: true,
                suppressed_indices: vec![2],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        assert_eq!(sym.bodies.len(), 2);
        let kept = sym.body(2).unwrap().solid.body.bounds().unwrap();
        assert!((kept.0[1] - 17.0).abs() < 1e-2);
    }

    #[test]
    fn mirror_feature_copies_keep_body_ids_and_reject_partial_references() {
        let base = Part::build(vec![
            new_solid(1, rectangle(2.0, 0.0, 3.0, 4.0), 5.0),
            new_solid(2, rectangle(8.0, 0.0, 3.0, 4.0), 5.0),
        ])
        .unwrap();
        let mirror = |features| {
            base.mirror(&MirrorStep {
                id: 3,
                object: PatternObject::Features,
                features,
                bodies: vec![],
                faces: vec![],
                plane: MirrorPlane::Datum {
                    axis: DatumAxis::Yz,
                },
                operation: Operation::New,
                target: None,
            })
        };
        let result = mirror(vec![1, 2]).unwrap();
        assert!(result.updated.is_empty());
        assert_eq!(result.created.len(), 2);
        assert_eq!(result.created[0].id, 3);
        assert_eq!(result.created[1].id, split_body_id(3, 3, 1));
        assert!((result.created[0].solid.body.bounds().unwrap().0[0] + 5.0).abs() < 1e-6);
        assert_eq!(
            mirror(vec![1, 42]).err().unwrap(),
            MISSING_PATTERN_REFERENCE
        );
        assert!(mirror(vec![1, 1]).is_err());
    }

    #[test]
    fn pattern_and_mirror_features_repeat_cut_and_resolve_cylindrical_axis() {
        let make_disk = || {
            Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2::circle(Vec2::new(0.0, 0.0), 30.0),
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 10.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })
        };
        let make_hole = || {
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(FaceKey {
                    feature: 1,
                    role: "end".into(),
                }),
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2::circle(Vec2::new(18.0, 0.0), 3.0),
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 10.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Cut,
                target: Some(1),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })
        };
        let base_part = Part::build(vec![make_disk(), make_hole()]).unwrap();
        let vol_one_hole = base_part.body(1).unwrap().solid.volume().unwrap();
        let disk_cyl_face = base_part
            .body(1)
            .unwrap()
            .face_keys()
            .into_iter()
            .flatten()
            .find(|key| key.feature == 1 && key.role != "start" && key.role != "end")
            .unwrap();
        let hole_vol = std::f64::consts::PI * 9.0 * 10.0;

        let verify_two_holes = |step| {
            let part = Part::build(vec![make_disk(), make_hole(), step]).unwrap();
            assert_eq!(part.bodies.len(), 1);
            let volume = part.body(1).unwrap().solid.volume().unwrap();
            assert!((volume - (vol_one_hole - hole_vol)).abs() < 2.0);
        };
        let hole_face = base_part
            .body(1)
            .unwrap()
            .face_keys()
            .into_iter()
            .flatten()
            .find(|key| key.feature == 2)
            .unwrap();
        for object in [PatternObject::Features, PatternObject::Faces] {
            verify_two_holes(Step::Mirror(MirrorStep {
                id: 3,
                object,
                bodies: vec![],
                faces: if object == PatternObject::Faces {
                    vec![FacePick {
                        body: 1,
                        face: hole_face.clone(),
                    }]
                } else {
                    vec![]
                },
                features: if object == PatternObject::Features {
                    vec![2]
                } else {
                    vec![]
                },
                plane: MirrorPlane::Datum {
                    axis: DatumAxis::Yz,
                },
                operation: Operation::New,
                target: None,
            }));
        }
        verify_two_holes(Step::RectangularPattern(
            serde_json::from_value(serde_json::json!({
                "id": 3, "object": "features", "features": [2], "quantity1": 3, "spacing1": -18,
                "suppression": true, "suppressedIndices": [1000]
            }))
            .unwrap(),
        ));
        verify_two_holes(Step::PathPattern(PathPatternStep {
            id: 3,
            object: PatternObject::Features,
            bodies: vec![],
            faces: vec![],
            features: vec![2],
            path: vec![SweepPathItem::Sketch {
                support: None,
                plane: None,
                segments: vec![Seg2::Line {
                    a: Vec2::new(18.0, 0.0),
                    b: Vec2::new(-18.0, 0.0),
                }],
            }],
            tangent_chain: true,
            quantity: 2,
            spacing: 36.0,
            start_type: pattern_tool::PathStartType::Distance,
            start_distance: 0.0,
            start_fraction: 0.0,
            flip_direction: false,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::Identical,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
        }));

        let patterned = Part::build(vec![
            make_disk(),
            make_hole(),
            Step::CircularPattern(CircularPatternStep {
                id: 3,
                object: PatternObject::Features,
                bodies: vec![],
                faces: vec![],
                features: vec![2],
                axis: CircularAxis::Face {
                    body: 1,
                    face: disk_cyl_face,
                },
                distribution: pattern_tool::CircularDistribution::Full,
                total_angle: 180.0,
                quantity: 4,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        let vol_four_holes = patterned.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (vol_four_holes - (vol_one_hole - 3.0 * hole_vol)).abs() < 2.0,
            "expected {}, got {vol_four_holes}",
            vol_one_hole - 3.0 * hole_vol
        );
    }

    #[test]
    fn circular_pattern_boolean_operations_include_origin_on_separate_target() {
        let make_disk = || {
            Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2::circle(Vec2::new(0.0, 0.0), 30.0),
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 10.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })
        };
        // A tall pin overlapping the disk (z: 0..10) and protruding above (z: 10..20).
        let make_pin = || {
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2::circle(Vec2::new(18.0, 0.0), 3.0),
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                depth: 20.0,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
            })
        };
        let base = Part::build(vec![make_disk(), make_pin()]).unwrap();
        let disk_vol = base.body(1).unwrap().solid.volume().unwrap();
        let pin_half_vol = std::f64::consts::PI * 9.0 * 10.0;

        let run = |distribution, total_angle, quantity, operation| {
            Part::build(vec![
                make_disk(),
                make_pin(),
                Step::CircularPattern(CircularPatternStep {
                    id: 3,
                    object: PatternObject::Bodies,
                    bodies: vec![2],
                    faces: vec![],
                    features: vec![],
                    axis: CircularAxis::Global {
                        axis: GlobalAxis::Z,
                    },
                    distribution,
                    total_angle,
                    quantity,
                    suppression: false,
                    suppressed_indices: vec![],
                    operation,
                    target: Some(1),
                }),
            ])
            .unwrap()
        };

        let full_cut = run(
            pattern_tool::CircularDistribution::Full,
            180.0,
            4,
            Operation::Cut,
        );
        let full_cut_vol = full_cut.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (full_cut_vol - (disk_vol - 4.0 * pin_half_vol)).abs() < 2.0,
            "full cut expected {}, got {full_cut_vol}",
            disk_vol - 4.0 * pin_half_vol
        );

        let full_join = run(
            pattern_tool::CircularDistribution::Full,
            180.0,
            4,
            Operation::Join,
        );
        let full_join_vol = full_join.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (full_join_vol - (disk_vol + 4.0 * pin_half_vol)).abs() < 2.0,
            "full join expected {}, got {full_join_vol}",
            disk_vol + 4.0 * pin_half_vol
        );

        let full_intersect = run(
            pattern_tool::CircularDistribution::Full,
            180.0,
            4,
            Operation::Intersect,
        );
        // 4 intersected pieces + original pin body (id 2).
        assert_eq!(full_intersect.bodies.len(), 5);
        let intersect_vol: f64 = full_intersect
            .bodies
            .iter()
            .filter(|b| b.id != 2)
            .map(|b| b.solid.volume().unwrap())
            .sum();
        assert!(
            (intersect_vol - 4.0 * pin_half_vol).abs() < 2.0,
            "full intersect expected {}, got {intersect_vol}",
            4.0 * pin_half_vol
        );

        let partial_360_cut = run(
            pattern_tool::CircularDistribution::Partial,
            360.0,
            4,
            Operation::Cut,
        );
        let partial_360_vol = partial_360_cut.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (partial_360_vol - (disk_vol - 3.0 * pin_half_vol)).abs() < 2.0,
            "partial 360 cut expected {}, got {partial_360_vol}",
            disk_vol - 3.0 * pin_half_vol
        );

        let sym_360_cut = run(
            pattern_tool::CircularDistribution::Symmetric,
            360.0,
            3,
            Operation::Cut,
        );
        let sym_360_vol = sym_360_cut.body(1).unwrap().solid.volume().unwrap();
        assert!(
            (sym_360_vol - (disk_vol - 2.0 * pin_half_vol)).abs() < 2.0,
            "symmetric 360 cut expected {}, got {sym_360_vol}",
            disk_vol - 2.0 * pin_half_vol
        );
    }

    #[test]
    fn path_pattern_open_closed_orientation_start_and_booleans() {
        let make_box = |id: u32, x: f64, y: f64, w: f64, h: f64, d: f64| {
            new_solid(id, rectangle(x, y, w, h), d)
        };
        let line_path = |x0: f64, x1: f64| {
            vec![SweepPathItem::Sketch {
                support: None,
                plane: None,
                segments: vec![Seg2::Line {
                    a: Vec2::new(x0, 0.0),
                    b: Vec2::new(x1, 0.0),
                }],
            }]
        };

        // 1. Open straight line [0..50], spacing=10, qty=4, start=0 -> 4 bodies at x=0,10,20,30.
        let basic = Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            Step::PathPattern(PathPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                path: line_path(0.0, 50.0),
                tangent_chain: true,
                quantity: 4,
                spacing: 10.0,
                start_type: pattern_tool::PathStartType::Distance,
                start_distance: 0.0,
                start_fraction: 0.0,
                flip_direction: false,
                distribution: pattern_tool::PatternDirection::OneDirection,
                orientation: pattern_tool::PathOrientation::Identical,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        assert_eq!(basic.bodies.len(), 4);
        let mut xs: Vec<f64> = basic
            .bodies
            .iter()
            .map(|b| b.solid.body.bounds().unwrap().0[0])
            .collect();
        xs.sort_by(f64::total_cmp);
        for (got, exp) in xs.iter().zip([0.0, 10.0, 20.0, 30.0]) {
            assert!((got - exp).abs() < 1e-2, "expected {exp}, got {got}");
        }

        // 2. Negative spacing (-10) extrapolates linearly past start of open path (-10, -20, -30).
        let neg = Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            Step::PathPattern(PathPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                path: line_path(0.0, 50.0),
                tangent_chain: true,
                quantity: 4,
                spacing: -10.0,
                start_type: pattern_tool::PathStartType::Distance,
                start_distance: 0.0,
                start_fraction: 0.0,
                flip_direction: false,
                distribution: pattern_tool::PatternDirection::OneDirection,
                orientation: pattern_tool::PathOrientation::Identical,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        let mut neg_xs: Vec<f64> = neg
            .bodies
            .iter()
            .map(|b| b.solid.body.bounds().unwrap().0[0])
            .collect();
        neg_xs.sort_by(f64::total_cmp);
        for (got, exp) in neg_xs.iter().zip([-30.0, -20.0, -10.0, 0.0]) {
            assert!((got - exp).abs() < 1e-2, "expected {exp}, got {got}");
        }

        // 3. Fraction start (0.5 -> s0=25), qty=4, spacing=10, suppression skipping k=1:
        // k=0 stays at object center (x=0), k=1 skipped, k=2 at +20, k=3 at +30 -> 3 bodies total.
        let shifted = Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            Step::PathPattern(PathPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                path: line_path(0.0, 50.0),
                tangent_chain: true,
                quantity: 4,
                spacing: 10.0,
                start_type: pattern_tool::PathStartType::Fraction,
                start_distance: 0.0,
                start_fraction: 0.5,
                flip_direction: false,
                distribution: pattern_tool::PatternDirection::OneDirection,
                orientation: pattern_tool::PathOrientation::Identical,
                suppression: true,
                suppressed_indices: vec![1],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        assert_eq!(shifted.bodies.len(), 3);
        let mut shifted_xs: Vec<f64> = shifted
            .bodies
            .iter()
            .map(|b| b.solid.body.bounds().unwrap().0[0])
            .collect();
        shifted_xs.sort_by(f64::total_cmp);
        for (got, exp) in shifted_xs.iter().zip([0.0, 20.0, 30.0]) {
            assert!((got - exp).abs() < 1e-2, "expected {exp}, got {got}");
        }

        // 4. Quarter-circle arc radius 20 with PathDirection orientation: elongated bar rotates 90 deg at arc end!
        let arc_len = std::f64::consts::FRAC_PI_2 * 20.0;
        let arc_path = vec![SweepPathItem::Sketch {
            support: None,
            plane: None,
            segments: vec![Seg2::Arc {
                center: Vec2::new(0.0, 0.0),
                radius: 20.0,
                start: 0.0,
                sweep: std::f64::consts::FRAC_PI_2,
            }],
        }];
        // Bar at (20, 0): width 8 along X, height 2 along Y. After 90° path rotation, width becomes 2 along X, height 8 along Y!
        let oriented = Part::build(vec![
            make_box(1, 16.0, -1.0, 8.0, 2.0, 4.0),
            Step::PathPattern(PathPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                path: arc_path,
                tangent_chain: true,
                quantity: 2,
                spacing: arc_len,
                start_type: pattern_tool::PathStartType::Distance,
                start_distance: 0.0,
                start_fraction: 0.0,
                flip_direction: false,
                distribution: pattern_tool::PatternDirection::OneDirection,
                orientation: pattern_tool::PathOrientation::PathDirection,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        assert_eq!(oriented.bodies.len(), 2);
        let (bmin, bmax) = oriented.body(2).unwrap().solid.body.bounds().unwrap();
        let dx = bmax[0] - bmin[0];
        let dy = bmax[1] - bmin[1];
        assert!(
            (dx - 2.0).abs() < 0.2 && (dy - 8.0).abs() < 0.2,
            "expected rotated bar ~2x8, got {dx}x{dy}"
        );

        // 5. Closed circular path re-anchors s=0 to the closest point on the loop to the object center (0, 20, 0).
        let circle_path = vec![SweepPathItem::Sketch {
            support: None,
            plane: None,
            segments: vec![
                Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 20.0,
                    start: 0.0,
                    sweep: std::f64::consts::PI,
                },
                Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 20.0,
                    start: std::f64::consts::PI,
                    sweep: std::f64::consts::PI,
                },
            ],
        }];
        let base_top = Part::build(vec![make_box(1, -2.0, 18.0, 4.0, 4.0, 4.0)]).unwrap();
        let sampled_closed = base_top
            .sample_path(&circle_path, true, Some([0.0, 20.0, 2.0]))
            .unwrap();
        assert!(sampled_closed.closed);
        assert!(
            sampled_closed.points[0][0].abs() < 0.2
                && (sampled_closed.points[0][1] - 20.0).abs() < 0.2,
            "expected closed path s=0 near (0,20), got {:?}",
            sampled_closed.points[0]
        );
        let closed_pat = Part::build(vec![
            make_box(1, -2.0, 18.0, 4.0, 4.0, 4.0),
            Step::PathPattern(PathPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                path: circle_path,
                tangent_chain: true,
                quantity: 4,
                spacing: arc_len,
                start_type: pattern_tool::PathStartType::Distance,
                start_distance: 0.0,
                start_fraction: 0.0,
                flip_direction: false,
                distribution: pattern_tool::PatternDirection::OneDirection,
                orientation: pattern_tool::PathOrientation::Identical,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        // quantity = 4 -> 3 new bodies + 1 original = 4 bodies at (0,20), (-20,0), (0,-20), (20,0).
        assert_eq!(closed_pat.bodies.len(), 4);

        // 6. Boolean Cut on separate Target Body with quantity = 4 applies all 4 cuts (including k=0).
        let plate = make_box(1, 0.0, 0.0, 80.0, 20.0, 10.0);
        let pin = make_box(2, 5.0, 5.0, 5.0, 10.0, 10.0);
        let cut_part = Part::build(vec![
            plate,
            pin,
            Step::PathPattern(PathPatternStep {
                id: 3,
                object: PatternObject::Bodies,
                bodies: vec![2],
                faces: vec![],
                features: vec![],
                path: line_path(5.0, 75.0),
                tangent_chain: true,
                quantity: 4,
                spacing: 20.0,
                start_type: pattern_tool::PathStartType::Distance,
                start_distance: 0.0,
                start_fraction: 0.0,
                flip_direction: false,
                distribution: pattern_tool::PatternDirection::OneDirection,
                orientation: pattern_tool::PathOrientation::Identical,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::Cut,
                target: Some(1),
            }),
        ])
        .unwrap();
        // Plate volume: 80*20*10 - 4 * (5*10*10) = 16000 - 2000 = 14000
        assert!((cut_part.body(1).unwrap().solid.volume().unwrap() - 14000.0).abs() < 1e-1);

        // 7. Flip direction inverts spacing direction along the path (x=0 -> -10, -20, -30).
        let flipped = Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            Step::PathPattern(PathPatternStep {
                id: 2,
                object: PatternObject::Bodies,
                bodies: vec![1],
                faces: vec![],
                features: vec![],
                path: line_path(0.0, 50.0),
                tangent_chain: true,
                quantity: 4,
                spacing: 10.0,
                start_type: pattern_tool::PathStartType::Distance,
                start_distance: 0.0,
                start_fraction: 0.0,
                flip_direction: true,
                distribution: pattern_tool::PatternDirection::OneDirection,
                orientation: pattern_tool::PathOrientation::Identical,
                suppression: false,
                suppressed_indices: vec![],
                operation: Operation::New,
                target: None,
            }),
        ])
        .unwrap();
        let mut flipped_xs: Vec<f64> = flipped
            .bodies
            .iter()
            .map(|b| b.solid.body.bounds().unwrap().0[0])
            .collect();
        flipped_xs.sort_by(f64::total_cmp);
        for (got, exp) in flipped_xs.iter().zip([-30.0, -20.0, -10.0, 0.0]) {
            assert!(
                (got - exp).abs() < 1e-2,
                "flipped expected {exp}, got {got}"
            );
        }
    }

    #[test]
    fn scale_uniform_and_per_axis_bodies() {
        let make_box = |id: u32, x0: f64, y0: f64, w: f64, h: f64, d: f64| {
            Step::Extrusion(ExtrusionStep {
                id,
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                operation: Operation::New,
                target: None,
                depth: d,
                taper_angle: 0.0,
                reverse: false,
                extents: ExtrusionExtents::default(),
                profile: Some(Region2 {
                    outer: Loop2 {
                        segs: vec![
                            Seg2::Line {
                                a: Vec2::new(x0, y0),
                                b: Vec2::new(x0 + w, y0),
                            },
                            Seg2::Line {
                                a: Vec2::new(x0 + w, y0),
                                b: Vec2::new(x0 + w, y0 + h),
                            },
                            Seg2::Line {
                                a: Vec2::new(x0 + w, y0 + h),
                                b: Vec2::new(x0, y0 + h),
                            },
                            Seg2::Line {
                                a: Vec2::new(x0, y0 + h),
                                b: Vec2::new(x0, y0),
                            },
                        ],
                    },
                    holes: vec![],
                }),
                profiles: vec![],
                faces: vec![],
                sides: vec![],
                circular_sides: vec![],
            })
        };

        // 1. Uniform scale about a corner point (0, 0, 0) by 2x
        let uniform = Part::build(vec![
            make_box(1, 0.0, 0.0, 10.0, 20.0, 5.0),
            Step::Scale(ScaleStep {
                id: 2,
                bodies: vec![1],
                point: Some([0.0, 0.0, 0.0]),
                scale_type: scale_tool::ScaleType::Uniform,
                scale_factor: 2.0,
                x_scale: 1.0,
                y_scale: 1.0,
                z_scale: 1.0,
            }),
        ])
        .unwrap();
        let body = uniform.body(1).unwrap();
        assert!((body.solid.volume().unwrap() - 8000.0).abs() < 1e-3);
        let (min, max) = body.solid.body.bounds().unwrap();
        assert!((min[0] - 0.0).abs() < 1e-6 && (max[0] - 20.0).abs() < 1e-6);
        assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 40.0).abs() < 1e-6);
        assert!((min[2] - 0.0).abs() < 1e-6 && (max[2] - 10.0).abs() < 1e-6);
        assert!(body.solid.mesh().is_ok());

        // 2. Uniform scale about a custom anchor point (10, 0, 0) keeps x=10 fixed
        let anchored = Part::build(vec![
            make_box(1, 0.0, 0.0, 10.0, 10.0, 10.0),
            Step::Scale(ScaleStep {
                id: 2,
                bodies: vec![1],
                point: Some([10.0, 0.0, 0.0]),
                scale_type: scale_tool::ScaleType::Uniform,
                scale_factor: 0.5,
                x_scale: 1.0,
                y_scale: 1.0,
                z_scale: 1.0,
            }),
        ])
        .unwrap();
        let (min, max) = anchored.body(1).unwrap().solid.body.bounds().unwrap();
        assert!((min[0] - 5.0).abs() < 1e-6 && (max[0] - 10.0).abs() < 1e-6);
        assert!((min[1] - 0.0).abs() < 1e-6 && (max[1] - 5.0).abs() < 1e-6);
        assert!((min[2] - 0.0).abs() < 1e-6 && (max[2] - 5.0).abs() < 1e-6);

        // 3. Per-axis scale about (5, 5, 0) with (2, 0.5, 3)
        let per_axis = Part::build(vec![
            make_box(1, 0.0, 0.0, 10.0, 10.0, 10.0),
            Step::Scale(ScaleStep {
                id: 2,
                bodies: vec![1],
                point: Some([5.0, 5.0, 0.0]),
                scale_type: scale_tool::ScaleType::PerAxis,
                scale_factor: 1.0,
                x_scale: 2.0,
                y_scale: 0.5,
                z_scale: 3.0,
            }),
        ])
        .unwrap();
        let scaled = per_axis.body(1).unwrap();
        assert!((scaled.solid.volume().unwrap() - 3000.0).abs() < 1e-2);
        let (min, max) = scaled.solid.body.bounds().unwrap();
        assert!((min[0] - (-5.0)).abs() < 1e-6 && (max[0] - 15.0).abs() < 1e-6);
        assert!((min[1] - 2.5).abs() < 1e-6 && (max[1] - 7.5).abs() < 1e-6);
        assert!((min[2] - 0.0).abs() < 1e-6 && (max[2] - 30.0).abs() < 1e-6);
        assert!(scaled.solid.mesh().is_ok());
        let top_face = scaled
            .faces
            .iter()
            .flatten()
            .find(|face| face.key.role == "end")
            .expect("per-axis scaled box should retain named planar end face");
        let projection = per_axis
            .face_projection(&top_face.key)
            .expect("face projection on per-axis scaled face should succeed");
        assert!((projection.frame.origin.z - 30.0).abs() < 1e-6);

        // 4. Non-uniform scale on a cylinder (NURBS conversion) + tessellation
        let cyl_scaled = Part::build(vec![
            Step::Primitive(PrimitiveStep {
                id: 1,
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                point: Vec3::new(0.0, 0.0, 0.0),
                plane_point: None,
                point_offset: 0.0,
                operation: Operation::New,
                target: None,
                shape: crate::PrimitiveShape::Cylinder {
                    diameter: 10.0,
                    height: 10.0,
                },
            }),
            Step::Scale(ScaleStep {
                id: 2,
                bodies: vec![1],
                point: Some([0.0, 0.0, 0.0]),
                scale_type: scale_tool::ScaleType::PerAxis,
                scale_factor: 1.0,
                x_scale: 2.0,
                y_scale: 0.5,
                z_scale: 1.5,
            }),
        ])
        .unwrap();
        let cyl_body = cyl_scaled.body(1).unwrap();
        let expected_cyl_vol = std::f64::consts::PI * 25.0 * 10.0 * 2.0 * 0.5 * 1.5;
        assert!(
            (cyl_body.solid.volume().unwrap() - expected_cyl_vol).abs() < 1.0,
            "cylinder volume mismatch: got {}, expected {expected_cyl_vol}",
            cyl_body.solid.volume().unwrap()
        );
        assert!(cyl_body.solid.mesh().is_ok());

        // 5. Multi-body scale & identity scale & validation errors
        let multi = Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            make_box(2, 10.0, 0.0, 4.0, 4.0, 4.0),
            Step::Scale(ScaleStep {
                id: 3,
                bodies: vec![1, 2],
                point: Some([0.0, 0.0, 0.0]),
                scale_type: scale_tool::ScaleType::Uniform,
                scale_factor: 2.0,
                x_scale: 1.0,
                y_scale: 1.0,
                z_scale: 1.0,
            }),
        ])
        .unwrap();
        assert!((multi.body(1).unwrap().solid.volume().unwrap() - 512.0).abs() < 1e-3);
        assert!((multi.body(2).unwrap().solid.volume().unwrap() - 512.0).abs() < 1e-3);
        let (min2, max2) = multi.body(2).unwrap().solid.body.bounds().unwrap();
        assert!((min2[0] - 20.0).abs() < 1e-6 && (max2[0] - 28.0).abs() < 1e-6);

        let identity = Part::build(vec![
            make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
            Step::Scale(ScaleStep {
                id: 2,
                bodies: vec![1],
                point: Some([0.0, 0.0, 0.0]),
                scale_type: scale_tool::ScaleType::Uniform,
                scale_factor: 1.0,
                x_scale: 1.0,
                y_scale: 1.0,
                z_scale: 1.0,
            }),
        ])
        .unwrap();
        assert!((identity.body(1).unwrap().solid.volume().unwrap() - 64.0).abs() < 1e-6);

        assert!(
            Part::build(vec![
                make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
                Step::Scale(ScaleStep {
                    id: 2,
                    bodies: vec![1],
                    point: Some([0.0, 0.0, 0.0]),
                    scale_type: scale_tool::ScaleType::Uniform,
                    scale_factor: 0.0,
                    x_scale: 1.0,
                    y_scale: 1.0,
                    z_scale: 1.0,
                }),
            ])
            .is_err()
        );

        assert!(
            Part::build(vec![
                make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
                Step::Scale(ScaleStep {
                    id: 2,
                    bodies: vec![],
                    point: Some([0.0, 0.0, 0.0]),
                    scale_type: scale_tool::ScaleType::Uniform,
                    scale_factor: 2.0,
                    x_scale: 1.0,
                    y_scale: 1.0,
                    z_scale: 1.0,
                }),
            ])
            .is_err()
        );

        // 6. Default point (None) uses the bottom center of the first selected body
        let auto_point = Part::build(vec![
            make_box(1, 0.0, 0.0, 10.0, 10.0, 10.0), // bottom center: (5, 5, 0)
            make_box(2, 20.0, 0.0, 10.0, 10.0, 10.0), // [20..30]
            Step::Scale(ScaleStep {
                id: 3,
                bodies: vec![1, 2],
                point: None,
                scale_type: scale_tool::ScaleType::Uniform,
                scale_factor: 2.0,
                x_scale: 1.0,
                y_scale: 1.0,
                z_scale: 1.0,
            }),
        ])
        .unwrap();
        let (min1, max1) = auto_point.body(1).unwrap().solid.body.bounds().unwrap();
        assert!((min1[0] - (-5.0)).abs() < 1e-6 && (max1[0] - 15.0).abs() < 1e-6);
        assert!((min1[1] - (-5.0)).abs() < 1e-6 && (max1[1] - 15.0).abs() < 1e-6);
        assert!((min1[2] - 0.0).abs() < 1e-6 && (max1[2] - 20.0).abs() < 1e-6);
        // Body 2 scaled 2x about body 1's bottom center (5, 5, 0): x [20..30] -> [35..55], z [0..10] -> [0..20]
        let (min2, max2) = auto_point.body(2).unwrap().solid.body.bounds().unwrap();
        assert!((min2[0] - 35.0).abs() < 1e-6 && (max2[0] - 55.0).abs() < 1e-6);
        assert!((min2[2] - 0.0).abs() < 1e-6 && (max2[2] - 20.0).abs() < 1e-6);

        // 7. Circular/elliptical edges report exact arc centers for point picking
        let cyl_rec = cyl_scaled
            .body(1)
            .unwrap()
            .solid
            .body
            .to_record()
            .unwrap()
            .0;
        let centers: Vec<Vec3> = cyl_rec.edges.iter().filter_map(edge_arc_center).collect();
        // Also check an unscaled analytic cylinder
        let analytic_cyl = Part::build(vec![Step::Primitive(PrimitiveStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            point: Vec3::new(3.0, 4.0, 0.0),
            plane_point: None,
            point_offset: 0.0,
            operation: Operation::New,
            target: None,
            shape: crate::PrimitiveShape::Cylinder {
                diameter: 10.0,
                height: 12.0,
            },
        })])
        .unwrap();
        let analytic_rec = analytic_cyl
            .body(1)
            .unwrap()
            .solid
            .body
            .to_record()
            .unwrap()
            .0;
        let analytic_centers: Vec<Vec3> = analytic_rec
            .edges
            .iter()
            .filter_map(edge_arc_center)
            .collect();
        assert!(
            analytic_centers.len() >= 2,
            "expected top and bottom circle centers"
        );
        assert!(
            analytic_centers
                .iter()
                .any(|c| (c.x - 3.0).abs() < 1e-6 && (c.y - 4.0).abs() < 1e-6 && c.z.abs() < 1e-6)
        );
        assert!(analytic_centers.iter().any(|c| (c.x - 3.0).abs() < 1e-6
            && (c.y - 4.0).abs() < 1e-6
            && (c.z - 12.0).abs() < 1e-6));
        let _ = centers;
    }

    #[test]
    fn split_body_by_planes_and_miss_guard() {
        let box_step = |id: u32, x: f64, y: f64, w: f64, h: f64, d: f64| {
            Step::Extrusion(ExtrusionStep {
                id,
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                profile: Some(Region2 {
                    outer: Loop2 {
                        segs: vec![
                            Seg2::Line {
                                a: Vec2::new(x, y),
                                b: Vec2::new(x + w, y),
                            },
                            Seg2::Line {
                                a: Vec2::new(x + w, y),
                                b: Vec2::new(x + w, y + h),
                            },
                            Seg2::Line {
                                a: Vec2::new(x + w, y + h),
                                b: Vec2::new(x, y + h),
                            },
                            Seg2::Line {
                                a: Vec2::new(x, y + h),
                                b: Vec2::new(x, y),
                            },
                        ],
                    },
                    holes: vec![],
                }),
                depth: d,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                sides: vec![],
                circular_sides: vec![],
                reverse: false,
            })
        };

        // 1. Datum plane (YZ at x = 0) splits [-5..5] x [0..10] x [0..10] into two 500 mm^3 halves
        let datum_split = Part::build(vec![
            box_step(1, -5.0, 0.0, 10.0, 10.0, 10.0),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Datum {
                    axis: DatumAxis::Yz,
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(datum_split.bodies.len(), 2);
        let created_id = split_body_id(1, 2, 1);
        assert_eq!(datum_split.split_sources.get(&created_id), Some(&1));
        let v1 = datum_split.body(1).unwrap().solid.volume().unwrap();
        let v2 = datum_split
            .body(created_id)
            .unwrap()
            .solid
            .volume()
            .unwrap();
        assert!(
            (v1 - 500.0).abs() < 1e-3 && (v2 - 500.0).abs() < 1e-3,
            "{v1} + {v2}"
        );
        assert!(
            !datum_split
                .body(1)
                .unwrap()
                .solid
                .mesh()
                .unwrap()
                .triangles
                .is_empty()
        );
        assert!(
            !datum_split
                .body(created_id)
                .unwrap()
                .solid
                .mesh()
                .unwrap()
                .triangles
                .is_empty()
        );
        let preview_check = Part::build(vec![box_step(1, -5.0, 0.0, 10.0, 10.0, 10.0)])
            .unwrap()
            .split_body(&SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Datum {
                    axis: DatumAxis::Yz,
                },
                extend_tool: true,
            })
            .unwrap();
        assert_eq!(preview_check.seam_edges.get(&1).map(Vec::len), Some(4));
        assert_eq!(
            preview_check.seam_edges.get(&created_id).map(Vec::len),
            Some(4)
        );

        // 2. Frame plane at x = 3 splits [0..10]^3 into 300 + 700
        let frame_split = Part::build(vec![
            box_step(1, 0.0, 0.0, 10.0, 10.0, 10.0),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Frame {
                    plane: ProfilePlane::Frame(Plane {
                        origin: Vec3::new(3.0, 0.0, 0.0),
                        x: Vec3::Y,
                        y: Vec3::Z,
                    }),
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(frame_split.bodies.len(), 2);
        let mut vols: Vec<f64> = frame_split
            .bodies
            .iter()
            .map(|b| b.solid.volume().unwrap())
            .collect();
        vols.sort_by(f64::total_cmp);
        assert!(
            (vols[0] - 300.0).abs() < 1e-3 && (vols[1] - 700.0).abs() < 1e-3,
            "{vols:?}"
        );

        // 3. Missed plane must fail instead of duplicating the body
        let missed = Part::build(vec![
            box_step(1, 0.0, 0.0, 10.0, 10.0, 10.0),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Frame {
                    plane: ProfilePlane::Frame(Plane {
                        origin: Vec3::new(25.0, 0.0, 0.0),
                        x: Vec3::Y,
                        y: Vec3::Z,
                    }),
                },
                extend_tool: true,
            }),
        ]);
        assert!(missed.is_err(), "missed plane must error");
    }

    #[test]
    fn split_body_u_shape_and_own_face_extend() {
        // U-shape in XY: [0..30] x [0..20] minus [10..20] x [5..20], extruded z=0..10 (area = 600 - 150 = 450, vol = 4500)
        let u_profile = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(0.0, 0.0),
                        b: Vec2::new(30.0, 0.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(30.0, 0.0),
                        b: Vec2::new(30.0, 20.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(30.0, 20.0),
                        b: Vec2::new(20.0, 20.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(20.0, 20.0),
                        b: Vec2::new(20.0, 5.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(20.0, 5.0),
                        b: Vec2::new(10.0, 5.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(10.0, 5.0),
                        b: Vec2::new(10.0, 20.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(10.0, 20.0),
                        b: Vec2::new(0.0, 20.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(0.0, 20.0),
                        b: Vec2::new(0.0, 0.0),
                    },
                ],
            },
            holes: vec![],
        };
        let u_extrude = Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            profile: Some(u_profile),
            depth: 10.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            sides: vec![],
            circular_sides: vec![],
            reverse: false,
        });

        // Plane y = 10 cuts both arms -> 3 separate solids: base (2500) + two arm tips (1000 each)
        let u_split = Part::build(vec![
            u_extrude,
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Frame {
                    plane: ProfilePlane::Frame(Plane {
                        origin: Vec3::new(0.0, 10.0, 0.0),
                        x: Vec3::X,
                        y: Vec3::Z,
                    }),
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(u_split.bodies.len(), 3);
        let mut vols: Vec<f64> = u_split
            .bodies
            .iter()
            .map(|b| b.solid.volume().unwrap())
            .collect();
        vols.sort_by(f64::total_cmp);
        assert!(
            (vols[0] - 1000.0).abs() < 1e-2
                && (vols[1] - 1000.0).abs() < 1e-2
                && (vols[2] - 2500.0).abs() < 1e-2,
            "{vols:?}"
        );

        // L-shape in XY: [0..20]x[0..10] U [0..10]x[10..20], extruded z=0..10 (vol = 3000)
        // Inner vertical face at x = 10 (y in [10..20]) splits base into [0..10]x[0..20] (2000) + [10..20]x[0..10] (1000)
        let make_l = || {
            Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                profile: Some(Region2 {
                    outer: Loop2 {
                        segs: vec![
                            Seg2::Line {
                                a: Vec2::new(0.0, 0.0),
                                b: Vec2::new(20.0, 0.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(20.0, 0.0),
                                b: Vec2::new(20.0, 10.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(20.0, 10.0),
                                b: Vec2::new(10.0, 10.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 10.0),
                                b: Vec2::new(10.0, 20.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(10.0, 20.0),
                                b: Vec2::new(0.0, 20.0),
                            },
                            Seg2::Line {
                                a: Vec2::new(0.0, 20.0),
                                b: Vec2::new(0.0, 0.0),
                            },
                        ],
                    },
                    holes: vec![],
                }),
                depth: 10.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::New,
                target: None,
                sides: vec![],
                circular_sides: vec![],
                reverse: false,
            })
        };
        let l_base = Part::build(vec![make_l()]).unwrap();
        let body1 = l_base.body(1).unwrap();
        let (rec, _) = body1.solid.body.to_record().unwrap();
        let inner_face = body1
            .face_keys()
            .into_iter()
            .enumerate()
            .find_map(|(i, key)| {
                let (orig, normal) = surface_plane(&rec.faces[i].surface)?;
                if normal.x.abs() > 0.99 && (orig.x - 10.0).abs() < 1e-6 {
                    key
                } else {
                    None
                }
            })
            .expect("find inner x=10 face");

        // With extend_tool = true -> splits into 1000 and 2000
        let l_extended = Part::build(vec![
            make_l(),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Face {
                    body: 1,
                    face: inner_face.clone(),
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(l_extended.bodies.len(), 2);
        let mut l_vols: Vec<f64> = l_extended
            .bodies
            .iter()
            .map(|b| b.solid.volume().unwrap())
            .collect();
        l_vols.sort_by(f64::total_cmp);
        assert!(
            (l_vols[0] - 1000.0).abs() < 1e-2 && (l_vols[1] - 2000.0).abs() < 1e-2,
            "{l_vols:?}"
        );

        // With extend_tool = false -> inner face doesn't cut through base, must fail
        let l_bounded = Part::build(vec![
            make_l(),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Face {
                    body: 1,
                    face: inner_face,
                },
                extend_tool: false,
            }),
        ]);
        assert!(
            l_bounded.is_err(),
            "unextended own face should not split L-body"
        );
    }

    #[test]
    fn split_body_by_curved_faces_and_sketch_curves() {
        let make_cube = |id: u32| {
            Step::Primitive(PrimitiveStep {
                id,
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                point: Vec3::new(5.0, 5.0, 0.0),
                plane_point: None,
                point_offset: 0.0,
                operation: Operation::New,
                target: None,
                shape: crate::PrimitiveShape::Box {
                    length: 10.0,
                    width: 10.0,
                    height: 10.0,
                },
            })
        };

        // 1. Curved face: sphere inside cube splits cube into sphere + hollowed cube
        let make_sphere = || {
            Step::Primitive(PrimitiveStep {
                id: 2,
                support: None,
                plane: Some(ProfilePlane::Datum(DatumPlane {
                    axis: DatumAxis::Xy,
                    offset: 0.0,
                    z_up: false,
                })),
                point: Vec3::new(5.0, 5.0, 5.0),
                plane_point: None,
                point_offset: 0.0,
                operation: Operation::New,
                target: None,
                shape: crate::PrimitiveShape::Sphere { radius: 3.0 },
            })
        };
        let sphere_base = Part::build(vec![make_cube(1), make_sphere()]).unwrap();
        let sphere_face = sphere_base
            .body(2)
            .unwrap()
            .face_keys()
            .into_iter()
            .flatten()
            .next()
            .expect("sphere face key");
        let sphere_split = Part::build(vec![
            make_cube(1),
            make_sphere(),
            Step::SplitBody(SplitBodyStep {
                id: 3,
                bodies: vec![1],
                tool: SplitTool::Face {
                    body: 2,
                    face: sphere_face,
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(sphere_split.bodies.len(), 3); // 2 pieces of cube + original sphere
        let expected_sphere_v = 4.0 / 3.0 * std::f64::consts::PI * 27.0;
        let created_id = split_body_id(1, 3, 1);
        let mut pair = [
            sphere_split.body(1).unwrap().solid.volume().unwrap(),
            sphere_split
                .body(created_id)
                .unwrap()
                .solid
                .volume()
                .unwrap(),
        ];
        pair.sort_by(f64::total_cmp);
        assert!((pair[0] - expected_sphere_v).abs() < 0.2, "{pair:?}");
        assert!((pair[0] + pair[1] - 1000.0).abs() < 0.2, "{pair:?}");

        // 2. Sketch line (short line inside cube: extend=true succeeds, extend=false fails)
        let short_line = SplitTool::Sketch {
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            segments: vec![Seg2::Line {
                a: Vec2::new(4.0, 2.0),
                b: Vec2::new(4.0, 8.0),
            }],
        };
        let line_ext = Part::build(vec![
            make_cube(1),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: short_line.clone(),
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(line_ext.bodies.len(), 2);
        let mut lv: Vec<f64> = line_ext
            .bodies
            .iter()
            .map(|b| b.solid.volume().unwrap())
            .collect();
        lv.sort_by(f64::total_cmp);
        assert!(
            (lv[0] - 400.0).abs() < 1e-2 && (lv[1] - 600.0).abs() < 1e-2,
            "{lv:?}"
        );

        assert!(
            Part::build(vec![
                make_cube(1),
                Step::SplitBody(SplitBodyStep {
                    id: 2,
                    bodies: vec![1],
                    tool: short_line,
                    extend_tool: false,
                }),
            ])
            .is_err(),
            "short unextended sketch line should not split cube"
        );

        // 3. Sketch circle splits cube into core cylinder + outer shell
        let circle_split = Part::build(vec![
            make_cube(1),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Sketch {
                    support: None,
                    plane: Some(ProfilePlane::Datum(DatumPlane {
                        axis: DatumAxis::Xy,
                        offset: 0.0,
                        z_up: false,
                    })),
                    segments: vec![Seg2::Arc {
                        center: Vec2::new(5.0, 5.0),
                        radius: 3.0,
                        start: 0.0,
                        sweep: std::f64::consts::TAU,
                    }],
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(circle_split.bodies.len(), 2);
        let cyl_v = std::f64::consts::PI * 9.0 * 10.0;
        let mut cv: Vec<f64> = circle_split
            .bodies
            .iter()
            .map(|b| b.solid.volume().unwrap())
            .collect();
        cv.sort_by(f64::total_cmp);
        assert!(
            (cv[0] - cyl_v).abs() < 1e-2 && (cv[0] + cv[1] - 1000.0).abs() < 1e-2,
            "{cv:?}"
        );

        // 4. Open sketch arc with extend=true (tangent wings)
        let arc_split = Part::build(vec![
            make_cube(1),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Sketch {
                    support: None,
                    plane: Some(ProfilePlane::Datum(DatumPlane {
                        axis: DatumAxis::Xy,
                        offset: 0.0,
                        z_up: false,
                    })),
                    segments: vec![Seg2::Arc {
                        center: Vec2::new(5.0, 2.0),
                        radius: 3.0,
                        start: 0.4,
                        sweep: 1.5,
                    }],
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(arc_split.bodies.len(), 2);
        let av: f64 = arc_split
            .bodies
            .iter()
            .map(|b| b.solid.volume().unwrap())
            .sum();
        assert!((av - 1000.0).abs() < 1e-2, "{av}");

        // 5. Sketch cubic spline with extend=true
        let spline_split = Part::build(vec![
            make_cube(1),
            Step::SplitBody(SplitBodyStep {
                id: 2,
                bodies: vec![1],
                tool: SplitTool::Sketch {
                    support: None,
                    plane: Some(ProfilePlane::Datum(DatumPlane {
                        axis: DatumAxis::Xy,
                        offset: 0.0,
                        z_up: false,
                    })),
                    segments: vec![Seg2::Cubic {
                        p0: Vec2::new(1.0, 5.0),
                        p1: Vec2::new(4.0, 7.0),
                        p2: Vec2::new(6.0, 3.0),
                        p3: Vec2::new(9.0, 5.0),
                    }],
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(spline_split.bodies.len(), 2);
        let sv: f64 = spline_split
            .bodies
            .iter()
            .map(|b| b.solid.volume().unwrap())
            .sum();
        assert!((sv - 1000.0).abs() < 1e-2, "{sv}");

        // 6. Multiple bodies split in one step + accurate split_sources mapping
        let box2 = Step::Primitive(PrimitiveStep {
            id: 2,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            point: Vec3::new(25.0, 5.0, 0.0),
            plane_point: None,
            point_offset: 0.0,
            operation: Operation::New,
            target: None,
            shape: crate::PrimitiveShape::Box {
                length: 10.0,
                width: 10.0,
                height: 10.0,
            },
        });
        let multi = Part::build(vec![
            make_cube(1),
            box2,
            Step::SplitBody(SplitBodyStep {
                id: 3,
                bodies: vec![1, 2],
                tool: SplitTool::Frame {
                    plane: ProfilePlane::Frame(Plane {
                        origin: Vec3::new(0.0, 5.0, 0.0),
                        x: Vec3::X,
                        y: Vec3::Z,
                    }),
                },
                extend_tool: true,
            }),
        ])
        .unwrap();
        assert_eq!(multi.bodies.len(), 4);
        assert_eq!(multi.split_sources.get(&split_body_id(1, 3, 1)), Some(&1));
        assert_eq!(multi.split_sources.get(&split_body_id(2, 3, 2)), Some(&2));
    }

    #[test]
    fn extrudes_multiple_regions_with_collinear_zero_handle_cubics() {
        // Two adjacent rectangles sharing x = 10, where the shared and outer edges use
        // straight cubic Béziers with zero endpoint handles (p1 == p0, p2 == p3, or one-sided).
        let left = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(0.0, 0.0),
                        b: Vec2::new(10.0, 0.0),
                    },
                    Seg2::Cubic {
                        p0: Vec2::new(10.0, 0.0),
                        p1: Vec2::new(10.0, 0.0),
                        p2: Vec2::new(10.0, 10.0),
                        p3: Vec2::new(10.0, 10.0),
                    },
                    Seg2::Cubic {
                        p0: Vec2::new(10.0, 10.0),
                        p1: Vec2::new(7.5, 10.0),
                        p2: Vec2::new(0.0, 10.0),
                        p3: Vec2::new(0.0, 10.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(0.0, 10.0),
                        b: Vec2::new(0.0, 0.0),
                    },
                ],
            },
            holes: vec![],
        };
        let right = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(10.0, 0.0),
                        b: Vec2::new(20.0, 0.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(20.0, 0.0),
                        b: Vec2::new(20.0, 10.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(20.0, 10.0),
                        b: Vec2::new(10.0, 10.0),
                    },
                    Seg2::Cubic {
                        p0: Vec2::new(10.0, 10.0),
                        p1: Vec2::new(10.0, 10.0),
                        p2: Vec2::new(10.0, 0.0),
                        p3: Vec2::new(10.0, 0.0),
                    },
                ],
            },
            holes: vec![],
        };
        let step = Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: None,
            profiles: vec![left, right],
            faces: vec![],
            depth: 5.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        });
        let part = Part::build(vec![step]).unwrap();
        let body = part.body(1).unwrap();
        assert!(body.solid.body.is_manifold_solid().unwrap());
        assert!((body.solid.volume().unwrap() - 1000.0).abs() < 1e-3);
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
    }

    #[test]
    fn shell_inner_planar_face_axis_and_projection_point_outward() {
        let mut part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 100.0, 80.0), 20.0),
            Step::Shell(ShellStep {
                id: 2,
                target: 1,
                faces: vec![FaceKey {
                    feature: 1,
                    role: "end".into(),
                }],
                parameters: ShellParameters {
                    direction: crate::shell::ShellDirection::Inside,
                    inside_thickness: 6.0,
                    outside_thickness: 2.0,
                    tangent_chain: true,
                },
            }),
        ])
        .unwrap();
        let body = part.body(1).unwrap();
        let shelled_volume = body.solid.volume().unwrap();
        let inner_floor = body
            .face_axes
            .iter()
            .flatten()
            .find(|axis| {
                axis.planar
                    && axis.key.feature == 2
                    && axis.key.role.starts_with("axis:plane:")
                    && (axis.origin.z - 6.0).abs() < 1e-6
            })
            .expect("shell inner floor axis");
        assert!(
            inner_floor.direction.z > 0.99,
            "expected outward +Z normal, got {:?}",
            inner_floor.direction
        );
        let projection = part.face_projection(&inner_floor.key).unwrap();
        let frame_normal = cross(projection.frame.x, projection.frame.y);
        assert!(
            frame_normal.z > 0.99,
            "expected outward +Z projection frame, got {frame_normal:?}"
        );

        let inner_key = inner_floor.key.clone();
        part.apply_step(Step::Extrusion(ExtrusionStep {
            id: 3,
            support: None,
            plane: None,
            profile: None,
            profiles: vec![],
            faces: vec![inner_key],
            depth: 4.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Join,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
        }))
        .unwrap();
        let extruded_volume = part.body(1).unwrap().solid.volume().unwrap();
        let expected_added = 88.0 * 68.0 * 4.0;
        assert!(
            (extruded_volume - (shelled_volume + expected_added)).abs() < 1.0,
            "extruded_volume={extruded_volume}, expected={}",
            shelled_volume + expected_added
        );
    }

    #[test]
    fn joins_extrusion_from_shelled_floor_with_spline_corner() {
        let points = [
            Vec2::new(0.0, -4.7304664121535184e-8),
            Vec2::new(100.0, -8.754641206621576e-8),
            Vec2::new(100.0, 79.99999988541877),
            Vec2::new(0.0, 79.99999987589469),
        ];
        let profile = Region2 {
            outer: Loop2::polygon(&points),
            holes: vec![],
        };
        let Step::Extrusion(mut base) = new_solid(2, profile, 20.0) else {
            unreachable!()
        };
        base.sides = (0..points.len())
            .map(|i| Side {
                id: format!("Line-{}", i + 1),
                a: points[i],
                b: points[(i + 1) % points.len()],
            })
            .collect();
        let corner = |a: u32, b: u32| FilletEdge {
            body: 2,
            edge: EdgeKey::Faces {
                faces: [a, b].map(|side| FaceKey {
                    feature: 2,
                    role: format!("side:Line-{side}"),
                }),
            },
        };
        let floor = FaceKey {
            feature: 5,
            role: "axis:plane:14".into(),
        };
        let part = Part::build(vec![
            Step::Extrusion(base),
            Step::Chamfer(ChamferStep {
                id: 3,
                edges: vec![corner(1, 4), corner(2, 3)],
                parameters: ChamferParameters::EqualDistance { distance: 10.0 },
                tangent_chain: true,
                corner_type: ChamferCornerType::Miter,
            }),
            Step::Fillet(FilletStep {
                id: 4,
                edges: vec![corner(3, 4), corner(1, 2)],
                parameters: FilletParameters::Constant { radius: 10.0 },
                tangent_chain: true,
                corner_type: FilletCornerType::RollingBall,
            }),
            Step::Shell(ShellStep {
                id: 5,
                target: 2,
                faces: vec![FaceKey {
                    feature: 2,
                    role: "end".into(),
                }],
                parameters: ShellParameters {
                    direction: crate::shell::ShellDirection::Inside,
                    inside_thickness: 6.0,
                    outside_thickness: 2.0,
                    tangent_chain: true,
                },
            }),
        ])
        .unwrap();

        // The shell rim is 14 mm above the floor. Test below, flush, and above it.
        for (depth, expected_volume) in [
            (10.0, 133_401.297),
            (14.0, 157_141.593),
            (15.0, 163_076.666),
            (30.0, 252_102.774),
        ] {
            let bodies = part
                .extrude(ExtrusionStep {
                    id: 9,
                    support: Some(floor.clone()),
                    plane: None,
                    profile: None,
                    profiles: vec![],
                    faces: vec![floor.clone()],
                    depth,
                    taper_angle: 0.0,
                    extents: ExtrusionExtents::default(),
                    operation: Operation::Join,
                    target: Some(2),
                    reverse: false,
                    sides: vec![],
                    circular_sides: vec![],
                })
                .unwrap_or_else(|error| panic!("depth={depth}: {error}"));
            let [body] = bodies.as_slice() else {
                panic!("depth={depth}: expected one joined body")
            };
            assert_eq!(body.id, 2);
            assert!(body.solid.body.is_manifold_solid().unwrap());
            let volume = body.solid.volume().unwrap();
            assert!(
                (volume - expected_volume).abs() < 0.01,
                "depth={depth}, volume={volume}"
            );
        }
    }
    /// A grid on the 100 × 60 mm plate: cells of 12 mm, about forty, keep the kernel's
    /// booleans quick; a test that counts cells names its own size.
    fn cell_grid(extra: serde_json::Value) -> Step {
        let mut step = serde_json::json!({
            "kind": "cell_grid",
            "id": 2,
            "profiles": [rectangle(0.0, 0.0, 100.0, 60.0)],
            "shape": "hexagon",
            "cellSize": 12.0,
            "web": 1.5,
            "margin": 2.0,
        });
        for (key, value) in extra.as_object().unwrap() {
            step[key] = value.clone();
        }
        serde_json::from_value(step).unwrap()
    }

    fn cell_plan(step: &Step) -> crate::cell_grid::step::PlannedGrid {
        let Step::CellGrid(step) = step else { panic!() };
        step.plan().unwrap()
    }

    fn plate_with(grid: Step) -> Result<Part, String> {
        Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0),
            grid,
        ])
    }

    #[test]
    fn cell_grid_cuts_each_shape_through_a_plate() {
        for (shape, angle) in [
            ("hexagon", 0.0),
            ("square", 0.0),
            ("circle", 0.0),
            ("hexagon", 30.0),
            ("square", 20.0),
        ] {
            let grid = cell_grid(serde_json::json!({ "shape": shape, "angle": angle }));
            let open = cell_plan(&grid).open_area;
            let part = plate_with(grid).unwrap_or_else(|err| panic!("{shape} {angle}: {err}"));
            assert_eq!(part.bodies.len(), 1);
            let volume = part.bodies[0].solid.volume().unwrap();
            let expected = 18000.0 - 3.0 * open;
            assert!(
                (volume - expected).abs() < 1e-3 * expected,
                "{shape} {angle}: {volume} vs {expected}"
            );
            // The plate keeps its own face names through the cut.
            let keys = part.bodies[0].face_keys();
            assert!(
                keys.iter()
                    .flatten()
                    .any(|key| key.feature == 1 && key.role == "end"),
                "{shape}: {keys:?}"
            );
        }
    }

    #[test]
    fn cell_grid_keeps_out_of_profile_holes() {
        let mut field = rectangle(0.0, 0.0, 100.0, 60.0);
        field.holes.push(Loop2::circle(Vec2::new(50.0, 30.0), 12.0));
        let grid = cell_grid(serde_json::json!({ "profiles": [field] }));
        let plain = cell_plan(&cell_grid(serde_json::json!({})));
        let plan = cell_plan(&grid);
        assert!(plan.cells.len() < plain.cells.len());
        let part = plate_with(grid).unwrap();
        let volume = part.bodies[0].solid.volume().unwrap();
        let expected = 18000.0 - 3.0 * plan.open_area;
        assert!(
            (volume - expected).abs() < 1e-3 * expected,
            "{volume} vs {expected}"
        );
    }

    #[test]
    fn cell_grid_depth_and_direction() {
        let open = cell_plan(&cell_grid(serde_json::json!({}))).open_area;
        for (direction, depth, cut) in [
            ("along", 1.0, 1.0),
            ("symmetric", 1.0, 1.0),
            ("along", 5.0, 3.0),
        ] {
            let grid = cell_grid(
                serde_json::json!({ "throughAll": false, "direction": direction, "depth": depth }),
            );
            let part = plate_with(grid).unwrap_or_else(|err| panic!("{direction}: {err}"));
            let volume = part.bodies[0].solid.volume().unwrap();
            let expected = 18000.0 - cut * open;
            assert!(
                (volume - expected).abs() < 1e-3 * expected,
                "{direction} {depth}: {volume} vs {expected}"
            );
        }
        // Against the normal, the cells start at the plate's bottom and miss it.
        let grid = cell_grid(
            serde_json::json!({ "throughAll": false, "direction": "reverse", "depth": 1.0 }),
        );
        let error = plate_with(grid).err().unwrap();
        assert!(error.contains("No body"), "{error}");
        // Through all reaches the plate from a sketch plane above it.
        let above = serde_json::to_value(Plane {
            origin: Vec3::new(0.0, 0.0, 10.0),
            ..Plane::XY
        })
        .unwrap();
        let part = plate_with(cell_grid(serde_json::json!({ "plane": above }))).unwrap();
        let volume = part.bodies[0].solid.volume().unwrap();
        assert!((volume - (18000.0 - 3.0 * open)).abs() < 1.0, "{volume}");
    }

    #[test]
    fn cell_grid_cuts_only_the_chosen_bodies() {
        let steps = |targets: serde_json::Value| {
            vec![
                new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 3.0),
                new_solid(3, rectangle(60.0, 0.0, 40.0, 30.0), 3.0),
                cell_grid(
                    serde_json::json!({ "id": 4, "profiles": [rectangle(0.0, 0.0, 100.0, 30.0)], "targets": targets }),
                ),
            ]
        };
        let volumes = |part: &Part| {
            part.bodies
                .iter()
                .map(|body| body.solid.volume().unwrap())
                .collect::<Vec<_>>()
        };
        let all = volumes(&Part::build(steps(serde_json::json!([]))).unwrap());
        assert!(all.iter().all(|v| *v < 3600.0 - 1.0), "{all:?}");
        let one = volumes(&Part::build(steps(serde_json::json!([3]))).unwrap());
        assert!(
            (one[0] - 3600.0).abs() < 1e-6 && one[1] < 3600.0 - 1.0,
            "{one:?}"
        );
    }

    #[test]
    fn cell_grid_reports_bad_input() {
        let cases = [
            (serde_json::json!({ "cellSize": 200.0 }), "No cells fit"),
            (
                serde_json::json!({ "cellSize": 0.4, "web": 0.2, "margin": 0.0 }),
                "2000",
            ),
            (
                serde_json::json!({ "clip": "snap", "shape": "voronoi" }),
                "Snap",
            ),
            (
                serde_json::json!({ "suppressedCells": [[0, 0, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, -1, 0]], "cellSize": 30.0, "margin": 2.0 }),
                "suppressed",
            ),
            (serde_json::json!({ "mode": "raised" }), "Through all"),
            (
                serde_json::json!({ "shape": "polygon", "sides": 2 }),
                "sides",
            ),
            (serde_json::json!({ "cornerRadius": 7.0 }), "Corner radius"),
            (serde_json::json!({ "web": 0.0 }), "Web"),
            (serde_json::json!({ "profiles": [] }), "profile"),
            (
                serde_json::json!({ "throughAll": false, "depth": 0.0 }),
                "depth",
            ),
        ];
        for (extra, expected) in cases {
            let error = plate_with(cell_grid(extra.clone())).err().unwrap();
            assert!(error.contains(expected), "{extra}: {error}");
        }
    }

    #[test]
    fn cell_grid_snaps_and_suppresses_cells() {
        // Snap: the plate's long edges run along the hexagons' rows, so they move onto the
        // grid; fewer, whole cells along them.
        let free = cell_plan(&cell_grid(serde_json::json!({ "clip": "free" })));
        let snap = cell_plan(&cell_grid(serde_json::json!({ "clip": "snap" })));
        let inset = cell_plan(&cell_grid(
            serde_json::json!({ "clip": "snap", "snapInset": 1 }),
        ));
        assert!(snap.cells.len() < free.cells.len() && inset.cells.len() < snap.cells.len());
        assert!(inset.open_area < snap.open_area);
        // Suppressed cells leave the grid, and the preview shows them apart.
        let all = cell_plan(&cell_grid(serde_json::json!({})));
        let (first, second) = (all.keys[0], all.keys[7]);
        let grid =
            cell_grid(serde_json::json!({ "suppressedCells": [first, second, [999, 999, 0]] }));
        let fewer = cell_plan(&grid);
        assert_eq!(fewer.cells.len(), all.cells.len() - 2);
        assert!(!fewer.keys.contains(&first) && !fewer.keys.contains(&second));
        assert!(
            (all.open_area - fewer.open_area - 2.0 * all.open_area / all.cells.len() as f64).abs()
                < 1e-6
        );
        let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
        let Step::CellGrid(step) = grid else { panic!() };
        let preview = part.cell_grid_preview(&step).unwrap();
        assert_eq!(preview.count, all.cells.len() - 2);
        assert_eq!(preview.outlines.len(), all.cells.len());
        assert_eq!(preview.outline_suppressed.iter().filter(|s| **s).count(), 2);
        let dimmed: Vec<_> = preview
            .outline_cells
            .iter()
            .zip(&preview.outline_suppressed)
            .filter(|(_, s)| **s)
            .map(|(k, _)| *k)
            .collect();
        assert_eq!(dimmed, vec![first, second]);
        // The anchor: the plate's centre unless given.
        assert_eq!(preview.anchor, [50.0, 30.0, 0.0]);
        let Step::CellGrid(moved) = cell_grid(serde_json::json!({ "anchor": [10.0, 5.0] })) else {
            panic!()
        };
        assert_eq!(
            part.cell_grid_preview(&moved).unwrap().anchor,
            [10.0, 5.0, 0.0]
        );
        let volume = |grid: Step| plate_with(grid).unwrap().bodies[0].solid.volume().unwrap();
        let whole = volume(cell_grid(serde_json::json!({})));
        let less = volume(cell_grid(
            serde_json::json!({ "suppressedCells": [first, second] }),
        ));
        assert!(
            (less - whole - 2.0 * 3.0 * all.open_area / all.cells.len() as f64).abs() < 1e-3,
            "{whole} {less}"
        );
    }

    #[test]
    fn cell_grid_cuts_and_raises_sketch_cells() {
        let brick = rectangle(10.0, 4.0, 12.0, 4.0);
        let bricks = serde_json::json!({
            "shape": "sketch", "cellProfile": brick, "pitchX": 14.0, "pitchY": 6.0, "stagger": 0.5,
            "web": 1.0, "clip": "free", "cellAngle": 15.0,
        });
        // Turned 15°, 14×6 pitches are too tight: widen them.
        let error = plate_with(cell_grid(bricks.clone())).err().unwrap();
        assert!(error.contains("closer than the web"), "{error}");
        let mut bricks = bricks;
        bricks["cellAngle"] = serde_json::json!(0.0);
        let grid = cell_grid(bricks.clone());
        let plan = cell_plan(&grid);
        assert!(plan.cells.len() > 25, "{}", plan.cells.len());
        let volume = plate_with(grid).unwrap().bodies[0].solid.volume().unwrap();
        assert!(
            (volume - (18000.0 - 3.0 * plan.open_area)).abs() < 1e-2,
            "{volume}"
        );
        let mut raised = bricks.clone();
        raised["mode"] = serde_json::json!("raised");
        raised["throughAll"] = serde_json::json!(false);
        raised["depth"] = serde_json::json!(1.0);
        raised["targets"] = serde_json::json!([1]);
        let plane = serde_json::to_value(Plane {
            origin: Vec3::new(0.0, 0.0, 3.0),
            ..Plane::XY
        })
        .unwrap();
        raised["plane"] = plane;
        let grid = cell_grid(raised);
        let open = cell_plan(&grid).open_area;
        let volume = plate_with(grid).unwrap().bodies[0].solid.volume().unwrap();
        assert!((volume - (18000.0 + open)).abs() < 1e-2, "{volume}");
        // A profile with a hole, none, and Snap are refused.
        let mut holed = brick.clone();
        holed.holes.push(Loop2::circle(Vec2::new(16.0, 6.0), 1.0));
        for (extra, expected) in [
            (
                serde_json::json!({ "shape": "sketch", "cellProfile": holed, "pitchX": 14.0, "pitchY": 6.0, "web": 1.0 }),
                "holes",
            ),
            (
                serde_json::json!({ "shape": "sketch", "pitchX": 14.0, "pitchY": 6.0 }),
                "sketch profile",
            ),
            (
                serde_json::json!({ "shape": "sketch", "cellProfile": brick, "pitchX": 14.0, "pitchY": 6.0, "web": 1.0, "clip": "snap" }),
                "Snap",
            ),
            (
                serde_json::json!({ "shape": "sketch", "cellProfile": brick, "pitchX": 0.0, "pitchY": 3.0 }),
                "Pitch X",
            ),
        ] {
            let error = plate_with(cell_grid(extra.clone())).err().unwrap();
            assert!(error.contains(expected), "{extra}: {error}");
        }
    }

    /// Load test: plan, preview, build and mesh of hexagons (Whole) and Voronoi cells (Free)
    /// near 500, 1000 and the 2000-cell limit, on a plate grown to fit them, then one cell over.
    /// `cargo test --release --lib cell_grid_load -- --ignored --nocapture`; `CELL_GRID_LOAD=1000`
    /// picks the counts.
    #[test]
    #[ignore = "load test: run in release with --ignored --nocapture"]
    fn cell_grid_load() {
        use std::time::Instant;
        let counts: Vec<usize> = std::env::var("CELL_GRID_LOAD")
            .ok()
            .map(|s| s.split(',').filter_map(|c| c.trim().parse().ok()).collect())
            .unwrap_or_else(|| vec![500, 1000, 1950]);
        let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;
        let grid_on = |shape: &str, clip: &str, w: f64, h: f64| {
            serde_json::from_value::<Step>(serde_json::json!({
                "kind": "cell_grid", "id": 2, "profiles": [rectangle(0.0, 0.0, w, h)],
                "shape": shape, "clip": clip, "cellSize": 6.0, "web": 1.5, "margin": 2.0,
            }))
            .unwrap()
        };
        let cell_plan_of = |grid: &Step| {
            let Step::CellGrid(step) = grid else { panic!() };
            step.plan()
        };
        // The plate's sides, 5:3, that hold about `n` cells.
        let size_for = |shape: &str, clip: &str, n: usize| {
            let mut scale = (n as f64 / 120.0).sqrt();
            for _ in 0..6 {
                let Step::CellGrid(step) = grid_on(shape, clip, 100.0 * scale, 60.0 * scale) else {
                    panic!()
                };
                // Past the limit the plan is refused: come back under it.
                match step.plan() {
                    Ok(plan) => scale *= (n as f64 / plan.cells.len() as f64).sqrt(),
                    Err(_) => scale *= 0.99,
                }
            }
            while cell_plan_of(&grid_on(shape, clip, 100.0 * scale, 60.0 * scale)).is_err() {
                scale *= 0.99;
            }
            (100.0 * scale, 60.0 * scale)
        };
        println!("shape | clip | cells | plan | preview | build | mesh | total  [ms]");
        let shapes =
            std::env::var("CELL_GRID_LOAD_SHAPES").unwrap_or_else(|_| "hexagon,voronoi".into());
        for (shape, clip) in [("hexagon", "whole"), ("voronoi", "free")] {
            if !shapes.contains(shape) {
                continue;
            }
            for &n in &counts {
                let (w, h) = size_for(shape, clip, n);
                let grid = grid_on(shape, clip, w, h);
                let t = Instant::now();
                let plan = cell_plan(&grid);
                let plan_ms = ms(t);
                let plate =
                    Part::build(vec![new_solid(1, rectangle(0.0, 0.0, w, h), 3.0)]).unwrap();
                let Step::CellGrid(step) = &grid else {
                    panic!()
                };
                let t = Instant::now();
                let preview = plate.cell_grid_preview(step).unwrap();
                let preview_ms = ms(t);
                let t = Instant::now();
                let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, w, h), 3.0), grid])
                    .unwrap_or_else(|e| panic!("{shape} {n}: {e}"));
                let build_ms = ms(t);
                let t = Instant::now();
                crate::model::mesh_body(&part.bodies[0].solid.body).unwrap();
                let mesh_ms = ms(t);
                let volume = part.bodies[0].solid.volume().unwrap();
                let expected = w * h * 3.0 - 3.0 * preview.open_area;
                assert!(
                    (volume - expected).abs() < 1e-3 * expected,
                    "{shape} {n}: {volume} vs {expected}"
                );
                println!(
                    "{shape} | {clip} | {} | {plan_ms:.0} | {preview_ms:.0} | {build_ms:.0} | {mesh_ms:.0} | {:.0}  (large: {})",
                    plan.cells.len(),
                    preview_ms + build_ms + mesh_ms,
                    preview.large
                );
            }
            // Just over the limit: refused, before any cutting, with what to change.
            let (mut w, mut h) = size_for(shape, clip, 1950);
            let error = loop {
                (w, h) = (w * 1.005, h * 1.005);
                if let Err(error) = cell_plan_of(&grid_on(shape, clip, w, h)) {
                    break error;
                }
            };
            println!("{shape} over the limit: {error}");
            assert!(error.contains("2000"), "{error}");
        }
    }

    #[test]
    fn cell_grid_takes_a_body_face_as_its_field() {
        let top = serde_json::json!([{ "feature": 1, "role": "end" }]);
        let on_face = |extra: serde_json::Value| {
            let mut step = serde_json::json!({ "profiles": [], "faces": top });
            for (key, value) in extra.as_object().unwrap() {
                step[key] = value.clone();
            }
            cell_grid(step)
        };
        let plate = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
        let Step::CellGrid(step) = on_face(serde_json::json!({})) else {
            panic!()
        };
        let preview = plate.cell_grid_preview(&step).unwrap();
        // The top face is the field, the plate the body cut, and the grid on the face's plane.
        assert!(
            (preview.field_area - 6000.0).abs() < 1e-6,
            "{}",
            preview.field_area
        );
        assert_eq!(preview.targets, vec![1]);
        assert!(
            preview
                .outlines
                .iter()
                .flatten()
                .all(|p| (p[2] - 3.0).abs() < 1e-9)
        );
        let anchor = preview.anchor;
        assert!(
            (anchor[0] - 50.0).abs() < 1e-9
                && (anchor[1] - 30.0).abs() < 1e-9
                && (anchor[2] - 3.0).abs() < 1e-9,
            "{anchor:?}"
        );
        let volume = |grid: Step, steps: Vec<Step>| {
            let mut steps = steps;
            steps.push(grid);
            let part = Part::build(steps).unwrap();
            assert_eq!(part.bodies.len(), 1);
            part.bodies[0].solid.volume().unwrap()
        };
        let plate_steps = || vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)];
        let through = volume(on_face(serde_json::json!({})), plate_steps());
        assert!(
            (through - (18000.0 - 3.0 * preview.open_area)).abs() < 1e-2,
            "{through}"
        );
        // Not through all: against the face's normal goes into the plate, along it stands out.
        let into = volume(
            on_face(
                serde_json::json!({ "throughAll": false, "direction": "reverse", "depth": 1.0 }),
            ),
            plate_steps(),
        );
        assert!(
            (into - (18000.0 - preview.open_area)).abs() < 1e-2,
            "{into}"
        );
        let raised =
            on_face(serde_json::json!({ "mode": "raised", "throughAll": false, "depth": 2.0 }));
        let Step::CellGrid(raised_step) = &raised else {
            panic!()
        };
        let raised_open = plate.cell_grid_preview(raised_step).unwrap().open_area;
        let up = volume(raised, plate_steps());
        assert!((up - (18000.0 + 2.0 * raised_open)).abs() < 1e-2, "{up}");

        // A bore cut through the plate before the grid: the face keeps its name, and the bore is
        // a keep-out.
        let bore = || {
            Step::Extrusion(ExtrusionStep {
                id: 3,
                support: None,
                plane: None,
                profile: Some(Region2 {
                    outer: Loop2::circle(Vec2::new(50.0, 30.0), 8.0),
                    holes: vec![],
                }),
                depth: 10.0,
                profiles: vec![],
                faces: vec![],
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Cut,
                target: Some(1),
                reverse: true,
                sides: vec![],
                circular_sides: vec![],
            })
        };
        let bored = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0),
            bore(),
        ])
        .unwrap();
        let Step::CellGrid(step) = on_face(serde_json::json!({ "id": 4, "clip": "free" })) else {
            panic!()
        };
        let preview = bored.cell_grid_preview(&step).unwrap();
        let hole = std::f64::consts::PI * 64.0;
        assert!(
            (preview.field_area - (6000.0 - hole)).abs() < 1e-3,
            "{}",
            preview.field_area
        );
        let cut = volume(
            on_face(serde_json::json!({ "id": 4, "clip": "free" })),
            vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0), bore()],
        );
        assert!(
            (cut - (18000.0 - 3.0 * hole - 3.0 * preview.open_area)).abs() < 1e-1,
            "{cut}"
        );

        // A missing face, and a curved one, are refused.
        let missing = on_face(serde_json::json!({ "faces": [{ "feature": 9, "role": "end" }] }));
        let error = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0),
            missing,
        ])
        .err()
        .unwrap();
        assert!(error.contains("missing"), "{error}");
        let disc = Part::build(vec![new_solid(
            1,
            Region2 {
                outer: Loop2::circle(Vec2::new(0.0, 0.0), 20.0),
                holes: vec![],
            },
            3.0,
        )])
        .unwrap();
        let side = disc.bodies[0]
            .face_axes
            .iter()
            .flatten()
            .find(|axis| !axis.planar)
            .unwrap()
            .key
            .clone();
        let Step::CellGrid(step) = on_face(serde_json::json!({ "faces": [side] })) else {
            panic!()
        };
        let error = disc.cell_grid_preview(&step).err().unwrap();
        assert!(error.contains("planar"), "{error}");
    }

    #[test]
    fn cell_grid_preview_has_outlines_on_the_plane() {
        let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
        let Step::CellGrid(step) =
            cell_grid(serde_json::json!({ "shape": "circle", "cellSize": 6.0 }))
        else {
            panic!()
        };
        let preview = part.cell_grid_preview(&step).unwrap();
        assert_eq!(preview.count, preview.outlines.len());
        assert!(preview.count > 50 && !preview.large);
        assert_eq!(preview.targets, vec![1]);
        assert!(
            preview
                .outlines
                .iter()
                .flatten()
                .all(|p| p[2] == 0.0 && (0.0..=100.0).contains(&p[0]))
        );
        assert!(preview.open_area > 0.0 && preview.open_area < preview.field_area);
    }
    #[test]
    fn cell_grid_cuts_and_raises_voronoi_cells() {
        let top = serde_json::to_value(Plane {
            origin: Vec3::new(0.0, 0.0, 3.0),
            ..Plane::XY
        })
        .unwrap();
        // Cut plain by the raised and free cases; round corners are arcs, the slowest to cut,
        // so fewer, larger cells.
        for extra in [
            serde_json::json!({ "shape": "voronoi", "seed": 12, "irregularity": 1.0, "cornerRadius": 0.8, "cellSize": 16.0 }),
            serde_json::json!({ "shape": "voronoi", "clip": "free", "angle": 20.0 }),
            serde_json::json!({
                "shape": "voronoi", "plane": top, "mode": "raised", "throughAll": false, "depth": 2.0,
                "targets": [1],
            }),
        ] {
            let grid = cell_grid(extra.clone());
            let open = cell_plan(&grid).open_area;
            let raised = extra["mode"] == "raised";
            let part = plate_with(grid).unwrap_or_else(|err| panic!("{extra}: {err}"));
            assert_eq!(part.bodies.len(), 1);
            let volume = part.bodies[0].solid.volume().unwrap();
            let expected = if raised {
                18000.0 + 2.0 * open
            } else {
                18000.0 - 3.0 * open
            };
            assert!(
                (volume - expected).abs() < 1e-3 * expected,
                "{extra}: {volume} vs {expected}"
            );
        }
        // 6 mm cells on the plate: the WebAssembly test (tests/cell-grid.test.ts) expects the same.
        let plan = cell_plan(&cell_grid(
            serde_json::json!({ "shape": "voronoi", "cellSize": 6.0 }),
        ));
        assert_eq!(plan.cells.len(), 149);
        assert!(
            (plan.open_area - 2503.203445366).abs() < 1e-6,
            "{}",
            plan.open_area
        );
        let error = plate_with(cell_grid(
            serde_json::json!({ "shape": "voronoi", "irregularity": 1.5 }),
        ))
        .err()
        .unwrap();
        assert!(error.contains("Irregularity"), "{error}");
    }

    #[test]
    fn cell_grid_cuts_triangles_polygons_and_round_corners() {
        // Round corners are arcs, the slowest to cut: fewer, larger cells.
        for extra in [
            serde_json::json!({ "shape": "triangle" }),
            serde_json::json!({ "shape": "triangle", "angle": 15.0, "cornerRadius": 0.5, "cellSize": 20.0 }),
            serde_json::json!({ "shape": "polygon", "sides": 5 }),
            serde_json::json!({ "shape": "polygon", "sides": 8, "cornerRadius": 1.0, "cellSize": 20.0 }),
            serde_json::json!({ "shape": "hexagon", "cornerRadius": 1.5, "cellSize": 16.0 }),
        ] {
            let grid = cell_grid(extra.clone());
            let open = cell_plan(&grid).open_area;
            let part = plate_with(grid).unwrap_or_else(|err| panic!("{extra}: {err}"));
            let volume = part.bodies[0].solid.volume().unwrap();
            let expected = 18000.0 - 3.0 * open;
            assert!(
                (volume - expected).abs() < 1e-3 * expected,
                "{extra}: {volume} vs {expected}"
            );
        }
    }

    #[test]
    fn cell_grid_clips_free_at_the_outline_and_keep_outs() {
        let mut field = rectangle(0.0, 0.0, 100.0, 60.0);
        field.holes.push(Loop2::circle(Vec2::new(40.0, 30.0), 10.0));
        for (clip, keep_out, margin) in [
            ("free", "same", 2.0),
            ("free", "whole", 2.0),
            ("whole", "free", 2.0),
            ("free", "free", 0.0),
        ] {
            let grid = cell_grid(serde_json::json!({
                "profiles": [field], "clip": clip, "keepOutClip": keep_out, "margin": margin,
                "shape": "square", "angle": 10.0,
            }));
            let plan = cell_plan(&grid);
            let mut plate = field.clone();
            plate.holes.clear();
            let part = Part::build(vec![new_solid(1, plate, 3.0), grid])
                .unwrap_or_else(|err| panic!("{clip}/{keep_out}/{margin}: {err}"));
            let volume = part.bodies[0].solid.volume().unwrap();
            let expected = 18000.0 - 3.0 * plan.open_area;
            assert!(
                (volume - expected).abs() < 1e-3 * expected,
                "{clip}/{keep_out}/{margin}: {volume} vs {expected}"
            );
        }
    }

    #[test]
    fn cell_grid_raises_cells_onto_a_plate_or_as_a_body() {
        let top = serde_json::to_value(Plane {
            origin: Vec3::new(0.0, 0.0, 3.0),
            ..Plane::XY
        })
        .unwrap();
        let raised = cell_grid(serde_json::json!({
            "plane": top, "mode": "raised", "throughAll": false, "depth": 2.0, "targets": [1],
        }));
        let open = cell_plan(&raised).open_area;
        let part = plate_with(raised).unwrap();
        assert_eq!(part.bodies.len(), 1);
        let volume = part.bodies[0].solid.volume().unwrap();
        assert!((volume - (18000.0 + 2.0 * open)).abs() < 1e-2, "{volume}");
        // Symmetric about the plate's top: half sunk into it, half standing on it.
        let half = cell_grid(serde_json::json!({
            "plane": top, "mode": "raised", "throughAll": false, "depth": 1.0, "direction": "symmetric",
            "targets": [1],
        }));
        let volume = plate_with(half).unwrap().bodies[0].solid.volume().unwrap();
        assert!((volume - (18000.0 + open)).abs() < 1e-2, "{volume}");
        // One cell of its own, away from the plate, is a new body.
        let far = serde_json::to_value(Plane {
            origin: Vec3::new(0.0, 0.0, 20.0),
            ..Plane::XY
        })
        .unwrap();
        let single = cell_grid(serde_json::json!({
            "plane": far, "mode": "raised", "throughAll": false, "depth": 2.0,
            "profiles": [rectangle(0.0, 0.0, 12.0, 12.0)], "shape": "circle", "cellSize": 6.0,
        }));
        let part = plate_with(single).unwrap();
        assert_eq!(part.bodies.len(), 2);
        assert_eq!(part.bodies[1].id, 2);
        let volume = part.bodies[1].solid.volume().unwrap();
        assert!(
            (volume - 2.0 * std::f64::consts::PI * 9.0).abs() < 1e-3,
            "{volume}"
        );
        // Many cells in the air make no one solid.
        let loose = cell_grid(serde_json::json!({
            "plane": far, "mode": "raised", "throughAll": false, "depth": 2.0,
        }));
        let error = plate_with(loose).err().unwrap();
        assert!(error.contains("stand on a body"), "{error}");
        // A chosen body the cells do not touch is named.
        let apart = cell_grid(serde_json::json!({
            "plane": far, "mode": "raised", "throughAll": false, "depth": 2.0, "targets": [1],
        }));
        let error = plate_with(apart).err().unwrap();
        assert!(error.contains("do not touch"), "{error}");
    }

    #[test]
    fn cell_grid_preview_finds_the_body_raised_cells_stand_on() {
        let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
        for (z, expected) in [(3.0, vec![1]), (0.0, vec![1]), (10.0, vec![])] {
            let plane = serde_json::to_value(Plane {
                origin: Vec3::new(0.0, 0.0, z),
                ..Plane::XY
            })
            .unwrap();
            let Step::CellGrid(step) = cell_grid(serde_json::json!({
                "plane": plane, "mode": "raised", "throughAll": false, "depth": 2.0,
            })) else {
                panic!()
            };
            assert_eq!(
                part.cell_grid_preview(&step).unwrap().targets,
                expected,
                "z {z}"
            );
        }
    }

    #[test]
    #[ignore = "timing: cargo test --release --lib cell_grid_timing -- --ignored --nocapture"]
    fn cell_grid_timing() {
        let mut field = rectangle(0.0, 0.0, 100.0, 60.0);
        field.holes.push(Loop2::circle(Vec2::new(40.0, 30.0), 10.0));
        let top = serde_json::to_value(Plane {
            origin: Vec3::new(0.0, 0.0, 3.0),
            ..Plane::XY
        })
        .unwrap();
        for (name, extra) in [
            ("hexagon", serde_json::json!({})),
            ("square", serde_json::json!({ "shape": "square" })),
            ("circle", serde_json::json!({ "shape": "circle" })),
            ("triangle", serde_json::json!({ "shape": "triangle" })),
            ("polygon 8", serde_json::json!({ "shape": "polygon" })),
            (
                "polygon 8 r1",
                serde_json::json!({ "shape": "polygon", "cornerRadius": 1.0 }),
            ),
            ("hexagon r1", serde_json::json!({ "cornerRadius": 1.0 })),
            (
                "triangle r0.5",
                serde_json::json!({ "shape": "triangle", "cornerRadius": 0.5 }),
            ),
            (
                "hexagon free+hole",
                serde_json::json!({ "clip": "free", "profiles": [field] }),
            ),
            ("voronoi", serde_json::json!({ "shape": "voronoi" })),
            (
                "voronoi r1",
                serde_json::json!({ "shape": "voronoi", "cornerRadius": 1.0 }),
            ),
            (
                "voronoi 3 mm",
                serde_json::json!({ "shape": "voronoi", "cellSize": 3.0, "web": 0.8, "margin": 1.0 }),
            ),
            (
                "hexagon raised",
                serde_json::json!({ "plane": top, "mode": "raised", "throughAll": false, "depth": 2.0, "targets": [1] }),
            ),
        ] {
            let grid = cell_grid(extra);
            let started = std::time::Instant::now();
            let cells = cell_plan(&grid).cells.len();
            let planned = started.elapsed().as_secs_f64() * 1000.0;
            let started = std::time::Instant::now();
            plate_with(grid).unwrap();
            println!(
                "{name}: {cells} cells, plan {planned:.0} ms, build {:.0} ms",
                started.elapsed().as_secs_f64() * 1000.0
            );
        }
    }
}
