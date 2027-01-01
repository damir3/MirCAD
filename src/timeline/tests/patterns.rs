use solidcore_record::brep::Surface;
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use crate::mirror::{MirrorPlane, MirrorStep};
use crate::pattern::{
    self as pattern_tool, CircularAxis, CircularPatternStep, GlobalAxis, PathPatternStep,
    PatternAxis, PatternObject, RectangularPatternStep,
};
use crate::timeline::Part;
use crate::timeline::combine::split_body_id;
use crate::timeline::naming::surface_plane;
use crate::timeline::steps::{
    DatumAxis, ExtrusionExtents, ExtrusionStep, FaceKey, FacePick, Operation, Step, SweepPathItem,
};

use super::{new_solid, rectangle};

#[test]
fn rectangular_pattern_bodies_grid_symmetric_suppression_and_zero_spacing() {
    // 1D pattern when spacing2 = 0 (quantity2 = 3 should collapse to 1).
    let base = new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0);
    let pat_1d = Step::RectangularPattern(RectangularPatternStep {
        features: vec![],
        id: 2,
        object: PatternObject::Bodies,
        bodies: vec![1],
        faces: vec![],
        axis1: Some(PatternAxis::Global {
            axis: GlobalAxis::X,
        }),
        axis2: None,
        direction1: pattern_tool::PatternDirection::OneDirection,
        quantity1: 3,
        spacing1: 20.0,
        direction2: pattern_tool::PatternDirection::OneDirection,
        quantity2: 3,
        spacing2: 0.0,
        suppression: false,
        suppressed_indices: vec![],
        operation: Operation::New,
        target: None,
        source_names: false,
    });
    let part = Part::build(vec![base, pat_1d]).unwrap();
    // Original + 2 copies = 3 bodies total.
    assert_eq!(part.bodies.len(), 3);
    let c1 = part.body(2).unwrap().solid.body.bounds().unwrap();
    let c2 = part
        .body(split_body_id(2, 2, 1))
        .unwrap()
        .solid
        .body
        .bounds()
        .unwrap();
    assert!((c1.0[0] - 20.0).abs() < 1e-4);
    assert!((c2.0[0] - 40.0).abs() < 1e-4);
    // Every copy remembers its source, so it keeps that body's material.
    assert_eq!(part.split_sources.get(&2), Some(&1));
    assert_eq!(part.split_sources.get(&split_body_id(2, 2, 1)), Some(&1));

    // 2D symmetric pattern (3 x 2 = 6 total, 5 copies) with one copy suppressed -> 4 copies + 1 original = 5 bodies.
    let base2 = new_solid(1, rectangle(0.0, 0.0, 5.0, 5.0), 5.0);
    let pat_2d = Step::RectangularPattern(RectangularPatternStep {
        features: vec![],
        id: 2,
        object: PatternObject::Bodies,
        bodies: vec![1],
        faces: vec![],
        axis1: None, // defaults to X
        axis2: None, // defaults to Y (perpendicular)
        direction1: pattern_tool::PatternDirection::Symmetric,
        quantity1: 3, // offsets: 0, +15, -15
        spacing1: 15.0,
        direction2: pattern_tool::PatternDirection::OneDirection,
        quantity2: 2, // offsets: 0, +20
        spacing2: 20.0,
        suppression: true,
        suppressed_indices: vec![2 * 1000 + 1], // suppress (i=2, j=1) => (-15, +20)
        operation: Operation::New,
        target: None,
        source_names: false,
    });
    let part2 = Part::build(vec![base2, pat_2d]).unwrap();
    assert_eq!(part2.bodies.len(), 5);
    let xs: Vec<f64> = part2
        .bodies
        .iter()
        .map(|b| b.solid.body.bounds().unwrap().0[0])
        .collect();
    assert!(xs.iter().any(|&x| (x - (-15.0)).abs() < 1e-4), "xs={xs:?}");
    assert!(xs.iter().any(|&x| (x - 15.0).abs() < 1e-4), "xs={xs:?}");
}

