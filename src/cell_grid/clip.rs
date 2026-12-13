//! Free clipping: cells cut to the part of the field they may open, exact on lines and arcs.
//!
//! The kernel has no 2D offset, so the field is inset by the margin the other way round: every
//! boundary segment is swept into a band `margin` wide either side of it (a rectangle for a
//! line, a ring sector for an arc, a disc at every corner), and the bands are subtracted from
//! the field. What is left is exactly the points at least `margin` from every chosen loop and
//! inside the field: corners come out round where the field turns away, sharp where it turns
//! in, necks narrower than twice the margin split the field, and loops that shrink away vanish,
//! all by the kernel's own boolean.

use std::f64::consts::PI;

use solidcore_ops::boolean::BooleanOp;
use solidcore_ops::prism::{planar_regions_boolean, region_area};
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

/// How far apart a loop's ends may be and still close it, for the planar booleans, mm.
pub const CLIP_TOLERANCE: f64 = 1e-6;

pub const NOT_LINES_AND_ARCS: &str =
    "Free clipping needs a profile of lines and arcs: choose Whole for this profile.";

fn disc(centre: Vec2, radius: f64) -> Region2 {
    Region2 {
        outer: Loop2 {
            segs: [0.0, PI]
                .into_iter()
                .map(|start| Seg2::Arc {
                    center: centre,
                    radius,
                    start,
                    sweep: PI,
                })
                .collect(),
        },
        holes: Vec::new(),
    }
}

fn at(centre: Vec2, radius: f64, angle: f64) -> Vec2 {
    Vec2::new(
        centre.x + radius * angle.cos(),
        centre.y + radius * angle.sin(),
    )
}

/// The points within `margin` of one segment, less its end discs.
fn band(seg: &Seg2, margin: f64) -> Result<Vec<Region2>, String> {
    Ok(match *seg {
        Seg2::Line { a, b } => {
            let (dx, dy) = (b.x - a.x, b.y - a.y);
            let length = dx.hypot(dy);
            if length <= CLIP_TOLERANCE {
                return Ok(Vec::new());
            }
            let n = Vec2::new(-dy / length * margin, dx / length * margin);
            vec![Region2 {
                outer: Loop2::polygon(&[
                    Vec2::new(a.x - n.x, a.y - n.y),
                    Vec2::new(b.x - n.x, b.y - n.y),
                    Vec2::new(b.x + n.x, b.y + n.y),
                    Vec2::new(a.x + n.x, a.y + n.y),
                ]),
                holes: Vec::new(),
            }]
        }
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => {
            // Counter-clockwise, in pieces of at most a half turn.
            let (start, sweep) = if sweep < 0.0 {
                (start + sweep, -sweep)
            } else {
                (start, sweep)
            };
            let pieces = (sweep / PI).ceil().max(1.0) as usize;
            let step = sweep / pieces as f64;
            let (outer, inner) = (radius + margin, radius - margin);
            (0..pieces)
                .map(|k| {
                    let s = start + k as f64 * step;
                    let mut segs = vec![Seg2::Arc {
                        center,
                        radius: outer,
                        start: s,
                        sweep: step,
                    }];
                    if inner > CLIP_TOLERANCE {
                        segs.push(Seg2::Line {
                            a: at(center, outer, s + step),
                            b: at(center, inner, s + step),
                        });
                        segs.push(Seg2::Arc {
                            center,
                            radius: inner,
                            start: s + step,
                            sweep: -step,
                        });
                        segs.push(Seg2::Line {
                            a: at(center, inner, s),
                            b: at(center, outer, s),
                        });
                    } else {
                        segs.push(Seg2::Line {
                            a: at(center, outer, s + step),
                            b: center,
                        });
                        segs.push(Seg2::Line {
                            a: center,
                            b: at(center, outer, s),
                        });
                    }
                    Region2 {
                        outer: Loop2 { segs },
                        holes: Vec::new(),
                    }
                })
                .collect()
        }
        _ => return Err(NOT_LINES_AND_ARCS.into()),
    })
}

