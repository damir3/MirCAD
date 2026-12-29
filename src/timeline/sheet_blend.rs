//! Fillet and Chamfer on the inner edges of a surface.

use solidcore_ops::history::{FaceOrigin, History, Made, recorded_into};
use solidcore_ops::stitch::{gather, stitch};
use solidcore_ops::sweep::{Curve as SweepCurve, planar_faces};
use solidcore_ops::trim::remove_faces;
use solidcore_ops::{Body, Order};
use solidcore_record::Vec3;
use solidcore_record::brep::Brep;

use crate::model::at;

use super::math::dot;
use super::naming::{edge_middle, finish_body, finish_surface, is_open, open_edges};
use super::patch::common_plane;
use super::sheets::through;
use super::sweep::reverse_sweep_curve;
use super::{BodyKind, ModelBody};

/// How far, in mm, the end of a new open edge may be from the old ones.
const SAME: f64 = 1e-3;

const TORN: &str = "The new faces would leave a gap where these edges meet. Choose fewer edges \
                    there, or a smaller size.";

const CORNER: &str = "A corner with all its edges chosen needs flat openings in the surface. \
                      Leave one of these edges out.";

impl ModelBody {
    /// The body `blend` makes of this one, and its history. The kernel builds some corners only
    /// on a solid, so where a surface has a corner with all its edges chosen, or `blend` fails,
    /// its flat openings are covered for the time of the blend.
    pub(super) fn blended(
        &self,
        record: &Brep,
        order: &Order,
        edges: &[usize],
        blend: impl Fn(&Body, &Brep, &Order, &[usize]) -> Result<(Body, History), String>,
    ) -> Result<(Body, History), String> {
        let base = &self.solid.body;
        if self.kind == BodyKind::Solid {
            return blend(base, record, order, edges);
        }
        if edges.iter().any(|&edge| is_open(&record.edges[edge])) {
            return Err("Choose edges between two faces. An open edge has only one.".into());
        }
        let corner = has_whole_corner(record, edges);
        let direct = blend(base, record, order, edges).and_then(|(body, history)| {
            if torn(base, record, order, &body, &history)? {
                return Err(TORN.into());
            }
            Ok((body, history))
        });
        if direct.is_ok() && !corner {
            return direct;
        }
        let Some((solid, covered)) = covered(base, record, order)? else {
            return direct.map_err(|error| if corner { CORNER.into() } else { error });
        };
        let (solid_record, solid_order) = solid.to_record().map_err(at("Read covered surface"))?;
        let picked: Option<Vec<usize>> = edges
            .iter()
            .map(|&edge| covered.edges.iter().position(|from| from[..] == [edge]))
            .collect();
        let picked = picked.ok_or("The edges could not be followed.")?;
        let blended = blend(&solid, &solid_record, &solid_order, &picked)?;
        let (body, history) = uncovered(blended, &covered)?;
        if torn(base, record, order, &body, &history)? {
            return Err(TORN.into());
        }
        if turned(base, order, &body, &history)? {
            let (_, order) = body.to_record().map_err(at("Read blended surface"))?;
            body.turn_over(&order)
                .map_err(at("Turn the blended surface"))?;
            // A surface turned over may be recorded in another order.
            let (_, now) = body.to_record().map_err(at("Read blended surface"))?;
            if now.faces != order.faces || now.edges != order.edges {
                return Err("The blended surface could not be followed.".into());
            }
        }
        Ok((body, history))
    }

    /// This body with its edges blended, named as a solid again or as a surface. The open edges
    /// a new face has where the blend runs out of a surface are named `end`.
    pub(super) fn finish_blend(
        &self,
        body: Body,
        history: &History,
        feature: u32,
    ) -> Result<ModelBody, String> {
        if self.kind == BodyKind::Solid {
            return finish_body(self.id, body, Some((self, history)), feature, &[]);
        }
        let (record, _) = body.to_record().map_err(at("Read blended surface"))?;
        let ends: Vec<_> = open_edges(&record)
            .into_iter()
            .filter(|&edge| history.edges[edge].is_empty())
            .filter_map(|edge| Some(("end".to_owned(), edge_middle(&record.edges[edge])?)))
            .collect();
        let mut body = finish_surface(self.id, body, Some((self, history)), feature, &[], &ends)?;
        body.number_borders("end")?;
        Ok(body)
    }
}

/// Whether all the edges of a corner of three or more are among `edges`.
fn has_whole_corner(record: &Brep, edges: &[usize]) -> bool {
    let mut count = vec![(0usize, 0usize); record.vertices.len()];
    for (index, edge) in record.edges.iter().enumerate() {
        for &vertex in &edge.vertices {
            let (all, chosen) = &mut count[vertex as usize];
            *all += 1;
            *chosen += usize::from(edges.contains(&index));
        }
    }
    count
        .into_iter()
        .any(|(all, chosen)| all >= 3 && chosen == all)
}

