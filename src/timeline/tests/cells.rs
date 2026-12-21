use solidcore_record::{Loop2, Plane, Region2, Vec2, Vec3};

use crate::timeline::Part;
use crate::timeline::steps::{ExtrusionExtents, ExtrusionStep, Operation, Step};

use super::{cell_grid, cell_plan, new_solid, plate_with, rectangle};

#[test]
fn cell_grid_cuts_each_shape_through_a_plate() {
    for (shape, angle) in [
        ("hexagon", 0.0),
        ("square", 0.0),
        ("circle", 0.0),
        ("hexagon", 30.0),
        ("square", 20.0),
    ] {
        let grid = cell_grid(serde_json::json!({ "shape": shape, "angle": angle }));
        let open = cell_plan(&grid).open_area;
        let part = plate_with(grid).unwrap_or_else(|err| panic!("{shape} {angle}: {err}"));
        assert_eq!(part.bodies.len(), 1);
        let volume = part.bodies[0].solid.volume().unwrap();
        let expected = 18000.0 - 3.0 * open;
        assert!(
            (volume - expected).abs() < 1e-3 * expected,
            "{shape} {angle}: {volume} vs {expected}"
        );
        // The plate keeps its own face names through the cut.
        let keys = part.bodies[0].face_keys();
        assert!(
            keys.iter()
                .flatten()
                .any(|key| key.feature == 1 && key.role == "end"),
            "{shape}: {keys:?}"
        );
    }
}

#[test]
fn cell_grid_keeps_out_of_profile_holes() {
    let mut field = rectangle(0.0, 0.0, 100.0, 60.0);
    field.holes.push(Loop2::circle(Vec2::new(50.0, 30.0), 12.0));
    let grid = cell_grid(serde_json::json!({ "profiles": [field] }));
    let plain = cell_plan(&cell_grid(serde_json::json!({})));
    let plan = cell_plan(&grid);
    assert!(plan.cells.len() < plain.cells.len());
    let part = plate_with(grid).unwrap();
    let volume = part.bodies[0].solid.volume().unwrap();
    let expected = 18000.0 - 3.0 * plan.open_area;
    assert!(
        (volume - expected).abs() < 1e-3 * expected,
        "{volume} vs {expected}"
    );
}

#[test]
fn cell_grid_depth_and_direction() {
    let open = cell_plan(&cell_grid(serde_json::json!({}))).open_area;
    for (direction, depth, cut) in [
        ("along", 1.0, 1.0),
        ("symmetric", 1.0, 1.0),
        ("along", 5.0, 3.0),
    ] {
        let grid = cell_grid(
            serde_json::json!({ "throughAll": false, "direction": direction, "depth": depth }),
        );
        let part = plate_with(grid).unwrap_or_else(|err| panic!("{direction}: {err}"));
        let volume = part.bodies[0].solid.volume().unwrap();
        let expected = 18000.0 - cut * open;
        assert!(
            (volume - expected).abs() < 1e-3 * expected,
            "{direction} {depth}: {volume} vs {expected}"
        );
    }
    // Against the normal, the cells start at the plate's bottom and miss it.
    let grid =
        cell_grid(serde_json::json!({ "throughAll": false, "direction": "reverse", "depth": 1.0 }));
    let error = plate_with(grid).err().unwrap();
    assert!(error.contains("No body"), "{error}");
    // Through all reaches the plate from a sketch plane above it.
    let above = serde_json::to_value(Plane {
        origin: Vec3::new(0.0, 0.0, 10.0),
        ..Plane::XY
    })
    .unwrap();
    let part = plate_with(cell_grid(serde_json::json!({ "plane": above }))).unwrap();
    let volume = part.bodies[0].solid.volume().unwrap();
    assert!((volume - (18000.0 - 3.0 * open)).abs() < 1.0, "{volume}");
}

