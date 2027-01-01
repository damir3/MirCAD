//! The edges of a sheet that walls are bent up from, and the sheet about their ends.

use std::f64::consts::TAU;

use solidcore_ops::Body;
use solidcore_record::Vec3;
use solidcore_record::brep::{Curve, Loop};

use super::flange::{End, Facing, Next, Site};
use super::reader::{EdgeCurve, Reader};
use super::{SMOOTH, TOUCH};
use crate::emboss::Wall;
use crate::timeline::{cross, dot, magnitude, unit};

const STRAIGHT: &str =
    "The edge must be straight. Choose one between a large face of the sheet and its narrow side.";
const NOT_A_SHEET: &str = "There is no sheet at this edge. Choose an edge between a large flat face of a sheet and its narrow side.";
const NOT_SQUARE: &str =
    "The narrow side of the sheet is not square to its large face at this edge.";
const TWICE: &str = "Two of the edges are on one narrow side of the sheet. Leave one of them out.";

/// The least cosine of the angle between the sheets at two edges that meet, one of them mirrored.
const ALIKE: f64 = 0.9;

/// An edge before its neighbours are known.
struct Edge {
    site: Site,
    rim: usize,
    /// The narrow side of the sheet past each end.
    beyond: [Option<usize>; 2],
}

/// The places of `edges` of `body`, in their order. The walls turn to the side of the sheet the
/// edge is on, or to the other one if `flip`.
pub(crate) fn sites(body: &Body, edges: &[usize], flip: bool) -> Result<Vec<Site>, String> {
    let mut reader = Reader::new(body)?;
    let mut found: Vec<Edge> = edges
        .iter()
        .map(|&edge| read(&mut reader, edge, flip))
        .collect::<Result<_, _>>()?;
    for index in 0..found.len() {
        for end in 0..2 {
            let up = found[index].site.up;
            let near = |point: Vec3| found[index].across(end, point);
            let next = found.iter().enumerate().find_map(|(site, other)| {
                (site != index && found[index].beyond[end] == Some(other.rim))
                    .then(|| (0..2).find(|&end| near(other.corner(end))))
                    .flatten()
                    .map(|end| Next {
                        site,
                        end,
                        same: dot(other.site.up, up) > 0.0,
                    })
            });
            found[index].site.ends[end].next = next;
        }
        let twice = found[..index].iter().any(|other| {
            other.rim == found[index].rim
                && [0, 1]
                    .into_iter()
                    .any(|end| found[index].across(0, other.corner(end)))
        });
        if twice {
            return Err(TWICE.into());
        }
    }
    let mut sites: Vec<Site> = found.into_iter().map(|edge| edge.site).collect();
    face(&mut sites);
    Ok(sites)
}

/// Finds the ends that come up to one another over a gap in the sheet: each is the nearest to the
/// other of those it could meet.
fn face(sites: &mut [Site]) {
    let free: Vec<[usize; 2]> = (0..sites.len())
        .flat_map(|site| [[site, 0], [site, 1]])
        .filter(|&[site, end]| {
            let end = &sites[site].ends[end];
            end.next.is_none() && !end.joined
        })
        .collect();
    let nearest: Vec<Option<(usize, Facing)>> = free
        .iter()
        .map(|&own| {
            free.iter()
                .enumerate()
                .filter(|&(_, other)| other[0] != own[0])
                .filter_map(|(index, &other)| {
                    let (facing, distance) = between(sites, own, other)?;
                    Some((index, facing, distance))
                })
                .min_by(|a, b| a.2.total_cmp(&b.2))
                .map(|(index, facing, _)| (index, facing))
        })
        .collect();
    for (index, &[site, end]) in free.iter().enumerate() {
        sites[site].ends[end].facing = nearest[index]
            .filter(|&(other, _)| nearest[other].is_some_and(|(back, _)| back == index))
            .map(|(_, facing)| facing);
    }
}

/// The plane half way between two ends of edges, seen from the first, and how far apart they are.
/// None if walls on them would not be about the mirror images of each other in it.
fn between(sites: &[Site], own: [usize; 2], other: [usize; 2]) -> Option<(Facing, f64)> {
    let [(a, from, into), (b, to, back)] = [own, other].map(|[site, end]| {
        let site = &sites[site];
        let corner = site.origin + site.along * (site.length * end as f64);
        (site, corner, site.along * if end == 0 { 1.0 } else { -1.0 })
    });
    let normal = into - back;
    // Edges in one line, or side by side, have no corner between them.
    if !(0.1..1.995).contains(&magnitude(normal)) {
        return None;
    }
    let normal = unit(normal)?;
    let half_way = unit(into + back)?;
    let gap = from - to;
    let apart = dot(gap, normal);
    let slid = dot(gap, half_way);
    let raised = dot(gap, cross(normal, half_way));
    // One wall may have gone over the end of the other. More than that, and they pass by.
    let most = 2.0 * a.thickness.max(b.thickness);
    if apart < -most || slid.abs() > most + apart.abs() || raised.abs() > most {
        return None;
    }
    let mirrored = |v: Vec3| v - normal * (2.0 * dot(v, normal));
    if dot(mirrored(a.up), b.up) < ALIKE || dot(mirrored(a.out), b.out) < ALIKE {
        return None;
    }
    let point = (from + to) * 0.5;
    Some((Facing { point, normal }, magnitude(gap)))
}

