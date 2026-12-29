use std::collections::HashMap;
use std::f64::consts::{FRAC_PI_2, TAU};

use serde::Deserialize;
use solidcore::EntityRef;
use solidcore::geom::tol::USE_DEFAULT;
use solidcore::topology::brep::p2::ArenaNotifyState;
use solidcore::topology::brep::p3::{brep_copy_mapped, new_brep};
use solidcore::topology::brep::p7::copy_faces;
use solidcore_ops::extend::{Continuation, Measure, extend_sheet_measured};
use solidcore_ops::history::{Change, FaceHistory, FaceOrigin, History};
use solidcore_ops::provenance::{Carrier, FIRST_ID, Provenance};
use solidcore_ops::split::{Tool, split_body, split_body_by_sheet};
use solidcore_ops::stitch::{merge_faces, open_edges, sew};
use solidcore_ops::surface::ruled;
use solidcore_ops::{Body, CheckLevel, Order};
use solidcore_record::brep::{
    Brep, Curve, Curve2, Frame, Loop as RecordLoop, Surface as RecordSurface,
};
use solidcore_record::{Plane, Seg2, Vec2, Vec3};

use crate::model::{at, new_kernel};
use crate::timeline::{BodyId, DatumAxis, FaceKey, ProfilePlane, cross, dot, surface_plane, unit};

const NO_SPLIT_ERROR: &str =
    "The splitting tool does not intersect and completely divide the selected body.";
