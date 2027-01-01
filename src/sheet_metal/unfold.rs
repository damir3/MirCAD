//! Bends of a sheet laid flat where they are, and laid round again with what was cut in them
//! since.
//!
//! The bends cut the sheet into rigid parts, which move whole, with all that stands on them. Only
//! the bends themselves are made anew, from their outlines. Everything is read off the bent
//! sheet, so folding puts each part back exactly where it was.

use solidcore_ops::Body;
use solidcore_ops::affine::Matrix;
use solidcore_ops::prism::{RegionPlace, extrude_planar_regions, region_area, region_place};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use super::reader::{EdgeCurve, Reader};
use super::recognize::{Bend, Place, Sheet};
use super::rounding::reversed;
use super::unroll::{FlatSheet, Trouble, square, wall_outline};
use super::{TOUCH, dot2};
use crate::model::at;
use crate::move_copy::{apply_point, apply_vector};
use crate::timeline::{cross, dot};

/// How far past the ends of a bend the sheet is looked for (mm).
const PAST_END: f64 = 1e-2;
/// How far past the sides of the sheet a bend is cut out, in thicknesses.
const PAST_SIDE: f64 = 0.25;
/// The same where the sheet lies on itself beside a bend, as in a hem (mm).
const PAST_CLOSE: f64 = 4e-3;
/// How near a cut along a bend an edge is put onto it (mm).
const ON_CUT: f64 = 1e-6;

const IDENTITY: Matrix = [
    [1.0, 0.0, 0.0, 0.0],
    [0.0, 1.0, 0.0, 0.0],
    [0.0, 0.0, 1.0, 0.0],
    [0.0, 0.0, 0.0, 1.0],
];

const NO_BENDS: &str = "The sheet has no bends to unfold.";
const NOT_A_BEND: &str =
    "A selected face is not a bend of the sheet that the fixed face is on. Select bends only.";
const OFF_SHEET: &str = "The bends do not join the walls of the sheet.";

/// Bends of a sheet laid flat, and the rigid parts of the sheet between them.
pub(crate) struct Unfolding {
    pub strips: Vec<Strip>,
    /// Takes each part from its place in the bent sheet to that in the flat one. The first, with
    /// the face chosen, stays.
    pub motions: Vec<Matrix>,
    /// The flat walls: the part each is of, and its outline on its plane in the bent sheet.
    walls: Vec<(usize, Region2, Plane)>,
    /// The faces of bends with an edge that does not go straight through the sheet. Where that is
    /// a cut, the bend has another volume than its outline tells.
    pub askew: Vec<usize>,
    /// The faces at which walls of different parts touch, on either side of the sheet.
    pub touching: Vec<usize>,
}

/// A bend laid flat, or one of the pieces a hole cut it into.
pub(crate) struct Strip {
    bend: Bend,
    /// What it takes of the flat sheet.
    outline: Region2,
    /// The same without what was cut in it, and a little past its free ends.
    whole: Region2,
    /// The parts of the sheet at its start and at its end.
    pub parts: [usize; 2],
    /// The axes of the flat sheet where the strip lies once it is flat.
    plane: Plane,
    thickness: f64,
}

/// The sets of things joined to one another.
struct Joined(Vec<usize>);

impl Joined {
    fn of(&self, mut item: usize) -> usize {
        while self.0[item] != item {
            item = self.0[item];
        }
        item
    }

    fn join(&mut self, a: usize, b: usize) {
        let (a, b) = (self.of(a), self.of(b));
        self.0[a.max(b)] = a.min(b);
    }
}

