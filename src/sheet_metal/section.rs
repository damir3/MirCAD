//! The section of a sheet bent along a line: flat pieces of one thickness with round bends.

use std::f64::consts::PI;

use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use crate::timeline::{reverse_seg2, seg_point};

/// Directions closer than this, in radians, run on smoothly.
const SMOOTH: f64 = 1e-6;
/// What is shorter, in mm, is left out.
const SHORT: f64 = 1e-6;

/// The section of a sheet and what each side of it was made from.
pub(crate) struct Strip {
    pub region: Region2,
    /// Every side with its name. A piece `a` of the line has `a` on the line and `a/back` across the
    /// sheet; the bend between `a` and `b` has `a+b` and `a+b/back`. The ends are `from` and `to`.
    pub sides: Vec<(String, Seg2)>,
}

/// The two faces of the sheet over one piece of the line.
struct Piece {
    name: String,
    line: Seg2,
    back: Seg2,
}

/// The sheet `thickness` thick on the left of `path`, or on its `right`. The path is lines and arcs
/// that join end to end. A corner between two lines gets a bend with the inner `radius`; an arc
/// keeps its own.
pub(crate) fn bent(
    path: Vec<(String, Seg2)>,
    thickness: f64,
    radius: f64,
    right: bool,
) -> Result<Strip, String> {
    if !thickness.is_finite() || thickness < 1e-3 {
        return Err("The sheet needs a thickness of at least 0.001 mm.".into());
    }
    if !radius.is_finite() || radius < 1e-3 {
        return Err("The bend radius must be at least 0.001 mm.".into());
    }
    let mut path = joined(path)?;
    let side = if right { -1.0 } else { 1.0 };
    // A bend towards the sheet has the line outside, and one away from it inside.
    let on_line = |turn: f64| {
        if turn * side > 0.0 {
            radius + thickness
        } else {
            radius
        }
    };

    // Bends can take up a whole line, and then it has no direction left.
    let headings: Vec<Vec2> = path.iter().map(|(_, segment)| way(segment, true)).collect();
    let mut turns = Vec::with_capacity(path.len());
    let mut cuts = vec![[0.0; 2]; path.len()];
    for index in 1..path.len() {
        let [before, after] = [&path[index - 1].1, &path[index].1];
        let (from, to) = (headings[index - 1], way(after, false));
        let turn = (from.x * to.y - from.y * to.x).atan2(from.x * to.x + from.y * to.y);
        if turn.abs() <= SMOOTH {
            turns.push(None);
            continue;
        }
        if !matches!((before, after), (Seg2::Line { .. }, Seg2::Line { .. })) {
            return Err("An arc must run on smoothly from the curve beside it. Make them tangent, or round the corner with a fillet in the sketch.".into());
        }
        if PI - turn.abs() < 1e-3 {
            return Err(
                "Two lines fold straight back on each other. Leave an angle between them.".into(),
            );
        }
        let cut = on_line(turn) * (0.5 * turn.abs()).tan();
        cuts[index - 1][1] = cut;
        cuts[index][0] = cut;
        turns.push(Some(turn));
    }
    turns.push(None);

    for ((_, segment), [first, last]) in path.iter_mut().zip(cuts) {
        let Seg2::Line { a, b } = segment else {
            continue;
        };
        let along = *b - *a;
        let length = along.x.hypot(along.y);
        if first + last > length + SHORT {
            return Err(format!(
                "A line {length:.3} mm long is too short for its bends, which need {:.3} mm. Make the line longer or the bend radius smaller.",
                first + last
            ));
        }
        let along = along * (1.0 / length);
        (*a, *b) = (*a + along * first, *b - along * last);
    }

    let mut pieces: Vec<Piece> = Vec::with_capacity(2 * path.len());
    for (index, (name, segment)) in path.iter().enumerate() {
        if let Some(back) = across(segment, side * thickness)? {
            pieces.push(Piece {
                name: name.clone(),
                line: *segment,
                back,
            });
        }
        let Some(turn) = turns[index] else {
            continue;
        };
        let radius = on_line(turn);
        let (start, heading) = (seg_point(segment, 1.0), headings[index]);
        let center = start + Vec2::new(-heading.y, heading.x) * (radius * turn.signum());
        let out = start - center;
        let line = Seg2::Arc {
            center,
            radius,
            start: out.y.atan2(out.x),
            sweep: turn,
        };
        if let Some(back) = across(&line, side * thickness)? {
            pieces.push(Piece {
                name: format!("{name}+{}", path[index + 1].0),
                line,
                back,
            });
        }
    }
    let (Some(first), Some(last)) = (pieces.first(), pieces.last()) else {
        return Err("Choose sketch lines to bend.".into());
    };
    let from = Seg2::Line {
        a: seg_point(&first.back, 0.0),
        b: seg_point(&first.line, 0.0),
    };
    let to = Seg2::Line {
        a: seg_point(&last.line, 1.0),
        b: seg_point(&last.back, 1.0),
    };

    let mut sides: Vec<(String, Seg2)> = Vec::with_capacity(2 * pieces.len() + 2);
    sides.extend(pieces.iter().map(|piece| (piece.name.clone(), piece.line)));
    sides.push(("to".into(), to));
    sides.extend(
        pieces
            .iter()
            .rev()
            .map(|piece| (format!("{}/back", piece.name), reverse_seg2(piece.back))),
    );
    sides.push(("from".into(), from));
    let segs: Vec<Seg2> = sides.iter().map(|(_, segment)| *segment).collect();
    if overlaps(&segs) {
        return Err("The sheet runs into itself. Move the lines apart, or flip the side.".into());
    }
    Ok(Strip {
        region: Region2 {
            outer: Loop2 { segs },
            holes: Vec::new(),
        },
        sides,
    })
}