fn start_point(seg: &Seg2) -> Result<Vec2, String> {
    match *seg {
        Seg2::Line { a, .. } => Ok(a),
        Seg2::Arc {
            center,
            radius,
            start,
            ..
        } => Ok(at(center, radius, start)),
        _ => Err(NOT_LINES_AND_ARCS.into()),
    }
}

/// Everything within `margin` of `lp`: one band per segment and a disc per corner.
pub fn loop_bands(lp: &Loop2, margin: f64) -> Result<Vec<Region2>, String> {
    let mut bands = Vec::new();
    for seg in &lp.segs {
        bands.extend(band(seg, margin)?);
        bands.push(disc(start_point(seg)?, margin));
    }
    Ok(bands)
}

/// The part of `field` at least `margin` from its outer loop (when `outer`) and from its
/// keep-outs (when `keep_outs`): none, one or several regions.
pub fn inset(
    field: &Region2,
    margin: f64,
    outer: bool,
    keep_outs: bool,
) -> Result<Vec<Region2>, String> {
    if margin <= 0.0 || !(outer || keep_outs) {
        return Ok(vec![field.clone()]);
    }
    let mut bands = Vec::new();
    if outer {
        bands.extend(loop_bands(&field.outer, margin)?);
    }
    if keep_outs {
        for hole in &field.holes {
            bands.extend(loop_bands(hole, margin)?);
        }
    }
    // One pass per band would cost a boolean each; the kernel takes them all at once, though
    // they overlap: it unites the second operand first.
    planar_regions_boolean(
        std::slice::from_ref(field),
        &bands,
        BooleanOp::Subtract,
        CLIP_TOLERANCE,
    )
    .map_err(|e| format!("Inset the cell grid field by the margin: {e}"))
}

/// The pieces of `cell` inside `allowed`.
pub fn clip(cell: &Region2, allowed: &[Region2]) -> Result<Vec<Region2>, String> {
    planar_regions_boolean(
        std::slice::from_ref(cell),
        allowed,
        BooleanOp::Intersect,
        CLIP_TOLERANCE,
    )
    .map_err(|e| format!("Clip a cell to the field: {e}"))
}

/// The part of a convex loop of lines and arcs (a cell) left of the directed line through `a`
/// and `b`: the cell clipped by one straight edge, exactly and without a kernel boolean (which
/// costs a fixed half millisecond or so even for a hexagon). `None` when nothing is left.
pub fn left_of(cell: &Loop2, a: Vec2, b: Vec2) -> Option<Loop2> {
    let len = (b.x - a.x).hypot(b.y - a.y);
    let u = Vec2::new((b.x - a.x) / len, (b.y - a.y) / len);
    let side = |p: Vec2| u.x * (p.y - a.y) - u.y * (p.x - a.x);
    // Split every segment where it crosses the line, and mark the pieces on the left.
    let pieces: Vec<(Seg2, bool)> = cell
        .segs
        .iter()
        .flat_map(|seg| split_at_line(seg, a, u))
        .map(|piece| (piece, side(segment_mid(&piece)) > 0.0))
        .collect();
    let Some(first_out) = pieces.iter().position(|(_, left)| !left) else {
        return Some(cell.clone());
    };
    if pieces.iter().all(|(_, left)| !left) {
        return None;
    }
    // Walk round from the first piece cut away; a convex cell leaves one run of pieces, closed
    // by a chord along the line.
    let n = pieces.len();
    let mut segs: Vec<Seg2> = Vec::with_capacity(n + 1);
    for k in 1..=n {
        let (piece, left) = pieces[(first_out + k) % n];
        if left {
            segs.push(piece);
        } else if let (Some(last), Some(first)) = (segs.last(), segs.first()) {
            let (from, to) = (segment_end(last), segment_start(first));
            if (from.x - to.x).hypot(from.y - to.y) > 1e-12 {
                segs.push(Seg2::Line { a: from, b: to });
            }
            break;
        }
    }
    Some(Loop2 { segs })
}

