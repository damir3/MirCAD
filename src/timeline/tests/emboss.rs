//! Profiles raised from flat, cylindrical and conical faces and sunk into them.

use solidcore_ops::CheckLevel;
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use super::{assert_volume, circle_loop, new_solid, rectangle};
use crate::emboss::EmbossAlignment;
use crate::primitive::{PrimitiveShape, PrimitiveStep};
use crate::timeline::emboss::{EmbossPreview, MISSING_EMBOSS_FACE};
use crate::timeline::naming::edge_samples;
use crate::timeline::profile::{CircularSide, Side, profile_line_sides};
use crate::timeline::steps::{
    EmbossEffect, EmbossStep, ExtrusionExtents, ExtrusionStep, FaceKey, Operation, ProfilePlane,
    Step,
};
use crate::timeline::{ModelBody, Part};

const PI: f64 = std::f64::consts::PI;

fn key(feature: u32, role: &str) -> FaceKey {
    FaceKey {
        feature,
        role: role.into(),
        place: Default::default(),
    }
}

fn primitive(shape: PrimitiveShape) -> Step {
    Step::Primitive(PrimitiveStep {
        id: 1,
        support: None,
        plane: Some(ProfilePlane::Frame(Plane::XY)),
        point: Vec3::ZERO,
        plane_point: None,
        point_offset: 0.0,
        shape,
        operation: Operation::New,
        target: None,
    })
}

/// Radius 15, 40 high, on the origin.
fn cylinder() -> Step {
    primitive(PrimitiveShape::Cylinder {
        diameter: 30.0,
        height: 40.0,
    })
}

const CYLINDER: f64 = PI * 225.0 * 40.0;

/// Radius 15 at the foot and 9 at the top, 40 high.
fn cone() -> Step {
    primitive(PrimitiveShape::Cone {
        diameter: 30.0,
        top_diameter: 18.0,
        height: 40.0,
    })
}

/// A sketch plane beside the body, 20 up, `turn` degrees round Z, facing away from the axis.
fn beside(turn: f64) -> Plane {
    let (sin, cos) = turn.to_radians().sin_cos();
    Plane {
        origin: Vec3::new(30.0 * cos, 30.0 * sin, 20.0),
        x: Vec3::new(-sin, cos, 0.0),
        y: Vec3::Z,
    }
}

fn emboss(face: &str, plane: Plane, profiles: Vec<Region2>, depth: f64) -> EmbossStep {
    EmbossStep {
        id: 2,
        support: None,
        plane: Some(ProfilePlane::Frame(plane)),
        profiles,
        target: 1,
        faces: vec![key(1, face)],
        tangent_chain: false,
        effect: if depth > 0.0 {
            EmbossEffect::Emboss
        } else {
            EmbossEffect::Deboss
        },
        depth: depth.abs(),
        alignment: EmbossAlignment::default(),
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    }
}

fn built(base: Step, step: EmbossStep) -> ModelBody {
    let mut part = Part::build(vec![base, Step::Emboss(step)]).unwrap();
    assert_eq!(part.bodies.len(), 1);
    let body = part.bodies.pop().unwrap();
    let report = body.solid.body.check(CheckLevel::Geometry).unwrap();
    assert!(report.is_valid(), "{report:?}");
    body
}

fn failure(base: Step, step: EmbossStep) -> String {
    Part::build(vec![base, Step::Emboss(step)]).err().unwrap()
}

/// What the emboss added to `before`, against `expected` to one part in a hundred thousand: the
/// walls run through fitted curves.
fn assert_added(body: &ModelBody, before: f64, expected: f64) {
    let added = body.solid.body.volume(1e-9).unwrap() - before;
    assert!(
        (added / expected - 1.0).abs() < 1e-5,
        "added={added}, expected={expected}"
    );
}

/// Of a layer `depth` thick over a true `area` of a cylinder of radius 15.
fn layer(area: f64, depth: f64) -> f64 {
    area * depth * (1.0 + depth / 30.0)
}

fn names(body: &ModelBody) -> Vec<String> {
    let mut names: Vec<_> = body
        .face_keys()
        .into_iter()
        .flatten()
        .filter(|key| key.feature == 2)
        .map(|key| key.role)
        .collect();
    names.sort();
    names
}

fn named(profile: &Region2, ids: &[&str]) -> Vec<Side> {
    profile_line_sides(profile)
        .into_iter()
        .zip(ids)
        .map(|(side, id)| Side {
            id: (*id).into(),
            ..side
        })
        .collect()
}