pub(crate) const MISSING_SPLIT_TOOL: &str =
    "The splitting tool is missing or ambiguous. Select it again.";

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SplitTool {
    /// All the faces of a surface, or of a solid that cuts a surface.
    Body {
        body: BodyId,
    },
    Datum {
        axis: DatumAxis,
    },
    Frame {
        plane: ProfilePlane,
    },
    Face {
        body: BodyId,
        face: FaceKey,
    },
    Sketch {
        support: Option<FaceKey>,
        plane: Option<ProfilePlane>,
        segments: Vec<Seg2>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitBodyStep {
    pub id: u32,
    pub bodies: Vec<BodyId>,
    pub tool: SplitTool,
    #[serde(default = "default_true")]
    pub extend_tool: bool,
}

#[derive(Clone, Debug, PartialEq)]
struct SplitOrigin(Vec<usize>);

impl SplitOrigin {
    fn joined(&self, other: &Self) -> Self {
        let mut items = self.0.clone();
        items.extend(&other.0);
        items.sort_unstable();
        items.dedup();
        Self(items)
    }
}

impl Provenance for SplitOrigin {
    const ID: u64 = FIRST_ID;

    fn split(&self, child: Option<&Self>) -> Option<Self> {
        Some(child.map_or_else(|| self.clone(), |c| self.joined(c)))
    }

    fn merge(&self, result: Option<&Self>) -> Option<Self> {
        Some(result.map_or_else(|| self.clone(), |r| self.joined(r)))
    }

    fn coincident(&self, onto: Option<&Self>) -> Option<Self> {
        Some(onto.map_or_else(|| self.clone(), |o| self.joined(o)))
    }
}

pub(crate) enum ResolvedSplitTool {
    Surface(Tool),
    Sheet {
        body: Body,
        order: Order,
        face: usize,
    },
}

fn bounds_corners(bounds: ([f64; 3], [f64; 3])) -> [Vec3; 8] {
    let ([x0, y0, z0], [x1, y1, z1]) = bounds;
    [
        Vec3::new(x0, y0, z0),
        Vec3::new(x1, y0, z0),
        Vec3::new(x0, y1, z0),
        Vec3::new(x1, y1, z0),
        Vec3::new(x0, y0, z1),
        Vec3::new(x1, y0, z1),
        Vec3::new(x0, y1, z1),
        Vec3::new(x1, y1, z1),
    ]
}

pub(crate) fn bounds_diag(bounds: ([f64; 3], [f64; 3])) -> f64 {
    let ([x0, y0, z0], [x1, y1, z1]) = bounds;
    (x1 - x0).hypot(y1 - y0).hypot(z1 - z0)
}

pub(crate) fn bounds_margin(bounds: ([f64; 3], [f64; 3])) -> f64 {
    (bounds_diag(bounds) * 0.25).max(10.0)
}

pub(crate) fn project_range(
    origin: Vec3,
    axis: Vec3,
    bounds: ([f64; 3], [f64; 3]),
    margin: f64,
) -> [f64; 2] {
    let mut min_v = f64::INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    for corner in bounds_corners(bounds) {
        let proj = dot(corner - origin, axis);
        min_v = min_v.min(proj);
        max_v = max_v.max(proj);
    }
    [min_v - margin, max_v + margin]
}

pub(crate) fn plane_axes_from_normal(normal: Vec3) -> Result<(Vec3, Vec3), String> {
    let n = unit(normal).ok_or("Splitting plane normal is degenerate.")?;
    let seed = if n.z.abs() < 0.9 { Vec3::Z } else { Vec3::X };
    let x = unit(cross(seed, n)).ok_or("Splitting plane axes are degenerate.")?;
    let y = unit(cross(n, x)).ok_or("Splitting plane axes are degenerate.")?;
    Ok((x, y))
}

pub(crate) fn plane_tool_for_bounds(
    origin: Vec3,
    x: Vec3,
    y: Vec3,
    bounds: ([f64; 3], [f64; 3]),
) -> Result<ResolvedSplitTool, String> {
    let ux = unit(x).ok_or("Splitting plane X axis is degenerate.")?;
    let n = unit(cross(ux, y)).ok_or("Splitting plane axes are degenerate.")?;
    let uy = unit(cross(n, ux)).ok_or("Splitting plane Y axis is degenerate.")?;
    let margin = bounds_margin(bounds);
    let u = project_range(origin, ux, bounds, margin);
    let v = project_range(origin, uy, bounds, margin);
    Ok(ResolvedSplitTool::Surface(Tool {
        surface: RecordSurface::Plane {
            origin: [origin.x, origin.y, origin.z],
            u_axis: [ux.x, ux.y, ux.z],
            v_axis: [uy.x, uy.y, uy.z],
        },
        domain: [u, v],
    }))
}

pub(crate) fn copy_face_to_sheet(
    body: &Body,
    order: &Order,
    face_index: usize,
) -> Result<(Body, Order), String> {
    let face_id = *order
        .faces
        .get(face_index)
        .ok_or_else(|| MISSING_SPLIT_TOOL.to_string())?;
    let mut kernel = new_kernel();
    let sheet_brep = {
        let guard = body.kernel();
        let (mut copied, map) =
            brep_copy_mapped(&mut kernel, &guard).map_err(at("Copy splitting face"))?;
        let Some(EntityRef::Face(copied_face)) =
            map.get_at(Some(EntityRef::Face(face_id))).ok().flatten()
        else {
            return Err(MISSING_SPLIT_TOOL.into());
        };
        let mut sheet = new_brep(&mut kernel, USE_DEFAULT, USE_DEFAULT)
            .map_err(at("Create splitting sheet"))?;
        sheet.set_tolerance(copied.tolerance());
        {
            let mut state = ArenaNotifyState::new(&sheet);
            let mut env = state.env(None);
            let key_of = env.key_of;
            let this_face = |f| key_of(EntityRef::Face(f));
            copy_faces(
                &mut kernel,
                &mut copied,
                &[copied_face],
                &mut sheet,
                true,
                &this_face,
                &mut env,
            )
            .map_err(at("Extract splitting face"))?;
        }
        sheet.refresh_cached_topology();
        sheet
    };
    let sheet = Body::from_kernel(sheet_brep);
    let (_, sheet_order) = sheet.to_record().map_err(at("Read splitting sheet"))?;
    Ok((sheet, sheet_order))
}

/// `sheet` grown past `edge` by `distance`, met at the middle of the edge. Met all along it, the
/// distance would trim the surface past a bent edge instead of growing it, and the open edges
/// beside it would not be followed.
pub(crate) fn grow_sheet(
    sheet: &Body,
    order: &Order,
    edge: usize,
    distance: f64,
    how: Continuation,
) -> solidcore_ops::Result<Body> {
    extend_sheet_measured(sheet, order, edge, distance, how, Measure::AtMiddle)
        .map(|(body, _)| body)
}

pub(crate) fn extend_sheet_edges(
    mut sheet: Body,
    extend_distance: f64,
) -> Result<(Body, Order), String> {
    let initial_open = open_edges(&sheet).unwrap_or_default();
    let count = initial_open.len();
    for step_idx in 0..count {
        let (_, order) = sheet.to_record().map_err(at("Read splitting sheet"))?;
        let open = open_edges(&sheet).unwrap_or_default();
        let Some(&edge) = open.get(step_idx) else {
            break;
        };
        let extended = grow_sheet(&sheet, &order, edge, extend_distance, Continuation::Tangent)
            .or_else(|_| grow_sheet(&sheet, &order, edge, extend_distance, Continuation::Natural));
        if let Ok(next) = extended {
            sheet = next;
        }
    }
    let (_, order) = sheet
        .to_record()
        .map_err(at("Read extended splitting sheet"))?;
    Ok((sheet, order))
}

pub(crate) fn face_tool_for_bounds(
    source: &Body,
    face_index: usize,
    bounds: ([f64; 3], [f64; 3]),
    extend_tool: bool,
) -> Result<ResolvedSplitTool, String> {
    let (record, order) = source.to_record().map_err(at("Read splitting face"))?;
    let face = record
        .faces
        .get(face_index)
        .ok_or_else(|| MISSING_SPLIT_TOOL.to_string())?;
    if !extend_tool {
        let (sheet, sheet_order) = copy_face_to_sheet(source, &order, face_index)?;
        return Ok(ResolvedSplitTool::Sheet {
            body: sheet,
            order: sheet_order,
            face: 0,
        });
    }
    let margin = bounds_margin(bounds);
    match &face.surface {
        RecordSurface::Plane { .. } | RecordSurface::PlaneThrough { .. } => {
            let (origin, normal) =
                surface_plane(&face.surface).ok_or("Splitting face plane is degenerate.")?;
            let (x, y) = plane_axes_from_normal(normal)?;
            plane_tool_for_bounds(origin, x, y, bounds)
        }
        RecordSurface::Cylinder { frame, radius } => {
            let origin = Vec3::from(frame.origin);
            let x = Vec3::from(frame.x_axis);
            let y = Vec3::from(frame.y_axis);
            let z = unit(cross(x, y)).ok_or("Cylindrical splitting face axis is degenerate.")?;
            let v = project_range(origin, z, bounds, margin);
            Ok(ResolvedSplitTool::Surface(Tool {
                surface: RecordSurface::Cylinder {
                    frame: frame.clone(),
                    radius: *radius,
                },
                domain: [[0.0, TAU], v],
            }))
        }
        RecordSurface::Cone {
            frame,
            radius_at_origin,
            half_angle,
        } => {
            let origin = Vec3::from(frame.origin);
            let x = Vec3::from(frame.x_axis);
            let y = Vec3::from(frame.y_axis);
            let z = unit(cross(x, y)).ok_or("Conical splitting face axis is degenerate.")?;
            let t = half_angle.tan();
            if !t.is_finite() || t.abs() < 1e-12 {
                return Err("Conical splitting face has an unsupported angle.".into());
            }
            let apex = -radius_at_origin / t;
            let [mut v0, mut v1] = project_range(origin, z, bounds, margin);
            // Keep the cone on the valid positive-radius nappe strictly above the apex.
            let min_above_apex = apex + 1e-4;
            if *half_angle > 0.0 {
                v0 = v0.max(min_above_apex);
                if v1 <= v0 + 1e-4 {
                    v1 = v0 + bounds_diag(bounds).max(10.0);
                }
            }
            Ok(ResolvedSplitTool::Surface(Tool {
                surface: RecordSurface::Cone {
                    frame: frame.clone(),
                    radius_at_origin: *radius_at_origin,
                    half_angle: *half_angle,
                },
                domain: [[0.0, TAU], [v0, v1]],
            }))
        }
        RecordSurface::Sphere { frame, radius } => Ok(ResolvedSplitTool::Surface(Tool {
            surface: RecordSurface::Sphere {
                frame: frame.clone(),
                radius: *radius,
            },
            domain: [[0.0, TAU], [-FRAC_PI_2, FRAC_PI_2]],
        })),
        RecordSurface::Torus {
            frame,
            major_radius,
            minor_radius,
            tube_start,
        } => Ok(ResolvedSplitTool::Surface(Tool {
            surface: RecordSurface::Torus {
                frame: frame.clone(),
                major_radius: *major_radius,
                minor_radius: *minor_radius,
                tube_start: *tube_start,
            },
            domain: [[0.0, TAU], [0.0, TAU]],
        })),
        _ => {
            let (sheet, _) = copy_face_to_sheet(source, &order, face_index)?;
            let extend_dist = bounds_diag(bounds) + margin;
            let (extended, ext_order) = extend_sheet_edges(sheet, extend_dist)?;
            Ok(ResolvedSplitTool::Sheet {
                body: extended,
                order: ext_order,
                face: 0,
            })
        }
    }
}

fn sketch_pt3(frame: &Plane, p: Vec2) -> Vec3 {
    frame.origin + frame.x * p.x + frame.y * p.y
}

fn vec3_array(v: Vec3) -> [f64; 3] {
    [v.x, v.y, v.z]
}

fn seg2_endpoints_and_tangents(seg: &Seg2) -> Option<(Vec2, Vec2, Vec2, Vec2)> {
    let unit2 = |x: f64, y: f64| {
        let len = x.hypot(y);
        (len.is_finite() && len > 1e-12).then(|| Vec2::new(x / len, y / len))
    };
    match *seg {
        Seg2::Line { a, b } => {
            let tan = unit2(b.x - a.x, b.y - a.y)?;
            Some((a, tan, b, tan))
        }
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => {
            if !(radius.is_finite() && radius > 1e-12 && sweep.is_finite() && sweep.abs() > 1e-12) {
                return None;
            }
            let sgn = if sweep >= 0.0 { 1.0 } else { -1.0 };
            let a0 = start;
            let a1 = start + sweep;
            let p0 = Vec2::new(center.x + radius * a0.cos(), center.y + radius * a0.sin());
            let p1 = Vec2::new(center.x + radius * a1.cos(), center.y + radius * a1.sin());
            let t0 = Vec2::new(-a0.sin() * sgn, a0.cos() * sgn);
            let t1 = Vec2::new(-a1.sin() * sgn, a1.cos() * sgn);
            Some((p0, t0, p1, t1))
        }
        Seg2::Cubic { p0, p1, p2, p3 } => {
            let t0 = unit2(p1.x - p0.x, p1.y - p0.y)
                .or_else(|| unit2(p2.x - p0.x, p2.y - p0.y))
                .or_else(|| unit2(p3.x - p0.x, p3.y - p0.y))?;
            let t1 = unit2(p3.x - p2.x, p3.y - p2.y)
                .or_else(|| unit2(p3.x - p1.x, p3.y - p1.y))
                .or_else(|| unit2(p3.x - p0.x, p3.y - p0.y))?;
            Some((p0, t0, p3, t1))
        }
        Seg2::Conic { a, apex, b, .. } => {
            let t0 = unit2(apex.x - a.x, apex.y - a.y).or_else(|| unit2(b.x - a.x, b.y - a.y))?;
            let t1 = unit2(b.x - apex.x, b.y - apex.y).or_else(|| unit2(b.x - a.x, b.y - a.y))?;
            Some((a, t0, b, t1))
        }
        Seg2::Bezier { n, p } => {
            let count = (usize::from(n) + 1).min(p.len());
            if count < 2 {
                return None;
            }
            let first = p[0];
            let last = p[count - 1];
            let t0 = p[1..count]
                .iter()
                .find_map(|q| unit2(q.x - first.x, q.y - first.y))?;
            let t1 = p[0..count - 1]
                .iter()
                .rev()
                .find_map(|q| unit2(last.x - q.x, last.y - q.y))?;
            Some((first, t0, last, t1))
        }
    }
}

fn seg2_to_curves(frame: &Plane, seg: &Seg2, offset: Vec3) -> Result<Vec<Curve>, String> {
    let pt = |v: Vec2| vec3_array(sketch_pt3(frame, v) + offset);
    match *seg {
        Seg2::Line { a, b } => {
            if (b.x - a.x).hypot(b.y - a.y) < 1e-9 {
                return Err("Sketch splitting line is degenerate.".into());
            }
            Ok(vec![Curve::Line {
                start: pt(a),
                end: pt(b),
            }])
        }
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => {
            if !(radius.is_finite() && radius > 1e-9 && sweep.is_finite() && sweep.abs() > 1e-9) {
                return Err("Sketch splitting arc is degenerate.".into());
            }
            let pieces = (sweep.abs() / FRAC_PI_2).ceil().max(1.0) as usize;
            let step = sweep / pieces as f64;
            let mut curves = Vec::with_capacity(pieces);
            for i in 0..pieces {
                let a0 = start + step * i as f64;
                let a1 = start + step * (i + 1) as f64;
                let half = step * 0.5;
                let w = half.cos();
                let p0 = sketch_pt3(
                    frame,
                    Vec2::new(center.x + radius * a0.cos(), center.y + radius * a0.sin()),
                ) + offset;
                let p2 = sketch_pt3(
                    frame,
                    Vec2::new(center.x + radius * a1.cos(), center.y + radius * a1.sin()),
                ) + offset;
                let mid_angle = a0 + half;
                let r_mid = radius / w;
                let p1 = sketch_pt3(
                    frame,
                    Vec2::new(
                        center.x + r_mid * mid_angle.cos(),
                        center.y + r_mid * mid_angle.sin(),
                    ),
                ) + offset;
                curves.push(Curve::RationalSpline {
                    knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
                    homogeneous: vec![
                        [p0.x, p0.y, p0.z, 1.0],
                        [p1.x * w, p1.y * w, p1.z * w, w],
                        [p2.x, p2.y, p2.z, 1.0],
                    ],
                });
            }
            Ok(curves)
        }
        Seg2::Cubic { p0, p1, p2, p3 } => Ok(vec![Curve::Spline {
            knots: vec![0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0],
            points: vec![pt(p0), pt(p1), pt(p2), pt(p3)],
        }]),
        Seg2::Conic { a, apex, b, w } => {
            if !(w.is_finite() && w > 0.0) {
                return Err("Sketch conic weight must be positive.".into());
            }
            let p0 = sketch_pt3(frame, a) + offset;
            let p1 = sketch_pt3(frame, apex) + offset;
            let p2 = sketch_pt3(frame, b) + offset;
            Ok(vec![Curve::RationalSpline {
                knots: vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0],
                homogeneous: vec![
                    [p0.x, p0.y, p0.z, 1.0],
                    [p1.x * w, p1.y * w, p1.z * w, w],
                    [p2.x, p2.y, p2.z, 1.0],
                ],
            }])
        }
        Seg2::Bezier { n, p } => {
            let count = (usize::from(n) + 1).min(p.len());
            if count < 2 {
                return Err("Sketch Bezier curve is degenerate.".into());
            }
            let mut knots = Vec::with_capacity(count * 2);
            knots.extend(std::iter::repeat_n(0.0, count));
            knots.extend(std::iter::repeat_n(1.0, count));
            let points = p[..count].iter().map(|&v| pt(v)).collect();
            Ok(vec![Curve::Spline { knots, points }])
        }
    }
}

/// An open chain with a straight piece `length` long before and after it, tangent to its ends.
/// A closed one is left as it is.
pub(crate) fn with_tangent_ends(segments: &[Seg2], length: f64) -> Vec<Seg2> {
    let mut chain = segments.to_vec();
    if let (Some((start_pt, start_tan, _, _)), Some((_, _, end_pt, end_tan))) = (
        segments.first().and_then(seg2_endpoints_and_tangents),
        segments.last().and_then(seg2_endpoints_and_tangents),
    ) {
        let closed = (end_pt.x - start_pt.x).hypot(end_pt.y - start_pt.y) < 1e-4;
        if !closed {
            let before = Vec2::new(
                start_pt.x - start_tan.x * length,
                start_pt.y - start_tan.y * length,
            );
            let after = Vec2::new(end_pt.x + end_tan.x * length, end_pt.y + end_tan.y * length);
            chain.insert(
                0,
                Seg2::Line {
                    a: before,
                    b: start_pt,
                },
            );
            chain.push(Seg2::Line {
                a: end_pt,
                b: after,
            });
        }
    }
    chain
}

pub(crate) fn sketch_tool_for_bounds(
    frame: &Plane,
    segments: &[Seg2],
    bounds: ([f64; 3], [f64; 3]),
    extend_tool: bool,
) -> Result<ResolvedSplitTool, String> {
    if segments.is_empty() {
        return Err("Select a sketch curve to split with.".into());
    }
    let normal = unit(cross(frame.x, frame.y)).ok_or("Sketch plane normal is degenerate.")?;
    let margin = bounds_margin(bounds);
    let [w_min, w_max] = project_range(frame.origin, normal, bounds, margin);

    // Fast path 1: single sketch line -> exact analytical plane.
    if let [Seg2::Line { a, b }] = segments {
        let p0 = sketch_pt3(frame, *a);
        let p1 = sketch_pt3(frame, *b);
        let delta = p1 - p0;
        let len = delta.x.hypot(delta.y).hypot(delta.z);
        if !len.is_finite() || len < 1e-9 {
            return Err("Sketch splitting line is degenerate.".into());
        }
        let u_axis = delta / len;
        let u_range = if extend_tool {
            project_range(p0, u_axis, bounds, margin)
        } else {
            [0.0, len]
        };
        return Ok(ResolvedSplitTool::Surface(Tool {
            surface: RecordSurface::Plane {
                origin: vec3_array(p0),
                u_axis: vec3_array(u_axis),
                v_axis: vec3_array(normal),
            },
            domain: [u_range, [w_min, w_max]],
        }));
    }

    // Fast path 2: single circle or unextended open arc -> exact analytical cylinder.
    if let [
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        },
    ] = segments
    {
        if !(radius.is_finite() && *radius > 1e-9 && sweep.is_finite() && sweep.abs() > 1e-9) {
            return Err("Sketch splitting arc is degenerate.".into());
        }
        let full_circle = sweep.abs() >= TAU - 1e-5;
        if full_circle || !extend_tool {
            let origin = sketch_pt3(frame, *center);
            let u_range = if full_circle {
                [0.0, TAU]
            } else if *sweep > 0.0 {
                [*start, *start + *sweep]
            } else {
                [*start + *sweep, *start]
            };
            return Ok(ResolvedSplitTool::Surface(Tool {
                surface: RecordSurface::Cylinder {
                    frame: Frame {
                        origin: vec3_array(origin),
                        x_axis: vec3_array(frame.x),
                        y_axis: vec3_array(frame.y),
                    },
                    radius: *radius,
                },
                domain: [u_range, [w_min, w_max]],
            }));
        }
    }

    // General path: extrude each curve segment linearly along sketch normal into a sheet,
    // prepending/appending tangent wings for open curves when extend_tool is enabled.
    let chain = if extend_tool {
        with_tangent_ends(segments, bounds_diag(bounds) + margin)
    } else {
        segments.to_vec()
    };

    let offset_a = normal * w_min;
    let offset_b = normal * w_max;
    let mut sheets = Vec::new();
    for seg in &chain {
        let curves_a = seg2_to_curves(frame, seg, offset_a)?;
        let curves_b = seg2_to_curves(frame, seg, offset_b)?;
        for (a, b) in curves_a.iter().zip(&curves_b) {
            let rec = ruled(a, b, false).map_err(at("Extrude sketch splitting curve"))?;
            let (sheet, _) =
                Body::from_record(&rec, true).map_err(at("Build sketch splitting sheet"))?;
            sheets.push(sheet);
        }
    }
    if sheets.is_empty() {
        return Err("Could not build a splitting surface from the sketch curve.".into());
    }
    let sheet = if sheets.len() == 1 {
        sheets.pop().unwrap()
    } else {
        let refs: Vec<&Body> = sheets.iter().collect();
        sew(&refs, 1e-4)
            .map_err(at("Sew sketch splitting sheet"))?
            .body
    };
    let (_, order) = sheet
        .to_record()
        .map_err(at("Read sketch splitting sheet"))?;
    Ok(ResolvedSplitTool::Sheet {
        body: sheet,
        order,
        face: 0,
    })
}

