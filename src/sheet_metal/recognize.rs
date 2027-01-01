//! The walls and bends of a sheet, walked over from one flat face of it.

use std::collections::HashSet;
use std::f64::consts::TAU;

use solidcore_record::brep::{Loop, Surface};
use solidcore_record::{Plane, Vec2, Vec3};

use super::reader::{EdgeCurve, Reader, Skin};
use super::{SMOOTH, TOUCH, dot2, length2};
use crate::emboss::Wall;
use crate::timeline::{cross, dot, magnitude, unit};

/// How many pieces an edge is read in to find how far round a bend it goes.
const TURN_STEPS: usize = 64;

const NOT_FLAT: &str = "Choose a flat face of the sheet.";
const NOT_A_SHEET: &str =
    "There is no opposite face under this one. Choose a large face of a sheet.";
const NOT_EVEN: &str = "The thickness is not the same all over the sheet.";
const NOT_ROUND: &str = "The sheet has a wall that is neither flat nor a round bend.";
const CLOSED: &str = "The sheet closes on itself. Cut a seam in it so that it can unroll.";

/// A sheet as one side of it shows it: that of the face chosen.
pub(crate) struct Sheet {
    pub thickness: f64,
    /// The wall of the face chosen comes first, and each wall after the one it was reached from.
    pub walls: Vec<SheetWall>,
    /// The edges inside the sheet's side, between two faces of it.
    pub(super) inner: HashSet<usize>,
    /// The wall of each face of the body, for those on this side of the sheet.
    pub(super) wall_of: Vec<Option<usize>>,
}

/// The faces on one surface that touch, and where they lie on the flat sheet.
pub(crate) struct SheetWall {
    pub faces: Vec<usize>,
    pub place: Place,
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Place {
    /// A flat wall: the axes of the flat sheet carried onto it. Their normal leads out of it.
    Flat(Plane),
    Bend(Bend),
}

/// A bend: the angle round the axis runs from 0, at the edge it was reached over, to `turn`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Bend {
    pub origin: Vec3,
    pub axis: Vec3,
    pub out: Vec3,
    /// Of the side of the sheet read.
    pub radius: f64,
    /// Of its inner side.
    pub inner: f64,
    /// Of the layer that keeps its length.
    pub neutral: f64,
    /// 1 where that side faces away from the axis, or else -1.
    pub open: f64,
    pub turn: f64,
    /// How far along the axis it goes.
    pub span: [f64; 2],
    /// The flat place of the origin at the angle 0, and the flat ways round and along the axis.
    pub seam: Vec2,
    pub across: Vec2,
    pub along: Vec2,
    /// The angle in the middle of its faces, about which angles are read.
    pub(super) middle: f64,
}

impl Bend {
    pub(super) fn angle(&self, point: Vec3) -> f64 {
        let p = point - self.origin;
        let angle = dot(p, cross(self.axis, self.out)).atan2(dot(p, self.out));
        angle + TAU * ((self.middle - angle) / TAU).round()
    }

    pub(super) fn flat(&self, point: Vec3) -> Vec2 {
        self.seam
            + self.across * (self.neutral * self.angle(point))
            + self.along * dot(point - self.origin, self.axis)
    }
}

impl Place {
    /// Where `point` of the wall lies on the flat sheet.
    pub fn flat(&self, point: Vec3) -> Vec2 {
        match self {
            Self::Flat(plane) => {
                let p = point - plane.origin;
                Vec2::new(dot(p, plane.x), dot(p, plane.y))
            }
            Self::Bend(bend) => bend.flat(point),
        }
    }

    /// The way out of the sheet at `point` of the wall.
    pub(super) fn normal(&self, point: Vec3) -> Vec3 {
        match self {
            Self::Flat(plane) => cross(plane.x, plane.y),
            Self::Bend(bend) => {
                let p = point - bend.origin;
                let out = p - bend.axis * dot(p, bend.axis);
                unit(out).unwrap_or(bend.out) * bend.open
            }
        }
    }

    /// The flat way of `direction`, tangent to the wall at `point` and square to the axis.
    fn flat_way(&self, point: Vec3, direction: Vec3) -> Vec2 {
        match self {
            Self::Flat(plane) => Vec2::new(dot(direction, plane.x), dot(direction, plane.y)),
            Self::Bend(bend) => {
                let round = cross(bend.axis, point - bend.origin);
                bend.across * dot(direction, round).signum()
            }
        }
    }
}

