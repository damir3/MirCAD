//! A body read once, to look for the walls of a sheet among its faces.

use solidcore::eval::CurveEval;
use solidcore_ops::{Body, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::{Brep, Edge, Loop, Shell};

use super::{SMOOTH, TOUCH};
use crate::emboss::Wall;
use crate::model::at;
use crate::timeline::{cross, dot, face_wall, magnitude};

/// The curve of an edge, over its interval read as 0 to 1.
pub(super) struct EdgeCurve {
    curve: CurveEval,
    interval: [f64; 2],
}

impl EdgeCurve {
    pub(super) fn new(edge: &Edge) -> Result<Self, String> {
        let curve = solidcore_convert::curve(edge.nurbs.as_deref().unwrap_or(&edge.curve))
            .map_err(at("Read an edge of the sheet"))?;
        Ok(Self {
            curve: CurveEval::new(&curve)
                .map_err(|error| format!("Read an edge of the sheet: {error:?}"))?,
            interval: edge.interval,
        })
    }

    pub(super) fn at(&self, t: f64) -> Vec3 {
        let [a, b] = self.interval;
        self.curve
            .point(a + (b - a) * t)
            .map_or(Vec3::new(f64::NAN, f64::NAN, f64::NAN), |point| {
                solidcore_convert::record_vec3(point)
            })
    }
}

/// A body read once: its faces' surfaces, and which way each of them faces.
pub(super) struct Reader<'a> {
    pub body: &'a Body,
    pub order: Order,
    pub record: Brep,
    pub walls: Vec<Option<Wall>>,
    /// Whether each face's loops run counter-clockwise seen from outside.
    pub outward: Vec<bool>,
    inside: Vec<Option<(Vec3, Vec3)>>,
    pub reach: f64,
    /// The faces an error is about.
    pub trouble: Vec<usize>,
}

/// The faces of one wall, with its surface.
pub(super) struct Skin {
    pub faces: Vec<usize>,
    pub wall: Wall,
    /// 1 where the faces look the way the normal of `wall` does, or else -1.
    pub open: f64,
}

impl<'a> Reader<'a> {
    pub fn new(body: &'a Body) -> Result<Self, String> {
        let (record, order) = body.to_record().map_err(at("Read the sheet"))?;
        let (low, high) = body.bounds().map_err(at("Measure the sheet"))?;
        let mut outward = vec![true; record.faces.len()];
        for shell in &record.shells {
            if let Shell::Faces { faces, .. } = shell {
                for used in faces {
                    outward[used.face as usize] = used.forward;
                }
            }
        }
        Ok(Self {
            walls: (0..record.faces.len())
                .map(|index| face_wall(&record, index))
                .collect(),
            inside: vec![None; record.faces.len()],
            reach: magnitude(Vec3::from(high) - Vec3::from(low)),
            body,
            order,
            record,
            outward,
            trouble: Vec::new(),
        })
    }

    /// A point inside the face, and the way out of the body there.
    pub fn inside(&mut self, face: usize) -> Result<(Vec3, Vec3), String> {
        if let Some(known) = self.inside[face] {
            return Ok(known);
        }
        let point = self
            .body
            .face_internal_point(&self.order, face)
            .map_err(at("Read a face of the sheet"))?;
        let normal = self
            .body
            .face_normal_at_point(&self.order, face, point)
            .map_err(at("Read a face of the sheet"))?
            .ok_or("The side of a face of the sheet is not known.")?;
        let read = (point.into(), normal.value.into());
        self.inside[face] = Some(read);
        Ok(read)
    }

    /// The way out of the body at `point` of the face, if it is known.
    pub fn normal(&mut self, face: usize, point: Vec3) -> Result<Option<Vec3>, String> {
        let Some(wall) = self.walls[face] else {
            return Ok(self
                .body
                .face_normal_at_point(&self.order, face, point.into())
                .ok()
                .flatten()
                .map(|normal| normal.value.into()));
        };
        let (inside, away) = self.inside(face)?;
        let open = wall
            .normal(inside)
            .map_or(1.0, |own| dot(own, away).signum());
        Ok(wall.normal(point).map(|own| own * open))
    }

