//! Extrude, straight and tapered.

use solidcore::eval::CurveEval;
use solidcore_convert::record_vec3;
use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::offset::draft;
use solidcore_ops::prism::{
    EXTRUDE_TOLERANCE, LoopPlacement, RegionPlace, extrude_planar_regions, loop_placement,
    planar_regions_boolean, region_place,
};
use solidcore_ops::sweep::{Curve as SweepCurve, DraftCorner, extrude as sweep_extrude};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::brep::{Curve, Loop, Surface};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::at;

#[cfg(any(test, target_arch = "wasm32"))]
use super::BodyId;
use super::combine::{separate_solids, split_body_id};
use super::math::{cross, dot, magnitude, unit};
use super::naming::{face_candidates, finish_body, lies_on_plane, matching_plane, surface_plane};
use super::profile::{
    CircularSide, CurveSide, Side, coplanar_planes, interior_points, nearest_on_curve,
    normalize_region, profile_curves, same_line_segment,
};
use super::steps::{ExtrudeDirection, ExtrusionStep, FaceKey, Operation};
use super::{ModelBody, Part};

impl Part {
    pub(super) fn extrude(&self, step: ExtrusionStep) -> Result<Vec<ModelBody>, String> {
        let (id, operation, target) = (step.id, step.operation, step.target);
        let circular_sides = step.circular_sides.clone();
        let curve_sides = step.curve_sides.clone();
        let tapered = step.taper_angle.abs() > 1e-9
            || (matches!(step.extents.direction, ExtrudeDirection::Two)
                && step.extents.taper_angle2.abs() > 1e-9);
        let round_edge_retry = (matches!(operation, Operation::Join)
            && step.profile.is_none()
            && step.profiles.is_empty()
            && (step.faces.len() == 1 || (step.faces.is_empty() && step.support.is_some())))
        .then(|| step.clone());
        let ExtrusionTool {
            body: tool,
            candidates,
            plane,
            profiles,
            sides,
        } = self.extrusion_tool(step, false)?;
        if matches!(operation, Operation::New)
            && tool.solid_count().map_err(at("Count Extrude solids"))? > 1
        {
            return separate_solids(&tool, None)?
                .into_iter()
                .enumerate()
                .map(|(index, (solid, _))| {
                    let body_id = split_body_id(id.into(), id, index);
                    let named = candidates
                        .iter()
                        .map(|(role, frame)| (format!("{role}:body:{index}"), *frame))
                        .collect::<Vec<_>>();
                    let mut body = finish_body(body_id, solid, None, id, &named)?;
                    body.name_generated_faces(id, true)?;
                    body.name_extrusion_circles(id, plane, &circular_sides, tapered)?;
                    if !tapered {
                        body.name_extrusion_curves(id, plane, &curve_sides, &[])?;
                    }
                    Ok(body)
                })
                .collect();
        }
        let mut body =
            self.finish_feature_with_retry(id, operation, target, tool, &candidates, || {
                self.extrusion_tool(round_edge_retry?, true)
                    .ok()
                    .map(|tool| tool.body)
            })?;
        body.name_extrusion_circles(id, plane, &circular_sides, tapered)?;
        if !tapered {
            body.name_extrusion_curves(id, plane, &curve_sides, &sides)?;
        }
        body.name_extrusion_caps(id, plane, &candidates, &profiles, &sides, &circular_sides)?;
        Ok(vec![body])
    }

    #[cfg(any(test, target_arch = "wasm32"))]
    pub(crate) fn extrusion_targets(
        &self,
        step: ExtrusionStep,
    ) -> Result<(&'static str, Vec<BodyId>), String> {
        let prefer_cut = matches!(step.operation, Operation::Cut);
        let tool = self.extrusion_tool(step, false)?.body;
        let mut joins = Vec::new();
        let mut cuts = Vec::new();
        for body in &self.bodies {
            let base = &body.solid.body;
            if !tool
                .meets(base, EXTRUDE_TOLERANCE)
                .map_err(at("Check extrusion contact"))?
            {
                continue;
            }
            if prefer_cut
                && boolean(
                    base.copy().map_err(at("Copy target body"))?,
                    tool.copy().map_err(at("Copy extrusion"))?,
                    BooleanOp::Intersect,
                )
                .map_err(at("Check extrusion intersection"))?
                .is_some()
            {
                cuts.push(body.id);
            } else {
                joins.push(body.id);
            }
        }
        Ok(if !cuts.is_empty() {
            ("cut", cuts)
        } else if !joins.is_empty() {
            ("join", joins)
        } else {
            ("new", joins)
        })
    }

