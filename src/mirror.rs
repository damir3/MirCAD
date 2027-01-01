use serde::Deserialize;
use solidcore_ops::affine::{self, Matrix};
use solidcore_ops::history::{History, Made, recorded};
use solidcore_ops::{Body, Order};
use solidcore_record::Vec3;

use crate::model::at;
use crate::pattern::PatternObject;
use crate::timeline::{BodyId, DatumAxis, FaceKey, FacePick, Operation, ProfilePlane};

pub type MirrorOperation = Operation;

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum MirrorPlane {
    Face { body: BodyId, face: FaceKey },
    Datum { axis: DatumAxis },
    Frame { plane: ProfilePlane },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorStep {
    pub id: u32,
    #[serde(default)]
    pub object: PatternObject,
    #[serde(default)]
    pub bodies: Vec<BodyId>,
    #[serde(default)]
    pub faces: Vec<FacePick>,
    #[serde(default)]
    pub features: Vec<u32>,
    pub plane: MirrorPlane,
    pub operation: MirrorOperation,
    #[serde(default)]
    pub target: Option<BodyId>,
    /// Whether the copies name their faces after the faces they are copies of (see
    /// `ModelBody::name_copied`). Operations of older files do not: they name them by number, and
    /// later operations of those files hold such names.
    #[serde(default)]
    pub source_names: bool,
}

pub(crate) fn reflection_matrix(origin: Vec3, normal: Vec3) -> Result<Matrix, String> {
    affine::reflection(
        [origin.x, origin.y, origin.z],
        [normal.x, normal.y, normal.z],
    )
    .map_err(at("Mirror plane"))
}

pub(crate) fn mirror_body_geometry(
    base: &Body,
    order: &Order,
    matrix: &Matrix,
) -> Result<(Body, History), String> {
    let (copy, copied_order) = base
        .copy_with_order(order)
        .map_err(at("Copy mirror body"))?;
    let history = recorded(&copy, &copied_order, Made::Plain, || {
        copy.transform(matrix)?;
        Ok(())
    })
    .map_err(at("Mirror body"))?;
    Ok((copy, history))
}
