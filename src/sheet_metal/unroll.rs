//! The outline of a sheet laid flat.

use std::collections::{BTreeSet, HashMap, HashSet};

use solidcore_ops::prism::{
    EXTRUDE_TOLERANCE, PlanarPiece, PlanarSpline, extrude_planar_regions, planar_edges,
    planar_regions_boolean, region_area, segment_point,
};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::brep::{Curve as RecordCurve, Loop};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use super::reader::{EdgeCurve, Reader};
use super::recognize::{Bend, Place, Sheet, SheetWall};
use super::{TOUCH, dot2, length2};
use crate::emboss::spline;
use crate::model::at;
use crate::timeline::{editable_segments, normalize_region, reverse_seg2};

/// How far a curve on a bend may be from its flat image (mm).
const OFF_CURVE: f64 = 1e-6;
/// The most spans such a curve is made of.
const MOST_SPANS: usize = 400;
/// The least area two parts of the flat sheet lie on one another over (mm²).
pub(super) const OVERLAP: f64 = 1e-4;
/// How far the edges of the two sides of the sheet may be from facing each other (mm).
const SQUARE: f64 = 1e-3;

const NOT_CLOSED: &str = "The outline of the flat sheet does not close.";
const OVERLAPS: &str = "Parts of the flat sheet lie on one another.";
pub(crate) const TOUCHING: &str = "Walls of the sheet touch and are one piece there, so it cannot be laid flat. Leave a gap between them.";

/// A sheet laid flat, with the wall it was read from left where it is.
pub(crate) struct FlatSheet {
    /// The axes of the outline, on the side of the sheet read. Their normal leads out of it.
    pub plane: Plane,
    pub region: Region2,
    /// The part of it each wall of the sheet takes.
    pub walls: Vec<Region2>,
    pub thickness: f64,
    pub bends: Vec<BendLine>,
    /// Whether every edge goes straight through the sheet, so that both of its sides unroll to
    /// one outline.
    pub square: bool,
    /// The pairs of faces at which walls of the sheet touch on the side read. The outline is wrong
    /// there: a wall takes the end of another for a part of itself, or lacks what it covers.
    pub touching: Vec<[usize; 2]>,
}

/// Why a sheet does not lay flat, and the faces of the body to blame.
#[derive(Clone, Debug)]
pub(crate) struct Trouble {
    pub message: String,
    #[cfg_attr(not(any(test, target_arch = "wasm32")), allow(dead_code))]
    pub faces: Vec<usize>,
}

impl From<String> for Trouble {
    fn from(message: String) -> Self {
        Self {
            message,
            faces: Vec::new(),
        }
    }
}

/// Where a bend is on the flat sheet.
#[derive(Clone, Debug)]
pub(crate) struct BendLine {
    /// Along the middle of the bend.
    pub ends: [Vec2; 2],
    /// Round the bend, in radians.
    pub angle: f64,
    /// Of the inner side.
    pub radius: f64,
    /// How wide the bend is on the flat sheet.
    pub width: f64,
    /// Whether the sheet bends towards the side it was read from.
    pub up: bool,
    /// The faces of the body that go round it, on both sides of the sheet.
    pub faces: Vec<usize>,
}

impl Bend {
    /// The place on the flat sheet of what is `width` past the start of the bend and `height` up
    /// its axis.
    pub(super) fn on(&self, width: f64, height: f64) -> Vec2 {
        self.seam + self.across * width + self.along * height
    }

    /// Whether `other` is bent the same way along the same line.
    fn continues(&self, other: &Self) -> bool {
        self.open == other.open
            && (self.radius - other.radius).abs() <= TOUCH
            && (self.turn - other.turn).abs() * self.radius <= TOUCH
            && [0.0, 1.0].iter().all(|&way| {
                let width = self.neutral * self.turn * way;
                dot2(other.on(width, 0.0) - self.on(width, 0.0), self.across).abs() <= TOUCH
            })
    }