#[test]
fn rectangular_pattern_bodies_join_cut_and_intersect() {
    // Join chained touching bricks: [0..10] patterned by +10 qty=3 -> single solid [0..30].
    let brick = new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0);
    let pat_join = Step::RectangularPattern(RectangularPatternStep {
        features: vec![],
        id: 2,
        object: PatternObject::Bodies,
        bodies: vec![1],
        faces: vec![],
        axis1: Some(PatternAxis::Global {
            axis: GlobalAxis::X,
        }),
        axis2: None,
        direction1: pattern_tool::PatternDirection::OneDirection,
        quantity1: 3,
        spacing1: 10.0,
        direction2: pattern_tool::PatternDirection::OneDirection,
        quantity2: 1,
        spacing2: 0.0,
        suppression: false,
        suppressed_indices: vec![],
        operation: Operation::Join,
        target: Some(1),
        source_names: false,
    });
    let joined = Part::build(vec![brick, pat_join]).unwrap();
    assert_eq!(joined.bodies.len(), 1);
    let (min, max) = joined.body(1).unwrap().solid.body.bounds().unwrap();
    assert!((min[0] - 0.0).abs() < 1e-4);
    assert!((max[0] - 30.0).abs() < 1e-4);
    assert!((joined.body(1).unwrap().solid.volume().unwrap() - 3000.0).abs() < 1e-2);

    // Cut patterned pins out of a plate: plate [0..60, 0..20, 0..10], pin [5..10, 5..15, 0..10]
    // Pattern pin along X spacing=20 qty=3 -> cuts all 3 pockets at [5..10], [25..30], and [45..50] from plate.
    let make_plate = || new_solid(1, rectangle(0.0, 0.0, 60.0, 20.0), 10.0);
    let make_pin = || new_solid(2, rectangle(5.0, 5.0, 5.0, 10.0), 10.0);
    let run_on_plate = |operation| {
        Part::build(vec![
            make_plate(),
            make_pin(),
            Step::RectangularPattern(RectangularPatternStep {
                features: vec![],
                id: 3,
                object: PatternObject::Bodies,
                bodies: vec![2],
                faces: vec![],
                axis1: Some(PatternAxis::Global {
                    axis: GlobalAxis::X,
                }),
                axis2: None,
                direction1: pattern_tool::PatternDirection::OneDirection,
                quantity1: 3,
                spacing1: 20.0,
                direction2: pattern_tool::PatternDirection::OneDirection,
                quantity2: 1,
                spacing2: 0.0,
                suppression: false,
                suppressed_indices: vec![],
                operation,
                target: Some(1),
                source_names: false,
            }),
        ])
        .unwrap()
    };
    let cut_part = run_on_plate(Operation::Cut);
    assert_eq!(cut_part.bodies.len(), 2);
    // Plate volume: 12000 - 3 * 500 = 10500
    assert!((cut_part.body(1).unwrap().solid.volume().unwrap() - 10500.0).abs() < 1e-1);

    let intersect_part = run_on_plate(Operation::Intersect);
    // 3 intersected pieces + original pin body (id 2).
    assert_eq!(intersect_part.bodies.len(), 4);
    let intersect_vol: f64 = intersect_part
        .bodies
        .iter()
        .filter(|b| b.id != 2)
        .map(|b| b.solid.volume().unwrap())
        .sum();
    assert!((intersect_vol - 1500.0).abs() < 1e-1);

    // Join protruding pins onto the plate: tall pin z=[0..20] adds 500 per pin above the plate.
    let tall_pin = new_solid(2, rectangle(5.0, 5.0, 5.0, 10.0), 20.0);
    let join_part = Part::build(vec![
        make_plate(),
        tall_pin,
        Step::RectangularPattern(RectangularPatternStep {
            features: vec![],
            id: 3,
            object: PatternObject::Bodies,
            bodies: vec![2],
            faces: vec![],
            axis1: Some(PatternAxis::Global {
                axis: GlobalAxis::X,
            }),
            axis2: None,
            direction1: pattern_tool::PatternDirection::OneDirection,
            quantity1: 3,
            spacing1: 20.0,
            direction2: pattern_tool::PatternDirection::OneDirection,
            quantity2: 1,
            spacing2: 0.0,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::Join,
            target: Some(1),
            source_names: false,
        }),
    ])
    .unwrap();
    assert!((join_part.body(1).unwrap().solid.volume().unwrap() - 13500.0).abs() < 1e-1);
}

