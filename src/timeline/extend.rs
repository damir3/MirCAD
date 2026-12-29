//! Extend, which continues surfaces past their open edges, and Offset, which makes new surfaces
//! at a distance from faces.

use solidcore_ops::extend::Continuation;
use solidcore_ops::history::{FaceOrigin, History, Made, recorded_into};
use solidcore_ops::offset::{offset_sheet, thicken};
use solidcore_ops::stitch::stitch;
use solidcore_ops::tangent::tangent_face_chain_ordered;
use solidcore_ops::trim::remove_faces;
use solidcore_ops::{Body, Error, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::Brep;

use crate::model::at;
use crate::split_body::grow_sheet;

use super::combine::split_body_id;
use super::math::magnitude;
use super::naming::{edge_middle, finish_surface, is_open, open_edges, surface_plane};
use super::sheets::{
    MISSING_SHEET_EDGE, SheetChange, TOO_BENT, closes, connected, gathered, through,
};
use super::steps::{EdgeKey, ExtendMode, ExtendStep, FaceKey, OffsetSurfaceStep};
use super::{ModelBody, Part};

/// How near, in mm, points that are one lie.
const SAME: f64 = 1e-5;
/// How near, in mm, the edges of a surface taken apart and put together again lie.
const JOIN: f64 = 1e-3;

impl Part {
    /// Continues surfaces past the chosen open edges. Each keeps its id and its names; square to
    /// a surface, the new faces are named by the edges they stand on.
    pub(super) fn extend(&self, step: &ExtendStep) -> Result<SheetChange, String> {
        let square = step.mode == ExtendMode::Perpendicular;
        if !step.distance.is_finite() || step.distance == 0.0 {
            return Err("The distance must not be zero.".into());
        }
        if step.distance < 0.0 && !square {
            return Err("The distance must be more than zero.".into());
        }
        let mut chosen: Vec<(&ModelBody, Vec<usize>)> = Vec::new();
        for pick in &step.edges {
            let body = self.surfaces(&[pick.body], "Extend works on surfaces.")?[0];
            let (record, _) = body.solid.body.to_record().map_err(at("Read surface"))?;
            let edge = body
                .edge_index(&record, &pick.edge)
                .ok_or(MISSING_SHEET_EDGE)?;
            if !is_open(&record.edges[edge]) {
                return Err("Choose open edges of a surface.".into());
            }
            match chosen.iter_mut().find(|(other, _)| other.id == body.id) {
                Some((_, edges)) if edges.contains(&edge) => {}
                Some((_, edges)) => edges.push(edge),
                None => chosen.push((body, vec![edge])),
            }
        }
        if chosen.is_empty() {
            return Err("Select open edges of a surface to extend.".into());
        }
        let mut made = Vec::with_capacity(chosen.len());
        for (source, edges) in &chosen {
            let body = if square {
                source.with_walls(step, edges)?
            } else {
                source.extended(step, edges)?
            };
            made.push((body, None));
        }
        Ok(SheetChange {
            taken: chosen.iter().map(|(source, _)| source.id).collect(),
            made,
        })
    }

    /// Makes new surfaces at a distance from surfaces and faces of bodies, which stay. Faces
    /// that join make one surface; each is named `offset:<feature>:<role>` after its own.
    pub(super) fn offset_surface(&self, step: &OffsetSurfaceStep) -> Result<SheetChange, String> {
        if !step.distance.is_finite() {
            return Err("The distance must be a number.".into());
        }
        let mut made = Vec::new();
        for (source, mut faces) in self.chosen_faces(&step.bodies, &step.faces)? {
            let base = &source.solid.body;
            let (record, order) = base.to_record().map_err(at("Read body faces"))?;
            if step.tangent_chain {
                faces = tangent_face_chain_ordered(base, &order, &faces, 1e-3)
                    .map_err(at("Find tangent faces"))?
                    .members;
            }
            for piece in connected(&record, &faces) {
                if closes(&record, &piece) {
                    return Err(
                        "These faces close a space on their own. Leave one of them out.".into(),
                    );
                }
                let id = split_body_id(step.id.into(), step.id, made.len());
                let sheet = source.sheet(source.id, step.id, &piece)?;
                made.push((sheet.offset(id, step)?, None));
            }
        }
        if made.is_empty() {
            return Err("Select surfaces or faces to offset.".into());
        }
        Ok(SheetChange {
            taken: Vec::new(),
            made,
        })
    }
}

impl ModelBody {
    /// This surface continued past `edges` as `step` says, its faces the same ones, grown.
    fn extended(&self, step: &ExtendStep, edges: &[usize]) -> Result<ModelBody, String> {
        let failure = match self.grown(step, edges) {
            Ok(body) => return Ok(body),
            Err(error) => error,
        };
        let (record, _) = self.solid.body.to_record().map_err(at("Read surface"))?;
        if record.faces.len() == 1 || !matches!(failure, Error::Unsupported(_)) {
            return Err(refusal(&failure));
        }
        // The kernel extends few surfaces of several faces. Each face can be extended on its own
        // and put back among the others.
        let mut parts = Vec::new();
        let mut others = Vec::new();
        for face in 0..record.faces.len() {
            let own: Vec<usize> = edges
                .iter()
                .copied()
                .filter(|&edge| record.edges[edge].uses[0].face as usize == face)
                .collect();
            if own.is_empty() {
                others.push(face);
                continue;
            }
            let part = self.sheet(self.id, step.id, &[face])?;
            let (alone, _) = part
                .solid
                .body
                .to_record()
                .map_err(at("Read a face of the surface"))?;
            let own = own
                .iter()
                .map(|&edge| same_edge(&record, edge, &alone))
                .collect::<Option<Vec<usize>>>()
                .ok_or("An edge of the surface could not be followed.")?;
            parts.push(part.grown(step, &own).map_err(|error| refusal(&error))?);
        }
        for group in connected(&record, &others) {
            parts.push(self.sheet(self.id, step.id, &group)?);
        }
        joined(&parts.iter().collect::<Vec<_>>(), step.id)
    }

    /// This surface continued past `edges` by the kernel, one after another.
    fn grown(&self, step: &ExtendStep, edges: &[usize]) -> Result<ModelBody, Error> {
        let how = match step.mode {
            ExtendMode::Natural => Continuation::Natural,
            _ => Continuation::Tangent,
        };
        let base = &self.solid.body;
        let (first, mut order) = base.to_record()?;
        let mut done: Option<(Body, History)> = None;
        for &source in edges {
            let body = done.as_ref().map_or(base, |(body, _)| body);
            let edge = match &done {
                None => source,
                Some((_, history)) => history
                    .edges
                    .iter()
                    .position(|from| *from == [source])
                    .ok_or(Error::Unsupported("an extended edge was lost"))?,
            };
            // Edges on one side of the surface go out together, with the first of them.
            if done.is_some() && left_behind(&first, source, body, &order, edge)? {
                continue;
            }
            let (next, last) = recorded_into(body, &order, Made::Plain, || {
                grow_sheet(body, &order, edge, step.distance, how)
            })?;
            let history = match &done {
                Some((_, history)) => through(history, last),
                None => last,
            };
            (_, order) = next.to_record()?;
            done = Some((next, history));
        }
        let (body, history) = done.ok_or(Error::Argument)?;
        let body = finish_surface(self.id, body, Some((self, &history)), step.id, &[], &[])
            .map_err(Error::Internal)?;
        // The kernel grows a trimmed curved face with new pieces beside the edge, which have no
        // names that would hold when the model changes.
        let bent = edges.iter().any(|&edge| {
            let face = first.edges[edge].uses[0].face as usize;
            surface_plane(&first.faces[face].surface).is_none()
        });
        if bent && self.names_borders()? && !body.names_borders()? {
            return Err(Error::Unsupported("a trimmed edge of a curved surface"));
        }
        Ok(body)
    }

    /// Whether each open edge has the name of a border.
    fn names_borders(&self) -> Result<bool, Error> {
        let (record, _) = self.solid.body.to_record()?;
        let keys = self.edge_keys(&record);
        Ok(open_edges(&record)
            .into_iter()
            .all(|edge| matches!(keys[edge], Some(EdgeKey::Border { .. }))))
    }

    /// This surface with a wall square to it on each of `edges`.
    fn with_walls(&self, step: &ExtendStep, edges: &[usize]) -> Result<ModelBody, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read surface"))?;
        // Given a thickness, a surface has just these walls all round.
        let (plate, history) = recorded_into(base, &order, Made::Offset, || {
            let plate = base.copy()?;
            thicken(&plate, step.distance, false)?;
            Ok(plate)
        })
        .map_err(|_| TOO_BENT)?;
        let (plate_record, plate_order) = plate.to_record().map_err(at("Read the new walls"))?;
        let on = |face: usize| match history.faces[face].origins.as_slice() {
            [FaceOrigin::AlongEdge(edge)] if edges.contains(edge) => Some(*edge),
            _ => None,
        };
        let walls: Vec<usize> = (0..plate_record.faces.len())
            .filter(|&face| on(face).is_some())
            .collect();
        if !edges
            .iter()
            .all(|&edge| walls.iter().any(|&wall| on(wall) == Some(edge)))
        {
            return Err("The surface cannot be extended square to itself here.".into());
        }

        let keys = self.edge_keys(&record);
        let mut strips = Vec::new();
        for group in connected(&plate_record, &walls) {
            let others: Vec<usize> = (0..plate_record.faces.len())
                .filter(|face| !group.contains(face))
                .collect();
            let (strip, cut) = recorded_into(&plate, &plate_order, Made::Plain, || {
                remove_faces(&plate, &plate_order, &others)
            })
            .map_err(at("Take the new walls"))?;
            let (strip_record, _) = strip.to_record().map_err(at("Read the new walls"))?;
            let stands: Vec<Option<usize>> = cut
                .faces
                .iter()
                .map(|face| match face.origins.as_slice() {
                    [FaceOrigin::Face(face)] => on(*face),
                    _ => None,
                })
                .collect();
            let mut borders = Vec::new();
            for index in open_edges(&strip_record) {
                let edge = &strip_record.edges[index];
                let Some(stand) = stands[edge.uses[0].face as usize] else {
                    continue;
                };
                if let (Some(name), Some(middle)) = (
                    place(&record, stand, &strip_record, index),
                    edge_middle(edge),
                ) {
                    borders.push((name.to_owned(), middle));
                }
            }
            let names = stands
                .iter()
                .enumerate()
                .filter_map(|(face, stand)| {
                    let edge = (*stand)?;
                    let once = stands.iter().filter(|other| **other == Some(edge)).count() == 1;
                    let Some(EdgeKey::Border { face: own, border }) =
                        keys[edge].as_ref().filter(|_| once)
                    else {
                        return None;
                    };
                    let role = format!("extend:{}:{}:{border}", own.feature, own.role);
                    let feature = step.id;
                    Some((
                        face,
                        FaceKey {
                            feature,
                            role,
                            place: Default::default(),
                        },
                        None,
                    ))
                })
                .collect();
            let mut strip = finish_surface(self.id, strip, None, step.id, &[], &borders)?;
            strip.give_names(names)?;
            strips.push(strip);
        }
        let parts: Vec<&ModelBody> = std::iter::once(self).chain(&strips).collect();
        joined(&parts, step.id)
    }

    /// This surface moved out by the distance of `step`, as a body of its own.
    fn offset(&self, id: super::BodyId, step: &OffsetSurfaceStep) -> Result<ModelBody, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read surface"))?;
        let (body, history) = recorded_into(base, &order, Made::Offset, || {
            let moved = base.copy()?;
            if step.distance != 0.0 {
                offset_sheet(&moved, step.distance)?;
            }
            Ok(moved)
        })
        .map_err(|_| TOO_BENT)?;
        let (record, _) = body.to_record().map_err(at("Read offset surface"))?;
        let borders: Vec<(String, Vec3)> = open_edges(&record)
            .into_iter()
            .filter_map(|edge| {
                let [source] = history.edges[edge].as_slice() else {
                    return None;
                };
                let name = self.border_names[*source].clone()?;
                Some((name, edge_middle(&record.edges[edge])?))
            })
            .collect();
        let (keys, named) = self.face_names();
        let names = history
            .faces
            .iter()
            .enumerate()
            .filter_map(|(face, from)| {
                let [FaceOrigin::Face(source) | FaceOrigin::OffsetOf(source)] =
                    from.origins.as_slice()
                else {
                    return None;
                };
                let key = keys[*source].as_ref().filter(|_| named[*source])?;
                let role = format!("offset:{}:{}", key.feature, key.role);
                let frame = self.planar_face(*source).map(|face| face.frame);
                let feature = step.id;
                Some((
                    face,
                    FaceKey {
                        feature,
                        role,
                        place: Default::default(),
                    },
                    frame,
                ))
            })
            .collect();
        let mut body = finish_surface(id, body, None, step.id, &[], &borders)?;
        body.give_names(names)?;
        Ok(body)
    }
}

