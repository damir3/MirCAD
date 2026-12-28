//! The faces an emboss goes on: walls that run smoothly into one another along their rulings, and
//! the profiles laid across them as one unrolled sheet.

use std::collections::VecDeque;

use solidcore_ops::prism::{
    EXTRUDE_TOLERANCE, RegionPlace, planar_regions_boolean, region_place, segment_point,
};
use solidcore_ops::{BooleanOp, Order};
use solidcore_record::brep::{Brep, Edge};
use solidcore_record::{Loop2, Region2, Seg2, Vec2, Vec3};

use crate::emboss::{TOO_LONG, Wall, Wrap};
use crate::model::at;

use super::ModelBody;
use super::axes::round_surface;
use super::emboss::MISSING_EMBOSS_FACE;
use super::math::{cross, dot, unit};
use super::naming::{curve_samples, edge_samples, surface_plane};
use super::profile::normalize_region;
use super::steps::EmbossStep;

/// How close a point must come to a face to lie on it.
pub(super) const ON_FACE: f64 = 1e-4;
/// How far from an edge the side its face lies on is looked for.
const BESIDE: f64 = 2e-3;
/// The least cosine of the angle between two walls that run smoothly into one another.
const SMOOTH: f64 = 1.0 - 5e-7;
/// How far past a seam a profile must reach to go on over the next wall.
const PAST_SEAM: f64 = 1e-6;
/// The most pieces the profiles are cut into.
const MOST_PATCHES: usize = 500;

const NOT_SMOOTH: &str =
    "The faces do not run smoothly into one another. Remove one, or emboss them one at a time.";

/// The faces of the body on one surface: a round wall is often in halves.
pub(super) struct WallFaces {
    pub faces: Vec<usize>,
    pub wall: Wall,
    /// 1 where the wall's normal leads away from the material, or else -1.
    pub open: f64,
}

/// A straight edge two walls run smoothly across.
struct Seam {
    ends: [Vec3; 2],
    /// The walls, each with the direction from the edge into it.
    sides: [(usize, Vec3); 2],
}

/// The faces an emboss works on, that of the first one chosen first.
pub(super) struct EmbossFaces<'a> {
    pub body: &'a ModelBody,
    order: Order,
    pub walls: Vec<WallFaces>,
    seams: Vec<Seam>,
}

/// The part of the profiles that lies on one wall.
pub(super) struct Patch {
    pub wall: usize,
    pub wrap: Wrap,
    pub regions: Vec<Region2>,
    /// The part of the sketch laid here: what lies on the inner side of each of these lines, given
    /// by a point and the way in.
    cell: Vec<(Vec2, Vec2)>,
}

/// The walls of a body, read once.
struct Walls<'a> {
    body: &'a ModelBody,
    order: Order,
    record: Brep,
    walls: Vec<Option<Wall>>,
    reach: f64,
}

/// The flat, cylindrical or conical surface of a face; none for any other.
pub(crate) fn face_wall(record: &Brep, index: usize) -> Option<Wall> {
    let face = &record.faces[index];
    if let Some((origin, normal)) = surface_plane(&face.surface) {
        let normal = unit(normal)?;
        return Some(Wall::Flat { origin, normal });
    }
    let round = round_surface(record, face).filter(|round| round.tube.is_none())?;
    Some(Wall::Round {
        origin: round.origin,
        axis: round.direction,
        radius: round.radius,
        slope: round.slope,
    })
}

fn on_face(body: &ModelBody, order: &Order, face: usize, point: Vec3) -> Result<bool, String> {
    body.solid
        .body
        .point_on_face(order, face, point.into(), ON_FACE)
        .map(|place| place.is_some())
        .map_err(at("Find the profile on the face"))
}

