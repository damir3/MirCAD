//! Ruled: strips of straight lines from edges and curves.

use solidcore_ops::Body;
use solidcore_ops::ruled_strip::strip_folds;
use solidcore_ops::surface::ruled;
use solidcore_ops::sweep::Curve as SweepCurve;
use solidcore_record::brep::{Brep, Loop, Shell};
use solidcore_record::{Plane, Vec3};

use crate::model::at;

use super::extend::joined;
use super::math::{cross, dot, magnitude, rodrigues, unit};
use super::naming::{edge_middle, finish_surface, open_edges};
use super::patch::{PatchSide, spline, without_arcs};
use super::steps::{FaceKey, RuledMode, RuledStep, SweepPathItem};
use super::sweep::eval_sweep_curve;
use super::{ModelBody, Part};

/// How far apart, in mm, the ends of curves that join may be.
const JOIN: f64 = 1e-3;
/// How near the directions of two lines are that are one.
const SAME: f64 = 1e-9;
/// How far, in mm, the far edge of a strip may leave the ends of its lines.
const FIT: f64 = 1e-5;
/// The most times the far edge of a strip is halved to keep to its lines.
const HALVINGS: usize = 9;
/// How far the strips of edges that run on from each other may part, as a share of their width.
const DRIFT: f64 = 1e-2;

/// The longest a line may lean along its edge at a corner, in widths of the strip.
const LONGEST: f64 = 10.0;

const FOLDS: &str = "The strip folds over itself here. Use a smaller distance or another angle.";

/// The direction of the line at a place along a curve, from 0 to 1; a unit vector.
type Lines<'a> = Box<dyn Fn(f64) -> Result<Vec3, String> + 'a>;

/// A strip to be: the curve it stands on, and its lines.
struct Strip<'a> {
    name: String,
    curve: SweepCurve,
    lines: Lines<'a>,
    /// How far its lines lean at its two ends to meet the strips beside it, as a share of its
    /// width: a miter.
    lean: [Vec3; 2],
}

impl Strip<'_> {
    fn end(&self, last: bool) -> Vec3 {
        eval_sweep_curve(&self.curve, if last { 1.0 } else { 0.0 }).0
    }
}

impl Part {
    /// Strips of lines `step.distance` long from edges, sketch curves and splines, joined where the edges
    /// join. The one on the curve `c` is named `ruled:<c>`; its open edges are `inner` on the
    /// curve, `outer` across from it, and `from` and `to` at the ends of the curve.
    pub(super) fn ruled(&self, step: &RuledStep) -> Result<ModelBody, String> {
        if !step.distance.is_finite() || step.distance == 0.0 {
            return Err("The distance must not be zero.".into());
        }
        if !step.angle.is_finite() || step.angle.abs() > 180.0 {
            return Err("The angle must be between -180° and 180°.".into());
        }
        if step.edges.is_empty() {
            return Err("Select edges for the ruled surface.".into());
        }
        let axis = match (step.mode, &step.axis) {
            (RuledMode::Direction, Some(axis)) => Some(self.axis_line(axis.clone(), Plane::XY)?.1),
            (RuledMode::Direction, None) => return Err("Choose an axis for the direction.".into()),
            _ => None,
        };
        let mut strips = Vec::new();
        for side in self.surface_curves(&step.edges)? {
            strips.push(self.strip(step, side, axis)?);
        }
        miter(&mut strips)?;
        let mut parts = Vec::with_capacity(strips.len());
        for strip in &strips {
            parts.push(strip.build(step)?);
        }
        if let [_] = parts.as_slice() {
            return Ok(parts.remove(0));
        }
        joined(&parts.iter().collect::<Vec<_>>(), step.id).map_err(|_| {
            "The strips do not join in one surface. Choose edges that join end to end, or make a \
             ruled surface for each."
                .into()
        })
    }