    fn extrusion_tool(
        &self,
        step: ExtrusionStep,
        round_splines: bool,
    ) -> Result<ExtrusionTool, String> {
        let (depth2, taper_angle2) = match step.extents.direction {
            ExtrudeDirection::One => (0.0, 0.0),
            ExtrudeDirection::Two => (step.extents.depth2, step.extents.taper_angle2),
            ExtrudeDirection::Symmetric => (step.depth, step.taper_angle),
        };
        if !step.depth.is_finite()
            || !depth2.is_finite()
            || step.depth < 0.0
            || depth2 < 0.0
            || (step.depth == 0.0 && depth2 == 0.0)
        {
            return Err("At least one extrusion distance must be positive.".into());
        }
        if [step.taper_angle, taper_angle2]
            .into_iter()
            .any(|angle| !angle.is_finite() || angle.abs() >= 89.9)
        {
            return Err("Taper angle must be between -89° and +89°.".into());
        }
        if !step.extents.offset.is_finite() {
            return Err("Extrusion offset must be finite.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let mut profiles = step.profiles;
        if let Some(profile) = step.profile {
            profiles.push(profile);
        }
        let mut face_keys = step.faces;
        if profiles.is_empty() && face_keys.is_empty() {
            if let Some(key) = &step.support {
                face_keys.push(key.clone());
            }
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &face_keys)?;
        let mut sides = step.sides;
        let mut fitted_arc = false;
        for key in &face_keys {
            let (source_body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All extruded profiles and faces must lie on the same plane.".into());
            }
            let fit = round_splines
                && Some(source_body.id) == step.target
                && step.taper_angle.abs() < 1e-6
                && (depth2 == 0.0 || taper_angle2.abs() < 1e-6);
            let (region, fitted) = source_body.read_face_region(index, plane, fit)?;
            fitted_arc |= fitted;
            if sides.is_empty() || !face_keys.is_empty() {
                for side in source_body.face_sides(index, plane, &region) {
                    if !sides
                        .iter()
                        .any(|existing| same_line_segment(existing, &side))
                    {
                        sides.push(side);
                    }
                }
            }
            profiles.push(region);
        }
        if round_splines && !fitted_arc {
            return Err("No circular spline boundaries found for Extrude.".into());
        }
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to extrude.".into());
        }
        let profiles: Vec<Region2> = profiles.into_iter().map(normalize_region).collect();
        let negative = matches!(step.operation, Operation::Cut) ^ step.reverse;
        let normal = cross(plane.x, plane.y);
        let plane = Plane {
            origin: plane.origin + normal * step.extents.offset,
            ..plane
        };
        let sign = if negative { -1.0 } else { 1.0 };
        let (tool, candidates) = build_extrusion(
            plane,
            &profiles,
            &sides,
            [sign * step.depth, -sign * depth2],
            [step.taper_angle, taper_angle2],
        )?;
        Ok(ExtrusionTool {
            body: tool,
            candidates,
            plane,
            profiles,
            sides,
        })
    }
}

/// The solid an extrusion adds or removes, with what names its faces.
struct ExtrusionTool {
    body: Body,
    /// The planes of its caps and flat sides, by name.
    candidates: Vec<(String, Plane)>,
    /// The plane its profiles start from.
    plane: Plane,
    /// Its profiles, sketched ones first, in the step's order.
    profiles: Vec<Region2>,
    /// The straight sides of its profiles, by sketch curve.
    sides: Vec<Side>,
}

impl ModelBody {
    /// Names the walls a straight extrusion raised on sketch curves that are neither lines nor
    /// circles, as splines and ellipses, by those curves: `side:<id>`, or `side:<id>:<k>` in
    /// order along the curve when it raised several. Their names then outlast edits that add
    /// or remove other curves, as the walls of lines and circles do. So are the flat walls of
    /// `lines` that the plane of their line alone could not name, as two sides of a profile
    /// on one plane raise.
    fn name_extrusion_curves(
        &mut self,
        feature: u32,
        plane: Plane,
        curves: &[CurveSide],
        lines: &[Side],
    ) -> Result<(), String> {
        if curves.is_empty() && lines.is_empty() {
            return Ok(());
        }
        let lines: Vec<CurveSide> = lines
            .iter()
            .map(|side| CurveSide {
                id: side.id.clone(),
                segments: vec![Seg2::Line {
                    a: side.a,
                    b: side.b,
                }],
            })
            .collect();
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read extruded curve faces"))?;
        let tolerance = record.tolerance.max(1e-5) * 10.0;
        let project = |point: Vec3| {
            Vec2::new(
                dot(point - plane.origin, plane.x),
                dot(point - plane.origin, plane.y),
            )
        };
        let mut walls: Vec<(usize, usize, f64)> = Vec::new();
        for (index, face) in record.faces.iter().enumerate() {
            let made = self.topology_faces[index]
                .as_ref()
                .is_some_and(|key| key.feature == feature)
                || self.face_axes[index]
                    .as_ref()
                    .is_some_and(|axis| axis.key.feature == feature);
            let flat = surface_plane(&face.surface).is_some();
            if !made
                || self.faces[index].is_some()
                || self.edge_faces[index].is_some()
                || self.face_sources[index].is_some()
            {
                continue;
            }
            let mut samples = Vec::new();
            for ring in &face.loops {
                let Loop::Edges { edges } = ring else {
                    continue;
                };
                for link in edges {
                    let edge = &record.edges[link.edge as usize];
                    let Some(curve) =
                        solidcore_convert::curve(edge.nurbs.as_ref().unwrap_or(&edge.curve))
                            .ok()
                            .and_then(|curve| CurveEval::new(&curve).ok())
                    else {
                        samples.clear();
                        break;
                    };
                    let [a, b] = edge.interval;
                    for step in 0..=8 {
                        let Some(point) = curve.point(a + (b - a) * f64::from(step) / 8.0) else {
                            continue;
                        };
                        samples.push(project(record_vec3(point)));
                    }
                }
            }
            if samples.is_empty() {
                continue;
            }
            let shapes = if flat { &lines } else { curves };
            let mut holding = shapes.iter().enumerate().filter_map(|(curve, side)| {
                let mut along = Vec::with_capacity(samples.len());
                for &sample in &samples {
                    let (distance, at) = nearest_on_curve(&side.segments, sample);
                    if distance > tolerance {
                        return None;
                    }
                    along.push(at);
                }
                Some((curve, along.iter().sum::<f64>() / along.len() as f64))
            });
            if let (Some((curve, at)), None) = (holding.next(), holding.next()) {
                walls.push((index, if flat { curves.len() + curve } else { curve }, at));
            }
        }
        walls.sort_by(|a, b| a.2.total_cmp(&b.2));
        // A name another face already has, as a piece of a line's wall its plane named, is
        // left to that face.
        let taken = self.face_keys();
        for &(index, curve, _) in &walls {
            let raised: Vec<usize> = walls
                .iter()
                .filter(|(_, other, _)| *other == curve)
                .map(|(index, _, _)| *index)
                .collect();
            let id = match curve.checked_sub(curves.len()) {
                Some(line) => &lines[line].id,
                None => &curves[curve].id,
            };
            let role = match raised.as_slice() {
                [_] => format!("side:{id}"),
                _ => format!(
                    "side:{id}:{}",
                    raised.iter().position(|&i| i == index).unwrap()
                ),
            };
            let key = FaceKey { feature, role };
            if !taken.contains(&Some(key.clone())) {
                self.face_sources[index] = Some(key);
            }
        }
        Ok(())
    }

