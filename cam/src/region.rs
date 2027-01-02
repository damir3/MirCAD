//! Areas in the plane with islands, and how far the middle of a tool may go in them.

use cavalier_contours::polyline::{PlineSource, PlineSourceMut, Polyline};
use cavalier_contours::shape_algorithms::{Shape, ShapeOffsetOptions};
use serde::Deserialize;

use crate::track::{Point2, Track, polyline};

/// Vertices of a path of lines and arcs: x, y and the bulge of the arc to the next one,
/// the tangent of a quarter of its angle, positive counterclockwise.
pub type Vertices = Vec<[f64; 3]>;

#[derive(Clone, Debug, Deserialize)]
pub struct Area {
    pub outer: Vertices,
    pub islands: Vec<Vertices>,
}

/// An area whose inside is to the left of all its borders.
pub struct Region {
    lines: Vec<Polyline<f64>>,
    borders: Vec<Track>,
}

/// A border that lies inside of a region at some distance from all of its own.
#[derive(Clone)]
pub struct Loop {
    pub line: Polyline<f64>,
    pub track: Track,
}

impl Region {
    /// `mirrored` turns it over the y axis.
    pub fn read(area: &Area, mirrored: bool) -> Option<Self> {
        let read = |vertices: &Vertices, left: bool| {
            let side = if mirrored { -1.0 } else { 1.0 };
            let vertices: Vec<_> = vertices
                .iter()
                .map(|&[x, y, bulge]| [x * side, y, bulge * side])
                .collect();
            let mut line = polyline(&vertices, true)?;
            if (line.area() > 0.0) != left {
                line.invert_direction_mut();
            }
            Some(line)
        };
        let mut lines = vec![read(&area.outer, true)?];
        lines.extend(area.islands.iter().filter_map(|island| read(island, false)));
        let borders = lines.iter().filter_map(Track::read).collect();
        Some(Self { lines, borders })
    }

    /// An area as it is, and its border this far out of it.
    pub fn around(outline: &Vertices, by: f64) -> Option<Vertices> {
        let out = Self::read(
            &Area {
                outer: outline.clone(),
                islands: Vec::new(),
            },
            false,
        )?;
        let lines = out.lines.into_iter().map(|mut line| {
            line.invert_direction_mut();
            line
        });
        let lines: Vec<_> = lines.collect();
        let borders: Vec<_> = lines.iter().filter_map(Track::read).collect();
        let found = offset(&lines, &borders, by).0;
        let largest = found
            .iter()
            .max_by(|a, b| a.line.area().abs().total_cmp(&b.line.area().abs()))?;
        Some(
            largest
                .line
                .iter_vertexes()
                .map(|vertex| [vertex.x, vertex.y, vertex.bulge])
                .collect(),
        )
    }

    /// Everything in it that is this far from its borders, as the borders of that.
    pub fn inset(&self, by: f64) -> Vec<Loop> {
        offset(&self.lines, &self.borders, by).0
    }

    /// How far a place is from the nearest border, inside or outside.
    pub fn clearance(&self, point: Point2) -> f64 {
        away(&self.borders, point)
    }

    pub fn contains(&self, point: Point2) -> bool {
        inside(&self.borders, point)
    }

    pub fn borders(&self) -> impl Iterator<Item = &Track> {
        self.borders.iter()
    }

    /// The lowest and the highest corner of the box around it.
    pub fn bounds(&self) -> [Point2; 2] {
        bounds(&self.borders[0])
    }
}

/// Everything to the left of closed lines and this far from all of them, and whether that is all of it.
///
/// Where two walls are just twice as far from each other, their offsets touch or leave nothing but a
/// point. Some of what comes out then goes through a wall, so all of it is checked, and a hair more
/// distance helps.
pub fn offset(lines: &[Polyline<f64>], borders: &[Track], by: f64) -> (Vec<Loop>, bool) {
    let mut found = Vec::new();
    for more in [3e-5, 2e-4, 1e-3, 3e-3, 8e-3] {
        let shape = Shape::from_plines(lines.iter().cloned())
            .parallel_offset(by + more, &ShapeOffsetOptions::new());
        found = shape
            .ccw_plines
            .into_iter()
            .chain(shape.cw_plines)
            .filter_map(|line| {
                let line = line.polyline;
                let track = Track::read(&line)?;
                Some(Loop { line, track })
            })
            .collect();
        let count = found.len();
        found.retain(|one| keeps_off(&one.track, borders, by));
        if found.len() == count {
            return (found, true);
        }
    }
    (found, false)
}

fn keeps_off(track: &Track, borders: &[Track], by: f64) -> bool {
    track.pieces().all(|(_, piece)| {
        // Near enough to each other to find each wall in between.
        let count = (piece.length() / (by * 0.5)).ceil().max(8.0) as usize;
        (0..=count).all(|index| away(borders, piece.at(index as f64 / count as f64).0) >= by - 1e-3)
    })
}

/// Whether a place lies within borders that have the inside to their left.
pub fn inside<'a>(borders: impl IntoIterator<Item = &'a Track>, point: Point2) -> bool {
    // Off the heights that corners usually have.
    let point = [point[0], point[1] + 1.234e-7];
    borders
        .into_iter()
        .map(|track| track.crossings(point))
        .sum::<usize>()
        % 2
        == 1
}

pub fn away<'a>(borders: impl IntoIterator<Item = &'a Track>, point: Point2) -> f64 {
    borders
        .into_iter()
        .map(|track| track.nearest(point).1)
        .fold(f64::INFINITY, f64::min)
}

pub fn bounds(track: &Track) -> [Point2; 2] {
    let mut result = [[f64::INFINITY; 2], [f64::NEG_INFINITY; 2]];
    for (_, piece) in track.pieces() {
        let [low, high] = piece.bounds();
        for axis in 0..2 {
            result[0][axis] = result[0][axis].min(low[axis]);
            result[1][axis] = result[1][axis].max(high[axis]);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{Area, Region};

    #[test]
    fn knows_what_is_inside() {
        // Given in the wrong directions, with a round island.
        let region = Region::read(
            &Area {
                outer: vec![
                    [0.0, 0.0, 0.0],
                    [0.0, 20.0, 0.0],
                    [30.0, 20.0, 0.0],
                    [30.0, 0.0, 0.0],
                ],
                islands: vec![vec![[10.0, 10.0, 1.0], [14.0, 10.0, 1.0]]],
            },
            false,
        )
        .unwrap();
        for (point, expected) in [
            ([5.0, 5.0], true),
            ([12.0, 10.0], false),
            ([9.0, 10.0], true),
            ([12.0, 12.5], true),
            ([12.0, 11.9], false),
            ([-1.0, 10.0], false),
            ([31.0, 0.0], false),
            ([5.0, 20.5], false),
        ] {
            assert_eq!(region.contains(point), expected, "{point:?}");
        }
        assert!((region.clearance([7.0, 10.0]) - 3.0).abs() < 1e-9);
        let loops = region.inset(3.0);
        assert_eq!(loops.len(), 2);
        assert!(loops[0].track.turns_left() && !loops[1].track.turns_left());
        assert!(region.inset(9.0).is_empty());
    }
}
