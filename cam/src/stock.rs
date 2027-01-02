//! The stock as the lengths of rays that are inside it, along X, Y and Z.
//!
//! A ray knows where it enters and leaves the material exactly. Only what fits between rays is lost.
//! The rays are kept in tiles: those that no tool has touched share the stock as it was, and a copy
//! of the stock shares all tiles until one of the two changes.

use std::ops::Range;
use std::rc::Rc;

use crate::compare::Part;
use crate::sweep::Sweep;
use crate::tool::Tool;
use crate::toolpath::Point;

/// Rays along one side of a tile, and cells of the surface along one side of a chunk.
pub const TILE: usize = 64;

/// Where the first ray is, in parts of the distance between rays. Not one half: the sizes of parts
/// are round numbers, and a ray that lies in a face is neither inside nor outside.
const SHIFT: f64 = 0.5137;

/// The two other axes of a ray.
pub(crate) const ACROSS: [[usize; 2]; 3] = [[1, 2], [0, 2], [0, 1]];

/// Cuts thinner than this, in mm, take nothing away: they come from rounding.
const THIN: f32 = 1e-4;

/// The most rays a stock may have.
const MAX_RAYS: usize = 150_000_000;
/// How many rays to have at most when the distance is chosen here. At 24 bytes each this is 140 MB,
/// if the tools touch them all. The part that it is compared with takes as much again.
const GOOD_RAYS: f64 = 6e6;

/// Bodies that come nearer than this, in mm, only touch.
pub(crate) const TOUCH: f64 = 0.02;

/// Where a ray enters or leaves the material.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct End {
    pub at: f32,
    pub mark: Mark,
}

/// Which operation left a surface, and where it faces. Operation 0 is the stock itself.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Mark(u32);

impl Mark {
    const SCALE: f64 = 511.0;
    pub const STOCK: Self = Self(0);

    pub fn new(operation: u32, normal: [f64; 3]) -> Self {
        // The sphere folded into a square, as an octahedron.
        let [x, y, z] = normal;
        let size = x.abs() + y.abs() + z.abs();
        let (x, y) = (x / size, y / size);
        let sign = |value: f64| if value < 0.0 { -1.0 } else { 1.0 };
        let (x, y) = if z < 0.0 {
            ((1.0 - y.abs()) * sign(x), (1.0 - x.abs()) * sign(y))
        } else {
            (x, y)
        };
        let pack = |value: f64| (value * Self::SCALE + 512.5) as u32;
        Self(operation << 20 | pack(x) << 10 | pack(y))
    }

    pub fn operation(self) -> u32 {
        self.0 >> 20
    }

    pub fn normal(self) -> [f32; 3] {
        let part = |shift: u32| ((self.0 >> shift & 1023) as f32 - 512.0) / Self::SCALE as f32;
        let (x, y) = (part(10), part(0));
        let z = 1.0 - x.abs() - y.abs();
        let sign = |value: f32| if value < 0.0 { -1.0 } else { 1.0 };
        let (x, y) = if z < 0.0 {
            ((1.0 - y.abs()) * sign(x), (1.0 - x.abs()) * sign(y))
        } else {
            (x, y)
        };
        let length = (x * x + y * y + z * z).sqrt();
        [x / length, y / length, z / length]
    }
}

/// A length of a ray inside the material.
pub(crate) type Span = [End; 2];

#[derive(Clone, Debug)]
pub(crate) enum Ray {
    Empty,
    One(Span),
    Many(Vec<Span>),
}

impl Ray {
    pub fn spans(&self) -> &[Span] {
        match self {
            Self::Empty => &[],
            Self::One(span) => std::slice::from_ref(span),
            Self::Many(spans) => spans,
        }
    }

    /// Whether there is material between two places.
    fn meets(&self, from: f32, to: f32) -> bool {
        self.spans()
            .iter()
            .any(|[a, b]| from < b.at - THIN && to > a.at + THIN)
    }

