//! A stock, a part or a clamp from the triangles of its surface.

use crate::stock::{ACROSS, End, Mark, Ray, Span, Stock, snapped};
use crate::toolpath::Point;

/// Where a ray crosses a triangle: which ray, where, and whether it goes in there.
struct Crossing {
    ray: u32,
    at: f32,
    enters: bool,
    mark: Mark,
}

/// Triangles from nine numbers each.
pub fn read_triangles(numbers: &[f64]) -> Result<Vec<[Point; 3]>, String> {
    let (triangles, rest) = numbers.as_chunks::<9>();
    if !rest.is_empty() || numbers.iter().any(|value| !value.is_finite()) {
        return Err("The surface of a body is incomplete.".into());
    }
    Ok(triangles
        .iter()
        .map(|t| [[t[0], t[1], t[2]], [t[3], t[4], t[5]], [t[6], t[7], t[8]]])
        .collect())
}

/// The corner and the size of the box around triangles.
pub fn bounds(triangles: &[[Point; 3]]) -> Option<(Point, Point)> {
    let mut places = triangles.iter().flatten();
    let first = *places.next()?;
    let (low, high) = places.fold((first, first), |(low, high), place| {
        (
            [0, 1, 2].map(|axis| low[axis].min(place[axis])),
            [0, 1, 2].map(|axis| high[axis].max(place[axis])),
        )
    });
    Some((low, [0, 1, 2].map(|axis| high[axis] - low[axis])))
}

impl Stock {
    /// What closed surfaces hold inside a box. Where they overlap, they count as one.
    pub fn solid(
        origin: Point,
        size: Point,
        step: f64,
        triangles: &[[Point; 3]],
    ) -> Result<Self, String> {
        let mut stock = Self::block(origin, size, step)?;
        stock.clear();
        for (axis, [across, _]) in ACROSS.into_iter().enumerate() {
            let mut crossings = Vec::new();
            for triangle in triangles {
                stock.cross(axis, triangle, &mut crossings);
            }
            // Where one body ends and the next starts, the ray stays inside.
            crossings.sort_unstable_by(|a, b| {
                a.ray
                    .cmp(&b.ray)
                    .then(a.at.total_cmp(&b.at))
                    .then(b.enters.cmp(&a.enters))
            });
            let wide = stock.count[across];
            for crossings in crossings.chunk_by(|a, b| a.ray == b.ray) {
                let index = crossings[0].ray as usize;
                stock.set_ray(axis, [index % wide, index / wide], spans(crossings));
            }
        }
        Ok(stock)
    }

    fn cross(&self, axis: usize, triangle: &[Point; 3], out: &mut Vec<Crossing>) {
        let [u, v] = ACROSS[axis];
        let origin = self.origin();
        let corners = triangle.map(|place| [0, 1, 2].map(|axis| place[axis] - origin[axis]));
        let flat = corners.map(|place| [place[u], place[v]]);
        let along = |axis: usize| {
            let values = corners.map(|place| place[axis]);
            [
                values.into_iter().fold(f64::INFINITY, f64::min),
                values.into_iter().fold(f64::NEG_INFINITY, f64::max),
            ]
        };
        let normal = normal(&corners);
        let wide = self.count[u];
        let columns = self.between(u, along(u));
        for j in self.between(v, along(v)) {
            for i in columns.clone() {
                let place = [self.place(u, i), self.place(v, j)];
                let sides = [(1, 2), (2, 0), (0, 1)].map(|(a, b)| side(flat[a], flat[b], place));
                let left = sides.map(|(_, left)| left);
                let area = sides.iter().map(|(area, _)| area).sum::<f64>();
                if left != [left[0]; 3] || area == 0.0 {
                    continue;
                }
                let at = (0..3)
                    .map(|corner| sides[corner].0 * corners[corner][axis])
                    .sum::<f64>()
                    / area;
                out.push(Crossing {
                    ray: (j * wide + i) as u32,
                    at: snapped(at),
                    enters: normal[axis] < 0.0,
                    mark: Mark::new(0, normal),
                });
            }
        }
    }
}

/// Which side of a line a place is on, and twice the area between them. Both triangles at the line
/// work it out from the same end, so that a place belongs to just one of them.
fn side(a: [f64; 2], b: [f64; 2], place: [f64; 2]) -> (f64, bool) {
    let cross = |a: [f64; 2], b: [f64; 2]| {
        (b[0] - a[0]) * (place[1] - a[1]) - (b[1] - a[1]) * (place[0] - a[0])
    };
    if (a[0], a[1]) <= (b[0], b[1]) {
        let area = cross(a, b);
        (area, area >= 0.0)
    } else {
        let area = cross(b, a);
        (-area, area < 0.0)
    }
}

fn normal([a, b, c]: &[Point; 3]) -> Point {
    let [p, q] = [b, c].map(|end| [0, 1, 2].map(|axis| end[axis] - a[axis]));
    let normal = [
        p[1] * q[2] - p[2] * q[1],
        p[2] * q[0] - p[0] * q[2],
        p[0] * q[1] - p[1] * q[0],
    ];
    let length = normal.iter().map(|value| value * value).sum::<f64>().sqrt();
    if length > 0.0 {
        normal.map(|value| value / length)
    } else {
        [0.0, 0.0, 1.0]
    }
}

