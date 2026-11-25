use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use solidcore_ops::boolean::{boolean, union_all, union_copies};
use solidcore_ops::history::{FaceOrigin, History, Made, recorded_into};
use solidcore_ops::offset::draft;
use solidcore_ops::prism::{PlanarPiece, extrude_planar_regions, planar_edges, region_area};
use solidcore_ops::spline_projection::split_spline;
use solidcore_ops::sweep::{
    Curve as SweepCurve, DraftCorner, extrude as sweep_extrude, revolve as sweep_revolve,
};
use solidcore_ops::{Body, BooleanOp, Error};
use solidcore_record::brep::{Brep, Curve, Face, Loop, Surface};
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::{Solid, at, write_step};

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FaceKey {
    pub feature: u32,
    pub role: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    New,
    Join,
    Cut,
    Intersect,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum DatumAxis {
    Xy,
    Xz,
    Yz,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct DatumPlane {
    pub axis: DatumAxis,
    pub offset: f64,
}

impl DatumPlane {
    fn frame(self) -> Result<Plane, String> {
        if !self.offset.is_finite() {
            return Err("Sketch plane offset must be finite.".into());
        }
        let mut plane = match self.axis {
            DatumAxis::Xy => Plane::XY,
            DatumAxis::Xz => Plane::XZ,
            DatumAxis::Yz => Plane::YZ,
        };
        plane.origin = cross(plane.x, plane.y) * self.offset;
        Ok(plane)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtrusionStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<DatumPlane>,
    #[serde(default)]
    pub profile: Option<Region2>,
    #[serde(default)]
    pub profiles: Vec<Region2>,
    #[serde(default)]
    pub faces: Vec<FaceKey>,
    pub depth: f64,
    #[serde(default)]
    pub taper_angle: f64,
    pub operation: Operation,
    pub target: Option<u32>,
    pub reverse: bool,
    #[serde(default)]
    pub sides: Vec<Side>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevolutionStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<DatumPlane>,
    pub profiles: Vec<Region2>,
    pub faces: Vec<FaceKey>,
    pub axis: RevolutionAxis,
    pub start_angle: f64,
    pub sweep_angle: f64,
    pub operation: Operation,
    pub target: Option<u32>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum RevolutionAxis {
    Line {
        a: Vec3,
        b: Vec3,
    },
    Face {
        face: FaceKey,
        #[serde(default)]
        intersection: bool,
        #[serde(default)]
        boundary: Option<String>,
    },
}

#[derive(Clone, Serialize)]
pub struct FaceAxis {
    pub key: FaceKey,
    origin: Vec3,
    direction: Vec3,
    planar: bool,
    boundary: Vec<AxisBoundary>,
}

#[derive(Clone, Serialize)]
struct AxisBoundary {
    key: String,
    a: Vec3,
    b: Vec3,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Step {
    Extrusion(ExtrusionStep),
    Revolution(RevolutionStep),
    Union { id: u32, target: u32, source: u32 },
}

impl Step {
    fn id(&self) -> u32 {
        match self {
            Self::Extrusion(step) => step.id,
            Self::Revolution(step) => step.id,
            Self::Union { id, .. } => *id,
        }
    }
}

#[derive(Deserialize)]
pub struct Side {
    id: String,
    a: Vec2,
    b: Vec2,
}

#[derive(Clone, Serialize)]
pub struct NamedFace {
    key: FaceKey,
    #[serde(skip)]
    frame: Plane,
}

#[derive(Default)]
pub struct Part {
    pub bodies: Vec<ModelBody>,
    used_ids: HashSet<u32>,
}

pub struct ModelBody {
    pub id: u32,
    pub solid: Solid,
    /// Entries are in the same face order as the display mesh.
    pub faces: Vec<Option<NamedFace>>,
    pub face_axes: Vec<Option<FaceAxis>>,
}

#[derive(Serialize)]
pub(crate) struct FaceProjection {
    pub frame: Plane,
    pub edges: Vec<ProjectedEdge>,
    pub region: Option<Region2>,
}

#[derive(Serialize)]
pub struct ProjectedEdge {
    key: String,
    segments: Vec<Seg2>,
    approximate: bool,
    vertices: [[f64; 2]; 2],
    points: Vec<[f64; 2]>,
    line: Option<ProjectedLine>,
}

#[derive(Serialize)]
pub struct ProjectedLine {
    neighbour: FaceKey,
    a: [f64; 2],
    b: [f64; 2],
}

impl Part {
    pub fn build(steps: Vec<Step>) -> Result<Self, String> {
        let (part, failure) = Self::replay(steps);
        if let Some(failure) = failure {
            return Err(failure);
        }
        part.ok_or_else(|| "Add an Extrude or Revolve first".into())
    }

    pub(crate) fn replay(steps: Vec<Step>) -> (Option<Self>, Option<String>) {
        let mut part = Self::default();
        let failure = steps
            .into_iter()
            .find_map(|step| part.apply_step(step).err());
        ((!part.bodies.is_empty()).then_some(part), failure)
    }

    pub(crate) fn apply_step(&mut self, step: Step) -> Result<(), String> {
        let id = step.id();
        if self.used_ids.contains(&id) {
            return Err(format!("Duplicate operation {id}"));
        }
        self.apply(step)
            .map_err(|message| format!("Operation {id}: {message}"))?;
        self.used_ids.insert(id);
        Ok(())
    }

    pub(crate) fn body(&self, id: u32) -> Result<&ModelBody, String> {
        self.bodies
            .iter()
            .find(|body| body.id == id)
            .ok_or_else(|| format!("Body #{id} is unavailable. Choose an existing body."))
    }

    fn support(&self, key: &FaceKey) -> Result<(&ModelBody, usize, NamedFace), String> {
        // A face key identifies the feature that made it, independently of the body that owns it.
        let mut matches = self.bodies.iter().flat_map(|body| {
            body.faces
                .iter()
                .zip(&body.face_axes)
                .enumerate()
                .filter_map(move |(index, (face, axis))| {
                    let named = face.as_ref().filter(|face| &face.key == key).cloned();
                    let face = named.or_else(|| {
                        // Expose additional planar profile faces without renaming old projected edges.
                        let axis = axis
                            .as_ref()
                            .filter(|axis| axis.planar && &axis.key == key)?;
                        let normal = axis.direction;
                        let reference = if dot(normal, Vec3::X).abs() < 0.9 {
                            Vec3::X
                        } else {
                            Vec3::Y
                        };
                        let x = unit(reference - normal * dot(reference, normal))?;
                        let frame = Plane {
                            origin: axis.origin,
                            x,
                            y: cross(normal, x),
                        };
                        Some(NamedFace {
                            key: key.clone(),
                            frame,
                        })
                    })?;
                    Some((body, index, face))
                })
        });
        match (matches.next(), matches.next()) {
            (Some(support), None) => Ok(support),
            _ => Err("The supporting face is missing or ambiguous.".into()),
        }
    }

    pub fn projection(&self, support: &FaceKey) -> Result<Vec<ProjectedEdge>, String> {
        Ok(self.face_projection(support)?.edges)
    }

    pub(crate) fn face_projection(&self, support: &FaceKey) -> Result<FaceProjection, String> {
        let (body, index, support) = self.support(support)?;
        Ok(FaceProjection {
            frame: support.frame,
            edges: body.projection(index, &support)?,
            region: body.face_region(index, support.frame).ok(),
        })
    }

    pub fn step(&self) -> Result<String, String> {
        let names = self
            .bodies
            .iter()
            .map(|body| format!("Body {}", body.id))
            .collect::<Vec<_>>();
        let bodies = names
            .iter()
            .zip(&self.bodies)
            .map(|(name, body)| (name.as_str(), &body.solid.body))
            .collect::<Vec<_>>();
        write_step(&bodies, "MirCAD part")
    }

    fn apply(&mut self, step: Step) -> Result<(), String> {
        let body = match step {
            Step::Extrusion(step) => self.extrude(step)?,
            Step::Revolution(step) => self.revolve(step)?,
            Step::Union { id, target, source } => {
                if target == source {
                    return Err("Choose two different bodies for Union.".into());
                }
                let joined = self.body(target)?.union(id, self.body(source)?)?;
                let target = self
                    .bodies
                    .iter_mut()
                    .find(|body| body.id == target)
                    .unwrap();
                *target = joined;
                self.bodies.retain(|body| body.id != source);
                return Ok(());
            }
        };
        if let Some(target) = self.bodies.iter_mut().find(|present| present.id == body.id) {
            *target = body;
        } else {
            self.bodies.push(body);
        }
        Ok(())
    }

    fn extrude(&self, step: ExtrusionStep) -> Result<ModelBody, String> {
        if !step.depth.is_finite() || step.depth <= 0.0 {
            return Err("Depth must be positive".into());
        }
        if !step.taper_angle.is_finite() || step.taper_angle.abs() >= 89.9 {
            return Err("Taper angle must be between -89° and +89°.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a datum plane.".into());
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
        for key in &face_keys {
            let (source_body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All extruded profiles and faces must lie on the same plane.".into());
            }
            let region = source_body.face_region(index, plane)?;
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
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to extrude.".into());
        }
        let negative = matches!(step.operation, Operation::Cut) ^ step.reverse;
        let end = if negative { -step.depth } else { step.depth };
        let normal = cross(plane.x, plane.y);
        let pull = if negative { -normal } else { normal };
        let tool = build_extrusion_tool(plane, &profiles, end, step.depth, pull, step.taper_angle)?;
        let candidates = if step.taper_angle.abs() < 1e-6 {
            face_candidates(plane, end, &sides)
        } else {
            drafted_face_candidates(&tool, plane, end, &sides)?
        };
        self.finish_feature(step.id, step.operation, step.target, tool, &candidates)
    }

    fn profile_plane(
        &self,
        support: Option<&FaceKey>,
        datum: Option<DatumPlane>,
        faces: &[FaceKey],
    ) -> Result<Plane, String> {
        if let Some(key) = support {
            Ok(self.support(key)?.2.frame)
        } else if let Some(datum) = datum {
            datum.frame()
        } else if let Some(face) = faces.first() {
            Ok(self.support(face)?.2.frame)
        } else {
            Ok(Plane::XY)
        }
    }

    fn revolve(&self, step: RevolutionStep) -> Result<ModelBody, String> {
        if !step.start_angle.is_finite()
            || !step.sweep_angle.is_finite()
            || !(1e-6..=360.0).contains(&step.sweep_angle)
        {
            return Err("The revolution must sweep more than 0° and at most 360°.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a datum plane.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &step.faces)?;
        let (origin, direction) = match step.axis {
            RevolutionAxis::Line { a, b } => (a, b - a),
            RevolutionAxis::Face {
                face,
                intersection,
                boundary,
            } => {
                let mut matches = self
                    .bodies
                    .iter()
                    .flat_map(|body| body.face_axes.iter().flatten())
                    .filter(|axis| axis.key == face);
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
        let normal = cross(plane.x, plane.y);
        if dot(normal, axis).abs() > 1e-8 || dot(normal, origin - plane.origin).abs() > 1e-6 {
            return Err("The axis must lie in the plane of the profiles.".into());
        }

        let mut profiles = step.profiles;
        for key in &step.faces {
            let (body, index, named) = self.support(key)?;
            if !coplanar_planes(plane, named.frame) {
                return Err("All revolved profiles and faces must lie on the same plane.".into());
            }
            profiles.push(body.face_region(index, plane)?);
        }
        if profiles.is_empty() {
            return Err("Choose a sketch profile or a planar face to revolve.".into());
        }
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
        let start_plane = rotate_plane(plane, origin, axis, start);
        let revolve_loop = |ring: &Loop2| {
            let curves = ring
                .segs
                .iter()
                .map(|segment| SweepCurve::from_seg2(segment, &start_plane))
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
        let tool = union_all(solids).map_err(at("Combine revolved profiles"))?;
        let mut candidates = Vec::new();
        if step.sweep_angle < 360.0 {
            candidates.push(("start".into(), start_plane));
            let end = rotate_plane(plane, origin, axis, start + sweep);
            if !coplanar_planes(start_plane, end) {
                candidates.push(("end".into(), end));
            }
        }
        let cap_x = cross(axis, cross(start_plane.x, start_plane.y));
        let cap_y = cross(axis, cap_x);
        for (index, profile) in profiles.iter().enumerate() {
            for side in profile_line_sides(profile) {
                let direction = plane.x * (side.b.x - side.a.x) + plane.y * (side.b.y - side.a.y);
                if dot(axis, direction).abs() > 1e-7 {
                    continue;
                }
                let point = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
                let frame = Plane {
                    origin: origin + axis * dot(axis, point - origin),
                    x: cap_x,
                    y: cap_y,
                };
                if !candidates
                    .iter()
                    .any(|(_, prior)| coplanar_planes(*prior, frame))
                {
                    candidates.push((format!("radial:{index}:{}", side.id), frame));
                }
            }
        }
        self.finish_feature(step.id, step.operation, step.target, tool, &candidates)
    }

    fn finish_feature(
        &self,
        feature: u32,
        operation: Operation,
        target: Option<u32>,
        tool: Body,
        candidates: &[(String, Plane)],
    ) -> Result<ModelBody, String> {
        let op = match operation {
            Operation::New => return finish_body(feature, tool, None, feature, candidates),
            Operation::Cut => BooleanOp::Subtract,
            Operation::Join => BooleanOp::Union,
            Operation::Intersect => BooleanOp::Intersect,
        };
        let target = self.body(target.ok_or("Choose a target body.")?)?;
        let base = &target.solid.body;
        let (_, order) = base.to_record().map_err(at("Read Boolean input"))?;
        let (body, history) = recorded_into(base, &order, Made::Plain, || {
            boolean(base.copy()?, tool, op)?.ok_or(Error::Empty)
        })
        .map_err(at("Combine with target"))?;
        finish_body(
            target.id,
            body,
            Some((target, &history)),
            feature,
            candidates,
        )
    }
}

impl ModelBody {
    fn face_region(&self, index: usize, frame: Plane) -> Result<Region2, String> {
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
        for (edge_id, pieces) in indices.into_iter().zip(exact.pieces) {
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
        Ok(Region2 { outer, holes })
    }

    fn face_sides(&self, index: usize, frame: Plane, profile: &Region2) -> Vec<Side> {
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
            let already = sides.iter().any(|existing| same_line_segment(existing, &candidate));
            if !already {
                sides.push(candidate);
            }
        }
        sides
    }

    fn projection(&self, index: usize, support: &NamedFace) -> Result<Vec<ProjectedEdge>, String> {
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
        let mut result = Vec::new();
        for (edge_id, pieces) in indices.into_iter().zip(exact.pieces) {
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
            });
        }
        let mut counts = HashMap::new();
        for line in result.iter().filter_map(|edge| edge.line.as_ref()) {
            *counts.entry(line.neighbour.clone()).or_insert(0) += 1;
        }
        let mut occurrences = HashMap::new();
        for edge in &mut result {
            if edge
                .line
                .as_ref()
                .is_some_and(|line| counts[&line.neighbour] > 1)
            {
                edge.line = None;
            }
            let base = edge.line.as_ref().map_or_else(
                || geometry_key(&edge.segments),
                |line| format!("face:{}:{}", line.neighbour.feature, line.neighbour.role),
            );
            let occurrence = occurrences.entry(base.clone()).or_insert(0);
            *occurrence += 1;
            edge.key = if *occurrence == 1 {
                base
            } else {
                format!("{base}:{occurrence}")
            };
        }
        Ok(result)
    }

    fn union(&self, feature: u32, source: &Self) -> Result<Self, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read Union target"))?;
        let (body, history) = recorded_into(base, &order, Made::Plain, || {
            union_copies(base, &source.solid.body)?.ok_or(Error::Empty)
        })
        .map_err(at("Union"))?;

        let (source_record, _) = source
            .solid
            .body
            .to_record()
            .map_err(at("Read Union source"))?;
        let candidates = source
            .faces
            .iter()
            .flatten()
            .filter_map(|named| {
                // The kernel reports history for the target. Match source planes only where the
                // source itself has a single face on that plane.
                let planes = [(named.key.role.clone(), named.frame)];
                let count = source_record
                    .faces
                    .iter()
                    .filter(|face| matching_plane(&source_record, &face.surface, &planes).is_some())
                    .count();
                (count == 1).then_some((named.key.clone(), named.frame))
            })
            .collect::<Vec<_>>();
        let mut built = finish_body(self.id, body, Some((self, &history)), feature, &[])?;
        let (record, order) = built
            .solid
            .body
            .to_record()
            .map_err(at("Read Union result"))?;
        for ((index, output), origin) in built.faces.iter_mut().enumerate().zip(&history.faces) {
            if !origin.origins.is_empty() {
                continue;
            }
            let mut matching = candidates
                .iter()
                .filter(|(_, plane)| lies_on_plane(&record, &record.faces[index].surface, plane));
            if let (Some((key, frame)), None) = (matching.next(), matching.next()) {
                *output = oriented_face(&built.solid.body, &order, index, key.clone(), *frame)?;
                if let Some(named) = output {
                    built.face_axes[index] = Some(FaceAxis::from(&*named));
                }
            }
        }
        clear_ambiguous_faces(&mut built.faces);
        clear_ambiguous_axes(&mut built.face_axes);
        populate_axis_boundaries(&record, &mut built.face_axes);
        Ok(built)
    }
}

fn oriented_face(
    body: &Body,
    order: &solidcore_ops::Order,
    index: usize,
    key: FaceKey,
    frame: Plane,
) -> Result<Option<NamedFace>, String> {
    let normal = body
        .face_plane_normal(order, index)
        .map_err(at("Orient sketch plane"))?;
    Ok(normal.map(|normal| NamedFace {
        key,
        frame: orient(frame, normal.value.into()),
    }))
}

fn finish_body(
    id: u32,
    body: Body,
    previous: Option<(&ModelBody, &History)>,
    feature: u32,
    candidates: &[(String, Plane)],
) -> Result<ModelBody, String> {
    if body.solid_count().map_err(at("Count solids"))? != 1 {
        return Err("Each operation must leave its target as one connected solid.".into());
    }
    let (record, order) = body.to_record().map_err(at("Read operation faces"))?;
    let mut faces = Vec::with_capacity(record.faces.len());
    for (index, face) in record.faces.iter().enumerate() {
        let inherited = previous.and_then(|(previous, history)| {
            history
                .faces
                .get(index)
                .map(|face| (previous, face.origins.as_slice()))
        });
        let named = match inherited {
            Some((previous, [FaceOrigin::Face(index)])) => previous.faces[*index].clone(),
            Some((_, [_, ..])) => None,
            _ => {
                if let Some((role, frame)) = matching_plane(&record, &face.surface, candidates) {
                    oriented_face(&body, &order, index, FaceKey { feature, role }, frame)?
                } else {
                    None
                }
            }
        };
        faces.push(named);
    }
    clear_ambiguous_faces(&mut faces);
    let mut face_axes = Vec::with_capacity(record.faces.len());
    for (index, face) in record.faces.iter().enumerate() {
        let inherited = previous.and_then(|(old, history)| {
            match history.faces.get(index)?.origins.as_slice() {
                [FaceOrigin::Face(i)] => old.face_axes[*i].as_ref(),
                _ => None,
            }
        });
        let axis = if let Some(named) = &faces[index] {
            Some(FaceAxis::from(named))
        } else if let Some(old) = inherited {
            Some(old.clone())
        } else if feature != 0 {
            surface_axis(&record, face).map(|(role, origin, direction)| FaceAxis {
                key: FaceKey {
                    feature,
                    role: format!("axis:{role}:{index}"),
                },
                origin,
                direction,
                planar: role == "plane",
                boundary: Vec::new(),
            })
        } else {
            None
        };
        face_axes.push(axis);
    }
    clear_ambiguous_axes(&mut face_axes);
    populate_axis_boundaries(&record, &mut face_axes);
    Ok(ModelBody {
        id,
        solid: Solid { body },
        faces,
        face_axes,
    })
}

impl From<&NamedFace> for FaceAxis {
    fn from(named: &NamedFace) -> Self {
        Self {
            key: named.key.clone(),
            origin: named.frame.origin,
            direction: cross(named.frame.x, named.frame.y),
            planar: true,
            boundary: Vec::new(),
        }
    }
}

fn clear_ambiguous_axes(face_axes: &mut [Option<FaceAxis>]) {
    let mut counts = HashMap::new();
    for axis in face_axes.iter().flatten() {
        *counts.entry(axis.key.clone()).or_insert(0) += 1;
    }
    for axis in face_axes {
        if axis.as_ref().is_some_and(|axis| counts[&axis.key] != 1) {
            *axis = None;
        }
    }
}

fn populate_axis_boundaries(record: &Brep, axes: &mut [Option<FaceAxis>]) {
    let keys: Vec<_> = axes
        .iter()
        .map(|axis| axis.as_ref().map(|axis| axis.key.clone()))
        .collect();
    let tolerance = record.tolerance.max(1e-7);
    for (index, axis) in axes.iter_mut().enumerate() {
        let Some(axis) = axis.as_mut().filter(|axis| axis.planar) else {
            continue;
        };
        axis.boundary.clear();
        for (loop_index, ring) in record.faces[index].loops.iter().enumerate() {
            let Loop::Edges { edges } = ring else {
                continue;
            };
            for (position, link) in edges.iter().enumerate() {
                let edge = &record.edges[link.edge as usize];
                let [a, b] = edge
                    .vertices
                    .map(|i| Vec3::from(record.vertices[i as usize].point));
                let Some(direction) = unit(b - a) else {
                    continue;
                };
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
                if !straight {
                    continue;
                }
                let neighbour = edge
                    .uses
                    .iter()
                    .filter(|entry| entry.face as usize != index)
                    .find_map(|entry| keys[entry.face as usize].as_ref());
                let key = neighbour.map_or_else(
                    || format!("edge:{loop_index}:{position}"),
                    |key| format!("face:{}:{}", key.feature, key.role),
                );
                axis.boundary.push(AxisBoundary { key, a, b });
            }
        }
        let mut counts = HashMap::new();
        for edge in &mut axis.boundary {
            let count = counts.entry(edge.key.clone()).or_insert(0);
            *count += 1;
            if *count > 1 {
                edge.key = format!("{}:{}", edge.key, count);
            }
        }
    }
}

fn surface_axis(record: &Brep, face: &Face) -> Option<(&'static str, Vec3, Vec3)> {
    if let Some((origin, normal)) = surface_plane(&face.surface) {
        return Some(("plane", origin, normal));
    }
    let (role, frame) = match &face.surface {
        Surface::PlacedRevolution {
            origin,
            axis,
            matrix,
            ..
        } => {
            let map = |v: &[f64; 3]| {
                Vec3::new(
                    matrix[0][0] * v[0] + matrix[1][0] * v[1] + matrix[2][0] * v[2],
                    matrix[0][1] * v[0] + matrix[1][1] * v[1] + matrix[2][1] * v[2],
                    matrix[0][2] * v[0] + matrix[1][2] * v[1] + matrix[2][2] * v[2],
                )
            };
            let translation = Vec3::new(matrix[3][0], matrix[3][1], matrix[3][2]);
            return Some(("revolution", map(origin) + translation, unit(map(axis))?));
        }
        Surface::Cylinder { frame, .. } => ("cylinder", frame),
        Surface::Cone { frame, .. } => ("cone", frame),
        Surface::Torus { frame, .. } => ("torus", frame),
        Surface::Spline { .. } | Surface::RationalSpline { .. } => {
            // Solidcore can publish an analytic sweep as a spline with exact circular trims.
            let mut circles = face
                .loops
                .iter()
                .flat_map(|boundary| match boundary {
                    Loop::Edges { edges } => edges.as_slice(),
                    _ => &[],
                })
                .filter_map(|edge| match &record.edges[edge.edge as usize].curve {
                    Curve::Circle { frame, .. } => Some((
                        Vec3::from(frame.origin),
                        unit(cross(frame.x_axis.into(), frame.y_axis.into()))?,
                    )),
                    _ => None,
                });
            let (origin, direction) = circles.next()?;
            let tolerance = record.tolerance.max(1e-7);
            for (center, normal) in circles {
                if dot(direction, normal).abs() < 1.0 - 1e-9
                    || dot(
                        cross(direction, center - origin),
                        cross(direction, center - origin),
                    ) > tolerance * tolerance
                {
                    return None;
                }
            }
            return Some(("cylinder", origin, direction));
        }
        _ => return None,
    };
    Some((
        role,
        frame.origin.into(),
        unit(cross(frame.x_axis.into(), frame.y_axis.into()))?,
    ))
}

fn crosses_axis(ring: &Loop2, plane: Plane, origin: Vec3, radial: Vec3) -> bool {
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

fn rotate_plane(plane: Plane, origin: Vec3, axis: Vec3, angle: f64) -> Plane {
    let (sin, cos) = angle.sin_cos();
    let rotate = |v| v * cos + cross(axis, v) * sin + axis * (dot(axis, v) * (1.0 - cos));
    Plane {
        origin: origin + rotate(plane.origin - origin),
        x: rotate(plane.x),
        y: rotate(plane.y),
    }
}

fn clear_ambiguous_faces(faces: &mut [Option<NamedFace>]) {
    let mut counts = HashMap::new();
    for face in faces.iter().flatten() {
        *counts.entry(face.key.clone()).or_insert(0) += 1;
    }
    for face in faces {
        if face.as_ref().is_some_and(|named| counts[&named.key] != 1) {
            *face = None;
        }
    }
}

fn editable_segments(piece: PlanarPiece) -> Option<Vec<Seg2>> {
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

fn coplanar_planes(a: Plane, b: Plane) -> bool {
    let Some(na) = unit(cross(a.x, a.y)) else {
        return false;
    };
    let Some(nb) = unit(cross(b.x, b.y)) else {
        return false;
    };
    dot(na, nb).abs() > 1.0 - 1e-6 && dot(na, b.origin - a.origin).abs() <= 1e-4
}

fn build_single_tapered_tool(
    plane: Plane,
    profile: &Region2,
    end: f64,
    depth: f64,
    pull: Vec3,
    draft_rad: f64,
) -> Result<Body, String> {
    let tool = extrude_planar_regions(&plane, std::slice::from_ref(profile), end.min(0.0), end.max(0.0))
        .map_err(at("Extrude sketch"))?;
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
    match draft(&tool, &order, &side_faces, origin, dir, dir, draft_rad) {
        Ok(()) => Ok(tool),
        Err(_) => {
            let mut body = sweep_tapered_loop(&profile.outer, &plane, dir, depth, draft_rad)?;
            for hole in &profile.holes {
                let plug = sweep_tapered_loop(hole, &plane, dir, depth, -draft_rad)?;
                body = boolean(body, plug, BooleanOp::Subtract)
                    .map_err(at("Subtract tapered hole"))?
                    .ok_or_else(|| "Tapered hole removed the entire extrusion.".to_string())?;
            }
            Ok(body)
        }
    }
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
        return extrude_planar_regions(&plane, profiles, end.min(0.0), end.max(0.0))
            .map_err(at("Extrude sketch"));
    }
    let draft_rad = -taper_angle.to_radians();
    if profiles.len() == 1 {
        return build_single_tapered_tool(plane, &profiles[0], end, depth, pull, draft_rad);
    }
    // Try drafting the combined straight extrusion first (handles overlapping/touching profiles),
    // falling back to per-profile tapered solids united together.
    if let Ok(tool) = extrude_planar_regions(&plane, profiles, end.min(0.0), end.max(0.0)) {
        if let Ok((record, order)) = tool.to_record() {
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
            if !side_faces.is_empty() {
                let origin = [plane.origin.x, plane.origin.y, plane.origin.z];
                let dir = [pull.x, pull.y, pull.z];
                if draft(&tool, &order, &side_faces, origin, dir, dir, draft_rad).is_ok() {
                    return Ok(tool);
                }
            }
        }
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
    let (record, _) = tool.to_record().map_err(at("Read tapered extrusion faces"))?;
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
                    candidates.push((
                        format!("side:{}", side.id),
                        Plane {
                            origin: p_a,
                            x,
                            y,
                        },
                    ));
                }
            }
        }
    }
    Ok(candidates)
}

fn surface_plane(surface: &Surface) -> Option<(Vec3, Vec3)> {
    let (origin, u, v) = match *surface {
        Surface::Plane {
            origin,
            u_axis,
            v_axis,
        } => (origin.into(), u_axis.into(), v_axis.into()),
        Surface::PlaneThrough {
            origin,
            u_point,
            v_point,
        } => (
            origin.into(),
            Vec3::from(u_point) - origin.into(),
            Vec3::from(v_point) - origin.into(),
        ),
        _ => return None,
    };
    Some((origin, unit(cross(u, v))?))
}

fn reverse_seg2(seg: Seg2) -> Seg2 {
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
        Seg2::Conic { a, apex, b, w } => Seg2::Conic { a: b, apex, b: a, w },
        Seg2::Bezier { n, mut p } => {
            let count = (n as usize + 1).min(p.len());
            p[..count].reverse();
            Seg2::Bezier { n, p }
        }
    }
}

fn reverse_loop(lp: Loop2) -> Loop2 {
    Loop2 {
        segs: lp.segs.into_iter().rev().map(reverse_seg2).collect(),
    }
}

fn loop_signed_area(lp: &Loop2) -> f64 {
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

fn profile_line_sides(profile: &Region2) -> Vec<Side> {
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

fn same_line_segment(x: &Side, y: &Side) -> bool {
    let near = |p: Vec2, q: Vec2| (p.x - q.x).hypot(p.y - q.y) <= 1e-5;
    (near(x.a, y.a) && near(x.b, y.b)) || (near(x.a, y.b) && near(x.b, y.a))
}

fn face_candidates(plane: Plane, end: f64, sides: &[Side]) -> Vec<(String, Plane)> {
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
    for side in sides {
        let direction = plane.x * (side.b.x - side.a.x) + plane.y * (side.b.y - side.a.y);
        if let Some(x) = unit(direction) {
            let origin = plane.origin + plane.x * side.a.x + plane.y * side.a.y;
            candidates.push((
                format!("side:{}", side.id),
                Plane {
                    origin,
                    x,
                    y: normal,
                },
            ));
        }
    }
    candidates
}

fn matching_plane(
    record: &Brep,
    surface: &Surface,
    candidates: &[(String, Plane)],
) -> Option<(String, Plane)> {
    let mut matching = candidates
        .iter()
        .filter(|(_, plane)| lies_on_plane(record, surface, plane));
    let candidate = matching.next()?;
    if matching.next().is_some() {
        None
    } else {
        Some(candidate.clone())
    }
}

fn lies_on_plane(record: &Brep, surface: &Surface, candidate: &Plane) -> bool {
    let (origin, u, v) = match *surface {
        Surface::Plane {
            origin,
            u_axis,
            v_axis,
        } => (origin.into(), u_axis.into(), v_axis.into()),
        Surface::PlaneThrough {
            origin,
            u_point,
            v_point,
        } => (
            origin.into(),
            Vec3::from(u_point) - origin.into(),
            Vec3::from(v_point) - origin.into(),
        ),
        _ => return false,
    };
    let Some(normal) = unit(cross(u, v)) else {
        return false;
    };
    let tol = record.tolerance.max(1e-7);
    let candidate_normal = cross(candidate.x, candidate.y);
    dot(normal, candidate_normal).abs() > 1.0 - 1e-9
        && dot(normal, candidate.origin - origin).abs() <= tol
}

fn orient(mut frame: Plane, outward: Vec3) -> Plane {
    if dot(cross(frame.x, frame.y), outward) < 0.0 {
        frame.y = -frame.y;
    }
    frame
}

fn dot(a: Vec3, b: Vec3) -> f64 {
    a.x * b.x + a.y * b.y + a.z * b.z
}
fn cross(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
    )
}
fn unit(a: Vec3) -> Option<Vec3> {
    let length = a.x.hypot(a.y).hypot(a.z);
    (length.is_finite() && length > 0.0).then(|| a / length)
}

#[cfg(test)]
mod tests {
    use super::*;
    use solidcore_ops::PointClass;
    use solidcore_record::Loop2;

    fn rectangle(x: f64, y: f64, w: f64, h: f64) -> Region2 {
        Region2 {
            outer: Loop2::polygon(
                &[[x, y], [x + w, y], [x + w, y + h], [x, y + h]].map(Vec2::from),
            ),
            holes: vec![],
        }
    }

    fn revolution(profile: Region2, start_angle: f64, sweep_angle: f64) -> RevolutionStep {
        RevolutionStep {
            id: 2,
            support: None,
            plane: None,
            profiles: vec![profile],
            faces: vec![],
            axis: RevolutionAxis::Line {
                a: Vec3::ZERO,
                b: Vec3::Y,
            },
            start_angle,
            sweep_angle,
            operation: Operation::New,
            target: None,
        }
    }

    #[test]
    fn revolves_partial_and_full_profiles_with_a_boundary_on_the_axis() {
        for (start, sweep) in [(0.0, 90.0), (-30.0, 105.0), (-45.0, 90.0), (0.0, 360.0)] {
            let part = Part::build(vec![Step::Revolution(revolution(
                rectangle(0.0, 0.0, 4.0, 8.0),
                start,
                sweep,
            ))])
            .unwrap();
            let body = part.body(2).unwrap();
            let expected = std::f64::consts::PI * 4.0_f64.powi(2) * 8.0 * sweep / 360.0;
            assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
            assert!(!body.solid.mesh().unwrap().triangles.is_empty());
            if sweep < 360.0 {
                for role in ["start", "end"] {
                    let key = FaceKey {
                        feature: 2,
                        role: role.into(),
                    };
                    assert!(part.face_projection(&key).unwrap().region.is_some());
                }
            }
        }
    }

    #[test]
    fn revolves_using_a_cylindrical_face_and_supports_boolean_operations() {
        let mut part = Part::build(vec![Step::Revolution(revolution(
            rectangle(0.0, 0.0, 6.0, 6.0),
            0.0,
            360.0,
        ))])
        .unwrap();
        let axis = part
            .body(2)
            .unwrap()
            .face_axes
            .iter()
            .flatten()
            .find(|axis| axis.key.role.starts_with("axis:cylinder:"))
            .unwrap()
            .key
            .clone();
        let start_volume = part.body(2).unwrap().solid.volume().unwrap();
        for (id, operation, profile, expected) in [
            (
                3,
                Operation::Intersect,
                rectangle(0.0, 0.0, 4.0, 6.0),
                4.0_f64.powi(2) * 6.0,
            ),
            (
                4,
                Operation::Cut,
                rectangle(0.0, 0.0, 2.0, 6.0),
                (4.0_f64.powi(2) - 2.0_f64.powi(2)) * 6.0,
            ),
            (
                5,
                Operation::Join,
                rectangle(1.0, 0.0, 4.0, 6.0),
                (5.0_f64.powi(2) - 1.0) * 6.0,
            ),
        ] {
            let mut step = revolution(profile, 0.0, 360.0);
            step.id = id;
            step.axis = if id == 3 {
                RevolutionAxis::Face {
                    face: axis.clone(),
                    intersection: false,
                    boundary: None,
                }
            } else {
                step.axis
            };
            step.operation = operation;
            step.target = Some(2);
            part.apply_step(Step::Revolution(step)).unwrap();
            let volume = part.body(2).unwrap().solid.volume().unwrap();
            assert!(
                (volume - expected * std::f64::consts::PI).abs() < 1e-3,
                "operation {id}"
            );
        }
        assert!((start_volume - 216.0 * std::f64::consts::PI).abs() < 1e-3);
        assert!(part.step().unwrap().contains("ISO-10303-21"));
    }

    #[test]
    fn revolves_a_planar_body_face_and_exposes_the_flat_result_faces() {
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
        step.profiles.clear();
        step.faces.push(top);
        step.axis = RevolutionAxis::Line {
            a: Vec3::new(0.0, 0.0, 3.0),
            b: Vec3::new(0.0, 1.0, 3.0),
        };
        let part = Part::build(vec![
            new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0),
            Step::Revolution(step),
        ])
        .unwrap();
        let body = part.body(2).unwrap();
        assert!((body.solid.volume().unwrap() - 72.0 * std::f64::consts::PI).abs() < 1e-3);
        let caps = body
            .faces
            .iter()
            .flatten()
            .filter(|face| face.key.role.starts_with("radial:"));
        assert_eq!(caps.count(), 2);
    }

    #[test]
    fn revolves_a_body_face_about_the_intersection_with_another_face() {
        let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let side = part
            .body(1)
            .unwrap()
            .face_axes
            .iter()
            .flatten()
            .find(|face| {
                face.planar && face.direction.x.abs() > 0.99 && (face.origin.x - 2.0).abs() < 1e-7
            })
            .unwrap()
            .key
            .clone();
        assert!(side.role.starts_with("axis:plane:"));
        for (id, profile, axis, radius) in [
            (2, top.clone(), side.clone(), 2.0_f64),
            (3, side, top, 3.0_f64),
        ] {
            let mut step = revolution(rectangle(0.0, 0.0, 1.0, 1.0), 0.0, 360.0);
            step.id = id;
            step.profiles.clear();
            step.faces.push(profile);
            step.axis = RevolutionAxis::Face {
                face: axis,
                intersection: true,
                boundary: None,
            };
            part.apply_step(Step::Revolution(step)).unwrap();
            let expected = std::f64::consts::PI * radius.powi(2) * 6.0;
            assert!((part.body(id).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
        }
    }

    #[test]
    fn revolves_with_a_face_axis_parallel_to_the_profile_plane() {
        let mut part = Part::build(vec![new_solid(1, rectangle(2.0, 0.0, 2.0, 6.0), 3.0)]).unwrap();
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let axis = part
            .body(1)
            .unwrap()
            .face_axes
            .iter()
            .flatten()
            .find(|axis| axis.key == top)
            .unwrap();
        let edge = axis
            .boundary
            .iter()
            .find(|edge| (edge.a.x - 2.0).abs() < 1e-7 && (edge.b.x - 2.0).abs() < 1e-7)
            .expect("the cap supplies a straight boundary");
        let mut step = revolution(rectangle(2.0, 0.0, 2.0, 6.0), 0.0, 360.0);
        step.axis = RevolutionAxis::Face {
            face: top,
            intersection: true,
            boundary: Some(edge.key.clone()),
        };
        part.apply_step(Step::Revolution(step)).unwrap();
        let expected = std::f64::consts::PI * 4.0 * 6.0;
        assert!((part.body(2).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
    }

    #[test]
    fn rejects_a_full_revolution_of_a_profile_crossed_by_the_axis() {
        for profile in [
            rectangle(-2.0, 0.0, 6.0, 8.0),
            Region2 {
                outer: Loop2::circle(Vec2::new(1.0, 4.0), 2.0),
                holes: vec![],
            },
        ] {
            let failure = Part::build(vec![Step::Revolution(revolution(profile, 0.0, 360.0))])
                .err()
                .unwrap();
            assert!(failure.contains("axis cannot cross"));
        }
    }

    #[test]
    fn revolves_profiles_with_holes_and_rejects_an_out_of_plane_axis() {
        let mut profile = rectangle(2.0, 0.0, 6.0, 8.0);
        profile.holes.push(rectangle(3.0, 2.0, 2.0, 4.0).outer);
        let mut step = revolution(profile.clone(), 0.0, 120.0);
        step.axis = RevolutionAxis::Line {
            a: Vec3::ZERO,
            b: Vec3::Z,
        };
        assert!(
            Part::build(vec![Step::Revolution(step)])
                .err()
                .unwrap()
                .contains("plane")
        );
        let part = Part::build(vec![Step::Revolution(revolution(profile, 0.0, 120.0))]).unwrap();
        let expected = ((64.0 - 4.0) * 8.0 - (25.0 - 9.0) * 4.0) * std::f64::consts::PI / 3.0;
        let body = part.body(2).unwrap();
        assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
    }

    #[test]
    fn extrudes_offset_datum_planes_and_keeps_their_caps_as_sketch_supports() {
        let end = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        for (axis, normal, inside) in [
            (DatumAxis::Xy, Vec3::Z, Vec3::new(3.0, 4.0, 0.0)),
            (DatumAxis::Xz, Vec3::Y, Vec3::new(3.0, 0.0, -4.0)),
            (DatumAxis::Yz, Vec3::X, Vec3::new(0.0, 3.0, 4.0)),
        ] {
            for offset in [-7.5, 19.0] {
                let base = Step::Extrusion(ExtrusionStep {
                    id: 1,
                    support: None,
                    plane: Some(DatumPlane { axis, offset }),
                    profile: Some(rectangle(0.0, 0.0, 12.0, 10.0)),
                    depth: 5.0,
                    profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
                    operation: Operation::New,
                    target: None,
                    reverse: false,
                    sides: vec![],
                });
                let join = Step::Extrusion(ExtrusionStep {
                    id: 2,
                    support: Some(end.clone()),
                    plane: None,
                    profile: Some(rectangle(2.0, 3.0, 3.0, 3.0)),
                    depth: 2.0,
                    profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
                    operation: Operation::Join,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                });
                let part = Part::build(vec![base, join]).unwrap();
                let solid = &part.body(1).unwrap().solid;
                assert!((solid.volume().unwrap() - 618.0).abs() < 1e-3);
                let joined = inside + normal * (offset + 6.0);
                assert_eq!(
                    solid
                        .body
                        .classify_point([joined.x, joined.y, joined.z])
                        .unwrap(),
                    PointClass::Inside
                );
                let projection = part.face_projection(&end).unwrap();
                assert_eq!(projection.frame.origin, normal * (offset + 5.0));
                assert!(!projection.edges.is_empty());
            }
        }
    }

    #[test]
    fn joins_and_cuts_on_stable_caps_after_base_depth_changes() {
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        for depth in [12.0, 20.0] {
            let steps = vec![
                ExtrusionStep {
                    id: 1,
                    support: None,
                    plane: None,
                    profile: Some(rectangle(0.0, 0.0, 60.0, 40.0)),
                    depth,
                    profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
                    operation: Operation::New,
                    target: None,
                    reverse: false,
                    sides: vec![Side {
                        id: "Line-1".into(),
                        a: Vec2::ZERO,
                        b: Vec2::new(60.0, 0.0),
                    }],
                },
                ExtrusionStep {
                    id: 2,
                    support: Some(top.clone()),
                    plane: None,
                    profile: Some(rectangle(40.0, 6.0, 12.0, 12.0)),
                    depth: 5.0,
                    profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
                    operation: Operation::Join,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                },
                ExtrusionStep {
                    id: 3,
                    support: Some(top.clone()),
                    plane: None,
                    profile: Some(rectangle(8.0, 8.0, 6.0, 6.0)),
                    depth: 30.0,
                    profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
                    operation: Operation::Cut,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                },
            ];
            let part = Part::build(steps.into_iter().map(Step::Extrusion).collect()).unwrap();
            let expected = (60.0 * 40.0 - 36.0) * depth + 720.0;
            assert!((part.bodies[0].solid.volume().unwrap() - expected).abs() < 1e-3);
            assert_eq!(
                part.bodies[0]
                    .solid
                    .body
                    .classify_point([46.0, 12.0, depth + 2.0])
                    .unwrap(),
                PointClass::Inside
            );
            assert_eq!(
                part.bodies[0]
                    .solid
                    .body
                    .classify_point([10.0, 10.0, depth / 2.0])
                    .unwrap(),
                PointClass::Outside
            );
            assert!(
                part.bodies[0]
                    .faces
                    .iter()
                    .flatten()
                    .any(|face| face.key.role == "side:Line-1")
            );
            assert!(
                part.bodies[0]
                    .faces
                    .iter()
                    .flatten()
                    .any(|face| face.key.feature == 2 && face.key.role == "end")
            );
        }
    }

    #[test]
    fn unavailable_face_keeps_the_completed_prefix() {
        let base = ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rectangle(0.0, 0.0, 60.0, 40.0)),
            depth: 12.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
        };
        let cut = ExtrusionStep {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "side:deleted".into(),
            }),
            plane: None,
            profile: Some(rectangle(8.0, 8.0, 6.0, 6.0)),
            depth: 30.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            operation: Operation::Cut,
            target: Some(1),
            reverse: false,
            sides: vec![],
        };
        let (part, failure) = Part::replay(vec![Step::Extrusion(base), Step::Extrusion(cut)]);
        assert!(failure.unwrap().contains("supporting face"));
        assert!((part.unwrap().bodies[0].solid.volume().unwrap() - 28_800.0).abs() < 1e-3);
    }

    #[test]
    fn projected_edge_follows_the_same_side_when_the_base_widens() {
        let mut measured = Vec::new();
        for width in [60.0, 80.0] {
            let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(rectangle(0.0, 0.0, width, 40.0)),
                depth: 12.0,
                profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
                operation: Operation::New,
                target: None,
                reverse: false,
                sides: vec![Side {
                    id: "right".into(),
                    a: Vec2::new(width, 0.0),
                    b: Vec2::new(width, 40.0),
                }],
            })])
            .unwrap();
            let projection = part
                .face_projection(&FaceKey {
                    feature: 1,
                    role: "end".into(),
                })
                .unwrap();
            assert_eq!(projection.frame.origin, Vec3::new(0.0, 0.0, 12.0));
            let side = part
                .face_projection(&FaceKey {
                    feature: 1,
                    role: "side:right".into(),
                })
                .unwrap();
            assert_eq!(side.frame.origin.x, width);
            assert_eq!(side.frame.x.x, 0.0);
            assert_eq!(side.frame.y.x, 0.0);
            let projection = projection.edges;
            assert_eq!(projection.len(), 4);
            let corners = [[0.0, 0.0], [width, 0.0], [width, 40.0], [0.0, 40.0]];
            for corner in corners {
                assert!(
                    projection
                        .iter()
                        .any(|edge| edge.vertices.contains(&corner))
                );
            }
            let line = projection
                .iter()
                .filter_map(|edge| edge.line.as_ref())
                .next()
                .unwrap();
            assert_eq!(line.neighbour.role, "side:right");
            assert!((line.a[0] - width).abs() < 1e-7 && (line.b[0] - width).abs() < 1e-7);
            measured.push([line.a[1], line.b[1]]);
        }
        assert_eq!(measured[0], measured[1]);
    }

    #[test]
    fn projects_the_solid_boundary_and_the_exact_circular_hole() {
        let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
        profile.holes.push(Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: 0.0,
                sweep: -std::f64::consts::TAU,
            }],
        });
        let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(profile),
            depth: 12.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
        })])
        .unwrap();
        let edges = part
            .projection(&FaceKey {
                feature: 1,
                role: "end".into(),
            })
            .unwrap();
        assert!(
            edges
                .iter()
                .all(|edge| !edge.approximate && !edge.segments.is_empty())
        );
        assert_eq!(
            edges
                .iter()
                .flat_map(|edge| &edge.segments)
                .filter(|seg| matches!(seg, Seg2::Line { .. }))
                .count(),
            4
        );
        assert!(
            edges
                .iter()
                .flat_map(|edge| &edge.segments)
                .any(|seg| matches!(seg, Seg2::Arc { radius, .. } if (*radius - 5.0).abs() < 1e-7))
        );
    }

    fn new_solid(id: u32, profile: Region2, depth: f64) -> Step {
        Step::Extrusion(ExtrusionStep {
            id,
            support: None,
            plane: None,
            profile: Some(profile),
            depth,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
        })
    }

    fn cut(id: u32, support: FaceKey, target: u32, profile: Region2) -> Step {
        Step::Extrusion(ExtrusionStep {
            id,
            support: Some(support),
            plane: None,
            profile: Some(profile),
            depth: 30.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            operation: Operation::Cut,
            target: Some(target),
            reverse: false,
            sides: vec![],
        })
    }

    #[test]
    fn targets_one_body_and_replays_union_and_face_sketches_after_a_resize() {
        for width in [30.0, 32.0] {
            let second_cap = FaceKey {
                feature: 2,
                role: "end".into(),
            };
            let make_bodies = || {
                vec![
                    new_solid(1, rectangle(0.0, 0.0, width, 20.0), 12.0),
                    new_solid(2, rectangle(24.0, 4.0, 20.0, 10.0), 8.0),
                    // The tool passes through both volumes. Only body 1 may change.
                    cut(3, second_cap.clone(), 1, rectangle(25.0, 6.0, 2.0, 2.0)),
                ]
            };
            let part = Part::build(make_bodies()).unwrap();
            assert_eq!(
                part.bodies.iter().map(|body| body.id).collect::<Vec<_>>(),
                [1, 2]
            );
            assert!(
                (part.body(1).unwrap().solid.volume().unwrap() - (width * 240.0 - 32.0)).abs()
                    < 1e-3
            );
            assert!((part.body(2).unwrap().solid.volume().unwrap() - 1600.0).abs() < 1e-3);
            assert_eq!(part.projection(&second_cap).unwrap().len(), 4);
            let contents = part.step().unwrap();
            assert_eq!(contents.matches("MANIFOLD_SOLID_BREP(").count(), 2);
            assert!(
                contents.contains("MANIFOLD_SOLID_BREP('Body 1'")
                    && contents.contains("MANIFOLD_SOLID_BREP('Body 2'")
            );

            let mut steps = make_bodies();
            steps.push(Step::Union {
                id: 4,
                target: 1,
                source: 2,
            });
            steps.push(cut(5, second_cap, 1, rectangle(36.0, 6.0, 2.0, 2.0)));
            let joined = Part::build(steps).unwrap();
            assert_eq!(joined.bodies.len(), 1);
            assert_eq!(joined.bodies[0].id, 1);
            let expected = width * 240.0 + 1600.0 - (width - 24.0) * 80.0 - 32.0;
            assert!((joined.bodies[0].solid.volume().unwrap() - expected).abs() < 1e-3);
        }
    }

    #[test]
    fn a_union_that_cannot_connect_bodies_keeps_both_inputs() {
        let (part, failure) = Part::replay(vec![
            new_solid(1, rectangle(0.0, 0.0, 8.0, 6.0), 4.0),
            new_solid(2, rectangle(20.0, 0.0, 6.0, 5.0), 3.0),
            Step::Union {
                id: 3,
                target: 1,
                source: 2,
            },
        ]);
        assert!(failure.unwrap().contains("Operation 3"));
        let part = part.unwrap();
        assert_eq!(part.bodies.len(), 2);
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 192.0).abs() < 1e-3);
        assert!((part.body(2).unwrap().solid.volume().unwrap() - 90.0).abs() < 1e-3);
    }

    #[test]
    fn appending_an_operation_preserves_the_prefix_on_error() {
        let mut part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 8.0, 6.0), 4.0),
            new_solid(2, rectangle(20.0, 0.0, 6.0, 5.0), 3.0),
        ])
        .unwrap();
        let failure = part
            .apply_step(Step::Union {
                id: 3,
                target: 1,
                source: 2,
            })
            .unwrap_err();
        assert!(failure.starts_with("Operation 3:"));
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 192.0).abs() < 1e-3);
        assert!((part.body(2).unwrap().solid.volume().unwrap() - 90.0).abs() < 1e-3);

        part.apply_step(new_solid(3, rectangle(40.0, 0.0, 4.0, 4.0), 2.0))
            .unwrap();
        assert!((part.body(3).unwrap().solid.volume().unwrap() - 32.0).abs() < 1e-3);
        let duplicate = part
            .apply_step(new_solid(1, rectangle(60.0, 0.0, 2.0, 2.0), 2.0))
            .unwrap_err();
        assert_eq!(duplicate, "Duplicate operation 1");
    }

    #[test]
    fn joins_only_the_requested_body_when_the_tool_intersects_two() {
        let support = FaceKey {
            feature: 2,
            role: "end".into(),
        };
        let part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
            new_solid(2, rectangle(24.0, 4.0, 20.0, 10.0), 8.0),
            Step::Extrusion(ExtrusionStep {
                id: 3,
                support: Some(support),
                plane: None,
                profile: Some(rectangle(26.0, 6.0, 2.0, 2.0)),
                depth: 6.0,
                profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
                operation: Operation::Join,
                target: Some(2),
                reverse: false,
                sides: vec![],
            }),
        ])
        .unwrap();
        assert!((part.body(1).unwrap().solid.volume().unwrap() - 7200.0).abs() < 1e-3);
        assert!((part.body(2).unwrap().solid.volume().unwrap() - 1624.0).abs() < 1e-3);
        assert_eq!(
            part.projection(&FaceKey {
                feature: 3,
                role: "end".into()
            })
            .unwrap()
            .len(),
            4
        );
    }

    #[test]
    fn extrudes_with_positive_and_negative_taper_angles() {
        // 20x20 base, height 5, +45 deg flares outward to 30x30: V = 5/3 * (400 + 900 + 600)
        let outward = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
            depth: 5.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 45.0,
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
        })])
        .unwrap();
        let expected_outward = 5.0 / 3.0 * (400.0 + 900.0 + 600.0);
        assert!((outward.body(1).unwrap().solid.volume().unwrap() - expected_outward).abs() < 1e-2);

        // 20x20 base, height 5, -45 deg tapers inward to 10x10: V = 5/3 * (400 + 100 + 200)
        let inward = Part::build(vec![Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(rectangle(0.0, 0.0, 20.0, 20.0)),
            depth: 5.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: -45.0,
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
        })])
        .unwrap();
        let expected_inward = 5.0 / 3.0 * (400.0 + 100.0 + 200.0);
        assert!((inward.body(1).unwrap().solid.volume().unwrap() - expected_inward).abs() < 1e-2);
    }

    #[test]
    fn extrudes_a_spline_profile_with_taper() {
        let mut profile = rectangle(0.0, 0.0, 20.0, 20.0);
        let Seg2::Line { a, b } = profile.outer.segs[2] else {
            unreachable!()
        };
        profile.outer.segs[2] = Seg2::Cubic {
            p0: a,
            p1: a + (b - a) * (1.0 / 3.0) + Vec2::new(0.0, 4.0),
            p2: a + (b - a) * (2.0 / 3.0) + Vec2::new(0.0, 4.0),
            p3: b,
        };
        for (taper_angle, reverse) in [(-10.0, false), (10.0, false), (-10.0, true)] {
            let part = Part::build(vec![Step::Extrusion(ExtrusionStep {
                id: 1,
                support: None,
                plane: None,
                profile: Some(profile.clone()),
                depth: 5.0,
                profiles: vec![],
                faces: vec![],
                taper_angle,
                operation: Operation::New,
                target: None,
                reverse,
                sides: profile_line_sides(&profile),
            })])
            .unwrap_or_else(|err| panic!("Taper {taper_angle}: {err}"));
            let solid = &part.body(1).unwrap().solid;
            // The straight volume is (400 + 40) * 5, including the area under the cubic.
            assert!((solid.volume().unwrap() - 2200.0) * taper_angle > 0.0);
            solid.mesh().unwrap();
            let cap = part
                .face_projection(&FaceKey {
                    feature: 1,
                    role: "end".into(),
                })
                .unwrap();
            let cap_height = if reverse { -5.0 } else { 5.0 };
            assert!((cap.frame.origin.z - cap_height).abs() < 1e-6);
        }
    }

    #[test]
    fn extrudes_a_body_face_directly_with_taper() {
        let mut profile = rectangle(0.0, 0.0, 60.0, 40.0);
        profile.holes.push(Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(18.0, 20.0),
                radius: 5.0,
                start: 0.0,
                sweep: -std::f64::consts::TAU,
            }],
        });
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let part = Part::build(vec![
            new_solid(1, profile, 12.0),
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(top),
                plane: None,
                profile: None,
                depth: 4.0,
                profiles: vec![],
            faces: vec![],
            taper_angle: -15.0,
                operation: Operation::Join,
                target: Some(1),
                reverse: false,
                sides: vec![],
            }),
        ])
        .unwrap();
        let base_vol = (2400.0 - 25.0 * std::f64::consts::PI) * 12.0;
        let total_vol = part.body(1).unwrap().solid.volume().unwrap();
        assert!(total_vol > base_vol);
        assert!(total_vol < base_vol + (2400.0 - 25.0 * std::f64::consts::PI) * 4.0);
        // All 4 tilted side faces plus the end cap of the direct face extrusion should be named.
        let feature_two_faces: Vec<_> = part
            .body(1)
            .unwrap()
            .faces
            .iter()
            .flatten()
            .filter(|face| face.key.feature == 2)
            .collect();
        assert!(
            feature_two_faces.iter().any(|face| face.key.role == "end"),
            "end cap missing"
        );
        let side_count = feature_two_faces
            .iter()
            .filter(|face| face.key.role.starts_with("side:"))
            .count();
        assert_eq!(side_count, 4, "expected 4 named tapered side faces, got {side_count}");
    }

    #[test]
    fn extrudes_multiple_profiles_in_one_operation() {
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        let part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 60.0, 40.0), 10.0),
            Step::Extrusion(ExtrusionStep {
                id: 2,
                support: Some(top),
                plane: None,
                profile: None,
                profiles: vec![rectangle(5.0, 5.0, 10.0, 10.0), rectangle(35.0, 15.0, 12.0, 8.0)],
                faces: vec![],
                depth: 5.0,
                taper_angle: -15.0,
                operation: Operation::Join,
                target: Some(1),
                reverse: false,
                sides: vec![],
            }),
        ])
        .unwrap();
        let base_vol = 60.0 * 40.0 * 10.0;
        let straight_add = (100.0 + 96.0) * 5.0;
        let vol = part.body(1).unwrap().solid.volume().unwrap();
        assert!(vol > base_vol);
        assert!(vol < base_vol + straight_add);
    }
}
