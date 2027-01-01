//! Steps that make sheet metal.

use std::collections::BTreeMap;

use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::history::{Made, recorded_into};
use solidcore_ops::provenance::Carrier;
use solidcore_ops::{Body, BooleanOp, Error};
use solidcore_record::brep::Brep;
use solidcore_record::{Plane, Seg2, Vec3};

use super::combine::{SolidPart, solid_parts};
use super::math::{cross, unit};
use super::naming::{finish_body, piece_name};
use super::profile::{CurveSide, Side, merge_curve_arcs};
use super::sheets::Label;
use super::steps::{
    BendStep, ContourFlangeStep, EdgeKey, ExtrudeDirection, ExtrusionExtents, ExtrusionStep,
    FaceKey, FlangeStep, Operation,
};
use super::surfaces::chain;
use super::{BodyId, BodyKind, ModelBody, Part};
use crate::model::at;
use crate::sheet_metal::bend::{self, Cut, Ground, Laid, OFF_SHEET};
use crate::sheet_metal::flange::{self, FlangeFrame};
use crate::sheet_metal::unfold::moved;
use crate::sheet_metal::{Strip, bent, sites};

const RUNS_IN: &str = "The bent wall runs into the sheet or into another wall. Change its sizes or offsets, or bend walls that meet at a corner in one operation.";

const TURNS_IN: &str = "The part that turns runs into the rest of the sheet. Change the angle, the radius or the line.";
const IN_THE_WAY: &str = "The bend needs a strip of flat sheet of one thickness. Another bend, a chamfer or a pocket is in its way.";
const NOT_ACROSS: &str =
    "The bend line does not go all the way across the sheet, so nothing can turn. Make it longer.";
const NO_ROOM: &str = "The bend does not fit between the line and the end of the sheet. Move the line or make the radius smaller.";

/// The bodies a Flange changed, how many of its edges were not found, and where the last wall is.
pub(crate) struct Flanged {
    pub bodies: Vec<ModelBody>,
    pub missing: usize,
    pub frame: FlangeFrame,
}

pub(super) type Names = Vec<(FaceKey, Option<Plane>)>;

impl Part {
    /// A sheet bent along a chain of sketch curves. Its faces are those of an extrusion of its
    /// section, named after the curves: see [`Strip::sides`].
    pub(super) fn contour_flange(&self, step: ContourFlangeStep) -> Result<ModelBody, String> {
        if !step.length.is_finite() || step.length <= 0.0 {
            return Err("The length must be more than zero.".into());
        }
        let curves: Vec<CurveSide> = step.curves.into_iter().map(merge_curve_arcs).collect();
        let chain = chain(&curves, "bend a sheet along")?;
        if chain.stops.is_none() {
            return Err("The curves close into a loop, and a closed sheet cannot be bent from a flat one. Leave a gap.".into());
        }
        let path = chain
            .walk(&curves)
            .map(|(curve, place, segment)| {
                let name = if curve.segments.len() == 1 {
                    curve.id.clone()
                } else {
                    format!("{}:{place}", curve.id)
                };
                (name, segment)
            })
            .collect();
        let Strip { region, sides } = bent(path, step.thickness, step.radius, step.flip_side)?;

        let mut lines = Vec::new();
        let mut arcs = Vec::new();
        for (id, segment) in sides {
            match segment {
                Seg2::Line { a, b } => lines.push(Side { id, a, b }),
                _ => arcs.push(CurveSide {
                    id,
                    segments: vec![segment],
                }),
            }
        }
        let (direction, depth) = if step.symmetric {
            (ExtrudeDirection::Symmetric, 0.5 * step.length)
        } else {
            (ExtrudeDirection::One, step.length)
        };
        let mut bodies = self.extrude(ExtrusionStep {
            id: step.id,
            support: step.support,
            plane: step.plane,
            profile: Some(region),
            profiles: Vec::new(),
            faces: Vec::new(),
            depth,
            taper_angle: 0.0,
            extents: ExtrusionExtents {
                direction,
                ..ExtrusionExtents::default()
            },
            operation: Operation::New,
            target: None,
            reverse: step.reverse,
            sides: lines,
            circular_sides: Vec::new(),
            curve_sides: arcs,
        })?;
        match (bodies.pop(), bodies.is_empty()) {
            (Some(body), true) => Ok(body),
            _ => Err("The sheet came out in several pieces.".into()),
        }
    }
}