fn read_split_history(body: &Body) -> Result<History, String> {
    let (_, order) = body.to_record().map_err(at("Read split result topology"))?;
    let carried = body
        .carried::<SplitOrigin>(&order)
        .map_err(at("Read split provenance"))?;
    let faces = carried
        .faces
        .into_iter()
        .map(|origin| match origin {
            Some(SplitOrigin(indices)) if !indices.is_empty() => FaceHistory {
                change: if indices.len() == 1 {
                    Change::Kept
                } else {
                    Change::Merged
                },
                origins: indices.into_iter().map(FaceOrigin::Face).collect(),
            },
            _ => FaceHistory {
                change: Change::Generated,
                origins: Vec::new(),
            },
        })
        .collect();
    let edges = carried
        .edges
        .into_iter()
        .map(|origin| origin.map_or_else(Vec::new, |SplitOrigin(indices)| indices))
        .collect();
    Ok(History { faces, edges })
}

fn separate_side(body: Body, history: History) -> Result<Vec<(Body, History)>, String> {
    if body.solid_count().map_err(at("Count split solids"))? == 1 {
        return Ok(vec![(body, history)]);
    }
    let (record, _) = body.to_record().map_err(at("Read split components"))?;
    let regions = record.material_regions();
    if regions.is_empty() {
        return Err(NO_SPLIT_ERROR.into());
    }
    let mut parts = Vec::with_capacity(regions.len());
    for region in regions {
        let part = record
            .part(&[region])
            .map_err(at("Separate split component"))?;
        let (solid, imported) =
            Body::from_record(&part.brep, true).map_err(at("Build split component"))?;
        let (_, order) = solid
            .to_record()
            .map_err(at("Read split component topology"))?;
        let source_faces: HashMap<_, _> = imported.faces.into_iter().zip(part.faces).collect();
        let source_edges: HashMap<_, _> = imported.edges.into_iter().zip(part.edges).collect();
        let faces = order
            .faces
            .iter()
            .map(|face| history.faces[source_faces[face] as usize].clone())
            .collect();
        let edges = order
            .edges
            .iter()
            .map(|edge| history.edges[source_edges[edge] as usize].clone())
            .collect();
        parts.push((solid, History { faces, edges }));
    }
    Ok(parts)
}