    /// The strip on the curve `side`.
    fn strip<'a>(
        &'a self,
        step: &RuledStep,
        side: PatchSide,
        axis: Option<Vec3>,
    ) -> Result<Strip<'a>, String> {
        let curve = without_arcs(&side.curve);
        let angle = step.angle.to_radians();
        let lines: Lines = if let Some(axis) = axis {
            let along = curve.clone();
            Box::new(move |s| {
                let tangent = eval_sweep_curve(&along, s).1;
                if magnitude(cross(axis, tangent)) < 1e-6 {
                    return Err(
                        "The direction runs along an edge. Choose another direction.".into(),
                    );
                }
                Ok(rodrigues(axis, tangent, angle))
            })
        } else {
            self.lines_by_face(step, &side, &curve, angle)?
        };
        Ok(Strip {
            name: side.name,
            curve,
            lines,
            lean: [Vec3::ZERO; 2],
        })
    }

    /// Lines square to the face beside an edge, or on from it.
    fn lines_by_face<'a>(
        &'a self,
        step: &RuledStep,
        side: &PatchSide,
        curve: &SweepCurve,
        angle: f64,
    ) -> Result<Lines<'a>, String> {
        let SweepPathItem::Edge { body, edge } = &step.edges[side.item].curve else {
            return Err(
                "A sketch curve or a spline has no face beside it. Choose edges, or the Direction \
                 type."
                    .into(),
            );
        };
        let source = self.body(*body)?;
        let body = &source.solid.body;
        let (record, order) = body.to_record().map_err(at("Read the edge"))?;
        let index = source
            .edge_index(&record, edge)
            .ok_or("An edge of the surface is unavailable. Choose it again.")?;
        let uses = &record.edges[index].uses;
        let place = if step.alternate {
            uses.last()
        } else {
            uses.first()
        }
        .ok_or("The edge has no face beside it.")?;
        let face = place.face as usize;
        let Loop::Edges { edges } = &record.faces[face].loops[place.r#loop as usize] else {
            return Err("The face beside the edge could not be read.".into());
        };
        // Seen from the face's own normal, it lies to the left of the edges round it.
        let forward = edges[place.position as usize].forward;
        let along = curve.clone();
        let faces_out = is_forward(&record, face);
        let mode = step.mode;
        Ok(Box::new(move |s| {
            let (point, tangent) = eval_sweep_curve(&along, s);
            let normal = body
                .face_normal_at_point(&order, face, point.into())
                .map_err(at("Read the face beside the edge"))?
                .ok_or("The face beside the edge has no direction there.")?;
            let normal = Vec3::from(normal.value);
            let out = cross(tangent, normal) * if forward == faces_out { 1.0 } else { -1.0 };
            let out = unit(out).ok_or("The edge has no direction there.")?;
            let (sin, cos) = angle.sin_cos();
            Ok(if mode == RuledMode::Normal {
                normal * cos + out * sin
            } else {
                out * cos + normal * sin
            })
        }))
    }
}

/// Whether a face's shell uses it on the side of its own normal.
fn is_forward(record: &Brep, face: usize) -> bool {
    record
        .shells
        .iter()
        .find_map(|shell| match shell {
            Shell::Faces { faces, .. } => faces
                .iter()
                .find(|used| used.face as usize == face)
                .map(|used| used.forward),
            _ => None,
        })
        .unwrap_or(true)
}

/// Leans the lines at the ends where two strips meet so that they meet in one line.
fn miter(strips: &mut [Strip]) -> Result<(), String> {
    let mut ends = Vec::with_capacity(2 * strips.len());
    for (index, strip) in strips.iter().enumerate() {
        for last in [false, true] {
            let s = if last { 1.0 } else { 0.0 };
            ends.push((
                index,
                usize::from(last),
                strip.end(last),
                (strip.lines)(s)?,
                eval_sweep_curve(&strip.curve, s).1,
            ));
        }
    }
    for (place, &(strip, last, point, line, tangent)) in ends.iter().enumerate() {
        let mut others = ends
            .iter()
            .enumerate()
            .filter(|(other, end)| *other != place && magnitude(end.2 - point) <= JOIN);
        let other = match (others.next(), others.next()) {
            (None, _) => continue,
            (Some((_, other)), None) => other,
            _ => return Err("The edges of a ruled surface must not branch.".into()),
        };
        if magnitude(other.3 - line) <= SAME {
            continue;
        }
        let apart = || {
            "The strips part at a corner. Choose edges that run on smoothly from each other, or \
             make a ruled surface for each."
                .to_owned()
        };
        // Each strip keeps its slope and its width when its lines lean along its edge, so the
        // lines meet where `line + k tangent` and `other + m tangent` do.
        let between = other.3 - line;
        let turn = dot(tangent, other.4);
        let square = 1.0 - turn * turn;
        let lean = if square < 1e-4 {
            between * 0.5
        } else {
            let (own, theirs) = (dot(between, tangent), dot(between, other.4));
            let k = (own - turn * theirs) / square;
            let m = (turn * own - theirs) / square;
            let (here, there) = (line + tangent * k, other.3 + other.4 * m);
            if magnitude(here - there) > DRIFT || k.abs().max(m.abs()) > LONGEST {
                return Err(apart());
            }
            (here + there) * 0.5 - line
        };
        if square < 1e-4 && magnitude(lean) > DRIFT {
            return Err(apart());
        }
        strips[strip].lean[last] = lean;
    }
    Ok(())
}

