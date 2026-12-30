//! Patches that leave the faces beside them smoothly.
//!
//! The kernel makes one surface between four sides, each of which may have a face to leave
//! tangent to it (G1) or with its curvature too (G2). A loop of three sides has a point for the
//! fourth, and only the side across from the point can be smooth.

use solidcore_ops::Body;
use solidcore_ops::network::{
    Beside, BoundaryCurve, Continuity, CurveId, EdgePiece, Family, MAX_STRENGTH, MIN_STRENGTH,
    NetworkSurfaceRefusal, boundary_surface,
};
use solidcore_ops::surface::boundary;
use solidcore_ops::sweep::Curve as SweepCurve;
use solidcore_record::Vec3;
use solidcore_record::brep::{Brep, Curve, Loop, Surface};

use crate::model::at;

use super::Part;
use super::math::{dot, magnitude};
use super::naming::{edge_middle, is_open, open_edges};
use super::patch::{PatchSide, spline};
use super::steps::{PatchContinuity, PatchCurve, PatchStep, SweepPathItem};
use super::sweep::{eval_sweep_curve, sweep_curve_ends};

/// How far apart, in mm, the ends of curves that join may be.
const JOIN: f64 = 1e-3;
/// How far, in mm, the patch may leave its curves.
const FIT: f64 = 1e-4;
/// The turn, as a cosine, within which one edge runs on from another: one degree.
const STRAIGHT_ON: f64 = 0.999_847_7;

/// One chosen curve or edge as the loop runs along it.
struct Unit<'a> {
    item: usize,
    reversed: bool,
    chosen: &'a PatchCurve,
    pieces: Vec<&'a PatchSide>,
}

impl Unit<'_> {
    fn tangent(&self, last: bool) -> Vec3 {
        let piece = self.pieces[if last { self.pieces.len() - 1 } else { 0 }];
        eval_sweep_curve(&piece.curve, if last { 1.0 } else { 0.0 }).1
    }
}

/// A side of the patch: edges that run on from each other.
type Side<'a> = Vec<Unit<'a>>;

impl Part {
    /// A patch over the loop `sides` that leaves the faces beside it as `step` says; and the
    /// points that name its open edges.
    pub(super) fn smooth_patch(
        &self,
        step: &PatchStep,
        sides: &[PatchSide],
    ) -> Result<(Body, Vec<(String, Vec3)>), String> {
        for side in &step.boundary {
            if side.continuity == PatchContinuity::G0 {
                continue;
            }
            if !matches!(side.curve.curve, SweepPathItem::Edge { .. }) {
                return Err(
                    "A sketch curve or a spline has no face to run on from. Choose G0 for it."
                        .into(),
                );
            }
            if !(MIN_STRENGTH..=MAX_STRENGTH).contains(&side.weight) {
                return Err(format!(
                    "The weight must be between {MIN_STRENGTH} and {MAX_STRENGTH}."
                ));
            }
        }
        let units: Vec<Unit> = sides
            .chunk_by(|a, b| a.item == b.item)
            .map(|pieces| Unit {
                item: pieces[0].item,
                reversed: pieces[0].reversed,
                chosen: &step.boundary[pieces[0].item],
                pieces: pieces.iter().collect(),
            })
            .collect();
        let mut round = four_at_most(units)?;
        let smooth = |side: &Side| side[0].chosen.continuity != PatchContinuity::G0;
        let ends = |side: &Side| {
            let first = side[0].pieces[0];
            sweep_curve_ends(&first.curve)
                .map(|(start, _)| [start.x, start.y, start.z])
                .ok_or_else(|| "A patch curve could not be read.".to_owned())
        };
        // Two sides run along the patch and two across it, each pair the same way.
        let (along, across, ids) = if round.len() == 3 {
            if round.iter().filter(|side| smooth(side)).count() > 1 {
                return Err(
                    "Only one side of three can be smooth. Choose G0 for the others.".into(),
                );
            }
            let lead = round.iter().position(smooth).unwrap_or(0);
            round.rotate_left((lead + 2) % 3);
            let along = [
                self.network_side(&round[0], false)?,
                self.network_side(&round[2], true)?,
            ];
            let across = [
                BoundaryCurve::Point(ends(&round[0])?),
                self.network_side(&round[1], false)?,
            ];
            (along, across, [Some(0), Some(2), None, Some(1)])
        } else {
            let along = [
                self.network_side(&round[0], false)?,
                self.network_side(&round[2], true)?,
            ];
            let across = [
                self.network_side(&round[3], true)?,
                self.network_side(&round[1], false)?,
            ];
            (along, across, [Some(0), Some(2), Some(3), Some(1)])
        };
        let number = |id: &CurveId| {
            let family = usize::from(id.family == Family::V);
            let side = ids.get(2 * family + id.index).copied().flatten()?;
            Some(round[side][0].item + 1)
        };
        let surface = boundary_surface(&along, &across, JOIN, FIT).map_err(|error| {
            let known = match &error {
                solidcore_ops::Error::Boundary(refusal) => refused(refusal, number),
                _ => None,
            };
            known.unwrap_or_else(|| at("Make the smooth patch")(error))
        })?;
        let body = sheet(surface)?;
        let (record, _) = body.to_record().map_err(at("Read the patch"))?;
        let mut borders = Vec::new();
        for index in open_edges(&record) {
            let Some(middle) = edge_middle(&record.edges[index]) else {
                continue;
            };
            let away = |curve: &SweepCurve| {
                (0..=64)
                    .map(|k| magnitude(eval_sweep_curve(curve, f64::from(k) / 64.0).0 - middle))
                    .fold(f64::INFINITY, f64::min)
            };
            if let Some(side) = sides
                .iter()
                .min_by(|a, b| away(&a.curve).total_cmp(&away(&b.curve)))
            {
                borders.push((side.name.clone(), middle));
            }
        }
        Ok((body, borders))
    }

