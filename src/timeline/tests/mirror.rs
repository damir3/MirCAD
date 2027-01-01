use solidcore_record::{Loop2, Plane, Region2, Vec2, Vec3};

use crate::mirror::{MirrorOperation, MirrorPlane, MirrorStep};
use crate::pattern::PatternObject;
use crate::timeline::combine::split_body_id;
use crate::timeline::naming::surface_plane;
use crate::timeline::steps::{
    DatumAxis, DatumPlane, ExtrusionExtents, ExtrusionStep, Operation, ProfilePlane, Step,
};
use crate::timeline::{MISSING_PATTERN_REFERENCE, Part};

use super::{new_solid, rectangle};

#[test]
fn mirror_new_body_across_datum_plane() {
    let base = new_solid(1, rectangle(10.0, 0.0, 20.0, 10.0), 10.0);
    let mirror = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 2,
        bodies: vec![1],
        plane: MirrorPlane::Datum {
            axis: DatumAxis::Yz,
        },
        operation: MirrorOperation::New,
        target: None,
        source_names: false,
    });
    let part = Part::build(vec![base, mirror]).unwrap();
    assert_eq!(part.bodies.len(), 2);
    let orig = part.body(1).unwrap();
    let copy = part.body(2).unwrap();
    let (min, max) = copy.solid.body.bounds().unwrap();
    assert!((min[0] - (-30.0)).abs() < 1e-4, "min={min:?}");
    assert!((max[0] - (-10.0)).abs() < 1e-4, "max={max:?}");
    assert!((min[1] - 0.0).abs() < 1e-4);
    assert!((max[1] - 10.0).abs() < 1e-4);
    assert!((min[2] - 0.0).abs() < 1e-4);
    assert!((max[2] - 10.0).abs() < 1e-4);
    assert!((orig.solid.volume().unwrap() - copy.solid.volume().unwrap()).abs() < 1e-3);
    assert!(copy.solid.mesh().is_ok());
    assert!(copy.face_keys().iter().all(|key| key.is_some()));
    // The copy remembers its source, so it keeps that body's material.
    assert_eq!(part.split_sources.get(&2), Some(&1));
}

#[test]
fn mirror_join_across_own_planar_face() {
    let base = new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0);
    let built = Part::build(vec![base]).unwrap();
    let body = built.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let face_keys = body.face_keys();
    // Pick the +X planar face (x = 20).
    let plus_x_face = record
        .faces
        .iter()
        .enumerate()
        .find_map(|(i, face)| {
            let (origin, normal) = surface_plane(&face.surface)?;
            (normal.x.abs() > 0.9 && (origin.x - 20.0).abs() < 1e-4)
                .then(|| face_keys[i].clone().unwrap())
        })
        .expect("+X face");
    let base_vol = body.solid.volume().unwrap();

    let base2 = new_solid(1, rectangle(0.0, 0.0, 20.0, 10.0), 10.0);
    let mirror = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 2,
        bodies: vec![1],
        plane: MirrorPlane::Face {
            body: 1,
            face: plus_x_face,
        },
        operation: MirrorOperation::Join,
        target: None,
        source_names: false,
    });
    let part = Part::build(vec![base2, mirror]).unwrap();
    assert_eq!(part.bodies.len(), 1);
    let joined = part.body(1).unwrap();
    let (min, max) = joined.solid.body.bounds().unwrap();
    assert!((min[0] - 0.0).abs() < 1e-4, "min={min:?}");
    assert!((max[0] - 40.0).abs() < 1e-4, "max={max:?}");
    assert!((joined.solid.volume().unwrap() - base_vol * 2.0).abs() < 1e-2);
    assert!(joined.solid.mesh().is_ok());
}

#[test]
fn mirror_multiple_bodies_across_custom_plane() {
    let b1 = new_solid(1, rectangle(5.0, 0.0, 10.0, 10.0), 10.0);
    let b2 = new_solid(2, rectangle(5.0, 20.0, 10.0, 10.0), 10.0);
    let mirror = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 3,
        bodies: vec![1, 2],
        plane: MirrorPlane::Frame {
            plane: ProfilePlane::Frame(Plane {
                origin: Vec3::new(0.0, 0.0, 0.0),
                x: Vec3::new(0.0, 1.0, 0.0),
                y: Vec3::new(0.0, 0.0, 1.0),
            }),
        },
        operation: MirrorOperation::New,
        target: None,
        source_names: false,
    });
    let part = Part::build(vec![b1, b2, mirror]).unwrap();
    assert_eq!(part.bodies.len(), 4);
    let m1 = part.body(3).unwrap();
    let m2 = part.body(split_body_id(3, 3, 1)).unwrap();
    assert!((m1.solid.body.bounds().unwrap().0[0] - (-15.0)).abs() < 1e-4);
    assert!((m2.solid.body.bounds().unwrap().0[1] - 20.0).abs() < 1e-4);
}

