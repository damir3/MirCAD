use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, PoisonError};

use solidcore::geom::step_matrix::{
    IDENTITY, Matrix4, concat, frame_matrix, inverse, operator_matrix,
};
use solidcore_ops::pcurve::{EdgeUse, TrimFace, Trims, pcurves_within};
use solidcore_ops::{Body, PlacedBody, placed_bodies};
use solidcore_record::{
    brep::{Brep, Curve2, Surface, envelope},
    native,
    step::geom::Placement,
    step::product::{self, Frame, Occurrence, ProductStructure, Transformation},
};
use solidcore_step::{p21, topology};

use crate::model::{at, enable_kernel_fixes};
use crate::timeline::{ModelBody, surface_parts};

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

/// The share of a STEP read that reading faces takes; building and checking the bodies takes
/// the rest.
const READ_SHARE: f64 = 0.25;

/// How far a STEP read has come: `report` gets the percent done each time it rises.
/// The kernel may read faces on several threads, so it is shared between them.
pub(crate) struct Progress<'a> {
    report: Option<&'a (dyn Fn(u32) + Sync)>,
    percent: Mutex<u32>,
}

impl<'a> Progress<'a> {
    pub(crate) fn new(report: &'a (dyn Fn(u32) + Sync)) -> Self {
        Self {
            report: Some(report),
            percent: Mutex::new(0),
        }
    }

    pub(crate) fn none() -> Self {
        Self {
            report: None,
            percent: Mutex::new(0),
        }
    }

    fn set(&self, done: f64) {
        let percent = (done.clamp(0.0, 1.0) * 100.0) as u32;
        // Held while reporting, so that the percents arrive in order.
        let mut reached = self.percent.lock().unwrap_or_else(PoisonError::into_inner);
        if percent > *reached {
            *reached = percent;
            if let Some(report) = self.report {
                report(percent);
            }
        }
    }

    /// The share `done` of `total` faces read. A solid read again at a finer tolerance counts its
    /// faces twice, so reading stays within its share.
    fn read(&self, done: usize, total: usize) {
        self.set(READ_SHARE * done.min(total) as f64 / total.max(1) as f64);
    }

    /// The share `done` of `total` of building bodies.
    fn built(&self, done: usize, total: usize) {
        self.set(READ_SHARE + (1.0 - READ_SHARE) * done as f64 / total.max(1) as f64);
    }
}

/// The solids, the open surfaces and the product structure of a STEP file.
struct StepFile {
    solids: HashMap<u64, topology::Solid>,
    structure: ProductStructure,
}

fn read_file(contents: &str, progress: &Progress) -> Result<StepFile, String> {
    enable_kernel_fixes();
    let exchange = p21::parse(contents).map_err(at("Read STEP"))?;
    if let Some(id) = exchange.duplicates.first() {
        return Err(format!("STEP defines entity #{id} more than once."));
    }
    let faces = exchange
        .entities
        .values()
        .filter(|entity| entity.name() == "ADVANCED_FACE")
        .count();
    let trims = KernelTrims {
        progress,
        faces,
        done: AtomicUsize::new(0),
    };
    let read = topology::read_solids_with(&exchange, &trims);
    if let Some(failure) = read.failures.first() {
        return Err(format!(
            "Could not read STEP body #{}: {}",
            failure.item, failure.message
        ));
    }
    let structure = product::read(&exchange).map_err(at("Read STEP product structure"))?;
    let solids = read
        .solids
        .into_iter()
        .map(|solid| (solid.item, solid))
        .collect();
    Ok(StepFile { solids, structure })
}

