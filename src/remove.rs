use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use solidcore::blend::feature_executive::{FeatureExecutive, RebuildBrepType, remove_patch_rims};
use solidcore::blend::fillet_removal::delete_fillet_faces;
use solidcore::topology::brep::p2::is_manifold_solid;
use solidcore::{Brep, FaceId, Kernel};
use solidcore_convert::brep::{to_kernel, to_record};
use solidcore_ops::Body;
use solidcore_ops::history::{Change, FaceHistory, FaceOrigin, History};
use solidcore_record::brep::{Brep as Record, Surface};

use crate::model::{at, new_kernel};
use crate::timeline::{BodyId, FaceKey};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RemovePick {
    Body { body: BodyId },
    Face { body: BodyId, face: FaceKey },
}

#[derive(Deserialize)]
pub struct RemoveStep {
    pub id: u32,
    pub selection: Vec<RemovePick>,
}

pub(crate) fn remove_faces(record: &Record, indices: &[usize]) -> Result<(Body, History), String> {
    if indices.len() == record.faces.len() {
        return Err("Select the whole body to remove all of its faces.".into());
    }
    let mut kernel = new_kernel();
    let (mut body, input) =
        to_kernel(&mut kernel, record, true).map_err(at("Read remove target"))?;
    for group in connected_faces(record, indices) {
        let faces: Vec<_> = group.iter().map(|&index| input.faces[index]).collect();
        heal_group(
            &mut kernel,
            &mut body,
            &faces,
            has_planar_rims(record, &group),
        )?;
    }

    let (result, output) = to_record(&mut kernel, &mut body).map_err(at("Read remove result"))?;
    let (healed, imported) =
        Body::from_record(&result, true).map_err(at("Import remove result"))?;
    let (_, order) = healed.to_record().map_err(at("Read healed topology"))?;
    let input_faces: HashMap<_, _> = input.faces.into_iter().zip(0..).collect();
    let input_edges: HashMap<_, _> = input.edges.into_iter().zip(0..).collect();
    let imported_faces = imported.record_faces();
    let imported_edges = imported.record_edges();
    let faces = order
        .faces
        .iter()
        .map(|face| {
            let source = imported_faces
                .get(face)
                .and_then(|&i| input_faces.get(&output.faces[i as usize]));
            FaceHistory {
                change: if source.is_some() {
                    Change::Kept
                } else {
                    Change::Generated
                },
                origins: source.copied().map(FaceOrigin::Face).into_iter().collect(),
            }
        })
        .collect();
    let edges = order
        .edges
        .iter()
        .map(|edge| {
            imported_edges
                .get(edge)
                .and_then(|&i| input_edges.get(&output.edges[i as usize]))
                .copied()
                .into_iter()
                .collect()
        })
        .collect();
    Ok((healed, History { faces, edges }))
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

fn has_planar_rims(record: &Record, group: &[usize]) -> bool {
    let mut boundary = false;
    for edge in &record.edges {
        let [a, b] = edge.uses.as_slice() else {
            continue;
        };
        let support = match (
            group.binary_search(&(a.face as usize)).is_ok(),
            group.binary_search(&(b.face as usize)).is_ok(),
        ) {
            (true, false) => b,
            (false, true) => a,
            _ => continue,
        };
        boundary = true;
        // Removing the feature fills holes in surviving planes. An outer rim
        // can instead be the outline of the very face selected for removal.
        if support.r#loop == 0
            || !matches!(
                record.faces[support.face as usize].surface,
                Surface::Plane { .. } | Surface::PlaneThrough { .. }
            )
        {
            return false;
        }
    }
    boundary
}

fn heal_group(
    kernel: &mut Kernel,
    body: &mut Brep,
    faces: &[FaceId],
    planar_rims: bool,
) -> Result<(), String> {
    if faces.iter().any(|face| !body.face_list().contains(face)) {
        return Err(
            "A selected face was affected by healing another face. Remove the faces separately."
                .into(),
        );
    }
    if planar_rims && try_rebuild(kernel, body, faces, RebuildBrepType::PlanarCap)? {
        return Ok(());
    }

    let removed = body
        .with_rollback(
            |body| {
                let editing = body.editing_enabled();
                body.set_editing_enabled(true);
                let removed = delete_fillet_faces(kernel, body, faces, None);
                body.set_editing_enabled(editing);
                Ok(removed.is_ok() && removal_is_closed(body, faces))
            },
            |removed| matches!(removed, Ok(true)),
        )
        .map_err(at("Restore remove target"))?;
    if removed {
        return Ok(());
    }

    if try_rebuild(kernel, body, faces, RebuildBrepType::ExtendSurface)? {
        return Ok(());
    }
    Err("The selected faces could not be removed while keeping a closed solid.".into())
}

fn try_rebuild(
    kernel: &mut Kernel,
    body: &mut Brep,
    faces: &[FaceId],
    mode: RebuildBrepType,
) -> Result<bool, String> {
    body.with_rollback(
        |body| {
            Ok(rebuild_faces(kernel, body, faces, mode).unwrap_or(false)
                && removal_is_closed(body, faces))
        },
        |removed| matches!(removed, Ok(true)),
    )
    .map_err(at("Restore remove target"))
}

fn removal_is_closed(body: &Brep, faces: &[FaceId]) -> bool {
    faces.iter().all(|face| !body.face_list().contains(face))
        && is_manifold_solid(body).unwrap_or(false)
}

fn rebuild_faces(
    kernel: &mut Kernel,
    body: &mut Brep,
    faces: &[FaceId],
    mode: RebuildBrepType,
) -> solidcore::Result<bool> {
    let original = body.face_list().to_vec();
    let mut operation = FeatureExecutive::new(kernel, body)?;
    let added = operation.add_feature(kernel, faces, mode, RebuildBrepType::FromOtherBrep)?;
    if !added.is_some_and(|i| {
        let feature = &operation.features()[i];
        feature.faces.len() == faces.len() && feature.faces.iter().all(|face| faces.contains(face))
    }) {
        return Ok(false);
    }
    if !operation.do_defeature(kernel)?.is_empty() {
        return Ok(false);
    }
    drop(operation);
    let patches: Vec<_> = body
        .face_list()
        .iter()
        .copied()
        .filter(|face| !original.contains(face))
        .collect();
    remove_patch_rims(kernel, body, &original, &patches)?;
    Ok(true)
}
