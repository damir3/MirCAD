//! The surface of a stock as triangles, a chunk at a time.
//!
//! Each cell between eight crossings of rays that are not all inside or all outside gets one vertex,
//! where the surfaces that cross its edges meet. So sharp edges stay sharp. Each edge between two
//! crossings that the surface passes gets a quad of the four cells around it. Chunks work the
//! vertices on their borders out alike, so the whole surface is closed.

use std::collections::HashMap;
use std::ops::Range;

use crate::compare::{Band, Part};
use crate::stock::{ACROSS, Mark, Stock, TILE};

#[derive(Debug, Default)]
pub struct Surface {
    /// x, y, z of each vertex, in the coordinates of the program.
    pub positions: Vec<f32>,
    /// The operation that left the surface at each vertex; 0 is the stock itself, 1 the first operation.
    pub operations: Vec<u16>,
    /// How each vertex lies to the part, if there is one to compare with.
    pub bands: Vec<Band>,
    pub indices: Vec<u32>,
}

/// A plane square to an axis that one operation left.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct Plane {
    axis: u8,
    up: bool,
    at: u32,
    operation: u32,
    band: Band,
}

struct Vertex {
    place: [f32; 3],
    operation: u32,
    band: Band,
    /// Where all that crosses the cell lies in one plane.
    plane: Option<Plane>,
}

/// Cells and crossings are counted from the one before the first ray: crossing 0 is outside the stock.
struct Chunk<'a> {
    stock: &'a Stock,
    part: Option<&'a Part>,
    /// The first crossing of the chunk along X and Y, and how many there are. One cell more than its own.
    first: [usize; 2],
    size: [usize; 2],
    words: usize,
    /// Which crossings are inside the material, by columns along Z.
    inside: Vec<u64>,
    /// The vertices of each column of cells, by their cell along Z.
    columns: Vec<Range<usize>>,
    levels: Vec<u32>,
    vertices: Vec<Vertex>,
}

impl Stock {
    /// The surface of one chunk.
    pub fn surface(&self, chunk: [usize; 2]) -> Surface {
        Chunk::new(self, chunk, None).surface()
    }

    /// As `surface`, with how it lies to a part in the same rays.
    pub fn surface_beside(&self, chunk: [usize; 2], part: Option<&Part>) -> Surface {
        Chunk::new(self, chunk, part).surface()
    }
}

impl<'a> Chunk<'a> {
    fn new(stock: &'a Stock, chunk: [usize; 2], part: Option<&'a Part>) -> Self {
        let own = [0, 1].map(|axis| {
            let start = chunk[axis] * TILE;
            start..(start + TILE).min(stock.count[axis] + 1)
        });
        // Quads reach back to the cells before the chunk, and cells on to the crossings after it.
        let first = [0, 1].map(|axis| own[axis].start.saturating_sub(1));
        let size = [0, 1].map(|axis| own[axis].end + 1 - first[axis]);
        let words = (stock.count[2] + 2).div_ceil(64);
        let mut this = Self {
            stock,
            part,
            first,
            size,
            words,
            inside: vec![0; size[0] * size[1] * words],
            columns: Vec::with_capacity((size[0] - 1) * (size[1] - 1)),
            levels: Vec::new(),
            vertices: Vec::new(),
        };
        this.fill();
        this.place_vertices();
        this
    }

    fn fill(&mut self) {
        let [nx, ny, nz] = self.stock.count;
        for y in 0..self.size[1] {
            for x in 0..self.size[0] {
                let (i, j) = (x + self.first[0], y + self.first[1]);
                if i == 0 || j == 0 || i > nx || j > ny {
                    continue;
                }
                let column = (y * self.size[0] + x) * self.words;
                for [a, b] in self.stock.ray(2, i - 1, j - 1).spans() {
                    for k in self.levels_between(a.at, b.at, nz) {
                        self.inside[column + (k + 1) / 64] |= 1 << ((k + 1) % 64);
                    }
                }
            }
        }
    }