impl Strip<'_> {
    fn build(&self, step: &RuledStep) -> Result<ModelBody, String> {
        let far = self.far_edge(step.distance)?;
        let tangent = |curve: &SweepCurve, s: f64| {
            let h = 1e-4;
            let (a, b) = ((s - h).max(0.0), (s + h).min(1.0));
            let step = eval_sweep_curve(curve, b).0 - eval_sweep_curve(curve, a).0;
            let step = step * (1.0 / (b - a));
            [step.x, step.y, step.z]
        };
        if strip_folds(|s| Some((tangent(&self.curve, s), tangent(&far, s)))).unwrap_or(false) {
            return Err(FOLDS.into());
        }
        let record =
            ruled(&spline(&self.curve), &spline(&far), false).map_err(at("Make the strip"))?;
        let body = Body::from_record(&record, true)
            .map_err(at("Read the strip"))?
            .0;
        let (record, _) = body.to_record().map_err(at("Read the strip"))?;
        let middle = |a: Vec3, b: Vec3| (a + b) * 0.5;
        let on = |curve: &SweepCurve, s: f64| eval_sweep_curve(curve, s).0;
        let places = [
            ("inner", on(&self.curve, 0.5)),
            ("outer", on(&far, 0.5)),
            ("from", middle(on(&self.curve, 0.0), on(&far, 0.0))),
            ("to", middle(on(&self.curve, 1.0), on(&far, 1.0))),
        ];
        let mut borders = Vec::new();
        for index in open_edges(&record) {
            let Some(at) = edge_middle(&record.edges[index]) else {
                continue;
            };
            if let Some((name, _)) = places
                .iter()
                .min_by(|a, b| magnitude(a.1 - at).total_cmp(&magnitude(b.1 - at)))
            {
                borders.push(((*name).to_owned(), at));
            }
        }
        let mut body = finish_surface(step.id.into(), body, None, step.id, &[], &borders)?;
        let names = body
            .unnamed_faces(step.id, &record)
            .into_iter()
            .map(|face| {
                let feature = step.id;
                let role = format!("ruled:{}", self.name);
                (
                    face,
                    FaceKey {
                        feature,
                        role,
                        place: Default::default(),
                    },
                    None,
                )
            })
            .collect();
        body.give_names(names)?;
        Ok(body)
    }

    /// The curve through the ends of the lines, each at the place along it that its line has
    /// along the curve of the strip.
    fn far_edge(&self, distance: f64) -> Result<SweepCurve, String> {
        let [from, to] = self.lean;
        let (first, last) = (self.tangent(0.0), self.tangent(1.0));
        let (from_along, to_along) = (dot(from, first), dot(to, last));
        let (from_off, to_off) = (from - first * from_along, to - last * to_along);
        let end = |s: f64| -> Result<Vec3, String> {
            let (point, tangent) = eval_sweep_curve(&self.curve, s);
            let lean = tangent * (from_along * (1.0 - s) + to_along * s)
                + from_off * (1.0 - s)
                + to_off * s;
            Ok(point + ((self.lines)(s)? + lean) * distance)
        };
        let straight = magnitude(from) == 0.0 && magnitude(to) == 0.0;
        let whole = (self.lines)(0.0)?;
        let mut parallel = true;
        for k in 1..=16 {
            parallel &= magnitude((self.lines)(f64::from(k) / 16.0)? - whole) <= SAME;
        }
        if let (SweepCurve::Line { .. }, true) = (&self.curve, parallel) {
            return Ok(SweepCurve::Line {
                start: end(0.0)?.into(),
                end: end(1.0)?.into(),
            });
        }
        if let (
            true,
            true,
            SweepCurve::Nurbs {
                degree,
                points,
                knots,
            },
        ) = (straight, parallel, &self.curve)
        {
            let step = whole * distance;
            return Ok(SweepCurve::Nurbs {
                degree: *degree,
                points: points
                    .iter()
                    .map(|p| [p[0] + step.x, p[1] + step.y, p[2] + step.z, p[3]])
                    .collect(),
                knots: knots.clone(),
            });
        }
        self.followed(end)
    }

    fn tangent(&self, s: f64) -> Vec3 {
        eval_sweep_curve(&self.curve, s).1
    }

    /// A cubic spline that keeps within [`FIT`] of the points `at` gives along it.
    fn followed(&self, at: impl Fn(f64) -> Result<Vec3, String>) -> Result<SweepCurve, String> {
        // It may bend sharply where the curve of the strip does.
        let mut breaks = vec![0.0, 1.0];
        if let SweepCurve::Nurbs {
            degree,
            points,
            knots,
        } = &self.curve
        {
            let (a, b) = (knots[*degree], knots[points.len()]);
            breaks.extend(
                knots
                    .iter()
                    .map(|knot| ((knot - a) / (b - a)).clamp(0.0, 1.0)),
            );
            breaks.sort_by(f64::total_cmp);
            breaks.dedup_by(|a, b| (*a - *b).abs() < 1e-9);
        }
        let mut spans: Vec<[f64; 2]> = breaks.windows(2).map(|pair| [pair[0], pair[1]]).collect();
        let mut done: Vec<([f64; 2], [Vec3; 4])> = Vec::new();
        for halving in 0..=HALVINGS {
            let mut next = Vec::new();
            for [a, b] in spans {
                let long = b - a;
                let h = 1e-3 * long;
                let (start, stop) = (at(a)?, at(b)?);
                // The slopes from inside the span, so that a sharp bend at its end stays.
                let slope = |s: f64, h: f64| -> Result<Vec3, String> {
                    let [p0, p1, p2] = [at(s)?, at(s + h)?, at(s + 2.0 * h)?];
                    Ok((p1 * 4.0 - p0 * 3.0 - p2) * (0.5 / h))
                };
                let (leaves, arrives) = (slope(a, h)?, slope(b, -h)?);
                let cubic = [
                    start,
                    start + leaves * (long / 3.0),
                    stop - arrives * (long / 3.0),
                    stop,
                ];
                let mut near = true;
                for t in [0.25_f64, 0.5, 0.75] {
                    let u = 1.0 - t;
                    let on = cubic[0] * (u * u * u)
                        + cubic[1] * (3.0 * u * u * t)
                        + cubic[2] * (3.0 * u * t * t)
                        + cubic[3] * (t * t * t);
                    near &= magnitude(on - at(a + long * t)?) <= FIT;
                }
                if near {
                    done.push(([a, b], cubic));
                } else {
                    let middle = 0.5 * (a + b);
                    next.extend([[a, middle], [middle, b]]);
                }
            }
            if next.is_empty() {
                break;
            }
            if halving == HALVINGS || next.len() + done.len() > 1024 {
                return Err(FOLDS.into());
            }
            spans = next;
        }
        done.sort_by(|a, b| a.0[0].total_cmp(&b.0[0]));
        let plain = |p: Vec3| [p.x, p.y, p.z, 1.0];
        let mut points = vec![plain(done[0].1[0])];
        let mut knots = vec![0.0; 4];
        for (index, (span, cubic)) in done.iter().enumerate() {
            points.extend(cubic[1..3].iter().map(|&p| plain(p)));
            let Some((after, next)) = done.get(index + 1) else {
                points.push(plain(cubic[3]));
                knots.extend([1.0; 4]);
                break;
            };
            // Spans that run on smoothly need no point between them.
            let leaves = (cubic[3] - cubic[2]) * (1.0 / (span[1] - span[0]));
            let arrives = (next[1] - next[0]) * (1.0 / (after[1] - after[0]));
            if magnitude(leaves - arrives) <= 1e-6 * magnitude(leaves) {
                knots.extend([span[1]; 2]);
            } else {
                points.push(plain(cubic[3]));
                knots.extend([span[1]; 3]);
            }
        }
        Ok(SweepCurve::Nurbs {
            degree: 3,
            points,
            knots,
        })
    }
}
