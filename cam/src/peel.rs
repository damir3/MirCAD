//! Clearing an area in layers, none thicker than the tool can take.
//!
//! The tool goes forward in short steps. Each step turns as far to the material as it can without
//! more of the tool's edge in the material than allowed, and never nearer to a wall than its radius.
//! What was cleared is kept as the distance to where the tool has been, so the edge of the material
//! is known much finer than the grid that holds it.

use std::collections::VecDeque;
use std::f64::consts::{FRAC_PI_2, PI, SQRT_2, TAU};

use crate::region::{Loop, Region, away, inside};
use crate::track::long;
use crate::track::{Point2, Track, distance};

/// How the tool gets to where a lane starts.
#[derive(Clone, Debug, PartialEq)]
pub enum Way {
    /// Down around a circle from the end of which the lane starts, in material all around.
    Helix { center: Point2, radius: f64 },
    /// From above: it is clear there.
    Over,
    /// At the same depth through these places: all of it is clear.
    Along(Vec<Point2>),
}

/// Places of the tool one after another, with cuts between them.
#[derive(Clone, Debug)]
pub struct Lane {
    pub way: Way,
    pub points: Vec<Point2>,
}

#[derive(Debug, Default)]
pub struct Peeled {
    pub lanes: Vec<Lane>,
    /// What the tool can reach but would have to cut with more of its edge than allowed, in mm².
    pub left: f64,
}

/// What an earlier tool has cleared.
pub struct Before {
    /// Where its middle could go.
    reach: Vec<Loop>,
    pub radius: f64,
    /// Where it went, when it did not go everywhere, and whether that is turned over the y axis.
    went: Vec<(Field, bool)>,
    /// The stock, when the region reaches out of it: around it everything is clear.
    stock: Option<Region>,
}

impl Before {
    /// No tool was there, but there is nothing around the stock.
    pub fn only_stock(stock: Region, radius: f64) -> Self {
        Self {
            reach: Vec::new(),
            radius,
            went: Vec::new(),
            stock: Some(stock),
        }
    }

    pub fn with_stock(self, stock: Region) -> Self {
        Self {
            stock: Some(stock),
            ..self
        }
    }

    /// A tool that went everywhere it could, `away` from the walls.
    pub fn everywhere(region: &Region, away: f64, radius: f64) -> Self {
        Self {
            reach: region.inset(away),
            radius,
            went: Vec::new(),
            stock: None,
        }
    }

    /// A tool that kept its load, and left what was too narrow for that. Of each pair of regions the
    /// second is the first as that tool had it, turned over the y axis if `turned`.
    pub fn in_layers(
        regions: &[(Region, Region)],
        turned: bool,
        limits: &Limits,
        before: Option<&Before>,
    ) -> Result<Self, String> {
        let mut result = Self {
            reach: Vec::new(),
            radius: limits.radius,
            went: Vec::new(),
            stock: None,
        };
        for (region, own) in regions {
            result.reach.extend(region.inset(limits.away));
            let went = peel_all(own, limits, before)?.1;
            result.went.extend(went.map(|field| (field, turned)));
        }
        Ok(result)
    }

    /// How far a place is from where the middle of the tool could go.
    fn could(&self, place: Point2) -> f64 {
        let reach = || self.reach.iter().map(|one| &one.track);
        if inside(reach(), place) {
            0.0
        } else {
            away(reach(), place)
        }
    }

    /// How far a place that the tool could clear but did not is from where its middle has been.
    fn missed(&self, place: Point2) -> Option<f64> {
        let (far, cell) = self
            .went
            .iter()
            .filter_map(|(field, turned)| {
                let side = if *turned { -1.0 } else { 1.0 };
                let place = [place[0] * side, place[1]];
                field
                    .covers_place(place)
                    .then(|| (field.far(place), field.cell))
            })
            .min_by(|a, b| a.0.total_cmp(&b.0))?;
        // Between the places of its grid the field is a little off.
        (far > self.radius + cell * 0.25 && self.could(place) <= self.radius).then_some(far)
    }