fn ring() -> Region2 {
    Region2 {
        outer: circle_loop(0.0, 0.0, 5.0, true),
        holes: vec![circle_loop(0.0, 0.0, 3.0, false)],
    }
}

fn triangle() -> Region2 {
    Region2 {
        outer: Loop2::polygon(&[[-5.0, -4.0], [6.0, -3.0], [1.0, 5.0]].map(Vec2::from)),
        holes: vec![],
    }
}

fn triangle_area() -> f64 {
    solidcore_ops::prism::region_area(&triangle())
        .unwrap()
        .value
}

#[test]
fn a_flat_face_takes_profiles_both_ways() {
    let above = Plane {
        origin: Vec3::new(0.0, 0.0, 25.0),
        ..Plane::XY
    };
    for (depth, sign) in [(2.0, 1.0), (-2.0, -1.0)] {
        let profile = rectangle(5.0, 5.0, 10.0, 6.0);
        let mut step = emboss("end", above, vec![profile.clone()], depth);
        step.sides = named(&profile, &["A", "B", "C", "D"]);
        let base = new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 10.0);
        let body = built(base, step);
        assert_volume(&body.solid.body, 12000.0 + sign * 120.0);
        assert_eq!(
            names(&body),
            ["end", "side:A", "side:B", "side:C", "side:D"]
        );
        let end = body
            .planar_face(body.face_index(&key(2, "end")).unwrap())
            .unwrap();
        assert!((end.frame.origin.z - 10.0 - sign * 2.0).abs() < 1e-9);
    }
}

#[test]
fn a_cylinder_keeps_the_lengths_of_a_profile_on_every_side() {
    // One of these sides has the wall's own seam.
    for turn in [0.0, 90.0, 180.0, 270.0] {
        for depth in [1.5, -1.5] {
            let step = emboss("side", beside(turn), vec![triangle()], depth);
            let body = built(cylinder(), step);
            assert_added(&body, CYLINDER, layer(triangle_area(), depth));
        }
    }
}

#[test]
fn a_ring_keeps_its_opening() {
    for depth in [1.0, -1.0] {
        let step = emboss("side", beside(30.0), vec![ring()], depth);
        let body = built(cylinder(), step);
        assert_added(&body, CYLINDER, layer(16.0 * PI, depth));
    }
}

#[test]
fn a_bore_is_embossed_inward() {
    let tube = Region2 {
        outer: circle_loop(0.0, 0.0, 25.0, true),
        holes: vec![circle_loop(0.0, 0.0, 15.0, false)],
    };
    let Step::Extrusion(mut base) = new_solid(1, tube, 40.0) else {
        unreachable!()
    };
    base.circular_sides = vec![
        CircularSide {
            id: "out".into(),
            center: Vec2::new(0.0, 0.0),
            radius: 25.0,
        },
        CircularSide {
            id: "bore".into(),
            center: Vec2::new(0.0, 0.0),
            radius: 15.0,
        },
    ];
    for depth in [1.0, -1.0] {
        let step = emboss("side:bore", beside(0.0), vec![triangle()], depth);
        let body = built(Step::Extrusion(base.clone()), step);
        // Inward, the layer over the wall shrinks.
        let expected = -layer(triangle_area(), -depth);
        assert_added(&body, PI * 400.0 * 40.0, expected);
    }
}

#[test]
fn a_cone_keeps_the_lengths_of_a_profile() {
    let before = PI * 40.0 / 3.0 * (225.0 + 81.0 + 135.0);
    let slope: f64 = 6.0 / 40.0;
    let (sin, cos) = (slope / slope.hypot(1.0), 1.0 / slope.hypot(1.0));
    // The middle of the profile lands 20 up, where the radius is 12.
    let apex = 12.0 / sin;
    let (width, height, cells) = (12.0, 8.0, 40);
    let mut turned = 0.0;
    for i in 0..cells {
        for j in 0..cells {
            let at = |k: i32, size: f64| ((f64::from(k) + 0.5) / f64::from(cells) - 0.5) * size;
            let radius = at(i, width).hypot(apex - at(j, height)) * sin;
            turned += width * height / f64::from(cells * cells) / radius;
        }
    }
    for depth in [1.0, -1.0] {
        let profile = rectangle(-width / 2.0, -height / 2.0, width, height);
        let step = emboss("side", beside(45.0), vec![profile], depth);
        let body = built(cone(), step);
        let expected = width * height * depth + 0.5 * depth * depth * cos * turned;
        assert_added(&body, before, expected);
    }
}

