//! Cells drawn in a sketch: one closed profile, repeated on a lattice of two pitches.
//!
//! The profile keeps its own sketch's axes: its x runs along the lattice's `a` (Pitch X), its y
//! across it, before the cell is turned by Cell angle about its centroid and the whole grid by
//! Angle. Flipped cells, on the nodes `(i, j)` with `i + j` odd, are turned half a turn about
//! their centroid, so triangles and trapezoids alternate point up and point down.

use std::f64::consts::{PI, TAU};

use solidcore_ops::prism::{LoopPlacement, loop_placement, segment_point};
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::lattice::{Lattice, rotate};

/// A cell drawn in a sketch, and how it repeats.
#[derive(Clone, Debug, PartialEq)]
pub struct SketchCell {
    /// The profile, counter-clockwise, with its centroid at the origin.
    pub profile: Loop2,
    /// The profile's area, mm².
    pub area: f64,
    /// How far the profile reaches from its centroid at most, mm.
    pub reach: f64,
    /// Distance between neighbouring cells along a row, mm.
    pub pitch_x: f64,
    /// Distance between rows, mm.
    pub pitch_y: f64,
    /// How far each row is shifted along the row from the one below, in Pitch X.
    pub stagger: f64,
    /// The cell's own turn about its centroid, radians counter-clockwise.
    pub cell_angle: f64,
    /// Every other cell (`i + j` odd) turned half a turn.
    pub flip: bool,
}

/// The exact centroid and signed area of a loop of lines and arcs.
fn centroid(lp: &Loop2) -> Result<(Vec2, f64), String> {
    // Green's theorem: A = ½∮(x dy − y dx), Cx = 1/(2A)∮x² dy, Cy = −1/(2A)∮y² dx.
    let (mut a2, mut x2dy, mut y2dx) = (0.0, 0.0, 0.0);
    for seg in &lp.segs {
        match *seg {
            Seg2::Line { a: p, b: q } => {
                a2 += p.x * q.y - q.x * p.y;
                x2dy += (q.y - p.y) * (p.x * p.x + p.x * q.x + q.x * q.x) / 3.0;
                y2dx += (q.x - p.x) * (p.y * p.y + p.y * q.y + q.y * q.y) / 3.0;
            }
            Seg2::Arc {
                center: c,
                radius: r,
                start,
                sweep,
            } => {
                let (t0, t1) = (start, start + sweep);
                let span = |f: &dyn Fn(f64) -> f64| f(t1) - f(t0);
                a2 += r * c.x * span(&f64::sin) - r * c.y * span(&f64::cos) + r * r * sweep;
                let cos2 = |t: f64| t / 2.0 + (2.0 * t).sin() / 4.0;
                let cos3 = |t: f64| t.sin() - t.sin().powi(3) / 3.0;
                x2dy += r
                    * (c.x * c.x * span(&f64::sin)
                        + 2.0 * c.x * r * span(&cos2)
                        + r * r * span(&cos3));
                let sin2 = |t: f64| t / 2.0 - (2.0 * t).sin() / 4.0;
                let sin3 = |t: f64| -t.cos() + t.cos().powi(3) / 3.0;
                y2dx -= r
                    * (-c.y * c.y * span(&f64::cos)
                        + 2.0 * c.y * r * span(&sin2)
                        + r * r * span(&sin3));
            }
            _ => {
                return Err(
                    "A sketch cell may only have lines and arcs: splines and ellipses are not \
                     supported."
                        .into(),
                );
            }
        }
    }
    let area = a2 / 2.0;
    if area.abs() < 1e-12 {
        return Err("The sketch cell has no area.".into());
    }
    Ok((Vec2::new(x2dy / a2, -y2dx / a2), area))
}

/// The segment moved by `offset`, turned by `angle` about the origin first.
fn place(seg: &Seg2, angle: f64, offset: Vec2) -> Seg2 {
    let at = |p: Vec2| {
        let q = rotate(p, angle);
        Vec2::new(q.x + offset.x, q.y + offset.y)
    };
    match *seg {
        Seg2::Line { a, b } => Seg2::Line { a: at(a), b: at(b) },
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => Seg2::Arc {
            center: at(center),
            radius,
            start: start + angle,
            sweep,
        },
        other => other,
    }
}