    /// How far a place is from the middle of the tool where it was the nearest: what is farther than
    /// its radius is still there.
    fn off(&self, place: Point2) -> f64 {
        let off = self.missed(place).unwrap_or_else(|| self.could(place));
        let Some(stock) = &self.stock else {
            return off;
        };
        let away = stock.clearance(place);
        off.min(self.radius + if stock.contains(place) { away } else { -away })
    }

    /// Whether a tool is all in the air beside the stock.
    fn beside(&self, place: Point2, radius: f64) -> bool {
        self.stock
            .as_ref()
            .is_some_and(|stock| !stock.contains(place) && stock.clearance(place) >= radius)
    }

    /// Whether another tool meets something that this one left.
    pub fn meets(&self, place: Point2, radius: f64) -> bool {
        self.could(place) > self.radius - radius + 0.01
            || !self.went.is_empty()
                && (self.missed(place).is_some()
                    || (0..32).any(|index| {
                        let (sin, cos) = (f64::from(index) * TAU / 16.0).sin_cos();
                        let far = if index < 16 { radius } else { radius * 0.5 };
                        self.missed([place[0] + far * cos, place[1] + far * sin])
                            .is_some()
                    }))
    }
}

pub struct Limits {
    pub radius: f64,
    /// From the walls to the middle of the tool.
    pub away: f64,
    /// The largest part of the tool's edge in the material, in radians.
    pub edge: f64,
}

/// All lengths are shares of the radius of the tool.
const GRID: f64 = 1.0 / 12.0;
const STEP: f64 = 0.085;
/// Cells of the grid between places where the tool may start.
const COARSE: usize = 2;
/// Cleared a little less than this far is still cleared.
const SLACK: f64 = 0.005;
/// The circle on which the tool goes down once more, where no way leads to.
const ROOM: f64 = 0.5;
/// How far the tool goes on without cutting before it looks for material elsewhere.
const IDLE: f64 = 1.5;
/// The sharpest turns in one step: to the material, and away from it.
const TURN_IN: f64 = 0.8;
const TURN_OUT: f64 = 2.6;
/// How far back along the edge of the material a lane may start, to begin at the end of it.
const BACK: f64 = 14.0;
/// The steps stay this much off the walls, in mm. The last way along them takes it.
const SKIN: f64 = 0.01;
const MOST_CELLS: f64 = 1.2e7;

#[derive(Clone, Copy)]
enum March {
    Cut,
    /// The other way along the edge of the material, without touching it.
    Retreat,
}

struct Field {
    origin: Point2,
    cell: f64,
    size: [usize; 2],
    radius: f64,
    /// How far each place is from where the tool has been, up to a little more than its radius.
    far: Vec<f32>,
    /// Places that the tool can clear.
    wanted: Vec<bool>,
    /// For each place of a coarser grid, how many wanted ones in the radius around it are not cleared.
    coarse: [usize; 2],
    covers: Vec<u32>,
    /// Where the middle of the tool may be.
    allowed: Vec<bool>,
    /// Starting here led nowhere.
    dead: Vec<bool>,
}

