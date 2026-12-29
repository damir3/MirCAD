//! Projects single edges, vertices and sketch curves onto a sketch plane.

use std::f64::consts::{FRAC_PI_6, PI, TAU};

use serde::Deserialize;
use solidcore::eval::CurveEval;
use solidcore_convert::record_vec3;
use solidcore_ops::Order;
use solidcore_ops::prism::planar_edges;
use solidcore_record::brep::{Brep, Curve, Edge};
use solidcore_record::{Plane, Seg2, Vec2, Vec3};

use crate::model::Solid;
use crate::timeline::{
    BodyId, EdgeKey, FaceKey, FaceProjection, Part, ProjectedEdge, dot, editable_segments,
    straight_edge_points,
};

/// Images thinner or shorter than this collapse to a line or a point.
const COLLAPSED: f64 = 1e-6;
/// How closely fitted cubics follow a curve without an exact polynomial image.
const FIT_TOLERANCE: f64 = 1e-5;
const MAX_FIT_DEPTH: u8 = 12;

#[derive(Clone, Debug, Deserialize)]
pub(crate) struct SketchReference {
    /// Becomes the key of the projected edge.
    id: String,
    #[serde(default)]
    construction: bool,
    #[serde(flatten)]
    source: ReferenceSource,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum ReferenceSource {
    Edge {
        body: BodyId,
        edge: EdgeKey,
    },
    Vertex {
        body: BodyId,
        edge: EdgeKey,
        end: bool,
    },
    /// A curve of another sketch.
    Curve {
        plane: Plane,
        segments: Vec<Seg2>,
    },
    Point {
        point: Vec3,
    },
    /// A curve that is already on the sketch plane, such as one cut from a mesh.
    Local {
        segments: Vec<Seg2>,
    },
}

/// A sketch lies on a face or on a fixed plane.
#[derive(Deserialize)]
pub(crate) struct SketchProjectionRequest {
    #[serde(flatten)]
    face: Option<FaceKey>,
    #[serde(default)]
    z_up: bool,
    #[serde(default)]
    plane: Option<Plane>,
    #[serde(default)]
    references: Vec<SketchReference>,
}

/// References that no longer resolve are left out, so the sketch can report what it lost.
pub(crate) fn project_sketch(
    part: Option<&Part>,
    request: &SketchProjectionRequest,
) -> Result<FaceProjection, String> {
    let mut projection = match (&request.face, request.plane) {
        (Some(face), _) => part
            .ok_or("No solid was built")?
            .sketch_projection(face, request.z_up)?,
        (None, Some(frame)) => FaceProjection {
            frame,
            edges: Vec::new(),
            region: None,
        },
        (None, None) => return Err("The sketch plane is missing.".into()),
    };
    let frame = projection.frame;
    projection
        .edges
        .extend(request.references.iter().filter_map(|reference| {
            let image = project_source(part, &frame, &reference.source)?;
            Some(image.into_edge(reference))
        }));
    Ok(projection)
}

struct Image {
    segments: Vec<Seg2>,
    ends: [Vec2; 2],
    approximate: bool,
}

impl Image {
    fn point(at: Vec2) -> Self {
        Self {
            segments: Vec::new(),
            ends: [at; 2],
            approximate: false,
        }
    }

    fn line(a: Vec2, b: Vec2) -> Self {
        Self {
            segments: vec![Seg2::Line { a, b }],
            ends: [a, b],
            approximate: false,
        }
    }

    /// Replaces an image without area around it by the line it covers, and one without length by a point.
    fn collapsed(self) -> Self {
        let samples = self.samples();
        let Some(&first) = samples.first() else {
            return self;
        };
        let reach = |from: Vec2| {
            samples
                .iter()
                .copied()
                .max_by(|a, b| distance(from, *a).total_cmp(&distance(from, *b)))
                .unwrap_or(from)
        };
        let a = reach(first);
        let b = reach(a);
        let length = distance(a, b);
        if length <= COLLAPSED {
            return Self::point(first);
        }
        let along = (b - a) * (1.0 / length);
        let straight = samples.iter().all(|&p| {
            let offset = p - a;
            (along.x * offset.y - along.y * offset.x).abs() <= COLLAPSED
        });
        if !straight {
            return self;
        }
        // Keep the direction of the source where its ends are the ends of the line.
        if distance(self.ends[0], b) < distance(self.ends[0], a) {
            Self::line(b, a)
        } else {
            Self::line(a, b)
        }
    }