    /// The crossings of a ray along Z strictly between two heights.
    fn levels_between(&self, from: f32, to: f32, count: usize) -> Range<usize> {
        let first = |at: f32| {
            let guess = (f64::from(at) / self.stock.step[2]).floor().max(0.0) as usize;
            (guess.saturating_sub(1)..)
                .find(|&k| self.stock.place(2, k) > f64::from(at))
                .unwrap_or(count)
                .min(count)
        };
        let start = first(from);
        start..first(to).max(start)
    }

    fn is_inside(&self, [i, j, k]: [usize; 3]) -> bool {
        let column = (j - self.first[1]) * self.size[0] + i - self.first[0];
        self.inside[column * self.words + k / 64] >> (k % 64) & 1 == 1
    }

    /// Where a crossing is along an axis. Those outside the stock are as far from it as those inside.
    fn crossing(&self, axis: usize, index: usize) -> f64 {
        self.stock.place(axis, index) - self.stock.step[axis]
    }

    fn place_vertices(&mut self) {
        for y in 0..self.size[1] - 1 {
            for x in 0..self.size[0] - 1 {
                let start = self.vertices.len();
                for word in 0..self.words {
                    let mut cells = self.crossed(x, y, word);
                    while cells != 0 {
                        let k = word * 64 + cells.trailing_zeros() as usize;
                        cells &= cells - 1;
                        if k > self.stock.count[2] {
                            break;
                        }
                        let vertex = self.vertex([x + self.first[0], y + self.first[1], k]);
                        self.vertices.push(vertex);
                        self.levels.push(k as u32);
                    }
                }
                self.columns.push(start..self.vertices.len());
            }
        }
    }

    /// The cells of a column that have crossings both inside and outside, 64 at a time.
    fn crossed(&self, x: usize, y: usize, word: usize) -> u64 {
        let (mut any, mut all) = (0, u64::MAX);
        for (x, y) in [(x, y), (x + 1, y), (x, y + 1), (x + 1, y + 1)] {
            let column = (y * self.size[0] + x) * self.words;
            let here = self.inside[column + word];
            let next = if word + 1 < self.words {
                self.inside[column + word + 1]
            } else {
                0
            };
            let above = here >> 1 | next << 63;
            any |= here | above;
            all &= here & above;
        }
        any & !all
    }

