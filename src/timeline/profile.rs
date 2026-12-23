//! Clean-up and comparison of sketch profiles.

use serde::Deserialize;
use solidcore_ops::prism::{EXTRUDE_TOLERANCE, RegionPlace, region_area, region_place};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2};

use super::math::{cross, dot, unit};

#[derive(Clone, Deserialize)]
pub struct Side {
    pub(super) id: String,
    pub(super) a: Vec2,
    pub(super) b: Vec2,
}

#[derive(Clone, Deserialize)]
pub struct CircularSide {
    pub(super) id: String,
    pub(super) center: Vec2,
    pub(super) radius: f64,
}

/// A sketch curve that is neither a line nor a circle, as a spline or an ellipse, with the
/// segments that draw it.
#[derive(Clone, Deserialize)]
pub struct CurveSide {
    pub(super) id: String,
    pub(super) segments: Vec<Seg2>,
}

impl CurveSide {
    /// The curve as a side, when it is one line.
    pub(super) fn line(&self) -> Option<Side> {
        match self.segments.as_slice() {
            &[Seg2::Line { a, b }] => Some(Side {
                id: self.id.clone(),
                a,
                b,
            }),
            _ => None,
        }
    }
}

/// `curve` with arcs that go on one another as one, so a circle drawn in pieces raises one wall.
pub(super) fn merge_curve_arcs(curve: CurveSide) -> CurveSide {
    let CurveSide { id, segments } = curve;
    let mut merged: Vec<Seg2> = Vec::with_capacity(segments.len());
    for segment in segments {
        match merged.last().and_then(|&last| combine_arcs(last, segment)) {
            Some(arc) => *merged.last_mut().unwrap() = arc,
            None => merged.push(segment),
        }
    }
    CurveSide {
        id,
        segments: merged,
    }
}

pub(super) fn coplanar_planes(a: Plane, b: Plane) -> bool {
    let Some(na) = unit(cross(a.x, a.y)) else {
        return false;
    };
    let Some(nb) = unit(cross(b.x, b.y)) else {
        return false;
    };
    dot(na, nb).abs() > 1.0 - 1e-6 && dot(na, b.origin - a.origin).abs() <= 1e-4
}

pub(super) fn reverse_seg2(seg: Seg2) -> Seg2 {
    match seg {
        Seg2::Line { a, b } => Seg2::Line { a: b, b: a },
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => Seg2::Arc {
            center,
            radius,
            start: start + sweep,
            sweep: -sweep,
        },
        Seg2::Cubic { p0, p1, p2, p3 } => Seg2::Cubic {
            p0: p3,
            p1: p2,
            p2: p1,
            p3: p0,
        },
        Seg2::Conic { a, apex, b, w } => Seg2::Conic {
            a: b,
            apex,
            b: a,
            w,
        },
        Seg2::Bezier { n, mut p } => {
            let count = (n as usize + 1).min(p.len());
            p[..count].reverse();
            Seg2::Bezier { n, p }
        }
    }
}

fn combine_arcs(a: Seg2, b: Seg2) -> Option<Seg2> {
    let (
        Seg2::Arc {
            center: c1,
            radius: r1,
            start: s1,
            sweep: w1,
        },
        Seg2::Arc {
            center: c2,
            radius: r2,
            start: s2,
            sweep: w2,
        },
    ) = (a, b)
    else {
        return None;
    };
    if !w1.is_finite() || !w2.is_finite() || w1 == 0.0 || w2 == 0.0 || (w1 > 0.0) != (w2 > 0.0) {
        return None;
    }
    let tol = r1.max(r2).mul_add(1e-6, 0.0).max(1e-6);
    if (c1.x - c2.x).hypot(c1.y - c2.y) > tol || (r1 - r2).abs() > tol {
        return None;
    }
    let tau = std::f64::consts::TAU;
    let diff = (s1 + w1 - s2).rem_euclid(tau);
    if diff.min(tau - diff) > 1e-5 {
        return None;
    }
    let mut sweep = w1 + w2;
    if sweep.abs() > tau + 1e-5 {
        return None;
    }
    if (sweep.abs() - tau).abs() <= 1e-5 {
        sweep = if sweep > 0.0 { tau } else { -tau };
    }
    Some(Seg2::Arc {
        center: c1,
        radius: r1,
        start: s1,
        sweep,
    })
}