    fn samples(&self) -> Vec<Vec2> {
        if self.segments.is_empty() {
            return vec![self.ends[0]];
        }
        let mut points: Vec<Vec2> = Vec::new();
        for segment in &self.segments {
            let steps = match segment {
                Seg2::Line { .. } => 1,
                Seg2::Arc { sweep, .. } => ((sweep.abs() / (PI / 24.0)).ceil() as usize).max(2),
                _ => 8,
            };
            let first = usize::from(!points.is_empty());
            points.extend((first..=steps).map(|i| at(segment, i as f64 / steps as f64)));
        }
        points
    }

    fn into_edge(self, reference: &SketchReference) -> ProjectedEdge {
        let points = self.samples().into_iter().map(|p| [p.x, p.y]).collect();
        ProjectedEdge::reference(
            reference.id.clone(),
            reference.construction,
            self.segments,
            self.approximate,
            self.ends.map(|p| [p.x, p.y]),
            points,
        )
    }
}

fn distance(a: Vec2, b: Vec2) -> f64 {
    (b.x - a.x).hypot(b.y - a.y)
}

fn at(segment: &Seg2, t: f64) -> Vec2 {
    match *segment {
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
            let s = 1.0 - t;
            p0 * (s * s * s) + p1 * (3.0 * s * s * t) + p2 * (3.0 * s * t * t) + p3 * (t * t * t)
        }
        _ => Vec2::new(f64::NAN, f64::NAN),
    }
}

fn project_source(part: Option<&Part>, frame: &Plane, source: &ReferenceSource) -> Option<Image> {
    match source {
        ReferenceSource::Edge { body, edge } => {
            let body = part?.body(*body).ok()?;
            let (record, order) = body.solid.body.to_record().ok()?;
            let index = body.edge_index(&record, edge)?;
            project_edge(&body.solid, &record, &order, index, frame)
        }
        ReferenceSource::Vertex { body, edge, end } => {
            let body = part?.body(*body).ok()?;
            let (record, _) = body.solid.body.to_record().ok()?;
            let index = body.edge_index(&record, edge)?;
            let vertex = record.edges[index].vertices[usize::from(*end)];
            let point = record.vertices[vertex as usize].point.into();
            Some(Image::point(project_point(frame, point)))
        }
        ReferenceSource::Curve { plane, segments } => project_segments(plane, segments, frame),
        ReferenceSource::Point { point } => Some(Image::point(project_point(frame, *point))),
        ReferenceSource::Local { segments } => local_image(segments),
    }
}

fn local_image(segments: &[Seg2]) -> Option<Image> {
    let ends = [at(segments.first()?, 0.0), at(segments.last()?, 1.0)];
    let image = Image {
        segments: segments.to_vec(),
        ends,
        approximate: false,
    };
    let finite = image
        .samples()
        .iter()
        .chain(&ends)
        .all(|point| point.x.is_finite() && point.y.is_finite());
    finite.then(|| image.collapsed())
}

fn project_vector(frame: &Plane, vector: Vec3) -> Vec2 {
    Vec2::new(dot(frame.x, vector), dot(frame.y, vector))
}

fn project_point(frame: &Plane, point: Vec3) -> Vec2 {
    project_vector(frame, point - frame.origin)
}

fn project_segments(plane: &Plane, segments: &[Seg2], frame: &Plane) -> Option<Image> {
    let point = |p: Vec2| project_point(frame, plane.origin + plane.x * p.x + plane.y * p.y);
    let mut result = Vec::new();
    for segment in segments {
        match *segment {
            Seg2::Line { a, b } => result.push(Seg2::Line {
                a: point(a),
                b: point(b),
            }),
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => result.extend(conic(
                point(center),
                project_vector(frame, plane.x * radius),
                project_vector(frame, plane.y * radius),
                start,
                sweep,
            )),
            Seg2::Cubic { p0, p1, p2, p3 } => result.push(Seg2::Cubic {
                p0: point(p0),
                p1: point(p1),
                p2: point(p2),
                p3: point(p3),
            }),
            _ => return None,
        }
    }
    let ends = [at(result.first()?, 0.0), at(result.last()?, 1.0)];
    Some(
        Image {
            segments: result,
            ends,
            approximate: false,
        }
        .collapsed(),
    )
}

