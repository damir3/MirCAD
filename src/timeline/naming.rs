//! Names of faces and edges that stay the same when the timeline is replayed.

use std::collections::HashMap;

use serde::Serialize;
use solidcore::eval::CurveEval;
use solidcore_convert::record_vec3;
use solidcore_ops::Body;
use solidcore_ops::history::{FaceOrigin, History};
use solidcore_record::brep::{Brep, Curve, Edge, Face, Loop, Surface};
use solidcore_record::{Plane, Vec3};

use crate::model::{Solid, at};
use crate::primitive;

use super::axes::{
    FaceAxis, clear_ambiguous_axes, oriented_surface_axis, populate_axis_boundaries,
};
use super::math::{cross, dot, magnitude, orient, unit};
use super::profile::Side;
use super::steps::{Beside, EdgeKey, FaceKey, FacePlace};
use super::{BodyId, ModelBody, NamedFace};

/// What a body is, by its topology: a closed solid, or a surface, a connected sheet of faces
/// that encloses no material.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum BodyKind {
    Solid,
    Surface,
}

impl BodyKind {
    pub(crate) fn of(record: &Brep) -> Self {
        if record.material_regions().is_empty() {
            Self::Surface
        } else {
            Self::Solid
        }
    }
}

/// Whether only one face uses the edge, and only once: a border of a surface. A periodic
/// seam is used twice by its one face.
pub(super) fn is_open(edge: &Edge) -> bool {
    edge.uses.len() == 1
}

/// The indices of the body's open edges, ascending.
pub(crate) fn open_edges(record: &Brep) -> Vec<usize> {
    (0..record.edges.len())
        .filter(|&index| is_open(&record.edges[index]))
        .collect()
}

/// The face or edge `key` names among `keys`, a body's names by face or edge index.
pub(crate) fn key_index<K: PartialEq>(keys: &[Option<K>], key: &K) -> Option<usize> {
    keys.iter().position(|name| name.as_ref() == Some(key))
}

/// How near, in mm, the middle of an edge lies to where it was when the edge was named.
const SAME_MIDDLE: f64 = 1e-3;

fn same_middle(a: [f64; 3], b: [f64; 3]) -> bool {
    magnitude(Vec3::from(a) - Vec3::from(b)) < SAME_MIDDLE
}

/// The role of a face of `copy`, as `copy:0` or `mirror:2`, named after the face it is a copy of.
pub(super) fn copied_role(copy: &str, source: &FaceKey) -> String {
    format!("{copy}:of:{}:{}", source.feature, source.role)
}

/// The role a face of a copy was named after by [`copied_role`], if it was.
fn source_role(role: &str) -> Option<&str> {
    let mut parts = role.splitn(5, ':');
    let is_copy = matches!(parts.next()?, "copy" | "mirror");
    let (_, of) = (parts.next()?, parts.next()?);
    let (_, source) = (parts.next()?, parts.next()?);
    (is_copy && of == "of").then_some(source)
}

/// The kind of face a name that counts faces is of, as `axis:plane` of `axis:plane:7`; none for a
/// name that a sketch or a source gave. That of a copy is of the kind its source is.
fn numbered(role: &str) -> Option<&str> {
    let (kind, number) = role.rsplit_once(':')?;
    if number.is_empty() || !number.bytes().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    let mut source = kind;
    while let Some(role) = source_role(source) {
        source = role;
    }
    match source.split(':').next()? {
        "face" => Some("face"),
        "axis" | "copy" | "mirror" => Some(kind),
        _ => None,
    }
}

/// The mean of the middles of a face's edges, which does not depend on their order.
fn face_middle(record: &Brep, index: usize) -> Option<[f64; 3]> {
    let mut sum = Vec3::new(0.0, 0.0, 0.0);
    let mut count = 0.0;
    for ring in &record.faces[index].loops {
        let Loop::Edges { edges } = ring else {
            continue;
        };
        for link in edges {
            sum = sum + edge_middle(&record.edges[link.edge as usize])?;
            count += 1.0;
        }
    }
    (count > 0.0).then(|| (sum * (1.0 / count)).into())
}

/// The edge `key` names among `keys`, a body's names by edge index.
///
/// An edge named by a topology that the operation no longer makes is the one edge of that
/// operation whose middle is where it was. Another version of the kernel may list the same edges
/// in another order, which changes the topology and not the shape.
pub(crate) fn edge_key_index(keys: &[Option<EdgeKey>], key: &EdgeKey) -> Option<usize> {
    if let Some(index) = key_index(keys, key) {
        return Some(index);
    }
    let EdgeKey::Topology {
        feature,
        signature,
        middle: Beside(Some(place)),
        ..
    } = key
    else {
        return None;
    };
    let mut found = None;
    for (index, name) in keys.iter().enumerate() {
        let Some(EdgeKey::Topology {
            feature: maker,
            signature: topology,
            middle: Beside(Some(middle)),
            ..
        }) = name
        else {
            continue;
        };
        if maker != feature {
            continue;
        }
        // The topology is the one it was, and the edge is gone from it.
        if topology == signature {
            return None;
        }
        if same_middle(*middle, *place) && found.replace(index).is_some() {
            return None;
        }
    }
    found
}

impl ModelBody {
    pub(crate) fn from_import(id: u32, record: &Brep) -> Result<Self, String> {
        Self::import_as(id.into(), id, record, false)
    }

    /// An imported solid or surface as body `id` of operation `feature`, one of several when
    /// `split`.
    pub(super) fn import_as(
        id: BodyId,
        feature: u32,
        record: &Brep,
        split: bool,
    ) -> Result<Self, String> {
        let (body, _) = Body::from_record(record, true).map_err(at("Build imported body"))?;
        let mut result = match BodyKind::of(record) {
            BodyKind::Solid => finish_body(id, body, None, feature, &[])?,
            BodyKind::Surface => finish_surface(id, body, None, feature, &[], &[])?,
        };
        result.name_generated_faces(feature, split)?;
        Ok(result)
    }

