//! Convert to Body: solids made from a closed triangle mesh.

use std::collections::HashMap;

use solidcore::math::Vec3;
use solidcore::mesh_reconstruction::{ReconstructionKind, reconstruct};
use solidcore::{SolidError, geom::step_matrix::Matrix4};
use solidcore_ops::Body;
use solidcore_record::brep::Brep;

use crate::model::{at, new_kernel};
use crate::timeline::ModelBody;

/// The most triangles of a mesh that becomes a body. The kernel takes more, but keeps large
/// meshes as bodies with a face for every triangle.
const MAX_TRIANGLES: usize = 50_000;

/// How far a chord of the mesh may be from the round wall it stands for, in millimeters. The
/// vertices are on the wall itself, so this is not how exact the wall is: it lets coarse meshes be
/// recognized.
const TOLERANCE: f64 = 0.1;

/// The solids a mesh became.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
#[derive(Debug)]
pub(crate) struct ConvertedMesh {
    pub records: Vec<Brep>,
    /// The solids with a flat face wherever the mesh had one, as their planes and cylinders were
    /// not recognized.
    pub faceted: usize,
    pub faces: usize,
}

/// A connected part of a mesh, which is the outside of a solid or a cavity in one.
struct Shell {
    triangles: Vec<[u32; 3]>,
    volume: f64,
    min: Vec3,
    max: Vec3,
}

impl Shell {
    fn flip(&mut self) {
        self.volume = -self.volume;
        for triangle in &mut self.triangles {
            triangle.swap(1, 2);
        }
    }
}

/// The solids of a mesh whose vertices are `positions` times `scale`, placed by the rigid
/// `placement`.
pub(crate) fn convert_mesh(
    positions: &[Vec3],
    triangles: &[[u32; 3]],
    scale: f64,
    placement: &Matrix4,
) -> Result<ConvertedMesh, String> {
    if triangles.is_empty() {
        return Err("The mesh has no triangles.".into());
    }
    if triangles.len() > MAX_TRIANGLES {
        return Err(format!(
            "The mesh has {} triangles; at most {MAX_TRIANGLES} can become a body.",
            triangles.len()
        ));
    }
    if triangles
        .iter()
        .flatten()
        .any(|&i| i as usize >= positions.len())
    {
        return Err("The mesh refers to a missing vertex.".into());
    }
    // The mesh is read in its own frame, where the numbers of its file are the most exact.
    let positions: Vec<Vec3> = positions.iter().map(|&p| p * scale).collect();
    let mut converted = ConvertedMesh {
        records: Vec::new(),
        faceted: 0,
        faces: 0,
    };
    for solid in solids(shells(&positions, triangles), &positions) {
        let (points, solid) = compact(&positions, &solid);
        let made = reconstruct(&mut new_kernel(), &points, &solid, TOLERANCE).map_err(refusal)?;
        let body = Body::from_kernel(made.body);
        body.transform(placement).map_err(at("Place the body"))?;
        let (record, _) = body.to_record().map_err(at("Record the body"))?;
        // Check the same record that the timeline will replay.
        ModelBody::from_import(1, &record)?
            .solid
            .mesh()
            .map_err(at("Display the body"))?;
        converted.faces += record.faces.len();
        converted.faceted += usize::from(made.kind == ReconstructionKind::Faceted);
        converted.records.push(record);
    }
    Ok(converted)
}

fn refusal(error: SolidError) -> String {
    match error {
        SolidError::MeshTopology {
            open,
            nonmanifold,
            inconsistent,
            ..
        } => {
            let edges = |count: usize, kind: &str| {
                format!("{count} {kind} edge{}", if count == 1 { "" } else { "s" })
            };
            if open > 0 {
                format!("The mesh is not closed: it has {}.", edges(open, "free"))
            } else {
                format!(
                    "The mesh does not bound a solid: it has {}.",
                    edges(nonmanifold + inconsistent, "faulty")
                )
            }
        }
        error => format!("Convert mesh: {error}"),
    }
}

