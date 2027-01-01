//! Steps on whole surfaces: Stitch, Unstitch, Reverse Normal and Thicken; and what they share
//! with the steps on their edges, in [`super::trims`] and [`super::extend`].

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use solidcore_ops::boolean::union_all;
use solidcore_ops::history::{Change, FaceHistory, FaceOrigin, History, Made, recorded_into};
use solidcore_ops::offset::{offset_sheet, thicken};
use solidcore_ops::provenance::{Carrier, FIRST_ID, Provenance};
use solidcore_ops::stitch::{gather, stitch};
use solidcore_ops::trim::remove_faces;
use solidcore_ops::{Body, Error};
use solidcore_record::Plane;
use solidcore_record::brep::Brep;

use crate::model::{Solid, at};

use super::axes::{FaceAxis, populate_axis_boundaries};
use super::boundary_fill::{MISSING_FILL_CELL, MISSING_FILL_TOOL};
use super::combine::{separate_solids, split_body_id};
use super::naming::{
    carried_face, edge_middle, finish_body, finish_surface, is_open, open_edges, oriented_face,
};
use super::steps::{
    EdgeKey, FaceKey, FacePick, Operation, ReverseNormalStep, Step, StitchStep, ThickenStep,
    UnstitchStep,
};
use super::trims::{MISSING_TRIM_PIECE, MISSING_TRIM_TOOL};
use super::{BodyId, BodyKind, ModelBody, NamedFace, Part};

pub(crate) const MISSING_SHEET_FACE: &str = "A face is missing or ambiguous. Select it again.";

pub(super) const MISSING_SHEET_EDGE: &str = "An edge is missing or ambiguous. Select it again.";

/// The errors that ask for a new choice, not another value: the step waits for it, and the
/// steps after it carry on.
pub(super) const MISSING: [&str; 6] = [
    MISSING_SHEET_FACE,
    MISSING_SHEET_EDGE,
    MISSING_TRIM_TOOL,
    MISSING_TRIM_PIECE,
    MISSING_FILL_TOOL,
    MISSING_FILL_CELL,
];

const ATTACHED: &str =
    "Stitch joins two surfaces at an edge. Leave out those attached where two others meet.";

pub(super) const TOO_BENT: &str =
    "The surface bends too sharply for this distance. Try a smaller one, or the other side.";

/// The widest gap Stitch closes, in mm.
const WIDEST_GAP: f64 = 10.0;

/// What a step makes of the bodies it takes.
pub(super) struct SheetChange {
    /// The bodies it takes. One that no body of `made` replaces is used up.
    pub(super) taken: Vec<BodyId>,
    /// The bodies it makes, and for one with an id of its own the body it comes from.
    pub(super) made: Vec<(ModelBody, Option<BodyId>)>,
}

impl Part {
    /// The bodies a step on surfaces or sheets would make, for a preview: a part of them alone.
    pub fn preview_sheets(&self, step: &Step) -> Result<Part, String> {
        self.check_solids(step)?;
        let mut part = Part::default();
        if let Step::Trim(step) = step {
            (part.bodies, part.trim_pieces) = self.trim_preview(step)?;
            return Ok(part);
        }
        if let Step::BoundaryFill(step) = step {
            (part.bodies, part.fill_cells) = self.fill_preview(step)?;
            return Ok(part);
        }
        if let Step::Flange(step) = step {
            let flanged = self.flange(step)?.ok_or(MISSING_SHEET_EDGE)?;
            part.bodies = flanged.bodies;
            part.flange_frame = Some(flanged.frame);
            return Ok(part);
        }
        if let Step::TabSlot(step) = step {
            let made = self.tab_slot(step)?.ok_or(MISSING_SHEET_EDGE)?;
            part.take_tab_slot(step.id, made);
            return Ok(part);
        }
        if let Step::CrossSlot(step) = step {
            let (bodies, made) = self.cross_slot(step)?;
            part.take_cross_slots(step.id, bodies, made);
            return Ok(part);
        }
        if let Step::Bend(step) = step {
            let (body, frame) = self.bend(step)?;
            part.bodies.push(body);
            part.flange_frame = Some(frame);
            return Ok(part);
        }
        if let Step::FlatPattern(step) = step {
            match self.flat_pattern(step) {
                Ok((body, pattern)) => {
                    part.flat_patterns.insert(body.id, pattern);
                    part.bodies.push(body);
                }
                Err(trouble) => part.flat_trouble = Some(trouble),
            }
            return Ok(part);
        }
        let folded = match step {
            Step::Unfold(step) => Some(self.unfold(step).map(|(body, _)| body)),
            Step::Refold(step) => Some(self.refold(step)),
            _ => None,
        };
        match folded {
            Some(Ok(body)) => part.bodies.push(body),
            Some(Err(trouble)) => part.flat_trouble = Some(trouble),
            None => part.change_sheets(self.changed_sheets(step)?),
        }
        Ok(part)
    }

