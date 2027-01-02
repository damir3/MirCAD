//! Straight passes beside each other that go up and down with the part.

use serde::Deserialize;

use crate::ground::Ground;
use crate::heights::{Sheet, thinned, trace};
use crate::linking::Writer;
use crate::toolpath::Point;
use crate::track::{Point2, distance};

use super::finish::{Finish, Finisher, away, spans};
use super::{Planned, Shared};

#[derive(Deserialize)]
pub struct Parallel {
    #[serde(flatten)]
    finish: Finish,
    /// How far the passes are apart, seen from above.
    stepover: f64,
    /// The direction of the passes, in degrees from X.
    angle: f64,
    one_way: bool,
}

const NOTHING: &str = "No tool from above touches anything here that is not too steep.";
const MOST_PASSES: f64 = 20_000.0;

/// Passes along one line, each as places over the part.
struct Line {
    aside: f64,
    passes: Vec<Vec<Point>>,
}

struct Mower<'a> {
    finisher: Finisher<'a>,
    /// Where there is something to do, and a stepover around it.
    wanted: Vec<bool>,
    sheet: Sheet,
    way: Point2,
    step: f64,
}

impl Parallel {
    pub fn plan(
        &self,
        shared: &Shared,
        ground: &Ground,
        part: &[[Point; 3]],
        out: &mut Writer,
        planned: &mut Planned,
    ) -> Result<(), String> {
        let finisher = Finisher::new(&self.finish, shared, ground, part)?;
        let radius = finisher.bit.radius();
        if !(self.stepover > 0.0 && self.stepover <= radius * 2.0) {
            return Err("The stepover must be above 0 and not more than the tool is wide.".into());
        }
        let (sin, cos) = self.angle.to_radians().sin_cos();
        let mut mower = Mower::new(finisher, self.stepover, [cos, sin]);
        // From the lowest line that has something to do to the highest.
        let asides: Vec<f64> = (0..mower.wanted.len())
            .filter(|&at| mower.wanted[at])
            .map(|at| {
                let [x, y] = mower.place(at);
                y * cos - x * sin
            })
            .collect();
        let low = asides.iter().copied().fold(f64::INFINITY, f64::min);
        let high = asides.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        if low > high {
            planned.note(NOTHING);
            return Ok(());
        }
        let count = ((high - low) / self.stepover).ceil().max(1.0);
        if count > MOST_PASSES {
            return Err("There are too many passes. Take a larger stepover.".into());
        }
        let start = (low + high - count * self.stepover) / 2.0;
        let mut lines: Vec<Line> = Vec::new();
        for index in 0..=count as usize {
            let line = mower.line(start + self.stepover * index as f64, None);
            if let Some(last) = lines.pop() {
                let mut between = Vec::new();
                mower.fill(&last, &line, 3, &mut between);
                lines.push(last);
                lines.extend(between);
            }
            lines.push(line);
        }
        mower.step = self.stepover;
        mower.write(lines, self.one_way, out);
        Ok(())
    }
}

impl<'a> Mower<'a> {
    fn new(finisher: Finisher<'a>, stepover: f64, way: Point2) -> Self {
        let radius = finisher.bit.radius();
        let ground = finisher.ground;
        let cell = stepover.clamp(radius * 0.05, radius * 0.25);
        let low = ground.low.map(|value| value - radius);
        let high = ground.high.map(|value| value + radius);
        let steepest = finisher.set.slope.to_radians().cos();
        let mut marked = Vec::new();
        let sheet = Sheet::new(low, high, cell, &|_| None);
        let [columns, rows] = sheet.size;
        for row in 0..rows {
            for column in 0..columns {
                let place = sheet.place([column, row]);
                marked.push(finisher.touch(place).is_some_and(|touch| {
                    touch.z >= finisher.set.bottom - 1e-6
                        && touch.normal[2] >= steepest - 1e-9
                        && finisher.wanted(&touch)
                }));
            }
        }
        // All around by a stepover, first along the rows and then across them.
        let reach = (stepover / sheet.cell).ceil() as i64;
        let mut wanted = vec![false; marked.len()];
        for row in 0..rows as i64 {
            for column in 0..columns as i64 {
                if !marked[(row * columns as i64 + column) as usize] {
                    continue;
                }
                for y in (row - reach).max(0)..=(row + reach).min(rows as i64 - 1) {
                    for x in (column - reach).max(0)..=(column + reach).min(columns as i64 - 1) {
                        if (x - column).pow(2) + (y - row).pow(2) <= reach * reach {
                            wanted[(y * columns as i64 + x) as usize] = true;
                        }
                    }
                }
            }
        }
        Self {
            finisher,
            wanted,
            sheet,
            way,
            step: stepover,
        }
    }

    fn place(&self, at: usize) -> Point2 {
        self.sheet
            .place([at % self.sheet.size[0], at / self.sheet.size[0]])
    }

    fn is_wanted(&self, place: Point2) -> bool {
        let index = [0, 1]
            .map(|axis| ((place[axis] - self.sheet.origin[axis]) / self.sheet.cell).round() as i64);
        (0..2).all(|axis| index[axis] >= 0 && index[axis] < self.sheet.size[axis] as i64)
            && self.wanted[index[1] as usize * self.sheet.size[0] + index[0] as usize]
    }

