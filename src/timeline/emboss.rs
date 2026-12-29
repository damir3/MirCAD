//! Emboss: profiles raised from faces of a body or sunk into them.

use solidcore_ops::boolean::union_all;
use solidcore_ops::prism::{
    EXTRUDE_TOLERANCE, RegionPlace, planar_regions_boolean, region_place, segment_point,
};
use solidcore_ops::{BooleanOp, CheckLevel};
#[cfg(any(test, target_arch = "wasm32"))]
use solidcore_record::Loop2;
use solidcore_record::{Plane, Region2, Seg2, Vec2, Vec3};

#[cfg(any(test, target_arch = "wasm32"))]
use crate::emboss::{MOST_TURN, TOO_LONG};
use crate::emboss::{Wall, Wrap};
use crate::model::at;

#[cfg(any(test, target_arch = "wasm32"))]
use super::emboss_faces::patch_at;
use super::emboss_faces::{EmbossFaces, Patch, WallFaces};
use super::math::{cross, unit};
use super::naming::edge_samples;
use super::profile::{
    CircularSide, CurveSide, Side, nearest_on_curve, normalize_region, profile_curves,
    profile_line_sides,
};
use super::steps::{EmbossEffect, EmbossStep, FaceKey, Operation};
use super::{ModelBody, Part};

pub(crate) const MISSING_EMBOSS_FACE: &str =
    "The emboss face is missing or ambiguous. Select a face again.";

/// How far the raised or sunk solid goes through a round wall, so that the two do not merely
/// touch along it: a boolean of touching round walls can leave a body the kernel refuses.
const OVERLAP: f64 = 0.02;
/// How close the edges of a new face must come to a sketch curve to be made from it.
const ON_CURVE: f64 = 1e-3;

/// Profiles laid on the faces they go on.
struct LaidProfiles<'a> {
    faces: EmbossFaces<'a>,
    /// The wall their middle lies on, and the sketch laid there.
    wall: usize,
    wrap: Wrap,
    /// For the preview alone.
    #[cfg_attr(not(any(test, target_arch = "wasm32")), allow(dead_code))]
    middle: Vec2,
    profiles: Vec<Region2>,
}

/// How the laid profiles meet the face.
#[derive(PartialEq)]
enum Landing {
    Within,
    PastEdge,
    Off,
}

impl Part {
    /// The faces and the profiles laid on them: all but the solid.
    fn laid(&self, step: &EmbossStep) -> Result<LaidProfiles<'_>, String> {
        let align = &step.alignment;
        if ![step.depth, align.horizontal, align.vertical, align.angle]
            .iter()
            .all(|value| value.is_finite())
        {
            return Err("Emboss distances and angles must be finite.".into());
        }
        if step.depth == 0.0 {
            return Err("Emboss depth must not be zero.".into());
        }
        if step.profiles.is_empty() {
            return Err("Choose a sketch profile to emboss.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane.clone(), &[])?;
        let profiles: Vec<Region2> = step
            .profiles
            .iter()
            .cloned()
            .map(normalize_region)
            .collect();
        let body = self.body(step.target).map_err(|_| MISSING_EMBOSS_FACE)?;
        lay(EmbossFaces::read(body, step)?, plane, profiles, step)
    }

    /// The outlines the emboss starts and ends on, without building any solid.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn emboss_preview(&self, step: &EmbossStep) -> Result<EmbossPreview, String> {
        let laid = self.laid(step)?;
        let patches = laid
            .faces
            .unroll(laid.wall, laid.wrap, laid.profiles.clone())?;
        let landing = landing(&laid.faces, &patches)?;
        if landing == Landing::Off {
            return Err(OFF_FACE.into());
        }
        let raised = raises(step);
        let top = if raised {
            step.depth.abs()
        } else {
            -step.depth.abs()
        };
        let outlines = |lift: f64| -> Result<Vec<Vec<[f64; 3]>>, String> {
            laid.profiles
                .iter()
                .flat_map(Region2::loops)
                .map(|ring| outline(&patches, ring, lift))
                .collect()
        };
        let mut faces: Vec<usize> = patches
            .iter()
            .flat_map(|patch| laid.faces.walls[patch.wall].faces.iter().copied())
            .collect();
        faces.sort_unstable();
        faces.dedup();
        Ok(EmbossPreview {
            raised,
            past_edge: landing == Landing::PastEdge,
            foot: outlines(0.0)?,
            top: outlines(top)?,
            faces,
            frame: frame(&patches, laid.middle, step.alignment.angle),
        })
    }

