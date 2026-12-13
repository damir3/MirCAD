//! Which cells of a lattice fit a field: the pure planning step, before any solid is built.

use solidcore_ops::prism::{LoopPlacement, loop_placement, region_area, segment_point};
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::clip::{self, clip, inset, worth_keeping};
use super::lattice::{CellShape, Lattice};
use super::shapes::CellSpec;

/// The most cells one grid may have.
pub const MAX_CELLS: usize = 5000;

/// The most lattice nodes the planner walks over the field's box before giving up: a field
/// whose box is far larger than its area (a long thin diagonal strip) would walk many.
pub const MAX_CANDIDATES: u64 = 400_000;

/// The least clearance used where the margin is zero: a cell may not touch the field's edge.
const MIN_CLEARANCE: f64 = 1e-6;

/// Samples per segment when measuring a field's box and centroid.
const SAMPLES: usize = 32;

/// How cells meeting an edge (the field's outline, or a keep-out's) are treated.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ClipMode {
    /// Keep only cells clear of the edge by the margin.
    #[default]
    Whole,
    /// Cut cells off `margin` short of the edge, dropping pieces narrower than the web
    /// ([`clip::worth_keeping`]).
    Free,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CellGridParams {
    pub shape: CellShape,
    /// Across flats (hexagon), side (square, triangle) or diameter (circle; the polygon's
    /// circumscribed circle), mm.
    pub cell_size: f64,
    /// The polygon's sides.
    pub sides: u32,
    /// Fillet radius at the corners of polygonal cells, mm.
    pub corner_radius: f64,
    /// Material between neighbouring cells, mm.
    pub web: f64,
    /// Least material between a cell and the field's edge or a keep-out, mm.
    pub margin: f64,
    /// Lattice rotation, radians counter-clockwise.
    pub angle: f64,
    /// Node `(0, 0)`; the field's centroid when `None`.
    pub anchor: Option<Vec2>,
    /// At the field's outline.
    pub clip: ClipMode,
    /// At the keep-outs.
    pub keep_out_clip: ClipMode,
}