    pub(super) fn changed_sheets(&self, step: &Step) -> Result<SheetChange, String> {
        match step {
            Step::Stitch(step) => self.stitch(step),
            Step::Unstitch(step) => self.unstitch(step),
            Step::ReverseNormal(step) => self.reverse_normal(step),
            Step::Thicken(step) => self.thicken(step),
            Step::Trim(step) => self.trim(step),
            Step::BoundaryFill(step) => self.boundary_fill(step),
            Step::Extend(step) => self.extend(step),
            Step::Untrim(step) => self.untrim(step),
            Step::OffsetSurface(step) => self.offset_surface(step),
            _ => Err("This step does not work on surfaces.".into()),
        }
    }

    pub(super) fn change_sheets(&mut self, change: SheetChange) {
        let kept: HashSet<BodyId> = change.made.iter().map(|(body, _)| body.id).collect();
        for (body, source) in change.made {
            if let Some(source) = source {
                self.split_sources.insert(body.id, source);
            }
            match self.bodies.iter_mut().find(|slot| slot.id == body.id) {
                Some(slot) => *slot = body,
                None => self.bodies.push(body),
            }
        }
        self.bodies
            .retain(|body| !change.taken.contains(&body.id) || kept.contains(&body.id));
    }

    /// Joins surfaces along the edges that meet. Surfaces that join take the id of the first
    /// of them in the selection; what closes becomes a solid.
    fn stitch(&self, step: &StitchStep) -> Result<SheetChange, String> {
        if !step.tolerance.is_finite() || step.tolerance <= 0.0 || step.tolerance > WIDEST_GAP {
            return Err(format!(
                "The tolerance must be more than 0 and at most {WIDEST_GAP} mm."
            ));
        }
        let sources = self.surfaces(&step.bodies, "Stitch joins surfaces.")?;
        let (whole, owners) = gathered(&sources)?;
        let base = &whole.solid.body;
        let (record, order) = base.to_record().map_err(at("Read surfaces"))?;
        let (joined, history) = recorded_into(base, &order, Made::Plain, || {
            Ok(stitch(base.copy()?, step.tolerance)?.0)
        })
        .map_err(|error| match error {
            Error::Unsupported(_) => ATTACHED.into(),
            error => at("Stitch surfaces")(error),
        })?;

        let mut parts = Vec::new();
        for (body, history) in separate(joined, &whole, history)? {
            let (body, history) = closed(body, history, step.tolerance)?;
            let mut from: Vec<usize> = history
                .faces
                .iter()
                .flat_map(|face| &face.origins)
                .filter_map(|origin| match origin {
                    FaceOrigin::Face(face) => Some(owners[*face]),
                    _ => None,
                })
                .collect();
            from.sort_unstable();
            from.dedup();
            parts.push((from, body, history));
        }
        parts.sort_by(|a, b| a.0.cmp(&b.0));

        let mut open = 0;
        let mut taken = HashSet::new();
        let mut extra = 0;
        let mut made = Vec::with_capacity(parts.len());
        for (from, body, history) in parts {
            let own = from.iter().find(|&&owner| taken.insert(owner));
            let (id, source) = match own {
                Some(&owner) => (sources[owner].id, None),
                None => {
                    // Two solids that share a wall may close out of fewer surfaces.
                    extra += 1;
                    let source = from.first().map_or(step.bodies[0], |&i| sources[i].id);
                    (split_body_id(source, step.id, extra), Some(source))
                }
            };
            let (record, _) = body.to_record().map_err(at("Read stitched surfaces"))?;
            let borders = open_edges(&record).len();
            open += borders;
            let previous = Some((&whole, &history));
            let mut body = match BodyKind::of(&record) {
                BodyKind::Solid if borders > 0 => {
                    return Err(ATTACHED.into());
                }
                BodyKind::Solid => finish_body(id, body, previous, step.id, &[])?,
                BodyKind::Surface => finish_surface(id, body, previous, step.id, &[], &[])?,
            };
            body.face_out()?;
            made.push((body, source));
        }
        if open == open_edges(&record).len()
            && made.iter().all(|(body, _)| body.kind == BodyKind::Surface)
        {
            return Err(
                "No edges of these surfaces meet within the tolerance. Raise it or choose \
                 other surfaces."
                    .into(),
            );
        }
        Ok(SheetChange {
            taken: step.bodies.clone(),
            made,
        })
    }

