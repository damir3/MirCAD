//! Unfold, which lays bends of a sheet flat where it is, and Refold, which bends it back with all
//! that was done to it in between.

use solidcore_ops::affine::Matrix;
use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::measure::PointClass;
use solidcore_ops::provenance::Carrier;
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::{Plane, Vec3};

use super::combine::{SolidPart, solid_parts};
use super::math::dot;
use super::naming::finish_body;
use super::sheet_metal::{Names, volume};
use super::sheets::Label;
use super::steps::{FaceKey, RefoldStep, Step, UnfoldStep};
use super::{BodyId, BodyKind, ModelBody, Part, face_wall};
use crate::emboss::Wall;
use crate::model::at;
use crate::move_copy::{MoveObject, apply_point, is_identity, step_motion};
use crate::sheet_metal::unfold::{Strip, Unfolding, back, moved, then};
use crate::sheet_metal::{TOUCHING, Trouble};

pub(super) const MISSING_UNFOLD_FACE: &str =
    "The fixed face or a bend of the unfolding is missing or ambiguous. Select it again.";

const IN_THE_WAY: &str = "Something stands on a bend or runs past it, so the bend cannot be laid flat. Unfold the sheet before adding it.";
const ASKEW: &str = "A cut does not go square through a bend, so the bend cannot be laid flat. Unfold the sheet before cutting it there.";
const LAID_OVER: &str = "The sheet runs into itself when it is laid flat.";
const NOT_OPEN: &str = "There is no unfolded sheet to fold back. It may be folded back already.";
const LATER: &str = "The sheet was unfolded again since. Refold the later Unfold first.";
const SCALED: &str = "The sheet was scaled since it was unfolded, so it cannot be folded back. Scale it after the Refold.";
const TURNED: &str = "A Bend turned a part of the sheet with bends still to fold back. Move that Bend after the Refold.";
const NOT_THROUGH: &str = "A bend is no longer a flat strip cut straight through. Keep pockets, chamfers and fillets off the bends, or make them after the Refold.";
const TIED: &str = "Walls of the flat sheet were joined past a bend, so it cannot be folded back. Leave a gap there.";
const FOLDS_IN: &str = "The sheet runs into itself when it is folded back. Change what was added to it while it was flat.";

/// How much a close cut may take besides the bends (mm³).
const CLOSE_CUT: f64 = 1e-3;
/// How far off a surface a point on it may be (mm).
const ON_SURFACE: f64 = 1e-4;
/// The same where one of the two is a curve laid round a bend, which is only so exact.
const ROUND_BEND: f64 = 1e-3;

/// A sheet that Unfold laid flat and that no Refold bent back yet.
pub(crate) struct OpenSheet {
    /// The Unfold.
    id: u32,
    body: BodyId,
    unfolding: Unfolding,
    bent: Known,
    /// Where the sheet was moved to since.
    motion: Option<Matrix>,
    /// Why it cannot be folded back any more.
    spoiled: Option<&'static str>,
}

/// The faces of a body, to look up by a place.
struct Known {
    body: Body,
    faces: Vec<KnownFace>,
}

struct KnownFace {
    wall: Option<Wall>,
    key: Option<FaceKey>,
    frame: Option<Plane>,
}

impl OpenSheet {
    pub(super) fn is_of(&self, unfold: u32) -> bool {
        self.id == unfold
    }
}

impl Known {
    fn of(source: &ModelBody) -> Result<Self, String> {
        let body = source.solid.body.copy().map_err(at("Copy the sheet"))?;
        let (record, _) = body.to_record().map_err(at("Read the sheet"))?;
        // A name by its number in the operation that made it is kept as well: that of the next
        // operation would be another one.
        let faces = source
            .face_keys()
            .into_iter()
            .enumerate()
            .map(|(face, key)| KnownFace {
                wall: face_wall(&record, face),
                key,
                frame: source.planar_face(face).map(|face| face.frame),
            })
            .collect();
        Ok(Self { body, faces })
    }

