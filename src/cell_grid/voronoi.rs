//! Voronoi cells: one per node of a triangular lattice, round a site shaken off the node by a
//! random amount, each cell the part of the plane nearer its site than any other, narrowed by
//! half the web on every side so that neighbours keep exactly the web between them.
//!
//! The shake comes from a hash of the grid's seed and the node's index, not from a stream of
//! random numbers: the same seed gives the same cells on every machine, and a node's cell
//! does not change when the field grows or shrinks elsewhere.

use std::collections::BTreeSet;
use std::f64::consts::TAU;

use solidcore_record::{Loop2, Region2, Vec2};

use super::lattice::Lattice;

/// The farthest ring of lattice neighbours whose sites can bound a cell. A point of a cell is
/// no farther from its site than from the nearest other site, which lies within `p/√3 + p/2`
/// of the point (the nearest node, shaken at most `p/2`): so `1.08·p`. Sites that bound a cell
/// are within twice that, `2.16·p`, of each other, and their nodes within `3.16·p`; ring 4 of a
/// triangular lattice starts at `4·√3/2·p = 3.46·p`.
pub(crate) const RINGS: i64 = 4;

/// How far a point of a cell can lie from its site, in pitches (see [`RINGS`]).
pub const REACH: f64 = 1.1;

/// The most a site moves, as a fraction of half the pitch, at full irregularity. Less than one,
/// so no two sites ever meet: neighbouring nodes are a pitch apart and each site stays strictly
/// within half a pitch of its node.
const MAX_SHAKE: f64 = 0.999;

/// A Voronoi grid's cells: `pitch` between the nodes of `lattice`, sites shaken by up to
/// `irregularity · pitch / 2`, `web` between neighbouring cells, corners rounded to
/// `corner_radius` where they have room.
#[derive(Clone, Copy, Debug)]
pub struct Voronoi {
    pub lattice: Lattice,
    pub pitch: f64,
    pub seed: u32,
    pub irregularity: f64,
    pub web: f64,
    pub corner_radius: f64,
}

