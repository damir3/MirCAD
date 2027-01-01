//! Tabs on the narrow side of a sheet, and the slots they go through in the wall it faces.
//!
//! Everything is laid out from the edge, as its [`Site`] has it: along the edge, up off the side
//! of the sheet the edge is on, and out of the sheet towards the wall.
//!
//! A sheet may lean over its edge. Sheets are cut square to their sides, so that the narrow side of
//! one that leans touches the wall with one of its edges only, and the slot, which goes straight
//! through the wall, is as wide as all the places the tab is at on its way through.

use solidcore_ops::affine::Matrix;
use solidcore_ops::boolean::boolean;
use solidcore_ops::prism::{extrude_planar_regions, region_area};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::brep::Curve;
use solidcore_record::{Plane, Region2, Vec2, Vec3};

use super::cross_slot::{self, Layer};
use super::flange::{SHORT, Site};
use super::reader::{EdgeCurve, Reader};
use super::tab_shape::{self, SlotRelief, SlotReliefShape, TabCorners};
use super::{SMOOTH, TOUCH, dot2, length2};
use crate::emboss::Wall;
use crate::model::at;
use crate::timeline::{cross, dot, unit};

/// The most tabs on one edge.
const MOST_TABS: u32 = 200;
/// By default there is a tab for each so many thicknesses of the edge.
const PITCH: f64 = 15.0;
/// How wide a tab is by default, in thicknesses. It takes half of its share of the edge at most.
const WIDTH: f64 = 5.0;
/// How far off a wall is looked for, in thicknesses of the sheet.
const REACH: f64 = 2.0;
/// How far past the side of a slot the wall is looked for, in mm.
const PAST: f64 = 10.0 * TOUCH;
/// Between two walls of one sheet, in mm: those that touch would be one.
pub(crate) const CLEAR: f64 = 0.01;
/// How close to a bend a slot may be warped by it, in thicknesses of the wall.
const BEND_ROOM: f64 = 2.0;
/// The least cosine between the sheet and the wall for the wall to be thought of as facing it.
const FACING: f64 = 0.1;
/// How far off square two sheets that are joined may be, in degrees. Past it, slots get many times
/// as wide as the sheets are thick.
pub(super) const MOST_LEAN: f64 = 60.0;
/// How many pieces an edge that is not straight is read in.
const PIECES: usize = 32;

pub(crate) const NO_WALL: &str =
    "No wall faces this edge. Select the wall the tabs should go through.";
const AWAY: &str = "The wall faces away from the edge. Select its other side.";
const NOT_FLAT: &str = "Tabs go through flat walls only. Select a flat face.";
const NO_DEPTH: &str = "There is no other side of the wall behind this face.";
const SKEWED: &str = "One end of the edge is farther from the wall than the other. Tabs need an edge that runs along the wall.";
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

/// How tabs are spread over an edge.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TabLayout {
    /// With as much room between them as there is.
    #[default]
    Tabs,
    /// Over all of the edge, with gaps as wide as the tabs: a box joint.
    Fingers,
}

/// What is at both ends of an edge with fingers.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FingerEnds {
    /// Gaps, where the wall goes on.
    #[default]
    Gaps,
    /// Fingers. Their slots may be open at the ends of the wall too.
    Fingers,
}

/// The sizes the tabs of one operation share.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSlotSizes {
    pub make: TabSlotMake,
    #[serde(default)]
    pub layout: TabLayout,
    #[serde(default)]
    pub ends: FingerEnds,
    /// On each edge, or none to take as many as suit it.
    #[serde(default)]
    pub count: Option<u32>,
    /// Along the edge, or none for one that suits the thickness. Fingers are as wide as their number
    /// makes them.
    #[serde(default)]
    pub width: Option<f64>,
    /// From the start and the end of each edge.
    pub offsets: [f64; 2],
    /// How far the tabs come out of the other side of the wall. Less than zero stays inside it.
    pub protrusion: f64,
    /// Between a tab and each side of its slot. Less than zero makes the slot tighter than the tab.
    pub clearance: f64,
    #[serde(default)]
    pub tab_corners: TabCorners,
    #[serde(default)]
    pub slot_relief: SlotRelief,
}