fn is_periodic_analytic(surface: &RecordSurface) -> bool {
    matches!(
        surface,
        RecordSurface::Cylinder { .. }
            | RecordSurface::Cone { .. }
            | RecordSurface::Sphere { .. }
            | RecordSurface::Torus { .. }
    )
}

fn rotate_frame(frame: &Frame, angle: f64) -> Frame {
    let (s, c) = angle.sin_cos();
    let x = Vec3::from(frame.x_axis);
    let y = Vec3::from(frame.y_axis);
    let nx = x * c + y * s;
    let ny = -x * s + y * c;
    Frame {
        origin: frame.origin,
        x_axis: [nx.x, nx.y, nx.z],
        y_axis: [ny.x, ny.y, ny.z],
    }
}

fn shift_curve2(curve: &mut Curve2, axis: usize, delta: f64) {
    match curve {
        Curve2::Spline { points, .. } => {
            for pt in points {
                pt[axis] += delta;
            }
        }
        Curve2::RationalSpline { homogeneous, .. } => {
            for pt in homogeneous {
                pt[axis] += delta * pt[2];
            }
        }
    }
}

/// Checks if `knots` is a standard 4-quadrant degree-2 closed periodic knot vector:
/// `[t0, t0, t0, t0+q, t0+q, t0+2q, t0+2q, t0+3q, t0+3q, t0+4q, t0+4q, t0+4q]`.
fn quadrant_knot_grid(knots: &[f64]) -> Option<(f64, f64)> {
    if knots.len() != 12 {
        return None;
    }
    let t0 = knots[0];
    let t4 = knots[11];
    let period = t4 - t0;
    if !(period.is_finite() && period > 1e-9) {
        return None;
    }
    let q = period * 0.25;
    let expected = [0.0, 0.0, 0.0, 1.0, 1.0, 2.0, 2.0, 3.0, 3.0, 4.0, 4.0, 4.0];
    let tol = period * 1e-7;
    for (&k, &m) in knots.iter().zip(&expected) {
        if (k - (t0 + m * q)).abs() > tol {
            return None;
        }
    }
    Some((t0, q))
}

