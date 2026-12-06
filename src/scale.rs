use serde::Deserialize;
use solidcore_ops::affine::{self, Matrix};
use solidcore_ops::body::REGULAR_RATIO;
use solidcore_ops::history::{History, Made, recorded};
use solidcore_ops::{Body, Order};

use crate::model::at;
use crate::timeline::BodyId;

const MIN_SCALE: f64 = 1e-6;
const MAX_SCALE: f64 = 1e6;
const SCALE_EPS: f64 = 1e-9;

fn default_scale_factor() -> f64 {
    1.0
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScaleType {
    #[default]
    Uniform,
    PerAxis,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaleStep {
    pub id: u32,
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub point: Option<[f64; 3]>,
    #[serde(default)]
    pub scale_type: ScaleType,
    #[serde(default = "default_scale_factor")]
    pub scale_factor: f64,
    #[serde(default = "default_scale_factor")]
    pub x_scale: f64,
    #[serde(default = "default_scale_factor")]
    pub y_scale: f64,
    #[serde(default = "default_scale_factor")]
    pub z_scale: f64,
}

pub(crate) fn resolved_factors(step: &ScaleStep) -> [f64; 3] {
    match step.scale_type {
        ScaleType::Uniform => [step.scale_factor; 3],
        ScaleType::PerAxis => [step.x_scale, step.y_scale, step.z_scale],
    }
}

pub(crate) fn is_identity_scale(factors: [f64; 3]) -> bool {
    factors.into_iter().all(|f| (f - 1.0).abs() < SCALE_EPS)
}

pub(crate) fn validate_scale(point: [f64; 3], factors: [f64; 3]) -> Result<(), String> {
    if !point.into_iter().all(f64::is_finite) {
        return Err("Scale point coordinates must be finite.".into());
    }
    if !factors
        .into_iter()
        .all(|f| f.is_finite() && (MIN_SCALE..=MAX_SCALE).contains(&f))
    {
        return Err("Scale factors must be positive finite numbers within range.".into());
    }
    let min = factors[0].min(factors[1]).min(factors[2]);
    let max = factors[0].max(factors[1]).max(factors[2]);
    if min / max <= REGULAR_RATIO {
        return Err("Scale factors are too extreme relative to each other.".into());
    }
    Ok(())
}

pub(crate) fn scale_matrix(point: [f64; 3], factors: [f64; 3]) -> Result<Matrix, String> {
    validate_scale(point, factors)?;
    let [sx, sy, sz] = factors;
    if (sx - sy).abs() < 1e-12 && (sx - sz).abs() < 1e-12 {
        return affine::scaling(point, sx).map_err(at("Scale transform"));
    }
    Ok([
        [sx, 0.0, 0.0, 0.0],
        [0.0, sy, 0.0, 0.0],
        [0.0, 0.0, sz, 0.0],
        [
            point[0] * (1.0 - sx),
            point[1] * (1.0 - sy),
            point[2] * (1.0 - sz),
            1.0,
        ],
    ])
}

pub(crate) fn apply_normal(factors: [f64; 3], n: [f64; 3]) -> [f64; 3] {
    [n[0] / factors[0], n[1] / factors[1], n[2] / factors[2]]
}

pub(crate) fn scale_body_geometry(
    base: &Body,
    order: &Order,
    matrix: &Matrix,
    apply_transform: bool,
) -> Result<(Body, History), String> {
    let (copy, copied_order) = base.copy_with_order(order).map_err(at("Copy scale body"))?;
    let history = recorded(&copy, &copied_order, Made::Plain, || {
        if apply_transform {
            copy.transform(matrix)?;
        }
        Ok(())
    })
    .map_err(at("Scale body"))?;
    Ok((copy, history))
}
