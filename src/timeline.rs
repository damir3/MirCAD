use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use solidcore_ops::boolean::boolean;
use solidcore_ops::history::{FaceOrigin, Made, recorded_into};
use solidcore_ops::prism::{PlanarPiece, extrude_planar_regions, planar_edges};
use solidcore_ops::spline_projection::split_spline;
use solidcore_ops::{BooleanOp, Error};
use solidcore_record::brep::{Brep, Loop, Surface};
use solidcore_record::{Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::{Solid, at};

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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub profile: Region2,
    pub depth: f64,
    pub operation: Operation,
    pub reverse: bool,
    pub sides: Vec<Side>,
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

pub struct Part {
    pub solid: Solid,
    /// Entries are in the same face order as the display mesh.
    pub faces: Vec<Option<NamedFace>>,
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
        let mut part = None;
        let mut used_ids = HashSet::new();
        for step in steps {
            let id = step.id;
            if !used_ids.insert(id) {
                return (part, Some(format!("Duplicate operation {id}")));
            }
            match Self::apply(part.as_ref(), step) {
                Ok(built) => part = Some(built),
                Err(message) => return (part, Some(format!("Operation {id}: {message}"))),
            }
        }
        (part, None)
    }

    pub fn projection(&self, support: &FaceKey) -> Result<Vec<ProjectedEdge>, String> {
        let (index, support) = self
            .faces
            .iter()
            .enumerate()
            .find_map(|(index, face)| {
                face.as_ref()
                    .filter(|face| &face.key == support)
                    .map(|face| (index, face))
            })
            .ok_or("The supporting face is missing or ambiguous.")?;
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

    fn apply(previous: Option<&Self>, step: Step) -> Result<Self, String> {
        if !step.depth.is_finite() || step.depth <= 0.0 {
            return Err("Depth must be positive".into());
        }
        let plane = match &step.support {
            Some(key) => previous
                .as_ref()
                .and_then(|part| {
                    part.faces
                        .iter()
                        .flatten()
                        .find(|face| face.key == *key)
                        .map(|face| face.frame)
                })
                .ok_or("The supporting face is missing or ambiguous. Pick a new face or use XY.")?,
            None => Plane::XY,
        };
        let negative = matches!(step.operation, Operation::Cut) ^ step.reverse;
        let end = if negative { -step.depth } else { step.depth };
        let candidates = face_candidates(plane, end, &step.sides);
        let tool = extrude_planar_regions(&plane, &[step.profile], end.min(0.0), end.max(0.0))
            .map_err(at("Extrude sketch"))?;
        let (body, inherited) = match (previous, step.operation) {
            (None, Operation::New) => (tool, Vec::new()),
            (Some(previous), operation @ (Operation::Join | Operation::Cut)) => {
                let base = &previous.solid.body;
                let (_, order) = base.to_record().map_err(at("Read Boolean input"))?;
                let operation = match operation {
                    Operation::Cut => BooleanOp::Subtract,
                    _ => BooleanOp::Union,
                };
                let (body, history) = recorded_into(base, &order, Made::Plain, || {
                    boolean(base.copy()?, tool, operation)?.ok_or(Error::Empty)
                })
                .map_err(at("Combine bodies"))?;
                if body.solid_count().map_err(at("Count solids"))? != 1 {
                    return Err("The operation must leave one connected solid".into());
                }
                let inherited = history
                    .faces
                    .into_iter()
                    .map(|face| {
                        let label = match face.origins.as_slice() {
                            [FaceOrigin::Face(index)] => {
                                previous.faces.get(*index).cloned().flatten()
                            }
                            _ => None,
                        };
                        (label, face.origins.is_empty())
                    })
                    .collect();
                (body, inherited)
            }
            (None, _) => return Err("Create a base solid before Join or Cut".into()),
            (Some(_), Operation::New) => {
                return Err("Choose Join or Cut for a part with an existing solid".into());
            }
        };
        let (record, order) = body.to_record().map_err(at("Read operation faces"))?;
        let mut faces = Vec::with_capacity(record.faces.len());
        for (index, face) in record.faces.iter().enumerate() {
            let inherited_face = inherited.get(index);
            if let Some((Some(named), _)) = inherited_face {
                faces.push(Some(named.clone()));
                continue;
            }
            if matches!(inherited_face, Some((None, false))) {
                faces.push(None);
                continue;
            }
            let matching = matching_plane(&record, &face.surface, &candidates);
            let named = if let Some((role, candidate)) = matching {
                let normal = body
                    .face_plane_normal(&order, index)
                    .map_err(at("Orient sketch plane"))?;
                normal.map(|normal| NamedFace {
                    key: FaceKey {
                        feature: step.id,
                        role: role.clone(),
                    },
                    frame: orient(candidate, normal.value.into()),
                })
            } else {
                None
            };
            faces.push(named);
        }

        let mut counts = HashMap::new();
        for face in faces.iter().flatten() {
            *counts.entry(face.key.clone()).or_insert(0) += 1;
        }
        for face in &mut faces {
            if face.as_ref().is_some_and(|named| counts[&named.key] != 1) {
                *face = None;
            }
        }
        Ok(Self {
            solid: Solid { body },
            faces,
        })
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
    let normal = unit(cross(u, v))?;
    let tol = record.tolerance.max(1e-7);
    let mut matching = candidates.iter().filter(|(_, candidate)| {
        let candidate_normal = cross(candidate.x, candidate.y);
        dot(normal, candidate_normal).abs() > 1.0 - 1e-9
            && dot(normal, candidate.origin - origin).abs() <= tol
    });
    let candidate = matching.next()?;
    if matching.next().is_some() {
        None
    } else {
        Some(candidate.clone())
    }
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
    fn joins_and_cuts_on_stable_caps_after_base_depth_changes() {
        let top = FaceKey {
            feature: 1,
            role: "end".into(),
        };
        for depth in [12.0, 20.0] {
            let steps = vec![
                Step {
                    id: 1,
                    support: None,
                    profile: rectangle(0.0, 0.0, 60.0, 40.0),
                    depth,
                    operation: Operation::New,
                    reverse: false,
                    sides: vec![Side {
                        id: "Line-1".into(),
                        a: Vec2::ZERO,
                        b: Vec2::new(60.0, 0.0),
                    }],
                },
                Step {
                    id: 2,
                    support: Some(top.clone()),
                    profile: rectangle(40.0, 6.0, 12.0, 12.0),
                    depth: 5.0,
                    operation: Operation::Join,
                    reverse: false,
                    sides: vec![],
                },
                Step {
                    id: 3,
                    support: Some(top.clone()),
                    profile: rectangle(8.0, 8.0, 6.0, 6.0),
                    depth: 30.0,
                    operation: Operation::Cut,
                    reverse: false,
                    sides: vec![],
                },
            ];
            let part = Part::build(steps).unwrap();
            let expected = (60.0 * 40.0 - 36.0) * depth + 720.0;
            assert!((part.solid.volume().unwrap() - expected).abs() < 1e-3);
            assert_eq!(
                part.solid
                    .body
                    .classify_point([46.0, 12.0, depth + 2.0])
                    .unwrap(),
                PointClass::Inside
            );
            assert_eq!(
                part.solid
                    .body
                    .classify_point([10.0, 10.0, depth / 2.0])
                    .unwrap(),
                PointClass::Outside
            );
            assert!(
                part.faces
                    .iter()
                    .flatten()
                    .any(|face| face.key.role == "side:Line-1")
            );
            assert!(
                part.faces
                    .iter()
                    .flatten()
                    .any(|face| face.key.feature == 2 && face.key.role == "end")
            );
        }
    }

    #[test]
    fn unavailable_face_keeps_the_completed_prefix() {
        let base = Step {
            id: 1,
            support: None,
            profile: rectangle(0.0, 0.0, 60.0, 40.0),
            depth: 12.0,
            operation: Operation::New,
            reverse: false,
            sides: vec![],
        };
        let cut = Step {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "side:deleted".into(),
            }),
            profile: rectangle(8.0, 8.0, 6.0, 6.0),
            depth: 30.0,
            operation: Operation::Cut,
            reverse: false,
            sides: vec![],
        };
        let (part, failure) = Part::replay(vec![base, cut]);
        assert!(failure.unwrap().contains("supporting face"));
        assert!((part.unwrap().solid.volume().unwrap() - 28_800.0).abs() < 1e-3);
    }

    #[test]
    fn projected_edge_follows_the_same_side_when_the_base_widens() {
        let mut measured = Vec::new();
        for width in [60.0, 80.0] {
            let part = Part::build(vec![Step {
                id: 1,
                support: None,
                profile: rectangle(0.0, 0.0, width, 40.0),
                depth: 12.0,
                operation: Operation::New,
                reverse: false,
                sides: vec![Side {
                    id: "right".into(),
                    a: Vec2::new(width, 0.0),
                    b: Vec2::new(width, 40.0),
                }],
            }])
            .unwrap();
            let projection = part
                .projection(&FaceKey {
                    feature: 1,
                    role: "end".into(),
                })
                .unwrap();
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
        let part = Part::build(vec![Step {
            id: 1,
            support: None,
            profile,
            depth: 12.0,
            operation: Operation::New,
            reverse: false,
            sides: vec![],
        }])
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
}