fn periodic_nurbs_grid(surface: &RecordSurface, axis: usize) -> Option<(f64, f64)> {
    let RecordSurface::RationalSpline {
        u_knots,
        v_knots,
        homogeneous,
    } = surface
    else {
        return None;
    };
    if axis == 0 {
        if homogeneous.len() != 9 {
            return None;
        }
        quadrant_knot_grid(u_knots)
    } else {
        if homogeneous.is_empty() || homogeneous.iter().any(|row| row.len() != 9) {
            return None;
        }
        quadrant_knot_grid(v_knots)
    }
}

fn shift_periodic_nurbs(nurbs: &mut RecordSurface, axis: usize, k: usize) -> Option<(f64, f64)> {
    let (t0, q) = periodic_nurbs_grid(nurbs, axis)?;
    let RecordSurface::RationalSpline { homogeneous, .. } = nurbs else {
        return None;
    };
    let shift = 2 * k;
    if axis == 0 {
        let old = homogeneous.clone();
        for i in 0..8 {
            homogeneous[i] = old[(i + shift) % 8].clone();
        }
        homogeneous[8] = homogeneous[0].clone();
    } else {
        for row in homogeneous.iter_mut() {
            let old = row.clone();
            for j in 0..8 {
                row[j] = old[(j + shift) % 8];
            }
            row[8] = row[0];
        }
    }
    Some((t0, q))
}