impl Unfolding {
    /// Reads how to lay the bends that `chosen` faces are on flat, or all of them, with the flat
    /// `face` left where it is.
    pub fn read(
        body: &Body,
        face: usize,
        chosen: Option<&[usize]>,
        k_factor: f64,
    ) -> Result<Self, Trouble> {
        let (sheet, flat) = FlatSheet::unroll(body, face, k_factor)?;
        if flat.bends.is_empty() {
            return Err(NO_BENDS.to_string().into());
        }
        let mut open = vec![chosen.is_none(); sheet.walls.len()];
        for &face in chosen.unwrap_or_default() {
            let line = flat
                .bends
                .iter()
                .find(|line| line.faces.contains(&face))
                .ok_or_else(|| Trouble {
                    message: NOT_A_BEND.into(),
                    faces: vec![face],
                })?;
            for (open, wall) in open.iter_mut().zip(&sheet.walls) {
                *open |= line.faces.contains(&wall.faces[0]);
            }
        }
        for (open, wall) in open.iter_mut().zip(&sheet.walls) {
            *open &= matches!(wall.place, Place::Bend(_));
        }

        let mut reader = Reader::new(body)?;
        let over = sheet.walls_over(&mut reader)?;
        let mut touching = Vec::new();
        for walls in [&sheet.wall_of, &over] {
            for faces in reader.touching(walls)? {
                touching.push((faces, faces.map(|face| walls[face])));
            }
        }
        let mut unfolding = Self::between(&reader, &sheet, &flat, &open, &touching)?;
        for (_, wall) in open.iter().zip(&sheet.walls).filter(|(open, _)| **open) {
            if !square(&reader, &sheet, &wall.faces)? {
                unfolding.askew.extend(&wall.faces);
            }
        }
        Ok(unfolding)
    }

    fn between(
        reader: &Reader,
        sheet: &Sheet,
        flat: &FlatSheet,
        open: &[bool],
        touching: &[([usize; 2], [Option<usize>; 2])],
    ) -> Result<Self, String> {
        // Of an open bend, its start and its end are joined to what is there; of any other wall,
        // all of it. The start of the wall `i` is `2 i`, and its end the next.
        let mut joined = Joined((0..2 * open.len()).collect());
        for wall in (0..open.len()).filter(|&wall| !open[wall]) {
            joined.join(2 * wall, 2 * wall + 1);
        }
        for &edge in &sheet.inner {
            let [a, b] = reader.record.edges[edge].uses.as_slice() else {
                continue;
            };
            let walls = [a, b].map(|used| sheet.wall_of[used.face as usize]);
            let [Some(a), Some(b)] = walls else {
                continue;
            };
            if a == b {
                continue;
            }
            let middle = EdgeCurve::new(&reader.record.edges[edge])?.at(0.5);
            let end = |wall: usize| match &sheet.walls[wall].place {
                Place::Bend(bend) => 2 * wall + usize::from(bend.angle(middle) > bend.turn / 2.0),
                Place::Flat(_) => 2 * wall,
            };
            joined.join(end(a), end(b));
        }

        // Walls come after those they were reached from, and so do the parts of the sheet.
        let mut roots = vec![joined.of(0)];
        let mut motions = vec![IDENTITY];
        let mut strips = Vec::new();
        let mut left: Vec<usize> = (0..open.len()).filter(|&wall| open[wall]).collect();
        while !left.is_empty() {
            let count = left.len();
            for wall in std::mem::take(&mut left) {
                let Place::Bend(bend) = sheet.walls[wall].place else {
                    continue;
                };
                let ends = [2 * wall, 2 * wall + 1].map(|end| joined.of(end));
                let known = ends.map(|end| roots.iter().position(|&root| root == end));
                let [start, end] = [bend.tangent(0.0), bend.tangent(bend.turn)];
                let parts = match known {
                    [Some(a), Some(b)] => [a, b],
                    [Some(a), None] => {
                        roots.push(ends[1]);
                        motions.push(then(&between(&end, &start), &motions[a]));
                        [a, roots.len() - 1]
                    }
                    [None, Some(b)] => {
                        roots.push(ends[0]);
                        motions.push(then(&between(&start, &end), &motions[b]));
                        [roots.len() - 1, b]
                    }
                    [None, None] => {
                        left.push(wall);
                        continue;
                    }
                };
                strips.push(Strip {
                    bend,
                    outline: flat.walls[wall].clone(),
                    whole: bend.strip(&flat.region),
                    parts,
                    plane: moved(&motions[parts[0]], start),
                    thickness: sheet.thickness,
                });
            }
            if left.len() == count {
                return Err(OFF_SHEET.into());
            }
        }
        let walls = sheet
            .walls
            .iter()
            .zip(&flat.walls)
            .enumerate()
            .filter_map(|(index, (wall, outline))| {
                let Place::Flat(plane) = wall.place else {
                    return None;
                };
                let part = roots
                    .iter()
                    .position(|&root| root == joined.of(2 * index))?;
                Some((part, outline.clone(), plane))
            })
            .collect();
        // Walls that stay on one part may touch: they move together.
        let touching = touching
            .iter()
            .filter(|(_, walls)| match walls {
                [Some(a), Some(b)] => open[*a] || open[*b] || joined.of(2 * a) != joined.of(2 * b),
                _ => false,
            })
            .flat_map(|(faces, _)| *faces)
            .collect();
        Ok(Self {
            strips,
            motions,
            walls,
            askew: Vec::new(),
            touching,
        })
    }

