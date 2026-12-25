//! Timing belt pulleys: a toothed rim for a belt of a given profile, with a bore and flanges
//! that keep the belt on.
//!
//! The belt's pitch line runs on the pitch circle, `teeth * pitch / PI` across, and the belt
//! rests on the outside circle, [`Groove::pitch_line`] inside it. The caller gives the sizes
//! of the belt's groove; this module knows three ways to shape its sides and no standards.
//!
//! The pulley stands about the +z axis from z = 0: a flange at its start, the toothed rim, a
//! flange at its end. Tooth 0 is centred on +x turned by the gear's phase, and groove `k`
//! follows tooth `k` counter-clockwise.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use serde::Deserialize;
use solidcore_ops::boolean::boolean;
use solidcore_ops::sweep::{Curve, DraftCorner, extrude};
use solidcore_ops::{Body, BooleanOp, make_cylinder};
use solidcore_record::{Plane, Seg2, Vec2};

use super::build::{GearKind, GearSpec, Hole, bore_tool, hole_reach, moved};
use super::faces::FaceKind;

/// The groove a belt's tooth sits in, mm and degrees.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Groove {
    /// From one belt tooth to the next, along the belt's pitch line.
    pub pitch: f64,
    /// How far the belt's pitch line runs outside the pulley's outside circle.
    pub pitch_line: f64,
    /// From the outside circle to the groove's bottom, in the groove's middle.
    pub depth: f64,
    /// Rounds the edges between the groove and the outside circle.
    pub tip_radius: f64,
    pub sides: Sides,
}

/// The shape of a groove between its rounded edges.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Sides {
    /// Straight sides, each `angle` from the groove's middle line, and a flat bottom with
    /// corners of `root_radius`. The sides, unrounded, are `width` apart at `width_at`.
    Straight {
        angle: f64,
        width: f64,
        width_at: WidthAt,
        root_radius: f64,
    },
    /// A round bottom of `radius` with straight sides that touch it and meet the outside
    /// circle `width` apart.
    Round { radius: f64, width: f64 },
    /// Sides that are arcs of `radius`, centred on the outside circle `offset` past the
    /// groove's middle, and a round bottom that touches both.
    Arcs { radius: f64, offset: f64 },
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum WidthAt {
    /// Where the sides meet the outside circle.
    Top,
    /// Where they meet the bottom.
    Bottom,
}

/// Which ends of a pulley have a flange.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum FlangeEnds {
    #[default]
    None,
    Both,
    Start,
    End,
}

/// A pulley's sizes beyond its teeth, width and phase, mm.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pulley {
    pub groove: Groove,
    pub bore: f64,
    /// The backlash: how much wider than the belt's profile each groove is. Half of it is on
    /// each side of the belt's tooth, and the groove is as much deeper.
    pub play: f64,
    pub flanges: FlangeEnds,
    /// How far a flange stands out of the outside circle.
    pub flange_height: f64,
    pub flange_thickness: f64,
}

impl Pulley {
    /// The thickness of the flange at the start and at the end, 0 where there is none.
    pub fn flange_widths(&self) -> (f64, f64) {
        let t = self.flange_thickness;
        match self.flanges {
            FlangeEnds::None => (0.0, 0.0),
            FlangeEnds::Both => (t, t),
            FlangeEnds::Start => (t, 0.0),
            FlangeEnds::End => (0.0, t),
        }
    }

    pub fn outside_radius(&self, teeth: u32) -> f64 {
        f64::from(teeth) * self.groove.pitch / TAU - self.groove.pitch_line
    }

    pub fn root_radius(&self, teeth: u32) -> f64 {
        self.outside_radius(teeth) - self.groove.depth - self.play / 2.0
    }
}

impl Groove {
    /// The groove with `play` about the belt's tooth, of the same shape: half of it on each
    /// side and at the bottom. Its edges are rounded less by as much, so that the pulley's
    /// teeth keep their width at the outside circle, but by no more than two thirds. A negative
    /// `play` tightens it as much, with the edges as they were: so a belt's tooth is made smaller.
    pub(super) fn loosened(self, play: f64) -> Self {
        let gap = play / 2.0;
        let sides = match self.sides {
            Sides::Straight {
                angle,
                width,
                width_at,
                root_radius,
            } => Sides::Straight {
                angle,
                width: match width_at {
                    WidthAt::Top => width + play,
                    // The bottom is deeper, where the sides are closer together.
                    WidthAt::Bottom => width + play - play * angle.to_radians().tan(),
                },
                width_at,
                root_radius,
            },
            Sides::Round { radius, width } => Sides::Round {
                radius: radius + gap,
                width: width + play,
            },
            Sides::Arcs { radius, offset } => Sides::Arcs {
                radius: radius + gap,
                offset,
            },
        };
        Self {
            depth: self.depth + gap,
            tip_radius: (self.tip_radius - gap.max(0.0)).max(self.tip_radius / 3.0),
            sides,
            ..self
        }
    }
}

