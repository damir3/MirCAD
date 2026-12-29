use solidcore_record::{Loop2, Region2, Vec2};

use crate::chamfer::{ChamferCornerType, ChamferParameters};
use crate::fillet::{FilletCornerType, FilletParameters};
use crate::shell::ShellParameters;
use crate::timeline::Part;
use crate::timeline::profile::Side;
use crate::timeline::steps::{
    ChamferStep, EdgeKey, ExtrusionExtents, ExtrusionStep, FaceKey, FilletEdge, FilletStep,
    Operation, ShellStep, Step,
};

use super::new_solid;

#[test]
fn joins_extrusion_from_shelled_floor_with_spline_corner() {
    let points = [
        Vec2::new(0.0, -4.7304664121535184e-8),
        Vec2::new(100.0, -8.754641206621576e-8),
        Vec2::new(100.0, 79.99999988541877),
        Vec2::new(0.0, 79.99999987589469),
    ];
    let profile = Region2 {
        outer: Loop2::polygon(&points),
        holes: vec![],
    };
    let Step::Extrusion(mut base) = new_solid(2, profile, 20.0) else {
        unreachable!()
    };
    base.sides = (0..points.len())
        .map(|i| Side {
            id: format!("Line-{}", i + 1),
            a: points[i],
            b: points[(i + 1) % points.len()],
        })
        .collect();
    let corner = |a: u32, b: u32| FilletEdge {
        body: 2,
        edge: EdgeKey::Faces {
            faces: [a, b].map(|side| FaceKey {
                feature: 2,
                role: format!("side:Line-{side}"),
                place: Default::default(),
            }),
        },
    };
    let floor = FaceKey {
        feature: 5,
        role: "axis:plane:14".into(),
        place: Default::default(),
    };
    let part = Part::build(vec![
        Step::Extrusion(base),
        Step::Chamfer(ChamferStep {
            id: 3,
            edges: vec![corner(1, 4), corner(2, 3)],
            parameters: ChamferParameters::EqualDistance { distance: 10.0 },
            tangent_chain: true,
            corner_type: ChamferCornerType::Miter,
        }),
        Step::Fillet(FilletStep {
            id: 4,
            edges: vec![corner(3, 4), corner(1, 2)],
            parameters: FilletParameters::Constant { radius: 10.0 },
            tangent_chain: true,
            corner_type: FilletCornerType::RollingBall,
        }),
        Step::Shell(ShellStep {
            id: 5,
            target: 2,
            faces: vec![FaceKey {
                feature: 2,
                role: "end".into(),
                place: Default::default(),
            }],
            parameters: ShellParameters {
                direction: crate::shell::ShellDirection::Inside,
                inside_thickness: 6.0,
                outside_thickness: 2.0,
                tangent_chain: true,
            },
        }),
    ])
    .unwrap();

    // The shell rim is 14 mm above the floor. Test below, flush, and above it.
    for (depth, expected_volume) in [
        (10.0, 133_401.297),
        (14.0, 157_141.593),
        (15.0, 163_076.666),
        (30.0, 252_102.774),
    ] {
        let bodies = part
            .extrude(ExtrusionStep {
                id: 9,
                support: Some(floor.clone()),
                plane: None,
                profile: None,
                profiles: vec![],
                faces: vec![floor.clone()],
                depth,
                taper_angle: 0.0,
                extents: ExtrusionExtents::default(),
                operation: Operation::Join,
                target: Some(2),
                reverse: false,
                sides: vec![],
                circular_sides: vec![],
                curve_sides: vec![],
            })
            .unwrap_or_else(|error| panic!("depth={depth}: {error}"));
        let [body] = bodies.as_slice() else {
            panic!("depth={depth}: expected one joined body")
        };
        assert_eq!(body.id, 2);
        assert!(body.solid.body.is_manifold_solid().unwrap());
        let volume = body.solid.volume().unwrap();
        assert!(
            (volume - expected_volume).abs() < 0.01,
            "depth={depth}, volume={volume}"
        );
    }
}
