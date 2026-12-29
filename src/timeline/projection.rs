//! Edges and faces of a body as sketch geometry.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use solidcore_ops::prism::{PlanarPiece, planar_edges};
use solidcore_ops::spline_projection::split_spline;
use solidcore_record::brep::{Brep, Curve, Edge, Loop};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::at;

use super::math::{cross, dot, unit};
use super::profile::{
    Side, loop_signed_area, profile_line_sides, reverse_loop, reverse_seg2, same_line_segment,
};
use super::steps::{EdgeKey, FaceKey};
use super::{ModelBody, NamedFace, Part};

#[derive(Serialize)]
pub(crate) struct FaceProjection {
    pub frame: Plane,
    pub edges: Vec<ProjectedEdge>,
    pub region: Option<Region2>,
}

#[derive(Serialize)]
pub struct ProjectedEdge {
    pub(super) key: String,
    pub(super) segments: Vec<Seg2>,
    pub(super) approximate: bool,
    pub(super) vertices: [[f64; 2]; 2],
    points: Vec<[f64; 2]>,
    pub(super) line: Option<ProjectedLine>,
    /// Projected on its own, not as a boundary edge of the supporting face.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    reference: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    construction: bool,
}

impl ProjectedEdge {
    pub(crate) fn reference(
        key: String,
        construction: bool,
        segments: Vec<Seg2>,
        approximate: bool,
        vertices: [[f64; 2]; 2],
        points: Vec<[f64; 2]>,
    ) -> Self {
        Self {
            key,
            segments,
            approximate,
            vertices,
            points,
            line: None,
            reference: true,
            construction,
        }
    }
}

#[derive(Serialize)]
pub struct ProjectedLine {
    pub(super) neighbour: FaceKey,
    pub(super) a: [f64; 2],
    pub(super) b: [f64; 2],
}

impl Part {
    pub fn projection(&self, support: &FaceKey) -> Result<Vec<ProjectedEdge>, String> {
        Ok(self.face_projection(support)?.edges)
    }

    pub(crate) fn face_projection(&self, support: &FaceKey) -> Result<FaceProjection, String> {
        self.sketch_projection(support, false)
    }

    pub(crate) fn sketch_projection(
        &self,
        support: &FaceKey,
        z_up: bool,
    ) -> Result<FaceProjection, String> {
        let (body, index, mut support) = self.support(support)?;
        // Orient the frame before projecting curves so their local coordinates
        // and the outward normal stay consistent. Older sketches keep their axes.
        let frame = &mut support.frame;
        let normal = cross(frame.x, frame.y);
        if z_up && normal.z.abs() < 1e-8 {
            if let Some(right) = unit(cross(Vec3::Z, normal)) {
                frame.x = right;
                frame.y = cross(normal, right);
            }
        }
        Ok(FaceProjection {
            frame: support.frame,
            edges: body.projection(index, &support)?,
            region: body.face_region(index, support.frame).ok(),
        })
    }
}

impl ModelBody {
    pub(super) fn face_region(&self, index: usize, frame: Plane) -> Result<Region2, String> {
        self.read_face_region(index, frame, false)
            .map(|(region, _)| region)
    }

