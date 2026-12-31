//! Loft and Sweep as surfaces: sheets without ends, over curves that join end to end.

use std::collections::HashSet;
use std::f64::consts::{PI, TAU};

use solidcore_ops::Body;
use solidcore_ops::sweep::railed::{RailLoft, SpaceRailSection, loft_rails_space};
use solidcore_ops::sweep::{Affine, revolve};
use solidcore_ops::sweep::{
    Curve as SweepCurve, Ends, LoftLeave, SweepFrame, loft_sheet_leaving, sweep_placed,
};
use solidcore_record::brep::{Brep, Loop};
use solidcore_record::{Plane, Vec3};

use crate::model::{at, is_surface};
use crate::sweep_follow::{
    IDENTITY, has_corners, place, placed_curve, rotation_about, start_at_profile,
    sweep_follow_sheet,
};

use super::math::{cross, dot, magnitude, mat_mul_vec, rotation_mat, unit};
use super::naming::{edge_middle, finish_surface, is_open};
use super::patch::{PatchSide, cut_in_two, in_a_chain, joined, length};
use super::profile::{CurveSide, merge_curve_arcs, seg_point};
use super::steps::{
    SurfaceCurve, SurfaceLoftStep, SurfaceRevolutionStep, SurfaceSweepStep, SweepOrientation,
    SweepPathItem,
};
use super::surfaces::{chain, ends, placed};
use super::sweep::{
    assemble_sweep_path, eval_sweep_curve, reverse_sweep_curve, sweep_with_stations,
};
use super::{ModelBody, Part};

