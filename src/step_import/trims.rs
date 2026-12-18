//! Missing STEP trims in the parameters of the surface and edge as imported.
//! The reader supplies the exact trims first, including meridians and parallels.

use solidcore::Vec3;
use solidcore::eval::{CurveEval, Starts, SurfaceEval, uv};
use solidcore_ops::pcurve::{TrimEdge, TrimFace};
use solidcore_record::brep::{Curve, Curve2, Surface};

/// Spans an edge is first cut into: each runs well under half a turn of a closed patch, so a
/// sample is put on its neighbour's turn.
const FIRST_SPANS: usize = 8;
/// Most halvings of one of those spans. A kink in the trim, where the edge crosses a knot line
/// of the patch, takes a few more halvings than a smooth stretch.
const MAX_DEPTH: usize = 32;
/// Most nodes of one trim.
const MAX_NODES: usize = 4096;
/// Points of a span checked between its nodes.
const CHECKS: usize = 16;
/// How many source tolerances a producer's spline, polyline or intersection curve may lie off
/// the surface. It approximates an intersection, often more loosely than the file states, and
/// the reader raises the edge's tolerance to cover the gap its trim leaves. An exact curve,
/// such as a circle, must lie within the source tolerance, or within the edge's own where the
/// reader has already widened it.
const APPROXIMATION_GAP: f64 = 10.0;
/// The least gap a producer's approximate curve may leave, whatever tolerance the file states:
/// the tolerance the reader assumes when the file states none. Some producers state a far tighter
/// tolerance than their intersection curves keep.
const MIN_APPROXIMATION_GAP: f64 = solidcore_step::topology::DEFAULT_TOLERANCE;

pub(super) fn fit_missing(face: &TrimFace<'_>) -> Option<Vec<Option<Curve2>>> {
    // The kernel takes the trims in the parameters of the face's NURBS form where it has one.
    let patch = Patch::new(face.nurbs.unwrap_or(face.surface))?;
    let mut fitted = vec![None; face.edges.len()];
    for usage in face.loops.iter().flatten() {
        let index = usage.edge as usize;
        if usage.pcurve.is_some() || fitted[index].is_some() {
            continue;
        }
        fitted[index] = Some(fit(&patch, &face.edges[index], face.tolerance)?);
    }
    Some(fitted)
}