fn pick_periodic_shift(rec: &Brep, group: &[usize], axis: usize) -> Option<usize> {
    let first_nurbs = rec.faces[group[0]].nurbs.as_ref()?;
    let (t0, q) = periodic_nurbs_grid(first_nurbs, axis)?;
    let period = 4.0 * q;
    let eps = period * 1e-6;
    for &fi in &group[1..] {
        let nurbs = rec.faces[fi].nurbs.as_ref()?;
        let (ft0, fq) = periodic_nurbs_grid(nurbs, axis)?;
        if (ft0 - t0).abs() > eps || (fq - q).abs() > eps {
            return None;
        }
    }
    let touches_start = group
        .iter()
        .any(|&fi| rec.faces[fi].domain[axis][0] <= t0 + eps);
    let touches_end = group
        .iter()
        .any(|&fi| rec.faces[fi].domain[axis][1] >= t0 + period - eps);
    if !(touches_start && touches_end) {
        return None;
    }

    // Prefer a quarter-turn boundary strictly inside the uncovered gap (k=2 first, then 1, 3),
    // falling back to a boundary at the edge of the uncovered gap.
    let mut boundary_candidate = None;
    for k in [2usize, 1, 3] {
        let cut = t0 + (k as f64) * q;
        let straddled = group.iter().any(|&fi| {
            let [d0, d1] = rec.faces[fi].domain[axis];
            d0 < cut - eps && d1 > cut + eps
        });
        if straddled {
            continue;
        }
        let has_below = group.iter().any(|&fi| {
            let [d0, d1] = rec.faces[fi].domain[axis];
            d0 < cut - eps && d1 >= cut - eps
        });
        let has_above = group.iter().any(|&fi| {
            let [d0, d1] = rec.faces[fi].domain[axis];
            d0 <= cut + eps && d1 > cut + eps
        });
        if has_below && has_above {
            continue;
        }
        if !has_below && !has_above {
            return Some(k);
        }
        boundary_candidate.get_or_insert(k);
    }
    boundary_candidate
}

fn try_merge_periodic_group(
    rec: &Brep,
    history: &History,
    orig_vol: f64,
    group: &[usize],
    axis: usize,
    k: usize,
) -> Option<(Body, History)> {
    let mut updated = rec.clone();
    let angle = (k as f64) * FRAC_PI_2;
    for &fi in group {
        let nurbs = updated.faces[fi].nurbs.as_mut()?;
        let (t0, q) = shift_periodic_nurbs(nurbs, axis, k)?;
        let period = 4.0 * q;
        let cut = t0 + (k as f64) * q;
        let eps = period * 1e-6;
        let [d0, d1] = updated.faces[fi].domain[axis];
        let delta = if d0 >= cut - eps {
            -(k as f64) * q
        } else if d1 <= cut + eps {
            ((4 - k) as f64) * q
        } else {
            return None;
        };
        updated.faces[fi].domain[axis] = [(d0 + delta).max(t0), (d1 + delta).min(t0 + period)];
        for lp in &mut updated.faces[fi].loops {
            if let RecordLoop::Edges { edges } = lp {
                for oe in edges {
                    shift_curve2(&mut oe.pcurve, axis, delta);
                }
            }
        }
        if axis == 0 {
            match &mut updated.faces[fi].surface {
                RecordSurface::Cylinder { frame, .. }
                | RecordSurface::Cone { frame, .. }
                | RecordSurface::Sphere { frame, .. }
                | RecordSurface::Torus { frame, .. } => {
                    *frame = rotate_frame(frame, angle);
                }
                _ => return None,
            }
        } else if let RecordSurface::Torus { tube_start, .. } = &mut updated.faces[fi].surface {
            *tube_start = (*tube_start + angle).rem_euclid(TAU);
        } else {
            return None;
        }
    }

    let (rebuilt, imported) = Body::from_record(&updated, true).ok()?;
    let (rrec, rorder) = rebuilt.to_record().ok()?;
    let face_map: HashMap<_, _> = imported
        .faces
        .into_iter()
        .enumerate()
        .map(|(old_fi, id)| (id, old_fi))
        .collect();
    let edge_map: HashMap<_, _> = imported
        .edges
        .into_iter()
        .enumerate()
        .map(|(old_ei, id)| (id, old_ei))
        .collect();

    let mut tags = Vec::with_capacity(rorder.faces.len() + rorder.edges.len());
    let mut in_group = vec![false; rorder.faces.len()];
    for (new_fi, face_id) in rorder.faces.iter().enumerate() {
        let &old_fi = face_map.get(face_id)?;
        in_group[new_fi] = group.contains(&old_fi);
        let origins: Vec<usize> = history.faces[old_fi]
            .origins
            .iter()
            .filter_map(|origin| match origin {
                FaceOrigin::Face(src) => Some(*src),
                _ => None,
            })
            .collect();
        if !origins.is_empty() {
            tags.push((Carrier::Face(new_fi), SplitOrigin(origins)));
        }
    }
    for (new_ei, edge_id) in rorder.edges.iter().enumerate() {
        let &old_ei = edge_map.get(edge_id)?;
        let origins = history.edges[old_ei].clone();
        if !origins.is_empty() {
            tags.push((Carrier::Edge(new_ei), SplitOrigin(origins)));
        }
    }
    rebuilt.attach(&rorder, tags).ok()?;

    let keep: Vec<usize> = rrec
        .edges
        .iter()
        .enumerate()
        .filter_map(|(ei, edge)| match edge.uses.as_slice() {
            [a, b]
                if a.face != b.face && in_group[a.face as usize] && in_group[b.face as usize] =>
            {
                None
            }
            _ => Some(ei),
        })
        .collect();
    if keep.len() == rrec.edges.len() {
        return None;
    }

    let merged = merge_faces(rebuilt, &rorder, &keep).ok()?;
    if merged.solid_count().ok()? != 1 {
        return None;
    }
    let (mrec, _) = merged.to_record().ok()?;
    if mrec.faces.len() >= rec.faces.len() {
        return None;
    }
    let merged_vol = merged.volume(1e-6).ok()?;
    let vol_tol = orig_vol * 1e-4 + 1e-5;
    if !merged_vol.is_finite() || (merged_vol - orig_vol).abs() > vol_tol {
        return None;
    }
    let report = merged.check(CheckLevel::Geometry).ok()?;
    if report.failures != 0 {
        return None;
    }
    let merged_history = read_split_history(&merged).ok()?;
    Some((merged, merged_history))
}

