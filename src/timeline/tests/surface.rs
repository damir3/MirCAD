//! Surfaces: open bodies, and names of their open edges that outlast changes to the model.

use solidcore_ops::Body;
use solidcore_ops::history::{Made, recorded_into};
use solidcore_ops::sweep::{Curve, DraftCorner, extrude, planar_faces};
use solidcore_ops::trim::trim_sheet;
use solidcore_record::brep::{Brep, Curve as EdgeCurve};
use solidcore_record::{Plane, Vec3};

use super::{new_solid, rectangle};
use crate::PrimitiveShape;
use crate::primitive::PrimitiveStep;
use crate::timeline::naming::{finish_body, finish_surface};
use crate::timeline::steps::{DatumAxis, DatumPlane, Operation, ProfilePlane, Step};
use crate::timeline::{BodyKind, EdgeKey, FaceKey, ModelBody, Part, open_edges};

type Point = [f64; 2];

fn line(start: [f64; 3], end: [f64; 3]) -> Curve {
    Curve::Line { start, end }
}

/// The walls `height` tall over an open chain of points.
fn walls(points: &[Point], height: f64) -> Body {
    crate::model::enable_kernel_fixes();
    let curves: Vec<_> = points
        .windows(2)
        .map(|pair| line([pair[0][0], pair[0][1], 0.0], [pair[1][0], pair[1][1], 0.0]))
        .collect();
    extrude(
        &curves,
        [0.0, 0.0, 1.0],
        height,
        0.0,
        DraftCorner::Tangent,
        false,
    )
    .unwrap()
}

/// [`walls`] as surface 1 of operation 1, each wall named by its line and each open edge by
/// where it is on the wall.
fn surface(points: &[Point], names: &[&str], height: f64) -> ModelBody {
    let at = |[x, y]: Point, z: f64| Vec3::new(x, y, z);
    let mut faces = Vec::new();
    let mut borders = Vec::new();
    for (pair, name) in points.windows(2).zip(names) {
        let along = at(pair[1], 0.0) - at(pair[0], 0.0);
        faces.push((
            format!("side:{name}"),
            Plane {
                origin: at(pair[0], 0.0),
                x: along * (1.0 / along.x.hypot(along.y)),
                y: Vec3::Z,
            },
        ));
        let middle = at(pair[0], 0.0) + along * 0.5;
        borders.push(("start".into(), middle));
        borders.push(("end".into(), middle + Vec3::Z * height));
    }
    borders.push(("first".into(), at(points[0], height / 2.0)));
    borders.push(("last".into(), at(points[points.len() - 1], height / 2.0)));
    finish_surface(1, walls(points, height), None, 1, &faces, &borders).unwrap()
}

fn border(line: &str, border: &str) -> EdgeKey {
    EdgeKey::Border {
        face: FaceKey {
            feature: 1,
            role: format!("side:{line}"),
        },
        border: border.into(),
    }
}

fn record(body: &ModelBody) -> Brep {
    body.solid.body.to_record().unwrap().0
}

/// The ends of the straight edge `key` names, in ascending order.
fn ends(body: &ModelBody, key: &EdgeKey) -> [[f64; 3]; 2] {
    let record = record(body);
    let index = body
        .edge_index(&record, key)
        .unwrap_or_else(|| panic!("no edge is named {key:?}"));
    let edge = &record.edges[index];
    assert!(matches!(edge.curve, EdgeCurve::Line { .. }));
    let mut ends = edge.vertices.map(|vertex| {
        let point = Vec3::from(record.vertices[vertex as usize].point);
        [point.x, point.y, point.z].map(|value| (value * 1e6).round() / 1e6 + 0.0)
    });
    ends.sort_by(|a, b| a.partial_cmp(b).unwrap());
    ends
}

fn assert_unique_names(body: &ModelBody) {
    let record = record(body);
    let keys = body.edge_keys(&record);
    for index in open_edges(&record) {
        let key = keys[index].as_ref().expect("an open edge has no name");
        assert_eq!(body.edge_index(&record, key), Some(index), "{key:?}");
        assert_eq!(
            keys.iter().flatten().filter(|other| *other == key).count(),
            1
        );
    }
}

