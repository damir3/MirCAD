//! Plays a toolpath on a stock, forward and back.

use crate::compare::{Left, Part};
use crate::events::{Body, Checks, Event, Found};
use crate::solid::bounds;
use crate::stock::Stock;
use crate::surface::Surface;
use crate::toolpath::{Point, Toolpath};

/// How many copies of the stock to keep on the way. They share all that did not change between them.
pub(crate) const COPIES: usize = 48;
/// How many rays to look at between two copies, at first: about a tenth of a second of work.
const SPACING: usize = 4_000_000;
/// How many rays to have at most for the clamps.
const FIXTURE_RAYS: f64 = 1e6;

pub struct Simulation {
    path: Toolpath,
    stock: Stock,
    /// How many moves are done, and the part of the next one.
    place: (usize, f64),
    /// Copies of the stock before some of the moves, in order. The first is the whole stock.
    copies: Vec<(usize, Stock)>,
    spacing: usize,
    /// The rays looked at since the last copy.
    looked: usize,
    /// The change of each chunk that was last asked for.
    shown: Vec<u64>,
    /// What the path is checked against while it is played for the first time, if it is.
    checks: Option<Checks>,
}

impl Simulation {
    pub fn new(stock: Stock, path: Toolpath) -> Self {
        Self {
            path,
            shown: vec![0; stock.changes().len()],
            copies: vec![(0, stock.clone())],
            stock,
            place: (0, 0.0),
            spacing: SPACING,
            looked: 0,
            checks: None,
        }
    }

    /// Check the path against what is around it. `part` comes with a tolerance. To be called before
    /// anything is played, as each move is checked when it is played first.
    pub fn check(
        &mut self,
        bodies: Vec<Body>,
        part: Option<(&[[Point; 3]], f64)>,
        fixtures: &[[Point; 3]],
    ) -> Result<(), String> {
        if !bodies.is_empty() && bodies.len() != self.path.tools.len() {
            return Err("Each operation needs its tool.".into());
        }
        let part = part
            .map(|(triangles, tolerance)| Part::new(&self.stock, triangles, tolerance))
            .transpose()?;
        let step = self.stock.step.into_iter().fold(0.0, f64::max);
        let fixtures = bounds(fixtures)
            .map(|(low, size)| {
                // A little more around it, so that a flat face is not the end of the box.
                let low = low.map(|at| at - step);
                let size = size.map(|size| size + 2.0 * step);
                let area = size[0] * size[1] + size[0] * size[2] + size[1] * size[2];
                let step = step.max((area / FIXTURE_RAYS).sqrt());
                Stock::solid(low, size, step, fixtures)
            })
            .transpose()?;
        self.checks = Some(Checks {
            bodies,
            part,
            fixtures,
            ..Checks::default()
        });
        self.stock.touch_all();
        Ok(())
    }

    /// What went wrong in the moves that have been played so far.
    pub fn events(&self) -> &[Event] {
        self.checks.as_ref().map_or(&[], |checks| &checks.events)
    }

    /// What the stock still has on the part, as it is now.
    pub fn left(&self) -> Option<Left> {
        let part = self.checks.as_ref()?.part.as_ref()?;
        Some(part.left(&self.stock))
    }

    pub fn path(&self) -> &Toolpath {
        &self.path
    }

    pub fn stock(&self) -> &Stock {
        &self.stock
    }

    /// How many moves are done, with the part of the one that is not done yet.
    pub fn position(&self) -> f64 {
        self.place.0 as f64 + self.place.1
    }

    /// Where the tip of the tool is, once a move has started.
    pub fn tip(&self) -> Option<Point> {
        let (done, part) = self.place;
        let (index, part) = if part > 0.0 {
            (done, part)
        } else {
            (done.checked_sub(1)?, 1.0)
        };
        self.path.points(index, part, part).pop()
    }

    /// Go on or back towards a place among the moves. Stops after looking at about `work` rays.
    /// Returns whether it got there; if not, call it again.
    pub fn seek(&mut self, to: f64, work: usize) -> bool {
        let to = if to.is_nan() {
            0.0
        } else {
            to.clamp(0.0, self.path.moves.len() as f64)
        };
        let (last, part) = (to.floor() as usize, to.fract());
        if to < self.position() {
            self.go_back(last);
        } else if let Some((at, _)) = self.copies.last()
            && *at > self.place.0
            && *at <= last
        {
            // It was there before.
            self.go_back(last);
        }
        let mut looked = 0;
        while self.place.0 < last {
            if looked > 0 && looked >= work {
                return false;
            }
            looked = self.play(1.0).saturating_add(looked);
            self.place = (self.place.0 + 1, 0.0);
            self.keep();
        }
        if part > self.place.1 {
            self.play(part);
            self.place.1 = part;
        }
        true
    }

