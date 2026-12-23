//! What Surface Analysis shows: a fine mesh with the curvature at each vertex, and how smoothly
//! faces meet along the edges they share.

use std::collections::HashMap;

use serde::Serialize;
use solidcore::curve::proximity::Overlap;
use solidcore::nurbs::b_spline_surface_n_lib::p2::OrientType;
use solidcore::query::continuity::{continuity_over, principal_curvatures};
use solidcore::topology::face::p2::faceuses;
use solidcore::topology::{Brep, EdgeId, FaceId, FaceuseId, edge, edgeuse::p1 as edge_use};
use solidcore::{Kernel, Vec3};
use solidcore_ops::Body;
use solidcore_ops::continuity::{ContinuityReport, ContinuityTolerances};
use solidcore_ops::order::Order;
use solidcore_tess::{Mesh, MeshTolerance};

use crate::model::{at, body_size, mesh_within, new_kernel};
use crate::timeline::{BodyId, BodyKind, Part, open_edges};

/// The most a facet turns. The stripes of Zebra follow the normals between the vertices, so
/// they need a finer mesh than the one on display.
const FACET_ANGLE: f64 = std::f64::consts::PI / 36.0;
/// Past this many vertices the mesh on display has to do.
const MOST_VERTICES: usize = 60_000;
/// Stands for a curvature that cannot be told.
pub(crate) const UNKNOWN: f32 = 1e30;

/// Points along each edge where the faces are compared.
const STATIONS: usize = 33;
/// How far apart the edges of two surfaces may run and still count as a seam (mm).
const SEAM_REACH: f64 = 0.1;
/// The panel judges the seams by its own tolerances. The kernel only asks to have some.
const TOLERANCES: ContinuityTolerances = ContinuityTolerances {
    gap_mm: 1e-2,
    angle_rad: 1e-3,
    curvature_per_mm: 1e-3,
    curvature_change_per_mm2: 1.0,
    curvature_change_rate_per_mm3: 1.0,
};

/// A mesh with the two principal curvatures at each vertex (1/mm), the larger first. They are
/// positive where the face bulges the way its normal looks. No two faces share a vertex.
pub(crate) struct CurvedMesh {
    pub(crate) mesh: Mesh,
    pub(crate) curvatures: Vec<[f32; 2]>,
}

/// Gives each face vertices of its own: curvature may jump where two faces meet.
fn separate_faces(mesh: &mut Mesh) -> Vec<u32> {
    let mut faces: Vec<Option<u32>> = vec![None; mesh.positions.len()];
    let mut copies: HashMap<(u32, u32), u32> = HashMap::new();
    for (triangle, &face) in mesh.triangles.iter_mut().zip(&mesh.tri_face) {
        for corner in triangle {
            let owner = &mut faces[*corner as usize];
            if owner.is_none() {
                *owner = Some(face);
            } else if *owner != Some(face) {
                *corner = *copies.entry((*corner, face)).or_insert_with(|| {
                    let (position, normal) = (
                        mesh.positions[*corner as usize],
                        mesh.normals[*corner as usize],
                    );
                    mesh.positions.push(position);
                    mesh.normals.push(normal);
                    faces.push(Some(face));
                    faces.len() as u32 - 1
                });
            }
        }
    }
    // A vertex of no triangle is not drawn, whichever face it is taken for.
    faces.into_iter().map(Option::unwrap_or_default).collect()
}

