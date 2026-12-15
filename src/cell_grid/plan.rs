//! Which cells of a lattice fit a field: the pure planning step, before any solid is built.

use std::collections::BTreeSet;
use std::sync::Arc;

use solidcore_ops::prism::{LoopPlacement, loop_placement, region_area, segment_point};
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::clip::{self, CLIP_TOLERANCE, clip, inset, worth_keeping};
use super::lattice::{CellShape, Lattice};
use super::shapes::CellSpec;
use super::sketch_cell::SketchCell;
use super::snap;
use super::voronoi::{self, Voronoi};

/// The most cells one grid may have.
pub const MAX_CELLS: usize = 2000;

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
    /// Cut cells off `margin` short of the edge: cells are trimmed, never dropped, but for
    /// pieces too thin to matter ([`CellGridParams::sliver_width`]).
    Free,
    /// Move the edge's straight runs along the rows onto the grid, then cut free: the cells
    /// along them come whole ([`super::snap`]).
    Snap,
}

#[derive(Clone, Debug, PartialEq)]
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
    /// Voronoi cells: which random layout.
    pub seed: u32,
    /// Voronoi cells: how far sites stray from the regular grid, 0…1.
    pub irregularity: f64,
    /// Snap: rows of solid rim beyond the outermost row of whole cells.
    pub snap_inset: u32,
    /// The cells are raised as material rather than cut.
    pub raised: bool,
    /// Sketch cells: the profile and its lattice.
    pub sketch: Option<Arc<SketchCell>>,
}

/// Cut cells trimmed to a mean width under this are dropped, mm: slots too thin to print or
/// even to see, which only burden the kernel with slivers.
pub const MIN_PIECE_WIDTH: f64 = 0.05;

impl CellGridParams {
    /// The mean width (twice the area over the perimeter) under which a clipped piece of a
    /// cell is dropped. Cut cells are only trimmed: a dropped piece leaves as much solid
    /// beside the web as it was wide, so only a negligible one may go. Raised pieces thinner
    /// than the web are fins too thin to print, and go. Voronoi cells drop thin pieces too,
    /// their sites leaving the grid so that their neighbours grow over the gap.
    pub fn sliver_width(&self) -> f64 {
        if self.raised || self.shape == CellShape::Voronoi {
            self.web
        } else {
            MIN_PIECE_WIDTH.min(self.web)
        }
    }

    /// Voronoi cells on `lattice`, for a Voronoi grid.
    pub fn voronoi(&self, lattice: Lattice) -> Option<Voronoi> {
        (self.shape == CellShape::Voronoi).then_some(Voronoi {
            lattice,
            pitch: self.cell_size,
            seed: self.seed,
            irregularity: self.irregularity,
            web: self.web,
            corner_radius: self.corner_radius,
        })
    }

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
    /// The region's area, mm².
    pub area: f64,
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
    /// Voronoi nodes whose sites left the grid, their cells cut down to slivers.
    pub removed: Vec<(i64, i64)>,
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

