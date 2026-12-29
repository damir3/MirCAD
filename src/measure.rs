use std::f64::consts::TAU;

use serde::{Deserialize, Serialize};
use solidcore_ops::{Body as SolidBody, MembersClosest, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::{Brep, Curve, Edge, Frame, Surface};

use crate::model::{at, is_surface};
use crate::timeline::{
    BodyId, EdgeKey, FaceKey, Part, cross, dot, straight_edge_points, surface_plane, unit,
};

const ACCURACY: f64 = 1e-8;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Pick {
    Body {
        body: BodyId,
    },
    Face {
        body: BodyId,
        face: FaceKey,
    },
    Edge {
        body: BodyId,
        edge: EdgeKey,
    },
    Vertex {
        body: BodyId,
        edge: EdgeKey,
        end: bool,
    },
    Point {
        point: Vec3,
    },
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    position: Option<Vec3>,
    length: Option<f64>,
    area: Option<f64>,
    outer_perimeter: Option<Perimeter>,
    inner_perimeters: Vec<Perimeter>,
    radius: Option<f64>,
    arc_angle: Option<Angle>,
    volume: Option<f64>,
    /// Of a body filled evenly.
    center_of_mass: Option<Vec3>,
    anchor: Option<Vec3>,
    span: Option<[Vec3; 2]>,
    radial: Option<[Vec3; 2]>,
}

#[derive(Serialize)]
struct Perimeter {
    length: f64,
    anchor: Option<Vec3>,
}

#[derive(Serialize)]
struct Distance {
    value: f64,
    from: Vec3,
    to: Vec3,
}

impl Distance {
    fn between(from: Vec3, to: Vec3) -> Self {
        let delta = to - from;
        Self {
            value: delta.x.hypot(delta.y).hypot(delta.z),
            from,
            to,
        }
    }

    fn witnesses(closest: MembersClosest, reverse: bool) -> Self {
        let (from, to) = if reverse {
            (closest.to, closest.from)
        } else {
            (closest.from, closest.to)
        };
        Self {
            value: closest.distance,
            from: from.into(),
            to: to.into(),
        }
    }
}

#[derive(Serialize)]
struct Angle {
    value: f64,
    origin: Vec3,
    directions: [Vec3; 2],
    middle: Option<Vec3>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    items: Vec<Item>,
    minimum: Option<Distance>,
    center_distance: Option<Distance>,
    center_kind: Option<&'static str>,
    angle: Option<Angle>,
}

/// A body of an assembly, as the measured selection names it: a body already placed where its
/// component stands, and a face or edge by its index in the body's record.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) enum PlacedPick {
    Body { body: usize },
    Face { body: usize, face: usize },
    Edge { body: usize, edge: usize },
    Vertex { body: usize, edge: usize, end: bool },
    Point { point: Vec3 },
}

enum Geometry<'a> {
    Body(&'a SolidBody),
    Point(Vec3),
    Member {
        body: &'a SolidBody,
        record: Brep,
        order: Order,
        member: Member,
    },
}

#[derive(Clone, Copy)]
enum Member {
    Face(usize),
    Edge(usize),
}

fn point(point: Vec3) -> Result<Geometry<'static>, String> {
    [point.x, point.y, point.z]
        .iter()
        .all(|number| number.is_finite())
        .then_some(Geometry::Point(point))
        .ok_or_else(|| "Invalid measurement point.".into())
}

