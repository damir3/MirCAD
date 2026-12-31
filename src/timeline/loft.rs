//! Loft.

use solidcore_ops::boolean::boolean;
use solidcore_ops::sweep::railed::{RailLoft, RailSection, loft_rails, polyline_rail};
use solidcore_ops::sweep::{
    Curve as SweepCurve, LoftOptions, LoftSection, join_profile_pieces, loft_with,
    match_loft_sections,
};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::at;

use super::math::{cross, dot, magnitude};
use super::profile::{coplanar_planes, loop_signed_area, normalize_region, reverse_loop};
use super::steps::{LoftProfile, LoftStep, SweepPathItem};
use super::sweep::eval_sweep_curve;
use super::{ModelBody, Part};

impl Part {
    /// Each selected curve is one guide, even when a fitted spline has several spans.
    pub(super) fn loft_rails(&self, rails: &[SweepPathItem]) -> Result<Vec<SweepCurve>, String> {
        if rails.len() > 16 {
            return Err("Select at most 16 loft rails.".into());
        }
        rails
            .iter()
            .enumerate()
            .map(|(index, rail)| {
                let result = (|| {
                    let curves = self.sweep_path(std::slice::from_ref(rail), false)?;
                    if curves.len() == 1 {
                        return Ok(curves[0].clone());
                    }
                    if curves.windows(2).any(|pair| {
                        magnitude(
                            eval_sweep_curve(&pair[0], 1.0).0 - eval_sweep_curve(&pair[1], 0.0).0,
                        ) > 1e-6
                    }) {
                        return Err("The rail must be a connected curve.".into());
                    }
                    if curves
                        .iter()
                        .all(|curve| matches!(curve, SweepCurve::Line { .. }))
                    {
                        let mut points = Vec::new();
                        for curve in &curves {
                            let SweepCurve::Line { start, end } = curve else {
                                unreachable!()
                            };
                            if points.is_empty() {
                                points.push(*start);
                            }
                            points.push(*end);
                        }
                        return polyline_rail(&points).map_err(at("Join rail"));
                    }
                    join_profile_pieces(&curves).map_err(at("Join rail spline"))
                })();
                result.map_err(|error| format!("Rail {}: {error}", index + 1))
            })
            .collect()
    }

    pub(super) fn loft(&self, step: LoftStep) -> Result<ModelBody, String> {
        if step.profiles.len() < 2 {
            return Err("Select at least two profiles to loft.".into());
        }
        let mut resolved: Vec<(Plane, Region2)> = Vec::with_capacity(step.profiles.len());
        for entry in step.profiles {
            let (plane, region) = match entry {
                LoftProfile::Sketch {
                    support,
                    plane,
                    profile,
                } => {
                    if support.is_some() && plane.is_some() {
                        return Err("A face sketch cannot also use a separate plane.".into());
                    }
                    let frame = self.profile_plane(support.as_ref(), plane, &[])?;
                    (frame, normalize_region(profile))
                }
                LoftProfile::Face { face } => {
                    let (body, index, named) = self.support(&face)?;
                    let region = normalize_region(body.face_region(index, named.frame)?);
                    (named.frame, region)
                }
            };
            if let Some((previous, _)) = resolved.last() {
                if coplanar_planes(*previous, plane) {
                    return Err("Consecutive loft profiles cannot lie on the same plane.".into());
                }
            }
            resolved.push((plane, region));
        }

        let outer_sections: Vec<(Plane, Loop2)> = resolved
            .iter()
            .map(|(plane, region)| (*plane, region.outer.clone()))
            .collect();
        let rails = self.loft_rails(&step.rails)?;
        let mut tool = loft_loops(&outer_sections, &rails)?;

        let hole_count = resolved[0].1.holes.len();
        if hole_count > 0
            && resolved
                .iter()
                .all(|(_, region)| region.holes.len() == hole_count)
        {
            for hole_sections in match_hole_chains(&resolved, hole_count) {
                let inner = loft_loops(&hole_sections, &[])?;
                tool = boolean(tool, inner, BooleanOp::Subtract)
                    .map_err(at("Loft profile hole"))?
                    .ok_or("The profile hole removes the entire loft.")?;
            }
        }

        let first_plane = resolved[0].0;
        let last_plane = resolved.last().unwrap().0;
        let mut candidates = vec![("start".into(), first_plane)];
        if !coplanar_planes(first_plane, last_plane) {
            candidates.push(("end".into(), last_plane));
        }
        self.finish_feature(step.id, step.operation, step.target, tool, &candidates)
    }
}