fn reversed(lp: &Loop2) -> Loop2 {
    Loop2 {
        segs: lp
            .segs
            .iter()
            .rev()
            .map(|seg| match *seg {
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
            })
            .collect(),
    }
}

/// Where the arc is at angle `t` if its sweep reaches it.
fn on_arc(seg: &Seg2, t: f64) -> Option<Vec2> {
    let Seg2::Arc {
        center,
        radius,
        start,
        sweep,
    } = *seg
    else {
        return None;
    };
    let (lo, hi) = if sweep >= 0.0 {
        (start, start + sweep)
    } else {
        (start + sweep, start)
    };
    let t = lo + (t - lo).rem_euclid(TAU);
    (t <= hi + 1e-12).then(|| Vec2::new(center.x + radius * t.cos(), center.y + radius * t.sin()))
}

fn gap(p: Vec2, q: Vec2) -> f64 {
    (p.x - q.x).hypot(p.y - q.y)
}

/// The least distance from `p` to a line or an arc.
fn point_distance(p: Vec2, seg: &Seg2) -> f64 {
    let ends = gap(p, segment_point(seg, 0.0)).min(gap(p, segment_point(seg, 1.0)));
    match *seg {
        Seg2::Line { a, b } => {
            let (dx, dy) = (b.x - a.x, b.y - a.y);
            let l2 = dx * dx + dy * dy;
            if l2 == 0.0 {
                return ends;
            }
            let t = (((p.x - a.x) * dx + (p.y - a.y) * dy) / l2).clamp(0.0, 1.0);
            gap(p, Vec2::new(a.x + t * dx, a.y + t * dy))
        }
        Seg2::Arc { center, .. } => {
            let t = (p.y - center.y).atan2(p.x - center.x);
            [t, t + PI]
                .into_iter()
                .filter_map(|t| on_arc(seg, t))
                .map(|q| gap(p, q))
                .fold(ends, f64::min)
        }
        _ => ends,
    }
}

/// The least distance between two lines or arcs that do not cross: at an end of one, or where
/// the segment between them is square to both (through an arc's centre).
fn segment_distance(a: &Seg2, b: &Seg2) -> f64 {
    let mut least = f64::INFINITY;
    for (u, v) in [(a, b), (b, a)] {
        for k in [0.0, 1.0] {
            least = least.min(point_distance(segment_point(u, k), v));
        }
    }
    match (*a, *b) {
        (Seg2::Arc { center: c, .. }, Seg2::Line { a: p, b: q })
        | (Seg2::Line { a: p, b: q }, Seg2::Arc { center: c, .. }) => {
            let arc = if matches!(a, Seg2::Arc { .. }) { a } else { b };
            let (dx, dy) = (q.x - p.x, q.y - p.y);
            let l2 = dx * dx + dy * dy;
            if l2 > 0.0 {
                let t = ((c.x - p.x) * dx + (c.y - p.y) * dy) / l2;
                if (0.0..=1.0).contains(&t) {
                    let foot = Vec2::new(p.x + t * dx, p.y + t * dy);
                    let angle = (foot.y - c.y).atan2(foot.x - c.x);
                    for t in [angle, angle + PI] {
                        if let Some(point) = on_arc(arc, t) {
                            least = least.min(gap(point, foot));
                        }
                    }
                }
            }
        }
        (Seg2::Arc { center: c1, .. }, Seg2::Arc { center: c2, .. }) => {
            let angle = (c2.y - c1.y).atan2(c2.x - c1.x);
            for t1 in [angle, angle + PI] {
                for t2 in [angle, angle + PI] {
                    if let (Some(p), Some(q)) = (on_arc(a, t1), on_arc(b, t2)) {
                        least = least.min(gap(p, q));
                    }
                }
            }
        }
        _ => {}
    }
    least
}

