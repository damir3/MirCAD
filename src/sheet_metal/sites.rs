//! The edges of a sheet that walls are bent up from, and the sheet about their ends.

use std::f64::consts::TAU;

use solidcore_ops::Body;
use solidcore_record::Vec3;
use solidcore_record::brep::{Curve, Loop};

use super::flange::{End, Next, Site};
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
            let corner = found[index].corner(end);
            let up = found[index].site.up;
            // The corners of the two edges may be on the two sides of the sheet.
            let near = |point: Vec3| magnitude(cross(point - corner, up)) <= TOUCH;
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
                && [0, 1].into_iter().any(|end| {
                    let gap = other.corner(end) - found[index].corner(0);
                    magnitude(cross(gap, found[index].site.up)) <= TOUCH
                })
        });
        if twice {
            return Err(TWICE.into());
        }
    }
    Ok(found.into_iter().map(|edge| edge.site).collect())
}

impl Edge {
    fn corner(&self, end: usize) -> Vec3 {
        self.site.origin + self.site.along * (self.site.length * end as f64)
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