    /// Takes faces off their bodies, each as a surface of its own, or takes whole bodies apart.
    /// What is left of a body keeps its id, and so does the first face of one taken apart.
    fn unstitch(&self, step: &UnstitchStep) -> Result<SheetChange, String> {
        let chosen = self.chosen_faces(&step.bodies, &step.faces)?;
        if chosen.is_empty() {
            return Err("Select faces or bodies to unstitch.".into());
        }
        let mut made = Vec::new();
        let mut taken = Vec::new();
        let mut index = 0;
        for (source, faces) in chosen {
            let count = source.faces.len();
            if count == 1 {
                return Err(format!("Body #{} is a single face already.", source.id));
            }
            let (record, _) = source
                .solid
                .body
                .to_record()
                .map_err(at("Read body faces"))?;
            let left: Vec<usize> = (0..count).filter(|face| !faces.contains(face)).collect();
            let mut pieces = connected(&record, &left);
            if source.kind == BodyKind::Solid && pieces.iter().any(|piece| closes(&record, piece)) {
                return Err(format!(
                    "Body #{} has a cavity. Unstitch the whole body instead of its faces.",
                    source.id
                ));
            }
            pieces.extend(faces.into_iter().map(|face| vec![face]));
            taken.push(source.id);
            for (piece, faces) in pieces.iter().enumerate() {
                let id = if piece == 0 {
                    source.id
                } else {
                    index += 1;
                    split_body_id(source.id, step.id, index)
                };
                let sheet = source.sheet(id, step.id, faces)?;
                made.push((sheet, (piece > 0).then_some(source.id)));
            }
        }
        Ok(SheetChange { taken, made })
    }