/// Fit a cubic Hermite spline in the edge's own direction to the edge's projection onto the
/// surface. Each span is halved until it lifts within the gap of the edge and tracks the
/// projection closely, up to a fixed budget.
fn fit(patch: &Patch, edge: &TrimEdge<'_>, face_tolerance: f64) -> Option<Curve2> {
    let [a, b] = edge.interval;
    if !(a < b) {
        return None;
    }
    let target = (0.1 * face_tolerance).min(1e-6);
    let tolerance = face_tolerance.max(edge.tolerance);
    let gap = match edge.curve {
        Curve::Line { .. } | Curve::Circle { .. } | Curve::Ellipse { .. } => tolerance,
        _ => (APPROXIMATION_GAP * tolerance).max(MIN_APPROXIMATION_GAP),
    };
    let parameters = edge.nurbs.unwrap_or(edge.curve);
    let curve = CurveEval::new(&solidcore_convert::curve(parameters).ok()?).ok()?;
    // The point at `t` on the turn of the patch `near` is on, where given.
    let sample = |t: f64, near: Option<[f64; 2]>| {
        let (point, tangent) = curve.derivs(t)?;
        let uv = patch.foot(point, near, gap)?;
        Some(Sample {
            t,
            uv,
            slope: patch.slope(uv, tangent)?,
        })
    };
    let source_knots = match parameters {
        Curve::Spline { knots, .. } | Curve::RationalSpline { knots, .. } => knots.as_slice(),
        _ => &[],
    };
    // Whether the span lifts within the gap of the edge and within the target of the edge's
    // projection. Checked at even steps and at the edge's own knots inside the span.
    let agrees = |left: Sample, right: Sample| -> Option<bool> {
        let (lo, hi) = (left.t, right.t);
        let controls = [left.uv, left.control(hi), right.control(lo), right.uv];
        let start = source_knots.partition_point(|&t| t <= lo);
        let interior = source_knots[start..]
            .iter()
            .copied()
            .take_while(|&t| t < hi);
        let even = (1..CHECKS).map(|i| lo + (hi - lo) * (i as f64 / CHECKS as f64));
        for t in even.chain(interior) {
            let uv = bezier(&controls, (t - lo) / (hi - lo));
            let lifted = patch.surface.point(uv)?;
            let point = curve.point(t)?;
            let off = lifted.distance(point);
            if off > gap {
                return Some(false);
            }
            // The search from `uv` only moves closer to `point`, so the foot is within `off` of
            // it, and within twice that of `lifted`.
            if 2.0 * off > target {
                let foot = patch.surface.point(patch.foot(point, Some(uv), gap)?)?;
                if lifted.distance(foot) > target {
                    return Some(false);
                }
            }
        }
        Some(true)
    };
    // The first spans, each sample on the turn of the one before it. The ends are put on the
    // turn of the interior: at the seam of a closed patch an end has two parameters.
    let first = sample(a + (b - a) / FIRST_SPANS as f64, None)?;
    let mut pending = vec![first];
    for i in 2..FIRST_SPANS {
        let t = a + (b - a) * (i as f64 / FIRST_SPANS as f64);
        pending.push(sample(t, pending.last().map(|s| s.uv))?);
    }
    pending.push(sample(b, pending.last().map(|s| s.uv))?);
    let mut nodes = vec![sample(a, Some(first.uv))?];
    // Halve only the spans that fail. A span's right node waits on `pending` with its depth.
    let mut pending: Vec<(Sample, usize)> = pending.into_iter().rev().map(|s| (s, 0)).collect();
    while let Some(&(right, depth)) = pending.last() {
        let left = *nodes.last()?;
        if agrees(left, right) == Some(true) {
            nodes.push(right);
            pending.pop();
            continue;
        }
        let mid = left.t + (right.t - left.t) * 0.5;
        if depth == MAX_DEPTH
            || nodes.len() + pending.len() >= MAX_NODES
            || mid <= left.t
            || mid >= right.t
        {
            return None;
        }
        pending.last_mut()?.1 = depth + 1;
        pending.push((sample(mid, Some(left.uv))?, depth + 1));
    }
    let mut knots = vec![a; 4];
    let mut points = Vec::with_capacity(2 * nodes.len());
    points.push(nodes[0].uv);
    for pair in nodes.windows(2) {
        let (left, right) = (pair[0], pair[1]);
        points.push(left.control(right.t));
        points.push(right.control(left.t));
        if right.t < b {
            knots.extend([right.t; 2]);
        }
    }
    points.push(nodes.last()?.uv);
    knots.extend([b; 4]);
    Some(Curve2::Spline { knots, points })
}

/// A face's surface, with the sides of its parameter box and its projection search.
struct Patch {
    surface: SurfaceEval,
    starts: Starts,
    period: [Option<f64>; 2],
    /// The bounds of each direction that does not close on itself.
    bounds: [Option<(f64, f64)>; 2],
}

impl Patch {
    fn new(form: &Surface) -> Option<Self> {
        let surface = SurfaceEval::new(&solidcore_convert::surface(form).ok()?).ok()?;
        let domain = surface.domain();
        let bounds = [0, 1].map(|d| match (domain.range[d], domain.period[d]) {
            (Some((lo, hi)), None) => Some((lo.min(hi), lo.max(hi))),
            _ => None,
        });
        Some(Self {
            surface,
            starts: Starts::default(),
            period: domain.period,
            bounds,
        })
    }

