//! Trim, which takes away pieces a tool cuts off a surface, and Untrim, which puts back what
//! trimming took.

use std::collections::HashMap;

use serde::Serialize;
use solidcore_ops::history::{Change, FaceHistory, FaceOrigin, History, Made, recorded_into};
use solidcore_ops::provenance::Carrier;
use solidcore_ops::stitch::{KeptEdges, MergeOptions, gather, merge_faces_with};
use solidcore_ops::sweep::{Curve as SweepCurve, DraftCorner, extrude};
use solidcore_ops::trim::{remove_faces, split_sheet, trim_sheet};
use solidcore_ops::untrim::{Holes, untrim_face};
use solidcore_ops::{Body, Error, Order};
use solidcore_record::brep::{Brep, Loop, Surface};
use solidcore_record::{Plane, Seg2, Vec2, Vec3};

use crate::model::{at, mesh_body};
use crate::split_body::{self as split_tool, SplitTool};

use super::combine::split_body_id;
use super::math::{cross, dot, magnitude, unit};
use super::naming::{edge_middle, finish_surface, is_open, open_edges, piece_name, surface_plane};
use super::sheets::{Label, MISSING_SHEET_EDGE, MISSING_SHEET_FACE, SheetChange, through};
use super::steps::{
    BorderKey, DatumPlane, EdgeKey, FaceKey, RegionPick, TrimStep, UntrimMode, UntrimStep,
};
use super::{BodyId, BodyKind, ModelBody, Part, surface_parts};

pub(super) const MISSING_TRIM_TOOL: &str =
    "The trim tool is missing or ambiguous. Select it again.";

pub(super) const MISSING_TRIM_PIECE: &str =
    "A piece to remove is missing or ambiguous. Select it again.";

const NOT_ACROSS: &str =
    "The tool must cut right across the surface. Extend it, or choose another one.";

const NOTHING_TRIMMED: &str = "Untrim has nothing to put back here: the surface already fills its limits. \
     To make it larger, use Extend.";

/// How closely, as a part of the whole, areas are compared to tell a surface that did not change.
const AREA_ACCURACY: f64 = 1e-8;

/// How much farther, in mm, the next piece must be from a pick than its own.
const APART: f64 = 1e-4;

/// A piece of a surface in a preview.
#[derive(Serialize)]
pub struct TrimPiece {
    pick: RegionPick,
    /// Which of the picks takes it away, if one does.
    removed: Option<usize>,
}

/// A piece the tool cuts off, as the kernel made it.
struct Piece {
    body: Body,
    pick: RegionPick,
    history: History,
}

/// A cutting tool as a surface, and the names its faces give the edges they cut.
pub(super) struct CutTool {
    sheet: Body,
    names: Vec<String>,
}

impl Part {
    /// Takes away the pieces of a surface that `step` picks. What is left keeps the id; where
    /// it falls apart, the largest part does, and the others become bodies of their own.
    pub(super) fn trim(&self, step: &TrimStep) -> Result<SheetChange, String> {
        let source = self.trimmed(step)?;
        let tool = self.trim_tool(step, source)?;
        let pieces = source.cut_by(&tool.sheet)?;
        if step.remove.is_empty() {
            return Err("Choose the pieces to remove.".into());
        }
        let removed = found(&step.remove, &pieces)?
            .into_iter()
            .collect::<Option<Vec<usize>>>()
            .ok_or(MISSING_TRIM_PIECE)?;
        let kept: Vec<[f64; 3]> = pieces
            .iter()
            .enumerate()
            .filter(|(index, _)| !removed.contains(index))
            .map(|(_, piece)| piece.pick.point)
            .collect();
        if kept.is_empty() {
            return Err("Leave at least one piece of the surface.".into());
        }

        let base = &source.solid.body;
        let (body, history) = trimmed_sheet(base, &tool.sheet, &kept)?;
        let (body, history) = healed(body, history)?;

        let mut parts = Vec::new();
        for (part, last) in surface_parts(body)? {
            let area = part.area(1e-6).map_err(at("Measure what is left"))?;
            let history = match last {
                Some(last) => through(&history, last),
                None => history.clone(),
            };
            parts.push((area, part, history));
        }
        // Parts of one size keep their order, whatever rounding makes of it.
        parts.sort_by_key(|(area, ..)| std::cmp::Reverse((area * 1e4).round() as i64));

        let mut made = Vec::with_capacity(parts.len());
        for (index, (_, body, history)) in parts.into_iter().enumerate() {
            let id = split_body_id(source.id, step.id, index);
            let borders = tool.cuts(&body, &history)?;
            let previous = Some((source, &history));
            let mut body = finish_surface(id, body, previous, step.id, &[], &borders)?;
            body.number_borders(&format!("cut:{}", step.id))?;
            made.push((body, (index > 0).then_some(source.id)));
        }
        Ok(SheetChange {
            taken: vec![source.id],
            made,
        })
    }

