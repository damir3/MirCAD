//! The part in the same rays as its stock: what a tool takes too much, and what it leaves.

use crate::stock::{ACROSS, Ray, Stock};
use crate::toolpath::Point;

/// How a place of the surface lies to the part, in steps that each have a color: 0 within the
/// tolerance, above it what is left, and below it what is cut too deep.
pub type Band = i8;
/// Where the darker of the two colors on either side starts, in tolerances. It is a little over five,
/// so that an allowance of just that has one color.
const FAR: f64 = 5.2;

pub struct Part {
    solid: Stock,
    tolerance: f64,
}

/// What no tool reached of the surface of the part.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Left {
    /// How much of the surface has material on it, and how much there is, in mm².
    pub area: f64,
    pub whole: f64,
    /// The most that lies on it, and where that is, in the coordinates of the program.
    pub thickness: f64,
    pub place: Point,
}

impl Part {
    /// A part inside the box of a stock.
    pub fn new(stock: &Stock, triangles: &[[Point; 3]], tolerance: f64) -> Result<Self, String> {
        if !(tolerance.is_finite() && tolerance > 0.0) {
            return Err("The tolerance must be greater than zero.".into());
        }
        Ok(Self {
            solid: stock.beside(triangles)?,
            tolerance,
        })
    }

    pub fn tolerance(&self) -> f64 {
        self.tolerance
    }

    pub(crate) fn ray(&self, axis: usize, u: usize, v: usize) -> &Ray {
        self.solid.ray(axis, u, v)
    }

    /// How far a place is out of the part, and below zero how deep in it. Nothing where no ray through
    /// the place meets the part. `place` is from the corner of the stock.
    pub(crate) fn off(&self, place: Point) -> Option<f64> {
        let near = [0, 1, 2].map(|axis| self.solid.nearest(axis, place[axis]));
        let off = self.off_along(place, near)?;
        if off >= -self.tolerance {
            return Some(off);
        }
        // Where a wall stands on a floor, the nearest ray along that may run below it and miss the wall.
        // The rays on the other side of the place tell.
        let other = [0, 1, 2].map(|axis| {
            let beside = if place[axis] > self.solid.place(axis, near[axis]) {
                near[axis] + 1
            } else {
                near[axis].saturating_sub(1)
            };
            beside.min(self.solid.count[axis] - 1)
        });
        (1..8)
            .filter_map(|corner| {
                let rays = [0, 1, 2].map(|axis| [near, other][corner >> axis & 1][axis]);
                self.off_along(place, rays)
            })
            .chain([off])
            .min_by(|a, b| a.abs().total_cmp(&b.abs()))
    }

    /// The same by the rays through one place of the grid.
    fn off_along(&self, place: Point, near: [usize; 3]) -> Option<f64> {
        let solid = &self.solid;
        let mut found: [Option<(f64, f64)>; 3] = [None; 3];
        for axis in 0..3 {
            let [u, v] = ACROSS[axis];
            let ends = solid.ray(axis, near[u], near[v]).spans().iter().flatten();
            let end = ends.min_by(|a, b| {
                let far = |at: f32| (f64::from(at) - place[axis]).abs();
                far(a.at).total_cmp(&far(b.at))
            });
            found[axis] = end.map(|end| {
                let mut way = [0.0; 3];
                way[u] = place[u] - solid.place(u, near[u]);
                way[v] = place[v] - solid.place(v, near[v]);
                way[axis] = place[axis] - f64::from(end.at);
                let normal = end.mark.normal();
                let gap = way.iter().map(|value| value * value).sum::<f64>().sqrt();
                let off = (0..3).map(|i| way[i] * f64::from(normal[i])).sum::<f64>();
                (gap, off)
            });
        }
        // The nearest surface counts. Beside an edge two are about as near, and the place may lie in one.
        let nearest = found
            .iter()
            .flatten()
            .map(|(gap, _)| *gap)
            .min_by(f64::total_cmp)?;
        let about = nearest + solid.step.into_iter().fold(0.0, f64::max);
        found
            .into_iter()
            .flatten()
            .filter(|(gap, _)| *gap <= about)
            .map(|(_, off)| off)
            .min_by(|a, b| a.abs().total_cmp(&b.abs()))
    }