#[test]
fn profiles_that_share_a_side_make_one_solid() {
    let profiles = vec![
        rectangle(-6.0, -3.0, 6.0, 6.0),
        rectangle(0.0, -2.0, 6.0, 4.0),
    ];
    let body = built(cylinder(), emboss("side", beside(0.0), profiles, 1.0));
    assert_added(&body, CYLINDER, layer(60.0, 1.0));
}

#[test]
fn alignment_moves_turns_and_flips_the_profiles() {
    let raised = |alignment: EmbossAlignment| {
        // Wide 8 round the wall and 2 high.
        let mut step = emboss(
            "side",
            beside(0.0),
            vec![rectangle(7.0, 7.0, 8.0, 2.0)],
            1.0,
        );
        step.plane = Some(ProfilePlane::Frame(Plane {
            origin: beside(0.0).origin - Vec3::new(0.0, 11.0, 8.0),
            ..beside(0.0)
        }));
        step.alignment = alignment;
        let body = built(cylinder(), step);
        assert_added(&body, CYLINDER, layer(16.0, 1.0));
        let index = body.face_index(&key(2, "end")).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        let points = edge_samples(&record, &record.faces[index]);
        let range = |value: &dyn Fn(&Vec3) -> f64| {
            points
                .iter()
                .map(value)
                .fold([f64::MAX, f64::MIN], |[a, b], v| [a.min(v), b.max(v)])
        };
        (range(&|p| p.y.atan2(p.x) * 15.0), range(&|p| p.z))
    };
    let near = |found: [f64; 2], expected: [f64; 2]| {
        for (a, b) in found.iter().zip(expected) {
            assert!((a - b).abs() < 1e-3, "{found:?} for {expected:?}");
        }
    };
    let (round, up) = raised(EmbossAlignment::default());
    near(round, [-4.0, 4.0]);
    near(up, [19.0, 21.0]);
    let (round, up) = raised(EmbossAlignment {
        horizontal: 10.0,
        vertical: -5.0,
        angle: 90.0,
        flip: false,
    });
    near(round, [9.0, 11.0]);
    near(up, [11.0, 19.0]);
    // More than half way round.
    let (round, _) = raised(EmbossAlignment {
        horizontal: 15.0 * PI * 1.5,
        ..Default::default()
    });
    near(round, [-7.5 * PI - 4.0, -7.5 * PI + 4.0]);
    let (round, _) = raised(EmbossAlignment {
        horizontal: 7.5 * PI,
        flip: true,
        ..Default::default()
    });
    near(round, [7.5 * PI - 4.0, 7.5 * PI + 4.0]);
}

#[test]
fn a_depth_below_zero_turns_the_effect_round() {
    let mut step = emboss("side", beside(0.0), vec![triangle()], 1.0);
    step.depth = -1.0;
    assert_added(
        &built(cylinder(), step.clone()),
        CYLINDER,
        layer(triangle_area(), -1.0),
    );
    step.effect = EmbossEffect::Deboss;
    assert_added(
        &built(cylinder(), step),
        CYLINDER,
        layer(triangle_area(), 1.0),
    );
}

#[test]
fn a_profile_may_run_past_the_edge_of_the_face() {
    // The middle of the profile is 20 up: it ends 2 above the top of the wall.
    let tall = rectangle(-3.0, -22.0, 6.0, 44.0);
    let raised = built(
        cylinder(),
        emboss("side", beside(0.0), vec![tall.clone()], 1.0),
    );
    assert_added(&raised, CYLINDER, layer(6.0 * 44.0, 1.0));
    let sunk = built(cylinder(), emboss("side", beside(0.0), vec![tall], -1.0));
    assert_added(&sunk, CYLINDER, layer(6.0 * 40.0, -1.0));
}