    pub(super) fn read_face_region(
        &self,
        index: usize,
        frame: Plane,
        round_splines: bool,
    ) -> Result<(Region2, bool), String> {
        let (record, order) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read face boundary"))?;
        let face = record
            .faces
            .get(index)
            .ok_or_else(|| "Supporting face index is out of range.".to_string())?;
        let mut seen = HashSet::new();
        let indices: Vec<usize> = face
            .loops
            .iter()
            .flat_map(|boundary| match boundary {
                Loop::Edges { edges } => edges.as_slice(),
                _ => &[],
            })
            .map(|edge| edge.edge as usize)
            .filter(|edge| seen.insert(*edge))
            .collect();
        if indices.is_empty() {
            return Err("Face has no boundary edges.".into());
        }
        let exact = planar_edges(&self.solid.body, &order, &frame, &indices)
            .map_err(at("Project face boundary"))?;
        let mut mesh_cache = None;
        let project = |p: Vec3| {
            let p = p - frame.origin;
            Vec2::new(dot(frame.x, p), dot(frame.y, p))
        };
        let mut edge_segs: HashMap<usize, Vec<Seg2>> = HashMap::new();
        let mut fitted_arc = false;
        for (edge_id, pieces) in indices.into_iter().zip(exact.pieces) {
            if round_splines && matches!(pieces.as_deref(), Some([PlanarPiece::Spline(_)])) {
                let edge = &record.edges[edge_id];
                if let Some(segments) = fit_circular_face_edge(&record, edge, &frame) {
                    fitted_arc = true;
                    edge_segs.insert(edge_id, segments);
                    continue;
                }
            }
            let exact_segments = pieces
                .and_then(|pieces| {
                    pieces
                        .into_iter()
                        .map(editable_segments)
                        .collect::<Option<Vec<_>>>()
                        .map(|spans| spans.into_iter().flatten().collect::<Vec<_>>())
                })
                .filter(|segments| !segments.is_empty());
            let segments = if let Some(segments) = exact_segments {
                segments
            } else {
                let mesh = match &mesh_cache {
                    Some(mesh) => mesh,
                    None => mesh_cache.insert(self.solid.mesh()?),
                };
                let mut points: Vec<Vec2> = mesh
                    .edges
                    .get(edge_id)
                    .into_iter()
                    .flatten()
                    .copied()
                    .map(project)
                    .collect();
                if points.len() < 2 {
                    let edge = &record.edges[edge_id];
                    points = edge
                        .vertices
                        .iter()
                        .map(|&v| project(Vec3::from(record.vertices[v as usize].point)))
                        .collect();
                }
                points
                    .windows(2)
                    .filter(|pair| pair[0] != pair[1])
                    .map(|pair| Seg2::Line {
                        a: pair[0],
                        b: pair[1],
                    })
                    .collect()
            };
            edge_segs.insert(edge_id, segments);
        }

        let mut loops = Vec::new();
        for boundary in &face.loops {
            let Loop::Edges { edges } = boundary else {
                continue;
            };
            let mut segs = Vec::new();
            for oriented in edges {
                let Some(raw) = edge_segs.get(&(oriented.edge as usize)) else {
                    continue;
                };
                if oriented.forward {
                    segs.extend(raw.iter().copied());
                } else {
                    segs.extend(raw.iter().rev().copied().map(reverse_seg2));
                }
            }
            if segs.is_empty() {
                continue;
            }
            let lp = Loop2 { segs };
            let area = loop_signed_area(&lp);
            loops.push((area, lp));
        }
        if loops.is_empty() {
            return Err("Face has no closed boundary loops.".into());
        }
        let outer_index = loops
            .iter()
            .enumerate()
            .max_by(|(_, (a, _)), (_, (b, _))| a.abs().total_cmp(&b.abs()))
            .map(|(i, _)| i)
            .unwrap();
        let (outer_area, mut outer) = loops.remove(outer_index);
        if outer_area < 0.0 {
            outer = reverse_loop(outer);
        }
        let holes = loops
            .into_iter()
            .map(|(area, lp)| if area > 0.0 { reverse_loop(lp) } else { lp })
            .collect();
        Ok((Region2 { outer, holes }, fitted_arc))
    }

    pub(super) fn face_sides(&self, index: usize, frame: Plane, profile: &Region2) -> Vec<Side> {
        let mut sides = Vec::new();
        if let Ok((record, _)) = self.solid.body.to_record() {
            if let Some(face) = record.faces.get(index) {
                let project = |p: Vec3| {
                    let p = p - frame.origin;
                    Vec2::new(dot(frame.x, p), dot(frame.y, p))
                };
                let mut neighbour_counts: HashMap<FaceKey, usize> = HashMap::new();
                let mut seen = HashSet::new();
                let mut raw_edges = Vec::new();
                for boundary in &face.loops {
                    let Loop::Edges { edges } = boundary else {
                        continue;
                    };
                    for oriented in edges {
                        let edge_id = oriented.edge as usize;
                        if !seen.insert(edge_id) {
                            continue;
                        }
                        let edge = &record.edges[edge_id];
                        let [v0, v1] = edge
                            .vertices
                            .map(|v| Vec3::from(record.vertices[v as usize].point));
                        let mut others = edge
                            .uses
                            .iter()
                            .filter(|usage| usage.face as usize != index);
                        let neighbour = others
                            .next()
                            .filter(|_| others.next().is_none())
                            .and_then(|usage| self.faces[usage.face as usize].as_ref());
                        if let Some(neighbour) = neighbour {
                            let tangent = cross(
                                cross(frame.x, frame.y),
                                cross(neighbour.frame.x, neighbour.frame.y),
                            );
                            if dot(tangent, tangent) >= 1e-12 && dot(v1 - v0, v1 - v0) >= 1e-14 {
                                *neighbour_counts.entry(neighbour.key.clone()).or_insert(0) += 1;
                                raw_edges.push((neighbour.key.clone(), project(v0), project(v1)));
                            }
                        }
                    }
                }
                for (key, a, b) in raw_edges {
                    if neighbour_counts.get(&key) == Some(&1) {
                        sides.push(Side {
                            id: format!("face:{}:{}", key.feature, key.role),
                            a,
                            b,
                        });
                    }
                }
            }
        }
        // Supplement any straight profile segments that did not come from a unique named neighbour.
        for candidate in profile_line_sides(profile) {
            let already = sides
                .iter()
                .any(|existing| same_line_segment(existing, &candidate));
            if !already {
                sides.push(candidate);
            }
        }
        sides
    }