    fn line(&self, faces: Vec<usize>) -> BendLine {
        let width = self.neutral * self.turn;
        BendLine {
            ends: self.span.map(|height| self.on(width / 2.0, height)),
            angle: self.turn,
            radius: self.inner,
            width,
            up: self.open < 0.0,
            faces,
        }
    }
}

/// An edge as one face of the sheet goes along it.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Side {
    face: usize,
    ring: usize,
    position: usize,
}

/// The edges round some of the faces, laid flat.
struct Outliner<'a, 'b> {
    reader: &'a Reader<'b>,
    sheet: &'a Sheet,
    /// The flat image of each edge of each face, from the start of its curve to the end.
    images: HashMap<(usize, usize), Vec<Seg2>>,
}

impl Outliner<'_, '_> {
    fn ring(&self, side: Side) -> &[solidcore_record::brep::OrientedEdge] {
        match &self.reader.record.faces[side.face].loops[side.ring] {
            Loop::Edges { edges } => edges,
            Loop::Vertex { .. } => &[],
        }
    }

    fn edge(&self, side: Side) -> usize {
        self.ring(side)[side.position].edge as usize
    }

    /// The next one round the face, which stays on the left seen from outside.
    fn after(&self, side: Side) -> Side {
        let count = self.ring(side).len();
        let step = if self.reader.outward[side.face] {
            1
        } else {
            count - 1
        };
        Side {
            position: (side.position + step) % count,
            ..side
        }
    }

    /// The same edge as the face on its other side goes along it.
    fn twin(&self, side: Side) -> Option<Side> {
        self.reader.record.edges[self.edge(side)]
            .uses
            .iter()
            .map(|used| Side {
                face: used.face as usize,
                ring: used.r#loop as usize,
                position: used.position as usize,
            })
            .find(|&other| other != side)
    }

    /// The flat image of the edge, the way the face goes along it.
    fn image(&mut self, side: Side) -> Result<Vec<Seg2>, String> {
        let edge = self.edge(side);
        if !self.images.contains_key(&(side.face, edge)) {
            let wall = self.sheet.wall_of[side.face].ok_or(NOT_CLOSED)?;
            let image = lay(self.reader, edge, &self.sheet.walls[wall].place)?;
            self.images.insert((side.face, edge), image);
        }
        let image = &self.images[&(side.face, edge)];
        let forward = self.ring(side)[side.position].forward == self.reader.outward[side.face];
        Ok(if forward {
            image.clone()
        } else {
            image.iter().rev().copied().map(reverse_seg2).collect()
        })
    }

    /// The outline of `faces` as one piece, without the edges `inner` between them.
    fn outline(&mut self, faces: &[usize], inner: &HashSet<usize>) -> Result<Region2, String> {
        let mut outer = None;
        let mut holes = Vec::new();
        let mut seen = HashSet::new();
        let most = self.reader.record.edges.len() * 2;
        for &face in faces {
            for ring in 0..self.reader.record.faces[face].loops.len() {
                let mut side = Side {
                    face,
                    ring,
                    position: 0,
                };
                for position in 0..self.ring(side).len() {
                    side.position = position;
                    if inner.contains(&self.edge(side)) || seen.contains(&side) {
                        continue;
                    }
                    let mut segs = Vec::new();
                    let mut next = side;
                    while seen.insert(next) {
                        segs.extend(self.image(next)?);
                        next = self.after(next);
                        let mut turns = 0;
                        while inner.contains(&self.edge(next)) {
                            next = self.after(self.twin(next).ok_or(NOT_CLOSED)?);
                            turns += 1;
                            if turns > most {
                                return Err(NOT_CLOSED.into());
                            }
                        }
                    }
                    if next != side {
                        return Err(NOT_CLOSED.into());
                    }
                    let ring = close(segs)?;
                    if area(&ring)? > 0.0 {
                        // One piece with two outer outlines goes round something.
                        if outer.replace(ring).is_some() {
                            return Err(OVERLAPS.into());
                        }
                    } else {
                        holes.push(ring);
                    }
                }
            }
        }
        Ok(normalize_region(Region2 {
            outer: outer.ok_or(NOT_CLOSED)?,
            holes,
        }))
    }
}

