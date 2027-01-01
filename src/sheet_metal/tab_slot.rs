//! Tabs on the narrow side of a sheet, and the slots they go through in the wall it faces.
//!
//! Everything is laid out from the edge, as its [`Site`] has it: along the edge, up off the side
//! of the sheet the edge is on, and out of the sheet towards the wall.

use solidcore_ops::Body;
use solidcore_ops::prism::extrude_planar_regions;
use solidcore_record::brep::Curve;
use solidcore_record::{Plane, Vec2, Vec3};

use super::flange::{SHORT, Site, polygon};
use super::reader::{EdgeCurve, Reader};
use super::{SMOOTH, TOUCH, dot2, length2};
use crate::emboss::Wall;
use crate::model::at;
use crate::timeline::{cross, dot};

/// The most tabs on one edge.
const MOST_TABS: u32 = 200;
/// By default there is a tab for each so many thicknesses of the edge.
const PITCH: f64 = 15.0;
/// How wide a tab is by default, in thicknesses. It takes half of its share of the edge at most.
const WIDTH: f64 = 5.0;
/// How far off a wall is looked for, in thicknesses of the sheet.
const REACH: f64 = 2.0;
/// Between two walls of one sheet, in mm: those that touch would be one.
pub(crate) const CLEAR: f64 = 0.01;
/// How close to a bend a slot may be warped by it, in thicknesses of the wall.
const BEND_ROOM: f64 = 2.0;
/// The least cosine between the sheet and the wall for the wall to be thought of as facing it.
const FACING: f64 = 0.1;
/// How many pieces an edge that is not straight is read in.
const PIECES: usize = 32;

pub(crate) const NO_WALL: &str =
    "No wall faces this edge. Select the wall the tabs should go through.";
const AWAY: &str = "The wall faces away from the edge. Select its other side.";
const NOT_FLAT: &str = "Tabs go through flat walls only. Select a flat face.";
const NO_DEPTH: &str = "There is no other side of the wall behind this face.";
const RUNS_IN: &str = "The sheet runs into the wall already. Move it back to the face of the wall.";
const NO_ROOM: &str = "The offsets leave no room for tabs on the edge.";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TabSlotMake {
    Both,
    Tabs,
    Slots,
}

impl TabSlotMake {
    pub(crate) fn tabs(self) -> bool {
        self != Self::Slots
    }

    pub(crate) fn slots(self) -> bool {
        self != Self::Tabs
    }
}

/// The sizes the tabs of one operation share.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSlotSizes {
    pub make: TabSlotMake,
    /// On each edge, or none to take as many as suit it.
    #[serde(default)]
    pub count: Option<u32>,
    /// Along the edge, or none for one that suits the thickness.
    #[serde(default)]
    pub width: Option<f64>,
    /// From the start and the end of each edge.
    pub offsets: [f64; 2],
    /// How far the tabs come out of the other side of the wall. Less than zero stays inside it.
    pub protrusion: f64,
    /// Between a tab and each side of its slot.
    pub clearance: f64,
}

pub(crate) fn check(sizes: &TabSlotSizes) -> Result<(), String> {
    if sizes
        .count
        .is_some_and(|count| !(1..=MOST_TABS).contains(&count))
    {
        return Err(format!("The number of tabs must be from 1 to {MOST_TABS}."));
    }
    if sizes
        .width
        .is_some_and(|width| !width.is_finite() || width < SHORT)
    {
        return Err(format!("The tabs must be at least {SHORT} mm wide."));
    }
    if sizes
        .offsets
        .iter()
        .any(|offset| !offset.is_finite() || *offset < 0.0)
    {
        return Err("The offsets must be zero or more.".into());
    }
    if !sizes.protrusion.is_finite() {
        return Err("The protrusion must be finite.".into());
    }
    if !sizes.clearance.is_finite() || sizes.clearance < 0.0 {
        return Err("The clearance must be zero or more.".into());
    }
    Ok(())
}