#[test]
fn mirror_join_non_touching_errors_and_touching_other_body_joins() {
    let b1 = new_solid(1, rectangle(10.0, 0.0, 10.0, 10.0), 10.0);
    let fail = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 2,
        bodies: vec![1],
        plane: MirrorPlane::Datum {
            axis: DatumAxis::Yz,
        },
        operation: MirrorOperation::Join,
        target: None,
        source_names: false,
    });
    let err = Part::build(vec![b1, fail]).err().expect("should fail");
    assert!(err.contains("does not touch"), "unexpected error: {err}");

    // Now add a central plate covering x in [-25, 25], and a separate lug at x in [10, 20], z in [10, 20]
    // Mirror the lug across YZ with Join -> joins onto the central plate (body 1).
    let plate = new_solid(1, rectangle(-25.0, -5.0, 50.0, 20.0), 10.0);
    let lug = Step::Extrusion(ExtrusionStep {
        id: 2,
        support: None,
        plane: Some(ProfilePlane::Datum(DatumPlane {
            axis: DatumAxis::Xy,
            offset: 10.0,
            z_up: false,
        })),
        profile: Some(rectangle(10.0, 0.0, 10.0, 10.0)),
        profiles: vec![],
        faces: vec![],
        depth: 10.0,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    });
    let mirror = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 3,
        bodies: vec![2],
        plane: MirrorPlane::Datum {
            axis: DatumAxis::Yz,
        },
        operation: MirrorOperation::Join,
        target: None,
        source_names: false,
    });
    let part = Part::build(vec![plate, lug, mirror]).unwrap();
    assert_eq!(part.bodies.len(), 2);
    let plate_body = part.body(1).unwrap();
    let (_, max) = plate_body.solid.body.bounds().unwrap();
    assert!(
        (max[2] - 20.0).abs() < 1e-4,
        "plate should now include mirrored lug: max={max:?}"
    );
}

#[test]
fn mirror_curved_body_and_overlapping_join() {
    // Box with a circular hole mirrored across a tilted plane and a plane overlapping it.
    let profile = Region2 {
        outer: rectangle(5.0, 0.0, 20.0, 10.0).outer,
        holes: vec![Loop2::circle(Vec2::new(15.0, 5.0), 3.0)],
    };
    let base = new_solid(1, profile, 10.0);
    let mirror_new = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 2,
        bodies: vec![1],
        plane: MirrorPlane::Datum {
            axis: DatumAxis::Yz,
        },
        operation: MirrorOperation::New,
        target: None,
        source_names: false,
    });
    let part = Part::build(vec![base, mirror_new]).unwrap();
    let copy = part.body(2).unwrap();
    assert!(copy.solid.mesh().is_ok());
    assert!(
        (part.body(1).unwrap().solid.volume().unwrap() - copy.solid.volume().unwrap()).abs() < 1e-2
    );

    // Overlapping join: box x in [-5, 15], mirrored across YZ (x = 0) -> x in [-15, 15].
    let overlapping = new_solid(1, rectangle(-5.0, 0.0, 20.0, 10.0), 10.0);
    let mirror_join = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 2,
        bodies: vec![1],
        plane: MirrorPlane::Datum {
            axis: DatumAxis::Yz,
        },
        operation: MirrorOperation::Join,
        target: None,
        source_names: false,
    });
    let part = Part::build(vec![overlapping, mirror_join]).unwrap();
    assert_eq!(part.bodies.len(), 1);
    let (min, max) = part.body(1).unwrap().solid.body.bounds().unwrap();
    assert!((min[0] - (-15.0)).abs() < 1e-4, "min={min:?}");
    assert!((max[0] - 15.0).abs() < 1e-4, "max={max:?}");
}