/// The outline of `faces`, which lie on `plane` and touch. Its normal must lead out of the body.
pub(super) fn wall_outline(
    reader: &Reader,
    faces: &[usize],
    plane: Plane,
) -> Result<Region2, String> {
    let mut wall_of = vec![None; reader.record.faces.len()];
    for &face in faces {
        wall_of[face] = Some(0);
    }
    let inner = (0..reader.record.edges.len())
        .filter(|&edge| {
            let uses = &reader.record.edges[edge].uses;
            uses.len() == 2
                && uses
                    .iter()
                    .all(|used| faces.contains(&(used.face as usize)))
        })
        .collect();
    let sheet = Sheet {
        thickness: 0.0,
        walls: vec![SheetWall {
            faces: faces.to_vec(),
            place: Place::Flat(plane),
        }],
        inner,
        wall_of,
    };
    Outliner {
        reader,
        sheet: &sheet,
        images: HashMap::new(),
    }
    .outline(faces, &sheet.inner)
}

fn area(ring: &Loop2) -> Result<f64, String> {
    region_area(&Region2 {
        outer: ring.clone(),
        holes: Vec::new(),
    })
    .map(|area| area.value)
    .map_err(at("Measure the flat sheet"))
}

/// The flat image of the edge from the start of its curve to the end.
fn lay(reader: &Reader, edge: usize, place: &Place) -> Result<Vec<Seg2>, String> {
    if let Place::Flat(plane) = place {
        let exact = planar_edges(reader.body, &reader.order, plane, &[edge])
            .map_err(at("Lay an edge of the sheet flat"))?
            .pieces
            .pop()
            .flatten()
            .and_then(|pieces| {
                pieces
                    .into_iter()
                    .map(editable_segments)
                    .collect::<Option<Vec<_>>>()
            })
            .map(|pieces| pieces.concat())
            .filter(|pieces| !pieces.is_empty());
        if let Some(exact) = exact {
            return Ok(exact);
        }
    }
    let curve = EdgeCurve::new(&reader.record.edges[edge])?;
    let on = |t: f64| place.flat(curve.at(t));
    let (a, b) = (on(0.0), on(1.0));
    let chord = b - a;
    let length = length2(chord);
    // Along the axis, round it, or both evenly.
    if length > TOUCH
        && (1..16).all(|i| {
            let p = on(f64::from(i) / 16.0) - a;
            let along = dot2(p, chord) / length;
            (p.x * chord.y - p.y * chord.x).abs() / length <= EXTRUDE_TOLERANCE
                && (0.0..=length).contains(&along)
        })
    {
        return Ok(vec![Seg2::Line { a, b }]);
    }
    let mut spans = 8;
    let (curve, off) = loop {
        let (curve, off) = spline(spans, |t| {
            let p = on(t);
            Vec3::new(p.x, p.y, 0.0)
        });
        if off <= OFF_CURVE || spans >= MOST_SPANS {
            break (curve, off);
        }
        // The error falls with the fourth power of the spans.
        let more = (off / OFF_CURVE).powf(0.25).clamp(1.1, 4.0);
        spans = ((spans as f64 * more).ceil() as usize).min(MOST_SPANS);
    };
    let RecordCurve::Spline { knots, points } = curve else {
        return Err(NOT_CLOSED.into());
    };
    if !off.is_finite() || off > TOUCH {
        return Err("An edge of the sheet cannot be laid flat.".into());
    }
    editable_segments(PlanarPiece::Spline(PlanarSpline {
        degree: 3,
        knots,
        points: points.iter().map(|p| Vec2::new(p[0], p[1])).collect(),
        weights: Vec::new(),
    }))
    .ok_or_else(|| "An edge of the sheet cannot be laid flat.".into())
}

