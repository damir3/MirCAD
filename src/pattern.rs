use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use solidcore::FaceId;
use solidcore::blend::feature_executive::{FeatureExecutive, RebuildBrepType};
use solidcore::topology::brep::p2::is_manifold_solid;
use solidcore_convert::brep::{to_kernel, to_record};
use solidcore_ops::affine::{self, Matrix};
use solidcore_ops::boolean::{BooleanOp, boolean, union_copies};
use solidcore_ops::history::{History, Made, recorded_into};
use solidcore_ops::{Body, Error, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::Brep as Record;

use crate::model::{at, new_kernel};
use crate::timeline::{
    BodyId, EdgeKey, FaceKey, FacePick, Operation, SweepPathItem, cross, dot, unit,
};

const MAX_QUANTITY: u32 = 100;
const MAX_SPACING: f64 = 1e6;
const SPACING_EPS: f64 = 1e-9;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PatternObject {
    #[default]
    Bodies,
    Faces,
    Features,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PatternDirection {
    OneDirection,
    Symmetric,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum GlobalAxis {
    X,
    Y,
    Z,
}

impl GlobalAxis {
    pub(crate) fn direction(self) -> Vec3 {
        match self {
            Self::X => Vec3::new(1.0, 0.0, 0.0),
            Self::Y => Vec3::new(0.0, 1.0, 0.0),
            Self::Z => Vec3::new(0.0, 0.0, 1.0),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PatternAxis {
    Global { axis: GlobalAxis },
    Edge { body: BodyId, edge: EdgeKey },
    Direction { direction: [f64; 3] },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectangularPatternStep {
    pub id: u32,
    pub object: PatternObject,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    #[serde(default)]
    pub features: Vec<u32>,
    #[serde(default)]
    pub axis1: Option<PatternAxis>,
    #[serde(default)]
    pub axis2: Option<PatternAxis>,
    #[serde(default = "default_direction")]
    pub direction1: PatternDirection,
    #[serde(default = "default_quantity")]
    pub quantity1: u32,
    #[serde(default)]
    pub spacing1: f64,
    #[serde(default = "default_direction")]
    pub direction2: PatternDirection,
    #[serde(default = "default_quantity")]
    pub quantity2: u32,
    #[serde(default)]
    pub spacing2: f64,
    #[serde(default)]
    pub suppression: bool,
    #[serde(default)]
    pub suppressed_indices: Vec<u32>,
    #[serde(default = "default_operation")]
    pub operation: Operation,
    #[serde(default)]
    pub target: Option<BodyId>,
    /// Whether the copies name their faces after the faces they are copies of (see
    /// `ModelBody::name_copied`). Operations of older files do not: they name them by number, and
    /// later operations of those files hold such names.
    #[serde(default)]
    pub source_names: bool,
}

fn default_direction() -> PatternDirection {
    PatternDirection::OneDirection
}

fn default_quantity() -> u32 {
    3
}

fn default_operation() -> Operation {
    Operation::New
}

pub(crate) fn compute_axis_offset(index: u32, spacing: f64, direction: PatternDirection) -> f64 {
    if index == 0 {
        return 0.0;
    }
    match direction {
        PatternDirection::OneDirection => f64::from(index) * spacing,
        PatternDirection::Symmetric => {
            if index % 2 == 1 {
                f64::from(index.div_ceil(2)) * spacing
            } else {
                -f64::from(index / 2) * spacing
            }
        }
    }
}

pub(crate) fn perpendicular_axis(u1: Vec3) -> Vec3 {
    let x = Vec3::new(1.0, 0.0, 0.0);
    let y = Vec3::new(0.0, 1.0, 0.0);
    let z = Vec3::new(0.0, 0.0, 1.0);
    if dot(u1, x).abs() > 1.0 - 1e-6 {
        return y;
    }
    if dot(u1, y).abs() > 1.0 - 1e-6 {
        return z;
    }
    if dot(u1, z).abs() > 1.0 - 1e-6 {
        return x;
    }
    let reference = if u1.z.abs() < 0.9 { z } else { x };
    unit(cross(reference, u1)).unwrap_or(y)
}

pub type CircularPatternObject = PatternObject;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CircularDistribution {
    Full,
    Partial,
    Symmetric,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CircularAxis {
    Global {
        axis: GlobalAxis,
    },
    Edge {
        body: BodyId,
        edge: EdgeKey,
    },
    Face {
        body: BodyId,
        face: FaceKey,
    },
    Line {
        origin: [f64; 3],
        direction: [f64; 3],
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CircularPatternStep {
    pub id: u32,
    pub object: CircularPatternObject,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    #[serde(default)]
    pub features: Vec<u32>,
    pub axis: CircularAxis,
    #[serde(default = "default_circular_distribution")]
    pub distribution: CircularDistribution,
    #[serde(default = "default_total_angle")]
    pub total_angle: f64,
    #[serde(default = "default_quantity")]
    pub quantity: u32,
    #[serde(default)]
    pub suppression: bool,
    #[serde(default)]
    pub suppressed_indices: Vec<u32>,
    #[serde(default = "default_operation")]
    pub operation: Operation,
    #[serde(default)]
    pub target: Option<BodyId>,
    /// Whether the copies name their faces after the faces they are copies of (see
    /// `ModelBody::name_copied`). Operations of older files do not: they name them by number, and
    /// later operations of those files hold such names.
    #[serde(default)]
    pub source_names: bool,
}

fn default_circular_distribution() -> CircularDistribution {
    CircularDistribution::Full
}

fn default_total_angle() -> f64 {
    180.0
}

pub(crate) fn compute_circular_angle_deg(
    k: u32,
    quantity: u32,
    distribution: CircularDistribution,
    total_angle: f64,
) -> f64 {
    let n = quantity.max(2);
    match distribution {
        CircularDistribution::Full => f64::from(k) * 360.0 / f64::from(n),
        CircularDistribution::Partial => f64::from(k) * (total_angle / f64::from(n - 1)),
        CircularDistribution::Symmetric => {
            let step = total_angle / f64::from(n - 1);
            if k % 2 == 1 {
                f64::from(k.div_ceil(2)) * step
            } else {
                -f64::from(k / 2) * step
            }
        }
    }
}

pub(crate) fn circular_pattern_transforms(
    step: &CircularPatternStep,
    origin: [f64; 3],
    direction: [f64; 3],
) -> Result<Vec<Matrix>, String> {
    if step.quantity < 2 || step.quantity > MAX_QUANTITY {
        return Err("Circular pattern quantity must be between 2 and 100.".into());
    }
    if !matches!(step.distribution, CircularDistribution::Full)
        && (!step.total_angle.is_finite()
            || step.total_angle.abs() < 1e-3
            || step.total_angle.abs() > 360.0)
    {
        return Err("Enter a non-zero total angle between -360° and 360°.".into());
    }
    let suppressed: HashSet<u32> = if step.suppression {
        step.suppressed_indices.iter().copied().collect()
    } else {
        HashSet::new()
    };
    let is_boolean_bodies =
        step.object == CircularPatternObject::Bodies && !matches!(step.operation, Operation::New);
    let include_origin =
        is_boolean_bodies && step.target.is_some_and(|t| !step.bodies.contains(&t));
    let deduplicate = is_boolean_bodies;
    let mut copy_covers_origin = false;
    let mut angles_deg = Vec::new();
    for k in 1..step.quantity {
        let angle_deg =
            compute_circular_angle_deg(k, step.quantity, step.distribution, step.total_angle);
        let norm = angle_deg.rem_euclid(360.0);
        if norm < 1e-4 || (360.0 - norm) < 1e-4 {
            copy_covers_origin = true;
        }
        if suppressed.contains(&k) {
            continue;
        }
        angles_deg.push(angle_deg);
    }
    if angles_deg.is_empty() {
        return Err("All circular pattern copies are suppressed.".into());
    }
    if include_origin && !copy_covers_origin {
        angles_deg.insert(0, 0.0);
    }
    let mut seen_norm: Vec<f64> = Vec::new();
    let mut transforms = Vec::new();
    for angle_deg in angles_deg {
        if deduplicate {
            let norm = angle_deg.rem_euclid(360.0);
            let norm = if (360.0 - norm) < 1e-4 { 0.0 } else { norm };
            if seen_norm.iter().any(|&a| {
                let d = (a - norm).abs();
                d < 1e-4 || (360.0 - d).abs() < 1e-4
            }) {
                continue;
            }
            seen_norm.push(norm);
        }
        let matrix = if angle_deg.abs() < 1e-9 {
            affine::translation([0.0, 0.0, 0.0]).map_err(at("Circular pattern rotation"))?
        } else {
            affine::rotation(origin, direction, angle_deg.to_radians())
                .map_err(at("Circular pattern rotation"))?
        };
        transforms.push(matrix);
    }
    Ok(transforms)
}

pub(crate) fn pattern_offsets(
    step: &RectangularPatternStep,
    u1: Vec3,
    u2: Vec3,
) -> Result<Vec<[f64; 3]>, String> {
    if !step.spacing1.is_finite()
        || !step.spacing2.is_finite()
        || step.spacing1.abs() > MAX_SPACING
        || step.spacing2.abs() > MAX_SPACING
    {
        return Err("Pattern spacing must be finite and within range.".into());
    }
    if step.quantity1 < 1
        || step.quantity1 > MAX_QUANTITY
        || step.quantity2 < 1
        || step.quantity2 > MAX_QUANTITY
    {
        return Err("Pattern quantity must be between 1 and 100.".into());
    }
    let q1 = if step.spacing1.abs() < SPACING_EPS {
        1
    } else {
        step.quantity1
    };
    let q2 = if step.spacing2.abs() < SPACING_EPS {
        1
    } else {
        step.quantity2
    };
    let suppressed: HashSet<u32> = if step.suppression {
        step.suppressed_indices.iter().copied().collect()
    } else {
        HashSet::new()
    };
    let mut offsets = Vec::new();
    for i in 0..q1 {
        for j in 0..q2 {
            if i == 0 && j == 0 {
                continue;
            }
            let copy_index = i * 1000 + j;
            if suppressed.contains(&copy_index) {
                continue;
            }
            let o1 = compute_axis_offset(i, step.spacing1, step.direction1);
            let o2 = compute_axis_offset(j, step.spacing2, step.direction2);
            let delta = u1 * o1 + u2 * o2;
            offsets.push([delta.x, delta.y, delta.z]);
        }
    }
    if offsets.is_empty() {
        return Err("Enter a non-zero spacing to create pattern copies.".into());
    }
    let include_origin = step.object == PatternObject::Bodies
        && !matches!(step.operation, Operation::New)
        && step.target.is_some_and(|t| !step.bodies.contains(&t));
    if include_origin {
        offsets.insert(0, [0.0, 0.0, 0.0]);
    }
    Ok(offsets)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PathStartType {
    Distance,
    Fraction,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathOrientation {
    Identical,
    PathDirection,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathPatternStep {
    pub id: u32,
    pub object: CircularPatternObject,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    #[serde(default)]
    pub features: Vec<u32>,
    pub path: Vec<SweepPathItem>,
    #[serde(default = "default_true")]
    pub tangent_chain: bool,
    #[serde(default = "default_path_quantity")]
    pub quantity: u32,
    #[serde(default = "default_spacing")]
    pub spacing: f64,
    #[serde(default = "default_path_start_type")]
    pub start_type: PathStartType,
    #[serde(default)]
    pub start_distance: f64,
    #[serde(default)]
    pub start_fraction: f64,
    #[serde(default)]
    pub flip_direction: bool,
    #[serde(default = "default_direction")]
    pub distribution: PatternDirection,
    #[serde(default = "default_path_orientation")]
    pub orientation: PathOrientation,
    #[serde(default)]
    pub suppression: bool,
    #[serde(default)]
    pub suppressed_indices: Vec<u32>,
    #[serde(default = "default_operation")]
    pub operation: Operation,
    #[serde(default)]
    pub target: Option<BodyId>,
    /// Whether the copies name their faces after the faces they are copies of (see
    /// `ModelBody::name_copied`). Operations of older files do not: they name them by number, and
    /// later operations of those files hold such names.
    #[serde(default)]
    pub source_names: bool,
}

fn default_true() -> bool {
    true
}

fn default_path_quantity() -> u32 {
    4
}

fn default_spacing() -> f64 {
    10.0
}

fn default_path_start_type() -> PathStartType {
    PathStartType::Distance
}

fn default_path_orientation() -> PathOrientation {
    PathOrientation::Identical
}

#[derive(Clone, Debug, Serialize)]
pub struct SampledPath {
    pub points: Vec<[f64; 3]>,
    pub tangents: Vec<[f64; 3]>,
    pub normals: Vec<[f64; 3]>,
    pub distances: Vec<f64>,
    pub length: f64,
    pub closed: bool,
}

impl SampledPath {
    pub(crate) fn evaluate(&self, s: f64) -> (Vec3, Vec3, Vec3) {
        let last = self.points.len() - 1;
        let p0 = Vec3::from(self.points[0]);
        let t0 = Vec3::from(self.tangents[0]);
        let u0 = Vec3::from(self.normals[0]);
        if self.length <= 1e-12 || last == 0 {
            return (p0, t0, u0);
        }
        let target = if self.closed {
            s.rem_euclid(self.length)
        } else if s < 0.0 {
            return (p0 + t0 * s, t0, u0);
        } else if s > self.length {
            let pe = Vec3::from(self.points[last]);
            let te = Vec3::from(self.tangents[last]);
            let ue = Vec3::from(self.normals[last]);
            return (pe + te * (s - self.length), te, ue);
        } else {
            s
        };
        let idx = match self.distances.binary_search_by(|d| d.total_cmp(&target)) {
            Ok(i) => i.min(last.saturating_sub(1)),
            Err(i) => i.saturating_sub(1).min(last.saturating_sub(1)),
        };
        let d0 = self.distances[idx];
        let d1 = self.distances[idx + 1];
        let alpha = if d1 - d0 > 1e-12 {
            ((target - d0) / (d1 - d0)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let pa = Vec3::from(self.points[idx]);
        let pb = Vec3::from(self.points[idx + 1]);
        let ta = Vec3::from(self.tangents[idx]);
        let tb = Vec3::from(self.tangents[idx + 1]);
        let ua = Vec3::from(self.normals[idx]);
        let ub = Vec3::from(self.normals[idx + 1]);
        let pos = pa + (pb - pa) * alpha;
        let tan = unit(ta * (1.0 - alpha) + tb * alpha).unwrap_or(ta);
        let raw_u = ua * (1.0 - alpha) + ub * alpha;
        let norm = unit(raw_u - tan * dot(raw_u, tan))
            .or_else(|| unit(ua - tan * dot(ua, tan)))
            .unwrap_or(ua);
        (pos, tan, norm)
    }

    pub(crate) fn reanchor_closed(&self, anchor: Vec3) -> Self {
        if !self.closed || self.points.len() < 2 || self.length <= 1e-12 {
            return self.clone();
        }
        let mut best_dist_sq = f64::INFINITY;
        let mut best_s = 0.0;
        for i in 0..self.points.len() - 1 {
            let pa = Vec3::from(self.points[i]);
            let pb = Vec3::from(self.points[i + 1]);
            let ab = pb - pa;
            let len_sq = dot(ab, ab);
            let t = if len_sq > 1e-18 {
                (dot(anchor - pa, ab) / len_sq).clamp(0.0, 1.0)
            } else {
                0.0
            };
            let q = pa + ab * t;
            let d = anchor - q;
            let dist_sq = dot(d, d);
            if dist_sq < best_dist_sq {
                best_dist_sq = dist_sq;
                best_s = self.distances[i] + t * (self.distances[i + 1] - self.distances[i]);
            }
        }
        best_s = best_s.rem_euclid(self.length);
        if best_s < 1e-6 || (self.length - best_s) < 1e-6 {
            return self.clone();
        }

        let (p0, t0, u0) = self.evaluate(best_s);
        let p0_arr = [p0.x, p0.y, p0.z];
        let t0_arr = [t0.x, t0.y, t0.z];
        let u0_arr = [u0.x, u0.y, u0.z];
        let mut points = Vec::with_capacity(self.points.len() + 2);
        let mut tangents = Vec::with_capacity(self.points.len() + 2);
        let mut normals = Vec::with_capacity(self.points.len() + 2);
        let mut distances = Vec::with_capacity(self.points.len() + 2);

        points.push(p0_arr);
        tangents.push(t0_arr);
        normals.push(u0_arr);
        distances.push(0.0);

        let last = self.points.len() - 1;
        for i in 0..last {
            let d = self.distances[i];
            if d > best_s + 1e-6 {
                points.push(self.points[i]);
                tangents.push(self.tangents[i]);
                normals.push(self.normals[i]);
                distances.push(d - best_s);
            }
        }
        for i in 0..last {
            let d = self.distances[i];
            if d + 1e-6 < best_s {
                points.push(self.points[i]);
                tangents.push(self.tangents[i]);
                normals.push(self.normals[i]);
                distances.push((self.length - best_s) + d);
            }
        }

        points.push(p0_arr);
        tangents.push(t0_arr);
        normals.push(u0_arr);
        distances.push(self.length);

        SampledPath {
            points,
            tangents,
            normals,
            distances,
            length: self.length,
            closed: true,
        }
    }

    pub(crate) fn reversed(&self) -> Self {
        let n = self.points.len();
        let mut points = Vec::with_capacity(n);
        let mut tangents = Vec::with_capacity(n);
        let mut normals = Vec::with_capacity(n);
        let mut distances = Vec::with_capacity(n);
        for i in (0..n).rev() {
            points.push(self.points[i]);
            let t = self.tangents[i];
            tangents.push([-t[0], -t[1], -t[2]]);
            normals.push(self.normals[i]);
            distances.push((self.length - self.distances[i]).max(0.0));
        }
        SampledPath {
            points,
            tangents,
            normals,
            distances,
            length: self.length,
            closed: self.closed,
        }
    }
}

fn rotation_matrix_to_axis_angle(r: [Vec3; 3]) -> Option<([f64; 3], f64)> {
    let trace = r[0].x + r[1].y + r[2].z;
    let cos_angle = ((trace - 1.0) * 0.5).clamp(-1.0, 1.0);
    let angle = cos_angle.acos();
    if angle < 1e-9 {
        return None;
    }
    if std::f64::consts::PI - angle > 1e-5 {
        let axis = Vec3::new(r[1].z - r[2].y, r[2].x - r[0].z, r[0].y - r[1].x);
        let u = unit(axis)?;
        return Some(([u.x, u.y, u.z], angle));
    }
    // Near 180°: pick the column of (R + I) with the largest norm.
    let cols = [
        Vec3::new(r[0].x + 1.0, r[0].y, r[0].z),
        Vec3::new(r[1].x, r[1].y + 1.0, r[1].z),
        Vec3::new(r[2].x, r[2].y, r[2].z + 1.0),
    ];
    let best = cols
        .into_iter()
        .max_by(|a, b| dot(*a, *a).total_cmp(&dot(*b, *b)))?;
    let u = unit(best)?;
    Some(([u.x, u.y, u.z], std::f64::consts::PI))
}

pub(crate) fn path_pattern_transforms(
    step: &PathPatternStep,
    sampled: &SampledPath,
    anchor: Option<Vec3>,
) -> Result<Vec<Matrix>, String> {
    if step.quantity < 2 || step.quantity > MAX_QUANTITY {
        return Err("Pattern on path quantity must be between 2 and 100.".into());
    }
    if !step.spacing.is_finite()
        || step.spacing.abs() > MAX_SPACING
        || step.spacing.abs() < SPACING_EPS
    {
        return Err("Enter a non-zero spacing within range.".into());
    }
    let s0 = match step.start_type {
        PathStartType::Distance => {
            if !step.start_distance.is_finite() || step.start_distance.abs() > MAX_SPACING {
                return Err("Start distance must be finite and within range.".into());
            }
            step.start_distance
        }
        PathStartType::Fraction => {
            if !step.start_fraction.is_finite() || !(0.0..=1.0).contains(&step.start_fraction) {
                return Err("Start fraction must be between 0 and 1.".into());
            }
            step.start_fraction * sampled.length
        }
    };
    let suppressed: HashSet<u32> = if step.suppression {
        step.suppressed_indices.iter().copied().collect()
    } else {
        HashSet::new()
    };
    let is_boolean_bodies =
        step.object == CircularPatternObject::Bodies && !matches!(step.operation, Operation::New);
    let include_origin =
        is_boolean_bodies && step.target.is_some_and(|t| !step.bodies.contains(&t));
    let deduplicate = is_boolean_bodies && sampled.closed;

    // k = 0 is always the original object at s = s0 (identity transform).
    let mut copy_covers_origin = false;
    let mut distances = Vec::new();
    for k in 1..step.quantity {
        let offset = compute_axis_offset(k, step.spacing, step.distribution);
        let s = s0 + offset;
        if sampled.closed {
            let m = offset.rem_euclid(sampled.length);
            if m < 1e-4 || (sampled.length - m) < 1e-4 {
                copy_covers_origin = true;
            }
        } else if offset.abs() < 1e-4 {
            copy_covers_origin = true;
        }
        if suppressed.contains(&k) {
            continue;
        }
        distances.push(s);
    }
    if distances.is_empty() {
        return Err("All pattern on path copies are suppressed.".into());
    }
    if include_origin && !copy_covers_origin {
        distances.insert(0, s0);
    }

    let (p_start, t_start, u_start) = sampled.evaluate(s0);
    let v_start = cross(t_start, u_start);
    let pivot = anchor.unwrap_or(p_start);
    let mut seen_mod: Vec<f64> = Vec::new();
    let mut transforms = Vec::with_capacity(distances.len());
    for s in distances {
        if deduplicate {
            let m = s.rem_euclid(sampled.length);
            let m = if (sampled.length - m) < 1e-4 { 0.0 } else { m };
            if seen_mod.iter().any(|&a| {
                let d = (a - m).abs();
                d < 1e-4 || (sampled.length - d).abs() < 1e-4
            }) {
                continue;
            }
            seen_mod.push(m);
        }
        let (pos, tk, uk) = sampled.evaluate(s);
        let delta = [pos.x - p_start.x, pos.y - p_start.y, pos.z - p_start.z];
        let trans = affine::translation(delta).map_err(at("Path pattern translation"))?;
        let matrix = match step.orientation {
            PathOrientation::Identical => trans,
            PathOrientation::PathDirection => {
                let vk = cross(tk, uk);
                let map =
                    |e: Vec3| tk * dot(t_start, e) + uk * dot(u_start, e) + vk * dot(v_start, e);
                let rot_mat = [map(Vec3::X), map(Vec3::Y), map(Vec3::Z)];
                if let Some((axis, angle)) = rotation_matrix_to_axis_angle(rot_mat) {
                    let rot = affine::rotation([pivot.x, pivot.y, pivot.z], axis, angle)
                        .map_err(at("Path pattern rotation"))?;
                    affine::then(&rot, &trans).map_err(at("Path pattern transform"))?
                } else {
                    trans
                }
            }
        };
        transforms.push(matrix);
    }
    Ok(transforms)
}

struct ExtractedFeature {
    tool: Body,
    additive: bool,
}

fn connected_faces(record: &Record, indices: &[usize]) -> Vec<Vec<usize>> {
    let selected: HashSet<_> = indices.iter().copied().collect();
    let mut adjacent: HashMap<usize, Vec<usize>> = HashMap::new();
    for edge in &record.edges {
        if let [a, b] = edge.uses.as_slice() {
            let (a, b) = (a.face as usize, b.face as usize);
            if a != b && selected.contains(&a) && selected.contains(&b) {
                adjacent.entry(a).or_default().push(b);
                adjacent.entry(b).or_default().push(a);
            }
        }
    }
    let mut visited = HashSet::new();
    let mut groups = Vec::new();
    for &seed in indices {
        if !visited.insert(seed) {
            continue;
        }
        let mut group = vec![seed];
        let mut next = 0;
        while let Some(face) = group.get(next) {
            for &neighbor in adjacent.get(face).into_iter().flatten() {
                if visited.insert(neighbor) {
                    group.push(neighbor);
                }
            }
            next += 1;
        }
        group.sort_unstable();
        groups.push(group);
    }
    groups.sort_unstable_by_key(|group| group[0]);
    groups
}

fn try_extract_with_mode(
    record: &Record,
    group: &[usize],
    mode: RebuildBrepType,
) -> Result<Option<(Body, Body)>, String> {
    let mut kernel = new_kernel();
    let (mut body, input) =
        to_kernel(&mut kernel, record, true).map_err(at("Read pattern face target"))?;
    let faces: Vec<FaceId> = group.iter().map(|&index| input.faces[index]).collect();
    let mut exec =
        FeatureExecutive::new(&mut kernel, &mut body).map_err(at("Extract face feature"))?;
    let added = exec
        .add_feature(&mut kernel, &faces, mode, RebuildBrepType::FromOtherBrep)
        .map_err(at("Extract face feature"))?;
    if !added.is_some_and(|i| {
        let feature = &exec.features()[i];
        feature.faces.len() == faces.len() && feature.faces.iter().all(|face| faces.contains(face))
    }) {
        return Ok(None);
    }
    let kept = match exec.do_defeature(&mut kernel) {
        Ok(kept) => kept,
        Err(_) => return Ok(None),
    };
    if !kept.is_empty() {
        return Ok(None);
    }
    let mut feature_breps = exec.into_feature_breps();
    if !is_manifold_solid(&body).unwrap_or(false) {
        return Ok(None);
    }
    let Some(mut feat_brep) = feature_breps.pop().flatten() else {
        return Ok(None);
    };
    if !is_manifold_solid(&feat_brep).unwrap_or(false) {
        return Ok(None);
    }
    let (healed_record, _) =
        to_record(&mut kernel, &mut body).map_err(at("Read healed pattern base"))?;
    let (feat_record, _) =
        to_record(&mut kernel, &mut feat_brep).map_err(at("Read extracted face feature"))?;
    let (healed_body, _) =
        Body::from_record(&healed_record, true).map_err(at("Import healed pattern base"))?;
    let (feat_body, _) =
        Body::from_record(&feat_record, true).map_err(at("Import extracted face feature"))?;
    Ok(Some((healed_body, feat_body)))
}

fn extract_face_feature(
    base: &Body,
    record: &Record,
    group: &[usize],
) -> Result<ExtractedFeature, String> {
    let orig_volume = base.volume(1e-4).map_err(at("Measure pattern target"))?;
    for mode in [RebuildBrepType::PlanarCap, RebuildBrepType::ExtendSurface] {
        if let Some((healed, tool)) = try_extract_with_mode(record, group, mode)? {
            let healed_volume = healed
                .volume(1e-4)
                .map_err(at("Measure healed pattern base"))?;
            let tool_volume = tool
                .volume(1e-4)
                .map_err(at("Measure extracted face feature"))?;
            if tool_volume.abs() < 1e-9 {
                continue;
            }
            let additive = healed_volume < orig_volume;
            return Ok(ExtractedFeature { tool, additive });
        }
    }
    Err("The selected faces could not be extracted as a patternable boss, pocket, or hole.".into())
}

pub(crate) fn pattern_faces_on_body_with_transforms(
    base: &Body,
    record: &Record,
    order: &Order,
    indices: &[usize],
    transforms: &[Matrix],
) -> Result<(Body, History), String> {
    if indices.len() == record.faces.len() {
        return Err("Switch Object Type to Bodies to pattern the entire body.".into());
    }
    let groups = connected_faces(record, indices);
    let mut features = Vec::with_capacity(groups.len());
    for group in groups {
        features.push(extract_face_feature(base, record, &group)?);
    }

    let (result, history) = recorded_into(base, order, Made::Plain, || {
        let mut current = base.copy()?;
        for matrix in transforms {
            for feature in &features {
                let copy = feature.tool.copy()?;
                copy.transform(matrix)?;
                current = if feature.additive {
                    union_copies(&current, &copy)?.ok_or(Error::Empty)?
                } else {
                    boolean(current, copy, BooleanOp::Subtract)?.ok_or(Error::Empty)?
                };
            }
        }
        Ok(current)
    })
    .map_err(at("Pattern faces"))?;

    Ok((result, history))
}