#[test]
fn cell_grid_cuts_only_the_chosen_bodies() {
    let steps = |targets: serde_json::Value| {
        vec![
            new_solid(1, rectangle(0.0, 0.0, 40.0, 30.0), 3.0),
            new_solid(3, rectangle(60.0, 0.0, 40.0, 30.0), 3.0),
            cell_grid(
                serde_json::json!({ "id": 4, "profiles": [rectangle(0.0, 0.0, 100.0, 30.0)], "targets": targets }),
            ),
        ]
    };
    let volumes = |part: &Part| {
        part.bodies
            .iter()
            .map(|body| body.solid.volume().unwrap())
            .collect::<Vec<_>>()
    };
    let all = volumes(&Part::build(steps(serde_json::json!([]))).unwrap());
    assert!(all.iter().all(|v| *v < 3600.0 - 1.0), "{all:?}");
    let one = volumes(&Part::build(steps(serde_json::json!([3]))).unwrap());
    assert!(
        (one[0] - 3600.0).abs() < 1e-6 && one[1] < 3600.0 - 1.0,
        "{one:?}"
    );
}

#[test]
fn cell_grid_reports_bad_input() {
    let cases = [
        (serde_json::json!({ "cellSize": 200.0 }), "No cells fit"),
        (
            serde_json::json!({ "cellSize": 0.4, "web": 0.2, "margin": 0.0 }),
            "2000",
        ),
        (
            serde_json::json!({ "clip": "snap", "shape": "voronoi" }),
            "Snap",
        ),
        (
            serde_json::json!({ "suppressedCells": [[0, 0, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, -1, 0]], "cellSize": 30.0, "margin": 2.0 }),
            "suppressed",
        ),
        (serde_json::json!({ "mode": "raised" }), "Through all"),
        (
            serde_json::json!({ "shape": "polygon", "sides": 2 }),
            "sides",
        ),
        (serde_json::json!({ "cornerRadius": 7.0 }), "Corner radius"),
        (serde_json::json!({ "web": 0.0 }), "Web"),
        (serde_json::json!({ "profiles": [] }), "profile"),
        (
            serde_json::json!({ "throughAll": false, "depth": 0.0 }),
            "depth",
        ),
    ];
    for (extra, expected) in cases {
        let error = plate_with(cell_grid(extra.clone())).err().unwrap();
        assert!(error.contains(expected), "{extra}: {error}");
    }
}

#[test]
fn cell_grid_snaps_and_suppresses_cells() {
    // Snap: the plate's long edges run along the hexagons' rows, so they move onto the
    // grid; fewer, whole cells along them.
    let free = cell_plan(&cell_grid(serde_json::json!({ "clip": "free" })));
    let snap = cell_plan(&cell_grid(serde_json::json!({ "clip": "snap" })));
    let inset = cell_plan(&cell_grid(
        serde_json::json!({ "clip": "snap", "snapInset": 1 }),
    ));
    assert!(snap.cells.len() < free.cells.len() && inset.cells.len() < snap.cells.len());
    assert!(inset.open_area < snap.open_area);
    // Suppressed cells leave the grid, and the preview shows them apart.
    let all = cell_plan(&cell_grid(serde_json::json!({})));
    let (first, second) = (all.keys[0], all.keys[7]);
    let grid = cell_grid(serde_json::json!({ "suppressedCells": [first, second, [999, 999, 0]] }));
    let fewer = cell_plan(&grid);
    assert_eq!(fewer.cells.len(), all.cells.len() - 2);
    assert!(!fewer.keys.contains(&first) && !fewer.keys.contains(&second));
    assert!(
        (all.open_area - fewer.open_area - 2.0 * all.open_area / all.cells.len() as f64).abs()
            < 1e-6
    );
    let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
    let Step::CellGrid(step) = grid else { panic!() };
    let preview = part.cell_grid_preview(&step).unwrap();
    assert_eq!(preview.count, all.cells.len() - 2);
    assert_eq!(preview.outlines.len(), all.cells.len());
    assert_eq!(preview.outline_suppressed.iter().filter(|s| **s).count(), 2);
    let dimmed: Vec<_> = preview
        .outline_cells
        .iter()
        .zip(&preview.outline_suppressed)
        .filter(|(_, s)| **s)
        .map(|(k, _)| *k)
        .collect();
    assert_eq!(dimmed, vec![first, second]);
    // The anchor: the plate's centre unless given.
    assert_eq!(preview.anchor, [50.0, 30.0, 0.0]);
    let Step::CellGrid(moved) = cell_grid(serde_json::json!({ "anchor": [10.0, 5.0] })) else {
        panic!()
    };
    assert_eq!(
        part.cell_grid_preview(&moved).unwrap().anchor,
        [10.0, 5.0, 0.0]
    );
    let volume = |grid: Step| plate_with(grid).unwrap().bodies[0].solid.volume().unwrap();
    let whole = volume(cell_grid(serde_json::json!({})));
    let less = volume(cell_grid(
        serde_json::json!({ "suppressedCells": [first, second] }),
    ));
    assert!(
        (less - whole - 2.0 * 3.0 * all.open_area / all.cells.len() as f64).abs() < 1e-3,
        "{whole} {less}"
    );
}