    /// The pieces the tool of `step` cuts its surface into, each as a body, and what they are.
    pub(super) fn trim_preview(
        &self,
        step: &TrimStep,
    ) -> Result<(Vec<ModelBody>, Vec<TrimPiece>), String> {
        let source = self.trimmed(step)?;
        let tool = self.trim_tool(step, source)?;
        let pieces = source.cut_by(&tool.sheet)?;
        let removed = found(&step.remove, &pieces)?;
        pieces
            .into_iter()
            .enumerate()
            .map(|(index, piece)| {
                let id = index as BodyId + 1;
                let body = finish_surface(id, piece.body, None, step.id, &[], &[])?;
                let removed = removed.iter().position(|&found| found == Some(index));
                Ok((
                    body,
                    TrimPiece {
                        pick: piece.pick,
                        removed,
                    },
                ))
            })
            .collect::<Result<Vec<_>, String>>()
            .map(|pieces| pieces.into_iter().unzip())
    }

    fn trimmed(&self, step: &TrimStep) -> Result<&ModelBody, String> {
        let sources = self.surfaces(&[step.target], "Trim cuts surfaces.")?;
        Ok(sources[0])
    }

    fn trim_tool(&self, step: &TrimStep, target: &ModelBody) -> Result<CutTool, String> {
        let bounds = target
            .solid
            .body
            .bounds()
            .map_err(at("Measure the surface"))?;
        self.cut_tool(&step.tool, step.extend_tool, step.id, &[target.id], bounds)
    }

    /// What `tool` of `step` cuts the surfaces `targets` with. They lie within `bounds`.
    pub(super) fn cut_tool(
        &self,
        tool: &SplitTool,
        extend: bool,
        step: u32,
        targets: &[BodyId],
        bounds: Bounds,
    ) -> Result<CutTool, String> {
        let own = format!("cut:{step}");
        let named = |key: Option<&FaceKey>| match key {
            Some(key) => format!("{own}:{}:{}", key.feature, key.role),
            None => own.clone(),
        };
        let sheet = match tool {
            SplitTool::Body { body } if targets.contains(body) => {
                return Err("Choose something other than the surface itself as the tool.".into());
            }
            SplitTool::Body { body } => {
                let tool = self
                    .bodies
                    .iter()
                    .find(|other| other.id == *body)
                    .ok_or(MISSING_TRIM_TOOL)?;
                let (sheet, faces) = shell_of(tool)?;
                let keys = tool.face_keys();
                let names = faces
                    .into_iter()
                    .map(|face| named(face.and_then(|face| keys[face].as_ref())))
                    .collect();
                return Ok(CutTool { sheet, names });
            }
            SplitTool::Datum { axis } => {
                let plane = DatumPlane {
                    axis: *axis,
                    offset: 0.0,
                    z_up: false,
                };
                plane_sheet(&plane.frame()?, bounds)?
            }
            SplitTool::Frame { plane } => plane_sheet(&plane.frame()?, bounds)?,
            SplitTool::Face { body, face } => {
                let tool = self
                    .bodies
                    .iter()
                    .find(|other| other.id == *body)
                    .ok_or(MISSING_TRIM_TOOL)?;
                let index = tool.face_index(face).ok_or(MISSING_TRIM_TOOL)?;
                return Ok(CutTool {
                    sheet: face_sheet(&tool.solid.body, index, bounds, extend)?,
                    names: vec![named(Some(face))],
                });
            }
            SplitTool::Sketch {
                support,
                plane,
                segments,
            } => {
                let frame = match support {
                    Some(key) => self.support(key).map_err(|_| MISSING_TRIM_TOOL)?.2.frame,
                    None => self.profile_plane(None, *plane, &[])?,
                };
                sketch_sheet(&frame, segments, bounds, extend)?
            }
        };
        Ok(CutTool {
            sheet,
            names: vec![own],
        })
    }