/// The parts of a mesh that hold together by their edges. Parts that only touch at a vertex are
/// separate solids.
fn shells(positions: &[Vec3], triangles: &[[u32; 3]]) -> Vec<Shell> {
    fn root(parents: &mut [usize], mut i: usize) -> usize {
        while parents[i] != i {
            parents[i] = parents[parents[i]];
            i = parents[i];
        }
        i
    }
    let mut parents: Vec<usize> = (0..triangles.len()).collect();
    let mut edges = HashMap::new();
    for (index, &[a, b, c]) in triangles.iter().enumerate() {
        for (a, b) in [(a, b), (b, c), (c, a)] {
            let other = *edges.entry((a.min(b), a.max(b))).or_insert(index);
            let (from, to) = (root(&mut parents, index), root(&mut parents, other));
            // The first triangle leads, so the order of the solids is that of the file.
            parents[from.max(to)] = from.min(to);
        }
    }
    let mut found = HashMap::new();
    let mut shells: Vec<Shell> = Vec::new();
    for (index, triangle) in triangles.iter().enumerate() {
        let corners = triangle.map(|i| positions[i as usize]);
        let shell = *found.entry(root(&mut parents, index)).or_insert_with(|| {
            shells.push(Shell {
                triangles: Vec::new(),
                volume: 0.0,
                min: corners[0],
                max: corners[0],
            });
            shells.len() - 1
        });
        let shell = &mut shells[shell];
        // Measured from a point of the shell, so that a far mesh loses no digits.
        let from = positions[shell.triangles.first().unwrap_or(triangle)[0] as usize];
        let [a, b, c] = corners.map(|p| p - from);
        shell.volume += a.dot(b.cross(c)) / 6.0;
        shell.triangles.push(*triangle);
        for p in corners {
            shell.min = Vec3::new(
                shell.min.x.min(p.x),
                shell.min.y.min(p.y),
                shell.min.z.min(p.z),
            );
            shell.max = Vec3::new(
                shell.max.x.max(p.x),
                shell.max.y.max(p.y),
                shell.max.z.max(p.z),
            );
        }
    }
    shells
}

/// The triangles of each solid, facing out: a shell with the cavities in it. A shell that faces in
/// and lies in no other is a solid that the file has inside out.
fn solids(mut shells: Vec<Shell>, positions: &[Vec3]) -> Vec<Vec<[u32; 3]>> {
    if shells.iter().map(|shell| shell.volume).sum::<f64>() < 0.0 {
        shells.iter_mut().for_each(Shell::flip);
    }
    let (outer, inner): (Vec<Shell>, Vec<Shell>) =
        shells.into_iter().partition(|shell| shell.volume >= 0.0);
    let (mut cavities, mut turned) = (Vec::new(), Vec::new());
    for mut shell in inner {
        let around = outer
            .iter()
            .enumerate()
            .filter(|(_, other)| other.volume > -shell.volume && holds(other, &shell, positions))
            .min_by(|(_, a), (_, b)| a.volume.total_cmp(&b.volume))
            .map(|(index, _)| index);
        if let Some(index) = around {
            cavities.push((index, shell.triangles));
        } else {
            shell.flip();
            turned.push(shell);
        }
    }
    let mut solids: Vec<_> = outer
        .into_iter()
        .chain(turned)
        .map(|shell| shell.triangles)
        .collect();
    for (index, cavity) in cavities {
        solids[index].extend(cavity);
    }
    solids
}

/// Whether `inner` lies in `outer`, by how much of the view from a point of it `outer` fills.
fn holds(outer: &Shell, inner: &Shell, positions: &[Vec3]) -> bool {
    let boxed = [
        (outer.min.x, inner.min.x, inner.max.x, outer.max.x),
        (outer.min.y, inner.min.y, inner.max.y, outer.max.y),
        (outer.min.z, inner.min.z, inner.max.z, outer.max.z),
    ]
    .into_iter()
    .all(|(from, low, high, to)| from <= low && high <= to);
    if !boxed {
        return false;
    }
    let eye = positions[inner.triangles[0][0] as usize];
    let angle: f64 = outer
        .triangles
        .iter()
        .map(|triangle| {
            let [a, b, c] = triangle.map(|i| positions[i as usize] - eye);
            let (la, lb, lc) = (a.length(), b.length(), c.length());
            let below = la * lb * lc + a.dot(b) * lc + b.dot(c) * la + c.dot(a) * lb;
            2.0 * a.dot(b.cross(c)).atan2(below)
        })
        .sum();
    angle > 2.0 * std::f64::consts::PI
}

/// `triangles` with only the vertices they use.
fn compact(positions: &[Vec3], triangles: &[[u32; 3]]) -> (Vec<Vec3>, Vec<[u32; 3]>) {
    let mut kept = HashMap::new();
    let mut points = Vec::new();
    let triangles = triangles
        .iter()
        .map(|triangle| {
            triangle.map(|i| {
                *kept.entry(i).or_insert_with(|| {
                    points.push(positions[i as usize]);
                    points.len() as u32 - 1
                })
            })
        })
        .collect();
    (points, triangles)
}

#[cfg(test)]
mod tests {
    use solidcore::geom::step_matrix::IDENTITY;
    use solidcore_ops::boolean::boolean;
    use solidcore_ops::{BooleanOp, make_box, make_cylinder, make_sphere};
    use solidcore_record::brep::Surface;
    use solidcore_tess::{MeshSpec, mesh};

