use std::collections::{HashSet, VecDeque};

use serde::{Deserialize, Serialize};
use solidcore::blend::blend_corner::BlendChamferCorner;
use solidcore::blend::blend_corner::setback::builds_setback;
use solidcore::blend::chamfer_side::wedge_at_middle;
use solidcore::blend::fillet_executive::FilletLaw;
use solidcore::blend::fillet_executive::session::FilletSession;
use solidcore::blend::fillet_geom::p1::FilletCornerType;
use solidcore::geom::attribute::{Attribute, Behavior, ids};
use solidcore::geom::extent1d::Extent1d;
use solidcore::surface::procedural_blend::chamfer::{ChamferDefinition, ChamferSize};
use solidcore::topology::brep::p2::is_manifold_solid;
use solidcore::topology::brep::{StitchAndOrientOptions, stitch_and_orient};
use solidcore::topology::edge as topo_edge;
use solidcore::topology::edgeuse::p1 as edgeuse;
use solidcore::topology::edgeuse::p3::{BinormalOptions, evaluate_binormal};
use solidcore::{Brep, EntityRef};
use solidcore_convert::brep::{to_kernel, to_record};
use solidcore_ops::blend::{Blend, ChamferSecond, Corners, blend_ordered, chamfer_sides_ordered};
use solidcore_ops::boolean::boolean;
use solidcore_ops::history::{Change, FaceHistory, FaceOrigin, History, Made, recorded_into};
use solidcore_ops::prism::extrude_planar_regions;
use solidcore_ops::{Body, BooleanOp, Error, Order};
use solidcore_record::brep::{Brep as Record, Loop, Surface};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::{at, new_kernel};
use crate::timeline::{cross, dot, surface_plane};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChamferCornerType {
    #[default]
    Miter,
    Chamfer,
    Blend,
    SmoothBlend,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ChamferParameters {
    EqualDistance {
        distance: f64,
    },
    TwoDistances {
        distance1: f64,
        distance2: f64,
    },
    DistanceAngle {
        distance: f64,
        angle: f64,
        #[serde(default)]
        flip: bool,
    },
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChamferFrame {
    pub origin: [f64; 3],
    pub start_point: [f64; 3],
    pub end_point: [f64; 3],
    pub tangent: [f64; 3],
    pub dir1: [f64; 3],
    pub dir2: [f64; 3],
    pub wedge: f64,
}

impl ChamferParameters {
    pub(crate) fn validate(self) -> Result<(), String> {
        let positive = |value: f64| value.is_finite() && value > 0.0;
        let valid = match self {
            Self::EqualDistance { distance } => positive(distance),
            Self::TwoDistances {
                distance1,
                distance2,
            } => positive(distance1) && positive(distance2),
            Self::DistanceAngle {
                distance, angle, ..
            } => positive(distance) && angle.is_finite() && angle > 0.0 && angle < 180.0,
        };
        if valid {
            Ok(())
        } else {
            Err("Enter valid chamfer dimensions.".into())
        }
    }

    fn size_and_along(
        self,
        record: &Record,
        edges: &[usize],
    ) -> Result<(ChamferSize, Vec<usize>), String> {
        match self {
            Self::EqualDistance { distance } => {
                let along = assign_chamfer_sides(record, edges, false)?
                    .into_iter()
                    .map(|[first, _]| first)
                    .collect();
                Ok((ChamferSize::Distances([distance, distance]), along))
            }
            Self::TwoDistances {
                distance1,
                distance2,
            } => {
                let along = assign_chamfer_sides(record, edges, false)?
                    .into_iter()
                    .map(|[first, _]| first)
                    .collect();
                Ok((ChamferSize::Distances([distance1, distance2]), along))
            }
            Self::DistanceAngle {
                distance,
                angle,
                flip,
            } => {
                let along = assign_chamfer_sides(record, edges, flip)?
                    .into_iter()
                    .map(|[first, _]| first)
                    .collect();
                Ok((
                    ChamferSize::DistanceAngle {
                        distance,
                        angle: angle.to_radians(),
                    },
                    along,
                ))
            }
        }
    }

    fn setback_scale(self) -> f64 {
        match self {
            Self::EqualDistance { distance } => distance * 2.0,
            Self::TwoDistances {
                distance1,
                distance2,
            } => distance1.max(distance2) * 2.0,
            Self::DistanceAngle {
                distance, angle, ..
            } => {
                let tan = angle.to_radians().tan().abs();
                let other = if tan.is_finite() {
                    (distance * tan).min(distance * 3.0)
                } else {
                    distance
                };
                distance.max(other) * 2.0
            }
        }
    }

    pub(crate) fn bevel(
        self,
        base: &Body,
        record: &Record,
        order: &Order,
        edges: &[usize],
        corner_type: ChamferCornerType,
    ) -> Result<(Body, History), String> {
        match corner_type {
            ChamferCornerType::Miter => self.bevel_miter(base, record, order, edges),
            ChamferCornerType::Chamfer => {
                let (size, along) = self.size_and_along(record, edges)?;
                bevel_with_session(record, edges, &along, size, SessionCornerMode::Facet)
            }
            ChamferCornerType::Blend => {
                let (size, along) = self.size_and_along(record, edges)?;
                let (faceted, history) =
                    bevel_with_session(record, edges, &along, size, SessionCornerMode::Facet)?;
                apply_blend_corners(record, edges, faceted, history)
            }
            ChamferCornerType::SmoothBlend => {
                let (size, along) = self.size_and_along(record, edges)?;
                bevel_with_session(
                    record,
                    edges,
                    &along,
                    size,
                    SessionCornerMode::SmoothSetback(self.setback_scale()),
                )
            }
        }
    }

    fn bevel_miter(
        self,
        base: &Body,
        record: &Record,
        order: &Order,
        edges: &[usize],
    ) -> Result<(Body, History), String> {
        let along = match self {
            Self::EqualDistance { .. } => Vec::new(),
            Self::TwoDistances { .. } => assign_chamfer_sides(record, edges, false)?
                .into_iter()
                .map(|[first, _]| first)
                .collect(),
            Self::DistanceAngle { flip, .. } => assign_chamfer_sides(record, edges, flip)?
                .into_iter()
                .map(|[first, _]| first)
                .collect(),
        };
        recorded_into(base, order, Made::Plain, || {
            let (copy, copied_order) = base.copy_with_order(order)?;
            match self {
                Self::EqualDistance { distance } => {
                    blend_ordered(
                        &copy,
                        &copied_order,
                        Blend::Chamfer,
                        edges,
                        &[distance],
                        &[],
                        Corners::Filled,
                        Default::default(),
                    )?;
                }
                Self::TwoDistances {
                    distance1,
                    distance2,
                } => {
                    chamfer_sides_ordered(
                        &copy,
                        &copied_order,
                        edges,
                        &along,
                        distance1,
                        ChamferSecond::Distance(distance2),
                    )?;
                }
                Self::DistanceAngle {
                    distance, angle, ..
                } => {
                    chamfer_sides_ordered(
                        &copy,
                        &copied_order,
                        edges,
                        &along,
                        distance,
                        ChamferSecond::Angle(angle.to_radians()),
                    )?;
                }
            }
            Ok(copy)
        })
        .map_err(at("Chamfer"))
    }
}

#[derive(Clone, Copy)]
enum SessionCornerMode {
    Facet,
    SmoothSetback(f64),
}

fn bevel_with_session(
    record: &Record,
    indices: &[usize],
    along_faces: &[usize],
    size: ChamferSize,
    mode: SessionCornerMode,
) -> Result<(Body, History), String> {
    let mut kernel = new_kernel();
    let (mut body, order) =
        to_kernel(&mut kernel, record, true).map_err(at("Read chamfer target"))?;
    let solid = is_manifold_solid(&body).map_err(at("Check chamfer target"))?;
    let prior = body.face_list().to_vec();
    let faces = order.faces.iter().copied().map(EntityRef::Face);
    let edges = order.edges.iter().copied().map(EntityRef::Edge);
    for (entity, index) in faces.zip(0i64..).chain(edges.zip(0i64..)) {
        body.add_attribute(entity, Attribute::long(ids::USER_1, index, Behavior::Copy))
            .map_err(at("Track chamfer topology"))?;
    }

    let picked: Vec<_> = indices.iter().map(|&index| order.edges[index]).collect();
    let along: Vec<_> = along_faces
        .iter()
        .map(|&index| order.faces[index])
        .collect();

    // SolidCore's chamfer-corner event (Mitre/Facet) always claims constant-width
    // planar chamfer corners and refuses setbacks on them. For equal-distance
    // SmoothBlend with at least one 3+-edge corner, prepare constant-value linear
    // variable-radius solvers so classify_chamfer declines to the pinned NxN
    // setback corner while preserving exact planar chamfer faces.
    let smooth_equal_radii = if matches!(mode, SessionCornerMode::SmoothSetback(_))
        && matches!(size, ChamferSize::Distances([a, b]) if (a - b).abs() <= 1e-12)
        && has_chamfer_corner(record, indices)
    {
        picked
            .iter()
            .map(|&edge| {
                let wedge = wedge_at_middle(&kernel, &mut body, edge).ok()?;
                let [r1, r2] = ChamferDefinition::new(size, wedge)
                    .and_then(|definition| definition.offsets())
                    .ok()?;
                (r1.is_finite() && r1 > 0.0 && (r1 - r2).abs() <= 1e-12).then_some(r1)
            })
            .collect::<Option<Vec<f64>>>()
    } else {
        None
    };

    let mut session = FilletSession::new(&mut kernel, &mut body).map_err(at("Start chamfer"))?;
    if matches!(mode, SessionCornerMode::Facet) {
        session.set_chamfer_corner(BlendChamferCorner::Facet);
    }
    if let Some(radii) = smooth_equal_radii {
        let base_radius = radii[0];
        let interior_map = Extent1d::from_raw(0.1, 0.9);
        let laws = radii
            .into_iter()
            .map(|r| FilletLaw::linear(r, r, Some(&interior_map)))
            .collect();
        session
            .prepare_variable_radius_edge_laws(&mut kernel, &picked, base_radius, laws, 0, 1)
            .map_err(at("Prepare chamfer"))?;
    } else {
        session
            .prepare_chamfers_along(&kernel, &picked, &[size], &along)
            .map_err(at("Prepare chamfer"))?;
    }
    session
        .create_corners(&kernel, None)
        .map_err(at("Build chamfer corners"))?;
    let corner_ids = session
        .fillet_corners()
        .map_err(at("Read chamfer corners"))?;
    for id in corner_ids {
        match mode {
            SessionCornerMode::Facet => {
                session
                    .set_corner_bevel(id, true)
                    .map_err(at("Configure chamfer corner"))?;
            }
            SessionCornerMode::SmoothSetback(setback) => {
                let corner = session.corner(id).map_err(at("Inspect chamfer corner"))?;
                let kind = corner.corner_type();
                if matches!(
                    kind,
                    FilletCornerType::NByNConvex | FilletCornerType::NByNConcave
                ) && builds_setback(corner)
                {
                    session
                        .set_corner_bevel(id, false)
                        .map_err(at("Configure smooth blend corner"))?;
                    session
                        .set_corner_setback(id, setback)
                        .map_err(at("Set smooth blend setback"))?;
                } else {
                    session
                        .set_corner_bevel(id, true)
                        .map_err(at("Configure chamfer corner"))?;
                }
            }
        }
    }
    session
        .do_filleting(&mut kernel, None)
        .map_err(at("Chamfer"))?;
    drop(session);
    stitch_and_orient(&mut kernel, &mut body, &StitchAndOrientOptions::default())
        .map_err(at("Close chamfer"))?;
    body.refresh_cached_topology();
    if solid && !is_manifold_solid(&body).map_err(at("Check chamfer"))? {
        return Err("The chamfer must leave a closed solid.".into());
    }
    if body.face_list().iter().all(|face| prior.contains(face)) {
        return Err("The chamfer did not create a bevelled face.".into());
    }

    let (result, output) = to_record(&mut kernel, &mut body).map_err(at("Read chamfer result"))?;
    let (bevelled, imported) = Body::from_record(&result, true).map_err(at("Import chamfer"))?;
    let (_, final_order) = bevelled.to_record().map_err(at("Read chamfer topology"))?;
    let face_indices = imported.record_faces();
    let edge_indices = imported.record_edges();
    let faces = final_order
        .faces
        .iter()
        .map(|face| {
            let origins = face_indices.get(face).map_or_else(Vec::new, |&i| {
                marks(&body, EntityRef::Face(output.faces[i as usize]))
            });
            let change = match origins.len() {
                0 => Change::Generated,
                1 => Change::Kept,
                _ => Change::Merged,
            };
            FaceHistory {
                change,
                origins: origins.into_iter().map(FaceOrigin::Face).collect(),
            }
        })
        .collect();
    let edges = final_order
        .edges
        .iter()
        .map(|edge| {
            edge_indices.get(edge).map_or_else(Vec::new, |&i| {
                marks(&body, EntityRef::Edge(output.edges[i as usize]))
            })
        })
        .collect();
    Ok((bevelled, History { faces, edges }))
}

fn has_chamfer_corner(record: &Record, indices: &[usize]) -> bool {
    let picked: HashSet<usize> = indices.iter().copied().collect();
    let mut total = vec![0usize; record.vertices.len()];
    let mut selected = vec![0usize; record.vertices.len()];
    for (i, edge) in record.edges.iter().enumerate() {
        for &v in &edge.vertices {
            let vi = v as usize;
            total[vi] += 1;
            if picked.contains(&i) {
                selected[vi] += 1;
            }
        }
    }
    (0..record.vertices.len()).any(|v| total[v] >= 3 && selected[v] == total[v])
}

fn apply_blend_corners(
    input_record: &Record,
    chamfered_edges: &[usize],
    mut body: Body,
    mut history: History,
) -> Result<(Body, History), String> {
    // Collect original vertices where every incident edge (degree >= 3) was chamfered.
    let picked_set: HashSet<usize> = chamfered_edges.iter().copied().collect();
    let mut incident_total = vec![0usize; input_record.vertices.len()];
    let mut incident_picked = vec![0usize; input_record.vertices.len()];
    for (edge_idx, edge) in input_record.edges.iter().enumerate() {
        for &v in &edge.vertices {
            let vi = v as usize;
            incident_total[vi] += 1;
            if picked_set.contains(&edge_idx) {
                incident_picked[vi] += 1;
            }
        }
    }
    let corner_vertices: Vec<Vec3> = input_record
        .vertices
        .iter()
        .enumerate()
        .filter(|&(i, _)| incident_total[i] >= 3 && incident_picked[i] == incident_total[i])
        .map(|(_, v)| Vec3::from(v.point))
        .collect();
    if corner_vertices.is_empty() {
        return Ok((body, history));
    }

    let (record, order) = body.to_record().map_err(at("Read blend corner target"))?;
    let mut cuts: Vec<(Vec3, Vec3, f64, f64)> = Vec::new();
    for (face_idx, face) in record.faces.iter().enumerate() {
        // A chamfer corner facet is a newly-generated planar face whose neighbors are all
        // newly-generated chamfer faces (no original kept faces adjacent).
        if !history
            .faces
            .get(face_idx)
            .is_some_and(|fh| fh.origins.is_empty())
        {
            continue;
        }
        if surface_plane(&face.surface).is_none() {
            continue;
        }
        let Some(normal) = body
            .face_plane_normal(&order, face_idx)
            .map_err(at("Read corner facet normal"))?
        else {
            continue;
        };
        let outward = Vec3::from(normal.value);
        let mut verts = Vec::new();
        let mut touches_original = false;
        let mut edge_count = 0usize;
        for ring in &face.loops {
            let Loop::Edges { edges } = ring else {
                continue;
            };
            for link in edges {
                edge_count += 1;
                let edge = &record.edges[link.edge as usize];
                for &v in &edge.vertices {
                    verts.push(Vec3::from(record.vertices[v as usize].point));
                }
                for u in &edge.uses {
                    let other = u.face as usize;
                    if other != face_idx
                        && history
                            .faces
                            .get(other)
                            .is_some_and(|fh| !fh.origins.is_empty())
                    {
                        touches_original = true;
                    }
                }
            }
        }
        if touches_original || edge_count < 3 || verts.is_empty() {
            continue;
        }
        let centroid =
            verts.iter().copied().fold(Vec3::ZERO, |acc, p| acc + p) * (1.0 / verts.len() as f64);
        let Some(&orig_v) = corner_vertices.iter().min_by(|a, b| {
            let da = dot(**a - centroid, **a - centroid);
            let db = dot(**b - centroid, **b - centroid);
            da.total_cmp(&db)
        }) else {
            continue;
        };
        let h_facet = dot(orig_v - centroid, outward);
        if h_facet <= 1e-6 {
            continue;
        }
        let radius = verts
            .iter()
            .map(|&p| {
                let d = p - centroid;
                dot(d, d).sqrt()
            })
            .fold(0.0_f64, f64::max);
        cuts.push((centroid, outward, h_facet, radius));
    }

    for (centroid, outward, h_facet, radius) in cuts {
        let shift = 0.5 * h_facet;
        let reference = if dot(outward, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let x_raw = reference - outward * dot(reference, outward);
        let x_len = dot(x_raw, x_raw).sqrt();
        if x_len < 1e-9 {
            continue;
        }
        let x = x_raw * (1.0 / x_len);
        let y = cross(outward, x);
        let frame = Plane {
            origin: centroid - outward * shift,
            x,
            y,
        };
        let half = (radius * 2.5).max(h_facet * 3.0);
        let square = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(-half, -half),
                        b: Vec2::new(half, -half),
                    },
                    Seg2::Line {
                        a: Vec2::new(half, -half),
                        b: Vec2::new(half, half),
                    },
                    Seg2::Line {
                        a: Vec2::new(half, half),
                        b: Vec2::new(-half, half),
                    },
                    Seg2::Line {
                        a: Vec2::new(-half, half),
                        b: Vec2::new(-half, -half),
                    },
                ],
            },
            holes: vec![],
        };
        let depth = shift + h_facet + radius + 1.0;
        let cutter = extrude_planar_regions(&frame, &[square], 0.0, depth)
            .map_err(at("Build blend corner cutter"))?;
        let (_, cut_order) = body.to_record().map_err(at("Read blend corner body"))?;
        let (next_body, cut_history) = recorded_into(&body, &cut_order, Made::Plain, || {
            boolean(body.copy()?, cutter, BooleanOp::Subtract)?.ok_or(Error::Empty)
        })
        .map_err(at("Trim blend corner"))?;
        history = compose_history(&history, &cut_history);
        body = next_body;
    }

    Ok((body, history))
}

