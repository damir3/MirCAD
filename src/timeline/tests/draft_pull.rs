use solidcore_record::brep::Surface;
use solidcore_record::{Loop2, Region2, Seg2, Vec2, Vec3};

use crate::draft::{DraftNeutralPlane, DraftStep};
use crate::timeline::Part;
use crate::timeline::math::{cross, dot};
use crate::timeline::steps::{DatumAxis, FaceKey, FacePick, PullStep, Step};

use super::{new_solid, rectangle};

#[test]
fn drafts_about_the_last_faces_neutral_hinge_and_updates_its_reference() {
    let blank = || new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0);
    let mut part = Part::build(vec![blank()]).unwrap();
    let target = part.body(1).unwrap();
    let keys = target.face_keys();
    let wall = |axis: Vec3| {
        target
            .face_axes
            .iter()
            .enumerate()
            .find_map(|(i, item)| {
                let item = item.as_ref()?;
                (item.planar && dot(item.direction, axis) > 0.99)
                    .then(|| keys[i].clone())
                    .flatten()
            })
            .unwrap()
    };
    let right = wall(Vec3::X);
    let back = wall(Vec3::Y);
    let top = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let mut step = DraftStep {
        id: 2,
        target: 1,
        faces: vec![back, right.clone()],
        neutral_plane: DraftNeutralPlane::Face {
            body: 1,
            face: top.clone(),
        },
        angle: 0.0,
        tangent_chain: true,
    };
    let input = part.draft_input(&step).unwrap();
    assert_eq!(input.indices.len(), 2);
    assert!((input.frame.origin[0] - 20.0).abs() < 1e-6);
    assert!((input.frame.origin[2] - 10.0).abs() < 1e-6);
    assert!(input.frame.radial[0].abs() < 1e-6 && input.frame.radial[2] > 0.999);
    assert!(input.frame.axis[1] > 0.999);

    step.faces.remove(0);
    for angle in [10.0_f64, -10.0] {
        step.angle = angle;
        let input = part.draft_input(&step).unwrap();
        let (body, _) = Part::draft_body(input, &step).unwrap();
        let expected = 2000.0 + 500.0 * angle.to_radians().tan();
        assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
    }
    step.angle = -10.0;
    part.apply_step(Step::Draft(step)).unwrap();
    let projection = part.face_projection(&right).unwrap();
    let normal = cross(projection.frame.x, projection.frame.y);
    assert!((normal.z + 10.0_f64.to_radians().sin()).abs() < 1e-6);

    let second = DraftStep {
        id: 3,
        target: 1,
        faces: vec![right.clone()],
        neutral_plane: DraftNeutralPlane::Face { body: 1, face: top },
        angle: -7.0,
        tangent_chain: true,
    };
    let input = part.draft_input(&second).unwrap();
    let original_hinge = [20.0, 5.0, 10.0];
    for (actual, expected) in input.frame.origin.into_iter().zip(original_hinge) {
        assert!((actual - expected).abs() < 1e-6);
    }
    assert!((dot(Vec3::from(input.frame.radial), normal)).abs() < 1e-6);
    assert!(input.frame.axis[1] > 0.999);
    part.apply_step(Step::Draft(second)).unwrap();
    let angle = -17.0_f64.to_radians();
    let expected = 2000.0 + 500.0 * angle.tan();
    assert!((part.body(1).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
    let projection = part.face_projection(&right).unwrap();
    assert!((cross(projection.frame.x, projection.frame.y).z - angle.sin()).abs() < 1e-6);
}

#[test]
fn drafts_a_cylindrical_wall_about_its_circle_on_the_datum() {
    let part = Part::build(vec![new_solid(
        1,
        Region2 {
            outer: Loop2::circle(Vec2::ZERO, 10.0),
            holes: vec![],
        },
        12.0,
    )])
    .unwrap();
    let target = part.body(1).unwrap();
    let index = target
        .face_axes
        .iter()
        .position(|axis| axis.as_ref().is_some_and(|axis| !axis.planar))
        .unwrap();
    let step = DraftStep {
        id: 2,
        target: 1,
        faces: vec![target.face_keys()[index].clone().unwrap()],
        neutral_plane: DraftNeutralPlane::Datum {
            axis: DatumAxis::Xy,
        },
        angle: -8.0,
        tangent_chain: false,
    };
    let input = part.draft_input(&step).unwrap();
    let [x, y, z] = input.frame.origin;
    assert!((x.hypot(y) - 10.0).abs() < 1e-6 && z.abs() < 1e-6);
    let (body, _) = Part::draft_body(input, &step).unwrap();
    let r = 10.0 + 12.0 * step.angle.to_radians().tan();
    let expected = std::f64::consts::PI * 4.0 * (100.0 + 10.0 * r + r * r);
    assert!((body.solid.volume().unwrap() - expected).abs() < 1e-3);
}

#[test]
fn draft_tangent_chain_rotates_smooth_planar_and_cylindrical_walls_together() {
    use std::f64::consts::{FRAC_PI_2, PI};
    let outer = Loop2 {
        segs: vec![
            Seg2::Line {
                a: Vec2::new(0.0, 0.0),
                b: Vec2::new(20.0, 0.0),
            },
            Seg2::Arc {
                center: Vec2::new(20.0, 5.0),
                radius: 5.0,
                start: -FRAC_PI_2,
                sweep: PI,
            },
            Seg2::Line {
                a: Vec2::new(20.0, 10.0),
                b: Vec2::new(0.0, 10.0),
            },
            Seg2::Arc {
                center: Vec2::new(0.0, 5.0),
                radius: 5.0,
                start: FRAC_PI_2,
                sweep: PI,
            },
        ],
    };
    let part = Part::build(vec![new_solid(
        1,
        Region2 {
            outer,
            holes: vec![],
        },
        10.0,
    )])
    .unwrap();
    let target = part.body(1).unwrap();
    let wall = target
        .face_axes
        .iter()
        .position(|axis| {
            axis.as_ref()
                .is_some_and(|axis| axis.planar && axis.direction.y < -0.99)
        })
        .unwrap();
    let mut step = DraftStep {
        id: 2,
        target: 1,
        faces: vec![target.face_keys()[wall].clone().unwrap()],
        neutral_plane: DraftNeutralPlane::Datum {
            axis: DatumAxis::Xy,
        },
        angle: -5.0,
        tangent_chain: false,
    };
    assert_eq!(part.draft_input(&step).unwrap().indices, [wall]);
    step.tangent_chain = true;
    let input = part.draft_input(&step).unwrap();
    assert_eq!(input.indices.len(), 4);
    let (result, _) = Part::draft_body(input, &step).unwrap();
    let r = 5.0 + 10.0 * step.angle.to_radians().tan();
    let expected = 200.0 * (5.0 + r) + 10.0 * PI / 3.0 * (25.0 + 5.0 * r + r * r);
    assert!((result.solid.volume().unwrap() - expected).abs() < 1e-3);
}

#[test]
fn pulls_planar_faces_outward_inward_and_updates_support_plane() {
    let base = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0)]).unwrap();
    let top_key = FaceKey {
        feature: 1,
        role: "end".into(),
        place: Default::default(),
    };
    let frame = base
        .pull_frame(&[FacePick {
            body: 1,
            face: top_key.clone(),
        }])
        .unwrap()
        .expect("pull frame on top face");
    assert!((frame.origin[0] - 10.0).abs() < 1e-3);
    assert!((frame.origin[1] - 5.0).abs() < 1e-3);
    assert!((frame.origin[2] - 10.0).abs() < 1e-3);
    assert!((frame.normal[2] - 1.0).abs() < 1e-6);

    let preview = base
        .pull(&PullStep {
            id: 2,
            faces: vec![FacePick {
                body: 1,
                face: top_key.clone(),
            }],
            distance: 5.0,
        })
        .unwrap()
        .expect("pull preview");
    assert_eq!(preview.len(), 1);
    assert_eq!(preview[0].moved_faces.len(), 1);
    assert!(preview[0].face_map.iter().all(|entry| entry.is_some()));

    let pulled_out = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0),
        Step::Pull(PullStep {
            id: 2,
            faces: vec![FacePick {
                body: 1,
                face: top_key.clone(),
            }],
            distance: 5.0,
        }),
    ])
    .unwrap();
    let vol_out = pulled_out.body(1).unwrap().solid.volume().unwrap();
    assert!((vol_out - 3000.0).abs() < 1e-2, "vol_out={vol_out}");
    let proj = pulled_out.face_projection(&top_key).unwrap();
    assert!(
        (proj.frame.origin.z - 15.0).abs() < 1e-5,
        "moved face projection origin.z={}",
        proj.frame.origin.z
    );

    let pulled_in = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0),
        Step::Pull(PullStep {
            id: 2,
            faces: vec![FacePick {
                body: 1,
                face: top_key,
            }],
            distance: -4.0,
        }),
    ])
    .unwrap();
    let vol_in = pulled_in.body(1).unwrap().solid.volume().unwrap();
    assert!((vol_in - 1200.0).abs() < 1e-2, "vol_in={vol_in}");
}