impl Walls<'_> {
    /// The faces on the surface of `index`.
    fn on(&self, index: usize) -> Result<WallFaces, String> {
        let wall = self.walls[index]
            .ok_or("Emboss works on flat, cylindrical and conical faces. Choose another face.")?;
        let solid = &self.body.solid.body;
        let inside = solid
            .face_internal_point(&self.order, index)
            .map_err(at("Read the emboss face"))?;
        let outward = solid
            .face_normal_at_point(&self.order, index, inside)
            .map_err(at("Read the emboss face"))?
            .ok_or("The side of the emboss face is not known. Choose another face.")?;
        let normal = wall
            .normal(inside.into())
            .ok_or("The side of the emboss face is not known. Choose another face.")?;
        let faces = (0..self.walls.len())
            .filter(|&other| {
                other == index
                    || self.walls[other].is_some_and(|other| wall.same(&other, self.reach, ON_FACE))
            })
            .collect();
        Ok(WallFaces {
            faces,
            wall,
            open: dot(normal, outward.value.into()).signum(),
        })
    }

    /// The seam `edge` makes between the faces `from` and `to`, if they run smoothly across it:
    /// its ends, and the way into each face.
    fn seam(
        &self,
        edge: &Edge,
        from: (&WallFaces, usize),
        to: (&WallFaces, usize),
    ) -> Result<Option<([Vec3; 2], [Vec3; 2])>, String> {
        let samples = curve_samples(edge);
        let (Some(&start), Some(&end)) = (samples.first(), samples.last()) else {
            return Ok(None);
        };
        let Some(along) = unit(end - start) else {
            return Ok(None);
        };
        let straight = samples.iter().all(|&point| {
            let off = cross(point - start, along);
            dot(off, off).sqrt() <= ON_FACE
        });
        if !straight {
            return Ok(None);
        }
        for point in [start, end] {
            let normals = [from.0, to.0].map(|side| Some(side.wall.normal(point)? * side.open));
            let [Some(a), Some(b)] = normals else {
                return Ok(None);
            };
            if dot(a, b) < SMOOTH {
                return Ok(None);
            }
        }
        let middle = (start + end) * 0.5;
        let Some(across) = from
            .0
            .wall
            .normal(middle)
            .and_then(|normal| unit(cross(normal, along)))
        else {
            return Ok(None);
        };
        let mut inward = [Vec3::ZERO; 2];
        for ((_, face), inward) in [from, to].into_iter().zip(&mut inward) {
            let there = on_face(self.body, &self.order, face, middle + across * BESIDE)?;
            let back = on_face(self.body, &self.order, face, middle - across * BESIDE)?;
            if there == back {
                return Ok(None);
            }
            *inward = across * if there { 1.0 } else { -1.0 };
        }
        if dot(inward[0], inward[1]) > 0.0 {
            return Ok(None);
        }
        Ok(Some(([start, end], inward)))
    }

    /// Whether the seam is a side of the whole flat `face`: a sketch laid on a face that also
    /// stands past the line of the seam cannot go on across it.
    fn bounds(&self, face: usize, start: Vec3, inward: Vec3) -> bool {
        matches!(self.walls[face], Some(Wall::Round { .. }))
            || edge_samples(&self.record, &self.record.faces[face])
                .iter()
                .all(|&point| dot(point - start, inward) >= -ON_FACE)
    }
}