fn resolve<'a>(part: Option<&'a Part>, pick: &Pick) -> Result<Geometry<'a>, String> {
    let body_id = match pick {
        Pick::Point { point: at } => return point(*at),
        Pick::Body { body }
        | Pick::Face { body, .. }
        | Pick::Edge { body, .. }
        | Pick::Vertex { body, .. } => *body,
    };
    let body = part
        .ok_or("The selected body is unavailable.")?
        .body(body_id)?;
    let model = body;
    let body = &model.solid.body;
    if matches!(pick, Pick::Body { .. }) {
        return Ok(Geometry::Body(body));
    }

    let (record, order) = body.to_record().map_err(at("Read Measure geometry"))?;
    let missing = || "The selected geometry is unavailable. Select it again.".to_string();
    let member = match pick {
        Pick::Face { face, .. } => Member::Face(model.face_index(face).ok_or_else(missing)?),
        Pick::Edge { edge, .. } | Pick::Vertex { edge, .. } => {
            let index = model.edge_index(&record, edge).ok_or_else(missing)?;
            if let Pick::Vertex { end, .. } = pick {
                let vertex = record.edges[index].vertices[usize::from(*end)];
                return Ok(Geometry::Point(
                    record.vertices[vertex as usize].point.into(),
                ));
            }
            Member::Edge(index)
        }
        Pick::Point { .. } | Pick::Body { .. } => unreachable!(),
    };
    Ok(Geometry::Member {
        body,
        record,
        order,
        member,
    })
}

/// A placed body's member by its index in the body's record.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
fn resolve_placed<'a>(bodies: &'a [SolidBody], pick: &PlacedPick) -> Result<Geometry<'a>, String> {
    let index = match pick {
        PlacedPick::Point { point: at } => return point(*at),
        PlacedPick::Body { body }
        | PlacedPick::Face { body, .. }
        | PlacedPick::Edge { body, .. }
        | PlacedPick::Vertex { body, .. } => *body,
    };
    let body = bodies
        .get(index)
        .ok_or("The selected body is unavailable.")?;
    if matches!(pick, PlacedPick::Body { .. }) {
        return Ok(Geometry::Body(body));
    }
    let (record, order) = body.to_record().map_err(at("Read Measure geometry"))?;
    let missing = || "The selected geometry is unavailable. Select it again.".to_string();
    let member = match *pick {
        PlacedPick::Face { face, .. } if face < record.faces.len() => Member::Face(face),
        PlacedPick::Edge { edge, .. } if edge < record.edges.len() => Member::Edge(edge),
        PlacedPick::Vertex { edge, end, .. } if edge < record.edges.len() => {
            let vertex = record.edges[edge].vertices[usize::from(end)];
            return Ok(Geometry::Point(
                record.vertices[vertex as usize].point.into(),
            ));
        }
        _ => return Err(missing()),
    };
    Ok(Geometry::Member {
        body,
        record,
        order,
        member,
    })
}

#[derive(Clone, Copy)]
struct Round {
    center: Vec3,
    radial: Vec3,
    axis: Option<Vec3>,
    radius: f64,
}

fn circle(curve: &Curve) -> Option<(&Frame, f64)> {
    match curve {
        Curve::Circle { frame, radius } => Some((frame, *radius)),
        _ => None,
    }
}

fn edge_vertices(record: &Brep, edge: &Edge) -> [Vec3; 2] {
    edge.vertices
        .map(|index| record.vertices[index as usize].point.into())
}