    /// The part of the flat sheet that `point` is on.
    pub fn part_at(&self, point: Vec3) -> Option<usize> {
        self.walls.iter().find_map(|(part, outline, plane)| {
            let place = Place::Flat(moved(&self.motions[*part], *plane)).flat(point);
            matches!(region_place(outline, place), Ok(RegionPlace::Inside)).then_some(*part)
        })
    }

    /// Points in the middle of the flat strips, which are in the sheet unless they were cut out.
    pub fn marks(&self) -> Vec<Vec3> {
        const MARKS: usize = 9;
        self.strips
            .iter()
            .flat_map(|strip| {
                let [low, high] = strip.bend.span;
                (0..MARKS).map(move |i| {
                    let height = low + (high - low) * (i as f64 + 0.5) / MARKS as f64;
                    let place = strip.bend.on(strip.width() / 2.0, height);
                    strip.flat_point(place, -strip.thickness / 2.0)
                })
            })
            .collect()
    }
}

impl Strip {
    fn width(&self) -> f64 {
        self.bend.neutral * self.bend.turn
    }

    /// What to cut out of the bent sheet for the strip. A `close` one keeps off what lies right
    /// beside the bend.
    pub fn round_cutter(&self, close: bool) -> Result<Body, String> {
        let past = PAST_SIDE * self.thickness;
        let past = if close { past.min(PAST_CLOSE) } else { past };
        // Towards the axis there is only so much room.
        let inward = past.min(self.bend.inner / 2.0);
        let (under, over) = if self.bend.open > 0.0 {
            (inward, past)
        } else {
            (past, inward)
        };
        self.bend
            .between(&self.whole, [-self.thickness - under, over])
    }

    /// What to cut out of the flat sheet for it.
    pub fn flat_cutter(&self) -> Result<Body, String> {
        let past = PAST_SIDE * self.thickness;
        self.extruded(&self.whole, [-self.thickness - past, past])
    }

    /// The strip as it was, laid flat.
    pub fn flat(&self) -> Result<Body, String> {
        self.extruded(&self.outline, [-self.thickness, 0.0])
    }

    fn extruded(&self, region: &Region2, [from, to]: [f64; 2]) -> Result<Body, String> {
        extrude_planar_regions(&self.plane, std::slice::from_ref(region), from, to)
            .map_err(at("Build the flat bend"))
    }

    /// The volume of the strip as it was bent.
    pub fn volume(&self) -> Result<f64, String> {
        // A bend is as long in its middle as its volume says, not on its neutral layer.
        let stretch = (self.bend.inner + self.thickness / 2.0) / self.bend.neutral;
        let area = region_area(&self.outline).map_err(at("Measure the bend"))?;
        Ok(area.value * stretch * self.thickness)
    }

    /// A `piece` of the flat strip laid round the bend, or none if it is not a piece of a flat
    /// sheet cut straight through. `volume` is that of the piece.
    pub fn bent(&self, piece: &Body, volume: f64) -> Result<Option<Body>, String> {
        let mut reader = Reader::new(piece)?;
        let normal = cross(self.plane.x, self.plane.y);
        let mut top = Vec::new();
        for face in 0..reader.record.faces.len() {
            let (point, out) = reader.inside(face)?;
            let lift = dot(point - self.plane.origin, normal);
            if dot(out, normal) > 1.0 - 1e-9 && lift.abs() <= TOUCH {
                top.push(face);
            }
        }
        if top.is_empty() {
            return Ok(None);
        }
        let Ok(region) = wall_outline(&reader, &top, self.plane) else {
            return Ok(None);
        };
        let area = region_area(&region).map_err(at("Measure the bend"))?.value;
        if (area * self.thickness - volume).abs() > 1e-6 * volume.max(1.0) {
            return Ok(None);
        }
        let region = self.trued(region);
        self.bend.solid(&region, self.thickness).map(Some)
    }