/// The image of a circle or an ellipse: `center + u cos t + v sin t`.
fn conic(center: Vec2, u: Vec2, v: Vec2, start: f64, sweep: f64) -> Vec<Seg2> {
    let point = |t: f64| center + u * t.cos() + v * t.sin();
    let (dot2, area) = (u.x * v.x + u.y * v.y, u.x * v.y - u.y * v.x);
    let (a, b) = (u.x.hypot(u.y), v.x.hypot(v.y));
    let size = a.max(b);
    if (a - b).abs() <= 1e-9 * size && dot2.abs() <= 1e-9 * size * size {
        let first = point(start) - center;
        return vec![Seg2::Arc {
            center,
            radius: a,
            start: first.y.atan2(first.x),
            sweep: sweep * area.signum(),
        }];
    }
    if area.abs() <= COLLAPSED * size {
        // Seen edge-on, the curve covers a line that can reach past its own ends.
        let along = if a >= b { u } else { v } * (1.0 / size.max(f64::MIN_POSITIVE));
        let turn = (v.x * along.x + v.y * along.y).atan2(u.x * along.x + u.y * along.y);
        let mut stops = vec![0.0];
        let first = ((turn - start) * sweep.signum()).rem_euclid(PI);
        stops.extend(
            [first, first + PI]
                .into_iter()
                .filter(|&t| t > 0.0 && t < sweep.abs()),
        );
        stops.push(sweep.abs());
        return stops
            .windows(2)
            .map(|pair| Seg2::Line {
                a: point(start + sweep.signum() * pair[0]),
                b: point(start + sweep.signum() * pair[1]),
            })
            .collect();
    }
    // Cubics this short stay within 4e-7 of the radius.
    let count = (sweep.abs() / FRAC_PI_6 - 1e-9).ceil().max(1.0) as usize;
    let step = sweep / count as f64;
    let handle = 4.0 / 3.0 * (step / 4.0).tan();
    let tangent = |t: f64| v * t.cos() - u * t.sin();
    (0..count)
        .map(|i| {
            let (t0, t1) = (start + step * i as f64, start + step * (i + 1) as f64);
            let (p0, p3) = (point(t0), point(t1));
            Seg2::Cubic {
                p0,
                p1: p0 + tangent(t0) * handle,
                p2: p3 - tangent(t1) * handle,
                p3,
            }
        })
        .collect()
}

fn project_edge(
    solid: &Solid,
    record: &Brep,
    order: &Order,
    index: usize,
    frame: &Plane,
) -> Option<Image> {
    let edge = &record.edges[index];
    if let Some([a, b]) = straight_edge_points(record, edge) {
        return Some(Image::line(project_point(frame, a), project_point(frame, b)).collapsed());
    }
    let ends = edge
        .vertices
        .map(|vertex| project_point(frame, record.vertices[vertex as usize].point.into()));
    let curve = solidcore_convert::curve(edge.nurbs.as_deref().unwrap_or(&edge.curve))
        .ok()
        .and_then(|curve| CurveEval::new(&curve).ok());
    let exact = || {
        let pieces = planar_edges(&solid.body, order, frame, &[index])
            .ok()?
            .pieces;
        let segments = pieces
            .into_iter()
            .next()??
            .into_iter()
            .map(editable_segments)
            .collect::<Option<Vec<_>>>()?;
        Some(segments.into_iter().flatten().collect::<Vec<_>>())
    };
    let image = |segments: Vec<Seg2>, approximate| {
        (!segments.is_empty()).then(|| {
            Image {
                segments,
                ends,
                approximate,
            }
            .collapsed()
        })
    };
    curve
        .as_ref()
        .and_then(|curve| project_conic(edge, curve, frame))
        .or_else(exact)
        .or_else(|| fit_edge(edge, curve.as_ref()?, frame))
        .and_then(|segments| image(segments, false))
        .or_else(|| {
            let mesh = solid.mesh().ok()?;
            let points: Vec<_> = mesh
                .edges
                .get(index)?
                .iter()
                .map(|&p| project_point(frame, p))
                .collect();
            let segments = points
                .windows(2)
                .filter(|pair| pair[0] != pair[1])
                .map(|pair| Seg2::Line {
                    a: pair[0],
                    b: pair[1],
                })
                .collect();
            image(segments, true)
        })
}