#[test]
fn cell_grid_cuts_and_raises_sketch_cells() {
    let brick = rectangle(10.0, 4.0, 12.0, 4.0);
    let bricks = serde_json::json!({
        "shape": "sketch", "cellProfile": brick, "pitchX": 14.0, "pitchY": 6.0, "stagger": 0.5,
        "web": 1.0, "clip": "free", "cellAngle": 15.0,
    });
    // Turned 15°, 14×6 pitches are too tight: widen them.
    let error = plate_with(cell_grid(bricks.clone())).err().unwrap();
    assert!(error.contains("closer than the web"), "{error}");
    let mut bricks = bricks;
    bricks["cellAngle"] = serde_json::json!(0.0);
    let grid = cell_grid(bricks.clone());
    let plan = cell_plan(&grid);
    assert!(plan.cells.len() > 25, "{}", plan.cells.len());
    let volume = plate_with(grid).unwrap().bodies[0].solid.volume().unwrap();
    assert!(
        (volume - (18000.0 - 3.0 * plan.open_area)).abs() < 1e-2,
        "{volume}"
    );
    let mut raised = bricks.clone();
    raised["mode"] = serde_json::json!("raised");
    raised["throughAll"] = serde_json::json!(false);
    raised["depth"] = serde_json::json!(1.0);
    raised["targets"] = serde_json::json!([1]);
    let plane = serde_json::to_value(Plane {
        origin: Vec3::new(0.0, 0.0, 3.0),
        ..Plane::XY
    })
    .unwrap();
    raised["plane"] = plane;
    let grid = cell_grid(raised);
    let open = cell_plan(&grid).open_area;
    let volume = plate_with(grid).unwrap().bodies[0].solid.volume().unwrap();
    assert!((volume - (18000.0 + open)).abs() < 1e-2, "{volume}");
    // A profile with a hole, none, and Snap are refused.
    let mut holed = brick.clone();
    holed.holes.push(Loop2::circle(Vec2::new(16.0, 6.0), 1.0));
    for (extra, expected) in [
        (
            serde_json::json!({ "shape": "sketch", "cellProfile": holed, "pitchX": 14.0, "pitchY": 6.0, "web": 1.0 }),
            "holes",
        ),
        (
            serde_json::json!({ "shape": "sketch", "pitchX": 14.0, "pitchY": 6.0 }),
            "sketch profile",
        ),
        (
            serde_json::json!({ "shape": "sketch", "cellProfile": brick, "pitchX": 14.0, "pitchY": 6.0, "web": 1.0, "clip": "snap" }),
            "Snap",
        ),
        (
            serde_json::json!({ "shape": "sketch", "cellProfile": brick, "pitchX": 0.0, "pitchY": 3.0 }),
            "Pitch X",
        ),
    ] {
        let error = plate_with(cell_grid(extra.clone())).err().unwrap();
        assert!(error.contains(expected), "{extra}: {error}");
    }
}