/// The half of a groove on the +y side of its middle, which lies on +x: from the middle of
/// its bottom out to the outside circle.
struct Half {
    /// Half the width of the flat bottom (0 for a bottom that is one arc).
    flat: f64,
    /// The bottom's corner, or half of a round bottom.
    corner: Option<Seg2>,
    side: Seg2,
    tip: Option<Seg2>,
    /// Distances from the axis to the ends of the corner, the side and the rounded edge.
    ends: [f64; 3],
    /// Where the half meets the outside circle, radians from the groove's middle.
    angle: f64,
}

pub(super) fn v(p: [f64; 2]) -> Vec2 {
    Vec2::new(p[0], p[1])
}

pub(super) fn sub(a: [f64; 2], b: [f64; 2]) -> [f64; 2] {
    [a[0] - b[0], a[1] - b[1]]
}

/// The point `t` along `d` from `p`.
pub(super) fn along(p: [f64; 2], d: [f64; 2], t: f64) -> [f64; 2] {
    [p[0] + d[0] * t, p[1] + d[1] * t]
}

fn dot(a: [f64; 2], b: [f64; 2]) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

pub(super) fn angle_of(p: [f64; 2]) -> f64 {
    p[1].atan2(p[0])
}

/// The shorter arc about `center` from the direction `start` to `end`, radians.
fn arc(center: [f64; 2], radius: f64, start: f64, end: f64) -> Seg2 {
    Seg2::Arc {
        center: v(center),
        radius,
        start,
        sweep: (end - start + PI).rem_euclid(TAU) - PI,
    }
}

pub(super) fn check(groove: &Groove, play: f64) -> Result<(), String> {
    let positive = |value: f64| value.is_finite() && value > 0.0;
    let nonnegative = |value: f64| value.is_finite() && value >= 0.0;
    let sides = match groove.sides {
        Sides::Straight {
            angle,
            width,
            root_radius,
            ..
        } => (0.0..80.0).contains(&angle) && positive(width) && nonnegative(root_radius),
        Sides::Round { radius, width } => positive(radius) && positive(width),
        Sides::Arcs { radius, offset } => positive(radius) && nonnegative(offset),
    };
    if !positive(groove.pitch)
        || !positive(groove.depth)
        || !nonnegative(groove.pitch_line)
        || !nonnegative(groove.tip_radius)
        || !sides
    {
        return Err("The belt's profile is not valid.".into());
    }
    if !nonnegative(play) {
        return Err("The backlash must be nonnegative.".into());
    }
    Ok(())
}

/// A line or a circle that grooves are cut in, or that belt teeth stand on: the points `p`
/// where `bend * |p|^2 + 2 * dot(normal, p) + offset` is 0. The value is twice the distance
/// outside a line, and near it for a circle, whose radius is `1 / bend`.
#[derive(Clone, Copy, Debug)]
pub(super) struct Rim {
    bend: f64,
    normal: [f64; 2],
    offset: f64,
}

impl Rim {
    pub(super) fn circle(center: [f64; 2], radius: f64) -> Self {
        Self {
            bend: 1.0 / radius,
            normal: center.map(|c| -c / radius),
            offset: dot(center, center) / radius - radius,
        }
    }

    /// The line `distance` from the origin along its unit `normal`, which points outside.
    pub(super) fn line(normal: [f64; 2], distance: f64) -> Self {
        Self {
            bend: 0.0,
            normal,
            offset: -2.0 * distance,
        }
    }

    /// The rim mirrored in the x axis.
    pub(super) fn mirrored(self) -> Self {
        Self {
            normal: [self.normal[0], -self.normal[1]],
            ..self
        }
    }

    /// The rim moved `by` to its inside.
    fn inset(self, by: f64) -> Self {
        // The same form for a circle of a smaller radius, but for a factor that does not
        // matter to where it is 0.
        Self {
            offset: self.offset + 2.0 * by - self.bend * by * by,
            ..self
        }
    }

    /// Where the rim passes the height `y`, on its +x side.
    fn at_height(&self, y: f64) -> Option<[f64; 2]> {
        let b = self.normal[0];
        let c = self.bend * y * y + 2.0 * self.normal[1] * y + self.offset;
        let root = b * b - self.bend * c;
        (root > 0.0).then(|| [-c / (b + root.sqrt()), y])
    }

    /// Where the ray from `p` along the unit `d` leaves the rim, as a distance along it.
    fn exit(&self, p: [f64; 2], d: [f64; 2]) -> Option<f64> {
        let b = self.bend * dot(p, d) + dot(self.normal, d);
        let c = self.bend * dot(p, p) + 2.0 * dot(self.normal, p) + self.offset;
        let root = b * b - self.bend * c;
        (root > 0.0 && b + root.sqrt() > 0.0).then(|| -c / (b + root.sqrt()))
    }

    /// Where a circle meets the rim, on the +y side.
    fn meet(&self, center: [f64; 2], radius: f64) -> Option<[f64; 2]> {
        // The circle's equation takes the square from the rim's, and a line is left.
        let line = along(self.normal, center, self.bend);
        let level = -(self.bend * (radius * radius - dot(center, center)) + self.offset) / 2.0;
        let length = dot(line, line).sqrt();
        let to = (level - dot(line, center)) / length;
        let off = radius * radius - to * to;
        let unit = line.map(|c| c / length);
        (off > 0.0).then(|| along(along(center, unit, to), [-unit[1], unit[0]], off.sqrt()))
    }