    /// The face that `point` is on within `reach`, with this way out there.
    fn at(&self, point: Vec3, normal: Vec3, reach: f64) -> Result<Option<&KnownFace>, String> {
        let (_, order) = self.body.to_record().map_err(at("Read the sheet"))?;
        for (index, face) in self.faces.iter().enumerate() {
            // A face of another shape is a side of a cut, which must hold the point itself.
            if face
                .wall
                .is_none_or(|wall| lies_on(&wall, point, normal, reach))
                && self
                    .body
                    .point_on_face(&order, index, point.into(), reach)
                    .map_err(at("Read the sheet"))?
                    .is_some()
                && self
                    .body
                    .face_normal_at_point(&order, index, point.into())
                    .ok()
                    .flatten()
                    .is_none_or(|out| dot(out.value.into(), normal) > 0.0)
            {
                return Ok(Some(face));
            }
        }
        Ok(None)
    }

    /// A named face on the surface that `point` is on.
    fn beside(&self, point: Vec3, normal: Vec3) -> Option<&KnownFace> {
        self.faces.iter().find(|face| {
            face.key.is_some()
                && face
                    .wall
                    .is_some_and(|wall| lies_on(&wall, point, normal, ON_SURFACE))
        })
    }

    fn find(&self, key: &FaceKey) -> Option<usize> {
        self.faces
            .iter()
            .position(|face| face.key.as_ref() == Some(key))
    }

    /// Of the names each face of `body` was given, the first of a face of these that it has a part
    /// of. `names` go on from there where `place` has a better one, by a point inside the face and
    /// the way out there. `carried` tells where these faces went, for each of the names.
    fn choose(
        &self,
        body: &Body,
        run: u64,
        names: &mut Names,
        carried: &[(usize, Matrix)],
        place: impl Fn(Vec3, Vec3) -> Result<Option<(FaceKey, Option<Plane>)>, String>,
    ) -> Result<Vec<Option<usize>>, String> {
        let (record, order) = body.to_record().map_err(at("Read the sheet"))?;
        let labels = body
            .carried::<Label>(&order)
            .map_err(at("Name the sheet"))?;
        let (_, own) = self.body.to_record().map_err(at("Read the sheet"))?;
        let mut chosen = vec![None; record.faces.len()];
        for (face, chosen) in chosen.iter_mut().enumerate() {
            let point = body
                .face_internal_point(&order, face)
                .map_err(at("Read the sheet"))?;
            let normal = body
                .face_normal_at_point(&order, face, point)
                .map_err(at("Read the sheet"))?;
            if let Some(normal) = normal
                && let Some(named) = place(point.into(), normal.value.into())?
            {
                *chosen = Some(names.len());
                names.push(named);
                continue;
            }
            let given = labels.faces[face]
                .as_ref()
                .map_or(&[][..], |label| label.all(run));
            if given.len() < 2 {
                continue;
            }
            for &name in given {
                let Some((source, motion)) = carried.get(name) else {
                    continue;
                };
                let inside = self
                    .body
                    .face_internal_point(&own, *source)
                    .map_err(at("Read the sheet"))?;
                let there = apply_point(motion, inside);
                let here = apply_point(&back(motion), point);
                let on = |body: &Body, order, face, point| {
                    body.point_on_face(order, face, point, ON_SURFACE)
                        .map(|found| found.is_some())
                        .map_err(at("Read the sheet"))
                };
                if on(body, &order, face, there)? || on(&self.body, &own, *source, here)? {
                    *chosen = Some(name);
                    break;
                }
            }
        }
        Ok(chosen)
    }
}

/// Whether the surface goes through `point` square to `normal`.
fn lies_on(wall: &Wall, point: Vec3, normal: Vec3, reach: f64) -> bool {
    let off = match *wall {
        Wall::Flat { origin, normal } => dot(point - origin, normal),
        Wall::Round {
            origin,
            axis,
            radius,
            slope,
        } => {
            let from = point - origin;
            let height = dot(from, axis);
            let away = from - axis * height;
            dot(away, away).sqrt() - radius - slope * height
        }
    };
    off.abs() <= reach
        && wall
            .normal(point)
            .is_some_and(|own| dot(own, normal).abs() > 1.0 - reach)
}

/// A sheet cut apart along its bends.
struct Apart {
    pieces: Vec<Piece>,
    /// How much was cut out.
    taken: f64,
}