    fn vertex(&self, cell: [usize; 3]) -> Vertex {
        let low = [0, 1, 2].map(|axis| self.crossing(axis, cell[axis]));
        let step = self.stock.step;
        let mut found: [([f64; 3], Mark); 12] = [([0.0; 3], Mark::STOCK); 12];
        let mut count = 0;
        let mut plane = None;
        let mut flat = true;
        for axis in 0..3 {
            let [u, v] = ACROSS[axis];
            for (du, dv) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                let mut from = cell;
                from[u] += du;
                from[v] += dv;
                let mut to = from;
                to[axis] += 1;
                let inside = self.is_inside(from);
                if inside == self.is_inside(to) {
                    continue;
                }
                let (at, mark) = self.end_between(axis, from, inside);
                let mut place = low;
                place[u] += du as f64 * step[u];
                place[v] += dv as f64 * step[v];
                place[axis] = f64::from(at);
                found[count] = (place, mark);
                count += 1;
                let here = Plane {
                    axis: axis as u8,
                    up: inside,
                    at: at.to_bits(),
                    operation: mark.operation(),
                    band: 0,
                };
                let straight = mark.normal()[axis].abs() == 1.0;
                flat &= straight && plane.is_none_or(|plane| plane == here);
                plane = Some(here);
            }
        }
        let found = &found[..count];
        let mut place = [0.0; 3];
        for (at, _) in found {
            for axis in 0..3 {
                place[axis] += at[axis] / count as f64;
            }
        }
        if !flat {
            place = meeting(found, place);
            for axis in 0..3 {
                place[axis] = place[axis].clamp(low[axis], low[axis] + step[axis]);
            }
        }
        let origin = self.stock.origin();
        let band = self.part.map_or(0, |part| part.band(place));
        Vertex {
            place: [0, 1, 2].map(|axis| (place[axis] + origin[axis]) as f32),
            // The last of the operations that meet here.
            operation: found
                .iter()
                .map(|(_, mark)| mark.operation())
                .max()
                .unwrap_or(0),
            band,
            plane: plane.filter(|_| flat).map(|plane| Plane { band, ..plane }),
        }
    }

    /// Where the surface passes the edge between a crossing and the next along an axis.
    fn end_between(&self, axis: usize, from: [usize; 3], inside: bool) -> (f32, Mark) {
        let [u, v] = ACROSS[axis];
        let low = self.crossing(axis, from[axis]) as f32;
        let high = (self.crossing(axis, from[axis]) + self.stock.step[axis]) as f32;
        let middle = (low + high) / 2.0;
        let mut normal = [0.0; 3];
        normal[axis] = if inside { 1.0 } else { -1.0 };
        let beside = [u, v].map(|axis| (1..=self.stock.count[axis]).contains(&from[axis]));
        if beside != [true; 2] {
            return (middle, Mark::new(0, normal));
        }
        // The rays may disagree on a crossing that lies in the surface, so take the nearest end.
        let ray = self.stock.ray(axis, from[u] - 1, from[v] - 1);
        ray.spans()
            .iter()
            .map(|span| span[usize::from(inside)])
            .min_by(|a, b| (a.at - middle).abs().total_cmp(&(b.at - middle).abs()))
            .filter(|end| end.at >= 2.0 * low - high && end.at <= 2.0 * high - low)
            .map_or((middle, Mark::new(0, normal)), |end| {
                (end.at.clamp(low, high), end.mark)
            })
    }

    fn find(&self, [i, j, k]: [usize; 3]) -> Option<usize> {
        let column = (j - self.first[1]) * (self.size[0] - 1) + i - self.first[0];
        let range = self.columns[column].clone();
        let at = self.levels[range.clone()].binary_search(&(k as u32)).ok()?;
        Some(range.start + at)
    }

    fn surface(&self) -> Surface {
        let mut build = Build {
            chunk: self,
            names: vec![u32::MAX; self.vertices.len()],
            surface: Surface::default(),
        };
        let mut planes: HashMap<Plane, Vec<(u32, u32)>> = HashMap::new();
        let mut order = Vec::new();
        // The cells before the chunk belong to the one before.
        let own = [0, 1].map(|axis| self.first[axis].div_ceil(TILE) * TILE);
        for j in own[1]..self.first[1] + self.size[1] - 1 {
            for i in own[0]..self.first[0] + self.size[0] - 1 {
                let column = (j - self.first[1]) * (self.size[0] - 1) + i - self.first[0];
                for at in self.columns[column].clone() {
                    let cell = [i, j, self.levels[at] as usize];
                    let here = self.is_inside(cell);
                    for axis in 0..3 {
                        let mut next = cell;
                        next[axis] += 1;
                        if here == self.is_inside(next) {
                            continue;
                        }
                        let Some(corners) = self.corners(axis, cell) else {
                            continue;
                        };
                        let plane = self.vertices[at].plane;
                        if let Some(plane) = plane
                            && corners
                                .iter()
                                .all(|&corner| self.vertices[corner].plane == Some(plane))
                        {
                            let [u, v] = ACROSS[axis];
                            planes
                                .entry(plane)
                                .or_insert_with(|| {
                                    order.push((plane, cell[axis]));
                                    Vec::new()
                                })
                                .push((cell[u] as u32, cell[v] as u32));
                        } else {
                            build.quad(corners, turns(axis, here));
                        }
                    }
                }
            }
        }
        for (plane, level) in order {
            build.plane(plane, level, &planes[&plane]);
        }
        build.surface
    }

    /// The cells around the edge from a crossing along an axis, in turn.
    fn corners(&self, axis: usize, cell: [usize; 3]) -> Option<[usize; 4]> {
        let [u, v] = ACROSS[axis];
        if cell[u] == 0 || cell[v] == 0 {
            return None;
        }
        let at = |du: usize, dv: usize| {
            let mut cell = cell;
            cell[u] -= du;
            cell[v] -= dv;
            self.find(cell)
        };
        Some([at(1, 1)?, at(0, 1)?, at(0, 0)?, at(1, 0)?])
    }
}