/// One STEP body as a checked record, placed by `transform`: a solid, or each of the connected
/// surfaces of an open one.
fn imported_bodies(
    file: &StepFile,
    entity: u64,
    transform: &Matrix4,
) -> Result<Vec<ImportedBody>, String> {
    let solid = file
        .solids
        .get(&entity)
        .ok_or_else(|| format!("Could not resolve STEP body #{entity}."))?;
    let (body, _) = Body::from_record(&solid.brep, false).map_err(at("Build STEP body"))?;
    if *transform != IDENTITY {
        body.transform(transform).map_err(at("Place STEP body"))?;
    }
    let bodies = if solid.sheet {
        surface_parts(body)?
            .into_iter()
            .map(|(body, _)| body)
            .collect()
    } else {
        if body.solid_count().map_err(at("Count STEP solids"))? != 1 {
            return Err(format!(
                "STEP body #{} must be one connected solid.",
                solid.item
            ));
        }
        vec![body]
    };
    bodies
        .into_iter()
        .map(|body| {
            let (record, _) = body.to_record().map_err(at("Record STEP body"))?;
            // Check the same record the browser will replay before replacing its open document.
            ModelBody::from_import(1, &record)?
                .solid
                .mesh()
                .map_err(at("Display STEP body"))?;
            Ok(ImportedBody {
                name: solid.name.clone(),
                record,
            })
        })
        .collect()
}

pub(crate) fn read_step(contents: &str, progress: &Progress) -> Result<Vec<ImportedBody>, String> {
    flat_bodies(&read_file(contents, progress)?, progress)
}

/// What a STEP file opens as.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) enum StepDocument {
    Part(Vec<ImportedBody>),
    Assembly(StepAssembly),
}

/// A STEP file as an assembly of parts when it is one, else as one part's bodies.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) fn read_step_document(
    contents: &str,
    progress: &Progress,
) -> Result<StepDocument, String> {
    let file = read_file(contents, progress)?;
    Ok(match assembly_of(&file, progress)? {
        Some(assembly) => StepDocument::Assembly(assembly),
        None => StepDocument::Part(flat_bodies(&file, progress)?),
    })
}

/// How much more building a face on a surface of no closed form (a spline, a sweep…) takes than
/// one on a plane, cylinder, cone, sphere or torus, as measured on sample parts.
const CURVED_FACE_COST: usize = 60;

/// The share of all a read builds done so far, for `progress`, each body weighed by its faces.
struct Building<'a> {
    file: &'a StepFile,
    progress: &'a Progress<'a>,
    done: usize,
    total: usize,
}

impl<'a> Building<'a> {
    fn new<'b>(
        file: &'a StepFile,
        progress: &'a Progress<'a>,
        entities: impl Iterator<Item = &'b u64>,
    ) -> Self {
        let total = entities.map(|entity| Self::cost(file, *entity)).sum();
        Self {
            file,
            progress,
            done: 0,
            total,
        }
    }

    /// About how long building body `entity` takes.
    fn cost(file: &StepFile, entity: u64) -> usize {
        file.solids.get(&entity).map_or(0, |solid| {
            solid
                .brep
                .faces
                .iter()
                .map(|face| match face.surface {
                    Surface::Plane { .. }
                    | Surface::PlaneThrough { .. }
                    | Surface::Cylinder { .. }
                    | Surface::Cone { .. }
                    | Surface::Sphere { .. }
                    | Surface::Torus { .. } => 1,
                    _ => CURVED_FACE_COST,
                })
                .sum()
        })
    }

    /// Every body of `placed`.
    fn bodies(&mut self, placed: &[PlacedBody]) -> Result<Vec<ImportedBody>, String> {
        let mut bodies = Vec::with_capacity(placed.len());
        for PlacedBody { entity, transform } in placed {
            bodies.extend(imported_bodies(self.file, *entity, transform)?);
            self.done += Self::cost(self.file, *entity);
            self.progress.built(self.done, self.total);
        }
        Ok(bodies)
    }
}

/// Every body of a file placed in its world frame.
fn flat_bodies(file: &StepFile, progress: &Progress) -> Result<Vec<ImportedBody>, String> {
    let structure = &file.structure;
    let mut placements = placed_bodies(structure).map_err(at("Place STEP bodies"))?;
    if placements.is_empty() && structure.occurrences.is_empty() && structure.maps.is_empty() {
        let mut entities = file.solids.keys().copied().collect::<Vec<_>>();
        entities.sort_unstable();
        placements.extend(entities.into_iter().map(|entity| PlacedBody {
            entity,
            transform: IDENTITY,
        }));
    }
    if placements.is_empty() {
        return Err("The STEP file contains no supported bodies.".into());
    }
    let mut building = Building::new(
        file,
        progress,
        placements.iter().map(|placement| &placement.entity),
    );
    building.bodies(&placements)
}

