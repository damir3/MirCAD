//! Parallel passes over an area that lies open on all sides: the top of the stock.

use serde::Deserialize;

use crate::linking::{Writer, levels};
use crate::track::{Point2, Track, polyline};

use super::{Shared, Vertices};

#[derive(Deserialize)]
pub struct Face {
    /// The outline of what is to be made flat. It has no holes.
    area: Vertices,
    top: f64,
    bottom: f64,
    /// How far apart the passes are.
    stepover: f64,
    /// The direction of the passes, in degrees from X.
    angle: f64,
    /// Every pass goes the same way, with the material to the right of the tool.
    one_way: bool,
}

/// How far past the edge of the stock the tool clears it, in mm.
const CLEAR: f64 = 1.0;
/// How finely an arc of the area is looked at, in mm.
const SAMPLE: f64 = 0.25;

impl Face {
    pub fn plan(&self, shared: &Shared, out: &mut Writer) -> Result<(), String> {
        let (radius, flat) = (shared.tool.radius(), shared.tool.flat_radius());
        if flat <= 0.0 {
            return Err("Facing needs a tool with a flat end.".into());
        }
        if !(self.stepover > 0.0 && self.stepover <= 2.0 * flat + 1e-9) {
            return Err(
                "The passes must be closer together than the flat end of the tool is wide.".into(),
            );
        }
        let area = polyline(&self.area, true)
            .and_then(|line| Track::read(&line))
            .ok_or("There is nothing to face.")?;
        let (sin, cos) = self.angle.to_radians().sin_cos();
        // Passes go along u and follow each other along v.
        let turn = |[x, y]: Point2| [x * cos + y * sin, y * cos - x * sin];
        let back = |[u, v]: Point2| [u * cos - v * sin, u * sin + v * cos];
        let outline = outline(&area, turn);
        let (low, high) = span(outline.iter().map(|point| point[1]));
        let count = ((high - low) / self.stepover - 1e-6).ceil().max(1.0) as usize;
        let step = (high - low) / count as f64;
        let rows: Vec<[Point2; 2]> = (0..count)
            .filter_map(|index| {
                let v = low - flat + step * (index + 1) as f64;
                let (from, to) = strip(&outline, v - radius, v + radius)?;
                let reach = radius + CLEAR;
                Some([[from - reach, v], [to + reach, v]])
            })
            .collect();
        for z in levels(self.top, self.bottom, shared.stepdown) {
            for (index, &[left, right]) in rows.iter().enumerate() {
                let (from, to) = if self.one_way || index % 2 == 1 {
                    (right, left)
                } else {
                    (left, right)
                };
                let ([x, y], [end_x, end_y]) = (back(from), back(to));
                if index == 0 || self.one_way {
                    out.go([x, y], out.heights.approach(self.top));
                    out.line([x, y, z], out.feeds.plunge);
                } else {
                    // Both ends are past the edge of the stock, so the way over is in the air.
                    out.line([x, y, z], out.feeds.cut);
                }
                out.line([end_x, end_y, z], out.feeds.cut);
            }
        }
        Ok(())
    }
}

/// Points around the area, in the directions of the passes.
fn outline(area: &Track, turn: impl Fn(Point2) -> Point2) -> Vec<Point2> {
    area.pieces()
        .flat_map(|(_, piece)| {
            let count = match piece {
                crate::track::Piece::Line { .. } => 1,
                _ => (piece.length() / SAMPLE).ceil().max(8.0) as usize,
            };
            (0..count).map(move |index| piece.at(index as f64 / count as f64).0)
        })
        .map(turn)
        .collect()
}

fn span(values: impl Iterator<Item = f64>) -> (f64, f64) {
    values.fold((f64::INFINITY, f64::NEG_INFINITY), |(low, high), value| {
        (low.min(value), high.max(value))
    })
}

/// How far the area reaches along u between two places along v.
fn strip(outline: &[Point2], from: f64, to: f64) -> Option<(f64, f64)> {
    let mut reach = (f64::INFINITY, f64::NEG_INFINITY);
    let mut add = |u: f64| reach = (reach.0.min(u), reach.1.max(u));
    for (index, &a) in outline.iter().enumerate() {
        let b = outline[(index + 1) % outline.len()];
        if (from..=to).contains(&a[1]) {
            add(a[0]);
        }
        for edge in [from, to] {
            if (a[1] < edge) != (b[1] < edge) {
                add(a[0] + (b[0] - a[0]) * (edge - a[1]) / (b[1] - a[1]));
            }
        }
    }
    (reach.0 <= reach.1).then_some(reach)
}