impl Geometry<'_> {
    fn round(&self) -> Option<Round> {
        let Self::Member { record, member, .. } = self else {
            return None;
        };
        match *member {
            Member::Edge(index) => {
                let (frame, radius) = circle(&record.edges[index].curve)?;
                let [start, _] = edge_vertices(record, &record.edges[index]);
                let center = frame.origin.into();
                let radial = unit(start - center).unwrap_or_else(|| frame.x_axis.into());
                Some(Round {
                    center,
                    radial,
                    axis: None,
                    radius,
                })
            }
            Member::Face(index) => {
                let Surface::Cylinder { frame, radius } = &record.faces[index].surface else {
                    return None;
                };
                let axis = unit(cross(frame.x_axis.into(), frame.y_axis.into()))?;
                Some(Round {
                    center: frame.origin.into(),
                    radial: frame.x_axis.into(),
                    axis: Some(axis),
                    radius: *radius,
                })
            }
        }
    }

    fn item(&self, round: Option<Round>) -> Result<Item, String> {
        let mut item = match self {
            Self::Point(point) => Item {
                position: Some(*point),
                anchor: Some(*point),
                ..Item::default()
            },
            Self::Body(body) if is_surface(body)? => Item {
                area: Some(body.area(ACCURACY).map_err(at("Measure area"))?),
                ..Item::default()
            },
            Self::Body(body) => match body.mass_properties(ACCURACY) {
                Ok(mass) if mass.volume > 0.0 => Item {
                    volume: Some(mass.volume),
                    center_of_mass: Some(mass.centroid.into()),
                    ..Item::default()
                },
                // The volume alone can still be measured where the center cannot.
                _ => Item {
                    volume: Some(body.volume(ACCURACY).map_err(at("Measure volume"))?),
                    ..Item::default()
                },
            },
            Self::Member {
                body,
                record,
                order,
                member,
            } => {
                let solid = *body;
                match *member {
                    Member::Edge(index) => {
                        let edge = &record.edges[index];
                        let length = solid
                            .edge_length(order, index, ACCURACY)
                            .map_err(at("Measure edge length"))?;
                        let anchor = solid.edge_middle(order, index).ok().map(Vec3::from);
                        let span = straight_edge_points(record, edge);
                        let arc_angle = round.and_then(|round| {
                            let sweep = (length / round.radius).clamp(0.0, TAU);
                            if edge.vertices[0] == edge.vertices[1] || TAU - sweep <= 1e-6 {
                                return None;
                            }
                            let [start, end] = edge_vertices(record, edge);
                            Some(Angle {
                                value: sweep.to_degrees(),
                                origin: round.center,
                                directions: [
                                    unit(start - round.center)?,
                                    unit(end - round.center)?,
                                ],
                                middle: anchor.and_then(|point| unit(point - round.center)),
                            })
                        });
                        Item {
                            length: Some(length),
                            anchor,
                            span,
                            arc_angle,
                            ..Item::default()
                        }
                    }
                    Member::Face(index) => {
                        let area = solid
                            .face_area(order, index, ACCURACY)
                            .map_err(at("Measure face area"))?;
                        // Solidcore returns the external loop first, followed by the holes.
                        let loops = solid
                            .face_loops(order, index)
                            .map_err(at("Read face boundary"))?;
                        let mut outer_perimeter = None;
                        let mut inner_perimeters = Vec::new();
                        for (loop_index, edges) in loops.into_iter().enumerate() {
                            // A seam closes a periodic parameterisation and contributes no length.
                            let boundary = edges.into_iter().filter(|&edge| {
                                record.edges[edge]
                                    .uses
                                    .iter()
                                    .filter(|usage| usage.face as usize == index)
                                    .count()
                                    == 1
                            });
                            let mut measured = Perimeter {
                                length: 0.0,
                                anchor: None,
                            };
                            for edge in boundary {
                                measured.length += solid
                                    .edge_length(order, edge, ACCURACY)
                                    .map_err(at("Measure face boundary"))?;
                                if measured.anchor.is_none() {
                                    measured.anchor =
                                        solid.edge_middle(order, edge).ok().map(Vec3::from);
                                }
                            }
                            if measured.length > 0.0 {
                                if loop_index == 0 {
                                    outer_perimeter = Some(measured);
                                } else {
                                    inner_perimeters.push(measured);
                                }
                            }
                        }
                        let anchor = solid.face_internal_point(order, index).ok().map(Vec3::from);
                        Item {
                            area: Some(area),
                            outer_perimeter,
                            inner_perimeters,
                            anchor,
                            ..Item::default()
                        }
                    }
                }
            }
        };
        if let Some(round) = round {
            let center = match (item.anchor, round.axis) {
                (Some(anchor), Some(axis)) => {
                    round.center + axis * dot(anchor - round.center, axis)
                }
                _ => round.center,
            };
            item.radius = Some(round.radius);
            item.radial = Some([center, center + round.radial * round.radius]);
        }
        Ok(item)
    }

    fn direction(&self) -> Option<Vec3> {
        let Self::Member { record, member, .. } = self else {
            return None;
        };
        match *member {
            Member::Edge(index) => {
                let [a, b] = straight_edge_points(record, &record.edges[index])?;
                unit(b - a)
            }
            Member::Face(index) => {
                surface_plane(&record.faces[index].surface).map(|(_, normal)| normal)
            }
        }
    }
}