/// A part of a STEP assembly: a product with bodies of its own, in its own frame.
pub(crate) struct StepPart {
    pub name: String,
    pub bodies: Vec<ImportedBody>,
}

/// A STEP assembly flattened to one level: its parts, and each use of one placed in the file's
/// world frame by a rigid matrix in the kernel's convention.
pub(crate) struct StepAssembly {
    pub parts: Vec<StepPart>,
    pub components: Vec<(usize, Matrix4)>,
}

#[cfg(test)]
fn read_step_assembly(contents: &str) -> Result<Option<StepAssembly>, String> {
    let progress = Progress::none();
    assembly_of(&read_file(contents, &progress)?, &progress)
}

/// The parts and components of a STEP assembly, or `None` for a file that is one part (or that
/// places a part other than rigidly), which opens as one part.
fn assembly_of(file: &StepFile, progress: &Progress) -> Result<Option<StepAssembly>, String> {
    let structure = &file.structure;
    if structure.occurrences.is_empty() {
        return Ok(None);
    }
    // Each definition's own bodies, in its frame: the structure with it as the only root and no
    // occurrences, so the walk places its mapped items and nothing below it.
    let mut parts = Vec::new();
    let mut part_of = HashMap::new();
    let alone = ProductStructure {
        occurrences: Vec::new(),
        roots: Vec::new(),
        ..structure.clone()
    };
    let mut definitions = Vec::new();
    for (index, definition) in structure.definitions.iter().enumerate() {
        let own = ProductStructure {
            roots: vec![index],
            ..alone.clone()
        };
        let placed = placed_bodies(&own).map_err(at("Place STEP bodies"))?;
        if !placed.is_empty() {
            definitions.push((index, definition, placed));
        }
    }
    let mut building = Building::new(
        file,
        progress,
        definitions
            .iter()
            .flat_map(|(_, _, placed)| placed.iter().map(|body| &body.entity)),
    );
    for (index, definition, placed) in definitions {
        let bodies = building.bodies(&placed)?;
        let name = structure
            .products
            .get(definition.product)
            .map(|product| product.name.trim().to_string())
            .unwrap_or_default();
        part_of.insert(index, parts.len());
        parts.push(StepPart { name, bodies });
    }
    let instances = structure.instances().map_err(at("Read STEP assembly"))?;
    let mut world = Vec::with_capacity(instances.len());
    let mut components = Vec::new();
    for instance in &instances {
        let placed = match (instance.occurrence, instance.parent) {
            (Some(occurrence), Some(parent)) => {
                let occurrence = &structure.occurrences[occurrence];
                let local = occurrence_matrix(structure, occurrence)?;
                concat(&local, &world[parent])
            }
            _ => IDENTITY,
        };
        world.push(placed);
        if let Some(&part) = part_of.get(&instance.definition) {
            if !rigid(&placed) {
                return Ok(None);
            }
            components.push((part, placed));
        }
    }
    Ok((components.len() > 1).then_some(StepAssembly { parts, components }))
}