    /// Names apart the faces this extrusion left on one of its ends when there are several,
    /// as two profiles make, so that one more profile does not take the name from the first.
    /// The cap of the first profile keeps the plain name (`end`); another takes the ID of a
    /// sketch curve only its profile has (`end:Circle-2`), or else its place among the
    /// profiles (`end:1`). A face that no single profile holds stays as it was.
    fn name_extrusion_caps(
        &mut self,
        feature: u32,
        plane: Plane,
        candidates: &[(String, Plane)],
        profiles: &[Region2],
        sides: &[Side],
        circles: &[CircularSide],
    ) -> Result<(), String> {
        let Some(caps) = candidates.get(..2).filter(|_| profiles.len() > 1) else {
            return Ok(());
        };
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read extrusion caps"))?;
        let mut ends: Vec<(usize, String)> = Vec::new();
        for (index, face) in record.faces.iter().enumerate() {
            let made = self.face_axes[index]
                .as_ref()
                .is_some_and(|axis| axis.key.feature == feature && axis.planar);
            if !made {
                continue;
            }
            if let Some((role, _)) = matching_plane(&record, &face.surface, caps) {
                ends.push((index, role));
            }
        }
        let labels = profile_curves(profiles, sides, circles);
        for (role, _) in caps {
            let faces: Vec<usize> = ends
                .iter()
                .filter(|(_, end)| end == role)
                .map(|(index, _)| *index)
                .collect();
            if faces.len() < 2 {
                continue;
            }
            let mut held = Vec::new();
            for &index in &faces {
                let Ok(region) = self.face_region(index, plane) else {
                    continue;
                };
                let profile = interior_points(&normalize_region(region))
                    .into_iter()
                    .find_map(|point| {
                        let mut holding = profiles.iter().enumerate().filter(|(_, profile)| {
                            matches!(region_place(profile, point), Ok(RegionPlace::Inside))
                        });
                        match (holding.next(), holding.next()) {
                            (Some((profile, _)), None) => Some(profile),
                            _ => None,
                        }
                    });
                if let Some(profile) = profile {
                    held.push((index, profile));
                }
            }
            for &(index, profile) in &held {
                if held.iter().filter(|(_, other)| *other == profile).count() != 1
                    || self.faces[index].is_some()
                {
                    continue;
                }
                let role = match (profile, &labels[profile]) {
                    (0, _) => role.clone(),
                    (_, Some(curve)) => format!("{role}:{curve}"),
                    (_, None) => format!("{role}:{profile}"),
                };
                self.face_sources[index] = Some(FaceKey { feature, role });
            }
        }
        Ok(())
    }

