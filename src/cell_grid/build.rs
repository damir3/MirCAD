//! The cells as one cutting tool: prisms extruded in batches the kernel unites cheaply.
//!
//! The kernel unites solids side by side, with no boolean, only where their axis-aligned boxes
//! are apart. Neighbouring cells of most grids have overlapping boxes (hexagons always, turned
//! squares too) though the cells themselves are apart, and then every pair takes a full
//! boolean: hundreds of cells take seconds to minutes. So the cells are split into batches
//! whose boxes are pairwise apart (a greedy colouring of the box-overlap graph, which works for
//! any cell outline), each batch is extruded in one call, and the batches' prisms, which do
//! overlap in their boxes, meet only in the few booleans that join or cut the batches.

use std::f64::consts::{FRAC_PI_2, TAU};

use solidcore_ops::Body;
use solidcore_ops::boolean::{BooleanOp, boolean};
use solidcore_ops::prism::extrude_planar_regions;
use solidcore_record::{Plane, Region2, Seg2, Vec2};

/// The most segments one extrusion takes: the kernel refuses a profile of more in all
/// (`MAX_SEGMENTS`).
pub const MAX_SEGMENTS: usize = 8192;

/// How far apart two cells' boxes must be to share a batch, mm: well past the kernel's
/// tolerances, which grow each box before it compares them.
pub const BATCH_GAP: f64 = 1e-3;

/// An axis-aligned box in the plane.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Box2 {
    pub min: Vec2,
    pub max: Vec2,
}

impl Box2 {
    fn empty() -> Box2 {
        Box2 {
            min: Vec2::new(f64::INFINITY, f64::INFINITY),
            max: Vec2::new(f64::NEG_INFINITY, f64::NEG_INFINITY),
        }
    }

    fn add(&mut self, p: Vec2) {
        self.min = Vec2::new(self.min.x.min(p.x), self.min.y.min(p.y));
        self.max = Vec2::new(self.max.x.max(p.x), self.max.y.max(p.y));
    }

    /// Whether the boxes come within `gap` of each other.
    pub fn near(&self, other: &Box2, gap: f64) -> bool {
        self.min.x <= other.max.x + gap
            && other.min.x <= self.max.x + gap
            && self.min.y <= other.max.y + gap
            && other.min.y <= self.max.y + gap
    }
}

/// The exact box of a region of lines and arcs; `None` for other segments.
pub fn region_box(region: &Region2) -> Option<Box2> {
    let mut b = Box2::empty();
    for seg in &region.outer.segs {
        match *seg {
            Seg2::Line { a, b: end } => {
                b.add(a);
                b.add(end);
            }
            Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            } => {
                let at =
                    |t: f64| Vec2::new(center.x + radius * t.cos(), center.y + radius * t.sin());
                b.add(at(start));
                b.add(at(start + sweep));
                // the arc's extremes: the quarter angles it passes
                let (lo, hi) = if sweep >= 0.0 {
                    (start, start + sweep)
                } else {
                    (start + sweep, start)
                };
                let mut q = (lo / FRAC_PI_2).ceil() * FRAC_PI_2;
                while q < hi && q - lo < TAU + FRAC_PI_2 {
                    b.add(at(q));
                    q += FRAC_PI_2;
                }
            }
            _ => return None,
        }
    }
    (b.min.x <= b.max.x).then_some(b)
}

fn segments(region: &Region2) -> usize {
    region.loops().map(|l| l.segs.len()).sum()
}

