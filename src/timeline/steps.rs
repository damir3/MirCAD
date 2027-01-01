//! The steps a timeline is made of, and the keys they use to refer to geometry.

use std::cmp::Ordering;
use std::hash::{Hash, Hasher};

use serde::{Deserialize, Serialize};
use solidcore_record::{Plane, Region2, Seg2, Vec3};

use crate::cell_grid::step::CellGridStep;
use crate::chamfer::{ChamferCornerType, ChamferParameters};
use crate::draft::DraftStep;
use crate::emboss::EmbossAlignment;
use crate::fillet::{FilletCornerType, FilletParameters};
use crate::hole::HoleStep;
use crate::mirror::MirrorStep;
use crate::move_copy::MoveStep;
use crate::pattern::{CircularPatternStep, PathPatternStep, RectangularPatternStep};
use crate::primitive::{PipeStep, PrimitiveStep};
use crate::remove::RemoveStep;
use crate::scale::ScaleStep;
use crate::sheet_metal::bend::BendSizes;
use crate::sheet_metal::cross_slot::CrossSlotSizes;
use crate::sheet_metal::flange::FlangeSizes;
use crate::sheet_metal::tab_slot::TabSlotSizes;
use crate::shell::ShellParameters;
use crate::split_body::{SplitBodyStep, SplitTool};
use crate::thread::ThreadOperation;

use super::BodyId;
use super::math::{cross, dot, magnitude};
use super::profile::{CircularSide, CurveSide, Side};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct FaceKey {
    pub feature: u32,
    pub role: String,
    #[serde(default, skip_serializing_if = "Beside::is_unknown")]
    pub place: Beside<FacePlace>,
}

/// An edge, identified by its adjacent faces, by its face and its place on it where only one
/// face uses it (a border of a surface), or by its operation and topology.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EdgeKey {
    Faces {
        faces: [FaceKey; 2],
    },
    Border {
        face: FaceKey,
        border: String,
    },
    Topology {
        feature: u32,
        signature: String,
        index: usize,
        /// Where the middle of the edge was when it was named, in its part. It finds the edge
        /// again when another version of the kernel lists the topology of the same shape in
        /// another order (see `edge_key_index`).
        #[serde(default, skip_serializing_if = "Beside::is_unknown")]
        middle: Beside<[f64; 3]>,
    },
}

/// What is kept beside a name and is no part of it: names are equal whatever it is.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Beside<T>(pub Option<T>);

/// What a face named by its number was when it was named: the topology it was counted in, and the
/// mean of the middles of its edges, in its part. They find the face again when that topology is
/// no longer made (see `ModelBody::find_face`).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FacePlace {
    pub topology: String,
    pub middle: [f64; 3],
}

impl<T> Beside<T> {
    fn is_unknown(&self) -> bool {
        self.0.is_none()
    }
}

impl<T> Default for Beside<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<T> PartialEq for Beside<T> {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

impl<T> Eq for Beside<T> {}

impl<T> PartialOrd for Beside<T> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl<T> Ord for Beside<T> {
    fn cmp(&self, _: &Self) -> Ordering {
        Ordering::Equal
    }
}

impl<T> Hash for Beside<T> {
    fn hash<H: Hasher>(&self, _: &mut H) {}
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

#[derive(Deserialize)]
pub struct ShellStep {
    pub id: u32,
    pub target: BodyId,
    #[serde(default)]
    pub faces: Vec<FaceKey>,
    #[serde(flatten)]
    pub parameters: ShellParameters,
}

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
    pub(super) fn frame(self) -> Result<Plane, String> {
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
    pub(super) fn frame(self) -> Result<Plane, String> {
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
    /// The other sketch curves of the profiles, as splines and ellipses, to name the faces
    /// made from them.
    #[serde(default)]
    pub curve_sides: Vec<CurveSide>,
}

/// A surface raised straight over sketch curves that join end to end, open or closed.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceExtrusionStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    pub curves: Vec<CurveSide>,
    pub depth: f64,
    #[serde(default)]
    pub direction: ExtrudeDirection,
    #[serde(default)]
    pub depth2: f64,
    #[serde(default)]
    pub offset: f64,
    #[serde(default)]
    pub reverse: bool,
}

/// A sheet bent along sketch lines and arcs that join end to end in an open chain.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContourFlangeStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    pub curves: Vec<CurveSide>,
    pub thickness: f64,
    /// The inner radius of the bend each corner gets. Arcs keep their own.
    pub radius: f64,
    /// How far the sheet goes along the normal of the sketch.
    pub length: f64,
    /// Half of the length goes to each side of the sketch.
    #[serde(default)]
    pub symmetric: bool,
    /// Lays the sheet on the right of the chain, as its first curve runs, and not on the left.
    #[serde(default)]
    pub flip_side: bool,
    #[serde(default)]
    pub reverse: bool,
}

/// Walls bent up from straight edges of sheets.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlangeStep {
    pub id: u32,
    pub edges: Vec<FilletEdge>,
    /// Turns the walls to the other side of the sheet.
    #[serde(default)]
    pub flip: bool,
    #[serde(flatten)]
    pub sizes: FlangeSizes,
}