/// Surfaces whose edges meet, as one under the id of the first.
pub(super) fn joined(parts: &[&ModelBody], feature: u32) -> Result<ModelBody, String> {
    let (whole, _) = gathered(parts)?;
    let base = &whole.solid.body;
    let (_, order) = base.to_record().map_err(at("Read extended surface"))?;
    let (body, history) = recorded_into(base, &order, Made::Plain, || {
        Ok(stitch(base.copy()?, JOIN)?.0)
    })
    .map_err(at("Join the extended surface"))?;
    let previous = Some((&whole, &history));
    finish_surface(whole.id, body, previous, feature, &[], &[]).map_err(|_| {
        "The extended faces do not meet the rest of the surface. Unstitch the surface, extend \
         its faces, then stitch them."
            .into()
    })
}

/// What stopped the kernel from extending a surface, for the user.
fn refusal(error: &Error) -> String {
    match error {
        Error::TooFar {
            largest: Some(largest),
            ..
        } => format!("The surface can be extended here by {largest:.3} mm at most."),
        Error::TooFar { largest: None, .. } | Error::NotExact => {
            "The surface cannot be extended this far. Try a smaller distance.".into()
        }
        Error::NoEffect => "The distance is too small to extend this surface.".into(),
        Error::Unsupported(_) => "This edge cannot be extended: the surface is trimmed here, or \
                                  ends in a point. Extend the surface first, then trim it."
            .into(),
        error => at("Extend the surface")(error),
    }
}

