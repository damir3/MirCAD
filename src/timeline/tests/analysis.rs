//! Surface Analysis: how smoothly faces meet, and curvature on bodies of many faces.

use serde_json::{Value, json};

use solidcore_ops::continuity::ContinuityTolerances;

use super::sheets::{build, close, lid, line, rectangle, solid_box, stitch, walls};
use super::surface_create::arc;
use super::surface_form::{SKEW, hill, holed, patch, vault};
use crate::analysis::{CurvedMesh, UNKNOWN, curved_mesh, seams};
use crate::timeline::Part;

/// The seams of bodies as the panel gets them.
fn found(part: &Part, ids: &[u64]) -> Vec<Value> {
    let report = serde_json::to_value(seams(part, ids).unwrap()).unwrap();
    assert_eq!(report["unmeasured"], 0);
    report["seams"].as_array().unwrap().clone()
}

fn value(seam: &Value, measure: &str) -> f64 {
    seam[measure]["value"].as_f64().unwrap()
}

#[test]
fn sharp_edges_rounds_and_smooth_joins_tell_apart() {
    let part = build(&[solid_box(1, [10.0, 20.0, 30.0])]).unwrap();
    let sharp = found(&part, &[1]);
    assert_eq!(sharp.len(), 12);
    for seam in &sharp {
        close(value(seam, "angle"), 90.0);
        assert!(value(seam, "gap") < 1e-6);
        assert_eq!(seam["bodies"], json!([1]));
        assert!(seam.get("points").is_none());
    }
    // A line that runs into an arc: tangent, but the curvature jumps from 0 to 1/5.
    let curves = [
        line("L", [0.0, 0.0], [10.0, 0.0]),
        arc("A", [10.0, 5.0], 5.0, -std::f64::consts::FRAC_PI_2, 1.5),
    ];
    let part = build(&[walls(1, &curves, 10.0)]).unwrap();
    let round = found(&part, &[1]);
    assert_eq!(round.len(), 1);
    assert!(value(&round[0], "angle") < 1e-6);
    assert!((value(&round[0], "curvature") - 0.2).abs() < 1e-6);
}

#[test]
fn a_patch_beside_a_surface_shows_its_continuity() {
    let worst = |seams: &[Value], measure: &str| {
        seams
            .iter()
            .filter(|seam| seam["bodies"] == json!([1, 4]))
            .map(|seam| value(seam, measure))
            .fold(0.0, f64::max)
    };
    let (steps, edges) = holed(hill(), &SKEW);
    let report = |continuity: &str| {
        let mut steps = steps.clone();
        steps.push(patch(4, &edges, &[continuity], 1.0));
        found(&build(&steps).unwrap(), &[1, 4])
    };
    let (plain, tangent) = (report("g0"), report("g1"));
    for seams in [&plain, &tangent] {
        assert_eq!(
            seams.len(),
            4,
            "the surfaces are separate and still compared"
        );
        assert!(worst(seams, "gap") < 0.01);
        for seam in seams {
            assert_eq!(seam["points"].as_array().unwrap().len(), 33);
            assert_eq!(seam["edges"].as_array().unwrap().len(), 2);
        }
    }
    assert!(worst(&plain, "angle") > 1.0, "{}", worst(&plain, "angle"));
    assert!(
        worst(&tangent, "angle") < 0.05,
        "{}",
        worst(&tangent, "angle")
    );

    let square = [[7.0, 7.0], [13.0, 7.0], [13.0, 13.0], [7.0, 13.0]];
    let (steps, edges) = holed(vault(), &square);
    let jumps = |continuity: &[&str]| {
        let mut steps = steps.clone();
        steps.push(patch(4, &edges, continuity, 1.0));
        let mut jumps: Vec<f64> = found(&build(&steps).unwrap(), &[1, 4])
            .iter()
            .filter(|seam| value(seam, "angle") < 0.05)
            .map(|seam| value(seam, "curvature"))
            .collect();
        jumps.sort_by(f64::total_cmp);
        jumps
    };
    assert!(jumps(&["g2", "g0"])[1] < 1e-3);
}

#[test]
fn surfaces_edge_to_edge_are_compared_whichever_way_they_look() {
    let beside = |gap: f64| {
        let steps = [
            lid(1, &rectangle(0.0, 10.0, 10.0), 0.0),
            lid(2, &rectangle(10.0 + gap, 10.0, 10.0), 0.0),
        ];
        steps.to_vec()
    };
    // The planes run on into each other, so only the edges tell that there is a gap.
    let part = build(&beside(0.05)).unwrap();
    let seams = found(&part, &[1, 2]);
    assert_eq!(seams.len(), 1);
    assert!((value(&seams[0], "gap") - 0.05).abs() < 1e-6);
    assert!(value(&seams[0], "angle") < 1e-6);
    assert!(found(&part, &[1]).is_empty());
    assert!(found(&build(&beside(0.5)).unwrap(), &[1, 2]).is_empty());

    for turned in [vec![], vec![1], vec![2], vec![1, 2]] {
        let mut steps = beside(0.0);
        if !turned.is_empty() {
            steps.push(json!({ "kind": "reverse_normal", "id": 3, "bodies": turned }));
        }
        let seams = found(&build(&steps).unwrap(), &[1, 2]);
        assert_eq!(seams.len(), 1);
        assert!(value(&seams[0], "angle") < 1e-6, "{turned:?}");
        // A wall on the edge of a floor.
        steps[1] = walls(2, &rectangle(0.0, 10.0, 10.0)[..1], 10.0);
        let seams = found(&build(&steps).unwrap(), &[1, 2]);
        assert_eq!(seams.len(), 1);
        close(value(&seams[0], "angle"), 90.0);
    }
}