/// How far apart, in mm, points that are the same are.
const JOIN: f64 = 1e-3;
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
        let body = if step.rails.is_empty() {
            loft_sheet_leaving(&curves, degree, [LoftLeave::default(); 2], true)
                .map_err(at("Loft profiles"))?
                .0
        } else {
            let rails = self.loft_rails(&step.rails)?;
            let sections: Vec<_> = curves
                .into_iter()
                .map(|curves| SpaceRailSection {
                    plane: None,
                    curves,
                })
                .collect();
            let how = RailLoft {
                cap: false,
                ..RailLoft::new(0.01)
            };
            loft_rails_space(&sections, &rails, &how).map_err(at("Loft rails"))?
        };
        if !is_surface(&body)? {
            return Err("These profiles close into a solid. Loft them in Model.".into());
        }

        let Named { ids, starts, stops } = named(&sections[0], closed);
        let strips = strips(&body, &starts, stops)?;
        let mut body = finish_surface(step.id.into(), body, None, step.id, &[], &strips.borders)?;
        body.name_walls(step.id, strips.walls, &ids);
        Ok(body)
    }

    /// The edges and splines chosen in place of sketch curves, in the order they run along
    /// their one chain; and whether the chain closes.
    fn spatial_profile(
        &self,
        chosen: &[SurfaceCurve],
        curves: &[CurveSide],
    ) -> Result<(Vec<PatchSide>, bool), String> {
        let flat = |item: &SurfaceCurve| matches!(item.curve, SweepPathItem::Sketch { .. });
        if !curves.is_empty() || chosen.iter().any(flat) {
            return Err(
                "Choose either curves of a sketch, or edges and splines as the profile.".into(),
            );
        }
        let (sides, closed) = in_a_chain(self.surface_curves(chosen)?)
            .map_err(|error| format!("The profile: {error}"))?;
        if sides.len() > MAX_CURVES {
            return Err("The profile has too many curves.".into());
        }
        Ok((sides, closed))
    }

    /// The walls a chain of curves in space sweeps about an axis, named as those of a loft are:
    /// `start` and `end` are the open edges where a turn that is not whole begins and stops.
    pub(super) fn revolve_spatial(&self, step: SurfaceRevolutionStep) -> Result<ModelBody, String> {
        if step.support.is_some() || step.plane.is_some() {
            return Err("Edges and splines have no sketch plane.".into());
        }
        let (sides, closed) = self.spatial_profile(&step.profile, &step.curves)?;
        // With no sketch plane, the axis is taken as it lies.
        let (origin, axis) = self.axis_line(step.axis, Plane::XY)?;
        check_turned(&sides, closed, origin, axis, step.sweep_angle.to_radians())?;

        let motion = rotation_about(origin, axis, step.start_angle.to_radians());
        let profile: Vec<SweepCurve> = sides
            .iter()
            .map(|side| placed_curve(&side.curve, &motion))
            .collect();
        let body = revolve(
            &profile,
            origin.into(),
            axis.into(),
            step.sweep_angle.to_radians(),
            false,
        )
        .map_err(at("Revolve curves"))?;
        if !is_surface(&body)? {
            return Err(
                "These curves close into a solid. Turn them through less than 360°.".into(),
            );
        }
        let Named { ids, starts, stops } = named(&sides, closed);
        let turned = |point| place(&motion, point);
        let starts: Vec<_> = starts
            .into_iter()
            .map(|(curve, points)| (curve, points.map(turned)))
            .collect();
        let stops = stops.map(|stops| stops.map(|(name, point)| (name, turned(point))));
        let strips = strips(&body, &starts, stops)?;
        let mut body = finish_surface(step.id.into(), body, None, step.id, &[], &strips.borders)?;
        body.name_walls(step.id, strips.walls, &ids);
        Ok(body)
    }

    /// The surface a chain of curves in space sweeps along a path, named as that of a loft is.
    fn sweep_spatial(&self, step: &SurfaceSweepStep) -> Result<ModelBody, String> {
        if step.support.is_some() || step.plane.is_some() {
            return Err("Edges and splines have no sketch plane.".into());
        }
        let (sides, closed_profile) = self.spatial_profile(&step.profile, &step.curves)?;
        let profile: Vec<SweepCurve> = sides.iter().map(|side| side.curve.clone()).collect();
        let near = |point: Vec3| {
            samples(&sides)
                .map(|sample| magnitude(sample - point))
                .fold(f64::INFINITY, f64::min)
        };
        let center = middle(&sides);

        let raw = self.sweep_path(&step.path, step.chain_selection)?;
        let (mut path, closed) = assemble_sweep_path(raw, Plane::XY, center)?;
        let station = |path: &[SweepCurve], index: usize, s: f64| eval_sweep_curve(&path[index], s);
        // The profile has no plane of its own: the path starts where it comes nearest to it,
        // and the plane square to the path there stands for the profile's.
        if !closed
            && near(station(&path, path.len() - 1, 1.0).0) + 1e-4 < near(station(&path, 0, 0.0).0)
        {
            path.reverse();
            path.iter_mut().for_each(reverse_sweep_curve);
        }
        let (origin, tangent) = if closed {
            (0..path.len())
                .flat_map(|index| (0..64).map(move |k| (index, f64::from(k) / 64.0)))
                .map(|(index, s)| station(&path, index, s))
                .min_by(|a, b| magnitude(a.0 - center).total_cmp(&magnitude(b.0 - center)))
                .ok_or("Select a path to sweep along.")?
        } else {
            station(&path, 0, 0.0)
        };
        let across = if tangent.x.abs() < 0.9 {
            Vec3::X
        } else {
            Vec3::Y
        };
        let x = unit(cross(tangent, across)).ok_or("Invalid sweep path tangent.")?;
        let plane = Plane {
            origin,
            x,
            y: cross(tangent, x),
        };
        if closed {
            path = start_at_profile(path, plane, origin)?;
        }
        let (body, start) = swept(step, &profile, plane, &path, closed, false)?;
        if !is_surface(&body)? {
            return Err("These curves close into a solid, not a surface.".into());
        }
        let Named { ids, starts, stops } = named(&sides, closed_profile);
        let moved = |point| place(&start, point);
        let starts: Vec<_> = starts
            .into_iter()
            .map(|(curve, points)| (curve, points.map(moved)))
            .collect();
        let stops = stops.map(|stops| stops.map(|(name, point)| (name, moved(point))));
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
        if !step.profile.is_empty() {
            return self.sweep_spatial(step);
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
        let (body, start) = swept(step, &profile, plane, &path, closed, true)?;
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

/// Refuses curves that would make no surface about the axis, or one that runs through itself.
/// Sampled, so a touch between two samples goes unseen.
fn check_turned(
    sides: &[PatchSide],
    closed: bool,
    origin: Vec3,
    axis: Vec3,
    sweep: f64,
) -> Result<(), String> {
    const STEPS: u32 = 48;
    // Each point as its place along the axis, its distance from it and its angle about it.
    let across = if axis.x.abs() < 0.9 { Vec3::X } else { Vec3::Y };
    let u = unit(cross(axis, across)).ok_or("Invalid revolution axis.")?;
    let v = cross(axis, u);
    let mut pieces: Vec<[[f64; 3]; 2]> = Vec::new();
    for side in sides {
        let mut before = None;
        let mut farthest: f64 = 0.0;
        for k in 0..=STEPS {
            let off = eval_sweep_curve(&side.curve, f64::from(k) / f64::from(STEPS)).0 - origin;
            let (x, y) = (dot(off, u), dot(off, v));
            let here = [dot(off, axis), x.hypot(y), y.atan2(x)];
            farthest = farthest.max(here[1]);
            if let Some(before) = before {
                pieces.push([before, here]);
            }
            before = Some(here);
        }
        if farthest <= JOIN {
            return Err("A curve to revolve lies on the axis. Leave it out.".into());
        }
    }
    // The curve may end on the axis, but not cross or touch it on the way.
    for (index, piece) in pieces.iter().enumerate() {
        let end_of_chain = !closed && index + 1 == pieces.len();
        if piece[1][1] <= JOIN && !end_of_chain {
            return Err(
                "The axis cannot cross the curves. Move the axis or choose other ones.".into(),
            );
        }
    }
    // Where two parts of the curve come to one circle about the axis, within the turn, the
    // surface runs through itself. A curve in a plane square to the axis folds over itself
    // where it comes nearer to the axis again.
    let turn = |a: f64, b: f64| (b - a + PI).rem_euclid(TAU) - PI;
    for (i, &[a, b]) in pieces.iter().enumerate() {
        for (j, &[c, d]) in pieces.iter().enumerate().skip(i + 2) {
            if closed && i == 0 && j + 1 == pieces.len() {
                continue;
            }
            let (r, s) = ([b[0] - a[0], b[1] - a[1]], [d[0] - c[0], d[1] - c[1]]);
            let Some([t, w]) = meet(r, s, [c[0] - a[0], c[1] - a[1]]) else {
                continue;
            };
            let between = turn(a[2] + turn(a[2], b[2]) * t, c[2] + turn(c[2], d[2]) * w);
            if between.abs() <= sweep + 1e-9 {
                return Err(
                    "The surface would run through itself. Turn it less, or move the axis.".into(),
                );
            }
        }
    }
    Ok(())
}

/// Where the segment along `r` and that along `s`, which starts `apart` from it, have a point
/// in common, as shares of each.
fn meet(r: [f64; 2], s: [f64; 2], apart: [f64; 2]) -> Option<[f64; 2]> {
    let cross = |a: [f64; 2], b: [f64; 2]| a[0] * b[1] - a[1] * b[0];
    let dot = |a: [f64; 2], b: [f64; 2]| a[0] * b[0] + a[1] * b[1];
    let (long_r, long_s) = (dot(r, r).sqrt(), dot(s, s).sqrt());
    if long_r <= 1e-9 || long_s <= 1e-9 {
        return None;
    }
    let turn = cross(r, s);
    if turn.abs() > 1e-9 * long_r * long_s {
        let t = cross(apart, s) / turn;
        let w = cross(apart, r) / turn;
        return ((0.0..1.0).contains(&t) && (0.0..1.0).contains(&w)).then_some([t, w]);
    }
    // Along one line they may run over each other.
    if cross(apart, r).abs() > JOIN * long_r {
        return None;
    }
    let ends = [apart, [apart[0] + s[0], apart[1] + s[1]]].map(|end| dot(end, r) / dot(r, r));
    let (from, to) = (ends[0].min(ends[1]).max(0.0), ends[0].max(ends[1]).min(1.0));
    (to - from > 1e-6).then(|| {
        let t = 0.5 * (from + to);
        let off = [r[0] * t - apart[0], r[1] * t - apart[1]];
        [t, dot(off, s) / dot(s, s)]
    })
}

/// Carries a profile along `path` as `step` says; and the map from the profile to where the
/// surface starts. A `flat` profile lies in `plane`.
fn swept(
    step: &SurfaceSweepStep,
    profile: &[SweepCurve],
    plane: Plane,
    path: &[SweepCurve],
    closed: bool,
    flat: bool,
) -> Result<(Body, Affine), String> {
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
    if plain && square && !flat && has_corners(path, closed) {
        return Err(
            "Curves in space can be carried square to the path only along one without corners. \
                 Round its corners, or use the Parallel orientation."
                .into(),
        );
    }
    if !plain && square && has_corners(path, closed) {
        return Err(
            "Twist and End Scale need a path without corners. Round its corners, or use \
                 the Parallel orientation."
                .into(),
        );
    }
    Ok(if plain && square {
        sweep_follow_sheet(profile, plane, path, closed)?
    } else if plain {
        let swept = sweep_placed(profile, path, SweepFrame::Translate, false)
            .map_err(at("Sweep curves"))?;
        (swept.0, IDENTITY)
    } else {
        let swept = sweep_with_stations(
            profile,
            plane,
            path,
            Ends::Open,
            step.orientation,
            step.twist,
            step.end_scale,
            flat,
        )?;
        (swept.0, IDENTITY)
    })
}

/// What names the faces and the open edges of a sheet that a chain of chosen curves was
/// carried into.
struct Named<'a> {
    /// The chosen curves, each once.
    ids: Vec<&'a str>,
    /// Of each side of the chain: the number of its curve, and its first, middle and last point.
    starts: Vec<(usize, [Vec3; 3])>,
    /// The two ends of an open chain.
    stops: Option<[(&'static str, Vec3); 2]>,
}

fn named(sides: &[PatchSide], closed: bool) -> Named<'_> {
    let mut ids: Vec<&str> = Vec::new();
    for side in sides {
        if !ids.contains(&side.name.as_str()) {
            ids.push(&side.name);
        }
    }
    let starts = sides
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
        let [begin, finish] = tips(sides);
        let last = sides[sides.len() - 1].reversed;
        [
            (if sides[0].reversed { "to" } else { "from" }, begin),
            (if last { "from" } else { "to" }, finish),
        ]
    });
    Named { ids, starts, stops }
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
