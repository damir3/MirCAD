//! Cell Grid on the bodies of a part.

use std::collections::HashSet;

use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::history::{Made, recorded_into};
use solidcore_ops::prism::EXTRUDE_TOLERANCE;
use solidcore_ops::{Body, BooleanOp, Error};
#[cfg(any(test, target_arch = "wasm32"))]
use solidcore_record::Seg2;
use solidcore_record::{Plane, Region2, Vec3};

use crate::cell_grid::build::{Joining, batch_prisms};
use crate::cell_grid::lattice::CellShape;
use crate::cell_grid::step::{CellGridMode, CellGridStep};
use crate::model::at;

use super::math::{cross, dot};
use super::naming::finish_body;
use super::profile::{coplanar_planes, normalize_region};
use super::{BodyId, ModelBody, Part};

impl Part {
    /// The cell grid step with its faces read into fields on its plane, and that plane. The
    /// faces' bodies are the ones cut when the step chooses none.
    fn cell_grid_fields(&self, step: &CellGridStep) -> Result<(CellGridStep, Plane), String> {
        let curved = step.faces.iter().any(|key| {
            self.bodies.iter().any(|body| {
                body.face_index(key)
                    .and_then(|index| body.face_axes[index].as_ref())
                    .is_some_and(|axis| !axis.planar)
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
        for body in self.solids() {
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
}