/// Takes the curvature at a pole or a tip from the vertices round it.
fn fill_unknown(mesh: &Mesh, curvatures: &mut [[f32; 2]]) {
    let unknown = |value: &[f32; 2]| value[0] >= UNKNOWN;
    if !curvatures.iter().any(unknown) {
        return;
    }
    let known = curvatures.to_vec();
    let mut sums: HashMap<u32, ([f64; 2], f64)> = HashMap::new();
    for triangle in &mesh.triangles {
        for &corner in triangle {
            if !unknown(&known[corner as usize]) {
                continue;
            }
            for &other in triangle {
                let value = known[other as usize];
                if !unknown(&value) {
                    let (sum, count) = sums.entry(corner).or_default();
                    sum[0] += f64::from(value[0]);
                    sum[1] += f64::from(value[1]);
                    *count += 1.0;
                }
            }
        }
    }
    for (vertex, (sum, count)) in sums {
        curvatures[vertex as usize] = sum.map(|sum| (sum / count) as f32);
    }
}

/// The fine mesh of a body and the curvatures of its faces.
pub(crate) fn curved_mesh(body: &Body) -> Result<CurvedMesh, String> {
    let size = body_size(body)?;
    let display = MeshTolerance::display_of(size);
    let fine = MeshTolerance {
        chord: display.chord / 4.0,
        angle: Some(FACET_ANGLE),
    };
    let mut mesh = mesh_within(body, &fine)?;
    if mesh.positions.len() > MOST_VERTICES {
        mesh = mesh_within(body, &display)?;
    }
    let faces = separate_faces(&mut mesh);
    let (_, order) = body.to_record().map_err(at("Read B-rep"))?;
    let kernel = new_kernel();
    let brep = body.lock();
    let mut curvatures: Vec<[f32; 2]> = mesh
        .positions
        .iter()
        .zip(&mesh.normals)
        .zip(&faces)
        .map(|((position, normal), &face)| {
            let point = Vec3::new(position.x, position.y, position.z);
            let found = order
                .faces
                .get(face as usize)
                .and_then(|&face| principal_curvatures(&kernel, &brep, face, point).ok()?);
            let Some(found) = found else {
                return [UNKNOWN; 2];
            };
            // The kernel reads a face from its upper side, which may look into the solid.
            let along =
                found.normal.x * normal.x + found.normal.y * normal.y + found.normal.z * normal.z;
            let (larger, smaller) = if along < 0.0 {
                (-found.k2, -found.k1)
            } else {
                (found.k1, found.k2)
            };
            [larger as f32, smaller as f32]
        })
        .collect();
    drop(brep);
    fill_unknown(&mesh, &mut curvatures);
    Ok(CurvedMesh { mesh, curvatures })
}

/// The largest value of a measure along a seam, and where it is.
#[derive(Clone, Copy, Default, Serialize)]
struct Worst {
    value: f64,
    at: [f64; 3],
}

/// How two faces meet at one point of a seam.
struct Station {
    at: [f64; 3],
    gap: f64,
    angle: f64,
    curvature: f64,
}

/// An edge where two faces meet: the bodies and the edges, two of each where separate surfaces
/// lie edge to edge.
#[derive(Serialize)]
struct Seam {
    bodies: Vec<BodyId>,
    edges: Vec<usize>,
    /// The distance between the faces, mm.
    gap: Worst,
    /// The angle between their normals, degrees.
    angle: Worst,
    /// The jump of the curvature across the seam, 1/mm.
    curvature: Worst,
    /// The part two separate surfaces share, which may be shorter than their edges.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    points: Vec<[f64; 3]>,
}

impl Seam {
    fn new(bodies: Vec<BodyId>, edges: Vec<usize>, stations: &[Station]) -> Self {
        let worst = |value: fn(&Station) -> f64| {
            stations
                .iter()
                .map(|station| Worst {
                    value: value(station),
                    at: station.at,
                })
                .max_by(|a, b| a.value.total_cmp(&b.value))
                .unwrap_or_default()
        };
        Self {
            gap: worst(|station| station.gap),
            angle: worst(|station| station.angle),
            curvature: worst(|station| station.curvature),
            points: if bodies.len() > 1 {
                stations.iter().map(|station| station.at).collect()
            } else {
                Vec::new()
            },
            bodies,
            edges,
        }
    }
}

