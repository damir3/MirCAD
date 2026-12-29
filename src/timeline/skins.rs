//! Loft and Sweep as surfaces: sheets without ends, over curves that join end to end.

use std::collections::HashSet;

use solidcore_ops::Body;
use solidcore_ops::sweep::{
    Curve as SweepCurve, Ends, LoftLeave, SweepFrame, loft_sheet_leaving, sweep_placed,
};
use solidcore_record::Vec3;
use solidcore_record::brep::{Brep, Loop};

use crate::model::{at, is_surface};
use crate::sweep_follow::{IDENTITY, has_corners, place, start_at_profile, sweep_follow_sheet};

use super::math::{cross, dot, magnitude, mat_mul_vec, rotation_mat, unit};
use super::naming::{edge_middle, finish_surface, is_open};
use super::patch::{PatchSide, cut_in_two, in_a_chain, joined, length};
use super::profile::{CurveSide, merge_curve_arcs, seg_point};
use super::steps::{SurfaceLoftStep, SurfaceSweepStep, SweepOrientation};
use super::surfaces::{chain, ends, placed};
use super::sweep::{
    assemble_sweep_path, eval_sweep_curve, reverse_sweep_curve, sweep_with_stations,
};
use super::{ModelBody, Part};

/// The most curves a section of a loft may have.
const MAX_CURVES: usize = 200;
/// The turn, as a cosine, within which a curve closed on itself has no corner: one degree.
const STRAIGHT_ON: f64 = 0.999_847_7;

/// Whether two curves are straight and run the same way.
fn along(a: &SweepCurve, b: &SweepCurve) -> bool {
    let direction = |curve: &SweepCurve| match curve {
        SweepCurve::Line { start, end } => unit(Vec3::from(*end) - Vec3::from(*start)),
        _ => None,
    };
    direction(a)
        .zip(direction(b))
        .is_some_and(|(a, b)| magnitude(cross(a, b)) < 1e-9)
}

/// The faces and the open edges of a sheet that curves were carried into.
#[derive(Default)]
struct Strips {
    /// Each face, the curve it was made by, and how far along it stands.
    walls: Vec<(usize, usize, f64)>,
    borders: Vec<(String, Vec3)>,
}

impl Part {
    /// A surface through sections, each a chain of curves, straight between two of them and
    /// smooth through more. Its faces are named `side:<curve>` by the curves of the first; its
    /// open edges are `start` and `end` on the first and last, `from` and `to` at the ends of
    /// open ones.
    pub(super) fn loft_surface(&self, step: &SurfaceLoftStep) -> Result<ModelBody, String> {
        if step.profiles.len() < 2 {
            return Err("Select at least two profiles to loft.".into());
        }
        let mut sections = Vec::with_capacity(step.profiles.len());
        for (index, profile) in step.profiles.iter().enumerate() {
            let sides = self.surface_curves(&profile.curves)?;
            let (sides, closed) =
                in_a_chain(sides).map_err(|error| format!("Profile {}: {error}", index + 1))?;
            if sides.len() > MAX_CURVES {
                return Err(format!("Profile {} has too many curves.", index + 1));
            }
            sections.push((sides, closed));
        }
        let closed = sections[0].1;
        if sections.iter().any(|section| section.1 != closed) {
            return Err("Choose either open profiles only or closed ones only.".into());
        }
        let sections: Vec<Vec<PatchSide>> = sections.into_iter().map(|section| section.0).collect();
        let sections = matched(sections, closed);
        let curves: Vec<Vec<SweepCurve>> = sections
            .iter()
            .map(|section| section.iter().map(|side| side.curve.clone()).collect())
            .collect();
        let degree = (curves.len() - 1).min(3) as u32;
        // Spaced the way saved lofts were made; the other spacing changes their shape.
        let (body, _) = loft_sheet_leaving(&curves, degree, [LoftLeave::default(); 2], true)
            .map_err(at("Loft profiles"))?;
        if !is_surface(&body)? {
            return Err("These profiles close into a solid. Loft them in Model.".into());
        }

        let first = &sections[0];
        let mut ids: Vec<&str> = Vec::new();
        for side in first {
            if !ids.contains(&side.name.as_str()) {
                ids.push(&side.name);
            }
        }
        let starts: Vec<(usize, [Vec3; 3])> = first
            .iter()
            .map(|side| {
                let curve = ids.iter().position(|id| *id == side.name).unwrap_or(0);
                (
                    curve,
                    [0.0, 0.5, 1.0].map(|s| eval_sweep_curve(&side.curve, s).0),
                )
            })
            .collect();
        let stops = (!closed).then(|| {
            // Named by the ends of the curves, whichever way the chain runs.
            let [begin, finish] = tips(first);
            let last = first[first.len() - 1].reversed;
            [
                (if first[0].reversed { "to" } else { "from" }, begin),
                (if last { "from" } else { "to" }, finish),
            ]
        });
        let strips = strips(&body, &starts, stops)?;
        let mut body = finish_surface(step.id.into(), body, None, step.id, &[], &strips.borders)?;
        body.name_walls(step.id, strips.walls, &ids);
        Ok(body)
    }

