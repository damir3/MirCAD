//! A flat wall of a sheet bent along a line drawn on it.
//!
//! The bend takes a strip of the wall as wide as its neutral layer is long, so the flat sheet
//! keeps its size. What is past the strip turns with it. Everything is laid out from the line:
//! `x` leads across it, from the part that stays to the part that turns, and `y` runs along it.

use solidcore_ops::affine::{self, Matrix};
use solidcore_ops::prism::{extrude_planar_regions, region_area};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use super::flange::{FlangeFrame, SHORT};
use super::reader::Reader;
use super::recognize::Bend;
use super::rounding::planar;
use super::unroll::{bounds, wall_outline};
use super::{SMOOTH, TOUCH};
use crate::emboss::Wall;
use crate::model::at;
use crate::timeline::{cross, dot, magnitude, unit};

/// How far the strip is cut past the sheet (mm).
const PAST: f64 = 5e-3;
/// How wide the line counts as (mm).
const LINE: f64 = 1e-2;

pub(crate) const OFF_SHEET: &str =
    "The bend line is not on the sheet. Draw it on a flat side of the sheet, across it.";
const SHORT_LINE: &str = "The bend line is too short.";
const NOT_A_SHEET: &str = "The line is not on a large side of a sheet. Draw it where the sheet has another side under it.";

/// Which part of the bend is at the line, seen from the part of the sheet that stays.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinePosition {
    Start,
    Center,
    End,
}

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BendSizes {
    /// In degrees.
    pub angle: f64,
    /// Of the inner side.
    pub radius: f64,
    pub k_factor: f64,
    pub line: LinePosition,
    /// Turns the larger part of the sheet, and not the smaller one.
    #[serde(default)]
    pub other_side: bool,
    /// Bends away from the side the line is on.
    #[serde(default)]
    pub flip: bool,
}

/// Says why the sizes cannot be used, whatever the sheet is.
pub(crate) fn check(sizes: &BendSizes) -> Result<(), String> {
    if !(sizes.radius.is_finite() && sizes.radius >= SHORT) {
        return Err("The bend radius must be at least 0.001 mm.".into());
    }
    if !(5.0..=180.0).contains(&sizes.angle) {
        return Err("The angle must be from 5° to 180°.".into());
    }
    if !(0.0..=1.0).contains(&sizes.k_factor) {
        return Err("The K factor must be from 0 to 1.".into());
    }
    Ok(())
}

/// The flat wall of a sheet a line is on.
pub(crate) struct Ground<'a> {
    reader: Reader<'a>,
    /// The faces of the wall in the plane of the line, and the way out of them.
    faces: Vec<usize>,
    normal: Vec3,
    thickness: f64,
    start: Vec3,
    along: Vec3,
    length: f64,
}

/// A bend laid out on its wall, with one side of the line to turn.
pub(crate) struct Laid {
    /// What to cut out of the sheet: the strips of the bend and a little past them.
    pub cutters: Vec<Body>,
    /// How much of the sheet that is.
    pub volume: f64,
    /// The strips laid round the bend.
    pub strips: Vec<Body>,
    /// Takes the part past the strips to its place.
    pub motion: Matrix,
    /// How much of the volume of the strips is on the side of the line that stays, from 0 to 1.
    pub before: f64,
    pub frame: FlangeFrame,
    ends: [f64; 2],
}

/// A side of a cutter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Cut {
    /// Where the part that stays begins.
    Still,
    /// Where the part that turns does.
    Turned,
    /// Any other, which must meet nothing.
    Clear,
}

impl<'a> Ground<'a> {
    /// The wall of `body` under `line`, which is drawn on a plane with this normal.
    pub fn find(
        body: &'a Body,
        [start, end]: [Vec3; 2],
        normal: Vec3,
    ) -> Result<Option<Self>, String> {
        let length = magnitude(end - start);
        let along = unit(end - start)
            .filter(|_| length > LINE)
            .ok_or(SHORT_LINE)?;
        let mut ground = Self {
            reader: Reader::new(body)?,
            faces: Vec::new(),
            normal,
            thickness: 0.0,
            start,
            along,
            length,
        };
        let mut seen = vec![false; ground.reader.walls.len()];
        let mut found = false;
        for face in 0..seen.len() {
            let Some(Wall::Flat {
                origin,
                normal: own,
            }) = ground.reader.walls[face]
            else {
                continue;
            };
            if seen[face]
                || dot(own, normal).abs() < SMOOTH
                || dot(start - origin, own).abs() > TOUCH
                || dot(end - origin, own).abs() > TOUCH
            {
                continue;
            }
            let Some(skin) = ground.reader.skin(face)? else {
                continue;
            };
            for &face in &skin.faces {
                seen[face] = true;
            }
            ground.normal = own * skin.open;
            ground.faces.clone_from(&skin.faces);
            // Of the walls in one plane, the line is on the first it crosses.
            let region = ground.outline(1.0)?;
            if planar(&[region], &[ground.line(1.0)], BooleanOp::Intersect)?.is_empty() {
                continue;
            }
            found = true;
            if let Some(thickness) = ground.reader.depth(&skin)? {
                ground.thickness = thickness;
                return Ok(Some(ground));
            }
        }
        if found {
            return Err(NOT_A_SHEET.into());
        }
        Ok(None)
    }

    /// The axes from the start of the line, with the part to its right to turn, seen from outside,
    /// or the one to its left if `side` is -1.
    fn plane(&self, side: f64) -> Plane {
        let x = cross(self.along, self.normal) * side;
        Plane {
            origin: self.start,
            x,
            y: cross(self.normal, x),
        }
    }

