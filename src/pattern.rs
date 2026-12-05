use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use solidcore::blend::feature_executive::{FeatureExecutive, RebuildBrepType};
use solidcore::topology::brep::p2::is_manifold_solid;
use solidcore::FaceId;
use solidcore_convert::brep::{to_kernel, to_record};
use solidcore_ops::affine;
use solidcore_ops::boolean::{BooleanOp, boolean, union_copies};
use solidcore_ops::history::{History, Made, recorded_into};
use solidcore_ops::{Body, Error, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::Brep as Record;

use crate::model::{at, new_kernel};
use crate::timeline::{BodyId, EdgeKey, FacePick, Operation, cross, dot, unit};

const MAX_QUANTITY: u32 = 100;
const MAX_SPACING: f64 = 1e6;
const SPACING_EPS: f64 = 1e-9;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PatternObject {
    Bodies,
    Faces,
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
    Global {
        axis: GlobalAxis,
    },
    Edge {
        body: BodyId,
        edge: EdgeKey,
    },
    Direction {
        direction: [f64; 3],
    },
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
    Ok(offsets)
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
    let mut exec = FeatureExecutive::new(&mut kernel, &mut body).map_err(at("Extract face feature"))?;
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

pub(crate) fn pattern_faces_on_body(
    base: &Body,
    record: &Record,
    order: &Order,
    indices: &[usize],
    offsets: &[[f64; 3]],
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
        for offset in offsets {
            let matrix = affine::translation(*offset)?;
            for feature in &features {
                let copy = feature.tool.copy()?;
                copy.transform(&matrix)?;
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