impl TabSlotSizes {
    /// How far a slot goes past each end of its tab.
    fn slots_go_past(&self) -> f64 {
        self.clearance + self.slot_relief.reach()[0]
    }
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
    if !sizes.clearance.is_finite() {
        return Err("The clearance must be finite.".into());
    }
    tab_shape::check(&sizes.tab_corners, &sizes.slot_relief)
}

/// Whether a clearance below zero leaves something of a slot for what is `narrow` wide.
pub(super) fn check_tight(narrow: f64, clearance: f64) -> Result<(), String> {
    if narrow + 2.0 * clearance < SHORT {
        return Err(format!(
            "Nothing is left of the slots. The clearance must be more than {:.2} mm.",
            -0.5 * narrow
        ));
    }
    Ok(())
}

/// The tabs along one edge.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Row {
    pub count: u32,
    pub width: f64,
    /// Where the middle of the first tab is.
    first: f64,
    pitch: f64,
    /// Whether there are tabs at the very ends, whose slots may be open there.
    open: bool,
}

impl Row {
    /// Spreads tabs evenly over an edge `length` long of a sheet `thickness` thick: with half a gap
    /// at its ends, or as fingers.
    pub fn new(sizes: &TabSlotSizes, length: f64, thickness: f64) -> Result<Self, String> {
        let room = length - sizes.offsets[0] - sizes.offsets[1];
        if room < SHORT {
            return Err(NO_ROOM.into());
        }
        // Between slots, something of the wall must be left, and tabs must not touch either.
        let apart = 2.0 * sizes.slots_go_past().max(0.0) + SHORT;
        if sizes.layout == TabLayout::Fingers {
            return Self::fingers(sizes, room, thickness, apart);
        }
        let taken = |width: f64| width + apart;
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
            first: sizes.offsets[0] + 0.5 * pitch,
            pitch,
            open: false,
        })
    }

    /// Divides `room` into fingers and gaps of one width, which is at least `least`.
    fn fingers(
        sizes: &TabSlotSizes,
        room: f64,
        thickness: f64,
        least: f64,
    ) -> Result<Self, String> {
        // There is one gap more than there are fingers, or one less.
        let more = match sizes.ends {
            FingerEnds::Gaps => 1.0,
            FingerEnds::Fingers => -1.0,
        };
        let suited = |parts: f64| 0.5 * (parts - more);
        let most = suited((room / least).floor())
            .floor()
            .clamp(1.0, f64::from(MOST_TABS)) as u32;
        let count = sizes.count.unwrap_or_else(|| {
            // Between two corners there is a gap.
            let fewest = 1.5 - 0.5 * more;
            let count = suited(room / (WIDTH * thickness)).round().max(fewest);
            (count.min(f64::from(MOST_TABS)) as u32).min(most)
        });
        let width = room / (2.0 * f64::from(count) + more);
        if count > most || width < SHORT {
            return Err(format!(
                "So many fingers do not fit on the edge. At most {most} do."
            ));
        }
        let open = sizes.ends == FingerEnds::Fingers;
        Ok(Self {
            count,
            width,
            first: sizes.offsets[0] + width * if open { 0.5 } else { 1.5 },
            pitch: 2.0 * width,
            open,
        })
    }

    /// How far along the edge the middle of each tab is.
    pub fn centers(&self) -> impl Iterator<Item = f64> + '_ {
        (0..self.count).map(|index| self.first + f64::from(index) * self.pitch)
    }

    /// How much of a wall is left between two slots, if that is less than it is thick.
    pub fn strip(&self, sizes: &TabSlotSizes, thickness: f64) -> Option<f64> {
        let left = self.pitch - self.width - 2.0 * sizes.slots_go_past();
        (self.count > 1 && left < thickness - TOUCH).then_some(left)
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Shape {
    Tab(TabCorners),
    Slot(SlotRelief),
}

/// A tab, or what is cut for a slot. It is a box that lies square to an edge, from and to along
/// it, up off the sheet, and out of it, but for its corners. A tab is laid out from its own edge,
/// and a slot from the edge as the wall has it.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Block {
    pub along: [f64; 2],
    pub up: [f64; 2],
    pub out: [f64; 2],
    pub shape: Shape,
    /// Whether the start and the end of it, along the edge, may be past the wall.
    pub open: [bool; 2],
}