    pub(super) fn emboss(&self, step: &EmbossStep) -> Result<ModelBody, String> {
        let LaidProfiles {
            faces,
            wall,
            wrap,
            profiles,
            ..
        } = self.laid(step)?;
        // Profiles that share an edge make one solid.
        let regions = match profiles.as_slice() {
            [_] => profiles.clone(),
            [first, rest @ ..] => planar_regions_boolean(
                std::slice::from_ref(first),
                rest,
                BooleanOp::Union,
                EXTRUDE_TOLERANCE,
            )
            .map(|regions| regions.into_iter().map(normalize_region).collect())
            .map_err(at("Unite the emboss profiles"))?,
            [] => unreachable!(),
        };
        let patches = faces.unroll(wall, wrap, regions)?;
        let landing = landing(&faces, &patches)?;
        if landing == Landing::Off {
            return Err(OFF_FACE.into());
        }
        let (operation, sign) = if raises(step) {
            (Operation::Join, 1.0)
        } else {
            (Operation::Cut, -1.0)
        };
        let top = sign * step.depth.abs();
        // An overlap would leave a step under a profile that overhangs the face, so there it
        // comes last.
        let flat = |patch: &Patch| matches!(faces.walls[patch.wall].wall, Wall::Flat { .. });
        let overlaps: &[f64] = match landing {
            _ if patches.iter().all(flat) => &[0.0],
            Landing::Within => &[OVERLAP, 0.0],
            _ => &[0.0, OVERLAP],
        };
        let candidates = match patches.as_slice() {
            [patch] if flat(patch) => vec![(
                "end".to_string(),
                Plane {
                    origin: wrap.place(Vec2::new(0.0, 0.0), top),
                    x: wrap.place(Vec2::new(1.0, 0.0), top) - wrap.place(Vec2::new(0.0, 0.0), top),
                    y: wrap.place(Vec2::new(0.0, 1.0), top) - wrap.place(Vec2::new(0.0, 0.0), top),
                },
            )],
            _ => Vec::new(),
        };
        let mut failure = None;
        for overlap in overlaps {
            let built = patches
                .iter()
                .flat_map(|patch| patch.regions.iter().map(|region| (patch.wrap, region)))
                .map(|(wrap, region)| wrap.solid(region, -sign * overlap, top))
                .collect::<Result<Vec<_>, _>>()
                .and_then(|solids| union_all(solids).map_err(at("Join the embossed profiles")))
                .and_then(|tool| {
                    self.finish_feature(step.id, operation, Some(step.target), tool, &candidates)
                })
                .and_then(|body| {
                    let report = body
                        .solid
                        .body
                        .check(CheckLevel::Geometry)
                        .map_err(at("Check the embossed body"))?;
                    if report.is_valid() {
                        Ok(body)
                    } else {
                        Err("The emboss does not leave a valid solid.".into())
                    }
                });
            match built {
                Ok(mut body) => {
                    body.name_emboss_faces(step, &patches, &profiles, top)?;
                    return Ok(body);
                }
                Err(error) => {
                    failure.get_or_insert(error);
                }
            }
        }
        Err(failure.unwrap())
    }
}

/// The outlines of an emboss for the viewport, closed, in world coordinates.
#[cfg(any(test, target_arch = "wasm32"))]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmbossPreview {
    pub raised: bool,
    /// Whether a part of the profiles hangs past the edge of the face.
    pub past_edge: bool,
    /// On the face.
    pub foot: Vec<Vec<[f64; 3]>>,
    /// At the depth.
    pub top: Vec<Vec<[f64; 3]>>,
    /// The faces the profiles lie on.
    pub faces: Vec<usize>,
    pub frame: EmbossFrame,
}

/// The middle of the laid profiles on the face, the ways their shifts lead there, and the way
/// off the face.
#[cfg(any(test, target_arch = "wasm32"))]
#[derive(serde::Serialize)]
pub(crate) struct EmbossFrame {
    pub origin: [f64; 3],
    pub horizontal: [f64; 3],
    pub vertical: [f64; 3],
    pub normal: [f64; 3],
}

