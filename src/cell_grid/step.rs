//! The Cell Grid timeline step: what the frontend sends, and the plan it turns into.

use serde::{Deserialize, Serialize};
use solidcore_ops::prism::segment_point;
use solidcore_record::{Plane, Region2, Seg2, Vec2, Vec3};

use super::lattice::CellShape;
use super::plan::{CellGridParams, ClipMode, MAX_CELLS, field_centroid, plan_cells};
use crate::timeline::{BodyId, FaceKey, ProfilePlane};

/// How far the cells go from the sketch plane when they do not go through all.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CellGridDirection {
    /// From the sketch plane along its normal.
    #[default]
    Along,
    /// From the sketch plane against its normal.
    Reverse,
    /// The depth on each side of the sketch plane.
    Symmetric,
}

/// How cells meet the field's outline: whole cells only, or cut off at it. Snap is not built
/// yet and is refused.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CellGridClip {
    #[default]
    Whole,
    Free,
    Snap,
}

/// How cells meet the keep-outs: as at the outline, or their own way.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CellGridKeepOutClip {
    #[default]
    Same,
    Whole,
    Free,
    Snap,
}

fn clip_mode(clip: CellGridClip) -> Result<ClipMode, String> {
    match clip {
        CellGridClip::Whole => Ok(ClipMode::Whole),
        CellGridClip::Free => Ok(ClipMode::Free),
        CellGridClip::Snap => {
            Err("Snap clipping is not available yet: choose Whole or Free.".into())
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CellGridMode {
    #[default]
    Cut,
    Raised,
}

fn yes() -> bool {
    true
}

fn eight() -> u32 {
    8
}

fn irregular() -> f64 {
    0.7
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CellGridStep {
    pub id: u32,
    #[serde(default)]
    pub support: Option<FaceKey>,
    #[serde(default)]
    pub plane: Option<ProfilePlane>,
    /// Fields in sketch coordinates: outer loop the field, holes keep-outs.
    pub profiles: Vec<Region2>,
    /// Bodies to cut; every body the cells reach when empty.
    #[serde(default)]
    pub targets: Vec<BodyId>,
    #[serde(default)]
    pub mode: CellGridMode,
    pub shape: CellShape,
    /// The polygon's sides.
    #[serde(default = "eight")]
    pub sides: u32,
    /// Fillet radius at the corners of polygonal cells.
    #[serde(default)]
    pub corner_radius: f64,
    /// Voronoi cells: which random layout.
    #[serde(default)]
    pub seed: u32,
    /// Voronoi cells: how far sites stray from the regular grid, 0…1.
    #[serde(default = "irregular")]
    pub irregularity: f64,
    pub cell_size: f64,
    pub web: f64,
    #[serde(default)]
    pub margin: f64,
    /// Lattice rotation, degrees counter-clockwise.
    #[serde(default)]
    pub angle: f64,
    /// Lattice origin in sketch coordinates; the fields' centroid when absent.
    #[serde(default)]
    pub anchor: Option<Vec2>,
    #[serde(default)]
    pub clip: CellGridClip,
    #[serde(default)]
    pub keep_out_clip: CellGridKeepOutClip,
    #[serde(default = "yes")]
    pub through_all: bool,
    #[serde(default)]
    pub depth: f64,
    #[serde(default)]
    pub direction: CellGridDirection,
}

/// Grids above this many cells take seconds to cut; the panel warns.
pub const LARGE_GRID: usize = 300;

/// Rounded corners cost about four plain cells each to cut (a 100×60×3 plate of 81 rounded
/// hexagons takes 3 s against 0.8 s plain, release): they count that much against
/// [`LARGE_GRID`].
pub const ROUNDED_CELL_COST: usize = 4;

/// The planned cells of every field, in sketch coordinates.
#[derive(Clone, Debug)]
pub struct PlannedGrid {
    pub cells: Vec<Region2>,
    pub open_area: f64,
    pub field_area: f64,
}

impl CellGridStep {
    pub fn check(&self) -> Result<(), String> {
        self.clip_modes()?;
        if self.mode == CellGridMode::Raised && self.through_all {
            return Err("Raised cells need a height: turn off Through all and set Depth.".into());
        }
        if self.profiles.is_empty() {
            return Err("Choose a closed sketch profile for the cell grid.".into());
        }
        if self.support.is_some() && self.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        if !self.through_all && !(self.depth.is_finite() && self.depth > 0.0) {
            return Err("The cell depth must be greater than zero.".into());
        }
        Ok(())
    }

    /// The planner's clip modes at the outline and at the keep-outs.
    pub fn clip_modes(&self) -> Result<(ClipMode, ClipMode), String> {
        let clip = clip_mode(self.clip)?;
        let keep_out = match self.keep_out_clip {
            CellGridKeepOutClip::Same => clip,
            CellGridKeepOutClip::Whole => ClipMode::Whole,
            CellGridKeepOutClip::Free => ClipMode::Free,
            CellGridKeepOutClip::Snap => clip_mode(CellGridClip::Snap)?,
        };
        Ok((clip, keep_out))
    }

    pub fn plan(&self) -> Result<PlannedGrid, String> {
        self.check()?;
        let anchor = match self.anchor {
            Some(anchor) => anchor,
            None => fields_centroid(&self.profiles)?,
        };
        let (clip, keep_out_clip) = self.clip_modes()?;
        let params = CellGridParams {
            shape: self.shape,
            sides: self.sides,
            corner_radius: self.corner_radius,
            keep_out_clip,
            seed: self.seed,
            irregularity: self.irregularity,
            cell_size: self.cell_size,
            web: self.web,
            margin: self.margin,
            angle: self.angle.to_radians(),
            anchor: Some(anchor),
            clip,
        };
        let mut grid = PlannedGrid {
            cells: Vec::new(),
            open_area: 0.0,
            field_area: 0.0,
        };
        for field in &self.profiles {
            let plan = plan_cells(field, &params)?;
            grid.open_area += plan.open_area;
            grid.field_area += plan.field_area;
            grid.cells
                .extend(plan.cells.into_iter().map(|cell| cell.region));
            if grid.cells.len() > MAX_CELLS {
                return Err(format!(
                    "The grid has more than {MAX_CELLS} cells: enlarge Cell size or Web."
                ));
            }
        }
        if grid.cells.is_empty() {
            return Err("No cells fit in the profile: reduce Cell size, Web or Margin.".into());
        }
        Ok(grid)
    }

    /// The tool's span along the plane's normal, unless it goes through all.
    pub fn span(&self) -> Option<(f64, f64)> {
        if self.through_all {
            return None;
        }
        Some(match self.direction {
            CellGridDirection::Along => (0.0, self.depth),
            CellGridDirection::Reverse => (-self.depth, 0.0),
            CellGridDirection::Symmetric => (-self.depth, self.depth),
        })
    }
}

/// The area-weighted centroid of several fields.
fn fields_centroid(fields: &[Region2]) -> Result<Vec2, String> {
    let (mut area, mut x, mut y) = (0.0, 0.0, 0.0);
    for field in fields {
        let a = solidcore_ops::prism::region_area(field)
            .map_err(|e| format!("Measure cell grid field: {e}"))?
            .value
            .abs();
        let c = field_centroid(field);
        area += a;
        x += a * c.x;
        y += a * c.y;
    }
    if area <= 0.0 || !x.is_finite() || !y.is_finite() {
        return Err("The cell grid profile has no area.".into());
    }
    Ok(Vec2::new(x / area, y / area))
}

/// What the panel shows while the grid is edited: outlines, no solid.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CellGridPreview {
    pub count: usize,
    pub open_area: f64,
    pub field_area: f64,
    /// Closed polylines on the sketch plane, world coordinates, first point not repeated.
    pub outlines: Vec<Vec<[f64; 3]>>,
    pub large: bool,
    /// The bodies the grid cuts: those chosen, or every body under it.
    pub targets: Vec<BodyId>,
}

/// Sample each loop of a cell (a clipped cell may have holes): lines by their ends, arcs every
/// 15° at most.
pub fn outlines(region: &Region2, plane: &Plane) -> Vec<Vec<[f64; 3]>> {
    region.loops().map(|lp| outline(lp, plane)).collect()
}

fn outline(lp: &solidcore_record::Loop2, plane: &Plane) -> Vec<[f64; 3]> {
    let world = |p: Vec2| {
        let w: Vec3 = plane.origin + plane.x * p.x + plane.y * p.y;
        [w.x, w.y, w.z]
    };
    let mut points = Vec::new();
    for seg in &lp.segs {
        let steps = match seg {
            Seg2::Arc { sweep, .. } => ((sweep.abs() / 15f64.to_radians()).ceil() as usize).max(2),
            _ => 1,
        };
        for k in 0..steps {
            points.push(world(segment_point(seg, k as f64 / steps as f64)));
        }
    }
    points
}

pub fn preview(grid: &PlannedGrid, plane: &Plane, rounded: bool) -> CellGridPreview {
    let cost = grid.cells.len() * if rounded { ROUNDED_CELL_COST } else { 1 };
    CellGridPreview {
        count: grid.cells.len(),
        open_area: grid.open_area,
        field_area: grid.field_area,
        outlines: grid
            .cells
            .iter()
            .flat_map(|cell| outlines(cell, plane))
            .collect(),
        large: cost > LARGE_GRID,
        targets: Vec::new(),
    }
}
