//! Where the heights of a tool over a part cross a level, as closed lines.

use crate::toolpath::Point;
use crate::track::long;
use crate::track::{Point2, distance};

/// Heights at the places of a grid. Nothing is below all.
pub struct Sheet {
    pub origin: Point2,
    pub cell: f64,
    pub size: [usize; 2],
    pub heights: Vec<f64>,
}

const NOTHING: f64 = f64::NEG_INFINITY;
const MOST_PLACES: f64 = 6e6;

impl Sheet {
    /// Measure everywhere in a box and a little around it.
    pub fn new(
        low: Point2,
        high: Point2,
        mut cell: f64,
        height: &dyn Fn(Point2) -> Option<f64>,
    ) -> Self {
        let span = [high[0] - low[0], high[1] - low[1]];
        let places = |cell: f64| (span[0] / cell + 5.0) * (span[1] / cell + 5.0);
        while places(cell) > MOST_PLACES {
            cell *= 1.25;
        }
        let size = [0, 1].map(|axis| (span[axis] / cell).ceil() as usize + 5);
        // Off the round numbers that parts usually have.
        let origin = [0, 1].map(|axis| low[axis] - cell * 2.0137);
        let mut sheet = Self {
            origin,
            cell,
            size,
            heights: Vec::with_capacity(size[0] * size[1]),
        };
        for row in 0..size[1] {
            for column in 0..size[0] {
                let border = row == 0 || column == 0 || row + 1 == size[1] || column + 1 == size[0];
                let found = if border {
                    None
                } else {
                    height(sheet.place([column, row]))
                };
                sheet.heights.push(found.unwrap_or(NOTHING));
            }
        }
        sheet
    }

    pub fn place(&self, [column, row]: [usize; 2]) -> Point2 {
        [
            self.origin[0] + column as f64 * self.cell,
            self.origin[1] + row as f64 * self.cell,
        ]
    }

    /// The borders of what is not above a level, with that to their left, as points that are at most
    /// `tolerance` off it. `height` is what the grid was made of.
    pub fn contours(
        &self,
        level: f64,
        tolerance: f64,
        height: &dyn Fn(Point2) -> Option<f64>,
    ) -> Vec<Vec<Point2>> {
        let high = |place: Point2| height(place).is_some_and(|z| z > level);
        let [columns, rows] = self.size;
        // Each side of a cell has a number: along x from a place, and along y.
        let side =
            |column: usize, row: usize, up: bool| (row * columns + column) * 2 + usize::from(up);
        let above = |column: usize, row: usize| self.heights[row * columns + column] > level;
        let mut next = std::collections::BTreeMap::new();
        for row in 0..rows - 1 {
            for column in 0..columns - 1 {
                let corners = [
                    above(column, row),
                    above(column + 1, row),
                    above(column + 1, row + 1),
                    above(column, row + 1),
                ];
                if corners == [corners[0]; 4] {
                    continue;
                }
                let sides = [
                    side(column, row, false),
                    side(column + 1, row, true),
                    side(column, row + 1, false),
                    side(column, row, true),
                ];
                // Around the cell counterclockwise, the line comes in where high turns to low.
                let turns: Vec<(usize, bool)> = (0..4)
                    .filter(|&at| corners[at] != corners[(at + 1) % 4])
                    .map(|at| (sides[at], corners[at]))
                    .collect();
                let mut link = |from: (usize, bool), to: (usize, bool)| {
                    let (start, end) = if from.1 { (to, from) } else { (from, to) };
                    next.insert(start.0, end.0);
                };
                if turns.len() == 2 {
                    link(turns[0], turns[1]);
                } else {
                    let place = self.place([column, row]);
                    let middle = high([place[0] + self.cell / 2.0, place[1] + self.cell / 2.0]);
                    // The corners that are as the middle are connected.
                    if middle == corners[0] {
                        link(turns[0], turns[1]);
                        link(turns[2], turns[3]);
                    } else {
                        link(turns[3], turns[0]);
                        link(turns[1], turns[2]);
                    }
                }
            }
        }
        let cross = |side: usize| {
            let (column, row) = (side / 2 % columns, side / 2 / columns);
            let a = self.place([column, row]);
            let (b, far) = if side % 2 == 1 {
                ([a[0], a[1] + self.cell], above(column, row + 1))
            } else {
                ([a[0] + self.cell, a[1]], above(column + 1, row))
            };
            if far {
                between(a, b, tolerance * 0.1, &high)
            } else {
                between(b, a, tolerance * 0.1, &high)
            }
        };
        let mut result = Vec::new();
        while let Some((&first, _)) = next.first_key_value() {
            let mut points = Vec::new();
            let mut at = first;
            while let Some(to) = next.remove(&at) {
                points.push(cross(at));
                at = to;
            }
            points.dedup_by(|a, b| distance(*a, *b) < 1e-7);
            if points.len() < 3 {
                continue;
            }
            let mut fine = Vec::with_capacity(points.len() * 2);
            for index in 0..points.len() {
                let (a, b) = (points[index], points[(index + 1) % points.len()]);
                fine.push(a);
                refine(a, b, tolerance, 7, &high, &mut fine);
            }
            result.push(fine);
        }
        result
    }
}