    /// Puts back what trimming took from faces of surfaces: holes, and outlines.
    pub(super) fn untrim<'a>(&'a self, step: &UntrimStep) -> Result<SheetChange, String> {
        // The faces of each body, and the edges chosen on each.
        let mut chosen: Vec<(&'a ModelBody, Vec<(usize, Vec<usize>)>)> = Vec::new();
        let mut add = |body: &'a ModelBody, face: usize, edge: Option<usize>| {
            let index = chosen
                .iter()
                .position(|(other, _)| other.id == body.id)
                .unwrap_or_else(|| {
                    chosen.push((body, Vec::new()));
                    chosen.len() - 1
                });
            let faces = &mut chosen[index].1;
            match faces.iter_mut().find(|(other, _)| *other == face) {
                Some((_, edges)) => edges.extend(edge),
                None => faces.push((face, edge.into_iter().collect())),
            }
        };
        if step.mode == UntrimMode::Manual {
            for pick in &step.edges {
                let [body] = self.surfaces(&[pick.body], "Untrim works on surfaces.")?[..] else {
                    continue;
                };
                let (record, _) = body.solid.body.to_record().map_err(at("Read surface"))?;
                let edge = body
                    .edge_index(&record, &pick.edge)
                    .ok_or(MISSING_SHEET_EDGE)?;
                if !is_open(&record.edges[edge]) {
                    return Err("Choose open edges of a surface.".into());
                }
                add(body, record.edges[edge].uses[0].face as usize, Some(edge));
            }
        } else {
            for pick in &step.faces {
                let [body] = self.surfaces(&[pick.body], "Untrim works on surfaces.")?[..] else {
                    continue;
                };
                let face = body.face_index(&pick.face).ok_or(MISSING_SHEET_FACE)?;
                add(body, face, None);
            }
        }
        if chosen.is_empty() {
            return Err(match step.mode {
                UntrimMode::Manual => "Select edges of holes to untrim.".into(),
                _ => "Select faces of surfaces to untrim.".into(),
            });
        }
        let mut made = Vec::new();
        for (source, faces) in &chosen {
            made.push((source.untrimmed(step, faces)?, None));
        }
        Ok(SheetChange {
            taken: chosen.iter().map(|(source, _)| source.id).collect(),
            made,
        })
    }
}

impl ModelBody {
    /// The pieces `tool` cuts this surface into.
    fn cut_by(&self, tool: &Body) -> Result<Vec<Piece>, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read surface"))?;
        let run = follow(base, &record, &order)?;
        let pieces = split_sheet(base, tool).map_err(|error| match error {
            Error::CurveDoesNotCut | Error::Empty => NOT_ACROSS.into(),
            error => at("Cut the surface")(error),
        })?;