/// Load test: plan, preview, build and mesh of hexagons (Whole) and Voronoi cells (Free)
/// near 500, 1000 and the 2000-cell limit, on a plate grown to fit them, then one cell over.
/// `cargo test --release --lib cell_grid_load -- --ignored --nocapture`; `CELL_GRID_LOAD=1000`
/// picks the counts.
#[test]
#[ignore = "load test: run in release with --ignored --nocapture"]
fn cell_grid_load() {
    use std::time::Instant;
    let counts: Vec<usize> = std::env::var("CELL_GRID_LOAD")
        .ok()
        .map(|s| s.split(',').filter_map(|c| c.trim().parse().ok()).collect())
        .unwrap_or_else(|| vec![500, 1000, 1950]);
    let ms = |t: Instant| t.elapsed().as_secs_f64() * 1e3;
    let grid_on = |shape: &str, clip: &str, w: f64, h: f64| {
        serde_json::from_value::<Step>(serde_json::json!({
            "kind": "cell_grid", "id": 2, "profiles": [rectangle(0.0, 0.0, w, h)],
            "shape": shape, "clip": clip, "cellSize": 6.0, "web": 1.5, "margin": 2.0,
        }))
        .unwrap()
    };
    let cell_plan_of = |grid: &Step| {
        let Step::CellGrid(step) = grid else { panic!() };
        step.plan()
    };
    // The plate's sides, 5:3, that hold about `n` cells.
    let size_for = |shape: &str, clip: &str, n: usize| {
        let mut scale = (n as f64 / 120.0).sqrt();
        for _ in 0..6 {
            let Step::CellGrid(step) = grid_on(shape, clip, 100.0 * scale, 60.0 * scale) else {
                panic!()
            };
            // Past the limit the plan is refused: come back under it.
            match step.plan() {
                Ok(plan) => scale *= (n as f64 / plan.cells.len() as f64).sqrt(),
                Err(_) => scale *= 0.99,
            }
        }
        while cell_plan_of(&grid_on(shape, clip, 100.0 * scale, 60.0 * scale)).is_err() {
            scale *= 0.99;
        }
        (100.0 * scale, 60.0 * scale)
    };
    println!("shape | clip | cells | plan | preview | build | mesh | total  [ms]");
    let shapes =
        std::env::var("CELL_GRID_LOAD_SHAPES").unwrap_or_else(|_| "hexagon,voronoi".into());
    for (shape, clip) in [("hexagon", "whole"), ("voronoi", "free")] {
        if !shapes.contains(shape) {
            continue;
        }
        for &n in &counts {
            let (w, h) = size_for(shape, clip, n);
            let grid = grid_on(shape, clip, w, h);
            let t = Instant::now();
            let plan = cell_plan(&grid);
            let plan_ms = ms(t);
            let plate = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, w, h), 3.0)]).unwrap();
            let Step::CellGrid(step) = &grid else {
                panic!()
            };
            let t = Instant::now();
            let preview = plate.cell_grid_preview(step).unwrap();
            let preview_ms = ms(t);
            let t = Instant::now();
            let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, w, h), 3.0), grid])
                .unwrap_or_else(|e| panic!("{shape} {n}: {e}"));
            let build_ms = ms(t);
            let t = Instant::now();
            crate::model::mesh_body(&part.bodies[0].solid.body).unwrap();
            let mesh_ms = ms(t);
            let volume = part.bodies[0].solid.volume().unwrap();
            let expected = w * h * 3.0 - 3.0 * preview.open_area;
            assert!(
                (volume - expected).abs() < 1e-3 * expected,
                "{shape} {n}: {volume} vs {expected}"
            );
            println!(
                "{shape} | {clip} | {} | {plan_ms:.0} | {preview_ms:.0} | {build_ms:.0} | {mesh_ms:.0} | {:.0}  (large: {})",
                plan.cells.len(),
                preview_ms + build_ms + mesh_ms,
                preview.large
            );
        }
        // Just over the limit: refused, before any cutting, with what to change.
        let (mut w, mut h) = size_for(shape, clip, 1950);
        let error = loop {
            (w, h) = (w * 1.005, h * 1.005);
            if let Err(error) = cell_plan_of(&grid_on(shape, clip, w, h)) {
                break error;
            }
        };
        println!("{shape} over the limit: {error}");
        assert!(error.contains("2000"), "{error}");
    }
}

