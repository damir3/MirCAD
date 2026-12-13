//! One cell's outline as a region, counter-clockwise, at a centre.

use std::f64::consts::{FRAC_PI_6, PI};

use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::lattice::{CellShape, rotate};

/// The cell of `shape` and `size` at `centre`, turned by `angle` with its lattice.
///
/// A hexagon is `size` across flats with its flats facing the six lattice neighbours (vertices
/// at 30° + k·60° from the lattice's `a`), so the web between neighbouring flats is exactly
/// pitch − size. A square is `size` a side with its sides along the lattice. A circle has
/// diameter `size` and is two half arcs.
pub fn cell_region(shape: CellShape, size: f64, angle: f64, centre: Vec2) -> Region2 {
    let at = |v: Vec2| Vec2::new(centre.x + v.x, centre.y + v.y);
    let outer = match shape {
        CellShape::Hexagon => {
            let r = size / 3f64.sqrt();
            let pts: Vec<Vec2> = (0..6)
                .map(|k| {
                    let t = angle + FRAC_PI_6 + k as f64 * PI / 3.0;
                    at(Vec2::new(r * t.cos(), r * t.sin()))
                })
                .collect();
            Loop2::polygon(&pts)
        }
        CellShape::Square => {
            let h = size / 2.0;
            let pts: Vec<Vec2> = [(-h, -h), (h, -h), (h, h), (-h, h)]
                .into_iter()
                .map(|(x, y)| at(rotate(Vec2::new(x, y), angle)))
                .collect();
            Loop2::polygon(&pts)
        }
        CellShape::Circle => Loop2 {
            segs: [0.0, PI]
                .into_iter()
                .map(|start| Seg2::Arc {
                    center: centre,
                    radius: size / 2.0,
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

/// The radius of the circle round a cell: no point of it is farther from its centre.
pub fn circumradius(shape: CellShape, size: f64) -> f64 {
    match shape {
        CellShape::Hexagon => size / 3f64.sqrt(),
        CellShape::Square => size / 2f64.sqrt(),
        CellShape::Circle => size / 2.0,
    }
}

/// The exact area of one cell.
pub fn cell_area(shape: CellShape, size: f64) -> f64 {
    match shape {
        CellShape::Hexagon => size * size * 3f64.sqrt() / 2.0,
        CellShape::Square => size * size,
        CellShape::Circle => PI * size * size / 4.0,
    }
}

#[cfg(test)]
mod tests {
    use solidcore_ops::prism::region_area;

    use super::*;

    #[test]
    fn regions_have_their_areas_and_wind_counter_clockwise() {
        for shape in [CellShape::Hexagon, CellShape::Square, CellShape::Circle] {
            let region = cell_region(shape, 6.0, 0.4, Vec2::new(3.0, -2.0));
            let area = region_area(&region).unwrap();
            assert!(
                (area.value - cell_area(shape, 6.0)).abs() < 1e-9,
                "{shape:?}: {}",
                area.value
            );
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
}