    /// The direction square to the rim at `p`, to its outside, radians.
    fn direction(&self, p: [f64; 2]) -> f64 {
        angle_of(along(self.normal, p, self.bend))
    }
}

/// The half of a groove, or of a belt's tooth, on the +y side of its middle, which runs along
/// the x axis: its bottom is at `x = -depth`, and `form` passes the origin.
pub(super) struct Side {
    /// Half the width of the flat bottom (0 for a bottom that is one arc).
    pub flat: f64,
    /// The bottom's corner, or half of a round bottom.
    pub corner: Option<Seg2>,
    pub side: Seg2,
    /// The rounded edge.
    pub tip: Option<Seg2>,
    /// Where the corner, the side and the rounded edge end; the last is on the rim.
    pub ends: [[f64; 2]; 3],
    /// The direction square to the rim at the last end, radians.
    pub angle: f64,
}

/// Half of `groove`. Its sizes are those it has where the rim is `form`; its rounded edge runs
/// into `rim`.
pub(super) fn side(groove: &Groove, form: &Rim, rim: &Rim) -> Result<Side, String> {
    let bad = || "The belt's groove does not fit this pulley: use more teeth.".to_string();
    let bottom = -groove.depth;
    let rt = groove.tip_radius;

    // The side from where the bottom ends: a line along `d`, or an arc about `center`.
    enum Wall {
        Line { from: [f64; 2], d: [f64; 2] },
        Arc { center: [f64; 2], radius: f64 },
    }
    let (flat, corner, start, wall) = match groove.sides {
        Sides::Straight {
            angle,
            width,
            width_at,
            root_radius,
        } => {
            let (sin, cos) = angle.to_radians().sin_cos();
            let foot = match width_at {
                WidthAt::Bottom => width / 2.0,
                WidthAt::Top => {
                    let top = form.at_height(width / 2.0).ok_or_else(bad)?;
                    top[1] - (top[0] - bottom) * sin / cos
                }
            };
            // The corner between the bottom and the side opens to 90 degrees plus the angle.
            let cut = root_radius / ((FRAC_PI_2 + angle.to_radians()) / 2.0).tan();
            let flat = foot - cut;
            if flat < 0.0 {
                return Err(bad());
            }
            let from = along([bottom, foot], [cos, sin], cut);
            let corner = (root_radius > 0.0).then(|| {
                arc(
                    [bottom + root_radius, flat],
                    root_radius,
                    PI,
                    FRAC_PI_2 + angle.to_radians(),
                )
            });
            let d = [cos, sin];
            (flat, corner, from, Wall::Line { from, d })
        }
        Sides::Round { radius, width } => {
            let top = form.at_height(width / 2.0).ok_or_else(bad)?;
            let center = [bottom + radius, 0.0];
            let to = sub(top, center);
            let distance = to[0].hypot(to[1]);
            if distance <= radius {
                return Err(bad());
            }
            // The side leaves the round bottom where it is tangent to it.
            let turn = angle_of(to) + (radius / distance).acos();
            let from = along(center, [turn.cos(), turn.sin()], radius);
            let length = (distance * distance - radius * radius).sqrt();
            let d = sub(top, from).map(|c| c / length);
            let corner = arc(center, radius, PI, turn);
            (0.0, Some(corner), from, Wall::Line { from, d })
        }
        Sides::Arcs { radius, offset } => {
            // The bottom's radius that touches both sides at this depth.
            let depth = groove.depth;
            let round =
                (radius * radius - offset * offset - depth * depth) / (2.0 * (radius - depth));
            if radius <= depth || round <= 0.0 || round >= depth {
                return Err("The belt's profile is not valid.".into());
            }
            let sides = [0.0, -offset];
            let center = [bottom + round, 0.0];
            let turn = angle_of(sub(center, sides));
            let from = along(center, [turn.cos(), turn.sin()], round);
            let corner = arc(center, round, PI, turn);
            let wall = Wall::Arc {
                center: sides,
                radius,
            };
            (0.0, Some(corner), from, wall)
        }
    };

    // The rounded edge touches the side at `foot`, and the rim straight out from its own centre.
    let inner = rim.inset(rt);
    let (foot, center) = match wall {
        Wall::Line { from, d } => {
            let base = along(from, [-d[1], d[0]], rt);
            let t = inner.exit(base, d).filter(|&t| t > 0.0).ok_or_else(bad)?;
            (along(from, d, t), along(base, d, t))
        }
        Wall::Arc { center, radius } => {
            let g = inner.meet(center, radius + rt).ok_or_else(bad)?;
            (along(center, sub(g, center), radius / (radius + rt)), g)
        }
    };
    let angle = rim.direction(center);
    let side = match wall {
        Wall::Line { from, .. } => Seg2::Line {
            a: v(from),
            b: v(foot),
        },
        Wall::Arc { center, radius } => arc(
            center,
            radius,
            angle_of(sub(start, center)),
            angle_of(sub(foot, center)),
        ),
    };
    let tip = (rt > 0.0).then(|| arc(center, rt, angle_of(sub(foot, center)), angle));
    let edge = along(center, [angle.cos(), angle.sin()], rt);
    Ok(Side {
        flat,
        corner,
        side,
        tip,
        ends: [start, foot, edge],
        angle,
    })
}

