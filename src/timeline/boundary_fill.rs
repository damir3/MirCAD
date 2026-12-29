//! Boundary Fill: solids out of the spaces that surfaces, bodies and planes enclose together.

use std::collections::HashSet;

use serde::Serialize;
use solidcore_ops::boolean::union_all;
use solidcore_ops::measure::PointClass;
use solidcore_ops::provenance::Carrier;
use solidcore_ops::{Body, Order};
use solidcore_record::{Plane, Vec3};
use solidcore_tess::Mesh;

use crate::enclosed::{Space, spaces};
use crate::model::{at, mesh_body};

use super::combine::split_body_id;
use super::math::{cross, dot, magnitude, unit};
use super::naming::finish_body;
use super::sheets::{Label, SheetChange};
use super::steps::{BoundaryFillStep, CellPick, DatumPlane, FaceKey, FillTool, Operation};
use super::trims::{Bounds, plane_sheet};
use super::{BodyId, ModelBody, Part};

pub(super) const MISSING_FILL_TOOL: &str = "A tool is missing. Select it again.";

pub(super) const MISSING_FILL_CELL: &str = "A cell is missing or ambiguous. Select it again.";

const OPEN: &str = "These tools do not enclose any space. Add one that closes it.";

/// The largest number of cells one step may cut.
const MOST_CELLS: usize = 200;

/// How far, in mm, a pick may be from the boundary of its cell and still be in no doubt.
const APART: f64 = 1e-4;

/// A cell in a preview.
#[derive(Serialize)]
pub struct FillCell {
    pick: CellPick,
    /// Which of the picks fills it, if one does.
    chosen: Option<usize>,
}

/// A space the tools enclose, and how it is found again.
struct Cell {
    space: Space,
    pick: CellPick,
}

/// The tools of a step: their faces, one tool after another, by name, and how flat ones lie.
struct Tools {
    bodies: Vec<Body>,
    faces: Vec<(Option<String>, Option<Plane>)>,
}

impl Part {
    /// Fills the cells `step` picks. As new bodies each is one of its own.
    ///
    /// A face of a cell is named by the tool it lies on, `fill:<n>:<feature>:<role>` for a body
    /// and `fill:<n>:plane:<tool>` for a plane, where `n` numbers the cell in the choice.
    pub(super) fn boundary_fill(&self, step: &BoundaryFillStep) -> Result<SheetChange, String> {
        let tools = self.fill_tools(step)?;
        let mut cells: Vec<Option<Cell>> = cells(&tools)?.into_iter().map(Some).collect();
        if step.cells.is_empty() {
            return Err("Select the cells to fill.".into());
        }
        let run = Label::next_run();
        let mut names = Vec::new();
        let mut bodies = Vec::with_capacity(step.cells.len());
        for (number, index) in chosen(&step.cells, &cells)?.into_iter().enumerate() {
            let cell = index.ok_or(MISSING_FILL_CELL)?;
            let Some(Cell { space, .. }) = cells[cell].take() else {
                return Err("A cell can only be selected once.".into());
            };
            let mut labels = Vec::new();
            for (face, from) in space.faces.iter().enumerate() {
                let Some((Some(name), frame)) = from.first().map(|&from| &tools.faces[from]) else {
                    continue;
                };
                labels.push((Carrier::Face(face), Label::new(run, names.len())));
                let role = format!("fill:{number}:{name}");
                names.push((
                    FaceKey {
                        feature: step.id,
                        role,
                        place: Default::default(),
                    },
                    *frame,
                ));
            }
            let (_, order) = space.body.to_record().map_err(at("Read a cell"))?;
            space
                .body
                .attach(&order, labels)
                .map_err(at("Name the faces of a cell"))?;
            bodies.push(space.body);
        }

        let mut made = Vec::new();
        if matches!(step.operation, Operation::New) {
            for (index, body) in bodies.into_iter().enumerate() {
                let id = split_body_id(step.id.into(), step.id, index);
                made.push(finish_body(id, body, None, step.id, &[])?);
            }
        } else {
            let tool = union_all(bodies).map_err(at("Join the cells"))?;
            made.push(self.finish_feature(step.id, step.operation, step.target, tool, &[])?);
        }
        for body in &mut made {
            body.name_labelled(step.id, run, &names)?;
        }
        let taken = step
            .tools
            .iter()
            .filter_map(|tool| match tool {
                FillTool::Body { body } if step.remove_tools => Some(*body),
                _ => None,
            })
            .collect();
        Ok(SheetChange {
            taken,
            made: made.into_iter().map(|body| (body, None)).collect(),
        })
    }