    /// The surface a chain of sketch curves sweeps along a path, named as
    /// [`Self::extrude_surface`] names its own.
    pub(super) fn sweep_surface(&self, step: &SurfaceSweepStep) -> Result<ModelBody, String> {
        if !step.twist.is_finite() || step.twist.abs() > 1440.0 {
            return Err("Twist must be between -1440° and +1440°.".into());
        }
        if !step.end_scale.is_finite() || !(0.01..=100.0).contains(&step.end_scale) {
            return Err("End scale must be between 0.01 and 100.".into());
        }
        if step.support.is_some() && step.plane.is_some() {
            return Err("A face sketch cannot also use a separate plane.".into());
        }
        if step.path.is_empty() {
            return Err("Select a path to sweep along.".into());
        }
        let plane = self.profile_plane(step.support.as_ref(), step.plane, &[])?;
        let curves: Vec<CurveSide> = step.curves.iter().cloned().map(merge_curve_arcs).collect();
        let chain = chain(&curves, "sweep")?;
        let segments = chain.segments(&curves);
        let profile = placed(&segments, &plane)?;
        let on = |at: solidcore_record::Vec2| plane.origin + plane.x * at.x + plane.y * at.y;
        let middles: Vec<Vec3> = segments
            .iter()
            .map(|segment| on(seg_point(segment, 0.5)))
            .collect();
        let center = middles.iter().fold(Vec3::ZERO, |sum, &point| sum + point)
            * (1.0 / middles.len() as f64);

        let raw = self.sweep_path(&step.path, step.chain_selection)?;
        let (mut path, closed) = assemble_sweep_path(raw, plane, center)?;
        if closed {
            path = start_at_profile(path, plane, center)?;
        }
        let plain = step.twist.abs() <= 1e-6 && (step.end_scale - 1.0).abs() <= 1e-6;
        let square = step.orientation == SweepOrientation::Perpendicular;
        if closed && !plain {
            return Err("A surface along a closed path takes no Twist and no End Scale.".into());
        }
        if plain
            && !square
            && path
                .iter()
                .any(|part| profile.iter().any(|curve| along(curve, part)))
        {
            return Err(
                "A curve runs along a straight part of the path, where it makes no \
                        surface. Use the Perpendicular orientation, or another curve."
                    .into(),
            );
        }
        if !plain && square && has_corners(&path, closed) {
            return Err(
                "Twist and End Scale need a path without corners. Round its corners, or use \
                 the Parallel orientation."
                    .into(),
            );
        }
        let (body, start) = if plain && square {
            sweep_follow_sheet(&profile, plane, &path, closed)?
        } else if plain {
            let swept = sweep_placed(&profile, &path, SweepFrame::Translate, false)
                .map_err(at("Sweep curves"))?;
            (swept.0, IDENTITY)
        } else {
            let swept = sweep_with_stations(
                &profile,
                plane,
                &path,
                Ends::Open,
                step.orientation,
                step.twist,
                step.end_scale,
            )?;
            (swept.0, IDENTITY)
        };
        if !is_surface(&body)? {
            return Err("These curves close into a solid. Sweep their profile in Model.".into());
        }

        let on = |at| place(&start, on(at));
        let mut starts = Vec::with_capacity(middles.len());
        for (index, curve) in curves.iter().enumerate() {
            for segment in &curve.segments {
                starts.push((index, [0.0, 0.5, 1.0].map(|s| on(seg_point(segment, s)))));
            }
        }
        let stops = chain.stops.as_ref().map(|stops| {
            [0, 1].map(|end| {
                let stop = &stops[end];
                let name = if stop.last { "to" } else { "from" };
                (name, on(ends(&curves[stop.curve])[usize::from(stop.last)]))
            })
        });
        let strips = strips(&body, &starts, stops)?;
        let mut body = finish_surface(step.id.into(), body, None, step.id, &[], &strips.borders)?;
        let ids: Vec<&str> = curves.iter().map(|curve| curve.id.as_str()).collect();
        body.name_walls(step.id, strips.walls, &ids);
        Ok(body)
    }
}