    pub(crate) fn band(&self, place: Point) -> Band {
        let Some(off) = self.off(place) else {
            return 2;
        };
        let size = match off.abs() / self.tolerance {
            size if size > FAR => 2,
            size if size > 1.0 => 1,
            _ => 0,
        };
        if off < 0.0 { -size } else { size }
    }

    /// Where a stock still covers the part.
    pub fn left(&self, stock: &Stock) -> Left {
        let mut left = Left::default();
        for axis in 0..3 {
            let [u, v] = ACROSS[axis];
            let cell = stock.step[u] * stock.step[v];
            for j in 0..stock.count[v] {
                for i in 0..stock.count[u] {
                    let spans = self.ray(axis, i, j).spans();
                    for (index, span) in spans.iter().enumerate() {
                        // What is beyond the air beside the surface is the part again.
                        let air = [
                            index
                                .checked_sub(1)
                                .map(|before| span[0].at - spans[before][1].at),
                            spans.get(index + 1).map(|after| after[0].at - span[1].at),
                        ];
                        for ((end, outward), air) in span.iter().zip([-1.0, 1.0]).zip(air) {
                            let normal = end.mark.normal().map(|value| f64::from(value).abs());
                            // Each place of the surface is seen along the axis it faces most.
                            let faces = (1..3).fold(0, |most, other| {
                                if normal[other] > normal[most] {
                                    other
                                } else {
                                    most
                                }
                            });
                            if faces != axis {
                                continue;
                            }
                            let area = cell / normal[axis];
                            left.whole += area;
                            let at = f64::from(end.at);
                            let covered =
                                stock.ray(axis, i, j).spans().iter().find_map(|[a, b]| {
                                    let (low, high) = (f64::from(a.at), f64::from(b.at));
                                    let more = if outward > 0.0 { high - at } else { at - low };
                                    (low <= at + 1e-4 && high >= at - 1e-4).then_some(more)
                                });
                            let covered = covered
                                .unwrap_or(0.0)
                                .min(air.map_or(f64::INFINITY, f64::from));
                            let thickness = covered * normal[axis];
                            if thickness <= self.tolerance {
                                continue;
                            }
                            // Beside a wall, a ray may run up in what the tolerance leaves on it.
                            let mut middle = [0.0; 3];
                            middle[u] = self.solid.place(u, i);
                            middle[v] = self.solid.place(v, j);
                            middle[axis] = at + outward * covered / 2.0;
                            if thickness > 4.0 * self.tolerance
                                && self.off(middle).is_some_and(|off| off <= self.tolerance)
                            {
                                continue;
                            }
                            left.area += area;
                            if thickness > left.thickness {
                                let mut place = [0.0; 3];
                                place[u] = stock.place(u, i);
                                place[v] = stock.place(v, j);
                                place[axis] = at;
                                left.thickness = thickness;
                                left.place = stock.in_program(place);
                            }
                        }
                    }
                }
            }
        }
        left
    }
}

#[cfg(test)]
mod tests {
    use super::Part;
    use crate::solid::tests::{block, cylinder};
    use crate::stock::Stock;
    use crate::tool::Tool;

    const SIZE: [f64; 3] = [40.0, 30.0, 10.0];

    /// A block of 40 × 30 × 10 around a part with its middle at 20, 15.
    fn stock() -> Stock {
        Stock::block([0.0; 3], SIZE, 0.2).unwrap()
    }