    /// Turns surfaces over, so that their other side is the positive one.
    fn reverse_normal(&self, step: &ReverseNormalStep) -> Result<SheetChange, String> {
        let made = self
            .surfaces(&step.bodies, "A solid always faces outward.")?
            .into_iter()
            .map(|source| {
                let base = &source.solid.body;
                let (_, order) = base.to_record().map_err(at("Read surface"))?;
                let (body, history) = recorded_into(base, &order, Made::Plain, || {
                    let turned = base.copy()?;
                    let (_, order) = turned.to_record()?;
                    turned.turn_over(&order)?;
                    Ok(turned)
                })
                .map_err(at("Reverse surface"))?;
                let previous = Some((source, &history));
                let mut body = finish_surface(source.id, body, previous, step.id, &[], &[])?;
                body.face_out()?;
                Ok((body, None))
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(SheetChange {
            taken: step.bodies.clone(),
            made,
        })
    }

    /// Gives surfaces, or faces of bodies, a thickness. The bodies they come from stay.
    ///
    /// The faces of the plate are named by the sheet: `sheet:<feature>:<role>` lies on its face
    /// (or on that side of it), `offset:<feature>:<role>` is across from it, and
    /// `edge:<feature>:<role>:<border>` stands on an open edge.
    fn thicken(&self, step: &ThickenStep) -> Result<SheetChange, String> {
        if !step.thickness.is_finite() || step.thickness == 0.0 {
            return Err("The thickness must not be zero.".into());
        }
        let mut names: Vec<(FaceKey, Option<Plane>)> = Vec::new();
        let run = Label::next_run();
        let mut plates = Vec::new();
        for (source, faces) in self.chosen_faces(&step.bodies, &step.faces)? {
            if source.kind == BodyKind::Solid && faces.len() == source.faces.len() {
                return Err("Choose some of the faces of a solid, not all of them.".into());
            }
            let (record, _) = source
                .solid
                .body
                .to_record()
                .map_err(at("Read body faces"))?;
            for piece in connected(&record, &faces) {
                if closes(&record, &piece) {
                    return Err(
                        "These faces close a space on their own. Leave one of them out.".into(),
                    );
                }
                let sheet = source.sheet(source.id, step.id, &piece)?;
                plates.push(sheet.plate(step, run, &mut names)?);
            }
        }
        if plates.is_empty() {
            return Err("Select surfaces or faces to thicken.".into());
        }
        let mut made = Vec::new();
        if matches!(step.operation, Operation::New) {
            for (index, plate) in plates.into_iter().enumerate() {
                let id = split_body_id(step.id.into(), step.id, index);
                let body = finish_body(id, plate, None, step.id, &[])?;
                made.push(body);
            }
        } else {
            let tool = union_all(plates).map_err(at("Join thickened faces"))?;
            made.push(self.finish_feature(step.id, step.operation, step.target, tool, &[])?);
        }
        for body in &mut made {
            body.name_labelled(step.id, run, &names)?;
        }
        Ok(SheetChange {
            taken: Vec::new(),
            made: made.into_iter().map(|body| (body, None)).collect(),
        })
    }

    /// The bodies `ids` name, all surfaces; `why` says what is wrong with a solid.
    pub(super) fn surfaces(&self, ids: &[BodyId], why: &str) -> Result<Vec<&ModelBody>, String> {
        if ids.is_empty() {
            return Err("Select surfaces.".into());
        }
        let mut seen = HashSet::new();
        ids.iter()
            .map(|&id| {
                if !seen.insert(id) {
                    return Err("A body can only be selected once.".into());
                }
                let body = self.body(id)?;
                match body.kind {
                    BodyKind::Surface => Ok(body),
                    BodyKind::Solid => Err(format!("Body #{id} is a solid. {why}")),
                }
            })
            .collect()
    }

    /// The faces chosen of each body, in the order of the choice: all of those in `bodies`.
    pub(super) fn chosen_faces(
        &self,
        bodies: &[BodyId],
        faces: &[FacePick],
    ) -> Result<Vec<(&ModelBody, Vec<usize>)>, String> {
        let mut chosen: Vec<(&ModelBody, Vec<usize>)> = Vec::new();
        for &id in bodies {
            let body = self.body(id)?;
            if !chosen.iter().any(|(other, _)| other.id == id) {
                chosen.push((body, (0..body.faces.len()).collect()));
            }
        }
        for pick in faces {
            let body = self.body(pick.body)?;
            let face = body.face_index(&pick.face).ok_or(MISSING_SHEET_FACE)?;
            match chosen.iter_mut().find(|(other, _)| other.id == body.id) {
                Some((_, faces)) if faces.contains(&face) => {}
                Some((_, faces)) => faces.push(face),
                None => chosen.push((body, vec![face])),
            }
        }
        Ok(chosen)
    }
}

impl ModelBody {
    /// The connected `faces` of this body as a surface `id`. An edge that this opens is named
    /// `by:<feature>:<role>` after the face that was across it.
    pub(super) fn sheet(
        &self,
        id: BodyId,
        feature: u32,
        faces: &[usize],
    ) -> Result<ModelBody, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read body faces"))?;
        let others: Vec<usize> = (0..record.faces.len())
            .filter(|face| !faces.contains(face))
            .collect();
        let (body, history) = recorded_into(base, &order, Made::Plain, || {
            if others.is_empty() {
                base.copy()
            } else {
                remove_faces(base, &order, &others)
            }
        })
        .map_err(at("Take faces off the body"))?;

        let face_keys = self.face_keys();
        let edge_keys = self.edge_keys(&record);
        let (piece, _) = body.to_record().map_err(at("Read surface"))?;
        let mut borders = Vec::new();
        for index in open_edges(&piece) {
            let [source] = history.edges[index].as_slice() else {
                continue;
            };
            if is_open(&record.edges[*source]) {
                continue;
            }
            let own = piece.edges[index].uses[0].face as usize;
            let [FaceOrigin::Face(own)] = history.faces[own].origins.as_slice() else {
                continue;
            };
            let Some(EdgeKey::Faces { faces }) = &edge_keys[*source] else {
                continue;
            };
            let across = faces
                .iter()
                .find(|key| face_keys[*own].as_ref() != Some(*key));
            let middle = edge_middle(&piece.edges[index]);
            if let (Some(across), Some(middle)) = (across, middle) {
                borders.push((format!("by:{}:{}", across.feature, across.role), middle));
            }
        }
        finish_surface(id, body, Some((self, &history)), feature, &[], &borders)
    }

    /// This surface with a thickness, its faces labelled by where their names are in `names`.
    fn plate(
        &self,
        step: &ThickenStep,
        run: u64,
        names: &mut Vec<(FaceKey, Option<Plane>)>,
    ) -> Result<Body, String> {
        let base = &self.solid.body;
        let (record, order) = base.to_record().map_err(at("Read surface"))?;
        // Moved back by half on its own, as the kernel's symmetric call would, so that its
        // history tells the two sides apart.
        let moved = step
            .symmetric
            .then(|| {
                recorded_into(base, &order, Made::Offset, || {
                    let moved = base.copy()?;
                    offset_sheet(&moved, -0.5 * step.thickness)?;
                    Ok(moved)
                })
            })
            .transpose()
            .map_err(|_| TOO_BENT)?;
        let sheet = moved.as_ref().map_or(base, |(moved, _)| moved);
        let (_, order) = sheet.to_record().map_err(at("Read surface"))?;
        let (plate, mut history) = recorded_into(sheet, &order, Made::Offset, || {
            let plate = sheet.copy()?;
            thicken(&plate, step.thickness, false)?;
            Ok(plate)
        })
        .map_err(|_| TOO_BENT)?;
        if let Some((_, moved)) = &moved {
            before_move(&mut history, moved);
        }
        let (faces, named) = self.face_names();
        let edges = self.edge_keys(&record);
        let mut labels = Vec::new();
        for (index, face) in history.faces.iter().enumerate() {
            let [origin] = face.origins.as_slice() else {
                continue;
            };
            let (role, frame) = match *origin {
                FaceOrigin::Face(source) | FaceOrigin::OffsetOf(source) => {
                    let Some(key) = faces[source].as_ref().filter(|_| named[source]) else {
                        continue;
                    };
                    let side = match origin {
                        FaceOrigin::Face(_) => "sheet",
                        _ => "offset",
                    };
                    let frame = self.planar_face(source).map(|face| face.frame);
                    (format!("{side}:{}:{}", key.feature, key.role), frame)
                }
                FaceOrigin::AlongEdge(source) => {
                    let Some(EdgeKey::Border { face, border }) = &edges[source] else {
                        continue;
                    };
                    let role = format!("edge:{}:{}:{border}", face.feature, face.role);
                    (role, None)
                }
            };
            let key = FaceKey {
                feature: step.id,
                role,
                place: Default::default(),
            };
            labels.push((Carrier::Face(index), Label::new(run, names.len())));
            names.push((key, frame));
        }
        let (_, order) = plate.to_record().map_err(at("Read thickened surface"))?;
        plate
            .attach(&order, labels)
            .map_err(at("Name thickened faces"))?;
        Ok(plate)
    }

    /// Names the faces `feature` made by the labels of `run` they carry. A name several faces
    /// carry, as a wall cut in two, names none of them.
    pub(super) fn name_labelled(
        &mut self,
        feature: u32,
        run: u64,
        names: &[(FaceKey, Option<Plane>)],
    ) -> Result<(), String> {
        let body = &self.solid.body;
        let (record, order) = body.to_record().map_err(at("Read named faces"))?;
        let carried = body
            .carried::<Label>(&order)
            .map_err(at("Read named faces"))?;
        let found: Vec<(usize, usize)> = self
            .unnamed_faces(feature, &record)
            .into_iter()
            .filter_map(|face| Some((face, carried.faces[face].as_ref()?.only(run)?)))
            .collect();
        let mut faces = Vec::new();
        for &(face, name) in &found {
            let (key, frame) = &names[name];
            if found
                .iter()
                .filter(|(_, other)| names[*other].0 == *key)
                .count()
                > 1
            {
                continue;
            }
            faces.push((face, key.clone(), *frame));
        }
        self.give_names(faces)
    }

    /// Names faces. A flat one lies as its frame does where it has one, for a sketch on it.
    pub(super) fn give_names(
        &mut self,
        faces: Vec<(usize, FaceKey, Option<Plane>)>,
    ) -> Result<(), String> {
        let body = &self.solid.body;
        let (record, order) = body.to_record().map_err(at("Read named faces"))?;
        for (face, key, frame) in faces {
            let flat = self.face_axes[face]
                .as_ref()
                .and_then(FaceAxis::planar_face);
            let flat = match flat {
                Some(own) => carried_face(
                    body,
                    &order,
                    face,
                    &record.faces[face].surface,
                    &NamedFace {
                        key: key.clone(),
                        frame: frame.unwrap_or(own.frame),
                    },
                )?
                .map(|named| oriented_face(body, &order, face, named.key, named.frame))
                .transpose()?
                .flatten(),
                None => None,
            };
            match flat {
                Some(named) => {
                    self.face_axes[face] = Some(FaceAxis::from(&named));
                    self.faces[face] = Some(named);
                }
                None => self.face_sources[face] = Some(key),
            }
        }
        populate_axis_boundaries(&record, &mut self.face_axes);
        Ok(())
    }

    /// Turns the frames of flat faces to the side their faces have now.
    fn face_out(&mut self) -> Result<(), String> {
        let body = &self.solid.body;
        let (_, order) = body.to_record().map_err(at("Read turned faces"))?;
        for index in 0..self.faces.len() {
            for slot in [&mut self.faces[index], &mut self.piece_faces[index]] {
                if let Some(NamedFace { key, frame }) = slot.take() {
                    *slot = oriented_face(body, &order, index, key, frame)?;
                }
            }
            if let Some(axis) = self.face_axes[index].as_mut().filter(|axis| axis.planar)
                && let Ok(Some(normal)) = body.face_plane_normal(&order, index)
            {
                axis.direction = normal.value.into();
            }
        }
        Ok(())
    }
}

/// Which face or edge of the operands a face or edge comes from, as indices into a list the
/// operation `run` keeps. The kernel carries it through edits, through several bodies at once,
/// which its history does not. It stays on the body afterwards, where a later run writes over it.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Label {
    run: u64,
    from: Vec<usize>,
}