#[derive(Default, Serialize)]
pub(crate) struct Seams {
    seams: Vec<Seam>,
    /// Edges between two faces that could not be compared.
    unmeasured: usize,
}

/// The seams inside a body. One edge the kernel cannot compare does not hide the others.
fn seams_within(body: &Body, order: &Order, shared: &[usize]) -> ContinuityReport {
    let report = |edges: &[usize]| body.continuity_report(order, edges, STATIONS, TOLERANCES);
    let mut all = ContinuityReport {
        seams: Vec::new(),
        unmeasured: Vec::new(),
    };
    if shared.is_empty() {
        return all;
    }
    if let Ok(found) = report(shared) {
        return found;
    }
    for &edge in shared {
        match report(&[edge]) {
            Ok(found) => {
                all.seams.extend(found.seams);
                all.unmeasured.extend(found.unmeasured);
            }
            Err(_) => all.unmeasured.push(edge),
        }
    }
    all
}

/// An open edge of a surface, with the side of its face that looks up.
struct OpenEdge {
    index: usize,
    edge: EdgeId,
    side: FaceuseId,
    face: FaceId,
    /// Whether the face runs along the edge the way its curve does.
    forward: bool,
}

fn open_sides(brep: &Brep, order: &Order, open: &[usize]) -> solidcore::Result<Vec<OpenEdge>> {
    let mut sides = Vec::new();
    for &index in open {
        let edge = order.edges[index];
        let [face] = edge::faces(brep, edge, None)?[..] else {
            continue;
        };
        let (Some(side), _) = faceuses(brep, face)? else {
            continue;
        };
        for used in edge::edgeuses(brep, edge, None, None)? {
            let forward = match edge_use::orientation(brep, used)? {
                OrientType::Same => true,
                OrientType::Opposite => false,
                OrientType::Unknown => continue,
            };
            if edge_use::faceuse(brep, used)? == Some(side) {
                sides.push(OpenEdge {
                    index,
                    edge,
                    side,
                    face,
                    forward,
                });
            }
        }
    }
    Ok(sides)
}

/// Compares two faces along the part where their open edges run together, or nothing where the
/// edges are apart.
fn compare(
    kernel: &Kernel,
    a: (&Brep, &OpenEdge),
    b: (&Brep, &OpenEdge),
) -> solidcore::Result<Option<Vec<Station>>> {
    let (Some(along), Some(beside)) = (edge::curve(a.0, a.1.edge)?, edge::curve(b.0, b.1.edge)?)
    else {
        return Ok(None);
    };
    let interval = edge::interval(a.0, a.1.edge)?;
    let other = edge::interval(b.0, b.1.edge)?;
    // The kernel may find the part and not be able to prove that the edges stay together all
    // along it. The distance at each point tells.
    let run = match along.proved_overlap(kernel, &interval, beside, &other, SEAM_REACH)? {
        Overlap::Apart => return Ok(None),
        Overlap::Proved(run) | Overlap::Unproved(run) => run,
    };
    // Faces that look the same way run along their seam in opposite ways.
    let side = if (a.1.forward == b.1.forward) == run.same_sense {
        match faceuses(b.0, b.1.face)? {
            (_, Some(under)) => under,
            _ => return Ok(None),
        }
    } else {
        b.1.side
    };
    let measured = continuity_over(
        kernel,
        along,
        interval,
        run.fractions[0],
        [(a.0, a.1.side), (b.0, side)],
        STATIONS,
    )?;
    Ok(Some(
        measured
            .iter()
            .map(|station| Station {
                at: [
                    station.measure.point.x,
                    station.measure.point.y,
                    station.measure.point.z,
                ],
                gap: station.measure.gap,
                angle: station.normal_angle_deg,
                curvature: station.measure.jumps[0],
            })
            .collect(),
    ))
}

/// A surface, its open edges among them.
struct Sheet<'a> {
    id: BodyId,
    body: &'a Body,
    order: Order,
    open: Vec<usize>,
}