        let faces = self.face_keys();
        let edges = self.edge_keys(&record);
        pieces
            .into_iter()
            .map(|body| {
                let (_, order) = body.to_record().map_err(at("Read a cut piece"))?;
                let carried = body
                    .carried::<Label>(&order)
                    .map_err(at("Read a cut piece"))?;
                let history = labelled_history(&carried.faces, &carried.edges, run);
                let from = |labels: &[Option<Label>]| -> Vec<usize> {
                    labels
                        .iter()
                        .filter_map(|label| label.as_ref()?.only(run))
                        .collect()
                };
                let mut faces: Vec<FaceKey> = from(&carried.faces)
                    .into_iter()
                    .filter_map(|face| faces[face].clone())
                    .collect();
                let mut borders: Vec<BorderKey> = from(&carried.edges)
                    .into_iter()
                    .filter_map(|edge| match edges[edge].clone()? {
                        EdgeKey::Border { face, border } => Some(BorderKey { face, border }),
                        _ => None,
                    })
                    .collect();
                faces.sort();
                faces.dedup();
                borders.sort();
                borders.dedup();
                let point = inner_point(&body, &order)?;
                Ok(Piece {
                    body,
                    pick: RegionPick {
                        faces,
                        borders,
                        point,
                    },
                    history,
                })
            })
            .collect()
    }

    /// The surfaces `tool` divides this one into, in the order they lie in space, each as the
    /// body `id` gives for its place. With each come the edges the cut made.
    pub(super) fn split_by(
        &self,
        tool: &CutTool,
        feature: u32,
        mut id: impl FnMut(usize) -> Result<BodyId, String>,
    ) -> Result<Vec<(ModelBody, Vec<usize>)>, String> {
        let mut pieces = Vec::new();
        for piece in self.cut_by(&tool.sheet)? {
            let (min, max) = piece
                .body
                .bounds()
                .map_err(at("Measure a piece of the surface"))?;
            pieces.push(([min, max].concat(), piece));
        }
        pieces.sort_by(|(a, _), (b, _)| {
            a.iter()
                .zip(b)
                .map(|(a, b)| a.total_cmp(b))
                .find(|order| !order.is_eq())
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        // A face cut in two keeps its name on neither piece, as a face of a split solid does:
        // a sketch on it would not know which one it lies on.
        let mut uses: HashMap<usize, usize> = HashMap::new();
        for face in pieces.iter().flat_map(|(_, piece)| &piece.history.faces) {
            if let [FaceOrigin::Face(source)] = face.origins[..] {
                *uses.entry(source).or_default() += 1;
            }
        }
        let mut made = Vec::with_capacity(pieces.len());
        for (index, (_, piece)) in pieces.into_iter().enumerate() {
            let Piece {
                body, mut history, ..
            } = piece;
            let borders = tool.cuts(&body, &history)?;
            let (record, _) = body.to_record().map_err(at("Read a cut piece"))?;
            let seams = open_edges(&record)
                .into_iter()
                .filter(|&edge| history.edges[edge].is_empty())
                .collect();
            for face in &mut history.faces {
                if let [FaceOrigin::Face(source)] = face.origins[..]
                    && uses[&source] > 1
                {
                    face.origins.clear();
                }
            }
            let previous = Some((self, &history));
            let mut body = finish_surface(id(index)?, body, previous, feature, &[], &borders)?;
            body.number_borders(&format!("cut:{feature}"))?;
            body.name_generated_faces(feature, true)?;
            made.push((body, seams));
        }
        Ok(made)
    }

    /// Tells apart the open edges of one face that share the name `name`, or one that goes on
    /// from it after a colon.
    pub(super) fn number_borders(&mut self, name: &str) -> Result<(), String> {
        let (record, _) = self.solid.body.to_record().map_err(at("Read borders"))?;
        let mut count: HashMap<(u32, String), usize> = HashMap::new();
        for index in open_edges(&record) {
            let Some(own) = self.border_names[index].as_mut().filter(|own| {
                own.strip_prefix(name)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
            }) else {
                continue;
            };
            let face = record.edges[index].uses[0].face;
            let rank = count.entry((face, own.clone())).or_insert(0);
            *own = piece_name(own, *rank);
            *rank += 1;
        }
        Ok(())
    }

    /// This surface with `faces` untrimmed, for each the edges of the holes chosen on it.
    fn untrimmed(
        &self,
        step: &UntrimStep,
        faces: &[(usize, Vec<usize>)],
    ) -> Result<ModelBody, String> {
        let base = &self.solid.body;
        let (mut record, mut order) = base.to_record().map_err(at("Read surface"))?;
        let outer = matches!(step.mode, UntrimMode::All | UntrimMode::External);
        // Without holes an outline that fills its box already is all there is to put back.
        let whole = outer
            && faces
                .iter()
                .all(|&(face, _)| record.faces[face].loops.len() < 2);
        let mut done: Option<(Body, History)> = None;
        for (source, edges) in faces {
            let body = done.as_ref().map_or(base, |(body, _)| body);
            // Where the face and its edges are by now.
            let (face, edges) = match &done {
                None => (Some(*source), edges.clone()),
                Some((_, history)) => (
                    history
                        .faces
                        .iter()
                        .position(|face| face.origins == [FaceOrigin::Face(*source)]),
                    edges
                        .iter()
                        .filter_map(|&edge| history.edges.iter().position(|from| *from == [edge]))
                        .collect(),
                ),
            };
            let face = face.ok_or("An untrimmed face could not be followed.")?;
            if outer && shares_outline(&record, face) {
                return Err(
                    "The outline of a face joined to others cannot be put back. \
                            Unstitch the face first, or fill only its holes."
                        .into(),
                );
            }
            if step.mode == UntrimMode::Internal && record.faces[face].loops.len() < 2 {
                return Err("The face has no holes to fill.".into());
            }
            let holes = match step.mode {
                UntrimMode::All | UntrimMode::Internal => Holes::All,
                UntrimMode::External => Holes::Along(&[]),
                UntrimMode::Manual => Holes::Along(&edges),
            };
            let (next, last) = recorded_into(body, &order, Made::Plain, || {
                untrim_face(body, &order, face, holes, outer, true)
            })
            .map_err(|error| match error {
                Error::Argument if step.mode == UntrimMode::Manual => {
                    "Choose edges of holes, not of the outline.".into()
                }
                Error::Unsupported(_) => {
                    "Another face fills a hole here. Unstitch it first.".to_owned()
                }
                error => at("Untrim the surface")(error),
            })?;
            let history = match &done {
                Some((_, history)) => through(history, last),
                None => last,
            };
            (record, order) = next.to_record().map_err(at("Read untrimmed surface"))?;
            done = Some((next, history));
        }
        let (body, history) = done.ok_or("Select faces of surfaces to untrim.")?;
        if whole
            && let (Ok(before), Ok(after)) = (base.area(AREA_ACCURACY), body.area(AREA_ACCURACY))
            && (after - before).abs() <= before * AREA_ACCURACY
        {
            return Err(NOTHING_TRIMMED.into());
        }
        let own = format!("outline:{}", step.id);
        let borders: Vec<(String, Vec3)> = open_edges(&record)
            .into_iter()
            .filter(|&edge| history.edges[edge].is_empty())
            .filter_map(|edge| Some((own.clone(), edge_middle(&record.edges[edge])?)))
            .collect();
        let previous = Some((self, &history));
        let mut body = finish_surface(self.id, body, previous, step.id, &[], &borders)?;
        body.number_borders(&own)?;
        Ok(body)
    }
}

impl CutTool {
    /// The names of the open edges this tool made on `body`, each with a point on it.
    fn cuts(&self, body: &Body, history: &History) -> Result<Vec<(String, Vec3)>, String> {
        let (record, _) = body.to_record().map_err(at("Read trimmed surface"))?;
        let (_, order) = self.sheet.to_record().map_err(at("Read trim tool"))?;
        let mut cuts = Vec::new();
        for edge in open_edges(&record) {
            if !history.edges[edge].is_empty() {
                continue;
            }
            let Some(middle) = edge_middle(&record.edges[edge]) else {
                continue;
            };
            let mut nearest = (f64::INFINITY, &self.names[0]);
            if self.names.len() > 1 {
                for (face, name) in self.names.iter().enumerate() {
                    let distances = self
                        .sheet
                        .face_distances(&order, face, &[[middle.x, middle.y, middle.z]])
                        .map_err(at("Name trimmed edges"))?;
                    if let [Some(distance)] = distances[..]
                        && distance < nearest.0
                    {
                        nearest = (distance, name);
                    }
                }
            }
            cuts.push((nearest.1.clone(), middle));
        }
        Ok(cuts)
    }
}

/// Labels the faces and edges of `body`, so that what is cut from it tells what each is from.
fn follow(body: &Body, record: &Brep, order: &Order) -> Result<u64, String> {
    let run = Label::next_run();
    let labels = (0..record.faces.len())
        .map(|face| (Carrier::Face(face), Label::new(run, face)))
        .chain((0..record.edges.len()).map(|edge| (Carrier::Edge(edge), Label::new(run, edge))))
        .collect::<Vec<_>>();
    body.attach(order, labels).map_err(at("Follow surface"))?;
    Ok(run)
}

/// The pieces of `base` nearest `points` that `tool` cuts, as one body.
///
/// Labels give the history: the kernel clears the marks of a recorded call when it trims.
pub(super) fn trimmed_sheet(
    base: &Body,
    tool: &Body,
    points: &[[f64; 3]],
) -> Result<(Body, History), String> {
    let (record, order) = base.to_record().map_err(at("Read surface"))?;
    let run = follow(base, &record, &order)?;
    let body = trim_sheet(base, tool, points).map_err(at("Trim the surface"))?;
    let (_, order) = body.to_record().map_err(at("Read the trimmed surface"))?;
    let carried = body
        .carried::<Label>(&order)
        .map_err(at("Read the trimmed surface"))?;
    let history = labelled_history(&carried.faces, &carried.edges, run);
    Ok((body, history))
}

/// What the labels of `run` say about where the faces and edges of a body come from.
fn labelled_history(faces: &[Option<Label>], edges: &[Option<Label>], run: u64) -> History {
    let source = |label: &Option<Label>| label.as_ref()?.only(run);
    History {
        faces: faces
            .iter()
            .map(|label| match source(label) {
                Some(face) => FaceHistory {
                    change: Change::Kept,
                    origins: vec![FaceOrigin::Face(face)],
                },
                None => FaceHistory {
                    change: Change::Generated,
                    origins: Vec::new(),
                },
            })
            .collect(),
        edges: edges
            .iter()
            .map(|label| source(label).into_iter().collect())
            .collect(),
    }
}

/// The piece each of `picks` means. One made of the same faces that reaches the same open edges
/// is it wherever it has moved to; otherwise it is the piece nearest the point, unless another
/// one is as near.
fn found(picks: &[RegionPick], pieces: &[Piece]) -> Result<Vec<Option<usize>>, String> {
    picks
        .iter()
        .map(|pick| {
            let alike = |same: &dyn Fn(&RegionPick) -> bool| -> Vec<usize> {
                (0..pieces.len())
                    .filter(|&index| same(&pieces[index].pick))
                    .collect()
            };
            let mut among =
                alike(&|other| other.faces == pick.faces && other.borders == pick.borders);
            if among.is_empty() {
                among = alike(&|other| other.faces.iter().any(|face| pick.faces.contains(face)));
            }
            if among.len() < 2 {
                return Ok(among.first().copied());
            }
            let mut near = Vec::with_capacity(among.len());
            for index in among {
                let body = &pieces[index].body;
                let (record, order) = body.to_record().map_err(at("Read a cut piece"))?;
                let faces: Vec<usize> = (0..record.faces.len()).collect();
                let distance = body
                    .closest_to_point(&order, &faces, &[], pick.point)
                    .map_err(at("Find a cut piece"))?
                    .map_or(f64::INFINITY, |closest| closest.distance);
                near.push((distance, index));
            }
            near.sort_by(|a, b| a.0.total_cmp(&b.0));
            Ok((near[1].0 - near[0].0 > APART).then_some(near[0].1))
        })
        .collect()
}

/// A point on `body` well away from its edges.
fn inner_point(body: &Body, order: &Order) -> Result<[f64; 3], String> {
    let mesh = mesh_body(body)?;
    let corner = |index: u32| mesh.positions[index as usize];
    let mut widest = (0.0, corner(mesh.triangles[0][0]));
    for &[a, b, c] in &mesh.triangles {
        let (a, b, c) = (corner(a), corner(b), corner(c));
        let around = magnitude(b - a) + magnitude(c - b) + magnitude(a - c);
        // The radius of the circle the triangle holds, which a sliver has none of.
        let radius = magnitude(cross(b - a, c - a)) / around.max(f64::MIN_POSITIVE);
        if radius > widest.0 {
            widest = (radius, (a + b + c) / 3.0);
        }
    }
    let point = [widest.1.x, widest.1.y, widest.1.z];
    let faces: Vec<usize> = (0..order.faces.len()).collect();
    let on = body
        .closest_to_point(order, &faces, &[], point)
        .map_err(at("Find a point on a cut piece"))?;
    Ok(on.map_or(point, |closest| closest.to))
}

/// Joins the faces of `body` across the edges a cut left inside it, between pieces that stay.
fn healed(body: Body, history: History) -> Result<(Body, History), String> {
    let (record, order) = body.to_record().map_err(at("Read trimmed surface"))?;
    let keep: Vec<usize> = (0..record.edges.len())
        .filter(|&edge| is_open(&record.edges[edge]) || !history.edges[edge].is_empty())
        .collect();
    if keep.len() == record.edges.len() {
        return Ok((body, history));
    }
    let options = MergeOptions::default();
    let merged = recorded_into(&body, &order, Made::Plain, || {
        let (copy, order) = body.copy_with_order(&order)?;
        let kept = KeptEdges::Record {
            order: &order,
            edges: &keep,
        };
        merge_faces_with(copy, kept, options)?.map_err(|_| Error::Argument)
    });
    // Left as they are, the pieces only show where the cut ran.
    Ok(match merged {
        Ok((merged, last)) => (merged, through(&history, last)),
        Err(_) => (body, history),
    })
}

/// Whether the outline of `face` runs along another face.
fn shares_outline(record: &Brep, face: usize) -> bool {
    let Some(Loop::Edges { edges }) = record.faces[face].loops.first() else {
        return false;
    };
    edges.iter().any(|link| {
        record.edges[link.edge as usize]
            .uses
            .iter()
            .any(|usage| usage.face as usize != face)
    })
}

/// All the faces of `body` as a surface, and which face of it each one is.
pub(super) fn shell_of(body: &ModelBody) -> Result<(Body, Vec<Option<usize>>), String> {
    let base = &body.solid.body;
    let (record, order) = base.to_record().map_err(at("Read the trim tool"))?;
    let all: Vec<usize> = (0..record.faces.len()).collect();
    let run = Label::next_run();
    let labels = all
        .iter()
        .map(|&face| (Carrier::Face(face), Label::new(run, face)))
        .collect::<Vec<_>>();
    base.attach(&order, labels)
        .map_err(at("Read the trim tool"))?;
    let sheet = if body.kind == BodyKind::Surface {
        base.copy()
    } else if all.len() < 2 {
        return Err("A body of one closed face cannot be a trim tool.".into());
    } else {
        // The kernel cuts with sheets alone. A solid's skin in two parts is two of them.
        remove_faces(base, &order, &all[1..]).and_then(|first| {
            let rest = remove_faces(base, &order, &all[..1])?;
            gather(&[&first, &rest])
        })
    }
    .map_err(at("Read the trim tool"))?;
    let (_, order) = sheet.to_record().map_err(at("Read the trim tool"))?;
    let faces = sheet
        .carried::<Label>(&order)
        .map_err(at("Read the trim tool"))?
        .faces
        .iter()
        .map(|label| label.as_ref()?.only(run))
        .collect();
    Ok((sheet, faces))
}

pub(super) type Bounds = ([f64; 3], [f64; 3]);

/// `segments` swept both ways square to their plane, past `bounds`.
fn swept(frame: &Plane, segments: &[Seg2], bounds: Bounds) -> Result<Body, String> {
    let normal = unit(cross(frame.x, frame.y)).ok_or("The plane of the tool has no direction.")?;
    let margin = split_tool::bounds_margin(bounds);
    let [low, high] = split_tool::project_range(frame.origin, normal, bounds, margin);
    let base = Plane {
        origin: frame.origin + normal * low,
        ..*frame
    };
    let curves = segments
        .iter()
        .map(|segment| SweepCurve::from_seg2(segment, &base))
        .collect::<Option<Vec<_>>>()
        .ok_or("A curve of the sketch could not be read.")?;
    extrude(
        &curves,
        [normal.x, normal.y, normal.z],
        high - low,
        0.0,
        DraftCorner::Tangent,
        false,
    )
    .map_err(at("Make the trim tool"))
}

/// The part of a plane that reaches past `bounds`.
pub(super) fn plane_sheet(plane: &Plane, bounds: Bounds) -> Result<Body, String> {
    let x = unit(plane.x).ok_or("The plane of the tool has no direction.")?;
    let normal = unit(cross(x, plane.y)).ok_or("The plane of the tool has no direction.")?;
    let margin = split_tool::bounds_margin(bounds);
    let [low, high] = split_tool::project_range(plane.origin, x, bounds, margin);
    // A line across the plane, swept along the other way in it.
    let frame = Plane {
        origin: plane.origin,
        x,
        y: normal,
        ..*plane
    };
    let line = Seg2::Line {
        a: Vec2::new(low, 0.0),
        b: Vec2::new(high, 0.0),
    };
    swept(&frame, &[line], bounds)
}

/// The face `index` of `body` as a trim tool, run on past `bounds` if `extend`.
fn face_sheet(body: &Body, index: usize, bounds: Bounds, extend: bool) -> Result<Body, String> {
    let (record, order) = body.to_record().map_err(at("Read the trim tool"))?;
    if extend
        && let Surface::Plane { .. } | Surface::PlaneThrough { .. } = &record.faces[index].surface
        && let Some((origin, normal)) = surface_plane(&record.faces[index].surface)
    {
        let (x, y) = split_tool::plane_axes_from_normal(normal)?;
        return plane_sheet(&Plane { origin, x, y }, bounds);
    }
    let (sheet, _) = split_tool::copy_face_to_sheet(body, &order, index)?;
    if !extend {
        return Ok(sheet);
    }
    let reach = split_tool::bounds_diag(bounds) + split_tool::bounds_margin(bounds);
    Ok(split_tool::extend_sheet_edges(sheet, reach)?.0)
}

/// Sketch curves as a trim tool, run on past `bounds` if `extend`.
fn sketch_sheet(
    frame: &Plane,
    segments: &[Seg2],
    bounds: Bounds,
    extend: bool,
) -> Result<Body, String> {
    if segments.is_empty() {
        return Err("Select a sketch curve to trim with.".into());
    }
    if !extend {
        return swept(frame, segments, bounds);
    }
    // Far enough to run past the surface from wherever the sketch lies.
    let [corner, other] = [Vec3::from(bounds.0), Vec3::from(bounds.1)];
    let middle = (corner + other) / 2.0 - frame.origin;
    let away = dot(middle, frame.x).hypot(dot(middle, frame.y));
    let reach = split_tool::bounds_diag(bounds) + split_tool::bounds_margin(bounds) + away;
    swept(
        frame,
        &split_tool::with_tangent_ends(segments, reach),
        bounds,
    )
}
