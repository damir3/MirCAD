//! Axes of round faces, as references for later steps.

use std::collections::HashMap;

use serde::Serialize;
use solidcore_ops::Body;
use solidcore_record::brep::{Brep, Curve, Face, Loop, Surface};
use solidcore_record::{Plane, Vec3};

use super::NamedFace;
use super::math::{cross, dot, unit};
use super::naming::surface_plane;
use super::projection::straight_edge_points;
use super::steps::FaceKey;

#[derive(Clone, Serialize)]
pub struct FaceAxis {
    pub key: FaceKey,
    pub(super) origin: Vec3,
    pub(super) direction: Vec3,
    pub(super) planar: bool,
    pub(super) boundary: Vec<AxisBoundary>,
}

#[derive(Clone, Serialize)]
pub(super) struct AxisBoundary {
    pub(super) key: String,
    pub(super) a: Vec3,
    pub(super) b: Vec3,
}

impl FaceAxis {
    pub(super) fn planar_face(&self) -> Option<NamedFace> {
        if !self.planar {
            return None;
        }
        let normal = self.direction;
        let reference = if dot(normal, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let x = unit(reference - normal * dot(reference, normal))?;
        Some(NamedFace {
            key: self.key.clone(),
            frame: Plane {
                origin: self.origin,
                x,
                y: cross(normal, x),
            },
        })
    }
}

impl From<&NamedFace> for FaceAxis {
    fn from(named: &NamedFace) -> Self {
        Self {
            key: named.key.clone(),
            origin: named.frame.origin,
            direction: cross(named.frame.x, named.frame.y),
            planar: true,
            boundary: Vec::new(),
        }
    }
}

pub(super) fn clear_ambiguous_axes(face_axes: &mut [Option<FaceAxis>]) {
    let mut counts = HashMap::new();
    for axis in face_axes.iter().flatten() {
        *counts.entry(axis.key.clone()).or_insert(0) += 1;
    }
    for axis in face_axes {
        if axis.as_ref().is_some_and(|axis| counts[&axis.key] != 1) {
            *axis = None;
        }
    }
}

pub(super) fn populate_axis_boundaries(record: &Brep, axes: &mut [Option<FaceAxis>]) {
    let keys: Vec<_> = axes
        .iter()
        .map(|axis| axis.as_ref().map(|axis| axis.key.clone()))
        .collect();
    for (index, axis) in axes.iter_mut().enumerate() {
        let Some(axis) = axis.as_mut().filter(|axis| axis.planar) else {
            continue;
        };
        axis.boundary.clear();
        for (loop_index, ring) in record.faces[index].loops.iter().enumerate() {
            let Loop::Edges { edges } = ring else {
                continue;
            };
            for (position, link) in edges.iter().enumerate() {
                let edge = &record.edges[link.edge as usize];
                let Some([a, b]) = straight_edge_points(record, edge) else {
                    continue;
                };
                let neighbour = edge
                    .uses
                    .iter()
                    .filter(|entry| entry.face as usize != index)
                    .find_map(|entry| keys[entry.face as usize].as_ref());
                let key = neighbour.map_or_else(
                    || format!("edge:{loop_index}:{position}"),
                    |key| format!("face:{}:{}", key.feature, key.role),
                );
                axis.boundary.push(AxisBoundary { key, a, b });
            }
        }
        let mut counts = HashMap::new();
        for edge in &mut axis.boundary {
            let count = counts.entry(edge.key.clone()).or_insert(0);
            *count += 1;
            if *count > 1 {
                edge.key = format!("{}:{}", edge.key, count);
            }
        }
    }
}

pub(super) fn oriented_surface_axis(
    body: &Body,
    order: &solidcore_ops::Order,
    record: &Brep,
    index: usize,
    face: &Face,
    feature: u32,
    role_prefix: &str,
) -> Option<FaceAxis> {
    let (role, origin, mut direction) = surface_axis(record, face)?;
    let planar = role == "plane";
    if planar {
        if let Ok(Some(normal)) = body.face_plane_normal(order, index) {
            direction = normal.value.into();
        }
    }
    Some(FaceAxis {
        key: FaceKey {
            feature,
            role: if role_prefix.is_empty() {
                format!("axis:{role}:{index}")
            } else {
                format!("{role_prefix}:axis:{role}:{index}")
            },
        },
        origin,
        direction,
        planar,
        boundary: Vec::new(),
    })
}

pub(super) fn surface_axis(record: &Brep, face: &Face) -> Option<(&'static str, Vec3, Vec3)> {
    if let Some((origin, normal)) = surface_plane(&face.surface) {
        return Some(("plane", origin, normal));
    }
    let (role, frame) = match &face.surface {
        Surface::PlacedRevolution {
            origin,
            axis,
            matrix,
            ..
        } => {
            let map = |v: &[f64; 3]| {
                Vec3::new(
                    matrix[0][0] * v[0] + matrix[1][0] * v[1] + matrix[2][0] * v[2],
                    matrix[0][1] * v[0] + matrix[1][1] * v[1] + matrix[2][1] * v[2],
                    matrix[0][2] * v[0] + matrix[1][2] * v[1] + matrix[2][2] * v[2],
                )
            };
            let translation = Vec3::new(matrix[3][0], matrix[3][1], matrix[3][2]);
            return Some(("revolution", map(origin) + translation, unit(map(axis))?));
        }
        Surface::Cylinder { frame, .. } => ("cylinder", frame),
        Surface::Cone { frame, .. } => ("cone", frame),
        Surface::Torus { frame, .. } => ("torus", frame),
        Surface::Spline { .. } | Surface::RationalSpline { .. } => {
            // Solidcore can publish an analytic sweep as a spline with exact circular trims.
            let mut circles = face
                .loops
                .iter()
                .flat_map(|boundary| match boundary {
                    Loop::Edges { edges } => edges.as_slice(),
                    _ => &[],
                })
                .filter_map(|edge| match &record.edges[edge.edge as usize].curve {
                    Curve::Circle { frame, .. } => Some((
                        Vec3::from(frame.origin),
                        unit(cross(frame.x_axis.into(), frame.y_axis.into()))?,
                    )),
                    _ => None,
                });
            let (origin, direction) = circles.next()?;
            let tolerance = record.tolerance.max(1e-7);
            for (center, normal) in circles {
                if dot(direction, normal).abs() < 1.0 - 1e-9
                    || dot(
                        cross(direction, center - origin),
                        cross(direction, center - origin),
                    ) > tolerance * tolerance
                {
                    return None;
                }
            }
            return Some(("cylinder", origin, direction));
        }
        _ => return None,
    };
    Some((
        role,
        frame.origin.into(),
        unit(cross(frame.x_axis.into(), frame.y_axis.into()))?,
    ))
}