/// The seams between two surfaces that lie edge to edge, and how many could not be compared.
fn seams_between(kernel: &Kernel, a: &Sheet, b: &Sheet) -> Result<(Vec<Seam>, usize), String> {
    let mut pairs = Vec::new();
    let mut unmeasured = 0;
    {
        let (first, second) = (a.body.lock(), b.body.lock());
        let read = at("Read the edges of a surface");
        let sides = open_sides(&first, &a.order, &a.open)
            .and_then(|sides| Ok((sides, open_sides(&second, &b.order, &b.open)?)))
            .map_err(read)?;
        for one in &sides.0 {
            for other in &sides.1 {
                match compare(kernel, (&first, one), (&second, other)) {
                    Ok(None) => {}
                    Ok(Some(stations)) => pairs.push((one.index, other.index, stations)),
                    Err(_) => unmeasured += 1,
                }
            }
        }
    }
    let mut seams = Vec::new();
    for (one, other, mut stations) in pairs {
        // The faces are compared as if they ran on past their edges, so the gap is that of the
        // edges.
        for station in &mut stations {
            let near = b
                .body
                .edge_closest_point(&b.order, other, station.at)
                .map_err(at("Measure the gap between two surfaces"))?;
            station.gap = near.map_or(f64::INFINITY, |near| near.distance.max(station.gap));
        }
        if stations.is_empty() {
            unmeasured += 1;
        } else if stations.iter().all(|station| station.gap <= SEAM_REACH) {
            seams.push(Seam::new(vec![a.id, b.id], vec![one, other], &stations));
        }
    }
    Ok((seams, unmeasured))
}

/// How smoothly the faces of `ids` meet, inside each body and between surfaces that lie edge
/// to edge.
pub(crate) fn seams(part: &Part, ids: &[BodyId]) -> Result<Seams, String> {
    let mut found = Seams::default();
    let mut sheets = Vec::new();
    for &id in ids {
        let body = part.body(id)?;
        let (record, order) = body.solid.body.to_record().map_err(at("Read B-rep"))?;
        // An edge a face shares with itself, as along a cylinder, is no seam.
        let shared: Vec<usize> = (0..record.edges.len())
            .filter(
                |&edge| matches!(record.edges[edge].uses.as_slice(), [a, b] if a.face != b.face),
            )
            .collect();
        let report = seams_within(&body.solid.body, &order, &shared);
        found.unmeasured += report.unmeasured.len();
        found.seams.extend(report.seams.iter().map(|seam| {
            let stations: Vec<_> = seam
                .stations
                .iter()
                .map(|station| Station {
                    at: station.point,
                    gap: station.gap_mm,
                    angle: station.normal_angle_deg,
                    curvature: station.curvature_jump_per_mm,
                })
                .collect();
            Seam::new(vec![id], vec![seam.edge], &stations)
        }));
        if body.kind == BodyKind::Surface {
            sheets.push(Sheet {
                id,
                body: &body.solid.body,
                order,
                open: open_edges(&record),
            });
        }
    }
    let kernel = new_kernel();
    let mut boxes = Vec::new();
    for sheet in &sheets {
        boxes.push(sheet.body.bounds().map_err(at("Measure bounds"))?);
    }
    let close = |a: usize, b: usize| {
        let ((low, high), (other_low, other_high)) = (boxes[a], boxes[b]);
        (0..3).all(|axis| {
            low[axis] - SEAM_REACH <= other_high[axis] && other_low[axis] - SEAM_REACH <= high[axis]
        })
    };
    for (index, a) in sheets.iter().enumerate() {
        for (other, b) in sheets.iter().enumerate().skip(index + 1) {
            if !close(index, other) {
                continue;
            }
            let (between, unmeasured) = seams_between(&kernel, a, b)?;
            found.seams.extend(between);
            found.unmeasured += unmeasured;
        }
    }
    Ok(found)
}
