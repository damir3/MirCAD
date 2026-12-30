//! Sweep and Pipe, and the paths they follow.

use solidcore_ops::blend::tangent_chain;
use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::sweep::controlled::{
    ControlledSweep, Orientation as ControlledOrientation, Piece as ControlledPiece,
    RailFit as ControlledRailFit, sweep_controlled,
};
use solidcore_ops::sweep::{
    Affine as SweepAffine, Curve as SweepCurve, Ends as SweepEnds, SweepFrame, sweep_placed,
    sweep_stations,
};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::{Loop2, Plane, Region2, Vec3};

use crate::model::at;
use crate::primitive::{self, PipeStep};
use crate::sweep_follow::{Laws, check_bends, has_corners, start_at_profile, sweep_follow};

use super::loft::loop_centroid_3d;
use super::math::{cross, dot, magnitude, mat_compose, mat_mul_vec, rotation_mat, unit};
use super::naming::edge_key_index;
use super::profile::{coplanar_planes, normalize_region};
use super::steps::{EdgeKey, SweepOrientation, SweepPathItem, SweepStep};
use super::{BodyId, ModelBody, Part};

impl Part {
    pub(super) fn sweep(&self, step: SweepStep) -> Result<ModelBody, String> {
        if !step.twist.is_finite() || step.twist.abs() > 1440.0 {
            return Err("Twist must be between -1440° and +1440°.".into());
        }
        if !step.end_scale.is_finite() || !(0.01..=100.0).contains(&step.end_scale) {
            return Err("End scale must be between 0.01 and 100.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        if step.path.is_empty() {
            return Err("Select a path to sweep along.".into());
        }

        let plane = self.profile_plane(step.support.as_ref(), step.plane, &step.faces)?;
        let mut profiles = step.profiles;
        for key in &step.faces {
            let (body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All swept profiles and faces must lie on the same plane.".into());
            }
            profiles.push(body.face_region(index, plane)?);
        }
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to sweep.".into());
        }
        let profiles: Vec<Region2> = profiles.into_iter().map(normalize_region).collect();

        let raw_curves = self.sweep_path(&step.path, step.chain_selection)?;

        let centroid = loop_centroid_3d(plane, &profiles[0].outer);
        let (mut path_curves, is_closed) = assemble_sweep_path(raw_curves, plane, centroid)?;
        if is_closed {
            path_curves = start_at_profile(path_curves, plane, centroid)?;
        }

        let mut solids = Vec::with_capacity(profiles.len());
        let mut end_plane: Option<Plane> = None;
        for profile in &profiles {
            let (mut solid, maybe_end) = sweep_loop_along_path(
                &profile.outer,
                plane,
                &path_curves,
                is_closed,
                step.orientation,
                step.twist,
                step.end_scale,
            )?;
            if end_plane.is_none() {
                end_plane = maybe_end;
            }
            for hole in &profile.holes {
                let (void, _) = sweep_loop_along_path(
                    hole,
                    plane,
                    &path_curves,
                    is_closed,
                    step.orientation,
                    step.twist,
                    step.end_scale,
                )?;
                solid = boolean(solid, void, BooleanOp::Subtract)
                    .map_err(at("Sweep profile hole"))?
                    .ok_or("The profile hole removes the entire sweep.")?;
            }
            solids.push(solid);
        }
        let tool = union_all(solids).map_err(at("Combine swept profiles"))?;
        let mut candidates = Vec::new();
        if !is_closed {
            candidates.push(("start".into(), plane));
            if let Some(end) = end_plane {
                if !coplanar_planes(plane, end) {
                    candidates.push(("end".into(), end));
                }
            }
        }
        self.finish_feature(step.id, step.operation, step.target, tool, &candidates)
    }

