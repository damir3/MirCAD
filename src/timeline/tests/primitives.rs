use solidcore_record::{Plane, Vec3};

use crate::primitive::{self, PrimitiveStep};
use crate::timeline::Part;
use crate::timeline::steps::{FaceKey, Operation, ProfilePlane, Step};

#[test]
fn primitive_box_is_centered_on_its_point_in_the_profile_frame() {
    let plane = Plane {
        origin: Vec3::new(1.0, 5.0, 2.0),
        x: Vec3::Z,
        y: Vec3::X,
    };
    let part = Part::build(vec![Step::Primitive(PrimitiveStep {
        id: 1,
        support: None,
        plane: Some(ProfilePlane::Frame(plane)),
        point: Vec3::ZERO,
        plane_point: Some(Vec3::new(4.0, 7.0, 2.0)),
        point_offset: 0.0,
        shape: primitive::PrimitiveShape::Box {
            length: 2.0,
            width: 3.0,
            height: 4.0,
        },
        operation: Operation::New,
        target: None,
    })])
    .unwrap();
    let (min, max) = part.body(1).unwrap().solid.body.bounds().unwrap();
    assert_eq!(min, [6.5, 7.0, 5.0]);
    assert_eq!(max, [9.5, 11.0, 7.0]);
}

#[test]
fn primitive_uses_its_reference_point_and_combines_with_the_target() {
    use crate::primitive::PrimitiveShape;

    let base = || {
        Step::Primitive(PrimitiveStep {
            id: 1,
            support: None,
            plane: Some(ProfilePlane::Frame(Plane::XY)),
            point: Vec3::new(10.0, 10.0, 0.0),
            plane_point: None,
            point_offset: 0.0,
            shape: PrimitiveShape::Box {
                length: 20.0,
                width: 20.0,
                height: 10.0,
            },
            operation: Operation::New,
            target: None,
        })
    };
    let sphere = |operation, z, point_offset| {
        Step::Primitive(PrimitiveStep {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default(),
            }),
            plane: None,
            point: Vec3::new(10.0, 10.0, z),
            plane_point: None,
            point_offset,
            shape: PrimitiveShape::Sphere { radius: 5.0 },
            operation,
            target: (!matches!(operation, Operation::New)).then_some(1),
        })
    };
    let floating = Part::build(vec![base(), sphere(Operation::New, 21.0, 2.0)]).unwrap();
    let (min, max) = floating.body(2).unwrap().solid.body.bounds().unwrap();
    assert!((min[2] - 18.0).abs() < 1e-8);
    assert!((max[2] - 28.0).abs() < 1e-8);

    let half_sphere = 2.0 * std::f64::consts::PI * 125.0 / 3.0;
    for (operation, expected) in [
        (Operation::Join, 4000.0 + half_sphere),
        (Operation::Cut, 4000.0 - half_sphere),
        (Operation::Intersect, half_sphere),
    ] {
        let part = Part::build(vec![base(), sphere(operation, 12.0, -2.0)]).unwrap();
        let volume = part.body(1).unwrap().solid.volume().unwrap();
        assert!((volume - expected).abs() < 1e-3, "volume = {volume}");
    }
}