#[test]
fn a_wall_cut_in_two_is_one_face_to_emboss() {
    // A slot all along the wall at 90 and 270 degrees leaves two halves of it.
    let slot = Step::Extrusion(ExtrusionStep {
        id: 3,
        support: None,
        plane: Some(ProfilePlane::Frame(Plane::XY)),
        profile: None,
        profiles: vec![
            rectangle(-1.0, 13.0, 2.0, 5.0),
            rectangle(-1.0, -18.0, 2.0, 5.0),
        ],
        faces: vec![],
        depth: 40.0,
        taper_angle: 0.0,
        extents: ExtrusionExtents::default(),
        operation: Operation::Cut,
        target: Some(1),
        reverse: true,
        sides: vec![],
        circular_sides: vec![],
        curve_sides: vec![],
    });
    let base = Part::build(vec![cylinder(), slot]).unwrap();
    let before = base.bodies[0].solid.body.volume(1e-9).unwrap();
    for turn in [0.0, 180.0] {
        let step = emboss("side", beside(turn), vec![triangle()], 1.0);
        let face = base.emboss(&step).unwrap();
        assert_added(&face, before, layer(triangle_area(), 1.0));
    }
}

#[test]
fn a_profile_may_lie_over_a_hole_in_the_face() {
    // A bore of radius 2 through the wall: under the middle of the profile, then under a side.
    for (across, inside) in [(0.0, true), (6.0, false)] {
        let bore = Step::Extrusion(ExtrusionStep {
            id: 3,
            support: None,
            plane: Some(ProfilePlane::Frame(beside(0.0))),
            profile: None,
            profiles: vec![Region2 {
                outer: circle_loop(across, 0.0, 2.0, true),
                holes: vec![],
            }],
            faces: vec![],
            depth: 30.0,
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Cut,
            target: Some(1),
            reverse: false,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        });
        let base = Part::build(vec![cylinder(), bore]).unwrap();
        let before = base.bodies[0].solid.body.volume(1e-9).unwrap();
        assert!(before < CYLINDER - 100.0);
        let step = emboss(
            "side",
            beside(0.0),
            vec![rectangle(-6.0, -4.0, 12.0, 8.0)],
            1.0,
        );
        let body = base.emboss(&step).unwrap();
        let added = body.solid.body.volume(1e-9).unwrap() - before;
        let layer = layer(96.0, 1.0);
        // Over the bore, the raised solid goes a little way into its mouth.
        assert!(
            (layer - 1e-3..layer + 0.3).contains(&added),
            "added={added}, layer={layer}, inside={inside}"
        );
    }
}

#[test]
fn a_profile_may_reach_a_rounded_rim() {
    let base = Part::build(vec![cylinder()]).unwrap();
    let (record, _) = base.bodies[0].solid.body.to_record().unwrap();
    let rim = base.bodies[0]
        .edge_keys(&record)
        .into_iter()
        .flatten()
        .find(|key| format!("{key:?}").contains("\"end\""))
        .unwrap();
    let fillet: Step = serde_json::from_value(serde_json::json!({
        "kind": "fillet",
        "id": 3,
        "edges": [{ "body": 1, "edge": rim }],
        "parameters": { "type": "constant", "radius": 3.0 },
        "tangentChain": true,
    }))
    .unwrap();
    let base = Part::build(vec![cylinder(), fillet]).unwrap();
    let before = base.bodies[0].solid.body.volume(1e-9).unwrap();
    // The wall ends 37 up, where the rounding starts: 1 below it, and 2 above.
    for top in [16.0, 19.0] {
        let profile = rectangle(-3.0, -top, 6.0, 2.0 * top);
        for depth in [1.0, -1.0] {
            let step = emboss("side", beside(0.0), vec![profile.clone()], depth);
            let body = base.emboss(&step).unwrap();
            let added = body.solid.body.volume(1e-9).unwrap() - before;
            let expected = layer(12.0 * top, depth);
            assert!((added / expected - 1.0).abs() < 0.03);
        }
    }
}

#[test]
fn a_depth_past_the_axis_is_refused() {
    let step = emboss("side", beside(0.0), vec![triangle()], -15.0);
    assert!(failure(cylinder(), step).contains("smaller depth"));
}

#[test]
fn a_profile_longer_than_the_wall_is_round_is_refused() {
    let long = rectangle(-48.0, -2.0, 96.0, 4.0);
    let step = emboss("side", beside(0.0), vec![long], 1.0);
    assert!(failure(cylinder(), step).contains("too long"));
}

#[test]
fn profiles_off_the_face_are_refused() {
    let mut step = emboss("side", beside(0.0), vec![triangle()], 1.0);
    step.alignment.vertical = 60.0;
    assert!(failure(cylinder(), step).contains("do not land"));
}

