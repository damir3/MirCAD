//! One cell's outline as a region, counter-clockwise, at a centre.

use std::f64::consts::{FRAC_PI_2, FRAC_PI_6, PI, TAU};

use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::lattice::{CellShape, Lattice};

/// The fewest and most sides a polygon cell may have.
pub const MIN_SIDES: u32 = 3;
pub const MAX_SIDES: u32 = 24;

/// Everything that fixes one cell's outline, apart from where it sits and how it is turned.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CellSpec {
    pub shape: CellShape,
    /// Across flats (hexagon), side (square, triangle) or diameter (circle, and the polygon's
    /// circumscribed circle), mm.
    pub size: f64,
    /// The polygon's sides; other shapes ignore it.
    pub sides: u32,
    /// Fillet radius at the corners of polygonal cells, mm; circles ignore it.
    pub corner_radius: f64,
}

impl CellSpec {
    pub fn new(shape: CellShape, size: f64) -> CellSpec {
        CellSpec {
            shape,
            size,
            sides: 8,
            corner_radius: 0.0,
        }
    }

    /// The corners of a polygonal cell: how many, the radius of the circle through them, and
    /// the angle of the first from the lattice's `a` when the cell is not flipped.
    fn corners(&self) -> Option<(u32, f64, f64)> {
        let s = self.size;
        Some(match self.shape {
            CellShape::Hexagon => (6, s / 3f64.sqrt(), FRAC_PI_6),
            CellShape::Square => (4, s / 2f64.sqrt(), PI / 4.0),
            CellShape::Triangle => (3, s / 3f64.sqrt(), FRAC_PI_2),
            CellShape::Polygon => (self.sides, s / 2.0, PI / self.sides as f64),
            CellShape::Circle | CellShape::Voronoi | CellShape::Sketch => return None,
        })
    }

    /// The radius of the largest circle inside the cell, before its corners are rounded.
    pub fn inradius(&self) -> f64 {
        match self.corners() {
            Some((n, r, _)) => r * (PI / n as f64).cos(),
            None => self.size / 2.0,
        }
    }

    pub fn check(&self) -> Result<(), String> {
        if self.shape == CellShape::Polygon && !(MIN_SIDES..=MAX_SIDES).contains(&self.sides) {
            return Err(format!(
                "A polygon cell has {MIN_SIDES} to {MAX_SIDES} sides."
            ));
        }
        if !self.corner_radius.is_finite() || self.corner_radius < 0.0 {
            return Err("Corner radius must not be negative.".into());
        }
        if self.corners().is_some() && self.corner_radius > self.inradius() * (1.0 - 1e-9) {
            return Err(format!(
                "Corner radius is too large for the cell: keep it under {:.3} mm.",
                self.inradius()
            ));
        }
        Ok(())
    }

    /// Distance between neighbouring lattice nodes that leaves `web` between neighbouring cells.
    /// Neighbouring triangles face each other across `pitch / √3 − size / √3`.
    pub fn pitch(&self, web: f64) -> f64 {
        match self.shape {
            CellShape::Triangle => self.size + 3f64.sqrt() * web,
            // Sites a cell size apart; the web narrows the cells, not the lattice.
            CellShape::Voronoi => self.size,
            _ => self.size + web,
        }
    }

    pub fn lattice(&self, web: f64, angle: f64, origin: Vec2) -> Lattice {
        Lattice::with_pitch(self.shape.triangular(), self.pitch(web), angle, origin)
    }

    /// The cells at each lattice node: their offsets from the node and whether each is flipped
    /// (turned half a turn). Triangles come two to a node, at the centroids of the lattice's
    /// two triangles `(0, a, b)` and `(a, a + b, b)`.
    pub fn motif(&self, lattice: &Lattice) -> Vec<(Vec2, bool)> {
        if self.shape != CellShape::Triangle {
            return vec![(Vec2::new(0.0, 0.0), false)];
        }
        let third = Vec2::new(
            (lattice.a.x + lattice.b.x) / 3.0,
            (lattice.a.y + lattice.b.y) / 3.0,
        );
        vec![
            (third, false),
            (Vec2::new(2.0 * third.x, 2.0 * third.y), true),
        ]
    }