impl Label {
    pub(super) fn next_run() -> u64 {
        static RUNS: AtomicU64 = AtomicU64::new(1);
        RUNS.fetch_add(1, Ordering::Relaxed)
    }

    pub(super) fn new(run: u64, from: usize) -> Self {
        Self {
            run,
            from: vec![from],
        }
    }

    /// The label of something that is from several entries.
    pub(super) fn several(run: u64, mut from: Vec<usize>) -> Self {
        from.sort_unstable();
        Self { run, from }
    }

    /// The one entry this names, if `run` attached it.
    pub(super) fn only(&self, run: u64) -> Option<usize> {
        match self.from.as_slice() {
            [from] if self.run == run => Some(*from),
            _ => None,
        }
    }

    /// All the entries this names, if `run` attached it, in ascending order.
    pub(super) fn all(&self, run: u64) -> &[usize] {
        if self.run == run { &self.from } else { &[] }
    }

    /// `self` joined to what an entity carries.
    fn onto(&self, carried: Option<&Self>) -> Option<Self> {
        match carried {
            Some(other) if other.run > self.run => None,
            Some(other) if other.run == self.run => {
                let mut from = [&other.from[..], &self.from[..]].concat();
                from.sort_unstable();
                from.dedup();
                Some(Self {
                    run: self.run,
                    from,
                })
            }
            _ => Some(self.clone()),
        }
    }
}