impl Field {
    fn new(
        region: &Region,
        loops: &[Loop],
        limits: &Limits,
        before: Option<&Before>,
    ) -> Result<Self, String> {
        let radius = limits.radius;
        let [low, high] = region.bounds();
        let span = [high[0] - low[0], high[1] - low[1]];
        let mut cell = radius * GRID;
        let cells = |cell: f64| (span[0] / cell + 8.0) * (span[1] / cell + 8.0);
        if cells(cell) > MOST_CELLS {
            cell = radius * GRID * 2.0;
        }
        if cells(cell) > MOST_CELLS {
            return Err("The pocket is too large for this tool.".into());
        }
        let origin = [low[0] - 3.0 * cell, low[1] - 3.0 * cell];
        let size = [0, 1].map(|axis| (span[axis] / cell).ceil() as usize + 7);
        let coarse = size.map(|count| count.div_ceil(COARSE));
        let cap = radius + 3.0 * cell;
        let mut field = Self {
            origin,
            cell,
            size,
            radius,
            far: vec![cap as f32; size[0] * size[1]],
            wanted: vec![false; size[0] * size[1]],
            coarse,
            covers: vec![0; coarse[0] * coarse[1]],
            allowed: vec![false; coarse[0] * coarse[1]],
            dead: vec![false; coarse[0] * coarse[1]],
        };
        let tracks = || loops.iter().map(|one| &one.track);
        // Only what the tool gets to: the corners stay.
        for row in 0..size[1] {
            for column in 0..size[0] {
                let at = row * size[0] + column;
                let place = field.place([column, row]);
                field.wanted[at] = (inside(tracks(), place)
                    || away(tracks(), place) < radius - 1.5 * cell)
                    && region.contains(place);
                if let Some(before) = before {
                    field.far[at] =
                        (before.off(place) - before.radius + radius).clamp(0.0, cap) as f32;
                }
            }
        }
        for at in 0..field.allowed.len() {
            let place = field.start(at);
            // Straight from one to the next, past a corner of a wall, the tool comes this much nearer.
            let step = COARSE as f64 * cell * SQRT_2;
            let spare = step * step / (8.0 * limits.away);
            field.allowed[at] =
                inside(tracks(), place) && region.clearance(place) >= limits.away + spare;
        }
        for row in 0..size[1] {
            for column in 0..size[0] {
                if field.left([column, row]) {
                    field.count([column, row], 1);
                }
            }
        }
        Ok(field)
    }

    fn place(&self, [column, row]: [usize; 2]) -> Point2 {
        [
            self.origin[0] + column as f64 * self.cell,
            self.origin[1] + row as f64 * self.cell,
        ]
    }

    fn start(&self, at: usize) -> Point2 {
        self.place([at % self.coarse[0] * COARSE, at / self.coarse[0] * COARSE])
    }

    fn nearest_start(&self, place: Point2) -> [i64; 2] {
        let step = self.cell * COARSE as f64;
        [0, 1].map(|axis| ((place[axis] - self.origin[axis]) / step).round() as i64)
    }

    fn start_at(&self, [column, row]: [i64; 2]) -> Option<usize> {
        let [columns, rows] = self.coarse.map(|count| count as i64);
        ((0..columns).contains(&column) && (0..rows).contains(&row))
            .then(|| (row * columns + column) as usize)
    }

    fn left(&self, [column, row]: [usize; 2]) -> bool {
        let at = row * self.size[0] + column;
        self.wanted[at] && f64::from(self.far[at]) > self.radius * (1.0 + SLACK)
    }

    /// Tell the starts around a place that it is there, or no more.
    fn count(&mut self, cell: [usize; 2], by: i32) {
        let place = self.place(cell);
        let reach = (self.radius / (self.cell * COARSE as f64)) as i64 + 1;
        let middle = self.nearest_start(place);
        for row in middle[1] - reach..=middle[1] + reach {
            for column in middle[0] - reach..=middle[0] + reach {
                if let Some(at) = self.start_at([column, row])
                    && distance(self.start(at), place) < self.radius
                {
                    self.covers[at] = self.covers[at].saturating_add_signed(by);
                    self.dead[at] = false;
                }
            }
        }
    }

    fn covers_place(&self, place: Point2) -> bool {
        (0..2).all(|axis| {
            let at = (place[axis] - self.origin[axis]) / self.cell;
            at >= 0.0 && at <= (self.size[axis] - 1) as f64
        })
    }

    /// How far a place is from where the tool has been.
    fn far(&self, place: Point2) -> f64 {
        let x = (place[0] - self.origin[0]) / self.cell;
        let y = (place[1] - self.origin[1]) / self.cell;
        let column = (x.max(0.0) as usize).min(self.size[0] - 2);
        let row = (y.max(0.0) as usize).min(self.size[1] - 2);
        let (u, v) = (x - column as f64, y - row as f64);
        let at = row * self.size[0] + column;
        let value = |at: usize| f64::from(self.far[at]);
        (value(at) * (1.0 - u) + value(at + 1) * u) * (1.0 - v)
            + (value(at + self.size[0]) * (1.0 - u) + value(at + self.size[0] + 1) * u) * v
    }