/// Follows curves over the sheet they were carried into: from the edge through each of
/// `starts`, the first, middle and last point of the curve of that number, across one face after another. `stops` are the
/// two ends of a chain that is open, and the names of the edges they are carried along.
fn strips(
    body: &Body,
    starts: &[(usize, [Vec3; 3])],
    stops: Option<[(&str, Vec3); 2]>,
) -> Result<Strips, String> {
    let (record, order) = body.to_record().map_err(at("Read the surface"))?;
    let mut found = Strips::default();
    let mut seen = HashSet::new();
    let mut walls = Vec::new();
    let through = |edges: &mut dyn Iterator<Item = usize>, point: Vec3| {
        let mut nearest: Option<(usize, f64)> = None;
        for index in edges {
            let near = body
                .edge_closest_point(&order, index, point.into())
                .map_err(at("Name the surface"))?;
            if let Some(near) = near {
                if nearest.is_none_or(|(_, distance)| near.distance < distance) {
                    nearest = Some((index, near.distance));
                }
            }
        }
        Ok::<_, String>(
            nearest
                .filter(|(_, distance)| *distance <= 1e-3)
                .map(|near| near.0),
        )
    };
    for (rank, &(curve, [first, point, last])) in starts.iter().enumerate() {
        let Some(start) = through(&mut (0..record.edges.len()), point)? else {
            // Carried right round, a curve leaves no edge where it started. Its face is the one
            // both its ends go round.
            for face in 0..record.faces.len() {
                let round = outline(&record, face);
                let mut holds = !seen.contains(&face);
                for end in [first, last] {
                    holds = holds && through(&mut round.iter().copied(), end)?.is_some();
                }
                if !holds {
                    continue;
                }
                seen.insert(face);
                walls.push((face, curve, rank as f64));
                for (name, stop) in stops.iter().flatten() {
                    let mut open = round
                        .iter()
                        .copied()
                        .filter(|&edge| is_open(&record.edges[edge]));
                    if let Some(middle) =
                        through(&mut open, *stop)?.and_then(|edge| edge_middle(&record.edges[edge]))
                    {
                        found.borders.push(((*name).into(), middle));
                    }
                }
                break;
            }
            continue;
        };
        let mut edge = start;
        if let (true, Some(middle)) = (
            is_open(&record.edges[start]),
            edge_middle(&record.edges[start]),
        ) {
            found.borders.push(("start".into(), middle));
        }
        // The corner of the sheet each end of the chain is carried through.
        let mut corners = stops.map(|stops| {
            stops.map(|(name, stop)| {
                let corner = record.edges[start].vertices.into_iter().find(|&vertex| {
                    let point = Vec3::from(record.vertices[vertex as usize].point);
                    magnitude(point - stop) <= 1e-3
                });
                (name, corner)
            })
        });
        let mut from = None;
        for along in 0.. {
            let Some(face) = record.edges[edge]
                .uses
                .iter()
                .map(|used| used.face as usize)
                .find(|&face| Some(face) != from && !seen.contains(&face))
            else {
                break;
            };
            seen.insert(face);
            walls.push((face, curve, rank as f64 + f64::from(along) * 1e-4));
            let round = outline(&record, face);
            let ends = record.edges[edge].vertices;
            if let Some(corners) = &mut corners {
                for (name, corner) in corners {
                    let Some(at) = *corner else { continue };
                    let side = round.iter().copied().find(|&other| {
                        other != edge
                            && is_open(&record.edges[other])
                            && record.edges[other].vertices.contains(&at)
                    });
                    *corner = side.map(|side| {
                        if let Some(middle) = edge_middle(&record.edges[side]) {
                            found.borders.push(((*name).into(), middle));
                        }
                        let [a, b] = record.edges[side].vertices;
                        if a == at { b } else { a }
                    });
                }
            }
            let mut across = round.iter().copied().filter(|&other| {
                other != edge
                    && !record.edges[other]
                        .vertices
                        .iter()
                        .any(|vertex| ends.contains(vertex))
            });
            let (Some(next), None) = (across.next(), across.next()) else {
                break;
            };
            if let (true, Some(middle)) = (
                is_open(&record.edges[next]),
                edge_middle(&record.edges[next]),
            ) {
                found.borders.push(("end".into(), middle));
                break;
            }
            from = Some(face);
            edge = next;
        }
    }
    found.walls = walls;
    Ok(found)
}