    /// Take the material between two places away, where the two surfaces are left.
    fn cut(&mut self, from: End, to: End) {
        let missed = |[a, b]: &Span| from.at >= b.at - THIN || to.at <= a.at + THIN;
        // What is left of a span on either side.
        let left = |[a, b]: Span| {
            [
                (from.at > a.at + THIN).then_some([a, from]),
                (to.at < b.at - THIN).then_some([to, b]),
            ]
        };
        match self {
            Self::Empty => {}
            Self::One(span) if missed(span) => {}
            Self::One(span) => {
                *self = match left(*span) {
                    [None, None] => Self::Empty,
                    [Some(one), None] | [None, Some(one)] => Self::One(one),
                    [Some(a), Some(b)] => Self::Many(vec![a, b]),
                }
            }
            Self::Many(spans) => {
                let mut split = None;
                let mut index = 0;
                spans.retain_mut(|span| {
                    index += 1;
                    if missed(span) {
                        return true;
                    }
                    match left(*span) {
                        [None, None] => return false,
                        [Some(one), None] | [None, Some(one)] => *span = one,
                        [Some(a), Some(b)] => {
                            // Only a cut inside one span does this, so no other span goes.
                            *span = a;
                            split = Some((index, b));
                        }
                    }
                    true
                });
                if let Some((index, span)) = split {
                    spans.insert(index, span);
                }
                match spans[..] {
                    [] => *self = Self::Empty,
                    [span] => *self = Self::One(span),
                    _ => {}
                }
            }
        }
    }
}

type Tile = Vec<Ray>;

/// The most of something that was found, where, and at which part of the way.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Worst {
    pub amount: f64,
    /// From the corner of the stock.
    pub place: Point,
    pub when: f64,
}

/// Keep the greater of two.
pub(crate) fn worse(known: &mut Option<Worst>, next: Worst) {
    if known.is_none_or(|known| next.amount > known.amount) {
        *known = Some(next);
    }
}

/// What to look for while a tool cuts.
#[derive(Clone, Copy, Default)]
pub struct Watch<'a> {
    pub part: Option<&'a Part>,
    /// How far up from its tip the tool cuts.
    pub flutes: Option<f64>,
}

/// What a cut took.
#[derive(Clone, Copy, Debug, Default)]
pub struct Cut {
    /// How many rays it looked at.
    pub looked: usize,
    /// In mm³. Only counted for a cut that is watched, as all that follows.
    pub volume: f64,
    /// How far it went into the part.
    pub gouge: Option<Worst>,
    /// What only the tool above its flutes could take: the height over them, and how much it is, in mm³.
    pub bare: Option<Worst>,
    pub bare_volume: f64,
}

/// The rays along one axis.
#[derive(Clone)]
struct Rays {
    /// How many there are along the two other axes.
    count: [usize; 2],
    /// How many tiles there are along the first of them.
    wide: usize,
    tiles: Vec<Option<Rc<Tile>>>,
    /// A tile that no tool has touched.
    untouched: Rc<Tile>,
}

impl Rays {
    fn new(count: [usize; 2], whole: Ray) -> Self {
        Self {
            count,
            wide: count[0].div_ceil(TILE),
            tiles: vec![None; count[0].div_ceil(TILE) * count[1].div_ceil(TILE)],
            untouched: Rc::new(vec![whole; TILE * TILE]),
        }
    }

    fn place(&self, u: usize, v: usize) -> (usize, usize) {
        (v / TILE * self.wide + u / TILE, v % TILE * TILE + u % TILE)
    }

    fn get(&self, u: usize, v: usize) -> &Ray {
        let (tile, ray) = self.place(u, v);
        self.tiles[tile]
            .as_ref()
            .map_or(&self.untouched[ray], |tile| &tile[ray])
    }