#[test]
fn pulls_cylindrical_wall_and_computes_surface_frame() {
    let circle = Region2 {
        outer: Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(0.0, 0.0),
                radius: 10.0,
                start: 0.0,
                sweep: std::f64::consts::TAU,
            }],
        },
        holes: vec![],
    };
    let base = Part::build(vec![new_solid(1, circle.clone(), 20.0)]).unwrap();
    let body = base.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let keys = body.face_keys();
    let cyl_idx = record
        .faces
        .iter()
        .position(|f| matches!(f.surface, Surface::Cylinder { .. }))
        .expect("cylinder wall face");
    let cyl_key = keys[cyl_idx].clone().expect("cylinder face key");

    let frame = base
        .pull_frame(&[FacePick {
            body: 1,
            face: cyl_key.clone(),
        }])
        .unwrap()
        .expect("pull frame on cylinder wall");
    let radial = frame.origin[0].hypot(frame.origin[1]);
    assert!(
        (radial - 10.0).abs() < 1e-3,
        "origin on cylinder r={radial}"
    );
    assert!(
        (frame.origin[2] - 10.0).abs() < 1e-2,
        "origin at mid-height z={}",
        frame.origin[2]
    );
    let radial_dot =
        (frame.origin[0] * frame.normal[0] + frame.origin[1] * frame.normal[1]) / radial;
    assert!(
        radial_dot > 0.999 && frame.normal[2].abs() < 1e-5,
        "normal should point radially outward: {:?}",
        frame.normal
    );

    let pulled = Part::build(vec![
        new_solid(1, circle, 20.0),
        Step::Pull(PullStep {
            id: 2,
            faces: vec![FacePick {
                body: 1,
                face: cyl_key,
            }],
            distance: 3.0,
        }),
    ])
    .unwrap();
    let vol = pulled.body(1).unwrap().solid.volume().unwrap();
    let expected = std::f64::consts::PI * 13.0 * 13.0 * 20.0;
    assert!(
        (vol - expected).abs() < 1.0,
        "vol={vol}, expected={expected}"
    );
}
