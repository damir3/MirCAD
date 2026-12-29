use std::collections::HashSet;

use solidcore_record::{Loop2, Region2, Vec2};

use crate::timeline::Part;
use crate::timeline::combine::{SPLIT_BODY_BASE, SPLIT_BODY_STRIDE};
use crate::timeline::steps::{
    CombineOperation, CombineStep, DatumAxis, DatumPlane, ExtrusionExtents, ExtrusionStep, FaceKey,
    Operation, ProfilePlane, Step,
};

use super::{cut, new_solid, rectangle};

#[test]
fn unavailable_face_keeps_the_completed_prefix() {
    let base = ExtrusionStep {
        id: 1,
        support: None,
        plane: None,
        profile: Some(rectangle(0.0, 0.0, 60.0, 40.0)),
        depth: 12.0,
        profiles: vec![],
        faces: vec![],
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::New,
        target: None,
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    };
    let cut = ExtrusionStep {
        id: 2,
        support: Some(FaceKey {
            feature: 1,
            role: "side:deleted".into(),
            place: Default::default(),
        }),
        plane: None,
        profile: Some(rectangle(8.0, 8.0, 6.0, 6.0)),
        depth: 30.0,
        profiles: vec![],
        faces: vec![],
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Cut,
        target: Some(1),
        reverse: false,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    };
    let (part, failure) = Part::replay(vec![Step::Extrusion(base), Step::Extrusion(cut)]);
    assert!(failure.unwrap().contains("supporting face"));
    assert!((part.unwrap().bodies[0].solid.volume().unwrap() - 28_800.0).abs() < 1e-3);
}

#[test]
fn targets_one_body_and_replays_union_and_face_sketches_after_a_resize() {
    for width in [30.0, 32.0] {
        let second_cap = FaceKey {
            feature: 2,
            role: "end".into(),
            place: Default::default(),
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
            (part.body(1).unwrap().solid.volume().unwrap() - (width * 240.0 - 32.0)).abs() < 1e-3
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
fn combines_multiple_bodies_and_keeps_the_target_id() {
    let join = serde_json::from_str(
        r#"{"kind":"combine","id":4,"target":1,"tools":[3,2],"operation":"join"}"#,
    )
    .unwrap();
    let joined = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
        new_solid(2, rectangle(8.0, 0.0, 8.0, 10.0), 10.0),
        new_solid(3, rectangle(14.0, 0.0, 8.0, 10.0), 10.0),
        join,
    ])
    .unwrap();
    assert_eq!(joined.bodies.len(), 1);
    assert!((joined.body(1).unwrap().solid.volume().unwrap() - 2200.0).abs() < 1e-3);

    let intersect = serde_json::from_str(
        r#"{"kind":"combine","id":4,"target":1,"tools":[2,3],"operation":"intersect","keepTools":true}"#,
    )
    .unwrap();
    let overlap = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
        new_solid(2, rectangle(4.0, 2.0, 8.0, 6.0), 8.0),
        new_solid(3, rectangle(6.0, 3.0, 6.0, 4.0), 6.0),
        intersect,
    ])
    .unwrap();
    assert_eq!(overlap.bodies.len(), 3);
    for (id, expected) in [(1, 288.0), (2, 384.0), (3, 144.0)] {
        assert!((overlap.body(id).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
    }
}

#[test]
fn intersection_separates_disconnected_solids_for_later_operations() {
    let target = Region2 {
        outer: Loop2::polygon(
            &[
                [0.0, 0.0],
                [10.0, 0.0],
                [10.0, 10.0],
                [8.0, 10.0],
                [8.0, 2.0],
                [2.0, 2.0],
                [2.0, 10.0],
                [0.0, 10.0],
            ]
            .map(Vec2::from),
        ),
        holes: vec![],
    };
    let mut part = Part::build(vec![
        new_solid(1, target, 4.0),
        new_solid(2, rectangle(-1.0, 5.0, 12.0, 4.0), 3.0),
        Step::Combine(CombineStep {
            id: 3,
            target: 1,
            tools: vec![2],
            operation: CombineOperation::Intersect,
            offset: 0.0,
            keep_tools: false,
        }),
    ])
    .unwrap();
    let extra = SPLIT_BODY_BASE + 3 * SPLIT_BODY_STRIDE;
    assert_eq!(
        part.bodies.iter().map(|body| body.id).collect::<Vec<_>>(),
        [1, extra]
    );
    let mut keys = HashSet::new();
    for body in &part.bodies {
        assert!((body.solid.volume().unwrap() - 24.0).abs() < 1e-3);
        assert!(!body.solid.mesh().unwrap().triangles.is_empty());
        for face in body.faces.iter().flatten() {
            assert!(keys.insert(face.key.clone()));
            assert_eq!(part.projection(&face.key).unwrap().len(), 4);
        }
    }
    assert!(keys.len() >= 8);
    assert_eq!(
        part.step().unwrap().matches("MANIFOLD_SOLID_BREP(").count(),
        2
    );

    part.apply_step(new_solid(4, rectangle(9.0, 5.0, 2.0, 4.0), 3.0))
        .unwrap();
    part.apply_step(Step::Combine(CombineStep {
        id: 5,
        target: extra,
        tools: vec![4],
        operation: CombineOperation::Join,
        offset: 0.0,
        keep_tools: false,
    }))
    .unwrap();
    assert_eq!(part.bodies.len(), 2);
    assert!((part.body(1).unwrap().solid.volume().unwrap() - 24.0).abs() < 1e-3);
    assert!((part.body(extra).unwrap().solid.volume().unwrap() - 36.0).abs() < 1e-3);
}

#[test]
fn combine_cut_offsets_tool_copies_and_keeps_the_originals() {
    for (offset, expected_volume) in [(0.0, 920.0), (0.5, 820.0), (-0.5, 980.0)] {
        let cutters = [2.0, 6.0].into_iter().enumerate().map(|(index, xy)| {
            let Step::Extrusion(mut tool) =
                new_solid(index as u32 + 2, rectangle(xy, xy, 2.0, 2.0), 16.0)
            else {
                unreachable!()
            };
            tool.plane = Some(ProfilePlane::Datum(DatumPlane {
                axis: DatumAxis::Xy,
                offset: -3.0,
                z_up: false,
            }));
            Step::Extrusion(tool)
        });
        let mut steps = vec![new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0)];
        steps.extend(cutters);
        steps.push(Step::Combine(CombineStep {
            id: 4,
            target: 1,
            tools: vec![2, 3],
            operation: CombineOperation::Cut,
            offset,
            keep_tools: true,
        }));
        let part = Part::build(steps).unwrap();
        assert_eq!(part.bodies.len(), 3);
        assert!((part.body(1).unwrap().solid.volume().unwrap() - expected_volume).abs() < 1e-3);
        assert!((part.body(2).unwrap().solid.volume().unwrap() - 64.0).abs() < 1e-3);
        assert!((part.body(3).unwrap().solid.volume().unwrap() - 64.0).abs() < 1e-3);
        let cut_face = part
            .body(1)
            .unwrap()
            .faces
            .iter()
            .flatten()
            .find(|face| face.key.feature == 4)
            .unwrap();
        assert_eq!(part.projection(&cut_face.key).unwrap().len(), 4);
    }
}