#[test]
fn mirror_cut_and_intersect_operations() {
    // Self-overlap cut: box x in [-5, 15] mirrored across YZ (x = 0) -> mirror is [-15, 5],
    // subtracting mirror leaves x in [5, 15].
    let base_cut = new_solid(1, rectangle(-5.0, 0.0, 20.0, 10.0), 10.0);
    let mirror_cut = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 2,
        bodies: vec![1],
        plane: MirrorPlane::Datum {
            axis: DatumAxis::Yz,
        },
        operation: MirrorOperation::Cut,
        target: None,
        source_names: false,
    });
    let cut_part = Part::build(vec![base_cut, mirror_cut]).unwrap();
    assert_eq!(cut_part.bodies.len(), 1);
    let (min, max) = cut_part.body(1).unwrap().solid.body.bounds().unwrap();
    assert!((min[0] - 5.0).abs() < 1e-4, "cut min={min:?}");
    assert!((max[0] - 15.0).abs() < 1e-4, "cut max={max:?}");
    assert!((cut_part.body(1).unwrap().solid.volume().unwrap() - 1000.0).abs() < 1e-2);

    // Self-overlap intersect: box x in [-5, 15] mirrored across YZ (x = 0) -> intersection is [-5, 5].
    let base_int = new_solid(1, rectangle(-5.0, 0.0, 20.0, 10.0), 10.0);
    let mirror_int = Step::Mirror(MirrorStep {
        object: PatternObject::Bodies,
        faces: vec![],
        features: vec![],
        id: 2,
        bodies: vec![1],
        plane: MirrorPlane::Datum {
            axis: DatumAxis::Yz,
        },
        operation: MirrorOperation::Intersect,
        target: None,
        source_names: false,
    });
    let int_part = Part::build(vec![base_int, mirror_int]).unwrap();
    assert_eq!(int_part.bodies.len(), 1);
    let (min, max) = int_part.body(1).unwrap().solid.body.bounds().unwrap();
    assert!((min[0] - (-5.0)).abs() < 1e-4, "intersect min={min:?}");
    assert!((max[0] - 5.0).abs() < 1e-4, "intersect max={max:?}");
    assert!((int_part.body(1).unwrap().solid.volume().unwrap() - 1000.0).abs() < 1e-2);

    // Tool mirrored onto another body: plate x in [-25, 25], pin x in [10, 15], z in [0, 10]
    // Mirror pin across YZ with Cut -> subtracts pocket x in [-15, -10] from plate.
    let plate = new_solid(1, rectangle(-25.0, 0.0, 50.0, 20.0), 10.0);
    let pin = new_solid(2, rectangle(10.0, 5.0, 5.0, 10.0), 10.0);
    let plate_vol = Part::build(vec![new_solid(1, rectangle(-25.0, 0.0, 50.0, 20.0), 10.0)])
        .unwrap()
        .body(1)
        .unwrap()
        .solid
        .volume()
        .unwrap();
    let cut_plate = Part::build(vec![
        plate,
        pin,
        Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 3,
            bodies: vec![2],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::Cut,
            target: Some(1),
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(cut_plate.bodies.len(), 2);
    assert!(
        (cut_plate.body(1).unwrap().solid.volume().unwrap() - (plate_vol - 500.0)).abs() < 1e-2
    );

    // Face-touching only (zero volume overlap) must report an intersection error for Cut / Intersect.
    let touching = new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0);
    let err = Part::build(vec![
        touching,
        Step::Mirror(MirrorStep {
            object: PatternObject::Bodies,
            faces: vec![],
            features: vec![],
            id: 2,
            bodies: vec![1],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: MirrorOperation::Cut,
            target: Some(1),
            source_names: false,
        }),
    ])
    .err()
    .expect("touching-only cut should error");
    assert!(
        err.contains("does not intersect"),
        "unexpected error: {err}"
    );
}

#[test]
fn mirror_feature_copies_keep_body_ids_and_reject_partial_references() {
    let base = Part::build(vec![
        new_solid(1, rectangle(2.0, 0.0, 3.0, 4.0), 5.0),
        new_solid(2, rectangle(8.0, 0.0, 3.0, 4.0), 5.0),
    ])
    .unwrap();
    let mirror = |features| {
        base.mirror(&MirrorStep {
            id: 3,
            object: PatternObject::Features,
            features,
            bodies: vec![],
            faces: vec![],
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: Operation::New,
            target: None,
            source_names: false,
        })
    };
    let result = mirror(vec![1, 2]).unwrap();
    assert!(result.updated.is_empty());
    assert_eq!(result.created.len(), 2);
    assert_eq!(result.created[0].id, 3);
    assert_eq!(result.created[1].id, split_body_id(3, 3, 1));
    assert!((result.created[0].solid.body.bounds().unwrap().0[0] + 5.0).abs() < 1e-6);
    assert_eq!(
        mirror(vec![1, 42]).err().unwrap(),
        MISSING_PATTERN_REFERENCE
    );
    assert!(mirror(vec![1, 1]).is_err());
}
