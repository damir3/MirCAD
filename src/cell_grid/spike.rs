//! Speed spike for cutting a cell grid: how long the kernel takes to cut hundreds of cells
//! through a plate, one boolean against a 2D difference extruded once. Ignored by default:
//!
//! `cargo test --release --lib cell_grid::spike -- --ignored --nocapture`
//!
//! `CELL_GRID_SPIKE=100,500` picks the approximate cell counts (default 100, 500, 2000).
//!
//! To time it in WebAssembly, declare this module for `target_arch = "wasm32"` too, export
//! `run(scale_for(n))` through `#[wasm_bindgen]`, build the release wasm and call the export
//! from node (`wasm-bindgen --target nodejs`): the clock below works there.

use solidcore_ops::boolean::{BooleanOp, boolean};
use solidcore_ops::prism::{EXTRUDE_TOLERANCE, extrude_planar_regions, planar_regions_boolean};
use solidcore_record::{Loop2, Plane, Region2, Vec2};

use super::lattice::CellShape;
use super::plan::{CellGridParams, ClipMode, plan_cells};
use super::shapes::cell_area;
use crate::model::{enable_kernel_fixes, mesh_body};

const THICKNESS: f64 = 3.0;

/// A clock in milliseconds: `Instant` panics on wasm32-unknown-unknown.
#[derive(Clone, Copy)]
struct Instant(f64);

impl Instant {
    fn now() -> Instant {
        #[cfg(target_arch = "wasm32")]
        return Instant(js_sys::Date::now());
        #[cfg(not(target_arch = "wasm32"))]
        {
            use std::sync::OnceLock;
            static START: OnceLock<std::time::Instant> = OnceLock::new();
            Instant(
                START
                    .get_or_init(std::time::Instant::now)
                    .elapsed()
                    .as_secs_f64()
                    * 1e3,
            )
        }
    }
}

fn ms(t: Instant) -> f64 {
    Instant::now().0 - t.0
}

/// The most cells one extrusion takes: the kernel refuses a profile of more than 8192
/// segments in all, and a hexagon has six.
pub const CHUNK: usize = 1300;

fn rectangle(w: f64, h: f64) -> Region2 {
    Region2 {
        outer: Loop2::polygon(&[
            Vec2::new(0.0, 0.0),
            Vec2::new(w, 0.0),
            Vec2::new(w, h),
            Vec2::new(0.0, h),
        ]),
        holes: Vec::new(),
    }
}

/// Timings of one run, in milliseconds.
#[derive(Debug, Default)]
pub struct SpikeTimes {
    pub cells: usize,
    pub plan: f64,
    pub plate: f64,
    pub extrude_cells: f64,
    pub boolean: f64,
    pub mesh: f64,
    pub triangles: usize,
    pub diff_2d: f64,
    pub diff_extrude: f64,
    pub diff_mesh: f64,
}