/// The tabs along one edge.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Row {
    pub count: u32,
    pub width: f64,
    start: f64,
    pitch: f64,
}

impl Row {
    /// Spreads tabs evenly over an edge `length` long of a sheet `thickness` thick, with half a
    /// gap at its ends.
    pub fn new(sizes: &TabSlotSizes, length: f64, thickness: f64) -> Result<Self, String> {
        let room = length - sizes.offsets[0] - sizes.offsets[1];
        if room < SHORT {
            return Err(NO_ROOM.into());
        }
        // Between slots, something of the wall must be left.
        let taken = |width: f64| width + 2.0 * sizes.clearance + SHORT;
        let most = |width: f64| match (room / taken(width)).floor() {
            fit if fit >= 1.0 => fit.min(f64::from(MOST_TABS)) as u32,
            _ => u32::from(width <= room + TOUCH),
        };
        let count = sizes.count.unwrap_or_else(|| {
            let suited = (room / (PITCH * thickness)).round();
            let suited = suited.clamp(1.0, f64::from(MOST_TABS)) as u32;
            sizes
                .width
                .map_or(suited, |width| suited.min(most(width)).max(1))
        });
        let pitch = room / f64::from(count);
        let width = sizes
            .width
            .unwrap_or_else(|| (WIDTH * thickness).min(0.5 * pitch));
        if count > most(width) {
            return Err(match (sizes.width, most(width)) {
                (Some(_), 0) => {
                    format!("The tab is wider than its edge. There is room for {room:.2} mm.")
                }
                (Some(_), most) => {
                    format!("Tabs this wide do not all fit on the edge. At most {most} do.")
                }
                (None, _) => "So many tabs do not fit on the edge with this clearance.".into(),
            });
        }
        if width < SHORT {
            return Err("So many tabs do not fit on the edge.".into());
        }
        Ok(Self {
            count,
            width,
            start: sizes.offsets[0],
            pitch,
        })
    }

    /// How far along the edge the middle of each tab is.
    pub fn centers(&self) -> impl Iterator<Item = f64> + '_ {
        (0..self.count).map(|index| self.start + (f64::from(index) + 0.5) * self.pitch)
    }
}

/// A box that lies square to an edge: from and to along it, up off the sheet, and out of it.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Block {
    pub along: [f64; 2],
    pub up: [f64; 2],
    pub out: [f64; 2],
}

impl Block {
    /// A tab of the sheet at `site` that goes through a wall, and the slot for it.
    pub fn tab_and_slot(
        site: &Site,
        sizes: &TabSlotSizes,
        row: &Row,
        facing: &Facing,
        center: f64,
    ) -> Result<[Self; 2], String> {
        let (half, clear) = (0.5 * row.width, sizes.clearance);
        let far = facing.gap + facing.thickness;
        if sizes.protrusion <= SHORT - facing.thickness {
            return Err(format!(
                "The tabs would not go into the wall. It is {:.2} mm thick, so the protrusion must be more than {:.2} mm.",
                facing.thickness, -facing.thickness
            ));
        }
        let along = [center - half, center + half];
        let up = [-site.thickness, 0.0];
        let wider = |[from, to]: [f64; 2]| [from - clear, to + clear];
        Ok([
            Self {
                along,
                up,
                out: [0.0, far + sizes.protrusion],
            },
            Self {
                along: wider(along),
                up: wider(up),
                out: [facing.gap, far],
            },
        ])
    }

    fn spans(&self) -> [f64; 3] {
        [self.along, self.up, self.out].map(|[from, to]| to - from)
    }

    pub fn volume(&self) -> f64 {
        self.spans().iter().product()
    }