impl Edge {
    fn corner(&self, end: usize) -> Vec3 {
        self.site.origin + self.site.along * (self.site.length * end as f64)
    }

    /// Whether a point is at an end of the edge, on either side of the sheet. One narrow side may go
    /// on round bends to walls far away, so being in line with the end is not enough.
    fn across(&self, end: usize, point: Vec3) -> bool {
        let gap = point - self.corner(end);
        magnitude(cross(gap, self.site.up)) <= TOUCH
            && dot(gap, self.site.up).abs() <= self.site.thickness + TOUCH
    }
}

fn read(reader: &mut Reader, edge: usize, flip: bool) -> Result<Edge, String> {
    let curve = EdgeCurve::new(&reader.record.edges[edge])?;
    let [start, end] = [0.0, 1.0].map(|t| curve.at(t));
    let along = unit(end - start).ok_or(STRAIGHT)?;
    if (1..8).any(|i| magnitude(cross(curve.at(f64::from(i) / 8.0) - start, along)) > TOUCH) {
        return Err(STRAIGHT.into());
    }
    let [a, b] = reader.record.edges[edge].uses.as_slice() else {
        return Err(NOT_A_SHEET.into());
    };
    // The large face is the one the sheet is thinner under.
    let (a, b) = (a.face as usize, b.face as usize);
    let mut sheet: Option<(f64, usize, usize)> = None;
    for (face, rim) in [(a, b), (b, a)] {
        if let Some(skin) = reader.skin(face)?
            && let Some(depth) = reader.depth(&skin)?
            && sheet.is_none_or(|(thickness, ..)| depth < thickness)
        {
            sheet = Some((depth, face, rim));
        }
    }
    // An edge over the thickness, as a corner of the sheet, is not one along it.
    let (thickness, face, rim) = sheet
        .filter(|&(thickness, ..)| thickness <= magnitude(end - start))
        .ok_or(NOT_A_SHEET)?;
    let (_, normal) = reader.inside(face)?;

    let (ring, place) = reader.record.faces[face]
        .loops
        .iter()
        .find_map(|ring| match ring {
            Loop::Edges { edges } => edges
                .iter()
                .position(|used| used.edge as usize == edge)
                .map(|place| (edges.clone(), place)),
            Loop::Vertex { .. } => None,
        })
        .ok_or(NOT_A_SHEET)?;
    // The face lies on the left of its loops, seen from outside. So does the sheet here.
    let forward = ring[place].forward == reader.outward[face];
    let (start, end, along) = if forward {
        (start, end, along)
    } else {
        (end, start, along * -1.0)
    };
    let out = cross(along, normal);
    let middle = (start + end) * 0.5;
    if !matches!(reader.walls[rim], Some(Wall::Flat { .. }))
        || dot(reader.inside(rim)?.1, out) < SMOOTH
        || !reader.on_face(rim, middle - normal * thickness, TOUCH)?
    {
        return Err(NOT_SQUARE.into());
    }

    let vertices = reader.record.edges[edge].vertices;
    let vertices = if forward {
        vertices
    } else {
        [vertices[1], vertices[0]]
    };
    let count = ring.len();
    let sides = [(place + count - 1) % count, (place + 1) % count];
    let mut ends = [End {
        angle: 0.0,
        joined: false,
        next: None,
        facing: None,
    }; 2];
    let mut beyond = [None; 2];
    for (index, (vertex, corner)) in vertices.into_iter().zip([start, end]).enumerate() {
        let other = sides
            .into_iter()
            .map(|side| ring[side].edge as usize)
            .find(|&other| other != edge && reader.record.edges[other].vertices.contains(&vertex))
            .ok_or(NOT_A_SHEET)?;
        let next = &reader.record.edges[other];
        let curve = EdgeCurve::new(next)?;
        let step = if matches!(next.curve, Curve::Line { .. }) {
            1.0
        } else {
            1e-5
        };
        let near = if next.vertices[0] == vertex {
            step
        } else {
            1.0 - step
        };
        let way = curve.at(near) - corner;
        let into = along * if index == 0 { 1.0 } else { -1.0 };
        ends[index].angle = dot(way, out * -1.0).atan2(dot(way, into)).rem_euclid(TAU);
        let Some(past) = reader.beside(other, face) else {
            continue;
        };
        ends[index].joined = reader
            .normal(past, corner)?
            .is_some_and(|past| dot(past, normal) >= SMOOTH);
        if !ends[index].joined {
            beyond[index] = Some(past);
        }
    }

    let (origin, up) = if flip {
        (start - normal * thickness, normal * -1.0)
    } else {
        (start, normal)
    };
    Ok(Edge {
        site: Site {
            origin,
            along,
            out,
            up,
            length: magnitude(end - start),
            thickness,
            ends,
        },
        rim,
        beyond,
    })
}