    /// The radius of the circle round a cell: no point of it is farther from its centre.
    pub fn circumradius(&self) -> f64 {
        match self.corners() {
            Some((_, r, _)) => r,
            None => self.size / 2.0,
        }
    }

    /// The exact area of one cell, its corners rounded.
    pub fn area(&self) -> f64 {
        match self.corners() {
            Some((n, r, _)) => {
                let n = n as f64;
                let polygon = n / 2.0 * r * r * (TAU / n).sin();
                let half_turn = PI / n;
                let rc = self.corner_radius;
                polygon - n * rc * rc * (half_turn.tan() - half_turn)
            }
            None => PI * self.size * self.size / 4.0,
        }
    }

    /// The cell at `centre`, turned by `angle` with its lattice, and half a turn more when
    /// `flipped`.
    ///
    /// A hexagon has its flats facing the six lattice neighbours (vertices at 30° + k·60° from
    /// the lattice's `a`), so the web between neighbouring flats is exactly pitch − size. A
    /// square has its sides along the lattice. A triangle points along `b`'s side of `a` (its
    /// flipped twin the other way), its sides parallel to the lattice's rows. A polygon has a
    /// flat facing `a`. A circle is two half arcs.
    pub fn region(&self, angle: f64, centre: Vec2, flipped: bool) -> Region2 {
        let outer = match self.corners() {
            Some((n, r, phase)) => {
                let turn = angle + phase + if flipped { PI } else { 0.0 };
                let pts: Vec<Vec2> = (0..n)
                    .map(|k| {
                        let t = turn + k as f64 * TAU / n as f64;
                        Vec2::new(centre.x + r * t.cos(), centre.y + r * t.sin())
                    })
                    .collect();
                rounded_polygon(&pts, self.corner_radius)
            }
            None => Loop2 {
                segs: [0.0, PI]
                    .into_iter()
                    .map(|start| Seg2::Arc {
                        center: centre,
                        radius: self.size / 2.0,
                        start: angle + start,
                        sweep: PI,
                    })
                    .collect(),
            },
        };
        Region2 {
            outer,
            holes: Vec::new(),
        }
    }
}

/// The convex counter-clockwise polygon `pts` with every corner rounded to `radius` (no wider
/// than the polygon allows): a line, then an arc, per corner.
pub fn rounded_polygon(pts: &[Vec2], radius: f64) -> Loop2 {
    if radius <= 0.0 {
        return Loop2::polygon(pts);
    }
    let n = pts.len();
    let unit = |p: Vec2, q: Vec2| {
        let (dx, dy) = (q.x - p.x, q.y - p.y);
        let l = dx.hypot(dy);
        Vec2::new(dx / l, dy / l)
    };
    // Each corner: where its arc starts and ends, its centre, start angle and sweep.
    let corners: Vec<(Vec2, Vec2, Vec2, f64, f64)> = (0..n)
        .map(|k| {
            let (u, v, w) = (pts[(k + n - 1) % n], pts[k], pts[(k + 1) % n]);
            let (d1, d2) = (unit(u, v), unit(v, w));
            let turn = (d1.x * d2.y - d1.y * d2.x).atan2(d1.x * d2.x + d1.y * d2.y);
            let t = radius * (turn / 2.0).tan();
            let from = Vec2::new(v.x - d1.x * t, v.y - d1.y * t);
            let to = Vec2::new(v.x + d2.x * t, v.y + d2.y * t);
            let centre = Vec2::new(from.x - d1.y * radius, from.y + d1.x * radius);
            let start = (from.y - centre.y).atan2(from.x - centre.x);
            (from, to, centre, start, turn)
        })
        .collect();
    let mut segs = Vec::with_capacity(2 * n);
    for k in 0..n {
        let (from, _, centre, start, sweep) = corners[k];
        let previous_end = corners[(k + n - 1) % n].1;
        if (from.x - previous_end.x).hypot(from.y - previous_end.y) > 1e-9 {
            segs.push(Seg2::Line {
                a: previous_end,
                b: from,
            });
        }
        segs.push(Seg2::Arc {
            center: centre,
            radius,
            start,
            sweep,
        });
    }
    Loop2 { segs }
}