/// The edges round a face, each once.
fn outline(record: &Brep, face: usize) -> Vec<usize> {
    let mut found = Vec::new();
    for ring in &record.faces[face].loops {
        if let Loop::Edges { edges } = ring {
            for used in edges {
                if !found.contains(&(used.edge as usize)) {
                    found.push(used.edge as usize);
                }
            }
        }
    }
    found
}

/// The sections of a loft with as many curves each, run the same way from the same place, so
/// that the curves of one number make one strip.
fn matched(mut sections: Vec<Vec<PatchSide>>, closed: bool) -> Vec<Vec<PatchSide>> {
    for index in 1..sections.len() {
        let (before, rest) = sections.split_at_mut(index);
        let (before, section) = (&before[index - 1], &mut rest[0]);
        let other_way = if closed {
            dot(facing(before), facing(section)) < 0.0
        } else {
            let ([a, b], [c, d]) = (tips(before), tips(section));
            let far = |p: Vec3, q: Vec3| magnitude(p - q);
            far(a, d) + far(b, c) < far(a, c) + far(b, d)
        };
        if other_way {
            section.reverse();
            for side in section {
                reverse_sweep_curve(&mut side.curve);
                side.reversed = !side.reversed;
            }
        }
    }
    let lead = (0..sections.len())
        .rev()
        .max_by_key(|&index| sections[index].len())
        .unwrap_or(0);
    let model = std::mem::take(&mut sections[lead]);
    let joints: Vec<Vec3> = model
        .iter()
        .map(|side| eval_sweep_curve(&side.curve, 0.0).0)
        .collect();
    let lengths: Vec<f64> = model.iter().map(|side| length(&side.curve)).collect();
    let center = middle(&model);
    let front = facing(&model);
    for (index, section) in sections.iter_mut().enumerate() {
        if index == lead {
            continue;
        }
        // Where the joints of the model would be on this section.
        let own = middle(section);
        let turn = |point: Vec3| {
            if !closed {
                return point;
            }
            let (from, to) = (front, facing(section));
            let axis = cross(from, to);
            let around = point - center;
            own + match unit(axis).filter(|_| magnitude(axis) > 1e-9) {
                Some(unit) => mat_mul_vec(
                    &rotation_mat(unit, magnitude(axis).atan2(dot(from, to))),
                    around,
                ),
                None => around,
            }
        };
        let wanted: Vec<Vec3> = joints.iter().map(|&joint| turn(joint)).collect();
        let sides = std::mem::take(section);
        let smooth = closed && sides.len() == 1 && is_smooth(&sides[0].curve);
        *section = smooth
            .then(|| recut(&sides[0], &wanted))
            .flatten()
            .unwrap_or_else(|| divided(sides, &wanted, &lengths, closed));
    }
    sections[lead] = model;
    sections
}

