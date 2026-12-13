//! Which cells of a lattice fit a field: the pure planning step, before any solid is built.

use solidcore_ops::prism::{LoopPlacement, loop_placement, region_area, segment_point};
use solidcore_record::{Loop2, Region2, Vec2};

use super::lattice::{CellShape, Lattice};
use super::shapes::{cell_area, cell_region, circumradius};

/// The most cells one grid may have.
pub const MAX_CELLS: usize = 5000;

/// The most lattice nodes the planner walks over the field's box before giving up: a field
/// whose box is far larger than its area (a long thin diagonal strip) would walk many.
pub const MAX_CANDIDATES: u64 = 400_000;

/// The least clearance used where the margin is zero: a cell may not touch the field's edge.
const MIN_CLEARANCE: f64 = 1e-6;

/// Samples per segment when measuring a field's box and centroid.
const SAMPLES: usize = 32;

/// How cells meeting the field's edge are treated. Only whole cells for now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ClipMode {
    /// Keep only cells clear of the edge and the keep-outs by the margin.
    #[default]
    Whole,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CellGridParams {
    pub shape: CellShape,
    /// Across flats (hexagon), side (square) or diameter (circle), mm.
    pub cell_size: f64,
    /// Material between neighbouring cells, mm.
    pub web: f64,
    /// Least material between a cell and the field's edge or a keep-out, mm.
    pub margin: f64,
    /// Lattice rotation, radians counter-clockwise.
    pub angle: f64,
    /// Node `(0, 0)`; the field's centroid when `None`.
    pub anchor: Option<Vec2>,
    pub clip: ClipMode,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Cell {
    /// Lattice index `(i, j)`: the cell is at `origin + i·a + j·b`.
    pub index: (i64, i64),
    pub centre: Vec2,
    pub region: Region2,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CellPlan {
    pub lattice: Lattice,
    pub cells: Vec<Cell>,
    /// The cells' area together, mm².
    pub open_area: f64,
    /// The field's area (its keep-outs taken out), mm².
    pub field_area: f64,
}

impl CellPlan {
    pub fn count(&self) -> usize {
        self.cells.len()
    }

    /// Fraction of the field the cells open.
    pub fn open_fraction(&self) -> f64 {
        self.open_area / self.field_area
    }
}

#[derive(Clone, Copy, Debug)]
struct Bounds {
    min: Vec2,
    max: Vec2,
}

impl Bounds {
    fn of(lp: &Loop2) -> Bounds {
        let mut b = Bounds {
            min: Vec2::new(f64::MAX, f64::MAX),
            max: Vec2::new(f64::MIN, f64::MIN),
        };
        for p in samples(lp) {
            b.min = Vec2::new(b.min.x.min(p.x), b.min.y.min(p.y));
            b.max = Vec2::new(b.max.x.max(p.x), b.max.y.max(p.y));
        }
        // Sampling an arc can miss its extreme by r·(1 − cos(π/SAMPLES·sweep/2π)): pad well past it.
        let pad = 1e-2 * (b.max.x - b.min.x).max(b.max.y - b.min.y);
        b.grow(pad)
    }

    fn around(centre: Vec2, r: f64) -> Bounds {
        Bounds {
            min: Vec2::new(centre.x - r, centre.y - r),
            max: Vec2::new(centre.x + r, centre.y + r),
        }
    }

    fn grow(self, by: f64) -> Bounds {
        Bounds {
            min: Vec2::new(self.min.x - by, self.min.y - by),
            max: Vec2::new(self.max.x + by, self.max.y + by),
        }
    }

    fn overlaps(&self, other: &Bounds) -> bool {
        self.min.x <= other.max.x
            && other.min.x <= self.max.x
            && self.min.y <= other.max.y
            && other.min.y <= self.max.y
    }
}

fn samples(lp: &Loop2) -> impl Iterator<Item = Vec2> + '_ {
    lp.segs
        .iter()
        .flat_map(|seg| (0..SAMPLES).map(move |k| segment_point(seg, k as f64 / SAMPLES as f64)))
}

/// Signed area and first moments of a loop's sampled polygon.
fn moments(lp: &Loop2) -> (f64, f64, f64) {
    let pts: Vec<Vec2> = samples(lp).collect();
    let (mut a, mut mx, mut my) = (0.0, 0.0, 0.0);
    for (k, p) in pts.iter().enumerate() {
        let q = pts[(k + 1) % pts.len()];
        let c = p.x * q.y - q.x * p.y;
        a += c;
        mx += (p.x + q.x) * c;
        my += (p.y + q.y) * c;
    }
    (a / 2.0, mx / 6.0, my / 6.0)
}

/// The centroid of the field's material (keep-outs taken out), from sampled outlines.
pub fn field_centroid(field: &Region2) -> Vec2 {
    let (mut a, mut mx, mut my) = (0.0, 0.0, 0.0);
    for (k, lp) in field.loops().enumerate() {
        let (la, lx, ly) = moments(lp);
        // The outer loop adds, holes take away, whichever way each winds.
        let sign = if (k == 0) == (la > 0.0) { 1.0 } else { -1.0 };
        a += sign * la;
        mx += sign * lx;
        my += sign * ly;
    }
    Vec2::new(mx / a, my / a)
}

fn check_params(p: &CellGridParams) -> Result<(), String> {
    let finite = [p.cell_size, p.web, p.margin, p.angle]
        .iter()
        .all(|v| v.is_finite())
        && p.anchor.is_none_or(|a| a.x.is_finite() && a.y.is_finite());
    if !finite {
        return Err("Cell grid parameters must be finite numbers".into());
    }
    if p.cell_size <= 0.0 {
        return Err("Cell size must be greater than zero".into());
    }
    if p.web <= 0.0 {
        return Err("Web thickness must be greater than zero".into());
    }
    if p.margin < 0.0 {
        return Err("Margin must not be negative".into());
    }
    Ok(())
}

/// The cells of the grid `params` lays over `field` (outer loop: the field's edge; holes:
/// keep-outs) that lie clear of the edge and every keep-out by `margin`.
pub fn plan_cells(field: &Region2, params: &CellGridParams) -> Result<CellPlan, String> {
    check_params(params)?;
    if field.outer.segs.is_empty() {
        return Err("The cell grid field has no outline".into());
    }
    let field_area = region_area(field)
        .map_err(|e| format!("Measure cell grid field: {e}"))?
        .value
        .abs();
    let origin = params.anchor.unwrap_or_else(|| field_centroid(field));
    let lattice = Lattice::new(
        params.shape,
        params.cell_size,
        params.web,
        params.angle,
        origin,
    );
    let clearance = params.margin.max(MIN_CLEARANCE);
    let r = circumradius(params.shape, params.cell_size);
    let outer = Bounds::of(&field.outer);
    // Centres a whole cell can have: the field's box shrunk by the cell and the margin.
    let inner = outer.grow(-(r + params.margin));
    if inner.min.x > inner.max.x || inner.min.y > inner.max.y {
        return Ok(CellPlan {
            lattice,
            cells: Vec::new(),
            open_area: 0.0,
            field_area,
        });
    }
    let candidates = lattice.candidates(inner.min, inner.max);
    if candidates > MAX_CANDIDATES {
        return Err(format!(
            "The cell grid would need over {MAX_CELLS} cells: make the cells larger or the field \
             smaller ({candidates} lattice positions to try)"
        ));
    }
    let keep_outs: Vec<(&Loop2, Bounds)> = field
        .holes
        .iter()
        .map(|h| (h, Bounds::of(h).grow(params.margin)))
        .collect();

    let mut cells = Vec::new();
    for (index, centre) in lattice.nodes_in(inner.min, inner.max) {
        let reach = Bounds::around(centre, r);
        let region = cell_region(params.shape, params.cell_size, params.angle, centre);
        if !fits(&region.outer, &reach, &field.outer, &keep_outs, clearance)? {
            continue;
        }
        if cells.len() == MAX_CELLS {
            return Err(format!(
                "The cell grid would need over {MAX_CELLS} cells: make the cells larger or the \
                 field smaller"
            ));
        }
        cells.push(Cell {
            index,
            centre,
            region,
        });
    }
    let open_area = cells.len() as f64 * cell_area(params.shape, params.cell_size);
    Ok(CellPlan {
        lattice,
        cells,
        open_area,
        field_area,
    })
}

/// Whether a cell lies inside the field's edge and outside every keep-out, `clearance` clear.
fn fits(
    cell: &Loop2,
    reach: &Bounds,
    edge: &Loop2,
    keep_outs: &[(&Loop2, Bounds)],
    clearance: f64,
) -> Result<bool, String> {
    let undecided = || "The cell grid cannot place a cell against the field's outline".to_string();
    match loop_placement(cell, edge, clearance).ok_or_else(undecided)? {
        LoopPlacement::Inside => {}
        _ => return Ok(false),
    }
    for (keep_out, bounds) in keep_outs {
        if !reach.overlaps(bounds) {
            continue;
        }
        if loop_placement(cell, keep_out, clearance).ok_or_else(undecided)?
            != LoopPlacement::Outside
        {
            return Ok(false);
        }
        // Clear of the keep-out's outline yet maybe round it: the keep-out inside the cell.
        if loop_placement(keep_out, cell, clearance).ok_or_else(undecided)?
            != LoopPlacement::Outside
        {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use std::f64::consts::{FRAC_PI_2, FRAC_PI_6, PI, TAU};

    use solidcore_record::Seg2;

    use super::*;

    const S: f64 = 6.0;
    const WEB: f64 = 1.5;
    const MARGIN: f64 = 2.0;

    fn params(shape: CellShape, angle: f64) -> CellGridParams {
        CellGridParams {
            shape,
            cell_size: S,
            web: WEB,
            margin: MARGIN,
            angle,
            anchor: None,
            clip: ClipMode::Whole,
        }
    }

    fn rect(w: f64, h: f64) -> Region2 {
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

    fn hole(centre: Vec2, radius: f64) -> Loop2 {
        Loop2 {
            segs: vec![Seg2::Arc {
                center: centre,
                radius,
                start: 0.0,
                sweep: -TAU,
            }],
        }
    }

    /// Straight sides `half` either side of the origin along x, round ends of radius `r`.
    fn stadium(half: f64, r: f64) -> Region2 {
        let v = Vec2::new;
        Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: v(-half, -r),
                        b: v(half, -r),
                    },
                    Seg2::Arc {
                        center: v(half, 0.0),
                        radius: r,
                        start: -FRAC_PI_2,
                        sweep: PI,
                    },
                    Seg2::Line {
                        a: v(half, r),
                        b: v(-half, r),
                    },
                    Seg2::Arc {
                        center: v(-half, 0.0),
                        radius: r,
                        start: FRAC_PI_2,
                        sweep: PI,
                    },
                ],
            },
            holes: Vec::new(),
        }
    }

    fn rot(v: Vec2, t: f64) -> Vec2 {
        Vec2::new(v.x * t.cos() - v.y * t.sin(), v.x * t.sin() + v.y * t.cos())
    }

    /// The corners of a polygonal cell, written out apart from `shapes`.
    fn corners(shape: CellShape, angle: f64, c: Vec2) -> Vec<Vec2> {
        let (n, r, phase) = match shape {
            CellShape::Hexagon => (6, S / 3f64.sqrt(), FRAC_PI_6),
            CellShape::Square => (4, S / 2f64.sqrt(), PI / 4.0),
            CellShape::Circle => unreachable!(),
        };
        (0..n)
            .map(|k| {
                let t = angle + phase + k as f64 * TAU / n as f64;
                Vec2::new(c.x + r * t.cos(), c.y + r * t.sin())
            })
            .collect()
    }

    /// The centres a brute-force walk keeps: every lattice node in a wide index range whose cell
    /// `fits` (given the cell's corners, or its centre alone for a circle).
    fn brute(
        origin: Vec2,
        shape: CellShape,
        angle: f64,
        fits: impl Fn(&[Vec2], Vec2) -> bool,
    ) -> Vec<Vec2> {
        let p = S + WEB;
        let (a, b) = match shape {
            CellShape::Square => (Vec2::new(p, 0.0), Vec2::new(0.0, p)),
            _ => (Vec2::new(p, 0.0), Vec2::new(p / 2.0, p * 3f64.sqrt() / 2.0)),
        };
        let (a, b) = (rot(a, angle), rot(b, angle));
        let mut kept = Vec::new();
        for i in -80..=80 {
            for j in -80..=80 {
                let c = Vec2::new(
                    origin.x + i as f64 * a.x + j as f64 * b.x,
                    origin.y + i as f64 * a.y + j as f64 * b.y,
                );
                let pts = if shape == CellShape::Circle {
                    Vec::new()
                } else {
                    corners(shape, angle, c)
                };
                if fits(&pts, c) {
                    kept.push(c);
                }
            }
        }
        kept
    }

    fn same_centres(plan: &CellPlan, expected: &[Vec2]) {
        for c in &plan.cells {
            assert!(
                expected
                    .iter()
                    .any(|e| (c.centre.x - e.x).abs() < 1e-9 && (c.centre.y - e.y).abs() < 1e-9),
                "extra cell at {:?}",
                c.centre
            );
        }
        for e in expected {
            assert!(
                plan.cells
                    .iter()
                    .any(|c| (c.centre.x - e.x).abs() < 1e-9 && (c.centre.y - e.y).abs() < 1e-9),
                "missing cell at {e:?}"
            );
        }
    }

    fn in_rect(p: Vec2, w: f64, h: f64, m: f64) -> bool {
        p.x > m && p.x < w - m && p.y > m && p.y < h - m
    }

    /// Distance from `q` to the convex polygon `pts` (zero inside).
    fn polygon_distance(pts: &[Vec2], q: Vec2) -> f64 {
        let mut inside = true;
        let mut best = f64::MAX;
        for k in 0..pts.len() {
            let (a, b) = (pts[k], pts[(k + 1) % pts.len()]);
            let (dx, dy) = (b.x - a.x, b.y - a.y);
            if dx * (q.y - a.y) - dy * (q.x - a.x) < 0.0 {
                inside = false;
            }
            let t = (((q.x - a.x) * dx + (q.y - a.y) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
            best = best.min((a.x + t * dx - q.x).hypot(a.y + t * dy - q.y));
        }
        if inside { 0.0 } else { best }
    }

    /// Dense points along every cell's outline.
    fn outline_points(plan: &CellPlan) -> Vec<Vec2> {
        plan.cells
            .iter()
            .flat_map(|c| c.region.outer.segs.clone())
            .flat_map(|seg| (0..=40).map(move |k| segment_point(&seg, k as f64 / 40.0)))
            .collect()
    }

    #[test]
    fn hexagons_on_a_rectangle_match_a_brute_force_count() {
        let field = rect(100.0, 60.0);
        let plan = plan_cells(&field, &params(CellShape::Hexagon, 0.0)).unwrap();
        let o = plan.lattice.origin;
        assert!(
            (o.x - 50.0).abs() < 1e-9 && (o.y - 30.0).abs() < 1e-9,
            "{o:?}"
        );
        let expected = brute(o, CellShape::Hexagon, 0.0, |pts, _| {
            pts.iter().all(|p| in_rect(*p, 100.0, 60.0, MARGIN))
        });
        same_centres(&plan, &expected);
        // By hand: centres need 5.46 < y < 54.54 (margin + circumradius), so 7 rows (30 ± 6.5k);
        // and 5 < x < 95 (margin + half across flats): 11 cells in the even rows (50 ± 7.5k),
        // 12 in the odd ones (53.75 ± 7.5k). 3·11 + 4·12 = 81.
        assert_eq!(plan.count(), 81);
        let open = 81.0 * S * S * 3f64.sqrt() / 2.0;
        assert!((plan.open_area - open).abs() < 1e-9);
        assert!((plan.field_area - 6000.0).abs() < 1e-9);
    }

    #[test]
    fn keeps_cells_clear_of_a_round_keep_out() {
        let (centre, r) = (Vec2::new(35.0, 25.0), 7.0);
        let mut field = rect(100.0, 60.0);
        field.holes.push(hole(centre, r));
        let plan = plan_cells(&field, &params(CellShape::Hexagon, 0.0)).unwrap();
        // The centroid of the rectangle less the disc.
        let (big, small) = (6000.0, PI * r * r);
        let o = plan.lattice.origin;
        let cx = (big * 50.0 - small * centre.x) / (big - small);
        let cy = (big * 30.0 - small * centre.y) / (big - small);
        assert!((o.x - cx).abs() < 1e-2 && (o.y - cy).abs() < 1e-2, "{o:?}");
        let expected = brute(o, CellShape::Hexagon, 0.0, |pts, _| {
            pts.iter().all(|p| in_rect(*p, 100.0, 60.0, MARGIN))
                && polygon_distance(pts, centre) > r + MARGIN
        });
        same_centres(&plan, &expected);
        let unholed = plan_cells(
            &rect(100.0, 60.0),
            &CellGridParams {
                anchor: Some(o),
                ..params(CellShape::Hexagon, 0.0)
            },
        )
        .unwrap();
        assert!(plan.count() < unholed.count());
        for p in outline_points(&plan) {
            assert!((p.x - centre.x).hypot(p.y - centre.y) >= r + MARGIN - 1e-9);
        }
    }

    #[test]
    fn a_keep_out_inside_a_cell_removes_it() {
        // A pin hole small enough to sit inside one cell without touching its outline.
        let mut field = rect(100.0, 60.0);
        field.holes.push(hole(Vec2::new(50.0, 30.0), 0.2));
        let p = CellGridParams {
            margin: 0.5,
            ..params(CellShape::Hexagon, 0.0)
        };
        let plan = plan_cells(&field, &p).unwrap();
        assert!(!plan.cells.iter().any(|c| c.index == (0, 0)));
        let plain = plan_cells(
            &rect(100.0, 60.0),
            &CellGridParams {
                anchor: Some(plan.lattice.origin),
                ..p
            },
        )
        .unwrap();
        assert_eq!(plan.count() + 1, plain.count());
    }

    #[test]
    fn fills_a_field_bounded_by_arcs() {
        // Not 20: a circle cell would then sit exactly at the margin, a tie either way.
        let (half, r) = (30.0, 20.3);
        let field = stadium(half, r);
        let axis = |p: Vec2| (p.y).hypot((p.x.abs() - half).max(0.0));
        for shape in [CellShape::Hexagon, CellShape::Circle] {
            let plan = plan_cells(&field, &params(shape, 0.0)).unwrap();
            let o = plan.lattice.origin;
            assert!(o.x.abs() < 1e-9 && o.y.abs() < 1e-9, "{o:?}");
            let expected = brute(o, shape, 0.0, |pts, c| {
                if shape == CellShape::Circle {
                    axis(c) < r - MARGIN - S / 2.0
                } else {
                    pts.iter().all(|p| axis(*p) < r - MARGIN)
                }
            });
            assert!(expected.len() > 20);
            same_centres(&plan, &expected);
            for p in outline_points(&plan) {
                assert!(axis(p) <= r - MARGIN + 1e-9, "{shape:?} {p:?}");
            }
            let area = 4.0 * half * r + PI * r * r;
            assert!((plan.field_area - area).abs() < 1e-6);
        }
    }

    #[test]
    fn turns_the_grid() {
        let field = rect(100.0, 60.0);
        let angle = 30f64.to_radians();
        let plan = plan_cells(&field, &params(CellShape::Hexagon, angle)).unwrap();
        let expected = brute(plan.lattice.origin, CellShape::Hexagon, angle, |pts, _| {
            pts.iter().all(|p| in_rect(*p, 100.0, 60.0, MARGIN))
        });
        same_centres(&plan, &expected);
        // Turned 30°, the hexagons' vertices point along x and their flats face y.
        let c = plan.cells[0].region.outer.segs[0];
        let Seg2::Line { a, b } = c else { panic!() };
        assert!((a.y - b.y).abs() < 1e-9, "a flat along x: {a:?} {b:?}");
    }

    #[test]
    fn squares_and_circles_match_a_brute_force_count() {
        let field = rect(100.0, 60.0);
        for (shape, angle) in [
            (CellShape::Square, 0.0),
            (CellShape::Square, 0.4),
            (CellShape::Circle, 0.0),
            (CellShape::Circle, 0.25),
        ] {
            let plan = plan_cells(&field, &params(shape, angle)).unwrap();
            let expected = brute(plan.lattice.origin, shape, angle, |pts, c| {
                if shape == CellShape::Circle {
                    in_rect(c, 100.0, 60.0, MARGIN + S / 2.0)
                } else {
                    pts.iter().all(|p| in_rect(*p, 100.0, 60.0, MARGIN))
                }
            });
            assert!(expected.len() > 40, "{shape:?}");
            same_centres(&plan, &expected);
        }
    }

    #[test]
    fn respects_the_margin() {
        let field = rect(100.0, 60.0);
        for margin in [0.0, 1.0, 3.7] {
            let p = CellGridParams {
                margin,
                ..params(CellShape::Hexagon, 0.2)
            };
            let plan = plan_cells(&field, &p).unwrap();
            assert!(plan.count() > 0);
            for q in outline_points(&plan) {
                let edge = q.x.min(100.0 - q.x).min(q.y).min(60.0 - q.y);
                assert!(edge >= margin, "margin {margin}: {q:?} at {edge}");
            }
        }
    }

    #[test]
    fn anchors_the_grid_where_asked() {
        let field = rect(100.0, 60.0);
        let anchor = Vec2::new(10.0, 10.0);
        let p = CellGridParams {
            anchor: Some(anchor),
            margin: 0.5,
            ..params(CellShape::Square, 0.0)
        };
        let plan = plan_cells(&field, &p).unwrap();
        let first = plan.cells.iter().find(|c| c.index == (0, 0)).unwrap();
        assert_eq!(first.centre, anchor);
    }

    #[test]
    fn refuses_too_many_cells() {
        let field = rect(1000.0, 1000.0);
        let p = CellGridParams {
            cell_size: 2.0,
            web: 0.5,
            ..params(CellShape::Square, 0.0)
        };
        let err = plan_cells(&field, &p).unwrap_err();
        assert!(err.contains("5000"), "{err}");
    }

    #[test]
    fn refuses_bad_parameters() {
        let field = rect(100.0, 60.0);
        for p in [
            CellGridParams {
                cell_size: 0.0,
                ..params(CellShape::Hexagon, 0.0)
            },
            CellGridParams {
                web: -1.0,
                ..params(CellShape::Hexagon, 0.0)
            },
            CellGridParams {
                margin: f64::NAN,
                ..params(CellShape::Hexagon, 0.0)
            },
        ] {
            assert!(plan_cells(&field, &p).is_err());
        }
    }

    #[test]
    fn a_field_smaller_than_a_cell_has_none() {
        let plan = plan_cells(&rect(5.0, 5.0), &params(CellShape::Hexagon, 0.0)).unwrap();
        assert_eq!(plan.count(), 0);
    }

    #[test]
    #[ignore = "writes cell_grid_preview.svg at the crate root"]
    fn writes_preview_svg() {
        let mut field = stadium(40.0, 30.0);
        field.holes.push(hole(Vec2::new(-20.0, 5.0), 9.0));
        field.holes.push(hole(Vec2::new(28.0, -8.0), 5.0));
        let plan = plan_cells(&field, &params(CellShape::Hexagon, 0.0)).unwrap();
        let svg = super::super::preview::svg(&field, &plan);
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/cell_grid_preview.svg");
        std::fs::write(path, svg).unwrap();
        println!("{} cells → {path}", plan.count());
    }

    #[test]
    fn draws_a_preview() {
        let field = rect(100.0, 60.0);
        let plan = plan_cells(&field, &params(CellShape::Circle, 0.0)).unwrap();
        let svg = super::super::preview::svg(&field, &plan);
        assert!(svg.starts_with("<svg") && svg.matches("<path").count() == plan.count() + 1);
    }
}