    /// The cells the tools of `step` enclose, each as a body, and what they are.
    pub(super) fn fill_preview(
        &self,
        step: &BoundaryFillStep,
    ) -> Result<(Vec<ModelBody>, Vec<FillCell>), String> {
        let cells: Vec<Option<Cell>> = cells(&self.fill_tools(step)?)?
            .into_iter()
            .map(Some)
            .collect();
        let picked = chosen(&step.cells, &cells)?;
        cells
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(index, cell)| {
                let id = index as BodyId + 1;
                let body = finish_body(id, cell.space.body, None, step.id, &[])?;
                Ok((
                    body,
                    FillCell {
                        pick: cell.pick,
                        chosen: picked.iter().position(|&found| found == Some(index)),
                    },
                ))
            })
            .collect::<Result<Vec<_>, String>>()
            .map(|cells| cells.into_iter().unzip())
    }

    fn fill_tools(&self, step: &BoundaryFillStep) -> Result<Tools, String> {
        let mut seen = HashSet::new();
        let mut bodies = Vec::new();
        let mut planes = Vec::new();
        for (index, tool) in step.tools.iter().enumerate() {
            match tool {
                FillTool::Body { body } => {
                    if !seen.insert(*body) {
                        return Err("A body can only be selected once.".into());
                    }
                    bodies.push(
                        self.bodies
                            .iter()
                            .find(|other| other.id == *body)
                            .ok_or(MISSING_FILL_TOOL)?,
                    );
                }
                FillTool::Datum { axis } => {
                    let plane = DatumPlane {
                        axis: *axis,
                        offset: 0.0,
                        z_up: false,
                    };
                    planes.push((index, plane.frame()?));
                }
                FillTool::Frame { plane } => planes.push((index, plane.frame()?)),
            }
        }
        let mut tools = Tools {
            bodies: Vec::with_capacity(step.tools.len()),
            faces: Vec::new(),
        };
        let bounds = reach(&bodies, &planes)?;
        for body in bodies {
            let copy = body.solid.body.copy().map_err(at("Copy a tool"))?;
            tools.bodies.push(copy);
            let names = body.face_keys().into_iter().enumerate();
            tools.faces.extend(names.map(|(face, key)| {
                (
                    key.map(|key| format!("{}:{}", key.feature, key.role)),
                    body.planar_face(face).map(|face| face.frame),
                )
            }));
        }
        for (index, plane) in planes {
            tools.bodies.push(plane_sheet(&plane, bounds)?);
            tools
                .faces
                .push((Some(format!("plane:{index}")), Some(plane)));
        }
        Ok(tools)
    }
}

/// Where the planes among the tools have to reach: round all the bodies, and round where the
/// planes lie, with as much again on every side.
fn reach(bodies: &[&ModelBody], planes: &[(usize, Plane)]) -> Result<Bounds, String> {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    let mut take = |point: [f64; 3]| {
        for axis in 0..3 {
            min[axis] = min[axis].min(point[axis]);
            max[axis] = max[axis].max(point[axis]);
        }
    };
    for body in bodies {
        let (low, high) = body.solid.body.bounds().map_err(at("Measure a tool"))?;
        take(low);
        take(high);
    }
    for (_, plane) in planes {
        take(plane.origin.into());
    }
    let size = crate::split_body::bounds_diag((min, max));
    Ok((min.map(|low| low - size), max.map(|high| high + size)))
}

/// The cells `tools` enclose.
fn cells(tools: &Tools) -> Result<Vec<Cell>, String> {
    if tools.bodies.is_empty() {
        return Err("Select the surfaces, bodies and planes that enclose the space.".into());
    }
    let spaces = spaces(&tools.bodies, MOST_CELLS)?;
    if spaces.is_empty() {
        return Err(OPEN.into());
    }
    spaces
        .into_iter()
        .map(|space| {
            let mut faces: Vec<String> = space
                .faces
                .iter()
                .filter_map(|from| tools.faces[*from.first()?].0.clone())
                .collect();
            faces.sort_unstable();
            faces.dedup();
            let point = inner_point(&mesh_body(&space.body)?);
            Ok(Cell {
                space,
                pick: CellPick { faces, point },
            })
        })
        .collect()
}