/// Whether two outlines lie apart, neither holding the other, at least `distance` from each
/// other everywhere.
fn apart(a: &Loop2, b: &Loop2, distance: f64) -> bool {
    let disjoint =
        |x: &Loop2, y: &Loop2| loop_placement(x, y, 1e-9) == Some(LoopPlacement::Outside);
    disjoint(a, b)
        && disjoint(b, a)
        && a.segs
            .iter()
            .all(|u| b.segs.iter().all(|v| segment_distance(u, v) >= distance))
}

impl SketchCell {
    /// The cell of `profile`, in its sketch's coordinates: one outline, lines and arcs only.
    pub fn new(
        profile: &Region2,
        pitch_x: f64,
        pitch_y: f64,
        stagger: f64,
        cell_angle: f64,
        flip: bool,
    ) -> Result<SketchCell, String> {
        if !profile.holes.is_empty() {
            return Err("The sketch cell must be one closed profile without holes.".into());
        }
        if profile.outer.segs.is_empty() {
            return Err("The sketch cell has no outline.".into());
        }
        for (name, value) in [("Pitch X", pitch_x), ("Pitch Y", pitch_y)] {
            if !(value.is_finite() && value > 0.0) {
                return Err(format!("{name} must be greater than zero."));
            }
        }
        if !stagger.is_finite() || !cell_angle.is_finite() {
            return Err("Stagger and Cell angle must be numbers.".into());
        }
        let (c, area) = centroid(&profile.outer)?;
        let outer = if area < 0.0 {
            reversed(&profile.outer)
        } else {
            profile.outer.clone()
        };
        let back = Vec2::new(-c.x, -c.y);
        let profile = Loop2 {
            segs: outer.segs.iter().map(|seg| place(seg, 0.0, back)).collect(),
        };
        let mut reach: f64 = 0.0;
        for seg in &profile.segs {
            match *seg {
                Seg2::Arc { center, radius, .. } => {
                    reach = reach.max(center.x.hypot(center.y) + radius)
                }
                _ => {
                    let p = segment_point(seg, 0.0);
                    reach = reach.max(p.x.hypot(p.y));
                }
            }
        }
        Ok(SketchCell {
            profile,
            area: area.abs(),
            reach,
            pitch_x,
            pitch_y,
            stagger,
            cell_angle,
            flip,
        })
    }

    /// The lattice of rows `pitch_y` apart, cells `pitch_x` apart along them, each row shifted
    /// by `stagger · pitch_x`; turned by `angle` about `origin`, node `(0, 0)`.
    pub fn lattice(&self, angle: f64, origin: Vec2) -> Lattice {
        Lattice {
            origin,
            a: rotate(Vec2::new(self.pitch_x, 0.0), angle),
            b: rotate(Vec2::new(self.stagger * self.pitch_x, self.pitch_y), angle),
        }
    }

    /// Whether the cell at node `(i, j)` is flipped.
    pub fn flipped(&self, index: (i64, i64)) -> bool {
        self.flip && (index.0 + index.1).rem_euclid(2) == 1
    }

    /// The cell with its centroid at `centre`, the grid turned by `angle`.
    pub fn region(&self, angle: f64, centre: Vec2, flipped: bool) -> Region2 {
        let turn = angle + self.cell_angle + if flipped { PI } else { 0.0 };
        Region2 {
            outer: Loop2 {
                segs: self
                    .profile
                    .segs
                    .iter()
                    .map(|seg| place(seg, turn, centre))
                    .collect(),
            },
            holes: Vec::new(),
        }
    }

