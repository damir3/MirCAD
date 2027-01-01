//! Slots half way through two sheets that cross, so that one goes into the other.
//!
//! The sheets cross in a box. Its long way is the line both of them go along, and each sheet is cut
//! from the middle of it to its own edge: one of them on one way, and the other the other way.
//!
//! Sheets that do not cross square share a slanted box. The slots go straight through the sheets, so
//! that each is as wide as all of that box.

use solidcore_ops::Body;
use solidcore_record::Vec3;

use super::flange::{End, Site};
use super::reader::Reader;
use super::tab_shape::{self, SlotRelief, TabCorners};
use super::tab_slot::{
    Beside, Block, Facing, MOST_LEAN, Shape, Walls, bounds, bounds_along, check_tight,
    measure_within,
};
use super::{SMOOTH, TOUCH};
use crate::emboss::Wall;
use crate::model::at;
use crate::timeline::{cross, dot, magnitude, unit};

const NOT_FLAT: &str = "The sheets must be flat where they cross.";

#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossSlotSizes {
    /// Cuts each sheet from its other side.
    #[serde(default)]
    pub flip: bool,
    /// Between a sheet and each side of the slot it goes into. Less than zero makes the slot tighter
    /// than the sheet.
    pub clearance: f64,
    #[serde(default)]
    pub slot_relief: SlotRelief,
}

pub(crate) fn check(sizes: &CrossSlotSizes) -> Result<(), String> {
    if !sizes.clearance.is_finite() {
        return Err("The clearance must be finite.".into());
    }
    tab_shape::check(&TabCorners::default(), &sizes.slot_relief)
}

/// A sheet about a point within it.
pub(crate) struct Layer {
    /// Out of one of its large sides.
    normal: Vec3,
    /// From the point to that side.
    above: f64,
    thickness: f64,
    /// The faces on that side.
    faces: Vec<usize>,
}

/// Where two sheets cross.
pub(crate) struct Crossing {
    /// Half way along it, in the middle of both sheets.
    pub middle: Vec3,
    /// Along the line that both sheets are on, up rather than down.
    pub line: Vec3,
    layers: [Layer; 2],
    /// The sine and the cosine of the angle between the sheets, which is 90° at most.
    angle: [f64; 2],
}

/// A slot in one of two sheets that cross.
pub(crate) struct CrossSlot {
    /// As a tab of the other sheet would come from: along the slot to its open end, across it, and
    /// into the sheet.
    pub facing: Facing,
    pub block: Block,
}

/// The sheet about `point`, between the two flat faces that are the closest to each other there.
pub(super) fn layer(reader: &mut Reader, point: Vec3) -> Result<Layer, String> {
    let mut sides = Vec::new();
    for face in 0..reader.walls.len() {
        if !matches!(reader.walls[face], Some(Wall::Flat { .. })) {
            continue;
        }
        let (on, normal) = reader.inside(face)?;
        let above = dot(on - point, normal);
        if above > TOUCH && reader.on_face(face, point + normal * above, TOUCH)? {
            sides.push((face, normal, above));
        }
    }
    let mut thinnest: Option<(f64, usize, Vec3, f64)> = None;
    for (index, &(face, normal, above)) in sides.iter().enumerate() {
        for &(_, other, below) in &sides[index + 1..] {
            let thickness = above + below;
            if dot(normal, other) <= -SMOOTH
                && thinnest.is_none_or(|(least, ..)| thickness < least - TOUCH)
            {
                thinnest = Some((thickness, face, normal, above));
            }
        }
    }
    let (thickness, face, normal, above) = thinnest.ok_or(NOT_FLAT)?;
    let faces = reader.skin(face)?.map_or(vec![face], |skin| skin.faces);
    Ok(Layer {
        normal,
        above,
        thickness,
        faces,
    })
}

impl Crossing {
    /// Reads how two sheets, as they are about `middle`, cross in `shared`, a piece of both.
    pub fn new(shared: &Body, middle: Vec3, [a, b]: [Layer; 2]) -> Result<Self, String> {
        let along_both = cross(a.normal, b.normal);
        let (mut sin, mut cos) = (magnitude(along_both), dot(a.normal, b.normal));
        if cos.abs() <= (1.0 - SMOOTH * SMOOTH).sqrt() {
            (sin, cos) = (1.0, 0.0);
        }
        let least = 90.0 - MOST_LEAN;
        let angle = sin.atan2(cos.abs()).to_degrees();
        if angle < least - 1e-6 {
            return Err(format!(
                "The sheets cross at {angle:.1}°. Slots need at least {least:.0}°."
            ));
        }
        let line = upward(unit(along_both).ok_or(NOT_FLAT)?);
        // The middle of the piece is in the middle of both sheets, unless an edge of it is slanted.
        let [off_a, off_b] = [&a, &b].map(|layer| layer.above - 0.5 * layer.thickness);
        let center = (a.normal * (off_a - cos * off_b) + b.normal * (off_b - cos * off_a))
            * (1.0 / (sin * sin));
        let mut crossing = Self {
            middle: middle + center,
            line,
            layers: [a, b],
            angle: [sin, cos.abs()],
        };
        // An end of a sheet inside the other one takes from what they share along that sheet.
        let mut ends = [0.0; 2];
        for own in 0..2 {
            let normal = crossing.layers[own].normal;
            let half = 0.5 * crossing.width(own);
            let axes = [line, cross(normal, line), normal];
            let [along, [low, high], _] = bounds_along(crossing.middle, axes, shared)?;
            if high < half - TOUCH || low > TOUCH - half {
                return Err(
                    "One of the sheets ends inside the other. They have to go all the way through."
                        .into(),
                );
            }
            ends = along;
        }
        crossing.middle += line * (0.5 * (ends[0] + ends[1]));
        Ok(crossing)
    }