struct Piece {
    body: Body,
    /// The part of the sheet it is of.
    part: usize,
    /// The faces of the sheet each of its own is from. Cutting along a bend joins faces on both
    /// sides of it that lie in one plane.
    from: Vec<Vec<usize>>,
}

/// Why a sheet does not come apart.
enum Whole {
    /// A piece is on both sides of a bend.
    Tied,
    Failed(String),
}

impl From<String> for Whole {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

/// Cuts `sheet` by a cutter for each strip. `end` tells which end of its strip a point of a cutter
/// is at, and `part_at` the part of a piece no bend reaches.
fn apart(
    unfolding: &Unfolding,
    sheet: &Body,
    cutters: Vec<Body>,
    end: impl Fn(&Strip, Vec3) -> Option<usize>,
) -> Result<Apart, Whole> {
    let whole = volume(sheet)?;
    let sheet = sheet.copy().map_err(at("Copy the sheet"))?;
    let (record, order) = sheet.to_record().map_err(at("Read the sheet"))?;
    let run = Label::next_run();
    let count = record.faces.len();
    let labels = (0..count)
        .map(|face| (Carrier::Face(face), Label::new(run, face)))
        .collect();
    sheet
        .attach(&order, labels)
        .map_err(at("Follow the sheet"))?;
    for (strip, cutter) in unfolding.strips.iter().zip(&cutters) {
        let (record, order) = cutter.to_record().map_err(at("Read a bend"))?;
        let mut labels = Vec::new();
        for face in 0..record.faces.len() {
            let point = cutter
                .face_internal_point(&order, face)
                .map_err(at("Read a bend"))?;
            if let Some(end) = end(strip, point.into()) {
                labels.push((
                    Carrier::Face(face),
                    Label::new(run, count + strip.parts[end]),
                ));
            }
        }
        cutter.attach(&order, labels).map_err(at("Follow a bend"))?;
    }
    let rest = union_all(cutters)
        .and_then(|cutter| boolean(sheet, cutter, BooleanOp::Subtract))
        .map_err(at("Cut the sheet along its bends"))?;
    let Some(rest) = rest else {
        return Ok(Apart {
            pieces: Vec::new(),
            taken: whole,
        });
    };
    let taken = whole - volume(&rest)?;
    let (_, order) = rest.to_record().map_err(at("Read the cut sheet"))?;
    let carried = rest
        .carried::<Label>(&order)
        .map_err(at("Follow the sheet"))?;
    let mut pieces = Vec::new();
    for SolidPart { body, faces, .. } in solid_parts(&rest)? {
        let mut part = None;
        let mut sources = Vec::new();
        for face in faces {
            let from = carried.faces[face]
                .as_ref()
                .map_or(&[][..], |label| label.all(run));
            for cut in from.iter().filter_map(|from| from.checked_sub(count)) {
                if part.replace(cut).is_some_and(|other| other != cut) {
                    return Err(Whole::Tied);
                }
            }
            sources.push(from.iter().copied().filter(|&from| from < count).collect());
        }
        let part = match part {
            Some(part) => part,
            None => reached(unfolding, &body)?,
        };
        pieces.push(Piece {
            body,
            part,
            from: sources,
        });
    }
    // The first names given count, and those of the part that stays come first.
    pieces.sort_by_key(|piece| piece.part);
    Ok(Apart { pieces, taken })
}

/// The part of the flat sheet that a piece with no bend left at it is of.
fn reached(unfolding: &Unfolding, piece: &Body) -> Result<usize, String> {
    let (record, order) = piece.to_record().map_err(at("Read the cut sheet"))?;
    for face in 0..record.faces.len() {
        let point = piece
            .face_internal_point(&order, face)
            .map_err(at("Read the cut sheet"))?;
        if let Some(part) = unfolding.part_at(point.into()) {
            return Ok(part);
        }
    }
    Ok(0)
}

/// Labels each face of `body` by the names that `name` has for it, given a point inside it and the
/// way out there.
fn name_faces(
    body: &Body,
    run: u64,
    names: &mut Names,
    name: impl Fn(usize, Vec3, Vec3) -> Result<Names, String>,
) -> Result<(), String> {
    let (record, order) = body.to_record().map_err(at("Read the sheet"))?;
    let mut labels = Vec::new();
    for face in 0..record.faces.len() {
        let point = body
            .face_internal_point(&order, face)
            .map_err(at("Read the sheet"))?;
        let Some(normal) = body
            .face_normal_at_point(&order, face, point)
            .map_err(at("Read the sheet"))?
        else {
            continue;
        };
        let named = name(face, point.into(), normal.value.into())?;
        if !named.is_empty() {
            let from = (names.len()..names.len() + named.len()).collect();
            labels.push((Carrier::Face(face), Label::several(run, from)));
            names.extend(named);
        }
    }
    body.attach(&order, labels).map_err(at("Name the sheet"))
}

/// Joins the pieces of a sheet, or gives `clash` where they run into one another.
fn joined(bodies: Vec<Body>, clash: &str) -> Result<Body, String> {
    let mut expected = 0.0;
    for body in &bodies {
        expected += volume(body)?;
    }
    let body = union_all(bodies).map_err(at("Join the sheet"))?;
    if (volume(&body)? - expected).abs() > 1e-6 * expected.max(1.0) {
        return Err(clash.into());
    }
    Ok(body)
}

impl Part {
    /// A sheet with some or all of its bends laid flat, and what to fold it back by.
    ///
    /// The faces keep their names. Where several become one, it has the name of that on the part
    /// that stays.
    pub(super) fn unfold(&self, step: &UnfoldStep) -> Result<(ModelBody, OpenSheet), Trouble> {
        if !(0.0..=1.0).contains(&step.k_factor) {
            return Err("The K factor must be from 0 to 1.".to_string().into());
        }
        let source = self.body(step.face.body)?;
        if source.kind != BodyKind::Solid {
            return Err("Unfold needs a solid sheet, not a surface."
                .to_string()
                .into());
        }
        let find = |key: &FaceKey| {
            source
                .face_index(key)
                .ok_or_else(|| MISSING_UNFOLD_FACE.to_string())
        };
        let face = find(&step.face.face)?;
        let chosen = match &step.bends {
            None => None,
            Some(bends) if bends.is_empty() => {
                return Err("Select bends to unfold.".to_string().into());
            }
            Some(bends) if bends.iter().any(|bend| bend.body != step.face.body) => {
                return Err("Select bends of the same sheet as the fixed face."
                    .to_string()
                    .into());
            }
            Some(bends) => Some(
                bends
                    .iter()
                    .map(|bend| find(&bend.face))
                    .collect::<Result<Vec<_>, _>>()?,
            ),
        };
        let unfolding =
            Unfolding::read(&source.solid.body, face, chosen.as_deref(), step.k_factor)?;
        let bent = Known::of(source)?;
        let body = source.laid_flat(step.id, &unfolding, &bent)?;
        Ok((
            body,
            OpenSheet {
                id: step.id,
                body: source.id,
                unfolding,
                bent,
                motion: None,
                spoiled: None,
            },
        ))
    }