    /// Cut the next move from where the tool is up to a part of it.
    fn play(&mut self, to: f64) -> usize {
        let (index, from) = self.place;
        let operation = self.path.moves[index].operation;
        let tool = self.path.tools[usize::from(operation)];
        let points = self.path.points(index, from, to);
        let mut looked = 0;
        let checks = self
            .checks
            .as_mut()
            .filter(|checks| index >= checks.checked);
        if let Some(checks) = checks {
            let mut found = Found::default();
            let count = (points.len() - 1) as f64;
            let place = |piece: usize| from + (to - from) * piece as f64 / count;
            for (piece, pair) in points.windows(2).enumerate() {
                let ways = [pair[0], pair[1]];
                let watch = checks.watch(operation);
                let cut = self
                    .stock
                    .cut_watched(&tool, ways[0], ways[1], operation, Some(watch));
                let pieces = [place(piece), place(piece + 1)];
                looked += cut.looked;
                looked += checks.look(
                    (&tool, operation),
                    &self.stock,
                    ways,
                    pieces,
                    &cut,
                    &mut found,
                );
            }
            let rapid = self.path.moves[index].feed.is_none();
            let places = [from, to].map(|part| index as f64 + part);
            checks.keep(operation, rapid, places, &found);
            if to >= 1.0 {
                checks.checked = index + 1;
            }
        } else {
            for pair in points.windows(2) {
                looked += self.stock.cut(&tool, pair[0], pair[1], operation);
            }
        }
        self.looked += looked;
        looked
    }

    /// Take the last copy that is not after a move.
    fn go_back(&mut self, to: usize) {
        let after = self.copies.partition_point(|(at, _)| *at <= to);
        let (at, copy) = &self.copies[after.saturating_sub(1)];
        let mut stock = copy.clone();
        stock.count_from(&self.stock);
        self.stock = stock;
        self.place = (*at, 0.0);
        self.looked = 0;
    }

    fn keep(&mut self) {
        let done = self.place.0;
        if self.looked < self.spacing || self.copies.last().is_some_and(|(at, _)| *at >= done) {
            return;
        }
        self.looked = 0;
        self.copies.push((done, self.stock.clone()));
        if self.copies.len() > COPIES {
            let mut index = 0;
            self.copies.retain(|_| {
                index += 1;
                index % 2 == 1
            });
            self.spacing *= 2;
        }
    }

    /// The chunks that look different from when this was last asked, or all at first.
    pub fn changed(&mut self) -> Vec<u32> {
        let changes = self.stock.changes();
        let changed = (0..changes.len())
            .filter(|&chunk| changes[chunk] != self.shown[chunk])
            .map(|chunk| chunk as u32)
            .collect();
        self.shown.copy_from_slice(changes);
        changed
    }

    pub fn surface(&self, chunk: u32) -> Result<Surface, String> {
        let [x, y] = self.stock.chunks();
        let chunk = chunk as usize;
        if chunk >= x * y {
            return Err("There is no such chunk of the stock.".into());
        }
        let part = self.checks.as_ref().and_then(|checks| checks.part.as_ref());
        Ok(self.stock.surface_beside([chunk % x, chunk / x], part))
    }
}

#[cfg(test)]
mod tests {
    use super::{COPIES, Simulation};
    use crate::stock::Stock;
    use crate::tool::Tool;
    use crate::toolpath::{Move, Shape, Toolpath};

    /// Rows of a ball over a wavy surface, then a helix of a flat tool.
    fn simulation(spacing: usize) -> Simulation {
        let mut moves = Vec::new();
        let mut go = |to, shape, operation| {
            moves.push(Move {
                to,
                shape,
                feed: Some(800.0),
                operation,
            });
        };
        for row in 0..30 {
            for place in 0..=20 {
                let along = if row % 2 == 0 { place } else { 20 - place };
                let (x, y) = (f64::from(along) * 2.0, f64::from(row));
                go(
                    [x, y, 6.0 + (x * 0.3).sin() * (y * 0.2).cos()],
                    Shape::Line,
                    0,
                );
            }
        }
        go([26.0, 15.0, 12.0], Shape::Line, 1);
        for turn in 1..=10 {
            let shape = Shape::Arc {
                center: [20.0, 15.0],
                clockwise: false,
            };
            go([26.0, 15.0, 12.0 - f64::from(turn)], shape, 1);
        }
        let tools = vec![Tool::ball(4.0).unwrap(), Tool::flat(6.0).unwrap()];
        let stock = Stock::block([0.0; 3], [40.0, 30.0, 10.0], 0.25).unwrap();
        let mut simulation = Simulation::new(stock, Toolpath::new(tools, moves).unwrap());
        simulation.spacing = spacing;
        simulation
    }