    /// The name of each face, as a new pick refers to it. A face made from a sketch curve or a
    /// named source (an extruded circle, a revolved side, a gear tooth) is named by that source,
    /// so it keeps its name when other faces come and go; the rest are named as
    /// [`Self::base_face_keys`] names them.
    pub(crate) fn face_keys(&self) -> Vec<Option<FaceKey>> {
        self.face_names().0
    }

    /// Each face's name, and whether a sketch or a source gave it, so that it outlasts other
    /// faces coming and going, rather than its shape or the topology.
    pub(super) fn face_names(&self) -> (Vec<Option<FaceKey>>, Vec<bool>) {
        let base = self.base_face_keys();
        let mut keys = base.clone();
        let mut sourced = vec![false; keys.len()];
        for (index, key) in keys.iter_mut().enumerate() {
            if self.faces[index].is_some() {
                continue;
            }
            let source = self.piece_faces[index]
                .as_ref()
                .map(|face| &face.key)
                .or(self.face_sources[index].as_ref())
                .or(self.edge_faces[index].as_ref());
            if let Some(source) = source.cloned() {
                *key = Some(source);
                sourced[index] = true;
            }
        }
        // A source name two faces would share, as a circle cut in two, names neither of them.
        loop {
            let mut count = HashMap::new();
            for key in keys.iter().flatten() {
                *count.entry(key.clone()).or_insert(0) += 1;
            }
            let mut changed = false;
            for (index, key) in keys.iter_mut().enumerate() {
                if sourced[index] && key.as_ref().is_some_and(|key| count[key] != 1) {
                    *key = base[index].clone();
                    sourced[index] = false;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        let named = (0..keys.len())
            .map(|index| self.faces[index].is_some() || sourced[index])
            .collect();
        (keys, named)
    }

    /// Face `index` as a flat face named by its sketch, or as a piece of such a face cut apart.
    pub(crate) fn named_flat_face(&self, index: usize) -> Option<NamedFace> {
        self.faces[index]
            .clone()
            .or_else(|| self.piece_faces[index].clone())
    }

    /// [`Self::named_flat_face`] with the place that `name`, of [`Self::placed_face_keys`], has.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn placed_flat_face(
        &self,
        index: usize,
        name: Option<&FaceKey>,
    ) -> Option<NamedFace> {
        let mut face = self.named_flat_face(index)?;
        if let Some(name) = name.filter(|name| **name == face.key) {
            face.key = name.clone();
        }
        Some(face)
    }

    /// Face `index` as a flat face with its frame, for a sketch or a hole on it: by its sketch
    /// name, as a piece of a face cut apart, or by its axis.
    pub(crate) fn planar_face(&self, index: usize) -> Option<NamedFace> {
        self.named_flat_face(index)
            .or_else(|| self.face_axes[index].as_ref()?.planar_face())
    }

    /// The face `key` names.
    pub(crate) fn face_index(&self, key: &FaceKey) -> Option<usize> {
        self.find_face(&self.face_keys(), key)
    }

    /// The face `key` names among `names`, this body's [`Self::face_keys`].
    ///
    /// A number holds only within the topology it was counted in. Once the operation makes
    /// another one, because the kernel lists its faces in another order or because it was
    /// changed, the face is the one of its kind that lies where it was, if there is one such.
    pub(crate) fn find_face(&self, names: &[Option<FaceKey>], key: &FaceKey) -> Option<usize> {
        let by_name = key_index(names, key);
        let (Some(place), Some(kind)) = (&key.place.0, numbered(&key.role)) else {
            return by_name;
        };
        let alike: Vec<_> = names
            .iter()
            .enumerate()
            .filter_map(|(index, name)| {
                let name = name.as_ref().filter(|name| name.feature == key.feature)?;
                Some((index, name, self.counted_in(index, name)?))
            })
            .collect();
        if alike
            .iter()
            .any(|(.., topology)| *topology == place.topology)
        {
            return by_name;
        }
        let Ok((record, _)) = self.solid.body.to_record() else {
            return by_name;
        };
        let mut there = alike.iter().filter(|(index, name, _)| {
            numbered(&name.role) == Some(kind)
                && face_middle(&record, *index)
                    .is_some_and(|middle| same_middle(middle, place.middle))
        });
        match (there.next(), there.next()) {
            (Some((index, ..)), None) => Some(*index),
            _ => by_name,
        }
    }

    /// The topology that `name`, of face `index`, counts faces in, if it is such a name.
    fn counted_in(&self, index: usize, name: &FaceKey) -> Option<&str> {
        numbered(&name.role)?;
        let made = self.topology_faces.get(index)?.as_ref()?;
        if made.feature != name.feature {
            return None;
        }
        Some(made.role.strip_prefix("face:")?.rsplit_once(':')?.0)
    }

    /// [`Self::face_keys`] with the places of the faces named by a number, for new picks.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn placed_face_keys(&self, record: &Brep) -> Vec<Option<FaceKey>> {
        let mut names = self.face_keys();
        for (index, name) in names.iter_mut().enumerate() {
            let Some(name) = name else {
                continue;
            };
            let place = self.counted_in(index, name).and_then(|topology| {
                Some(FacePlace {
                    topology: topology.into(),
                    middle: face_middle(record, index)?,
                })
            });
            name.place = Beside(place);
        }
        names
    }

    /// Face names by shape alone, for faces no source names: a planar face by its sketch side
    /// or cap, a round face by its axis and its index when it was made, any other by the
    /// topology of the body that made it.
    fn base_face_keys(&self) -> Vec<Option<FaceKey>> {
        let mut keys: Vec<Option<FaceKey>> = (0..self.faces.len())
            .map(|index| {
                self.faces[index]
                    .as_ref()
                    .map(|face| face.key.clone())
                    .or_else(|| self.face_axes[index].as_ref().map(|axis| axis.key.clone()))
                    .or_else(|| self.topology_faces.get(index).and_then(Clone::clone))
            })
            .collect();
        let mut count = HashMap::new();
        for key in keys.iter().flatten() {
            *count.entry(key.clone()).or_insert(0) += 1;
        }
        for (index, key) in keys.iter_mut().enumerate() {
            if key.as_ref().is_none_or(|key| count[key] != 1) {
                *key = self.topology_faces.get(index).and_then(Clone::clone);
            }
        }
        keys
    }

    /// The name of each edge: by the names of the two faces it runs between where a sketch or a
    /// source names both, an open edge by its face's such name and its own on that face, or
    /// else by the topology of the operation that made it.
    pub(crate) fn edge_keys(&self, record: &Brep) -> Vec<Option<EdgeKey>> {
        let (faces, named) = self.face_names();
        let stable_face = |index: u32| {
            let index = index as usize;
            named[index].then(|| faces[index].as_ref()).flatten()
        };
        let mut keys: Vec<_> = record
            .edges
            .iter()
            .enumerate()
            .map(|(index, edge)| {
                if is_open(edge) {
                    return Some(EdgeKey::Border {
                        face: stable_face(edge.uses[0].face)?.clone(),
                        border: self.border_names[index].clone()?,
                    });
                }
                let [a, b] = edge.uses.as_slice() else {
                    return None;
                };
                if a.face == b.face {
                    return None;
                } // Periodic seam.
                let (a, b) = (stable_face(a.face)?, stable_face(b.face)?);
                let (a, b) = if (a.feature, &a.role) < (b.feature, &b.role) {
                    (a, b)
                } else {
                    (b, a)
                };
                (a != b).then(|| EdgeKey::Faces {
                    faces: [a.clone(), b.clone()],
                })
            })
            .collect();
        let mut count = HashMap::new();
        for key in keys.iter().flatten() {
            *count.entry(key.clone()).or_insert(0) += 1;
        }
        for ((key, fallback), edge) in keys.iter_mut().zip(&self.topology_edges).zip(&record.edges)
        {
            if key.as_ref().is_none_or(|key| count[key] != 1) {
                *key = fallback.clone();
                if let Some(EdgeKey::Topology { middle, .. }) = key {
                    *middle = Beside(edge_middle(edge).map(Into::into));
                }
            }
        }
        keys
    }

    /// Names the one round wall of each kind a primitive made, which its planes cannot name:
    /// a cylinder's or cone's `side`, a sphere's or torus's `surface`. A kind the primitive made
    /// more than one wall of names none of them.
    pub(super) fn name_round_walls(&mut self, feature: u32) -> Result<(), String> {
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read primitive walls"))?;
        let mut roles: Vec<(usize, &str)> = Vec::new();
        for (index, face) in record.faces.iter().enumerate() {
            let made = self.topology_faces[index]
                .as_ref()
                .is_some_and(|key| key.feature == feature)
                || self.face_axes[index]
                    .as_ref()
                    .is_some_and(|axis| axis.key.feature == feature);
            if !made
                || self.faces[index].is_some()
                || self.edge_faces[index].is_some()
                || self.face_sources[index].is_some()
            {
                continue;
            }
            let role = match face.surface {
                Surface::Cylinder { .. } | Surface::Cone { .. } => "side",
                Surface::Sphere { .. } | Surface::Torus { .. } => "surface",
                _ => continue,
            };
            roles.push((index, role));
        }
        for &(index, role) in &roles {
            if roles.iter().filter(|(_, other)| *other == role).count() == 1 {
                self.face_sources[index] = Some(FaceKey {
                    feature,
                    role: role.into(),
                    place: Default::default(),
                });
            }
        }
        Ok(())
    }

    /// Names the faces a fillet or chamfer made in place of `edges` of `previous` (its body
    /// as `before` records it) by the two faces each edge ran between:
    /// `edge:<feature>:<role>|<feature>:<role>`. The rounded face of an edge then keeps its
    /// name while other edges are rounded or not, as long as both its faces keep theirs. A face
    /// made where several edges meet, as a corner patch, stays as it was.
    pub(super) fn name_blend_faces(
        &mut self,
        previous: &ModelBody,
        before: &Brep,
        history: &History,
        edges: &[usize],
        feature: u32,
    ) -> Result<(), String> {
        let (names, named) = previous.face_names();
        let stable = |index: usize| named[index].then(|| names[index].as_ref()).flatten();
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read blend faces"))?;
        let source = |index: usize| match history.faces.get(index)?.origins.as_slice() {
            [FaceOrigin::Face(source)] => Some(*source),
            _ => None,
        };
        let mut roles: Vec<(usize, String)> = Vec::new();
        for (index, face) in record.faces.iter().enumerate() {
            let made = history
                .faces
                .get(index)
                .is_some_and(|entry| entry.origins.is_empty());
            if !made || self.faces[index].is_some() {
                continue;
            }
            let mut neighbours = Vec::new();
            for ring in &face.loops {
                let Loop::Edges { edges: links } = ring else {
                    continue;
                };
                for link in links {
                    for usage in &record.edges[link.edge as usize].uses {
                        let other = usage.face as usize;
                        if other != index {
                            neighbours.extend(source(other));
                        }
                    }
                }
            }
            let mut replaced = edges.iter().filter_map(|&edge| {
                let [a, b] = before.edges.get(edge)?.uses.as_slice() else {
                    return None;
                };
                let (a, b) = (a.face as usize, b.face as usize);
                (a != b && neighbours.contains(&a) && neighbours.contains(&b)).then_some((a, b))
            });
            let (Some((a, b)), None) = (replaced.next(), replaced.next()) else {
                continue;
            };
            let (Some(a), Some(b)) = (stable(a), stable(b)) else {
                continue;
            };
            let (a, b) = if (a.feature, &a.role) <= (b.feature, &b.role) {
                (a, b)
            } else {
                (b, a)
            };
            let role = format!("edge:{}:{}|{}:{}", a.feature, a.role, b.feature, b.role);
            roles.push((index, role));
        }
        let mut count = HashMap::new();
        for (_, role) in &roles {
            *count.entry(role.clone()).or_insert(0) += 1;
        }
        for (index, role) in roles {
            // A name two faces would share names neither.
            if count[&role] == 1 {
                self.face_sources[index] = Some(FaceKey {
                    feature,
                    role,
                    place: Default::default(),
                });
            }
        }
        Ok(())
    }

    /// The faces `feature` made that neither its planes nor a source name yet.
    pub(super) fn unnamed_faces(&self, feature: u32, record: &Brep) -> Vec<usize> {
        (0..record.faces.len())
            .filter(|&index| {
                let made = self.topology_faces[index]
                    .as_ref()
                    .is_some_and(|key| key.feature == feature)
                    || self.face_axes[index]
                        .as_ref()
                        .is_some_and(|axis| axis.key.feature == feature);
                made && self.faces[index].is_none()
                    && self.edge_faces[index].is_none()
                    && self.face_sources[index].is_none()
            })
            .collect()
    }

    /// Names `walls`, each a face, the sketch curve it stands on and how far along that curve
    /// it stands, by the curves' `ids`: `side:<id>`, or `side:<id>:<k>` in order along the
    /// curve when several stand on it.
    pub(super) fn name_walls(
        &mut self,
        feature: u32,
        mut walls: Vec<(usize, usize, f64)>,
        ids: &[&str],
    ) {
        walls.sort_by(|a, b| a.2.total_cmp(&b.2));
        // A name another face already has, as a piece of a line's wall its plane named, is
        // left to that face.
        let taken = self.face_keys();
        for &(index, curve, _) in &walls {
            let raised: Vec<usize> = walls
                .iter()
                .filter(|(_, other, _)| *other == curve)
                .map(|(index, _, _)| *index)
                .collect();
            let id = ids[curve];
            let role = match raised.as_slice() {
                [_] => format!("side:{id}"),
                _ => format!(
                    "side:{id}:{}",
                    raised.iter().position(|&i| i == index).unwrap()
                ),
            };
            let key = FaceKey {
                feature,
                role,
                place: Default::default(),
            };
            if !taken.contains(&Some(key.clone())) {
                self.face_sources[index] = Some(key);
            }
        }
    }

    /// The edge `key` names.
    pub(crate) fn edge_index(&self, record: &Brep, key: &EdgeKey) -> Option<usize> {
        edge_key_index(&self.edge_keys(record), key)
    }

    /// Names the faces a gear feature added by tooth, so references to them outlast changes
    /// to its parameters (see [`crate::gear::faces`]).
    pub(super) fn name_gear_faces(
        &mut self,
        feature: u32,
        gear: &primitive::PlacedGear,
    ) -> Result<(), String> {
        use crate::gear::faces::{FaceKind, face_role};
        let (record, _) = self.solid.body.to_record().map_err(at("Read gear faces"))?;
        let frame = gear.frame;
        let axis = cross(frame.x, frame.y);
        let local = |p: Vec3| {
            let d = p - frame.origin;
            [dot(d, frame.x), dot(d, frame.y), dot(d, axis)]
        };
        let tolerance = record.tolerance.max(1e-5);
        let mut roles = Vec::new();
        for (index, face) in record.faces.iter().enumerate() {
            // Only the faces this feature made, and not those already named.
            let new = self.topology_faces[index]
                .as_ref()
                .is_some_and(|key| key.feature == feature && key.role.starts_with("face:"));
            if !new || self.faces[index].is_some() || self.edge_faces[index].is_some() {
                continue;
            }
            let kind = match &face.surface {
                Surface::Plane { .. } | Surface::PlaneThrough { .. } => FaceKind::Plane,
                Surface::Cylinder { frame: f, radius } => {
                    let normal = cross(f.x_axis.into(), f.y_axis.into());
                    let centre = Vec3::from(f.origin) - frame.origin;
                    if magnitude(cross(axis, normal)) < 1e-6
                        && magnitude(cross(axis, centre)) <= tolerance
                    {
                        FaceKind::Cylinder { radius: *radius }
                    } else {
                        FaceKind::Other
                    }
                }
                Surface::Cone { .. } => FaceKind::Cone,
                _ => FaceKind::Other,
            };
            let mut vertices: Vec<u32> = face
                .loops
                .iter()
                .flat_map(|ring| match ring {
                    Loop::Edges { edges } => edges
                        .iter()
                        .flat_map(|link| record.edges[link.edge as usize].vertices)
                        .collect::<Vec<_>>(),
                    Loop::Vertex { vertex } => vec![*vertex],
                })
                .collect();
            vertices.sort_unstable();
            vertices.dedup();
            let points: Vec<_> = vertices
                .iter()
                .map(|&v| local(Vec3::from(record.vertices[v as usize].point)))
                .collect();
            if let Some(role) = face_role(&gear.spec, gear.hole, kind, &points) {
                roles.push((index, role));
            }
        }
        let mut counts = HashMap::new();
        for (_, role) in &roles {
            *counts.entry(role.clone()).or_insert(0) += 1;
        }
        for (index, role) in roles {
            // A name two faces would share names neither.
            if counts[&role] == 1 {
                self.edge_faces[index] = Some(FaceKey {
                    feature,
                    role,
                    place: Default::default(),
                });
            }
        }
        Ok(())
    }

    pub(super) fn name_generated_faces(&mut self, feature: u32, split: bool) -> Result<(), String> {
        let body = &self.solid.body;
        let (record, order) = body.to_record().map_err(at("Read generated faces"))?;
        for (index, (face, axis)) in self.faces.iter_mut().zip(&mut self.face_axes).enumerate() {
            if face.is_some() {
                continue;
            }
            let Some(axis) = axis.as_mut().filter(|axis| axis.key.feature == feature) else {
                continue;
            };
            if split {
                axis.key.role = format!("{}:{}", axis.key.role, self.id);
            }
            if let Some(plane) = axis.planar_face() {
                *face = oriented_face(body, &order, index, plane.key, plane.frame)?;
                if let Some(named) = face {
                    axis.direction = cross(named.frame.x, named.frame.y);
                }
            }
        }
        if split {
            populate_axis_boundaries(&record, &mut self.face_axes);
        }
        Ok(())
    }
}

/// Points along the edges round `face`; none if one of them cannot be read.
pub(super) fn edge_samples(record: &Brep, face: &Face) -> Vec<Vec3> {
    let mut samples = Vec::new();
    for ring in &face.loops {
        let Loop::Edges { edges } = ring else {
            continue;
        };
        for link in edges {
            let points = curve_samples(&record.edges[link.edge as usize]);
            if points.is_empty() {
                return Vec::new();
            }
            samples.extend(points);
        }
    }
    samples
}

/// The point half way along `edge`, if it can be read.
pub(super) fn edge_middle(edge: &Edge) -> Option<Vec3> {
    curve_samples(edge).get(4).copied()
}

/// Points along `edge` from its start to its end; none if it cannot be read.
pub(super) fn curve_samples(edge: &Edge) -> Vec<Vec3> {
    let Some(curve) = solidcore_convert::curve(edge.nurbs.as_deref().unwrap_or(&edge.curve))
        .ok()
        .and_then(|curve| CurveEval::new(&curve).ok())
    else {
        return Vec::new();
    };
    let [a, b] = edge.interval;
    (0..=8)
        .filter_map(|step| curve.point(a + (b - a) * f64::from(step) / 8.0))
        .map(record_vec3)
        .collect()
}

pub(super) fn oriented_face(
    body: &Body,
    order: &solidcore_ops::Order,
    index: usize,
    key: FaceKey,
    frame: Plane,
) -> Result<Option<NamedFace>, String> {
    let normal = body
        .face_plane_normal(order, index)
        .map_err(at("Orient sketch plane"))?;
    Ok(normal.map(|normal| NamedFace {
        key,
        frame: orient(frame, normal.value.into()),
    }))
}

/// `old` on the face `index` made from it: its frame moved onto the face's plane when the face
/// moved or tilted, as a pull does.
pub(super) fn carried_face(
    body: &Body,
    order: &solidcore_ops::Order,
    index: usize,
    surface: &Surface,
    old: &NamedFace,
) -> Result<Option<NamedFace>, String> {
    let Some((plane_origin, plane_normal)) = surface_plane(surface) else {
        return Ok(Some(old.clone()));
    };
    let offset = dot(plane_origin - old.frame.origin, plane_normal);
    let tilted =
        dot(old.frame.x, plane_normal).abs() > 1e-9 || dot(old.frame.y, plane_normal).abs() > 1e-9;
    if !tilted && offset.abs() <= 1e-9 {
        return Ok(Some(old.clone()));
    }
    let mut frame = old.frame;
    frame.origin = frame.origin + plane_normal * offset;
    if tilted {
        let x = old.frame.x - plane_normal * dot(old.frame.x, plane_normal);
        frame.x = unit(x)
            .filter(|_| magnitude(x) > 1e-9)
            .unwrap_or_else(|| cross(old.frame.y, plane_normal));
        let normal = if dot(cross(old.frame.x, old.frame.y), plane_normal) < 0.0 {
            plane_normal * -1.0
        } else {
            plane_normal
        };
        frame.y = cross(normal, frame.x);
    }
    oriented_face(body, order, index, old.key.clone(), frame)
}

/// Names the pieces of each named face an operation cut apart, as a slot across a top face
/// cuts it in two, which would otherwise share the name and so lose it. The largest piece
/// keeps the name, so references to the face, as a sketch on it, still find it; the others
/// take `<role>:piece:<k>`, larger first. A flat piece keeps the face's frame too, so a sketch
/// on it stays in place, and the edges around each piece are named by it.
fn name_pieces(
    body: &Body,
    order: &solidcore_ops::Order,
    record: &Brep,
    previous: Option<(&ModelBody, &History)>,
    faces: &mut [Option<NamedFace>],
    piece_faces: &mut [Option<NamedFace>],
    face_sources: &mut [Option<FaceKey>],
) -> Result<(), String> {
    let Some((previous, history)) = previous else {
        return Ok(());
    };
    let mut pieces: HashMap<usize, Vec<usize>> = HashMap::new();
    for (index, entry) in history.faces.iter().enumerate().take(record.faces.len()) {
        if let [FaceOrigin::Face(source)] = entry.origins.as_slice() {
            pieces.entry(*source).or_default().push(index);
        }
    }
    pieces.retain(|_, pieces| pieces.len() > 1);
    if pieces.is_empty() {
        return Ok(());
    }
    let names = previous.face_keys();
    let mut sources: Vec<_> = pieces.into_iter().collect();
    sources.sort_unstable();
    for (source, mut indices) in sources {
        let planar = previous.faces[source]
            .clone()
            .or_else(|| previous.piece_faces[source].clone());
        let key = planar.as_ref().map(|face| face.key.clone()).or_else(|| {
            previous.face_sources[source]
                .clone()
                .or_else(|| previous.edge_faces[source].clone())
        });
        // Only a name that named the face, not one it gave up to another.
        let Some(key) = key.filter(|key| names[source].as_ref() == Some(key)) else {
            continue;
        };
        let frame = planar.map(|face| face.frame).or_else(|| {
            previous.face_axes[source]
                .as_ref()?
                .planar_face()
                .map(|face| face.frame)
        });
        // A piece that cannot be measured leaves the face's pieces unnamed, as before.
        let Ok(mut areas) = indices
            .iter()
            .map(|&index| Ok((index, body.face_area(order, index, 1e-6)?)))
            .collect::<Result<Vec<_>, solidcore_ops::Error>>()
        else {
            continue;
        };
        areas.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
        indices = areas.into_iter().map(|(index, _)| index).collect();
        for (rank, &index) in indices.iter().enumerate() {
            let key = if rank == 0 {
                key.clone()
            } else {
                FaceKey {
                    feature: key.feature,
                    role: format!("{}:piece:{rank}", key.role),
                    place: Default::default(),
                }
            };
            if faces[index]
                .as_ref()
                .is_some_and(|face| face.key == key || rank > 0)
            {
                faces[index] = None;
            }
            let surface = &record.faces[index].surface;
            match frame.filter(|_| surface_plane(surface).is_some()) {
                Some(frame) => {
                    piece_faces[index] =
                        carried_face(body, order, index, surface, &NamedFace { key, frame })?;
                }
                None => face_sources[index] = Some(key),
            }
        }
    }
    Ok(())
}

/// Whether every face can be reached from every other across shared edges.
fn is_connected(record: &Brep) -> bool {
    let mut neighbours = vec![Vec::new(); record.faces.len()];
    for edge in &record.edges {
        for pair in edge.uses.windows(2) {
            neighbours[pair[0].face as usize].push(pair[1].face as usize);
            neighbours[pair[1].face as usize].push(pair[0].face as usize);
        }
    }
    let mut reached = vec![false; record.faces.len()];
    let mut pending = vec![0];
    while let Some(face) = pending.pop() {
        if !std::mem::replace(&mut reached[face], true) {
            pending.extend(&neighbours[face]);
        }
    }
    reached.into_iter().all(|reached| reached)
}

/// The names the open edges of `record` had in `previous`. An edge that is no longer open has
/// none. Where one is cut into pieces on one face, the first along it keeps the name and the
/// others take `<name>:piece:<k>`, so that no two of them share one.
pub(super) fn carried_borders(
    record: &Brep,
    previous: &ModelBody,
    history: &History,
) -> Result<Vec<Option<String>>, String> {
    let mut names = vec![None; record.edges.len()];
    let mut pieces: HashMap<(usize, u32), Vec<usize>> = HashMap::new();
    for (index, origin) in history.edges.iter().enumerate() {
        if let ([source], true) = (origin.as_slice(), is_open(&record.edges[index])) {
            let face = record.edges[index].uses[0].face;
            pieces.entry((*source, face)).or_default().push(index);
        }
    }
    let whole = if pieces.values().any(|pieces| pieces.len() > 1) {
        let read = previous.solid.body.to_record();
        Some(read.map_err(at("Read surface borders"))?.1)
    } else {
        None
    };
    for ((source, _), mut pieces) in pieces {
        let Some(name) = &previous.border_names[source] else {
            continue;
        };
        if let Some(whole) = whole.as_ref().filter(|_| pieces.len() > 1) {
            let mut along = Vec::with_capacity(pieces.len());
            for &index in &pieces {
                let Some(middle) = edge_middle(&record.edges[index]) else {
                    continue;
                };
                let nearest = previous
                    .solid
                    .body
                    .edge_closest_point(whole, source, [middle.x, middle.y, middle.z])
                    .map_err(at("Order surface borders"))?;
                along.push((
                    nearest.map_or(f64::INFINITY, |point| point.parameter),
                    index,
                ));
            }
            along.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
            pieces = along.into_iter().map(|(_, index)| index).collect();
        }
        for (rank, &index) in pieces.iter().enumerate() {
            names[index] = Some(piece_name(name, rank));
        }
    }
    Ok(names)
}

/// The name of the piece `rank` of what had `name`: the first keeps it.
pub(super) fn piece_name(name: &str, rank: usize) -> String {
    if rank == 0 {
        name.to_owned()
    } else {
        format!("{name}:piece:{rank}")
    }
}

/// Names each open edge without a name that a point of `borders` lies on. A point on several
/// open edges, as at a corner, names none of them, nor do two names for one edge.
fn name_borders(
    body: &Body,
    order: &solidcore_ops::Order,
    record: &Brep,
    borders: &[(String, Vec3)],
    names: &mut [Option<String>],
) -> Result<(), String> {
    let open: Vec<_> = open_edges(record)
        .into_iter()
        .filter(|&index| names[index].is_none())
        .collect();
    let mut given: HashMap<usize, Vec<&String>> = HashMap::new();
    for (name, point) in borders {
        let mut through = Vec::new();
        for &index in &open {
            let nearest = body
                .edge_closest_point(order, index, [point.x, point.y, point.z])
                .map_err(at("Name surface borders"))?;
            let tolerance = record.edges[index].tolerance.max(1e-5);
            if nearest.is_some_and(|nearest| nearest.distance <= tolerance) {
                through.push(index);
            }
        }
        if let [index] = through.as_slice() {
            given.entry(*index).or_default().push(name);
        }
    }
    for (index, found) in given {
        if found.iter().all(|name| *name == found[0]) {
            names[index] = Some(found[0].clone());
        }
    }
    Ok(())
}

/// A solid an operation made, under the names its faces and edges keep. An operation that may
/// leave a surface calls [`finish_surface`] for it instead, so no other lets one through.
pub(super) fn finish_body(
    id: BodyId,
    body: Body,
    previous: Option<(&ModelBody, &History)>,
    feature: u32,
    candidates: &[(String, Plane)],
) -> Result<ModelBody, String> {
    if body.solid_count().map_err(at("Count solids"))? != 1 {
        return Err("Each operation must leave its target as one connected solid.".into());
    }
    finish_named(id, body, previous, feature, candidates, &[])
}

/// A surface an operation made. `borders` names its open edges, each by a point on it away from
/// its ends; the edges `previous` named keep those names.
pub(super) fn finish_surface(
    id: BodyId,
    body: Body,
    previous: Option<(&ModelBody, &History)>,
    feature: u32,
    candidates: &[(String, Plane)],
    borders: &[(String, Vec3)],
) -> Result<ModelBody, String> {
    let (record, _) = body.to_record().map_err(at("Read surface"))?;
    if BodyKind::of(&record) != BodyKind::Surface
        || record.faces.is_empty()
        || !is_connected(&record)
    {
        return Err("The operation must leave one connected surface.".into());
    }
    finish_named(id, body, previous, feature, candidates, borders)
}

fn finish_named(
    id: BodyId,
    body: Body,
    previous: Option<(&ModelBody, &History)>,
    feature: u32,
    candidates: &[(String, Plane)],
    borders: &[(String, Vec3)],
) -> Result<ModelBody, String> {
    let (record, order) = body.to_record().map_err(at("Read operation faces"))?;
    let mut faces = Vec::with_capacity(record.faces.len());
    for (index, face) in record.faces.iter().enumerate() {
        let inherited = previous.and_then(|(previous, history)| {
            history
                .faces
                .get(index)
                .map(|face| (previous, face.origins.as_slice()))
        });
        let named = match inherited {
            Some((previous, [FaceOrigin::Face(src)])) => match &previous.faces[*src] {
                Some(old) => carried_face(&body, &order, index, &face.surface, old)?,
                None => None,
            },
            Some((_, [_, ..])) => None,
            _ => {
                if let Some((role, frame)) = matching_plane(&record, &face.surface, candidates) {
                    oriented_face(
                        &body,
                        &order,
                        index,
                        FaceKey {
                            feature,
                            role,
                            place: Default::default(),
                        },
                        frame,
                    )?
                } else {
                    None
                }
            }
        };
        faces.push(named);
    }
    let source = |index: usize| {
        let (previous, history) = previous?;
        let [FaceOrigin::Face(source)] = history.faces.get(index)?.origins.as_slice() else {
            return None;
        };
        Some((previous, *source))
    };
    let mut piece_faces = Vec::with_capacity(record.faces.len());
    for (index, face) in record.faces.iter().enumerate() {
        piece_faces.push(match source(index) {
            Some((previous, i)) => match &previous.piece_faces[i] {
                Some(old) => carried_face(&body, &order, index, &face.surface, old)?,
                None => None,
            },
            None => None,
        });
    }
    let edge_faces = (0..record.faces.len())
        .map(|index| source(index).and_then(|(previous, i)| previous.edge_faces[i].clone()))
        .collect();
    let mut face_sources: Vec<_> = (0..record.faces.len())
        .map(|index| source(index).and_then(|(previous, i)| previous.face_sources[i].clone()))
        .collect();
    name_pieces(
        &body,
        &order,
        &record,
        previous,
        &mut faces,
        &mut piece_faces,
        &mut face_sources,
    )?;
    clear_ambiguous_faces(&mut faces);
    let mut face_axes = Vec::with_capacity(record.faces.len());
    for (index, face) in record.faces.iter().enumerate() {
        let inherited = previous.and_then(|(old, history)| {
            match history.faces.get(index)?.origins.as_slice() {
                [FaceOrigin::Face(i)] => old.face_axes[*i].as_ref(),
                _ => None,
            }
        });
        let axis = if let Some(named) = &faces[index] {
            Some(FaceAxis::from(named))
        } else if let Some(old) = inherited {
            let mut next = old.clone();
            if next.planar {
                if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                    let offset = dot(plane_origin - next.origin, plane_normal);
                    if offset.abs() > 1e-9 || magnitude(cross(next.direction, plane_normal)) > 1e-9
                    {
                        next.origin = next.origin + plane_normal * offset;
                        if let Ok(Some(normal)) = body.face_plane_normal(&order, index) {
                            next.direction = normal.value.into();
                        }
                    }
                }
            }
            Some(next)
        } else if feature != 0 {
            oriented_surface_axis(&body, &order, &record, index, face, feature, "")
        } else {
            None
        };
        face_axes.push(axis);
    }
    clear_ambiguous_axes(&mut face_axes);
    populate_axis_boundaries(&record, &mut face_axes);
    let signature = topology_signature(&record);
    let topology_faces = reference_topology_faces(&record, &signature, feature, previous);
    let topology_edges = reference_topology_edges(&record, &signature, feature, previous);
    let mut border_names = match previous {
        Some((previous, history)) => carried_borders(&record, previous, history)?,
        None => vec![None; record.edges.len()],
    };
    name_borders(&body, &order, &record, borders, &mut border_names)?;
    Ok(ModelBody {
        step_paint: None,
        id,
        kind: BodyKind::of(&record),
        solid: Solid { body },
        faces,
        face_axes,
        edge_faces,
        face_sources,
        piece_faces,
        topology_faces,
        topology_edges,
        border_names,
    })
}