    /// The tool went straight from one place to another. Gives how many wanted places it cleared.
    fn clear(&mut self, from: Point2, to: Point2) -> usize {
        let reach = self.radius + 2.5 * self.cell;
        let range = [0, 1].map(|axis| {
            let low = (from[axis].min(to[axis]) - reach - self.origin[axis]) / self.cell;
            let high = (from[axis].max(to[axis]) + reach - self.origin[axis]) / self.cell;
            (low.max(0.0) as usize)..(high.max(0.0) as usize + 1).min(self.size[axis])
        });
        let along = [to[0] - from[0], to[1] - from[1]];
        let square = (along[0] * along[0] + along[1] * along[1]).max(1e-18);
        let mut cleared = 0;
        for row in range[1].clone() {
            let y = self.origin[1] + row as f64 * self.cell - from[1];
            for column in range[0].clone() {
                let x = self.origin[0] + column as f64 * self.cell - from[0];
                let t = ((x * along[0] + y * along[1]) / square).clamp(0.0, 1.0);
                let (x, y) = (x - along[0] * t, y - along[1] * t);
                let away = (x * x + y * y) as f32;
                let at = row * self.size[0] + column;
                if away < self.far[at] * self.far[at] {
                    let away = away.sqrt();
                    let before = self.left([column, row]);
                    self.far[at] = away;
                    if before && !self.left([column, row]) {
                        self.count([column, row], -1);
                        cleared += 1;
                    }
                }
            }
        }
        cleared
    }

    /// How much of the edge of the tool is in the material, in radians: within `half` of a direction.
    fn edge(&self, place: Point2, way: f64, half: f64) -> f64 {
        let count = (2.0 * half / 0.06).ceil() as usize;
        let step = 2.0 * half / count as f64;
        let limit = self.radius * (1.0 + SLACK);
        // Around the edge by turning a little each time.
        let (turn_sin, turn_cos) = step.sin_cos();
        let (mut sin, mut cos) = (way - half).sin_cos();
        let mut over = || {
            let at = [place[0] + self.radius * cos, place[1] + self.radius * sin];
            (sin, cos) = (
                sin * turn_cos + cos * turn_sin,
                cos * turn_cos - sin * turn_sin,
            );
            self.far(at) - limit
        };
        let mut sum = 0.0;
        let mut last = over();
        for _ in 0..count {
            let next = over();
            sum += if last > 0.0 && next > 0.0 {
                1.0
            } else if last > 0.0 {
                last / (last - next)
            } else if next > 0.0 {
                next / (next - last)
            } else {
                0.0
            };
            last = next;
        }
        sum * step
    }

    fn is_clear(&self, place: Point2) -> bool {
        self.edge(place, 0.0, PI) < 1e-6
    }

    /// Whether the tool can go straight from one place to another without cutting.
    fn sees(&self, from: Point2, to: Point2, walls: &Walls) -> bool {
        let length = distance(from, to);
        // Past a corner of a wall the places have to be near to each other.
        let all = |step: f64, fits: &dyn Fn(Point2) -> bool| {
            let count = (length / (self.radius * step)).ceil().max(1.0) as usize;
            (0..=count).all(|index| {
                let t = index as f64 / count as f64;
                fits([
                    from[0] + (to[0] - from[0]) * t,
                    from[1] + (to[1] - from[1]) * t,
                ])
            })
        };
        all(0.05, &|place| walls.allow(place)) && all(0.15, &|place| self.is_clear(place))
    }
}

struct Walls<'a> {
    region: &'a Region,
    away: f64,
}

impl Walls<'_> {
    /// Steps are shorter than the radius of the tool, so none of them gets through a wall.
    fn allow(&self, place: Point2) -> bool {
        self.region.clearance(place) >= self.away
    }
}

struct Peeler<'a> {
    field: Field,
    walls: Walls<'a>,
    limits: &'a Limits,
}

/// Clear a region. With nothing but material in it, the tool goes down around a helix first.
pub fn peel(region: &Region, limits: &Limits, before: Option<&Before>) -> Result<Peeled, String> {
    Ok(peel_all(region, limits, before)?.0)
}