impl Member {
    fn indices(&self) -> (&[usize], &[usize]) {
        match self {
            Self::Face(index) => (std::slice::from_ref(index), &[]),
            Self::Edge(index) => (&[], std::slice::from_ref(index)),
        }
    }
}

fn minimum(a: &Geometry<'_>, b: &Geometry<'_>) -> Result<Option<Distance>, String> {
    match (a, b) {
        (Geometry::Point(a), Geometry::Point(b)) => Ok(Some(Distance::between(*a, *b))),
        (
            Geometry::Point(point),
            Geometry::Member {
                body,
                order,
                member,
                ..
            },
        )
        | (
            Geometry::Member {
                body,
                order,
                member,
                ..
            },
            Geometry::Point(point),
        ) => {
            let (faces, edges) = member.indices();
            let result = body
                .closest_to_point(order, faces, edges, (*point).into())
                .map_err(at("Measure point distance"))?;
            Ok(result.map(|value| Distance::witnesses(value, matches!(b, Geometry::Point(_)))))
        }
        (
            Geometry::Member {
                body: first,
                order: first_order,
                member: first_member,
                ..
            },
            Geometry::Member {
                body: second,
                order: second_order,
                member: second_member,
                ..
            },
        ) => {
            let (first, second) = (*first, *second);
            match (*first_member, *second_member) {
                (Member::Face(a), Member::Face(b)) => first
                    .closest_faces(first_order, &[a], second, second_order, &[b])
                    .map(|value| Some(Distance::witnesses(value, false)))
                    .map_err(at("Measure face distance")),
                (Member::Edge(index), _) => {
                    let curve = first
                        .edge_curve(first_order, index)
                        .map_err(at("Read measured edge"))?;
                    let (faces, edges) = second_member.indices();
                    second
                        .closest_to_curve(second_order, faces, edges, &curve)
                        .map(|value| value.map(|value| Distance::witnesses(value, false)))
                        .map_err(at("Measure edge distance"))
                }
                (_, Member::Edge(index)) => {
                    let curve = second
                        .edge_curve(second_order, index)
                        .map_err(at("Read measured edge"))?;
                    let (faces, edges) = first_member.indices();
                    first
                        .closest_to_curve(first_order, faces, edges, &curve)
                        .map(|value| value.map(|value| Distance::witnesses(value, true)))
                        .map_err(at("Measure edge distance"))
                }
            }
        }
        _ => Ok(None),
    }
}

fn center_distance(a: Round, b: Round, anchor: Option<Vec3>) -> (Distance, &'static str) {
    let project = |origin: Vec3, axis: Vec3, point: Vec3| origin + axis * dot(point - origin, axis);
    match (a.axis, b.axis) {
        (None, None) => (Distance::between(a.center, b.center), "centers"),
        (Some(axis), None) => (
            Distance::between(project(a.center, axis, b.center), b.center),
            "axisCenter",
        ),
        (None, Some(axis)) => (
            Distance::between(a.center, project(b.center, axis, a.center)),
            "axisCenter",
        ),
        (Some(u), Some(v)) => {
            let closest = solidcore_ops::lines::closest_params(
                a.center.into(),
                u.into(),
                b.center.into(),
                v.into(),
            );
            let (from, to) = closest.map_or_else(
                || {
                    let from = project(a.center, u, anchor.unwrap_or(a.center));
                    (from, project(b.center, v, from))
                },
                |(t, s)| (a.center + u * t, b.center + v * s),
            );
            (Distance::between(from, to), "axes")
        }
    }
}