/// Half a groove in a rim of radius `outside` about the origin, its middle on +x.
fn half(groove: &Groove, outside: f64, play: f64) -> Result<Half, String> {
    check(groove, play)?;
    let groove = groove.loosened(play);
    if outside <= groove.depth {
        return Err("The grooves reach the pulley's axis.".into());
    }
    let rim = Rim::circle([-outside, 0.0], outside);
    let side = side(&groove, &rim, &rim)?;
    if side.angle <= 0.0 {
        return Err("The belt's groove does not fit this pulley: use more teeth.".into());
    }
    let out = |seg: Seg2| placed(&seg, 0.0, [outside, 0.0]);
    Ok(Half {
        flat: side.flat,
        corner: side.corner.map(out),
        side: out(side.side),
        tip: side.tip.map(out),
        ends: side.ends.map(|p| (p[0] + outside).hypot(p[1])),
        angle: side.angle,
    })
}

/// `seg` turned `angle` radians about the origin and moved `by`.
pub(super) fn placed(seg: &Seg2, angle: f64, by: [f64; 2]) -> Seg2 {
    let (s, c) = angle.sin_cos();
    let turn = |p: Vec2| Vec2::new(p.x * c - p.y * s + by[0], p.x * s + p.y * c + by[1]);
    match *seg {
        Seg2::Line { a, b } => Seg2::Line {
            a: turn(a),
            b: turn(b),
        },
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => Seg2::Arc {
            center: turn(center),
            radius,
            start: start + angle,
            sweep,
        },
        _ => unreachable!("a groove has lines and arcs only"),
    }
}

/// `seg` mirrored in the x axis and run backwards.
pub(super) fn mirrored(seg: &Seg2) -> Seg2 {
    let flip = |p: Vec2| Vec2::new(p.x, -p.y);
    match *seg {
        Seg2::Line { a, b } => Seg2::Line {
            a: flip(b),
            b: flip(a),
        },
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => Seg2::Arc {
            center: flip(center),
            radius,
            start: -(start + sweep),
            sweep,
        },
        _ => unreachable!("a groove has lines and arcs only"),
    }
}

/// A groove or a belt's tooth from the rim on its -y side down and up again, from the corner,
/// side and rounded edge of its two halves, both given on the +y side: `flat` is half the width
/// of its bottom at `x = bottom`, 0 where the bottom is one arc.
pub(super) fn across(
    low: [Option<Seg2>; 3],
    high: [Option<Seg2>; 3],
    flat: f64,
    bottom: f64,
) -> Vec<Seg2> {
    let mut curves: Vec<Seg2> = low.iter().rev().flatten().map(mirrored).collect();
    if flat > 1e-9 {
        curves.push(Seg2::Line {
            a: Vec2::new(bottom, -flat),
            b: Vec2::new(bottom, flat),
        });
    } else if let Some(Seg2::Arc {
        center,
        radius,
        start,
        sweep,
    }) = high[0]
    {
        // A round bottom is one arc.
        curves.pop();
        curves.push(Seg2::Arc {
            center,
            radius,
            start: start - sweep,
            sweep: 2.0 * sweep,
        });
        curves.extend(high[1..].iter().flatten().copied());
        return curves;
    }
    curves.extend(high.iter().flatten().copied());
    curves
}

/// The closed outline of the toothed rim, counter-clockwise.
pub fn outline(pulley: &Pulley, teeth: u32, phase: f64) -> Result<Vec<Curve>, String> {
    if teeth < 3 {
        return Err("A pulley needs more teeth.".into());
    }
    let outside = pulley.outside_radius(teeth);
    let half = half(&pulley.groove, outside, pulley.play)?;
    let step = TAU / f64::from(teeth);
    let land = step - 2.0 * half.angle;
    if land * outside < 0.02 * pulley.groove.pitch {
        return Err("The grooves run into each other: use more teeth or less backlash.".into());
    }
    let up = [half.corner, Some(half.side), half.tip];
    let groove = across(up, up, half.flat, pulley.root_radius(teeth));
    let mut curves = Vec::with_capacity(teeth as usize * (groove.len() + 1));
    for k in 0..teeth {
        let middle = phase + step * (f64::from(k) + 0.5);
        for seg in &groove {
            curves.push(placed(seg, middle, [0.0, 0.0]));
        }
        curves.push(Seg2::Arc {
            center: Vec2::new(0.0, 0.0),
            radius: outside,
            start: middle + half.angle,
            sweep: land,
        });
    }
    curves
        .iter()
        .map(|seg| Curve::from_seg2(seg, &Plane::XY))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "Invalid pulley outline.".to_string())
}