impl Provenance for Label {
    // Each kind of data has an id of its own; Split Body's is the first.
    const ID: u64 = FIRST_ID + 1;

    fn split(&self, child: Option<&Self>) -> Option<Self> {
        child
            .is_none_or(|child| child.run < self.run)
            .then(|| self.clone())
    }

    fn merge(&self, result: Option<&Self>) -> Option<Self> {
        self.onto(result)
    }

    fn coincident(&self, onto: Option<&Self>) -> Option<Self> {
        self.onto(onto)
    }
}

/// Several bodies as one, not joined yet, under the names their faces and edges have; and the
/// body each face is from.
pub(super) fn gathered(sources: &[&ModelBody]) -> Result<(ModelBody, Vec<usize>), String> {
    let run = Label::next_run();
    let (mut faces, mut edges) = (Vec::new(), Vec::new());
    for (source, body) in sources.iter().enumerate() {
        let (record, order) = body.solid.body.to_record().map_err(at("Read surface"))?;
        let mut labels = Vec::new();
        for index in 0..record.faces.len() {
            labels.push((Carrier::Face(index), Label::new(run, faces.len())));
            faces.push((source, index));
        }
        for index in 0..record.edges.len() {
            labels.push((Carrier::Edge(index), Label::new(run, edges.len())));
            edges.push((source, index));
        }
        body.solid
            .body
            .attach(&order, labels)
            .map_err(at("Name surfaces"))?;
    }
    let bodies: Vec<&Body> = sources.iter().map(|body| &body.solid.body).collect();
    let body = gather(&bodies).map_err(at("Gather surfaces"))?;
    let (_, order) = body.to_record().map_err(at("Read gathered surfaces"))?;
    let carried = body
        .carried::<Label>(&order)
        .map_err(at("Read gathered surfaces"))?;
    let sorted = |labels: Vec<Option<Label>>, from: &[(usize, usize)]| {
        labels
            .into_iter()
            .map(|label| Some(from[label?.only(run)?]))
            .collect::<Option<Vec<(usize, usize)>>>()
            .ok_or("The surfaces could not be followed into one body.")
    };
    let faces = sorted(carried.faces, &faces)?;
    let edges = sorted(carried.edges, &edges)?;

    fn of<T: Clone>(
        sources: &[&ModelBody],
        from: &[(usize, usize)],
        list: impl Fn(&ModelBody) -> &Vec<Option<T>>,
    ) -> Vec<Option<T>> {
        from.iter()
            .map(|&(source, index)| list(sources[source])[index].clone())
            .collect()
    }
    let mut whole = ModelBody {
        step_paint: None,
        id: sources[0].id,
        kind: BodyKind::Surface,
        faces: of(sources, &faces, |body| &body.faces),
        face_axes: of(sources, &faces, |body| &body.face_axes),
        edge_faces: of(sources, &faces, |body| &body.edge_faces),
        face_sources: of(sources, &faces, |body| &body.face_sources),
        piece_faces: of(sources, &faces, |body| &body.piece_faces),
        topology_faces: of(sources, &faces, |body| &body.topology_faces),
        topology_edges: of(sources, &edges, |body| &body.topology_edges),
        border_names: of(sources, &edges, |body| &body.border_names),
        solid: Solid { body },
    };
    // Copies of one surface share these names. What they join in names their faces anew.
    clear_repeated(&mut whole.topology_faces);
    clear_repeated(&mut whole.topology_edges);
    Ok((whole, faces.into_iter().map(|(source, _)| source).collect()))
}