    /// The rays of a row, by the pieces of it that lie in one tile, each with its first place.
    fn row(&self, along: Range<usize>, v: usize) -> impl Iterator<Item = (usize, &[Ray])> {
        let end = along.end;
        let mut next = along.start;
        std::iter::from_fn(move || {
            let start = next;
            if start >= end {
                return None;
            }
            next = ((start / TILE + 1) * TILE).min(end);
            let (tile, ray) = self.place(start, v);
            let rays = self.tiles[tile].as_ref().unwrap_or(&self.untouched);
            Some((start, &rays[ray..ray + next - start]))
        })
    }

    fn get_mut(&mut self, u: usize, v: usize) -> &mut Ray {
        let (tile, ray) = self.place(u, v);
        let tile = self.tiles[tile].get_or_insert_with(|| self.untouched.clone());
        &mut Rc::make_mut(tile)[ray]
    }
}

/// A copy takes little room until it or the stock that it was made of changes.
#[derive(Clone)]
pub struct Stock {
    origin: Point,
    size: Point,
    /// How many rays there are along each axis, and how far they are from each other.
    pub(crate) count: [usize; 3],
    pub(crate) step: Point,
    rays: [Rays; 3],
    /// When each chunk of the surface last changed.
    changed: Vec<u64>,
    clock: u64,
    /// Room for the cuts of a row: where, between which places, and what they leave.
    cuts: Vec<(usize, [f32; 2], [Mark; 2], f64)>,
}

impl Stock {
    /// A box between `origin` and `origin + size`, with rays at most `step` mm from each other.
    pub fn block(origin: Point, size: Point, step: f64) -> Result<Self, String> {
        if origin.iter().chain(&size).any(|value| !value.is_finite())
            || size.iter().any(|&value| value <= 0.0)
        {
            return Err("The stock needs a size greater than zero.".into());
        }
        if !(step.is_finite() && step > 0.0) {
            return Err("The simulation needs a distance between rays greater than zero.".into());
        }
        let count = size.map(|size| (size / step - 1e-9).ceil().max(1.0) as usize);
        let total = ACROSS
            .iter()
            .map(|&[u, v]| count[u].saturating_mul(count[v]))
            .fold(0, usize::saturating_add);
        if total > MAX_RAYS {
            return Err("The stock is too large for this distance between rays.".into());
        }
        let rays = [0, 1, 2].map(|axis| {
            let end = |at: f64, side: f64| {
                let mut normal = [0.0; 3];
                normal[axis] = side;
                End {
                    at: at as f32,
                    mark: Mark::new(0, normal),
                }
            };
            let [u, v] = ACROSS[axis];
            Rays::new(
                [count[u], count[v]],
                Ray::One([end(0.0, -1.0), end(size[axis], 1.0)]),
            )
        });
        let mut stock = Self {
            origin,
            size,
            count,
            step: [0, 1, 2].map(|axis| size[axis] / count[axis] as f64),
            rays,
            changed: Vec::new(),
            clock: 1,
            cuts: Vec::new(),
        };
        let [x, y] = stock.chunks();
        stock.changed = vec![1; x * y];
        Ok(stock)
    }

    /// A distance between rays that shows what the thinnest tool leaves, if memory allows it.
    pub fn good_step(size: Point, tools: &[Tool]) -> f64 {
        let thinnest = tools
            .iter()
            .map(|tool| tool.radius() * 2.0)
            .fold(6.0, f64::min);
        let area = ACROSS.iter().map(|&[u, v]| size[u] * size[v]).sum::<f64>();
        (thinnest / 30.0).max((area / GOOD_RAYS).sqrt())
    }

    pub fn origin(&self) -> Point {
        self.origin
    }

    /// A place from the corner of the stock, in the coordinates of the program.
    pub(crate) fn in_program(&self, place: Point) -> Point {
        [0, 1, 2].map(|axis| place[axis] + self.origin[axis])
    }

    /// Another solid in the same rays.
    pub(crate) fn beside(&self, triangles: &[[Point; 3]]) -> Result<Self, String> {
        let step = self.step.into_iter().fold(0.0, f64::max);
        let other = Self::solid(self.origin, self.size, step, triangles)?;
        if other.count != self.count {
            return Err("The part does not go by the rays of the stock.".into());
        }
        Ok(other)
    }