/// The most an outline turns between two of its points.
#[cfg(any(test, target_arch = "wasm32"))]
const OUTLINE_STEP: f64 = std::f64::consts::PI / 24.0;

#[cfg(any(test, target_arch = "wasm32"))]
fn frame(patches: &[Patch], middle: Vec2, angle: f64) -> EmbossFrame {
    let wrap = &patch_at(patches, middle).wrap;
    let (sin, cos) = angle.to_radians().sin_cos();
    let place = |x: f64, y: f64, lift: f64| wrap.place(middle + Vec2::new(x, y), lift);
    let toward = |x: f64, y: f64| {
        unit(place(x * 1e-4, y * 1e-4, 0.0) - place(x * -1e-4, y * -1e-4, 0.0))
            .unwrap_or_default()
            .into()
    };
    EmbossFrame {
        origin: place(0.0, 0.0, 0.0).into(),
        // The shifts lead along the sketch as it was before its turn.
        horizontal: toward(cos, -sin),
        vertical: toward(sin, cos),
        normal: unit(place(0.0, 0.0, 1e-3) - place(0.0, 0.0, 0.0))
            .unwrap_or_default()
            .into(),
    }
}

/// The closed outline of `ring` laid at `lift`, as points for the viewport: as many at any lift.
#[cfg(any(test, target_arch = "wasm32"))]
fn outline(patches: &[Patch], ring: &Loop2, lift: f64) -> Result<Vec<[f64; 3]>, String> {
    let mut points = Vec::new();
    let mut angles = vec![[f64::INFINITY, f64::NEG_INFINITY]; patches.len()];
    for segment in &ring.segs {
        let bend = match segment {
            Seg2::Line { .. } => 0.0,
            Seg2::Arc { sweep, .. } => sweep.abs(),
            _ => std::f64::consts::TAU,
        };
        for ends in between_seams(patches, segment).windows(2) {
            let (start, length) = (ends[0], ends[1] - ends[0]);
            let patch = patch_at(patches, segment_point(segment, start + length / 2.0));
            let span = &mut angles[patches
                .iter()
                .position(|other| std::ptr::eq(other, patch))
                .unwrap()];
            let [from, to] = [start, ends[1]].map(|t| patch.wrap.angle(segment_point(segment, t)));
            *span = [span[0].min(from).min(to), span[1].max(from).max(to)];
            let count = (((to - from).abs() + bend * length) / OUTLINE_STEP)
                .ceil()
                .clamp(1.0, 400.0);
            for i in 0..count as usize {
                let p = segment_point(segment, start + length * i as f64 / count);
                points.push(patch.wrap.placed(p, lift)?.into());
            }
        }
    }
    if angles.iter().any(|[low, high]| high - low > MOST_TURN) {
        return Err(TOO_LONG.into());
    }
    Ok(points)
}

/// The parameters of the ends of `segment` and of where it crosses from one patch to another.
#[cfg(any(test, target_arch = "wasm32"))]
fn between_seams(patches: &[Patch], segment: &Seg2) -> Vec<f64> {
    let steps = if matches!(segment, Seg2::Line { .. }) {
        1
    } else {
        32
    };
    let mut at = vec![0.0, 1.0];
    for &(on, inward) in patches.iter().flat_map(Patch::cuts) {
        let side = |t: f64| {
            let p = segment_point(segment, t) - on;
            p.x * inward.x + p.y * inward.y
        };
        for step in 0..steps {
            let mut ends = [step, step + 1].map(|i| f64::from(i) / f64::from(steps));
            let below = side(ends[0]) < 0.0;
            if below == (side(ends[1]) < 0.0) {
                continue;
            }
            for _ in 0..40 {
                let middle = (ends[0] + ends[1]) / 2.0;
                ends[usize::from((side(middle) < 0.0) != below)] = middle;
            }
            at.push(ends[0]);
        }
    }
    at.sort_by(f64::total_cmp);
    // Each cut bounds two patches or more.
    at.dedup_by(|next, last| *next - *last < 1e-9);
    at
}

/// Whether the step adds material: a depth below zero turns its effect round.
fn raises(step: &EmbossStep) -> bool {
    matches!(step.effect, EmbossEffect::Emboss) == (step.depth > 0.0)
}

const OFF_FACE: &str =
    "The profiles do not land on the face. Move them over it or choose another face.";