    /// The sheet that an Unfold laid flat, bent back. The faces it had before have their names
    /// again, and those made since keep theirs.
    pub(super) fn refold(&self, step: &RefoldStep) -> Result<ModelBody, Trouble> {
        let open = self
            .open_sheets
            .iter()
            .rfind(|sheet| sheet.id == step.unfold)
            .ok_or_else(|| NOT_OPEN.to_string())?;
        let last = self
            .open_sheets
            .iter()
            .rfind(|sheet| sheet.body == open.body);
        if last.is_some_and(|last| last.id != open.id) {
            return Err(LATER.to_string().into());
        }
        if let Some(why) = open.spoiled {
            return Err(why.to_string().into());
        }
        self.body(open.body)?.bent_back(step.id, open)
    }

    /// Keeps up with what `step`, just made, did to the sheets still to fold back.
    /// `before` tells which of their marks were in them before it.
    pub(super) fn follow_open_sheets(
        &mut self,
        step: &Followed,
        before: Vec<(usize, Vec<bool>)>,
    ) -> Result<(), String> {
        for (index, before) in before {
            let after = self.marked(&self.open_sheets[index])?;
            // Its own bend takes material from the strips it crosses as well.
            if before
                .iter()
                .zip(after)
                .any(|(&before, after)| before && !after)
            {
                self.open_sheets[index].spoiled = Some(TURNED);
            }
        }
        for sheet in &mut self.open_sheets {
            match step {
                Followed::Moved(bodies, motion) if bodies.contains(&sheet.body) => {
                    sheet.motion = Some(match &sheet.motion {
                        Some(earlier) => then(earlier, motion),
                        None => *motion,
                    });
                }
                Followed::Scaled(bodies) if bodies.contains(&sheet.body) => {
                    sheet.spoiled = Some(SCALED);
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Which marks of the sheets that `step` may turn a part of are in them.
    pub(super) fn open_marks(&self, step: &Followed) -> Result<Vec<(usize, Vec<bool>)>, String> {
        let Followed::Bent(body) = step else {
            return Ok(Vec::new());
        };
        self.open_sheets
            .iter()
            .enumerate()
            .filter(|(_, sheet)| body.is_none_or(|body| body == sheet.body))
            .map(|(index, sheet)| Ok((index, self.marked(sheet)?)))
            .collect()
    }

    fn marked(&self, sheet: &OpenSheet) -> Result<Vec<bool>, String> {
        let Ok(body) = self.body(sheet.body) else {
            return Ok(Vec::new());
        };
        let marks: Vec<[f64; 3]> = sheet
            .unfolding
            .marks()
            .into_iter()
            .map(|mark| match &sheet.motion {
                Some(motion) => apply_point(motion, mark.into()),
                None => mark.into(),
            })
            .collect();
        Ok(body
            .solid
            .body
            .classify_points(&marks)
            .map_err(at("Read the flat sheet"))?
            .into_iter()
            .map(|class| matches!(class, Ok(PointClass::Inside)))
            .collect())
    }
}

/// What a step does to a sheet that is still to be folded back, besides cutting and adding.
pub(super) enum Followed {
    Moved(Vec<BodyId>, Matrix),
    Scaled(Vec<BodyId>),
    /// A part of a sheet, or of any where none is named, may turn.
    Bent(Option<BodyId>),
    Other,
}

impl Followed {
    pub fn of(step: &Step) -> Self {
        match step {
            Step::Move(step) if step.object == MoveObject::Bodies && !step.create_copy => {
                match step_motion(step) {
                    Ok((motion, _)) if !is_identity(&motion) => {
                        Self::Moved(step.bodies.clone(), motion)
                    }
                    _ => Self::Other,
                }
            }
            Step::Scale(step) => Self::Scaled(step.bodies.clone()),
            Step::Bend(step) => Self::Bent(step.body),
            _ => Self::Other,
        }
    }
}

impl ModelBody {
    fn laid_flat(
        &self,
        feature: u32,
        unfolding: &Unfolding,
        bent: &Known,
    ) -> Result<ModelBody, Trouble> {
        let mut strips = 0.0;
        for strip in &unfolding.strips {
            strips += strip.volume()?;
        }
        let near = 1e-6 * volume(&self.solid.body)?.max(1.0);
        let cut = |close: bool| -> Result<Option<Vec<Piece>>, String> {
            let cutters = unfolding
                .strips
                .iter()
                .map(|strip| strip.round_cutter(close))
                .collect::<Result<_, _>>()?;
            // A close cut takes little of what stands on a bend, so less must be told apart.
            let near = if close { near.min(CLOSE_CUT) } else { near };
            match apart(unfolding, &self.solid.body, cutters, Strip::round_end) {
                Ok(Apart { pieces, taken }) => {
                    Ok(((taken - strips).abs() <= near).then_some(pieces))
                }
                Err(Whole::Tied) => Ok(None),
                Err(Whole::Failed(message)) => Err(message),
            }
        };
        let pieces = match cut(false)? {
            Some(pieces) => Some(pieces),
            // A hem may lie on the sheet right beside its bend.
            None => cut(true).unwrap_or_default(),
        };
        let Some(pieces) = pieces else {
            let (message, faces) = if !unfolding.touching.is_empty() {
                (TOUCHING, &unfolding.touching)
            } else if !unfolding.askew.is_empty() {
                (ASKEW, &unfolding.askew)
            } else {
                (IN_THE_WAY, &unfolding.askew)
            };
            return Err(Trouble {
                message: message.into(),
                faces: faces.clone(),
            });
        };

        let run = Label::next_run();
        let mut names = Names::new();
        let mut bodies = Vec::new();
        let mut ranks = Vec::new();
        let mut carried = Vec::new();
        for Piece { body, part, from } in pieces {
            let motion = &unfolding.motions[part];
            if part > 0 && ranks.is_empty() {
                ranks.push(names.len());
            }
            let named = |face: &usize| bent.faces[*face].key.is_some();
            name_faces(&body, run, &mut names, |face, _, _| {
                let known = from[face].iter().map(|&face| &bent.faces[face]);
                Ok(known
                    .filter_map(|known| {
                        let frame = known.frame.map(|frame| moved(motion, frame));
                        Some((known.key.clone()?, frame))
                    })
                    .collect())
            })?;
            carried.extend(
                from.iter()
                    .flatten()
                    .filter(|face| named(face))
                    .map(|&face| (face, *motion)),
            );
            if part > 0 {
                body.transform(motion).map_err(at("Unfold the sheet"))?;
            }
            bodies.push(body);
        }
        ranks.push(names.len());
        for strip in &unfolding.strips {
            let body = strip.flat()?;
            let motion = &unfolding.motions[strip.parts[0]];
            name_faces(&body, run, &mut names, |_, point, normal| {
                let way = strip.way_to_bent(point, normal);
                let known = bent.at(strip.to_bent(point), way, ROUND_BEND)?;
                let named = known.and_then(|known| {
                    let frame = known
                        .frame
                        .filter(|_| strip.keeps(way))
                        .map(|frame| moved(motion, frame));
                    Some((known.key.clone()?, frame))
                });
                Ok(named.into_iter().collect())
            })?;
            bodies.push(body);
        }
        let body = joined(bodies, LAID_OVER)?;
        let mut body = finish_body(self.id, body, None, feature, &[])?;
        let chosen = bent.choose(&body.solid.body, run, &mut names, &carried, |_, _| Ok(None))?;
        body.name_ranked(run, &names, &ranks, &chosen)?;
        Ok(body)
    }

    fn bent_back(&self, feature: u32, open: &OpenSheet) -> Result<ModelBody, Trouble> {
        let OpenSheet {
            unfolding, bent, ..
        } = open;
        let mut flat = Known::of(self)?;
        if let Some(motion) = &open.motion {
            // Back to where it was unfolded.
            let home = back(motion);
            flat.body.transform(&home).map_err(at("Refold the sheet"))?;
            let (record, _) = flat.body.to_record().map_err(at("Read the sheet"))?;
            for (index, face) in flat.faces.iter_mut().enumerate() {
                face.wall = face_wall(&record, index);
                face.frame = face.frame.map(|frame| moved(&home, frame));
            }
        }

        let cutters = unfolding
            .strips
            .iter()
            .map(Strip::flat_cutter)
            .collect::<Result<_, _>>()?;
        let Apart { pieces, taken } = apart(unfolding, &flat.body, cutters, Strip::flat_end)
            .map_err(|why| match why {
                Whole::Tied => TIED.into(),
                Whole::Failed(message) => message,
            })?;

        // A face of the bent sheet has its name again wherever a part of it is still there.
        let place = |point, normal| {
            let known = bent.at(point, normal, ON_SURFACE)?;
            Ok::<_, String>(known.and_then(|known| Some((known.key.clone()?, known.frame))))
        };
        // Where there is none, one that was part of another while the sheet was flat has the name
        // of one it goes on from now.
        let beside = |key: &FaceKey, frame: Option<Plane>, point, normal| {
            let as_was = (key.clone(), frame);
            let Some(own) = bent.find(key) else {
                return as_was;
            };
            let own = &bent.faces[own];
            let goes_on = own
                .wall
                .is_some_and(|wall| lies_on(&wall, point, normal, ON_SURFACE));
            let face = if goes_on {
                Some(own)
            } else {
                bent.beside(point, normal)
            };
            face.and_then(|face| Some((face.key.clone()?, face.frame)))
                .unwrap_or(as_was)
        };
        let run = Label::next_run();
        let mut names = Names::new();
        let mut ranks = Vec::new();
        let mut bodies = Vec::new();
        let mut carried = Vec::new();
        for Piece { body, part, from } in pieces {
            if part > 0 && ranks.is_empty() {
                ranks.push(names.len());
            }
            let home = back(&unfolding.motions[part]);
            if part > 0 {
                body.transform(&home).map_err(at("Refold the sheet"))?;
            }
            name_faces(&body, run, &mut names, |face, point, normal| {
                let known = from[face].iter().map(|&face| &flat.faces[face]);
                Ok(known
                    .filter_map(|known| {
                        let frame = known.frame.map(|frame| moved(&home, frame));
                        Some(beside(known.key.as_ref()?, frame, point, normal))
                    })
                    .collect())
            })?;
            carried.extend(
                from.iter()
                    .flatten()
                    .filter(|&&face| flat.faces[face].key.is_some())
                    .map(|&face| (face, home)),
            );
            bodies.push(body);
        }
        ranks.push(names.len());

        let mut used = 0.0;
        for strip in &unfolding.strips {
            let sheet = flat.body.copy().map_err(at("Copy the sheet"))?;
            let Some(found) = boolean(sheet, strip.flat_cutter()?, BooleanOp::Intersect)
                .map_err(at("Read a bend"))?
            else {
                continue;
            };
            let home = back(&unfolding.motions[strip.parts[0]]);
            for SolidPart { body: piece, .. } in solid_parts(&found)? {
                let size = volume(&piece)?;
                used += size;
                let Some(body) = strip.bent(&piece, size)? else {
                    return Err(Trouble {
                        message: NOT_THROUGH.into(),
                        faces: flat.not_through(&piece, strip)?,
                    });
                };
                name_faces(&body, run, &mut names, |_, point, normal| {
                    let way = strip.way_to_flat(point, normal);
                    let known = flat.at(strip.to_flat(point), way, ROUND_BEND)?;
                    let named = known.and_then(|known| {
                        let frame = known
                            .frame
                            .filter(|_| strip.keeps(normal))
                            .map(|frame| moved(&home, frame));
                        Some(beside(known.key.as_ref()?, frame, point, normal))
                    });
                    Ok(named.into_iter().collect())
                })?;
                bodies.push(body);
            }
        }
        if (taken - used).abs() > 1e-6 * taken.max(1.0) {
            return Err(NOT_THROUGH.to_string().into());
        }

        let body = joined(bodies, FOLDS_IN)?;
        let chosen = flat.choose(&body, run, &mut names, &carried, place)?;
        if let Some(motion) = &open.motion {
            body.transform(motion).map_err(at("Refold the sheet"))?;
            for (_, frame) in &mut names {
                *frame = frame.map(|frame| moved(motion, frame));
            }
        }
        let mut body = finish_body(self.id, body, None, feature, &[])?;
        body.name_ranked(run, &names, &ranks, &chosen)?;
        Ok(body)
    }
}

impl Known {
    /// The faces that keep `piece` of a flat strip from being cut straight through.
    fn not_through(&self, piece: &Body, strip: &Strip) -> Result<Vec<usize>, String> {
        let (record, order) = piece.to_record().map_err(at("Read a bend"))?;
        let (_, own) = self.body.to_record().map_err(at("Read the sheet"))?;
        let mut found = Vec::new();
        for face in 0..record.faces.len() {
            let point = piece
                .face_internal_point(&order, face)
                .map_err(at("Read a bend"))?;
            let normal = piece
                .face_normal_at_point(&order, face, point)
                .map_err(at("Read a bend"))?;
            if normal.is_none_or(|normal| strip.is_straight(point.into(), normal.value.into())) {
                continue;
            }
            for index in 0..self.faces.len() {
                if !found.contains(&index)
                    && self
                        .body
                        .point_on_face(&own, index, point, ON_SURFACE)
                        .map_err(at("Read the sheet"))?
                        .is_some()
                {
                    found.push(index);
                }
            }
        }
        Ok(found)
    }
}