/// Describe the B-rep connectivity, independent of tessellation and dimensions. A change in
/// this topology invalidates positional references; operations with kernel history carry
/// existing unique references across changes to the body.
pub(super) fn topology_signature(record: &Brep) -> String {
    // Fixed-width values and explicit curve tags keep file references portable.
    let mut hash = 0xcbf29ce484222325u64;
    let mut write = |value: u32| {
        for byte in value.to_le_bytes() {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
    };
    write(record.faces.len() as u32);
    write(record.edges.len() as u32);
    write(record.vertices.len() as u32);
    for face in &record.faces {
        write(face.loops.len() as u32);
    }
    for edge in &record.edges {
        write(match edge.curve {
            Curve::Line { .. } => 0,
            Curve::Circle { .. } => 1,
            Curve::Ellipse { .. } => 2,
            Curve::Polyline { .. } => 3,
            Curve::Spline { .. } => 4,
            Curve::RationalSpline { .. } => 5,
            Curve::SurfaceIntersection { .. } => 6,
        });
        edge.vertices.iter().copied().for_each(&mut write);
        write(edge.uses.len() as u32);
        for use_ in &edge.uses {
            write(use_.face);
            write(use_.r#loop);
            write(use_.position);
        }
    }
    format!("{hash:016x}")
}

pub(super) fn reference_topology_faces(
    record: &Brep,
    signature: &str,
    feature: u32,
    previous: Option<(&ModelBody, &History)>,
) -> Vec<Option<FaceKey>> {
    let mut counts = HashMap::new();
    if let Some((_, history)) = previous {
        for entry in &history.faces {
            if let [FaceOrigin::Face(i)] = entry.origins.as_slice() {
                *counts.entry(*i).or_insert(0) += 1;
            }
        }
    }
    (0..record.faces.len())
        .map(|index| {
            if let Some((body, history)) = previous {
                if let Some([FaceOrigin::Face(source)]) = history
                    .faces
                    .get(index)
                    .map(|entry| entry.origins.as_slice())
                {
                    if counts[source] == 1 {
                        if let Some(key) = body.topology_faces.get(*source).and_then(Clone::clone) {
                            return Some(key);
                        }
                    }
                }
            }
            Some(FaceKey {
                feature,
                role: format!("face:{signature}:{index}"),
                place: Default::default(),
            })
        })
        .collect()
}

pub(super) fn reference_topology_edges(
    record: &Brep,
    signature: &str,
    feature: u32,
    previous: Option<(&ModelBody, &History)>,
) -> Vec<Option<EdgeKey>> {
    let mut counts = HashMap::new();
    if let Some((_, history)) = previous {
        for origin in &history.edges {
            if let [i] = origin.as_slice() {
                *counts.entry(*i).or_insert(0) += 1;
            }
        }
    }
    record
        .edges
        .iter()
        .enumerate()
        .map(|(index, edge)| {
            match edge.uses.as_slice() {
                [_] => {}
                [a, b] if a.face != b.face => {}
                _ => return None,
            }
            if let Some((body, history)) = previous {
                if let Some([source]) = history.edges.get(index).map(Vec::as_slice) {
                    if counts[source] == 1 {
                        if let Some(key) = &body.topology_edges[*source] {
                            return Some(key.clone());
                        }
                    }
                }
            }
            Some(EdgeKey::Topology {
                feature,
                signature: signature.to_string(),
                index,
                middle: Beside::default(),
            })
        })
        .collect()
}

pub(super) fn clear_ambiguous_faces(faces: &mut [Option<NamedFace>]) {
    let mut counts = HashMap::new();
    for face in faces.iter().flatten() {
        *counts.entry(face.key.clone()).or_insert(0) += 1;
    }
    for face in faces {
        if face.as_ref().is_some_and(|named| counts[&named.key] != 1) {
            *face = None;
        }
    }
}

pub(crate) fn surface_plane(surface: &Surface) -> Option<(Vec3, Vec3)> {
    let (origin, u, v) = match *surface {
        Surface::Plane {
            origin,
            u_axis,
            v_axis,
        } => (origin.into(), u_axis.into(), v_axis.into()),
        Surface::PlaneThrough {
            origin,
            u_point,
            v_point,
        } => (
            origin.into(),
            Vec3::from(u_point) - Vec3::from(origin),
            Vec3::from(v_point) - Vec3::from(origin),
        ),
        _ => return None,
    };
    Some((origin, unit(cross(u, v))?))
}

pub(super) fn face_candidates(plane: Plane, end: f64, sides: &[Side]) -> Vec<(String, Plane)> {
    let normal = cross(plane.x, plane.y);
    let mut candidates = vec![
        ("start".into(), plane),
        (
            "end".into(),
            Plane {
                origin: plane.origin + normal * end,
                ..plane
            },
        ),
    ];
    for side in sides {
        let direction = plane.x * (side.b.x - side.a.x) + plane.y * (side.b.y - side.a.y);
        if let Some(x) = unit(direction) {
            let origin = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
            candidates.push((
                format!("side:{}", side.id),
                Plane {
                    origin,
                    x,
                    y: normal,
                },
            ));
        }
    }
    candidates
}

pub(super) fn matching_plane(
    record: &Brep,
    surface: &Surface,
    candidates: &[(String, Plane)],
) -> Option<(String, Plane)> {
    let mut matching = candidates
        .iter()
        .filter(|(_, plane)| lies_on_plane(record, surface, plane));
    let candidate = matching.next()?;
    if matching.next().is_some() {
        None
    } else {
        Some(candidate.clone())
    }
}

pub(super) fn lies_on_plane(record: &Brep, surface: &Surface, candidate: &Plane) -> bool {
    let Some((origin, normal)) = surface_plane(surface) else {
        return false;
    };
    let tol = record.tolerance.max(1e-5);
    let candidate_normal = cross(candidate.x, candidate.y);
    dot(normal, candidate_normal).abs() > 1.0 - 1e-8
        && dot(normal, candidate.origin - origin).abs() <= tol
}