/// The cell each of `picks` means. One between the same faces is it wherever it has moved to;
/// where there are several, or none, it is the one that holds the point.
fn chosen(picks: &[CellPick], cells: &[Option<Cell>]) -> Result<Vec<Option<usize>>, String> {
    picks
        .iter()
        .map(|pick| {
            let all: Vec<(usize, &Cell)> = cells
                .iter()
                .enumerate()
                .filter_map(|(index, cell)| Some((index, cell.as_ref()?)))
                .collect();
            let alike: Vec<(usize, &Cell)> = all
                .iter()
                .copied()
                .filter(|(_, cell)| cell.pick.faces == pick.faces)
                .collect();
            if let [(index, _)] = alike[..] {
                return Ok(Some(index));
            }
            let some = !alike.is_empty();
            let among = if some { alike } else { all };
            for &(index, cell) in &among {
                if holds(&cell.space.body, pick.point)? {
                    return Ok(Some(index));
                }
            }
            if !some {
                return Ok(None);
            }
            // The cells moved off the point: the nearest one, unless another is as near.
            let mut near = Vec::with_capacity(among.len());
            for (index, cell) in among {
                let body = &cell.space.body;
                let (_, order) = body.to_record().map_err(at("Read a cell"))?;
                near.push((distance(body, &order, pick.point)?, index));
            }
            near.sort_by(|a, b| a.0.total_cmp(&b.0));
            Ok((near[1].0 - near[0].0 > APART).then_some(near[0].1))
        })
        .collect()
}

fn holds(body: &Body, point: [f64; 3]) -> Result<bool, String> {
    let class = body
        .classify_points(&[point])
        .map_err(at("Find a cell"))?
        .into_iter()
        .next();
    Ok(matches!(class, Some(Ok(PointClass::Inside))))
}

fn distance(body: &Body, order: &Order, point: [f64; 3]) -> Result<f64, String> {
    let faces: Vec<usize> = (0..order.faces.len()).collect();
    let nearest = body
        .closest_to_point(order, &faces, &[], point)
        .map_err(at("Find a cell"))?;
    Ok(nearest.map_or(f64::INFINITY, |nearest| nearest.distance))
}

/// A point well inside a closed mesh: half way across it from the middle of its widest triangle.
fn inner_point(mesh: &Mesh) -> [f64; 3] {
    let corners = |triangle: &[u32; 3]| triangle.map(|index| mesh.positions[index as usize]);
    let mut widest = (0.0, Vec3::ZERO, Vec3::Z);
    for triangle in &mesh.triangles {
        let [a, b, c] = corners(triangle);
        let across = cross(b - a, c - a);
        let around = magnitude(b - a) + magnitude(c - b) + magnitude(a - c);
        let radius = magnitude(across) / around.max(f64::MIN_POSITIVE);
        if radius > widest.0
            && let Some(normal) = unit(across)
        {
            widest = (radius, (a + b + c) / 3.0, normal);
        }
    }
    let (size, start, normal) = widest;
    let inward = normal * -1.0;
    // Where the way in leaves the mesh again.
    let far = mesh
        .triangles
        .iter()
        .filter_map(|triangle| {
            let [a, b, c] = corners(triangle);
            let across = cross(b - a, c - a);
            let slope = dot(across, inward);
            if slope.abs() <= f64::MIN_POSITIVE {
                return None;
            }
            let along = dot(a - start, across) / slope;
            let hit = start + inward * along;
            let inside = [(a, b), (b, c), (c, a)]
                .into_iter()
                .all(|(p, q)| dot(cross(q - p, hit - p), across) >= 0.0);
            (inside && along > size * 1e-6).then_some(along)
        })
        .fold(f64::INFINITY, f64::min);
    let depth = if far.is_finite() { far / 2.0 } else { 0.0 };
    (start + inward * depth).into()
}
