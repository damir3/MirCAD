//! The lattice cells sit on: node `(i, j)` is at `origin + i·a + j·b`.

use solidcore_record::Vec2;

/// The shape of every cell, which also picks the lattice it sits on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CellShape {
    /// Regular hexagon, `cell_size` across flats, on a triangular lattice.
    Hexagon,
    /// Square of side `cell_size`, on a square lattice.
    Square,
    /// Circle of diameter `cell_size`, on a triangular lattice (closest packing).
    Circle,
    /// Equilateral triangle of side `cell_size`, two to a node of a triangular lattice: one
    /// pointing along the lattice's `b`, one against it.
    Triangle,
    /// Regular polygon of `sides` sides in a circle of diameter `cell_size`, on a triangular
    /// lattice like the circle.
    Polygon,
    /// Voronoi cells round the nodes of a triangular lattice of pitch `cell_size`, each node's
    /// site shaken at random (see [`super::voronoi`]).
    Voronoi,
    /// One closed profile of a sketch, on a lattice of its own two pitches (see
    /// [`super::sketch_cell`]).
    Sketch,
}

impl CellShape {
    /// Whether the cells sit on a triangular lattice (else a square one).
    pub fn triangular(self) -> bool {
        !matches!(self, CellShape::Square)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Lattice {
    pub origin: Vec2,
    pub a: Vec2,
    pub b: Vec2,
}

pub(crate) fn rotate(v: Vec2, angle: f64) -> Vec2 {
    let (sine, cosine) = angle.sin_cos();
    Vec2::new(v.x * cosine - v.y * sine, v.x * sine + v.y * cosine)
}

impl Lattice {
    /// The lattice of `shape` cells of `cell_size` with `web` of material between neighbours,
    /// turned by `angle` (radians, counter-clockwise) about `origin`, which is node `(0, 0)`.
    pub fn new(shape: CellShape, cell_size: f64, web: f64, angle: f64, origin: Vec2) -> Lattice {
        Lattice::with_pitch(shape.triangular(), cell_size + web, angle, origin)
    }

    /// A triangular or square lattice of `pitch` between neighbouring nodes.
    pub fn with_pitch(triangular: bool, pitch: f64, angle: f64, origin: Vec2) -> Lattice {
        let (a, b) = if triangular {
            (
                Vec2::new(pitch, 0.0),
                Vec2::new(pitch / 2.0, pitch * 3f64.sqrt() / 2.0),
            )
        } else {
            (Vec2::new(pitch, 0.0), Vec2::new(0.0, pitch))
        };
        Lattice {
            origin,
            a: rotate(a, angle),
            b: rotate(b, angle),
        }
    }

    pub fn node(&self, i: i64, j: i64) -> Vec2 {
        Vec2::new(
            self.origin.x + i as f64 * self.a.x + j as f64 * self.b.x,
            self.origin.y + i as f64 * self.a.y + j as f64 * self.b.y,
        )
    }

    /// `(u, v)` with `p = origin + u·a + v·b`.
    fn coordinates(&self, p: Vec2) -> (f64, f64) {
        let (dx, dy) = (p.x - self.origin.x, p.y - self.origin.y);
        let det = self.a.x * self.b.y - self.a.y * self.b.x;
        (
            (dx * self.b.y - dy * self.b.x) / det,
            (self.a.x * dy - self.a.y * dx) / det,
        )
    }

    /// The range of `(i, j)` whose parallelogram of nodes covers the box `min..max`: every node
    /// in the box has its index in the range (and some outside the box do too).
    pub fn index_range(&self, min: Vec2, max: Vec2) -> ((i64, i64), (i64, i64)) {
        let corners = [min, Vec2::new(max.x, min.y), max, Vec2::new(min.x, max.y)]
            .map(|c| self.coordinates(c));
        let (mut u0, mut u1, mut v0, mut v1) = (f64::MAX, f64::MIN, f64::MAX, f64::MIN);
        for (u, v) in corners {
            u0 = u0.min(u);
            u1 = u1.max(u);
            v0 = v0.min(v);
            v1 = v1.max(v);
        }
        (
            (u0.floor() as i64, u1.ceil() as i64),
            (v0.floor() as i64, v1.ceil() as i64),
        )
    }

    /// The nodes inside the box `min..max`, in row order (`j`, then `i`).
    pub fn nodes_in(&self, min: Vec2, max: Vec2) -> impl Iterator<Item = ((i64, i64), Vec2)> + '_ {
        let ((i0, i1), (j0, j1)) = self.index_range(min, max);
        (j0..=j1)
            .flat_map(move |j| (i0..=i1).map(move |i| (i, j)))
            .map(|(i, j)| ((i, j), self.node(i, j)))
            .filter(move |(_, p)| p.x >= min.x && p.x <= max.x && p.y >= min.y && p.y <= max.y)
    }

    /// How many index pairs [`Lattice::nodes_in`] walks for the box.
    pub fn candidates(&self, min: Vec2, max: Vec2) -> u64 {
        let ((i0, i1), (j0, j1)) = self.index_range(min, max);
        (i1 - i0 + 1).max(0) as u64 * (j1 - j0 + 1).max(0) as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(p: Vec2, q: Vec2) -> bool {
        (p.x - q.x).abs() < 1e-9 && (p.y - q.y).abs() < 1e-9
    }

    #[test]
    fn triangular_neighbours_are_one_pitch_apart() {
        let lattice = Lattice::new(CellShape::Hexagon, 6.0, 1.5, 0.3, Vec2::new(2.0, -1.0));
        let o = lattice.node(0, 0);
        for (i, j) in [(1, 0), (0, 1), (-1, 1), (-1, 0), (0, -1), (1, -1)] {
            let p = lattice.node(i, j);
            assert!(((p.x - o.x).hypot(p.y - o.y) - 7.5).abs() < 1e-12);
        }
    }

    #[test]
    fn walks_every_node_of_a_turned_box() {
        let lattice = Lattice::new(CellShape::Square, 3.0, 1.0, 0.7, Vec2::new(5.0, 5.0));
        let (min, max) = (Vec2::new(-10.0, -3.0), Vec2::new(20.0, 13.0));
        let found: Vec<_> = lattice.nodes_in(min, max).map(|(_, p)| p).collect();
        // Brute force over a generous range of indices.
        let mut expected = 0;
        for i in -40..40 {
            for j in -40..40 {
                let p = lattice.node(i, j);
                if p.x >= min.x && p.x <= max.x && p.y >= min.y && p.y <= max.y {
                    expected += 1;
                    assert!(found.iter().any(|q| close(*q, p)));
                }
            }
        }
        assert_eq!(found.len(), expected);
    }
}