impl Part {
    /// Walls bent up from the edges still found, or none when none is.
    pub(crate) fn flange(&self, step: &FlangeStep) -> Result<Option<Flanged>, String> {
        if step.edges.is_empty() {
            return Err("Select edges of a sheet.".into());
        }
        flange::check(&step.sizes)?;
        let mut groups = BTreeMap::<BodyId, Vec<&EdgeKey>>::new();
        for pick in &step.edges {
            let edges = groups.entry(pick.body).or_default();
            if edges.contains(&&pick.edge) {
                return Err("An edge can only be selected once.".into());
            }
            edges.push(&pick.edge);
        }
        let last = step.edges.last().map(|pick| pick.body);
        let mut missing = 0;
        let mut bodies = Vec::with_capacity(groups.len());
        let mut frame = None;
        for (id, edges) in groups {
            let source = self.body(id)?;
            if source.kind != BodyKind::Solid {
                return Err("A flange needs a solid sheet, not a surface.".into());
            }
            let (record, _) = source
                .solid
                .body
                .to_record()
                .map_err(at("Read the sheet"))?;
            let found: Vec<(&EdgeKey, usize)> = edges
                .iter()
                .filter_map(|&key| Some((key, source.edge_index(&record, key)?)))
                .collect();
            missing += edges.len() - found.len();
            if found.is_empty() {
                continue;
            }
            let (body, own) = source.flange(step, &found)?;
            if frame.is_none() || last == Some(id) {
                frame = Some(own);
            }
            bodies.push(body);
        }
        Ok(frame.map(|frame| Flanged {
            bodies,
            missing,
            frame,
        }))
    }
}

impl ModelBody {
    /// This sheet with a wall at each of `edges`, and where the last of them is.
    ///
    /// The faces of a wall are named by the two faces its edge was between and by what they are:
    /// `edge:<feature>:<role>|<feature>:<role>/wall`, and so on (see [`flange::Made::role`]).
    fn flange(
        &self,
        step: &FlangeStep,
        edges: &[(&EdgeKey, usize)],
    ) -> Result<(ModelBody, FlangeFrame), String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read the sheet"))?;
        let indices: Vec<usize> = edges.iter().map(|&(_, index)| index).collect();
        let sites = sites(base, &indices, step.flip)?;

        let run = Label::next_run();
        let mut names = Names::new();
        let (mut cutters, mut walls) = (Vec::new(), Vec::new());
        let mut last = None;
        let mut expected = 0.0;
        for (index, (key, _)) in edges.iter().enumerate() {
            let made = flange::wall(&step.sizes, &sites, index)?;
            if let EdgeKey::Faces { faces: [a, b] } = key {
                let edge = format!("edge:{}:{}|{}:{}", a.feature, a.role, b.feature, b.role);
                label(&made.wall, run, &mut names, |point, normal, round| {
                    let role = made.role(&sites[index], (point, normal), round)?;
                    let key = FaceKey {
                        feature: step.id,
                        role: format!("{edge}/{role}"),
                        place: Default::default(),
                    };
                    let frame = matches!(role.as_str(), "wall" | "wall/back")
                        .then(|| made.wall_plane(&sites[index]));
                    Some((key, frame))
                })?;
            }
            expected += volume(&made.wall)?;
            cutters.extend(made.cutters);
            walls.push(made.wall);
            last = Some(made.frame);
        }
        let frame = last.ok_or("Select edges of a sheet.")?;

        let mut kept = 0.0;
        let (body, history) = recorded_into(base, &order, Made::Plain, || {
            let mut sheet = base.copy()?;
            if !cutters.is_empty() {
                sheet = boolean(sheet, union_all(cutters)?, BooleanOp::Subtract)?
                    .ok_or(Error::Empty)?;
            }
            kept = sheet.volume(1e-9)?;
            let mut parts = vec![sheet];
            parts.extend(walls);
            union_all(parts)
        })
        .map_err(at("Bend the flange up"))?;
        expected += kept;
        if (volume(&body)? - expected).abs() > 1e-6 * expected.max(1.0) {
            return Err(RUNS_IN.into());
        }
        let mut body = finish_body(self.id, body, Some((self, &history)), step.id, &[])?;
        body.name_labelled(step.id, run, &names)?;
        Ok((body, frame))
    }
}

