//! Missing STEP trims in the parameters of the surface and edge as imported.
//! The reader supplies the exact trims first, including meridians and parallels.

use solidcore::eval::{CurveEval, Starts, SurfaceEval, pcurve, uv};
use solidcore_ops::pcurve::{TrimEdge, TrimFace};
use solidcore_record::brep::{Curve, Curve2, Surface};

pub(super) fn fit_missing(face: &TrimFace<'_>) -> Option<Vec<Option<Curve2>>> {
    let form = match face.surface {
        Surface::Cone { .. } | Surface::Sphere { .. } | Surface::Cylinder { .. } => face.nurbs?,
        Surface::RationalSpline { .. } => face.surface,
        _ => return None,
    };
    let surface = SurfaceEval::new(&solidcore_convert::surface(form).ok()?).ok()?;
    let starts = Starts::default();
    let mut fitted = vec![None; face.edges.len()];
    for usage in face.loops.iter().flatten() {
        let index = usage.edge as usize;
        if usage.pcurve.is_some() || fitted[index].is_some() {
            continue;
        }
        fitted[index] = Some(fit(&surface, &starts, &face.edges[index], face.tolerance)?);
    }
    Some(fitted)
}

/// Fit a cubic Hermite spline in the edge's own direction. Refine only up to
/// a fixed budget and leave a margin for error between the lift checks.
fn fit(
    surface: &SurfaceEval,
    starts: &Starts,
    edge: &TrimEdge<'_>,
    face_tolerance: f64,
) -> Option<Curve2> {
    let [a, b] = edge.interval;
    let target = (0.1 * face_tolerance).min(1e-6);
    let gap = match edge.curve {
        Curve::Circle { .. } => target,
        Curve::Spline { .. } | Curve::RationalSpline { .. } => face_tolerance.max(edge.tolerance),
        _ => return None,
    };
    let parameters = edge.nurbs.unwrap_or(edge.curve);
    let curve = CurveEval::new(&solidcore_convert::curve(parameters).ok()?).ok()?;
    // At the seam of a closed patch the same endpoint has two parameters.
    // Keep both ends on the turn containing the interior of the arc.
    let period = surface.domain().period;
    let middle = surface.project_with(starts, curve.point(a + (b - a) * 0.5)?, None, gap)?;
    let sample = |t: f64| {
        let (point, tangent) = curve.derivs(t)?;
        let raw = surface.project_with(starts, point, None, gap)?;
        let uv = [0, 1].map(|d| uv::unwrap(raw[d], middle[d], period[d]));
        let (_, du, dv) = surface.derivs(uv[0], uv[1])?;
        // Solve du * u' + dv * v' = tangent in the surface tangent plane.
        // At a pole the inverse is ambiguous, so keep the import failure.
        let (uu, uv_dot, vv) = (du.dot(du), du.dot(dv), dv.dot(dv));
        let det = uu * vv - uv_dot * uv_dot;
        if !det.is_finite() || det <= 1e-12 * uu * vv {
            return None;
        }
        let (tu, tv) = (tangent.dot(du), tangent.dot(dv));
        let u = (tu * vv - tv * uv_dot) / det;
        let v = (tv * uu - tu * uv_dot) / det;
        Some(Sample {
            t,
            uv,
            slope: [u, v],
        })
    };
    let source_knots = match parameters {
        Curve::Spline { knots, .. } | Curve::RationalSpline { knots, .. } => knots.as_slice(),
        _ => &[],
    };
    let mut nodes = vec![sample(a)?, sample(b)?];
    // Bisect only spans that fail the 3D check. A crossing of a surface
    // knot can require much finer resolution than the rest of a helix.
    const MAX_DEPTH: usize = 10;
    for depth in 0..=MAX_DEPTH {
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
        let spline = Curve2::Spline { knots, points };
        let trim = solidcore_convert::curve2(&spline);
        let agrees = |t: f64| {
            let [u, v] = pcurve::eval(&trim, t)?;
            let (lifted, du, dv) = surface.derivs(u, v)?;
            let delta = lifted - curve.point(t)?;
            // A STEP spline approximating an intersection may already be off
            // the surface. Allow that gap only along the normal, within the
            // source tolerance. The trim itself must track the projection.
            let normal = du.cross(dv);
            let lateral = delta.cross(normal);
            Some(
                delta.dot(delta) <= gap * gap
                    && normal.dot(normal) > 0.0
                    && lateral.dot(lateral) <= target * target * normal.dot(normal),
            )
        };
        let mut refined = vec![nodes[0]];
        for pair in nodes.windows(2) {
            let (lo, hi) = (pair[0].t, pair[1].t);
            let start = source_knots.partition_point(|&t| t <= lo);
            let interior = source_knots[start..]
                .iter()
                .copied()
                .take_while(|&t| t < hi);
            let uniform = (0..16).map(|i| lo + (hi - lo) * (i as f64 / 16.0));
            if !uniform
                .chain([hi])
                .chain(interior)
                .all(|t| agrees(t) == Some(true))
            {
                let mid = lo + (hi - lo) * 0.5;
                if depth == MAX_DEPTH || mid <= lo || mid >= hi {
                    return None;
                }
                refined.push(sample(mid)?);
            }
            refined.push(pair[1]);
        }
        if refined.len() == nodes.len() {
            return Some(spline);
        }
        nodes = refined;
    }
    None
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
    use solidcore_record::brep::Frame;
    use std::f64::consts::{FRAC_1_SQRT_2, PI, TAU};

    // A closed NURBS patch with the seam on +X, u = 0 and u = 4.
    fn round_patch(top_radius: f64) -> Surface {
        let w = FRAC_1_SQRT_2;
        let ring = [
            [1., 0., 1.],
            [w, w, w],
            [0., 1., 1.],
            [-w, w, w],
            [-1., 0., 1.],
            [-w, -w, w],
            [0., -1., 1.],
            [w, -w, w],
            [1., 0., 1.],
        ];
        Surface::RationalSpline {
            u_knots: vec![0., 0., 0., 1., 1., 2., 2., 3., 3., 4., 4., 4.],
            v_knots: vec![0., 0., 1., 1.],
            homogeneous: ring
                .into_iter()
                .map(|[x, y, w]| vec![[x, y, 0., w], [top_radius * x, top_radius * y, w, w]])
                .collect(),
        }
    }

    fn tube() -> SurfaceEval {
        SurfaceEval::new(&solidcore_convert::surface(&round_patch(1.)).unwrap()).unwrap()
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
            let trim = fit(&tube, &Starts::default(), &edge, 1e-5).unwrap();
            let pc = solidcore_convert::curve2(&trim);
            for (t, u) in interval.into_iter().zip([start, start + 2.]) {
                assert!((pcurve::eval(&pc, t).unwrap()[0] - u).abs() < 1e-9);
            }
        }
    }

    #[test]
    fn spline_projection_respects_the_edges_gap_tolerance() {
        let tube = tube();
        let curve = Curve::Spline {
            knots: vec![0., 0., 1., 1.],
            points: vec![[0., 1.00015, 0.], [0., 1.00015, 1.]],
        };
        let mut edge = TrimEdge {
            curve: &curve,
            nurbs: None,
            interval: [0., 1.],
            vertices: [0, 1],
            tolerance: 2e-4,
        };
        let starts = Starts::default();
        assert!(fit(&tube, &starts, &edge, 1e-5).is_some());
        edge.tolerance = 1e-4;
        assert!(fit(&tube, &starts, &edge, 1e-5).is_none());
    }
}