#[test]
fn a_sphere_is_refused() {
    let base = primitive(PrimitiveShape::Sphere { radius: 15.0 });
    let step = emboss("surface", beside(0.0), vec![triangle()], 1.0);
    assert!(failure(base, step).contains("flat, cylindrical and conical"));
}

#[test]
fn a_lost_face_blocks_the_step_and_keeps_the_body() {
    let step = emboss("side:gone", beside(0.0), vec![triangle()], 1.0);
    let (part, error) = Part::replay(vec![cylinder(), Step::Emboss(step.clone())]);
    let part = part.unwrap();
    assert!(error.is_none());
    assert_eq!(part.blocked_fillets, [2]);
    assert_eq!(part.emboss(&step).err().unwrap(), MISSING_EMBOSS_FACE);
}

#[test]
fn faces_on_a_round_wall_are_named_by_the_sketch() {
    let first = rectangle(-9.0, -3.0, 6.0, 6.0);
    let second = Region2 {
        outer: circle_loop(4.0, 0.0, 3.0, true),
        holes: vec![],
    };
    let mut step = emboss("side", beside(0.0), vec![first.clone()], 1.0);
    step.sides = named(&first, &["A", "B", "C", "D"]);
    let alone = names(&built(cylinder(), step.clone()));
    assert_eq!(alone, ["end", "side:A", "side:B", "side:C", "side:D"]);
    // One more profile leaves the names of the first.
    step.profiles.push(second);
    step.circular_sides = vec![CircularSide {
        id: "O".into(),
        center: Vec2::new(4.0, 0.0),
        radius: 3.0,
    }];
    let body = built(cylinder(), step);
    let both = names(&body);
    assert!(alone.iter().all(|name| both.contains(name)), "{both:?}");
    assert!(both.contains(&"end:O".to_string()), "{both:?}");
    assert!(both.contains(&"side:O:0".to_string()), "{both:?}");
    assert!(both.contains(&"side:O:1".to_string()), "{both:?}");
}

#[test]
fn a_curved_profile_wraps() {
    let blob = Region2 {
        outer: Loop2 {
            segs: vec![
                Seg2::Cubic {
                    p0: Vec2::new(-5.0, 0.0),
                    p1: Vec2::new(-5.0, 6.0),
                    p2: Vec2::new(5.0, 6.0),
                    p3: Vec2::new(5.0, 0.0),
                },
                Seg2::Line {
                    a: Vec2::new(5.0, 0.0),
                    b: Vec2::new(-5.0, 0.0),
                },
            ],
        },
        holes: vec![],
    };
    let area = solidcore_ops::prism::region_area(&blob)
        .unwrap()
        .value
        .abs();
    let step = emboss("side", beside(0.0), vec![blob], -1.0);
    assert_added(&built(cylinder(), step), CYLINDER, layer(area, -1.0));
}

fn preview(base: Step, step: &EmbossStep) -> Result<EmbossPreview, String> {
    Part::build(vec![base]).unwrap().emboss_preview(step)
}

#[test]
fn a_preview_outlines_the_foot_and_the_top_on_the_wall() {
    let step = emboss("side", beside(30.0), vec![ring()], 2.0);
    let shown = preview(cylinder(), &step).unwrap();
    assert!(shown.raised && !shown.past_edge);
    for (outlines, radius) in [(&shown.foot, 15.0), (&shown.top, 17.0)] {
        assert_eq!(outlines.len(), 2);
        for [x, y, _] in outlines.iter().flatten() {
            assert!((x.hypot(*y) - radius).abs() < 1e-9);
        }
    }

    let sunk = emboss("side", beside(30.0), vec![ring()], -2.0);
    let shown = preview(cylinder(), &sunk).unwrap();
    assert!(!shown.raised);
    for [x, y, _] in shown.top.iter().flatten() {
        assert!((x.hypot(*y) - 13.0).abs() < 1e-9);
    }

    let high = Plane {
        origin: beside(0.0).origin + Vec3::Z * 20.0,
        ..beside(0.0)
    };
    let step = emboss("side", high, vec![ring()], 2.0);
    assert!(preview(cylinder(), &step).unwrap().past_edge);
}