impl CellGridParams {
    pub fn spec(&self) -> CellSpec {
        CellSpec {
            shape: self.shape,
            size: self.cell_size,
            sides: self.sides,
            corner_radius: self.corner_radius,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Cell {
    /// Lattice index `(i, j)`: the cell's node is at `origin + i·a + j·b`.
    pub index: (i64, i64),
    /// Which cell of the node's motif (the flipped triangle is 1).
    pub part: usize,
    pub centre: Vec2,
    /// The cell, or one piece of it where it was clipped.
    pub region: Region2,
    pub clipped: bool,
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

    fn contains(&self, p: Vec2) -> bool {
        (self.min.x..=self.max.x).contains(&p.x) && (self.min.y..=self.max.y).contains(&p.y)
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

/// The field with every arc past a half turn split in two: a full circle arrives as one arc,
/// which the placement test cannot probe.
pub fn split_long_arcs(field: &Region2) -> Region2 {
    let split = |lp: &Loop2| Loop2 {
        segs: lp
            .segs
            .iter()
            .flat_map(|seg| match *seg {
                Seg2::Arc {
                    center,
                    radius,
                    start,
                    sweep,
                } if sweep.abs() > std::f64::consts::PI => {
                    let half = sweep / 2.0;
                    vec![
                        Seg2::Arc {
                            center,
                            radius,
                            start,
                            sweep: half,
                        },
                        Seg2::Arc {
                            center,
                            radius,
                            start: start + half,
                            sweep: half,
                        },
                    ]
                }
                ref other => vec![*other],
            })
            .collect(),
    };
    Region2 {
        outer: split(&field.outer),
        holes: field.holes.iter().map(split).collect(),
    }
}

/// A region the cells may open, with its box and its keep-outs' boxes.
struct Allowed {
    region: Region2,
    bounds: Bounds,
    holes: Vec<Bounds>,
    /// Every boundary segment with its box, and whether the region lies on its left.
    edges: Vec<(Seg2, Bounds, bool)>,
}

impl Allowed {
    fn new(region: &Region2) -> Result<Allowed, String> {
        let region = split_long_arcs(region);
        let mut edges = Vec::new();
        for (k, lp) in region.loops().enumerate() {
            let turn = region_area(&Region2 {
                outer: lp.clone(),
                holes: Vec::new(),
            })
            .map_err(|e| format!("Measure the cell grid field: {e}"))?
            .value;
            // Inside lies left of a counter-clockwise outline, and right of a counter-clockwise
            // keep-out.
            let left = (turn > 0.0) == (k == 0);
            for seg in &lp.segs {
                let bounds = match *seg {
                    Seg2::Line { a, b } => Bounds {
                        min: Vec2::new(a.x.min(b.x), a.y.min(b.y)),
                        max: Vec2::new(a.x.max(b.x), a.y.max(b.y)),
                    },
                    Seg2::Arc { center, radius, .. } => Bounds::around(center, radius),
                    _ => return Err(clip::NOT_LINES_AND_ARCS.into()),
                };
                edges.push((*seg, bounds, left));
            }
        }
        Ok(Allowed {
            bounds: Bounds::of(&region.outer),
            holes: region.holes.iter().map(Bounds::of).collect(),
            edges,
            region,
        })
    }
}

/// A cell cut by the one straight edge that crosses its box, without a kernel boolean: most
/// clipped cells, along the field's straight sides. `None` when the box holds more edges, a
/// curved one, or one that ends inside it.
fn clip_by_one_edge(cell: &Region2, reach: &Bounds, allowed: &[Allowed]) -> Option<Vec<Region2>> {
    let reach = reach.grow(1e-6);
    let mut crossing = None;
    for a in allowed {
        for (seg, bounds, left) in &a.edges {
            if !bounds.overlaps(&reach) {
                continue;
            }
            if crossing.is_some() {
                return None;
            }
            crossing = Some((seg, *left));
        }
    }
    let (Seg2::Line { a, b }, left) = crossing? else {
        return None;
    };
    if reach.contains(*a) || reach.contains(*b) || !cell.holes.is_empty() {
        return None;
    }
    let (from, to) = if left { (*a, *b) } else { (*b, *a) };
    Some(
        clip::left_of(&cell.outer, from, to)
            .map(|outer| Region2 {
                outer,
                holes: Vec::new(),
            })
            .into_iter()
            .collect(),
    )
}

/// The cells of the grid `params` lays over `field` (outer loop: the field's edge; holes:
/// keep-outs). Where an edge clips whole, cells lie clear of it by `margin`; where it clips
/// free, cells are cut off `margin` short of it.
pub fn plan_cells(field: &Region2, params: &CellGridParams) -> Result<CellPlan, String> {
    check_params(params)?;
    let spec = params.spec();
    spec.check()?;
    if field.outer.segs.is_empty() {
        return Err("The cell grid field has no outline".into());
    }
    let field = &split_long_arcs(field);
    let field_area = region_area(field)
        .map_err(|e| format!("Measure cell grid field: {e}"))?
        .value
        .abs();
    let origin = params.anchor.unwrap_or_else(|| field_centroid(field));
    let lattice = spec.lattice(params.web, params.angle, origin);
    let motif = spec.motif(&lattice);
    let clearance = params.margin.max(MIN_CLEARANCE);
    let r = spec.circumradius();
    let outer_free = params.clip == ClipMode::Free;
    let holes_free = params.keep_out_clip == ClipMode::Free && !field.holes.is_empty();
    let outer = Bounds::of(&field.outer);
    // Nodes a cell can have: whole, inside the field's box shrunk by the cell and the margin;
    // clipped, anywhere its cell meets the box. The motif's offsets widen it by one pitch.
    let reach_out = motif
        .iter()
        .map(|(o, _)| o.x.hypot(o.y))
        .fold(0.0, f64::max);
    let inner = if outer_free {
        outer.grow(r)
    } else {
        outer.grow(-(r + params.margin))
    };
    let empty = CellPlan {
        lattice,
        cells: Vec::new(),
        open_area: 0.0,
        field_area,
    };
    if inner.min.x > inner.max.x || inner.min.y > inner.max.y {
        return Ok(empty);
    }
    let nodes = inner.grow(reach_out);
    let candidates = lattice.candidates(nodes.min, nodes.max) * motif.len() as u64;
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
    let allowed: Vec<Allowed> = if outer_free || holes_free {
        inset(field, params.margin, outer_free, holes_free)?
            .iter()
            .map(Allowed::new)
            .collect::<Result<_, _>>()?
    } else {
        Vec::new()
    };
    if (outer_free || holes_free) && allowed.is_empty() {
        return Ok(empty);
    }
    let whole_area = spec.area();

    let mut cells = Vec::new();
    let mut open_area = 0.0;
    for (index, node) in lattice.nodes_in(nodes.min, nodes.max) {
        for (part, &(offset, flipped)) in motif.iter().enumerate() {
            let centre = Vec2::new(node.x + offset.x, node.y + offset.y);
            if centre.x < inner.min.x
                || centre.x > inner.max.x
                || centre.y < inner.min.y
                || centre.y > inner.max.y
            {
                continue;
            }
            let reach = Bounds::around(centre, r);
            let region = spec.region(params.angle, centre, flipped);
            let whole_outer = if outer_free { None } else { Some(&field.outer) };
            let whole_holes: &[(&Loop2, Bounds)] = if holes_free { &[] } else { &keep_outs };
            if !fits(&region.outer, &reach, whole_outer, whole_holes, clearance)? {
                continue;
            }
            let pieces = if outer_free || holes_free {
                match place(&region, &reach, &allowed)? {
                    Placed::Outside => continue,
                    Placed::Inside => vec![(region, whole_area, false)],
                    Placed::Across(regions) => {
                        let pieces = match clip_by_one_edge(&region, &reach, &allowed) {
                            Some(pieces) => pieces,
                            None => clip(&region, &regions)?,
                        };
                        let mut kept = Vec::new();
                        for piece in pieces {
                            let area = clip::area(&piece)?;
                            if worth_keeping(area, clip::perimeter(&piece), params.web) {
                                kept.push((piece, area, true));
                            }
                        }
                        kept
                    }
                }
            } else {
                vec![(region, whole_area, false)]
            };
            for (region, area, clipped) in pieces {
                if cells.len() == MAX_CELLS {
                    return Err(format!(
                        "The cell grid would need over {MAX_CELLS} cells: make the cells larger \
                         or the field smaller"
                    ));
                }
                open_area += area;
                cells.push(Cell {
                    index,
                    part,
                    centre,
                    region,
                    clipped,
                });
            }
        }
    }
    Ok(CellPlan {
        lattice,
        cells,
        open_area,
        field_area,
    })
}

enum Placed {
    /// Clear of every region the cells may open.
    Outside,
    /// Clear inside one of them: the cell opens whole.
    Inside,
    /// Across their edges: clip it to these.
    Across(Vec<Region2>),
}

fn undecided() -> String {
    "The cell grid cannot place a cell against the field's outline".to_string()
}

/// Where a cell lies against the regions it may open.
fn place(cell: &Region2, reach: &Bounds, allowed: &[Allowed]) -> Result<Placed, String> {
    let near: Vec<&Allowed> = allowed
        .iter()
        .filter(|a| a.bounds.overlaps(reach))
        .collect();
    if near.is_empty() {
        return Ok(Placed::Outside);
    }
    for a in &near {
        if loop_placement(&cell.outer, &a.region.outer, MIN_CLEARANCE).ok_or_else(undecided)?
            != LoopPlacement::Inside
        {
            continue;
        }
        let mut clear = true;
        for (hole, bounds) in a.region.holes.iter().zip(&a.holes) {
            if !bounds.overlaps(reach) {
                continue;
            }
            if loop_placement(&cell.outer, hole, MIN_CLEARANCE).ok_or_else(undecided)?
                != LoopPlacement::Outside
                || loop_placement(hole, &cell.outer, MIN_CLEARANCE).ok_or_else(undecided)?
                    != LoopPlacement::Outside
            {
                clear = false;
                break;
            }
        }
        if clear {
            return Ok(Placed::Inside);
        }
    }
    Ok(Placed::Across(
        near.iter().map(|a| a.region.clone()).collect(),
    ))
}

/// Whether a cell lies inside the field's edge (when it clips whole) and outside every
/// keep-out given (those that clip whole), `clearance` clear.
fn fits(
    cell: &Loop2,
    reach: &Bounds,
    edge: Option<&Loop2>,
    keep_outs: &[(&Loop2, Bounds)],
    clearance: f64,
) -> Result<bool, String> {
    if let Some(edge) = edge {
        match loop_placement(cell, edge, clearance).ok_or_else(undecided)? {
            LoopPlacement::Inside => {}
            _ => return Ok(false),
        }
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
            sides: 8,
            corner_radius: 0.0,
            keep_out_clip: ClipMode::Whole,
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
            _ => unreachable!(),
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

    /// The corners of a triangle or regular polygon cell, from first principles.
    fn polygon_corners(n: usize, r: f64, first: f64, c: Vec2) -> Vec<Vec2> {
        (0..n)
            .map(|k| {
                let t = first + k as f64 * TAU / n as f64;
                Vec2::new(c.x + r * t.cos(), c.y + r * t.sin())
            })
            .collect()
    }

    #[test]
    fn triangles_and_polygons_match_a_brute_force_count() {
        let field = rect(100.0, 60.0);
        for (shape, sides, angle) in [
            (CellShape::Triangle, 3, 0.0),
            (CellShape::Triangle, 3, 0.3),
            (CellShape::Polygon, 5, 0.0),
            (CellShape::Polygon, 8, 0.2),
        ] {
            let plan = plan_cells(
                &field,
                &CellGridParams {
                    sides,
                    ..params(shape, angle)
                },
            )
            .unwrap();
            let o = plan.lattice.origin;
            // Triangles: pitch s + √3·w, an up and a down triangle per node at the centroids
            // of the lattice's two triangles. Polygons: pitch s + w, one per node.
            let p = if shape == CellShape::Triangle {
                S + 3f64.sqrt() * WEB
            } else {
                S + WEB
            };
            let (a, b) = (
                rot(Vec2::new(p, 0.0), angle),
                rot(Vec2::new(p / 2.0, p * 3f64.sqrt() / 2.0), angle),
            );
            let third = Vec2::new((a.x + b.x) / 3.0, (a.y + b.y) / 3.0);
            let mut expected = Vec::new();
            for i in -60..=60 {
                for j in -60..=60 {
                    let node = Vec2::new(
                        o.x + i as f64 * a.x + j as f64 * b.x,
                        o.y + i as f64 * a.y + j as f64 * b.y,
                    );
                    let cells: Vec<(Vec2, Vec<Vec2>)> = if shape == CellShape::Triangle {
                        let up = Vec2::new(node.x + third.x, node.y + third.y);
                        let down = Vec2::new(node.x + 2.0 * third.x, node.y + 2.0 * third.y);
                        let r = S / 3f64.sqrt();
                        vec![
                            (up, polygon_corners(3, r, angle + FRAC_PI_2, up)),
                            (down, polygon_corners(3, r, angle - FRAC_PI_2, down)),
                        ]
                    } else {
                        vec![(
                            node,
                            polygon_corners(
                                sides as usize,
                                S / 2.0,
                                angle + PI / sides as f64,
                                node,
                            ),
                        )]
                    };
                    for (c, pts) in cells {
                        if pts.iter().all(|q| in_rect(*q, 100.0, 60.0, MARGIN)) {
                            expected.push(c);
                        }
                    }
                }
            }
            assert!(expected.len() > 40, "{shape:?}");
            same_centres(&plan, &expected);
            let area = CellGridParams {
                sides,
                ..params(shape, angle)
            }
            .spec()
            .area();
            assert!((plan.open_area - plan.count() as f64 * area).abs() < 1e-6);
        }
    }

    /// The least distance between points of different cells, from dense samples.
    fn least_web(plan: &CellPlan) -> f64 {
        let samples: Vec<Vec<Vec2>> = plan
            .cells
            .iter()
            .map(|c| {
                c.region
                    .outer
                    .segs
                    .iter()
                    .flat_map(|seg| (0..200).map(move |k| segment_point(seg, k as f64 / 200.0)))
                    .collect()
            })
            .collect();
        let mut least = f64::MAX;
        for (i, a) in samples.iter().enumerate() {
            for (j, b) in samples.iter().enumerate().skip(i + 1) {
                let (ca, cb) = (plan.cells[i].centre, plan.cells[j].centre);
                if (ca.x - cb.x).hypot(ca.y - cb.y) > 3.0 * S {
                    continue;
                }
                for p in a {
                    for q in b {
                        least = least.min((p.x - q.x).hypot(p.y - q.y));
                    }
                }
            }
        }
        least
    }

    #[test]
    fn neighbours_keep_the_web_between_them() {
        let field = rect(40.0, 30.0);
        for (shape, sides, corner, exact) in [
            (CellShape::Hexagon, 8, 0.0, true),
            (CellShape::Square, 8, 0.0, true),
            (CellShape::Triangle, 3, 0.0, true),
            (CellShape::Triangle, 3, 0.5, true),
            (CellShape::Polygon, 8, 0.0, false),
            (CellShape::Polygon, 5, 1.0, false),
            (CellShape::Circle, 8, 0.0, true),
        ] {
            let p = CellGridParams {
                sides,
                corner_radius: corner,
                ..params(shape, 0.25)
            };
            let plan = plan_cells(&field, &p).unwrap();
            assert!(plan.count() > 4, "{shape:?}");
            let web = least_web(&plan);
            assert!(web >= WEB - 1e-6, "{shape:?} {sides} {corner}: {web}");
            if exact {
                assert!(web < WEB + 0.02, "{shape:?} {sides} {corner}: {web}");
            }
        }
    }

    fn free(shape: CellShape, keep_out_clip: ClipMode) -> CellGridParams {
        CellGridParams {
            clip: ClipMode::Free,
            keep_out_clip,
            ..params(shape, 0.3)
        }
    }

    #[test]
    fn free_clipping_cuts_cells_at_the_margin() {
        let field = rect(100.0, 60.0);
        for shape in [
            CellShape::Hexagon,
            CellShape::Square,
            CellShape::Circle,
            CellShape::Triangle,
        ] {
            let whole = plan_cells(&field, &params(shape, 0.3)).unwrap();
            let plan = plan_cells(&field, &free(shape, ClipMode::Free)).unwrap();
            assert!(plan.count() > whole.count(), "{shape:?}");
            assert!(plan.open_area > whole.open_area, "{shape:?}");
            assert!(plan.cells.iter().any(|c| c.clipped), "{shape:?}");
            // No piece reaches past the margin, none is a sliver, and the open area adds up.
            for q in outline_points(&plan) {
                assert!(in_rect(q, 100.0, 60.0, MARGIN - 1e-6), "{shape:?} {q:?}");
            }
            let mut total = 0.0;
            for c in &plan.cells {
                let area = clip::area(&c.region).unwrap();
                total += area;
                if c.clipped {
                    assert!(
                        worth_keeping(area, clip::perimeter(&c.region), WEB),
                        "{shape:?}"
                    );
                }
            }
            assert!((total - plan.open_area).abs() < 1e-6);
            // Pieces cut along one straight side without the kernel match the kernel's cut.
            let allowed = inset(&field, MARGIN, true, false).unwrap();
            let spec = params(shape, 0.3).spec();
            for c in plan.cells.iter().filter(|c| c.clipped) {
                let whole = spec.region(0.3, c.centre, c.part == 1);
                let by_kernel: f64 = clip(&whole, &allowed)
                    .unwrap()
                    .iter()
                    .map(|r| clip::area(r).unwrap())
                    .sum();
                let own: f64 = plan
                    .cells
                    .iter()
                    .filter(|o| o.centre == c.centre)
                    .map(|o| clip::area(&o.region).unwrap())
                    .sum();
                assert!(
                    (own - by_kernel).abs() < 1e-6,
                    "{shape:?} {:?}: {own} vs {by_kernel}",
                    c.centre
                );
            }
            // The pieces fill the inset field but for the webs: about the whole grid's open
            // fraction of it, less the slivers dropped.
            let inset_area = 96.0 * 56.0;
            let fraction = whole.count() as f64 * p_area(shape) / plan.lattice_area(&whole);
            assert!(plan.open_area < inset_area * fraction * 1.05, "{shape:?}");
            assert!(plan.open_area > inset_area * fraction * 0.8, "{shape:?}");
        }
    }

    fn p_area(shape: CellShape) -> f64 {
        params(shape, 0.0).spec().area()
    }

    impl CellPlan {
        /// The lattice's area per node times the nodes of a plan: the area its cells tile.
        fn lattice_area(&self, plan: &CellPlan) -> f64 {
            let (a, b) = (self.lattice.a, self.lattice.b);
            let cells_per_node = if plan.cells.iter().any(|c| c.part == 1) {
                2.0
            } else {
                1.0
            };
            (a.x * b.y - a.y * b.x).abs() * plan.count() as f64 / cells_per_node
        }
    }

    #[test]
    fn keep_out_clip_chooses_how_cells_meet_keep_outs() {
        let (centre, r) = (Vec2::new(35.0, 25.0), 7.0);
        let mut field = rect(100.0, 60.0);
        field.holes.push(hole(centre, r));
        let near_hole =
            |c: &Cell| (c.centre.x - centre.x).hypot(c.centre.y - centre.y) < r + MARGIN + S;
        for (clip, keep_out) in [
            (ClipMode::Whole, ClipMode::Free),
            (ClipMode::Free, ClipMode::Whole),
            (ClipMode::Free, ClipMode::Free),
        ] {
            let p = CellGridParams {
                clip,
                keep_out_clip: keep_out,
                ..params(CellShape::Hexagon, 0.0)
            };
            let plan = plan_cells(&field, &p).unwrap();
            for q in outline_points(&plan) {
                assert!(
                    (q.x - centre.x).hypot(q.y - centre.y) >= r + MARGIN - 1e-6,
                    "{clip:?}/{keep_out:?} {q:?}"
                );
                assert!(
                    in_rect(q, 100.0, 60.0, MARGIN - 1e-6),
                    "{clip:?}/{keep_out:?} {q:?}"
                );
            }
            let clipped_at_hole = plan.cells.iter().any(|c| c.clipped && near_hole(c));
            assert_eq!(
                clipped_at_hole,
                keep_out == ClipMode::Free,
                "{clip:?}/{keep_out:?}"
            );
            let clipped_at_edge = plan.cells.iter().any(|c| c.clipped && !near_hole(c));
            assert_eq!(
                clipped_at_edge,
                clip == ClipMode::Free,
                "{clip:?}/{keep_out:?}"
            );
        }
    }

    #[test]
    fn free_clipping_of_a_field_thinner_than_the_margins_has_no_cells() {
        let plan = plan_cells(&rect(100.0, 3.5), &free(CellShape::Square, ClipMode::Free)).unwrap();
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
