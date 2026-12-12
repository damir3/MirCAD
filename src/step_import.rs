use std::collections::HashMap;

use solidcore::geom::step_matrix::IDENTITY;
use solidcore_ops::pcurve::{EdgeUse, TrimFace, Trims, pcurves_within};
use solidcore_ops::{Body, PlacedBody, placed_bodies};
use solidcore_record::{
    brep::{Brep, Curve2, envelope},
    native,
    step::product,
};
use solidcore_step::{p21, topology};

use crate::model::{at, enable_kernel_fixes};
use crate::timeline::ModelBody;

pub(crate) struct ImportedBody {
    pub name: String,
    pub record: Brep,
}

pub(crate) fn encode_record(solid: Brep) -> Result<Vec<u8>, String> {
    native::encode(&native::Saved {
        solid,
        metadata: envelope::Metadata {
            version: envelope::VERSION,
            color: None,
            paint: None,
            boundaries: None,
            face_sources: None,
            history: None,
            preserve_boundaries: false,
        },
        runtime: native::Runtime {
            size: 0.0,
            coarse_missing: None,
        },
    })
    .map_err(at("Save imported solid"))
}

pub(crate) fn read_step(contents: &str) -> Result<Vec<ImportedBody>, String> {
    enable_kernel_fixes();
    let exchange = p21::parse(contents).map_err(at("Read STEP"))?;
    if let Some(id) = exchange.duplicates.first() {
        return Err(format!("STEP defines entity #{id} more than once."));
    }
    let read = topology::read_solids_with(&exchange, &KernelTrims);
    if let Some(failure) = read.failures.first() {
        return Err(format!(
            "Could not read STEP body #{}: {}",
            failure.item, failure.message
        ));
    }
    let structure = product::read(&exchange).map_err(at("Read STEP product structure"))?;
    let mut placements = placed_bodies(&structure).map_err(at("Place STEP bodies"))?;
    if placements.is_empty() && structure.occurrences.is_empty() && structure.maps.is_empty() {
        placements.extend(read.solids.iter().map(|solid| PlacedBody {
            entity: solid.item,
            transform: IDENTITY,
        }));
    }
    if placements.is_empty() {
        return Err("The STEP file contains no supported solid bodies.".into());
    }
    let solids: HashMap<_, _> = read
        .solids
        .into_iter()
        .map(|solid| (solid.item, solid))
        .collect();
    placements
        .into_iter()
        .map(|placement| {
            let solid = solids
                .get(&placement.entity)
                .ok_or_else(|| format!("Could not resolve STEP body #{}.", placement.entity))?;
            if solid.sheet {
                return Err(format!(
                    "STEP body #{} is an open surface. Import requires closed solids.",
                    solid.item
                ));
            }
            let (body, _) =
                Body::from_record(&solid.brep, false).map_err(at("Build STEP solid"))?;
            if placement.transform != IDENTITY {
                body.transform(&placement.transform)
                    .map_err(at("Place STEP solid"))?;
            }
            if body.solid_count().map_err(at("Count STEP solids"))? != 1 {
                return Err(format!(
                    "STEP body #{} must be one connected solid.",
                    solid.item
                ));
            }
            let (record, _) = body.to_record().map_err(at("Record STEP solid"))?;
            // Check the same record the browser will replay before replacing its open document.
            ModelBody::from_import(1, &record)?
                .solid
                .mesh()
                .map_err(at("Display STEP solid"))?;
            Ok(ImportedBody {
                name: solid.name.clone(),
                record,
            })
        })
        .collect()
}

struct KernelTrims;

impl Trims for KernelTrims {
    fn trims(&self, face: &TrimFace<'_>) -> Result<Vec<Vec<Curve2>>, String> {
        let loops = face
            .loops
            .iter()
            .map(|edges| {
                edges
                    .iter()
                    .map(|usage| {
                        let edge = &face.edges[usage.edge as usize];
                        EdgeUse {
                            edge: usage.edge,
                            curve: edge.nurbs.unwrap_or(edge.curve),
                            interval: edge.interval,
                            forward: usage.forward,
                            tolerance: edge.tolerance,
                            given: usage.pcurve.as_ref(),
                        }
                    })
                    .collect()
            })
            .collect::<Vec<_>>();
        pcurves_within(
            face.nurbs.unwrap_or(face.surface),
            &loops,
            face.tolerance,
            Some(face.domain),
        )
        .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use solidcore_record::{Plane, Vec3};
    use solidcore_step::write::product::{ExportBody, ExportProduct, Header, products};

    use super::*;
    use crate::primitive::{PrimitiveShape, build};

    #[test]
    fn native_body_keeps_f64_bits_including_signed_zero() {
        let (body, _) = build(
            Plane::XY,
            Vec3::new(0.0, 0.0, 0.0),
            PrimitiveShape::Box {
                length: 10.0,
                width: 8.0,
                height: 4.0,
            },
        )
        .unwrap();
        let (mut record, _) = body.to_record().unwrap();
        let vertex = record
            .vertices
            .iter_mut()
            .find(|vertex| vertex.point[2] == 0.0)
            .unwrap();
        vertex.point[2] = -0.0;
        record.tolerance = f64::from_bits(record.tolerance.to_bits() + 1);
        let coordinates = |record: &Brep| {
            record
                .vertices
                .iter()
                .map(|vertex| vertex.point.map(f64::to_bits))
                .collect::<Vec<_>>()
        };
        let positions = coordinates(&record);
        let tolerance = record.tolerance.to_bits();
        let bytes = encode_record(record).unwrap();
        let restored = native::decode(&bytes).unwrap().solid;
        assert_eq!(coordinates(&restored), positions);
        assert_eq!(restored.tolerance.to_bits(), tolerance);
    }

    #[test]
    fn repeated_step_occurrences_keep_their_placements() {
        let (body, _) = build(
            Plane::XY,
            Vec3::new(0.0, 0.0, 0.0),
            PrimitiveShape::Box {
                length: 10.0,
                width: 8.0,
                height: 4.0,
            },
        )
        .unwrap();
        let (record, _) = body.to_record().unwrap();
        let mut translated = IDENTITY;
        translated[3][0] = 30.0;
        translated[3][1] = -12.0;
        let tree = [
            ExportProduct {
                name: "Assembly".into(),
                bodies: vec![],
                children: vec![
                    (1, IDENTITY, "First".into()),
                    (1, translated, "Second".into()),
                ],
            },
            ExportProduct {
                name: "Part".into(),
                bodies: vec![ExportBody {
                    name: "Plate".into(),
                    record: &record,
                    color: None,
                    faces: vec![],
                    layer: String::new(),
                }],
                children: vec![],
            },
        ];
        let imported = read_step(&products(&tree, 0, &Header::default()).unwrap()).unwrap();
        assert_eq!(imported.len(), 2);
        assert!(imported.iter().all(|body| body.name == "Plate"));
        let bounds: Vec<_> = imported
            .iter()
            .map(|imported| {
                let (body, _) = Body::from_record(&imported.record, true).unwrap();
                body.bounds().unwrap()
            })
            .collect();
        let shift = [30.0, -12.0, 0.0];
        for (axis, delta) in shift.into_iter().enumerate() {
            assert!((bounds[1].0[axis] - bounds[0].0[axis] - delta).abs() < 1e-6);
            assert!((bounds[1].1[axis] - bounds[0].1[axis] - delta).abs() < 1e-6);
        }
    }
}