#[test]
fn cell_grid_takes_a_body_face_as_its_field() {
    let top = serde_json::json!([{ "feature": 1, "role": "end" }]);
    let on_face = |extra: serde_json::Value| {
        let mut step = serde_json::json!({ "profiles": [], "faces": top });
        for (key, value) in extra.as_object().unwrap() {
            step[key] = value.clone();
        }
        cell_grid(step)
    };
    let plate = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
    let Step::CellGrid(step) = on_face(serde_json::json!({})) else {
        panic!()
    };
    let preview = plate.cell_grid_preview(&step).unwrap();
    // The top face is the field, the plate the body cut, and the grid on the face's plane.
    assert!(
        (preview.field_area - 6000.0).abs() < 1e-6,
        "{}",
        preview.field_area
    );
    assert_eq!(preview.targets, vec![1]);
    assert!(
        preview
            .outlines
            .iter()
            .flatten()
            .all(|p| (p[2] - 3.0).abs() < 1e-9)
    );
    let anchor = preview.anchor;
    assert!(
        (anchor[0] - 50.0).abs() < 1e-9
            && (anchor[1] - 30.0).abs() < 1e-9
            && (anchor[2] - 3.0).abs() < 1e-9,
        "{anchor:?}"
    );
    let volume = |grid: Step, steps: Vec<Step>| {
        let mut steps = steps;
        steps.push(grid);
        let part = Part::build(steps).unwrap();
        assert_eq!(part.bodies.len(), 1);
        part.bodies[0].solid.volume().unwrap()
    };
    let plate_steps = || vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)];
    let through = volume(on_face(serde_json::json!({})), plate_steps());
    assert!(
        (through - (18000.0 - 3.0 * preview.open_area)).abs() < 1e-2,
        "{through}"
    );
    // Not through all: against the face's normal goes into the plate, along it stands out.
    let into = volume(
        on_face(serde_json::json!({ "throughAll": false, "direction": "reverse", "depth": 1.0 })),
        plate_steps(),
    );
    assert!(
        (into - (18000.0 - preview.open_area)).abs() < 1e-2,
        "{into}"
    );
    let raised =
        on_face(serde_json::json!({ "mode": "raised", "throughAll": false, "depth": 2.0 }));
    let Step::CellGrid(raised_step) = &raised else {
        panic!()
    };
    let raised_open = plate.cell_grid_preview(raised_step).unwrap().open_area;
    let up = volume(raised, plate_steps());
    assert!((up - (18000.0 + 2.0 * raised_open)).abs() < 1e-2, "{up}");

    // A bore cut through the plate before the grid: the face keeps its name, and the bore is
    // a keep-out.
    let bore = || {
        Step::Extrusion(ExtrusionStep {
            id: 3,
            support: None,
            plane: None,
            profile: Some(Region2 {
                outer: Loop2::circle(Vec2::new(50.0, 30.0), 8.0),
                holes: vec![],
            }),
            depth: 10.0,
            profiles: vec![],
            faces: vec![],
            taper_angle: 0.0,
            extents: ExtrusionExtents::default(),
            operation: Operation::Cut,
            target: Some(1),
            reverse: true,
            sides: vec![],
            circular_sides: vec![],
            curve_sides: vec![],
        })
    };
    let bored = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0),
        bore(),
    ])
    .unwrap();
    let Step::CellGrid(step) = on_face(serde_json::json!({ "id": 4, "clip": "free" })) else {
        panic!()
    };
    let preview = bored.cell_grid_preview(&step).unwrap();
    let hole = std::f64::consts::PI * 64.0;
    assert!(
        (preview.field_area - (6000.0 - hole)).abs() < 1e-3,
        "{}",
        preview.field_area
    );
    let cut = volume(
        on_face(serde_json::json!({ "id": 4, "clip": "free" })),
        vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0), bore()],
    );
    assert!(
        (cut - (18000.0 - 3.0 * hole - 3.0 * preview.open_area)).abs() < 1e-1,
        "{cut}"
    );

    // A missing face, and a curved one, are refused.
    let missing = on_face(serde_json::json!({ "faces": [{ "feature": 9, "role": "end" }] }));
    let error = Part::build(vec![
        new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0),
        missing,
    ])
    .err()
    .unwrap();
    assert!(error.contains("missing"), "{error}");
    let disc = Part::build(vec![new_solid(
        1,
        Region2 {
            outer: Loop2::circle(Vec2::new(0.0, 0.0), 20.0),
            holes: vec![],
        },
        3.0,
    )])
    .unwrap();
    let side = disc.bodies[0]
        .face_axes
        .iter()
        .flatten()
        .find(|axis| !axis.planar)
        .unwrap()
        .key
        .clone();
    let Step::CellGrid(step) = on_face(serde_json::json!({ "faces": [side] })) else {
        panic!()
    };
    let error = disc.cell_grid_preview(&step).err().unwrap();
    assert!(error.contains("planar"), "{error}");
}