fn segment_start(seg: &Seg2) -> Vec2 {
    match *seg {
        Seg2::Line { a, .. } => a,
        Seg2::Arc {
            center,
            radius,
            start,
            ..
        } => at(center, radius, start),
        _ => unreachable!("cells are lines and arcs"),
    }
}

fn segment_end(seg: &Seg2) -> Vec2 {
    match *seg {
        Seg2::Line { b, .. } => b,
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => at(center, radius, start + sweep),
        _ => unreachable!("cells are lines and arcs"),
    }
}

fn segment_mid(seg: &Seg2) -> Vec2 {
    match *seg {
        Seg2::Line { a, b } => Vec2::new((a.x + b.x) / 2.0, (a.y + b.y) / 2.0),
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => at(center, radius, start + sweep / 2.0),
        _ => unreachable!("cells are lines and arcs"),
    }
}

/// A segment cut where it crosses the line through `a` along the unit `u`.
fn split_at_line(seg: &Seg2, a: Vec2, u: Vec2) -> Vec<Seg2> {
    const EPS: f64 = 1e-12;
    match *seg {
        Seg2::Line { a: p, b: q } => {
            let dp = u.x * (p.y - a.y) - u.y * (p.x - a.x);
            let dq = u.x * (q.y - a.y) - u.y * (q.x - a.x);
            if dp * dq < 0.0 {
                let t = dp / (dp - dq);
                let m = Vec2::new(p.x + t * (q.x - p.x), p.y + t * (q.y - p.y));
                vec![Seg2::Line { a: p, b: m }, Seg2::Line { a: m, b: q }]
            } else {
                vec![*seg]
            }
        }
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => {
            // Points of the circle: side = k + r·sin(θ − α).
            let k = u.x * (center.y - a.y) - u.y * (center.x - a.x);
            let alpha = u.y.atan2(u.x);
            let s = -k / radius;
            if s.abs() >= 1.0 {
                return vec![*seg];
            }
            let mut ts: Vec<f64> = [alpha + s.asin(), alpha + PI - s.asin()]
                .iter()
                .filter_map(|&theta| {
                    let turn = (theta - start).rem_euclid(2.0 * PI);
                    let t = if sweep >= 0.0 {
                        turn / sweep
                    } else {
                        (turn - 2.0 * PI) / sweep
                    };
                    (t > EPS && t < 1.0 - EPS).then_some(t)
                })
                .collect();
            ts.sort_by(f64::total_cmp);
            let mut pieces = Vec::new();
            let mut from = 0.0;
            for t in ts.into_iter().chain([1.0]) {
                pieces.push(Seg2::Arc {
                    center,
                    radius,
                    start: start + from * sweep,
                    sweep: (t - from) * sweep,
                });
                from = t;
            }
            pieces
        }
        _ => unreachable!("cells are lines and arcs"),
    }
}

/// The length round every loop of a region of lines and arcs.
pub fn perimeter(region: &Region2) -> f64 {
    region
        .loops()
        .flat_map(|lp| lp.segs.iter())
        .map(|seg| match *seg {
            Seg2::Line { a, b } => (b.x - a.x).hypot(b.y - a.y),
            Seg2::Arc { radius, sweep, .. } => radius * sweep.abs(),
            _ => 0.0,
        })
        .sum()
}

/// The area of a region (its holes taken out), mm².
pub fn area(region: &Region2) -> Result<f64, String> {
    let outer = Region2 {
        outer: region.outer.clone(),
        holes: Vec::new(),
    };
    let mut total = region_area(&outer)
        .map_err(|e| format!("Measure a cell: {e}"))?
        .value
        .abs();
    for hole in &region.holes {
        let hole = Region2 {
            outer: hole.clone(),
            holes: Vec::new(),
        };
        total -= region_area(&hole)
            .map_err(|e| format!("Measure a cell: {e}"))?
            .value
            .abs();
    }
    Ok(total)
}