    pub(super) fn sweep_path(
        &self,
        path: &[SweepPathItem],
        chain_selection: bool,
    ) -> Result<Vec<SweepCurve>, String> {
        // Collect all 3D path curves from sketch segments and body edges.
        let mut raw_curves: Vec<SweepCurve> = Vec::new();
        let mut body_edges = std::collections::BTreeMap::<BodyId, Vec<EdgeKey>>::new();
        for item in path {
            match item {
                SweepPathItem::Sketch {
                    support,
                    plane: path_plane,
                    segments,
                } => {
                    if support.is_some() && path_plane.is_some() {
                        return Err("A face sketch cannot also use a separate plane.".into());
                    }
                    let frame = self.profile_plane(support.as_ref(), *path_plane, &[])?;
                    for seg in segments {
                        let curve = SweepCurve::from_seg2(seg, &frame)
                            .ok_or("Unsupported curve segment in sweep path.")?;
                        raw_curves.push(curve);
                    }
                }
                SweepPathItem::Edge { body, edge } => {
                    let list = body_edges.entry(*body).or_default();
                    if !list.contains(edge) {
                        list.push(edge.clone());
                    }
                }
                SweepPathItem::Space { segments } => {
                    for segment in segments {
                        raw_curves.push(space_curve(segment)?);
                    }
                }
            }
        }
        for (body_id, keys) in body_edges {
            let body = self.body(body_id)?;
            let base = &body.solid.body;
            let (record, order) = base.to_record().map_err(at("Read sweep path edge"))?;
            let edge_keys = body.edge_keys(&record);
            let mut indices = Vec::with_capacity(keys.len());
            for key in &keys {
                let index =
                    edge_key_index(&edge_keys, key).ok_or("The sweep path edge is unavailable.")?;
                if !indices.contains(&index) {
                    indices.push(index);
                }
            }
            if chain_selection {
                if let Ok(chain) = tangent_chain(base, Some(&order), &indices, &[], 1e-3) {
                    indices = chain.members;
                }
            }
            for index in indices {
                let edge = &record.edges[index];
                let curve = edge.nurbs.as_deref().unwrap_or(&edge.curve);
                let pieces = SweepCurve::from_record(curve, edge.interval)
                    .map_err(at("Read sweep path curve"))?;
                raw_curves.extend(pieces);
            }
        }
        if raw_curves.is_empty() {
            return Err("Select a valid curve or edge for the sweep path.".into());
        }

        Ok(raw_curves)
    }