    /// Take everything away.
    pub(crate) fn clear(&mut self) {
        for rays in &mut self.rays {
            *rays = Rays::new(rays.count, Ray::Empty);
        }
    }

    pub(crate) fn set_ray(&mut self, axis: usize, [u, v]: [usize; 2], ray: Ray) {
        *self.rays[axis].get_mut(u, v) = ray;
    }

    /// The ray nearest to a place along an axis.
    pub(crate) fn nearest(&self, axis: usize, at: f64) -> usize {
        ((at / self.step[axis] - SHIFT + 0.5).floor().max(0.0) as usize).min(self.count[axis] - 1)
    }

    /// Draw everything again.
    pub(crate) fn touch_all(&mut self) {
        self.clock += 1;
        self.changed.fill(self.clock);
    }

    /// Chunks of the surface along X and Y. Each goes through the whole height.
    pub fn chunks(&self) -> [usize; 2] {
        [0, 1].map(|axis| (self.count[axis] + 1).div_ceil(TILE))
    }

    /// When each chunk last changed: a chunk with the same number looks the same, also in a copy.
    pub fn changes(&self) -> &[u64] {
        &self.changed
    }

    /// Goes on counting changes from a later stock, so that no number means two things.
    pub(crate) fn count_from(&mut self, later: &Self) {
        self.clock = self.clock.max(later.clock);
    }

    pub(crate) fn ray(&self, axis: usize, u: usize, v: usize) -> &Ray {
        self.rays[axis].get(u, v)
    }

    /// Where a ray is along an axis, from the corner of the stock.
    pub(crate) fn place(&self, axis: usize, index: usize) -> f64 {
        (index as f64 + SHIFT) * self.step[axis]
    }

    /// The rays between two places along an axis.
    pub(crate) fn between(&self, axis: usize, [lo, hi]: [f64; 2]) -> Range<usize> {
        let index = |at: f64| (at / self.step[axis] - SHIFT).clamp(-1.0, self.count[axis] as f64);
        let first = index(lo).ceil().max(0.0) as usize;
        first..((index(hi).floor() + 1.0) as usize).clamp(first, self.count[axis].max(first))
    }

    /// The volume by the rays along an axis, in mm³.
    pub fn volume(&self, axis: usize) -> f64 {
        let rays = &self.rays[axis];
        let length = |ray: &Ray| {
            ray.spans()
                .iter()
                .map(|[a, b]| f64::from(b.at) - f64::from(a.at))
                .sum::<f64>()
        };
        let mut total = 0.0;
        for v in 0..rays.count[1] {
            for u in 0..rays.count[0] {
                total += length(rays.get(u, v));
            }
        }
        let [u, v] = ACROSS[axis];
        total * self.step[u] * self.step[v]
    }

    /// Take away what a tool sweeps on a straight way, and mark the surface with the operation.
    /// Returns how many rays it looked at.
    pub fn cut(&mut self, tool: &Tool, from: Point, to: Point, operation: u16) -> usize {
        self.cut_watched(tool, from, to, operation, None).looked
    }