    fn name_extrusion_circles(
        &mut self,
        feature: u32,
        plane: Plane,
        circles: &[CircularSide],
        tapered: bool,
    ) -> Result<(), String> {
        if circles.is_empty() {
            return Ok(());
        }
        let Some(axis) = unit(cross(plane.x, plane.y)) else {
            return Ok(());
        };
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read extruded circular faces"))?;
        let tolerance = record.tolerance.max(1e-5);
        for (index, face) in record.faces.iter().enumerate() {
            let Some(_) = self.face_axes[index]
                .as_ref()
                .filter(|entry| entry.key.feature == feature && !entry.planar)
            else {
                continue;
            };
            let surface_sample: Option<(Vec3, Option<f64>)> = match &face.surface {
                Surface::Cylinder { frame, radius } => {
                    let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                    (magnitude(cross(axis, normal)) < 1e-5)
                        .then_some((Vec3::from(frame.origin), Some(*radius)))
                }
                Surface::Cone { frame, .. } => {
                    let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                    (magnitude(cross(axis, normal)) < 1e-5)
                        .then_some((Vec3::from(frame.origin), None))
                }
                _ => None,
            };
            let edge_circles: Vec<(Vec3, f64)> = if matches!(surface_sample, Some((_, Some(_)))) {
                Vec::new()
            } else {
                face.loops
                    .iter()
                    .filter_map(|ring| match ring {
                        Loop::Edges { edges } => Some(edges.as_slice()),
                        _ => None,
                    })
                    .flatten()
                    .filter_map(|link| match &record.edges[link.edge as usize].curve {
                        Curve::Circle { frame, radius } => {
                            let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                            (magnitude(cross(axis, normal)) < 1e-5)
                                .then_some((Vec3::from(frame.origin), *radius))
                        }
                        _ => None,
                    })
                    .collect()
            };
            if surface_sample.is_none() && edge_circles.is_empty() {
                continue;
            }
            let mut matches = circles.iter().filter(|circle| {
                let world_center =
                    plane.origin + plane.x * circle.center.x + plane.y * circle.center.y;
                if let Some((origin, radius)) = surface_sample {
                    if magnitude(cross(axis, origin - world_center)) > tolerance {
                        return false;
                    }
                    if let Some(r) = radius {
                        return (r - circle.radius).abs() <= tolerance;
                    }
                }
                if !edge_circles.is_empty() {
                    if !edge_circles.iter().all(|(origin, radius)| {
                        magnitude(cross(axis, *origin - world_center)) <= tolerance
                            && (tapered || (*radius - circle.radius).abs() <= tolerance)
                    }) {
                        return false;
                    }
                    if tapered {
                        let start_circles: Vec<_> = edge_circles
                            .iter()
                            .filter(|(origin, _)| {
                                dot(axis, *origin - plane.origin).abs() <= tolerance
                            })
                            .collect();
                        if !start_circles.is_empty()
                            && !start_circles
                                .iter()
                                .all(|(_, radius)| (*radius - circle.radius).abs() <= tolerance)
                        {
                            return false;
                        }
                    }
                    return true;
                }
                surface_sample.is_some()
            });
            if let (Some(circle), None) = (matches.next(), matches.next()) {
                self.edge_faces[index] = Some(FaceKey {
                    feature,
                    role: format!("side:{}", circle.id),
                });
            }
        }
        Ok(())
    }
}

fn sweep_tapered_loop(
    lp: &Loop2,
    plane: &Plane,
    dir: [f64; 3],
    depth: f64,
    draft_rad: f64,
) -> Result<Body, String> {
    let curves = lp
        .segs
        .iter()
        .map(|seg| SweepCurve::from_seg2(seg, plane))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "Unsupported curve segment in tapered profile.".to_string())?;
    // Curvature extension only handles lines and circular arcs at sharp corners.
    let corner = if curves
        .iter()
        .any(|curve| matches!(curve, SweepCurve::Nurbs { .. }))
    {
        DraftCorner::Tangent
    } else {
        DraftCorner::Curvature
    };
    sweep_extrude(&curves, dir, depth, draft_rad, corner, true).map_err(at("Tapered extrude"))
}