/// The lengths of a ray that are inside at least one of the surfaces.
fn spans(crossings: &[Crossing]) -> Ray {
    let mut spans: Vec<Span> = Vec::new();
    let mut deep = 0;
    let mut start = None;
    for &Crossing {
        at, enters, mark, ..
    } in crossings
    {
        let here = End { at, mark };
        if enters {
            if deep == 0 {
                start = Some(here);
            }
            deep += 1;
        } else {
            deep -= 1;
            if deep == 0
                && let Some(from) = start.take()
                && at > from.at
            {
                spans.push([from, here]);
            }
        }
    }
    match spans[..] {
        [] => Ray::Empty,
        [span] => Ray::One(span),
        _ => Ray::Many(spans),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{Point, Stock, bounds, read_triangles};
    use std::f64::consts::{PI, TAU};

    /// The twelve triangles of a box.
    pub fn block(low: Point, high: Point) -> Vec<[Point; 3]> {
        let at = |corner: usize| {
            [0, 1, 2].map(|axis| {
                if corner >> axis & 1 == 1 {
                    high[axis]
                } else {
                    low[axis]
                }
            })
        };
        [
            [0, 2, 3, 1],
            [4, 5, 7, 6],
            [0, 1, 5, 4],
            [2, 6, 7, 3],
            [0, 4, 6, 2],
            [1, 3, 7, 5],
        ]
        .into_iter()
        .flat_map(|[a, b, c, d]| [[at(a), at(b), at(c)], [at(a), at(c), at(d)]])
        .collect()
    }

    /// A cylinder, turned over when it is the wall of a hole.
    pub fn cylinder(center: [f64; 2], radius: f64, low: f64, high: f64) -> Vec<[Point; 3]> {
        const SIDES: usize = 256;
        let at = |side: usize, z: f64| {
            let (y, x) = ((side % SIDES) as f64 / SIDES as f64 * TAU).sin_cos();
            [center[0] + radius * x, center[1] + radius * y, z]
        };
        (0..SIDES)
            .flat_map(|side| {
                let (a, b) = (at(side, low), at(side + 1, low));
                let (c, d) = (at(side + 1, high), at(side, high));
                let middle = |z| [center[0], center[1], z];
                [
                    [a, b, c],
                    [a, c, d],
                    [middle(low), b, a],
                    [middle(high), d, c],
                ]
            })
            .collect()
    }

    #[test]
    fn solids_have_their_volume_by_every_axis() {
        let near = |stock: &Stock, expected: f64, within: f64| {
            for axis in 0..3 {
                let volume = stock.volume(axis);
                assert!(
                    (volume - expected).abs() < expected * within,
                    "axis {axis}: {volume} for {expected}"
                );
            }
        };
        let (origin, size) = ([-10.0; 3], [20.0; 3]);
        let whole = Stock::solid(
            origin,
            size,
            0.1,
            &block([-5.0, -4.0, -3.0], [5.0, 4.0, 3.0]),
        );
        near(&whole.unwrap(), 480.0, 0.03);
        let round = cylinder([1.0, 2.0], 6.0, -5.0, 5.0);
        near(
            &Stock::solid(origin, size, 0.1, &round).unwrap(),
            PI * 360.0,
            0.005,
        );
        // Two that overlap, and two that share a face.
        let mut two = block([-5.0, -4.0, -3.0], [1.0, 4.0, 3.0]);
        two.extend(block([-1.0, -4.0, -3.0], [5.0, 4.0, 3.0]));
        near(&Stock::solid(origin, size, 0.1, &two).unwrap(), 480.0, 0.03);
        let mut two = block([-5.0, -4.0, -3.0], [0.0, 4.0, 3.0]);
        two.extend(block([0.0, -4.0, -3.0], [5.0, 4.0, 3.0]));
        let joined = Stock::solid(origin, size, 0.1, &two).unwrap();
        near(&joined, 480.0, 0.03);
        assert_eq!(joined.ray(0, 100, 100).spans().len(), 1);
    }

    #[test]
    fn what_is_out_of_the_box_is_left_out() {
        let stock = Stock::solid(
            [0.0; 3],
            [10.0; 3],
            0.5,
            &block([-5.0, -5.0, -5.0], [5.0, 20.0, 5.0]),
        )
        .unwrap();
        assert!((stock.volume(1) - 5.0 * 5.0 * 25.0).abs() < 1.0);
        assert!((stock.volume(2) - 5.0 * 10.0 * 10.0).abs() < 1.0);
    }

    #[test]
    fn triangles_are_read_and_measured() {
        let triangles = read_triangles(&[0.0, 1.0, 2.0, 3.0, -4.0, 5.0, 6.0, 7.0, 8.0]).unwrap();
        assert_eq!(
            bounds(&triangles),
            Some(([0.0, -4.0, 2.0], [6.0, 11.0, 6.0]))
        );
        assert_eq!(bounds(&[]), None);
        assert!(read_triangles(&[0.0; 8]).is_err());
        assert!(read_triangles(&[f64::NAN; 9]).is_err());
    }
}