    pub fn body(&self, site: &Site) -> Result<Body, String> {
        let plane = Plane {
            origin: site.origin,
            x: site.along,
            y: site.up,
        };
        // The extrusion goes along x × y, which may be into the sheet.
        let hand = dot(cross(site.along, site.up), site.out).signum();
        let [from, to] = self.out.map(|way| way * hand);
        let [[a, b], [c, d]] = [self.along, self.up];
        let section = polygon(&[
            Vec2::new(a, c),
            Vec2::new(b, c),
            Vec2::new(b, d),
            Vec2::new(a, d),
        ]);
        extrude_planar_regions(&plane, &[section], from.min(to), from.max(to))
            .map_err(at("Build a tab"))
    }

    /// What of the slot `piece`, the part of the wall in it, makes: nothing if the slot is good.
    /// It may be open at one side of the wall, but not where anything else is cut into.
    pub fn flaw(&self, site: &Site, piece: Option<&Body>) -> Result<Option<Flaw>, String> {
        let Some(piece) = piece else {
            return Ok(Some(Flaw::Misses));
        };
        let volume = piece.volume(1e-9).map_err(at("Measure a slot"))?;
        let least = 1e-6 * self.volume().max(1.0);
        if (volume - self.volume()).abs() <= least {
            return Ok(None);
        }
        let (record, _) = piece.to_record().map_err(at("Read a slot"))?;
        let mut found = [[f64::MAX, f64::MIN]; 2];
        for vertex in &record.vertices {
            let from = Vec3::from(vertex.point) - site.origin;
            for (bounds, way) in found.iter_mut().zip([site.along, site.up]) {
                let value = dot(from, way);
                *bounds = [bounds[0].min(value), bounds[1].max(value)];
            }
        }
        let [along, up] = found;
        let short = |found: [f64; 2], whole: [f64; 2]| {
            [found[0] - whole[0] > TOUCH, whole[1] - found[1] > TOUCH]
        };
        if short(along, self.along).contains(&true) {
            return Ok(Some(Flaw::Past));
        }
        let left = Self { up, ..*self };
        Ok(match short(up, self.up) {
            [true, true] => Some(Flaw::Past),
            [false, false] => Some(Flaw::Cuts),
            _ if (volume - left.volume()).abs() <= least => None,
            _ => Some(Flaw::Cuts),
        })
    }

    /// How far a segment, along the edge and up, stays off the sides of this.
    fn distance(&self, a: Vec2, b: Vec2) -> f64 {
        let [[left, right], [low, high]] = [self.along, self.up];
        // The part of the segment inside, by Liang and Barsky.
        let (mut enter, mut leave) = (0.0_f64, 1.0_f64);
        let way = b - a;
        for (start, step, [from, to]) in [(a.x, way.x, [left, right]), (a.y, way.y, [low, high])] {
            if step.abs() < 1e-12 {
                if start < from || start > to {
                    leave = -1.0;
                }
                continue;
            }
            let [s, t] = [(from - start) / step, (to - start) / step];
            enter = enter.max(s.min(t));
            leave = leave.min(s.max(t));
        }
        if enter <= leave {
            return 0.0;
        }
        let to_block =
            |p: Vec2| length2(p - Vec2::new(p.x.clamp(left, right), p.y.clamp(low, high)));
        let to_segment = |p: Vec2| {
            let t = dot2(p - a, way) / dot2(way, way).max(1e-24);
            length2(p - (a + way * t.clamp(0.0, 1.0)))
        };
        [
            Vec2::new(left, low),
            Vec2::new(right, low),
            Vec2::new(right, high),
            Vec2::new(left, high),
        ]
        .into_iter()
        .map(to_segment)
        .chain([to_block(a), to_block(b)])
        .fold(f64::MAX, f64::min)
    }
}

/// Why a slot cannot be cut.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Flaw {
    /// The wall is not there.
    Misses,
    /// It goes past the end of the wall, or takes all of its height.
    Past,
    /// A hole, a bend or a corner is in its way.
    Cuts,
}