    /// A side as the kernel takes it, run the other way when `turned`.
    fn network_side(&self, side: &Side, turned: bool) -> Result<BoundaryCurve, String> {
        let first = side[0].chosen;
        if matches!(first.curve.curve, SweepPathItem::Sketch { .. }) {
            let mut curves: Vec<(Curve, [f64; 2])> = side
                .iter()
                .flat_map(|unit| &unit.pieces)
                .map(|piece| {
                    let curve = spline(&piece.curve);
                    let [from, to] = match &curve {
                        Curve::Spline { knots, .. } | Curve::RationalSpline { knots, .. } => {
                            [knots[0], knots[knots.len() - 1]]
                        }
                        _ => [0.0, 1.0],
                    };
                    (curve, if turned { [to, from] } else { [from, to] })
                })
                .collect();
            if turned {
                curves.reverse();
            }
            return Ok(BoundaryCurve::Sketch(curves));
        }
        let mut pieces = Vec::with_capacity(side.len());
        for unit in side {
            pieces.push(self.edge_piece(unit, unit.reversed != turned)?);
        }
        if turned {
            pieces.reverse();
        }
        Ok(BoundaryCurve::Edges {
            pieces,
            continuity: match first.continuity {
                PatchContinuity::G0 => Continuity::G0,
                PatchContinuity::G1 => Continuity::G1,
                PatchContinuity::G2 => Continuity::G2,
            },
            strength: first.weight,
        })
    }

    /// The edge of `unit`, from its end to its start when `back`, and the face beside it.
    fn edge_piece(&self, unit: &Unit, back: bool) -> Result<EdgePiece, String> {
        const MISSING: &str = "An edge of the patch is unavailable. Choose it again.";
        let SweepPathItem::Edge { body, edge } = &unit.chosen.curve.curve else {
            return Err(MISSING.into());
        };
        let body = self.body(*body)?;
        let (record, _) = body.solid.body.to_record().map_err(at("Read patch edge"))?;
        let index = body.edge_index(&record, edge).ok_or(MISSING)?;
        let edge = &record.edges[index];
        let beside = if unit.chosen.continuity == PatchContinuity::G0 {
            None
        } else if is_open(edge) {
            Some(beside(&record, index, back)?)
        } else {
            return Err(format!(
                "Side {} is an edge between two faces. A smooth patch runs on from the open \
                 edge of a surface. Choose G0 for this side.",
                unit.item + 1
            ));
        };
        let [from, to] = edge.interval;
        Ok(EdgePiece {
            curve: edge.nurbs.as_deref().unwrap_or(&edge.curve).clone(),
            interval: if back { [to, from] } else { [from, to] },
            beside,
        })
    }
}

/// The only face beside the open edge `index`.
fn beside(record: &Brep, index: usize, back: bool) -> Result<Beside, String> {
    let place = &record.edges[index].uses[0];
    let face = &record.faces[place.face as usize];
    let Loop::Edges { edges } = &face.loops[place.r#loop as usize] else {
        return Err("The face beside an edge of the patch could not be read.".into());
    };
    Ok(Beside {
        surface: face.nurbs.as_deref().unwrap_or(&face.surface).clone(),
        domain: face.domain,
        along: edges[place.position as usize].forward != back,
    })
}