fn project_conic(edge: &Edge, curve: &CurveEval, frame: &Plane) -> Option<Vec<Seg2>> {
    let (axes, radii) = match &edge.curve {
        Curve::Circle { frame, radius } => (frame, [*radius; 2]),
        Curve::Ellipse { frame, radii } => (frame, *radii),
        _ => return None,
    };
    let (origin, x, y): (Vec3, Vec3, Vec3) =
        (axes.origin.into(), axes.x_axis.into(), axes.y_axis.into());
    // The edge can be parameterised on its NURBS form, so read the angles off its points.
    let angle = |t: f64| {
        let offset = record_vec3(curve.point(t)?) - origin;
        Some((dot(offset, y) / radii[1]).atan2(dot(offset, x) / radii[0]))
    };
    let [a, b] = edge.interval;
    let start = angle(a)?;
    let turn = |t: f64| Some((angle(t)? - start).rem_euclid(TAU));
    let sweep = if edge.vertices[0] == edge.vertices[1] {
        if turn(a + (b - a) / 4.0)? < PI {
            TAU
        } else {
            -TAU
        }
    } else {
        let (middle, end) = (turn(a.midpoint(b))?, turn(b)?);
        if middle < end { end } else { end - TAU }
    };
    Some(conic(
        project_point(frame, origin),
        project_vector(frame, x * radii[0]),
        project_vector(frame, y * radii[1]),
        start,
        sweep,
    ))
}