impl Flaw {
    pub fn message(self) -> &'static str {
        match self {
            Self::Misses => "is not on the wall",
            Self::Past => "runs past the end of the wall",
            Self::Cuts => "runs into a hole, a bend or a corner of the wall",
        }
    }
}

/// The flat wall an edge faces, and how far off it is.
pub(crate) struct Facing {
    /// The faces of the wall on the side of the edge.
    faces: Vec<usize>,
    pub gap: f64,
    pub thickness: f64,
}

/// How little of the wall is left beside a slot.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Beside {
    /// To an edge of the wall or of a hole in it, if that is less than the wall is thick.
    pub strip: Option<f64>,
    /// To a bend, if that is so close that bending warps the slot.
    pub bend: Option<f64>,
    /// Whether the slot goes into a bend. At its start a bend is all but flat, so that little of
    /// the slot is missing.
    pub bent: bool,
}

/// A body whose walls tabs may go through.
pub(crate) struct Walls<'a>(Reader<'a>);

impl<'a> Walls<'a> {
    pub fn new(body: &'a Body) -> Result<Self, String> {
        Reader::new(body).map(Self)
    }

    /// The face nearest to the middles of the tabs as they go out of the sheet, and how far off.
    pub fn nearest(&mut self, site: &Site, row: &Row) -> Result<Option<(usize, f64)>, String> {
        let Self(reader) = self;
        let reach = REACH * site.thickness + TOUCH;
        let mut found: Option<(usize, f64)> = None;
        for center in row.centers() {
            let from = site.origin + site.along * center - site.up * (0.5 * site.thickness);
            for face in 0..reader.walls.len() {
                let Some(Wall::Flat { origin, normal }) = reader.walls[face] else {
                    continue;
                };
                let steep = dot(normal, site.out);
                if steep.abs() < FACING {
                    continue;
                }
                let gap = dot(origin - from, normal) / steep;
                if !(-TOUCH..=reach).contains(&gap)
                    || found.is_some_and(|(_, nearest)| nearest <= gap + TOUCH)
                    || dot(reader.inside(face)?.1, site.out) > 0.0
                    || !reader.on_face(face, from + site.out * gap, TOUCH)?
                {
                    continue;
                }
                found = Some((face, gap));
            }
        }
        Ok(found)
    }

    /// The wall `face` is on, as the edge faces it.
    pub fn facing(&mut self, site: &Site, row: &Row, face: usize) -> Result<Facing, String> {
        let Self(reader) = self;
        let skin = reader.skin(face)?.ok_or(NOT_FLAT)?;
        if !matches!(skin.wall, Wall::Flat { .. }) {
            return Err(NOT_FLAT.into());
        }
        let (point, normal) = reader.inside(face)?;
        let square = -dot(normal, site.out);
        if square <= -FACING {
            return Err(AWAY.into());
        }
        if square < SMOOTH {
            return Err(format!(
                "The wall is {:.1}° off square to the sheet. Tabs need a wall at 90° to it.",
                square.clamp(0.0, 1.0).acos().to_degrees()
            ));
        }
        let gap = dot(point - site.origin, site.out);
        if gap < -TOUCH {
            return Err(RUNS_IN.into());
        }
        // A pocket elsewhere in the wall does not count, so it is measured behind the tabs.
        let mut thickness = None::<f64>;
        for center in row.centers() {
            let front = site.origin + site.along * center - site.up * (0.5 * site.thickness)
                + site.out * gap;
            if on_any(reader, &skin.faces, front)?
                && let Some(depth) = depth_at(reader, site, front)?
            {
                thickness = Some(thickness.map_or(depth, |most| most.max(depth)));
            }
        }
        let thickness = match thickness {
            Some(thickness) => thickness,
            None => reader.depth(&skin)?.ok_or(NO_DEPTH)?,
        };
        Ok(Facing {
            faces: skin.faces,
            gap: gap.max(0.0),
            thickness,
        })
    }