    pub(super) fn pipe(&self, step: PipeStep) -> Result<ModelBody, String> {
        let radius = step.diameter / 2.0;
        if !radius.is_finite() || radius <= 0.0 {
            return Err("Pipe diameter must be positive.".into());
        }
        let inner = match step.wall {
            Some(wall) if wall.is_finite() && wall > 0.0 && wall < radius => Some(radius - wall),
            Some(_) => return Err("Pipe wall must be positive and less than the radius.".into()),
            None => None,
        };
        let raw = self.sweep_path(&step.path, step.chain_selection)?;
        let start = sweep_curve_ends(&raw[0]).ok_or("Invalid pipe path.")?.0;
        let (path, closed) = assemble_sweep_path(
            raw,
            Plane {
                origin: start,
                ..Plane::XY
            },
            start,
        )?;
        let (origin, direction) = eval_sweep_curve(&path[0], 0.0);
        let seed = if dot(direction, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let x =
            unit(seed - direction * dot(seed, direction)).ok_or("Invalid pipe path tangent.")?;
        let plane = Plane {
            origin,
            x,
            y: cross(direction, x),
        };
        let sweep = |radius| {
            sweep_loop_along_path(
                &primitive::circle(radius),
                plane,
                &path,
                closed,
                SweepOrientation::Perpendicular,
                0.0,
                1.0,
            )
        };
        let (mut tool, end) = sweep(radius)?;
        if let Some(inner) = inner {
            tool = boolean(tool, sweep(inner)?.0, BooleanOp::Subtract)
                .map_err(at("Hollow pipe"))?
                .ok_or("The pipe wall is empty.")?;
        }
        let mut faces = Vec::new();
        if !closed {
            faces.push(("start".into(), plane));
            if let Some(end) = end {
                faces.push(("end".into(), end));
            }
        }
        self.finish_feature(step.id, step.operation, step.target, tool, &faces)
    }
}

/// A cubic Bezier segment in space as a curve of a path.
fn space_curve(segment: &[[f64; 3]; 4]) -> Result<SweepCurve, String> {
    if !segment.iter().flatten().all(|value| value.is_finite()) {
        return Err("The spline of the path has an invalid point.".into());
    }
    if segment[1..].iter().all(|point| *point == segment[0]) {
        return Err("The spline of the path has a segment of no length.".into());
    }
    Ok(SweepCurve::Nurbs {
        degree: 3,
        points: segment.map(|[x, y, z]| [x, y, z, 1.0]).to_vec(),
        knots: vec![0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0],
    })
}

pub(super) fn sweep_curve_ends(curve: &SweepCurve) -> Option<(Vec3, Vec3)> {
    match curve {
        SweepCurve::Line { start, end } => Some((Vec3::from(*start), Vec3::from(*end))),
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => {
            let c = Vec3::from(*center);
            let ax = Vec3::from(*axis);
            let r = Vec3::from(*reference);
            let p = cross(ax, r);
            let at = |t: f64| c + (r * t.cos() + p * t.sin()) * *radius;
            Some((at(*start), at(*end)))
        }
        SweepCurve::Nurbs { points, .. } => {
            let a = points.first()?;
            let b = points.last()?;
            Some((Vec3::new(a[0], a[1], a[2]), Vec3::new(b[0], b[1], b[2])))
        }
    }
}

pub(super) fn reverse_sweep_curve(curve: &mut SweepCurve) {
    match curve {
        SweepCurve::Line { start, end } => std::mem::swap(start, end),
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => {
            let c = Vec3::from(*center);
            let ax = Vec3::from(*axis);
            let r = Vec3::from(*reference);
            let p = cross(ax, r);
            let end_pt = c + (r * end.cos() + p * end.sin()) * *radius;
            if let Some(new_ref) = unit(end_pt - c) {
                *axis = [-ax.x, -ax.y, -ax.z];
                *reference = [new_ref.x, new_ref.y, new_ref.z];
                let span = *end - *start;
                *start = 0.0;
                *end = span;
            }
        }
        SweepCurve::Nurbs { points, knots, .. } => {
            points.reverse();
            if let (Some(&k0), Some(&k1)) = (knots.first(), knots.last()) {
                let sum = k0 + k1;
                *knots = knots.iter().rev().map(|&k| sum - k).collect();
            }
        }
    }
}

pub(super) fn assemble_sweep_path(
    mut curves: Vec<SweepCurve>,
    plane: Plane,
    profile_centroid: Vec3,
) -> Result<(Vec<SweepCurve>, bool), String> {
    const GAP_TOL: f64 = 1e-3;
    if curves.is_empty() {
        return Err("Select a path to sweep along.".into());
    }
    let endpoints: Vec<(Vec3, Vec3)> = curves
        .iter()
        .map(sweep_curve_ends)
        .collect::<Option<Vec<_>>>()
        .ok_or("Invalid curve in sweep path.")?;

    let mut ordered = Vec::with_capacity(curves.len());
    let mut used = vec![false; curves.len()];

    // Start from an open endpoint (degree 1) if any exists, otherwise index 0.
    let near = |a: Vec3, b: Vec3| magnitude(a - b) <= GAP_TOL;
    let degree = |pt: Vec3| -> usize {
        endpoints
            .iter()
            .filter(|(s, e)| near(*s, pt) || near(*e, pt))
            .count()
    };
    let mut start_idx = 0usize;
    let mut start_rev = false;
    for (i, &(s, e)) in endpoints.iter().enumerate() {
        if degree(s) == 1 {
            start_idx = i;
            start_rev = false;
            break;
        }
        if degree(e) == 1 {
            start_idx = i;
            start_rev = true;
            break;
        }
    }

    used[start_idx] = true;
    let mut first = curves[start_idx].clone();
    if start_rev {
        reverse_sweep_curve(&mut first);
    }
    let (chain_start, mut tail) = sweep_curve_ends(&first).ok_or("Invalid curve in sweep path.")?;
    ordered.push(first);

    while ordered.len() < curves.len() {
        let mut next: Option<(usize, bool, f64)> = None;
        for (i, &(s, e)) in endpoints.iter().enumerate() {
            if used[i] {
                continue;
            }
            let ds = magnitude(s - tail);
            let de = magnitude(e - tail);
            let (d, rev) = if ds <= de { (ds, false) } else { (de, true) };
            if d <= GAP_TOL && next.is_none_or(|(_, _, best)| d < best) {
                next = Some((i, rev, d));
            }
        }
        let Some((idx, rev, _)) = next else {
            return Err("Sweep path curves must form a single connected chain.".into());
        };
        used[idx] = true;
        let mut piece = curves[idx].clone();
        if rev {
            reverse_sweep_curve(&mut piece);
        }
        tail = sweep_curve_ends(&piece)
            .ok_or("Invalid curve in sweep path.")?
            .1;
        ordered.push(piece);
    }

    // Reorder closed-chain start only if needed; for open chains orient start nearest the profile.
    let is_closed = magnitude(chain_start - tail) <= GAP_TOL;
    if !is_closed {
        let normal = unit(cross(plane.x, plane.y)).unwrap_or(Vec3::Z);
        let d_start_plane = dot(normal, chain_start - plane.origin).abs();
        let d_end_plane = dot(normal, tail - plane.origin).abs();
        let d_start_c = magnitude(chain_start - profile_centroid);
        let d_end_c = magnitude(tail - profile_centroid);
        let flip = if (d_end_plane - d_start_plane).abs() > 1e-4 {
            d_end_plane < d_start_plane
        } else {
            d_end_c + 1e-4 < d_start_c
        };
        if flip {
            ordered.reverse();
            for curve in &mut ordered {
                reverse_sweep_curve(curve);
            }
        }
    }
    curves.clear();
    Ok((ordered, is_closed))
}

fn eval_nurbs_point(degree: usize, points: &[[f64; 4]], knots: &[f64], t: f64) -> Vec3 {
    let n = points.len();
    if n == 0 || knots.len() < n + degree + 1 {
        return Vec3::ZERO;
    }
    let t_min = knots[degree];
    let t_max = knots[n];
    let u = t.clamp(t_min, t_max);
    let span = if u >= t_max {
        n - 1
    } else {
        let mut lo = degree;
        let mut hi = n;
        let mut mid = (lo + hi) / 2;
        while u < knots[mid] || u >= knots[mid + 1] {
            if u < knots[mid] {
                hi = mid;
            } else {
                lo = mid;
            }
            mid = (lo + hi) / 2;
        }
        mid
    };
    let mut basis = vec![0.0; degree + 1];
    let mut left = vec![0.0; degree + 1];
    let mut right = vec![0.0; degree + 1];
    basis[0] = 1.0;
    for j in 1..=degree {
        left[j] = u - knots[span + 1 - j];
        right[j] = knots[span + j] - u;
        let mut saved = 0.0;
        for r in 0..j {
            let denom = right[r + 1] + left[j - r];
            let temp = if denom.abs() > 1e-30 {
                basis[r] / denom
            } else {
                0.0
            };
            basis[r] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        basis[j] = saved;
    }
    let mut hx = 0.0;
    let mut hy = 0.0;
    let mut hz = 0.0;
    let mut hw = 0.0;
    for j in 0..=degree {
        let p = points[span - degree + j];
        let bw = basis[j] * p[3];
        hx += p[0] * bw;
        hy += p[1] * bw;
        hz += p[2] * bw;
        hw += bw;
    }
    if hw.abs() > 1e-30 {
        Vec3::new(hx / hw, hy / hw, hz / hw)
    } else {
        Vec3::ZERO
    }
}

/// The unit tangent of a rational spline at `t`, from its derivative's control points.
fn nurbs_tangent(degree: usize, points: &[[f64; 4]], knots: &[f64], t: f64) -> Option<Vec3> {
    let homogeneous: Vec<[f64; 4]> = points
        .iter()
        .map(|&[x, y, z, w]| [x * w, y * w, z * w, w])
        .collect();
    let slopes: Vec<[f64; 4]> = (1..points.len())
        .map(|i| {
            let span = knots[i + degree] - knots[i];
            let rate = if span > 0.0 {
                degree as f64 / span
            } else {
                0.0
            };
            std::array::from_fn(|k| (homogeneous[i][k] - homogeneous[i - 1][k]) * rate)
        })
        .collect();
    // eval_nurbs_point divides by the weight, so each coordinate is read with weight 1.
    let component = |values: &[[f64; 4]], degree: usize, knots: &[f64], k: usize| {
        let plain: Vec<[f64; 4]> = values.iter().map(|v| [v[k], 0.0, 0.0, 1.0]).collect();
        eval_nurbs_point(degree, &plain, knots, t).x
    };
    let inner = &knots[1..knots.len() - 1];
    let point = eval_nurbs_point(degree, points, knots, t);
    let slope = |k| component(&slopes, degree - 1, inner, k);
    let derivative = Vec3::new(slope(0), slope(1), slope(2)) - point * slope(3);
    let size = points
        .iter()
        .map(|&[x, y, z, _]| magnitude(Vec3::new(x, y, z) - point))
        .fold(0.0, f64::max);
    let domain = knots[points.len()] - knots[degree];
    (magnitude(derivative) * domain > size * 1e-6)
        .then(|| unit(derivative))
        .flatten()
}

pub(crate) fn eval_sweep_curve(curve: &SweepCurve, s: f64) -> (Vec3, Vec3) {
    let s = s.clamp(0.0, 1.0);
    match curve {
        SweepCurve::Line { start, end } => {
            let a = Vec3::from(*start);
            let b = Vec3::from(*end);
            let dir = unit(b - a).unwrap_or(Vec3::Z);
            (a + (b - a) * s, dir)
        }
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => {
            let c = Vec3::from(*center);
            let ax = Vec3::from(*axis);
            let r = Vec3::from(*reference);
            let p = cross(ax, r);
            let t = start + (end - start) * s;
            let pos = c + (r * t.cos() + p * t.sin()) * *radius;
            let tang = (p * t.cos() - r * t.sin()) * (end - start).signum();
            (pos, unit(tang).unwrap_or(Vec3::Z))
        }
        SweepCurve::Nurbs {
            degree,
            points,
            knots,
        } => {
            let t0 = knots[*degree];
            let t1 = knots[points.len()];
            let t = t0 + (t1 - t0) * s;
            let pos = eval_nurbs_point(*degree, points, knots, t);
            // The secant over a short step serves where the derivative vanishes.
            if let Some(tangent) = nurbs_tangent(*degree, points, knots, t) {
                return (pos, tangent);
            }
            let eps = ((t1 - t0) * 1e-5).max(1e-9);
            let ta = (t - eps).max(t0);
            let tb = (t + eps).min(t1);
            let pa = eval_nurbs_point(*degree, points, knots, ta);
            let pb = eval_nurbs_point(*degree, points, knots, tb);
            let tang = unit(pb - pa).unwrap_or(Vec3::Z);
            (pos, tang)
        }
    }
}

fn sample_path_stations(
    path: &[SweepCurve],
    station_count: usize,
) -> Result<Vec<(Vec3, Vec3, f64)>, String> {
    // Oversample densely to build an accurate arc-length table across all pieces.
    const SUB: usize = 64;
    let mut dense_pts: Vec<Vec3> = Vec::with_capacity(path.len() * SUB + 1);
    let mut dense_tans: Vec<Vec3> = Vec::with_capacity(path.len() * SUB + 1);
    let mut dense_s: Vec<f64> = Vec::with_capacity(path.len() * SUB + 1);
    let mut acc = 0.0;
    for (pi, curve) in path.iter().enumerate() {
        let start_k = if pi == 0 { 0 } else { 1 };
        for k in start_k..=SUB {
            let (p, t) = eval_sweep_curve(curve, k as f64 / SUB as f64);
            if let Some(&prev) = dense_pts.last() {
                acc += magnitude(p - prev);
            }
            dense_pts.push(p);
            dense_tans.push(t);
            dense_s.push(acc);
        }
    }
    if acc <= 1e-9 {
        return Err("The sweep path has zero length.".into());
    }
    let mut samples = Vec::with_capacity(station_count);
    let mut cursor = 0usize;
    for i in 0..station_count {
        let u = i as f64 / (station_count - 1) as f64;
        let target = u * acc;
        while cursor + 2 < dense_s.len() && dense_s[cursor + 1] < target {
            cursor += 1;
        }
        let s0 = dense_s[cursor];
        let s1 = dense_s[cursor + 1];
        let alpha = if s1 - s0 > 1e-12 {
            ((target - s0) / (s1 - s0)).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let p = dense_pts[cursor] + (dense_pts[cursor + 1] - dense_pts[cursor]) * alpha;
        let t = unit(dense_tans[cursor] * (1.0 - alpha) + dense_tans[cursor + 1] * alpha)
            .unwrap_or(dense_tans[cursor]);
        samples.push((p, t, u));
    }
    Ok(samples)
}

fn sweep_to_controlled_pieces(path: &[SweepCurve]) -> Option<Vec<ControlledPiece>> {
    let mut pieces = Vec::with_capacity(path.len());
    for curve in path {
        match *curve {
            SweepCurve::Line { start, end } => {
                pieces.push(ControlledPiece::Line { a: start, b: end });
            }
            SweepCurve::Arc {
                center,
                axis,
                reference,
                radius,
                start,
                end,
            } => {
                let angle = end - start;
                if angle <= 0.0 {
                    return None;
                }
                let c = Vec3::from(center);
                let ax = Vec3::from(axis);
                let r = Vec3::from(reference);
                let p = cross(ax, r);
                let start_pt = c + (r * start.cos() + p * start.sin()) * radius;
                pieces.push(ControlledPiece::Arc {
                    centre: center,
                    axis,
                    start: [start_pt.x, start_pt.y, start_pt.z],
                    angle,
                });
            }
            SweepCurve::Nurbs { .. } => return None,
        }
    }
    Some(pieces)
}

pub(super) fn sweep_with_stations(
    profile_curves: &[SweepCurve],
    plane: Plane,
    path: &[SweepCurve],
    ends: SweepEnds,
    orientation: SweepOrientation,
    twist_deg: f64,
    end_scale: f64,
    // Whether the profile lies in `plane`; if not, the plane only says which way it faces.
    flat: bool,
) -> Result<(Body, Option<Plane>), String> {
    let twist_rad = twist_deg.to_radians();
    let count = ((twist_deg.abs() / 15.0).ceil() as usize * 2)
        .max(path.len() * 12)
        .clamp(16, 128)
        + 1;
    let samples = sample_path_stations(path, count)?;
    let (p0, t0, _) = samples[0];
    let normal = unit(cross(plane.x, plane.y)).ok_or("Invalid profile plane.")?;
    let twist_axis_0 = if dot(normal, t0) < 0.0 {
        -normal
    } else {
        normal
    };

    // Build rotation matrices R_i (identity for Parallel; Double-Reflection RMF for Perpendicular).
    let identity = [Vec3::X, Vec3::Y, Vec3::Z];
    let mut rotations: Vec<[Vec3; 3]> = Vec::with_capacity(samples.len());
    rotations.push(identity);

    if orientation == SweepOrientation::Perpendicular {
        // Carry an orthonormal frame (T_i, U_i, V_i) by double reflection (Wang et al. 2008).
        let seed = if dot(t0, Vec3::X).abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let u0 = unit(seed - t0 * dot(seed, t0)).ok_or("Invalid sweep path tangent.")?;
        let v0 = cross(t0, u0);
        let mut prev_p = p0;
        let mut prev_t = t0;
        let mut prev_u = u0;

        for &(cur_p, cur_t, _) in samples.iter().skip(1) {
            let v1 = cur_p - prev_p;
            let c1 = dot(v1, v1);
            let (t_l, u_l) = if c1 > 1e-18 {
                (
                    prev_t - v1 * (2.0 / c1 * dot(v1, prev_t)),
                    prev_u - v1 * (2.0 / c1 * dot(v1, prev_u)),
                )
            } else {
                (prev_t, prev_u)
            };
            let v2 = cur_t - t_l;
            let c2 = dot(v2, v2);
            let cur_u = if c2 > 1e-18 {
                unit(u_l - v2 * (2.0 / c2 * dot(v2, u_l))).unwrap_or(u_l)
            } else {
                u_l
            };
            let cur_u = unit(cur_u - cur_t * dot(cur_u, cur_t)).unwrap_or(cur_u);
            let cur_v = cross(cur_t, cur_u);

            // R maps [t0, u0, v0] -> [cur_t, cur_u, cur_v]: R * e = cur_t*(t0.e) + cur_u*(u0.e) + cur_v*(v0.e)
            let map = |e: Vec3| cur_t * dot(t0, e) + cur_u * dot(u0, e) + cur_v * dot(v0, e);
            rotations.push([map(Vec3::X), map(Vec3::Y), map(Vec3::Z)]);

            prev_p = cur_p;
            prev_t = cur_t;
            prev_u = cur_u;
        }
    } else {
        for &(_, t, _) in samples.iter().skip(1) {
            if flat && dot(normal, t).abs() < 1e-3 {
                return Err(
                    "With Parallel orientation, the path cannot run tangent to the profile plane."
                        .into(),
                );
            }
            rotations.push(identity);
        }
    }

    let mut stations = Vec::with_capacity(samples.len());
    for (&(p, _, u), &rot) in samples.iter().zip(&rotations) {
        let local_axis = unit(mat_mul_vec(&rot, twist_axis_0)).unwrap_or(twist_axis_0);
        let twist_mat = if twist_rad.abs() > 1e-9 {
            rotation_mat(local_axis, twist_rad * u)
        } else {
            identity
        };
        let scale = 1.0 + (end_scale - 1.0) * u;
        let combined = mat_compose(&twist_mat, &rot);
        let m = [
            combined[0] * scale,
            combined[1] * scale,
            combined[2] * scale,
        ];
        let t = p - mat_mul_vec(&m, p0);
        stations.push(SweepAffine {
            m: [
                [m[0].x, m[0].y, m[0].z],
                [m[1].x, m[1].y, m[1].z],
                [m[2].x, m[2].y, m[2].z],
            ],
            t: [t.x, t.y, t.z],
        });
    }

    let body = sweep_stations(profile_curves, &stations, ends).map_err(at("Sweep profile"))?;
    let end_plane = if ends == SweepEnds::Joined {
        None
    } else {
        let (p_end, _, _) = *samples.last().unwrap();
        let r_end = *rotations.last().unwrap();
        Some(Plane {
            origin: p_end + mat_mul_vec(&r_end, plane.origin - p0),
            x: mat_mul_vec(&r_end, plane.x),
            y: mat_mul_vec(&r_end, plane.y),
        })
    };
    Ok((body, end_plane))
}

fn plane_from_affine(plane: Plane, affine: &SweepAffine) -> Option<Plane> {
    let m = [
        Vec3::from(affine.m[0]),
        Vec3::from(affine.m[1]),
        Vec3::from(affine.m[2]),
    ];
    let t = Vec3::from(affine.t);
    let origin = mat_mul_vec(&m, plane.origin) + t;
    let x = unit(mat_mul_vec(&m, plane.x))?;
    let y_raw = mat_mul_vec(&m, plane.y);
    let y = unit(y_raw - x * dot(y_raw, x))?;
    Some(Plane { origin, x, y })
}

fn sweep_loop_along_path(
    lp: &Loop2,
    plane: Plane,
    path: &[SweepCurve],
    is_closed: bool,
    orientation: SweepOrientation,
    twist_deg: f64,
    end_scale: f64,
) -> Result<(Body, Option<Plane>), String> {
    let profile_curves = lp
        .segs
        .iter()
        .map(|seg| SweepCurve::from_seg2(seg, &plane))
        .collect::<Option<Vec<_>>>()
        .ok_or("Unsupported curve segment in swept profile.")?;
    let has_laws = twist_deg.abs() > 1e-6 || (end_scale - 1.0).abs() > 1e-6;

    if is_closed && has_laws {
        let turns = twist_deg / 360.0;
        if (end_scale - 1.0).abs() > 1e-6 || (turns - turns.round()).abs() > 1e-4 {
            return Err(
                "A closed sweep path requires End Scale = 1 and Twist as a multiple of 360°."
                    .into(),
            );
        }
    }

    let ends = if is_closed {
        SweepEnds::Joined
    } else {
        SweepEnds::Capped
    };
    let laws = Laws {
        twist: twist_deg.to_radians(),
        end_scale,
    };
    if has_laws && orientation == SweepOrientation::Perpendicular {
        if has_corners(path, is_closed) {
            return sweep_follow(lp, plane, path, is_closed, laws);
        }
        check_bends(lp, plane, path, laws)?;
    }

    if !has_laws {
        if orientation == SweepOrientation::Perpendicular {
            return sweep_follow(lp, plane, path, is_closed, laws);
        }
        if let Ok((body, placed, _)) =
            sweep_placed(&profile_curves, path, SweepFrame::Translate, true)
        {
            let end_plane = (!is_closed)
                .then(|| plane_from_affine(plane, &placed[2]))
                .flatten();
            return Ok((body, end_plane));
        }
        // Fallback to station sweep when sweep_placed declines (e.g. undecided curve shape).
        return sweep_with_stations(
            &profile_curves,
            plane,
            path,
            ends,
            orientation,
            0.0,
            1.0,
            true,
        );
    }

    if !is_closed {
        if let Some(pieces) = sweep_to_controlled_pieces(path) {
            let normal = unit(cross(plane.x, plane.y)).ok_or("Invalid profile plane.")?;
            let laws = ControlledSweep {
                orientation: match orientation {
                    SweepOrientation::Parallel => ControlledOrientation::Parallel,
                    SweepOrientation::Perpendicular => ControlledOrientation::Perpendicular,
                },
                twist: twist_deg.to_radians(),
                end_scale,
                rails: Vec::new(),
                rail_fit: ControlledRailFit::Scale,
            };
            if let Ok((body, _)) = sweep_controlled(
                &profile_curves,
                [normal.x, normal.y, normal.z],
                &pieces,
                &laws,
            ) {
                let (p0, _) = eval_sweep_curve(&path[0], 0.0);
                let (p_end, _) = eval_sweep_curve(path.last().unwrap(), 1.0);
                let end_plane = if orientation == SweepOrientation::Parallel {
                    Some(Plane {
                        origin: plane.origin + (p_end - p0),
                        ..plane
                    })
                } else {
                    // Estimate end plane from RMF stations for cap naming.
                    sample_path_stations(path, 32).ok().map(|samples| {
                        let (_, t0, _) = samples[0];
                        let (_, t_end, _) = *samples.last().unwrap();
                        let axis = cross(t0, t_end);
                        let sin = magnitude(axis);
                        let cos = dot(t0, t_end).clamp(-1.0, 1.0);
                        let rot = if let Some(ax) = unit(axis).filter(|_| sin > 1e-9) {
                            rotation_mat(ax, sin.atan2(cos))
                        } else {
                            [Vec3::X, Vec3::Y, Vec3::Z]
                        };
                        Plane {
                            origin: p_end + mat_mul_vec(&rot, plane.origin - p0),
                            x: mat_mul_vec(&rot, plane.x),
                            y: mat_mul_vec(&rot, plane.y),
                        }
                    })
                };
                return Ok((body, end_plane));
            }
        }
    }

    sweep_with_stations(
        &profile_curves,
        plane,
        path,
        ends,
        orientation,
        twist_deg,
        end_scale,
        true,
    )
}