/// The pulley's solid ([`GearKind::Pulley`]).
pub(super) fn body(spec: &GearSpec, hole: Hole) -> Result<Body, String> {
    let GearKind::Pulley(pulley) = spec.kind else {
        return Err("Not a pulley.".into());
    };
    let teeth = spec.form.teeth;
    let curves = outline(&pulley, teeth, spec.phase)?;
    let (start, end) = pulley.flange_widths();
    let rim = extrude(
        &curves,
        [0.0, 0.0, 1.0],
        spec.width,
        0.0,
        DraftCorner::Curvature,
        true,
    )
    .map_err(|error| format!("Extrude pulley: {error}"))?;
    let mut body = moved(rim, [0.0, 0.0, start])?;
    if pulley.flanges != FlangeEnds::None {
        for (value, name) in [
            (pulley.flange_height, "height"),
            (pulley.flange_thickness, "thickness"),
        ] {
            if !value.is_finite() || value <= 0.0 {
                return Err(format!("The flange {name} must be positive."));
            }
        }
    }
    let radius = pulley.outside_radius(teeth) + pulley.flange_height;
    for (z, thickness) in [(0.0, start), (start + spec.width, end)] {
        if thickness == 0.0 {
            continue;
        }
        let flange = make_cylinder([0.0, 0.0, z], radius, thickness)
            .map_err(|error| format!("Flange: {error}"))?;
        body = boolean(body, flange, BooleanOp::Union)
            .map_err(|error| format!("Join the flange: {error}"))?
            .ok_or_else(|| "The flange does not join the pulley.".to_string())?;
    }
    if !pulley.bore.is_finite() || pulley.bore < 0.0 {
        return Err("The bore diameter must be nonnegative.".into());
    }
    if pulley.bore == 0.0 {
        return Ok(body);
    }
    let wall = spec.form.module;
    if hole_reach(pulley.bore, hole)? > pulley.root_radius(teeth) - wall {
        return Err(format!(
            "The bore must leave at least {wall:.2} mm of material under the grooves."
        ));
    }
    let tool = bore_tool(pulley.bore, hole, -wall, spec.length() + 2.0 * wall)?;
    boolean(body, tool, BooleanOp::Subtract)
        .map_err(|error| format!("Cut pulley: {error}"))?
        .ok_or_else(|| "The pulley has no material left.".to_string())
}