    /// The parameters of the surface point nearest `point`, within `accept` of it, on the turn
    /// of `near` where given. A point past one side of the patch has its nearest point on that
    /// side, where the kernel's search stops short of it along the side: it is finished there.
    fn foot(&self, point: Vec3, near: Option<[f64; 2]>, accept: f64) -> Option<[f64; 2]> {
        let raw = self
            .surface
            .project_with(&self.starts, point, near, accept)?;
        let mut uv = match near {
            Some(near) => [0, 1].map(|d| uv::unwrap(raw[d], near[d], self.period[d])),
            None => raw,
        };
        let free = match self.side(uv) {
            [Some(_), None] => 1,
            [None, Some(_)] => 0,
            _ => return Some(uv),
        };
        let (lo, hi) = self.bounds[free].unwrap_or((f64::NEG_INFINITY, f64::INFINITY));
        let mut distance = self.surface.point(uv)?.distance(point);
        for _ in 0..16 {
            let (at, du, dv) = self.surface.derivs(uv[0], uv[1])?;
            let along = if free == 0 { du } else { dv };
            let length = along.dot(along);
            if !(length > 0.0) {
                break;
            }
            let mut next = uv;
            next[free] = (uv[free] + along.dot(point - at) / length).clamp(lo, hi);
            let closer = self.surface.point(next)?.distance(point);
            if !(closer < distance) {
                break;
            }
            (uv, distance) = (next, closer);
        }
        Some(uv)
    }

    /// The trim's slope at `uv` for an edge running along `tangent`. Where the edge runs past a
    /// side of the patch the projection runs along that side.
    fn slope(&self, uv: [f64; 2], tangent: Vec3) -> Option<[f64; 2]> {
        let (_, du, dv) = self.surface.derivs(uv[0], uv[1])?;
        // Solve du * u' + dv * v' = tangent in the surface tangent plane.
        // At a pole the inverse is ambiguous, so keep the import failure.
        let (uu, uv_dot, vv) = (du.dot(du), du.dot(dv), dv.dot(dv));
        let det = uu * vv - uv_dot * uv_dot;
        if !det.is_finite() || det <= 1e-12 * uu * vv {
            return None;
        }
        let (tu, tv) = (tangent.dot(du), tangent.dot(dv));
        let slope = [(tu * vv - tv * uv_dot) / det, (tv * uu - tu * uv_dot) / det];
        let side = self.side(uv);
        let outward = |d: usize| side[d].is_some_and(|upper| (slope[d] > 0.0) == upper);
        Some(match (outward(0), outward(1)) {
            (false, false) => slope,
            (true, false) => [0.0, tv / vv],
            (false, true) => [tu / uu, 0.0],
            (true, true) => [0.0; 2],
        })
    }

    /// For each direction, whether `uv` lies on its upper or lower side.
    fn side(&self, uv: [f64; 2]) -> [Option<bool>; 2] {
        [0, 1].map(|d| {
            let (lo, hi) = self.bounds[d]?;
            if uv[d] <= lo {
                Some(false)
            } else if uv[d] >= hi {
                Some(true)
            } else {
                None
            }
        })
    }
}

/// The cubic Bezier of `controls` at `s` in [0, 1].
fn bezier(controls: &[[f64; 2]; 4], s: f64) -> [f64; 2] {
    let r = 1.0 - s;
    let weights = [r * r * r, 3.0 * r * r * s, 3.0 * r * s * s, s * s * s];
    [0, 1].map(|d| (0..4).map(|i| weights[i] * controls[i][d]).sum())
}

#[derive(Clone, Copy)]
struct Sample {
    t: f64,
    uv: [f64; 2],
    slope: [f64; 2],
}