/// The segments as a loop: their ends brought together, and the straight ones that go on from one
/// another made one.
fn close(mut segs: Vec<Seg2>) -> Result<Loop2, String> {
    let count = segs.len();
    for i in 0..count {
        let j = (i + 1) % count;
        let (end, start) = (segment_point(&segs[i], 1.0), segment_point(&segs[j], 0.0));
        if length2(end - start) > TOUCH {
            return Err(NOT_CLOSED.into());
        }
        if i == j {
            break;
        }
        // An arc stays as it is, and what meets it comes to its end.
        let meet = match (&segs[i], &segs[j]) {
            (Seg2::Arc { .. }, _) => end,
            (_, Seg2::Arc { .. }) => start,
            _ => (end + start) * 0.5,
        };
        move_end(&mut segs[i], true, meet);
        move_end(&mut segs[j], false, meet);
    }
    let mut merged: Vec<Seg2> = Vec::with_capacity(count);
    for segment in segs {
        match merged.last().and_then(|last| joined(last, &segment)) {
            Some(line) => *merged.last_mut().unwrap() = line,
            None => merged.push(segment),
        }
    }
    if merged.len() > 1
        && let Some(line) = joined(&merged[merged.len() - 1], &merged[0])
    {
        merged[0] = line;
        merged.pop();
    }
    Ok(Loop2 { segs: merged })
}

fn move_end(segment: &mut Seg2, last: bool, to: Vec2) {
    match segment {
        Seg2::Line { a, b } => *(if last { b } else { a }) = to,
        Seg2::Cubic { p0, p3, .. } => *(if last { p3 } else { p0 }) = to,
        _ => {}
    }
}

/// Two lines as one, if the second goes straight on from the first.
fn joined(first: &Seg2, second: &Seg2) -> Option<Seg2> {
    let (Seg2::Line { a, b }, Seg2::Line { b: c, .. }) = (first, second) else {
        return None;
    };
    let (whole, part) = (*c - *a, *b - *a);
    let length = length2(whole);
    let along = dot2(whole, part) / length;
    ((whole.x * part.y - whole.y * part.x).abs() / length <= EXTRUDE_TOLERANCE
        && along > 0.0
        && along < length)
        .then_some(Seg2::Line { a: *a, b: *c })
}

pub(super) fn bounds(region: &Region2) -> [Vec2; 2] {
    let (mut low, mut high) = (
        Vec2::new(f64::INFINITY, f64::INFINITY),
        Vec2::new(f64::NEG_INFINITY, f64::NEG_INFINITY),
    );
    for segment in &region.outer.segs {
        for i in 0..=32 {
            let p = segment_point(segment, f64::from(i) / 32.0);
            low = Vec2::new(low.x.min(p.x), low.y.min(p.y));
            high = Vec2::new(high.x.max(p.x), high.y.max(p.y));
        }
    }
    [low, high]
}

impl FlatSheet {
    /// Lays the sheet of `body` that the flat `face` is on flat.
    pub fn unroll(body: &Body, face: usize, k_factor: f64) -> Result<(Sheet, Self), Trouble> {
        let mut reader = Reader::new(body)?;
        Self::read(&mut reader, face, k_factor).map_err(|message| Trouble {
            message,
            faces: std::mem::take(&mut reader.trouble),
        })
    }

    fn read(reader: &mut Reader, face: usize, k_factor: f64) -> Result<(Sheet, Self), String> {
        let sheet = Sheet::read(reader, face, k_factor)?;
        let Place::Flat(plane) = sheet.walls[0].place else {
            return Err(NOT_CLOSED.into());
        };
        let mut outliner = Outliner {
            reader,
            sheet: &sheet,
            images: HashMap::new(),
        };
        // Between faces of one wall, not from wall to wall.
        let within: HashSet<usize> = sheet
            .inner
            .iter()
            .copied()
            .filter(|&edge| {
                let [a, b] = reader.record.edges[edge].uses.as_slice() else {
                    return false;
                };
                sheet.wall_of[a.face as usize] == sheet.wall_of[b.face as usize]
            })
            .collect();
        let walls = sheet
            .walls
            .iter()
            .map(|wall| outliner.outline(&wall.faces, &within))
            .collect::<Result<Vec<_>, _>>()?;
        if let Some((one, other)) = overlapping(&walls)? {
            reader.trouble = [one, other]
                .iter()
                .flat_map(|&wall| sheet.walls[wall].faces.iter().copied())
                .collect();
            return Err(OVERLAPS.into());
        }
        let faces: Vec<usize> = sheet
            .walls
            .iter()
            .flat_map(|wall| wall.faces.iter().copied())
            .collect();
        let region = outliner.outline(&faces, &sheet.inner)?;
        let square = square(reader, &sheet, &faces)?;
        let bends = lines(reader, &sheet)?;
        let touching = reader.touching(&sheet.wall_of)?;
        let thickness = sheet.thickness;
        Ok((
            sheet,
            Self {
                plane,
                region,
                walls,
                thickness,
                bends,
                square,
                touching,
            },
        ))
    }