    pub(super) fn projection(
        &self,
        index: usize,
        support: &NamedFace,
    ) -> Result<Vec<ProjectedEdge>, String> {
        let (record, order) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read supporting face"))?;
        let mesh = self.solid.mesh()?;
        let frame = support.frame;
        let project = |p: Vec3| {
            let p = p - frame.origin;
            [dot(frame.x, p), dot(frame.y, p)]
        };
        let mut seen = HashSet::new();
        let indices: Vec<_> = record.faces[index]
            .loops
            .iter()
            .flat_map(|boundary| match boundary {
                Loop::Edges { edges } => edges.as_slice(),
                _ => &[],
            })
            .map(|edge| edge.edge as usize)
            .filter(|edge| seen.insert(*edge))
            .collect();
        let exact = planar_edges(&self.solid.body, &order, &frame, &indices)
            .map_err(at("Project boundary curves"))?;
        let edge_keys = self.edge_keys(&record);
        let mut result = Vec::new();
        for (&edge_id, pieces) in indices.iter().zip(exact.pieces) {
            let edge = &record.edges[edge_id];
            let world_vertices = edge
                .vertices
                .map(|vertex| Vec3::from(record.vertices[vertex as usize].point));
            let vertices = world_vertices.map(project);
            let mut points: Vec<_> = mesh
                .edges
                .get(edge_id)
                .into_iter()
                .flatten()
                .copied()
                .map(project)
                .collect();
            let mut others = edge
                .uses
                .iter()
                .filter(|usage| usage.face as usize != index);
            let neighbour = others
                .next()
                .and_then(|usage| self.faces[usage.face as usize].as_ref());
            let line = neighbour
                .filter(|_| others.next().is_none())
                .and_then(|neighbour| {
                    let tangent = cross(
                        cross(frame.x, frame.y),
                        cross(neighbour.frame.x, neighbour.frame.y),
                    );
                    if dot(tangent, tangent) < 1e-12 {
                        return None;
                    }
                    let [a, b] = world_vertices;
                    if dot(b - a, b - a) < 1e-14 {
                        return None;
                    }
                    let (a, b) = if dot(tangent, b - a) > 0.0 {
                        (a, b)
                    } else {
                        (b, a)
                    };
                    Some(ProjectedLine {
                        neighbour: neighbour.key.clone(),
                        a: project(a),
                        b: project(b),
                    })
                });
            if points.len() < 2 {
                points = vertices.to_vec();
            }
            let exact_segments = pieces
                .and_then(|pieces| {
                    pieces
                        .into_iter()
                        .map(editable_segments)
                        .collect::<Option<Vec<_>>>()
                        .map(|spans| spans.into_iter().flatten().collect::<Vec<_>>())
                })
                .filter(|segments| !segments.is_empty());
            let approximate = exact_segments.is_none();
            let segments = exact_segments.unwrap_or_else(|| {
                points
                    .windows(2)
                    .filter(|pair| pair[0] != pair[1])
                    .map(|pair| Seg2::Line {
                        a: pair[0].into(),
                        b: pair[1].into(),
                    })
                    .collect()
            });
            result.push(ProjectedEdge {
                key: String::new(),
                vertices,
                points,
                line,
                segments,
                approximate,
                reference: false,
                construction: false,
            });
        }
        let mut counts = HashMap::new();
        for line in result.iter().filter_map(|edge| edge.line.as_ref()) {
            *counts.entry(line.neighbour.clone()).or_insert(0) += 1;
        }
        let mut base_keys: Vec<String> = Vec::with_capacity(result.len());
        for (&edge_id, edge) in indices.iter().zip(&mut result) {
            if edge
                .line
                .as_ref()
                .is_some_and(|line| counts[&line.neighbour] > 1)
            {
                edge.line = None;
            }
            if let Some(line) = edge.line.as_ref() {
                base_keys.push(format!(
                    "face:{}:{}",
                    line.neighbour.feature, line.neighbour.role
                ));
                continue;
            }
            if edge.segments.len() == 1 {
                if let Seg2::Line { a, b } = edge.segments[0] {
                    let swap = if (a.y - b.y).abs() > 1e-6 {
                        a.y > b.y
                    } else {
                        a.x > b.x
                    };
                    if swap {
                        edge.segments[0] = Seg2::Line { a: b, b: a };
                    }
                }
            }
            let mut others = record.edges[edge_id]
                .uses
                .iter()
                .filter(|usage| usage.face as usize != index);
            let named_neighbour =
                others
                    .next()
                    .filter(|_| others.next().is_none())
                    .and_then(|usage| {
                        let face_idx = usage.face as usize;
                        self.edge_faces[face_idx]
                            .as_ref()
                            .or_else(|| self.faces[face_idx].as_ref().map(|face| &face.key))
                    });
            let stable = if let Some(neighbour) = named_neighbour {
                format!("edge:face:{}:{}", neighbour.feature, neighbour.role)
            } else {
                edge_keys
                    .get(edge_id)
                    .and_then(Option::as_ref)
                    .map(projected_edge_key)
                    .unwrap_or_else(|| geometry_key(&edge.segments))
            };
            base_keys.push(stable);
        }
        let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
        for (pos, base) in base_keys.iter().enumerate() {
            groups.entry(base.clone()).or_default().push(pos);
        }
        for (base, mut group) in groups {
            if group.len() > 1 {
                group.sort_by_key(|&pos| projected_edge_sort_key(&result[pos]));
            }
            for (rank, pos) in group.into_iter().enumerate() {
                result[pos].key = if rank == 0 {
                    base.clone()
                } else {
                    format!("{base}:{}", rank + 1)
                };
            }
        }
        Ok(result)
    }
}