impl Sample {
    fn control(self, toward: f64) -> [f64; 2] {
        [0, 1].map(|d| self.uv[d] + (toward - self.t) * self.slope[d] / 3.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use solidcore::eval::pcurve;
    use solidcore_record::brep::Frame;
    use std::f64::consts::{FRAC_1_SQRT_2, PI, TAU};

    const QUARTERS: [f64; 12] = [0., 0., 0., 1., 1., 2., 2., 3., 3., 4., 4., 4.];

    // The unit circle in four rational quarters, homogeneous, starting on +X.
    fn ring() -> [[f64; 3]; 9] {
        let w = FRAC_1_SQRT_2;
        [
            [1., 0., 1.],
            [w, w, w],
            [0., 1., 1.],
            [-w, w, w],
            [-1., 0., 1.],
            [-w, -w, w],
            [0., -1., 1.],
            [w, -w, w],
            [1., 0., 1.],
        ]
    }

    // A closed NURBS patch with the seam on +X, u = 0 and u = 4.
    fn round_patch(top_radius: f64) -> Surface {
        Surface::RationalSpline {
            u_knots: QUARTERS.to_vec(),
            v_knots: vec![0., 0., 1., 1.],
            homogeneous: ring()
                .into_iter()
                .map(|[x, y, w]| vec![[x, y, 0., w], [top_radius * x, top_radius * y, w, w]])
                .collect(),
        }
    }

    fn tube() -> Patch {
        Patch::new(&round_patch(1.)).unwrap()
    }

    // A torus about Z as a NURBS patch closed both ways: u round the axis from +X, v round
    // the tube from its outer equator.
    fn torus_patch(major: f64, minor: f64) -> Surface {
        Surface::RationalSpline {
            u_knots: QUARTERS.to_vec(),
            v_knots: QUARTERS.to_vec(),
            homogeneous: ring()
                .into_iter()
                .map(|[x, y, wu]| {
                    ring()
                        .into_iter()
                        .map(|[c, s, wv]| {
                            let radius = major * wv + minor * c;
                            [x * radius, y * radius, minor * s * wu, wu * wv]
                        })
                        .collect()
                })
                .collect(),
        }
    }

    fn edge<'a>(curve: &'a Curve, interval: [f64; 2], tolerance: f64) -> TrimEdge<'a> {
        TrimEdge {
            curve,
            nurbs: None,
            interval,
            vertices: [0, 1],
            tolerance,
        }
    }

    /// The trim's parameters and how far its lift lies from the edge, at even steps.
    fn lifted(patch: &Patch, trim: &Curve2, edge: &TrimEdge<'_>) -> Vec<([f64; 2], f64)> {
        let trim = solidcore_convert::curve2(trim);
        let curve = CurveEval::new(&solidcore_convert::curve(edge.curve).unwrap()).unwrap();
        let [a, b] = edge.interval;
        (0..=400)
            .map(|i| {
                let t = a + (b - a) * (i as f64 / 400.);
                let uv = pcurve::eval(&trim, t).unwrap();
                let point = patch.surface.point(uv).unwrap();
                (uv, point.distance(curve.point(t).unwrap()))
            })
            .collect()
    }

    #[test]
    fn rational_edge_crossing_a_cone_patch_knot() {
        use solidcore_ops::pcurve::TrimUse;
        let cone = Surface::Cone {
            frame: Frame {
                origin: [0.; 3],
                x_axis: [1., 0., 0.],
                y_axis: [0., 1., 0.],
            },
            radius_at_origin: 1.,
            half_angle: PI / 4.,
        };
        let form = round_patch(2.);
        // An arc at z = 0 from 45 to 135 degrees. Scaling the homogeneous
        // controls by 1, 4, 16 moves its crossing of u = 1 to t = 0.2.
        let w = FRAC_1_SQRT_2;
        let curve = Curve::RationalSpline {
            knots: vec![0., 0., 0., 1., 1., 1.],
            homogeneous: vec![
                [w, w, 0., 1.],
                [0., 4., 0., 4. * w],
                [-16. * w, 16. * w, 0., 16.],
            ],
        };
        let face = TrimFace {
            surface: &cone,
            nurbs: Some(&form),
            domain: [[0., 4.], [0., 1.]],
            edges: vec![TrimEdge {
                curve: &curve,
                nurbs: None,
                interval: [0., 1.],
                vertices: [0, 1],
                tolerance: 1e-5,
            }],
            vertices: vec![[w, w, 0.], [-w, w, 0.]],
            vertex_tolerances: vec![],
            loops: vec![vec![TrimUse {
                edge: 0,
                forward: true,
                pcurve: None,
            }]],
            tolerance: 1e-5,
        };
        let fitted = fit_missing(&face).unwrap();
        let pc = solidcore_convert::curve2(fitted[0].as_ref().unwrap());
        let curve = CurveEval::new(&solidcore_convert::curve(&curve).unwrap()).unwrap();
        let surface = SurfaceEval::new(&solidcore_convert::surface(&form).unwrap()).unwrap();
        for i in 0..=200 {
            let t = i as f64 / 200.;
            let uv = pcurve::eval(&pc, t).unwrap();
            let delta = surface.point(uv).unwrap() - curve.point(t).unwrap();
            assert!(delta.dot(delta) < 1e-10);
        }
    }