    #[test]
    fn distances_are_square_to_the_surface() {
        let part = Part::new(&stock(), &block([10.0, 5.0, 0.0], [30.0, 25.0, 8.0]), 0.1).unwrap();
        for (place, expected) in [
            ([20.0, 15.0, 9.0], 1.0),
            ([20.0, 15.0, 8.0], 0.0),
            ([20.0, 15.0, 7.5], -0.5),
            ([9.0, 15.0, 4.0], 1.0),
            ([10.3, 15.0, 4.0], -0.3),
            // Beside an edge, near to one face and far from the other.
            ([10.01, 15.0, 7.0], -0.01),
            ([29.0, 15.0, 7.99], -0.01),
            ([30.0, 24.9, 8.0], 0.0),
        ] {
            let off = part.off(place).unwrap();
            assert!((off - expected).abs() < 0.002, "{place:?}: {off}");
        }
        assert_eq!(part.off([5.0, 2.0, 9.0]), None);
        let round = Part::new(&stock(), &cylinder([20.0, 15.0], 8.0, 0.0, 10.0), 0.1).unwrap();
        for degrees in [0.0_f64, 20.0, 45.0, 77.0, 190.0] {
            let (y, x) = degrees.to_radians().sin_cos();
            for (radius, expected) in [(9.0, 1.0), (8.0, 0.0), (7.2, -0.8)] {
                let off = round
                    .off([20.0 + radius * x, 15.0 + radius * y, 5.0])
                    .unwrap();
                assert!(
                    (off - expected).abs() < 0.03 + 0.05 * expected.abs(),
                    "{degrees}° at {radius}: {off}"
                );
            }
        }
    }

    /// A floor at the height of the rays, and a place that is a little in the wall on it.
    #[test]
    fn a_wall_is_found_from_its_foot() {
        let mut triangles = block([10.0, 5.0, 0.0], [30.0, 25.0, 8.0]);
        for height in [3.99, 4.0, 4.01, 4.09, 4.1, 4.11] {
            triangles.truncate(12);
            triangles.extend(block([2.0, 2.0, 0.0], [38.0, 28.0, height]));
            let part = Part::new(&stock(), &triangles, 0.1).unwrap();
            for place in [[10.01, 15.0, height], [20.0, 24.99, height]] {
                let off = part.off(place).unwrap();
                assert!(off.abs() < 0.02, "{place:?}: {off}");
            }
            let deep = part.off([11.0, 15.0, height]).unwrap();
            assert!((deep + 1.0).abs() < 0.02, "{deep}");
        }
    }

    #[test]
    fn places_are_sorted_by_the_tolerance() {
        let part = Part::new(&stock(), &block([10.0, 5.0, 0.0], [30.0, 25.0, 8.0]), 0.1).unwrap();
        for (height, band) in [
            (9.0, 2),
            (8.3, 1),
            (8.05, 0),
            (7.95, 0),
            (7.7, -1),
            (7.0, -2),
        ] {
            assert_eq!(part.band([20.0, 15.0, height]), band, "{height}");
        }
        assert_eq!(part.band([2.0, 2.0, 10.0]), 2);
        assert!(Part::new(&stock(), &[], 0.0).is_err());
    }

    /// A box of 20 × 20 × 8: its top and one of its sides are made, the rest is under the stock.
    #[test]
    fn what_is_left_is_measured() {
        let mut stock = stock();
        let part = Part::new(&stock, &block([10.0, 5.0, 0.0], [30.0, 25.0, 8.0]), 0.1).unwrap();
        let near = |found: f64, expected: f64| {
            assert!(
                (found - expected).abs() < 0.02 * expected.max(1.0),
                "{found} for {expected}"
            );
        };
        let left = part.left(&stock);
        near(left.whole, 2.0 * 400.0 + 4.0 * 160.0);
        // The bottom is that of the stock.
        near(left.area, 400.0 + 4.0 * 160.0);
        near(left.thickness, 10.0);
        let mill = Tool::flat(20.0).unwrap();
        for y in [5.0, 15.0, 25.0] {
            stock.cut(&mill, [-15.0, y, 8.0], [55.0, y, 8.0], 0);
        }
        near(part.left(&stock).area, 4.0 * 160.0);
        stock.cut(
            &Tool::flat(6.0).unwrap(),
            [7.0, -5.0, 0.0],
            [7.0, 35.0, 0.0],
            1,
        );
        let left = part.left(&stock);
        near(left.area, 3.0 * 160.0);
        near(left.thickness, 10.0);
    }