impl Block {
    /// A tab of the sheet at `site` that goes through a wall, and the slot for it.
    pub fn tab_and_slot(
        site: &Site,
        sizes: &TabSlotSizes,
        row: &Row,
        facing: &Facing,
        place: usize,
        center: f64,
    ) -> Result<[Self; 2], String> {
        let (half, clear) = (0.5 * row.width, sizes.clearance);
        if sizes.protrusion <= SHORT - facing.thickness {
            return Err(format!(
                "The tabs would not go into the wall. It is {:.2} mm thick, so the protrusion must be more than {:.2} mm.",
                facing.thickness, -facing.thickness
            ));
        }
        let along = [center - half, center + half];
        let wider = |[from, to]: [f64; 2]| [from - clear, to + clear];
        let length = facing.length(sizes);
        let across = facing.across(site, length);
        let (corners, relief) = (sizes.tab_corners, sizes.slot_relief);
        if sizes.make.tabs() {
            corners.fit(row.width, length)?;
        }
        if sizes.make.slots() {
            check_tight(row.width.min(across[1] - across[0]), clear)?;
            relief.fit(row.width + 2.0 * clear, across[1] - across[0] + 2.0 * clear)?;
        }
        let last = place + 1 == row.count as usize;
        let open = [place == 0, last].map(|end| end && row.open);
        Ok([
            Self {
                along,
                up: [-site.thickness, 0.0],
                out: [0.0, length],
                shape: Shape::Tab(corners),
                open,
            },
            Self {
                along: wider(along),
                up: wider(across),
                out: [facing.front, facing.front + facing.thickness],
                shape: Shape::Slot(relief),
                open,
            },
        ])
    }

    /// This slot without its clearance along the edge and up.
    pub fn without(&self, [along, up]: [f64; 2]) -> Self {
        let sides = |[from, to]: [f64; 2], clear: f64| [from + clear, to - clear];
        Self {
            along: sides(self.along, along),
            up: sides(self.up, up),
            ..*self
        }
    }

    fn relief(&self) -> SlotRelief {
        match self.shape {
            Shape::Slot(relief) => relief,
            Shape::Tab(_) => SlotRelief::default(),
        }
    }

    /// Its outline, and how far that goes: a tab lies in the sheet, and a slot goes through the
    /// wall.
    fn section(&self) -> (Region2, [f64; 2]) {
        match self.shape {
            Shape::Tab(corners) => (corners.outline(self.along, self.out), self.up),
            Shape::Slot(relief) => (relief.outline(self.along, self.up), self.out),
        }
    }

    pub fn volume(&self) -> Result<f64, String> {
        let (section, [from, to]) = self.section();
        let area = region_area(&section).map_err(at("Measure a tab"))?;
        Ok(area.value * (to - from))
    }

