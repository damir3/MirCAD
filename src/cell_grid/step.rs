//! The Cell Grid timeline step: what the frontend sends, and the plan it turns into.

use serde::{Deserialize, Serialize};
use solidcore_ops::prism::segment_point;
use solidcore_record::{Plane, Region2, Seg2, Vec2, Vec3};

use super::lattice::CellShape;
use super::plan::{CellGridParams, ClipMode, MAX_CELLS, field_centroid, plan_cells};
use super::sketch_cell::SketchCell;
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

/// How cells meet the field's outline: whole cells only, cut off at it, or cut off at its
/// straight edges moved onto the grid (Snap).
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
        CellGridClip::Snap => Ok(ClipMode::Snap),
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
    #[serde(default)]
    pub profiles: Vec<Region2>,
    /// Planar body faces taken as fields: the face's outline the field, its inner loops
    /// keep-outs. They lie on the step's plane, and their bodies are cut when none is chosen.
    #[serde(default)]
    pub faces: Vec<FaceKey>,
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
    /// Snap: rows of solid rim beyond the outermost row of whole cells.
    #[serde(default)]
    pub snap_inset: u32,
    /// Cells left out, by lattice index and motif part: `[i, j, part]`.
    #[serde(default)]
    pub suppressed_cells: Vec<[i64; 3]>,
    #[serde(default = "yes")]
    pub through_all: bool,
    #[serde(default)]
    pub depth: f64,
    #[serde(default)]
    pub direction: CellGridDirection,
    /// Sketch cells: the cell's profile in its own sketch's coordinates.
    #[serde(default)]
    pub cell_profile: Option<Region2>,
    /// Sketch cells: distance between cells along a row, mm.
    #[serde(default)]
    pub pitch_x: f64,
    /// Sketch cells: distance between rows, mm.
    #[serde(default)]
    pub pitch_y: f64,
    /// Sketch cells: each row's shift along the row, in Pitch X.
    #[serde(default)]
    pub stagger: f64,
    /// Sketch cells: the cell's own turn about its centroid, degrees counter-clockwise.
    #[serde(default)]
    pub cell_angle: f64,
    /// Sketch cells: every other cell turned half a turn.
    #[serde(default)]
    pub flip: bool,
}

/// Grids above this many cells take seconds to cut; the panel warns, with an estimate.
pub const LARGE_GRID: usize = 300;

/// Rounded corners cost about four plain cells each to cut (a 100×60×3 plate of 81 rounded
/// hexagons takes 3 s against 0.8 s plain, release): they count that much against
/// [`LARGE_GRID`].
pub const ROUNDED_CELL_COST: usize = 4;

/// The planned cells of every field, in sketch coordinates.
#[derive(Clone, Debug)]
pub struct PlannedGrid {
    /// The cells to build: every planned cell but the suppressed.
    pub cells: Vec<Region2>,
    /// Each cell's `[i, j, part]`.
    pub keys: Vec<[i64; 3]>,
    /// The suppressed cells, for the preview.
    pub suppressed: Vec<(Region2, [i64; 3])>,
    /// The cells' area, the suppressed left out.
    pub open_area: f64,
    pub field_area: f64,
    /// Node `(0, 0)` of the lattice.
    pub anchor: Vec2,
}

impl CellGridStep {
    pub fn check(&self) -> Result<(), String> {
        self.clip_modes()?;
        if self.mode == CellGridMode::Raised && self.through_all {
            return Err("Raised cells need a height: turn off Through all and set Depth.".into());
        }
        if self.profiles.is_empty() {
            return Err(
                "Choose a closed sketch profile or a planar face for the cell grid.".into(),
            );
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
        let sketch = match (self.shape, &self.cell_profile) {
            (CellShape::Sketch, Some(profile)) => Some(std::sync::Arc::new(SketchCell::new(
                profile,
                self.pitch_x,
                self.pitch_y,
                self.stagger,
                self.cell_angle.to_radians(),
                self.flip,
            )?)),
            _ => None,
        };
        let params = CellGridParams {
            sketch,
            shape: self.shape,
            sides: self.sides,
            corner_radius: self.corner_radius,
            keep_out_clip,
            seed: self.seed,
            irregularity: self.irregularity,
            snap_inset: self.snap_inset,
            raised: self.mode == CellGridMode::Raised,
            cell_size: self.cell_size,
            web: self.web,
            margin: self.margin,
            angle: self.angle.to_radians(),
            anchor: Some(anchor),
            clip,
        };
        let mut grid = PlannedGrid {
            cells: Vec::new(),
            keys: Vec::new(),
            suppressed: Vec::new(),
            open_area: 0.0,
            field_area: 0.0,
            anchor,
        };
        let suppressed: std::collections::BTreeSet<[i64; 3]> =
            self.suppressed_cells.iter().copied().collect();
        for field in &self.profiles {
            let plan = plan_cells(field, &params)?;
            grid.field_area += plan.field_area;
            for cell in plan.cells {
                let key = [cell.index.0, cell.index.1, cell.part as i64];
                if suppressed.contains(&key) {
                    grid.suppressed.push((cell.region, key));
                } else {
                    grid.open_area += cell.area;
                    grid.cells.push(cell.region);
                    grid.keys.push(key);
                }
            }
            if grid.cells.len() > MAX_CELLS {
                return Err(format!(
                    "The grid has more than {MAX_CELLS} cells: enlarge Cell size or Web."
                ));
            }
        }
        if grid.cells.is_empty() {
            return Err(if grid.suppressed.is_empty() {
                "No cells fit in the profile: reduce Cell size, Web or Margin."
            } else {
                "Every cell is suppressed: select a cell to bring it back."
            }
            .into());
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
    /// Closed polylines on the sketch plane, world coordinates, first point not repeated: the
    /// cells' loops, then the suppressed cells'.
    pub outlines: Vec<Vec<[f64; 3]>>,
    /// Each outline's cell, `[i, j, part]`.
    pub outline_cells: Vec<[i64; 3]>,
    /// Whether each outline's cell is suppressed.
    pub outline_suppressed: Vec<bool>,
    /// The lattice's node `(0, 0)`, world coordinates.
    pub anchor: [f64; 3],
    pub large: bool,
    /// The cells weighted by how hard each is to cut (see [`ROUNDED_CELL_COST`]): what the
    /// panel's estimate of the build time goes by.
    pub cost: usize,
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
    let mut lines = Vec::new();
    let mut cells = Vec::new();
    let mut dimmed = Vec::new();
    let live = grid
        .cells
        .iter()
        .zip(&grid.keys)
        .map(|(r, k)| (r, *k, false));
    let off = grid.suppressed.iter().map(|(r, k)| (r, *k, true));
    for (region, key, suppressed) in live.chain(off) {
        for line in outlines(region, plane) {
            lines.push(line);
            cells.push(key);
            dimmed.push(suppressed);
        }
    }
    let anchor: Vec3 = plane.origin + plane.x * grid.anchor.x + plane.y * grid.anchor.y;
    CellGridPreview {
        count: grid.cells.len(),
        open_area: grid.open_area,
        field_area: grid.field_area,
        outlines: lines,
        outline_cells: cells,
        outline_suppressed: dimmed,
        anchor: [anchor.x, anchor.y, anchor.z],
        large: cost > LARGE_GRID,
        cost,
        targets: Vec::new(),
    }
}