#[test]
fn an_open_edge_keeps_its_name_when_the_surface_changes_size() {
    for (width, depth, height) in [(10.0, 10.0, 20.0), (35.0, 4.0, 7.5)] {
        let points = [[0.0, 0.0], [width, 0.0], [width, depth]];
        let body = surface(&points, &["Line-1", "Line-2"], height);
        let record = record(&body);
        assert_eq!(BodyKind::of(&record), BodyKind::Surface);
        assert_eq!(open_edges(&record).len(), 6);
        assert_unique_names(&body);
        for (key, expected) in [
            (
                border("Line-1", "start"),
                [[0.0, 0.0, 0.0], [width, 0.0, 0.0]],
            ),
            (
                border("Line-1", "end"),
                [[0.0, 0.0, height], [width, 0.0, height]],
            ),
            (
                border("Line-1", "first"),
                [[0.0, 0.0, 0.0], [0.0, 0.0, height]],
            ),
            (
                border("Line-2", "last"),
                [[width, depth, 0.0], [width, depth, height]],
            ),
        ] {
            assert_eq!(ends(&body, &key), expected, "{key:?}");
        }
        // The edge the two walls share is named by them, as on a solid.
        assert!(body.edge_keys(&record).iter().flatten().any(|key| {
            matches!(key, EdgeKey::Faces { faces: [a, b] }
                if a.role == "side:Line-1" && b.role == "side:Line-2")
        }));
    }
}

#[test]
fn an_open_edge_keeps_its_name_when_the_profile_gains_a_line() {
    let before = surface(
        &[[0.0, 0.0], [10.0, 0.0], [10.0, 10.0]],
        &["Line-1", "Line-2"],
        20.0,
    );
    let after = surface(
        &[[-5.0, 5.0], [0.0, 0.0], [10.0, 0.0], [10.0, 10.0]],
        &["Line-3", "Line-1", "Line-2"],
        20.0,
    );
    for name in ["start", "end"] {
        for line in ["Line-1", "Line-2"] {
            let key = border(line, name);
            assert_eq!(ends(&before, &key), ends(&after, &key));
        }
    }
    let last = border("Line-2", "last");
    assert_eq!(ends(&before, &last), ends(&after, &last));
    // The free end moved to the new wall, so the old wall no longer has it.
    let first = border("Line-1", "first");
    assert_eq!(after.edge_index(&record(&after), &first), None);
}

#[test]
fn open_edges_without_a_source_are_named_by_the_topology() {
    let build = |size: f64| {
        let body = walls(&[[0.0, 0.0], [size, 0.0], [size, size]], 5.0);
        finish_surface(1, body, None, 1, &[], &[]).unwrap()
    };
    let (small, large) = (build(10.0), build(25.0));
    assert_unique_names(&small);
    let keys = small.edge_keys(&record(&small));
    assert_eq!(keys, large.edge_keys(&record(&large)));
    assert!(
        open_edges(&record(&small))
            .into_iter()
            .all(|index| matches!(keys[index], Some(EdgeKey::Topology { feature: 1, .. })))
    );
}

#[test]
fn a_point_on_two_open_edges_names_neither() {
    let body = walls(&[[0.0, 0.0], [10.0, 0.0]], 5.0);
    let borders = [("corner".to_string(), Vec3::ZERO)];
    let body = finish_surface(1, body, None, 1, &[], &borders).unwrap();
    assert!(body.border_names.iter().all(Option::is_none));
}

#[test]
fn trimming_keeps_the_names_of_the_open_edges_it_leaves() {
    let base = surface(
        &[[0.0, 0.0], [10.0, 0.0], [10.0, 10.0]],
        &["Line-1", "Line-2"],
        20.0,
    );
    let (_, order) = base.solid.body.to_record().unwrap();
    let cutter = extrude(
        &[line([4.0, -5.0, -5.0], [4.0, 5.0, -5.0])],
        [0.0, 0.0, 1.0],
        40.0,
        0.0,
        DraftCorner::Tangent,
        false,
    )
    .unwrap();
    let (body, history) = recorded_into(&base.solid.body, &order, Made::Plain, || {
        trim_sheet(&base.solid.body, &cutter, &[[8.0, 0.0, 10.0]])
    })
    .unwrap();
    let trimmed = finish_surface(1, body, Some((&base, &history)), 2, &[], &[]).unwrap();

    assert_unique_names(&trimmed);
    assert_eq!(
        ends(&trimmed, &border("Line-1", "start")),
        [[4.0, 0.0, 0.0], [10.0, 0.0, 0.0]]
    );
    let last = border("Line-2", "last");
    assert_eq!(ends(&trimmed, &last), ends(&base, &last));
    // The old free end is gone, and the new one does not take its name.
    let record = record(&trimmed);
    assert_eq!(
        trimmed.edge_index(&record, &border("Line-1", "first")),
        None
    );
    assert_eq!(open_edges(&record).len(), 6);
}