    #[test]
    fn semicircles_meet_opposite_sides_of_the_same_seam() {
        let tube = tube();
        let circle = Curve::Circle {
            frame: Frame {
                origin: [0.; 3],
                x_axis: [1., 0., 0.],
                y_axis: [0., 1., 0.],
            },
            radius: 1.,
        };
        for (interval, start) in [([0., PI], 0.), ([PI, TAU], 2.)] {
            let edge = TrimEdge {
                curve: &circle,
                nurbs: None,
                interval,
                vertices: [0, 1],
                tolerance: 1e-5,
            };
            let trim = fit(&tube, &edge, 1e-5).unwrap();
            let pc = solidcore_convert::curve2(&trim);
            for (t, u) in interval.into_iter().zip([start, start + 2.]) {
                assert!((pcurve::eval(&pc, t).unwrap()[0] - u).abs() < 1e-9);
            }
        }
    }

    #[test]
    fn spline_projection_respects_the_edges_gap_tolerance() {
        // A producer's spline may lie off the surface by ten of its tolerances, and by at least
        // the reader's default tolerance however tight the file says it is.
        let tube = tube();
        let spline = |off: f64| Curve::Spline {
            knots: vec![0., 0., 1., 1.],
            points: vec![[0., 1. + off, 0.], [0., 1. + off, 1.]],
        };
        // As in a SolidWorks export that states 1e-5 mm for edges 3e-4 mm off their faces.
        let (near, far) = (spline(3e-4), spline(2e-3));
        let edge_near = edge(&near, [0., 1.], 1e-5);
        let trim = fit(&tube, &edge_near, 1e-5).unwrap();
        assert!(
            lifted(&tube, &trim, &edge_near)
                .iter()
                .all(|&(_, off)| off < 3.1e-4)
        );
        assert!(fit(&tube, &edge(&far, [0., 1.], 1e-5), 1e-5).is_none());
        assert!(fit(&tube, &edge(&far, [0., 1.], 3e-4), 1e-5).is_some());
    }

    #[test]
    fn circle_must_lie_on_the_surface_within_the_tolerance() {
        let tube = tube();
        let circle = |radius| Curve::Circle {
            frame: Frame {
                origin: [0., 0., 0.5],
                x_axis: [1., 0., 0.],
                y_axis: [0., 1., 0.],
            },
            radius,
        };
        let (near, far) = (circle(1. + 2e-5), circle(1. + 2e-4));
        assert!(fit(&tube, &edge(&near, [1., 2.], 1e-5), 1e-5).is_none());
        assert!(fit(&tube, &edge(&far, [1., 2.], 1e-5), 1e-5).is_none());
        assert!(fit(&tube, &edge(&near, [1., 2.], 1e-4), 1e-5).is_some());
    }