fn clear_repeated<K: Clone + Eq + std::hash::Hash>(keys: &mut [Option<K>]) {
    let mut count = HashMap::new();
    for key in keys.iter().flatten() {
        *count.entry(key.clone()).or_insert(0) += 1;
    }
    for key in keys {
        if key.as_ref().is_some_and(|key| count[key] > 1) {
            *key = None;
        }
    }
}

/// The groups `faces` fall into across the edges they share, each and all in ascending order.
pub(super) fn connected(record: &Brep, faces: &[usize]) -> Vec<Vec<usize>> {
    let wanted: HashSet<usize> = faces.iter().copied().collect();
    let mut neighbours: HashMap<usize, Vec<usize>> = HashMap::new();
    for edge in &record.edges {
        for pair in edge.uses.windows(2) {
            let (a, b) = (pair[0].face as usize, pair[1].face as usize);
            neighbours.entry(a).or_default().push(b);
            neighbours.entry(b).or_default().push(a);
        }
    }
    let mut starts: Vec<usize> = wanted.iter().copied().collect();
    starts.sort_unstable();
    let mut reached = HashSet::new();
    let mut groups = Vec::new();
    for start in starts {
        let mut group = Vec::new();
        let mut pending = vec![start];
        while let Some(face) = pending.pop() {
            if wanted.contains(&face) && reached.insert(face) {
                group.push(face);
                pending.extend(neighbours.get(&face).into_iter().flatten());
            }
        }
        if !group.is_empty() {
            group.sort_unstable();
            groups.push(group);
        }
    }
    groups
}

/// Whether no edge of `faces` borders on anything else, so that they enclose a space.
pub(super) fn closes(record: &Brep, faces: &[usize]) -> bool {
    let among = |face: u32| faces.binary_search(&(face as usize)).is_ok();
    record.edges.iter().all(|edge| {
        let inside = edge.uses.iter().filter(|usage| among(usage.face)).count();
        inside == 0 || (inside == edge.uses.len() && inside > 1)
    })
}