    /// As `cut`, and tell what it took.
    pub fn cut_watched(
        &mut self,
        tool: &Tool,
        from: Point,
        to: Point,
        operation: u16,
        watch: Option<Watch>,
    ) -> Cut {
        let mut cut = Cut::default();
        self.clock += 1;
        let local = |point: Point| [0, 1, 2].map(|axis| point[axis] - self.origin[axis]);
        let sweep = Sweep::new(tool, local(from), local(to));
        let operation = u32::from(operation) + 1;
        let radius = tool.radius();
        let (xs, ys) = (
            self.between(0, sweep.range(0, radius)),
            self.between(1, sweep.range(1, radius)),
        );
        let low = sweep.range(2, 0.0)[0];
        cut.looked = xs.len() * ys.len();
        // What is higher at a place than this was never beside the flutes.
        let flutes = watch
            .and_then(|watch| watch.flutes)
            .map_or(f64::INFINITY, |flutes| {
                from[2].max(to[2]) - self.origin[2] + flutes
            });
        for j in ys {
            let y = self.place(1, j);
            for i in xs.clone() {
                if !self.rays[2].get(i, j).meets(low as f32, f32::INFINITY) {
                    continue;
                }
                let x = self.place(0, i);
                let Some(hit) = sweep.floor(x, y) else {
                    continue;
                };
                let ends = [snapped(hit.at), f32::INFINITY];
                if self.rays[2].get(i, j).meets(ends[0], ends[1]) {
                    let normal = sweep.floor_normal(x, y, hit.when);
                    if let Some(watch) = watch {
                        self.weigh([i, j], ends[0], flutes, hit.when, &mut cut);
                        self.look(2, [i, j], ends, hit.when, watch, &mut cut);
                    }
                    self.take(2, [i, j], ends, [Mark::new(operation, normal), Mark::STOCK]);
                }
            }
        }
        for k in self.between(2, [low, self.size[2]]) {
            let z = self.place(2, k);
            let reach = sweep.reach(z);
            for axis in 0..2 {
                let along = self.between(1 - axis, sweep.range(1 - axis, reach));
                let [first, last] = sweep.range(axis, reach).map(|at| at as f32);
                cut.looked += along.len();
                let Some(level) = sweep.level(axis, z) else {
                    continue;
                };
                // Look at a whole row first, as a change may need a tile of its own.
                let mut cuts = std::mem::take(&mut self.cuts);
                for (start, row) in self.rays[axis].row(along, k) {
                    for (u, ray) in (start..).zip(row) {
                        if !ray.meets(first, last) {
                            continue;
                        }
                        let across = self.place(1 - axis, u);
                        let Some([from, to]) = level.sides(across) else {
                            continue;
                        };
                        let ends = [snapped(from.at), snapped(to.at)];
                        if ends[0] < ends[1] && ray.meets(ends[0], ends[1]) {
                            let marks = [(1.0, from), (-1.0, to)].map(|(sign, hit)| {
                                Mark::new(operation, level.normal(across, sign, hit.when))
                            });
                            cuts.push((u, ends, marks, from.when));
                        }
                    }
                }
                for (u, ends, marks, when) in cuts.drain(..) {
                    if let Some(watch) = watch {
                        self.look(axis, [u, k], ends, when, watch, &mut cut);
                    }
                    self.take(axis, [u, k], ends, marks);
                }
                self.cuts = cuts;
            }
        }
        cut.volume *= self.step[0] * self.step[1];
        cut.bare_volume *= self.step[0] * self.step[1];
        cut
    }

    /// Count what goes of a ray along Z from a height up.
    fn weigh(&self, [i, j]: [usize; 2], from: f32, flutes: f64, when: f64, cut: &mut Cut) {
        for [a, b] in self.rays[2].get(i, j).spans() {
            let (low, high) = (f64::from(a.at.max(from)), f64::from(b.at));
            if high <= low {
                continue;
            }
            cut.volume += high - low;
            if high > flutes {
                cut.bare_volume += high - flutes.max(low);
                worse(
                    &mut cut.bare,
                    Worst {
                        amount: high - flutes,
                        place: [self.place(0, i), self.place(1, j), high],
                        when,
                    },
                );
            }
        }
    }

    /// Find what a cut of a ray takes of the part.
    fn look(
        &self,
        axis: usize,
        [u, v]: [usize; 2],
        ends: [f32; 2],
        when: f64,
        watch: Watch,
        cut: &mut Cut,
    ) {
        let Some(part) = watch.part else {
            return;
        };
        let limit = part.tolerance() as f32;
        for [a, b] in self.rays[axis].get(u, v).spans() {
            let (low, high) = (a.at.max(ends[0]), b.at.min(ends[1]));
            for [first, last] in part.ray(axis, u, v).spans() {
                let (low, high) = (low.max(first.at), high.min(last.at));
                if high <= low {
                    continue;
                }
                let deepest = ((first.at + last.at) / 2.0).clamp(low, high);
                if (deepest - first.at).min(last.at - deepest) <= limit {
                    continue;
                }
                // Along this ray it may look deep and still be near to a wall beside it.
                let mut place = [0.0; 3];
                let [x, y] = ACROSS[axis];
                place[x] = self.place(x, u);
                place[y] = self.place(y, v);
                place[axis] = f64::from(deepest);
                let amount = -part.off(place).unwrap_or(0.0);
                if amount > part.tolerance() {
                    worse(
                        &mut cut.gouge,
                        Worst {
                            amount,
                            place,
                            when,
                        },
                    );
                }
            }
        }
    }