#[test]
fn rectangular_pattern_faces_holes_and_bosses() {
    // 1. Plate with a single circular through-hole at (15, 15, r=3): pattern the hole wall across X and Y!
    let profile = Region2 {
        outer: rectangle(0.0, 0.0, 80.0, 60.0).outer,
        holes: vec![Loop2::circle(Vec2::new(15.0, 15.0), 3.0)],
    };
    let built = Part::build(vec![new_solid(1, profile.clone(), 10.0)]).unwrap();
    let body = built.body(1).unwrap();
    let (record, _) = body.solid.body.to_record().unwrap();
    let face_keys = body.face_keys();
    let hole_face = record
        .faces
        .iter()
        .enumerate()
        .find_map(|(i, face)| {
            matches!(face.surface, Surface::Cylinder { .. }).then(|| face_keys[i].clone().unwrap())
        })
        .expect("hole cylinder face");
    let vol_one_hole = body.solid.volume().unwrap();
    let hole_vol = std::f64::consts::PI * 9.0 * 10.0;

    let patterned_holes = Part::build(vec![
        new_solid(1, profile, 10.0),
        Step::RectangularPattern(RectangularPatternStep {
            features: vec![],
            id: 2,
            object: PatternObject::Faces,
            bodies: vec![],
            faces: vec![FacePick {
                body: 1,
                face: hole_face,
            }],
            axis1: Some(PatternAxis::Global {
                axis: GlobalAxis::X,
            }),
            axis2: Some(PatternAxis::Global {
                axis: GlobalAxis::Y,
            }),
            direction1: pattern_tool::PatternDirection::OneDirection,
            quantity1: 3,
            spacing1: 20.0,
            direction2: pattern_tool::PatternDirection::OneDirection,
            quantity2: 2,
            spacing2: 25.0,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(patterned_holes.bodies.len(), 1);
    // 5 additional holes subtracted!
    let vol_six_holes = patterned_holes.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (vol_six_holes - (vol_one_hole - 5.0 * hole_vol)).abs() < 1.0,
        "expected {}, got {vol_six_holes}",
        vol_one_hole - 5.0 * hole_vol
    );

    // 2. Plate with a cylindrical boss on top: pattern the boss faces (cylinder + top cap)!
    let plate_step = new_solid(1, rectangle(0.0, 0.0, 80.0, 30.0), 10.0);
    let boss_step = Step::Extrusion(ExtrusionStep {
        id: 2,
        support: Some(FaceKey {
            feature: 1,
            role: "end".into(),
            place: Default::default(),
        }),
        plane: None,
        profile: Some(Region2 {
            outer: Loop2::circle(Vec2::new(15.0, 15.0), 4.0),
            holes: vec![],
        }),
        profiles: vec![],
        faces: vec![],
        depth: 8.0,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Join,
        target: Some(1),
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    });
    let with_boss = Part::build(vec![plate_step, boss_step]).unwrap();
    let boss_body = with_boss.body(1).unwrap();
    let (boss_rec, _) = boss_body.solid.body.to_record().unwrap();
    let boss_keys = boss_body.face_keys();
    // Select all faces belonging to the boss (feature 2: cylinder side + top cap at z = 18).
    let boss_faces: Vec<FacePick> = boss_rec
        .faces
        .iter()
        .enumerate()
        .filter_map(|(i, face)| {
            let is_boss = matches!(face.surface, Surface::Cylinder { .. })
                || surface_plane(&face.surface)
                    .is_some_and(|(o, n)| n.z > 0.9 && (o.z - 18.0).abs() < 1e-4);
            is_boss.then(|| FacePick {
                body: 1,
                face: boss_keys[i].clone().unwrap(),
            })
        })
        .collect();
    assert_eq!(boss_faces.len(), 2);
    let vol_one_boss = boss_body.solid.volume().unwrap();
    let boss_vol = std::f64::consts::PI * 16.0 * 8.0;

    let plate_step2 = new_solid(1, rectangle(0.0, 0.0, 80.0, 30.0), 10.0);
    let boss_step2 = Step::Extrusion(ExtrusionStep {
        id: 2,
        support: Some(FaceKey {
            feature: 1,
            role: "end".into(),
            place: Default::default(),
        }),
        plane: None,
        profile: Some(Region2 {
            outer: Loop2::circle(Vec2::new(15.0, 15.0), 4.0),
            holes: vec![],
        }),
        profiles: vec![],
        faces: vec![],
        depth: 8.0,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Join,
        target: Some(1),
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    });
    let patterned_bosses = Part::build(vec![
        plate_step2,
        boss_step2,
        Step::RectangularPattern(RectangularPatternStep {
            features: vec![],
            id: 3,
            object: PatternObject::Faces,
            bodies: vec![],
            faces: boss_faces,
            axis1: Some(PatternAxis::Global {
                axis: GlobalAxis::X,
            }),
            axis2: None,
            direction1: pattern_tool::PatternDirection::OneDirection,
            quantity1: 3,
            spacing1: 20.0,
            direction2: pattern_tool::PatternDirection::OneDirection,
            quantity2: 1,
            spacing2: 0.0,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    let vol_three_bosses = patterned_bosses.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (vol_three_bosses - (vol_one_boss + 2.0 * boss_vol)).abs() < 1.0,
        "expected {}, got {vol_three_bosses}",
        vol_one_boss + 2.0 * boss_vol
    );
}

#[test]
fn circular_pattern_bodies_full_partial_symmetric_and_suppression() {
    let off_center_box = new_solid(1, rectangle(17.0, -3.0, 6.0, 6.0), 6.0);

    // Full 360° with quantity 4 -> 3 copies at 90°, 180°, 270° around Z.
    let full = Part::build(vec![
        off_center_box,
        Step::CircularPattern(CircularPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            axis: CircularAxis::Global {
                axis: GlobalAxis::Z,
            },
            distribution: pattern_tool::CircularDistribution::Full,
            total_angle: 180.0,
            quantity: 4,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(full.bodies.len(), 4);
    let b90 = full.body(2).unwrap().solid.body.bounds().unwrap();
    assert!((b90.0[0] + 3.0).abs() < 1e-2 && (b90.0[1] - 17.0).abs() < 1e-2);
    let b180 = full
        .body(split_body_id(2, 2, 1))
        .unwrap()
        .solid
        .body
        .bounds()
        .unwrap();
    assert!((b180.0[0] + 23.0).abs() < 1e-2 && (b180.0[1] + 3.0).abs() < 1e-2);

    // Symmetric 180° with quantity 3 and k=2 suppressed -> only +90° copy remains.
    let off_center_box2 = new_solid(1, rectangle(17.0, -3.0, 6.0, 6.0), 6.0);
    let sym = Part::build(vec![
        off_center_box2,
        Step::CircularPattern(CircularPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            axis: CircularAxis::Global {
                axis: GlobalAxis::Z,
            },
            distribution: pattern_tool::CircularDistribution::Symmetric,
            total_angle: 180.0,
            quantity: 3,
            suppression: true,
            suppressed_indices: vec![2],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(sym.bodies.len(), 2);
    let kept = sym.body(2).unwrap().solid.body.bounds().unwrap();
    assert!((kept.0[1] - 17.0).abs() < 1e-2);
}

#[test]
fn pattern_and_mirror_features_repeat_cut_and_resolve_cylindrical_axis() {
    let make_disk = || {
        Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2::circle(Vec2::new(0.0, 0.0), 30.0),
                holes: vec![],
            }),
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
        })
    };
    let make_hole = || {
        Step::Extrusion(ExtrusionStep {
            id: 2,
            support: Some(FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default(),
            }),
            plane: None,
            profile: Some(Region2 {
                outer: Loop2::circle(Vec2::new(18.0, 0.0), 3.0),
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 10.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Cut,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })
    };
    let base_part = Part::build(vec![make_disk(), make_hole()]).unwrap();
    let vol_one_hole = base_part.body(1).unwrap().solid.volume().unwrap();
    let disk_cyl_face = base_part
        .body(1)
        .unwrap()
        .face_keys()
        .into_iter()
        .flatten()
        .find(|key| key.feature == 1 && key.role != "start" && key.role != "end")
        .unwrap();
    let hole_vol = std::f64::consts::PI * 9.0 * 10.0;

    let verify_two_holes = |step| {
        let part = Part::build(vec![make_disk(), make_hole(), step]).unwrap();
        assert_eq!(part.bodies.len(), 1);
        let volume = part.body(1).unwrap().solid.volume().unwrap();
        assert!((volume - (vol_one_hole - hole_vol)).abs() < 2.0);
    };
    let hole_face = base_part
        .body(1)
        .unwrap()
        .face_keys()
        .into_iter()
        .flatten()
        .find(|key| key.feature == 2)
        .unwrap();
    for object in [PatternObject::Features, PatternObject::Faces] {
        verify_two_holes(Step::Mirror(MirrorStep {
            id: 3,
            object,
            bodies: vec![],
            faces: if object == PatternObject::Faces {
                vec![FacePick {
                    body: 1,
                    face: hole_face.clone(),
                }]
            } else {
                vec![]
            },
            features: if object == PatternObject::Features {
                vec![2]
            } else {
                vec![]
            },
            plane: MirrorPlane::Datum {
                axis: DatumAxis::Yz,
            },
            operation: Operation::New,
            target: None,
            source_names: false,
        }));
    }
    verify_two_holes(Step::RectangularPattern(
        serde_json::from_value(serde_json::json!({
            "id": 3, "object": "features", "features": [2], "quantity1": 3, "spacing1": -18,
            "suppression": true, "suppressedIndices": [1000]
        }))
        .unwrap(),
    ));
    verify_two_holes(Step::PathPattern(PathPatternStep {
        id: 3,
        object: PatternObject::Features,
        bodies: vec![],
        faces: vec![],
        features: vec![2],
        path: vec![SweepPathItem::Sketch {
            support: None,
            plane: None,
            segments: vec![Seg2::Line {
                a: Vec2::new(18.0, 0.0),
                b: Vec2::new(-18.0, 0.0),
            }],
        }],
        tangent_chain: true,
        quantity: 2,
        spacing: 36.0,
        start_type: pattern_tool::PathStartType::Distance,
        start_distance: 0.0,
        start_fraction: 0.0,
        flip_direction: false,
        distribution: pattern_tool::PatternDirection::OneDirection,
        orientation: pattern_tool::PathOrientation::Identical,
        suppression: false,
        suppressed_indices: vec![],
        operation: Operation::New,
        target: None,
        source_names: false,
    }));

    let patterned = Part::build(vec![
        make_disk(),
        make_hole(),
        Step::CircularPattern(CircularPatternStep {
            id: 3,
            object: PatternObject::Features,
            bodies: vec![],
            faces: vec![],
            features: vec![2],
            axis: CircularAxis::Face {
                body: 1,
                face: disk_cyl_face,
            },
            distribution: pattern_tool::CircularDistribution::Full,
            total_angle: 180.0,
            quantity: 4,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    let vol_four_holes = patterned.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (vol_four_holes - (vol_one_hole - 3.0 * hole_vol)).abs() < 2.0,
        "expected {}, got {vol_four_holes}",
        vol_one_hole - 3.0 * hole_vol
    );
}

#[test]
fn circular_pattern_boolean_operations_include_origin_on_separate_target() {
    let make_disk = || {
        Step::Extrusion(ExtrusionStep {
            id: 1,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2::circle(Vec2::new(0.0, 0.0), 30.0),
                holes: vec![],
            }),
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
        })
    };
    // A tall pin overlapping the disk (z: 0..10) and protruding above (z: 10..20).
    let make_pin = || {
        Step::Extrusion(ExtrusionStep {
            id: 2,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2::circle(Vec2::new(18.0, 0.0), 3.0),
                holes: vec![],
            }),
            profiles: vec![],
            faces: vec![],
            depth: 20.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::New,
            target: None,
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })
    };
    let base = Part::build(vec![make_disk(), make_pin()]).unwrap();
    let disk_vol = base.body(1).unwrap().solid.volume().unwrap();
    let pin_half_vol = std::f64::consts::PI * 9.0 * 10.0;

    let run = |distribution, total_angle, quantity, operation| {
        Part::build(vec![
            make_disk(),
            make_pin(),
            Step::CircularPattern(CircularPatternStep {
                id: 3,
                object: PatternObject::Bodies,
                bodies: vec![2],
                faces: vec![],
                features: vec![],
                axis: CircularAxis::Global {
                    axis: GlobalAxis::Z,
                },
                distribution,
                total_angle,
                quantity,
                suppression: false,
                suppressed_indices: vec![],
                operation,
                target: Some(1),
                source_names: false,
            }),
        ])
        .unwrap()
    };

    let full_cut = run(
        pattern_tool::CircularDistribution::Full,
        180.0,
        4,
        Operation::Cut,
    );
    let full_cut_vol = full_cut.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (full_cut_vol - (disk_vol - 4.0 * pin_half_vol)).abs() < 2.0,
        "full cut expected {}, got {full_cut_vol}",
        disk_vol - 4.0 * pin_half_vol
    );

    let full_join = run(
        pattern_tool::CircularDistribution::Full,
        180.0,
        4,
        Operation::Join,
    );
    let full_join_vol = full_join.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (full_join_vol - (disk_vol + 4.0 * pin_half_vol)).abs() < 2.0,
        "full join expected {}, got {full_join_vol}",
        disk_vol + 4.0 * pin_half_vol
    );

    let full_intersect = run(
        pattern_tool::CircularDistribution::Full,
        180.0,
        4,
        Operation::Intersect,
    );
    // 4 intersected pieces + original pin body (id 2).
    assert_eq!(full_intersect.bodies.len(), 5);
    let intersect_vol: f64 = full_intersect
        .bodies
        .iter()
        .filter(|b| b.id != 2)
        .map(|b| b.solid.volume().unwrap())
        .sum();
    assert!(
        (intersect_vol - 4.0 * pin_half_vol).abs() < 2.0,
        "full intersect expected {}, got {intersect_vol}",
        4.0 * pin_half_vol
    );

    let partial_360_cut = run(
        pattern_tool::CircularDistribution::Partial,
        360.0,
        4,
        Operation::Cut,
    );
    let partial_360_vol = partial_360_cut.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (partial_360_vol - (disk_vol - 3.0 * pin_half_vol)).abs() < 2.0,
        "partial 360 cut expected {}, got {partial_360_vol}",
        disk_vol - 3.0 * pin_half_vol
    );

    let sym_360_cut = run(
        pattern_tool::CircularDistribution::Symmetric,
        360.0,
        3,
        Operation::Cut,
    );
    let sym_360_vol = sym_360_cut.body(1).unwrap().solid.volume().unwrap();
    assert!(
        (sym_360_vol - (disk_vol - 2.0 * pin_half_vol)).abs() < 2.0,
        "symmetric 360 cut expected {}, got {sym_360_vol}",
        disk_vol - 2.0 * pin_half_vol
    );
}

#[test]
fn path_pattern_open_closed_orientation_start_and_booleans() {
    let make_box =
        |id: u32, x: f64, y: f64, w: f64, h: f64, d: f64| new_solid(id, rectangle(x, y, w, h), d);
    let line_path = |x0: f64, x1: f64| {
        vec![SweepPathItem::Sketch {
            support: None,
            plane: None,
            segments: vec![Seg2::Line {
                a: Vec2::new(x0, 0.0),
                b: Vec2::new(x1, 0.0),
            }],
        }]
    };

    // 1. Open straight line [0..50], spacing=10, qty=4, start=0 -> 4 bodies at x=0,10,20,30.
    let basic = Part::build(vec![
        make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
        Step::PathPattern(PathPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            path: line_path(0.0, 50.0),
            tangent_chain: true,
            quantity: 4,
            spacing: 10.0,
            start_type: pattern_tool::PathStartType::Distance,
            start_distance: 0.0,
            start_fraction: 0.0,
            flip_direction: false,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::Identical,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(basic.bodies.len(), 4);
    let mut xs: Vec<f64> = basic
        .bodies
        .iter()
        .map(|b| b.solid.body.bounds().unwrap().0[0])
        .collect();
    xs.sort_by(f64::total_cmp);
    for (got, exp) in xs.iter().zip([0.0, 10.0, 20.0, 30.0]) {
        assert!((got - exp).abs() < 1e-2, "expected {exp}, got {got}");
    }

    // 2. Negative spacing (-10) extrapolates linearly past start of open path (-10, -20, -30).
    let neg = Part::build(vec![
        make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
        Step::PathPattern(PathPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            path: line_path(0.0, 50.0),
            tangent_chain: true,
            quantity: 4,
            spacing: -10.0,
            start_type: pattern_tool::PathStartType::Distance,
            start_distance: 0.0,
            start_fraction: 0.0,
            flip_direction: false,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::Identical,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    let mut neg_xs: Vec<f64> = neg
        .bodies
        .iter()
        .map(|b| b.solid.body.bounds().unwrap().0[0])
        .collect();
    neg_xs.sort_by(f64::total_cmp);
    for (got, exp) in neg_xs.iter().zip([-30.0, -20.0, -10.0, 0.0]) {
        assert!((got - exp).abs() < 1e-2, "expected {exp}, got {got}");
    }

    // 3. Fraction start (0.5 -> s0=25), qty=4, spacing=10, suppression skipping k=1:
    // k=0 stays at object center (x=0), k=1 skipped, k=2 at +20, k=3 at +30 -> 3 bodies total.
    let shifted = Part::build(vec![
        make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
        Step::PathPattern(PathPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            path: line_path(0.0, 50.0),
            tangent_chain: true,
            quantity: 4,
            spacing: 10.0,
            start_type: pattern_tool::PathStartType::Fraction,
            start_distance: 0.0,
            start_fraction: 0.5,
            flip_direction: false,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::Identical,
            suppression: true,
            suppressed_indices: vec![1],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(shifted.bodies.len(), 3);
    let mut shifted_xs: Vec<f64> = shifted
        .bodies
        .iter()
        .map(|b| b.solid.body.bounds().unwrap().0[0])
        .collect();
    shifted_xs.sort_by(f64::total_cmp);
    for (got, exp) in shifted_xs.iter().zip([0.0, 20.0, 30.0]) {
        assert!((got - exp).abs() < 1e-2, "expected {exp}, got {got}");
    }

    // 4. Quarter-circle arc radius 20 with PathDirection orientation: elongated bar rotates 90 deg at arc end!
    let arc_len = std::f64::consts::FRAC_PI_2 * 20.0;
    let arc_path = vec![SweepPathItem::Sketch {
        support: None,
        plane: None,
        segments: vec![Seg2::Arc {
            center: Vec2::new(0.0, 0.0),
            radius: 20.0,
            start: 0.0,
            sweep: std::f64::consts::FRAC_PI_2,
        }],
    }];
    // Bar at (20, 0): width 8 along X, height 2 along Y. After 90° path rotation, width becomes 2 along X, height 8 along Y!
    let oriented = Part::build(vec![
        make_box(1, 16.0, -1.0, 8.0, 2.0, 4.0),
        Step::PathPattern(PathPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            path: arc_path,
            tangent_chain: true,
            quantity: 2,
            spacing: arc_len,
            start_type: pattern_tool::PathStartType::Distance,
            start_distance: 0.0,
            start_fraction: 0.0,
            flip_direction: false,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::PathDirection,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    assert_eq!(oriented.bodies.len(), 2);
    let (bmin, bmax) = oriented.body(2).unwrap().solid.body.bounds().unwrap();
    let dx = bmax[0] - bmin[0];
    let dy = bmax[1] - bmin[1];
    assert!(
        (dx - 2.0).abs() < 0.2 && (dy - 8.0).abs() < 0.2,
        "expected rotated bar ~2x8, got {dx}x{dy}"
    );

    // 5. Closed circular path re-anchors s=0 to the closest point on the loop to the object center (0, 20, 0).
    let circle_path = vec![SweepPathItem::Sketch {
        support: None,
        plane: None,
        segments: vec![
            Seg2::Arc {
                center: Vec2::new(0.0, 0.0),
                radius: 20.0,
                start: 0.0,
                sweep: std::f64::consts::PI,
            },
            Seg2::Arc {
                center: Vec2::new(0.0, 0.0),
                radius: 20.0,
                start: std::f64::consts::PI,
                sweep: std::f64::consts::PI,
            },
        ],
    }];
    let base_top = Part::build(vec![make_box(1, -2.0, 18.0, 4.0, 4.0, 4.0)]).unwrap();
    let sampled_closed = base_top
        .sample_path(&circle_path, true, Some([0.0, 20.0, 2.0]))
        .unwrap();
    assert!(sampled_closed.closed);
    assert!(
        sampled_closed.points[0][0].abs() < 0.2 && (sampled_closed.points[0][1] - 20.0).abs() < 0.2,
        "expected closed path s=0 near (0,20), got {:?}",
        sampled_closed.points[0]
    );
    let closed_pat = Part::build(vec![
        make_box(1, -2.0, 18.0, 4.0, 4.0, 4.0),
        Step::PathPattern(PathPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            path: circle_path,
            tangent_chain: true,
            quantity: 4,
            spacing: arc_len,
            start_type: pattern_tool::PathStartType::Distance,
            start_distance: 0.0,
            start_fraction: 0.0,
            flip_direction: false,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::Identical,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    // quantity = 4 -> 3 new bodies + 1 original = 4 bodies at (0,20), (-20,0), (0,-20), (20,0).
    assert_eq!(closed_pat.bodies.len(), 4);

    // 6. Boolean Cut on separate Target Body with quantity = 4 applies all 4 cuts (including k=0).
    let plate = make_box(1, 0.0, 0.0, 80.0, 20.0, 10.0);
    let pin = make_box(2, 5.0, 5.0, 5.0, 10.0, 10.0);
    let cut_part = Part::build(vec![
        plate,
        pin,
        Step::PathPattern(PathPatternStep {
            id: 3,
            object: PatternObject::Bodies,
            bodies: vec![2],
            faces: vec![],
            features: vec![],
            path: line_path(5.0, 75.0),
            tangent_chain: true,
            quantity: 4,
            spacing: 20.0,
            start_type: pattern_tool::PathStartType::Distance,
            start_distance: 0.0,
            start_fraction: 0.0,
            flip_direction: false,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::Identical,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::Cut,
            target: Some(1),
            source_names: false,
        }),
    ])
    .unwrap();
    // Plate volume: 80*20*10 - 4 * (5*10*10) = 16000 - 2000 = 14000
    assert!((cut_part.body(1).unwrap().solid.volume().unwrap() - 14000.0).abs() < 1e-1);

    // 7. Flip direction inverts spacing direction along the path (x=0 -> -10, -20, -30).
    let flipped = Part::build(vec![
        make_box(1, 0.0, 0.0, 4.0, 4.0, 4.0),
        Step::PathPattern(PathPatternStep {
            id: 2,
            object: PatternObject::Bodies,
            bodies: vec![1],
            faces: vec![],
            features: vec![],
            path: line_path(0.0, 50.0),
            tangent_chain: true,
            quantity: 4,
            spacing: 10.0,
            start_type: pattern_tool::PathStartType::Distance,
            start_distance: 0.0,
            start_fraction: 0.0,
            flip_direction: true,
            distribution: pattern_tool::PatternDirection::OneDirection,
            orientation: pattern_tool::PathOrientation::Identical,
            suppression: false,
            suppressed_indices: vec![],
            operation: Operation::New,
            target: None,
            source_names: false,
        }),
    ])
    .unwrap();
    let mut flipped_xs: Vec<f64> = flipped
        .bodies
        .iter()
        .map(|b| b.solid.body.bounds().unwrap().0[0])
        .collect();
    flipped_xs.sort_by(f64::total_cmp);
    for (got, exp) in flipped_xs.iter().zip([-30.0, -20.0, -10.0, 0.0]) {
        assert!(
            (got - exp).abs() < 1e-2,
            "flipped expected {exp}, got {got}"
        );
    }
}

fn step(json: serde_json::Value) -> Step {
    serde_json::from_value(json).unwrap()
}

/// Two copies along X of body 1, the first of them left out if `skip`.
fn joined_row(id: u32, spacing: f64, target: Option<u32>, skip: bool) -> Step {
    step(serde_json::json!({
        "kind": "rectangular_pattern", "id": id, "object": "bodies", "bodies": [1],
        "axis1": { "kind": "global", "axis": "X" }, "quantity1": 3, "spacing1": spacing,
        "quantity2": 1, "suppression": skip, "suppressedIndices": [1000],
        "operation": "join", "target": target,
    }))
}

#[test]
fn joining_copies_that_touch_nothing_fails_and_keeps_the_bodies() {
    let copies = |kind: &str, more: serde_json::Value| {
        let mut json = serde_json::json!({
            "kind": kind, "id": 3, "object": "bodies", "bodies": [1], "operation": "join",
        });
        json.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        step(json)
    };
    let path = serde_json::json!([{
        "kind": "space",
        "segments": [[[0.0, 0.0, 0.0], [0.0, 50.0, 0.0], [0.0, 100.0, 0.0], [0.0, 150.0, 0.0]]],
    }]);
    // Body 1 is at x 20..30, body 2 far away from it and from all of its copies.
    let cases = [
        (
            "rectangular",
            joined_row(3, 50.0, None, false),
            "does not touch",
        ),
        (
            "rectangular with a target",
            joined_row(3, 50.0, Some(1), false),
            "does not touch",
        ),
        // The copy left out would have been the link to the next one.
        (
            "rectangular with a gap",
            joined_row(3, 10.0, None, true),
            "does not touch",
        ),
        (
            "circular",
            copies(
                "circular_pattern",
                serde_json::json!({ "axis": { "kind": "global", "axis": "Z" }, "quantity": 4 }),
            ),
            "does not touch",
        ),
        (
            "path",
            copies(
                "path_pattern",
                serde_json::json!({ "path": path, "quantity": 3, "spacing": 50.0 }),
            ),
            "does not touch",
        ),
        (
            "mirror",
            copies(
                "mirror",
                serde_json::json!({ "plane": { "kind": "datum", "axis": "YZ" } }),
            ),
            "does not touch",
        ),
        (
            "combine",
            step(serde_json::json!({
                "kind": "combine", "id": 3, "target": 1, "tools": [2], "operation": "join",
            })),
            "one connected solid",
        ),
    ];
    for (name, join, message) in cases {
        let (part, failure) = Part::replay(vec![
            new_solid(1, rectangle(20.0, 0.0, 10.0, 10.0), 10.0),
            new_solid(2, rectangle(-500.0, -500.0, 5.0, 5.0), 10.0),
            join,
        ]);
        let failure = failure.unwrap_or_else(|| panic!("{name}: the join must fail"));
        assert!(
            failure.contains("Operation 3") && failure.contains(message),
            "{name}: {failure}"
        );
        let part = part.unwrap();
        assert_eq!(part.bodies.len(), 2, "{name}");
        for (id, volume) in [(1, 1000.0), (2, 250.0)] {
            let actual = part.body(id).unwrap().solid.volume().unwrap();
            assert!(
                (actual - volume).abs() < 1e-3,
                "{name}: body {id}: {actual}"
            );
        }
    }
}

#[test]
fn a_joined_copy_goes_to_the_other_body_that_it_touches() {
    // The copies are at x 50..60 and 100..110; body 2 reaches into both of them.
    let bodies = || {
        vec![
            new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
            new_solid(2, rectangle(55.0, 0.0, 50.0, 10.0), 10.0),
        ]
    };
    let mut steps = bodies();
    steps.push(joined_row(3, 50.0, None, false));
    let part = Part::build(steps).unwrap();
    assert_eq!(part.bodies.len(), 2);
    assert!((part.body(1).unwrap().solid.volume().unwrap() - 1000.0).abs() < 1e-3);
    let other = &part.body(2).unwrap().solid;
    assert!((other.volume().unwrap() - 6000.0).abs() < 1e-3);
    let (min, max) = other.body.bounds().unwrap();
    assert!((min[0] - 50.0).abs() < 1e-4 && (max[0] - 110.0).abs() < 1e-4);

    // With the original as the target, the other body is no place for them.
    let mut steps = bodies();
    steps.push(joined_row(3, 50.0, Some(1), false));
    let error = Part::build(steps).err().expect("the join must fail");
    assert!(error.contains("does not touch the target body"), "{error}");
}