/// Cells split into batches whose boxes are pairwise more than `gap` apart, each batch at most
/// `max_segments` segments: a greedy colouring of the box-overlap graph in the cells' order,
/// each cell taking the first batch none of its overlapping neighbours is in and that has room.
/// Neighbours are found through a uniform grid of buckets the size of the largest box.
pub fn disjoint_batches(
    cells: &[Region2],
    gap: f64,
    max_segments: usize,
) -> Result<Vec<Vec<usize>>, String> {
    let boxes = cells
        .iter()
        .map(region_box)
        .collect::<Option<Vec<_>>>()
        .ok_or("A cell outline has a segment other than a line or an arc")?;
    let Some(first) = boxes.first() else {
        return Ok(Vec::new());
    };
    let size = boxes
        .iter()
        .map(|b| (b.max.x - b.min.x).max(b.max.y - b.min.y))
        .fold(0.0, f64::max)
        + gap;
    let origin = first.min;
    let bucket = |p: Vec2| {
        (
            ((p.x - origin.x) / size).floor() as i64,
            ((p.y - origin.y) / size).floor() as i64,
        )
    };
    let mut buckets: std::collections::HashMap<(i64, i64), Vec<usize>> = Default::default();
    let mut colour = vec![usize::MAX; cells.len()];
    let mut batches: Vec<Vec<usize>> = Vec::new();
    let mut used: Vec<usize> = Vec::new();
    for (i, b) in boxes.iter().enumerate() {
        let (bx, by) = bucket(b.min);
        let mut taken = Vec::new();
        for dx in -1..=1 {
            for dy in -1..=1 {
                for &j in buckets.get(&(bx + dx, by + dy)).into_iter().flatten() {
                    if boxes[j].near(b, gap) {
                        taken.push(colour[j]);
                    }
                }
            }
        }
        let need = segments(&cells[i]);
        if need > max_segments {
            return Err(format!("A cell has more than {max_segments} segments"));
        }
        let c = (0..batches.len())
            .find(|&c| !taken.contains(&c) && used[c] + need <= max_segments)
            .unwrap_or_else(|| {
                batches.push(Vec::new());
                used.push(0);
                batches.len() - 1
            });
        batches[c].push(i);
        used[c] += need;
        colour[i] = c;
        buckets.entry((bx, by)).or_default().push(i);
    }
    Ok(batches)
}

/// How the batches' prisms meet the body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Joining {
    /// Each batch's prism subtracted from the body in turn.
    SubtractEach,
    /// The batches' prisms united first, then subtracted once.
    UniteThenSubtract,
}

/// The prisms of `cells` on `plane`, from `start` to `end` above it, one body per batch of
/// [`disjoint_batches`].
pub fn batch_prisms(
    plane: &Plane,
    cells: &[Region2],
    start: f64,
    end: f64,
) -> Result<Vec<Body>, String> {
    let batches = disjoint_batches(cells, BATCH_GAP, MAX_SEGMENTS)?;
    batches
        .iter()
        .map(|batch| {
            let regions: Vec<Region2> = batch.iter().map(|&i| cells[i].clone()).collect();
            extrude_planar_regions(plane, &regions, start, end)
                .map_err(|e| format!("Extrude cells: {e}"))
        })
        .collect()
}