fn merge_circular_arcs(lp: Loop2) -> Loop2 {
    let mut merged: Vec<Seg2> = Vec::with_capacity(lp.segs.len());
    for seg in lp.segs {
        if let Some(combined) = merged
            .last()
            .copied()
            .and_then(|prev| combine_arcs(prev, seg))
        {
            *merged.last_mut().unwrap() = combined;
        } else {
            merged.push(seg);
        }
    }
    while merged.len() > 1 {
        let Some(combined) = combine_arcs(*merged.last().unwrap(), merged[0]) else {
            break;
        };
        merged[0] = combined;
        merged.pop();
    }
    Loop2 { segs: merged }
}

fn simplify_straight_segment(seg: Seg2) -> Seg2 {
    let straight_basis = |a: Vec2, b: Vec2| -> Option<(f64, f64, f64)> {
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let len = dx.hypot(dy);
        if !len.is_finite() || len <= EXTRUDE_TOLERANCE {
            return None;
        }
        Some((dx / len, dy / len, len))
    };
    match seg {
        Seg2::Cubic { p0, p1, p2, p3 } => {
            let Some((ux, uy, len)) = straight_basis(p0, p3) else {
                return seg;
            };
            let off = |p: Vec2| ((p.x - p0.x) * uy - (p.y - p0.y) * ux).abs();
            let proj = |p: Vec2| ((p.x - p0.x) * ux + (p.y - p0.y) * uy) / len;
            let (t1, t2) = (proj(p1), proj(p2));
            let (t1c, t2c) = (t1.clamp(0.0, 1.0), t2.clamp(0.0, 1.0));
            let monotone = t1 >= -1e-7
                && t2 <= 1.0 + 1e-7
                && (t2 >= t1 - 1e-7 || (t1c - t2c) * (t1c - t2c) <= t1c * (1.0 - t2c) + 1e-12);
            if off(p1) <= EXTRUDE_TOLERANCE && off(p2) <= EXTRUDE_TOLERANCE && monotone {
                Seg2::Line { a: p0, b: p3 }
            } else {
                seg
            }
        }
        Seg2::Conic { a, apex, b, w } if w.is_finite() && w > 0.0 => {
            let Some((ux, uy, len)) = straight_basis(a, b) else {
                return seg;
            };
            let off = ((apex.x - a.x) * uy - (apex.y - a.y) * ux).abs();
            let t = ((apex.x - a.x) * ux + (apex.y - a.y) * uy) / len;
            if off <= EXTRUDE_TOLERANCE && (-1e-7..=1.0 + 1e-7).contains(&t) {
                Seg2::Line { a, b }
            } else {
                seg
            }
        }
        Seg2::Bezier { n, p } => {
            let count = usize::from(n) + 1;
            if !(2..=p.len()).contains(&count) {
                return seg;
            }
            let (a, b) = (p[0], p[count - 1]);
            let Some((ux, uy, len)) = straight_basis(a, b) else {
                return seg;
            };
            let mut prev_t = 0.0;
            for &pt in &p[1..count - 1] {
                let off = ((pt.x - a.x) * uy - (pt.y - a.y) * ux).abs();
                let t = ((pt.x - a.x) * ux + (pt.y - a.y) * uy) / len;
                if off > EXTRUDE_TOLERANCE || t < prev_t - 1e-7 || t > 1.0 + 1e-7 {
                    return seg;
                }
                prev_t = prev_t.max(t);
            }
            Seg2::Line { a, b }
        }
        _ => seg,
    }
}

fn normalize_loop(lp: Loop2) -> Loop2 {
    merge_circular_arcs(Loop2 {
        segs: lp.segs.into_iter().map(simplify_straight_segment).collect(),
    })
}

pub(super) fn normalize_region(region: Region2) -> Region2 {
    Region2 {
        outer: normalize_loop(region.outer),
        holes: region.holes.into_iter().map(normalize_loop).collect(),
    }
}

pub(super) fn reverse_loop(lp: Loop2) -> Loop2 {
    Loop2 {
        segs: lp.segs.into_iter().rev().map(reverse_seg2).collect(),
    }
}