/// `units` as three or four sides. Edges that run on from each other make one side when there
/// are more.
fn four_at_most(units: Vec<Unit>) -> Result<Vec<Side>, String> {
    let mut round: Vec<Side> = units.into_iter().map(|unit| vec![unit]).collect();
    while round.len() > 4 {
        let straight = |a: usize| {
            let b = (a + 1) % round.len();
            let (last, first) = (&round[a][round[a].len() - 1], &round[b][0]);
            let edges = [last, first]
                .iter()
                .all(|unit| matches!(unit.chosen.curve.curve, SweepPathItem::Edge { .. }));
            let alike = last.chosen.continuity == first.chosen.continuity
                && last.chosen.weight == first.chosen.weight;
            (edges && alike).then(|| dot(last.tangent(true), first.tangent(false)))
        };
        let next = (0..round.len())
            .filter_map(|a| Some((a, straight(a)?)))
            .filter(|(_, turn)| *turn >= STRAIGHT_ON)
            .max_by(|a, b| a.1.total_cmp(&b.1));
        let Some((a, _)) = next else {
            break;
        };
        // The first side starts the loop, so the last joins it at its front.
        let b = (a + 1) % round.len();
        let tail = round.remove(b);
        round[if b == 0 { a - 1 } else { a }].extend(tail);
    }
    if (3..=4).contains(&round.len()) {
        Ok(round)
    } else {
        Err(format!(
            "A smooth patch needs three or four sides, and this loop has {}. Choose G0 for all \
             its sides, or divide it with a surface across.",
            round.len()
        ))
    }
}

/// A sheet of one face on the whole of `surface`.
fn sheet(surface: Surface) -> Result<Body, String> {
    let Surface::Spline {
        u_knots,
        v_knots,
        points,
    } = &surface
    else {
        return Err("The smooth patch could not be read.".into());
    };
    let along = |column: usize| Curve::Spline {
        knots: u_knots.clone(),
        points: points.iter().map(|row| row[column]).collect(),
    };
    let across = |row: usize| Curve::Spline {
        knots: v_knots.clone(),
        points: points[row].clone(),
    };
    let (last_row, last_column) = (points.len() - 1, points[0].len() - 1);
    let mut round = vec![along(0), across(last_row), along(last_column)];
    let extent = points[0]
        .iter()
        .map(|p| magnitude(Vec3::from(*p) - Vec3::from(points[0][0])))
        .fold(0.0, f64::max);
    // One side of a patch of three is a point.
    if extent > JOIN {
        round.push(across(0));
    }
    // A plain patch between the same sides has the same edges.
    let mut record = boundary(&round).map_err(at("Bound the smooth patch"))?;
    let [face] = record.faces.as_mut_slice() else {
        return Err("The smooth patch could not be bounded.".into());
    };
    face.surface = surface;
    Ok(Body::from_record(&record, true)
        .map_err(at("Read the smooth patch"))?
        .0)
}

/// Why the kernel makes no smooth patch, for the user, where it can be put plainly. `number` gives the place of a side in
/// the list of the patch.
fn refused(
    refusal: &NetworkSurfaceRefusal,
    number: impl Fn(&CurveId) -> Option<usize>,
) -> Option<String> {
    use NetworkSurfaceRefusal as Refusal;
    let side = |id: &CurveId| number(id).map_or("a side".into(), |number| format!("side {number}"));
    Some(match refusal {
        Refusal::CreasedCorner { u, v, degrees } => format!(
            "The faces at {} and {} meet at {degrees:.1}°, so the patch cannot be smooth with \
             both. Choose G0 for one of them.",
            side(u),
            side(v)
        ),
        Refusal::LeavesFace { v, u, degrees, .. }
        | Refusal::LeansOffFace {
            curve: v,
            boundary: u,
            degrees,
            ..
        } => {
            let (runs, smooth) = (side(v), side(u));
            format!(
                "The patch cannot be smooth at {smooth}: {runs} leaves its face at \
                 {degrees:.1}°. Choose G0 for {smooth}."
            )
        }
        Refusal::CurvatureBothWays => {
            "G2 works on two opposite sides only. Choose G1 or G0 for the others.".into()
        }
        Refusal::CurvatureOff { v, u, .. } => {
            let (runs, smooth) = (side(v), side(u));
            format!(
                "The patch cannot keep the curvature at {smooth}: {runs} bends in another way \
                 there. Choose G1 for {smooth}."
            )
        }
        Refusal::TurnsBack { .. } | Refusal::TangentTurnsBack { .. } => {
            "Sides that run on smoothly from each other cannot both be smooth joins. Choose G0 \
             for one of them."
                .into()
        }
        Refusal::StrengthFolds { .. } => {
            "The patch would fold over itself. Use a smaller weight.".into()
        }
        _ => return None,
    })
}