    /// The region with its corners on the cuts along the bend exactly there.
    fn trued(&self, mut region: Region2) -> Region2 {
        let true_to = |p: Vec2| {
            let along = dot2(p - self.bend.seam, self.bend.across);
            let cut = if along.abs() < ON_CUT {
                0.0
            } else if (along - self.width()).abs() < ON_CUT {
                self.width()
            } else {
                return p;
            };
            p + self.bend.across * (cut - along)
        };
        for ring in std::iter::once(&mut region.outer).chain(&mut region.holes) {
            for segment in &mut ring.segs {
                if let Seg2::Line { a, b } = segment {
                    (*a, *b) = (true_to(*a), true_to(*b));
                }
            }
        }
        region
    }

    /// The end of the strip, 0 or 1, whose cut `point` of a round cutter is on.
    pub fn round_end(&self, point: Vec3) -> Option<usize> {
        self.end(self.bend.neutral * self.bend.angle(point))
    }

    /// The same for a flat cutter.
    pub fn flat_end(&self, point: Vec3) -> Option<usize> {
        let place = Place::Flat(self.plane).flat(point);
        self.end(dot2(place - self.bend.seam, self.bend.across))
    }

    fn end(&self, along: f64) -> Option<usize> {
        let near = TOUCH.min(self.width() / 4.0);
        [0.0, self.width()]
            .iter()
            .position(|cut| (along - cut).abs() <= near)
    }

    fn flat_point(&self, place: Vec2, lift: f64) -> Vec3 {
        let Plane { origin, x, y } = self.plane;
        origin + x * place.x + y * place.y + cross(x, y) * lift
    }

    /// Where a point of the flat strip is in the bent sheet.
    pub fn to_bent(&self, point: Vec3) -> Vec3 {
        let bend = &self.bend;
        let place = Place::Flat(self.plane).flat(point) - bend.seam;
        let lift = dot(point - self.plane.origin, cross(self.plane.x, self.plane.y));
        let (sin, cos) = (dot2(place, bend.across) / bend.neutral).sin_cos();
        let away = bend.out * cos + cross(bend.axis, bend.out) * sin;
        bend.origin + bend.axis * dot2(place, bend.along) + away * (bend.radius + bend.open * lift)
    }

    /// Where a point of the bent strip is in the flat sheet.
    pub fn to_flat(&self, point: Vec3) -> Vec3 {
        let bend = &self.bend;
        let from = point - bend.origin;
        let away = from - bend.axis * dot(from, bend.axis);
        let lift = (dot(away, away).sqrt() - bend.radius) * bend.open;
        self.flat_point(bend.flat(point), lift)
    }

    /// The way out of the bent strip at a point that is at `point` of the flat one, where it is
    /// `normal`.
    pub fn way_to_bent(&self, point: Vec3, normal: Vec3) -> Vec3 {
        let [flat, bent] = self.axes(Place::Flat(self.plane).flat(point));
        carried(normal, flat, bent)
    }

    /// The same the other way, for a `point` of the bent strip.
    pub fn way_to_flat(&self, point: Vec3, normal: Vec3) -> Vec3 {
        let [flat, bent] = self.axes(self.bend.flat(point));
        carried(normal, bent, flat)
    }

    /// The axes at a place of the strip, flat and bent.
    fn axes(&self, place: Vec2) -> [[Vec3; 3]; 2] {
        let angle = dot2(place - self.bend.seam, self.bend.across) / self.bend.neutral;
        [self.plane, self.bend.tangent(angle)]
            .map(|plane| [plane.x, plane.y, cross(plane.x, plane.y)])
    }

    /// Whether a face of the flat strip lies on a side of the sheet or goes square through it.
    pub fn is_straight(&self, point: Vec3, normal: Vec3) -> bool {
        let out = cross(self.plane.x, self.plane.y);
        let along = dot(normal, out).abs();
        let lift = dot(point - self.plane.origin, out);
        along < 1e-6 || along > 1.0 - 1e-9 && lift.abs().min((lift + self.thickness).abs()) <= TOUCH
    }

    /// Whether planes square to this way in the bent sheet stay flat when the strip is laid flat.
    pub fn keeps(&self, normal: Vec3) -> bool {
        dot(normal, self.bend.axis).abs() > 1.0 - 1e-9
    }
}

impl Bend {
    /// The axes of the flat sheet where it touches the bend at the angle.
    fn tangent(&self, angle: f64) -> Plane {
        let (sin, cos) = angle.sin_cos();
        let round = cross(self.axis, self.out);
        let (away, onward) = (self.out * cos + round * sin, round * cos - self.out * sin);
        let way = |x: Vec2| self.axis * dot2(x, self.along) + onward * dot2(x, self.across);
        let (x, y) = (way(Vec2::X), way(Vec2::Y));
        let place = self.on(self.neutral * angle, 0.0);
        Plane {
            origin: self.origin + away * self.radius - x * place.x - y * place.y,
            x,
            y,
        }
    }