    pub fn body(&self, site: &Site) -> Result<Body, String> {
        let (section, span) = self.section();
        let (y, way) = match self.shape {
            Shape::Tab(_) => (site.out, site.up),
            Shape::Slot(_) => (site.up, site.out),
        };
        let plane = Plane {
            origin: site.origin,
            x: site.along,
            y,
        };
        // The extrusion goes along x × y, which may be the other way.
        let hand = dot(cross(site.along, y), way).signum();
        let [from, to] = span.map(|off| off * hand);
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
        let whole = self.volume()?;
        let least = 1e-6 * whole.max(1.0);
        if (volume - whole).abs() <= least {
            return Ok(None);
        }
        let found = bounds(site, piece)?;
        let sides = [self.along, self.up];
        let reach = self.relief().reach();
        // How far the slot goes past the wall at each side, without the room for the cutter.
        let past = [0, 1].map(|axis| {
            [
                found[axis][0] - sides[axis][0],
                sides[axis][1] - found[axis][1],
            ]
        });
        let short = [0, 1].map(|axis| past[axis].map(|past| past + reach[axis] > TOUCH));
        let [ends, across] = short;
        if short.contains(&[true; 2])
            || (0..2).any(|end| ends[end] && !self.open[end])
            // Where only the room for the cutter goes past the wall, the slot would be all but open.
            || (0..2).any(|axis| (0..2).any(|end| short[axis][end] && past[axis][end] < -TOUCH))
        {
            return Ok(Some(Flaw::Past));
        }
        if !ends.contains(&true) && !across.contains(&true) {
            return Ok(Some(Flaw::Cuts));
        }
        let within = [0, 1].map(|axis| {
            let more = reach[axis] + 1.0;
            let [from, to] = sides[axis];
            [
                if short[axis][0] {
                    found[axis][0]
                } else {
                    from - more
                },
                if short[axis][1] {
                    found[axis][1]
                } else {
                    to + more
                },
            ]
        });
        let left = self.volume_within(site, within)?;
        Ok(((volume - left).abs() > least).then_some(Flaw::Cuts))
    }

    /// How much of a slot there is within a box along the edge and up.
    fn volume_within(&self, site: &Site, [along, up]: [[f64; 2]; 2]) -> Result<f64, String> {
        let band = Self {
            along,
            up,
            out: [self.out[0] - 1.0, self.out[1] + 1.0],
            shape: Shape::Slot(SlotRelief::default()),
            open: self.open,
        };
        if self.relief().shape == SlotReliefShape::None {
            let both = |a: [f64; 2], b: [f64; 2]| [a[0].max(b[0]), a[1].min(b[1])];
            return Self {
                along: both(along, self.along),
                up: both(up, self.up),
                ..*self
            }
            .volume();
        }
        measure_within(&self.body(site)?, &band, site)
    }

    /// What of a body is in this.
    pub fn part_of(&self, body: &Body, site: &Site) -> Result<Option<Body>, String> {
        let body = body.copy().map_err(at("Copy the sheet"))?;
        boolean(body, self.body(site)?, BooleanOp::Intersect).map_err(at("Measure a slot"))
    }

    /// What a face of this is, by a point of it and the way out there: nothing for one that lies
    /// on a side of the sheet or the wall.
    pub fn role(&self, site: &Site, point: Vec3, normal: Vec3) -> Option<&'static str> {
        let is = |way: Vec3| dot(normal, way) >= SMOOTH;
        let from = point - site.origin;
        let [x, y] = [site.along, site.up].map(|way| dot(from, way));
        let past = |value: f64, [from, to]: [f64; 2]| value > 0.5 * (from + to);
        let end = past(x, self.along);
        match self.shape {
            Shape::Tab(_) => {
                if is(site.up) || is(site.up * -1.0) || is(site.out * -1.0) {
                    None
                } else if is(site.along * -1.0) {
                    Some("start")
                } else if is(site.along) {
                    Some("end")
                } else if is(site.out) {
                    Some("tip")
                } else {
                    Some(if end { "end-corner" } else { "start-corner" })
                }
            }
            Shape::Slot(relief) => {
                let off =
                    |value: f64, [from, to]: [f64; 2]| value < from - 1e-9 || value > to + 1e-9;
                let bone = relief.shape == SlotReliefShape::Dogbone
                    && (off(x, self.along) || off(y, self.up));
                if is(site.out) || is(site.out * -1.0) {
                    None
                } else if !bone && is(site.along * -1.0) {
                    Some("start")
                } else if !bone && is(site.along) {
                    Some("end")
                } else if !bone && is(site.up) {
                    Some("front")
                } else if !bone && is(site.up * -1.0) {
                    Some("back")
                } else {
                    Some(match (end, past(y, self.up)) {
                        (false, true) => "start-front",
                        (true, true) => "end-front",
                        (false, false) => "start-back",
                        (true, false) => "end-back",
                    })
                }
            }
        }
    }

    /// How far a segment, along the edge and up, stays off the sides of this.
    fn distance(&self, a: Vec2, b: Vec2) -> f64 {
        (self.relief().boxes(self.along, self.up).into_iter())
            .map(|(sides, more)| (box_distance(sides, a, b) - more).max(0.0))
            .fold(f64::MAX, f64::min)
    }
}