#[test]
fn a_preview_refuses_what_the_step_would_refuse() {
    let long = rectangle(-50.0, -2.0, 100.0, 4.0);
    let far = Plane {
        origin: beside(0.0).origin + Vec3::Z * 500.0,
        ..beside(0.0)
    };
    for step in [
        emboss("side", beside(0.0), vec![triangle()], -16.0),
        emboss("side", beside(0.0), vec![long], 1.0),
        emboss("side", far, vec![triangle()], 1.0),
    ] {
        let refused = preview(cylinder(), &step).err().unwrap();
        assert_eq!(format!("Operation 2: {refused}"), failure(cylinder(), step));
    }
}

#[test]
fn a_step_reads_from_the_project() {
    let step: Step = serde_json::from_value(serde_json::json!({
        "kind": "emboss",
        "id": 2,
        "support": null,
        "plane": null,
        "profiles": [triangle()],
        "target": 1,
        "faces": [{ "feature": 1, "role": "side" }],
        "tangentChain": true,
        "effect": "deboss",
        "depth": 1.5,
        "horizontal": 3.0,
        "vertical": -2.0,
        "angle": 45.0,
        "flip": true,
    }))
    .unwrap();
    let Step::Emboss(step) = step else {
        panic!("not an emboss")
    };
    assert_eq!(step.effect, EmbossEffect::Deboss);
    let align = step.alignment;
    assert_eq!(
        (align.horizontal, align.vertical, align.angle, align.flip),
        (3.0, -2.0, 45.0, true)
    );
}

/// 40 square and high about the origin, its upright edges rounded to a radius of 10: the walls
/// `side:front` (towards -Y), `side:right`, `side:back` and `side:left`, each 20 wide, and the
/// quarters of a cylinder between them, each `5 * PI` long.
fn rounded_box(taper_angle: f64) -> Step {
    let turn = |x: f64, y: f64, start: f64| Seg2::Arc {
        center: Vec2::new(x, y),
        radius: 10.0,
        start,
        sweep: PI / 2.0,
    };
    let line = |a: [f64; 2], b: [f64; 2]| Seg2::Line {
        a: a.into(),
        b: b.into(),
    };
    let profile = Region2 {
        outer: Loop2 {
            segs: vec![
                line([-10.0, -20.0], [10.0, -20.0]),
                turn(10.0, -10.0, -PI / 2.0),
                line([20.0, -10.0], [20.0, 10.0]),
                turn(10.0, 10.0, 0.0),
                line([10.0, 20.0], [-10.0, 20.0]),
                turn(-10.0, 10.0, PI / 2.0),
                line([-20.0, 10.0], [-20.0, -10.0]),
                turn(-10.0, -10.0, PI),
            ],
        },
        holes: vec![],
    };
    let Step::Extrusion(mut step) = new_solid(1, profile.clone(), 40.0) else {
        unreachable!()
    };
    step.plane = Some(ProfilePlane::Frame(Plane::XY));
    step.taper_angle = taper_angle;
    step.sides = named(&profile, &["front", "right", "back", "left"]);
    Step::Extrusion(step)
}

/// How long the wall of the rounded box is all the way round.
const ROUND_THE_BOX: f64 = 80.0 + 20.0 * PI;

/// In front of the rounded box, 20 up, facing away from it.
fn before_the_box() -> Plane {
    Plane {
        origin: Vec3::new(0.0, -40.0, 20.0),
        x: Vec3::X,
        y: Vec3::Z,
    }
}

fn along_the_box(profiles: Vec<Region2>, depth: f64) -> EmbossStep {
    EmbossStep {
        tangent_chain: true,
        ..emboss("side:front", before_the_box(), profiles, depth)
    }
}

/// Of a layer `depth` thick over `flat` of the box's flat walls and `round` of its rounded ones.
fn box_layer(flat: f64, round: f64, depth: f64) -> f64 {
    depth * (flat + round * (1.0 + depth / 20.0))
}

fn volume(base: Step) -> f64 {
    let part = Part::build(vec![base]).unwrap();
    part.bodies[0].solid.body.volume(1e-9).unwrap()
}

#[test]
fn a_profile_goes_on_over_tangent_faces() {
    let before = volume(rounded_box(0.0));
    let quarter = 5.0 * PI;
    for depth in [1.0, -1.0] {
        // Over a part of both rounded edges.
        let step = along_the_box(vec![rectangle(-18.0, -3.0, 36.0, 6.0)], depth);
        let expected = box_layer(20.0 * 6.0, 16.0 * 6.0, depth);
        assert_added(&built(rounded_box(0.0), step), before, expected);
        // Over the edges and on to the next walls.
        let step = along_the_box(vec![rectangle(-30.0, -3.0, 60.0, 6.0)], depth);
        let flat = 60.0 - 2.0 * quarter;
        let expected = box_layer(flat * 6.0, 2.0 * quarter * 6.0, depth);
        assert_added(&built(rounded_box(0.0), step), before, expected);
    }
}