/// The last place that is not high on the way to one that is.
fn between(
    mut low: Point2,
    mut high: Point2,
    tolerance: f64,
    is_high: &dyn Fn(Point2) -> bool,
) -> Point2 {
    while distance(low, high) > tolerance {
        let middle = [(low[0] + high[0]) / 2.0, (low[1] + high[1]) / 2.0];
        if is_high(middle) {
            high = middle;
        } else {
            low = middle;
        }
    }
    low
}

/// Add the places between two of a line from which a straight line is too far.
fn refine(
    a: Point2,
    b: Point2,
    tolerance: f64,
    depth: usize,
    is_high: &dyn Fn(Point2) -> bool,
    out: &mut Vec<Point2>,
) {
    let length = distance(a, b);
    if depth == 0 || length < tolerance * 2.0 {
        return;
    }
    let middle = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
    let left = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
    let aside = |by: f64| [middle[0] + left[0] * by, middle[1] + left[1] * by];
    let high = is_high(middle);
    let way = if high { 1.0 } else { -1.0 };
    if is_high(aside(way * tolerance)) != high {
        return;
    }
    // In growing steps until it is crossed.
    let mut reach = tolerance * 2.0;
    let mut from = tolerance;
    while is_high(aside(way * reach)) == high {
        from = reach;
        reach *= 2.0;
        if reach > length * 2.0 {
            return;
        }
    }
    let (near, far) = (aside(way * from), aside(way * reach));
    let found = if high {
        between(far, near, tolerance * 0.1, is_high)
    } else {
        between(near, far, tolerance * 0.1, is_high)
    };
    refine(a, found, tolerance, depth - 1, is_high, out);
    out.push(found);
    refine(found, b, tolerance, depth - 1, is_high, out);
}

/// Places over a way from one to another so near to each other that straight lines between them are
/// at most `tolerance` off the heights. Both ends are in it. Nothing where the heights end.
pub fn trace(
    from: Point2,
    to: Point2,
    step: f64,
    tolerance: f64,
    height: &dyn Fn(Point2) -> Option<f64>,
) -> Option<Vec<Point>> {
    let over = |[x, y]: Point2| height([x, y]).map(|z| [x, y, z]);
    let count = (distance(from, to) / step).ceil().max(1.0) as usize;
    let mut result = vec![over(from)?];
    for index in 1..=count {
        let t = index as f64 / count as f64;
        let place = if index == count {
            to
        } else {
            [
                from[0] + (to[0] - from[0]) * t,
                from[1] + (to[1] - from[1]) * t,
            ]
        };
        let (a, b) = (result[result.len() - 1], over(place)?);
        fill(a, b, tolerance, 10, &over, &mut result)?;
        result.push(b);
    }
    Some(result)
}