/// Cubic Hermite spans, halved until they follow the projected curve.
fn fit_edge(edge: &Edge, curve: &CurveEval, frame: &Plane) -> Option<Vec<Seg2>> {
    type Sample = (f64, Vec2, Vec2);
    let sample = |t: f64| -> Option<Sample> {
        let (point, tangent) = curve.derivs(t)?;
        Some((
            t,
            project_point(frame, record_vec3(point)),
            project_vector(frame, record_vec3(tangent)),
        ))
    };
    let [a, b] = edge.interval;
    if !(a < b) {
        return None;
    }
    let mut knots = vec![a];
    if let Curve::Spline { knots: all, .. } | Curve::RationalSpline { knots: all, .. } =
        edge.nurbs.as_deref().unwrap_or(&edge.curve)
    {
        // Each knot can break the smoothness a cubic has inside it.
        for &knot in all {
            if knot > knots[knots.len() - 1] + 1e-9 * (b - a) && knot < b - 1e-9 * (b - a) {
                knots.push(knot);
            }
        }
    } else {
        knots.extend([0.25, 0.5, 0.75].map(|t| a + (b - a) * t));
    }
    knots.push(b);
    let mut pending: Vec<(Sample, u8)> = Vec::new();
    for &knot in knots[1..].iter().rev() {
        pending.push((sample(knot)?, 0));
    }
    let mut left = sample(a)?;
    let mut segments = Vec::new();
    while let Some(&(right, depth)) = pending.last() {
        let step = right.0 - left.0;
        let segment = Seg2::Cubic {
            p0: left.1,
            p1: left.1 + left.2 * (step / 3.0),
            p2: right.1 - right.2 * (step / 3.0),
            p3: right.1,
        };
        let mut follows = true;
        for i in 1..6 {
            let t = i as f64 / 6.0;
            let on_curve = project_point(frame, record_vec3(curve.point(left.0 + step * t)?));
            follows &= distance(at(&segment, t), on_curve) <= FIT_TOLERANCE;
        }
        if follows {
            segments.push(segment);
            left = right;
            pending.pop();
        } else if depth == MAX_FIT_DEPTH {
            return None;
        } else {
            pending.last_mut()?.1 = depth + 1;
            pending.push((sample(left.0 + step / 2.0)?, depth + 1));
        }
    }
    Some(segments)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Step;
    use serde_json::{Value, json};

    const XY: &str = r#"{"origin":[0,0,0],"x_dir":[1,0,0],"y_dir":[0,1,0]}"#;

    fn part(shape: Value) -> Part {
        let step: Step = serde_json::from_value(json!({
            "kind": "primitive", "id": 1, "point": [0, 0, 0], "shape": shape,
            "operation": "new", "plane": { "axis": "XY", "offset": 0 }
        }))
        .unwrap();
        Part::build(vec![step]).unwrap()
    }

    fn plane(origin: [f64; 3], x: [f64; 3], y: [f64; 3]) -> Plane {
        Plane {
            origin: origin.into(),
            x: x.into(),
            y: y.into(),
        }
    }

    /// Every named edge of the part, projected, with its points in space.
    fn project_all(part: &Part, frame: &Plane) -> Vec<(Image, Vec<Vec3>)> {
        let body = part.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let mesh = body.solid.mesh().unwrap();
        body.edge_keys(&record)
            .into_iter()
            .enumerate()
            .filter_map(|(index, key)| Some((index, key?)))
            .map(|(index, edge)| {
                let source = ReferenceSource::Edge { body: 1, edge };
                (
                    project_source(Some(part), frame, &source).unwrap(),
                    mesh.edges[index].clone(),
                )
            })
            .collect()
    }

    /// The projected curve passes the projection of every point of the edge.
    fn assert_follows(image: &Image, points: &[Vec3], frame: &Plane, tolerance: f64) {
        for &point in points {
            let target = project_point(frame, point);
            let nearest = image
                .segments
                .iter()
                .flat_map(|segment| (0..=20_000).map(move |i| at(segment, i as f64 / 20_000.0)))
                .map(|p| distance(p, target))
                .fold(f64::INFINITY, f64::min);
            assert!(nearest < tolerance, "{nearest} from the edge");
        }
    }

    #[test]
    fn curves_of_the_sketch_plane_stay_as_they_are() {
        let request: SketchProjectionRequest = serde_json::from_value(json!({
            "plane": serde_json::from_str::<Value>(r#"{"origin":[1,2,3],"x_dir":[0,1,0],"y_dir":[0,0,1]}"#).unwrap(),
            "references": [
                { "id": "circle", "kind": "local",
                  "segments": [{ "type": "arc", "center": [4, 5], "radius": 2, "start": 0, "sweep": std::f64::consts::TAU }] },
                { "id": "empty", "kind": "local", "segments": [] },
                { "id": "line", "kind": "local", "construction": true,
                  "segments": [{ "type": "line", "a": [0, 1], "b": [7, 1] }] }
            ]
        }))
        .unwrap();
        // No body is needed: the curves do not come from one.
        let edges = project_sketch(None, &request).unwrap().edges;
        assert_eq!(edges.len(), 2);
        let value = serde_json::to_value(&edges).unwrap();
        assert_eq!(value[0]["key"], "circle");
        assert_eq!(value[0]["segments"][0]["center"], json!([4.0, 5.0]));
        assert_eq!(value[0]["segments"][0]["radius"], json!(2.0));
        assert_eq!(value[1]["vertices"], json!([[0.0, 1.0], [7.0, 1.0]]));
    }

    #[test]
    fn straight_edges_become_lines_and_points() {
        let part = part(json!({ "type": "box", "length": 10, "width": 20, "height": 30 }));
        let images = project_all(
            &part,
            &plane([0.0, 0.0, 50.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        );
        assert_eq!(images.len(), 12);
        let (lines, points): (Vec<_>, Vec<_>) = images
            .iter()
            .partition(|(image, _)| !image.segments.is_empty());
        assert_eq!((lines.len(), points.len()), (8, 4));
        assert!(
            lines
                .iter()
                .all(|(image, _)| matches!(image.segments[..], [Seg2::Line { .. }]))
        );
    }

    #[test]
    fn circles_become_circles_lines_or_smooth_curves() {
        let part = part(json!({ "type": "cylinder", "diameter": 8, "height": 30 }));
        let flat = plane([0.0; 3], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
        for (image, _) in project_all(&part, &flat) {
            let [Seg2::Arc { radius, sweep, .. }] = image.segments[..] else {
                panic!("{:?}", image.segments);
            };
            assert!((radius - 4.0).abs() < 1e-9 && (sweep.abs() - TAU).abs() < 1e-9);
        }
        let side = plane([0.0; 3], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
        for (image, _) in project_all(&part, &side) {
            let [Seg2::Line { a, b }] = image.segments[..] else {
                panic!("{:?}", image.segments);
            };
            assert!((distance(a, b) - 8.0).abs() < 1e-9);
        }
        let tilted = plane([1.0, 2.0, 3.0], [1.0, 0.0, 0.0], [0.0, 0.6, 0.8]);
        for (image, points) in project_all(&part, &tilted) {
            assert!(image.segments.len() == 12 && !image.approximate);
            assert_follows(&image, &points, &tilted, 1e-3);
        }
    }

    #[test]
    fn arcs_keep_their_ends_and_turn() {
        let quarter =
            json!([{ "type": "arc", "center": [1, 0], "radius": 2, "start": 0.5, "sweep": -1.5 }]);
        let segments: Vec<Seg2> = serde_json::from_value(quarter).unwrap();
        let xy: Plane = serde_json::from_str(XY).unwrap();
        // The same plane seen from behind: the arc turns the other way round.
        let behind = plane([0.0; 3], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
        let image = project_segments(&xy, &segments, &behind).unwrap();
        let [Seg2::Arc { sweep, .. }] = image.segments[..] else {
            panic!("{:?}", image.segments);
        };
        assert!((sweep - 1.5).abs() < 1e-12);
        for t in [0.0, 0.4, 1.0] {
            let (source, projected) = (at(&segments[0], t), at(&image.segments[0], t));
            assert!((source.x + projected.x).hypot(source.y - projected.y) < 1e-12);
        }
        // Edge-on, the arc reaches past its start to the far side of the circle.
        let side = plane([0.0; 3], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]);
        let image = project_segments(&xy, &segments, &side).unwrap();
        let [Seg2::Line { a, b }] = image.segments[..] else {
            panic!("{:?}", image.segments);
        };
        assert!((a.x.max(b.x) - 3.0).abs() < 1e-9);
    }

    #[test]
    fn curves_between_cylinders_are_smooth() {
        let drill: Step = serde_json::from_value(json!({
            "kind": "primitive", "id": 2, "point": [0, -20, 0], "operation": "cut", "target": 1,
            "shape": { "type": "cylinder", "diameter": 6, "height": 40 },
            "plane": { "axis": "XZ", "offset": 0 }
        }))
        .unwrap();
        let base: Step = serde_json::from_value(json!({
            "kind": "primitive", "id": 1, "point": [0, 0, -20], "operation": "new",
            "shape": { "type": "cylinder", "diameter": 10, "height": 40 },
            "plane": { "axis": "XY", "offset": 0 }
        }))
        .unwrap();
        let part = Part::build(vec![base, drill]).unwrap();
        let frame = plane([0.0; 3], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]);
        let images = project_all(&part, &frame);
        assert!(images.len() > 2);
        for (image, points) in images {
            assert!(!image.approximate, "{:?}", image.segments);
            assert!(image.segments.len() < 120, "{}", image.segments.len());
            if image.segments.is_empty() {
                continue; // A straight edge along the view.
            }
            assert_follows(&image, &points, &frame, 2e-3);
        }
    }

    #[test]
    fn requests_extend_the_face_and_skip_missing_references() {
        let part = part(json!({ "type": "box", "length": 10, "width": 20, "height": 30 }));
        let edge =
            json!({ "faces": [{ "feature": 1, "role": "end" }, { "feature": 1, "role": "side" }] });
        let body = part.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let key = body
            .edge_keys(&record)
            .into_iter()
            .flatten()
            .next()
            .unwrap();
        let references = json!([
            { "id": "Ref-1", "kind": "edge", "body": 1, "edge": key, "construction": true },
            { "id": "Ref-2", "kind": "vertex", "body": 1, "edge": key, "end": true },
            { "id": "Ref-3", "kind": "edge", "body": 1, "edge": edge },
            { "id": "Ref-4", "kind": "edge", "body": 7, "edge": key },
            { "id": "Ref-5", "kind": "point", "point": [1, 2, 3] },
        ]);
        let project = |part: Option<&Part>, value: Value| {
            let request = serde_json::from_value(value).unwrap();
            project_sketch(part, &request)
                .map(|projection| serde_json::to_value(projection.edges).unwrap())
        };
        let keys = |edges: &Value| -> Vec<String> {
            edges
                .as_array()
                .unwrap()
                .iter()
                .filter(|edge| edge["reference"] == true)
                .map(|edge| edge["key"].as_str().unwrap().into())
                .collect()
        };

        let face = project(
            Some(&part),
            json!({ "feature": 1, "role": "end", "references": references }),
        )
        .unwrap();
        assert_eq!(face.as_array().unwrap().len(), 4 + 3);
        assert_eq!(keys(&face), ["Ref-1", "Ref-2", "Ref-5"]);
        assert_eq!(face[4]["construction"], true);
        assert_eq!(face[5]["segments"], json!([]));
        // Without references the result is what older callers read.
        let plain = project(Some(&part), json!({ "feature": 1, "role": "end" })).unwrap();
        assert!(plain[0].get("reference").is_none());

        let xy: Value = serde_json::from_str(XY).unwrap();
        let empty = project(None, json!({ "plane": xy, "references": references })).unwrap();
        assert_eq!(keys(&empty), ["Ref-5"]);
        assert_eq!(empty[0]["points"], json!([[1.0, 2.0]]));
        assert!(project(None, json!({ "feature": 1, "role": "end" })).is_err());
    }
}