fn region_is_lines_and_arcs(region: &Region2) -> bool {
    region
        .loops()
        .flat_map(|lp| lp.segs.iter())
        .all(|seg| matches!(seg, Seg2::Line { .. } | Seg2::Arc { .. }))
}

fn place_from_xy(body: &Body, plane: Plane) -> Result<(), String> {
    if plane == Plane::XY {
        return Ok(());
    }
    let normal = unit(cross(plane.x, plane.y))
        .ok_or_else(|| "Invalid extrusion plane normal.".to_string())?;
    let x = [plane.x.x, plane.x.y, plane.x.z, 0.0];
    let y = [plane.y.x, plane.y.y, plane.y.z, 0.0];
    let z = [normal.x, normal.y, normal.z, 0.0];
    let o = [plane.origin.x, plane.origin.y, plane.origin.z, 1.0];
    body.transform(&[x, y, z, o])
        .map_err(at("Place tapered extrude"))
}

fn sweep_tapered_region(
    plane: Plane,
    profile: &Region2,
    end: f64,
    depth: f64,
    draft_rad: f64,
) -> Result<Body, String> {
    // Sweep on Plane::XY and transform into place: solidcore's taper sweep snaps
    // computed profile normals with |z| > 0.98 to ±Z, which would skew gently tilted planes.
    let dir = [0.0, 0.0, end.signum()];
    let mut body = sweep_tapered_loop(&profile.outer, &Plane::XY, dir, depth, draft_rad)?;
    for hole in &profile.holes {
        let plug = sweep_tapered_loop(hole, &Plane::XY, dir, depth, -draft_rad)?;
        body = boolean(body, plug, BooleanOp::Subtract)
            .map_err(at("Subtract tapered hole"))?
            .ok_or_else(|| "Tapered hole removed the entire extrusion.".to_string())?;
    }
    if body.is_manifold_solid().ok() != Some(true) || body.solid_count().ok().unwrap_or(0) == 0 {
        return Err("Tapered extrude did not produce a valid solid.".into());
    }
    place_from_xy(&body, plane)?;
    Ok(body)
}