    /// In degrees.
    pub fn angle(&self) -> f64 {
        let [sin, cos] = self.angle;
        sin.atan2(cos).to_degrees()
    }

    /// How much of the sheet `own` the other one takes on its way through, across the line.
    fn width(&self, own: usize) -> f64 {
        let [sin, cos] = self.angle;
        (self.layers[1 - own].thickness + self.layers[own].thickness * cos) / sin
    }

    /// The slot in the sheet `own` of the two, open to the end of the line if `up` and to its start
    /// if not. `body` is the whole of that sheet.
    pub fn slot(
        &self,
        own: usize,
        up: bool,
        body: &Body,
        sizes: &CrossSlotSizes,
    ) -> Result<CrossSlot, String> {
        let sheet = &self.layers[own];
        let clear = sizes.clearance;
        check_tight(self.width(own), clear)?;
        let width = self.width(own) + 2.0 * clear;
        sizes.slot_relief.fit(f64::MAX, width)?;
        let way = self.line * if up { 1.0 } else { -1.0 };
        let into = sheet.normal * -1.0;
        let across = cross(into, way);
        let [[_, end], ..] = bounds_along(self.middle, [way, across, into], body)?;
        let free = End {
            angle: 0.0,
            joined: false,
            next: None,
            facing: None,
        };
        let site = Site {
            origin: self.middle - into * (0.5 * sheet.thickness),
            along: way,
            out: into,
            up: across,
            length: end,
            thickness: self.layers[1 - own].thickness,
            ends: [free; 2],
        };
        // Both slots go a little past the middle, so that there is the clearance between their ends.
        // Tight slots hold the sheets by their sides only, so that the edges still come out flush.
        let block = Block {
            along: [
                -0.5 * clear.max(0.0),
                end + sizes.slot_relief.reach()[0] + 1.0,
            ],
            up: [-0.5 * width, 0.5 * width],
            out: [0.0, sheet.thickness],
            shape: Shape::Slot(sizes.slot_relief),
            open: [false, true],
        };
        Ok(CrossSlot {
            facing: Facing::square(sheet.faces.clone(), site, 0.0, sheet.thickness),
            block,
        })
    }
}

impl CrossSlot {
    /// How wide the slot is, and how deep from the edge of the sheet. None if anything of the sheet
    /// stands out beside it, such as a bend at its end, so that the other sheet cannot be put in.
    pub fn size(&self, body: &Body) -> Result<Option<[f64; 2]>, String> {
        let plain = Block {
            shape: Shape::Slot(SlotRelief::default()),
            ..self.block
        };
        let [from, to] = plain.out;
        let wide = Block {
            out: [2.0 * from - to, 2.0 * to - from],
            ..plain
        };
        let site = &self.facing.site;
        let all = measure_within(body, &wide, site)?;
        let Some(piece) = plain.part_of(body, site)? else {
            return Ok(None);
        };
        let own = piece.volume(1e-9).map_err(at("Measure a slot"))?;
        if all - own > 1e-6 * all.max(1.0) {
            return Ok(None);
        }
        let [[_, end], _] = bounds(site, &piece)?;
        Ok(Some([plain.up[1] - plain.up[0], end - plain.along[0]]))
    }

    /// The slot without its clearance.
    pub fn loose(&self, clearance: f64) -> Block {
        self.block.without([0.0, clearance])
    }

    /// What is left of the sheet beside the slot.
    pub fn beside(&self, walls: &mut Walls) -> Result<Beside, String> {
        walls.beside(&self.facing, &self.block)
    }
}

/// The same line, pointed up, or else back or right if it is level.
fn upward(line: Vec3) -> Vec3 {
    let first = [line.z, line.y, line.x]
        .into_iter()
        .find(|part| part.abs() > 1e-6)
        .unwrap_or(1.0);
    line * first.signum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_points_up() {
        let v = Vec3::new;
        assert_eq!(upward(v(0.0, 0.6, -0.8)), v(0.0, -0.6, 0.8));
        assert_eq!(upward(v(1.0, 0.0, 0.0)), v(1.0, 0.0, 0.0));
        assert_eq!(upward(v(0.6, -0.8, 1e-12)), v(-0.6, 0.8, -1e-12));
    }
}