    /// A slot in the part that no tool came into is as thick as it is wide.
    #[test]
    fn what_is_left_ends_at_the_part() {
        let stock = stock();
        let mut slotted = block([0.0, 0.0, 0.0], [18.0, 30.0, 10.0]);
        slotted.extend(block([22.0, 0.0, 0.0], [40.0, 30.0, 10.0]));
        let left = Part::new(&stock, &slotted, 0.1).unwrap().left(&stock);
        assert!((left.thickness - 4.0).abs() < 1e-3, "{left:?}");
        assert!((left.area - 600.0).abs() < 1.0, "{left:?}");
    }

    /// What the tolerance leaves on a wall is no column of material on the floor beside it.
    #[test]
    fn a_skin_on_a_wall_is_not_left_on_the_floor() {
        for (skin, expected) in [(0.06, 0.0), (1.0, 1.0)] {
            let mut stock = stock();
            let wall = 10.07;
            let mut part = block([0.0; 3], [wall, 30.0, 10.0]);
            part.extend(block([wall, 0.0, 0.0], [40.0, 30.0, 4.0]));
            let part = Part::new(&stock, &part, 0.1).unwrap();
            let mill = Tool::flat(10.0).unwrap();
            let mut x = wall + skin + 5.0;
            while x < 46.0 {
                stock.cut(&mill, [x, -6.0, 4.0], [x, 36.0, 4.0], 0);
                x += 6.0;
            }
            let left = part.left(&stock);
            if expected == 0.0 {
                assert!(left.area < 1e-6, "{left:?}");
            } else {
                // On the wall it is as thick as it stands out, and on the floor as it is high.
                assert!((left.thickness - 6.0).abs() < 1e-3, "{left:?}");
                assert!((left.area - 30.0 * (6.0 + skin)).abs() < 12.0, "{left:?}");
            }
        }
    }

    /// Where a flat face passes from the part to what is beside it, the colors end at the edge.
    #[test]
    fn a_flat_surface_is_sorted_in_pieces() {
        let mut stock = stock();
        let part = Part::new(&stock, &block([10.0, 5.0, 0.0], [30.0, 25.0, 8.0]), 0.1).unwrap();
        let mill = Tool::flat(20.0).unwrap();
        for y in [5.0, 15.0, 25.0] {
            stock.cut(&mill, [-15.0, y, 8.0], [55.0, y, 8.0], 0);
        }
        let mut seen = [0.0; 2];
        for chunk in 0..stock.chunks()[0] * stock.chunks()[1] {
            let wide = stock.chunks()[0];
            let surface = stock.surface_beside([chunk % wide, chunk / wide], Some(&part));
            assert_eq!(surface.bands.len(), surface.operations.len());
            for triangle in surface.indices.as_chunks::<3>().0 {
                let at = triangle.map(|corner| {
                    let at = corner as usize * 3;
                    [0, 1, 2].map(|axis| f64::from(surface.positions[at + axis]))
                });
                if at.iter().any(|place| (place[2] - 8.0).abs() > 1e-3) {
                    continue;
                }
                let area = ((at[1][0] - at[0][0]) * (at[2][1] - at[0][1])
                    - (at[1][1] - at[0][1]) * (at[2][0] - at[0][0]))
                    / 2.0;
                let bands = triangle.map(|corner| surface.bands[corner as usize]);
                if bands == [0; 3] {
                    seen[0] += area;
                } else if bands == [2; 3] {
                    seen[1] += area;
                }
            }
        }
        assert!(
            (seen[0] - 400.0).abs() < 20.0 && (seen[1] - 800.0).abs() < 60.0,
            "{seen:?}"
        );
    }
}