    /// Whether the wall is as thick as elsewhere at the middle of a slot.
    pub fn even(&mut self, site: &Site, facing: &Facing, slot: &Block) -> Result<bool, String> {
        let Self(reader) = self;
        let middle = |[from, to]: [f64; 2]| 0.5 * (from + to);
        let front = site.origin
            + site.along * middle(slot.along)
            + site.up * middle(slot.up)
            + site.out * facing.gap;
        // One that is open at a side of the wall may have its middle off it.
        if !on_any(reader, &facing.faces, front)? {
            return Ok(true);
        }
        let depth = depth_at(reader, site, front)?;
        Ok(depth.is_some_and(|depth| (depth - facing.thickness).abs() <= TOUCH))
    }

    /// What is left of the wall beside a slot.
    pub fn beside(&mut self, site: &Site, facing: &Facing, slot: &Block) -> Result<Beside, String> {
        let Self(reader) = self;
        let mut left = Beside::default();
        let within = |[from, to]: [f64; 2]| [from + TOUCH, to - TOUCH];
        let inner = Block {
            along: within(slot.along),
            up: within(slot.up),
            ..*slot
        };
        for &face in &facing.faces {
            for edge in reader.edges(face).collect::<Vec<_>>() {
                let Some(other) = reader.beside(edge, face) else {
                    continue;
                };
                if facing.faces.contains(&other) {
                    continue;
                }
                let straight = matches!(reader.record.edges[edge].curve, Curve::Line { .. });
                let curve = EdgeCurve::new(&reader.record.edges[edge])?;
                let bend = reader
                    .normal(other, curve.at(0.5))?
                    .is_some_and(|normal| -dot(normal, site.out) >= SMOOTH);
                let pieces = if straight { 1 } else { PIECES };
                let place = |index: usize| {
                    let from = curve.at(index as f64 / pieces as f64) - site.origin;
                    Vec2::new(dot(from, site.along), dot(from, site.up))
                };
                let off = |block: &Block| {
                    (0..pieces)
                        .map(|index| block.distance(place(index), place(index + 1)))
                        .fold(f64::MAX, f64::min)
                };
                let distance = off(slot);
                left.bent |= bend && off(&inner) == 0.0;
                let (least, room) = if bend {
                    (&mut left.bend, BEND_ROOM * facing.thickness)
                } else {
                    (&mut left.strip, facing.thickness)
                };
                // A slot that is open at an edge leaves no strip there.
                if (bend || distance > TOUCH)
                    && distance < room - TOUCH
                    && least.is_none_or(|least| distance < least)
                {
                    *least = Some(distance);
                }
            }
        }
        Ok(left)
    }
}