/// Whether the corners of a quad across an axis go counterclockwise, seen from outside. The axes
/// across Y are in the other order.
fn turns(axis: usize, up: bool) -> bool {
    up != (axis == 1)
}

struct Build<'a> {
    chunk: &'a Chunk<'a>,
    /// The number of each vertex in the surface, once it is used.
    names: Vec<u32>,
    surface: Surface,
}

impl Build<'_> {
    fn add(&mut self, place: [f32; 3], operation: u32, band: Band) -> u32 {
        let name = self.surface.operations.len() as u32;
        self.surface.positions.extend(place);
        self.surface.operations.push(operation as u16);
        self.surface.bands.push(band);
        name
    }

    fn name(&mut self, vertex: usize) -> u32 {
        if self.names[vertex] == u32::MAX {
            let Vertex {
                place,
                operation,
                band,
                ..
            } = self.chunk.vertices[vertex];
            self.names[vertex] = self.add(place, operation, band);
        }
        self.names[vertex]
    }

    fn triangle(&mut self, [a, b, c]: [u32; 3], forward: bool) {
        self.surface
            .indices
            .extend(if forward { [a, b, c] } else { [a, c, b] });
    }

    fn quad(&mut self, corners: [usize; 4], forward: bool) {
        let [a, b, c, d] = corners.map(|corner| self.name(corner));
        self.triangle([a, b, c], forward);
        self.triangle([a, c, d], forward);
    }

    /// Cover a flat face with few triangles. Its quads are joined to rectangles. Each vertex on the side
    /// of a rectangle that something else uses stays, so that no gaps open.
    fn plane(&mut self, plane: Plane, level: usize, quads: &[(u32, u32)]) {
        let axis = usize::from(plane.axis);
        let forward = turns(axis, plane.up);
        let bounds = quads.iter().fold([u32::MAX, u32::MAX, 0, 0], |b, &(u, v)| {
            [b[0].min(u), b[1].min(v), b[2].max(u), b[3].max(v)]
        });
        let (wide, high) = (
            (bounds[2] - bounds[0] + 1) as usize,
            (bounds[3] - bounds[1] + 1) as usize,
        );
        let mut free = vec![false; wide * high];
        for &(u, v) in quads {
            free[(v - bounds[1]) as usize * wide + (u - bounds[0]) as usize] = true;
        }
        // Vertex (u, v) is the corner of quad (u, v) nearest to the start.
        let across = wide + 1;
        let mut kept = vec![false; across * (high + 1)];
        for v in 0..=high {
            for u in 0..=wide {
                let has = |u: usize, v: usize| u < wide && v < high && free[v * wide + u];
                let all = u > 0
                    && v > 0
                    && has(u, v)
                    && has(u - 1, v)
                    && has(u, v - 1)
                    && has(u - 1, v - 1);
                kept[v * across + u] = !all;
            }
        }
        let mut rectangles = Vec::new();
        for v in 0..high {
            for u in 0..wide {
                if !free[v * wide + u] {
                    continue;
                }
                let end_u = (u..wide).find(|&u| !free[v * wide + u]).unwrap_or(wide);
                let end_v = (v + 1..high)
                    .find(|&v| {
                        !free[v * wide + u..v * wide + end_u]
                            .iter()
                            .all(|&free| free)
                    })
                    .unwrap_or(high);
                for v in v..end_v {
                    free[v * wide + u..v * wide + end_u].fill(false);
                }
                let (w, h) = (end_u - u, end_v - v);
                // A narrow one has no fewer triangles with a vertex in its middle.
                let plain = w == 1 || h == 1;
                for (u, v) in around([u, v], [w, h]) {
                    let corner = (u == end_u || u + w == end_u) && (v == end_v || v + h == end_v);
                    kept[v * across + u] |= plain || corner;
                }
                rectangles.push(([u, v], [w, h], plain));
            }
        }
        let [along_u, along_v] = ACROSS[axis];
        let vertex = |u: usize, v: usize| {
            let mut cell = [level; 3];
            cell[along_u] = u + bounds[0] as usize - 1;
            cell[along_v] = v + bounds[1] as usize - 1;
            self.chunk.find(cell).unwrap_or_default()
        };
        for ([u, v], [w, h], plain) in rectangles {
            if plain {
                for v in v..v + h {
                    for u in u..u + w {
                        let corners = [
                            vertex(u, v),
                            vertex(u + 1, v),
                            vertex(u + 1, v + 1),
                            vertex(u, v + 1),
                        ];
                        self.quad(corners, forward);
                    }
                }
                continue;
            }
            let sides = around([u, v], [w, h])
                .filter(|&(u, v)| kept[v * across + u])
                .map(|(u, v)| vertex(u, v))
                .collect::<Vec<_>>();
            if sides.len() == 4 {
                self.quad([sides[0], sides[1], sides[2], sides[3]], forward);
                continue;
            }
            let [a, b] = [vertex(u, v), vertex(u + w, v + h)]
                .map(|corner| self.chunk.vertices[corner].place);
            let middle = self.add(
                [0, 1, 2].map(|axis| (a[axis] + b[axis]) / 2.0),
                plane.operation,
                plane.band,
            );
            let sides = sides
                .into_iter()
                .map(|side| self.name(side))
                .collect::<Vec<_>>();
            for (index, &side) in sides.iter().enumerate() {
                self.triangle([middle, side, sides[(index + 1) % sides.len()]], forward);
            }
        }
    }
}