fn compose_history(first: &History, second: &History) -> History {
    let faces = second
        .faces
        .iter()
        .map(|entry| {
            let mut origins = Vec::new();
            for origin in &entry.origins {
                if let FaceOrigin::Face(idx) = *origin {
                    if let Some(prev) = first.faces.get(idx) {
                        for orig in &prev.origins {
                            if !origins.contains(orig) {
                                origins.push(orig.clone());
                            }
                        }
                    }
                }
            }
            let change = match origins.len() {
                0 => Change::Generated,
                1 => Change::Kept,
                _ => Change::Merged,
            };
            FaceHistory { change, origins }
        })
        .collect();
    let edges = second
        .edges
        .iter()
        .map(|entry| {
            let mut origins = Vec::new();
            for &idx in entry {
                if let Some(prev) = first.edges.get(idx) {
                    origins.extend_from_slice(prev);
                }
            }
            origins.sort_unstable();
            origins.dedup();
            origins
        })
        .collect();
    History { faces, edges }
}

fn marks(body: &Brep, entity: EntityRef) -> Vec<usize> {
    let mut indices = body
        .entity_attributes(entity)
        .into_iter()
        .filter(|(_, attribute)| attribute.attribute_id() == ids::USER_1)
        .filter_map(|(_, attribute)| {
            attribute
                .long_value()
                .and_then(|index| usize::try_from(index).ok())
        })
        .collect::<Vec<_>>();
    indices.sort_unstable();
    indices.dedup();
    indices
}

