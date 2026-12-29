//! Revolve.

use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::stitch::merge_faces;
use solidcore_ops::sweep::{Curve as SweepCurve, revolve as sweep_revolve};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::brep::{Brep, Curve, Loop, Surface};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::at;

use super::math::{cross, dot, magnitude, rotate_plane, unit};
use super::naming::{lies_on_plane, matching_plane};
use super::profile::{coplanar_planes, normalize_region, profile_line_sides, same_line_segment};
use super::projection::straight_edge_points;
use super::steps::{FaceKey, Operation, RevolutionAxis, RevolutionStep};
use super::{ModelBody, Part};

pub(super) struct RevolvedSide {
    pub(super) role: String,
    pub(super) radii: [f64; 2],
    pub(super) span: [f64; 2],
    pub(super) tapered: Option<bool>,
}

impl Part {
    pub(super) fn revolve(&self, step: RevolutionStep) -> Result<ModelBody, String> {
        if !step.start_angle.is_finite()
            || !step.sweep_angle.is_finite()
            || !(1e-6..=360.0).contains(&step.sweep_angle)
        {
            return Err("The revolution must sweep more than 0° and at most 360°.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &step.faces)?;
        let (origin, axis) = self.revolution_axis(step.axis, plane)?;
        let normal = cross(plane.x, plane.y);

        let mut profiles = step.profiles;
        let mut source_sides = step.profile_sides;
        source_sides.resize_with(profiles.len(), Vec::new);
        for key in &step.faces {
            let (body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All revolved profiles and faces must lie on the same plane.".into());
            }
            let region = body.face_region(index, plane)?;
            let mut sides = body.face_sides(index, plane, &region);
            for side in &mut sides {
                side.id = format!("face:{}:{}:{}", key.feature, key.role, side.id);
            }
            source_sides.push(sides);
            profiles.push(region);
        }
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to revolve.".into());
        }
        let profiles: Vec<Region2> = profiles.into_iter().map(normalize_region).collect();
        let radial = cross(axis, normal);
        if profiles
            .iter()
            .any(|profile| crosses_axis(&profile.outer, plane, origin, radial))
        {
            return Err(
                "The axis cannot cross a profile. Move the axis or choose another profile.".into(),
            );
        }
        let start = step.start_angle.to_radians();
        let sweep = step.sweep_angle.to_radians();
        let full_turn = step.sweep_angle == 360.0;
        let start_plane = rotate_plane(plane, origin, axis, start);
        let build_tool = |sweep_plane: Plane| {
            let revolve_loop = |ring: &Loop2| {
                let curves = ring
                    .segs
                    .iter()
                    .map(|segment| SweepCurve::from_seg2(segment, &sweep_plane))
                    .collect::<Option<Vec<_>>>()
                    .ok_or("Unsupported curve segment in revolved profile.")?;
                sweep_revolve(&curves, origin.into(), axis.into(), sweep, true)
                    .map_err(at("Revolve profile"))
            };
            let mut solids = Vec::with_capacity(profiles.len());
            for profile in &profiles {
                let mut solid = revolve_loop(&profile.outer)?;
                for hole in &profile.holes {
                    let void = revolve_loop(hole)?;
                    solid = boolean(solid, void, BooleanOp::Subtract)
                        .map_err(at("Revolve profile hole"))?
                        .ok_or("The profile hole removes the entire revolution.")?;
                }
                solids.push(solid);
            }
            union_all(solids).map_err(at("Combine revolved profiles"))
        };
        let mut tool = build_tool(start_plane)?;
        if step.sweep_angle == 180.0 {
            tool = merge_half_revolution_caps(tool, start_plane)?;
        }
        let mut candidates = Vec::new();
        if !full_turn {
            candidates.push(("start".into(), start_plane));
            let end = rotate_plane(plane, origin, axis, start + sweep);
            if !coplanar_planes(start_plane, end) {
                candidates.push(("end".into(), end));
            }
        }
        let cap_x = cross(axis, cross(start_plane.x, start_plane.y));
        let cap_y = cross(axis, cap_x);
        let mut revolved_sides = Vec::new();
        let mut radial_faces = Vec::new();
        for (index, profile) in profiles.iter().enumerate() {
            for side in profile_line_sides(profile) {
                let p0 = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
                let p1 = plane.origin + plane.x * side.b.x + plane.y * side.b.y;
                let direction = p1 - p0;
                let Some(tangent) = unit(direction) else {
                    continue;
                };
                let mut named = source_sides[index]
                    .iter()
                    .filter(|entry| same_line_segment(entry, &side));
                let role = match (named.next(), named.next()) {
                    (Some(src), None) => Some(src.id.clone()),
                    (None, _) if source_sides[index].is_empty() => {
                        Some(format!("{index}:{}", side.id))
                    }
                    _ => None,
                };
                let h0 = dot(axis, p0 - origin);
                let h1 = dot(axis, p1 - origin);
                if dot(axis, tangent).abs() <= 1e-5 {
                    let frame = Plane {
                        origin: origin + axis * (0.5 * (h0 + h1)),
                        x: cap_x,
                        y: cap_y,
                    };
                    if let Some(role) = role {
                        radial_faces.push((format!("revolve-cap:{role}"), frame));
                    }
                    if !candidates
                        .iter()
                        .any(|(_, prior)| coplanar_planes(*prior, frame))
                    {
                        candidates.push((format!("radial:{index}:{}", side.id), frame));
                    }
                    continue;
                }
                let r0 = magnitude(cross(axis, p0 - origin));
                let r1 = magnitude(cross(axis, p1 - origin));
                if r0.max(r1) > 1e-7 {
                    if let Some(role) = role {
                        revolved_sides.push(RevolvedSide {
                            role: format!("revolve:{role}"),
                            radii: [r0, r1],
                            span: [h0, h1],
                            tapered: None,
                        });
                    }
                }
            }
        }
        let finish =
            |tool| self.finish_feature(step.id, step.operation, step.target, tool, &candidates);
        let mut body = finish(tool).or_else(|error| {
            if !full_turn || matches!(step.operation, Operation::New) {
                return Err(error);
            }
            // A quarter turn relocates the seam of a periodic face while preserving the swept volume.
            let alternate = rotate_plane(plane, origin, axis, start + std::f64::consts::FRAC_PI_2);
            build_tool(alternate).and_then(finish).or(Err(error))
        })?;
        body.name_revolution_faces(step.id, origin, axis, &revolved_sides, &radial_faces)?;
        Ok(body)
    }

    /// A point of the axis and its direction. The axis must lie in `plane`.
    pub(super) fn revolution_axis(
        &self,
        axis: RevolutionAxis,
        plane: Plane,
    ) -> Result<(Vec3, Vec3), String> {
        let (origin, axis) = self.axis_line(axis, plane)?;
        let normal = cross(plane.x, plane.y);
        if dot(normal, axis).abs() > 1e-8 || dot(normal, origin - plane.origin).abs() > 1e-6 {
            return Err("The axis must lie in the plane of the profiles.".into());
        }
        Ok((origin, axis))
    }

    /// A point of an axis and its direction. One that is where a face meets a plane is taken
    /// in `plane`.
    pub(super) fn axis_line(
        &self,
        axis: RevolutionAxis,
        plane: Plane,
    ) -> Result<(Vec3, Vec3), String> {
        let (origin, direction) = match axis {
            RevolutionAxis::Line { a, b } => (a, b - a),
            RevolutionAxis::Edge { body, edge } => {
                let body = self.body(body)?;
                let (record, _) = body.solid.body.to_record().map_err(at("Read axis edge"))?;
                let index = body
                    .edge_index(&record, &edge)
                    .ok_or("The axis edge is unavailable.")?;
                let [a, b] = straight_edge_points(&record, &record.edges[index])
                    .ok_or("Choose a straight edge for the axis.")?;
                (a, b - a)
            }
            RevolutionAxis::Face {
                face,
                intersection,
                boundary,
            } => {
                let mut matches = self
                    .bodies
                    .iter()
                    .filter_map(|body| body.face_axes[body.face_index(&face)?].as_ref());
                let axis = match (matches.next(), matches.next()) {
                    (Some(axis), None) => axis,
                    _ => return Err("The axis face is missing or ambiguous.".into()),
                };
                if intersection && axis.planar {
                    let normal = cross(plane.x, plane.y);
                    let direction = cross(normal, axis.direction);
                    let across = cross(direction, normal);
                    let scale = dot(across, axis.direction);
                    if scale >= 1e-12 {
                        let offset = dot(axis.origin - plane.origin, axis.direction) / scale;
                        (plane.origin + across * offset, direction)
                    } else {
                        let edge = boundary.as_ref()
                            .and_then(|key| axis.boundary.iter().find(|edge| &edge.key == key))
                            .ok_or("Choose an axis face with a straight edge or a face that intersects the profile plane.")?;
                        let project = |point| point - normal * dot(point - plane.origin, normal);
                        let origin = project(edge.a);
                        (origin, project(edge.b) - origin)
                    }
                } else {
                    (axis.origin, axis.direction)
                }
            }
        };
        let axis = unit(direction).ok_or("Choose a line with distinct endpoints for the axis.")?;
        if !origin.is_finite() {
            return Err("The axis origin must be finite.".into());
        }
        Ok((origin, axis))
    }
}

impl ModelBody {
    fn name_revolution_faces(
        &mut self,
        feature: u32,
        origin: Vec3,
        axis: Vec3,
        sides: &[RevolvedSide],
        radial_faces: &[(String, Plane)],
    ) -> Result<(), String> {
        if sides.is_empty() && radial_faces.is_empty() {
            return Ok(());
        }
        let (record, _) = self
            .solid
            .body
            .to_record()
            .map_err(at("Read revolved edges"))?;
        self.name_revolution_faces_in_record(&record, feature, origin, axis, sides, radial_faces);
        Ok(())
    }