fn angle(a: &Geometry<'_>, b: &Geometry<'_>, origin: Vec3) -> Option<Angle> {
    let (a, b) = match (a, b) {
        (
            first @ Geometry::Member {
                member: Member::Edge(_),
                ..
            },
            second @ Geometry::Member {
                member: Member::Edge(_),
                ..
            },
        )
        | (
            first @ Geometry::Member {
                member: Member::Face(_),
                ..
            },
            second @ Geometry::Member {
                member: Member::Face(_),
                ..
            },
        ) => (first.direction()?, second.direction()?),
        _ => return None,
    };
    let cosine = dot(a, b);
    let b = if cosine < 0.0 { -b } else { b };
    let sine = cross(a, b);
    let value = sine
        .x
        .hypot(sine.y)
        .hypot(sine.z)
        .atan2(cosine.abs())
        .to_degrees();
    Some(Angle {
        value,
        origin,
        directions: [a, b],
        middle: None,
    })
}

pub(crate) fn measure(part: Option<&Part>, picks: &[Pick]) -> Result<Report, String> {
    if picks.len() > 2 {
        return Err("Select up to two objects.".into());
    }
    let geometries: Vec<_> = picks
        .iter()
        .map(|pick| resolve(part, pick))
        .collect::<Result<_, _>>()?;
    report(&geometries)
}

/// [`measure`] for an assembly: `bodies` stand where their components do.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
pub(crate) fn measure_placed(bodies: &[SolidBody], picks: &[PlacedPick]) -> Result<Report, String> {
    if picks.len() > 2 {
        return Err("Select up to two objects.".into());
    }
    let geometries: Vec<_> = picks
        .iter()
        .map(|pick| resolve_placed(bodies, pick))
        .collect::<Result<_, _>>()?;
    report(&geometries)
}

