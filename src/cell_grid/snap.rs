//! Snap clipping: the field's straight edges move onto the grid, so the cells along them come
//! whole and the rim between the cells and the edge is solid.
//!
//! A straight edge parallel to a row of the lattice (along `a` or `b`, or `b − a` on a
//! triangular lattice) moves inward, keeping its direction, until it lies `margin` beyond the
//! outer tips of a row of cells: the outermost row whose cells all fit `margin` short of the
//! edge as drawn. `inset` moves it that many rows further in, for a thicker rim. Cells are then
//! cut free at the moved edges: the row along an edge comes whole, and cells of the rows beyond
//! it, which reach into the strip the edge moved across, are dropped whole.
//!
//! Other edges (arcs, and straight edges across the rows) stay where they are, and cells are cut
//! free at them, as SolidCraft does. At a convex corner a moved edge is lengthened until it meets
//! its neighbour; at a reflex corner it stops square at the old corner, leaving a small notch.
//!
//! The move is a subtraction: a strip between the edge and its moved line, lengthened at a
//! convex corner to reach the neighbouring edge, comes off the field. Keep-outs snap the same
//! way, their edges moving out into the field.

use std::f64::consts::FRAC_PI_2;

use solidcore_ops::boolean::BooleanOp;
use solidcore_ops::prism::{planar_regions_boolean, segment_point};
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::clip::CLIP_TOLERANCE;
use super::lattice::Lattice;

/// Edges within this angle of a row direction are parallel to it, radians.
const PARALLEL: f64 = 1e-7;

/// How far the moved edge stays beyond the cells' tips (besides the margin), mm: clear of the
/// placement tolerance, so the row along it tests as inside rather than touching.
const CLEAR: f64 = 1e-5;

/// The farthest any point of `lp` reaches along the unit vector `n`.
pub fn support(lp: &Loop2, n: Vec2) -> f64 {
    let dot = |p: Vec2| p.x * n.x + p.y * n.y;
    let mut most = f64::MIN;
    for seg in &lp.segs {
        most = most.max(dot(segment_point(seg, 0.0)));
        if let Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } = *seg
        {
            // The arc's farthest point along n, when the arc passes the direction of n.
            let toward = n.y.atan2(n.x);
            let along = (toward - start).rem_euclid(std::f64::consts::TAU);
            let inside = if sweep >= 0.0 {
                along <= sweep
            } else {
                along == 0.0 || std::f64::consts::TAU - along <= -sweep
            };
            if inside {
                most = most.max(dot(center) + radius);
            }
        }
    }
    most
}

fn signed_area(lp: &Loop2) -> f64 {
    let pts: Vec<Vec2> = lp
        .segs
        .iter()
        .flat_map(|seg| {
            let steps = if matches!(seg, Seg2::Line { .. }) {
                1
            } else {
                16
            };
            (0..steps).map(move |k| segment_point(seg, k as f64 / steps as f64))
        })
        .collect();
    (0..pts.len())
        .map(|k| {
            let (p, q) = (pts[k], pts[(k + 1) % pts.len()]);
            p.x * q.y - q.x * p.y
        })
        .sum::<f64>()
        / 2.0
}

fn unit(v: Vec2) -> Vec2 {
    let l = v.x.hypot(v.y);
    Vec2::new(v.x / l, v.y / l)
}

fn cross(a: Vec2, b: Vec2) -> f64 {
    a.x * b.y - a.y * b.x
}

fn dot(a: Vec2, b: Vec2) -> f64 {
    a.x * b.x + a.y * b.y
}

/// The unit tangent of `seg` at its start (`end` false) or its end.
fn tangent(seg: &Seg2, end: bool) -> Vec2 {
    let t = if end { 1.0 } else { 0.0 };
    let h = 1e-6;
    let (p, q) = if end {
        (segment_point(seg, t - h), segment_point(seg, t))
    } else {
        (segment_point(seg, t), segment_point(seg, t + h))
    };
    unit(Vec2::new(q.x - p.x, q.y - p.y))
}

fn chord(seg: &Seg2) -> f64 {
    let (p, q) = (segment_point(seg, 0.0), segment_point(seg, 1.0));
    (q.x - p.x).hypot(q.y - p.y)
}

/// The grid an edge snaps to: the lattice, and the cells of one node's motif with the node at
/// the origin.
pub struct Grid<'a> {
    pub lattice: &'a Lattice,
    pub motif: &'a [Region2],
    pub triangular: bool,
}