fn canonical_edge_faces(record: &Record, index: usize) -> Result<[usize; 2], String> {
    let [a, b] = record.edges[index].uses.as_slice() else {
        return Err("Chamfer requires two adjoining faces.".into());
    };
    if a.face == b.face {
        return Err("Chamfer requires two distinct adjoining faces.".into());
    }
    let planar = |face: u32| {
        matches!(
            record.faces[face as usize].surface,
            Surface::Plane { .. } | Surface::PlaneThrough { .. }
        )
    };
    let key = |face: u32| (!planar(face), face);
    let (first, second) = if key(a.face) <= key(b.face) {
        (a.face as usize, b.face as usize)
    } else {
        (b.face as usize, a.face as usize)
    };
    Ok([first, second])
}

/// Assign `[first_face, second_face]` to each edge in `indices`, propagating
/// side consistency across connected edges (such as tangent chains) so rails
/// never flip mid-chain.
pub(crate) fn assign_chamfer_sides(
    record: &Record,
    indices: &[usize],
    flip: bool,
) -> Result<Vec<[usize; 2]>, String> {
    let raw = indices
        .iter()
        .map(|&index| canonical_edge_faces(record, index))
        .collect::<Result<Vec<_>, _>>()?;
    let mut assigned: Vec<Option<[usize; 2]>> = vec![None; indices.len()];
    let mut queue = VecDeque::new();

    for start in 0..indices.len() {
        if assigned[start].is_some() {
            continue;
        }
        let [first, second] = raw[start];
        assigned[start] = Some(if flip {
            [second, first]
        } else {
            [first, second]
        });
        queue.push_back(start);

        while let Some(u) = queue.pop_front() {
            let [f1_u, f2_u] = assigned[u].unwrap();
            let verts_u = record.edges[indices[u]].vertices;
            for v in 0..indices.len() {
                if assigned[v].is_some() {
                    continue;
                }
                let verts_v = record.edges[indices[v]].vertices;
                let shares_vertex = verts_u[0] == verts_v[0]
                    || verts_u[0] == verts_v[1]
                    || verts_u[1] == verts_v[0]
                    || verts_u[1] == verts_v[1];
                if !shares_vertex {
                    continue;
                }
                let [fa, fb] = raw[v];
                if fa == f1_u || fb == f2_u {
                    assigned[v] = Some([fa, fb]);
                    queue.push_back(v);
                } else if fb == f1_u || fa == f2_u {
                    assigned[v] = Some([fb, fa]);
                    queue.push_back(v);
                }
            }
        }
    }

    Ok(assigned.into_iter().map(Option::unwrap).collect())
}