    use super::*;
    use crate::fillet::{FilletCornerType, FilletParameters};
    use crate::step_import::encode_record;
    use crate::timeline::{FilletEdge, FilletStep, Part, Step, edge_arc_center};

    type Triangles = (Vec<Vec3>, Vec<[u32; 3]>);

    fn combined(a: Body, b: Body, operation: BooleanOp) -> Body {
        boolean(a, b, operation).unwrap().unwrap()
    }

    /// A 50 x 50 x 10 plate with four holes.
    fn plate() -> Body {
        [
            (-15.0, -15.0, 1.7),
            (15.0, -15.0, 3.0),
            (-15.0, 15.0, 4.25),
            (15.0, 15.0, 6.0),
        ]
        .into_iter()
        .fold(
            make_box([-25.0, -25.0, 0.0], [50.0, 50.0, 10.0]).unwrap(),
            |body, (x, y, radius)| {
                let hole = make_cylinder([x, y, -1.0], radius, 12.0).unwrap();
                combined(body, hole, BooleanOp::Subtract)
            },
        )
    }

    /// The plate with a round boss on it: twelve faces.
    fn bossed_plate() -> Body {
        let boss = make_cylinder([0.0, 0.0, 5.0], 8.0, 20.0).unwrap();
        combined(plate(), boss, BooleanOp::Union)
    }

    /// The triangles of `body`, with the precision that an STL file has.
    fn triangles(body: &Body, chord: f64) -> Triangles {
        let (record, _) = body.to_record().unwrap();
        let (plan, _) = mesh(&record, &MeshSpec::chord(chord), 50.0, None).unwrap();
        let (mesh, _) = plan.welded().unwrap();
        let single = |value: f64| f64::from(value as f32);
        (
            mesh.positions
                .iter()
                .map(|p| Vec3::new(single(p.x), single(p.y), single(p.z)))
                .collect(),
            mesh.triangles.iter().map(|t| t.map(|i| i as u32)).collect(),
        )
    }

    fn convert((positions, triangles): &Triangles) -> Result<ConvertedMesh, String> {
        convert_mesh(positions, triangles, 1.0, &IDENTITY)
    }

    fn cube(from: f64, size: f64, inward: bool) -> Triangles {
        let (points, mut faces) = triangles(&make_box([from; 3], [size; 3]).unwrap(), 0.1);
        if inward {
            faces.iter_mut().for_each(|t| t.swap(1, 2));
        }
        (points, faces)
    }

    fn joined(parts: &[Triangles]) -> Triangles {
        let mut all = (Vec::new(), Vec::new());
        for (points, faces) in parts {
            let start = all.0.len() as u32;
            all.0.extend(points);
            all.1.extend(faces.iter().map(|t| t.map(|i| i + start)));
        }
        all
    }

    fn volume(record: &Brep) -> f64 {
        let (body, _) = Body::from_record(record, false).unwrap();
        body.volume(1e-8).unwrap()
    }

    /// The timeline replaying the records, as the browser does.
    fn imported(converted: ConvertedMesh) -> Part {
        let records: Vec<_> = converted
            .records
            .into_iter()
            .map(|record| encode_record(record).unwrap())
            .collect();
        Part::build(vec![Step::NativeImport {
            id: 1,
            count: records.len(),
            records,
        }])
        .unwrap()
    }

    #[test]
    fn a_plate_becomes_an_exact_body_that_takes_a_fillet() {
        // The coarse mesh has chords 0.05 mm off the round walls.
        let mesh = triangles(&bossed_plate(), 0.05);
        // Twice the size, turned about X so that Z points along Y, and moved.
        let placement = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, -1.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [100.0, 0.0, 5.0, 1.0],
        ];
        let converted = convert_mesh(&mesh.0, &mesh.1, 2.0, &placement).unwrap();
        assert_eq!(converted.records.len(), 1);
        assert_eq!((converted.faceted, converted.faces), (0, 12));
        let mut radii: Vec<f64> = converted.records[0]
            .faces
            .iter()
            .filter_map(|face| match face.surface {
                Surface::Cylinder { radius, .. } => Some(radius),
                _ => None,
            })
            .collect();
        radii.sort_by(f64::total_cmp);
        for (radius, expected) in radii.iter().zip([3.4, 6.0, 8.5, 12.0, 16.0]) {
            assert!((radius - expected).abs() < 1e-5, "{radii:?}");
        }
        assert_eq!(radii.len(), 5);