    /// The passes along a line. With lines on both sides, only where the ridge between them is high.
    fn line(&self, aside: f64, beside: Option<[&Line; 2]>) -> Line {
        let [cos, sin] = self.way;
        let corner = |x: usize, y: usize| {
            let place = self
                .sheet
                .place([x * self.sheet.size[0], y * self.sheet.size[1]]);
            place[0] * cos + place[1] * sin
        };
        let corners = [corner(0, 0), corner(1, 0), corner(0, 1), corner(1, 1)];
        let low = corners.iter().copied().fold(f64::INFINITY, f64::min);
        let high = corners.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let step = self.sheet.cell;
        let count = ((high - low) / step) as usize + 1;
        let at = |index: usize| {
            let along = low + step * index as f64;
            [along * cos - aside * sin, along * sin + aside * cos]
        };
        // Past an edge at the bottom the tool goes on at that height.
        let mut marked: Vec<bool> = (0..count)
            .map(|index| {
                let place = at(index);
                self.is_wanted(place)
                    && self.finisher.touch(place).is_some_and(|touch| {
                        beside.is_none_or(|lines| {
                            let far = lines
                                .iter()
                                .map(|line| self.away(line, touch.at))
                                .fold(f64::INFINITY, f64::min);
                            self.finisher.is_high(far)
                        })
                    })
            })
            .collect();
        if beside.is_some() {
            // Out to where the ridge is low for sure.
            let high = marked.clone();
            for (index, marked) in marked.iter_mut().enumerate() {
                let around = index.saturating_sub(2)..(index + 3).min(count);
                *marked = high[around].contains(&true) && self.finisher.touch(at(index)).is_some();
            }
        }
        let tolerance = self.finisher.set.tolerance * 0.5;
        let over = |place: Point2| self.finisher.height(place);
        let passes = spans(&marked)
            .into_iter()
            .filter(|[from, to]| to > from)
            .filter_map(|[from, to]| trace(at(from), at(to), step, tolerance, &over))
            .collect();
        Line { aside, passes }
    }

    /// How far a place of the part is from the middles of the balls along a line.
    fn away(&self, line: &Line, place: Point) -> f64 {
        let [cos, sin] = self.way;
        let along = |point: &Point| point[0] * cos + point[1] * sin;
        let reach = self.finisher.bit.corner;
        let here = along(&place);
        let mut best = f64::INFINITY;
        for pass in &line.passes {
            let from = pass.partition_point(|point| along(point) < here - reach);
            let to = pass.partition_point(|point| along(point) <= here + reach);
            let part: Vec<Point> = pass[from.saturating_sub(1)..(to + 1).min(pass.len())]
                .iter()
                .map(|&point| self.finisher.middle(point))
                .collect();
            best = best.min(away(&part, place));
        }
        best
    }

    /// More passes between two lines, where the ridge is too high.
    fn fill(&self, a: &Line, b: &Line, depth: usize, out: &mut Vec<Line>) {
        if depth == 0 || self.finisher.set.scallop.is_none() {
            return;
        }
        let line = self.line((a.aside + b.aside) / 2.0, Some([a, b]));
        if line.passes.is_empty() {
            return;
        }
        self.fill(a, &line, depth - 1, out);
        let at = out.len();
        self.fill(&line, b, depth - 1, out);
        out.insert(at, line);
    }

    /// One pass after the other, each time the nearest one.
    fn write(&self, lines: Vec<Line>, one_way: bool, out: &mut Writer) {
        let feed = out.feeds.cut;
        let near = (self.step * 3.0).min(self.finisher.bit.radius() * 2.0);
        let mut left: Vec<Vec<Vec<Point>>> = lines.into_iter().map(|line| line.passes).collect();
        let mut at = 0;
        loop {
            while left.first().is_some_and(Vec::is_empty) {
                left.remove(0);
                at = usize::max(at, 1) - 1;
            }
            if left.is_empty() {
                break;
            }
            let from = out.place().map(|[x, y, _]| [x, y]);
            let far = |pass: &Vec<Point>, end: bool| {
                let place = if end { pass[pass.len() - 1] } else { pass[0] };
                from.map_or(0.0, |from| distance(from, [place[0], place[1]]))
            };
            // Beside the last one, and if there is nothing, from the first line that has something.
            let mut best: Option<(f64, usize, usize, bool)> = None;
            for (index, line) in left
                .iter()
                .enumerate()
                .take(at + 9)
                .skip(at.saturating_sub(8))
            {
                for (number, pass) in line.iter().enumerate() {
                    for end in [false, true] {
                        if end && one_way {
                            continue;
                        }
                        let found = far(pass, end);
                        if best.is_none_or(|(known, ..)| found < known) {
                            best = Some((found, index, number, end));
                        }
                    }
                }
            }
            if best.is_none_or(|(found, ..)| found > near.max(self.step * 8.0)) {
                let first = &left[0];
                let number = (0..first.len())
                    .min_by(|&a, &b| far(&first[a], false).total_cmp(&far(&first[b], false)))
                    .unwrap_or(0);
                let found = far(&first[number], false);
                if best.is_none_or(|(known, ..)| found < known * 4.0) {
                    best = Some((found, 0, number, false));
                }
            }
            let Some((_, index, number, end)) = best else {
                break;
            };
            at = index;
            let mut pass = left[index].remove(number);
            if end {
                pass.reverse();
            }
            let pass = thinned(&pass, self.finisher.set.tolerance * 0.5);
            self.finisher
                .reach(pass[0], if one_way { 0.0 } else { near }, out);
            for &place in &pass[1..] {
                out.line(place, feed);
            }
        }
    }
}