    pub fn body(&self) -> Result<Body, String> {
        extrude_planar_regions(
            &self.plane,
            std::slice::from_ref(&self.region),
            -self.thickness,
            0.0,
        )
        .map_err(at("Build the flat sheet"))
    }

    /// The same sheet read from its other side, if that unrolls as well.
    pub fn other_side(&self, body: &Body, sheet: &Sheet, k_factor: f64) -> Option<Self> {
        let mut reader = Reader::new(body).ok()?;
        let skin = reader.skin(*sheet.walls[0].faces.first()?).ok()??;
        let under = *reader.under(&skin, self.thickness).ok()?.first()?;
        let (_, other) = Self::unroll(body, under, k_factor).ok()?;
        Some(other)
    }

    /// How far apart the outlines are that this and the `other` side of the sheet unroll to.
    pub fn mismatch(&self, other: &Self) -> f64 {
        // The wall chosen stays where it is from either side, so the outlines compare in space.
        let onto = |p: Vec2| {
            let point = other.plane.origin + other.plane.x * p.x + other.plane.y * p.y;
            Place::Flat(self.plane).flat(point)
        };
        let own = traced(&self.region, |p| p);
        let others = traced(&other.region, onto);
        farthest(&own, &others).max(farthest(&others, &own))
    }

    /// The volume of the sheet if its edges go straight through it.
    pub fn volume(&self, sheet: &Sheet) -> Result<f64, String> {
        let mut total = 0.0;
        for (region, wall) in self.walls.iter().zip(&sheet.walls) {
            // A bend is as long in its middle as its volume says, not on its neutral layer.
            let stretch = match wall.place {
                Place::Flat(_) => 1.0,
                Place::Bend(bend) => (bend.inner + self.thickness / 2.0) / bend.neutral,
            };
            let area = region_area(region).map_err(at("Measure the flat sheet"))?;
            total += area.value * stretch * self.thickness;
        }
        Ok(total)
    }

    /// How long the outline is, with its holes.
    pub fn perimeter(&self) -> f64 {
        traced(&self.region, |p| p)
            .iter()
            .flat_map(|ring| ring.windows(2))
            .map(|ends| length2(ends[1] - ends[0]))
            .sum()
    }

    /// The least and the greatest coordinates of the outline.
    pub fn bounds(&self) -> [Vec2; 2] {
        bounds(&self.region)
    }
}

/// The loops of a region as closed chains of points.
fn traced(region: &Region2, onto: impl Fn(Vec2) -> Vec2) -> Vec<Vec<Vec2>> {
    std::iter::once(&region.outer)
        .chain(&region.holes)
        .map(|ring| {
            let mut points = Vec::new();
            for segment in &ring.segs {
                let count = match segment {
                    Seg2::Line { .. } => 1,
                    Seg2::Arc { .. } => 128,
                    _ => 8,
                };
                points.extend(
                    (0..count)
                        .map(|i| onto(segment_point(segment, f64::from(i) / f64::from(count)))),
                );
            }
            points.extend(points.first().copied());
            points
        })
        .collect()
}