        let mut part = imported(converted);
        let body = part.body(1).unwrap();
        let sharp = body.solid.volume().unwrap();
        let expected = 8.0 * bossed_plate().volume(1e-8).unwrap();
        assert!((sharp - expected).abs() < 1e-5 * expected);
        let (record, _) = body.solid.body.to_record().unwrap();
        // The rim of the boss, 25 mm above the bottom of the plate before it was placed.
        let rim = record
            .edges
            .iter()
            .position(|edge| {
                edge_arc_center(edge).is_some_and(|center| {
                    let center = Vec3::from([center.x, center.y, center.z]);
                    center.distance(Vec3::new(100.0, 50.0, 5.0)) < 1e-4
                })
            })
            .unwrap();
        let edge = body.edge_keys(&record)[rim].clone().unwrap();
        part.apply_step(Step::Fillet(FilletStep {
            id: 2,
            edges: vec![FilletEdge { body: 1, edge }],
            parameters: FilletParameters::Constant { radius: 2.0 },
            tangent_chain: false,
            corner_type: FilletCornerType::RollingBall,
        }))
        .unwrap();
        let rounded = part.body(1).unwrap();
        assert!(rounded.solid.body.is_manifold_solid().unwrap());
        assert!(rounded.solid.volume().unwrap() < sharp - 10.0);
        let (record, _) = rounded.solid.body.to_record().unwrap();
        assert_eq!(record.faces.len(), 13);
    }

    #[test]
    fn a_dimple_leaves_flat_faces() {
        let sphere = make_sphere([0.0, 0.0, 12.0], 8.0).unwrap();
        let body = combined(plate(), sphere, BooleanOp::Subtract);
        let mesh = triangles(&body, 0.2);
        let converted = convert(&mesh).unwrap();
        assert_eq!((converted.records.len(), converted.faceted), (1, 1));
        assert!(converted.faces > 100, "{}", converted.faces);
        let solid = volume(&converted.records[0]);
        let expected = body.volume(1e-8).unwrap();
        assert!((solid - expected).abs() < 0.01 * expected);
        assert_eq!(imported(converted).bodies.len(), 1);
    }

    #[test]
    fn separate_solids_become_bodies_and_cavities_stay_in_theirs() {
        let volumes = |mesh: &Triangles| -> Vec<f64> {
            let converted = convert(mesh).unwrap();
            assert_eq!(converted.faceted, 0);
            converted.records.iter().map(volume).collect()
        };
        let close = |found: &[f64], expected: &[f64]| {
            assert_eq!(found.len(), expected.len(), "{found:?}");
            for (found, expected) in found.iter().zip(expected) {
                assert!((found - expected).abs() < 1e-6, "{found} {expected}");
            }
        };
        let (big, hollow, far) = (
            cube(0.0, 10.0, false),
            cube(2.0, 4.0, true),
            cube(50.0, 3.0, false),
        );
        close(
            &volumes(&joined(&[hollow.clone(), big.clone(), far.clone()])),
            &[936.0, 27.0],
        );
        // One solid that the file has inside out, alone and beside others.
        close(&volumes(&cube(0.0, 2.0, true)), &[8.0]);
        close(
            &volumes(&joined(&[big, cube(20.0, 2.0, true)])),
            &[1000.0, 8.0],
        );
        // All of it inside out, with its cavity.
        let mut turned = joined(&[cube(0.0, 10.0, false), hollow]);
        turned.1.iter_mut().for_each(|t| t.swap(1, 2));
        close(&volumes(&turned), &[936.0]);
        // A solid in the cavity of another.
        let nested = joined(&[
            cube(0.0, 10.0, false),
            cube(1.0, 8.0, true),
            cube(4.0, 1.0, false),
        ]);
        close(&volumes(&nested), &[488.0, 1.0]);
        let part = imported(convert(&nested).unwrap());
        assert_eq!(part.bodies.len(), 2);
    }

    #[test]
    fn refuses_what_bounds_no_solid() {
        let (points, mut faces) = cube(0.0, 10.0, false);
        faces.pop();
        assert_eq!(
            convert(&(points.clone(), faces)).unwrap_err(),
            "The mesh is not closed: it has 3 free edges."
        );
        assert_eq!(
            convert(&(points.clone(), vec![[0, 1, 2]; MAX_TRIANGLES + 1])).unwrap_err(),
            "The mesh has 50001 triangles; at most 50000 can become a body."
        );
        assert_eq!(
            convert(&(points.clone(), vec![[0, 1, 99]])).unwrap_err(),
            "The mesh refers to a missing vertex."
        );
        assert_eq!(
            convert(&(points, Vec::new())).unwrap_err(),
            "The mesh has no triangles."
        );
    }
}