pub(crate) fn straight_edge_points(record: &Brep, edge: &Edge) -> Option<[Vec3; 2]> {
    let [a, b] = edge
        .vertices
        .map(|i| Vec3::from(record.vertices[i as usize].point));
    let direction = unit(b - a)?;
    let tolerance = record.tolerance.max(1e-7);
    let on_line = |p: Vec3| {
        let offset = cross(direction, p - a);
        dot(offset, offset) <= tolerance * tolerance
    };
    let straight = match &edge.curve {
        Curve::Line { .. } => true,
        Curve::Spline { points, .. } | Curve::Polyline { points } => {
            points.iter().all(|p| on_line((*p).into()))
        }
        Curve::RationalSpline { homogeneous, .. } => homogeneous
            .iter()
            .all(|p| p[3] != 0.0 && on_line(Vec3::new(p[0], p[1], p[2]) / p[3])),
        _ => false,
    };
    straight.then_some([a, b])
}

pub(crate) fn edge_arc_center(edge: &Edge) -> Option<Vec3> {
    match &edge.curve {
        Curve::Circle { frame, .. } | Curve::Ellipse { frame, .. } => Some(frame.origin.into()),
        Curve::SurfaceIntersection { leader, .. } => match leader.as_ref() {
            Curve::Circle { frame, .. } | Curve::Ellipse { frame, .. } => Some(frame.origin.into()),
            _ => None,
        },
        _ => None,
    }
}

// A rounded wall may leave a single spline on a planar face. Sweeping its individual
// Bézier spans creates several walls along that edge, which can defeat a face-to-face union.
fn fit_circular_face_edge(record: &Brep, edge: &Edge, plane: &Plane) -> Option<Vec<Seg2>> {
    use solidcore::curve::from_parameters::from_parameters;
    use solidcore::prism::read::{PlanarPiece as NativePlanarPiece, Run, circular_boundary};
    use solidcore_convert::{curve, plane as kernel_plane, record_seg2, record_vec3, vec2, vec3};
    use solidcore_ops::sketch_arc::three_point_circle;

    let tolerance = record.tolerance.min(edge.tolerance);
    if !matches!(edge.curve, Curve::Spline { .. }) || !(tolerance > 0.0 && tolerance.is_finite()) {
        return None;
    }
    let kernel = crate::model::new_kernel();
    let native = from_parameters(&kernel, &curve(&edge.curve).ok()?, edge.interval).ok()?;
    let ends = edge
        .vertices
        .map(|index| Vec3::from(record.vertices[index as usize].point));
    let mid_parameter = native.interval.min().midpoint(native.interval.max());
    let mid = native.curve.evaluate_point(&kernel, mid_parameter).ok()?;
    let project = |point: Vec3| {
        let offset = point - plane.origin;
        [dot(offset, plane.x), dot(offset, plane.y)]
    };
    let (center, radius, _) = three_point_circle(
        project(ends[0]),
        project(ends[1]),
        project(record_vec3(mid)),
    )?;
    let run = Run {
        curve: &native.curve,
        interval: native.interval,
        forward: true,
        ends: ends.map(|point| vec3(point).into()),
    };
    let mut work = 262_144;
    circular_boundary(
        &kernel,
        &run,
        &kernel_plane(plane),
        vec2(Vec2::new(center[0], center[1])),
        radius,
        tolerance,
        &mut work,
    )?
    .into_iter()
    .map(|piece| match piece {
        NativePlanarPiece::Seg(segment) => Some(record_seg2(&segment)),
        NativePlanarPiece::Spline(_) => None,
    })
    .collect()
}