/// A straight edge two walls run smoothly across.
struct Seam {
    edge: usize,
    ends: [Vec3; 2],
    /// Into the wall reached over it.
    onward: Vec3,
}

impl Reader<'_> {
    /// The pairs of faces on one side of the sheet where its walls touch and are one piece:
    /// those that meet at a sharp edge. Elsewhere a rim of the sheet lies between two such faces.
    /// `wall_of` tells the faces on that side.
    pub(super) fn touching(
        &mut self,
        wall_of: &[Option<usize>],
    ) -> Result<Vec<[usize; 2]>, String> {
        let mut found = Vec::new();
        for edge in 0..self.record.edges.len() {
            let [a, b] = self.record.edges[edge].uses.as_slice() else {
                continue;
            };
            let [a, b] = [a.face as usize, b.face as usize];
            if a == b || wall_of[a].is_none() || wall_of[b].is_none() {
                continue;
            }
            let middle = EdgeCurve::new(&self.record.edges[edge])?.at(0.5);
            if let (Some(one), Some(other)) = (self.normal(a, middle)?, self.normal(b, middle)?)
                && dot(one, other) < SMOOTH
            {
                found.push([a, b]);
            }
        }
        Ok(found)
    }

    /// Whether the sheet is `thickness` thick under `skin`.
    fn even(&mut self, skin: &Skin, thickness: f64) -> Result<bool, String> {
        let under = match skin.wall {
            Wall::Flat { origin, normal } => Wall::Flat {
                origin: origin - normal * (skin.open * thickness),
                normal,
            },
            Wall::Round {
                origin,
                axis,
                radius,
                slope,
            } => {
                let radius = radius - skin.open * thickness;
                if slope != 0.0 || radius <= TOUCH {
                    return Ok(false);
                }
                Wall::Round {
                    origin,
                    axis,
                    radius,
                    slope,
                }
            }
        };
        for other in 0..self.walls.len() {
            if self.walls[other].is_some_and(|wall| under.same(&wall, self.reach.max(1.0), TOUCH))
                && self.lies_under(skin, other, thickness)?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The edge between `face` and `other` as a seam, if it is straight and the two run smoothly
    /// into one another across it.
    fn seam(&mut self, edge: usize, face: usize, other: usize) -> Result<Option<Seam>, String> {
        let curve = EdgeCurve::new(&self.record.edges[edge])?;
        let [start, middle, end] = [0.0, 0.5, 1.0].map(|t| curve.at(t));
        for point in [start, middle, end] {
            let (Some(own), Some(past)) = (self.normal(face, point)?, self.normal(other, point)?)
            else {
                return Ok(None);
            };
            if dot(own, past) < SMOOTH {
                return Ok(None);
            }
        }
        let Some(along) = unit(end - start) else {
            return Err(NOT_ROUND.into());
        };
        if (0..=8).any(|i| magnitude(cross(curve.at(f64::from(i) / 8.0) - start, along)) > TOUCH) {
            return Err(NOT_ROUND.into());
        }
        // The face lies on the left of its loops, seen from outside.
        let forward = self.record.faces[face]
            .loops
            .iter()
            .flat_map(|ring| match ring {
                Loop::Edges { edges } => edges.as_slice(),
                Loop::Vertex { .. } => &[],
            })
            .find(|used| used.edge as usize == edge)
            .is_some_and(|used| used.forward)
            == self.outward[face];
        let (inside, away) = self.inside(face)?;
        let normal = self.walls[face]
            .and_then(|wall| Some(wall.normal(middle)? * dot(wall.normal(inside)?, away).signum()))
            .ok_or(NOT_ROUND)?;
        let onward = cross(along, normal) * if forward { 1.0 } else { -1.0 };
        Ok(Some(Seam {
            edge,
            ends: [start, end],
            onward,
        }))
    }

    /// Whether the face is a fillet along a curved rim or on a corner of the sheet.
    fn rounds_corner(&self, face: usize, thickness: f64) -> bool {
        match self.record.faces[face].surface {
            Surface::Torus { minor_radius, .. } => minor_radius <= thickness + TOUCH,
            Surface::Sphere { radius, .. } => radius <= thickness + TOUCH,
            _ => false,
        }
    }

    /// Whether a round `skin` that is not `thickness` thick only rounds the rim of the sheet off.
    fn rounds_rim(&mut self, skin: &Skin, from: usize, thickness: f64) -> Result<bool, String> {
        let Wall::Round { radius, .. } = skin.wall else {
            return Ok(false);
        };
        if skin.open < 0.0 || radius > thickness + TOUCH {
            return Ok(false);
        }
        let (_, before) = self.inside(from)?;
        for face in skin.faces.clone() {
            for edge in self.edges(face).collect::<Vec<_>>() {
                let Some(other) = self.beside(edge, face) else {
                    continue;
                };
                if other == from || skin.faces.contains(&other) {
                    continue;
                }
                // A sheet that goes on past it was bent there, round nothing.
                if self.seam(edge, face, other)?.is_some()
                    && let Some(beyond) = self.skin(other)?
                    && dot(self.inside(other)?.1, before) > -SMOOTH
                    && self.even(&beyond, thickness)?
                {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    /// How far round `axis` from `out` the faces go, and how far along it.
    fn extent(
        &self,
        faces: &[usize],
        [origin, axis, out]: [Vec3; 3],
    ) -> Result<([f64; 2], [f64; 2]), String> {
        let round = cross(axis, out);
        let (mut angles, mut span) = (Vec::new(), [f64::INFINITY, f64::NEG_INFINITY]);
        for edge in faces.iter().flat_map(|&face| self.edges(face)) {
            let curve = EdgeCurve::new(&self.record.edges[edge])?;
            for i in 0..=TURN_STEPS {
                let p = curve.at(i as f64 / TURN_STEPS as f64) - origin;
                angles.push(dot(p, round).atan2(dot(p, out)));
                let height = dot(p, axis);
                span = [span[0].min(height), span[1].max(height)];
            }
        }
        angles.sort_by(f64::total_cmp);
        // The faces lie all round but for the widest gap between their edges.
        let (gap, start) = (0..angles.len())
            .map(|i| match angles.get(i + 1) {
                Some(next) => (next - angles[i], *next),
                None => (angles[0] + TAU - angles[i], angles[0] + TAU),
            })
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .ok_or(NOT_ROUND)?;
        if gap < 2.5 * TAU / TURN_STEPS as f64 {
            return Err(CLOSED.into());
        }
        // The edge at the angle 0 is one of theirs.
        let start = start - TAU * ((start - 1e-6) / TAU).ceil();
        Ok(([start, start + TAU - gap], span))
    }
}

/// The place of the wall `skin`, reached over `seam` from a wall at `from`.
fn beyond(
    reader: &Reader,
    skin: &Skin,
    seam: &Seam,
    from: &Place,
    (thickness, k_factor): (f64, f64),
) -> Result<Place, String> {
    let [start, end] = seam.ends;
    let along = unit(end - start).ok_or(NOT_ROUND)?;
    let (a, b) = (from.flat(start), from.flat(end));
    let flat_along = (b - a) * (1.0 / length2(b - a));
    let square = Vec2::new(-flat_along.y, flat_along.x);
    let across = square * dot2(square, from.flat_way(start, seam.onward)).signum();
    match skin.wall {
        Wall::Flat { .. } => {
            let axis =
                |along_part: f64, across_part: f64| along * along_part + seam.onward * across_part;
            let (x, y) = (axis(flat_along.x, across.x), axis(flat_along.y, across.y));
            Ok(Place::Flat(Plane {
                origin: start - x * a.x - y * a.y,
                x,
                y,
            }))
        }
        Wall::Round {
            origin,
            axis,
            radius,
            ..
        } => {
            let height = dot(start - origin, axis);
            let out = unit(start - origin - axis * height).ok_or(NOT_ROUND)?;
            // Angles grow into the bend.
            let turned = dot(cross(axis, out), seam.onward).signum();
            let (axis, height) = (axis * turned, height * turned);
            let ([low, high], span) = reader.extent(&skin.faces, [origin, axis, out])?;
            let flat_axis = flat_along * dot(along, axis).signum();
            let inner = if skin.open > 0.0 {
                radius - thickness
            } else {
                radius
            };
            Ok(Place::Bend(Bend {
                origin,
                axis,
                out,
                radius,
                inner,
                neutral: inner + k_factor * thickness,
                open: skin.open,
                turn: high,
                span,
                seam: a - flat_axis * height,
                across,
                along: flat_axis,
                middle: (low + high) / 2.0,
            }))
        }
    }
}

impl Sheet {
    /// Reads the sheet that the flat `face` is on, as that side of it shows it.
    pub(super) fn read(reader: &mut Reader, face: usize, k_factor: f64) -> Result<Self, String> {
        if face >= reader.walls.len() {
            return Err(NOT_FLAT.into());
        }
        let first = reader.skin(face)?.ok_or(NOT_FLAT)?;
        let Wall::Flat { origin, normal } = first.wall else {
            return Err(NOT_FLAT.into());
        };
        reader.trouble = first.faces.clone();
        let thickness = reader.depth(&first)?.ok_or(NOT_A_SHEET)?;
        let outward = normal * first.open;
        let x = match &reader.record.faces[face].surface {
            Surface::Plane { u_axis, .. } => Vec3::from(*u_axis),
            Surface::PlaneThrough {
                origin, u_point, ..
            } => Vec3::from(*u_point) - Vec3::from(*origin),
            _ => return Err(NOT_FLAT.into()),
        };
        let x = unit(x - outward * dot(x, outward)).ok_or(NOT_FLAT)?;
        // Of the four ways along the face, the one nearest to X, or to Y across it.
        let y = cross(outward, x);
        let near = |way: &Vec3| way.x + 1e-3 * way.y + 1e-6 * way.z;
        let x = [x, y, -x, -y]
            .into_iter()
            .max_by(|a, b| near(a).total_cmp(&near(b)))
            .ok_or(NOT_FLAT)?;
        let place = Place::Flat(Plane {
            origin,
            x,
            y: cross(outward, x),
        });

        let mut of = vec![None; reader.walls.len()];
        for &face in &first.faces {
            of[face] = Some(0);
        }
        let mut walls = vec![SheetWall {
            faces: first.faces,
            place,
        }];
        let mut inner = HashSet::new();
        let mut rims = HashSet::new();
        let mut wall = 0;
        while wall < walls.len() {
            for face in walls[wall].faces.clone() {
                for edge in reader.edges(face).collect::<Vec<_>>() {
                    reader.trouble = vec![face];
                    let Some(other) = reader.beside(edge, face) else {
                        return Err(CLOSED.into());
                    };
                    reader.trouble = vec![other];
                    if other == face {
                        return Err(CLOSED.into());
                    }
                    if of[other] == Some(wall) {
                        inner.insert(edge);
                        continue;
                    }
                    if inner.contains(&edge) || rims.contains(&other) {
                        continue;
                    }
                    if reader.rounds_corner(other, thickness) {
                        rims.insert(other);
                        continue;
                    }
                    let Some(seam) = reader.seam(edge, face, other)? else {
                        continue;
                    };
                    if let Some(known) = of[other] {
                        // Reached another way round: it must lie in the same place.
                        let near = seam.ends.iter().all(|&end| {
                            let gap = walls[wall].place.flat(end) - walls[known].place.flat(end);
                            length2(gap) <= TOUCH
                        });
                        if !near {
                            return Err(CLOSED.into());
                        }
                        inner.insert(edge);
                        continue;
                    }
                    let skin = reader.skin(other)?.ok_or(NOT_ROUND)?;
                    if !reader.even(&skin, thickness)? {
                        if reader.rounds_rim(&skin, face, thickness)? {
                            rims.extend(skin.faces);
                            continue;
                        }
                        reader.trouble = skin.faces;
                        return Err(NOT_EVEN.into());
                    }
                    let place = beyond(
                        reader,
                        &skin,
                        &seam,
                        &walls[wall].place,
                        (thickness, k_factor),
                    )?;
                    inner.insert(seam.edge);
                    for &face in &skin.faces {
                        of[face] = Some(walls.len());
                    }
                    walls.push(SheetWall {
                        faces: skin.faces,
                        place,
                    });
                }
            }
            wall += 1;
        }
        reader.trouble.clear();
        Ok(Self {
            thickness,
            walls,
            inner,
            wall_of: of,
        })
    }

    /// The wall that each face of the body on the other side of the sheet is under.
    pub(super) fn walls_over(&self, reader: &mut Reader) -> Result<Vec<Option<usize>>, String> {
        let mut over = vec![None; reader.walls.len()];
        for (index, wall) in self.walls.iter().enumerate() {
            if let Some(skin) = reader.skin(wall.faces[0])? {
                for face in reader.under(&skin, self.thickness)? {
                    over[face] = Some(index);
                }
            }
        }
        Ok(over)
    }

    #[cfg(test)]
    pub fn bends(&self) -> impl Iterator<Item = &Bend> {
        self.walls.iter().filter_map(|wall| match &wall.place {
            Place::Bend(bend) => Some(bend),
            Place::Flat(_) => None,
        })
    }
}