impl Grid<'_> {
    /// The lattice's row directions, unit length, and the spacing of the rows along each.
    fn rows(&self) -> Vec<(Vec2, f64)> {
        let (a, b) = (self.lattice.a, self.lattice.b);
        let mut dirs = vec![a, b];
        if self.triangular {
            dirs.push(Vec2::new(b.x - a.x, b.y - a.y));
        }
        let area = cross(a, b).abs();
        dirs.into_iter()
            .map(|d| (unit(d), area / d.x.hypot(d.y)))
            .collect()
    }

    /// How far inward (along −`out`) an edge through `point` with outward normal `out` moves:
    /// to `margin` beyond the tips of the outermost row of cells clear of it, then `inset` rows
    /// more. Zero when it is there already.
    fn shift(&self, point: Vec2, out: Vec2, spacing: f64, margin: f64, inset: u32) -> f64 {
        let tip = self
            .motif
            .iter()
            .map(|cell| support(&cell.outer, out))
            .fold(f64::MIN, f64::max);
        let first = dot(self.lattice.origin, out);
        let edge = dot(point, out);
        let row =
            ((edge - margin - CLEAR - tip - first) / spacing + 1e-9).floor() - f64::from(inset);
        let line = first + row * spacing + tip + margin + CLEAR;
        (edge - line).max(0.0)
    }
}

/// A field snapped to the grid, and the strips its edges moved across.
pub struct Snapped {
    /// What is left of the field: snapping may split it, or leave nothing.
    pub field: Vec<Region2>,
    /// The strips taken off the field: cells that reach into one lie beyond a moved edge.
    pub strips: Vec<Region2>,
}

/// The field with its chosen loops' straight edges along the rows moved onto the grid: the
/// outer loop's when `outer`, the keep-outs' when `holes`.
pub fn snap_field(
    field: &Region2,
    grid: &Grid,
    margin: f64,
    inset: u32,
    outer: bool,
    holes: bool,
) -> Result<Snapped, String> {
    let rows = grid.rows();
    let mut strips = Vec::new();
    let loops = std::iter::once((&field.outer, true, outer))
        .chain(field.holes.iter().map(|h| (h, false, holes)))
        .filter(|(_, _, chosen)| *chosen);
    for (lp, is_outer, _) in loops {
        let area = signed_area(lp);
        // The field lies left of the outer loop drawn counter-clockwise, right of a keep-out.
        let field_left = (area > 0.0) == is_outer;
        let n = lp.segs.len();
        for (k, seg) in lp.segs.iter().enumerate() {
            let Seg2::Line { a, b } = *seg else { continue };
            let length = (b.x - a.x).hypot(b.y - a.y);
            if length <= 0.0 {
                continue;
            }
            let u = Vec2::new((b.x - a.x) / length, (b.y - a.y) / length);
            let Some(&(_, spacing)) = rows.iter().find(|(d, _)| cross(u, *d).abs() < PARALLEL)
            else {
                continue;
            };
            // Away from the field.
            let out = if field_left {
                Vec2::new(u.y, -u.x)
            } else {
                Vec2::new(-u.y, u.x)
            };
            let depth = grid.shift(a, out, spacing, margin, inset);
            if depth <= 1e-9 {
                continue;
            }
            // Lengthen the strip at a convex corner whose angle is obtuse, so the moved edge
            // reaches the neighbour edge: by depth / tan(turn).
            let side = if field_left { 1.0 } else { -1.0 };
            let reach = |turn_from: Vec2, turn_to: Vec2, neighbour: &Seg2| {
                let turn = cross(turn_from, turn_to).atan2(dot(turn_from, turn_to));
                if side * turn <= 0.0 || turn.abs() >= FRAC_PI_2 {
                    return 0.0;
                }
                (depth / turn.abs().tan())
                    .min(chord(neighbour))
                    .min(100.0 * depth)
            };
            let next = &lp.segs[(k + 1) % n];
            let prev = &lp.segs[(k + n - 1) % n];
            let after = reach(u, tangent(next, false), next);
            let before = reach(tangent(prev, true), u, prev);
            let p = Vec2::new(a.x - before * u.x, a.y - before * u.y);
            let q = Vec2::new(b.x + after * u.x, b.y + after * u.y);
            let inward = Vec2::new(-out.x * depth, -out.y * depth);
            let mut corners = vec![
                p,
                q,
                Vec2::new(q.x + inward.x, q.y + inward.y),
                Vec2::new(p.x + inward.x, p.y + inward.y),
            ];
            let strip = Loop2::polygon(&corners);
            if signed_area(&strip) < 0.0 {
                corners.reverse();
            }
            strips.push(Region2 {
                outer: Loop2::polygon(&corners),
                holes: Vec::new(),
            });
        }
    }
    if strips.is_empty() {
        return Ok(Snapped {
            field: vec![field.clone()],
            strips,
        });
    }
    let field = planar_regions_boolean(
        std::slice::from_ref(field),
        &strips,
        BooleanOp::Subtract,
        CLIP_TOLERANCE,
    )
    .map_err(|e| format!("Snap the cell grid field to the grid: {e}"))?;
    Ok(Snapped { field, strips })
}