/// Whether a matrix only turns and moves.
fn rigid(matrix: &Matrix4) -> bool {
    let axes = [0, 1, 2].map(|row| [matrix[row][0], matrix[row][1], matrix[row][2]]);
    let dot = |a: [f64; 3], b: [f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let orthonormal = (0..3).all(|i| {
        (0..3).all(|j| (dot(axes[i], axes[j]) - f64::from(u8::from(i == j))).abs() < 1e-6)
    });
    let [x, y, z] = axes;
    let cross = [
        x[1] * y[2] - x[2] * y[1],
        x[2] * y[0] - x[0] * y[2],
        x[0] * y[1] - x[1] * y[0],
    ];
    orthonormal
        && dot(cross, z) > 0.0
        && matrix[0][3] == 0.0
        && matrix[1][3] == 0.0
        && matrix[2][3] == 0.0
}

/// Where an occurrence places its child in its parent, as solidcore's walk does.
fn occurrence_matrix(
    structure: &ProductStructure,
    occurrence: &Occurrence,
) -> Result<Matrix4, String> {
    let Some(&link) = occurrence.placements.first() else {
        return Ok(IDENTITY);
    };
    let link = structure
        .links
        .get(link)
        .ok_or_else(|| format!("Missing STEP placement #{link}."))?;
    let Some(transformation) = &link.transformation else {
        return Ok(IDENTITY);
    };
    match transformation {
        Transformation::Frame(value) => frame(value),
        Transformation::Items { item_1, item_2, .. } => {
            let child = representation_closure(structure, occurrence.child);
            let first = frame(item_1)?;
            let second = frame(item_2)?;
            let child_is_first = child.contains(&link.rep_1) || !child.contains(&link.rep_2);
            let (from, to) = if child_is_first {
                (&first, &second)
            } else {
                (&second, &first)
            };
            let inverse_from = inverse(from)
                .ok_or_else(|| format!("Singular STEP placement #{}.", link.entity))?;
            Ok(concat(&inverse_from, to))
        }
    }
}

/// The representations a definition's shape reaches through plain relationships.
fn representation_closure(structure: &ProductStructure, definition: usize) -> Vec<usize> {
    let Some(definition) = structure.definitions.get(definition) else {
        return Vec::new();
    };
    let mut seen = Vec::new();
    let mut stack = definition.shapes.clone();
    while let Some(representation) = stack.pop() {
        if seen.contains(&representation) {
            continue;
        }
        seen.push(representation);
        for link in structure
            .links
            .iter()
            .filter(|link| link.transformation.is_none())
        {
            if link.rep_1 == representation {
                stack.push(link.rep_2);
            } else if link.rep_2 == representation {
                stack.push(link.rep_1);
            }
        }
    }
    seen
}

fn frame(value: &Frame) -> Result<Matrix4, String> {
    match value {
        Frame::Placement(Placement {
            origin,
            axis,
            ref_direction,
        }) => frame_matrix(*origin, *axis, *ref_direction)
            .ok_or_else(|| "Degenerate STEP placement.".to_string()),
        Frame::Operator(operator) => operator_matrix(
            operator.axis1,
            operator.axis2,
            operator.axis3,
            operator.origin,
            operator.scale,
            operator.scale2,
            operator.scale3,
        )
        .ok_or_else(|| "Degenerate STEP transformation.".to_string()),
    }
}

mod trims;

struct KernelTrims<'a> {
    progress: &'a Progress<'a>,
    /// The faces of the file, and how many have been trimmed.
    faces: usize,
    done: AtomicUsize,
}