/// How far a body goes along the edge and up.
pub(super) fn bounds(site: &Site, body: &Body) -> Result<[[f64; 2]; 2], String> {
    let axes = [site.along, site.up, cross(site.along, site.up)];
    let [along, up, _] = bounds_along(site.origin, axes, body)?;
    Ok([along, up])
}

/// How far a body goes from `from` along each of three ways square to one another.
pub(super) fn bounds_along(
    from: Vec3,
    axes: [Vec3; 3],
    body: &Body,
) -> Result<[[f64; 2]; 3], String> {
    // A transform must not turn the body inside out, so that the last way may be the other one.
    let hand = dot(cross(axes[0], axes[1]), axes[2]).signum();
    let axes = [axes[0], axes[1], axes[2] * hand];
    let origin = axes.map(|axis| -dot(from, axis));
    let row = |way: fn(Vec3) -> f64| [way(axes[0]), way(axes[1]), way(axes[2]), 0.0];
    let to_edge: Matrix = [
        row(|axis| axis.x),
        row(|axis| axis.y),
        row(|axis| axis.z),
        [origin[0], origin[1], origin[2], 1.0],
    ];
    let copy = body.copy().map_err(at("Read a slot"))?;
    copy.transform(&to_edge).map_err(at("Read a slot"))?;
    let (low, high) = copy.bounds().map_err(at("Read a slot"))?;
    let third = if hand < 0.0 {
        [-high[2], -low[2]]
    } else {
        [low[2], high[2]]
    };
    Ok([[low[0], high[0]], [low[1], high[1]], third])
}

/// How much of a body is in a block.
pub(super) fn measure_within(body: &Body, block: &Block, site: &Site) -> Result<f64, String> {
    block.part_of(body, site)?.map_or(Ok(0.0), |piece| {
        piece.volume(1e-9).map_err(at("Measure a slot"))
    })
}

/// How far a segment stays off a box, which may have no width.
fn box_distance([[left, right], [low, high]]: [[f64; 2]; 2], a: Vec2, b: Vec2) -> f64 {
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
    let to_box = |p: Vec2| length2(p - Vec2::new(p.x.clamp(left, right), p.y.clamp(low, high)));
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
    .chain([to_box(a), to_box(b)])
    .fold(f64::MAX, f64::min)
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
    pub(super) faces: Vec<usize>,
    /// The edge as the wall has it: up is along the wall, and out goes straight into it. This is
    /// the site itself if the sheet is square to the wall.
    pub site: Site,
    /// The cosine and the sine of how far the sheet leans, to the side that is up if more than zero.
    lean: [f64; 2],
    /// From the edge to the wall, straight into it.
    pub(super) front: f64,
    /// From the nearest place of the narrow side of the sheet to the wall.
    pub gap: f64,
    pub thickness: f64,
}

impl Facing {
    /// The wall a sheet is square to.
    pub(super) fn square(faces: Vec<usize>, site: Site, gap: f64, thickness: f64) -> Self {
        Self {
            faces,
            site,
            lean: [1.0, 0.0],
            front: gap,
            gap,
            thickness,
        }
    }

    /// The angle between the sheet and the wall, in degrees.
    pub fn angle(&self) -> f64 {
        let [cos, sin] = self.lean;
        90.0 - sin.abs().atan2(cos).to_degrees()
    }