#[test]
fn a_profile_may_go_almost_all_the_way_round() {
    let before = volume(rounded_box(0.0));
    let length = ROUND_THE_BOX - 4.0;
    let step = along_the_box(vec![rectangle(-length / 2.0, -3.0, length, 6.0)], 1.0);
    // Both ends stop on the wall at the back.
    let expected = box_layer(76.0 * 6.0, 20.0 * PI * 6.0, 1.0);
    assert_added(&built(rounded_box(0.0), step.clone()), before, expected);
    assert!(!preview(rounded_box(0.0), &step).unwrap().past_edge);

    let step = along_the_box(vec![rectangle(-75.0, -3.0, 150.0, 6.0)], 1.0);
    let refused = preview(rounded_box(0.0), &step).err().unwrap();
    assert!(refused.contains("too long"), "{refused}");
    assert_eq!(
        format!("Operation 2: {refused}"),
        failure(rounded_box(0.0), step)
    );
}

#[test]
fn a_turned_and_curved_profile_crosses_a_rounded_edge() {
    let before = volume(rounded_box(0.0));
    let area = PI * 16.0;
    for depth in [1.0, -1.0] {
        // The middle of the ring is on the seam: half of it is on each side.
        let mut step = along_the_box(vec![ring()], depth);
        step.alignment.horizontal = 10.0;
        let expected = box_layer(area / 2.0, area / 2.0, depth);
        assert_added(&built(rounded_box(0.0), step), before, expected);
    }
    let mut step = along_the_box(vec![rectangle(-14.0, -2.0, 28.0, 4.0)], 1.0);
    step.alignment.angle = 30.0;
    let body = built(rounded_box(0.0), step);
    let added = body.solid.body.volume(1e-9).unwrap() - before;
    assert!(added > 112.0 && added < 112.0 * 1.05, "{added}");
}

#[test]
fn without_the_chain_a_profile_stays_on_the_faces_chosen() {
    let wide = || vec![rectangle(-18.0, -3.0, 36.0, 6.0)];
    let alone = EmbossStep {
        tangent_chain: false,
        ..along_the_box(wide(), 1.0)
    };
    assert!(preview(rounded_box(0.0), &alone).unwrap().past_edge);

    // With the faces beside the front one chosen too it goes over them, and no further.
    let shown = preview(rounded_box(0.0), &along_the_box(wide(), 1.0)).unwrap();
    let base = Part::build(vec![rounded_box(0.0)]).unwrap();
    let keys = base.bodies[0].face_keys();
    let mut chosen = alone;
    for &face in &shown.faces {
        let key = keys[face].clone().unwrap();
        if !chosen.faces.contains(&key) {
            chosen.faces.push(key);
        }
    }
    assert_eq!(chosen.faces.len(), 3);
    let before = volume(rounded_box(0.0));
    let expected = box_layer(20.0 * 6.0, 16.0 * 6.0, 1.0);
    assert_added(&built(rounded_box(0.0), chosen.clone()), before, expected);
    chosen.profiles = vec![rectangle(-30.0, -3.0, 60.0, 6.0)];
    assert!(preview(rounded_box(0.0), &chosen).unwrap().past_edge);

    let mut apart = along_the_box(wide(), 1.0);
    apart.faces.push(key(1, "end"));
    let refused = failure(rounded_box(0.0), apart);
    assert!(refused.contains("smoothly"), "{refused}");
}

#[test]
fn a_profile_goes_from_a_slanted_wall_onto_a_cone() {
    let base = || rounded_box(-5.0);
    let step = along_the_box(vec![rectangle(-16.0, -3.0, 32.0, 6.0)], 1.0);
    let shown = preview(base(), &step).unwrap();
    assert!(!shown.past_edge);
    // Its lengths are kept across the seams.
    let length: f64 = shown.foot[0]
        .iter()
        .zip(shown.foot[0].iter().cycle().skip(1))
        .map(|(a, b)| {
            let off = Vec3::from(*b) - Vec3::from(*a);
            crate::timeline::dot(off, off).sqrt()
        })
        .sum();
    assert!((length - 76.0).abs() < 0.1, "{length}");
    let before = volume(base());
    let added = built(base(), step).solid.body.volume(1e-9).unwrap() - before;
    assert!(added > 192.0 && added < 192.0 * 1.06, "{added}");
}