impl Trims for KernelTrims<'_> {
    fn trims(&self, face: &TrimFace<'_>) -> Result<Vec<Vec<Curve2>>, String> {
        let done = self.done.fetch_add(1, Ordering::Relaxed) + 1;
        self.progress.read(done, self.faces);
        let mut loops = face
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
        let surface = face.nurbs.unwrap_or(face.surface);
        let domain = Some(face.domain);
        let result = pcurves_within(surface, &loops, face.tolerance, domain);
        if matches!(result, Err(solidcore_ops::pcurve::Error::Failed(_)))
            && let Some(fitted) = trims::fit_missing(face)
        {
            for usage in loops.iter_mut().flatten() {
                usage.given = usage.given.or(fitted[usage.edge as usize].as_ref());
            }
            // Let the kernel align and close the loops, including the original exact trims.
            return pcurves_within(surface, &loops, face.tolerance, domain)
                .map_err(|error| error.to_string());
        }
        result.map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use solidcore_record::{Plane, Vec3};
    use solidcore_step::write::product::{ExportBody, ExportProduct, Header, products};

    use super::*;
    use crate::primitive::{PrimitiveShape, build};

    const HALF_CAP: &str = include_str!("../tests/assets/half-cap.step");

    #[test]
    fn reading_reports_each_percent_it_reaches_once() {
        let percents = Mutex::new(Vec::new());
        let report = |percent| percents.lock().unwrap().push(percent);
        read_step(HALF_CAP, &Progress::new(&report)).unwrap();
        let percents = percents.into_inner().unwrap();
        assert!(
            percents.windows(2).all(|pair| pair[0] < pair[1]),
            "{percents:?}"
        );
        assert!(
            percents.iter().any(|&percent| percent > 0 && percent <= 25),
            "{percents:?}"
        );
        assert_eq!(percents.last(), Some(&100));
    }

    #[test]
    fn imports_a_spherical_cap_with_a_non_axial_circular_rim() {
        // Half of a radius-5 spherical cap above z = 4, with the sphere's axis along X.
        // Its semicircular rim has no closed-form trim on the sphere's NURBS form.
        let bodies = read_step(HALF_CAP, &Progress::none()).unwrap();
        assert_eq!(bodies.len(), 1);
        let (body, _) = Body::from_record(&bodies[0].record, false).unwrap();
        assert!(body.is_manifold_solid().unwrap());
        let expected = 7.0 * std::f64::consts::PI / 3.0;
        assert!((body.volume(1e-8).unwrap() - expected).abs() < 1e-5);
    }

    #[test]
    fn a_circular_rim_off_the_sphere_widens_its_edge_tolerance() {
        // The reader covers a rim 0.01 mm off the sphere with the edge's tolerance, as it does
        // the great circle about the sphere's axis that lies as far off.
        let off = |radius: &str| {
            HALF_CAP.replace(
                "SPHERICAL_SURFACE('',#8,5.)",
                &format!("SPHERICAL_SURFACE('',#8,{radius})"),
            )
        };
        let bodies = read_step(&off("5.01"), &Progress::none()).unwrap();
        let circles = bodies[0]
            .record
            .edges
            .iter()
            .filter(|edge| matches!(edge.curve, solidcore_record::brep::Curve::Circle { .. }))
            .collect::<Vec<_>>();
        assert_eq!(circles.len(), 2);
        assert!(circles.iter().all(|edge| edge.tolerance >= 0.01));
        // No edge's tolerance holds a rim 2 mm off.
        assert!(read_step(&off("7."), &Progress::none()).is_err());
    }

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
    fn open_surfaces_come_in_as_surfaces() {
        let sheet = |curves: serde_json::Value, id: u32| {
            serde_json::from_value(serde_json::json!({ "kind": "surface_extrusion", "id": id,
                "plane": { "axis": "XY", "offset": 0.0 }, "curves": curves, "depth": 5.0 }))
            .unwrap()
        };
        let line = |a: [f64; 2], b: [f64; 2]| {
            serde_json::json!({ "id": "Line",
                "segments": [{ "type": "line", "a": a, "b": b }] })
        };
        let part = crate::timeline::Part::build(vec![
            sheet(
                serde_json::json!([
                    line([0.0, 0.0], [10.0, 0.0]),
                    line([10.0, 0.0], [10.0, 6.0])
                ]),
                1,
            ),
            sheet(serde_json::json!([line([30.0, 0.0], [32.0, 0.0])]), 2),
        ])
        .unwrap();
        let bodies = read_step(&part.step().unwrap(), &Progress::none()).unwrap();
        assert_eq!(bodies.len(), 2);
        for (imported, area) in bodies.iter().zip([80.0, 10.0]) {
            let body = ModelBody::from_import(1, &imported.record).unwrap();
            assert_eq!(body.kind, crate::timeline::BodyKind::Surface);
            assert!((body.solid.body.area(1e-8).unwrap() - area).abs() < 1e-6);
            // Every face can be picked, and every open edge.
            assert!(body.face_keys().iter().all(Option::is_some));
            assert!(body.edge_keys(&imported.record).iter().all(Option::is_some));
        }

        // A surface model of two surfaces apart is two bodies, here beside another of one.
        let whole = part.step().unwrap();
        let together = join_surface_models(&whole);
        assert_ne!(together, whole);
        assert_eq!(read_step(&together, &Progress::none()).unwrap().len(), 3);
    }

    /// `contents` with the shell of its second surface model in the first one too.
    fn join_surface_models(contents: &str) -> String {
        const MODEL: &str = "SHELL_BASED_SURFACE_MODEL('";
        let shells: Vec<&str> = contents
            .match_indices(MODEL)
            .filter_map(|(at, _)| {
                let inside = &contents[at..];
                let from = inside.find('(').and_then(|at| {
                    let next = inside[at + 1..].find('(')?;
                    Some(at + next + 2)
                })?;
                let to = from + inside[from..].find(')')?;
                Some(&inside[from..to])
            })
            .collect();
        assert_eq!(shells.len(), 2, "{contents}");
        contents.replace(
            &format!("({})", shells[0]),
            &format!("({},{})", shells[0], shells[1]),
        )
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
                part_number: String::new(),
                revision: String::new(),
                name: "Assembly".into(),
                bodies: vec![],
                children: vec![
                    (1, IDENTITY, "First".into()),
                    (1, translated, "Second".into()),
                ],
            },
            ExportProduct {
                part_number: String::new(),
                revision: String::new(),
                name: "Part".into(),
                bodies: vec![ExportBody {
                    name: "Plate".into(),
                    record: &record,
                    color: None,
                    faces: vec![],
                    layer: String::new(),
                    material: None,
                }],
                children: vec![],
            },
        ];
        let imported = read_step(
            &products(&tree, 0, &Header::default()).unwrap(),
            &Progress::none(),
        )
        .unwrap();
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

    fn box_record(length: f64) -> Brep {
        let (body, _) = build(
            Plane::XY,
            Vec3::new(0.0, 0.0, 0.0),
            PrimitiveShape::Box {
                length,
                width: 8.0,
                height: 4.0,
            },
        )
        .unwrap();
        body.to_record().unwrap().0
    }

    fn moved(x: f64, y: f64, z: f64) -> Matrix4 {
        let mut matrix = IDENTITY;
        matrix[3] = [x, y, z, 1.0];
        matrix
    }

    #[test]
    fn one_import_operation_makes_a_body_of_each_solid() {
        use crate::timeline::{Part, Step};
        let records = [box_record(10.0), box_record(2.0)]
            .map(|record| encode_record(record).unwrap())
            .to_vec();
        let built = std::cell::Cell::new(0);
        let (part, failure) = Part::replay_reporting(
            vec![Step::NativeImport {
                id: 3,
                count: 2,
                records,
            }],
            &|| built.set(built.get() + 1),
        );
        assert_eq!(failure, None);
        assert_eq!(built.get(), 2);
        let part = part.unwrap();
        let ids = part.bodies.iter().map(|body| body.id).collect::<Vec<_>>();
        assert_eq!(ids, [3, (1 << 32) + 3 * (1 << 20)]);
    }

    #[test]
    fn a_step_assembly_reads_as_parts_placed_by_components() {
        let plate = box_record(10.0);
        let pin = box_record(2.0);
        // A quarter turn about Z, then a move: rows are the axes' images, then the origin.
        let turned = [
            [0.0, 1.0, 0.0, 0.0],
            [-1.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [5.0, 0.0, 0.0, 1.0],
        ];
        let body = |name: &str, record| ExportBody {
            name: name.into(),
            record,
            color: None,
            faces: vec![],
            layer: String::new(),
            material: None,
        };
        let tree = [
            ExportProduct {
                part_number: String::new(),
                revision: String::new(),
                name: "Machine".into(),
                bodies: vec![],
                children: vec![
                    (1, IDENTITY, "Base".into()),
                    (2, moved(100.0, 0.0, 0.0), "Arm".into()),
                ],
            },
            ExportProduct {
                part_number: String::new(),
                revision: String::new(),
                name: "Plate".into(),
                bodies: vec![body("Plate body", &plate)],
                children: vec![],
            },
            // A sub-assembly with a body of its own and two pins.
            ExportProduct {
                part_number: String::new(),
                revision: String::new(),
                name: "Arm".into(),
                bodies: vec![body("Arm body", &plate)],
                children: vec![
                    (3, turned, "Pin 1".into()),
                    (3, moved(0.0, 20.0, 0.0), "Pin 2".into()),
                ],
            },
            ExportProduct {
                part_number: String::new(),
                revision: String::new(),
                name: "Pin".into(),
                bodies: vec![body("Pin body", &pin)],
                children: vec![],
            },
        ];
        let text = products(&tree, 0, &Header::default()).unwrap();
        let assembly = read_step_assembly(&text).unwrap().expect("an assembly");
        let names = assembly
            .parts
            .iter()
            .map(|part| part.name.as_str())
            .collect::<Vec<_>>();
        assert_eq!(names.len(), 3, "{names:?}");
        for name in ["Plate", "Arm", "Pin"] {
            assert!(names.contains(&name), "{names:?}");
        }
        let part = |name: &str| names.iter().position(|entry| *entry == name).unwrap();
        assert!(assembly.parts.iter().all(|part| part.bodies.len() == 1));
        assert_eq!(assembly.parts[part("Pin")].bodies[0].name, "Pin body");
        // The sub-assembly is flattened: its pins are placed in the world.
        let mut placed = assembly
            .components
            .iter()
            .map(|(index, matrix)| (names[*index], matrix[3][0], matrix[3][1], matrix[0][1]))
            .collect::<Vec<_>>();
        placed.sort_by(|a, b| {
            a.0.cmp(b.0)
                .then(a.1.total_cmp(&b.1))
                .then(a.2.total_cmp(&b.2))
        });
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        let expected = [
            ("Arm", 100.0, 0.0, 0.0),
            ("Pin", 100.0, 20.0, 0.0),
            ("Pin", 105.0, 0.0, 1.0),
            ("Plate", 0.0, 0.0, 0.0),
        ];
        assert_eq!(placed.len(), expected.len(), "{placed:?}");
        for (found, wanted) in placed.iter().zip(expected) {
            assert!(
                found.0 == wanted.0
                    && close(found.1, wanted.1)
                    && close(found.2, wanted.2)
                    && close(found.3, wanted.3),
                "{placed:?}"
            );
        }
        // A part's body stays in the part's frame, where the box is built about the origin.
        let (body, _) =
            Body::from_record(&assembly.parts[part("Pin")].bodies[0].record, true).unwrap();
        let (min, max) = body.bounds().unwrap();
        assert!(close(min[0], -1.0) && close(max[0], 1.0), "{min:?} {max:?}");
    }

    #[test]
    fn a_single_part_is_no_assembly() {
        let plate = box_record(10.0);
        let single = [ExportProduct {
            part_number: String::new(),
            revision: String::new(),
            name: "Plate".into(),
            bodies: vec![ExportBody {
                name: "Plate".into(),
                record: &plate,
                color: None,
                faces: vec![],
                layer: String::new(),
                material: None,
            }],
            children: vec![],
        }];
        let text = products(&single, 0, &Header::default()).unwrap();
        assert!(read_step_assembly(&text).unwrap().is_none());
        // One use of one part is no assembly either.
        let once = [
            ExportProduct {
                part_number: String::new(),
                revision: String::new(),
                name: "Top".into(),
                bodies: vec![],
                children: vec![(1, moved(5.0, 0.0, 0.0), "Plate".into())],
            },
            ExportProduct {
                part_number: String::new(),
                revision: String::new(),
                name: "Plate".into(),
                bodies: vec![ExportBody {
                    name: "Plate".into(),
                    record: &plate,
                    color: None,
                    faces: vec![],
                    layer: String::new(),
                    material: None,
                }],
                children: vec![],
            },
        ];
        let text = products(&once, 0, &Header::default()).unwrap();
        assert!(read_step_assembly(&text).unwrap().is_none());
    }
}