pub(super) fn loop_signed_area(lp: &Loop2) -> f64 {
    if let Ok(area) = region_area(&Region2 {
        outer: lp.clone(),
        holes: vec![],
    }) {
        return area.value;
    }
    let mut sum = 0.0;
    for seg in &lp.segs {
        match *seg {
            Seg2::Line { a, b } => sum += a.x * b.y - b.x * a.y,
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let steps = ((sweep.abs() / (std::f64::consts::PI / 16.0)).ceil() as usize).max(4);
                for i in 0..steps {
                    let t0 = start + sweep * (i as f64 / steps as f64);
                    let t1 = start + sweep * ((i + 1) as f64 / steps as f64);
                    let a = center + Vec2::new(t0.cos(), t0.sin()) * radius;
                    let b = center + Vec2::new(t1.cos(), t1.sin()) * radius;
                    sum += a.x * b.y - b.x * a.y;
                }
            }
            Seg2::Cubic { p0, p1, p2, p3 } => {
                let steps = 16;
                let mut prev = p0;
                for i in 1..=steps {
                    let t = i as f64 / steps as f64;
                    let mt = 1.0 - t;
                    let cur = p0 * (mt * mt * mt)
                        + p1 * (3.0 * mt * mt * t)
                        + p2 * (3.0 * mt * t * t)
                        + p3 * (t * t * t);
                    sum += prev.x * cur.y - cur.x * prev.y;
                    prev = cur;
                }
            }
            Seg2::Conic { a, b, .. } => sum += a.x * b.y - b.x * a.y,
            Seg2::Bezier { n, p } => {
                let a = p[0];
                let b = p[(n as usize).min(p.len() - 1)];
                sum += a.x * b.y - b.x * a.y;
            }
        }
    }
    0.5 * sum
}

pub(super) fn profile_line_sides(profile: &Region2) -> Vec<Side> {
    let mut sides = Vec::new();
    for (loop_index, lp) in std::iter::once(&profile.outer)
        .chain(&profile.holes)
        .enumerate()
    {
        for (seg_index, seg) in lp.segs.iter().enumerate() {
            if let Seg2::Line { a, b } = *seg {
                if (b.x - a.x).hypot(b.y - a.y) > 1e-7 {
                    sides.push(Side {
                        id: format!("seg:{loop_index}:{seg_index}"),
                        a,
                        b,
                    });
                }
            }
        }
    }
    sides
}

pub(super) fn same_line_segment(x: &Side, y: &Side) -> bool {
    let near = |p: Vec2, q: Vec2| (p.x - q.x).hypot(p.y - q.y) <= 1e-5;
    (near(x.a, y.a) && near(x.b, y.b)) || (near(x.a, y.b) && near(x.b, y.a))
}

/// The point at `t` (0 to 1) along `seg`.
pub(super) fn seg_point(seg: &Seg2, t: f64) -> Vec2 {
    let s = 1.0 - t;
    match *seg {
        Seg2::Line { a, b } => a + (b - a) * t,
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => {
            let (sin, cos) = (start + sweep * t).sin_cos();
            center + Vec2::new(cos, sin) * radius
        }
        Seg2::Cubic { p0, p1, p2, p3 } => {
            p0 * (s * s * s) + p1 * (3.0 * s * s * t) + p2 * (3.0 * s * t * t) + p3 * (t * t * t)
        }
        Seg2::Conic { a, apex, b, w } => {
            let (wa, wm, wb) = (s * s, 2.0 * s * t * w, t * t);
            (a * wa + apex * wm + b * wb) * (1.0 / (wa + wm + wb))
        }
        Seg2::Bezier { n, p } => {
            let mut points = p;
            let n = usize::from(n);
            for level in 1..=n {
                for i in 0..=n - level {
                    points[i] = points[i] * s + points[i + 1] * t;
                }
            }
            points[0]
        }
    }
}