/// A sheet cut along a bend.
struct Divided {
    laid: Laid,
    /// The part that stays, and the one that turns, both where they were.
    parts: [Vec<SolidPart>; 2],
    /// How large the sheet is on the two sides of the line.
    sizes: [f64; 2],
}

impl Divided {
    /// Whether what stays is the larger part, or the first of two that are even.
    fn keeps_larger(&self, first: bool) -> bool {
        let [still, turned] = self.sizes;
        if (still - turned).abs() <= 1e-6 * (still + turned) {
            first
        } else {
            still > turned
        }
    }
}

impl Part {
    /// A sheet bent along a line on one of its walls.
    pub(crate) fn bend(&self, step: &BendStep) -> Result<(ModelBody, FlangeFrame), String> {
        bend::check(&step.sizes)?;
        let [curve] = step.curves.as_slice() else {
            return Err("Select one line to bend the sheet along.".into());
        };
        let line = merge_curve_arcs(curve.clone())
            .line()
            .ok_or("A sheet bends along a straight line only. Select a line.")?;
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &[])?;
        let place = |p: solidcore_record::Vec2| plane.origin + plane.x * p.x + plane.y * p.y;
        let line = [place(line.a), place(line.b)];
        let normal = unit(cross(plane.x, plane.y)).ok_or(OFF_SHEET)?;

        if let Some(id) = step.body {
            let body = self.body(id)?;
            if body.kind != BodyKind::Solid {
                return Err("A bend needs a solid sheet, not a surface.".into());
            }
            let ground = Ground::find(&body.solid.body, line, normal)?.ok_or(OFF_SHEET)?;
            return body.bend(step, &ground);
        }
        let mut failure = None;
        for body in self.solids() {
            if self.flat_patterns.contains_key(&body.id) {
                continue;
            }
            let found = Ground::find(&body.solid.body, line, normal)
                .and_then(|ground| ground.map(|ground| body.bend(step, &ground)).transpose());
            match found {
                Ok(Some(bent)) => return Ok(bent),
                Ok(None) => {}
                Err(error) => {
                    failure.get_or_insert(error);
                }
            }
        }
        Err(failure.unwrap_or_else(|| OFF_SHEET.into()))
    }
}

impl ModelBody {
    fn bend(&self, step: &BendStep, ground: &Ground) -> Result<(ModelBody, FlangeFrame), String> {
        let wanted =
            |divided: &Divided, first| divided.keeps_larger(first) != step.sizes.other_side;
        // Where the strip goes depends on which part turns, so one is tried and then the other.
        let first = self.divide(ground.lay(&step.sizes, 1.0)?);
        let divided = match first {
            Ok(divided) if wanted(&divided, true) => divided,
            first => match (first, self.divide(ground.lay(&step.sizes, -1.0)?)) {
                (_, Ok(second)) if wanted(&second, false) => second,
                (Ok(first), Ok(_)) => first,
                (Ok(_), Err(error)) | (Err(error), _) => return Err(error),
            },
        };
        self.turn(step.id, divided)
    }