fn on_any(reader: &Reader, faces: &[usize], point: Vec3) -> Result<bool, String> {
    for &face in faces {
        if reader.on_face(face, point, TOUCH)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// How far behind `front`, a point on the wall, its other side is.
fn depth_at(reader: &mut Reader, site: &Site, front: Vec3) -> Result<Option<f64>, String> {
    let mut nearest = None::<f64>;
    for face in 0..reader.walls.len() {
        let Some(Wall::Flat { origin, normal }) = reader.walls[face] else {
            continue;
        };
        let depth = dot(origin - front, site.out);
        if dot(normal, site.out).abs() >= SMOOTH
            && depth > TOUCH
            && nearest.is_none_or(|nearest| depth < nearest)
            && dot(reader.inside(face)?.1, site.out) > 0.0
            && reader.on_face(face, front + site.out * depth, TOUCH)?
        {
            nearest = Some(depth);
        }
    }
    Ok(nearest)
}

/// What a face of a tab or a slot is, by the way out of the body made to cut or to add: nothing
/// for one that lies on a side of the sheet or the wall.
pub(crate) fn role(site: &Site, normal: Vec3, slot: bool) -> Option<&'static str> {
    let is = |way: Vec3| dot(normal, way) >= SMOOTH;
    if is(site.along * -1.0) {
        Some("start")
    } else if is(site.along) {
        Some("end")
    } else if slot && is(site.up) {
        Some("front")
    } else if slot && is(site.up * -1.0) {
        Some("back")
    } else if !slot && is(site.out) {
        Some("tip")
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sizes() -> TabSlotSizes {
        TabSlotSizes {
            make: TabSlotMake::Both,
            count: None,
            width: None,
            offsets: [0.0, 0.0],
            protrusion: 0.0,
            clearance: 0.1,
        }
    }

    fn row(sizes: TabSlotSizes, length: f64) -> (u32, f64, Vec<f64>) {
        let row = Row::new(&sizes, length, 2.0).unwrap();
        (row.count, row.width, row.centers().collect())
    }

    #[test]
    fn tabs_suit_the_edge_by_themselves() {
        assert_eq!(row(sizes(), 21.0), (1, 10.0, vec![10.5]));
        assert_eq!(row(sizes(), 60.0), (2, 10.0, vec![15.0, 45.0]));
        let (count, width, centers) = row(sizes(), 100.0);
        assert_eq!((count, width), (3, 10.0));
        assert!((centers[1] - 50.0).abs() < 1e-9);
        // On a short edge, they take half of it.
        assert_eq!(row(sizes(), 8.0), (1, 4.0, vec![4.0]));
    }

    #[test]
    fn what_is_given_counts() {
        let given = TabSlotSizes {
            count: Some(4),
            width: Some(6.0),
            offsets: [10.0, 30.0],
            ..sizes()
        };
        assert_eq!(row(given, 80.0), (4, 6.0, vec![15.0, 25.0, 35.0, 45.0]));
        // A wide tab leaves room for fewer than would suit the edge.
        let wide = TabSlotSizes {
            width: Some(40.0),
            ..sizes()
        };
        assert_eq!(row(wide, 100.0).0, 2);
        // One may take all of the edge.
        let whole = TabSlotSizes {
            width: Some(20.0),
            ..sizes()
        };
        assert_eq!(row(whole, 20.0), (1, 20.0, vec![10.0]));
    }

    #[test]
    fn what_does_not_fit_says_what_would() {
        let refused = |sizes: TabSlotSizes, length: f64, part: &str| {
            let error = Row::new(&sizes, length, 2.0).unwrap_err();
            assert!(error.contains(part), "{error}");
        };
        let given = |count, width| TabSlotSizes {
            count,
            width,
            ..sizes()
        };
        refused(given(Some(8), Some(10.0)), 60.0, "At most 5 do");
        refused(given(Some(1), Some(70.0)), 60.0, "room for 60.00 mm");
        refused(given(None, Some(70.0)), 60.0, "room for 60.00 mm");
        let apart = TabSlotSizes {
            offsets: [30.0, 30.0],
            ..sizes()
        };
        refused(apart, 60.0, "no room");
        refused(given(Some(200), None), 60.0, "with this clearance");
        assert!(Row::new(&given(Some(5), Some(10.0)), 60.0, 2.0).is_ok());
    }

    #[test]
    fn distances_to_a_slot_are_exact() {
        let slot = Block {
            along: [0.0, 10.0],
            up: [0.0, 2.0],
            out: [0.0, 2.0],
        };
        let p = Vec2::new;
        let distance = |a, b| slot.distance(a, b);
        assert_eq!(distance(p(-5.0, 1.0), p(20.0, 1.0)), 0.0);
        assert_eq!(distance(p(-5.0, 5.0), p(20.0, 5.0)), 3.0);
        assert_eq!(distance(p(13.0, 6.0), p(13.0, 20.0)), 5.0);
        // It passes by the corner at 45°.
        let near = distance(p(10.0, 4.0), p(12.0, 2.0));
        assert!((near - 2.0_f64.sqrt()).abs() < 1e-9);
    }
}