#[test]
fn cell_grid_preview_has_outlines_on_the_plane() {
    let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
    let Step::CellGrid(step) = cell_grid(serde_json::json!({ "shape": "circle", "cellSize": 6.0 }))
    else {
        panic!()
    };
    let preview = part.cell_grid_preview(&step).unwrap();
    assert_eq!(preview.count, preview.outlines.len());
    assert!(preview.count > 50 && !preview.large);
    assert_eq!(preview.targets, vec![1]);
    assert!(
        preview
            .outlines
            .iter()
            .flatten()
            .all(|p| p[2] == 0.0 && (0.0..=100.0).contains(&p[0]))
    );
    assert!(preview.open_area > 0.0 && preview.open_area < preview.field_area);
}

#[test]
fn cell_grid_cuts_and_raises_voronoi_cells() {
    let top = serde_json::to_value(Plane {
        origin: Vec3::new(0.0, 0.0, 3.0),
        ..Plane::XY
    })
    .unwrap();
    // Cut plain by the raised and free cases; round corners are arcs, the slowest to cut,
    // so fewer, larger cells.
    for extra in [
        serde_json::json!({ "shape": "voronoi", "seed": 12, "irregularity": 1.0, "cornerRadius": 0.8, "cellSize": 16.0 }),
        serde_json::json!({ "shape": "voronoi", "clip": "free", "angle": 20.0 }),
        serde_json::json!({
            "shape": "voronoi", "plane": top, "mode": "raised", "throughAll": false, "depth": 2.0,
            "targets": [1],
        }),
    ] {
        let grid = cell_grid(extra.clone());
        let open = cell_plan(&grid).open_area;
        let raised = extra["mode"] == "raised";
        let part = plate_with(grid).unwrap_or_else(|err| panic!("{extra}: {err}"));
        assert_eq!(part.bodies.len(), 1);
        let volume = part.bodies[0].solid.volume().unwrap();
        let expected = if raised {
            18000.0 + 2.0 * open
        } else {
            18000.0 - 3.0 * open
        };
        assert!(
            (volume - expected).abs() < 1e-3 * expected,
            "{extra}: {volume} vs {expected}"
        );
    }
    // 6 mm cells on the plate: the WebAssembly test (tests/cell-grid.test.ts) expects the same.
    let plan = cell_plan(&cell_grid(
        serde_json::json!({ "shape": "voronoi", "cellSize": 6.0 }),
    ));
    assert_eq!(plan.cells.len(), 149);
    assert!(
        (plan.open_area - 2503.203445366).abs() < 1e-6,
        "{}",
        plan.open_area
    );
    let error = plate_with(cell_grid(
        serde_json::json!({ "shape": "voronoi", "irregularity": 1.5 }),
    ))
    .err()
    .unwrap();
    assert!(error.contains("Irregularity"), "{error}");
}