    pub fn on_face(&self, face: usize, point: Vec3, tolerance: f64) -> Result<bool, String> {
        self.body
            .point_on_face(&self.order, face, point.into(), tolerance)
            .map(|place| place.is_some())
            .map_err(at("Read a face of the sheet"))
    }

    /// The face that lies on the other side of the edge from `face`.
    pub fn beside(&self, edge: usize, face: usize) -> Option<usize> {
        match self.record.edges[edge].uses.as_slice() {
            [a, b] if a.face as usize == face => Some(b.face as usize),
            [a, b] if b.face as usize == face => Some(a.face as usize),
            _ => None,
        }
    }

    pub fn edges(&self, face: usize) -> impl Iterator<Item = usize> + '_ {
        self.record.faces[face]
            .loops
            .iter()
            .flat_map(|ring| match ring {
                Loop::Edges { edges } => edges.as_slice(),
                Loop::Vertex { .. } => &[],
            })
            .map(|used| used.edge as usize)
    }

    /// The faces that lie on one surface with `face` and touch it or one another.
    pub fn skin(&mut self, face: usize) -> Result<Option<Skin>, String> {
        let Some(wall) = self.walls[face] else {
            return Ok(None);
        };
        let (point, normal) = self.inside(face)?;
        let open = wall
            .normal(point)
            .map_or(1.0, |own| dot(own, normal).signum());
        let mut faces = vec![face];
        let mut next = 0;
        while next < faces.len() {
            for edge in self.edges(faces[next]) {
                if let Some(other) = self.beside(edge, faces[next])
                    && !faces.contains(&other)
                    && self.walls[other]
                        .is_some_and(|other| wall.same(&other, self.reach.max(1.0), TOUCH))
                {
                    faces.push(other);
                }
            }
            next += 1;
        }
        Ok(Some(Skin { faces, wall, open }))
    }

    /// How deep under the flat `skin` its other side is: the nearest face that looks the other way
    /// and lies under it.
    pub fn depth(&mut self, skin: &Skin) -> Result<Option<f64>, String> {
        let Wall::Flat { origin, normal } = skin.wall else {
            return Ok(None);
        };
        let outward = normal * skin.open;
        let mut found: Vec<(f64, usize)> = self
            .walls
            .iter()
            .enumerate()
            .filter_map(|(index, wall)| match wall {
                Some(Wall::Flat {
                    origin: other,
                    normal,
                }) if magnitude(cross(*normal, outward)) * self.reach <= TOUCH => {
                    let depth = dot(origin - *other, outward);
                    (depth > TOUCH).then_some((depth, index))
                }
                _ => None,
            })
            .collect();
        found.sort_by(|a, b| a.0.total_cmp(&b.0));
        for (depth, other) in found {
            if self.lies_under(skin, other, depth)? {
                return Ok(Some(depth));
            }
        }
        Ok(None)
    }

    /// The faces on the other side of the sheet from `skin`, `thickness` under it.
    pub fn under(&mut self, skin: &Skin, thickness: f64) -> Result<Vec<usize>, String> {
        let mut found = Vec::new();
        for other in 0..self.walls.len() {
            if self.walls[other].is_some() && self.lies_under(skin, other, thickness)? {
                found.push(other);
            }
        }
        Ok(found)
    }

    /// Whether the face `other` lies `depth` under a part of `skin` and looks the other way.
    pub fn lies_under(&mut self, skin: &Skin, other: usize, depth: f64) -> Result<bool, String> {
        let (point, away) = self.inside(other)?;
        let Some(normal) = skin.wall.normal(point).map(|normal| normal * skin.open) else {
            return Ok(false);
        };
        if dot(normal, away) > -SMOOTH {
            return Ok(false);
        }
        for face in skin.faces.clone() {
            if self.on_face(face, point + normal * depth, TOUCH)? {
                return Ok(true);
            }
            let (over, normal) = self.inside(face)?;
            if self.on_face(other, over - normal * depth, TOUCH)? {
                return Ok(true);
            }
        }
        Ok(false)
    }
}