    /// Check that every cell lies at least `web` from its neighbours: the cell at a node of
    /// each parity against every cell that could come that close.
    pub fn check_web(&self, web: f64) -> Result<(), String> {
        let lattice = self.lattice(0.0, Vec2::new(0.0, 0.0));
        let near = 2.0 * self.reach + web;
        let parities: &[(i64, i64)] = if self.flip {
            &[(0, 0), (1, 0)]
        } else {
            &[(0, 0)]
        };
        // Exactly a web apart is enough.
        let distance = web * (1.0 - 1e-9);
        for &(i0, j0) in parities {
            let home = lattice.node(i0, j0);
            let cell = self.region(0.0, home, self.flipped((i0, j0)));
            let min = Vec2::new(home.x - near, home.y - near);
            let max = Vec2::new(home.x + near, home.y + near);
            for ((i, j), node) in lattice.nodes_in(min, max) {
                if (i, j) == (i0, j0) || (node.x - home.x).hypot(node.y - home.y) > near {
                    continue;
                }
                let other = self.region(0.0, node, self.flipped((i, j)));
                if !apart(&cell.outer, &other.outer, distance) {
                    let (di, dj) = (i - i0, j - j0);
                    let hint = if dj == 0 {
                        "Pitch X"
                    } else {
                        "Pitch Y or Stagger"
                    };
                    return Err(format!(
                        "Sketch cells overlap or come closer than the web: the cell {di:+}, \
                         {dj:+} rows away is too close. Increase {hint}."
                    ));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use solidcore_ops::prism::region_area;

    use super::*;

    fn rect(x: f64, y: f64, w: f64, h: f64) -> Region2 {
        Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(x, y),
                Vec2::new(x + w, y),
                Vec2::new(x + w, y + h),
                Vec2::new(x, y + h),
            ]),
            holes: Vec::new(),
        }
    }

    #[test]
    fn centres_the_profile_at_its_exact_centroid() {
        // A rectangle anywhere, clockwise or not.
        let cell = SketchCell::new(&rect(10.0, 4.0, 6.0, 2.0), 7.0, 3.0, 0.0, 0.0, false).unwrap();
        assert!((cell.area - 12.0).abs() < 1e-12);
        let region = cell.region(0.0, Vec2::new(0.0, 0.0), false);
        let area = region_area(&region).unwrap().value;
        assert!((area - 12.0).abs() < 1e-9, "{area}");
        assert!((cell.reach - 10f64.sqrt()).abs() < 1e-12);
        // A half disc: its centroid 4r/3π above the diameter.
        let r = 5.0;
        let half = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Arc {
                        center: Vec2::new(1.0, 2.0),
                        radius: r,
                        start: 0.0,
                        sweep: PI,
                    },
                    Seg2::Line {
                        a: Vec2::new(1.0 - r, 2.0),
                        b: Vec2::new(1.0 + r, 2.0),
                    },
                ],
            },
            holes: Vec::new(),
        };
        let (c, area) = centroid(&half.outer).unwrap();
        assert!((area - PI * r * r / 2.0).abs() < 1e-9);
        assert!((c.x - 1.0).abs() < 1e-12 && (c.y - (2.0 + 4.0 * r / (3.0 * PI))).abs() < 1e-12);
        let clockwise = Region2 {
            outer: reversed(&half.outer),
            holes: Vec::new(),
        };
        let cell = SketchCell::new(&clockwise, 11.0, 6.0, 0.0, 0.0, false).unwrap();
        assert!((cell.area - PI * r * r / 2.0).abs() < 1e-9);
        assert!(
            region_area(&cell.region(0.3, Vec2::new(4.0, 4.0), true))
                .unwrap()
                .value
                > 0.0
        );
    }

    #[test]
    fn checks_the_web_exactly() {
        // 6×2 bricks, rows staggered half a brick: the web is pitch − size both ways.
        let brick = |pitch_x: f64, pitch_y: f64| {
            SketchCell::new(&rect(0.0, 0.0, 6.0, 2.0), pitch_x, pitch_y, 0.5, 0.0, false).unwrap()
        };
        brick(7.0, 3.0).check_web(1.0).unwrap();
        let error = brick(7.0 - 1e-6, 3.0).check_web(1.0).unwrap_err();
        assert!(error.contains("Pitch X"), "{error}");
        let error = brick(7.0, 3.0 - 1e-6).check_web(1.0).unwrap_err();
        assert!(error.contains("Pitch Y"), "{error}");
    }

    #[test]
    fn measures_the_web_between_points_lines_and_arcs() {
        // Two triangles apex to apex, 1.5 apart: the web is the gap, not an offset's corner.
        let up = Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(0.0, 0.0),
                Vec2::new(6.0, 0.0),
                Vec2::new(3.0, 5.0),
            ]),
            holes: Vec::new(),
        };
        let cell = SketchCell::new(&up, 20.0, 20.0 / 3.0 + 1.5, 0.0, 0.0, true).unwrap();
        cell.check_web(1.5 - 1e-6).unwrap();
        assert!(cell.check_web(1.5 + 1e-6).is_err());
        // Line and arc, arc and arc: square to both through the centre.
        let arc = Seg2::Arc {
            center: Vec2::new(0.0, 0.0),
            radius: 2.0,
            start: 0.0,
            sweep: PI,
        };
        let line = Seg2::Line {
            a: Vec2::new(-5.0, 3.0),
            b: Vec2::new(5.0, 3.0),
        };
        assert!((segment_distance(&arc, &line) - 1.0).abs() < 1e-12);
        let below = Seg2::Line {
            a: Vec2::new(-5.0, -3.0),
            b: Vec2::new(5.0, -3.0),
        };
        assert!((segment_distance(&arc, &below) - 3.0).abs() < 1e-12);
        let other = Seg2::Arc {
            center: Vec2::new(0.0, 7.0),
            radius: 3.0,
            start: PI,
            sweep: PI,
        };
        assert!((segment_distance(&arc, &other) - 2.0).abs() < 1e-12);
    }

    #[test]
    fn pitches_of_extent_and_web_pass_but_rounded_down_do_not() {
        // A regular pentagon, as drawn in a user's project: its extent plus the web is
        // exactly the web apart; the pitch rounded down to the thousandth was refused.
        let corner = |k: f64| {
            let t = PI / 2.0 + k * 2.0 * PI / 5.0;
            Vec2::new(t.cos() * 1.2360679774997896, t.sin() * 1.2360679774997896)
        };
        let pentagon = Region2 {
            outer: Loop2::polygon(&(0..5).map(|k| corner(k as f64)).collect::<Vec<_>>()),
            holes: Vec::new(),
        };
        let (width, height) = (2.0 * corner(1.0).x.abs(), corner(0.0).y - corner(2.0).y);
        let web = 0.5;
        let fits = |x: f64, y: f64| {
            SketchCell::new(&pentagon, x, y, 0.0, 0.0, false)
                .unwrap()
                .check_web(web)
        };
        fits(width + web, height + web).unwrap();
        let up = |v: f64| (v * 1000.0 - 1e-6).ceil() / 1000.0;
        fits(up(width + web), up(height + web)).unwrap();
        let near = |v: f64| (v * 1000.0).round() / 1000.0;
        let error = fits(near(width + web), near(height + web)).unwrap_err();
        assert!(
            error.contains("+0, +1 rows") || error.contains("+0, -1 rows"),
            "{error}"
        );
    }

    #[test]
    fn refuses_holes_and_curves_other_than_arcs() {
        let mut holed = rect(0.0, 0.0, 6.0, 6.0);
        holed.holes.push(rect(2.0, 2.0, 1.0, 1.0).outer);
        let error = SketchCell::new(&holed, 7.0, 7.0, 0.0, 0.0, false).unwrap_err();
        assert!(error.contains("holes"), "{error}");
        let spline = Region2 {
            outer: Loop2 {
                segs: vec![
                    Seg2::Cubic {
                        p0: Vec2::new(0.0, 0.0),
                        p1: Vec2::new(1.0, 2.0),
                        p2: Vec2::new(2.0, 2.0),
                        p3: Vec2::new(3.0, 0.0),
                    },
                    Seg2::Line {
                        a: Vec2::new(3.0, 0.0),
                        b: Vec2::new(0.0, 0.0),
                    },
                ],
            },
            holes: Vec::new(),
        };
        let error = SketchCell::new(&spline, 7.0, 7.0, 0.0, 0.0, false).unwrap_err();
        assert!(error.contains("splines"), "{error}");
    }
}