    /// How deep the material reaches into what a tool sweeps, without cutting it.
    pub fn meets(&self, tool: &Tool, from: Point, to: Point, cut: &mut usize) -> Option<Worst> {
        let local = |point: Point| [0, 1, 2].map(|axis| point[axis] - self.origin[axis]);
        let sweep = Sweep::new(tool, local(from), local(to));
        if sweep.range(2, 0.0)[0] >= self.size[2] {
            return None;
        }
        let [xs, ys] = [0, 1].map(|axis| self.between(axis, sweep.range(axis, tool.radius())));
        *cut += xs.len() * ys.len();
        let mut found = None;
        for j in ys {
            let y = self.place(1, j);
            for i in xs.clone() {
                let Some([_, top]) = self.rays[2].get(i, j).spans().last() else {
                    continue;
                };
                let x = self.place(0, i);
                let Some(hit) = sweep.floor(x, y) else {
                    continue;
                };
                let amount = f64::from(top.at) - hit.at;
                if amount > TOUCH {
                    worse(
                        &mut found,
                        Worst {
                            amount,
                            place: [x, y, hit.at.max(0.0)],
                            when: hit.when,
                        },
                    );
                }
            }
        }
        found
    }

    /// Cut a ray between two places.
    fn take(&mut self, axis: usize, [u, v]: [usize; 2], ends: [f32; 2], marks: [Mark; 2]) {
        let [from, to] = [0, 1].map(|end| End {
            at: ends[end],
            mark: marks[end],
        });
        self.rays[axis].get_mut(u, v).cut(from, to);
        if axis == 2 {
            self.touch([u, v]);
            return;
        }
        // Rays along Z see what goes between the two ends.
        for at in ends {
            let along = (f64::from(at) / self.step[axis] - SHIFT).floor();
            let along = along.clamp(0.0, (self.count[axis] - 1) as f64) as usize;
            self.touch(if axis == 0 { [along, u] } else { [u, along] });
        }
    }

    /// Mark the chunks that a change beside a ray along Z can show in.
    fn touch(&mut self, place: [usize; 2]) {
        let chunks = self.chunks();
        let [xs, ys] = [0, 1].map(|axis| {
            let last = (place[axis] + 3) / TILE;
            place[axis] / TILE..=last.min(chunks[axis] - 1)
        });
        for y in ys {
            for x in xs.clone() {
                self.changed[y * chunks[0] + x] = self.clock;
            }
        }
    }
}

/// Places are kept in steps of 1/16384 mm, so that a flat face is flat.
pub(crate) fn snapped(at: f64) -> f32 {
    const GRID: f64 = 16384.0;
    // WebAssembly has an instruction for floor, and none for round.
    ((at * GRID + 0.5).floor() / GRID) as f32
}

#[cfg(test)]
mod tests {
    use super::{End, Mark, Ray, Stock};
    use crate::tool::Tool;
    use crate::toolpath::Point;
    use std::f64::consts::PI;

    fn block(step: f64) -> Stock {
        Stock::block([-20.0, -15.0, -10.0], [40.0, 30.0, 10.0], step).unwrap()
    }