#[test]
fn failed_combine_does_not_modify_or_consume_its_inputs() {
    let mut part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
        new_solid(2, rectangle(13.0, 13.0, 4.0, 4.0), 5.0),
        new_solid(3, rectangle(20.0, 20.0, 2.0, 2.0), 10.0),
    ])
    .unwrap();
    let step = Step::Combine(CombineStep {
        id: 4,
        target: 1,
        tools: vec![2, 3],
        operation: CombineOperation::Intersect,
        offset: 0.0,
        keep_tools: false,
    });
    assert!(part.apply_step(step).is_err());
    assert_eq!(part.bodies.len(), 3);
    assert!((part.body(1).unwrap().solid.volume().unwrap() - 1000.0).abs() < 1e-3);
}

#[test]
fn appending_an_operation_preserves_the_prefix_on_error() {
    let mut part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 8.0, 6.0), 4.0),
        new_solid(2, rectangle(20.0, 0.0, 6.0, 5.0), 3.0),
    ])
    .unwrap();
    let failure = part
        .apply_step(Step::Union {
            id: 3,
            target: 1,
            source: 2,
        })
        .unwrap_err();
    assert!(failure.starts_with("Operation 3:"));
    assert!((part.body(1).unwrap().solid.volume().unwrap() - 192.0).abs() < 1e-3);
    assert!((part.body(2).unwrap().solid.volume().unwrap() - 90.0).abs() < 1e-3);

    part.apply_step(new_solid(3, rectangle(40.0, 0.0, 4.0, 4.0), 2.0))
        .unwrap();
    assert!((part.body(3).unwrap().solid.volume().unwrap() - 32.0).abs() < 1e-3);
    let duplicate = part
        .apply_step(new_solid(1, rectangle(60.0, 0.0, 2.0, 2.0), 2.0))
        .unwrap_err();
    assert_eq!(duplicate, "Duplicate operation 1");
}

#[test]
fn joins_only_the_requested_body_when_the_tool_intersects_two() {
    let support = FaceKey {
        feature: 2,
        role: "end".into(),
        place: Default::default(),
    };
    let part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
        new_solid(2, rectangle(24.0, 4.0, 20.0, 10.0), 8.0),
        Step::Extrusion(ExtrusionStep {
            id: 3,
            support: Some(support),
            plane: None,
            profile: Some(rectangle(26.0, 6.0, 2.0, 2.0)),
            depth: 6.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Join,
            target: Some(2),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        }),
    ])
    .unwrap();
    assert!((part.body(1).unwrap().solid.volume().unwrap() - 7200.0).abs() < 1e-3);
    assert!((part.body(2).unwrap().solid.volume().unwrap() - 1624.0).abs() < 1e-3);
    assert_eq!(
        part.projection(&FaceKey {
            feature: 3,
            role: "end".into(),
            place: Default::default()
        })
        .unwrap()
        .len(),
        4
    );
}