/// Tabs on edges of sheets, and the slots they go through in the walls those face.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSlotStep {
    pub id: u32,
    pub joints: Vec<TabJoint>,
    #[serde(flatten)]
    pub sizes: TabSlotSizes,
}

#[derive(Clone, Deserialize)]
pub struct TabJoint {
    /// An edge between a large face of the sheet and its narrow side.
    pub edge: FilletEdge,
    /// The face of the wall, or none to take the nearest one that the edge faces.
    #[serde(default)]
    pub wall: Option<FacePick>,
}

/// Sheets that cross, each slotted half way so that one goes into the other.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossSlotStep {
    pub id: u32,
    pub bodies: Vec<BodyId>,
    #[serde(flatten)]
    pub sizes: CrossSlotSizes,
}

/// A flat wall of a sheet bent along a sketch line on it.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BendStep {
    pub id: u32,
    /// The sheet, or none to look for the one the line is on.
    #[serde(default)]
    pub body: Option<BodyId>,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    /// The line.
    pub curves: Vec<CurveSide>,
    #[serde(flatten)]
    pub sizes: BendSizes,
}

/// A sheet laid flat beside the model, as a body of its own.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlatPatternStep {
    pub id: u32,
    /// The flat face that stays as it is.
    pub face: FacePick,
    /// Where across the thickness of a bend the sheet keeps its length, from its inner side.
    pub k_factor: f64,
    /// Moves it along the axes of the face from where it goes by itself.
    #[serde(default)]
    pub offset: [f64; 2],
}

/// Bends of a sheet laid flat where it is.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnfoldStep {
    pub id: u32,
    /// The flat face that stays as it is.
    pub face: FacePick,
    /// A face of each bend to lay flat, or none for all of them.
    pub bends: Option<Vec<FacePick>>,
    /// As that of a Flat Pattern.
    pub k_factor: f64,
}

/// A sheet bent back as it was before an Unfold.
#[derive(Clone, Deserialize)]
pub struct RefoldStep {
    pub id: u32,
    /// The Unfold.
    pub unfold: u32,
}

/// A surface that curves joined end to end sweep about an axis: sketch curves, about an axis
/// in their plane, or edges and splines in space, about any axis.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceRevolutionStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    #[serde(default)]
    pub curves: Vec<CurveSide>,
    /// In place of `curves`: body edges and splines in space.
    #[serde(default)]
    pub profile: Vec<SurfaceCurve>,
    pub axis: RevolutionAxis,
    pub start_angle: f64,
    pub sweep_angle: f64,
}

/// A sketch curve, an edge, or a spatial spline that a surface is made from.
#[derive(Clone, Deserialize)]
pub struct SurfaceCurve {
    /// Names the input curve. A body's edge names itself.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(flatten)]
    pub curve: SweepPathItem,
}

/// How a patch meets the face at one of its sides.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PatchContinuity {
    /// It only touches the face.
    #[default]
    G0,
    /// It leaves the face tangent to it.
    G1,
    /// It leaves the face with its curvature too.
    G2,
}

/// One curve round a patch.
#[derive(Deserialize)]
pub struct PatchCurve {
    #[serde(flatten)]
    pub curve: SurfaceCurve,
    #[serde(default)]
    pub continuity: PatchContinuity,
    /// How far a patch that leaves a face smoothly runs on before it turns.
    #[serde(default = "default_one")]
    pub weight: f64,
}

/// A surface that closes a loop of curves.
#[derive(Deserialize)]
pub struct PatchStep {
    pub id: u32,
    pub boundary: Vec<PatchCurve>,
}

/// Where the strip of a [`RuledStep`] goes from an edge.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RuledMode {
    /// Square to the face beside the edge.
    Normal,
    /// Past the edge, on from the face beside it.
    Tangent,
    /// Along an axis.
    Direction,
}

/// A surface of straight lines from edges and curves.
#[derive(Deserialize)]
pub struct RuledStep {
    pub id: u32,
    pub edges: Vec<SurfaceCurve>,
    pub mode: RuledMode,
    pub distance: f64,
    /// Turns the lines about the edge, in degrees.
    #[serde(default)]
    pub angle: f64,
    /// Goes by the other face of an edge that has two.
    #[serde(default)]
    pub alternate: bool,
    #[serde(default)]
    pub axis: Option<RevolutionAxis>,
}