#[test]
fn moving_a_surface_keeps_its_names_and_kind() {
    let base = surface(
        &[[0.0, 0.0], [10.0, 0.0], [10.0, 10.0]],
        &["Line-1", "Line-2"],
        20.0,
    );
    let matrix = solidcore_ops::affine::translation([5.0, 0.0, 1.0]).unwrap();
    let moved = base.move_body(2, None, &matrix, true).unwrap();
    assert_eq!(BodyKind::of(&record(&moved)), BodyKind::Surface);
    assert_eq!(
        ends(&moved, &border("Line-1", "start")),
        [[5.0, 0.0, 1.0], [15.0, 0.0, 1.0]]
    );
    assert_unique_names(&moved);

    let copy = base.move_body(2, Some(0), &matrix, true).unwrap();
    assert_unique_names(&copy);
    let keys = copy.edge_keys(&record(&copy));
    let borders = keys.iter().flatten().filter_map(|key| match key {
        EdgeKey::Border { face, border } => Some((face.feature, border.as_str())),
        _ => None,
    });
    let mut borders: Vec<_> = borders.collect();
    borders.sort_unstable();
    assert_eq!(
        borders,
        ["end", "end", "first", "last", "start", "start"].map(|name| (2, name))
    );
}

#[test]
fn only_a_step_that_makes_surfaces_accepts_one() {
    let points = [[0.0, 0.0], [10.0, 0.0]];
    let refused = |result: Result<ModelBody, String>| result.err().expect("should be refused");
    let error = refused(finish_body(1, walls(&points, 5.0), None, 1, &[]));
    assert!(error.contains("one connected solid"), "{error}");

    let mut part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 4.0, 3.0), 2.0)]).unwrap();
    let solid = part.bodies.remove(0).solid.body;
    let error = refused(finish_surface(1, solid, None, 1, &[], &[]));
    assert!(error.contains("one connected surface"), "{error}");

    let square = |x: f64| {
        let corners = [
            [x, 0.0, 0.0],
            [x + 5.0, 0.0, 0.0],
            [x + 5.0, 5.0, 0.0],
            [x, 5.0, 0.0],
        ];
        (0..4).map(move |i| line(corners[i], corners[(i + 1) % 4]))
    };
    let apart: Vec<_> = square(0.0).chain(square(20.0)).collect();
    let apart = planar_faces(&apart).unwrap();
    assert_eq!(apart.to_record().unwrap().0.faces.len(), 2);
    let error = refused(finish_surface(1, apart, None, 1, &[], &[]));
    assert!(error.contains("one connected surface"), "{error}");
}

#[test]
fn solids_have_no_open_edges() {
    for shape in [
        PrimitiveShape::Box {
            length: 10.0,
            width: 8.0,
            height: 6.0,
        },
        PrimitiveShape::Cylinder {
            diameter: 10.0,
            height: 6.0,
        },
        PrimitiveShape::Cone {
            diameter: 10.0,
            top_diameter: 0.0,
            height: 6.0,
        },
        PrimitiveShape::Sphere { radius: 5.0 },
        PrimitiveShape::Torus {
            major_radius: 10.0,
            minor_radius: 2.0,
        },
    ] {
        let part = Part::build(vec![Step::Primitive(PrimitiveStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: 0.0,
                z_up: false,
            })),
            point: Vec3::ZERO,
            plane_point: None,
            point_offset: 0.0,
            operation: Operation::New,
            target: None,
            shape,
        })])
        .unwrap();
        let body = &part.bodies[0];
        let record = record(body);
        assert_eq!(BodyKind::of(&record), BodyKind::Solid);
        assert!(open_edges(&record).is_empty());
        // Seams and poles have no name, as before surfaces were added.
        for (edge, key) in record.edges.iter().zip(body.edge_keys(&record)) {
            let seam = matches!(edge.uses.as_slice(), [a, b] if a.face == b.face);
            assert_eq!(key.is_none(), seam);
            assert!(!matches!(key, Some(EdgeKey::Border { .. })));
        }
    }
}

#[test]
fn edge_names_are_read_as_they_are_written() {
    for (key, json) in [
        (
            border("Line-1", "start"),
            r#"{"face":{"feature":1,"role":"side:Line-1"},"border":"start"}"#,
        ),
        (
            EdgeKey::Faces {
                faces: ["end", "side:Line-1"].map(|role| FaceKey {
                    feature: 1,
                    role: role.into(),
                }),
            },
            r#"{"faces":[{"feature":1,"role":"end"},{"feature":1,"role":"side:Line-1"}]}"#,
        ),
        (
            EdgeKey::Topology {
                feature: 3,
                signature: "0123456789abcdef".into(),
                index: 4,
            },
            r#"{"feature":3,"signature":"0123456789abcdef","index":4}"#,
        ),
    ] {
        assert_eq!(serde_json::to_string(&key).unwrap(), json);
        assert_eq!(serde_json::from_str::<EdgeKey>(json).unwrap(), key);
    }
}