/// Whether `body` has open edges inside the surface it is made from: the ends of a new one lie
/// on the open edges of `record`, unless the new faces do not meet.
fn torn(
    base: &Body,
    record: &Brep,
    order: &Order,
    body: &Body,
    history: &History,
) -> Result<bool, String> {
    let (after, _) = body.to_record().map_err(at("Read blended surface"))?;
    let old = open_edges(record);
    for edge in open_edges(&after) {
        if let [source] = history.edges[edge][..]
            && is_open(&record.edges[source])
        {
            continue;
        }
        for vertex in after.edges[edge].vertices {
            let point = after.vertices[vertex as usize].point;
            let mut on = false;
            for &old in &old {
                let nearest = base
                    .edge_closest_point(order, old, point)
                    .map_err(at("Check the blended surface"))?;
                if nearest.is_some_and(|nearest| nearest.distance <= SAME) {
                    on = true;
                    break;
                }
            }
            if !on {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// The surface with its openings covered, as a solid. None unless they are all flat.
fn covered(base: &Body, record: &Brep, order: &Order) -> Result<Option<(Body, History)>, String> {
    let Some(loops) = openings(record)? else {
        return Ok(None);
    };
    // Openings in one plane are covered together: one may lie inside another.
    let mut flat: Vec<(Vec3, Vec3, Vec<SweepCurve>)> = Vec::new();
    for curves in loops {
        let Some(plane) = common_plane(&curves) else {
            return Ok(None);
        };
        let normal = super::math::cross(plane.x, plane.y);
        let same = flat.iter_mut().find(|(origin, other, _)| {
            dot(normal, *other).abs() > 1.0 - 1e-9
                && dot(plane.origin - *origin, *other).abs() < SAME
        });
        match same {
            Some((_, _, all)) => all.extend(curves),
            None => flat.push((plane.origin, normal, curves)),
        }
    }
    let mut lids = Vec::with_capacity(flat.len());
    for (_, _, curves) in &flat {
        match planar_faces(curves) {
            Ok(lid) => lids.push(lid),
            Err(_) => return Ok(None),
        }
    }
    let made = recorded_into(base, order, Made::Plain, || {
        let bodies: Vec<&Body> = std::iter::once(base).chain(&lids).collect();
        Ok(stitch(gather(&bodies)?, SAME)?.0)
    });
    let Ok((solid, history)) = made else {
        return Ok(None);
    };
    let (closed, _) = solid.to_record().map_err(at("Read covered surface"))?;
    let whole = BodyKind::of(&closed) == BodyKind::Solid && open_edges(&closed).is_empty();
    Ok(whole.then_some((solid, history)))
}

/// The open edges of `record` as closed loops of curves. None where they branch.
fn openings(record: &Brep) -> Result<Option<Vec<Vec<SweepCurve>>>, String> {
    let mut left = open_edges(record);
    let mut loops = Vec::new();
    while let Some(first) = left.pop() {
        let [begin, mut end] = record.edges[first].vertices;
        let mut curves = pieces(record, first, false)?;
        while end != begin {
            let mut next = left
                .iter()
                .enumerate()
                .filter(|(_, edge)| record.edges[**edge].vertices.contains(&end));
            let (Some((place, _)), None) = (next.next(), next.next()) else {
                return Ok(None);
            };
            let edge = left.remove(place);
            let [a, b] = record.edges[edge].vertices;
            let back = b == end;
            curves.extend(pieces(record, edge, back)?);
            end = if back { a } else { b };
        }
        loops.push(curves);
    }
    Ok(Some(loops))
}

/// The curves of an edge, from its end to its start if `back`.
fn pieces(record: &Brep, edge: usize, back: bool) -> Result<Vec<SweepCurve>, String> {
    let edge = &record.edges[edge];
    let curve = edge.nurbs.as_deref().unwrap_or(&edge.curve);
    let mut pieces =
        SweepCurve::from_record(curve, edge.interval).map_err(at("Read an open edge"))?;
    if back {
        pieces.reverse();
        pieces.iter_mut().for_each(reverse_sweep_curve);
    }
    Ok(pieces)
}

/// A blended solid without the lids `covered` put on its surface, with its history relative to
/// that surface.
fn uncovered(
    (solid, blended): (Body, History),
    covered: &History,
) -> Result<(Body, History), String> {
    let (_, order) = solid.to_record().map_err(at("Read blended solid"))?;
    let lids: Vec<usize> = blended
        .faces
        .iter()
        .enumerate()
        .filter(|(_, face)| {
            face.origins.iter().any(|origin| match origin {
                FaceOrigin::Face(face) => covered.faces[*face].origins.is_empty(),
                _ => false,
            })
        })
        .map(|(face, _)| face)
        .collect();
    let (body, opened) = recorded_into(&solid, &order, Made::Plain, || {
        remove_faces(&solid, &order, &lids)
    })
    .map_err(at("Uncover the surface"))?;
    Ok((body, through(covered, through(&blended, opened))))
}

/// Whether `body` faces the other way than the surface it is made from.
fn turned(base: &Body, order: &Order, body: &Body, history: &History) -> Result<bool, String> {
    let (record, after) = body.to_record().map_err(at("Read blended surface"))?;
    for (index, edge) in record.edges.iter().enumerate() {
        let [source] = history.edges[index][..] else {
            continue;
        };
        for usage in &edge.uses {
            let face = usage.face as usize;
            let [FaceOrigin::Face(from)] = history.faces[face].origins[..] else {
                continue;
            };
            if let (Ok(now), Ok(then)) = (
                body.face_normal_at_edge(&after, index, face),
                base.face_normal_at_edge(order, source, from),
            ) {
                return Ok(dot(now.value.into(), then.value.into()) < 0.0);
            }
        }
    }
    Ok(false)
}