    pub(super) fn name_revolution_faces_in_record(
        &mut self,
        record: &Brep,
        feature: u32,
        origin: Vec3,
        axis: Vec3,
        sides: &[RevolvedSide],
        radial_faces: &[(String, Plane)],
    ) {
        let tolerance = record.tolerance.max(1e-5);
        for (index, face) in record.faces.iter().enumerate() {
            let Some(entry) = self.face_axes[index]
                .as_ref()
                .filter(|entry| entry.key.feature == feature)
            else {
                continue;
            };
            if entry.planar {
                if entry.key.role.starts_with("radial:") {
                    if let Some((role, _)) = matching_plane(record, &face.surface, radial_faces) {
                        self.edge_faces[index] = Some(FaceKey {
                            feature,
                            role: role.clone(),
                            place: Default::default(),
                        });
                    }
                }
                continue;
            }
            let circles: Vec<_> = face
                .loops
                .iter()
                .filter_map(|ring| match ring {
                    Loop::Edges { edges } => Some(edges.as_slice()),
                    _ => None,
                })
                .flatten()
                .filter_map(|link| match &record.edges[link.edge as usize].curve {
                    Curve::Circle { frame, radius } => {
                        let center = Vec3::from(frame.origin) - origin;
                        let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                        (magnitude(cross(axis, center)) <= tolerance
                            && magnitude(cross(axis, normal)) < 1e-5)
                            .then_some((*radius, dot(axis, center)))
                    }
                    _ => None,
                })
                .collect();
            if circles.is_empty() {
                continue;
            }
            // A single trim circle at the drill shoulder can match both the wall and the tip.
            let face_taper = match &face.surface {
                Surface::Cone { .. } => Some(true),
                Surface::Cylinder { .. } => Some(false),
                _ => None,
            };
            let mut matches = sides.iter().filter(|side| {
                let [h0, h1] = side.span;
                let [r0, r1] = side.radii;
                if side
                    .tapered
                    .zip(face_taper)
                    .is_some_and(|(expected, actual)| expected != actual)
                {
                    return false;
                }
                let (min_h, max_h) = (h0.min(h1), h0.max(h1));
                let dh = h1 - h0;
                circles.iter().all(|(r, h)| {
                    if *h < min_h - tolerance || *h > max_h + tolerance {
                        return false;
                    }
                    let expected_r = if dh.abs() > 1e-9 {
                        let t = ((*h - h0) / dh).clamp(0.0, 1.0);
                        r0 + (r1 - r0) * t
                    } else {
                        0.5 * (r0 + r1)
                    };
                    (*r - expected_r).abs() <= tolerance
                })
            });
            if let (Some(side), None) = (matches.next(), matches.next()) {
                self.edge_faces[index] = Some(FaceKey {
                    feature,
                    role: side.role.clone(),
                    place: Default::default(),
                });
            }
        }
    }
}

fn merge_half_revolution_caps(body: Body, plane: Plane) -> Result<Body, String> {
    let (record, order) = body.to_record().map_err(at("Read revolution caps"))?;
    let cap_faces: Vec<_> = record
        .faces
        .iter()
        .map(|face| lies_on_plane(&record, &face.surface, &plane))
        .collect();
    // At 180°, the caps can share an edge when the profile has a boundary on the axis.
    let keep: Vec<_> = record
        .edges
        .iter()
        .enumerate()
        .filter_map(|(index, edge)| match edge.uses.as_slice() {
            [a, b]
                if a.face != b.face && cap_faces[a.face as usize] && cap_faces[b.face as usize] =>
            {
                None
            }
            _ => Some(index),
        })
        .collect();
    if keep.len() == record.edges.len() {
        return Ok(body);
    }
    merge_faces(body, &order, &keep).map_err(at("Merge revolution caps"))
}

pub(super) fn crosses_axis(ring: &Loop2, plane: Plane, origin: Vec3, radial: Vec3) -> bool {
    const TOLERANCE: f64 = 1e-7;
    let distance = |p: Vec2| {
        dot(
            radial,
            plane.origin - origin + plane.x * p.x + plane.y * p.y,
        )
    };
    let reaches_side = |sign: f64| {
        let height = |p| sign * distance(p) - TOLERANCE;
        ring.segs.iter().any(|seg| match *seg {
            Seg2::Line { a, b } => height(a).max(height(b)) > 0.0,
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let angle = (sign * dot(radial, plane.y)).atan2(sign * dot(radial, plane.x));
                let from_start =
                    ((angle - start) * sweep.signum()).rem_euclid(std::f64::consts::TAU);
                let at = |angle: f64| height(center + Vec2::new(angle.cos(), angle.sin()) * radius);
                at(start).max(at(start + sweep)) > 0.0
                    || (from_start <= sweep.abs() && at(angle) > 0.0)
            }
            Seg2::Cubic { p0, p1, p2, p3 } => {
                bezier_has_positive_value(&[p0, p1, p2, p3].map(height), 0)
            }
            Seg2::Conic { a, apex, b, w } => {
                // With positive weights, test the sign of the homogeneous numerator.
                bezier_has_positive_value(&[height(a), height(apex) * w, height(b)], 0)
            }
            Seg2::Bezier { n, p } if usize::from(n) < p.len() => {
                bezier_has_positive_value(&p.map(height)[..=usize::from(n)], 0)
            }
            _ => false,
        })
    };
    reaches_side(1.0) && reaches_side(-1.0)
}

fn bezier_has_positive_value(points: &[f64], depth: u8) -> bool {
    let last = points.len() - 1;
    if points[0] > 0.0 || points[last] > 0.0 {
        return true;
    }
    if points.iter().all(|point| *point <= 0.0) {
        return false;
    }
    if depth == 24 {
        return true;
    }
    // Subdivide at the midpoint until the control polygon certifies the side.
    let mut work = [0.0; solidcore_record::profile::MAX_BEZIER_CTRL];
    let mut left = work;
    let mut right = work;
    work[..=last].copy_from_slice(points);
    left[0] = work[0];
    right[last] = work[last];
    for i in 1..=last {
        for j in 0..=(last - i) {
            work[j] = (work[j] + work[j + 1]) / 2.0;
        }
        left[i] = work[0];
        right[last - i] = work[last - i];
    }
    bezier_has_positive_value(&left[..=last], depth + 1)
        || bezier_has_positive_value(&right[..=last], depth + 1)
}
