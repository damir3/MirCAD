//! A sheet laid flat beside the model: a body that no other step changes, with its outline and
//! its bends.

use serde::Serialize;
use solidcore_record::{Plane, Region2, Vec2, Vec3};

use super::naming::finish_body;
use super::steps::FlatPatternStep;
use super::{BodyId, BodyKind, ModelBody, Part, dot};
use crate::model::at;
use crate::sheet_metal::{BendLine, FlatSheet, TOUCHING, Trouble};

pub(super) const MISSING_FLAT_FACE: &str =
    "The face of the flat pattern is missing or ambiguous. Select it again.";

const TOUCHING_UNDER: &str = "Walls of the sheet touch and are one piece there, so the outline may be wrong. Leave a gap between them.";

/// The least room between the model and the flat pattern (mm), and as a part of its size.
const ROOM: f64 = 10.0;
const ROOM_SHARE: f64 = 0.1;
/// The least difference of the sides of the sheet that is told of (mm).
const SIDES: f64 = 0.01;
/// How much of the body may stay out of the flat pattern unmentioned.
const LEFT_OUT: f64 = 1e-4;

/// What there is to know of a flat pattern besides its body.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FlatPattern {
    /// The body laid flat.
    pub source: BodyId,
    /// The axes of the outline and the bends, on the side of the face chosen. Their normal leads
    /// out of the sheet.
    pub plane: Plane,
    pub outline: Region2,
    /// The least and the greatest coordinates of the outline.
    pub bounds: [Vec2; 2],
    pub thickness: f64,
    pub k_factor: f64,
    pub bends: Vec<FlatBend>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Serialize)]
pub(crate) struct FlatBend {
    /// Along the middle of the bend.
    pub ends: [Vec2; 2],
    /// Between the walls, in degrees: how far the flat sheet is bent.
    pub angle: f64,
    /// Of the inner side.
    pub radius: f64,
    /// How much of the flat sheet it takes.
    pub width: f64,
    /// Whether the sheet bends towards the face chosen.
    pub up: bool,
    /// The faces of the source that go round it.
    pub faces: Vec<usize>,
}

impl From<BendLine> for FlatBend {
    fn from(bend: BendLine) -> Self {
        Self {
            ends: bend.ends,
            angle: bend.angle.to_degrees(),
            radius: bend.radius,
            width: bend.width,
            up: bend.up,
            faces: bend.faces,
        }
    }
}

impl Part {
    /// The sheet with the face chosen, laid flat in the plane of that face beside the model.
    pub(super) fn flat_pattern(
        &self,
        step: &FlatPatternStep,
    ) -> Result<(ModelBody, FlatPattern), Trouble> {
        if !(0.0..=1.0).contains(&step.k_factor) {
            return Err("The K factor must be from 0 to 1.".to_string().into());
        }
        if !step.offset.iter().all(|offset| offset.is_finite()) {
            return Err("The offset must be finite.".to_string().into());
        }
        let source = self.body(step.face.body)?;
        if source.kind != BodyKind::Solid {
            return Err("A flat pattern needs a solid sheet, not a surface."
                .to_string()
                .into());
        }
        let face = source
            .face_index(&step.face.face)
            .ok_or_else(|| MISSING_FLAT_FACE.to_string())?;
        let body = &source.solid.body;
        let (sheet, mut flat) = FlatSheet::unroll(body, face, step.k_factor)?;
        if !flat.touching.is_empty() {
            return Err(Trouble {
                message: TOUCHING.into(),
                faces: flat.touching.concat(),
            });
        }

        let mut warnings = Vec::new();
        let mut slack = 0.0;
        if !flat.square {
            let other = flat.other_side(body, &sheet, step.k_factor);
            let gap = other.as_ref().map(|other| flat.mismatch(other));
            slack = gap.unwrap_or(flat.thickness) * flat.thickness * flat.perimeter();
            match gap {
                // With its edge cut off, such a corner shows on the other side only.
                _ if other.is_some_and(|other| !other.touching.is_empty()) => {
                    warnings.push(TOUCHING_UNDER.into());
                }
                Some(gap) if gap < SIDES => {}
                Some(gap) => warnings.push(format!(
                    "The two sides of the sheet differ by up to {gap:.2} mm. The outline is that of the side selected."
                )),
                None => warnings.push(
                    "The two sides of the sheet differ. The outline is that of the side selected."
                        .into(),
                ),
            }
        }
        let whole = body.volume(1e-9).map_err(at("Measure the sheet"))?;
        if whole - flat.volume(&sheet)? > slack + LEFT_OUT * whole {
            warnings.push(
                "A part of the body is left out: only walls that smooth bends join to the selected face are laid flat."
                    .into(),
            );
        }

        let right = self.beside(&flat)? + step.offset[0];
        flat.plane.origin =
            flat.plane.origin + flat.plane.x * right + flat.plane.y * step.offset[1];
        let top = flat.plane;
        let normal = super::cross(top.x, top.y);
        let bottom = Plane {
            origin: top.origin - normal * flat.thickness,
            ..top
        };
        let body = finish_body(
            step.id.into(),
            flat.body()?,
            None,
            step.id,
            &[("top".into(), top), ("bottom".into(), bottom)],
        )?;
        let bounds = flat.bounds();
        Ok((
            body,
            FlatPattern {
                source: source.id,
                plane: top,
                outline: flat.region,
                bounds,
                thickness: flat.thickness,
                k_factor: step.k_factor,
                bends: flat.bends.into_iter().map(FlatBend::from).collect(),
                warnings,
            },
        ))
    }

    /// How far to move the flat sheet along the first of its axes, so that it lies clear of every
    /// body there is.
    fn beside(&self, flat: &FlatSheet) -> Result<f64, String> {
        let Plane { origin, x, y } = flat.plane;
        let (mut low, mut high) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
        for body in &self.bodies {
            let (least, most) = body.solid.body.bounds().map_err(at("Measure the model"))?;
            for corner in 0..8 {
                let pick = |axis: usize| [least, most][corner >> axis & 1][axis];
                let p = Vec3::new(pick(0), pick(1), pick(2)) - origin;
                for (axis, along) in [dot(p, x), dot(p, y)].into_iter().enumerate() {
                    low[axis] = low[axis].min(along);
                    high[axis] = high[axis].max(along);
                }
            }
        }
        let size = (high[0] - low[0]).max(high[1] - low[1]);
        Ok(high[0] + ROOM.max(ROOM_SHARE * size) - flat.bounds()[0].x)
    }
}