    fn end(simulation: &Simulation) -> f64 {
        simulation.path.moves.len() as f64
    }

    fn volumes(simulation: &Simulation) -> [f64; 3] {
        [0, 1, 2].map(|axis| simulation.stock.volume(axis))
    }

    #[test]
    fn going_back_gives_the_same_stock() {
        let mut simulation = simulation(20_000);
        let all = end(&simulation);
        let places = [0.0, 1.0, 100.0, 333.0, 629.0, 635.0, all];
        let first = places.map(|place| {
            assert!(simulation.seek(place, usize::MAX));
            volumes(&simulation)
        });
        assert!(simulation.copies.len() > 5 && simulation.copies.len() <= COPIES);
        assert!(first.windows(2).all(|pair| pair[1][2] <= pair[0][2]));
        for index in [5, 2, 6, 0, 3, 1, 4, 6] {
            assert!(simulation.seek(places[index], usize::MAX));
            assert_eq!(volumes(&simulation), first[index], "at {}", places[index]);
        }
    }

    /// The helix: a ring as wide as the tool, and the block that it leaves inside.
    #[test]
    fn a_helix_bores_a_ring() {
        use std::f64::consts::PI;
        let mut simulation = simulation(20_000);
        simulation.path.moves.drain(..630);
        simulation.seek(f64::MAX, usize::MAX);
        let ring = PI * (9.0_f64.powi(2) - 3.0_f64.powi(2));
        // The first turn starts 2 mm above the stock. The last leaves half of its pitch, on average.
        let expected = ring * (8.0 - 0.5) + PI * 9.0 * 0.5;
        for volume in volumes(&simulation) {
            let gone = 12_000.0 - volume;
            assert!(
                (gone - expected).abs() < expected * 0.02,
                "{gone} for {expected}"
            );
        }
    }

    #[test]
    fn a_move_can_be_done_in_parts() {
        let mut whole = simulation(20_000);
        let mut parts = simulation(20_000);
        whole.seek(64.0, usize::MAX);
        for step in 0..=640 {
            parts.seek(f64::from(step) / 10.0, usize::MAX);
        }
        for (a, b) in volumes(&whole).into_iter().zip(volumes(&parts)) {
            assert!((a - b).abs() < 1.0, "{a} {b}");
        }
        assert_eq!(whole.tip(), parts.tip());
        parts.seek(0.5, usize::MAX);
        assert_eq!(parts.position(), 0.5);
        parts.seek(f64::NAN, usize::MAX);
        assert_eq!(parts.tip(), None);
    }

    #[test]
    fn stops_when_asked_to_work_little() {
        let mut simulation = simulation(20_000);
        let all = end(&simulation);
        let mut rounds = 0;
        while !simulation.seek(all, 50_000) {
            rounds += 1;
            assert!(rounds < 10_000);
        }
        assert!(rounds > 10, "{rounds}");
        let stock = volumes(&simulation);
        simulation.seek(0.0, 1);
        simulation.seek(all, usize::MAX);
        assert_eq!(volumes(&simulation), stock);
    }

    #[test]
    fn only_changed_chunks_are_asked_for() {
        let mut simulation = simulation(20_000);
        let all = simulation.changed().len();
        assert_eq!(all, 3 * 2);
        assert!(simulation.changed().is_empty());
        simulation.seek(3.0, usize::MAX);
        assert_eq!(simulation.changed(), [0]);
        simulation.seek(0.0, usize::MAX);
        assert_eq!(simulation.changed(), [0]);
        let all = end(&simulation);
        simulation.seek(all, usize::MAX);
        let shown = simulation.changed();
        assert_eq!(shown.len(), 6);
        // Each chunk that looks different after a jump back is among the changed ones.
        let before = (0..6)
            .map(|chunk| simulation.surface(chunk).unwrap().positions)
            .collect::<Vec<_>>();
        simulation.seek(500.0, usize::MAX);
        let changed = simulation.changed();
        for chunk in 0..6 {
            let same = simulation.surface(chunk).unwrap().positions == before[chunk as usize];
            assert!(same || changed.contains(&chunk), "{chunk}");
        }
        assert!(simulation.surface(6).is_err());
    }
}