fn region_has_clean_holes(region: &Region2) -> bool {
    if region.holes.is_empty() {
        return true;
    }
    for (i, hole) in region.holes.iter().enumerate() {
        if loop_placement(hole, &region.outer, EXTRUDE_TOLERANCE) != Some(LoopPlacement::Inside) {
            return false;
        }
        for other in &region.holes[i + 1..] {
            if loop_placement(hole, other, EXTRUDE_TOLERANCE) != Some(LoopPlacement::Outside) {
                return false;
            }
        }
    }
    true
}

fn extrude_straight_region(plane: &Plane, region: &Region2, start: f64, end: f64) -> Option<Body> {
    let height = end - start;
    if !height.is_finite() || height <= 0.0 {
        return None;
    }
    let normal = unit(cross(plane.x, plane.y))?;
    let base_plane = Plane {
        origin: plane.origin + normal * start,
        ..*plane
    };
    let curves: Vec<SweepCurve> = region
        .loops()
        .flat_map(|lp| lp.segs.iter())
        .map(|seg| SweepCurve::from_seg2(seg, &base_plane))
        .collect::<Option<Vec<_>>>()?;
    let body = sweep_extrude(
        &curves,
        [normal.x, normal.y, normal.z],
        height,
        0.0,
        DraftCorner::Curvature,
        true,
    )
    .ok()?;
    if body.is_manifold_solid().ok() != Some(true) || body.solid_count().ok() != Some(1) {
        return None;
    }
    Some(body)
}

// Planar union can rotate a full circle's start into the middle of a contact arc.
// Preserve the sketch seam so joining the extrusion does not split that arc in two.
fn normalize_extrusion_region(region: Region2, profiles: &[Region2]) -> Region2 {
    use std::f64::consts::TAU;
    let mut region = normalize_region(region);
    for boundary in std::iter::once(&mut region.outer).chain(&mut region.holes) {
        let [
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            },
        ] = boundary.segs.as_mut_slice()
        else {
            continue;
        };
        if (sweep.abs() - TAU).abs() > 1e-8 {
            continue;
        }
        for source in profiles.iter().flat_map(|profile| profile.loops()) {
            if let [
                Seg2::Arc {
                    center: c,
                    radius: r,
                    start: angle,
                    sweep: span,
                },
            ] = source.segs.as_slice()
                && (span.abs() - TAU).abs() <= 1e-8
                && (*radius - r).abs() <= EXTRUDE_TOLERANCE
                && (center.x - c.x).hypot(center.y - c.y) <= EXTRUDE_TOLERANCE
            {
                *start = *angle;
                break;
            }
        }
    }
    region
}

fn extrude_straight_regions(
    plane: &Plane,
    profiles: &[Region2],
    start: f64,
    end: f64,
) -> Result<Body, String> {
    if profiles.len() == 1 && region_has_clean_holes(&profiles[0]) {
        if let Some(body) = extrude_straight_region(plane, &profiles[0], start, end) {
            return Ok(body);
        }
    } else if !profiles.is_empty() {
        let united = if profiles.len() == 1 {
            planar_regions_boolean(profiles, profiles, BooleanOp::Union, EXTRUDE_TOLERANCE)
        } else {
            planar_regions_boolean(
                &profiles[..1],
                &profiles[1..],
                BooleanOp::Union,
                EXTRUDE_TOLERANCE,
            )
        };
        if let Ok(regions) = united {
            if !regions.is_empty() {
                let normalized: Vec<_> = regions
                    .into_iter()
                    .map(|region| normalize_extrusion_region(region, profiles))
                    .collect();
                if let Some(solids) = normalized
                    .iter()
                    .map(|region| extrude_straight_region(plane, region, start, end))
                    .collect::<Option<Vec<_>>>()
                {
                    if let Ok(body) = union_all(solids) {
                        return Ok(body);
                    }
                }
            }
        }
    }
    extrude_planar_regions(plane, profiles, start, end).map_err(at("Extrude sketch"))
}