impl<'a> EmbossFaces<'a> {
    pub fn read(body: &'a ModelBody, step: &EmbossStep) -> Result<Self, String> {
        let mut chosen = Vec::new();
        for key in &step.faces {
            chosen.push(body.face_index(key).ok_or(MISSING_EMBOSS_FACE)?);
        }
        let &first = chosen.first().ok_or("Choose a face to emboss.")?;
        let solid = &body.solid.body;
        let (record, order) = solid.to_record().map_err(at("Read the emboss face"))?;
        let (low, high) = solid.bounds().map_err(at("Measure the body"))?;
        let size = Vec3::from(high) - Vec3::from(low);
        let all = Walls {
            walls: (0..record.faces.len())
                .map(|index| face_wall(&record, index))
                .collect(),
            body,
            order,
            record,
            reach: dot(size, size).sqrt(),
        };
        let mut walls = vec![all.on(first)?];
        // Without the chain only the faces chosen, and those on their surfaces, are gone over.
        let mut allowed = Vec::new();
        for &face in &chosen {
            allowed.extend(all.on(face)?.faces);
        }
        let mut seams: Vec<Seam> = Vec::new();
        if step.tangent_chain || chosen.len() > 1 {
            let mut of: Vec<Option<usize>> = vec![None; all.walls.len()];
            for &face in &walls[0].faces {
                of[face] = Some(0);
            }
            let mut beside: Vec<Vec<usize>> = vec![Vec::new(); all.walls.len()];
            for (index, edge) in all.record.edges.iter().enumerate() {
                if let [a, b] = edge.uses.as_slice() {
                    if a.face != b.face {
                        beside[a.face as usize].push(index);
                        beside[b.face as usize].push(index);
                    }
                }
            }
            let mut read = vec![false; all.record.edges.len()];
            let mut next = 0;
            while next < walls.len() {
                for face in walls[next].faces.clone() {
                    for &index in &beside[face] {
                        if std::mem::replace(&mut read[index], true) {
                            continue;
                        }
                        let edge = &all.record.edges[index];
                        let other = edge
                            .uses
                            .iter()
                            .map(|used| used.face as usize)
                            .find(|&other| other != face)
                            .unwrap_or(face);
                        if of[other] == Some(next)
                            || all.walls[other].is_none()
                            || !(step.tangent_chain || allowed.contains(&other))
                        {
                            continue;
                        }
                        let made = if of[other].is_none() {
                            Some(all.on(other)?)
                        } else {
                            None
                        };
                        let onto = made.as_ref().unwrap_or_else(|| &walls[of[other].unwrap()]);
                        let Some((ends, inward)) =
                            all.seam(edge, (&walls[next], face), (onto, other))?
                        else {
                            continue;
                        };
                        if !all.bounds(face, ends[0], inward[0])
                            || !all.bounds(other, ends[0], inward[1])
                        {
                            continue;
                        }
                        if let Some(made) = made {
                            for &face in &made.faces {
                                of[face] = Some(walls.len());
                            }
                            walls.push(made);
                        }
                        seams.push(Seam {
                            ends,
                            sides: [(next, inward[0]), (of[other].unwrap(), inward[1])],
                        });
                    }
                }
                next += 1;
            }
            if chosen.iter().any(|&face| of[face].is_none()) {
                return Err(NOT_SMOOTH.into());
            }
        }
        Ok(Self {
            body,
            order: all.order,
            walls,
            seams,
        })
    }

