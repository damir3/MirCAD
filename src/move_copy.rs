use std::collections::HashSet;

use serde::Deserialize;
use solidcore_ops::affine::{self, Matrix};
use solidcore_ops::history::{Change, FaceHistory, FaceOrigin, History, Made, recorded};
use solidcore_ops::offset::transform_face;
use solidcore_ops::{Body, Order};

use crate::model::at;
use crate::timeline::{BodyId, FacePick};

const MAX_TRANSLATION: f64 = 1e6;
const MAX_ANGLE_DEG: f64 = 36_000.0;
const MOTION_EPS: f64 = 1e-9;
/// How far from orthonormal a given rotation may be.
const RIGID_TOLERANCE: f64 = 1e-9;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MoveObject {
    Bodies,
    Faces,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveStep {
    pub id: u32,
    pub object: MoveObject,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    pub pivot: [f64; 3],
    pub translation: [f64; 3],
    #[serde(default)]
    pub rotation: [f64; 3],
    #[serde(default)]
    pub create_copy: bool,
    /// Whether the copies name their faces after the faces they are copies of (see
    /// `ModelBody::name_copied`). Operations of older files do not: they name them by number, and
    /// later operations of those files hold such names.
    #[serde(default)]
    pub source_names: bool,
    /// A rigid motion given whole, as the 16 numbers of a column-major 4×4 matrix (Three.js
    /// `Matrix4.elements`). When set, `pivot`, `translation` and `rotation` are ignored, and a
    /// motion that leaves the bodies in place is allowed: Align finds them already aligned.
    #[serde(default)]
    pub matrix: Option<[f64; 16]>,
}

fn finite3(v: [f64; 3]) -> bool {
    v.into_iter().all(f64::is_finite)
}

pub(crate) fn has_motion(translation: [f64; 3], rotation: [f64; 3]) -> bool {
    translation.into_iter().any(|v| v.abs() >= MOTION_EPS)
        || rotation.into_iter().any(|v| v.abs() >= MOTION_EPS)
}

pub(crate) fn validate_motion(
    pivot: [f64; 3],
    translation: [f64; 3],
    rotation: [f64; 3],
) -> Result<(), String> {
    if !finite3(pivot) {
        return Err("Pivot coordinates must be finite.".into());
    }
    if !finite3(translation) || translation.into_iter().any(|v| v.abs() > MAX_TRANSLATION) {
        return Err("Move distances must be finite and within range.".into());
    }
    if !finite3(rotation) || rotation.into_iter().any(|v| v.abs() > MAX_ANGLE_DEG) {
        return Err("Move angles must be finite and within range.".into());
    }
    Ok(())
}

/// Compose world-axis Euler rotations X, then Y, then Z (in degrees) into a single
/// right-handed `(unit_axis, radians)` turn.
pub(crate) fn compose_rotation(rotation_deg: [f64; 3]) -> Result<([f64; 3], f64), String> {
    let mut axis = [0.0, 0.0, 1.0];
    let mut angle = 0.0_f64;
    let turns = [
        ([1.0, 0.0, 0.0], rotation_deg[0]),
        ([0.0, 1.0, 0.0], rotation_deg[1]),
        ([0.0, 0.0, 1.0], rotation_deg[2]),
    ];
    for (world_axis, deg) in turns {
        if deg.abs() < MOTION_EPS {
            continue;
        }
        let rad = deg.to_radians();
        if angle.abs() < MOTION_EPS {
            axis = world_axis;
            angle = rad;
        } else {
            let Some((next_axis, next_angle)) = affine::compose_turn(axis, angle, world_axis, rad)
            else {
                return Err("Invalid rotation angles.".into());
            };
            if next_angle.abs() < MOTION_EPS {
                axis = [0.0, 0.0, 1.0];
                angle = 0.0;
            } else {
                axis = next_axis;
                angle = next_angle;
            }
        }
    }
    Ok((axis, angle))
}

/// The kernel matrix of a column-major 4×4 matrix: a column of the frontend's is a row of the
/// kernel's, which moves row vectors (see [`apply_point`]). Rejects anything but a rotation and a
/// translation within range.
pub(crate) fn rigid_matrix(elements: &[f64; 16]) -> Result<Matrix, String> {
    const NOT_RIGID: &str = "Align transform is not a rigid motion.";
    if !elements.iter().all(|v| v.is_finite()) {
        return Err(NOT_RIGID.into());
    }
    let mut matrix: Matrix = [[0.0; 4]; 4];
    for (index, row) in matrix.iter_mut().enumerate() {
        row.copy_from_slice(&elements[index * 4..index * 4 + 4]);
    }
    if matrix[3][..3].iter().any(|v| v.abs() > MAX_TRANSLATION) {
        return Err("Move distances must be finite and within range.".into());
    }
    if !affine::is_rigid(&matrix, RIGID_TOLERANCE, RIGID_TOLERANCE)
        || affine::linear_determinant(&matrix) <= 0.0
    {
        return Err(NOT_RIGID.into());
    }
    Ok(matrix)
}

/// Whether a matrix leaves every point where it is.
pub(crate) fn is_identity(matrix: &Matrix) -> bool {
    matrix.iter().enumerate().all(|(i, row)| {
        row.iter()
            .enumerate()
            .all(|(j, v)| (v - if i == j { 1.0 } else { 0.0 }).abs() < MOTION_EPS)
    })
}

/// The motion of a body move step, and whether it moves anything.
pub(crate) fn step_motion(step: &MoveStep) -> Result<(Matrix, bool), String> {
    if let Some(elements) = &step.matrix {
        let matrix = rigid_matrix(elements)?;
        let moving = !is_identity(&matrix);
        return Ok((matrix, moving));
    }
    let moving = has_motion(step.translation, step.rotation);
    if !moving && !step.create_copy {
        return Err("Enter a non-zero move distance or rotation angle.".into());
    }
    Ok((
        transform_matrix(step.pivot, step.translation, step.rotation)?,
        moving,
    ))
}

/// Build the rigid transform matrix (rotate about `pivot` by X -> Y -> Z, then translate).
pub(crate) fn transform_matrix(
    pivot: [f64; 3],
    translation: [f64; 3],
    rotation_deg: [f64; 3],
) -> Result<Matrix, String> {
    validate_motion(pivot, translation, rotation_deg)?;
    let (axis, angle) = compose_rotation(rotation_deg)?;
    let trans = affine::translation(translation).map_err(at("Move translation"))?;
    if angle.abs() < MOTION_EPS {
        return Ok(trans);
    }
    let rot = affine::rotation(pivot, axis, angle).map_err(at("Move rotation"))?;
    affine::then(&rot, &trans).map_err(at("Combine move transform"))
}

pub(crate) fn apply_point(matrix: &Matrix, p: [f64; 3]) -> [f64; 3] {
    [
        p[0] * matrix[0][0] + p[1] * matrix[1][0] + p[2] * matrix[2][0] + matrix[3][0],
        p[0] * matrix[0][1] + p[1] * matrix[1][1] + p[2] * matrix[2][1] + matrix[3][1],
        p[0] * matrix[0][2] + p[1] * matrix[1][2] + p[2] * matrix[2][2] + matrix[3][2],
    ]
}

pub(crate) fn apply_vector(matrix: &Matrix, v: [f64; 3]) -> [f64; 3] {
    [
        v[0] * matrix[0][0] + v[1] * matrix[1][0] + v[2] * matrix[2][0],
        v[0] * matrix[0][1] + v[1] * matrix[1][1] + v[2] * matrix[2][1],
        v[0] * matrix[0][2] + v[1] * matrix[1][2] + v[2] * matrix[2][2],
    ]
}

pub(crate) fn move_body_geometry(
    base: &Body,
    order: &Order,
    matrix: &Matrix,
    apply_transform: bool,
) -> Result<(Body, History), String> {
    let (copy, copied_order) = base.copy_with_order(order).map_err(at("Copy body"))?;
    let history = recorded(&copy, &copied_order, Made::Plain, || {
        if apply_transform {
            copy.transform(matrix)?;
        }
        Ok(())
    })
    .map_err(at("Move body"))?;
    Ok((copy, history))
}

pub(crate) fn move_faces(
    base: &Body,
    order: &Order,
    indices: &[usize],
    pivot: [f64; 3],
    translation: [f64; 3],
    rotation_deg: [f64; 3],
) -> Result<(Body, History), String> {
    validate_motion(pivot, translation, rotation_deg)?;
    if !has_motion(translation, rotation_deg) {
        return Err("Enter a non-zero move distance or rotation angle.".into());
    }
    let (axis, angle) = compose_rotation(rotation_deg)?;
    let (copy, mut cur_order) = base
        .copy_with_order(order)
        .map_err(at("Copy move target"))?;

    let mut face_origins: Vec<Vec<FaceOrigin>> = (0..order.faces.len())
        .map(|i| vec![FaceOrigin::Face(i)])
        .collect();
    let mut edge_origins: Vec<Vec<usize>> = (0..order.edges.len()).map(|i| vec![i]).collect();
    let moved_set: HashSet<usize> = indices.iter().copied().collect();
    let mut any_changed = false;

    for &orig_face in indices {
        let Some(cur_face) = face_origins
            .iter()
            .position(|origins| origins.as_slice() == [FaceOrigin::Face(orig_face)])
            .or_else(|| {
                face_origins
                    .iter()
                    .position(|origins| origins.contains(&FaceOrigin::Face(orig_face)))
            })
        else {
            continue;
        };

        let mut changed = false;
        let step_history = recorded(
            &copy,
            &cur_order,
            Made::Local { moved: &[cur_face] },
            || {
                changed =
                    transform_face(&copy, &cur_order, cur_face, translation, pivot, axis, angle)?;
                Ok(())
            },
        )
        .map_err(at("Move face"))?;

        if changed {
            any_changed = true;
            let mut next_faces = Vec::with_capacity(step_history.faces.len());
            for entry in &step_history.faces {
                let mut combined = Vec::new();
                for origin in &entry.origins {
                    match *origin {
                        FaceOrigin::Face(prev) => {
                            if let Some(prev_origins) = face_origins.get(prev) {
                                combined.extend(prev_origins.iter().copied());
                            }
                        }
                        FaceOrigin::OffsetOf(prev) => {
                            if let Some(prev_origins) = face_origins.get(prev) {
                                for orig in prev_origins {
                                    if let FaceOrigin::Face(src) = *orig {
                                        combined.push(FaceOrigin::OffsetOf(src));
                                    }
                                }
                            }
                        }
                        FaceOrigin::AlongEdge(prev_e) => {
                            if let Some(prev_edges) = edge_origins.get(prev_e) {
                                for &src in prev_edges {
                                    combined.push(FaceOrigin::AlongEdge(src));
                                }
                            }
                        }
                    }
                }
                combined.sort_unstable();
                combined.dedup();
                next_faces.push(combined);
            }
            let mut next_edges = Vec::with_capacity(step_history.edges.len());
            for prev_list in &step_history.edges {
                let mut combined = Vec::new();
                for &prev_e in prev_list {
                    if let Some(orig_edges) = edge_origins.get(prev_e) {
                        combined.extend(orig_edges.iter().copied());
                    }
                }
                combined.sort_unstable();
                combined.dedup();
                next_edges.push(combined);
            }
            face_origins = next_faces;
            edge_origins = next_edges;
            (_, cur_order) = copy.to_record().map_err(at("Read moved body"))?;
        }
    }

    if !any_changed {
        return Err("Move has no effect on the selected face.".into());
    }

    let mut origin_counts = vec![0usize; order.faces.len()];
    for origins in &face_origins {
        if let [FaceOrigin::Face(src)] = origins.as_slice() {
            if let Some(slot) = origin_counts.get_mut(*src) {
                *slot += 1;
            }
        }
    }

    let faces = face_origins
        .into_iter()
        .map(|origins| {
            let change = match origins.as_slice() {
                [] => Change::Generated,
                [FaceOrigin::Face(src)] if moved_set.contains(src) => Change::Modified,
                [FaceOrigin::Face(src)] if origin_counts.get(*src).copied().unwrap_or(0) > 1 => {
                    Change::Split
                }
                [FaceOrigin::Face(_)] => Change::Kept,
                [_, ..] => Change::Merged,
            };
            FaceHistory { change, origins }
        })
        .collect();

    Ok((
        copy,
        History {
            faces,
            edges: edge_origins,
        },
    ))
}