/// The places on the sides of a rectangle, in turn.
fn around([u, v]: [usize; 2], [w, h]: [usize; 2]) -> impl Iterator<Item = (usize, usize)> {
    (0..w)
        .map(move |at| (u + at, v))
        .chain((0..h).map(move |at| (u + w, v + at)))
        .chain((0..w).map(move |at| (u + w - at, v + h)))
        .chain((0..h).map(move |at| (u, v + h - at)))
}

/// Where the surfaces through these places meet, close to `middle`; `middle` itself on a smooth one.
fn meeting(found: &[([f64; 3], Mark)], middle: [f64; 3]) -> [f64; 3] {
    let normals = found.iter().map(|(_, mark)| mark.normal().map(f64::from));
    let first = found[0].1.normal().map(f64::from);
    let dot = |a: [f64; 3], b: [f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    if normals.clone().all(|normal| dot(normal, first) > 0.95) {
        return middle;
    }
    // The least of the squared distances from the surfaces, held to the middle where they leave it free.
    const HOLD: f64 = 0.01;
    let mut m = [[HOLD, 0.0, 0.0], [0.0, HOLD, 0.0], [0.0, 0.0, HOLD]];
    let mut right = [0.0; 3];
    for (normal, (place, _)) in normals.zip(found) {
        let off = dot(normal, [0, 1, 2].map(|axis| place[axis] - middle[axis]));
        for row in 0..3 {
            right[row] += normal[row] * off;
            for column in 0..3 {
                m[row][column] += normal[row] * normal[column];
            }
        }
    }
    let cross = |a: [f64; 3], b: [f64; 3]| {
        [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        ]
    };
    let inverse = [cross(m[1], m[2]), cross(m[2], m[0]), cross(m[0], m[1])];
    let size = dot(m[0], inverse[0]);
    [0, 1, 2].map(|axis| {
        middle[axis]
            + (inverse[0][axis] * right[0]
                + inverse[1][axis] * right[1]
                + inverse[2][axis] * right[2])
                / size
    })
}

#[cfg(test)]
mod tests {
    use super::Surface;
    use crate::stock::Stock;
    use crate::tool::Tool;
    use std::collections::HashMap;

    fn surfaces(stock: &Stock) -> Vec<Surface> {
        let [x, y] = stock.chunks();
        (0..x * y)
            .map(|chunk| stock.surface([chunk % x, chunk / x]))
            .collect()
    }

    /// Checks that each side of a triangle has its other half, and gives the volume and how many there are.
    fn closed(stock: &Stock) -> (f64, usize) {
        let mut sides: HashMap<[[u32; 3]; 2], i32> = HashMap::new();
        let (mut volume, mut count) = (0.0, 0);
        for surface in surfaces(stock) {
            assert_eq!(surface.positions.len(), surface.operations.len() * 3);
            for triangle in surface.indices.as_chunks::<3>().0 {
                let [a, b, c] = [0, 1, 2].map(|corner| {
                    let at = triangle[corner] as usize * 3;
                    [0, 1, 2].map(|axis| surface.positions[at + axis])
                });
                for [from, to] in [[a, b], [b, c], [c, a]] {
                    let [from, to] = [from, to].map(|place| place.map(f32::to_bits));
                    if from < to {
                        *sides.entry([from, to]).or_default() += 1;
                    } else {
                        *sides.entry([to, from]).or_default() -= 1;
                    }
                }
                let [a, b, c] = [a, b, c].map(|place| place.map(f64::from));
                volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0])
                    + a[2] * (b[0] * c[1] - b[1] * c[0]))
                    / 6.0;
                count += 1;
            }
        }
        let open = sides.values().filter(|&&value| value != 0).count();
        assert_eq!(open, 0, "open sides of {}", sides.len());
        (volume, count)
    }

    #[test]
    fn a_block_is_a_box() {
        let stock = Stock::block([5.0, -3.0, -10.0], [40.0, 30.0, 10.0], 0.2).unwrap();
        let (volume, count) = closed(&stock);
        assert!((volume - 12_000.0).abs() < 0.5, "{volume}");
        assert!(count < 15_000, "{count} triangles");
        let all = surfaces(&stock)
            .into_iter()
            .flat_map(|surface| surface.positions)
            .collect::<Vec<_>>();
        for (axis, [lo, hi]) in [[5.0, 45.0], [-3.0, 27.0], [-10.0, 0.0]]
            .into_iter()
            .enumerate()
        {
            let along = all.iter().skip(axis).step_by(3);
            assert!((along.clone().copied().fold(f32::MAX, f32::min) - lo).abs() < 0.002);
            assert!((along.copied().fold(f32::MIN, f32::max) - hi).abs() < 0.002);
        }
    }

    #[test]
    fn what_tools_leave_is_closed() {
        for tool in [
            Tool::flat(6.0),
            Tool::ball(6.0),
            Tool::bull(6.0, 1.0),
            Tool::cone(6.0, 90.0, 0.0),
        ] {
            let tool = tool.unwrap();
            let mut stock = Stock::block([0.0; 3], [40.0, 30.0, 10.0], 0.2).unwrap();
            let way = [
                [-5.0, 5.0, 6.0],
                [30.0, 9.0, 6.0],
                [33.0, 26.0, 3.0],
                [10.0, 20.0, 3.0],
                [12.8, 7.0, 8.0],
                [12.8, 40.0, 8.0],
                [5.0, 20.0, -2.0],
            ];
            for (operation, pair) in way.windows(2).enumerate() {
                stock.cut(&tool, pair[0], pair[1], operation as u16);
            }
            let (volume, _) = closed(&stock);
            let rays = (0..3).map(|axis| stock.volume(axis)).sum::<f64>() / 3.0;
            assert!(
                (volume - rays).abs() < rays * 0.001,
                "{tool:?}: {volume} for {rays}"
            );
        }
    }

    /// The edges of a pocket are where its walls and its floor meet.
    #[test]
    fn edges_stay_sharp() {
        let mut stock = Stock::block([0.0; 3], [40.0, 30.0, 10.0], 0.25).unwrap();
        stock.cut(
            &Tool::flat(6.0).unwrap(),
            [-5.0, 15.0, 4.0],
            [45.0, 15.0, 4.0],
            0,
        );
        let mut near = 0;
        for surface in surfaces(&stock) {
            for place in surface.positions.as_chunks::<3>().0 {
                let off = (place[1] - 12.0).hypot(place[2] - 4.0);
                if off < 0.1 && place[0] > 1.0 && place[0] < 39.0 {
                    assert!(off < 0.005, "{place:?}");
                    near += 1;
                }
            }
        }
        assert!(near > 100, "{near}");
    }
}