#[test]
fn faces_across_a_seam_are_named_by_the_sketch() {
    let profile = rectangle(-18.0, -3.0, 36.0, 6.0);
    let mut step = along_the_box(vec![profile.clone()], 1.0);
    step.sides = named(&profile, &["A", "B", "C", "D"]);
    assert_eq!(
        names(&built(rounded_box(0.0), step)),
        [
            "end::0", "end::1", "end::2", "side:A", "side:B", "side:C", "side:D"
        ]
    );
}

#[test]
fn a_preview_tells_the_faces_and_the_way_the_profiles_move() {
    let mut step = along_the_box(vec![triangle()], 1.0);
    let shown = preview(rounded_box(0.0), &step).unwrap();
    assert_eq!(shown.faces.len(), 1);
    let close = |a: [f64; 3], b: [f64; 3]| a.iter().zip(b).all(|(a, b)| (a - b).abs() < 1e-6);
    assert!(
        close(shown.frame.origin, [0.5, -20.0, 20.5]),
        "{:?}",
        shown.frame.origin
    );
    assert!(close(shown.frame.horizontal, [1.0, 0.0, 0.0]));
    assert!(close(shown.frame.vertical, [0.0, 0.0, 1.0]));
    assert!(close(shown.frame.normal, [0.0, -1.0, 0.0]));

    // A quarter of a turn does not turn the shifts; a shift takes them round the edge.
    step.alignment.angle = 90.0;
    step.alignment.horizontal = 9.5 + 5.0 * PI;
    let shown = preview(rounded_box(0.0), &step).unwrap();
    assert_eq!(shown.faces.len(), 2);
    assert!(
        close(shown.frame.origin, [20.0, -10.0, 20.5]),
        "{:?}",
        shown.frame.origin
    );
    assert!(close(shown.frame.horizontal, [0.0, 1.0, 0.0]));
    assert!(close(shown.frame.vertical, [0.0, 0.0, 1.0]));
    assert!(close(shown.frame.normal, [1.0, 0.0, 0.0]));
}

#[test]
fn a_profile_goes_through_a_rounded_inner_corner() {
    // An angle whose inner corner is rounded to a radius of 8.
    let line = |a: [f64; 2], b: [f64; 2]| Seg2::Line {
        a: a.into(),
        b: b.into(),
    };
    let section = Region2 {
        outer: Loop2 {
            segs: vec![
                line([0.0, 0.0], [40.0, 0.0]),
                line([40.0, 0.0], [40.0, 10.0]),
                line([40.0, 10.0], [18.0, 10.0]),
                Seg2::Arc {
                    center: Vec2::new(18.0, 18.0),
                    radius: 8.0,
                    start: -PI / 2.0,
                    sweep: -PI / 2.0,
                },
                line([10.0, 18.0], [10.0, 40.0]),
                line([10.0, 40.0], [0.0, 40.0]),
                line([0.0, 40.0], [0.0, 0.0]),
            ],
        },
        holes: vec![],
    };
    let base = || {
        let Step::Extrusion(mut step) = new_solid(1, section.clone(), 40.0) else {
            unreachable!()
        };
        step.sides = named(&section, &["foot", "toe", "floor", "wall", "top", "back"]);
        Step::Extrusion(step)
    };
    let before = volume(base());
    // Laid on the floor from above, 5 from the corner, and reaching up the wall.
    let above = Plane {
        origin: Vec3::new(23.0, 60.0, 20.0),
        x: Vec3::Z,
        y: Vec3::X,
    };
    let round = 4.0 * PI;
    for depth in [1.0, -1.0] {
        let mut step = emboss(
            "side:floor",
            above.clone(),
            vec![rectangle(-3.0, -25.0, 6.0, 50.0)],
            depth,
        );
        step.tangent_chain = true;
        step.alignment.vertical = -13.0;
        // 17 of the floor, all of the corner and the rest up the wall.
        let flat = 50.0 - round;
        let expected = 6.0 * depth * (flat + round * (1.0 - depth / 16.0));
        assert_added(&built(base(), step), before, expected);
    }
}