/// A plate 100 × 60 × 3 mm scaled up by `scale` in x and y, with 6 mm hexagons (1.5 mm web) cut
/// through it both ways.
pub fn run(scale: f64) -> Result<SpikeTimes, String> {
    enable_kernel_fixes();
    let field = rectangle(100.0 * scale, 60.0 * scale);
    let params = CellGridParams {
        shape: CellShape::Hexagon,
        cell_size: 6.0,
        web: 1.5,
        margin: 2.0,
        angle: 0.0,
        anchor: None,
        clip: ClipMode::Whole,
        sides: 8,
        corner_radius: 0.0,
        keep_out_clip: ClipMode::Whole,
        seed: 0,
        irregularity: 0.7,
        snap_inset: 0,
        raised: false,
        sketch: None,
    };
    let mut times = SpikeTimes::default();

    let t = Instant::now();
    let plan = plan_cells(&field, &params)?;
    let cells: Vec<Region2> = plan.cells.iter().map(|c| c.region.clone()).collect();
    times.plan = ms(t);
    times.cells = cells.len();
    let expected =
        (field_area(scale) - cells.len() as f64 * cell_area(params.shape, 6.0)) * THICKNESS;

    let t = Instant::now();
    let plate = extrude_planar_regions(&Plane::XY, std::slice::from_ref(&field), 0.0, THICKNESS)
        .map_err(|e| format!("plate: {e}"))?;
    times.plate = ms(t);

    let t = Instant::now();
    let tools = cells
        .chunks(CHUNK)
        .map(|chunk| {
            extrude_planar_regions(&Plane::XY, chunk, -1.0, THICKNESS + 1.0)
                .map_err(|e| format!("extrude cells: {e}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    times.extrude_cells = ms(t);

    let t = Instant::now();
    let mut part = plate;
    for tool in tools {
        part = boolean(part, tool, BooleanOp::Subtract)
            .map_err(|e| format!("boolean: {e}"))?
            .ok_or("boolean: empty")?;
    }
    times.boolean = ms(t);
    check_volume(
        "boolean",
        part.volume(1e-6).map_err(|e| e.to_string())?,
        expected,
    )?;

    let t = Instant::now();
    let mesh = mesh_body(&part)?;
    times.mesh = ms(t);
    times.triangles = mesh.triangles.len();

    if cells.len() > CHUNK {
        // One region holding every cell as a hole is past the kernel's segment budget.
        times.diff_2d = f64::NAN;
        times.diff_extrude = f64::NAN;
        times.diff_mesh = f64::NAN;
        return Ok(times);
    }
    let t = Instant::now();
    let perforated =
        planar_regions_boolean(&[field], &cells, BooleanOp::Subtract, EXTRUDE_TOLERANCE)
            .map_err(|e| format!("2D difference: {e}"))?;
    times.diff_2d = ms(t);

    let t = Instant::now();
    let part = extrude_planar_regions(&Plane::XY, &perforated, 0.0, THICKNESS)
        .map_err(|e| format!("extrude perforated: {e}"))?;
    times.diff_extrude = ms(t);
    check_volume(
        "2D",
        part.volume(1e-6).map_err(|e| e.to_string())?,
        expected,
    )?;

    let t = Instant::now();
    mesh_body(&part)?;
    times.diff_mesh = ms(t);
    Ok(times)
}

fn field_area(scale: f64) -> f64 {
    100.0 * 60.0 * scale * scale
}

fn check_volume(what: &str, actual: f64, expected: f64) -> Result<(), String> {
    if (actual - expected).abs() > 1e-3 * expected {
        return Err(format!("{what}: volume {actual}, expected {expected}"));
    }
    Ok(())
}

/// The plate scale giving about `cells` cells.
pub fn scale_for(cells: usize) -> f64 {
    // 100 × 60 holds about 112 of these cells after the margin; area grows with scale².
    (cells as f64 / 112.0).sqrt().max(1.0)
}

/// Other ways to cut the same cells, timed apart (milliseconds): `separate` extrudes each cell
/// on its own (no union); `sequential` subtracts those prisms from the plate one at a time;
/// `rows` unites each lattice row's prisms and subtracts the rows one at a time.
pub fn variants(scale: f64, which: &[&str]) -> Result<Vec<(String, f64)>, String> {
    enable_kernel_fixes();
    let field = rectangle(100.0 * scale, 60.0 * scale);
    let params = CellGridParams {
        shape: CellShape::Hexagon,
        cell_size: 6.0,
        web: 1.5,
        margin: 2.0,
        angle: 0.0,
        anchor: None,
        clip: ClipMode::Whole,
        sides: 8,
        corner_radius: 0.0,
        keep_out_clip: ClipMode::Whole,
        seed: 0,
        irregularity: 0.7,
        snap_inset: 0,
        raised: false,
        sketch: None,
    };
    let plan = plan_cells(&field, &params)?;
    let n = plan.cells.len();
    let expected = (field_area(scale) - n as f64 * cell_area(params.shape, 6.0)) * THICKNESS;
    let plate = || {
        extrude_planar_regions(&Plane::XY, std::slice::from_ref(&field), 0.0, THICKNESS)
            .map_err(|e| format!("plate: {e}"))
    };
    let prism = |cells: &[Region2]| {
        extrude_planar_regions(&Plane::XY, cells, -1.0, THICKNESS + 1.0)
            .map_err(|e| format!("prism: {e}"))
    };
    let mut out = vec![("cells".to_string(), n as f64)];
    if which.contains(&"separate") || which.contains(&"sequential") {
        let t = Instant::now();
        let prisms = plan
            .cells
            .iter()
            .map(|c| prism(std::slice::from_ref(&c.region)))
            .collect::<Result<Vec<_>, _>>()?;
        out.push(("separate prisms".into(), ms(t)));
        if which.contains(&"sequential") {
            let t = Instant::now();
            let mut part = plate()?;
            for tool in prisms {
                part = boolean(part, tool, BooleanOp::Subtract)
                    .map_err(|e| format!("sequential: {e}"))?
                    .ok_or("sequential: empty")?;
            }
            out.push(("sequential subtract".into(), ms(t)));
            check_volume(
                "sequential",
                part.volume(1e-6).map_err(|e| e.to_string())?,
                expected,
            )?;
        }
    }
    if which.contains(&"rows") {
        let t = Instant::now();
        let mut rows: std::collections::BTreeMap<i64, Vec<Region2>> = Default::default();
        for c in &plan.cells {
            rows.entry(c.index.1).or_default().push(c.region.clone());
        }
        let tools = rows
            .values()
            .map(|r| prism(r))
            .collect::<Result<Vec<_>, _>>()?;
        out.push(("row prisms".into(), ms(t)));
        let t = Instant::now();
        let mut part = plate()?;
        for tool in tools {
            part = boolean(part, tool, BooleanOp::Subtract)
                .map_err(|e| format!("rows: {e}"))?
                .ok_or("rows: empty")?;
        }
        out.push(("row subtracts".into(), ms(t)));
        check_volume(
            "rows",
            part.volume(1e-6).map_err(|e| e.to_string())?,
            expected,
        )?;
    }
    if which.contains(&"diff") {
        let cells: Vec<Region2> = plan.cells.iter().map(|c| c.region.clone()).collect();
        let t = Instant::now();
        let perforated = planar_regions_boolean(
            std::slice::from_ref(&field),
            &cells,
            BooleanOp::Subtract,
            EXTRUDE_TOLERANCE,
        )
        .map_err(|e| format!("2D difference: {e}"))?;
        out.push(("2D diff".into(), ms(t)));
        let t = Instant::now();
        let part = extrude_planar_regions(&Plane::XY, &perforated, 0.0, THICKNESS)
            .map_err(|e| format!("extrude perforated: {e}"))?;
        out.push(("extrude perforated".into(), ms(t)));
        check_volume(
            "2D",
            part.volume(1e-6).map_err(|e| e.to_string())?,
            expected,
        )?;
    }
    if which.contains(&"direct") {
        let cells: Vec<Region2> = plan.cells.iter().map(|c| c.region.clone()).collect();
        // The field with the cells as its holes, written directly: no 2D boolean at all.
        let mut direct = field.clone();
        direct.holes = cells
            .iter()
            .map(|c| {
                let mut lp = c.outer.clone();
                reverse(&mut lp);
                lp
            })
            .collect();
        let t = Instant::now();
        let part = extrude_planar_regions(&Plane::XY, &[direct], 0.0, THICKNESS)
            .map_err(|e| format!("extrude direct: {e}"))?;
        out.push(("extrude field+holes".into(), ms(t)));
        check_volume(
            "direct",
            part.volume(1e-6).map_err(|e| e.to_string())?,
            expected,
        )?;
    }
    Ok(out)
}

/// The loop run the other way round (lines and arcs only).
pub fn reverse(lp: &mut Loop2) {
    use solidcore_record::Seg2;
    lp.segs.reverse();
    for seg in &mut lp.segs {
        *seg = match *seg {
            Seg2::Line { a, b } => Seg2::Line { a: b, b: a },
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => Seg2::Arc {
                center,
                radius,
                start: start + sweep,
                sweep: -sweep,
            },
            other => other,
        };
    }
}

#[test]
#[ignore = "speed spike variants: CELL_GRID_SPIKE_VARIANTS=separate,sequential,rows,diff"]
fn cell_grid_speed_variants() {
    let counts: Vec<usize> = std::env::var("CELL_GRID_SPIKE")
        .ok()
        .map(|s| s.split(',').filter_map(|c| c.trim().parse().ok()).collect())
        .unwrap_or_else(|| vec![100]);
    let which = std::env::var("CELL_GRID_SPIKE_VARIANTS").unwrap_or_else(|_| "diff".into());
    let which: Vec<&str> = which.split(',').collect();
    for n in counts {
        let out = variants(scale_for(n), &which).unwrap_or_else(|e| panic!("{n}: {e}"));
        println!("{out:?}");
    }
}

#[test]
#[ignore = "speed spike: run in release with --ignored --nocapture"]
fn cell_grid_speed_spike() {
    let counts: Vec<usize> = std::env::var("CELL_GRID_SPIKE")
        .ok()
        .map(|s| s.split(',').filter_map(|c| c.trim().parse().ok()).collect())
        .unwrap_or_else(|| vec![100, 500, 2000]);
    println!(
        "cells | plate mm | plan | plate | extrude cells | boolean | mesh (tris) | 2D diff | \
         extrude diff | mesh diff   [ms]"
    );
    for n in counts {
        let scale = scale_for(n);
        let t = run(scale).unwrap_or_else(|e| panic!("{n} cells: {e}"));
        println!(
            "{} | {:.0}×{:.0} | {:.1} | {:.1} | {:.1} | {:.1} | {:.1} ({}) | {:.1} | {:.1} | {:.1}",
            t.cells,
            100.0 * scale,
            60.0 * scale,
            t.plan,
            t.plate,
            t.extrude_cells,
            t.boolean,
            t.mesh,
            t.triangles,
            t.diff_2d,
            t.diff_extrude,
            t.diff_mesh
        );
    }
}

/// Timings of one batched run (milliseconds) and what it made.
#[derive(Debug, Default)]
pub struct BatchTimes {
    pub cells: usize,
    pub batches: usize,
    pub plan: f64,
    pub colour: f64,
    pub extrude: f64,
    pub unite: f64,
    pub subtract: f64,
    pub mesh: f64,
}

impl BatchTimes {
    pub fn total(&self) -> f64 {
        self.plan + self.colour + self.extrude + self.unite + self.subtract
    }
}

/// The plate of [`run`] with cells of `shape` turned by `angle`, cut through the batches of
/// [`super::build::disjoint_batches`] joined as `joining` says.
pub fn run_batched(
    shape: CellShape,
    angle: f64,
    scale: f64,
    joining: super::build::Joining,
) -> Result<BatchTimes, String> {
    use super::build::{BATCH_GAP, Joining, MAX_SEGMENTS, disjoint_batches};
    enable_kernel_fixes();
    let field = rectangle(100.0 * scale, 60.0 * scale);
    let params = CellGridParams {
        shape,
        cell_size: 6.0,
        web: 1.5,
        margin: 2.0,
        angle,
        anchor: None,
        clip: ClipMode::Whole,
        sides: 8,
        corner_radius: 0.0,
        keep_out_clip: ClipMode::Whole,
        seed: 0,
        irregularity: 0.7,
        snap_inset: 0,
        raised: false,
        sketch: None,
    };
    let mut times = BatchTimes::default();
    let t = Instant::now();
    let plan = plan_cells(&field, &params)?;
    let cells: Vec<Region2> = plan.cells.iter().map(|c| c.region.clone()).collect();
    times.plan = ms(t);
    times.cells = cells.len();
    let expected = (field_area(scale) - cells.len() as f64 * cell_area(shape, 6.0)) * THICKNESS;
    let plate = extrude_planar_regions(&Plane::XY, std::slice::from_ref(&field), 0.0, THICKNESS)
        .map_err(|e| format!("plate: {e}"))?;

    let t = Instant::now();
    let batches = disjoint_batches(&cells, BATCH_GAP, MAX_SEGMENTS)?;
    times.colour = ms(t);
    times.batches = batches.len();

    let t = Instant::now();
    let prisms = batches
        .iter()
        .map(|batch| {
            let regions: Vec<Region2> = batch.iter().map(|&i| cells[i].clone()).collect();
            extrude_planar_regions(&Plane::XY, &regions, -1.0, THICKNESS + 1.0)
                .map_err(|e| format!("extrude batch: {e}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    times.extrude = ms(t);

    let tools = match joining {
        Joining::SubtractEach => prisms,
        Joining::UniteThenSubtract => {
            let t = Instant::now();
            let tool =
                solidcore_ops::boolean::union_all(prisms).map_err(|e| format!("unite: {e}"))?;
            times.unite = ms(t);
            vec![tool]
        }
    };
    let t = Instant::now();
    let mut part = plate;
    for tool in tools {
        part = boolean(part, tool, BooleanOp::Subtract)
            .map_err(|e| format!("subtract: {e}"))?
            .ok_or("subtract: empty")?;
    }
    times.subtract = ms(t);
    check_volume(
        "batched",
        part.volume(1e-6).map_err(|e| e.to_string())?,
        expected,
    )?;
    let t = Instant::now();
    mesh_body(&part)?;
    times.mesh = ms(t);
    Ok(times)
}

#[test]
#[ignore = "batched cutting: CELL_GRID_SPIKE=100,500 CELL_GRID_SHAPES=hex0,hex30,square0,square30,circle0"]
fn cell_grid_batched_spike() {
    use super::build::Joining;
    let counts: Vec<usize> = std::env::var("CELL_GRID_SPIKE")
        .ok()
        .map(|s| s.split(',').filter_map(|c| c.trim().parse().ok()).collect())
        .unwrap_or_else(|| vec![100, 500]);
    let shapes = std::env::var("CELL_GRID_SHAPES")
        .unwrap_or_else(|_| "hex0,hex30,square0,square30,circle0".into());
    let joinings = std::env::var("CELL_GRID_JOINING").unwrap_or_else(|_| "each,unite".into());
    println!(
        "shape | joining | cells | batches | plan | colour | extrude | unite | subtract | total | mesh  [ms]"
    );
    for n in counts {
        for name in shapes.split(',') {
            let (shape, angle) = match name {
                "hex0" => (CellShape::Hexagon, 0.0),
                "hex30" => (CellShape::Hexagon, 30f64.to_radians()),
                "square0" => (CellShape::Square, 0.0),
                "square30" => (CellShape::Square, 30f64.to_radians()),
                "circle0" => (CellShape::Circle, 0.0),
                other => panic!("unknown shape {other}"),
            };
            for j in joinings.split(',') {
                let joining = if j == "unite" {
                    Joining::UniteThenSubtract
                } else {
                    Joining::SubtractEach
                };
                let t = run_batched(shape, angle, scale_for(n), joining)
                    .unwrap_or_else(|e| panic!("{name} {n}: {e}"));
                println!(
                    "{name} | {j} | {} | {} | {:.1} | {:.1} | {:.1} | {:.1} | {:.1} | {:.1} | {:.1}",
                    t.cells,
                    t.batches,
                    t.plan,
                    t.colour,
                    t.extrude,
                    t.unite,
                    t.subtract,
                    t.total(),
                    t.mesh
                );
            }
        }
    }
}