/// One section of a [`SurfaceLoftStep`]: curves that join end to end, open or closed.
#[derive(Deserialize)]
pub struct SurfaceSection {
    pub curves: Vec<SurfaceCurve>,
}

/// A surface through sections, one after another.
#[derive(Deserialize)]
pub struct SurfaceLoftStep {
    pub id: u32,
    pub profiles: Vec<SurfaceSection>,
    #[serde(default)]
    pub rails: Vec<SweepPathItem>,
}

/// A surface that sketch curves, or edges and splines, that join end to end sweep along a path.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceSweepStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    #[serde(default)]
    pub curves: Vec<CurveSide>,
    /// In place of `curves`: body edges and splines in space.
    #[serde(default)]
    pub profile: Vec<SurfaceCurve>,
    pub path: Vec<SweepPathItem>,
    #[serde(default = "default_true")]
    pub chain_selection: bool,
    #[serde(default)]
    pub orientation: SweepOrientation,
    #[serde(default)]
    pub twist: f64,
    #[serde(default = "default_one")]
    pub end_scale: f64,
}

/// Surfaces joined along edges that meet within `tolerance`.
#[derive(Deserialize)]
pub struct StitchStep {
    pub id: u32,
    pub bodies: Vec<BodyId>,
    pub tolerance: f64,
}

/// Faces taken off their bodies, and bodies taken apart into faces, each a surface of its own.
#[derive(Deserialize)]
pub struct UnstitchStep {
    pub id: u32,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
}

/// Surfaces turned over.
#[derive(Deserialize)]
pub struct ReverseNormalStep {
    pub id: u32,
    pub bodies: Vec<BodyId>,
}

/// Whole surfaces and faces of bodies given a thickness: along their normals, or against them
/// when it is below zero.
#[derive(Deserialize)]
pub struct ThickenStep {
    pub id: u32,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    pub thickness: f64,
    /// Half of the thickness to each side.
    #[serde(default)]
    pub symmetric: bool,
    pub operation: Operation,
    pub target: Option<BodyId>,
}

/// What encloses the spaces of a [`BoundaryFillStep`]: a surface or a solid, or a plane without
/// an end.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum FillTool {
    Body { body: BodyId },
    Datum { axis: DatumAxis },
    Frame { plane: ProfilePlane },
}

/// A space the tools enclose. It is found again by the faces it lies between, and among those
/// alike by a point inside it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CellPick {
    pub faces: Vec<String>,
    pub point: [f64; 3],
}

/// Solids out of the spaces that tools enclose together.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryFillStep {
    pub id: u32,
    pub tools: Vec<FillTool>,
    #[serde(default)]
    pub cells: Vec<CellPick>,
    pub operation: Operation,
    #[serde(default)]
    pub target: Option<BodyId>,
    /// Whether the bodies among the tools are used up.
    #[serde(default)]
    pub remove_tools: bool,
}

/// A piece the tool cuts off a surface. It is found again by the faces it is made of and the
/// open edges it reaches, and among those alike by the point nearest to it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RegionPick {
    pub faces: Vec<FaceKey>,
    pub borders: Vec<BorderKey>,
    pub point: [f64; 3],
}

/// An open edge by its face and its place on it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct BorderKey {
    pub face: FaceKey,
    pub border: String,
}

/// A surface cut by a tool, and pieces of it taken away.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrimStep {
    pub id: u32,
    pub target: BodyId,
    pub tool: SplitTool,
    /// Runs a face or a sketch curve on past its ends, so that it cuts right across.
    #[serde(default)]
    pub extend_tool: bool,
    #[serde(default)]
    pub remove: Vec<RegionPick>,
}

/// How a surface goes on past its open edges.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExtendMode {
    /// As the surface itself goes on.
    Natural,
    /// Straight on, tangent to it.
    Tangent,
    /// Square to it.
    Perpendicular,
}

/// Surfaces continued past open edges.
#[derive(Deserialize)]
pub struct ExtendStep {
    pub id: u32,
    pub edges: Vec<FilletEdge>,
    pub mode: ExtendMode,
    /// Square to the surface it may be below zero, for the other side.
    pub distance: f64,
}

/// Which edges Untrim takes away.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UntrimMode {
    All,
    /// The holes.
    Internal,
    /// The outline.
    External,
    /// The holes the chosen edges lie on.
    Manual,
}

/// Surfaces with their holes filled and their outlines taken back to where the surface ends.
#[derive(Deserialize)]
pub struct UntrimStep {
    pub id: u32,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    pub mode: UntrimMode,
    #[serde(default)]
    pub edges: Vec<FilletEdge>,
}

