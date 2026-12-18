use serde::Serialize;
use solidcore_ops::face_surface::FaceSurface;
use solidcore_ops::history::{History, Made, recorded_into};
use solidcore_ops::offset::offset_faces;
use solidcore_ops::{Body, Order};
use solidcore_record::brep::{Brep as Record, Loop};

use crate::model::at;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullFrame {
    pub origin: [f64; 3],
    pub normal: [f64; 3],
}

pub(crate) fn validate_pull_distance(distance: f64) -> Result<(), String> {
    if distance.is_finite() && distance.abs() >= 1e-6 && distance.abs() <= 1e6 {
        Ok(())
    } else {
        Err("Enter a non-zero pull distance.".into())
    }
}

pub(crate) fn pull_faces(
    base: &Body,
    order: &Order,
    indices: &[usize],
    distance: f64,
) -> Result<(Body, History), String> {
    validate_pull_distance(distance)?;
    recorded_into(base, order, Made::Local { moved: indices }, || {
        let (copy, copied_order) = base.copy_with_order(order)?;
        offset_faces(&copy, &copied_order, indices, distance)?;
        Ok(copy)
    })
    .map_err(at("Pull"))
}

fn dist_sq(a: [f64; 3], b: [f64; 3]) -> f64 {
    let dx = a[0] - b[0];
    let dy = a[1] - b[1];
    let dz = a[2] - b[2];
    dx * dx + dy * dy + dz * dz
}

pub(crate) fn pull_face_frame(
    body: &Body,
    record: &Record,
    order: &Order,
    face_idx: usize,
) -> Result<PullFrame, String> {
    let centroid = body
        .face_centroid(order, face_idx, 1e-3)
        .ok()
        .map(|entry| entry.centroid);

    let normal_at = |point: [f64; 3]| {
        body.face_normal_at_point(order, face_idx, point)
            .ok()
            .flatten()
            .map(|normal| normal.value)
    };

    // 1. Area centroid lies directly on the trimmed face (typical for planar faces).
    if let Some(point) = centroid {
        if let Some(normal) = normal_at(point) {
            return Ok(PullFrame {
                origin: point,
                normal,
            });
        }
    }

    // 2. For curved faces (cylinders, fillets, cones, splines) or faces with a center hole,
    // compare the surface UV midpoint against the closest point on the trimmed face to the centroid.
    let closest = centroid.and_then(|point| {
        body.closest_to_point(order, &[face_idx], &[], point)
            .ok()
            .flatten()
    });
    let surface = FaceSurface::of(record, face_idx).ok();
    let mid_candidate = surface.as_ref().and_then(|surf| {
        let [[u0, u1], [v0, v1]] = surf.domain();
        let point = surf.point([(u0 + u1) * 0.5, (v0 + v1) * 0.5]).ok()?;
        let normal = normal_at(point)?;
        Some((point, normal))
    });

    if let (Some((mid_point, mid_normal)), Some(c), Some(near)) =
        (mid_candidate, centroid, &closest)
    {
        let mid_dist = dist_sq(c, mid_point).sqrt();
        // On symmetric closed surfaces (e.g. a full 360° cylinder wall or sphere), the centroid
        // is equidistant from the entire ring, so prefer the UV midpoint away from the seam edge.
        let tol = record.tolerance.max(1e-4) * 10.0 + near.distance * 1e-3;
        if mid_dist <= near.distance + tol {
            return Ok(PullFrame {
                origin: mid_point,
                normal: mid_normal,
            });
        }
    }

    if let Some(near) = closest {
        if let Some(normal) = normal_at(near.to) {
            return Ok(PullFrame {
                origin: near.to,
                normal,
            });
        }
    }

    if let Some((mid_point, mid_normal)) = mid_candidate {
        return Ok(PullFrame {
            origin: mid_point,
            normal: mid_normal,
        });
    }

    // 3. Grid-sample the surface parameter domain to find an interior trimmed point closest to the centroid.
    if let Some(surf) = surface {
        let [[u0, u1], [v0, v1]] = surf.domain();
        let samples = [0.5, 0.3, 0.7, 0.15, 0.85];
        let mut best: Option<(f64, PullFrame)> = None;
        for &su in &samples {
            let u = u0 + (u1 - u0) * su;
            for &sv in &samples {
                let v = v0 + (v1 - v0) * sv;
                let Ok(point) = surf.point([u, v]) else {
                    continue;
                };
                let Some(normal) = normal_at(point) else {
                    continue;
                };
                let score = centroid.map_or_else(
                    || (su - 0.5).hypot(sv - 0.5),
                    |center| dist_sq(point, center),
                );
                if best
                    .as_ref()
                    .is_none_or(|(best_score, _)| score < *best_score)
                {
                    best = Some((
                        score,
                        PullFrame {
                            origin: point,
                            normal,
                        },
                    ));
                }
            }
        }
        if let Some((_, frame)) = best {
            return Ok(frame);
        }
    }

    // 4. Final fallback: planar face normal or normal at the first boundary edge.
    let fallback_origin = centroid.unwrap_or_else(|| face_vertex_center(record, face_idx));
    if let Ok(Some(normal)) = body.face_plane_normal(order, face_idx) {
        return Ok(PullFrame {
            origin: fallback_origin,
            normal: normal.value,
        });
    }
    if let Some(face) = record.faces.get(face_idx) {
        for ring in &face.loops {
            let Loop::Edges { edges } = ring else {
                continue;
            };
            for link in edges {
                if let Ok(normal) = body.face_normal_at_edge(order, link.edge as usize, face_idx) {
                    let origin = centroid.unwrap_or_else(|| {
                        let [v0, v1] = record.edges[link.edge as usize].vertices;
                        let p0 = record.vertices[v0 as usize].point;
                        let p1 = record.vertices[v1 as usize].point;
                        [
                            (p0[0] + p1[0]) * 0.5,
                            (p0[1] + p1[1]) * 0.5,
                            (p0[2] + p1[2]) * 0.5,
                        ]
                    });
                    return Ok(PullFrame {
                        origin,
                        normal: normal.value,
                    });
                }
            }
        }
    }

    Err("Could not determine the pull direction for the selected face.".into())
}

fn face_vertex_center(record: &Record, face_idx: usize) -> [f64; 3] {
    let mut sum = [0.0; 3];
    let mut count = 0usize;
    if let Some(face) = record.faces.get(face_idx) {
        for ring in &face.loops {
            let Loop::Edges { edges } = ring else {
                continue;
            };
            for link in edges {
                for &v in &record.edges[link.edge as usize].vertices {
                    let p = record.vertices[v as usize].point;
                    sum[0] += p[0];
                    sum[1] += p[1];
                    sum[2] += p[2];
                    count += 1;
                }
            }
        }
    }
    if count == 0 {
        [0.0, 0.0, 0.0]
    } else {
        let inv = 1.0 / count as f64;
        [sum[0] * inv, sum[1] * inv, sum[2] * inv]
    }
}