    /// Cuts the strips of the bend out, and sorts what is left by the side of them it is on.
    fn divide(&self, mut laid: Laid) -> Result<Divided, String> {
        let base = &self.solid.body;
        let sheet = base.copy().map_err(at("Copy the sheet"))?;
        let (record, order) = sheet.to_record().map_err(at("Read the sheet"))?;
        let run = Label::next_run();
        let count = record.faces.len();
        let labels = (0..count)
            .map(|face| (Carrier::Face(face), Label::new(run, face)))
            .collect();
        sheet
            .attach(&order, labels)
            .map_err(at("Follow the sheet"))?;
        const CUTS: [Cut; 3] = [Cut::Still, Cut::Turned, Cut::Clear];
        let cutters = std::mem::take(&mut laid.cutters);
        for cutter in &cutters {
            let (record, order) = cutter.to_record().map_err(at("Read the strip"))?;
            let mut labels = Vec::new();
            for face in 0..record.faces.len() {
                let normal = cutter
                    .face_plane_normal(&order, face)
                    .map_err(at("Read the strip"))?
                    .ok_or("A side of the strip is not flat.")?;
                let cut = laid.cut(normal.value.into());
                let place = CUTS.iter().position(|&other| other == cut).unwrap_or(2);
                labels.push((Carrier::Face(face), Label::new(run, count + place)));
            }
            cutter
                .attach(&order, labels)
                .map_err(at("Follow the strip"))?;
        }
        let whole = volume(base)?;
        let rest = union_all(cutters)
            .and_then(|cutter| boolean(sheet, cutter, BooleanOp::Subtract))
            .map_err(at("Cut the sheet along the bend"))?
            .ok_or(NO_ROOM)?;
        let taken = whole - volume(&rest)?;
        if (taken - laid.volume).abs() > 1e-6 * whole.max(1.0) {
            return Err(IN_THE_WAY.into());
        }

        let (_, order) = rest.to_record().map_err(at("Read the cut sheet"))?;
        let carried = rest
            .carried::<Label>(&order)
            .map_err(at("Follow the sheet"))?;
        let mut parts = [Vec::new(), Vec::new()];
        let mut sizes = [laid.before * taken, (1.0 - laid.before) * taken];
        for mut part in solid_parts(&rest)? {
            let mut cuts = [false; 3];
            for face in &mut part.faces {
                let from = carried.faces[*face]
                    .as_ref()
                    .and_then(|label| label.all(run).first().copied());
                if let Some(cut) = from.and_then(|from| from.checked_sub(count)) {
                    cuts[cut] = true;
                }
                // From here on, the face of the whole sheet it was, if it was one.
                *face = from.filter(|&from| from < count).unwrap_or(usize::MAX);
            }
            let side = match cuts {
                [_, _, true] => return Err(IN_THE_WAY.into()),
                [true, true, _] => return Err(NOT_ACROSS.into()),
                [_, turned, _] => usize::from(turned),
            };
            sizes[side] += volume(&part.body)?;
            parts[side].push(part);
        }
        if parts.iter().any(Vec::is_empty) {
            return Err(NO_ROOM.into());
        }
        Ok(Divided { laid, parts, sizes })
    }

    /// Turns one part of a cut sheet, and joins the two by the strips laid round the bend.
    ///
    /// The faces keep their names. Of one that is in several pieces now, that on the part that
    /// stays keeps it, or the largest of them, and the others take `<name>:piece:<k>`. Those of
    /// the bend are named by [`Laid::role`].
    fn turn(&self, feature: u32, divided: Divided) -> Result<(ModelBody, FlangeFrame), String> {
        let Divided { laid, parts, .. } = divided;
        let (keys, named) = self.face_names();
        let run = Label::next_run();
        let mut names = Names::new();
        let mut ranks = Vec::new();
        let mut bodies = Vec::new();
        for (rank, parts) in parts.into_iter().enumerate() {
            for SolidPart { body, faces, .. } in parts {
                let (_, order) = body.to_record().map_err(at("Read the cut sheet"))?;
                let mut labels = Vec::new();
                for (face, source) in faces.into_iter().enumerate() {
                    let Some(key) = keys
                        .get(source)
                        .cloned()
                        .flatten()
                        .filter(|_| named[source])
                    else {
                        continue;
                    };
                    let frame = self.planar_face(source).map(|face| match rank {
                        0 => face.frame,
                        _ => moved(&laid.motion, face.frame),
                    });
                    labels.push((Carrier::Face(face), Label::new(run, names.len())));
                    names.push((key, frame));
                }
                body.attach(&order, labels).map_err(at("Name the sheet"))?;
                if rank == 1 {
                    body.transform(&laid.motion).map_err(at("Turn the sheet"))?;
                }
                bodies.push(body);
            }
            ranks.push(names.len());
        }
        for strip in &laid.strips {
            label(strip, run, &mut names, |point, normal, _| {
                let role = laid.role(point, normal)?.into();
                Some((
                    FaceKey {
                        feature,
                        role,
                        place: Default::default(),
                    },
                    None,
                ))
            })?;
        }
        bodies.extend(laid.strips);
        let mut expected = 0.0;
        for body in &bodies {
            expected += volume(body)?;
        }
        let body = union_all(bodies).map_err(at("Join the bent sheet"))?;
        if (volume(&body)? - expected).abs() > 1e-6 * expected.max(1.0) {
            return Err(TURNS_IN.into());
        }
        let mut body = finish_body(self.id, body, None, feature, &[])?;
        body.name_ranked(run, &names, &ranks, &[])?;
        Ok((body, laid.frame))
    }

