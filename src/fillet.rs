use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use solidcore::blend::chamfer_side::wedge_at_middle;
use solidcore::blend::fillet_executive::session::FilletSession;
use solidcore::blend::fillet_geom::p1::FilletCornerType as KernelCornerType;
use solidcore::blend::fillet_section::section::{GN_THUMBWEIGHT_EQUAL_AREA, GnSectionFsg};
use solidcore::blend::fillet_solver::FilletSurfaceGenerator;
use solidcore::geom::attribute::{Attribute, Behavior, ids};
use solidcore::surface::procedural_blend::chamfer::{ChamferDefinition, ChamferSize};
use solidcore::topology::brep::p2::is_manifold_solid;
use solidcore::topology::brep::{StitchAndOrientOptions, stitch_and_orient};
use solidcore::topology::edgeuse::p1 as edgeuse;
use solidcore::{Brep, EntityRef};
use solidcore_convert::brep::{to_kernel, to_record};
use solidcore_ops::blend::{Blend, Corners, SetBack, blend_ordered, fillet_variable_ordered};
use solidcore_ops::history::{Change, FaceHistory, FaceOrigin, History, Made, recorded_into};
use solidcore_ops::{Body, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::{Brep as Record, Curve, Surface};

use crate::model::{at, new_kernel};
use crate::timeline::{cross, dot, surface_plane};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FilletCornerType {
    #[default]
    RollingBall,
    Setback,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum FilletParameters {
    Constant {
        radius: f64,
    },
    Chord {
        length: f64,
    },
    Variable {
        start_radius: f64,
        end_radius: f64,
    },
    Asymmetric {
        offset1: f64,
        offset2: f64,
        #[serde(default)]
        flip: bool,
    },
}

impl FilletParameters {
    pub(crate) fn validate(self, count: usize) -> Result<(), String> {
        let positive = |value: f64| value.is_finite() && value > 0.0;
        let valid = match self {
            Self::Constant { radius } => positive(radius),
            Self::Chord { length } => positive(length),
            Self::Asymmetric {
                offset1, offset2, ..
            } => positive(offset1) && positive(offset2),
            Self::Variable {
                start_radius,
                end_radius,
            } => {
                if count != 1 {
                    return Err("Variable radius requires one selected edge.".into());
                }
                start_radius.is_finite()
                    && start_radius >= 0.0
                    && end_radius.is_finite()
                    && end_radius >= 0.0
                    && (start_radius > 0.0 || end_radius > 0.0)
            }
        };
        if valid {
            Ok(())
        } else {
            Err("Enter valid fillet dimensions.".into())
        }
    }

    pub(crate) fn round(
        self,
        base: &Body,
        record: &Record,
        order: &Order,
        edges: &[usize],
        corner_type: FilletCornerType,
    ) -> Result<(Body, History), String> {
        let use_setback = corner_type == FilletCornerType::Setback;
        if let Self::Asymmetric {
            offset1,
            offset2,
            flip,
        } = self
        {
            if let Some((origin, axis)) = perpendicular_fillet_plane(record, edges) {
                let (on_plane, on_wall) = if flip {
                    (offset2, offset1)
                } else {
                    (offset1, offset2)
                };
                let setbacks = if use_setback {
                    corner_setbacks(record, edges, on_plane * 2.0)
                } else {
                    Vec::new()
                };
                let scaled = recorded_into(base, order, Made::Plain, || {
                    let (copy, mapped) = base.copy_with_order(order)?;
                    let scale = on_plane / on_wall;
                    if scale != 1.0 {
                        copy.transform(&axial_scale(origin, axis, scale))?;
                    }
                    round_uniform_with_setbacks(
                        &copy,
                        &mapped,
                        edges,
                        Blend::Round,
                        &[on_plane],
                        &setbacks,
                    )?;
                    if scale != 1.0 {
                        copy.transform(&axial_scale(origin, axis, 1.0 / scale))?;
                    }
                    Ok(copy)
                });
                return scaled.map_err(at("Asymmetric fillet"));
            }
            let setback = use_setback.then_some(offset1.max(offset2) * 2.0);
            return round_asymmetric(record, edges, [offset1, offset2], flip, setback);
        }
        if matches!(self, Self::Variable { .. }) && edges.len() != 1 {
            return Err(
                "Variable radius requires one edge. Turn off Tangent Chain for this selection."
                    .into(),
            );
        }
        let setbacks = if use_setback {
            let base_dist = match self {
                Self::Constant { radius } => radius * 2.0,
                Self::Chord { length } => (length / std::f64::consts::SQRT_2) * 2.0,
                Self::Variable { .. } | Self::Asymmetric { .. } => 0.0,
            };
            if base_dist > 0.0 {
                corner_setbacks(record, edges, base_dist)
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };
        let chord_planar_radii = match self {
            Self::Chord { length } if !setbacks.is_empty() => {
                planar_chord_radii(record, edges, length)
            }
            _ => None,
        };
        recorded_into(base, order, Made::Plain, || {
            let (copy, copied_order) = base.copy_with_order(order)?;
            match self {
                Self::Constant { radius } => round_uniform_with_setbacks(
                    &copy,
                    &copied_order,
                    edges,
                    Blend::Round,
                    &[radius],
                    &setbacks,
                )?,
                Self::Chord { length } => {
                    if let Some(radii) = chord_planar_radii.as_deref() {
                        round_uniform_with_setbacks(
                            &copy,
                            &copied_order,
                            edges,
                            Blend::Round,
                            radii,
                            &setbacks,
                        )?;
                    } else {
                        round_uniform(&copy, &copied_order, edges, Blend::Chord, &[length], &[])?;
                    }
                }
                Self::Variable {
                    start_radius,
                    end_radius,
                } => {
                    let edge = edges[0];
                    let first = record.edges[edge].vertices[0] as usize;
                    fillet_variable_ordered(
                        &copy,
                        &copied_order,
                        edge,
                        record.vertices[first].point,
                        1,
                        &[0.0, 0.0, 1.0, 1.0],
                        &[start_radius, end_radius],
                    )?;
                }
                Self::Asymmetric { .. } => unreachable!(),
            }
            Ok(copy)
        })
        .map_err(at("Fillet"))
    }
}

fn corner_setbacks(record: &Record, edges: &[usize], distance: f64) -> Vec<SetBack> {
    let picked: HashSet<usize> = edges.iter().copied().collect();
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
    (0..record.vertices.len())
        .filter(|&v| total[v] >= 3 && selected[v] == total[v])
        .map(|vertex| SetBack { vertex, distance })
        .collect()
}

fn planar_chord_radii(record: &Record, edges: &[usize], length: f64) -> Option<Vec<f64>> {
    let mut face_sign = vec![1.0_f64; record.faces.len()];
    for shell in &record.shells {
        if let solidcore_record::brep::Shell::Faces { faces, .. } = shell {
            for oriented in faces {
                if let Some(sign) = face_sign.get_mut(oriented.face as usize) {
                    *sign = if oriented.forward { 1.0 } else { -1.0 };
                }
            }
        }
    }
    let mut radii = Vec::with_capacity(edges.len());
    for &edge_idx in edges {
        let edge = &record.edges[edge_idx];
        let [a, b] = edge.uses.as_slice() else {
            return None;
        };
        let fa = a.face as usize;
        let fb = b.face as usize;
        let (_, na) = surface_plane(&record.faces[fa].surface)?;
        let (_, nb) = surface_plane(&record.faces[fb].surface)?;
        let na = na * face_sign[fa];
        let nb = nb * face_sign[fb];
        // Exterior angle between outward face normals equals `pi - wedge`;
        // half-angle sine equals `cos(wedge / 2)`.
        let cos_ext = dot(na, nb).clamp(-1.0, 1.0);
        let sin_half_ext = ((1.0 - cos_ext) * 0.5).max(0.0).sqrt();
        if sin_half_ext < 1e-6 {
            return None;
        }
        radii.push(length / (2.0 * sin_half_ext));
    }
    Some(radii)
}

fn round_uniform_with_setbacks(
    body: &Body,
    order: &Order,
    edges: &[usize],
    blend: Blend,
    sizes: &[f64],
    initial_setbacks: &[SetBack],
) -> solidcore_ops::Result<()> {
    if initial_setbacks.is_empty() {
        return round_uniform(body, order, edges, blend, sizes, &[]);
    }
    let mut setbacks = initial_setbacks.to_vec();
    for _ in 0..8 {
        match round_uniform(body, order, edges, blend, sizes, &setbacks) {
            Ok(()) => return Ok(()),
            Err(solidcore_ops::Error::SetbackTooShort { vertex, least, .. }) => {
                let target = least * 1.05;
                let mut updated = false;
                if let Some(v) = vertex {
                    for sb in &mut setbacks {
                        if sb.vertex == v && sb.distance < target {
                            sb.distance = target;
                            updated = true;
                        }
                    }
                } else {
                    for sb in &mut setbacks {
                        if sb.distance < target {
                            sb.distance = target;
                            updated = true;
                        }
                    }
                }
                if !updated {
                    return round_uniform(body, order, edges, blend, sizes, &[]);
                }
            }
            Err(solidcore_ops::Error::SetbackTooLong { vertex, largest }) => {
                if largest > 0.0 {
                    let target = largest * 0.95;
                    let mut updated = false;
                    for sb in &mut setbacks {
                        if sb.vertex == vertex && sb.distance > target {
                            sb.distance = target;
                            updated = true;
                        }
                    }
                    if !updated {
                        setbacks.retain(|sb| sb.vertex != vertex);
                    }
                } else {
                    setbacks.retain(|sb| sb.vertex != vertex);
                }
            }
            Err(solidcore_ops::Error::CornerRefused { corner }) if corner < setbacks.len() => {
                setbacks.remove(corner);
            }
            Err(err) => return Err(err),
        }
    }
    round_uniform(body, order, edges, blend, sizes, &[])
}

fn round_uniform(
    body: &Body,
    order: &Order,
    edges: &[usize],
    blend: Blend,
    sizes: &[f64],
    setbacks: &[SetBack],
) -> solidcore_ops::Result<()> {
    blend_ordered(
        body,
        order,
        blend,
        edges,
        sizes,
        setbacks,
        Corners::Filled,
        Default::default(),
    )
    .map(|_| ())
}

// For a flat face meeting a perpendicular wall, scaling along the flat face's
// normal makes the two setbacks equal. Undoing that scale gives the round an
// exact asymmetric section and keeps both rail tangencies and the native end trims.
fn perpendicular_fillet_plane(record: &Record, indices: &[usize]) -> Option<(Vec3, Vec3)> {
    let curved = indices
        .iter()
        .map(|&index| &record.edges[index])
        .find(|edge| !matches!(edge.curve, Curve::Line { .. }))?;
    curved.uses.iter().find_map(|use_| {
        let (origin, axis) = surface_plane(&record.faces[use_.face as usize].surface)?;
        let tolerance = record.tolerance.max(1e-7);
        indices
            .iter()
            .all(|&index| {
                let [a, b] = record.edges[index].uses.as_slice() else {
                    return false;
                };
                let a = &record.faces[a.face as usize].surface;
                let b = &record.faces[b.face as usize].surface;
                let cap = |surface| {
                    surface_plane(surface)
                        .is_some_and(|(_, normal)| squared_length(cross(normal, axis)) < 1e-14)
                };
                (cap(a) && perpendicular_wall(b, axis, tolerance))
                    || (cap(b) && perpendicular_wall(a, axis, tolerance))
            })
            .then_some((origin, axis))
    })
}

fn perpendicular_wall(surface: &Surface, axis: Vec3, tolerance: f64) -> bool {
    if let Some((_, normal)) = surface_plane(surface) {
        return dot(normal, axis).abs() <= 1e-7;
    }
    match surface {
        Surface::Cylinder { frame, .. } => {
            let normal = cross(frame.x_axis.into(), frame.y_axis.into());
            squared_length(cross(axis, normal)) <= 1e-14 * squared_length(normal)
        }
        // Solidcore also stores many exact cylinder and extrusion walls as rational
        // control nets. Parallel control ribs with constant weights prove the ruling.
        Surface::RationalSpline { homogeneous, .. } => {
            ruled_along(homogeneous, axis, tolerance, |[x, y, z, w]| {
                (Vec3::new(x / w, y / w, z / w), *w)
            })
        }
        Surface::Spline { points, .. } => {
            ruled_along(points, axis, tolerance, |p| ((*p).into(), 1.0))
        }
        _ => false,
    }
}

fn ruled_along<T>(
    net: &[Vec<T>],
    axis: Vec3,
    tolerance: f64,
    point: impl Fn(&T) -> (Vec3, f64),
) -> bool {
    let Some(first) = net.first() else {
        return false;
    };
    let (rows, columns) = (net.len(), first.len());
    if rows == 0 || columns == 0 || net.iter().any(|row| row.len() != columns) {
        return false;
    }
    [(false, rows, columns), (true, columns, rows)]
        .into_iter()
        .any(|(transpose, ribs, length)| {
            let at = |i: usize, j: usize| point(if transpose { &net[j][i] } else { &net[i][j] });
            let mut has_span = false;
            let parallel = (0..ribs).all(|i| {
                let (a, weight) = at(i, 0);
                (1..length).all(|j| {
                    let (b, w) = at(i, j);
                    let delta = b - a;
                    has_span |= dot(axis, delta).abs() > tolerance;
                    (w - weight).abs() <= 1e-10 * w.abs().max(weight.abs())
                        && squared_length(cross(axis, delta)) <= tolerance * tolerance
                })
            });
            parallel && has_span
        })
}

fn squared_length(v: Vec3) -> f64 {
    dot(v, v)
}

fn axial_scale(origin: Vec3, axis: Vec3, factor: f64) -> [[f64; 4]; 4] {
    let [x, y, z] = <[f64; 3]>::from(axis);
    let change = factor - 1.0;
    let move_by = -dot(origin, axis) * change;
    [
        [1.0 + change * x * x, change * x * y, change * x * z, 0.0],
        [change * y * x, 1.0 + change * y * y, change * y * z, 0.0],
        [change * z * x, change * z * y, 1.0 + change * z * z, 0.0],
        [move_by * x, move_by * y, move_by * z, 1.0],
    ]
}

// Work on a converted copy so a rejected native blend leaves the timeline's operand intact.
fn round_asymmetric(
    record: &Record,
    indices: &[usize],
    setbacks: [f64; 2],
    flip: bool,
    corner_setback: Option<f64>,
) -> Result<(Body, History), String> {
    let mut kernel = new_kernel();
    let (mut body, order) =
        to_kernel(&mut kernel, record, true).map_err(at("Read asymmetric fillet target"))?;
    let solid = is_manifold_solid(&body).map_err(at("Check asymmetric fillet target"))?;
    let prior = body.face_list().to_vec();
    let faces = order.faces.iter().copied().map(EntityRef::Face);
    let edges = order.edges.iter().copied().map(EntityRef::Edge);
    for (entity, index) in faces.zip(0i64..).chain(edges.zip(0i64..)) {
        body.add_attribute(entity, Attribute::long(ids::USER_1, index, Behavior::Copy))
            .map_err(at("Track asymmetric fillet topology"))?;
    }

    let picked = indices
        .iter()
        .map(|&index| order.edges[index])
        .collect::<Vec<_>>();
    let wedges = picked
        .iter()
        .map(|&edge| wedge_at_middle(&kernel, &mut body, edge))
        .collect::<solidcore::Result<Vec<_>>>()
        .map_err(at("Measure asymmetric fillet wedge"))?;
    let mut session =
        FilletSession::new(&mut kernel, &mut body).map_err(at("Start asymmetric fillet"))?;
    let mut first = Vec::new();
    let mut second = Vec::new();
    for ((&index, &edge), wedge) in indices.iter().zip(&picked).zip(wedges) {
        let u = session
            .blendable_edgeuse(&kernel, edge)
            .map_err(at("Read first fillet face"))?;

        // A planar rail is the first side on a plane-to-curved edge. Otherwise use the
        // record's order so the default assignment is independent of the native orientation.
        let planar = |f: u32| {
            matches!(
                record.faces[f as usize].surface,
                Surface::Plane { .. } | Surface::PlaneThrough { .. }
            )
        };
        let first_face = record.edges[index]
            .uses
            .iter()
            .map(|use_| use_.face)
            .min_by_key(|&face| (!planar(face), face))
            .ok_or("Fillet requires two adjoining faces.")?;
        let native_first =
            edgeuse::face(session.target(), u).map_err(at("Orient asymmetric fillet"))?;
        let swapped = (native_first != Some(order.faces[first_face as usize])) ^ flip;
        let sides = if swapped {
            [setbacks[1], setbacks[0]]
        } else {
            setbacks
        };
        let [offset1, offset2] = ChamferDefinition::new(ChamferSize::Distances(sides), wedge)
            .and_then(|definition| definition.offsets())
            .map_err(at("Measure asymmetric fillet offsets"))?;
        first.push(offset1);
        second.push(offset2);
    }
    let section =
        FilletSurfaceGenerator::GnSection(GnSectionFsg::new(2, GN_THUMBWEIGHT_EQUAL_AREA));
    session
        .prepare_per_edge_two_offsets(&kernel, &picked, &first, &second, &[section])
        .map_err(at("Prepare asymmetric fillet"))?;
    if let Some(dist) = corner_setback {
        let setback_verts = corner_setbacks(record, indices, dist);
        for sb in &setback_verts {
            session.add_set_back_vertex(order.vertices[sb.vertex]);
        }
        session
            .create_corners(&kernel, None)
            .map_err(at("Build asymmetric fillet corners"))?;
        for id in session
            .fillet_corners()
            .map_err(at("Read asymmetric fillet corners"))?
        {
            let kind = session
                .corner(id)
                .map_err(at("Inspect asymmetric fillet corner"))?
                .corner_type();
            if matches!(
                kind,
                KernelCornerType::NByNConvex | KernelCornerType::NByNConcave
            ) {
                session
                    .set_corner_setback(id, dist)
                    .map_err(at("Set asymmetric fillet setback"))?;
            }
        }
        session
            .do_filleting(&mut kernel, None)
            .map_err(at("Asymmetric fillet"))?;
    } else {
        session
            .do_fillet(&mut kernel)
            .map_err(at("Asymmetric fillet"))?;
    }
    drop(session);
    stitch_and_orient(&mut kernel, &mut body, &StitchAndOrientOptions::default())
        .map_err(at("Close asymmetric fillet"))?;
    body.refresh_cached_topology();
    if solid && !is_manifold_solid(&body).map_err(at("Check asymmetric fillet"))? {
        return Err("The asymmetric fillet must leave a closed solid.".into());
    }

    if body.face_list().iter().all(|face| prior.contains(face)) {
        return Err("The asymmetric fillet did not create a rounded face.".into());
    }
    let (result, output) =
        to_record(&mut kernel, &mut body).map_err(at("Read asymmetric fillet result"))?;
    let (rounded, imported) =
        Body::from_record(&result, true).map_err(at("Import asymmetric fillet"))?;
    let (_, final_order) = rounded.to_record().map_err(at("Read fillet topology"))?;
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
    Ok((rounded, History { faces, edges }))
}

pub(crate) fn marks(body: &Brep, entity: EntityRef) -> Vec<usize> {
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
