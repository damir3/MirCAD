//! Names of faces and edges that stay the same when the timeline is replayed.

use std::collections::HashMap;

use solidcore_ops::Body;
use solidcore_ops::history::{FaceOrigin, History};
use solidcore_record::brep::{Brep, Curve, Loop, Surface};
use solidcore_record::{Plane, Vec3};

use crate::model::{Solid, at};
use crate::primitive;

use super::axes::{
    FaceAxis, clear_ambiguous_axes, oriented_surface_axis, populate_axis_boundaries,
};
use super::math::{cross, dot, magnitude, orient, unit};
use super::profile::Side;
use super::steps::{EdgeKey, FaceKey};
use super::{BodyId, ModelBody, NamedFace};

impl ModelBody {
    pub(crate) fn from_import(id: u32, record: &Brep) -> Result<Self, String> {
        Self::import_as(id.into(), id, record, false)
    }

    /// An imported solid as body `id` of operation `feature`, one of several when `split`.
    pub(super) fn import_as(
        id: BodyId,
        feature: u32,
        record: &Brep,
        split: bool,
    ) -> Result<Self, String> {
        let (body, _) = Body::from_record(record, true).map_err(at("Build imported solid"))?;
        let mut result = finish_body(id, body, None, feature, &[])?;
        result.name_generated_faces(feature, split)?;
        Ok(result)
    }

    pub(crate) fn face_keys(&self) -> Vec<Option<FaceKey>> {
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

    pub(crate) fn edge_keys(&self, record: &Brep) -> Vec<Option<EdgeKey>> {
        let mut keys: Vec<_> = record
            .edges
            .iter()
            .map(|edge| {
                let [a, b] = edge.uses.as_slice() else {
                    return None;
                };
                if a.face == b.face {
                    return None;
                } // Periodic seam.
                let stable_face = |index: u32| {
                    self.edge_faces[index as usize]
                        .as_ref()
                        .or_else(|| self.faces[index as usize].as_ref().map(|face| &face.key))
                };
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
        for (key, fallback) in keys.iter_mut().zip(&self.topology_edges) {
            if key.as_ref().is_none_or(|key| count[key] != 1) {
                *key = fallback.clone();
            }
        }
        keys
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
                self.edge_faces[index] = Some(FaceKey { feature, role });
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
                Some(old) => {
                    if let Some((plane_origin, plane_normal)) = surface_plane(&face.surface) {
                        let offset = dot(plane_origin - old.frame.origin, plane_normal);
                        let tilted = dot(old.frame.x, plane_normal).abs() > 1e-9
                            || dot(old.frame.y, plane_normal).abs() > 1e-9;
                        if tilted || offset.abs() > 1e-9 {
                            let mut frame = old.frame;
                            frame.origin = frame.origin + plane_normal * offset;
                            if tilted {
                                let x = old.frame.x - plane_normal * dot(old.frame.x, plane_normal);
                                frame.x = unit(x)
                                    .filter(|_| magnitude(x) > 1e-9)
                                    .unwrap_or_else(|| cross(old.frame.y, plane_normal));
                                let normal =
                                    if dot(cross(old.frame.x, old.frame.y), plane_normal) < 0.0 {
                                        plane_normal * -1.0
                                    } else {
                                        plane_normal
                                    };
                                frame.y = cross(normal, frame.x);
                            }
                            oriented_face(&body, &order, index, old.key.clone(), frame)?
                        } else {
                            Some(old.clone())
                        }
                    } else {
                        Some(old.clone())
                    }
                }
                None => None,
            },
            Some((_, [_, ..])) => None,
            _ => {
                if let Some((role, frame)) = matching_plane(&record, &face.surface, candidates) {
                    oriented_face(&body, &order, index, FaceKey { feature, role }, frame)?
                } else {
                    None
                }
            }
        };
        faces.push(named);
    }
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
    let edge_faces = (0..record.faces.len())
        .map(|index| {
            let (previous, history) = previous?;
            let [FaceOrigin::Face(source)] = history.faces.get(index)?.origins.as_slice() else {
                return None;
            };
            previous.edge_faces[*source].clone()
        })
        .collect();
    let signature = topology_signature(&record);
    let topology_faces = reference_topology_faces(&record, &signature, feature, previous);
    let topology_edges = reference_topology_edges(&record, &signature, feature, previous);
    Ok(ModelBody {
        id,
        solid: Solid { body },
        faces,
        face_axes,
        edge_faces,
        topology_faces,
        topology_edges,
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
            let [a, b] = edge.uses.as_slice() else {
                return None;
            };
            if a.face == b.face {
                return None;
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