/// Lays the sketch on the faces where the middle of the profiles projects to.
fn lay<'a>(
    faces: EmbossFaces<'a>,
    plane: Plane,
    profiles: Vec<Region2>,
    step: &EmbossStep,
) -> Result<LaidProfiles<'a>, String> {
    let (mut low, mut high) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
    for segment in profiles.iter().flat_map(|profile| &profile.outer.segs) {
        for i in 0..=32 {
            let p = segment_point(segment, f64::from(i) / 32.0);
            low = [low[0].min(p.x), low[1].min(p.y)];
            high = [high[0].max(p.x), high[1].max(p.y)];
        }
    }
    let middle = Vec2::new((low[0] + high[0]) / 2.0, (low[1] + high[1]) / 2.0);
    let direction = unit(cross(plane.x, plane.y)).ok_or("Invalid emboss sketch plane.")?;
    let from = plane.origin + plane.x * middle.x + plane.y * middle.y;
    let (wall, place) = faces
        .place(from, direction, step.alignment.flip)?
        .ok_or(OFF_FACE)?;
    let WallFaces {
        wall: surface,
        open,
        ..
    } = &faces.walls[wall];
    let wrap = Wrap::new(surface, plane, middle, place, *open, &step.alignment)
        .ok_or("The sketch stands square to the face. Choose another face.")?;
    Ok(LaidProfiles {
        wall,
        wrap,
        middle,
        profiles,
        faces,
    })
}

fn landing(faces: &EmbossFaces, patches: &[Patch]) -> Result<Landing, String> {
    let (mut on, mut off) = (false, false);
    for patch in patches {
        for segment in patch
            .regions
            .iter()
            .flat_map(Region2::loops)
            .flat_map(|ring| &ring.segs)
        {
            for i in 0..8 {
                let p = segment_point(segment, f64::from(i) / 8.0);
                if faces.holds(patch.wall, patch.wrap.place(p, 0.0))? {
                    on = true;
                } else {
                    off = true;
                }
                if on && off {
                    return Ok(Landing::PastEdge);
                }
            }
        }
    }
    if on {
        return Ok(Landing::Within);
    }
    // The profiles may still cover a whole face.
    for patch in patches {
        for inside in faces.insides(patch.wall)? {
            if patch.holds(patch.wrap.sketch(inside).0) {
                return Ok(Landing::PastEdge);
            }
        }
    }
    Ok(Landing::Off)
}

impl ModelBody {
    /// Names the faces an emboss made by the sketch: a side wall `side:<id>` by its curve
    /// (`side:<id>:<k>` in order along the curve when it made several), and the raised or sunk
    /// surface `end`, those of further profiles `end:<id>` by a curve only their profile has,
    /// or else by their place. A surface in several faces, as over an edge between two walls, is
    /// `end:<id>:<k>` in order along the sketch, the first profile's with an empty id.
    fn name_emboss_faces(
        &mut self,
        step: &EmbossStep,
        patches: &[Patch],
        profiles: &[Region2],
        top: f64,
    ) -> Result<(), String> {
        let (sides, curves) = sketch_curves(step, profiles);
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read embossed faces"))?;
        let mut walls = Vec::new();
        let mut ends = Vec::new();
        for index in self.unnamed_faces(step.id, &record) {
            let samples: Option<Vec<(Vec2, f64)>> = edge_samples(&record, &record.faces[index])
                .into_iter()
                .map(|point| read_laid(patches, point, top))
                .collect();
            let named = samples
                .filter(|samples| !samples.is_empty())
                .and_then(|samples| emboss_face(&samples, profiles, &curves, top));
            match named {
                Some(Made::End(profile, at)) => ends.push((index, profile, at)),
                Some(Made::Side(curve, at)) => walls.push((index, curve, at)),
                None => {}
            }
        }
        ends.sort_by(|a, b| a.2.x.total_cmp(&b.2.x).then(a.2.y.total_cmp(&b.2.y)));
        let ids: Vec<&str> = curves.iter().map(|curve| curve.id.as_str()).collect();
        self.name_walls(step.id, walls, &ids);
        let labels = profile_curves(profiles, &sides, &step.circular_sides);
        for &(index, profile, _) in &ends {
            let pieces: Vec<usize> = ends
                .iter()
                .filter(|(_, other, _)| *other == profile)
                .map(|(index, _, _)| *index)
                .collect();
            let label = match (profile, &labels[profile]) {
                (0, _) => String::new(),
                (_, Some(curve)) => curve.to_string(),
                (_, None) => profile.to_string(),
            };
            let role = match (pieces.as_slice(), label.as_str()) {
                ([_], "") => "end".to_string(),
                ([_], label) => format!("end:{label}"),
                (pieces, label) => format!(
                    "end:{label}:{}",
                    pieces.iter().position(|&i| i == index).unwrap()
                ),
            };
            self.face_sources[index] = Some(FaceKey {
                feature: step.id,
                role,
                place: Default::default(),
            });
        }
        Ok(())
    }
}