    /// The part of the plane the bend takes. It goes a little past the ends of the bend where
    /// `outline` has nothing beside them, so that no edge runs along another there.
    pub(super) fn strip(&self, outline: &Region2) -> Region2 {
        let width = self.neutral * self.turn;
        let ends = [(self.span[0], -1.0), (self.span[1], 1.0)].map(|(end, way)| {
            let clear = (0..=8).all(|i| {
                let p = self.on(width * f64::from(i) / 8.0, end + way * PAST_END);
                matches!(region_place(outline, p), Ok(RegionPlace::Outside))
            });
            if clear {
                end + way * PAST_END / 2.0
            } else {
                end
            }
        });
        let corners = [
            self.on(0.0, ends[0]),
            self.on(width, ends[0]),
            self.on(width, ends[1]),
            self.on(0.0, ends[1]),
        ];
        let mut outer = Loop2 {
            segs: (0..4)
                .map(|i| Seg2::Line {
                    a: corners[i],
                    b: corners[(i + 1) % 4],
                })
                .collect(),
        };
        if self.mirrored() {
            outer = reversed(outer);
        }
        Region2 {
            outer,
            holes: Vec::new(),
        }
    }
}

/// The rigid motion that takes one plane onto another, axes onto axes.
fn between(from: &Plane, to: &Plane) -> Matrix {
    let axes = |plane: &Plane| [plane.x, plane.y, cross(plane.x, plane.y)].map(<[f64; 3]>::from);
    let (a, b) = (axes(from), axes(to));
    let mut motion = IDENTITY;
    for row in 0..3 {
        for column in 0..3 {
            motion[row][column] = (0..3).map(|i| a[i][row] * b[i][column]).sum();
        }
    }
    square_up(&mut motion);
    let gap = to.origin - Vec3::from(apply_vector(&motion, from.origin.into()));
    motion[3][..3].copy_from_slice(&<[f64; 3]>::from(gap));
    motion
}

/// `way` with the same parts along the axes `to` as it has along `from`.
fn carried(way: Vec3, from: [Vec3; 3], to: [Vec3; 3]) -> Vec3 {
    to[0] * dot(way, from[0]) + to[1] * dot(way, from[1]) + to[2] * dot(way, from[2])
}

/// A plane carried along by a rigid `motion`.
pub(crate) fn moved(motion: &Matrix, plane: Plane) -> Plane {
    Plane {
        origin: apply_point(motion, plane.origin.into()).into(),
        x: apply_vector(motion, plane.x.into()).into(),
        y: apply_vector(motion, plane.y.into()).into(),
    }
}

/// One rigid motion after another.
pub(crate) fn then(first: &Matrix, second: &Matrix) -> Matrix {
    let mut motion = IDENTITY;
    for (row, from) in motion.iter_mut().zip(first) {
        for (column, to) in row.iter_mut().enumerate() {
            *to = (0..4).map(|i| from[i] * second[i][column]).sum();
        }
    }
    square_up(&mut motion);
    motion
}

/// Makes the turn of a motion exact to rounding. It is read off faces, whose axes are a little
/// off, and a few such motions in a row leave a circle with axes that the kernel does not accept.
fn square_up(motion: &mut Matrix) {
    /// What a turn by a right angle may be off.
    const NEAR: f64 = 1e-12;
    let row = |i: usize| {
        Vec3::from([0, 1, 2].map(|column| {
            let value = motion[i][column];
            let whole = value.round();
            if (value - whole).abs() < NEAR {
                whole
            } else {
                value
            }
        }))
    };
    let unit = |way: Vec3| way * (1.0 / dot(way, way).sqrt());
    let x = unit(row(0));
    let y = row(1);
    let y = unit(y - x * dot(x, y));
    let axes = [x, y, cross(x, y)].map(<[f64; 3]>::from);
    for (row, axis) in motion.iter_mut().zip(axes) {
        row[..3].copy_from_slice(&axis);
    }
}

/// The way back of a rigid motion.
pub(crate) fn back(motion: &Matrix) -> Matrix {
    let world = Plane {
        origin: Vec3::ZERO,
        x: Vec3::X,
        y: Vec3::Y,
    };
    between(&moved(motion, world), &world)
}