/// Whether a track is in another one. Where the tool only just fits between two walls they touch, so
/// that a single place does not tell.
fn within(track: &Track, outer: &Track) -> bool {
    let length = track.length();
    let found = (0..9)
        .filter(|&index| inside([outer], track.at(length * f64::from(index) / 9.0).0))
        .count();
    found > 4
}

fn peel_all(
    region: &Region,
    limits: &Limits,
    before: Option<&Before>,
) -> Result<(Peeled, Option<Field>), String> {
    let loops = region.inset(limits.away);
    if loops.is_empty() {
        return Ok((Peeled::default(), None));
    }
    let field = Field::new(region, &loops, limits, before)?;
    let mut peeler = Peeler {
        field,
        walls: Walls {
            region,
            away: limits.away + SKIN,
        },
        limits,
    };
    let mut peeled = Peeled::default();
    // Each place that the tool cannot leave at its depth is done on its own.
    for outer in loops.iter().filter(|one| one.track.turns_left()) {
        let own: Vec<&Track> = std::iter::once(&outer.track)
            .chain(
                loops
                    .iter()
                    .filter(|one| !one.track.turns_left() && within(&one.track, &outer.track))
                    .map(|one| &one.track),
            )
            .collect();
        peeler.room(&own, before, &mut peeled.lanes);
    }
    let cells = (0..peeler.field.size[1])
        .flat_map(|row| (0..peeler.field.size[0]).map(move |column| [column, row]))
        .filter(|&cell| peeler.field.left(cell))
        .count();
    peeled.left = cells as f64 * peeler.field.cell.powi(2);
    Ok((peeled, Some(peeler.field)))
}