/// SplitMix64: a well-mixed 64-bit hash, the same everywhere.
fn mix(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// Two numbers in `[0, 1)` for the node `(i, j)` of the grid seeded `seed`.
fn uniform_pair(seed: u32, i: i64, j: i64) -> (f64, f64) {
    let h = mix(mix(mix(u64::from(seed)) ^ i as u64) ^ (j as u64).rotate_left(32));
    let unit = |bits: u64| (bits >> 11) as f64 / (1u64 << 53) as f64;
    (unit(h), unit(mix(h)))
}

impl Voronoi {
    pub fn check(&self) -> Result<(), String> {
        if !(0.0..=1.0).contains(&self.irregularity) {
            return Err("Irregularity must be between 0 and 1.".into());
        }
        // The regular grid's hexagons (irregularity 0) bound the radius: the cells of a shaken
        // grid are on average no larger. Corners of smaller cells round as far as they can.
        let most = (self.pitch - self.web) / 2.0;
        if most <= 0.0 {
            return Err("Cell size must be larger than the web for Voronoi cells.".into());
        }
        if self.corner_radius > most * (1.0 - 1e-9) {
            return Err(format!(
                "Corner radius is too large for the cell: keep it under {:.3} mm.",
                most
            ));
        }
        Ok(())
    }

    /// How far a site can lie from its node.
    pub fn shake(&self) -> f64 {
        self.irregularity * self.pitch / 2.0 * MAX_SHAKE
    }

    /// The site of node `(i, j)`: shaken in a uniformly random direction, by a distance spread
    /// evenly over the disc of radius [`Voronoi::shake`].
    pub fn site(&self, i: i64, j: i64) -> Vec2 {
        let node = self.lattice.node(i, j);
        let (u, v) = uniform_pair(self.seed, i, j);
        let (r, t) = (self.shake() * u.sqrt(), TAU * v);
        Vec2::new(node.x + r * t.cos(), node.y + r * t.sin())
    }

    /// The narrowed Voronoi polygon of node `(i, j)`, counter-clockwise, before its corners are
    /// rounded; `None` when narrowing leaves nothing.
    pub fn polygon(&self, i: i64, j: i64) -> Option<Vec<Vec2>> {
        self.polygon_without(i, j, &BTreeSet::new())
    }

    /// As [`Voronoi::polygon`], with the sites of the nodes in `removed` taken out of the grid:
    /// their neighbours grow over the room they leave.
    pub fn polygon_without(
        &self,
        i: i64,
        j: i64,
        removed: &BTreeSet<(i64, i64)>,
    ) -> Option<Vec<Vec2>> {
        let site = self.site(i, j);
        let half = if removed.is_empty() { 2.0 } else { 4.0 } * REACH * self.pitch;
        let mut poly = vec![
            Vec2::new(site.x - half, site.y - half),
            Vec2::new(site.x + half, site.y - half),
            Vec2::new(site.x + half, site.y + half),
            Vec2::new(site.x - half, site.y + half),
        ];
        // Nearest neighbours first: they cut the most, so the polygon stays small.
        let mut neighbours: Vec<(i64, i64)> = Vec::new();
        for dj in -RINGS..=RINGS {
            for di in -RINGS..=RINGS {
                let ring = (di.abs() + dj.abs() + (di + dj).abs()) / 2;
                if ring > 0 && ring <= RINGS {
                    neighbours.push((di, dj));
                }
            }
        }
        neighbours.sort_by_key(|&(di, dj)| (di.abs() + dj.abs() + (di + dj).abs()) / 2);
        for (di, dj) in neighbours {
            if removed.contains(&(i + di, j + dj)) {
                continue;
            }
            let other = self.site(i + di, j + dj);
            let (dx, dy) = (other.x - site.x, other.y - site.y);
            let d = dx.hypot(dy);
            // Keep x with (x − site)·n ≤ d/2 − web/2, n the unit vector to the other site.
            let n = Vec2::new(dx / d, dy / d);
            let limit = (d - self.web) / 2.0;
            // A neighbour farther than twice the polygon's reach cannot cut it.
            let reach = poly
                .iter()
                .map(|p| (p.x - site.x) * n.x + (p.y - site.y) * n.y)
                .fold(f64::MIN, f64::max);
            if reach <= limit {
                continue;
            }
            poly = clip_half_plane(&poly, site, n, limit);
            if poly.len() < 3 {
                return None;
            }
        }
        (polygon_area(&poly) > 0.0).then_some(poly)
    }

    /// The nodes whose cells share an edge (or a corner) with the Voronoi region of node
    /// `(i, j)`, the sites of `removed` taken out of the grid: the only cells that change when
    /// its site leaves. Narrowing keeps the same neighbours, so the bare regions tell.
    pub fn neighbours_without(
        &self,
        i: i64,
        j: i64,
        removed: &BTreeSet<(i64, i64)>,
    ) -> Vec<(i64, i64)> {
        let bare = Voronoi { web: 0.0, ..*self };
        let Some(poly) = bare.polygon_without(i, j, removed) else {
            return Vec::new();
        };
        let site = self.site(i, j);
        let tolerance = 1e-9 * self.pitch.max(1.0);
        let mut out = Vec::new();
        for dj in -RINGS..=RINGS {
            for di in -RINGS..=RINGS {
                let ring = (di.abs() + dj.abs() + (di + dj).abs()) / 2;
                let index = (i + di, j + dj);
                if ring == 0 || ring > RINGS || removed.contains(&index) {
                    continue;
                }
                let other = self.site(index.0, index.1);
                let (dx, dy) = (other.x - site.x, other.y - site.y);
                let d = dx.hypot(dy);
                let on_bisector = poly.iter().any(|p| {
                    (((p.x - site.x) * dx + (p.y - site.y) * dy) / d - d / 2.0).abs() <= tolerance
                });
                if on_bisector {
                    out.push(index);
                }
            }
        }
        out
    }

    /// The cell of node `(i, j)` and its area, corners rounded; `None` when it vanished.
    pub fn cell(&self, i: i64, j: i64) -> Option<(Region2, f64)> {
        self.cell_without(i, j, &BTreeSet::new())
    }

    /// As [`Voronoi::cell`], with the sites of `removed` taken out of the grid.
    pub fn cell_without(
        &self,
        i: i64,
        j: i64,
        removed: &BTreeSet<(i64, i64)>,
    ) -> Option<(Region2, f64)> {
        let poly = self.polygon_without(i, j, removed)?;
        let (outer, area) = rounded_with_room(&poly, self.corner_radius);
        Some((
            Region2 {
                outer,
                holes: Vec::new(),
            },
            area,
        ))
    }
}

/// The part of the convex polygon `poly` where `(x − origin)·n ≤ limit`.
fn clip_half_plane(poly: &[Vec2], origin: Vec2, n: Vec2, limit: f64) -> Vec<Vec2> {
    let side = |p: Vec2| (p.x - origin.x) * n.x + (p.y - origin.y) * n.y - limit;
    let mut out = Vec::with_capacity(poly.len() + 1);
    for k in 0..poly.len() {
        let (p, q) = (poly[k], poly[(k + 1) % poly.len()]);
        let (sp, sq) = (side(p), side(q));
        if sp <= 0.0 {
            out.push(p);
        }
        if (sp < 0.0 && sq > 0.0) || (sp > 0.0 && sq < 0.0) {
            let t = sp / (sp - sq);
            out.push(Vec2::new(p.x + t * (q.x - p.x), p.y + t * (q.y - p.y)));
        }
    }
    // Drop corners closer than a nanometre: a cut through a corner leaves them doubled.
    let mut merged: Vec<Vec2> = Vec::with_capacity(out.len());
    for p in out {
        if merged
            .last()
            .is_none_or(|l: &Vec2| (l.x - p.x).hypot(l.y - p.y) > 1e-9)
        {
            merged.push(p);
        }
    }
    while merged.len() > 1 {
        let (f, l) = (merged[0], merged[merged.len() - 1]);
        if (f.x - l.x).hypot(f.y - l.y) > 1e-9 {
            break;
        }
        merged.pop();
    }
    merged
}

pub(crate) fn polygon_area(poly: &[Vec2]) -> f64 {
    let n = poly.len();
    (0..n)
        .map(|k| {
            let (p, q) = (poly[k], poly[(k + 1) % n]);
            p.x * q.y - q.x * p.y
        })
        .sum::<f64>()
        / 2.0
}

/// The convex counter-clockwise polygon `pts` with each corner rounded to `radius`, or to as
/// much as fits where its sides are short: an arc may take at most half of each side next to
/// it. Returns the loop and its exact area.
pub fn rounded_with_room(pts: &[Vec2], radius: f64) -> (Loop2, f64) {
    use solidcore_record::Seg2;
    let area = polygon_area(pts);
    if radius <= 0.0 {
        return (Loop2::polygon(pts), area);
    }
    let n = pts.len();
    let unit = |p: Vec2, q: Vec2| {
        let (dx, dy) = (q.x - p.x, q.y - p.y);
        let l = dx.hypot(dy);
        (Vec2::new(dx / l, dy / l), l)
    };
    let mut lost = 0.0;
    let corners: Vec<(Vec2, Vec2, Seg2)> = (0..n)
        .map(|k| {
            let (u, v, w) = (pts[(k + n - 1) % n], pts[k], pts[(k + 1) % n]);
            let ((d1, l1), (d2, l2)) = (unit(u, v), unit(v, w));
            let turn = (d1.x * d2.y - d1.y * d2.x).atan2(d1.x * d2.x + d1.y * d2.y);
            let tan = (turn / 2.0).tan();
            let r = radius.min(l1.min(l2) / 2.0 / tan);
            let t = r * tan;
            lost += r * r * (tan - turn / 2.0);
            let from = Vec2::new(v.x - d1.x * t, v.y - d1.y * t);
            let to = Vec2::new(v.x + d2.x * t, v.y + d2.y * t);
            let centre = Vec2::new(from.x - d1.y * r, from.y + d1.x * r);
            let start = (from.y - centre.y).atan2(from.x - centre.x);
            (
                from,
                to,
                Seg2::Arc {
                    center: centre,
                    radius: r,
                    start,
                    sweep: turn,
                },
            )
        })
        .collect();
    let mut segs = Vec::with_capacity(2 * n);
    for k in 0..n {
        let (from, _, arc) = corners[k];
        let previous_end = corners[(k + n - 1) % n].1;
        if (from.x - previous_end.x).hypot(from.y - previous_end.y) > 1e-9 {
            segs.push(Seg2::Line {
                a: previous_end,
                b: from,
            });
        }
        segs.push(arc);
    }
    (Loop2 { segs }, area - lost)
}

#[cfg(test)]
mod tests {
    use super::*;
    use solidcore_ops::prism::region_area;

    fn grid(seed: u32, irregularity: f64) -> Voronoi {
        Voronoi {
            lattice: Lattice::with_pitch(true, 6.0, 0.3, Vec2::new(1.0, -2.0)),
            pitch: 6.0,
            seed,
            irregularity,
            web: 1.5,
            corner_radius: 0.0,
        }
    }

    #[test]
    fn sites_are_repeatable_and_stay_near_their_nodes() {
        let (a, b, c) = (grid(7, 0.7), grid(7, 0.7), grid(8, 0.7));
        let mut moved = 0;
        for j in -5..5 {
            for i in -5..5 {
                let (p, q, r) = (a.site(i, j), b.site(i, j), c.site(i, j));
                assert_eq!((p.x, p.y), (q.x, q.y));
                if (p.x - r.x).hypot(p.y - r.y) > 1e-9 {
                    moved += 1;
                }
                let node = a.lattice.node(i, j);
                assert!((p.x - node.x).hypot(p.y - node.y) < a.shake() + 1e-12);
            }
        }
        assert!(moved > 95, "another seed moves the sites");
        // A known value, so native and WebAssembly builds can be checked against each other.
        let p = grid(0, 0.7).site(3, -2);
        assert!((p.x - 18.0).abs() < 10.0 && (p.y + 2.0).abs() < 15.0);
    }

    #[test]
    fn a_regular_grid_has_hexagons_a_web_apart() {
        let v = grid(3, 0.0);
        let poly = v.polygon(0, 0).unwrap();
        assert_eq!(poly.len(), 6);
        // Across flats: pitch − web; the same hexagon as the Hexagon shape of that size.
        let area = polygon_area(&poly);
        let flats = 6.0 - 1.5;
        assert!(
            (area - 3f64.sqrt() / 2.0 * flats * flats).abs() < 1e-9,
            "{area}"
        );
    }

    /// The narrowed Voronoi polygon by brute force: every other site in a wide range.
    fn brute(v: &Voronoi, i: i64, j: i64) -> f64 {
        let site = v.site(i, j);
        let mut poly = vec![
            Vec2::new(site.x - 50.0, site.y - 50.0),
            Vec2::new(site.x + 50.0, site.y - 50.0),
            Vec2::new(site.x + 50.0, site.y + 50.0),
            Vec2::new(site.x - 50.0, site.y + 50.0),
        ];
        for dj in -8..=8 {
            for di in -8..=8 {
                if (di, dj) == (0, 0) {
                    continue;
                }
                let other = v.site(i + di, j + dj);
                let (dx, dy) = (other.x - site.x, other.y - site.y);
                let d = dx.hypot(dy);
                poly = clip_half_plane(&poly, site, Vec2::new(dx / d, dy / d), (d - v.web) / 2.0);
                if poly.len() < 3 {
                    return 0.0;
                }
            }
        }
        polygon_area(&poly).max(0.0)
    }

    #[test]
    fn cells_match_a_brute_force_voronoi() {
        for irregularity in [0.3, 0.7, 1.0] {
            let v = grid(11, irregularity);
            for j in -4..4 {
                for i in -4..4 {
                    let own = v.polygon(i, j).map_or(0.0, |p| polygon_area(&p));
                    let expected = brute(&v, i, j);
                    assert!(
                        (own - expected).abs() < 1e-9,
                        "{irregularity} ({i}, {j}): {own} vs {expected}"
                    );
                }
            }
        }
    }

    #[test]
    fn rounded_corners_take_what_room_they_have() {
        let v = Voronoi {
            corner_radius: 1.0,
            ..grid(5, 0.9)
        };
        for j in -3..3 {
            for i in -3..3 {
                let Some((region, area)) = v.cell(i, j) else {
                    continue;
                };
                let measured = region_area(&region).unwrap().value;
                assert!(
                    (measured - area).abs() < 1e-9,
                    "({i}, {j}): {measured} vs {area}"
                );
                assert!(area < polygon_area(&v.polygon(i, j).unwrap()));
            }
        }
        assert!(
            Voronoi {
                corner_radius: 2.25,
                ..grid(5, 0.9)
            }
            .check()
            .unwrap_err()
            .contains("under 2.250")
        );
        assert!(
            Voronoi {
                irregularity: 1.2,
                ..grid(5, 0.9)
            }
            .check()
            .is_err()
        );
    }
}