/// Whether a clipped piece is worth opening: its mean width, twice its area over its
/// perimeter (a strip's width; a disc's radius), is at least the web. Narrower slivers would
/// leave material thinner than the web on either side of them, or barely open at all.
pub fn worth_keeping(area: f64, perimeter: f64, web: f64) -> bool {
    perimeter > 0.0 && 2.0 * area / perimeter >= web
}

#[cfg(test)]
mod tests {
    use std::f64::consts::TAU;

    use super::*;

    fn clip_by_kernel(cell: &Loop2, a: Vec2, b: Vec2) -> f64 {
        // The left of a→b, as a big square.
        let (u, n) = (
            Vec2::new(b.x - a.x, b.y - a.y),
            Vec2::new(a.y - b.y, b.x - a.x),
        );
        let big = 1000.0;
        let pts = [
            Vec2::new(a.x - big * u.x, a.y - big * u.y),
            Vec2::new(a.x + big * u.x, a.y + big * u.y),
            Vec2::new(a.x + big * u.x + big * n.x, a.y + big * u.y + big * n.y),
            Vec2::new(a.x - big * u.x + big * n.x, a.y - big * u.y + big * n.y),
        ];
        let half = Region2 {
            outer: Loop2::polygon(&pts),
            holes: vec![],
        };
        let cell = Region2 {
            outer: cell.clone(),
            holes: vec![],
        };
        clip(&cell, &[half])
            .unwrap()
            .iter()
            .map(|r| area(r).unwrap())
            .sum()
    }

    #[test]
    fn a_straight_edge_clips_cells_as_the_kernel_does() {
        use crate::cell_grid::lattice::CellShape;
        use crate::cell_grid::shapes::CellSpec;
        let lines = [
            (Vec2::new(-10.0, 1.0), Vec2::new(10.0, 1.0)),
            (Vec2::new(10.0, -2.5), Vec2::new(-10.0, -2.0)),
            (Vec2::new(0.7, -10.0), Vec2::new(-0.4, 10.0)),
            (Vec2::new(-10.0, -10.0), Vec2::new(10.0, 10.0)),
            (Vec2::new(-10.0, 5.0), Vec2::new(10.0, 5.0)),
            (Vec2::new(10.0, 5.0), Vec2::new(-10.0, 5.0)),
        ];
        for (shape, radius) in [
            (CellShape::Hexagon, 0.0),
            (CellShape::Hexagon, 1.0),
            (CellShape::Circle, 0.0),
            (CellShape::Triangle, 0.6),
            (CellShape::Polygon, 2.0),
        ] {
            let spec = CellSpec {
                corner_radius: radius,
                ..CellSpec::new(shape, 6.0)
            };
            let cell = spec.region(0.3, Vec2::new(0.2, -0.1), false).outer;
            for (a, b) in lines {
                let expected = clip_by_kernel(&cell, a, b);
                let got = left_of(&cell, a, b).map_or(0.0, |lp| {
                    let region = Region2 {
                        outer: lp,
                        holes: vec![],
                    };
                    assert!(
                        perimeter(&region) > 0.0,
                        "{shape:?} r{radius} {a:?}→{b:?} {region:?}"
                    );
                    area(&region).unwrap()
                });
                assert!(
                    (got - expected).abs() < 1e-6,
                    "{shape:?} r{radius} {a:?}→{b:?}: {got} vs {expected}"
                );
            }
        }
    }

    fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> Region2 {
        Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(x0, y0),
                Vec2::new(x1, y0),
                Vec2::new(x1, y1),
                Vec2::new(x0, y1),
            ]),
            holes: Vec::new(),
        }
    }

    fn total(regions: &[Region2]) -> f64 {
        regions.iter().map(|r| area(r).unwrap()).sum()
    }

    #[test]
    fn insets_a_rectangle_with_sharp_corners() {
        let inner = inset(&rect(0.0, 0.0, 100.0, 60.0), 2.0, true, true).unwrap();
        assert_eq!(inner.len(), 1);
        assert!(
            (total(&inner) - 96.0 * 56.0).abs() < 1e-6,
            "{}",
            total(&inner)
        );
    }

    #[test]
    fn insets_arcs_and_rounds_a_concave_corner() {
        // A disc of radius 20 shrinks to radius 17.
        let disc = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Arc {
                        center: Vec2::new(0.0, 0.0),
                        radius: 20.0,
                        start: 0.0,
                        sweep: PI,
                    },
                    Seg2::Arc {
                        center: Vec2::new(0.0, 0.0),
                        radius: 20.0,
                        start: PI,
                        sweep: PI,
                    },
                ],
            },
            holes: Vec::new(),
        };
        let inner = inset(&disc, 3.0, true, true).unwrap();
        assert!(
            (total(&inner) - PI * 17.0 * 17.0).abs() < 1e-6,
            "{}",
            total(&inner)
        );
        // An L: the reflex corner's inset meets in a quarter disc round the corner.
        let l = Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(0.0, 0.0),
                Vec2::new(40.0, 0.0),
                Vec2::new(40.0, 20.0),
                Vec2::new(20.0, 20.0),
                Vec2::new(20.0, 40.0),
                Vec2::new(0.0, 40.0),
            ]),
            holes: Vec::new(),
        };
        let m = 2.0;
        let inner = inset(&l, m, true, true).unwrap();
        // The L's inset: arms 36×16 and 16×36 overlapping in 16×16, and in the reflex corner
        // the m×m square between them less the quarter disc of radius m round the corner.
        let expected = 36.0 * 16.0 * 2.0 - 16.0 * 16.0 + (m * m - PI * m * m / 4.0);
        assert!(
            (total(&inner) - expected).abs() < 1e-6,
            "{} vs {expected}",
            total(&inner)
        );
    }

    #[test]
    fn grows_keep_outs_and_splits_at_a_neck() {
        let mut field = rect(0.0, 0.0, 100.0, 60.0);
        field.holes.push(Loop2 {
            segs: vec![Seg2::Arc {
                center: Vec2::new(50.0, 30.0),
                radius: 10.0,
                start: 0.0,
                sweep: -TAU,
            }],
        });
        let only_holes = inset(&field, 2.0, false, true).unwrap();
        assert!((total(&only_holes) - (6000.0 - PI * 144.0)).abs() < 1e-6);
        // A dumbbell: two squares joined by a 3 mm neck split under a 2 mm margin.
        let dumbbell = Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(0.0, 0.0),
                Vec2::new(20.0, 0.0),
                Vec2::new(20.0, 8.5),
                Vec2::new(40.0, 8.5),
                Vec2::new(40.0, 0.0),
                Vec2::new(60.0, 0.0),
                Vec2::new(60.0, 20.0),
                Vec2::new(40.0, 20.0),
                Vec2::new(40.0, 11.5),
                Vec2::new(20.0, 11.5),
                Vec2::new(20.0, 20.0),
                Vec2::new(0.0, 20.0),
            ]),
            holes: Vec::new(),
        };
        assert_eq!(inset(&dumbbell, 2.0, true, true).unwrap().len(), 2);
        // A field narrower than twice the margin vanishes.
        assert!(
            inset(&rect(0.0, 0.0, 30.0, 3.0), 2.0, true, true)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn clips_a_cell_to_the_field() {
        let pieces = clip(&rect(-2.0, -2.0, 4.0, 4.0), &[rect(0.0, 0.0, 100.0, 60.0)]).unwrap();
        assert_eq!(pieces.len(), 1);
        assert!((total(&pieces) - 16.0).abs() < 1e-9);
        assert!((perimeter(&pieces[0]) - 16.0).abs() < 1e-9);
        assert!(worth_keeping(16.0, 16.0, 1.5));
        assert!(!worth_keeping(4.0, 10.0, 1.5));
    }
}
