use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use solidcore_ops::boolean::{boolean, union_copies};
use solidcore_ops::history::{FaceOrigin, History, Made, recorded_into};
use solidcore_ops::prism::{PlanarPiece, extrude_planar_regions, planar_edges};
use solidcore_ops::spline_projection::split_spline;
use solidcore_ops::{Body, BooleanOp, Error};
use solidcore_record::brep::{Brep, Loop, Surface};
use solidcore_record::{Plane, Region2, Seg2, Vec2, Vec3};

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
    pub profile: Region2,
    pub depth: f64,
    pub operation: Operation,
    pub target: Option<u32>,
    pub reverse: bool,
    pub sides: Vec<Side>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Step {
    Extrusion(ExtrusionStep),
    Union { id: u32, target: u32, source: u32 },
}

impl Step {
    fn id(&self) -> u32 {
        match self {
            Self::Extrusion(step) => step.id,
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
}

pub struct ModelBody {
    pub id: u32,
    pub solid: Solid,
    /// Entries are in the same face order as the display mesh.
    pub faces: Vec<Option<NamedFace>>,
}

#[derive(Serialize)]
pub(crate) struct FaceProjection {
    pub frame: Plane,
    pub edges: Vec<ProjectedEdge>,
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
        part.ok_or_else(|| "Add an extrusion first".into())
    }

    pub(crate) fn replay(steps: Vec<Step>) -> (Option<Self>, Option<String>) {
        let mut part = Self::default();
        let mut used_ids = HashSet::new();
        let failure = steps.into_iter().find_map(|step| {
            let id = step.id();
            if !used_ids.insert(id) {
                return Some(format!("Duplicate operation {id}"));
            }
            part.apply(step)
                .err()
                .map(|message| format!("Operation {id}: {message}"))
        });
        ((!part.bodies.is_empty()).then_some(part), failure)
    }

    pub(crate) fn body(&self, id: u32) -> Result<&ModelBody, String> {
        self.bodies
            .iter()
            .find(|body| body.id == id)
            .ok_or_else(|| format!("Body #{id} is unavailable. Choose an existing body."))
    }

    fn support(&self, key: &FaceKey) -> Result<(&ModelBody, usize, &NamedFace), String> {
        // A face key identifies the feature that made it, independently of the body that owns it.
        let mut matches = self.bodies.iter().flat_map(|body| {
            body.faces
                .iter()
                .enumerate()
                .filter_map(move |(index, face)| {
                    face.as_ref()
                        .filter(|face| &face.key == key)
                        .map(|face| (body, index, face))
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
            edges: body.projection(index, support)?,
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
        match step {
            Step::Extrusion(step) => {
                let body = self.extrude(step)?;
                if let Some(target) = self.bodies.iter_mut().find(|present| present.id == body.id) {
                    *target = body;
                } else {
                    self.bodies.push(body);
                }
            }
            Step::Union { target, source, .. } => {
                if target == source {
                    return Err("Choose two different bodies for Union.".into());
                }
                let joined = self.body(target)?.union(self.body(source)?)?;
                let target = self
                    .bodies
                    .iter_mut()
                    .find(|body| body.id == target)
                    .unwrap();
                *target = joined;
                self.bodies.retain(|body| body.id != source);
            }
        }
        Ok(())
    }

    fn extrude(&self, step: ExtrusionStep) -> Result<ModelBody, String> {
        if !step.depth.is_finite() || step.depth <= 0.0 {
            return Err("Depth must be positive".into());
        }
        let plane = match (&step.support, step.plane) {
            (Some(key), None) => self.support(key)?.2.frame,
            (None, Some(datum)) => datum.frame()?,
            (None, None) => Plane::XY,
            (Some(_), Some(_)) => return Err("A face sketch cannot also use a datum plane.".into()),
        };
        let target = match step.operation {
            Operation::New => None,
            _ => Some(self.body(step.target.ok_or("Choose a target body for Join or Cut.")?)?),
        };
        let negative = matches!(step.operation, Operation::Cut) ^ step.reverse;
        let end = if negative { -step.depth } else { step.depth };
        let candidates = face_candidates(plane, end, &step.sides);
        let tool = extrude_planar_regions(&plane, &[step.profile], end.min(0.0), end.max(0.0))
            .map_err(at("Extrude sketch"))?;
        let id = target.map_or(step.id, |target| target.id);
        let body;
        let history;
        if let Some(target) = target {
            let base = &target.solid.body;
            let (_, order) = base.to_record().map_err(at("Read Boolean input"))?;
            let operation = if matches!(step.operation, Operation::Cut) {
                BooleanOp::Subtract
            } else {
                BooleanOp::Union
            };
            let result = recorded_into(base, &order, Made::Plain, || {
                boolean(base.copy()?, tool, operation)?.ok_or(Error::Empty)
            });
            (body, history) = result
                .map(|(body, history)| (body, Some(history)))
                .map_err(at("Combine with target"))?;
        } else {
            (body, history) = (tool, None);
        }
        finish_body(id, body, target.zip(history.as_ref()), step.id, &candidates)
    }
}

impl ModelBody {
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

    fn union(&self, source: &Self) -> Result<Self, String> {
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
        let mut built = finish_body(self.id, body, Some((self, &history)), 0, &[])?;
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
            }
        }
        clear_ambiguous_faces(&mut built.faces);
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
    Ok(ModelBody {
        id,
        solid: Solid { body },
        faces,
    })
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
                    profile: rectangle(0.0, 0.0, 12.0, 10.0),
                    depth: 5.0,
                    operation: Operation::New,
                    target: None,
                    reverse: false,
                    sides: vec![],
                });
                let join = Step::Extrusion(ExtrusionStep {
                    id: 2,
                    support: Some(end.clone()),
                    plane: None,
                    profile: rectangle(2.0, 3.0, 3.0, 3.0),
                    depth: 2.0,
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
                    profile: rectangle(0.0, 0.0, 60.0, 40.0),
                    depth,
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
                    profile: rectangle(40.0, 6.0, 12.0, 12.0),
                    depth: 5.0,
                    operation: Operation::Join,
                    target: Some(1),
                    reverse: false,
                    sides: vec![],
                },
                ExtrusionStep {
                    id: 3,
                    support: Some(top.clone()),
                    plane: None,
                    profile: rectangle(8.0, 8.0, 6.0, 6.0),
                    depth: 30.0,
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
            profile: rectangle(0.0, 0.0, 60.0, 40.0),
            depth: 12.0,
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
            profile: rectangle(8.0, 8.0, 6.0, 6.0),
            depth: 30.0,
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
                profile: rectangle(0.0, 0.0, width, 40.0),
                depth: 12.0,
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
            profile,
            depth: 12.0,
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
            profile,
            depth,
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
            profile,
            depth: 30.0,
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
                profile: rectangle(26.0, 6.0, 2.0, 2.0),
                depth: 6.0,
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
}