/// The two ends of a chain.
fn tips(section: &[PatchSide]) -> [Vec3; 2] {
    [
        eval_sweep_curve(&section[0].curve, 0.0).0,
        eval_sweep_curve(&section[section.len() - 1].curve, 1.0).0,
    ]
}

fn samples(section: &[PatchSide]) -> impl Iterator<Item = Vec3> + '_ {
    section
        .iter()
        .flat_map(|side| (0..16).map(|k| eval_sweep_curve(&side.curve, f64::from(k) / 16.0).0))
}

fn middle(section: &[PatchSide]) -> Vec3 {
    let (sum, count) = samples(section).fold((Vec3::ZERO, 0.0), |(sum, count), point| {
        (sum + point, count + 1.0)
    });
    sum * (1.0 / count)
}

/// The direction a closed section faces, the way it runs round it; zero for one that has none.
fn facing(section: &[PatchSide]) -> Vec3 {
    let points: Vec<Vec3> = samples(section).collect();
    let mut turning = Vec3::ZERO;
    for (index, &point) in points.iter().enumerate() {
        let next = points[(index + 1) % points.len()];
        turning = turning + cross(point - points[0], next - points[0]);
    }
    unit(turning).unwrap_or(Vec3::ZERO)
}

/// Whether a curve closed on itself runs on smoothly where it closes.
fn is_smooth(curve: &SweepCurve) -> bool {
    dot(
        eval_sweep_curve(curve, 0.0).1,
        eval_sweep_curve(curve, 1.0).1,
    ) >= STRAIGHT_ON
}

/// A smooth closed curve cut at its points nearest `wanted`, where those go round it in turn.
fn recut(side: &PatchSide, wanted: &[Vec3]) -> Option<Vec<PatchSide>> {
    let nearest = |point: Vec3| {
        let far = |s: f64| magnitude(eval_sweep_curve(&side.curve, s.rem_euclid(1.0)).0 - point);
        let mut best = (0..256)
            .map(|k| f64::from(k) / 256.0)
            .min_by(|&a, &b| far(a).total_cmp(&far(b)))
            .unwrap_or(0.0);
        let mut step = 1.0 / 256.0;
        while step > 1e-10 {
            step *= 0.5;
            for next in [best - step, best + step] {
                if far(next) < far(best) {
                    best = next;
                }
            }
        }
        // The start and the end are one place.
        let best = best.rem_euclid(1.0);
        if best > 1.0 - 1e-6 { 0.0 } else { best }
    };
    let start = nearest(*wanted.first()?);
    let mut cuts: Vec<f64> = wanted
        .iter()
        .map(|&point| start + (nearest(point) - start).rem_euclid(1.0))
        .collect();
    cuts.push(start + 1.0);
    if cuts.windows(2).any(|pair| pair[1] - pair[0] < 1e-3) {
        return None;
    }
    cuts.windows(2)
        .map(|pair| Some(side.part(round_part(&side.curve, pair[0], pair[1])?)))
        .collect()
}

/// The part of a closed curve from `a` to `b`, which may lie past its end, on the next round.
fn round_part(curve: &SweepCurve, a: f64, b: f64) -> Option<SweepCurve> {
    if a >= 1.0 {
        return Some(part(curve, a - 1.0, b - 1.0));
    }
    if b <= 1.0 + 1e-9 || matches!(curve, SweepCurve::Arc { .. }) {
        return Some(part(curve, a, b));
    }
    let mut whole = joined(vec![part(curve, a, 1.0), part(curve, 0.0, b - 1.0)]);
    (whole.len() == 1).then(|| whole.remove(0))
}