impl Peeler<'_> {
    fn step(&self) -> f64 {
        self.limits.radius * STEP
    }

    /// Clear what is connected, and go along its walls at the end.
    fn room(&mut self, loops: &[&Track], before: Option<&Before>, lanes: &mut Vec<Lane>) {
        let own: Vec<bool> = (0..self.field.allowed.len())
            .map(|at| self.field.allowed[at] && inside(loops.iter().copied(), self.field.start(at)))
            .collect();
        let mut place = None;
        if !(0..own.len()).any(|at| own[at] && self.field.covers[at] == 0) {
            let Some(lane) = self.enter(loops, &own, 0.1) else {
                return;
            };
            place = lane.points.last().copied();
            lanes.push(lane);
        } else if !(0..own.len()).any(|at| own[at] && self.field.covers[at] > 0) {
            return;
        }
        let first = lanes.len();
        loop {
            let Some((way, start)) = self.next(&own, place) else {
                // What lies behind a narrow place gets a way down of its own, if it is wide.
                let Some(lane) = self.enter(loops, &own, ROOM) else {
                    break;
                };
                place = lane.points.last().copied();
                lanes.push(lane);
                continue;
            };
            let found = self.field.start(start);
            let Some(heading) = self.beside(found) else {
                self.field.dead[start] = true;
                continue;
            };
            let back = self.march(found, heading + PI, March::Retreat).0;
            let from = back[back.len() - 1];
            let heading = match back.len() {
                1 => heading,
                count => toward(from, back[count - 2]),
            };
            let (mut points, mut cleared) = self.march(from, heading, March::Cut);
            let mut back = back;
            if cleared < 3 && back.len() > 1 {
                // The end of the edge may be where nothing can be done.
                back.truncate(1);
                let (again, more) =
                    self.march(found, self.beside(found).unwrap_or(heading), March::Cut);
                (points, cleared) = (again, more);
            }
            if cleared < 3 {
                self.field.dead[start] = true;
            }
            if points.len() < 2 {
                continue;
            }
            let way = match way {
                Way::Along(mut through) => {
                    through.extend(&back);
                    let through = self.straighten(&through);
                    Way::Along(through)
                }
                other => other,
            };
            place = points.last().copied();
            lanes.push(Lane { way, points });
            if lanes.len() - first > 20_000 {
                break;
            }
        }
        for track in loops {
            self.along(track, &own, before, &mut place, lanes);
        }
    }

    /// Down in the widest place in the material, around a circle of at least a share of the radius.
    fn enter(&mut self, loops: &[&Track], own: &[bool], least: f64) -> Option<Lane> {
        // From the walls themselves, as nothing else keeps the circle off them.
        let clearance = |place: Point2| self.walls.region.clearance(place) - self.limits.away;
        let (mut center, mut room) = (0..own.len())
            .filter(|&at| own[at])
            .map(|at| self.field.start(at))
            .filter(|&place| self.field.far(place) > self.limits.radius)
            .map(|place| (place, clearance(place)))
            .max_by(|a, b| a.1.total_cmp(&b.1))?;
        // Between the places of the grid.
        let mut reach = self.field.cell * COARSE as f64;
        while reach > 1e-3 {
            let better = (0..8)
                .map(|index| {
                    let (sin, cos) = (f64::from(index) * PI / 4.0).sin_cos();
                    [center[0] + reach * cos, center[1] + reach * sin]
                })
                .filter(|&place| inside(loops.iter().copied(), place))
                .map(|place| (place, clearance(place)))
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .filter(|best| best.1 > room);
            match better {
                Some(best) => (center, room) = best,
                None => reach /= 2.0,
            }
        }
        let radius = (room - SKIN).min(self.limits.radius * 0.9);
        if radius < self.limits.radius * least {
            return None;
        }
        let around: Vec<Point2> = (0..=48)
            .map(|index| {
                let (sin, cos) = (f64::from(index) * TAU / 48.0).sin_cos();
                [center[0] + radius * cos, center[1] + radius * sin]
            })
            .collect();
        for pair in around.windows(2) {
            self.field.clear(pair[0], pair[1]);
        }
        Some(Lane {
            way: Way::Helix { center, radius },
            points: vec![around[0]],
        })
    }

    /// The nearest clear place beside material, and how to get there.
    fn next(&self, own: &[bool], from: Option<Point2>) -> Option<(Way, usize)> {
        let field = &self.field;
        let clear = |at: usize| own[at] && field.covers[at] == 0;
        let around = |at: usize| {
            let (column, row) = ((at % field.coarse[0]) as i64, (at / field.coarse[0]) as i64);
            [
                (1, 0),
                (0, 1),
                (-1, 0),
                (0, -1),
                (1, 1),
                (-1, 1),
                (-1, -1),
                (1, -1),
            ]
            .into_iter()
            .filter_map(move |(x, y)| field.start_at([column + x, row + y]))
        };
        let beside = |at: usize| {
            clear(at)
                && !field.dead[at]
                && around(at).any(|next| own[next] && field.covers[next] > 0)
        };
        let mut came = vec![usize::MAX; own.len()];
        let mut queue = VecDeque::new();
        if let Some(from) = from {
            let [column, row] = field.nearest_start(from);
            let mut near: Vec<usize> = (-2..=2)
                .flat_map(|y| (-2..=2).map(move |x| [column + x, row + y]))
                .filter_map(|cell| field.start_at(cell))
                .filter(|&at| clear(at))
                .collect();
            near.sort_by(|&a, &b| {
                distance(field.start(a), from).total_cmp(&distance(field.start(b), from))
            });
            if let Some(&at) = near
                .iter()
                .find(|&&at| field.sees(from, field.start(at), &self.walls))
            {
                came[at] = at;
                queue.push_back(at);
            }
        }
        while let Some(at) = queue.pop_front() {
            if beside(at) {
                let mut through = vec![field.start(at)];
                let mut back = at;
                while came[back] != back {
                    back = came[back];
                    through.push(field.start(back));
                }
                through.extend(from);
                through.reverse();
                return Some((Way::Along(through), at));
            }
            for next in around(at) {
                if clear(next) && came[next] == usize::MAX {
                    came[next] = at;
                    queue.push_back(next);
                }
            }
        }
        // Cleared places that are not connected with this one.
        let from = from.unwrap_or(field.origin);
        (0..own.len())
            .filter(|&at| beside(at))
            .min_by(|&a, &b| {
                distance(field.start(a), from).total_cmp(&distance(field.start(b), from))
            })
            .map(|at| (Way::Over, at))
    }

    /// The direction along the edge of the material near a place, with the material to the right.
    fn beside(&self, place: Point2) -> Option<f64> {
        let field = &self.field;
        for reach in [1.15, 1.3, 1.6] {
            let (mut x, mut y) = (0.0, 0.0);
            for index in 0..72 {
                let (sin, cos) = (f64::from(index) * TAU / 72.0).sin_cos();
                let at = [
                    place[0] + field.radius * reach * cos,
                    place[1] + field.radius * reach * sin,
                ];
                if self.walls.region.contains(at) && field.far(at) > field.radius * (1.0 + SLACK) {
                    x += cos;
                    y += sin;
                }
            }
            if long(x, y) > 0.5 {
                return Some(y.atan2(x) + FRAC_PI_2);
            }
        }
        None
    }

    /// Go on step by step along the material, and give the way with how much it cleared.
    fn march(&mut self, from: Point2, heading: f64, mode: March) -> (Vec<Point2>, usize) {
        let radius = self.limits.radius;
        // Where the material is: to the right when cutting.
        let (side, most, half) = match mode {
            March::Cut => (-1.0, self.limits.edge, FRAC_PI_2 + 0.02),
            March::Retreat => (1.0, 0.03, PI),
        };
        let step = self.step();
        let idle = match mode {
            March::Cut => IDLE,
            March::Retreat => 0.6,
        } * radius;
        let mut points = vec![from];
        let (mut place, mut heading) = (from, heading);
        let (mut useful, mut quiet, mut length, mut cleared) = (1, 0.0, 0.0, 0);
        loop {
            let ahead = |turn: f64| {
                let (sin, cos) = (heading + side * turn).sin_cos();
                [place[0] + step * cos, place[1] + step * sin]
            };
            let fits = |turn: f64| {
                let next = ahead(turn);
                self.field.edge(next, heading + side * turn, half) <= most && self.walls.allow(next)
            };
            let Some(turn) = sharpest(fits) else { break };
            let next = ahead(turn);
            heading += side * turn;
            let edge = self.field.edge(next, heading, half);
            if matches!(mode, March::Cut) {
                cleared += self.field.clear(place, next);
            }
            points.push(next);
            place = next;
            length += step;
            if edge > 0.01 {
                useful = points.len();
                quiet = 0.0;
            } else {
                quiet += step;
            }
            if quiet > idle {
                break;
            }
            if matches!(mode, March::Retreat)
                && (length > BACK * radius
                    || (length > 2.0 * radius && distance(place, from) < 2.0 * step))
            {
                break;
            }
        }
        points.truncate(useful);
        (points, cleared)
    }

    /// Leave out places on a clear way that it does not need.
    fn straighten(&self, points: &[Point2]) -> Vec<Point2> {
        let mut result = vec![points[0]];
        let mut from = 0;
        while from + 1 < points.len() {
            let mut to = from + 1;
            // As far as it sees, tried in growing steps.
            let mut reach = 2;
            while from + reach < points.len()
                && self
                    .field
                    .sees(points[from], points[from + reach], &self.walls)
            {
                to = from + reach;
                reach *= 2;
            }
            let last = points.len() - 1;
            if to != last && self.field.sees(points[from], points[last], &self.walls) {
                to = last;
            }
            result.push(points[to]);
            from = to;
        }
        result
    }

    /// Once along a wall, which takes what the steps left on it. Where that is too much it stays.
    fn along(
        &mut self,
        track: &Track,
        own: &[bool],
        before: Option<&Before>,
        place: &mut Option<Point2>,
        lanes: &mut Vec<Lane>,
    ) {
        let length = track.length();
        let count = (length / self.step()).ceil().max(8.0) as usize;
        let at = |index: usize| track.at(length * index as f64 / count as f64);
        let easy: Vec<bool> = (0..count)
            .map(|index| {
                let (point, [x, y]) = at(index);
                !before.is_some_and(|before| before.beside(point, self.limits.radius))
                    && self.field.edge(point, y.atan2(x), FRAC_PI_2) <= self.limits.edge
            })
            .collect();
        // Parts one after the other, the first from where the tool comes out of a hard place.
        let start = (0..count).find(|&index| easy[index] && !easy[(index + count - 1) % count]);
        let mut spans: Vec<[usize; 2]> = Vec::new();
        match start {
            None if easy[0] => {
                let near = place.map_or(0, |place| {
                    (track.nearest(place).0 / length * count as f64) as usize
                });
                spans.push([near, near + count]);
            }
            None => return,
            Some(start) => {
                let mut index = start;
                while index < start + count {
                    if easy[index % count] {
                        let from = index;
                        while index < start + count && easy[index % count] {
                            index += 1;
                        }
                        if index - from > 2 {
                            spans.push([from, index - 1]);
                        }
                    }
                    index += 1;
                }
            }
        }
        for [from, to] in spans {
            let points: Vec<Point2> = (from..=to).map(|index| at(index % count).0).collect();
            let way = place
                .and_then(|place| self.path(place, points[0], own))
                .map_or(Way::Over, Way::Along);
            for pair in points.windows(2) {
                self.field.clear(pair[0], pair[1]);
            }
            *place = points.last().copied();
            lanes.push(Lane { way, points });
        }
    }

    /// A clear way at the same depth, if there is one.
    fn path(&self, from: Point2, to: Point2, own: &[bool]) -> Option<Vec<Point2>> {
        let field = &self.field;
        // The places along the walls are as near to them as the tool may come.
        let walls = Walls {
            region: self.walls.region,
            away: self.limits.away - 1e-3,
        };
        let near = |place: Point2| {
            let [column, row] = field.nearest_start(place);
            (-3..=3)
                .flat_map(|y| (-3..=3).map(move |x| [column + x, row + y]))
                .filter_map(|cell| field.start_at(cell))
                .filter(|&at| own[at] && field.covers[at] == 0)
                .filter(|&at| field.sees(place, field.start(at), &walls))
                .min_by(|&a, &b| {
                    distance(field.start(a), place).total_cmp(&distance(field.start(b), place))
                })
        };
        let (first, last) = (near(from)?, near(to)?);
        let mut came = vec![usize::MAX; own.len()];
        came[last] = last;
        let mut queue = VecDeque::from([last]);
        while let Some(at) = queue.pop_front() {
            if at == first {
                let mut through = vec![from, field.start(at)];
                let mut next = at;
                while came[next] != next {
                    next = came[next];
                    through.push(field.start(next));
                }
                through.push(to);
                return Some(self.straighten(&through));
            }
            let (column, row) = ((at % field.coarse[0]) as i64, (at / field.coarse[0]) as i64);
            for (x, y) in [(1, 0), (0, 1), (-1, 0), (0, -1)] {
                if let Some(next) = field.start_at([column + x, row + y])
                    && own[next]
                    && field.covers[next] == 0
                    && came[next] == usize::MAX
                {
                    came[next] = at;
                    queue.push_back(next);
                }
            }
        }
        None
    }
}

fn toward(from: Point2, to: Point2) -> f64 {
    (to[1] - from[1]).atan2(to[0] - from[0])
}

/// The sharpest turn to the material that fits, found from straight ahead on. Away from it is negative.
fn sharpest(fits: impl Fn(f64) -> bool) -> Option<f64> {
    let (mut good, mut bad);
    if fits(0.0) {
        (good, bad) = (0.0, None);
        let mut step = 0.05;
        while good < TURN_IN {
            let next = (good + step).min(TURN_IN);
            if !fits(next) {
                bad = Some(next);
                break;
            }
            good = next;
            step *= 1.6;
        }
    } else {
        let mut last = 0.0;
        let mut step = 0.05;
        loop {
            if last <= -TURN_OUT {
                return None;
            }
            let next = f64::max(last - step, -TURN_OUT);
            if fits(next) {
                (good, bad) = (next, Some(last));
                break;
            }
            last = next;
            step = f64::min(step * 1.5, 0.25);
        }
    }
    if let Some(mut bad) = bad.take() {
        for _ in 0..7 {
            let middle = (good + bad) / 2.0;
            if fits(middle) {
                good = middle;
            } else {
                bad = middle;
            }
        }
    }
    Some(good)
}