fn point(record: &Brep, vertex: u32) -> Vec3 {
    Vec3::from(record.vertices[vertex as usize].point)
}

/// The ends of an edge.
fn ends(record: &Brep, edge: usize) -> [Vec3; 2] {
    record.edges[edge]
        .vertices
        .map(|vertex| point(record, vertex))
}

fn near(a: Vec3, b: Vec3) -> bool {
    magnitude(a - b) <= SAME
}

/// Whether the edge `source` of `before` is no longer where it was, as `edge` of `body`. One
/// that only grew longer still runs through its old middle.
fn left_behind(
    before: &Brep,
    source: usize,
    body: &Body,
    order: &Order,
    edge: usize,
) -> Result<bool, Error> {
    let Some(middle) = edge_middle(&before.edges[source]) else {
        return Ok(false);
    };
    let nearest = body.edge_closest_point(order, edge, [middle.x, middle.y, middle.z])?;
    Ok(nearest.is_some_and(|nearest| nearest.distance > SAME))
}

/// The open edge of `alone` that lies on the edge `edge` of `record`.
fn same_edge(record: &Brep, edge: usize, alone: &Brep) -> Option<usize> {
    let middle = edge_middle(&record.edges[edge])?;
    open_edges(alone)
        .into_iter()
        .find(|&other| edge_middle(&alone.edges[other]).is_some_and(|other| near(other, middle)))
}

/// Where the open edge `edge` of a wall is, seen from the edge `stand` of the surface the wall
/// stands on: `outer` across from it, `from` or `to` at its ends. None for the one on it.
fn place(record: &Brep, stand: usize, strip: &Brep, edge: usize) -> Option<&'static str> {
    let [start, stop] = ends(record, stand);
    let has = |end| ends(strip, edge).into_iter().any(|own| near(own, end));
    match (has(start), has(stop)) {
        (false, false) => Some("outer"),
        (true, false) => Some("from"),
        (false, true) => Some("to"),
        (true, true) => None,
    }
}