/// The panel leaves out the proofs of the kernel's own report, and nothing else.
#[test]
fn seams_inside_a_body_are_those_of_the_kernel() {
    let cube = |size: f64| json!({ "type": "box", "length": size, "width": size, "height": size });
    let mut hollow = primitive(2, cube(4.0));
    hollow["point"] = json!([0.0, 0.0, 3.0]);
    hollow["operation"] = json!("cut");
    hollow["target"] = json!(1);
    let (mut patched, edges) = holed(hill(), &SKEW);
    patched.extend([patch(4, &edges, &["g1"], 1.0), stitch(5, &[1, 4], 0.01)]);
    let around = primitive(1, cube(10.0));
    for (steps, count) in [(vec![around, hollow], 24), (patched, 4)] {
        let part = build(&steps).unwrap();
        let seams = found(&part, &[1]);
        assert_eq!(seams.len(), count);
        let body = &part.body(1).unwrap().solid.body;
        let (_, order) = body.to_record().unwrap();
        for seam in &seams {
            let edge = seam["edges"][0].as_u64().unwrap() as usize;
            let tolerances = ContinuityTolerances {
                gap_mm: 1e-2,
                angle_rad: 1e-3,
                curvature_per_mm: 1e-3,
                curvature_change_per_mm2: 1.0,
                curvature_change_rate_per_mm3: 1.0,
            };
            let report = body
                .continuity_report(&order, &[edge], 33, tolerances)
                .unwrap();
            let [own] = &report.seams[..] else {
                panic!("one edge is one seam");
            };
            let most = |values: Vec<f64>| values.into_iter().fold(0.0, f64::max);
            let stations = own.stations.iter();
            assert_eq!(
                value(seam, "gap"),
                most(stations.clone().map(|s| s.gap_mm).collect())
            );
            assert_eq!(
                value(seam, "angle"),
                most(stations.clone().map(|s| s.normal_angle_deg).collect())
            );
            assert_eq!(
                value(seam, "curvature"),
                most(stations.map(|s| s.curvature_jump_per_mm).collect())
            );
        }
    }
}

#[test]
fn curvature_is_found_all_over_a_free_form_surface() {
    for steps in [
        vec![hill()],
        vec![vault()],
        vec![walls(1, &rectangle(0.0, 10.0, 10.0), 10.0)],
    ] {
        let part = build(&steps).unwrap();
        let made = curved_mesh(&part.bodies[0].solid.body).unwrap();
        assert!(made.curvatures.iter().all(|k| k[0] < 10.0 && k[0] >= k[1]));
    }
}

fn primitive(id: u32, shape: Value) -> Value {
    json!({ "kind": "primitive", "id": id, "plane": { "axis": "XY", "offset": 0.0 },
        "point": [0.0, 0.0, 0.0], "operation": "new", "shape": shape })
}

fn curved(steps: &[Value]) -> CurvedMesh {
    let part = build(steps).unwrap();
    let made = curved_mesh(&part.bodies[0].solid.body).unwrap();
    assert_eq!(made.curvatures.len(), made.mesh.positions.len());
    assert_eq!(made.mesh.normals.len(), made.mesh.positions.len());
    made
}

fn near(found: [f32; 2], expected: [f64; 2]) -> bool {
    found
        .iter()
        .zip(expected)
        .all(|(found, expected)| (f64::from(*found) - expected).abs() < 1e-3)
}

#[test]
fn curvature_is_positive_where_a_face_bulges() {
    let ball = curved(&[primitive(1, json!({ "type": "sphere", "radius": 5.0 }))]);
    assert!(ball.curvatures.iter().all(|&k| near(k, [0.2, 0.2])));

    let rod = json!({ "type": "cylinder", "diameter": 8.0, "height": 20.0 });
    let rod = curved(&[primitive(1, rod)]);
    assert!(rod.curvatures.iter().any(|&k| near(k, [0.25, 0.0])));
    assert!(
        rod.curvatures
            .iter()
            .all(|&k| near(k, [0.25, 0.0]) || near(k, [0.0, 0.0]))
    );
    // Each face has vertices of its own, so none is in between.
    for (triangle, face) in rod.mesh.triangles.iter().zip(&rod.mesh.tri_face) {
        let flat = near(rod.curvatures[triangle[0] as usize], [0.0, 0.0]);
        for (other, other_face) in rod.mesh.triangles.iter().zip(&rod.mesh.tri_face) {
            if face == other_face {
                let same = near(rod.curvatures[other[0] as usize], [0.0, 0.0]);
                assert_eq!(flat, same);
            }
        }
    }
}

#[test]
fn a_ring_curves_both_ways() {
    let ring = json!({ "type": "torus", "majorRadius": 15.0, "minorRadius": 5.0 });
    let ring = curved(&[primitive(1, ring)]);
    assert!(
        ring.curvatures
            .iter()
            .all(|k| k[0] < UNKNOWN && k[0] >= k[1])
    );
    let least = ring.curvatures.iter().map(|k| k[1]).fold(1.0, f32::min);
    let most = ring.curvatures.iter().map(|k| k[1]).fold(-1.0, f32::max);
    assert!((least + 0.1).abs() < 2e-3, "{least}");
    assert!((most - 0.05).abs() < 2e-3, "{most}");
}