fn fill(
    a: Point,
    b: Point,
    tolerance: f64,
    depth: usize,
    over: &dyn Fn(Point2) -> Option<Point>,
    out: &mut Vec<Point>,
) -> Option<()> {
    if depth == 0 {
        return Some(());
    }
    let middle = over([(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0])?;
    // How far the place is from the line, not how far above it.
    let (run, rise) = (long(b[0] - a[0], b[1] - a[1]), b[2] - a[2]);
    let off = (middle[2] - (a[2] + b[2]) / 2.0).abs() * run / long(run, rise).max(1e-12);
    if off <= tolerance || run < tolerance * 0.5 {
        return Some(());
    }
    fill(a, middle, tolerance, depth - 1, over, out)?;
    out.push(middle);
    fill(middle, b, tolerance, depth - 1, over, out)
}

/// Leave out the points that are no farther than the tolerance from the lines between the others.
pub fn thinned(points: &[Point], tolerance: f64) -> Vec<Point> {
    let mut keep = vec![false; points.len()];
    let mut open = vec![(0, points.len().saturating_sub(1))];
    while let Some((from, to)) = open.pop() {
        keep[from] = true;
        keep[to] = true;
        let (a, b) = (points[from], points[to]);
        let along = [0, 1, 2].map(|axis| b[axis] - a[axis]);
        let square: f64 = along.iter().map(|value| value * value).sum();
        let farthest = (from + 1..to)
            .map(|index| {
                let off = [0, 1, 2].map(|axis| points[index][axis] - a[axis]);
                let t = if square > 0.0 {
                    ((0..3).map(|axis| off[axis] * along[axis]).sum::<f64>() / square)
                        .clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let away = (0..3)
                    .map(|axis| (off[axis] - along[axis] * t).powi(2))
                    .sum::<f64>();
                (index, away)
            })
            .max_by(|a, b| a.1.total_cmp(&b.1));
        if let Some((index, away)) = farthest
            && away > tolerance * tolerance
        {
            open.push((from, index));
            open.push((index, to));
        }
    }
    points
        .iter()
        .zip(keep)
        .filter_map(|(&point, keep)| keep.then_some(point))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{Sheet, thinned, trace};

    fn area(points: &[[f64; 2]]) -> f64 {
        (0..points.len())
            .map(|index| {
                let (a, b) = (points[index], points[(index + 1) % points.len()]);
                (a[0] * b[1] - a[1] * b[0]) / 2.0
            })
            .sum()
    }

    #[test]
    fn follows_a_round_hill_and_a_square_tower() {
        // A cone beside a tower with upright walls.
        let height = |[x, y]: [f64; 2]| {
            let cone = 10.0 - x.hypot(y);
            let tower = (x - 20.3).abs() < 5.0 && (y - 0.2).abs() < 4.0;
            if tower {
                Some(12.0)
            } else {
                (cone > 0.0).then_some(cone)
            }
        };
        let sheet = Sheet::new([-10.0, -10.0], [26.0, 10.0], 0.7, &height);
        let found = sheet.contours(4.0, 0.005, &height);
        assert_eq!(found.len(), 2);
        // What is low is outside, so they go around clockwise.
        let mut areas: Vec<f64> = found.iter().map(|points| area(points)).collect();
        areas.sort_by(f64::total_cmp);
        assert!(
            (areas[0] + 36.0 * std::f64::consts::PI).abs() < 0.3,
            "{areas:?}"
        );
        assert!((areas[1] + 80.0).abs() < 0.1, "{areas:?}");
        for point in found.iter().flatten() {
            assert!(height(*point).is_none_or(|z| z <= 4.0), "{point:?}");
        }
    }

    #[test]
    fn traces_a_curve_with_few_lines() {
        let bow = |[x, _]: [f64; 2]| Some((100.0 - x * x).max(0.0).sqrt());
        let points = trace([-8.0, 0.0], [8.0, 0.0], 1.0, 0.005, &bow).unwrap();
        let thin = thinned(&points, 0.005);
        assert!(thin.len() < 45 && thin.len() > 15, "{}", thin.len());
        for pair in thin.windows(2) {
            for index in 0..=10 {
                let t = f64::from(index) / 10.0;
                let [x, _, z] =
                    [0, 1, 2].map(|axis| pair[0][axis] + (pair[1][axis] - pair[0][axis]) * t);
                assert!((x.hypot(z) - 10.0).abs() < 0.011, "{}", x.hypot(z));
            }
        }
    }
}