fn draft_tapered_regions(
    plane: Plane,
    profiles: &[Region2],
    end: f64,
    pull: Vec3,
    draft_rad: f64,
) -> Result<Body, String> {
    let tool = extrude_straight_regions(&plane, profiles, end.min(0.0), end.max(0.0))?;
    let (record, order) = tool.to_record().map_err(at("Read extrusion faces"))?;
    let end_plane = Plane {
        origin: plane.origin + cross(plane.x, plane.y) * end,
        ..plane
    };
    let side_faces: Vec<usize> = record
        .faces
        .iter()
        .enumerate()
        .filter(|(_, face)| {
            !lies_on_plane(&record, &face.surface, &plane)
                && !lies_on_plane(&record, &face.surface, &end_plane)
        })
        .map(|(index, _)| index)
        .collect();
    if side_faces.is_empty() {
        return Ok(tool);
    }
    let origin = [plane.origin.x, plane.origin.y, plane.origin.z];
    let dir = [pull.x, pull.y, pull.z];
    draft(&tool, &order, &side_faces, origin, dir, dir, draft_rad)
        .map_err(at("Tapered extrude"))?;
    Ok(tool)
}

fn build_single_tapered_tool(
    plane: Plane,
    profile: &Region2,
    end: f64,
    depth: f64,
    pull: Vec3,
    draft_rad: f64,
) -> Result<Body, String> {
    // For lines-and-arcs profiles, solidcore's native tapered sweep builds exact analytic
    // planes/cones directly and avoids the expensive local-operation reach solver in `draft`.
    // Spline profiles stay on `draft` first because `sweep_extrude` falls back to a B-spline
    // offset path that converts straight side walls to splines and splits corners.
    if region_is_lines_and_arcs(profile) && region_has_clean_holes(profile) {
        if let Ok(body) = sweep_tapered_region(plane, profile, end, depth, draft_rad) {
            return Ok(body);
        }
        return draft_tapered_regions(plane, std::slice::from_ref(profile), end, pull, draft_rad);
    }
    match draft_tapered_regions(plane, std::slice::from_ref(profile), end, pull, draft_rad) {
        Ok(tool) => Ok(tool),
        Err(_) => sweep_tapered_region(plane, profile, end, depth, draft_rad),
    }
}

fn build_extrusion(
    plane: Plane,
    profiles: &[Region2],
    sides: &[Side],
    ends: [f64; 2],
    angles: [f64; 2],
) -> Result<(Body, Vec<(String, Plane)>), String> {
    let [end, start] = ends;
    let normal = cross(plane.x, plane.y);
    let straight = ends
        .iter()
        .zip(angles)
        .all(|(&distance, angle)| distance == 0.0 || angle.abs() < 1e-6);
    let mut candidates = face_candidates(plane, end, if straight { sides } else { &[] });
    candidates[0].1.origin = plane.origin + normal * start;
    if straight {
        let tool = extrude_straight_regions(&plane, profiles, start.min(end), start.max(end))?;
        return Ok((tool, candidates));
    }

    let mut solids = Vec::with_capacity(2);
    for (i, (distance, angle)) in ends.into_iter().zip(angles).enumerate() {
        if distance == 0.0 {
            continue;
        }
        let pull = normal * distance.signum();
        let solid = build_extrusion_tool(plane, profiles, distance, distance.abs(), pull, angle)?;
        let frames = if angle.abs() < 1e-6 {
            face_candidates(plane, distance, sides)
        } else {
            drafted_face_candidates(&solid, plane, distance, sides)?
        };
        for (mut role, frame) in frames.into_iter().skip(2) {
            if i == 1 {
                // Opposite tapers can form a single coplanar wall across the profile plane.
                let normal = cross(frame.x, frame.y);
                if candidates.iter().skip(2).any(|(_, existing)| {
                    magnitude(cross(cross(existing.x, existing.y), normal)) < 1e-8
                        && dot(existing.origin - frame.origin, normal).abs() < 1e-7
                }) {
                    continue;
                }
                role.push_str(":2");
            }
            candidates.push((role, frame));
        }
        solids.push(solid);
    }
    let tool = if solids.len() == 1 {
        solids.pop().unwrap()
    } else {
        union_all(solids).map_err(at("Combine extrusion sides"))?
    };
    Ok((tool, candidates))
}