/// When a periodic analytical face (torus, cylinder, cone, sphere) is split on a plane that does
/// not contain its `u = 0` seam, the piece crossing `u = 0` comes back split into two faces along
/// the periodic seam. Shift the seam into the uncovered angular gap and merge those faces back
/// into one continuous face.
fn merge_split_periodic_faces(
    mut solid: Body,
    mut history: History,
) -> Result<(Body, History), String> {
    loop {
        let (rec, _) = solid.to_record().map_err(at("Read split periodic faces"))?;
        let orig_vol = solid.volume(1e-6).map_err(at("Measure split piece"))?;
        let face_count = rec.faces.len();
        let mut adj: Vec<Vec<usize>> = vec![Vec::new(); face_count];
        for edge in &rec.edges {
            if let [a, b] = edge.uses.as_slice() {
                let fa = a.face as usize;
                let fb = b.face as usize;
                if fa != fb
                    && is_periodic_analytic(&rec.faces[fa].surface)
                    && rec.faces[fa].surface == rec.faces[fb].surface
                    && !history.faces[fa].origins.is_empty()
                    && history.faces[fa].origins == history.faces[fb].origins
                {
                    adj[fa].push(fb);
                    adj[fb].push(fa);
                }
            }
        }
        let mut visited = vec![false; face_count];
        let mut merged_any = false;
        for start in 0..face_count {
            if visited[start] || adj[start].is_empty() {
                continue;
            }
            let mut group = Vec::new();
            let mut stack = vec![start];
            visited[start] = true;
            while let Some(cur) = stack.pop() {
                group.push(cur);
                for &next in &adj[cur] {
                    if !visited[next] {
                        visited[next] = true;
                        stack.push(next);
                    }
                }
            }
            if group.len() < 2 {
                continue;
            }
            let axes: &[usize] = match rec.faces[group[0]].surface {
                RecordSurface::Torus { .. } => &[0, 1],
                _ => &[0],
            };
            for &axis in axes {
                if let Some(k) = pick_periodic_shift(&rec, &group, axis) {
                    if let Some((merged, merged_history)) =
                        try_merge_periodic_group(&rec, &history, orig_vol, &group, axis, k)
                    {
                        solid = merged;
                        history = merged_history;
                        merged_any = true;
                        break;
                    }
                }
            }
            if merged_any {
                break;
            }
        }
        if !merged_any {
            break;
        }
    }
    Ok((solid, history))
}