/// The name of a face of the pulley's rim or flanges (see [`super::faces`]): `tooth{k}:tip`,
/// and on each side `tooth{k}:round`, `:flank` and `:fillet`; `space{k}:root`, the bottom of
/// the groove after tooth `k`; `flange:start`, `flange:end` and their `:inner` faces.
pub(super) fn face_role(
    spec: &GearSpec,
    pulley: &Pulley,
    kind: FaceKind,
    vertices: &[[f64; 3]],
    tol: f64,
) -> Option<String> {
    let teeth = spec.form.teeth;
    let outside = pulley.outside_radius(teeth);
    let (start, end) = pulley.flange_widths();
    let on = |a: f64, b: f64| (a - b).abs() <= tol;
    let n = vertices.len() as f64;
    let z = vertices.iter().map(|p| p[2]).sum::<f64>() / n;
    let near_start = z < start + spec.width / 2.0;
    if let FaceKind::Cylinder { radius } = kind
        && on(radius, outside + pulley.flange_height)
        && pulley.flanges != FlangeEnds::None
    {
        return match pulley.flanges {
            FlangeEnds::Start => Some("flange:start".into()),
            FlangeEnds::End => Some("flange:end".into()),
            _ if vertices.is_empty() => None,
            _ if near_start => Some("flange:start".into()),
            _ => Some("flange:end".into()),
        };
    }
    if vertices.is_empty() {
        return None;
    }
    if kind == FaceKind::Plane && vertices.iter().all(|p| on(p[2], z)) {
        return if start > 0.0 && on(z, start) {
            Some("flange:start:inner".into())
        } else if end > 0.0 && on(z, start + spec.width) {
            Some("flange:end:inner".into())
        } else {
            None
        };
    }

    let step = TAU / f64::from(teeth);
    let (sx, sy) = vertices.iter().fold((0.0, 0.0), |(x, y), p| {
        let r = p[0].hypot(p[1]);
        (x + p[0] / r, y + p[1] / r)
    });
    // In pitches from the middle of tooth 0.
    let at = (sy.atan2(sx) - spec.phase) / step;
    let index = |k: f64| (k as i64).rem_euclid(i64::from(teeth));
    if let FaceKind::Cylinder { radius } = kind
        && on(radius, outside)
    {
        return Some(format!("tooth{}:tip", index(at.round())));
    }
    let space = at.floor();
    let off = at - space - 0.5;
    if off.abs() < 1e-6 {
        return Some(format!("space{}:root", index(space)));
    }
    let ends = half(&pulley.groove, outside, pulley.play).ok()?.ends;
    let high = vertices
        .iter()
        .map(|p| p[0].hypot(p[1]))
        .fold(0.0, f64::max);
    let part = ["fillet", "flank", "round"][ends.iter().position(|&end| on(high, end))?];
    // The side past the groove's middle is the next tooth's.
    Some(if off < 0.0 {
        format!("tooth{}:{part}:ccw", index(space))
    } else {
        format!("tooth{}:{part}:cw", index(space + 1.0))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gear::involute::ToothForm;
    use solidcore_ops::PointClass;

    /// ISO 5294, straight-sided XL.
    const XL: Groove = Groove {
        pitch: 5.08,
        pitch_line: 0.254,
        depth: 1.65,
        tip_radius: 0.64,
        sides: Sides::Straight {
            angle: 25.0,
            width: 1.32,
            width_at: WidthAt::Bottom,
            root_radius: 0.41,
        },
    };
    /// DIN 7721, T5 with the SE gap.
    const T5: Groove = Groove {
        pitch: 5.0,
        pitch_line: 0.42,
        depth: 1.25,
        tip_radius: 0.6,
        sides: Sides::Straight {
            angle: 25.0,
            width: 2.96,
            width_at: WidthAt::Top,
            root_radius: 0.4,
        },
    };
    const HTD5: Groove = Groove {
        pitch: 5.0,
        pitch_line: 0.5715,
        depth: 2.16,
        tip_radius: 0.5,
        sides: Sides::Round {
            radius: 1.56,
            width: 3.25,
        },
    };
    const GT2: Groove = Groove {
        pitch: 2.0,
        pitch_line: 0.254,
        depth: 0.76,
        tip_radius: 0.15,
        sides: Sides::Arcs {
            radius: 1.0,
            offset: 0.4,
        },
    };

    fn pulley(groove: Groove) -> Pulley {
        Pulley {
            groove,
            bore: 0.0,
            play: 0.0,
            flanges: FlangeEnds::None,
            flange_height: 1.5,
            flange_thickness: 1.0,
        }
    }

    fn spec(pulley: Pulley, teeth: u32, width: f64, phase: f64) -> GearSpec {
        GearSpec {
            kind: GearKind::Pulley(pulley),
            form: ToothForm::standard(pulley.groove.pitch / PI, teeth),
            width,
            phase,
            helix: 0.0,
            herringbone: false,
        }
    }

    fn build(spec: &GearSpec) -> Result<Body, String> {
        crate::model::enable_kernel_fixes();
        crate::gear::build::build(spec)
    }

    /// Points along a half groove, from the middle of its bottom to the outside circle.
    fn samples(groove: &Groove, teeth: u32, play: f64) -> Vec<[f64; 2]> {
        let outside = pulley(*groove).outside_radius(teeth);
        let half = half(groove, outside, play).unwrap();
        let mut points = vec![[outside - groove.depth - play / 2.0, 0.0]];
        for seg in [half.corner, Some(half.side), half.tip]
            .into_iter()
            .flatten()
        {
            for i in 0..=400 {
                let t = f64::from(i) / 400.0;
                points.push(match seg {
                    Seg2::Line { a, b } => [a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t],
                    Seg2::Arc {
                        center,
                        radius,
                        start,
                        sweep,
                    } => {
                        let (s, c) = (start + sweep * t).sin_cos();
                        [center.x + radius * c, center.y + radius * s]
                    }
                    _ => unreachable!(),
                });
            }
        }
        points
    }

    /// The area between the axis and the rim's outline.
    fn area(groove: &Groove, teeth: u32) -> f64 {
        let points = samples(groove, teeth, 0.0);
        let half: f64 = points
            .windows(2)
            .map(|w| (w[0][0] * w[1][1] - w[1][0] * w[0][1]) / 2.0)
            .sum();
        let outside = pulley(*groove).outside_radius(teeth);
        let land = PI / f64::from(teeth) - angle_of(points[points.len() - 1]);
        2.0 * f64::from(teeth) * (half + outside * outside * land / 2.0)
    }

    #[test]
    fn grooves_run_smoothly_from_the_bottom_to_the_outside_circle() {
        for groove in [XL, T5, HTD5, GT2] {
            for teeth in [10, 16, 20, 45, 120] {
                for play in [0.0, 0.1] {
                    let points = samples(&groove, teeth, play);
                    let outside = pulley(groove).outside_radius(teeth);
                    let last = points[points.len() - 1];
                    assert!((last[0].hypot(last[1]) - outside).abs() < 1e-9);
                    // No gap between segments, and no sharp turn but at the flat bottom.
                    let mut before: Option<f64> = None;
                    for w in points.windows(2) {
                        let d = sub(w[1], w[0]);
                        let length = d[0].hypot(d[1]);
                        assert!(
                            length < groove.pitch / 2.0,
                            "{groove:?} {teeth}: gap {length}"
                        );
                        if length < 1e-9 {
                            continue;
                        }
                        let angle = angle_of(d);
                        if let Some(before) = before {
                            let turn = (angle - before + PI).rem_euclid(TAU) - PI;
                            assert!(turn.abs() < 0.02, "{groove:?} {teeth}: turn {turn}");
                        }
                        before = Some(angle);
                    }
                    // It ends along the outside circle.
                    let end = before.unwrap() - angle_of(last) - FRAC_PI_2;
                    assert!(end.abs() < 0.02, "{groove:?} {teeth}: end {end}");
                }
            }
        }
    }

    #[test]
    fn grooves_have_the_sizes_of_their_profiles() {
        let half_of = |groove: &Groove, teeth: u32, play: f64| {
            half(groove, pulley(*groove).outside_radius(teeth), play).unwrap()
        };
        // XL is 1.32 wide at the bottom between its unrounded corners, with 25 degree sides.
        let Seg2::Line { a, b } = half_of(&XL, 20, 0.0).side else {
            panic!("straight")
        };
        let slope = (b.y - a.y) / (b.x - a.x);
        assert!((slope - 25f64.to_radians().tan()).abs() < 1e-9);
        let bottom = pulley(XL).root_radius(20);
        assert!((a.y - (a.x - bottom) * slope - 0.66).abs() < 1e-9);
        // T5 is 2.96 wide where its sides meet the outside circle.
        let outside = pulley(T5).outside_radius(12);
        let Seg2::Line { a, b } = half_of(&T5, 12, 0.0).side else {
            panic!("straight")
        };
        let x = (outside * outside - 1.48 * 1.48).sqrt();
        assert!((a.y + (x - a.x) * (b.y - a.y) / (b.x - a.x) - 1.48).abs() < 1e-9);
        // The sides of 5M open by about 14 degrees between them.
        let Seg2::Line { a, b } = half_of(&HTD5, 60, 0.0).side else {
            panic!("straight")
        };
        let open = 2.0 * ((b.y - a.y) / (b.x - a.x)).atan().to_degrees();
        assert!((8.0..18.0).contains(&open), "{open}");
        // GT2's bottom comes out at the radius the profile is known by, 0.555.
        let Some(Seg2::Arc { radius, .. }) = half_of(&GT2, 20, 0.0).corner else {
            panic!("round")
        };
        assert!((radius - 0.555).abs() < 0.01, "{radius}");
    }

    #[test]
    fn play_does_not_thin_the_pulleys_teeth() {
        for groove in [XL, T5, HTD5, GT2] {
            for teeth in [12, 20, 60] {
                let outside = pulley(groove).outside_radius(teeth);
                let land = |play| {
                    let half = half(&groove, outside, play).unwrap();
                    (TAU / f64::from(teeth) - 2.0 * half.angle) * outside
                };
                let (tight, loose) = (land(0.0), land(0.2));
                assert!(
                    loose > 0.9 * tight,
                    "{groove:?} {teeth}: {loose} of {tight}"
                );
            }
        }
    }

    #[test]
    fn play_leaves_an_even_gap_about_the_belts_tooth() {
        for groove in [XL, T5, HTD5, GT2] {
            for play in [0.1, 0.2, 0.4] {
                let teeth = 20;
                let tight = samples(&groove, teeth, 0.0);
                let loose = samples(&groove, teeth, play);
                // Down from the rounded edge.
                let end = half(&groove, pulley(groove).outside_radius(teeth), 0.0)
                    .unwrap()
                    .ends[1];
                for p in tight.iter().filter(|p| p[0].hypot(p[1]) < end - play / 2.0) {
                    let gap = loose
                        .windows(2)
                        .map(|w| {
                            let d = sub(w[1], w[0]);
                            let t = (dot(sub(*p, w[0]), d) / dot(d, d).max(1e-30)).clamp(0.0, 1.0);
                            let off = sub(*p, along(w[0], d, t));
                            off[0].hypot(off[1])
                        })
                        .fold(f64::INFINITY, f64::min);
                    // Straight sides move square to the groove's middle, not to themselves.
                    let ratio = gap / (play / 2.0);
                    assert!(
                        (0.9..1.2).contains(&ratio),
                        "{groove:?} {play} {p:?}: {ratio}"
                    );
                }
            }
        }
    }

    #[test]
    fn pulley_has_its_belts_pitch_and_outside_diameter() {
        for (groove, teeth, outside) in [
            // ISO 5294 table 5, and the outside diameters of stock T5 and GT2 pulleys.
            (XL, 20, 31.83),
            (T5, 20, 31.0),
            (HTD5, 20, 30.69),
            (GT2, 20, 12.22),
        ] {
            let p = pulley(groove);
            let r = p.outside_radius(teeth);
            assert!((2.0 * r - outside).abs() < 0.01, "{groove:?}: {}", 2.0 * r);
            let circumference = TAU * (r + groove.pitch_line);
            assert!((circumference - f64::from(teeth) * groove.pitch).abs() < 1e-9);

            let (width, phase) = (6.0, 0.2);
            let body = build(&spec(p, teeth, width, phase)).unwrap();
            assert!(body.is_manifold_solid().unwrap());
            let volume = body.volume(1e-7).unwrap();
            let expected = area(&groove, teeth) * width;
            assert!(
                (volume - expected).abs() < 1e-4 * expected,
                "{groove:?}: {volume} vs {expected}"
            );
            // Tooth 0 stands on the phase, and the groove after it half a pitch on.
            let root = p.root_radius(teeth);
            let middle = phase + PI / f64::from(teeth);
            let at = |r: f64, a: f64| [r * a.cos(), r * a.sin(), width / 2.0];
            let classes = body
                .classify_points(&[
                    at(r - 0.01, phase),
                    at(r + 0.01, phase),
                    at(root + 0.01, middle),
                    at(root - 0.01, middle),
                ])
                .unwrap();
            let inside: Vec<bool> = classes
                .iter()
                .map(|c| c.as_ref().unwrap() == &PointClass::Inside)
                .collect();
            assert_eq!(inside, [true, false, false, true], "{groove:?}");
        }
    }

    #[test]
    fn pulley_takes_flanges_and_a_shaped_bore() {
        let plain = pulley(GT2);
        let (teeth, width) = (20, 7.0);
        let rim = build(&spec(plain, teeth, width, 0.0))
            .unwrap()
            .volume(1e-7)
            .unwrap();
        let disc = PI * (plain.outside_radius(teeth) + 1.5).powi(2);
        for (flanges, count) in [
            (FlangeEnds::Start, 1.0),
            (FlangeEnds::End, 1.0),
            (FlangeEnds::Both, 2.0),
        ] {
            let of = spec(Pulley { flanges, ..plain }, teeth, width, 0.0);
            assert_eq!(of.length(), width + count);
            let body = build(&of).unwrap();
            assert!(body.is_manifold_solid().unwrap(), "{flanges:?}");
            let volume = body.volume(1e-7).unwrap();
            let expected = rim + count * disc;
            assert!(
                (volume - expected).abs() < 1e-4 * expected,
                "{flanges:?}: {volume} vs {expected}"
            );
            let bored = spec(
                Pulley {
                    flanges,
                    bore: 5.0,
                    ..plain
                },
                teeth,
                width,
                0.0,
            );
            let hole = Hole::Flat { depth: 0.5 };
            let body = crate::gear::build::build_with(&bored, hole, 0.0).unwrap();
            assert!(body.is_manifold_solid().unwrap());
            let left = volume - body.volume(1e-7).unwrap();
            assert!(left > 0.9 * PI * 6.25 * of.length() && left < PI * 6.25 * of.length());
            crate::model::mesh_body(&body).unwrap();
            let step = crate::model::write_step(&[("Pulley", &body)], "Pulley").unwrap();
            assert!(step.contains("MANIFOLD_SOLID_BREP"));
        }
        let wide = Pulley {
            bore: 10.0,
            ..plain
        };
        let error = build(&spec(wide, teeth, width, 0.0)).err().unwrap();
        assert!(error.contains("under the grooves"), "{error}");
        let thin = Pulley {
            flanges: FlangeEnds::Both,
            flange_height: 0.0,
            ..plain
        };
        assert!(build(&spec(thin, teeth, width, 0.0)).is_err());
        let loose = Pulley { play: 1.0, ..plain };
        let error = build(&spec(loose, teeth, width, 0.0)).err().unwrap();
        assert!(error.contains("run into each other"), "{error}");
    }

    fn step(id: u32, extra: &str) -> String {
        format!(
            r#"{{"kind":"primitive","id":{id},"plane":{{"axis":"XY","offset":0}},"point":[0,0,0],
              "shape":{{"type":"gear","gearType":"pulley","module":1,"pressureAngle":20,"shift":0,
                "addendum":1,"clearance":0.25,"rootRadius":0.38,"backlash":0.1,"teeth":20,"width":7,
                "groove":{{"pitch":2,"pitchLine":0.254,"depth":0.76,"tipRadius":0.15,
                  "sides":{{"type":"arcs","radius":1,"offset":0.4}}}}{extra}}},
              "operation":"new"}}"#
        )
    }

    fn part(steps: &[String]) -> Result<crate::Part, String> {
        crate::model::enable_kernel_fixes();
        crate::Part::build(serde_json::from_str(&format!("[{}]", steps.join(","))).unwrap())
    }

    #[test]
    fn pulley_faces_are_named() {
        for (extra, more) in [
            ("", vec![]),
            (
                r#","groovePlay":0.1,"bore":5,"flanges":"both","flangeHeight":1.5,"flangeThickness":1"#,
                vec![
                    "bore",
                    "flange:start",
                    "flange:end",
                    "flange:start:inner",
                    "flange:end:inner",
                ],
            ),
        ] {
            let part = part(&[step(1, extra)]).unwrap();
            let body = part.body(1).unwrap();
            let (record, _) = body.solid.body.to_record().unwrap();
            let roles: std::collections::HashSet<String> = body
                .edge_keys(&record)
                .into_iter()
                .flatten()
                .filter_map(|key| match key {
                    crate::timeline::EdgeKey::Faces { faces } => Some(faces),
                    _ => None,
                })
                .flat_map(|faces| faces.map(|face| face.role))
                .collect();
            let named = [
                "start",
                "end",
                "tooth0:tip",
                "tooth19:tip",
                "tooth0:flank:cw",
                "tooth7:flank:ccw",
                "tooth7:round:cw",
                "space19:root",
            ];
            for role in named.into_iter().chain(more) {
                assert!(roles.contains(role), "{role} missing from {roles:?}");
            }
            // Every tooth and groove is named, and nothing twice.
            let count = |part: &str| roles.iter().filter(|role| role.contains(part)).count();
            assert_eq!(
                [
                    count(":tip"),
                    count(":flank"),
                    count(":round"),
                    count(":root")
                ],
                [20, 40, 40, 20]
            );
        }
    }

    #[test]
    fn pulley_needs_a_belt_and_meshes_with_no_gear() {
        let bare = step(1, "").replace("\"groove\"", "\"other\"");
        let failure = |steps: &[String]| part(steps).err().unwrap_or_default();
        assert!(failure(&[bare]).contains("Choose the belt"));
        let mated = step(2, r#","mate":{"gear":1,"position":0}"#);
        assert!(failure(&[step(1, ""), mated.clone()]).contains("does not mesh"));
        let gear = mated.replace("\"pulley\"", "\"spur\"");
        assert!(failure(&[step(1, ""), gear]).contains("does not mesh"));
    }
}