    /// Random cuts of one ray, against a list of small pieces that are either there or gone.
    #[test]
    fn cuts_of_a_ray_leave_the_right_pieces() {
        let end = |at: u32| End {
            at: at as f32,
            mark: Mark::STOCK,
        };
        let mut seed = 7_u32;
        let mut random = |below: u32| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 16) % below
        };
        for _ in 0..200 {
            let mut ray = Ray::One([end(0), end(100)]);
            let mut pieces = [true; 100];
            for _ in 0..30 {
                let from = random(100);
                let to = from + 1 + random(12);
                ray.cut(end(from), end(to));
                pieces[from as usize..(to as usize).min(100)].fill(false);
                let found = (0..100).map(|at| {
                    let middle = at as f32 + 0.5;
                    ray.spans()
                        .iter()
                        .any(|[a, b]| a.at < middle && b.at > middle)
                });
                assert!(found.eq(pieces));
                assert!(
                    ray.spans()
                        .windows(2)
                        .all(|pair| pair[0][1].at < pair[1][0].at)
                );
                assert!(!matches!(&ray, Ray::Many(spans) if spans.len() < 2));
            }
        }
    }

    /// What is gone, by the rays along each axis.
    fn gone(stock: &Stock) -> [f64; 3] {
        [0, 1, 2].map(|axis| 12_000.0 - stock.volume(axis))
    }

    fn assert_gone(stock: &Stock, expected: f64, within: f64, what: &str) {
        for (axis, gone) in gone(stock).into_iter().enumerate() {
            assert!(
                (gone - expected).abs() < expected * within,
                "{what}, rays along {axis}: {gone} for {expected}"
            );
        }
    }

    #[test]
    fn marks_keep_the_operation_and_the_normal() {
        for normal in [
            [0.0, 0.0, 1.0],
            [0.0, 0.0, -1.0],
            [1.0, 0.0, 0.0],
            [0.0, -1.0, 0.0],
            [0.6, 0.0, 0.8],
            [-0.48, 0.64, -0.6],
        ] {
            let mark = Mark::new(4095, normal);
            assert_eq!(mark.operation(), 4095);
            for (found, expected) in mark.normal().into_iter().zip(normal) {
                let slack = if normal.contains(&1.0) || normal.contains(&-1.0) {
                    0.0
                } else {
                    0.004
                };
                assert!(
                    (f64::from(found) - expected).abs() <= slack,
                    "{normal:?}: {:?}",
                    mark.normal()
                );
            }
        }
    }

    /// What a plunge of each tool takes away: its end and the cylinder above it.
    #[test]
    fn plunges_have_exact_volumes() {
        let (r, depth) = (3.0_f64, 6.0);
        let cylinder = |height: f64| PI * r * r * height;
        // The corner of a bull end, by Pappus: what a square corner has more.
        let corner = {
            let area = 1.0 - PI / 4.0;
            area * 2.0 * PI * (r - 1.0 + 1.0 / (6.0 * area))
        };
        let frustum = |tip: f64, height: f64| PI * height / 3.0 * (r * r + r * tip + tip * tip);
        for (tool, expected) in [
            (Tool::flat(6.0), cylinder(depth)),
            (
                Tool::ball(6.0),
                cylinder(depth - r) + 2.0 / 3.0 * PI * r.powi(3),
            ),
            (Tool::bull(6.0, 1.0), cylinder(depth) - corner),
            (
                Tool::cone(6.0, 90.0, 0.0),
                cylinder(depth - 3.0) + frustum(0.0, 3.0),
            ),
            (
                Tool::cone(6.0, 90.0, 2.0),
                cylinder(depth - 2.0) + frustum(1.0, 2.0),
            ),
        ] {
            let mut stock = block(0.1);
            let tool = tool.unwrap();
            stock.cut(&tool, [1.0, 2.0, 5.0], [1.0, 2.0, -depth], 0);
            assert_gone(&stock, expected, 0.003, &format!("{tool:?}"));
        }
    }

    /// A slot has the section of the tool along its length, and half a plunge at each end, whatever its direction.
    #[test]
    fn slots_have_the_same_volume_in_every_direction() {
        let tool = Tool::flat(6.0).unwrap();
        let expected = 4.0 * (PI * 9.0 + 6.0 * 10.0);
        for degrees in [0.0_f64, 30.0, 45.0, 90.0, 137.0, 180.0, 270.0] {
            let (y, x) = degrees.to_radians().sin_cos();
            let mut stock = block(0.1);
            stock.cut(
                &tool,
                [-5.0 * x, -5.0 * y, -4.0],
                [5.0 * x, 5.0 * y, -4.0],
                0,
            );
            assert_gone(&stock, expected, 0.003, &format!("{degrees}°"));
        }
    }

    /// Down a ramp, each slice across the way has the depth of the lowest place that reached it.
    #[test]
    fn ramps_have_exact_volumes() {
        let (r, length) = (3.0_f64, 12.0);
        let drop = 4.0;
        let (from, to) = ([-6.0, 0.0, -1.0], [6.0, 0.0, -1.0 - drop]);
        // Across the way at `w` the end reaches `e` before and after its axis. Behind, the depth is that of the
        // last time that the edge was there; ahead of the start and past the end it is that of the ends.
        let mut expected = 0.0;
        let slices = 2000;
        for slice in 0..slices {
            let w = (f64::from(slice) + 0.5) / f64::from(slices) * 2.0 * r - r;
            let e = (r * r - w * w).sqrt();
            // From -6 - e to 6 - e the depth grows evenly, and stays to 6 + e.
            expected += (length * (1.0 + drop / 2.0) + 2.0 * e * (1.0 + drop)) * 2.0 * r
                / f64::from(slices);
        }
        let tool = Tool::flat(6.0).unwrap();
        for (from, to) in [(from, to), (to, from)] {
            let mut stock = block(0.1);
            stock.cut(&tool, from, to, 0);
            assert_gone(&stock, expected, 0.003, "ramp");
        }
    }

    /// All three sets of rays see the same solid, for each tool on a slanted way.
    #[test]
    fn rays_agree_on_slanted_ways() {
        for tool in [
            Tool::ball(6.0),
            Tool::bull(6.0, 1.0),
            Tool::cone(6.0, 90.0, 0.0),
            Tool::cone(6.0, 60.0, 1.0),
        ] {
            let tool = tool.unwrap();
            let mut stock = block(0.1);
            stock.cut(&tool, [-8.0, -5.0, -1.0], [7.0, 6.0, -7.0], 0);
            stock.cut(&tool, [7.0, 6.0, -7.0], [2.0, -8.0, -4.0], 0);
            let [x, _, _] = gone(&stock);
            assert!(x > 100.0);
            assert_gone(&stock, x, 0.002, &format!("{tool:?}"));
        }
    }

    #[test]
    fn untouched_tiles_take_no_room() {
        let mut stock = Stock::block([0.0; 3], [1000.0, 600.0, 18.0], 0.2).unwrap();
        stock.cut(
            &Tool::flat(3.0).unwrap(),
            [100.0, 100.0, 0.0],
            [140.0, 100.0, 0.0],
            0,
        );
        let used = stock
            .rays
            .iter()
            .flat_map(|rays| &rays.tiles)
            .filter(|tile| tile.is_some())
            .count();
        assert!(used < 20, "{used} tiles");
        // Cutting again along the same way changes nothing.
        let before = stock.changes().to_vec();
        stock.cut(
            &Tool::flat(3.0).unwrap(),
            [140.0, 100.0, 0.0],
            [100.0, 100.0, 0.0],
            1,
        );
        assert_eq!(stock.changes(), before);
    }

    #[test]
    fn refuses_what_it_cannot_hold() {
        let size: Point = [1000.0, 600.0, 18.0];
        assert!(Stock::block([0.0; 3], size, 0.001).is_err());
        assert!(Stock::block([0.0; 3], size, 0.0).is_err());
        assert!(Stock::block([0.0; 3], [10.0, 0.0, 5.0], 1.0).is_err());
        let step = Stock::good_step(size, &[Tool::flat(3.0).unwrap()]);
        assert!(step > 0.2 && step < 0.4, "{step}");
    }
}