/// Points inside `region`, away from its boundary: each a step in from the middle of a segment
/// of the outer loop, deepest first.
pub(super) fn interior_points(region: &Region2) -> Vec<Vec2> {
    let points: Vec<Vec2> = region
        .outer
        .segs
        .iter()
        .flat_map(|seg| [seg_point(seg, 0.0), seg_point(seg, 0.5)])
        .collect();
    let (min, max) = points.iter().fold(
        (
            Vec2::new(f64::INFINITY, f64::INFINITY),
            Vec2::new(f64::NEG_INFINITY, f64::NEG_INFINITY),
        ),
        |(min, max), p| {
            (
                Vec2::new(min.x.min(p.x), min.y.min(p.y)),
                Vec2::new(max.x.max(p.x), max.y.max(p.y)),
            )
        },
    );
    let size = (max.x - min.x).max(max.y - min.y);
    if !size.is_finite() || size <= 0.0 {
        return Vec::new();
    }
    let mut inside = Vec::new();
    for depth in [0.25, 0.1, 0.03, 0.01, 1e-3] {
        for seg in &region.outer.segs {
            let middle = seg_point(seg, 0.5);
            let along = seg_point(seg, 0.5 + 1e-4) - seg_point(seg, 0.5 - 1e-4);
            let length = along.x.hypot(along.y);
            if length <= 0.0 {
                continue;
            }
            // Left of a counterclockwise outer loop is inside; the region tells which side is.
            for side in [1.0, -1.0] {
                let inward = Vec2::new(-along.y, along.x) * (side * depth * size / length);
                let point = middle + inward;
                if matches!(region_place(region, point), Ok(RegionPlace::Inside)) {
                    inside.push(point);
                }
            }
        }
    }
    inside
}

/// For each profile, the ID of a sketch curve on its outer loop that no other profile has
/// there, to name what is made from it: the least such ID, so the name stays while those
/// curves do.
pub(super) fn profile_curves(
    profiles: &[Region2],
    sides: &[Side],
    circles: &[CircularSide],
) -> Vec<Option<String>> {
    let near = |p: Vec2, q: Vec2| (p.x - q.x).hypot(p.y - q.y) <= 1e-5;
    let curves = |profile: &Region2| -> Vec<&str> {
        let mut ids = Vec::new();
        for seg in &profile.outer.segs {
            match *seg {
                Seg2::Line { a, b } => ids.extend(
                    sides
                        .iter()
                        .filter(|side| {
                            (near(side.a, a) && near(side.b, b))
                                || (near(side.a, b) && near(side.b, a))
                        })
                        .map(|side| side.id.as_str()),
                ),
                Seg2::Arc { center, radius, .. } => ids.extend(
                    circles
                        .iter()
                        .filter(|circle| {
                            near(circle.center, center) && (circle.radius - radius).abs() <= 1e-5
                        })
                        .map(|circle| circle.id.as_str()),
                ),
                _ => {}
            }
        }
        ids
    };
    let all: Vec<Vec<&str>> = profiles.iter().map(curves).collect();
    all.iter()
        .enumerate()
        .map(|(index, ids)| {
            ids.iter()
                .filter(|id| {
                    all.iter()
                        .enumerate()
                        .all(|(other, ids)| other == index || !ids.contains(id))
                })
                .min()
                .map(|id| id.to_string())
        })
        .collect()
}

/// How far `point` is from the curve the segments draw, and how far along it, in segments,
/// the nearest place is.
pub(super) fn nearest_on_curve(segments: &[Seg2], point: Vec2) -> (f64, f64) {
    let distance = |seg: &Seg2, t: f64| {
        let p = seg_point(seg, t);
        (p.x - point.x).hypot(p.y - point.y)
    };
    let mut best = (f64::INFINITY, 0.0);
    for (index, seg) in segments.iter().enumerate() {
        const STEPS: u32 = 64;
        let mut t = 0.0;
        let mut d = f64::INFINITY;
        for step in 0..=STEPS {
            let s = f64::from(step) / f64::from(STEPS);
            let e = distance(seg, s);
            if e < d {
                (t, d) = (s, e);
            }
        }
        // Close in on the nearest place between the samples beside it.
        let (mut lo, mut hi) = (
            (t - 1.0 / f64::from(STEPS)).max(0.0),
            (t + 1.0 / f64::from(STEPS)).min(1.0),
        );
        for _ in 0..60 {
            let (a, b) = (lo + (hi - lo) / 3.0, hi - (hi - lo) / 3.0);
            if distance(seg, a) < distance(seg, b) {
                hi = b;
            } else {
                lo = a;
            }
        }
        let t = 0.5 * (lo + hi);
        let d = distance(seg, t);
        if d < best.0 {
            best = (d, index as f64 + t);
        }
    }
    best
}