fn report(geometries: &[Geometry<'_>]) -> Result<Report, String> {
    let rounds: Vec<_> = geometries.iter().map(Geometry::round).collect();
    let mut report = Report {
        items: geometries
            .iter()
            .zip(&rounds)
            .map(|(geometry, round)| geometry.item(*round))
            .collect::<Result<_, _>>()?,
        ..Report::default()
    };
    if let [a, b] = geometries {
        // If a particular pair cannot be solved, keep the independent measurements available.
        report.minimum = minimum(a, b).ok().flatten();
        let anchor = report
            .minimum
            .as_ref()
            .map(|distance| (distance.from + distance.to) * 0.5)
            .or(report.items[0].anchor)
            .or(report.items[1].anchor);
        if let [Some(a), Some(b)] = rounds.as_slice() {
            let (distance, kind) = center_distance(*a, *b, anchor);
            report.center_distance = Some(distance);
            report.center_kind = Some(kind);
        }
        report.angle = anchor.and_then(|point| angle(a, b, point));
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Step;
    use solidcore_record::{Loop2, Region2, Seg2, Vec2};

    fn near(actual: f64, expected: f64) {
        assert!((actual - expected).abs() < 1e-6, "{actual} ≠ {expected}");
    }

    fn primitive(id: u32, point: [f64; 3], shape: serde_json::Value) -> Step {
        serde_json::from_value(serde_json::json!({
            "kind": "primitive", "id": id, "point": point, "shape": shape,
            "operation": "new", "plane": { "axis": "XY", "offset": 0 }
        }))
        .unwrap()
    }

    fn face(body: BodyId, role: &str) -> Pick {
        Pick::Face {
            body,
            face: FaceKey {
                feature: body as u32,
                role: role.into(),
                place: Default::default(),
            },
        }
    }

    #[test]
    fn volume_and_face_boundaries_include_the_through_hole() {
        let box_step = || {
            primitive(
                1,
                [0.0; 3],
                serde_json::json!({
                    "type": "box", "length": 10, "width": 20, "height": 30
                }),
            )
        };
        let part = Part::build(vec![box_step()]).unwrap();
        let pick = [Pick::Body { body: 1 }];
        near(
            measure(Some(&part), &pick).unwrap().items[0]
                .volume
                .unwrap(),
            6000.0,
        );

        let mut drill = primitive(
            2,
            [0.0; 3],
            serde_json::json!({
                "type": "cylinder", "diameter": 4, "height": 30
            }),
        );
        if let Step::Primitive(step) = &mut drill {
            step.operation = crate::Operation::Cut;
            step.target = Some(1);
        }
        let drilled = Part::build(vec![box_step(), drill]).unwrap();
        let report = measure(Some(&drilled), &[Pick::Body { body: 1 }, face(1, "end")]).unwrap();
        near(
            report.items[0].volume.unwrap(),
            6000.0 - 120.0 * std::f64::consts::PI,
        );
        near(
            report.items[1].area.unwrap(),
            200.0 - 4.0 * std::f64::consts::PI,
        );
        near(
            report.items[1].outer_perimeter.as_ref().unwrap().length,
            60.0,
        );
        assert_eq!(report.items[1].inner_perimeters.len(), 1);
        near(report.items[1].inner_perimeters[0].length, 2.0 * TAU);
    }

    #[test]
    fn center_of_mass_moves_away_from_removed_material() {
        let cylinder = |id, point, diameter, height| {
            primitive(
                id,
                point,
                serde_json::json!({ "type": "cylinder", "diameter": diameter, "height": height }),
            )
        };
        let mut drill = cylinder(2, [0.0, 0.0, 5.0], 10, 5);
        if let Step::Primitive(step) = &mut drill {
            step.operation = crate::Operation::Cut;
            step.target = Some(1);
        }
        let part = Part::build(vec![cylinder(1, [0.0; 3], 20, 10), drill]).unwrap();
        let report = measure(Some(&part), &[Pick::Body { body: 1 }]).unwrap();
        let item = &report.items[0];
        near(item.volume.unwrap(), 875.0 * std::f64::consts::PI);
        let center = item.center_of_mass.unwrap();
        near(center.x, 0.0);
        near(center.y, 0.0);
        // (1000·5 − 125·7.5) / 875
        near(center.z, 4062.5 / 875.0);
    }

    #[test]
    fn minimum_uses_trimmed_faces_and_keeps_the_selection_order() {
        let shape = serde_json::json!({ "type": "box", "length": 10, "width": 20, "height": 30 });
        let part = Part::build(vec![
            primitive(1, [0.0; 3], shape.clone()),
            primitive(2, [13.0, 0.0, 34.0], shape),
        ])
        .unwrap();
        let report = measure(Some(&part), &[face(1, "end"), face(2, "start")]).unwrap();
        let distance = report.minimum.unwrap();
        near(distance.value, 5.0);
        near(distance.to.x - distance.from.x, 3.0);
        near(distance.to.z - distance.from.z, 4.0);
        near(report.angle.unwrap().value, 0.0);

        let report = measure(Some(&part), &[face(1, "end"), face(1, "right")]).unwrap();
        near(report.minimum.unwrap().value, 0.0);
        near(report.angle.unwrap().value, 90.0);

        let point = Pick::Point {
            point: [9.0, 0.0, 33.0].into(),
        };
        let report = measure(Some(&part), &[face(1, "end"), point]).unwrap();
        let distance = report.minimum.unwrap();
        near(distance.value, 5.0);
        near(distance.to.x - distance.from.x, 4.0);
        near(distance.to.z - distance.from.z, 3.0);
    }

    #[test]
    fn cylindrical_holes_report_axis_spacing_separately_from_gap() {
        let profile = Region2 {
            outer: Loop2::polygon(
                &[[0.0, 0.0], [20.0, 0.0], [20.0, 20.0], [0.0, 20.0]].map(Vec2::from),
            ),
            holes: [5.0, 15.0]
                .map(|x| Loop2 {
                    segs: vec![Seg2::Arc {
                        center: Vec2::new(x, 10.0),
                        radius: 2.0,
                        start: 0.0,
                        sweep: -TAU,
                    }],
                })
                .to_vec(),
        };
        let part = Part::build(vec![Step::Extrusion(crate::ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(profile),
            profiles: vec![],
            faces: vec![],
            depth: 5.0,
            taper_angle: 0.0,
            extents: Default::default(),
            operation: crate::Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })])
        .unwrap();
        let body = part.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let cap = measure(Some(&part), &[face(1, "end")]).unwrap();
        near(cap.items[0].outer_perimeter.as_ref().unwrap().length, 80.0);
        assert_eq!(cap.items[0].inner_perimeters.len(), 2);
        for perimeter in &cap.items[0].inner_perimeters {
            near(perimeter.length, 2.0 * TAU);
        }
        let picks: Vec<_> = record
            .faces
            .iter()
            .zip(body.face_keys())
            .filter_map(|(entry, face)| {
                matches!(entry.surface, Surface::Cylinder { .. }).then(|| Pick::Face {
                    body: 1,
                    face: face.unwrap(),
                })
            })
            .collect();
        let result = measure(Some(&part), &picks).unwrap();
        assert_eq!(result.items.len(), 2);
        near(result.items[0].radius.unwrap(), 2.0);
        near(result.minimum.unwrap().value, 6.0);
        near(result.center_distance.unwrap().value, 10.0);
        assert_eq!(result.center_kind, Some("axes"));
    }

    /// An assembly's body comes from its native record and is placed by its component: its
    /// faces and edges keep their record indices, and measure where the component stands.
    #[test]
    fn placed_bodies_keep_their_record_indices_and_measure_where_they_stand() {
        let part = Part::build(vec![primitive(
            1,
            [0.0; 3],
            serde_json::json!({ "type": "cylinder", "diameter": 10, "height": 20 }),
        )])
        .unwrap();
        let body = part.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let saved = solidcore_record::native::decode(
            &crate::step_import::encode_record(record.clone()).unwrap(),
        )
        .unwrap();
        let (read, _) = SolidBody::from_record(&saved.solid, true).unwrap();
        // Turned a quarter about Z and moved: x' = −y + 30, y' = x + 40.
        let pose = [
            [0.0, 1.0, 0.0, 0.0],
            [-1.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [30.0, 40.0, 0.0, 1.0],
        ];
        let identity = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let bodies = [
            crate::interference::placed(&read, &identity).unwrap(),
            crate::interference::placed(&read, &pose).unwrap(),
        ];

        let side = record
            .faces
            .iter()
            .position(|face| matches!(face.surface, Surface::Cylinder { .. }))
            .unwrap();
        let key = body.face_keys()[side].clone().unwrap();
        let model = measure(Some(&part), &[Pick::Face { body: 1, face: key }]).unwrap();
        let placed = measure_placed(
            &bodies,
            &[PlacedPick::Face {
                body: 1,
                face: side,
            }],
        )
        .unwrap();
        near(placed.items[0].area.unwrap(), model.items[0].area.unwrap());
        near(placed.items[0].radius.unwrap(), 5.0);

        let vertex = |body| PlacedPick::Vertex {
            body,
            edge: 0,
            end: false,
        };
        let at = measure_placed(&bodies, &[vertex(0), vertex(1)]).unwrap();
        let [a, b] = [0, 1].map(|index| at.items[index].position.unwrap());
        near(b.x, -a.y + 30.0);
        near(b.y, a.x + 40.0);
        near(b.z, a.z);
        assert!(at.minimum.is_some());

        let sides = measure_placed(
            &bodies,
            &[
                PlacedPick::Face {
                    body: 0,
                    face: side,
                },
                PlacedPick::Face {
                    body: 1,
                    face: side,
                },
            ],
        )
        .unwrap();
        // Axes 50 mm apart, each side 5 mm out from its axis.
        near(sides.center_distance.unwrap().value, 50.0);
        near(sides.minimum.unwrap().value, 40.0);

        let solids = measure_placed(
            &bodies,
            &[PlacedPick::Body { body: 0 }, PlacedPick::Body { body: 1 }],
        )
        .unwrap();
        let [a, b] = [0, 1].map(|index| solids.items[index].center_of_mass.unwrap());
        near(b.x, -a.y + 30.0);
        near(b.y, a.x + 40.0);
        near(b.z, a.z);
        assert!(measure_placed(&bodies, &[PlacedPick::Face { body: 0, face: 99 }]).is_err());
    }
}