/// The history of a body relative to the first one, made from `middle` by `last`.
pub(super) fn through(middle: &History, last: History) -> History {
    History {
        faces: last
            .faces
            .into_iter()
            .map(|face| {
                let mut origins: Vec<FaceOrigin> = face
                    .origins
                    .iter()
                    .flat_map(|origin| match origin {
                        FaceOrigin::Face(face) => middle.faces[*face].origins.clone(),
                        _ => Vec::new(),
                    })
                    .collect();
                origins.sort_unstable();
                origins.dedup();
                let change = if origins.is_empty() {
                    Change::Generated
                } else {
                    face.change
                };
                FaceHistory { change, origins }
            })
            .collect(),
        edges: last
            .edges
            .into_iter()
            .map(|sources| {
                let mut origins: Vec<usize> = sources
                    .iter()
                    .flat_map(|&edge| middle.edges[edge].iter().copied())
                    .collect();
                origins.sort_unstable();
                origins.dedup();
                origins
            })
            .collect(),
    }
}

/// Takes the origins in `history` back past `moved`, a sheet's own offset, which makes one face
/// of each face and one edge of each edge.
fn before_move(history: &mut History, moved: &History) {
    for origin in history.faces.iter_mut().flat_map(|face| &mut face.origins) {
        let (at, source) = match origin {
            FaceOrigin::Face(at) | FaceOrigin::OffsetOf(at) => {
                let source = match moved.faces[*at].origins.first() {
                    Some(FaceOrigin::Face(face) | FaceOrigin::OffsetOf(face)) => Some(*face),
                    _ => None,
                };
                (at, source)
            }
            FaceOrigin::AlongEdge(at) => {
                let source = moved.edges[*at].first().copied();
                (at, source)
            }
        };
        if let Some(source) = source {
            *at = source;
        }
    }
}

/// The solids or the connected surfaces `joined` is made of, with the history of each relative
/// to `whole`.
fn separate(
    joined: Body,
    whole: &ModelBody,
    history: History,
) -> Result<Vec<(Body, History)>, String> {
    let (record, _) = joined.to_record().map_err(at("Read stitched surfaces"))?;
    let solids = record.material_regions().len();
    if solids > 0 && open_edges(&record).is_empty() {
        if solids == 1 {
            return Ok(vec![(joined, history)]);
        }
        return separate_solids(&joined, Some((whole, &history)))?
            .into_iter()
            .map(|(body, history)| Some((body, history?)))
            .collect::<Option<_>>()
            .ok_or_else(|| "The stitched solids could not be followed.".into());
    }
    Ok(surface_parts(joined)?
        .into_iter()
        .map(|(body, part)| match part {
            Some(part) => (body, through(&history, part)),
            None => (body, history.clone()),
        })
        .collect())
}

/// The connected surfaces `body` is made of, with the history of each relative to it unless it
/// is one already.
pub(crate) fn surface_parts(body: Body) -> Result<Vec<(Body, Option<History>)>, String> {
    let (record, order) = body.to_record().map_err(at("Read surfaces"))?;
    let all: Vec<usize> = (0..record.faces.len()).collect();
    let groups = connected(&record, &all);
    if groups.len() == 1 {
        return Ok(vec![(body, None)]);
    }
    groups
        .iter()
        .map(|group| {
            let others: Vec<usize> = all
                .iter()
                .copied()
                .filter(|face| group.binary_search(face).is_err())
                .collect();
            let (part, history) = recorded_into(&body, &order, Made::Plain, || {
                remove_faces(&body, &order, &others)
            })
            .map_err(at("Separate surfaces"))?;
            Ok((part, Some(history)))
        })
        .collect()
}

/// `body` with the space it encloses filled, if it is a surface without open edges: one that
/// closed beside others that did not.
fn closed(body: Body, history: History, tolerance: f64) -> Result<(Body, History), String> {
    let (record, order) = body.to_record().map_err(at("Read stitched surface"))?;
    if BodyKind::of(&record) == BodyKind::Solid || !open_edges(&record).is_empty() {
        return Ok((body, history));
    }
    let (solid, last) = recorded_into(&body, &order, Made::Plain, || {
        Ok(stitch(body.copy()?, tolerance)?.0)
    })
    .map_err(at("Fill the stitched surface"))?;
    Ok((solid, through(&history, last)))
}