fn loft_loops(sections: &[(Plane, Loop2)], rails: &[SweepCurve]) -> Result<Body, String> {
    const MAX_LOFT_MATCH_SEGMENTS: usize = 2048;
    if sections.len() < 2 {
        return Err("Select at least two profiles to loft.".into());
    }
    let mut first = sections[0].1.clone();
    if loop_signed_area(&first) < 0.0 {
        first = reverse_loop(first);
    }
    let loft_sections: Vec<LoftSection> = sections
        .iter()
        .enumerate()
        .map(|(index, (plane, lp))| LoftSection {
            plane: *plane,
            segs: if index == 0 {
                first.segs.clone()
            } else {
                lp.segs.clone()
            },
        })
        .collect();
    let matched_segs: Vec<Vec<Seg2>> =
        match match_loft_sections(&loft_sections, MAX_LOFT_MATCH_SEGMENTS)
            .map_err(at("Match loft profiles"))?
        {
            Some(matched) => matched.into_iter().map(|section| section.segs).collect(),
            None => loft_sections
                .into_iter()
                .map(|section| section.segs)
                .collect(),
        };
    let mut curve_sections = Vec::with_capacity(sections.len());
    for ((plane, _), segs) in sections.iter().zip(matched_segs) {
        let curves = segs
            .iter()
            .map(|seg| SweepCurve::from_seg2(seg, plane))
            .collect::<Option<Vec<_>>>()
            .ok_or("Unsupported curve segment in loft profile.")?;
        if curves.is_empty() {
            return Err("Each loft profile must contain at least one curve.".into());
        }
        curve_sections.push(curves);
    }
    if !rails.is_empty() {
        let sections: Vec<_> = sections
            .iter()
            .zip(curve_sections)
            .map(|((plane, _), curves)| RailSection {
                origin: plane.origin.into(),
                normal: cross(plane.x, plane.y).into(),
                curves,
            })
            .collect();
        return loft_rails(&sections, rails, &RailLoft::new(0.01)).map_err(at("Loft rails"));
    }
    let degree = (sections.len() - 1).min(3) as u32;
    // Spaced the way saved lofts were made; the other spacing changes their shape.
    let options = LoftOptions {
        homogeneous_spacing: true,
        ..LoftOptions::default()
    };
    loft_with(&curve_sections, degree, true, options).map_err(at("Loft profiles"))
}

pub(super) fn loop_centroid_3d(plane: Plane, lp: &Loop2) -> Vec3 {
    let mut sum = Vec2::new(0.0, 0.0);
    let mut count = 0usize;
    let mut push = |p: Vec2| {
        sum = sum + p;
        count += 1;
    };
    for seg in &lp.segs {
        match *seg {
            Seg2::Line { a, b } => {
                push(a);
                push(b);
            }
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let steps = ((sweep.abs() / (std::f64::consts::FRAC_PI_4)).ceil() as usize).max(4);
                for i in 0..steps {
                    let t = start + sweep * (i as f64 / steps as f64);
                    push(center + Vec2::new(t.cos(), t.sin()) * radius);
                }
            }
            Seg2::Cubic { p0, p1, p2, p3 } => {
                push(p0);
                push(p1);
                push(p2);
                push(p3);
            }
            Seg2::Conic { a, b, .. } => {
                push(a);
                push(b);
            }
            Seg2::Bezier { n, p } => {
                for point in p.iter().take((n as usize).min(p.len())) {
                    push(*point);
                }
            }
        }
    }
    let center2 = if count > 0 {
        sum * (1.0 / count as f64)
    } else {
        Vec2::new(0.0, 0.0)
    };
    plane.origin + plane.x * center2.x + plane.y * center2.y
}

fn best_hole_assignment(prev: &[Vec3], next: &[Vec3]) -> Vec<usize> {
    let n = prev.len();
    let dist2 = |i: usize, j: usize| {
        let d = prev[i] - next[j];
        dot(d, d)
    };
    if n <= 1 {
        return (0..n).collect();
    }
    if n <= 6 {
        let mut current: Vec<usize> = (0..n).collect();
        let mut best = current.clone();
        let mut best_cost = f64::INFINITY;
        fn permute(
            start: usize,
            current: &mut [usize],
            best: &mut Vec<usize>,
            best_cost: &mut f64,
            dist2: &impl Fn(usize, usize) -> f64,
        ) {
            if start == current.len() {
                let cost: f64 = current.iter().enumerate().map(|(i, &j)| dist2(i, j)).sum();
                if cost < *best_cost {
                    *best_cost = cost;
                    *best = current.to_vec();
                }
                return;
            }
            for i in start..current.len() {
                current.swap(start, i);
                permute(start + 1, current, best, best_cost, dist2);
                current.swap(start, i);
            }
        }
        permute(0, &mut current, &mut best, &mut best_cost, &dist2);
        return best;
    }
    let mut pairs = Vec::with_capacity(n * n);
    for i in 0..n {
        for j in 0..n {
            pairs.push((dist2(i, j), i, j));
        }
    }
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut assignment = vec![usize::MAX; n];
    let mut used = vec![false; n];
    for (_, i, j) in pairs {
        if assignment[i] == usize::MAX && !used[j] {
            assignment[i] = j;
            used[j] = true;
        }
    }
    assignment
}

fn match_hole_chains(resolved: &[(Plane, Region2)], hole_count: usize) -> Vec<Vec<(Plane, Loop2)>> {
    let mut chains: Vec<Vec<(Plane, Loop2)>> = (0..hole_count)
        .map(|i| {
            let mut chain = Vec::with_capacity(resolved.len());
            chain.push((resolved[0].0, resolved[0].1.holes[i].clone()));
            chain
        })
        .collect();
    let mut prev_centroids: Vec<Vec3> = (0..hole_count)
        .map(|i| loop_centroid_3d(resolved[0].0, &resolved[0].1.holes[i]))
        .collect();
    for (plane, region) in resolved.iter().skip(1) {
        let next_centroids: Vec<Vec3> = region
            .holes
            .iter()
            .map(|hole| loop_centroid_3d(*plane, hole))
            .collect();
        let assignment = best_hole_assignment(&prev_centroids, &next_centroids);
        let mut updated = Vec::with_capacity(hole_count);
        for (chain_idx, &hole_idx) in assignment.iter().enumerate() {
            chains[chain_idx].push((*plane, region.holes[hole_idx].clone()));
            updated.push(next_centroids[hole_idx]);
        }
        prev_centroids = updated;
    }
    chains
}