#[test]
fn cell_grid_cuts_triangles_polygons_and_round_corners() {
    // Round corners are arcs, the slowest to cut: fewer, larger cells.
    for extra in [
        serde_json::json!({ "shape": "triangle" }),
        serde_json::json!({ "shape": "triangle", "angle": 15.0, "cornerRadius": 0.5, "cellSize": 20.0 }),
        serde_json::json!({ "shape": "polygon", "sides": 5 }),
        serde_json::json!({ "shape": "polygon", "sides": 8, "cornerRadius": 1.0, "cellSize": 20.0 }),
        serde_json::json!({ "shape": "hexagon", "cornerRadius": 1.5, "cellSize": 16.0 }),
    ] {
        let grid = cell_grid(extra.clone());
        let open = cell_plan(&grid).open_area;
        let part = plate_with(grid).unwrap_or_else(|err| panic!("{extra}: {err}"));
        let volume = part.bodies[0].solid.volume().unwrap();
        let expected = 18000.0 - 3.0 * open;
        assert!(
            (volume - expected).abs() < 1e-3 * expected,
            "{extra}: {volume} vs {expected}"
        );
    }
}

#[test]
fn cell_grid_clips_free_at_the_outline_and_keep_outs() {
    let mut field = rectangle(0.0, 0.0, 100.0, 60.0);
    field.holes.push(Loop2::circle(Vec2::new(40.0, 30.0), 10.0));
    for (clip, keep_out, margin) in [
        ("free", "same", 2.0),
        ("free", "whole", 2.0),
        ("whole", "free", 2.0),
        ("free", "free", 0.0),
    ] {
        let grid = cell_grid(serde_json::json!({
            "profiles": [field], "clip": clip, "keepOutClip": keep_out, "margin": margin,
            "shape": "square", "angle": 10.0,
        }));
        let plan = cell_plan(&grid);
        let mut plate = field.clone();
        plate.holes.clear();
        let part = Part::build(vec![new_solid(1, plate, 3.0), grid])
            .unwrap_or_else(|err| panic!("{clip}/{keep_out}/{margin}: {err}"));
        let volume = part.bodies[0].solid.volume().unwrap();
        let expected = 18000.0 - 3.0 * plan.open_area;
        assert!(
            (volume - expected).abs() < 1e-3 * expected,
            "{clip}/{keep_out}/{margin}: {volume} vs {expected}"
        );
    }
}

#[test]
fn cell_grid_raises_cells_onto_a_plate_or_as_a_body() {
    let top = serde_json::to_value(Plane {
        origin: Vec3::new(0.0, 0.0, 3.0),
        ..Plane::XY
    })
    .unwrap();
    let raised = cell_grid(serde_json::json!({
        "plane": top, "mode": "raised", "throughAll": false, "depth": 2.0, "targets": [1],
    }));
    let open = cell_plan(&raised).open_area;
    let part = plate_with(raised).unwrap();
    assert_eq!(part.bodies.len(), 1);
    let volume = part.bodies[0].solid.volume().unwrap();
    assert!((volume - (18000.0 + 2.0 * open)).abs() < 1e-2, "{volume}");
    // Symmetric about the plate's top: half sunk into it, half standing on it.
    let half = cell_grid(serde_json::json!({
        "plane": top, "mode": "raised", "throughAll": false, "depth": 1.0, "direction": "symmetric",
        "targets": [1],
    }));
    let volume = plate_with(half).unwrap().bodies[0].solid.volume().unwrap();
    assert!((volume - (18000.0 + open)).abs() < 1e-2, "{volume}");
    // One cell of its own, away from the plate, is a new body.
    let far = serde_json::to_value(Plane {
        origin: Vec3::new(0.0, 0.0, 20.0),
        ..Plane::XY
    })
    .unwrap();
    let single = cell_grid(serde_json::json!({
        "plane": far, "mode": "raised", "throughAll": false, "depth": 2.0,
        "profiles": [rectangle(0.0, 0.0, 12.0, 12.0)], "shape": "circle", "cellSize": 6.0,
    }));
    let part = plate_with(single).unwrap();
    assert_eq!(part.bodies.len(), 2);
    assert_eq!(part.bodies[1].id, 2);
    let volume = part.bodies[1].solid.volume().unwrap();
    assert!(
        (volume - 2.0 * std::f64::consts::PI * 9.0).abs() < 1e-3,
        "{volume}"
    );
    // Many cells in the air make no one solid.
    let loose = cell_grid(serde_json::json!({
        "plane": far, "mode": "raised", "throughAll": false, "depth": 2.0,
    }));
    let error = plate_with(loose).err().unwrap();
    assert!(error.contains("stand on a body"), "{error}");
    // A chosen body the cells do not touch is named.
    let apart = cell_grid(serde_json::json!({
        "plane": far, "mode": "raised", "throughAll": false, "depth": 2.0, "targets": [1],
    }));
    let error = plate_with(apart).err().unwrap();
    assert!(error.contains("do not touch"), "{error}");
}