/// New surfaces at a distance from whole surfaces and faces of bodies.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OffsetSurfaceStep {
    pub id: u32,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    /// Along the normals, or against them when it is below zero. At zero it copies them.
    pub distance: f64,
    #[serde(default)]
    pub tangent_chain: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbossEffect {
    /// Raise the profiles from the face.
    #[default]
    Emboss,
    /// Sink them into it.
    Deboss,
}

/// Sketch profiles laid on flat, cylindrical or conical faces, their lengths kept, and raised
/// from them or sunk into them.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbossStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    pub profiles: Vec<Region2>,
    pub target: BodyId,
    /// The faces of the target the profiles go on, where they run smoothly into one another.
    pub faces: Vec<FaceKey>,
    /// Go on over every face that runs smoothly into these.
    #[serde(default)]
    pub tangent_chain: bool,
    #[serde(default)]
    pub effect: EmbossEffect,
    /// Square to the face; below zero it turns the effect round.
    pub depth: f64,
    #[serde(flatten)]
    pub alignment: EmbossAlignment,
    #[serde(default)]
    pub sides: Vec<Side>,
    #[serde(default)]
    pub circular_sides: Vec<CircularSide>,
    #[serde(default)]
    pub curve_sides: Vec<CurveSide>,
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

#[derive(Clone, Deserialize)]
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
    #[serde(default)]
    pub rails: Vec<SweepPathItem>,
    pub operation: Operation,
    pub target: Option<BodyId>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SweepOrientation {
    #[default]
    Parallel,
    Perpendicular,
}

#[derive(Clone, Deserialize)]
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
    /// A spline in space: cubic Bezier segments end to end, each by its four control points.
    Space {
        segments: Vec<[[f64; 3]; 4]>,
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
    #[serde(rename = "contour_flange")]
    ContourFlange(ContourFlangeStep),
    Flange(FlangeStep),
    #[serde(rename = "tab_slot")]
    TabSlot(TabSlotStep),
    #[serde(rename = "cross_slot")]
    CrossSlot(CrossSlotStep),
    Bend(BendStep),
    #[serde(rename = "flat_pattern")]
    FlatPattern(FlatPatternStep),
    Unfold(UnfoldStep),
    Refold(RefoldStep),
    #[serde(rename = "surface_extrusion")]
    SurfaceExtrusion(SurfaceExtrusionStep),
    #[serde(rename = "surface_revolution")]
    SurfaceRevolution(SurfaceRevolutionStep),
    Patch(PatchStep),
    Ruled(RuledStep),
    #[serde(rename = "surface_loft")]
    SurfaceLoft(SurfaceLoftStep),
    #[serde(rename = "surface_sweep")]
    SurfaceSweep(SurfaceSweepStep),
    Stitch(StitchStep),
    Unstitch(UnstitchStep),
    #[serde(rename = "reverse_normal")]
    ReverseNormal(ReverseNormalStep),
    Thicken(ThickenStep),
    Trim(TrimStep),
    #[serde(rename = "boundary_fill")]
    BoundaryFill(BoundaryFillStep),
    Extend(ExtendStep),
    Untrim(UntrimStep),
    #[serde(rename = "offset_surface")]
    OffsetSurface(OffsetSurfaceStep),
    Emboss(EmbossStep),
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
    pub(super) fn id(&self) -> u32 {
        match self {
            Self::NativeImport { id, .. } => *id,
            Self::Extrusion(step) => step.id,
            Self::ContourFlange(step) => step.id,
            Self::Flange(step) => step.id,
            Self::TabSlot(step) => step.id,
            Self::CrossSlot(step) => step.id,
            Self::Bend(step) => step.id,
            Self::FlatPattern(step) => step.id,
            Self::Unfold(step) => step.id,
            Self::Refold(step) => step.id,
            Self::SurfaceExtrusion(step) => step.id,
            Self::SurfaceRevolution(step) => step.id,
            Self::Patch(step) => step.id,
            Self::Ruled(step) => step.id,
            Self::SurfaceLoft(step) => step.id,
            Self::SurfaceSweep(step) => step.id,
            Self::Stitch(step) => step.id,
            Self::Unstitch(step) => step.id,
            Self::ReverseNormal(step) => step.id,
            Self::Thicken(step) => step.id,
            Self::Trim(step) => step.id,
            Self::BoundaryFill(step) => step.id,
            Self::Extend(step) => step.id,
            Self::Untrim(step) => step.id,
            Self::OffsetSurface(step) => step.id,
            Self::Emboss(step) => step.id,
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

fn default_true() -> bool {
    true
}

fn default_one() -> f64 {
    1.0
}

pub(super) fn one() -> usize {
    1
}