pub(crate) fn editable_segments(piece: PlanarPiece) -> Option<Vec<Seg2>> {
    match piece {
        PlanarPiece::Seg(segment @ (Seg2::Line { .. } | Seg2::Arc { .. } | Seg2::Cubic { .. })) => {
            Some(vec![segment])
        }
        PlanarPiece::Spline(spline) if spline.degree <= 3 && spline.weights.is_empty() => {
            split_spline(&spline, spline.degree + 1)
                .ok()?
                .into_iter()
                .map(|span| match span.points.as_slice() {
                    [a, b] => Some(Seg2::Line { a: *a, b: *b }),
                    [a, m, b] => Some(Seg2::Cubic {
                        p0: *a,
                        p1: *a + (*m - *a) * (2.0 / 3.0),
                        p2: *b + (*m - *b) * (2.0 / 3.0),
                        p3: *b,
                    }),
                    [a, b, c, d] => Some(Seg2::Cubic {
                        p0: *a,
                        p1: *b,
                        p2: *c,
                        p3: *d,
                    }),
                    _ => None,
                })
                .collect()
        }
        _ => None,
    }
}

fn projected_edge_sort_key(edge: &ProjectedEdge) -> [i64; 6] {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut sum_x = 0.0;
    let mut sum_y = 0.0;
    let mut count = 0usize;
    let mut push = |x: f64, y: f64| {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
        sum_x += x;
        sum_y += y;
        count += 1;
    };
    let pts: &[[f64; 2]] = if edge.points.is_empty() {
        &edge.vertices
    } else {
        &edge.points
    };
    for &[x, y] in pts {
        push(x, y);
    }
    let (mx, my) = if count > 0 {
        (sum_x / count as f64, sum_y / count as f64)
    } else {
        (0.0, 0.0)
    };
    let q = |v: f64| (v * 1e4).round() as i64;
    [q(mx), q(my), q(min_x), q(min_y), q(max_x), q(max_y)]
}

pub(super) fn projected_edge_key(edge_key: &EdgeKey) -> String {
    match edge_key {
        EdgeKey::Faces { faces: [a, b] } => {
            format!(
                "edge:faces:{}:{}:{}:{}",
                a.feature, a.role, b.feature, b.role
            )
        }
        EdgeKey::Border { face, border } => {
            format!("edge:border:{}:{}:{border}", face.feature, face.role)
        }
        EdgeKey::Topology {
            feature,
            signature,
            index,
            ..
        } => format!("edge:topo:{feature}:{signature}:{index}"),
    }
}

fn geometry_key(segments: &[Seg2]) -> String {
    let rounded = |value: f64| (value * 1e6).round() as i64;
    let coordinates = |point: Vec2| [rounded(point.x), rounded(point.y)];
    let mut pieces = Vec::new();
    for segment in segments {
        let mut values = match *segment {
            Seg2::Line { a, b } => vec![coordinates(a), coordinates(b)],
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                if sweep.abs() >= std::f64::consts::TAU - 1e-8 {
                    pieces.push(vec![coordinates(center), [rounded(radius), i64::MAX]]);
                    continue;
                }
                let at = |t: f64| coordinates(center + Vec2::new(t.cos(), t.sin()) * radius);
                vec![at(start), at(start + sweep / 2.0), at(start + sweep)]
            }
            Seg2::Cubic { p0, p1, p2, p3 } => vec![
                coordinates(p0),
                coordinates(p1),
                coordinates(p2),
                coordinates(p3),
            ],
            _ => continue,
        };
        if values.iter().rev().cmp(values.iter()).is_lt() {
            values.reverse();
        }
        pieces.push(values);
    }
    pieces.sort();
    let mut hash = 0xcbf29ce484222325_u64;
    for piece in pieces {
        for value in std::iter::once(piece.len() as i64).chain(piece.into_iter().flatten()) {
            for byte in value.to_le_bytes() {
                hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
            }
        }
    }
    format!("boundary:{hash:016x}")
}