/// How far the points of `from` and the middles between them are from `to`, at most.
fn farthest(from: &[Vec<Vec2>], to: &[Vec<Vec2>]) -> f64 {
    let gap = |p: Vec2| {
        to.iter()
            .flat_map(|ring| ring.windows(2))
            .map(|ends| {
                let (way, along) = (ends[1] - ends[0], p - ends[0]);
                let square = dot2(way, way);
                let t = if square > 0.0 {
                    (dot2(along, way) / square).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                length2(along - way * t)
            })
            .fold(f64::INFINITY, f64::min)
    };
    from.iter()
        .flat_map(|ring| ring.windows(2))
        .flat_map(|ends| [ends[0], (ends[0] + ends[1]) * 0.5])
        .map(gap)
        .fold(0.0, f64::max)
}

/// The bends of the sheet. One that a hole cuts apart is still one: its parts join the same walls.
fn lines(reader: &mut Reader, sheet: &Sheet) -> Result<Vec<BendLine>, String> {
    let mut found: Vec<(BTreeSet<usize>, Bend, Vec<usize>)> = Vec::new();
    for (index, wall) in sheet.walls.iter().enumerate() {
        let Place::Bend(bend) = wall.place else {
            continue;
        };
        let joins: BTreeSet<usize> = wall
            .faces
            .iter()
            .flat_map(|&face| reader.edges(face).map(move |edge| (face, edge)))
            .filter(|(_, edge)| sheet.inner.contains(edge))
            .filter_map(|(face, edge)| sheet.wall_of[reader.beside(edge, face)?])
            .filter(|&other| other != index)
            .collect();
        let mut faces = wall.faces.clone();
        if let Some(skin) = reader.skin(wall.faces[0])? {
            faces.extend(reader.under(&skin, sheet.thickness)?);
        }
        let known = found
            .iter_mut()
            .find(|(others, other, _)| *others == joins && other.continues(&bend));
        match known {
            Some((_, other, known)) => {
                known.extend(faces);
                // Along the axis of the first part, from its origin.
                let ends = bend
                    .span
                    .map(|height| dot2(bend.on(0.0, height) - other.seam, other.along));
                other.span = [
                    other.span[0].min(ends[0]).min(ends[1]),
                    other.span[1].max(ends[0]).max(ends[1]),
                ];
            }
            None => found.push((joins, bend, faces)),
        }
    }
    Ok(found
        .into_iter()
        .map(|(_, bend, faces)| bend.line(faces))
        .collect())
}

/// Two of the walls that lie on one another, if any do.
fn overlapping(walls: &[Region2]) -> Result<Option<(usize, usize)>, String> {
    let boxes: Vec<[Vec2; 2]> = walls.iter().map(bounds).collect();
    for i in 0..walls.len() {
        for j in 0..i {
            let ([a, b], [c, d]) = (boxes[i], boxes[j]);
            if a.x.max(c.x) >= b.x.min(d.x) - TOUCH || a.y.max(c.y) >= b.y.min(d.y) - TOUCH {
                continue;
            }
            let common = planar_regions_boolean(
                &walls[i..=i],
                &walls[j..=j],
                BooleanOp::Intersect,
                EXTRUDE_TOLERANCE,
            )
            .map_err(at("Compare the parts of the flat sheet"))?;
            for region in &common {
                let area =
                    region_area(region).map_err(at("Compare the parts of the flat sheet"))?;
                if area.value > OVERLAP {
                    return Ok(Some((i, j)));
                }
            }
        }
    }
    Ok(None)
}

/// Whether each edge round the sheet has a face that goes straight through it.
pub(super) fn square(reader: &Reader, sheet: &Sheet, faces: &[usize]) -> Result<bool, String> {
    for &face in faces {
        let place = &sheet.walls[sheet.wall_of[face].ok_or(NOT_CLOSED)?].place;
        for edge in reader.edges(face) {
            if sheet.inner.contains(&edge) {
                continue;
            }
            let Some(rim) = reader.beside(edge, face) else {
                return Ok(false);
            };
            let curve = EdgeCurve::new(&reader.record.edges[edge])?;
            for t in [0.25, 0.5, 0.75] {
                let point = curve.at(t);
                let under = point - place.normal(point) * sheet.thickness;
                if !reader.on_face(rim, under, SQUARE)? {
                    return Ok(false);
                }
            }
        }
    }
    Ok(true)
}