    /// Names faces by the labels of `run` they carry. Of several names the first counts, unless
    /// `chosen` has another for the face, by its place in `names`. Of several faces with one name, the first keeps it by where in `names`, parted at `ranks`, it
    /// is from, and then the largest; the others take `<name>:piece:<k>`.
    pub(super) fn name_ranked(
        &mut self,
        run: u64,
        names: &Names,
        ranks: &[usize],
        chosen: &[Option<usize>],
    ) -> Result<(), String> {
        let body = &self.solid.body;
        let (record, order) = body.to_record().map_err(at("Read named faces"))?;
        let carried = body
            .carried::<Label>(&order)
            .map_err(at("Read named faces"))?;
        let mut found = Vec::new();
        for face in 0..record.faces.len() {
            let first = carried.faces[face]
                .as_ref()
                .and_then(|label| label.all(run).first().copied());
            let Some(name) = chosen.get(face).copied().flatten().or(first) else {
                continue;
            };
            let from = first.unwrap_or(name);
            let rank = ranks.iter().filter(|&&rank| rank <= from).count();
            let area = body
                .face_area(&order, face, 1e-6)
                .map_err(at("Measure named faces"))?;
            found.push((rank, area, face, name));
        }
        found.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)).then(a.2.cmp(&b.2)));
        let mut faces: Vec<(usize, FaceKey, Option<Plane>)> = Vec::new();
        for (index, &(_, _, face, name)) in found.iter().enumerate() {
            let (key, frame) = &names[name];
            let pieces = found[..index]
                .iter()
                .filter(|&&(.., other)| names[other].0 == *key)
                .count();
            // An earlier operation may have named its own pieces this way.
            let key = (pieces..)
                .map(|piece| FaceKey {
                    feature: key.feature,
                    role: piece_name(&key.role, piece),
                    place: Default::default(),
                })
                .find(|key| {
                    pieces == 0
                        || !(names.iter().any(|(other, _)| other == key)
                            || faces.iter().any(|(_, other, _)| other == key))
                })
                .ok_or("Name the sheet")?;
            faces.push((face, key, *frame));
        }
        self.give_names(faces)
    }
}

pub(super) fn volume(body: &Body) -> Result<f64, String> {
    body.volume(1e-9).map_err(at("Measure the sheet"))
}

/// Labels the faces of `body` for [`ModelBody::name_labelled`], each by what `name` says of a
/// point inside it, the way out there and the corners of the face.
pub(super) fn label(
    body: &Body,
    run: u64,
    names: &mut Names,
    name: impl Fn(Vec3, Vec3, &[Vec3]) -> Option<(FaceKey, Option<Plane>)>,
) -> Result<(), String> {
    let (record, order) = body.to_record().map_err(at("Read the flange"))?;
    let mut labels = Vec::new();
    for face in 0..record.faces.len() {
        let point = body
            .face_internal_point(&order, face)
            .map_err(at("Read the flange"))?;
        let Some(normal) = body
            .face_normal_at_point(&order, face, point)
            .map_err(at("Read the flange"))?
        else {
            continue;
        };
        let round = corners(&record, face);
        if let Some(named) = name(point.into(), normal.value.into(), &round) {
            labels.push((Carrier::Face(face), Label::new(run, names.len())));
            names.push(named);
        }
    }
    body.attach(&order, labels).map_err(at("Name the flange"))
}

fn corners(record: &Brep, face: usize) -> Vec<Vec3> {
    record
        .edges
        .iter()
        .filter(|edge| edge.uses.iter().any(|used| used.face as usize == face))
        .flat_map(|edge| edge.vertices)
        .map(|vertex| record.vertices[vertex as usize].point.into())
        .collect()
}