    /// The box of a convex loop of lines and arcs no sharper than a half turn: its ends'
    /// box, grown by each arc's radius (arcs bulge no farther).
    fn of_polygon(lp: &Loop2) -> Bounds {
        let mut b = Bounds {
            min: Vec2::new(f64::MAX, f64::MAX),
            max: Vec2::new(f64::MIN, f64::MIN),
        };
        for seg in &lp.segs {
            let (p, pad) = match *seg {
                Seg2::Line { a, .. } => (a, 0.0),
                Seg2::Arc { center, radius, .. } => (center, radius),
                _ => (segment_point(seg, 0.0), 0.0),
            };
            b.min = Vec2::new(b.min.x.min(p.x - pad), b.min.y.min(p.y - pad));
            b.max = Vec2::new(b.max.x.max(p.x + pad), b.max.y.max(p.y + pad));
        }
        b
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

/// How far the arcs that follow a curve of the field may stray from it, mm: well under any
/// web or margin a printer makes.
pub const FLATTEN_TOLERANCE: f64 = 0.01;

fn lines_and_arcs(region: &Region2) -> bool {
    region
        .loops()
        .flat_map(|lp| &lp.segs)
        .all(|seg| matches!(seg, Seg2::Line { .. } | Seg2::Arc { .. }))
}

/// The arc from `a` through `m` to `b`, or the line from `a` to `b` when they are in line.
fn arc_through(a: Vec2, m: Vec2, b: Vec2) -> Seg2 {
    let (bx, by) = (m.x - a.x, m.y - a.y);
    let (cx, cy) = (b.x - a.x, b.y - a.y);
    let d = 2.0 * (bx * cy - by * cx);
    let span = cx.hypot(cy).max(bx.hypot(by));
    // Bulging less than a nanometre over the span: a line.
    if d.abs() <= 1e-9 * span * span {
        return Seg2::Line { a, b };
    }
    let (b2, c2) = (bx * bx + by * by, cx * cx + cy * cy);
    let center = Vec2::new(a.x + (cy * b2 - by * c2) / d, a.y + (bx * c2 - cx * b2) / d);
    let radius = (a.x - center.x).hypot(a.y - center.y);
    let angle = |p: Vec2| (p.y - center.y).atan2(p.x - center.x);
    let turn = |from: f64, to: f64| (to - from).rem_euclid(2.0 * std::f64::consts::PI);
    let start = angle(a);
    let to_b = turn(start, angle(b));
    // Round the side `m` lies on.
    let sweep = if turn(start, angle(m)) < to_b {
        to_b
    } else {
        to_b - 2.0 * std::f64::consts::PI
    };
    Seg2::Arc {
        center,
        radius,
        start,
        sweep,
    }
}

fn distance_to(seg: &Seg2, p: Vec2) -> f64 {
    match *seg {
        Seg2::Line { a, b } => {
            let (dx, dy) = (b.x - a.x, b.y - a.y);
            let length = dx.hypot(dy);
            if length > 0.0 {
                ((p.x - a.x) * dy - (p.y - a.y) * dx).abs() / length
            } else {
                (p.x - a.x).hypot(p.y - a.y)
            }
        }
        Seg2::Arc { center, radius, .. } => ((p.x - center.x).hypot(p.y - center.y) - radius).abs(),
        _ => f64::INFINITY,
    }
}

/// The field with every curve but lines and arcs followed by arcs, each within
/// [`FLATTEN_TOLERANCE`] of the curve: clipping offsets lines and arcs only.
fn flatten(region: &Region2) -> Region2 {
    fn follow(seg: &Seg2, t0: f64, t1: f64, depth: u32, out: &mut Vec<Seg2>) {
        let point = |k: f64| segment_point(seg, t0 + (t1 - t0) * k);
        let arc = arc_through(point(0.0), point(0.5), point(1.0));
        // Checked between the three points it passes: one could lie on an S-bend.
        let strays = [0.125, 0.25, 0.375, 0.625, 0.75, 0.875]
            .iter()
            .any(|&k| distance_to(&arc, point(k)) > FLATTEN_TOLERANCE);
        if depth < 1 || (strays && depth < 12) {
            let mid = 0.5 * (t0 + t1);
            follow(seg, t0, mid, depth + 1, out);
            follow(seg, mid, t1, depth + 1, out);
        } else {
            out.push(arc);
        }
    }
    let follow_loop = |lp: &Loop2| Loop2 {
        segs: lp
            .segs
            .iter()
            .flat_map(|seg| match seg {
                Seg2::Line { .. } | Seg2::Arc { .. } => vec![*seg],
                _ => {
                    let mut out = Vec::new();
                    follow(seg, 0.0, 1.0, 0, &mut out);
                    out
                }
            })
            .collect(),
    };
    Region2 {
        outer: follow_loop(&region.outer),
        holes: region.holes.iter().map(follow_loop).collect(),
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
    let sketch = match (params.shape, &params.sketch) {
        (CellShape::Sketch, Some(sketch)) => {
            sketch.check_web(params.web)?;
            Some(sketch.as_ref())
        }
        (CellShape::Sketch, None) => return Err("Choose the sketch profile of a cell.".into()),
        _ => None,
    };
    if field.outer.segs.is_empty() {
        return Err("The cell grid field has no outline".into());
    }
    let field = &split_long_arcs(field);
    let field_area = region_area(field)
        .map_err(|e| format!("Measure cell grid field: {e}"))?
        .value
        .abs();
    let origin = params.anchor.unwrap_or_else(|| field_centroid(field));
    let lattice = match sketch {
        Some(sketch) => sketch.lattice(params.angle, origin),
        None => spec.lattice(params.web, params.angle, origin),
    };
    let motif = spec.motif(&lattice);
    let voronoi = params.voronoi(lattice);
    if let Some(v) = &voronoi {
        v.check()?;
    }
    let clearance = params.margin.max(MIN_CLEARANCE);
    // How far a cell reaches from its centre at least (in every direction: its inscribed
    // circle) and at most. A Voronoi cell may be tiny, and stray `REACH` pitches; twice that
    // when neighbours left the grid for it (see below).
    // A sketch cell's centroid may lie outside it: no reach is certain.
    let (r_least, r) = match (&voronoi, sketch) {
        (Some(_), _) => (0.0, 2.0 * voronoi::REACH * params.cell_size),
        (None, Some(sketch)) => (-sketch.reach, sketch.reach),
        (None, None) => (spec.inradius(), spec.circumradius()),
    };
    let outer_snap = params.clip == ClipMode::Snap;
    let holes_snap = params.keep_out_clip == ClipMode::Snap && !field.holes.is_empty();
    if (outer_snap || holes_snap) && voronoi.is_some() {
        return Err(
            "Snap clipping is not available for Voronoi cells: choose Whole or Free.".into(),
        );
    }
    if (outer_snap || holes_snap) && sketch.is_some() {
        return Err(
            "Snap clipping is not available for sketch cells: choose Whole or Free.".into(),
        );
    }
    // Snap cuts free, at edges moved onto the grid.
    let outer_free = params.clip != ClipMode::Whole;
    let holes_free = params.keep_out_clip != ClipMode::Whole && !field.holes.is_empty();
    // Clipping offsets lines and arcs, and placing a cell against other curves of the field
    // (the edge a modeled thread leaves on a face, a spline) is undecided: those are followed
    // by short lines instead.
    let flattened;
    let field = if !lines_and_arcs(field) {
        flattened = flatten(field);
        &flattened
    } else {
        field
    };
    let outer = Bounds::of(&field.outer);
    // Nodes a cell can have: whole, inside the field's box shrunk by the cell and the margin;
    // clipped, anywhere its cell meets the box. The motif's offsets widen it by one pitch.
    let reach_out = match &voronoi {
        Some(v) => v.shake(),
        None => motif
            .iter()
            .map(|(o, _)| o.x.hypot(o.y))
            .fold(0.0, f64::max),
    };
    let inner = if outer_free {
        outer.grow(r)
    } else {
        outer.grow(-(r_least + params.margin))
    };
    let empty = CellPlan {
        lattice,
        cells: Vec::new(),
        open_area: 0.0,
        field_area,
        removed: Vec::new(),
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
    // Strips moved edges crossed, with their bounds: cells reaching into one are beyond a
    // snapped edge.
    let mut strips: Vec<(Region2, Bounds)> = Vec::new();
    let allowed: Vec<Allowed> = if outer_free || holes_free {
        let snapped = if outer_snap || holes_snap {
            let cells: Vec<Region2> = motif
                .iter()
                .map(|&(offset, flipped)| spec.region(params.angle, offset, flipped))
                .collect();
            let grid = snap::Grid {
                lattice: &lattice,
                motif: &cells,
                triangular: params.shape.triangular(),
            };
            let snapped = snap::snap_field(
                field,
                &grid,
                params.margin,
                params.snap_inset,
                outer_snap,
                holes_snap,
            )?;
            strips = snapped
                .strips
                .into_iter()
                .map(|strip| {
                    let bounds = Bounds::of(&strip.outer);
                    (strip, bounds)
                })
                .collect();
            snapped.field
        } else {
            vec![field.clone()]
        };
        let mut allowed = Vec::new();
        for part in &snapped {
            for region in inset(part, params.margin, outer_free, holes_free)? {
                allowed.push(Allowed::new(&region)?);
            }
        }
        allowed
    } else {
        Vec::new()
    };
    if (outer_free || holes_free) && allowed.is_empty() {
        return Ok(empty);
    }
    let whole_area = sketch.map_or_else(|| spec.area(), |sketch| sketch.area);

    // Near a node of `removed` (or any, `None`): within the rings of sites that shape its cell.
    let near = |index: (i64, i64), removed: &BTreeSet<(i64, i64)>| {
        removed.iter().any(|&(i, j)| {
            let (di, dj) = (index.0 - i, index.1 - j);
            (di.abs() + dj.abs() + (di + dj).abs()) / 2 <= voronoi::RINGS
        })
    };
    // Sites whose cells reach the field with every neighbour in place.
    let usual = match &voronoi {
        Some(_) if outer_free => outer.grow(voronoi::REACH * params.cell_size),
        _ => inner,
    };
    // The cells of one node, with the Voronoi sites of `removed` taken out of the grid; and
    // whether the outline cut its cell down to pieces all too narrow to keep.
    let least_width = params.sliver_width();
    let lay_out = |index: (i64, i64),
                   node: Vec2,
                   removed: &BTreeSet<(i64, i64)>|
     -> Result<(Vec<(f64, Cell)>, bool), String> {
        let mut cells = Vec::new();
        let mut sliver = false;
        for (part, &(offset, flipped)) in motif.iter().enumerate() {
            let centre = match &voronoi {
                Some(v) => v.site(index.0, index.1),
                None => Vec2::new(node.x + offset.x, node.y + offset.y),
            };
            let box_ = if near(index, removed) { inner } else { usual };
            if centre.x < box_.min.x
                || centre.x > box_.max.x
                || centre.y < box_.min.y
                || centre.y > box_.max.y
            {
                continue;
            }
            let (region, whole_area, reach) = match &voronoi {
                Some(v) => {
                    let Some((region, area)) = v.cell_without(index.0, index.1, removed) else {
                        continue;
                    };
                    // Cells narrower than the web are slivers, as when clipping.
                    if !worth_keeping(area, clip::perimeter(&region), params.web) {
                        continue;
                    }
                    let reach = Bounds::of_polygon(&region.outer);
                    (region, area, reach)
                }
                None => (
                    match sketch {
                        Some(sketch) => {
                            sketch.region(params.angle, centre, flipped ^ sketch.flipped(index))
                        }
                        None => spec.region(params.angle, centre, flipped),
                    },
                    whole_area,
                    Bounds::around(centre, r),
                ),
            };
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
                        if beyond_snapped_edge(&region, &reach, &strips)? {
                            continue;
                        }
                        let pieces = match clip_by_one_edge(&region, &reach, &allowed) {
                            Some(pieces) => pieces,
                            None => clip(&region, &regions)?,
                        };
                        let mut kept = Vec::new();
                        for piece in &pieces {
                            let area = clip::area(piece)?;
                            if worth_keeping(area, clip::perimeter(piece), least_width) {
                                kept.push((piece.clone(), area, true));
                            }
                        }
                        sliver |= kept.is_empty() && !pieces.is_empty();
                        kept
                    }
                }
            } else {
                vec![(region, whole_area, false)]
            };
            for (region, area, clipped) in pieces {
                cells.push((
                    area,
                    Cell {
                        index,
                        part,
                        centre,
                        region,
                        area,
                        clipped,
                    },
                ));
            }
        }
        Ok((cells, sliver))
    };

    let nodes: Vec<((i64, i64), Vec2)> = lattice.nodes_in(nodes.min, nodes.max).collect();
    let none = BTreeSet::new();
    let mut laid = nodes
        .iter()
        .map(|&(index, node)| lay_out(index, node, &none))
        .collect::<Result<Vec<_>, _>>()?;
    // A Voronoi cell the outline cuts down to a sliver is not dropped, which would leave a solid
    // patch wider than the web: its site leaves the grid, and its neighbours grow over the room,
    // still a web apart. Their new pieces may be slivers in turn, so repeat until none are; only
    // the cells of the leaving sites' neighbours change.
    let mut removed = BTreeSet::new();
    while let Some(v) = voronoi.as_ref().filter(|_| removed.len() <= MAX_CELLS) {
        let leaving: BTreeSet<(i64, i64)> = nodes
            .iter()
            .zip(&laid)
            .filter(|(_, (_, sliver))| *sliver)
            .map(|(&(index, _), _)| index)
            .collect();
        if leaving.is_empty() {
            break;
        }
        let changing: BTreeSet<(i64, i64)> = leaving
            .iter()
            .flat_map(|&(i, j)| v.neighbours_without(i, j, &removed))
            .collect();
        removed.extend(leaving.iter().copied());
        for (&(index, node), slot) in nodes.iter().zip(laid.iter_mut()) {
            if removed.contains(&index) {
                *slot = (Vec::new(), false);
            } else if changing.contains(&index) {
                *slot = lay_out(index, node, &removed)?;
            }
        }
    }
    let cells: Vec<(f64, Cell)> = laid.into_iter().flat_map(|(cells, _)| cells).collect();
    if cells.len() > MAX_CELLS {
        return Err(format!(
            "The cell grid would need over {MAX_CELLS} cells: make the cells larger or the field \
             smaller"
        ));
    }
    let open_area = cells.iter().map(|(area, _)| area).sum();
    let cells = cells.into_iter().map(|(_, cell)| cell).collect();
    Ok(CellPlan {
        lattice,
        cells,
        open_area,
        field_area,
        removed: removed.into_iter().collect(),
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

/// Whether a cell reaches into one of the strips snapped edges moved across: it lies in a row
/// beyond the moved edge, and is left out whole.
fn beyond_snapped_edge(
    cell: &Region2,
    reach: &Bounds,
    strips: &[(Region2, Bounds)],
) -> Result<bool, String> {
    for (strip, bounds) in strips {
        if !bounds.overlaps(reach) {
            continue;
        }
        let apart = loop_placement(&cell.outer, &strip.outer, CLIP_TOLERANCE)
            .ok_or_else(undecided)?
            == LoopPlacement::Outside
            && loop_placement(&strip.outer, &cell.outer, CLIP_TOLERANCE).ok_or_else(undecided)?
                == LoopPlacement::Outside;
        if !apart {
            return Ok(true);
        }
    }
    Ok(false)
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
            seed: 0,
            irregularity: 0.7,
            snap_inset: 0,
            raised: false,
            sketch: None,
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
        assert!(err.contains("2000"), "{err}");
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

    /// A keep-out of other curves than lines and arcs (here cubics round a circle, as a
    /// modeled thread leaves on a face) is followed by lines, for every clipping.
    #[test]
    fn free_clipping_follows_a_keep_out_of_cubics() {
        let (centre, radius) = (Vec2::new(50.0, 30.0), 6.0);
        let k = 4.0 / 3.0 * (std::f64::consts::FRAC_PI_8).tan() * radius;
        let at = |a: f64| Vec2::new(centre.x + radius * a.cos(), centre.y + radius * a.sin());
        let tangent = |a: f64, s: f64| Vec2::new(-a.sin() * s, a.cos() * s);
        let segs = (0..4)
            .map(|q| {
                // Clockwise, as a keep-out runs.
                let (a0, a1) = (-(q as f64) * PI / 2.0, -(q as f64 + 1.0) * PI / 2.0);
                let (p0, p3) = (at(a0), at(a1));
                let (t0, t1) = (tangent(a0, -k), tangent(a1, -k));
                Seg2::Cubic {
                    p0,
                    p1: Vec2::new(p0.x + t0.x, p0.y + t0.y),
                    p2: Vec2::new(p3.x - t1.x, p3.y - t1.y),
                    p3,
                }
            })
            .collect();
        let mut field = rect(100.0, 60.0);
        field.holes.push(Loop2 { segs });
        assert!(!lines_and_arcs(&field));
        // Arcs follow the circle the cubics are near: two to a quarter.
        assert_eq!(flatten(&field).holes[0].segs.len(), 8);
        for clip in [ClipMode::Whole, ClipMode::Free, ClipMode::Snap] {
            let p = CellGridParams {
                clip,
                keep_out_clip: clip,
                ..params(CellShape::Hexagon, 0.3)
            };
            let plan = plan_cells(&field, &p).unwrap();
            assert!(
                plan.cells.iter().any(|c| c.clipped) == (clip != ClipMode::Whole),
                "{clip:?}"
            );
            for q in outline_points(&plan) {
                let d = (q.x - centre.x).hypot(q.y - centre.y);
                assert!(d >= radius + MARGIN - 0.01, "{clip:?} {q:?} {d}");
            }
        }
    }

    /// Arcs follow any curve within the tolerance: an S-bend splits at its turn, a straight
    /// cubic becomes lines.
    #[test]
    fn curves_of_the_field_are_followed_by_arcs() {
        let v = Vec2::new;
        let bend = Seg2::Cubic {
            p0: v(0.0, 0.0),
            p1: v(10.0, 12.0),
            p2: v(20.0, -12.0),
            p3: v(30.0, 0.0),
        };
        let straight = Seg2::Cubic {
            p0: v(30.0, 0.0),
            p1: v(30.0, -5.0),
            p2: v(30.0, -10.0),
            p3: v(30.0, -20.0),
        };
        let field = Region2 {
            outer: Loop2 {
                segs: vec![
                    bend,
                    straight,
                    Seg2::Line {
                        a: v(30.0, -20.0),
                        b: v(0.0, -20.0),
                    },
                    Seg2::Line {
                        a: v(0.0, -20.0),
                        b: v(0.0, 0.0),
                    },
                ],
            },
            holes: Vec::new(),
        };
        let followed = flatten(&field);
        assert!(lines_and_arcs(&followed));
        let segs = &followed.outer.segs;
        // Joined end to start, and as near the curve as allowed.
        for (k, seg) in segs.iter().enumerate() {
            let (end, next) = (
                segment_point(seg, 1.0),
                segment_point(&segs[(k + 1) % segs.len()], 0.0),
            );
            assert!((end.x - next.x).hypot(end.y - next.y) < 1e-9, "{k}");
        }
        for k in 0..=200 {
            let p = segment_point(&bend, k as f64 / 200.0);
            let d = segs
                .iter()
                .map(|seg| distance_to(seg, p))
                .fold(f64::INFINITY, f64::min);
            assert!(d <= FLATTEN_TOLERANCE, "{k}: {d}");
        }
        let lines = segs
            .iter()
            .filter(|seg| matches!(seg, Seg2::Line { a, b } if a.x == 30.0 && b.x == 30.0))
            .count();
        assert!(lines >= 2, "{segs:?}");
        assert!(segs.len() < 40, "{}", segs.len());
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
            // No piece reaches past the margin, none is negligibly thin, and the open area
            // adds up.
            for q in outline_points(&plan) {
                assert!(in_rect(q, 100.0, 60.0, MARGIN - 1e-6), "{shape:?} {q:?}");
            }
            let mut total = 0.0;
            for c in &plan.cells {
                let area = clip::area(&c.region).unwrap();
                total += area;
                if c.clipped {
                    assert!(
                        worth_keeping(area, clip::perimeter(&c.region), MIN_PIECE_WIDTH),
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

    fn voronoi(seed: u32, irregularity: f64) -> CellGridParams {
        CellGridParams {
            seed,
            irregularity,
            ..params(CellShape::Voronoi, 0.2)
        }
    }

    /// The corners of a cell of straight sides.
    fn corners_of(region: &Region2) -> Vec<Vec2> {
        region
            .outer
            .segs
            .iter()
            .map(|seg| segment_point(seg, 0.0))
            .collect()
    }

    /// The least distance between two convex polygons that do not overlap: a corner of one to
    /// a side of the other.
    fn polygon_gap(p: &[Vec2], q: &[Vec2]) -> f64 {
        let to_side = |c: Vec2, a: Vec2, b: Vec2| {
            let (dx, dy) = (b.x - a.x, b.y - a.y);
            let t = (((c.x - a.x) * dx + (c.y - a.y) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
            (c.x - a.x - t * dx).hypot(c.y - a.y - t * dy)
        };
        let one_way = |p: &[Vec2], q: &[Vec2]| {
            p.iter()
                .flat_map(|&c| (0..q.len()).map(move |k| to_side(c, q[k], q[(k + 1) % q.len()])))
                .fold(f64::MAX, f64::min)
        };
        one_way(p, q).min(one_way(q, p))
    }

    #[test]
    fn voronoi_cells_repeat_with_their_seed() {
        let field = rect(100.0, 60.0);
        let a = plan_cells(&field, &voronoi(4, 0.7)).unwrap();
        let b = plan_cells(&field, &voronoi(4, 0.7)).unwrap();
        let c = plan_cells(&field, &voronoi(5, 0.7)).unwrap();
        assert!(a.count() > 60);
        assert_eq!(a, b);
        assert_ne!(
            a.cells.iter().map(|c| c.centre).collect::<Vec<_>>(),
            c.cells.iter().map(|c| c.centre).collect::<Vec<_>>()
        );
        // A cell does not change when the field grows elsewhere.
        let wider = plan_cells(
            &rect(130.0, 60.0),
            &CellGridParams {
                anchor: Some(a.lattice.origin),
                ..voronoi(4, 0.7)
            },
        )
        .unwrap();
        for cell in a.cells.iter().filter(|c| c.centre.x < 80.0) {
            assert!(
                wider.cells.iter().any(|w| w.region == cell.region),
                "{:?}",
                cell.index
            );
        }
    }

    #[test]
    fn regular_voronoi_cells_are_the_hexagon_grid() {
        // Sites a cell size apart, narrowed by the web: hexagons of cell size − web across
        // flats on the lattice of the Hexagon shape of that size.
        let field = rect(100.0, 60.0);
        let v = plan_cells(&field, &voronoi(9, 0.0)).unwrap();
        let h = plan_cells(
            &field,
            &CellGridParams {
                cell_size: S - WEB,
                ..params(CellShape::Hexagon, 0.2)
            },
        )
        .unwrap();
        assert_eq!(v.count(), h.count());
        assert!((v.open_area - h.open_area).abs() < 1e-6);
        for (a, b) in v.cells.iter().zip(&h.cells) {
            assert!(
                (a.centre.x - b.centre.x).abs() < 1e-9 && (a.centre.y - b.centre.y).abs() < 1e-9
            );
        }
    }

    /// Every point of the open area `[x0, x1] × [y0, y1]` (the field less its margin) lies in a
    /// web, or in the Voronoi region of a site whose cell was cut: nothing else stays solid.
    fn assert_voronoi_covers(plan: &CellPlan, params: &CellGridParams, open: [f64; 4]) {
        let [x0, y0, x1, y1] = open;
        let v = params.voronoi(plan.lattice).unwrap();
        let p = params.cell_size;
        let removed: BTreeSet<_> = plan.removed.iter().copied().collect();
        let kept: BTreeSet<_> = plan.cells.iter().map(|c| c.index).collect();
        let sites: Vec<((i64, i64), Vec2)> = plan
            .lattice
            .nodes_in(
                Vec2::new(x0 - 3.0 * p, y0 - 3.0 * p),
                Vec2::new(x1 + 3.0 * p, y1 + 3.0 * p),
            )
            .filter(|(index, _)| !removed.contains(index))
            .map(|(index, _)| (index, v.site(index.0, index.1)))
            .collect();
        let d2 = |a: Vec2, b: Vec2| (a.x - b.x).powi(2) + (a.y - b.y).powi(2);
        let steps = 120;
        for a in 0..=steps {
            for b in 0..=steps {
                let x = Vec2::new(
                    x0 + (x1 - x0) * a as f64 / steps as f64,
                    y0 + (y1 - y0) * b as f64 / steps as f64,
                );
                let &(index, site) = sites
                    .iter()
                    .min_by(|l, r| d2(x, l.1).total_cmp(&d2(x, r.1)))
                    .unwrap();
                if kept.contains(&index) {
                    continue;
                }
                // How far x lies inside the site's region, from its nearest bisector.
                let depth = sites
                    .iter()
                    .filter(|(other, _)| *other != index)
                    .map(|&(_, o)| (d2(x, o) - d2(x, site)) / (2.0 * d2(o, site).sqrt()))
                    .fold(f64::MAX, f64::min);
                assert!(
                    depth <= params.web / 2.0 + 1e-9,
                    "({:.3}, {:.3}) stays solid, {depth:.3} deep in the region of {index:?}",
                    x.x,
                    x.y
                );
            }
        }
    }

    /// A loop as a closed polyline, arcs in short chords.
    fn polyline(lp: &Loop2) -> Vec<Vec2> {
        lp.segs
            .iter()
            .flat_map(|seg| {
                let steps = if matches!(seg, Seg2::Line { .. }) {
                    1
                } else {
                    48
                };
                (0..steps).map(move |k| segment_point(seg, k as f64 / steps as f64))
            })
            .collect()
    }

    fn inside(poly: &[Vec2], x: Vec2) -> bool {
        let mut inside = false;
        for k in 0..poly.len() {
            let (a, b) = (poly[k], poly[(k + 1) % poly.len()]);
            if (a.y > x.y) != (b.y > x.y) && x.x < (b.x - a.x) * (x.y - a.y) / (b.y - a.y) + a.x {
                inside = !inside;
            }
        }
        inside
    }

    fn distance(poly: &[Vec2], x: Vec2) -> f64 {
        (0..poly.len())
            .map(|k| {
                let (a, b) = (poly[k], poly[(k + 1) % poly.len()]);
                let (dx, dy) = (b.x - a.x, b.y - a.y);
                let t =
                    (((x.x - a.x) * dx + (x.y - a.y) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
                (x.x - a.x - t * dx).hypot(x.y - a.y - t * dy)
            })
            .fold(f64::MAX, f64::min)
    }

    /// How far x lies from the nearest of the cells, 0 inside one.
    fn gap(cells: &[Vec<Vec2>], x: Vec2) -> f64 {
        cells
            .iter()
            .map(|c| if inside(c, x) { 0.0 } else { distance(c, x) })
            .fold(f64::MAX, f64::min)
    }

    /// The points of the field, `margin` clear of its loops, that the unclipped lattice opens
    /// but no kept cell does, with how far each lies from the nearest kept cell: those further
    /// than `slack`. Free clipping should only trim cells, never leave such patches.
    fn uncovered(
        field: &Region2,
        params: &CellGridParams,
        plan: &CellPlan,
        slack: f64,
        steps: usize,
    ) -> Vec<(Vec2, f64)> {
        let spec = params.spec();
        let outer = polyline(&field.outer);
        let holes: Vec<Vec<Vec2>> = field.holes.iter().map(polyline).collect();
        let b = Bounds::of(&field.outer);
        let motif = spec.motif(&plan.lattice);
        let sketch = params.sketch.as_deref();
        let grow = 2.0 * sketch.map_or(params.cell_size, |s| s.reach);
        let lattice: Vec<Vec<Vec2>> = plan
            .lattice
            .nodes_in(b.grow(grow).min, b.grow(grow).max)
            .flat_map(|(index, node)| {
                motif
                    .iter()
                    .map(move |&(o, f)| (index, Vec2::new(node.x + o.x, node.y + o.y), f))
            })
            .map(|(index, c, f)| {
                let region = match sketch {
                    Some(s) => s.region(params.angle, c, f ^ s.flipped(index)),
                    None => spec.region(params.angle, c, f),
                };
                polyline(&region.outer)
            })
            .collect();
        let kept: Vec<Vec<Vec2>> = plan
            .cells
            .iter()
            .map(|c| polyline(&c.region.outer))
            .collect();
        let mut bad = Vec::new();
        for i in 0..=steps {
            for j in 0..=steps {
                let x = Vec2::new(
                    b.min.x + (b.max.x - b.min.x) * i as f64 / steps as f64,
                    b.min.y + (b.max.y - b.min.y) * j as f64 / steps as f64,
                );
                let clear = params.margin + 1e-6;
                if !inside(&outer, x)
                    || distance(&outer, x) < clear
                    || holes.iter().any(|h| inside(h, x) || distance(h, x) < clear)
                {
                    continue;
                }
                let Some(cell) = lattice.iter().find(|c| inside(c, x)) else {
                    continue;
                };
                if gap(&kept, x) <= 1e-9 {
                    continue;
                }
                // How deep x lies in the part of its cell that should have opened.
                let excess = holes
                    .iter()
                    .map(|h| distance(h, x))
                    .chain([distance(&outer, x)])
                    .map(|d| d - params.margin)
                    .fold(distance(cell, x), f64::min);
                if excess > slack {
                    bad.push((x, excess));
                }
            }
        }
        bad
    }

    fn sketch_params(
        profile: &Region2,
        pitch: (f64, f64),
        stagger: f64,
        cell_angle: f64,
        flip: bool,
    ) -> CellGridParams {
        let cell = SketchCell::new(profile, pitch.0, pitch.1, stagger, cell_angle, flip).unwrap();
        CellGridParams {
            web: 1.0,
            margin: 2.0,
            clip: ClipMode::Free,
            keep_out_clip: ClipMode::Free,
            sketch: Some(Arc::new(cell)),
            ..params(CellShape::Sketch, 0.0)
        }
    }

    fn polygon(points: &[(f64, f64)]) -> Region2 {
        Region2 {
            outer: Loop2::polygon(
                &points
                    .iter()
                    .map(|&(x, y)| Vec2::new(x, y))
                    .collect::<Vec<_>>(),
            ),
            holes: Vec::new(),
        }
    }

    /// Every cell of the plan a whole cell where unclipped, its area right, none past the
    /// margin, and the field covered as the lattice opens it.
    fn check_sketch_plan(field: &Region2, p: &CellGridParams) -> CellPlan {
        let plan = plan_cells(field, p).unwrap();
        let sketch = p.sketch.as_deref().unwrap();
        assert!(plan.count() > 10, "{}", plan.count());
        let mut total = 0.0;
        for c in &plan.cells {
            let area = clip::area(&c.region).unwrap();
            total += area;
            if !c.clipped {
                assert!(
                    (area - sketch.area).abs() < 1e-6 * sketch.area,
                    "{area} vs {}",
                    sketch.area
                );
            }
        }
        assert!((total - plan.open_area).abs() < 1e-6);
        let bad = uncovered(field, p, &plan, 2.0 * MIN_PIECE_WIDTH, 80);
        assert!(
            bad.is_empty(),
            "{} solid samples, as at {:?}",
            bad.len(),
            bad[0]
        );
        plan
    }

    #[test]
    fn sketch_cells_lay_bricks_interlock_flips_and_turn() {
        let mut field = rect(100.0, 60.0);
        field.holes.push(hole(Vec2::new(70.0, 30.0), 9.0));
        // Bricks 6×2 drawn away from the origin, rows shifted half a brick.
        let brick = polygon(&[(10.0, 4.0), (16.0, 4.0), (16.0, 6.0), (10.0, 6.0)]);
        let bricks = sketch_params(&brick, (7.0, 3.0), 0.5, 0.0, false);
        let plan = check_sketch_plan(&field, &bricks);
        // Whole bricks sit a pitch apart along the rows, and half a pitch over from the row below.
        let whole: Vec<Vec2> = plan
            .cells
            .iter()
            .filter(|c| !c.clipped)
            .map(|c| c.centre)
            .collect();
        assert!(whole.iter().any(|c| {
            whole
                .iter()
                .any(|d| ((d.x - c.x - 3.5).abs() < 1e-9) && (d.y - c.y - 3.0).abs() < 1e-9)
        }));
        // Triangles alternating up and down along the rows, their slanted sides a web apart.
        let triangle = polygon(&[(0.0, 0.0), (6.0, 0.0), (3.0, 5.0)]);
        let tight = 4.0 + 34f64.sqrt() / 5.0;
        let flips = sketch_params(&triangle, (tight + 1e-7, 8.2), 0.0, 0.0, true);
        let plan = check_sketch_plan(&field, &flips);
        let up = plan
            .cells
            .iter()
            .filter(|c| !c.clipped && (c.index.0 + c.index.1) % 2 == 0)
            .count();
        let down = plan
            .cells
            .iter()
            .filter(|c| !c.clipped && (c.index.0 + c.index.1) % 2 != 0)
            .count();
        assert!(up > 5 && down > 5, "{up} {down}");
        let error = plan_cells(
            &field,
            &sketch_params(&triangle, (tight - 1e-4, 8.2), 0.0, 0.0, true),
        )
        .unwrap_err();
        assert!(
            error.contains("1, +0 rows") && error.contains("Pitch X"),
            "{error}"
        );
        // Without the flip the same pitch overlaps.
        assert!(
            plan_cells(
                &field,
                &sketch_params(&triangle, (tight + 1e-7, 8.2), 0.0, 0.0, false)
            )
            .is_err()
        );
        // A slot with round ends, turned on its own and with the grid, clipped whole.
        let slot = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Line {
                        a: Vec2::new(0.0, -1.0),
                        b: Vec2::new(5.0, -1.0),
                    },
                    Seg2::Arc {
                        center: Vec2::new(5.0, 0.0),
                        radius: 1.0,
                        start: -PI / 2.0,
                        sweep: PI,
                    },
                    Seg2::Line {
                        a: Vec2::new(5.0, 1.0),
                        b: Vec2::new(0.0, 1.0),
                    },
                    Seg2::Arc {
                        center: Vec2::new(0.0, 0.0),
                        radius: 1.0,
                        start: PI / 2.0,
                        sweep: PI,
                    },
                ],
            },
            holes: Vec::new(),
        };
        let slots = CellGridParams {
            angle: 0.2,
            ..sketch_params(&slot, (8.0, 8.0), 0.3, PI / 4.0, false)
        };
        let plan = check_sketch_plan(&field, &slots);
        assert!((plan.cells[0].area - (10.0 + PI)).abs() < 1e-6 || plan.cells[0].clipped);
        let whole = CellGridParams {
            clip: ClipMode::Whole,
            keep_out_clip: ClipMode::Whole,
            ..slots.clone()
        };
        let plan = plan_cells(&field, &whole).unwrap();
        assert!(plan.cells.iter().all(|c| !c.clipped));
        for q in outline_points(&plan) {
            assert!(in_rect(q, 100.0, 60.0, 2.0 - 1e-6), "{q:?}");
        }
        // Snap is refused, and a sketch shape needs its profile.
        let snap = CellGridParams {
            clip: ClipMode::Snap,
            ..slots.clone()
        };
        assert!(
            plan_cells(&field, &snap)
                .unwrap_err()
                .contains("sketch cells")
        );
        let missing = CellGridParams {
            sketch: None,
            ..slots
        };
        assert!(plan_cells(&field, &missing).is_err());
    }

    #[test]
    fn free_cells_are_trimmed_not_dropped() {
        // Free clipping used to drop every piece of a cell narrower than the web (twice its area
        // over its perimeter), leaving solid patches along the outline and the keep-outs. Cut
        // cells are now only trimmed: every point the lattice opens, clear of the margin, opens.
        let mut keep_out = rect(60.0, 40.0);
        keep_out.holes.push(hole(Vec2::new(30.0, 20.0), 9.0));
        let cases = [
            (rect(10.0, 10.0), 3.0, 0.5, 0.5, 0.0),
            (rect(10.0, 10.0), 3.0, 0.5, 0.5, 17f64.to_radians()),
            (keep_out.clone(), 10.0, 1.5, 2.0, 0.0),
            (keep_out, 10.0, 1.5, 2.0, 17f64.to_radians()),
        ];
        for (field, cell_size, web, margin, angle) in &cases {
            for shape in [
                CellShape::Hexagon,
                CellShape::Square,
                CellShape::Triangle,
                CellShape::Circle,
                CellShape::Polygon,
            ] {
                let free = CellGridParams {
                    cell_size: *cell_size,
                    web: *web,
                    margin: *margin,
                    clip: ClipMode::Free,
                    keep_out_clip: ClipMode::Free,
                    ..params(shape, *angle)
                };
                let plan = plan_cells(field, &free).unwrap();
                let bad = uncovered(field, &free, &plan, 2.0 * MIN_PIECE_WIDTH, 100);
                assert!(
                    bad.is_empty(),
                    "{shape:?} {:.0}° on {cell_size} mm cells: {} solid samples, as at {:?}",
                    angle.to_degrees(),
                    bad.len(),
                    bad[0]
                );
                // Raised, pieces thinner than the web would be fins too thin to print: those
                // still go, and every piece kept is at least a web wide.
                let raised = CellGridParams {
                    raised: true,
                    ..free
                };
                let fins = plan_cells(field, &raised).unwrap();
                assert!(fins.count() <= plan.count());
                for c in fins.cells.iter().filter(|c| c.clipped) {
                    assert!(worth_keeping(c.area, clip::perimeter(&c.region), *web));
                }
            }
        }
    }

    /// The lowest and highest y any point of the region reaches.
    fn y_span(region: &Region2) -> (f64, f64) {
        let down = -snap::support(&region.outer, Vec2::new(0.0, -1.0));
        (down, snap::support(&region.outer, Vec2::new(0.0, 1.0)))
    }

    fn snapped(shape: CellShape, inset: u32) -> CellGridParams {
        CellGridParams {
            clip: ClipMode::Snap,
            snap_inset: inset,
            ..params(shape, 0.0)
        }
    }

    #[test]
    fn snap_moves_edges_along_the_rows_onto_the_grid() {
        let (w, h) = (100.0, 60.0);
        for shape in [
            CellShape::Hexagon,
            CellShape::Square,
            CellShape::Triangle,
            CellShape::Circle,
            CellShape::Polygon,
        ] {
            let whole = params(shape, 0.0).spec().area();
            let lattice = plan_cells(&rect(w, h), &snapped(shape, 0)).unwrap().lattice;
            // Rows along a: the top and bottom edges snap, a row spacing apart per inset.
            let rows = (lattice.a.x * lattice.b.y - lattice.a.y * lattice.b.x).abs() / lattice.a.x;
            let mut rims = Vec::new();
            for inset in 0..3 {
                let plan = plan_cells(&rect(w, h), &snapped(shape, inset)).unwrap();
                assert!(plan.count() > 20, "{shape:?} {inset}");
                let (mut low, mut high) = (f64::MAX, f64::MIN);
                for cell in &plan.cells {
                    let (y0, y1) = y_span(&cell.region);
                    low = low.min(y0);
                    high = high.max(y1);
                    // Away from the side edges (which do not snap, but cut free), every cell
                    // is whole: the rows along the top and bottom come whole.
                    let side = cell.centre.x < 2.0 * S || cell.centre.x > w - 2.0 * S;
                    if !side {
                        assert!(
                            (cell.area - whole).abs() < 1e-6 * whole,
                            "{shape:?} {inset}: a cut cell at {:?}: {} of {whole}",
                            cell.centre,
                            cell.area
                        );
                    }
                }
                // The rim is the margin, or more: less than a row more.
                for rim in [low, h - high] {
                    assert!(rim >= MARGIN - 1e-9, "{shape:?} {inset}: {rim}");
                    assert!(
                        rim < MARGIN + rows * f64::from(inset + 1) + 1e-9,
                        "{shape:?} {inset}: {rim}"
                    );
                }
                rims.push((low, h - high));
            }
            for k in 1..rims.len() {
                assert!(
                    (rims[k].0 - rims[k - 1].0 - rows).abs() < 1e-5,
                    "{shape:?}: {rims:?} rows {rows}"
                );
                assert!(
                    (rims[k].1 - rims[k - 1].1 - rows).abs() < 1e-5,
                    "{shape:?}: {rims:?}"
                );
            }
        }
    }

    #[test]
    fn snapped_squares_keep_whole_rows_on_every_side() {
        // Every edge of a rectangle runs along the rows of squares: snap keeps the cells Whole
        // would, and each inset row takes a row off every side.
        // Not an exact fit: Whole keeps cells strictly clear of the margin, snap lets them touch.
        let field = rect(103.0, 64.0);
        let whole = plan_cells(&field, &params(CellShape::Square, 0.0)).unwrap();
        let snap = plan_cells(&field, &snapped(CellShape::Square, 0)).unwrap();
        assert_eq!(snap.count(), whole.count());
        assert!(snap.cells.iter().all(|c| (c.area - S * S).abs() < 1e-6));
        let across = |plan: &CellPlan| {
            let xs: BTreeSet<i64> = plan.cells.iter().map(|c| c.index.0).collect();
            let ys: BTreeSet<i64> = plan.cells.iter().map(|c| c.index.1).collect();
            (xs.len(), ys.len())
        };
        let (nx, ny) = across(&snap);
        assert_eq!(snap.count(), nx * ny);
        let one = plan_cells(&field, &snapped(CellShape::Square, 1)).unwrap();
        assert_eq!(across(&one), (nx - 2, ny - 2));
        assert_eq!(one.count(), (nx - 2) * (ny - 2));
    }

    #[test]
    fn snap_cuts_free_at_edges_across_the_rows() {
        // Turned 15°, no edge of the rectangle runs along a row: nothing moves, and snap cuts
        // as Free does.
        let field = rect(100.0, 60.0);
        let turned = |clip| CellGridParams {
            clip,
            ..params(CellShape::Hexagon, 15f64.to_radians())
        };
        let free = plan_cells(&field, &turned(ClipMode::Free)).unwrap();
        let snap = plan_cells(&field, &turned(ClipMode::Snap)).unwrap();
        assert_eq!(free, snap);
        // Arcs do not move either: a disc field snaps as Free.
        let disc = Region2 {
            outer: Loop2 {
                segs: vec![Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 30.0,
                    start: 0.0,
                    sweep: TAU,
                }],
            },
            holes: Vec::new(),
        };
        let free = plan_cells(
            &disc,
            &CellGridParams {
                clip: ClipMode::Free,
                ..params(CellShape::Square, 0.0)
            },
        )
        .unwrap();
        let snap = plan_cells(&disc, &snapped(CellShape::Square, 0)).unwrap();
        assert_eq!(free, snap);
    }

    #[test]
    fn keep_outs_snap_out_into_the_field() {
        let mut field = rect(100.0, 60.0);
        let hole =
            [(41.0, 22.0), (41.0, 39.0), (63.0, 39.0), (63.0, 22.0)].map(|(x, y)| Vec2::new(x, y));
        field.holes.push(Loop2::polygon(&hole));
        let keep_out = |clip| CellGridParams {
            keep_out_clip: clip,
            ..params(CellShape::Square, 0.0)
        };
        let free = plan_cells(&field, &keep_out(ClipMode::Free)).unwrap();
        let snap = plan_cells(&field, &keep_out(ClipMode::Snap)).unwrap();
        // Free cuts cells at the keep-out; snapped, every cell is whole and clear of it by the
        // margin at least.
        assert!(
            free.cells
                .iter()
                .any(|c| c.clipped && c.area < S * S - 1e-6)
        );
        for c in &snap.cells {
            assert!((c.area - S * S).abs() < 1e-6, "{:?}", c.centre);
            let corners = corners_of(&c.region);
            let gap = polygon_gap(&corners, &hole);
            let inside = corners
                .iter()
                .all(|q| q.x > 41.0 && q.x < 63.0 && q.y > 22.0 && q.y < 39.0);
            assert!(!inside && gap >= MARGIN - 1e-9, "{:?}: {gap}", c.centre);
        }
        let inset = plan_cells(
            &field,
            &CellGridParams {
                snap_inset: 1,
                ..keep_out(ClipMode::Snap)
            },
        )
        .unwrap();
        assert!(inset.count() < snap.count());
        // Voronoi cells have no rows to snap to.
        let voronoi = CellGridParams {
            clip: ClipMode::Snap,
            ..voronoi(0, 0.7)
        };
        assert!(
            plan_cells(&rect(100.0, 60.0), &voronoi)
                .unwrap_err()
                .contains("Snap")
        );
    }

    #[test]
    fn voronoi_cells_leave_no_solid_patches_at_the_outline() {
        // A 10 mm square, centred, with 3 mm cells: the outline cut three cells down to slivers,
        // and dropping them left solid patches. Their sites now leave the grid instead.
        let square = |w: f64, h: f64| Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(-w / 2.0, -h / 2.0),
                Vec2::new(w / 2.0, -h / 2.0),
                Vec2::new(w / 2.0, h / 2.0),
                Vec2::new(-w / 2.0, h / 2.0),
            ]),
            holes: Vec::new(),
        };
        let case = |cell_size: f64, seed: u32, irregularity: f64| CellGridParams {
            shape: CellShape::Voronoi,
            cell_size,
            web: 0.5,
            margin: 0.5,
            clip: ClipMode::Free,
            keep_out_clip: ClipMode::Free,
            seed,
            irregularity,
            ..params(CellShape::Voronoi, 0.0)
        };
        let reported = plan_cells(&square(10.0, 10.0), &case(3.0, 0, 0.7)).unwrap();
        assert!(!reported.removed.is_empty());
        let mut removals = 0;
        for (w, h, cell_size) in [
            (10.0, 10.0, 3.0),
            (10.0, 10.0, 5.0),
            (6.0, 4.0, 3.0),
            (40.0, 25.0, 4.0),
        ] {
            for (seed, irregularity) in [(0, 0.7), (1, 0.7), (2, 1.0), (3, 0.3), (4, 0.0)] {
                let params = case(cell_size, seed, irregularity);
                let plan = plan_cells(&square(w, h), &params).unwrap();
                removals += plan.removed.len();
                let open = [-w / 2.0 + 0.5, -h / 2.0 + 0.5, w / 2.0 - 0.5, h / 2.0 - 0.5];
                assert_voronoi_covers(&plan, &params, open);
                // Laid out again only near the sites that left, the cells are those of the
                // final grid.
                let v = params.voronoi(plan.lattice).unwrap();
                let removed: BTreeSet<_> = plan.removed.iter().copied().collect();
                for c in plan.cells.iter().filter(|c| !c.clipped) {
                    let (fresh, _) = v.cell_without(c.index.0, c.index.1, &removed).unwrap();
                    let (a, b) = (corners_of(&c.region), corners_of(&fresh));
                    assert_eq!(a.len(), b.len(), "{:?}", c.index);
                    for p in &a {
                        let gap = b
                            .iter()
                            .map(|q| (p.x - q.x).hypot(p.y - q.y))
                            .fold(f64::MAX, f64::min);
                        assert!(gap < 1e-9, "{:?}: {gap}", c.index);
                    }
                }
                // The webs stay a web wide, and every piece is wider than the web.
                let polys: Vec<Vec<Vec2>> =
                    plan.cells.iter().map(|c| corners_of(&c.region)).collect();
                for i in 0..polys.len() {
                    for j in i + 1..polys.len() {
                        assert!(polygon_gap(&polys[i], &polys[j]) >= 0.5 - 1e-9);
                    }
                }
                for c in &plan.cells {
                    for q in &corners_of(&c.region) {
                        assert!(
                            q.x.abs() <= w / 2.0 - 0.5 + 1e-9 && q.y.abs() <= h / 2.0 - 0.5 + 1e-9
                        );
                    }
                    let area = clip::area(&c.region).unwrap();
                    assert!(worth_keeping(area, clip::perimeter(&c.region), 0.5));
                }
                let sum: f64 = plan
                    .cells
                    .iter()
                    .map(|c| clip::area(&c.region).unwrap())
                    .sum();
                assert!((sum - plan.open_area).abs() < 1e-6);
            }
        }
        assert!(removals > 5, "{removals}");
    }

    #[test]
    fn voronoi_webs_are_never_thinner_than_the_web() {
        let field = rect(60.0, 40.0);
        for (seed, irregularity) in [(0, 0.7), (1, 1.0), (2, 0.4)] {
            let plan = plan_cells(&field, &voronoi(seed, irregularity)).unwrap();
            let polys: Vec<Vec<Vec2>> = plan.cells.iter().map(|c| corners_of(&c.region)).collect();
            let mut least = f64::MAX;
            for i in 0..polys.len() {
                for j in i + 1..polys.len() {
                    least = least.min(polygon_gap(&polys[i], &polys[j]));
                }
            }
            assert!(least >= WEB - 1e-9, "{seed}: {least}");
            assert!(
                least < WEB + 1e-6,
                "neighbours touch the web exactly: {least}"
            );
            // Every cell fits, and is wider than the web.
            for c in &plan.cells {
                for q in corners_of(&c.region) {
                    assert!(in_rect(q, 60.0, 40.0, MARGIN - 1e-9));
                }
                let area = clip::area(&c.region).unwrap();
                assert!(worth_keeping(area, clip::perimeter(&c.region), WEB));
            }
            let sum: f64 = plan
                .cells
                .iter()
                .map(|c| clip::area(&c.region).unwrap())
                .sum();
            assert!((sum - plan.open_area).abs() < 1e-6);
        }
    }

    #[test]
    fn voronoi_cells_clip_free_and_round_their_corners() {
        let mut field = rect(100.0, 60.0);
        field.holes.push(hole(Vec2::new(40.0, 30.0), 10.0));
        for corner_radius in [0.0, 1.0] {
            let p = CellGridParams {
                clip: ClipMode::Free,
                keep_out_clip: ClipMode::Free,
                corner_radius,
                ..voronoi(3, 0.7)
            };
            let plan = plan_cells(&field, &p).unwrap();
            let whole = plan_cells(
                &field,
                &CellGridParams {
                    corner_radius,
                    ..voronoi(3, 0.7)
                },
            )
            .unwrap();
            assert!(plan.count() > whole.count());
            assert!(plan.cells.iter().any(|c| c.clipped));
            let mut sum = 0.0;
            for c in &plan.cells {
                let area = clip::area(&c.region).unwrap();
                sum += area;
                assert!(worth_keeping(area, clip::perimeter(&c.region), WEB));
            }
            assert!((sum - plan.open_area).abs() < 1e-6);
            for q in outline_points(&plan) {
                assert!(in_rect(q, 100.0, 60.0, MARGIN - 1e-6));
                assert!((q.x - 40.0).hypot(q.y - 30.0) >= 10.0 + MARGIN - 1e-6);
            }
            // Cells and webs fill the inset field: the open part is near the regular grid's
            // share of it, (s − w)² / s² for hexagons.
            let inset_area = 96.0 * 56.0 - std::f64::consts::PI * 12.0 * 12.0;
            let share = plan.open_area / inset_area;
            let regular = (S - WEB) * (S - WEB) / (S * S);
            assert!(
                share > regular * 0.8 && share < regular * 1.05,
                "{corner_radius}: {share} vs {regular}"
            );
        }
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