/// The part of a curve from `a` to `b`.
fn part(curve: &SweepCurve, a: f64, b: f64) -> SweepCurve {
    match curve {
        SweepCurve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => SweepCurve::Arc {
            center: *center,
            axis: *axis,
            reference: *reference,
            radius: *radius,
            start: start + (end - start) * a,
            end: start + (end - start) * b,
        },
        curve => {
            let head = if b < 1.0 - 1e-9 {
                let [head, _] = cut_in_two(curve, b);
                head
            } else {
                curve.clone()
            };
            if a > 1e-9 {
                let [_, tail] = cut_in_two(&head, a / b);
                tail
            } else {
                head
            }
        }
    }
}

/// A section of fewer curves than the model cut into as many. Its joints go with the joints of
/// the model nearest them in turn; a curve that stands for several of the model's is cut where
/// they are along their run.
fn divided(
    sides: Vec<PatchSide>,
    wanted: &[Vec3],
    lengths: &[f64],
    closed: bool,
) -> Vec<PatchSide> {
    let (own, model) = (sides.len(), wanted.len());
    let joints: Vec<Vec3> = sides
        .iter()
        .map(|side| eval_sweep_curve(&side.curve, 0.0).0)
        .collect();
    let cost = |joint: usize, place: usize| {
        let off = joints[joint] - wanted[place % model];
        dot(off, off)
    };
    // For each place of the first joint, the cheapest places of the others after it.
    let mut best: Option<(f64, Vec<usize>)> = None;
    for first in 0..if closed { model } else { 1 } {
        // costs[place] is that of the joints so far, the last of them at `first + place`.
        let spare = model - own;
        let mut costs = vec![f64::INFINITY; spare + 1];
        costs[0] = cost(0, first);
        let mut choices: Vec<Vec<usize>> = Vec::with_capacity(own);
        for joint in 1..own {
            let mut next = vec![f64::INFINITY; spare + 1];
            let mut chosen = vec![0; spare + 1];
            let mut least = (f64::INFINITY, 0);
            for skipped in 0..=spare {
                if costs[skipped] < least.0 {
                    least = (costs[skipped], skipped);
                }
                next[skipped] = least.0 + cost(joint, first + joint + skipped);
                chosen[skipped] = least.1;
            }
            costs = next;
            choices.push(chosen);
        }
        let (mut skipped, total) = costs
            .iter()
            .copied()
            .enumerate()
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .unwrap_or((0, f64::INFINITY));
        if best.as_ref().is_some_and(|(least, _)| *least <= total) {
            continue;
        }
        let mut places = vec![0; own];
        for joint in (1..own).rev() {
            places[joint] = first + joint + skipped;
            skipped = choices[joint - 1][skipped];
        }
        places[0] = first;
        best = Some((total, places));
    }
    let places = best.map_or_else(|| (0..own).collect(), |(_, places)| places);
    let mut made: Vec<(usize, PatchSide)> = Vec::with_capacity(model);
    for (joint, side) in sides.iter().enumerate() {
        let from = places[joint];
        let to = places.get(joint + 1).copied().unwrap_or(places[0] + model);
        let run: Vec<f64> = (from..to).map(|place| lengths[place % model]).collect();
        let total: f64 = run.iter().sum();
        let mut done = 0.0;
        for (step, length) in run.iter().enumerate() {
            let a = done / total;
            done += length;
            let b = if step + 1 == run.len() {
                1.0
            } else {
                done / total
            };
            made.push(((from + step) % model, side.part(part(&side.curve, a, b))));
        }
    }
    made.sort_by_key(|(place, _)| *place);
    made.into_iter().map(|(_, side)| side).collect()
}
