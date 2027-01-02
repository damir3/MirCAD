//! Lines and arcs in place of many points.

use std::f64::consts::{PI, TAU};

use crate::track::long;
use crate::track::{Piece, Point2, distance};

/// The circle through three places, unless they are nearly on a line.
fn circle(a: Point2, b: Point2, c: Point2) -> Option<(Point2, f64)> {
    let (bx, by, cx, cy) = (b[0] - a[0], b[1] - a[1], c[0] - a[0], c[1] - a[1]);
    let twice = 2.0 * (bx * cy - by * cx);
    if twice.abs() < 1e-9 {
        return None;
    }
    let (b2, c2) = (bx * bx + by * by, cx * cx + cy * cy);
    let (x, y) = ((cy * b2 - by * c2) / twice, (bx * c2 - cx * b2) / twice);
    let radius = long(x, y);
    (radius < 2e3).then_some(([a[0] + x, a[1] + y], radius))
}

fn line(points: &[Point2], tolerance: f64) -> Option<Piece> {
    let (from, to) = (points[0], points[points.len() - 1]);
    let length = distance(from, to);
    let fits = points.len() == 2
        || length > 1e-6
            && points[1..points.len() - 1].iter().all(|point| {
                let (x, y) = (point[0] - from[0], point[1] - from[1]);
                let (u, v) = ((to[0] - from[0]) / length, (to[1] - from[1]) / length);
                let along = x * u + y * v;
                (x * v - y * u).abs() <= tolerance && (-1e-9..=length + 1e-9).contains(&along)
            });
    fits.then_some(Piece::Line { from, to })
}

fn arc(points: &[Point2], tolerance: f64) -> Option<Piece> {
    if points.len() < 4 {
        return None;
    }
    let (from, to) = (points[0], points[points.len() - 1]);
    let (center, radius) = circle(from, points[points.len() / 2], to)?;
    let angle = |point: Point2| (point[1] - center[1]).atan2(point[0] - center[0]);
    let (mut sweep, mut way): (f64, f64) = (0.0, 0.0);
    for pair in points.windows(2) {
        if (distance(pair[1], center) - radius).abs() > tolerance {
            return None;
        }
        let turn = (angle(pair[1]) - angle(pair[0]) + PI).rem_euclid(TAU) - PI;
        // Between its points an arc is off the straight way by this much.
        if turn.abs() > 0.5 || turn * way < 0.0 || radius * turn * turn / 8.0 > tolerance {
            return None;
        }
        way = turn;
        sweep += turn;
    }
    (sweep.abs() <= PI).then_some(Piece::Arc {
        center,
        radius,
        start: angle(from),
        sweep,
    })
}

/// As few pieces as can be, each as long as it can be and at most `tolerance` mm from its points.
pub fn fit(points: &[Point2], tolerance: f64) -> Vec<Piece> {
    let mut points = points.to_vec();
    points.dedup_by(|a, b| distance(*a, *b) < 1e-6);
    let piece = |from: usize, to: usize| {
        let part = &points[from..=to];
        line(part, tolerance).or_else(|| arc(part, tolerance))
    };
    let mut result = Vec::new();
    let mut from = 0;
    while from + 1 < points.len() {
        let last = points.len() - 1;
        let (mut good, mut bad) = (from + 1, last + 1);
        let mut best = piece(from, good);
        // Three places are too few for an arc, and as many as may not be on a line.
        let mut reach = 3;
        while good < last {
            let to = (from + reach).min(last);
            match piece(from, to) {
                Some(found) => (good, best) = (to, Some(found)),
                None => {
                    bad = to;
                    break;
                }
            }
            reach *= 2;
        }
        while bad.saturating_sub(good) > 1 {
            let middle = (good + bad) / 2;
            match piece(from, middle) {
                Some(found) => (good, best) = (middle, Some(found)),
                None => bad = middle,
            }
        }
        result.extend(best);
        from = good;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::fit;
    use crate::track::{Piece, distance};

    #[test]
    fn finds_the_arcs_and_lines_in_points() {
        // 20 mm straight on, then half around a circle of radius 5, and back.
        let mut points: Vec<[f64; 2]> = (0..80)
            .map(|index| [f64::from(index) * 0.25, 0.0])
            .collect();
        points.extend((0..=60).map(|index| {
            let (sin, cos) = (f64::from(index) * std::f64::consts::PI / 60.0).sin_cos();
            [20.0 + 5.0 * sin, 5.0 - 5.0 * cos]
        }));
        points.extend((1..=80).map(|index| [20.0 - f64::from(index) * 0.25, 10.0]));
        let pieces = fit(&points, 0.004);
        assert!(pieces.len() <= 5, "{pieces:?}");
        assert!(pieces.iter().any(|piece| matches!(piece, Piece::Arc { radius, sweep, .. } if (radius - 5.0).abs() < 0.01 && *sweep > 2.5)));
        for pair in pieces.windows(2) {
            assert!(distance(pair[0].at(1.0).0, pair[1].at(0.0).0) < 1e-9);
        }
        for point in points {
            let off = pieces
                .iter()
                .map(|piece| piece.nearest(point).1)
                .fold(f64::INFINITY, f64::min);
            assert!(off < 0.005);
        }
    }
}