    fn outline(&self, side: f64) -> Result<Region2, String> {
        wall_outline(&self.reader, &self.faces, self.plane(side))
    }

    /// The line, `LINE` wide.
    fn line(&self, side: f64) -> Region2 {
        let end = self.length * dot(self.along, self.plane(side).y);
        rectangle([-LINE / 2.0, LINE / 2.0], [end.min(0.0), end.max(0.0)])
    }

    pub fn lay(&self, sizes: &BendSizes, side: f64) -> Result<Laid, String> {
        let plane = self.plane(side);
        let (x, y) = (plane.x, plane.y);
        let thickness = self.thickness;
        let turn = sizes.angle.to_radians();
        let neutral = sizes.radius + sizes.k_factor * thickness;
        let width = turn * neutral;
        let before = match sizes.line {
            LinePosition::Start => 0.0,
            LinePosition::Center => 0.5,
            LinePosition::End => 1.0,
        };
        let from = -before * width;

        let outline = self.outline(side)?;
        let [low, high] = bounds(&outline);
        let strip = rectangle([from, from + width], [low.y - 1.0, high.y + 1.0]);
        // The line is at the edge of the strip or inside it.
        let line = {
            let end = self.length * dot(self.along, y);
            let half = LINE.min(width / 4.0) / 2.0;
            let middle = (from + width / 2.0).clamp(-half, half);
            rectangle([middle - half, middle + half], [end.min(0.0), end.max(0.0)])
        };
        let mut regions = Vec::new();
        for region in planar(&[outline], &[strip], BooleanOp::Intersect)? {
            // Another arm of the sheet stays as it is until the line reaches it.
            let on = planar(
                std::slice::from_ref(&region),
                std::slice::from_ref(&line),
                BooleanOp::Intersect,
            )?;
            if !on.is_empty() {
                regions.push(region);
            }
        }
        if regions.is_empty() {
            return Err(OFF_SHEET.into());
        }

        // The sheet turns about an axis on the side it bends to.
        let open = if sizes.flip { 1.0 } else { -1.0 };
        let out = self.normal * open;
        let radius = if sizes.flip {
            sizes.radius + thickness
        } else {
            sizes.radius
        };
        let origin = self.start + x * from - out * radius;
        let axis = cross(out, x);
        let mut bend = Bend {
            origin,
            axis,
            out,
            radius,
            inner: sizes.radius,
            neutral,
            open,
            turn,
            span: [0.0; 2],
            seam: Vec2::new(from, 0.0),
            across: Vec2::X,
            along: Vec2::Y * dot(axis, y),
            middle: turn / 2.0,
        };

        let mut ends = [f64::INFINITY, f64::NEG_INFINITY];
        let mut volume = 0.0;
        let (mut cutters, mut strips) = (Vec::new(), Vec::new());
        for region in &regions {
            let [low, high] = bounds(region).map(|p| p.y);
            if high - low < thickness - TOUCH {
                return Err(NOT_A_SHEET.into());
            }
            ends = [ends[0].min(low), ends[1].max(high)];
            volume += thickness * region_area(region).map_err(at("Measure the bend"))?.value;
            let cutter = rectangle([from, from + width], [low - PAST, high + PAST]);
            cutters.push(
                extrude_planar_regions(&plane, &[cutter], -thickness - PAST, PAST)
                    .map_err(at("Cut the sheet for the bend"))?,
            );
            bend.span = [low, high];
            strips.push(bend.solid(region, thickness)?);
        }

        let back = affine::translation((x * -width).into()).map_err(at("Turn the sheet"))?;
        let turned = affine::rotation(origin.into(), axis.into(), turn);
        let motion = affine::then(&back, &turned.map_err(at("Turn the sheet"))?)
            .map_err(at("Turn the sheet"))?;
        Ok(Laid {
            cutters,
            volume,
            strips,
            motion,
            before,
            frame: FlangeFrame {
                center: origin + y * (0.5 * (ends[0] + ends[1])),
                along: y,
                out: x,
                up: out * -1.0,
                thickness,
                straight: 0.0,
                fold: None,
            },
            ends,
        })
    }
}

impl Laid {
    /// What a face of a cutter does, by the way out of it.
    pub fn cut(&self, normal: Vec3) -> Cut {
        let across = dot(normal, self.frame.out);
        if across < -SMOOTH {
            Cut::Still
        } else if across > SMOOTH {
            Cut::Turned
        } else {
            Cut::Clear
        }
    }

    /// What a face of a strip is, by a point inside it and the way out there. None for those at
    /// which the bend goes on into the sheet, and for the walls of holes.
    pub fn role(&self, point: Vec3, normal: Vec3) -> Option<&'static str> {
        let FlangeFrame { center, along, .. } = self.frame;
        let from = point - center;
        let height = dot(from, along);
        let out = unit(from - along * height)?;
        let round = dot(normal, out);
        if round.abs() > SMOOTH {
            return Some(if round < 0.0 { "bend" } else { "bend/back" });
        }
        let half = 0.5 * (self.ends[1] - self.ends[0]);
        if (height + half).abs() <= TOUCH {
            Some("bend/start")
        } else if (height - half).abs() <= TOUCH {
            Some("bend/end")
        } else {
            None
        }
    }
}

fn rectangle([left, right]: [f64; 2], [low, high]: [f64; 2]) -> Region2 {
    let corners = [
        Vec2::new(left, low),
        Vec2::new(right, low),
        Vec2::new(right, high),
        Vec2::new(left, high),
    ];
    Region2 {
        outer: Loop2 {
            segs: (0..4)
                .map(|i| Seg2::Line {
                    a: corners[i],
                    b: corners[(i + 1) % 4],
                })
                .collect(),
        },
        holes: Vec::new(),
    }
}