pub(crate) fn split_single_body(
    base: &Body,
    tool: &ResolvedSplitTool,
) -> Result<Vec<(Body, History, Vec<usize>)>, String> {
    let (record, order) = base.to_record().map_err(at("Read split target"))?;
    let source_face_count = record.faces.len();
    let (tagged, tagged_order) = base
        .copy_with_order(&order)
        .map_err(at("Copy split target"))?;
    let mut tags = Vec::with_capacity(tagged_order.faces.len() + tagged_order.edges.len());
    for i in 0..tagged_order.faces.len() {
        tags.push((Carrier::Face(i), SplitOrigin(vec![i])));
    }
    for i in 0..tagged_order.edges.len() {
        tags.push((Carrier::Edge(i), SplitOrigin(vec![i])));
    }
    tagged
        .attach(&tagged_order, tags)
        .map_err(at("Tag split target"))?;

    let v_orig = tagged.volume(1e-6).map_err(at("Measure split target"))?;
    if !v_orig.is_finite() || v_orig <= 1e-9 {
        return Err("The selected body has zero volume.".into());
    }

    let raw = match tool {
        ResolvedSplitTool::Surface(surface_tool) => {
            split_body(&tagged, surface_tool).map_err(at("Split body"))?
        }
        ResolvedSplitTool::Sheet {
            body: sheet,
            order: sheet_order,
            face,
        } => split_body_by_sheet(&tagged, sheet, sheet_order, *face).map_err(at("Split body"))?,
    };
    let Some((back, front)) = raw else {
        return Err(NO_SPLIT_ERROR.into());
    };

    // Guard against solidcore-ops returning two copies of the whole body when an open tool misses.
    let v_back = back.volume(1e-6).map_err(at("Measure split part"))?;
    let v_front = front.volume(1e-6).map_err(at("Measure split part"))?;
    let min_part = (v_orig * 1e-6).max(1e-7);
    let max_part = v_orig * (1.0 - 1e-6);
    let sum_tol = v_orig * 1e-2 + 1e-3;
    if !(v_back.is_finite()
        && v_front.is_finite()
        && v_back > min_part
        && v_front > min_part
        && v_back < max_part
        && v_front < max_part
        && ((v_back + v_front) - v_orig).abs() <= sum_tol)
    {
        return Err(NO_SPLIT_ERROR.into());
    }

    let back_history = read_split_history(&back)?;
    let front_history = read_split_history(&front)?;

    let mut pieces = separate_side(back, back_history)?;
    pieces.extend(separate_side(front, front_history)?);
    if pieces.len() < 2 {
        return Err(NO_SPLIT_ERROR.into());
    }
    let mut pieces = pieces
        .into_iter()
        .map(|(solid, history)| merge_split_periodic_faces(solid, history))
        .collect::<Result<Vec<_>, _>>()?;

    // Identify cut seam edges BEFORE clearing split-face origins: any face with empty origins
    // was newly generated on the splitting surface, so every edge separating a cut-cap face
    // from an original-boundary face is an exact cut seam edge on the exterior surface.
    let mut seam_lists = Vec::with_capacity(pieces.len());
    for (solid, history) in &pieces {
        let (piece_rec, _) = solid.to_record().map_err(at("Read split seam edges"))?;
        let is_cut_face: Vec<bool> = history.faces.iter().map(|f| f.origins.is_empty()).collect();
        let seam_edges: Vec<usize> = piece_rec
            .edges
            .iter()
            .enumerate()
            .filter_map(|(idx, edge)| {
                let has_cut = edge
                    .uses
                    .iter()
                    .any(|u| is_cut_face.get(u.face as usize).copied().unwrap_or(false));
                let has_orig = edge
                    .uses
                    .iter()
                    .any(|u| !is_cut_face.get(u.face as usize).copied().unwrap_or(false));
                (has_cut && has_orig).then_some(idx)
            })
            .collect();
        seam_lists.push(seam_edges);
    }

    // Clear face origins for any original face that ended up split across more than one result body,
    // so FaceKeys remain globally unique across all bodies in the Part.
    let mut face_uses = vec![0usize; source_face_count];
    for (_, history) in &pieces {
        for entry in &history.faces {
            if let [FaceOrigin::Face(src)] = entry.origins.as_slice() {
                if *src < face_uses.len() {
                    face_uses[*src] += 1;
                }
            }
        }
    }
    for (_, history) in &mut pieces {
        for entry in &mut history.faces {
            if let [FaceOrigin::Face(src)] = entry.origins.as_slice() {
                if *src < face_uses.len() && face_uses[*src] > 1 {
                    entry.origins.clear();
                }
            }
        }
    }

    // Sort deterministically by bounding box so replay assigns identical BodyIds.
    let mut keyed = Vec::with_capacity(pieces.len());
    for ((solid, history), seams) in pieces.into_iter().zip(seam_lists) {
        let (min, max) = solid.bounds().map_err(at("Measure split piece"))?;
        keyed.push((min, max, solid, history, seams));
    }
    keyed.sort_by(|a, b| {
        a.0.iter()
            .chain(&a.1)
            .zip(b.0.iter().chain(&b.1))
            .map(|(a, b)| a.total_cmp(b))
            .find(|ord| !ord.is_eq())
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    Ok(keyed
        .into_iter()
        .map(|(_, _, solid, history, seams)| (solid, history, seams))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use solidcore_ops::{make_cone, make_cylinder, make_torus};

    #[test]
    fn split_periodic_solids_merge_seam_halves() {
        // Torus split by YZ (crosses u=0 on the +X half).
        let torus = make_torus([0.0; 3], 5.0, 2.0).unwrap();
        let bounds = torus.bounds().unwrap();
        let yz = plane_tool_for_bounds(Vec3::ZERO, Vec3::Y, Vec3::Z, bounds).unwrap();
        let pieces = split_single_body(&torus, &yz).unwrap();
        assert_eq!(pieces.len(), 2);
        for (solid, _history, seams) in &pieces {
            let (rec, _) = solid.to_record().unwrap();
            assert_eq!(
                rec.faces.len(),
                3,
                "each half-torus must have 1 torus face + 2 caps"
            );
            assert_eq!(
                seams.len(),
                2,
                "each half-torus must report both circular cut rims"
            );
            assert_eq!(solid.check(CheckLevel::Geometry).unwrap().failures, 0);
        }

        // Torus split by a 45° plane through Z.
        let angle = std::f64::consts::FRAC_PI_4;
        let dir = Vec3::new(angle.cos(), angle.sin(), 0.0);
        let angled = plane_tool_for_bounds(Vec3::ZERO, dir, Vec3::Z, bounds).unwrap();
        let angled_pieces = split_single_body(&torus, &angled).unwrap();
        assert_eq!(angled_pieces.len(), 2);
        for (solid, _, seams) in &angled_pieces {
            let (rec, _) = solid.to_record().unwrap();
            assert_eq!(rec.faces.len(), 3);
            assert_eq!(seams.len(), 2);
            assert_eq!(solid.check(CheckLevel::Geometry).unwrap().failures, 0);
        }

        // Cylinder split by YZ -> both halves have 4 faces (1 cylinder wall + 3 planes).
        let cyl = make_cylinder([0.0; 3], 5.0, 10.0).unwrap();
        let cyl_yz =
            plane_tool_for_bounds(Vec3::ZERO, Vec3::Y, Vec3::Z, cyl.bounds().unwrap()).unwrap();
        let cyl_pieces = split_single_body(&cyl, &cyl_yz).unwrap();
        assert_eq!(cyl_pieces.len(), 2);
        for (solid, _, _) in &cyl_pieces {
            let (rec, _) = solid.to_record().unwrap();
            assert_eq!(rec.faces.len(), 4);
            assert_eq!(solid.check(CheckLevel::Geometry).unwrap().failures, 0);
        }

        // Cone split by YZ -> both halves have 4 faces (1 cone wall + 3 planes).
        let cone = make_cone([0.0; 3], 5.0, 2.0, 10.0).unwrap();
        let cone_yz =
            plane_tool_for_bounds(Vec3::ZERO, Vec3::Y, Vec3::Z, cone.bounds().unwrap()).unwrap();
        let cone_pieces = split_single_body(&cone, &cone_yz).unwrap();
        assert_eq!(cone_pieces.len(), 2);
        for (solid, _, _) in &cone_pieces {
            let (rec, _) = solid.to_record().unwrap();
            assert_eq!(rec.faces.len(), 4);
            assert_eq!(solid.check(CheckLevel::Geometry).unwrap().failures, 0);
        }
    }
}