/// `body` with the prisms of `cells` (on `plane`, from `start` to `end`) cut out of it.
pub fn cut_cells(
    body: Body,
    plane: &Plane,
    cells: &[Region2],
    start: f64,
    end: f64,
    joining: Joining,
) -> Result<Body, String> {
    if cells.is_empty() {
        return Ok(body);
    }
    let prisms = batch_prisms(plane, cells, start, end)?;
    let tools = match joining {
        Joining::SubtractEach => prisms,
        Joining::UniteThenSubtract => vec![
            solidcore_ops::boolean::union_all(prisms).map_err(|e| format!("Join cells: {e}"))?,
        ],
    };
    let mut body = body;
    for tool in tools {
        body = boolean(body, tool, BooleanOp::Subtract)
            .map_err(|e| format!("Cut cells: {e}"))?
            .ok_or("Cutting the cells leaves nothing")?;
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use solidcore_record::Loop2;

    use super::super::lattice::CellShape;
    use super::super::plan::{CellGridParams, ClipMode, plan_cells};
    use super::super::shapes::cell_area;
    use super::*;
    use crate::model::enable_kernel_fixes;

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

    fn cells(shape: CellShape, angle: f64, w: f64, h: f64) -> Vec<Region2> {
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
        plan_cells(&rect(w, h), &params)
            .unwrap()
            .cells
            .into_iter()
            .map(|c| c.region)
            .collect()
    }

    fn assert_batches_apart(cells: &[Region2], batches: &[Vec<usize>]) {
        let mut seen = vec![false; cells.len()];
        for batch in batches {
            for (n, &i) in batch.iter().enumerate() {
                assert!(!seen[i]);
                seen[i] = true;
                for &j in &batch[n + 1..] {
                    let (a, b) = (
                        region_box(&cells[i]).unwrap(),
                        region_box(&cells[j]).unwrap(),
                    );
                    assert!(!a.near(&b, BATCH_GAP), "cells {i} and {j} share a batch");
                }
            }
        }
        assert!(seen.iter().all(|s| *s));
    }

    #[test]
    fn boxes_of_arcs_reach_their_extremes() {
        let circle = Region2 {
            outer: Loop2::circle(Vec2::new(1.0, 2.0), 3.0),
            holes: Vec::new(),
        };
        let b = region_box(&circle).unwrap();
        assert!(
            (b.min.x + 2.0).abs() < 1e-12 && (b.max.y - 5.0).abs() < 1e-12,
            "{b:?}"
        );
        let quarter = Region2 {
            outer: Loop2 {
                segs: vec![Seg2::Arc {
                    center: Vec2::new(0.0, 0.0),
                    radius: 1.0,
                    start: 0.3,
                    sweep: -1.0,
                }],
            },
            holes: Vec::new(),
        };
        let b = region_box(&quarter).unwrap();
        assert!((b.max.x - 1.0).abs() < 1e-12, "{b:?}");
    }

    #[test]
    fn hexagons_need_two_batches_and_circles_one() {
        for (shape, angle, expected) in [
            (CellShape::Hexagon, 0.0, 2),
            (CellShape::Circle, 0.0, 1),
            (CellShape::Square, 0.0, 1),
        ] {
            let cells = cells(shape, angle, 100.0, 60.0);
            let batches = disjoint_batches(&cells, BATCH_GAP, MAX_SEGMENTS).unwrap();
            assert_batches_apart(&cells, &batches);
            assert_eq!(batches.len(), expected, "{shape:?}");
        }
        for shape in [CellShape::Hexagon, CellShape::Square] {
            let cells = cells(shape, 30f64.to_radians(), 100.0, 60.0);
            let batches = disjoint_batches(&cells, BATCH_GAP, MAX_SEGMENTS).unwrap();
            assert_batches_apart(&cells, &batches);
            assert!(batches.len() <= 4, "{shape:?} turned: {}", batches.len());
        }
    }

    #[test]
    fn splits_batches_past_the_segment_budget() {
        let cells = cells(CellShape::Circle, 0.0, 100.0, 60.0);
        let batches = disjoint_batches(&cells, BATCH_GAP, 40).unwrap();
        assert_batches_apart(&cells, &batches);
        assert!(batches.iter().all(|b| b.len() * 2 <= 40));
        assert!(batches.len() >= cells.len() * 2 / 40);
    }

    #[test]
    fn cuts_cells_through_a_plate() {
        enable_kernel_fixes();
        let (w, h, t) = (40.0, 30.0, 3.0);
        for (shape, angle) in [
            (CellShape::Hexagon, 0.0),
            (CellShape::Square, 0.5),
            (CellShape::Circle, 0.0),
        ] {
            let cells = cells(shape, angle, w, h);
            assert!(cells.len() > 4);
            for joining in [Joining::SubtractEach, Joining::UniteThenSubtract] {
                let plate = extrude_planar_regions(&Plane::XY, &[rect(w, h)], 0.0, t).unwrap();
                let body = cut_cells(plate, &Plane::XY, &cells, -1.0, t + 1.0, joining).unwrap();
                let expected = (w * h - cells.len() as f64 * cell_area(shape, 6.0)) * t;
                let volume = body.volume(1e-6).unwrap();
                assert!(
                    (volume - expected).abs() < 1e-3,
                    "{shape:?} {joining:?}: {volume} vs {expected}"
                );
            }
        }
    }
}