    pub fn holds(&self, wall: usize, point: Vec3) -> Result<bool, String> {
        for &face in &self.walls[wall].faces {
            if on_face(self.body, &self.order, face, point)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// A point inside each face of the wall.
    pub fn insides(&self, wall: usize) -> Result<Vec<Vec3>, String> {
        let body = &self.body.solid.body;
        self.walls[wall]
            .faces
            .iter()
            .map(|&face| body.face_internal_point(&self.order, face).map(Into::into))
            .collect::<Result<_, _>>()
            .map_err(at("Find the profile on the face"))
    }

    /// Whether `point` is within the outer boundary of a face of the wall, as over a hole in it.
    fn surrounds(&self, wall: usize, point: Vec3) -> Result<bool, String> {
        for &face in &self.walls[wall].faces {
            let body = &self.body.solid.body;
            if body
                .point_within_face_outline(&self.order, face, point.into(), ON_FACE)
                .map_err(at("Find the profile on the face"))?
                .is_some()
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Where the line through `from` along `direction` meets the faces, and which wall there: the
    /// first wall before the others, the nearest place before the further ones, or the last of
    /// them with `flip`. A place off the faces is taken only when there is none on them.
    pub fn place(
        &self,
        from: Vec3,
        direction: Vec3,
        flip: bool,
    ) -> Result<Option<(usize, Vec3)>, String> {
        let mut on = Vec::new();
        let mut off = Vec::new();
        for (wall, WallFaces { wall: surface, .. }) in self.walls.iter().enumerate() {
            for hit in surface.hits(from, direction) {
                if self.surrounds(wall, hit)? {
                    on.push((wall, hit));
                } else if wall == 0 {
                    off.push((wall, hit));
                }
            }
        }
        if on.is_empty() {
            on = off;
        }
        let far = |&(_, hit): &(usize, Vec3)| dot(hit - from, hit - from);
        // Sorting keeps the order of equally near places, which is the one the hits came in.
        on.sort_by(|a, b| {
            (a.0 != 0).cmp(&(b.0 != 0)).then_with(|| match (a.0, b.0) {
                (0, 0) => std::cmp::Ordering::Equal,
                _ => far(a).total_cmp(&far(b)),
            })
        });
        Ok(if flip { on.last() } else { on.first() }.copied())
    }

    /// Lays `regions` from `wrap` on the wall `wall` over the walls that go on from it, cut along
    /// the seams between them.
    pub fn unroll(
        &self,
        wall: usize,
        wrap: Wrap,
        regions: Vec<Region2>,
    ) -> Result<Vec<Patch>, String> {
        let first = Patch {
            wall,
            wrap,
            regions,
            cell: Vec::new(),
        };
        let mut waiting = VecDeque::from([(first, None)]);
        let mut patches: Vec<Patch> = Vec::new();
        while let Some((mut patch, entered)) = waiting.pop_front() {
            if patches.len() + waiting.len() >= MOST_PATCHES {
                return Err(TOO_LONG.into());
            }
            for (index, under) in self.seams_from(&patch, entered) {
                let seam = &self.seams[index];
                let here = usize::from(seam.sides[0].0 != patch.wall);
                let (to, onward) = seam.sides[1 - here];
                let Some((along, across)) = patch.wrap.seam_axes(under, onward) else {
                    continue;
                };
                let (inside, beyond) = cut(&patch.regions, under[0], along, across)?;
                if beyond.is_empty() {
                    continue;
                }
                let surface = &self.walls[to];
                let wrap = patch
                    .wrap
                    .onto(&surface.wall, seam.ends, under, onward, surface.open)
                    .ok_or("The profile cannot be laid across the edge between two faces.")?;
                let mut cell = patch.cell.clone();
                cell.push((under[0], across));
                patch.cell.push((under[0], across * -1.0));
                patch.regions = inside;
                let next = Patch {
                    wall: to,
                    wrap,
                    regions: beyond,
                    cell,
                };
                waiting.push_back((next, Some(index)));
            }
            if !patch.regions.is_empty() {
                patch.wrap = patch.wrap.over(&patch.regions);
                if patches.iter().any(|other| other.overlaps(&patch)) {
                    return Err(TOO_LONG.into());
                }
                patches.push(patch);
            }
        }
        Ok(patches)
    }

    /// The seams that bound the patch, nearest first, with the sketch points under their ends.
    fn seams_from(&self, patch: &Patch, entered: Option<usize>) -> Vec<(usize, [Vec2; 2])> {
        let rest = patch.wrap.rest();
        let mut seams: Vec<(f64, usize, [Vec2; 2])> = self
            .seams
            .iter()
            .enumerate()
            .filter(|(index, _)| Some(*index) != entered)
            .filter_map(|(index, seam)| {
                let (_, inward) = seam.sides.iter().find(|(wall, _)| *wall == patch.wall)?;
                let under = patch.wrap.seam(seam.ends, *inward)?;
                let (_, across) = patch.wrap.seam_axes(under, *inward)?;
                Some((dot2(rest - under[0], across).abs(), index, under))
            })
            .collect();
        seams.sort_by(|a, b| a.0.total_cmp(&b.0));
        seams
            .into_iter()
            .map(|(_, index, under)| (index, under))
            .collect()
    }
}

fn dot2(a: Vec2, b: Vec2) -> f64 {
    a.x * b.x + a.y * b.y
}

/// `regions` on this side of the line through `on` along `along`, and beyond it, where `across`
/// leads.
fn cut(
    regions: &[Region2],
    on: Vec2,
    along: Vec2,
    across: Vec2,
) -> Result<(Vec<Region2>, Vec<Region2>), String> {
    let (mut inside, mut beyond) = (Vec::new(), Vec::new());
    for region in regions {
        let (mut low, mut high) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
        for segment in &region.outer.segs {
            for i in 0..=32 {
                let p = segment_point(segment, f64::from(i) / 32.0) - on;
                for (axis, at) in [dot2(p, along), dot2(p, across)].into_iter().enumerate() {
                    low[axis] = low[axis].min(at);
                    high[axis] = high[axis].max(at);
                }
            }
        }
        if high[1] <= PAST_SEAM {
            inside.push(region.clone());
            continue;
        }
        if low[1] >= -PAST_SEAM {
            beyond.push(region.clone());
            continue;
        }
        // The part of the plane past the line that the region can reach.
        let spare = 1.0 + (high[0] - low[0]) + (high[1] - low[1]);
        let corner = |a: f64, b: f64| on + along * a + across * b;
        let corners = [
            corner(low[0] - spare, 0.0),
            corner(high[0] + spare, 0.0),
            corner(high[0] + spare, high[1] + spare),
            corner(low[0] - spare, high[1] + spare),
        ];
        let past = normalize_region(Region2 {
            outer: Loop2 {
                segs: (0..4)
                    .map(|i| Seg2::Line {
                        a: corners[i],
                        b: corners[(i + 1) % 4],
                    })
                    .collect(),
            },
            holes: Vec::new(),
        });
        for (side, operation) in [
            (&mut inside, BooleanOp::Subtract),
            (&mut beyond, BooleanOp::Intersect),
        ] {
            side.extend(
                planar_regions_boolean(
                    std::slice::from_ref(region),
                    std::slice::from_ref(&past),
                    operation,
                    EXTRUDE_TOLERANCE,
                )
                .map_err(at("Cut the profile along the edge between two faces"))?
                .into_iter()
                .map(normalize_region),
            );
        }
    }
    Ok((inside, beyond))
}

impl Patch {
    /// Whether two parts of the profiles that went round the body lie on one another.
    fn overlaps(&self, other: &Self) -> bool {
        self.wall == other.wall && (self.covers(other) || other.covers(self))
    }

    fn covers(&self, other: &Self) -> bool {
        other
            .regions
            .iter()
            .flat_map(|region| &region.outer.segs)
            .flat_map(|segment| (0..8).map(|i| segment_point(segment, f64::from(i) / 8.0)))
            .any(|p| self.holds(self.wrap.sketch(other.wrap.place(p, 0.0)).0))
    }

    /// Whether a profile laid here has `p` inside.
    pub fn holds(&self, p: Vec2) -> bool {
        self.regions
            .iter()
            .any(|region| matches!(region_place(region, p), Ok(RegionPlace::Inside)))
    }

    /// How far within the part of the sketch laid here `p` lies; below zero past its edge.
    pub fn within(&self, p: Vec2) -> f64 {
        self.cell
            .iter()
            .map(|&(on, inward)| dot2(p - on, inward))
            .fold(f64::INFINITY, f64::min)
    }

    /// The lines the sketch was cut along to lie here.
    #[cfg(any(test, target_arch = "wasm32"))]
    pub fn cuts(&self) -> &[(Vec2, Vec2)] {
        &self.cell
    }
}

/// The patch the sketch point `p` lies on.
#[cfg(any(test, target_arch = "wasm32"))]
pub(super) fn patch_at(patches: &[Patch], p: Vec2) -> &Patch {
    patches
        .iter()
        .max_by(|a, b| a.within(p).total_cmp(&b.within(p)))
        .expect("an emboss has a patch")
}