/// The sketch point under `point` of a face the emboss made, and its lift: read on the patch it
/// was made on, for a flat side of the emboss may stand on several.
fn read_laid(patches: &[Patch], point: Vec3, top: f64) -> Option<(Vec2, f64)> {
    let near = top.abs() + OVERLAP + ON_CURVE;
    patches
        .iter()
        .map(|patch| (patch, patch.wrap.sketch(point)))
        .find(|(patch, (p, lift))| {
            patches.len() == 1 || (patch.within(*p) >= -ON_CURVE && lift.abs() <= near)
        })
        .map(|(_, read)| read)
}

/// What made a face of an emboss, and where along it the face stands.
enum Made {
    /// The raised or sunk surface of a profile.
    End(usize, Vec2),
    /// The side wall of a curve.
    Side(usize, f64),
}

/// What made the face whose edges go through `samples`, points of the sketch with their lifts.
fn emboss_face(
    samples: &[(Vec2, f64)],
    profiles: &[Region2],
    curves: &[CurveSide],
    top: f64,
) -> Option<Made> {
    if samples
        .iter()
        .all(|(_, lift)| (lift - top).abs() <= ON_CURVE)
    {
        let middle = samples
            .iter()
            .fold(Vec2::new(0.0, 0.0), |sum, (p, _)| sum + *p)
            * (1.0 / samples.len() as f64);
        // The edges of a piece of a profile lie on its outline or inside it.
        let mut holding = profiles.iter().enumerate().filter(|(_, profile)| {
            let outline: Vec<Seg2> = profile.loops().flat_map(|ring| ring.segs.clone()).collect();
            samples.iter().all(|(p, _)| {
                nearest_on_curve(&outline, *p).0 <= ON_CURVE
                    || matches!(region_place(profile, *p), Ok(RegionPlace::Inside))
            })
        });
        return match (holding.next(), holding.next()) {
            (Some((profile, _)), None) => Some(Made::End(profile, middle)),
            _ => None,
        };
    }
    // Where along `segments` the face stands, if it stands on them.
    let along = |segments: &[Seg2]| {
        let mut sum = 0.0;
        for (point, _) in samples {
            let (distance, at) = nearest_on_curve(segments, *point);
            if distance > ON_CURVE {
                return None;
            }
            sum += at;
        }
        Some(sum / samples.len() as f64)
    };
    let mut holding = curves
        .iter()
        .enumerate()
        .filter_map(|(curve, side)| Some((curve, along(&side.segments)?)));
    match (holding.next(), holding.next()) {
        (Some((curve, at)), None) => Some(Made::Side(curve, at)),
        _ => None,
    }
}

/// The sketch curves the profiles are made of: the straight ones, and all of them as segments.
fn sketch_curves(step: &EmbossStep, profiles: &[Region2]) -> (Vec<Side>, Vec<CurveSide>) {
    let mut sides = step.sides.clone();
    if sides.is_empty() && step.circular_sides.is_empty() && step.curve_sides.is_empty() {
        if let [profile] = profiles {
            sides = profile_line_sides(profile);
        }
    }
    let lines = sides.iter().map(|side| CurveSide {
        id: side.id.clone(),
        segments: vec![Seg2::Line {
            a: side.a,
            b: side.b,
        }],
    });
    let circles = step
        .circular_sides
        .iter()
        .map(|circle: &CircularSide| CurveSide {
            id: circle.id.clone(),
            segments: vec![Seg2::Arc {
                center: circle.center,
                radius: circle.radius,
                start: 0.0,
                sweep: std::f64::consts::TAU,
            }],
        });
    let curves = lines
        .chain(circles)
        .chain(step.curve_sides.iter().cloned())
        .collect();
    (sides, curves)
}