/// The path with its lines moved onto the ends they join, and lines that run on straight as one.
fn joined(path: Vec<(String, Seg2)>) -> Result<Vec<(String, Seg2)>, String> {
    let mut joined: Vec<(String, Seg2)> = Vec::with_capacity(path.len());
    for (name, segment) in path {
        let segment = match (segment, joined.last_mut()) {
            (Seg2::Line { b, .. }, Some((_, last))) => {
                let a = seg_point(last, 1.0);
                if let Seg2::Line { a: start, b: end } = last {
                    let (before, after) = (*end - *start, b - a);
                    let turn = (before.x * after.y - before.y * after.x)
                        .atan2(before.x * after.x + before.y * after.y);
                    if turn.abs() <= SMOOTH {
                        *end = b;
                        continue;
                    }
                }
                Seg2::Line { a, b }
            }
            (Seg2::Arc { .. }, Some((_, Seg2::Line { b, .. }))) => {
                *b = seg_point(&segment, 0.0);
                segment
            }
            (Seg2::Line { .. } | Seg2::Arc { .. }, _) => segment,
            _ => {
                return Err(
                    "A sheet bends along lines and arcs only. Leave out other curves.".into(),
                );
            }
        };
        if let Seg2::Line { a, b } = segment
            && (b.x - a.x).hypot(b.y - a.y) <= SHORT
        {
            continue;
        }
        joined.push((name, segment));
    }
    Ok(joined)
}

/// The direction in which a line or an arc starts, or in which it ends.
fn way(segment: &Seg2, end: bool) -> Vec2 {
    match *segment {
        Seg2::Arc { start, sweep, .. } => {
            let (sin, cos) = (start + if end { sweep } else { 0.0 }).sin_cos();
            Vec2::new(-sin, cos) * sweep.signum()
        }
        _ => {
            let along = seg_point(segment, 1.0) - seg_point(segment, 0.0);
            along * (1.0 / along.x.hypot(along.y))
        }
    }
}

/// `segment` moved `offset` to its left. Nothing of a line without length.
fn across(segment: &Seg2, offset: f64) -> Result<Option<Seg2>, String> {
    Ok(match *segment {
        Seg2::Line { a, b } => {
            if (b.x - a.x).hypot(b.y - a.y) <= SHORT {
                return Ok(None);
            }
            let along = way(segment, false);
            let up = Vec2::new(-along.y, along.x) * offset;
            Some(Seg2::Line {
                a: a + up,
                b: b + up,
            })
        }
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => {
            let inner = radius - offset * sweep.signum();
            if inner < 1e-3 {
                return Err(format!(
                    "An arc of radius {radius:.3} mm is too tight for a sheet {:.3} mm thick on its inner side. Make the radius larger, or flip the side.",
                    offset.abs()
                ));
            }
            Some(Seg2::Arc {
                center,
                radius: inner,
                start,
                sweep,
            })
        }
        _ => None,
    })
}

/// Whether an outline crosses or touches itself. Sides next to each other are left out: they run on
/// smoothly or are square, so they meet only at the end they share.
fn overlaps(segs: &[Seg2]) -> bool {
    /// How far apart parts of the outline stay.
    const APART: f64 = 1e-6;
    let chords: Vec<(usize, Vec2, Vec2)> = segs
        .iter()
        .enumerate()
        .flat_map(|(index, segment)| {
            let count = match segment {
                Seg2::Arc { sweep, .. } => (sweep.abs() / (PI / 60.0)).ceil().max(1.0) as usize,
                _ => 1,
            };
            (0..count).map(move |step| {
                let at = |step: usize| seg_point(segment, step as f64 / count as f64);
                (index, at(step), at(step + 1))
            })
        })
        .collect();
    let cross = |a: Vec2, b: Vec2| a.x * b.y - a.y * b.x;
    let near = |point: Vec2, a: Vec2, b: Vec2| {
        let along = b - a;
        let t = ((point.x - a.x) * along.x + (point.y - a.y) * along.y)
            / (along.x * along.x + along.y * along.y);
        let off = point - (a + along * t.clamp(0.0, 1.0));
        off.x.hypot(off.y) <= APART
    };
    chords.iter().enumerate().any(|(place, &(first, a, b))| {
        chords[place + 1..].iter().any(|&(second, c, d)| {
            let gap = second - first;
            if gap <= 1 || gap == segs.len() - 1 {
                return false;
            }
            (cross(b - a, c - a) * cross(b - a, d - a) < 0.0
                && cross(d - c, a - c) * cross(d - c, b - c) < 0.0)
                || near(a, c, d)
                || near(b, c, d)
                || near(c, a, b)
                || near(d, a, b)
        })
    })
}