    #[test]
    fn villarceau_arc_on_a_torus() {
        // A circle of the major radius in a plane tangent to the tube at two points lies on the
        // torus without running round its axis. Its arc crosses knot lines of the patch both
        // ways and the tube's seam on the outer equator.
        let (major, minor): (f64, f64) = (3., 1.);
        let tilt = (minor / major).asin();
        let torus = Surface::Torus {
            frame: Frame {
                origin: [0.; 3],
                x_axis: [1., 0., 0.],
                y_axis: [0., 1., 0.],
            },
            major_radius: major,
            minor_radius: minor,
            tube_start: 0.,
        };
        let form = torus_patch(major, minor);
        let circle = Curve::Circle {
            frame: Frame {
                origin: [0., minor, 0.],
                x_axis: [tilt.cos(), 0., tilt.sin()],
                y_axis: [0., 1., 0.],
            },
            radius: major,
        };
        let arc = edge(&circle, [0.3, 2.5], 1e-5);
        let face = TrimFace {
            surface: &torus,
            nurbs: Some(&form),
            domain: [[0., 4.], [0., 4.]],
            edges: vec![arc.clone()],
            vertices: vec![],
            vertex_tolerances: vec![],
            loops: vec![vec![solidcore_ops::pcurve::TrimUse {
                edge: 0,
                forward: true,
                pcurve: None,
            }]],
            tolerance: 1e-5,
        };
        let fitted = fit_missing(&face).unwrap();
        let patch = Patch::new(&form).unwrap();
        let samples = lifted(&patch, fitted[0].as_ref().unwrap(), &arc);
        assert!(samples.iter().all(|&(_, off)| off < 1e-6));
    }

    #[test]
    fn foot_past_a_skewed_side_is_its_nearest_point() {
        // A bilinear patch whose v lines lean across u: the side v = 0 is the X axis. The
        // kernel's search stops short along it, 0.005 off at these points.
        let skewed = Patch::new(&Surface::Spline {
            u_knots: vec![0., 0., 1., 1.],
            v_knots: vec![0., 0., 1., 1.],
            points: vec![
                vec![[0., 0., 0.], [0.5, 1., 0.]],
                vec![[1., 0., 0.], [1.5, 1., 0.3]],
            ],
        })
        .unwrap();
        for u in [0.1, 0.3, 0.7] {
            let point = Vec3::new(u, -0.01, 0.002);
            let foot = skewed.foot(point, None, 1.).unwrap();
            assert_eq!(foot[1], 0.);
            assert!((foot[0] - u).abs() < 1e-12, "{foot:?}");
        }
    }

    #[test]
    fn edge_past_a_side_of_the_patch_runs_along_it() {
        // Half a circle a micrometre below the tube's bottom, within the face's tolerance.
        let tube = tube();
        let circle = Curve::Circle {
            frame: Frame {
                origin: [0., 0., -1e-4],
                x_axis: [1., 0., 0.],
                y_axis: [0., 1., 0.],
            },
            radius: 1.,
        };
        let below = edge(&circle, [PI / 2., 3. * PI / 2.], 2.54e-4);
        let trim = fit(&tube, &below, 2.54e-4).unwrap();
        for (uv, off) in lifted(&tube, &trim, &below) {
            assert_eq!(uv[1], 0.);
            assert!((off - 1e-4).abs() < 1e-9);
        }
    }

    #[test]
    fn edge_dipping_past_a_side_stays_on_the_patch() {
        // A tilted ellipse on the tube that dips 0.1 micrometre below its bottom near -X. Its
        // trim runs along the bottom there, short of it by no more than the fit's rounding.
        let tube = tube();
        let slope: f64 = 0.0501;
        let ellipse = Curve::Ellipse {
            frame: Frame {
                origin: [0., 0., 0.05],
                x_axis: [1. / slope.hypot(1.), 0., slope / slope.hypot(1.)],
                y_axis: [0., 1., 0.],
            },
            radii: [slope.hypot(1.), 1.],
        };
        let dipping = edge(&ellipse, [PI / 2., 3. * PI / 2.], 2.54e-4);
        let trim = fit(&tube, &dipping, 2.54e-4).unwrap();
        let samples = lifted(&tube, &trim, &dipping);
        assert!(samples.iter().any(|&(uv, _)| uv[1] == 0.));
        for (uv, off) in samples {
            assert!(uv[1] >= -1e-6 && off <= 1e-4 + 1e-6, "{uv:?} {off}");
        }
    }
}