/// The cell of `shape` and `size` at `centre`, turned by `angle` with its lattice.
pub fn cell_region(shape: CellShape, size: f64, angle: f64, centre: Vec2) -> Region2 {
    CellSpec::new(shape, size).region(angle, centre, false)
}

/// The radius of the circle round a cell: no point of it is farther from its centre.
pub fn circumradius(shape: CellShape, size: f64) -> f64 {
    CellSpec::new(shape, size).circumradius()
}

/// The exact area of one cell.
pub fn cell_area(shape: CellShape, size: f64) -> f64 {
    CellSpec::new(shape, size).area()
}

#[cfg(test)]
mod tests {
    use solidcore_ops::prism::region_area;

    use super::*;

    const SHAPES: [CellShape; 5] = [
        CellShape::Hexagon,
        CellShape::Square,
        CellShape::Circle,
        CellShape::Triangle,
        CellShape::Polygon,
    ];

    #[test]
    fn regions_have_their_areas_and_wind_counter_clockwise() {
        for shape in SHAPES {
            for (sides, corner) in [(8, 0.0), (5, 0.0), (8, 0.7), (3, 0.4), (24, 1.0)] {
                let spec = CellSpec {
                    shape,
                    size: 6.0,
                    sides,
                    corner_radius: if shape == CellShape::Triangle {
                        f64::min(corner, 1.5)
                    } else {
                        corner
                    },
                };
                spec.check().unwrap();
                for flipped in [false, true] {
                    let region = spec.region(0.4, Vec2::new(3.0, -2.0), flipped);
                    let area = region_area(&region).unwrap();
                    assert!(
                        (area.value - spec.area()).abs() < 1e-9,
                        "{spec:?}: {} vs {}",
                        area.value,
                        spec.area()
                    );
                }
            }
        }
    }

    #[test]
    fn hexagon_flats_face_the_lattice_neighbours() {
        // Across flats measured along `a` (angle 0): the midpoint of a flat lies on the x axis.
        let region = cell_region(CellShape::Hexagon, 6.0, 0.0, Vec2::new(0.0, 0.0));
        let Seg2::Line { a, b } = region.outer.segs[5] else {
            panic!()
        };
        let mid = Vec2::new((a.x + b.x) / 2.0, (a.y + b.y) / 2.0);
        assert!(
            (mid.x - 3.0).abs() < 1e-12 && mid.y.abs() < 1e-12,
            "{mid:?}"
        );
    }

    #[test]
    fn neighbouring_triangles_face_each_other_across_the_web() {
        let spec = CellSpec::new(CellShape::Triangle, 6.0);
        let lattice = spec.lattice(1.5, 0.3, Vec2::new(1.0, 2.0));
        let motif = spec.motif(&lattice);
        let place = |(offset, flipped): (Vec2, bool)| {
            let c = Vec2::new(lattice.origin.x + offset.x, lattice.origin.y + offset.y);
            (c, spec.region(0.3, c, flipped))
        };
        let (up_c, up) = place(motif[0]);
        let (down_c, _) = place(motif[1]);
        // The flat of the up triangle facing the down one is at its inradius; the down one's is
        // as far on the other side: the gap is the centre distance less both.
        let gap = (down_c.x - up_c.x).hypot(down_c.y - up_c.y) - 2.0 * spec.inradius();
        assert!((gap - 1.5).abs() < 1e-12, "{gap}");
        assert_eq!(up.outer.segs.len(), 3);
    }

    #[test]
    fn refuses_corners_too_round_and_bad_sides() {
        let mut spec = CellSpec::new(CellShape::Square, 6.0);
        spec.corner_radius = 3.1;
        assert!(spec.check().unwrap_err().contains("Corner radius"));
        spec.corner_radius = 2.9;
        spec.check().unwrap();
        let mut polygon = CellSpec::new(CellShape::Polygon, 6.0);
        polygon.sides = 2;
        assert!(polygon.check().is_err());
        polygon.sides = 25;
        assert!(polygon.check().is_err());
    }
}