    /// How close to a side of its slot a tab is when that is `clearance` wider along the wall.
    pub fn clear(&self, clearance: f64) -> f64 {
        clearance * self.lean[0]
    }

    /// How far tabs come out of the edge, so that no more of them than the protrusion is past the
    /// wall.
    pub fn length(&self, sizes: &TabSlotSizes) -> f64 {
        (self.gap + self.thickness + sizes.protrusion) / self.lean[0]
    }

    /// From and to where, up along the wall, a tab of this length is within it.
    pub fn across(&self, site: &Site, length: f64) -> [f64; 2] {
        let [cos, sin] = self.lean;
        let at = |up: f64, out: f64| Vec2::new(up * cos - out * sin, out * cos + up * sin);
        let back = -site.thickness;
        let corners = [
            at(back, 0.0),
            at(back, length),
            at(0.0, length),
            at(0.0, 0.0),
        ];
        let planes = [self.front, self.front + self.thickness];
        let mut span = [f64::MAX, f64::MIN];
        let mut take = |up: f64| span = [span[0].min(up), span[1].max(up)];
        for (index, &from) in corners.iter().enumerate() {
            let to = corners[(index + 1) % 4];
            if (planes[0]..=planes[1]).contains(&from.y) {
                take(from.x);
            }
            for plane in planes {
                if (from.y - plane) * (to.y - plane) < 0.0 {
                    take(from.x + (to.x - from.x) * (plane - from.y) / (to.y - from.y));
                }
            }
        }
        span
    }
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

impl Beside {
    /// Keeps the lesser of the distances.
    pub fn take(&mut self, other: &Self) {
        self.strip = self.strip.into_iter().chain(other.strip).reduce(f64::min);
        self.bend = self.bend.into_iter().chain(other.bend).reduce(f64::min);
    }

    /// What there is to say of them. `of` is what the slots are in.
    pub fn warnings(&self, of: &str) -> Vec<String> {
        let strip = self.strip.map(|strip| {
            format!(
                "Only {strip:.2} mm of the {of} is left beside a slot, less than its thickness."
            )
        });
        let bend = self
            .bend
            .map(|bend| format!("A slot is {bend:.2} mm from a bend. Bending may warp it."));
        strip.into_iter().chain(bend).collect()
    }
}

/// A body whose walls tabs may go through.
pub(crate) struct Walls<'a>(Reader<'a>);

impl<'a> Walls<'a> {
    pub fn new(body: &'a Body) -> Result<Self, String> {
        Reader::new(body).map(Self)
    }