fn build_extrusion_tool(
    plane: Plane,
    profiles: &[Region2],
    end: f64,
    depth: f64,
    pull: Vec3,
    taper_angle: f64,
) -> Result<Body, String> {
    if taper_angle.abs() < 1e-6 {
        return extrude_straight_regions(&plane, profiles, end.min(0.0), end.max(0.0));
    }
    let draft_rad = -taper_angle.to_radians();
    if profiles.len() == 1 {
        return build_single_tapered_tool(plane, &profiles[0], end, depth, pull, draft_rad);
    }
    // Unite overlapping/touching profiles in 2D first so each disjoint region can use the
    // fast native tapered sweep instead of drafting a combined straight extrusion.
    if let Ok(regions) = planar_regions_boolean(
        &profiles[..1],
        &profiles[1..],
        BooleanOp::Union,
        EXTRUDE_TOLERANCE,
    ) {
        if !regions.is_empty() {
            let normalized: Vec<_> = regions
                .into_iter()
                .map(|region| normalize_extrusion_region(region, profiles))
                .collect();
            if let Ok(mut solids) = normalized
                .iter()
                .map(|region| build_single_tapered_tool(plane, region, end, depth, pull, draft_rad))
                .collect::<Result<Vec<_>, _>>()
            {
                if solids.len() == 1 {
                    return Ok(solids.pop().unwrap());
                }
                if let Ok(body) = union_all(solids) {
                    return Ok(body);
                }
            }
        }
    }
    if let Ok(tool) = draft_tapered_regions(plane, profiles, end, pull, draft_rad) {
        return Ok(tool);
    }
    let mut solids = Vec::with_capacity(profiles.len());
    for profile in profiles {
        solids.push(build_single_tapered_tool(
            plane, profile, end, depth, pull, draft_rad,
        )?);
    }
    union_all(solids).map_err(at("Combine tapered profiles"))
}

fn drafted_face_candidates(
    tool: &Body,
    plane: Plane,
    end: f64,
    sides: &[Side],
) -> Result<Vec<(String, Plane)>, String> {
    let normal = cross(plane.x, plane.y);
    let mut candidates = vec![
        ("start".into(), plane),
        (
            "end".into(),
            Plane {
                origin: plane.origin + normal * end,
                ..plane
            },
        ),
    ];
    if sides.is_empty() {
        return Ok(candidates);
    }
    let (record, _) = tool
        .to_record()
        .map_err(at("Read tapered extrusion faces"))?;
    let tol = record.tolerance.max(1e-6);
    for side in sides {
        let p_a = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
        let p_b = plane.origin + plane.x * side.b.x + plane.y * side.b.y;
        let Some(x) = unit(p_b - p_a) else {
            continue;
        };
        let mut matched: Option<Vec3> = None;
        let mut count = 0usize;
        for face in &record.faces {
            let Some((f_origin, f_normal)) = surface_plane(&face.surface) else {
                continue;
            };
            if dot(f_normal, normal).abs() > 1.0 - 1e-6 {
                continue;
            }
            if dot(f_normal, p_a - f_origin).abs() <= tol
                && dot(f_normal, p_b - f_origin).abs() <= tol
            {
                matched = Some(f_normal);
                count += 1;
            }
        }
        if count == 1 {
            if let Some(f_normal) = matched {
                if let Some(y) = unit(cross(f_normal, x)) {
                    candidates.push((format!("side:{}", side.id), Plane { origin: p_a, x, y }));
                }
            }
        }
    }
    Ok(candidates)
}
