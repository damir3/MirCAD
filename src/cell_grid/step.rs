//! The Cell Grid timeline step: what the frontend sends, and the plan it turns into.

use serde::{Deserialize, Serialize};
use solidcore_ops::prism::segment_point;
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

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

/// Clip modes the frontend may name; only `whole` is built so far.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CellGridClip {
    #[default]
    Whole,
    Free,
    Snap,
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
    #[serde(default = "yes")]
    pub through_all: bool,
    #[serde(default)]
    pub depth: f64,
    #[serde(default)]
    pub direction: CellGridDirection,
}

/// Grids above this many cells take seconds to cut; the panel warns.
pub const LARGE_GRID: usize = 300;

/// The planned cells of every field, in sketch coordinates.
#[derive(Clone, Debug)]
pub struct PlannedGrid {
    pub cells: Vec<Region2>,
    pub open_area: f64,
    pub field_area: f64,
}

impl CellGridStep {
    pub fn check(&self) -> Result<(), String> {
        if self.mode != CellGridMode::Cut {
            return Err("Raised cells are not available yet: choose Cut.".into());
        }
        if self.clip != CellGridClip::Whole {
            return Err("Only Whole clipping is available yet.".into());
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

    pub fn plan(&self) -> Result<PlannedGrid, String> {
        self.check()?;
        let anchor = match self.anchor {
            Some(anchor) => anchor,
            None => fields_centroid(&self.profiles)?,
        };
        let params = CellGridParams {
            shape: self.shape,
            cell_size: self.cell_size,
            web: self.web,
            margin: self.margin,
            angle: self.angle.to_radians(),
            anchor: Some(anchor),
            clip: ClipMode::Whole,
        };
        let mut grid = PlannedGrid {
            cells: Vec::new(),
            open_area: 0.0,
            field_area: 0.0,
        };
        for field in &self.profiles {
            let plan = plan_cells(&split_long_arcs(field), &params)?;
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

/// The field with every arc past a half turn split in two: a full circle arrives as one arc,
/// which the placement test cannot probe.
fn split_long_arcs(field: &Region2) -> Region2 {
    let split = |lp: &Loop2| Loop2 {
        segs: lp
            .segs
            .iter()
            .flat_map(|seg| match *seg {
                Seg2::Arc {
                    center,
                    radius,
                    start,
                    sweep,
                } if sweep.abs() > std::f64::consts::PI => {
                    let half = sweep / 2.0;
                    vec![
                        Seg2::Arc {
                            center,
                            radius,
                            start,
                            sweep: half,
                        },
                        Seg2::Arc {
                            center,
                            radius,
                            start: start + half,
                            sweep: half,
                        },
                    ]
                }
                ref other => vec![other.clone()],
            })
            .collect(),
    };
    Region2 {
        outer: split(&field.outer),
        holes: field.holes.iter().map(split).collect(),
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

/// Sample a cell outline: lines by their ends, arcs every 15° at most.
pub fn outline(region: &Region2, plane: &Plane) -> Vec<[f64; 3]> {
    let world = |p: Vec2| {
        let w: Vec3 = plane.origin + plane.x * p.x + plane.y * p.y;
        [w.x, w.y, w.z]
    };
    let mut points = Vec::new();
    for seg in &region.outer.segs {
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

pub fn preview(grid: &PlannedGrid, plane: &Plane) -> CellGridPreview {
    CellGridPreview {
        count: grid.cells.len(),
        open_area: grid.open_area,
        field_area: grid.field_area,
        outlines: grid.cells.iter().map(|cell| outline(cell, plane)).collect(),
        large: grid.cells.len() > LARGE_GRID,
        targets: Vec::new(),
    }
}
