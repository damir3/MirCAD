use solidcore_record::{Loop2, Region2, Vec2};

use crate::chamfer::{ChamferCornerType, ChamferParameters};
use crate::fillet::{FilletCornerType, FilletParameters};
use crate::remove::{RemovePick, RemoveStep};
use crate::timeline::Part;
use crate::timeline::steps::{ChamferStep, FaceKey, FilletEdge, FilletStep, Operation, Step};

use super::{cut, new_solid, rectangle, remove_feature_faces};

#[test]
fn remove_heals_fillets_and_chamfers() {
    for chamfer in [false, true] {
        let mut part = Part::build(vec![
            new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0),
            new_solid(4, rectangle(40.0, 0.0, 10.0, 10.0), 10.0),
        ])
        .unwrap();
        let body = part.body(1).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let edge = body
            .edge_keys(&record)
            .into_iter()
            .flatten()
            .next()
            .unwrap();
        let edges = vec![FilletEdge { body: 1, edge }];
        let blend = if chamfer {
            Step::Chamfer(ChamferStep {
                id: 2,
                edges,
                tangent_chain: false,
                corner_type: ChamferCornerType::Miter,
                parameters: ChamferParameters::EqualDistance { distance: 1.0 },
            })
        } else {
            Step::Fillet(FilletStep {
                id: 2,
                edges,
                tangent_chain: false,
                corner_type: FilletCornerType::RollingBall,
                parameters: FilletParameters::Constant { radius: 1.0 },
            })
        };
        part.apply_step(blend).unwrap();
        let mut selection = remove_feature_faces(&part, 1, 2);
        selection.push(RemovePick::Body { body: 4 });
        part.apply_step(Step::Remove(RemoveStep { id: 3, selection }))
            .unwrap();
        assert!(part.body(4).is_err());
        let base = part.body(1).unwrap();
        assert!((base.solid.volume().unwrap() - 7200.0).abs() < 1e-5);
        assert_eq!(base.face_keys().len(), 6);
        assert!(!base.solid.mesh().unwrap().triangles.is_empty());
    }
}

#[test]
fn remove_heals_extruded_bosses_pockets_and_through_holes() {
    for (operation, depth) in [
        (Operation::Join, 4.0),
        (Operation::Cut, 4.0),
        (Operation::Cut, 20.0),
    ] {
        let mut part =
            Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 30.0, 20.0), 12.0)]).unwrap();
        let profile = Region2 {
            outer: Loop2::circle(Vec2::new(10.0, 10.0), 3.0),
            holes: vec![],
        };
        let Step::Extrusion(mut extrude) = cut(
            2,
            FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default(),
            },
            1,
            profile,
        ) else {
            unreachable!()
        };
        extrude.operation = operation;
        extrude.depth = depth;
        part.apply_step(Step::Extrusion(extrude)).unwrap();
        let selection = remove_feature_faces(&part, 1, 2);
        part.apply_step(Step::Remove(RemoveStep { id: 3, selection }))
            .unwrap();
        let base = part.body(1).unwrap();
        assert!((base.solid.volume().unwrap() - 7200.0).abs() < 1e-5);
        assert_eq!(base.face_keys().len(), 6);
        assert!(
            part.support(&FaceKey {
                feature: 1,
                role: "end".into(),
                place: Default::default()
            })
            .is_ok()
        );
        assert!(!base.solid.mesh().unwrap().triangles.is_empty());
    }
}

#[test]
fn remove_applies_mixed_selection_atomically_and_can_replay_an_empty_part() {
    let mut part = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
        new_solid(2, rectangle(20.0, 0.0, 10.0, 10.0), 10.0),
    ])
    .unwrap();
    let invalid = vec![
        RemovePick::Body { body: 1 },
        RemovePick::Face {
            body: 2,
            face: FaceKey {
                feature: 2,
                role: "missing".into(),
                place: Default::default(),
            },
        },
    ];
    assert!(
        part.apply_step(Step::Remove(RemoveStep {
            id: 3,
            selection: invalid
        }))
        .is_err()
    );
    assert_eq!(part.bodies.len(), 2);
    let (empty, failure) = Part::replay(vec![
        new_solid(1, rectangle(0.0, 0.0, 10.0, 10.0), 10.0),
        Step::Remove(RemoveStep {
            id: 2,
            selection: vec![RemovePick::Body { body: 1 }],
        }),
    ]);
    assert!(failure.is_none());
    let mut empty = empty.unwrap();
    assert!(empty.bodies.is_empty());
    empty
        .apply_step(new_solid(3, rectangle(0.0, 0.0, 10.0, 10.0), 10.0))
        .unwrap();
    assert_eq!(empty.bodies[0].id, 3);
}