#[test]
fn cell_grid_preview_finds_the_body_raised_cells_stand_on() {
    let part = Part::build(vec![new_solid(1, rectangle(0.0, 0.0, 100.0, 60.0), 3.0)]).unwrap();
    for (z, expected) in [(3.0, vec![1]), (0.0, vec![1]), (10.0, vec![])] {
        let plane = serde_json::to_value(Plane {
            origin: Vec3::new(0.0, 0.0, z),
            ..Plane::XY
        })
        .unwrap();
        let Step::CellGrid(step) = cell_grid(serde_json::json!({
            "plane": plane, "mode": "raised", "throughAll": false, "depth": 2.0,
        })) else {
            panic!()
        };
        assert_eq!(
            part.cell_grid_preview(&step).unwrap().targets,
            expected,
            "z {z}"
        );
    }
}

#[test]
#[ignore = "timing: cargo test --release --lib cell_grid_timing -- --ignored --nocapture"]
fn cell_grid_timing() {
    let mut field = rectangle(0.0, 0.0, 100.0, 60.0);
    field.holes.push(Loop2::circle(Vec2::new(40.0, 30.0), 10.0));
    let top = serde_json::to_value(Plane {
        origin: Vec3::new(0.0, 0.0, 3.0),
        ..Plane::XY
    })
    .unwrap();
    for (name, extra) in [
        ("hexagon", serde_json::json!({})),
        ("square", serde_json::json!({ "shape": "square" })),
        ("circle", serde_json::json!({ "shape": "circle" })),
        ("triangle", serde_json::json!({ "shape": "triangle" })),
        ("polygon 8", serde_json::json!({ "shape": "polygon" })),
        (
            "polygon 8 r1",
            serde_json::json!({ "shape": "polygon", "cornerRadius": 1.0 }),
        ),
        ("hexagon r1", serde_json::json!({ "cornerRadius": 1.0 })),
        (
            "triangle r0.5",
            serde_json::json!({ "shape": "triangle", "cornerRadius": 0.5 }),
        ),
        (
            "hexagon free+hole",
            serde_json::json!({ "clip": "free", "profiles": [field] }),
        ),
        ("voronoi", serde_json::json!({ "shape": "voronoi" })),
        (
            "voronoi r1",
            serde_json::json!({ "shape": "voronoi", "cornerRadius": 1.0 }),
        ),
        (
            "voronoi 3 mm",
            serde_json::json!({ "shape": "voronoi", "cellSize": 3.0, "web": 0.8, "margin": 1.0 }),
        ),
        (
            "hexagon raised",
            serde_json::json!({ "plane": top, "mode": "raised", "throughAll": false, "depth": 2.0, "targets": [1] }),
        ),
    ] {
        let grid = cell_grid(extra);
        let started = std::time::Instant::now();
        let cells = cell_plan(&grid).cells.len();
        let planned = started.elapsed().as_secs_f64() * 1000.0;
        let started = std::time::Instant::now();
        plate_with(grid).unwrap();
        println!(
            "{name}: {cells} cells, plan {planned:.0} ms, build {:.0} ms",
            started.elapsed().as_secs_f64() * 1000.0
        );
    }
}