pub(crate) fn chamfer_edge_frame(
    record: &Record,
    indices: &[usize],
    focus_pos: usize,
) -> Result<ChamferFrame, String> {
    let sides = assign_chamfer_sides(record, indices, false)?;
    let [first_face_idx, _] = sides[focus_pos];
    let edge_idx = indices[focus_pos];

    let mut kernel = new_kernel();
    let (mut brep, mapped) =
        to_kernel(&mut kernel, record, true).map_err(at("Read chamfer edge frame"))?;
    let edge_id = mapped.edges[edge_idx];
    let u0 = topo_edge::blend_edgeuse(&kernel, &mut brep, edge_id)
        .map_err(at("Read chamfer edge use"))?
        .ok_or_else(|| "Selected edge cannot be chamfered.".to_string())?;
    let u1 = edgeuse::radial(&brep, u0)
        .map_err(at("Read radial edge use"))?
        .ok_or_else(|| "Selected edge does not lie between two faces.".to_string())?;
    let t = brep
        .edge(edge_id)
        .map_err(at("Read chamfer edge interval"))?
        .interval
        .evaluate(0.5);
    let opts = BinormalOptions::default();
    let eval0 = evaluate_binormal(&kernel, &mut brep, u0, t, false, &opts)
        .map_err(at("Evaluate side 1"))?;
    let eval1 = evaluate_binormal(&kernel, &mut brep, u1, t, false, &opts)
        .map_err(at("Evaluate side 2"))?;
    let f0 = edgeuse::face(&brep, u0).map_err(at("Read chamfer face"))?;
    let (e1, e2) = if f0 == Some(mapped.faces[first_face_idx]) {
        (eval0, eval1)
    } else {
        (eval1, eval0)
    };
    let dir1 = e1
        .binormal
        .unitize()
        .map_err(at("Unitize chamfer direction 1"))?;
    let dir2 = e2
        .binormal
        .unitize()
        .map_err(at("Unitize chamfer direction 2"))?;
    let tangent = e1
        .tangent
        .unitize()
        .or_else(|_| dir1.cross(dir2).unitize())
        .map_err(at("Unitize chamfer edge tangent"))?;
    let wedge = dir1.dot(dir2).clamp(-1.0, 1.0).acos();
    let [v0, v1] = record.edges[edge_idx].vertices;
    Ok(ChamferFrame {
        origin: [e1.point.x, e1.point.y, e1.point.z],
        start_point: record.vertices[v0 as usize].point,
        end_point: record.vertices[v1 as usize].point,
        tangent: [tangent.x, tangent.y, tangent.z],
        dir1: [dir1.x, dir1.y, dir1.z],
        dir2: [dir2.x, dir2.y, dir2.z],
        wedge,
    })
}