    /// The sheet about a point within it.
    pub fn layer(&mut self, point: Vec3) -> Result<Layer, String> {
        cross_slot::layer(&mut self.0, point)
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
                // One that leans is closer with an edge than with the middle. Where that edge is in
                // the wall, the wall is still the one to tell of.
                let closer = 0.5 * site.thickness * dot(normal, site.up).abs();
                if gap * steep.abs() + closer < -TOUCH
                    || gap * steep.abs() - closer > reach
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
        let (wall, lean) = if square >= SMOOTH {
            (site.clone(), [1.0, 0.0])
        } else {
            if dot(normal, site.along).abs() > (1.0 - SMOOTH * SMOOTH).sqrt() {
                return Err(SKEWED.into());
            }
            let off = square.clamp(0.0, 1.0).acos().to_degrees();
            if off > MOST_LEAN + 1e-6 {
                return Err(format!(
                    "The sheet is at {:.1}° to the wall. Tabs need at least {:.0}°.",
                    90.0 - off,
                    90.0 - MOST_LEAN
                ));
            }
            leaning(site, normal)?
        };
        // The edge on the other side of the sheet is closer to the wall if the sheet leans that way.
        let closer = (-site.thickness * lean[1]).max(0.0);
        let gap = dot(point - site.origin, wall.out) - closer;
        if gap < -TOUCH {
            return Err(RUNS_IN.into());
        }
        let gap = gap.max(0.0);
        let front = gap + closer;
        // A pocket elsewhere in the wall does not count, so it is measured behind the tabs.
        let mut thickness = None::<f64>;
        let out = (front + 0.5 * site.thickness * lean[1]) / lean[0];
        for center in row.centers() {
            let middle = site.origin + site.along * center - site.up * (0.5 * site.thickness)
                + site.out * out;
            if on_any(reader, &skin.faces, middle)?
                && let Some(depth) = depth_at(reader, &wall, middle)?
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
            site: wall,
            lean,
            front,
            gap,
            thickness,
        })
    }

    /// Whether the wall is as thick as elsewhere at the middle of a slot.
    pub fn even(&mut self, facing: &Facing, slot: &Block) -> Result<bool, String> {
        let Self(reader) = self;
        let site = &facing.site;
        let middle = |[from, to]: [f64; 2]| 0.5 * (from + to);
        let front = site.origin
            + site.along * middle(slot.along)
            + site.up * middle(slot.up)
            + site.out * facing.front;
        // One that is open at a side of the wall may have its middle off it.
        if !on_any(reader, &facing.faces, front)? {
            return Ok(true);
        }
        let depth = depth_at(reader, site, front)?;
        Ok(depth.is_some_and(|depth| (depth - facing.thickness).abs() <= TOUCH))
    }

    /// Lets a slot that is tighter than `loose`, the one without clearance, out again at the sides
    /// where the wall ends with that one. It is open there, and would leave a thin strip.
    pub fn open(&mut self, facing: &Facing, slot: &mut Block, loose: &Block) -> Result<(), String> {
        let Self(reader) = self;
        let site = &facing.site;
        let sides = [loose.along, loose.up];
        let middle = sides.map(|[from, to]| 0.5 * (from + to));
        for (axis, end) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
            let out = if end == 0 { -1.0 } else { 1.0 };
            let side = sides[axis][end];
            let own = if axis == 0 {
                &mut slot.along[end]
            } else {
                &mut slot.up[end]
            };
            if (side - *own) * out <= 0.0 {
                continue;
            }
            let mut past = middle;
            past[axis] = side + out * PAST;
            let point =
                site.origin + site.along * past[0] + site.up * past[1] + site.out * facing.front;
            if !on_any(reader, &facing.faces, point)? {
                *own = side;
            }
        }
        Ok(())
    }

    /// What is left of the wall beside a slot.
    pub fn beside(&mut self, facing: &Facing, slot: &Block) -> Result<Beside, String> {
        let Self(reader) = self;
        let site = &facing.site;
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

/// The edge of a sheet as a wall that it is not square to has it, and how far the sheet leans.
/// `normal` is that of the wall on the side of the sheet.
fn leaning(site: &Site, normal: Vec3) -> Result<(Site, [f64; 2]), String> {
    // The edge runs along the wall but for a hair, which must not skew the site.
    let up = unit(cross(normal, site.along)).ok_or(NOT_FLAT)?;
    let up = up * dot(up, site.up).signum();
    let out = cross(site.along, up);
    let out = out * dot(out, site.out).signum();
    let lean = [dot(out, site.out), dot(out, site.up)];
    let wall = Site {
        up,
        out,
        ..site.clone()
    };
    Ok((wall, lean))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn sizes() -> TabSlotSizes {
        TabSlotSizes {
            make: TabSlotMake::Both,
            layout: TabLayout::Tabs,
            ends: FingerEnds::Gaps,
            count: None,
            width: None,
            offsets: [0.0, 0.0],
            protrusion: 0.0,
            clearance: 0.1,
            tab_corners: TabCorners::default(),
            slot_relief: SlotRelief::default(),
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
    fn fingers_take_all_of_the_edge() {
        let fingers = |ends, count| TabSlotSizes {
            layout: TabLayout::Fingers,
            ends,
            count,
            // Left from tabs, and of no account.
            width: Some(3.0),
            ..sizes()
        };
        let (gaps, tabs) = (FingerEnds::Gaps, FingerEnds::Fingers);
        assert_eq!(row(fingers(gaps, None), 50.0), (2, 10.0, vec![15.0, 35.0]));
        assert_eq!(
            row(fingers(tabs, None), 50.0),
            (3, 10.0, vec![5.0, 25.0, 45.0])
        );
        assert_eq!(row(fingers(gaps, Some(1)), 30.0), (1, 10.0, vec![15.0]));
        // On a short edge there is still a gap between two corners.
        assert_eq!(row(fingers(tabs, None), 9.0), (2, 3.0, vec![1.5, 7.5]));
        assert_eq!(row(fingers(gaps, None), 9.0), (1, 3.0, vec![4.5]));
        let moved = TabSlotSizes {
            offsets: [10.0, 30.0],
            ..fingers(tabs, Some(2))
        };
        assert_eq!(row(moved, 70.0), (2, 10.0, vec![15.0, 35.0]));
        let moved_row = Row::new(&moved, 70.0, 2.0).unwrap();
        assert_eq!(moved_row.strip(&moved, 9.8), None);
        assert!(
            moved_row
                .strip(&moved, 9.9)
                .is_some_and(|left| (left - 9.8).abs() < 1e-9)
        );
        // Slots must not meet: a finger is wider than two clearances.
        let error = Row::new(&fingers(gaps, Some(25)), 10.0, 2.0).unwrap_err();
        assert!(error.contains("At most 24 do"), "{error}");
        assert!(Row::new(&fingers(gaps, Some(24)), 10.0, 2.0).is_ok());
    }

    #[test]
    fn distances_to_a_slot_are_exact() {
        let of = |relief| Block {
            along: [0.0, 10.0],
            up: [0.0, 2.0],
            out: [0.0, 2.0],
            shape: Shape::Slot(relief),
            open: [false; 2],
        };
        let slot = of(SlotRelief::default());
        let p = Vec2::new;
        let distance = |a, b| slot.distance(a, b);
        assert_eq!(distance(p(-5.0, 1.0), p(20.0, 1.0)), 0.0);
        assert_eq!(distance(p(-5.0, 5.0), p(20.0, 5.0)), 3.0);
        assert_eq!(distance(p(13.0, 6.0), p(13.0, 20.0)), 5.0);
        // It passes by the corner at 45°.
        let near = distance(p(10.0, 4.0), p(12.0, 2.0));
        assert!((near - 2.0_f64.sqrt()).abs() < 1e-9);

        // What the cutter takes brings the slot nearer.
        let close = |shape, a, b, expected: f64| {
            let found = of(SlotRelief { shape, cutter: 2.0 }).distance(a, b);
            assert!((found - expected).abs() < 1e-9, "{found} is not {expected}");
        };
        let over = 1.0 - 0.5_f64.sqrt();
        let (dogbone, rounded) = (SlotReliefShape::Dogbone, SlotReliefShape::Rounded);
        close(dogbone, p(-5.0, 5.0), p(20.0, 5.0), 3.0 - over);
        close(dogbone, p(5.0, 5.0), p(5.0, 9.0), 3.0);
        close(dogbone, p(13.0, -5.0), p(13.0, 5.0), 3.0 - over);
        close(rounded, p(-5.0, 5.0), p(20.0, 5.0), 3.0);
        close(rounded, p(13.0, -5.0), p(13.0, 5.0), 2.0);
    }

    #[test]
    fn room_for_the_cutter_counts_between_slots() {
        let given = |shape| TabSlotSizes {
            count: Some(5),
            width: Some(10.0),
            slot_relief: SlotRelief { shape, cutter: 2.0 },
            ..sizes()
        };
        assert!(Row::new(&given(SlotReliefShape::None), 54.0, 2.0).is_ok());
        assert!(Row::new(&given(SlotReliefShape::Dogbone), 54.0, 2.0).is_ok());
        let error = Row::new(&given(SlotReliefShape::Rounded), 54.0, 2.0).unwrap_err();
        assert!(error.contains("At most 4 do"), "{error}");
    }
}
