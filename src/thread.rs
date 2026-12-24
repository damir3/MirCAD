use std::f64::consts::{FRAC_PI_2, PI, TAU};

use serde::{Deserialize, Serialize};
use solidcore_ops::boolean::boolean;
use solidcore_ops::sweep::{Curve, ScrewSweepOptions, ScrewWalls, screw_sweep_with};
use solidcore_ops::{Body, BooleanOp, Order, make_cone, make_cylinder};
use solidcore_record::brep::{Brep, Curve as EdgeCurve, Loop, Surface};
use solidcore_record::{Plane, Seg2, Vec2, Vec3};

use crate::model::at;
use crate::timeline::{BodyId, EdgeKey, FaceKey, cross, dot, unit};

const MAX_STARTS: u32 = 16;

pub(crate) const MISSING_THREAD_REFERENCE: &str =
    "The thread face or starting rim is missing or ambiguous. Select it again.";

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadProfile {
    /// From one ridge to the next along the axis. The lead is this times `starts`.
    pub pitch: f64,
    #[serde(default = "one_start")]
    pub starts: u32,
    pub depth: f64,
    /// The slopes of a ridge's sides from the radial direction, in degrees: the side that faces
    /// the start of the thread, then the one that faces away from it.
    pub flanks: [f64; 2],
    #[serde(default)]
    pub root_flat: f64,
    #[serde(default)]
    pub root_round: f64,
    /// Makes the groove of a ball screw: two arcs of `root_round` that meet at the root, their
    /// centers this far beyond the middle of the groove.
    #[serde(default)]
    pub arch_offset: Option<f64>,
    /// The width of a raised ridge's crest, measured between its unrounded corners.
    #[serde(default)]
    pub crest_flat: f64,
    #[serde(default)]
    pub crest_round: f64,
    /// Adds a ridge to the wall, as on the neck of a bottle, where other threads cut a groove.
    #[serde(default)]
    pub raised: bool,
    /// The diameter of the wall: that of the crests, or of the roots of a raised thread.
    pub crest_diameter: f64,
    pub blank_diameter: f64,
    pub taper: f64,
    pub gauge_offset: f64,
}

fn one_start() -> u32 {
    1
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStep {
    pub id: u32,
    pub target: BodyId,
    pub face: FaceKey,
    pub start_edge: Option<EdgeKey>,
    pub reverse: bool,
    pub offset: f64,
    pub length: Option<f64>,
    pub modeled: bool,
    pub left: bool,
    pub internal: bool,
    pub profile: ThreadProfile,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadTarget {
    pub target: BodyId,
    pub face: FaceKey,
    pub start_edge: Option<EdgeKey>,
    pub reverse: bool,
    pub internal: bool,
    pub profile: ThreadProfile,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum ThreadOperation {
    Multiple {
        id: u32,
        offset: f64,
        length: Option<f64>,
        modeled: bool,
        left: bool,
        targets: Vec<ThreadTarget>,
    },
    Single(ThreadStep),
}

impl ThreadOperation {
    pub(crate) fn id(&self) -> u32 {
        match self {
            Self::Multiple { id, .. } => *id,
            Self::Single(step) => step.id,
        }
    }

    pub(crate) fn steps(self) -> Vec<ThreadStep> {
        match self {
            Self::Multiple {
                id,
                offset,
                length,
                modeled,
                left,
                targets,
            } => targets
                .into_iter()
                .map(|target| ThreadStep {
                    id,
                    offset,
                    length,
                    modeled,
                    left,
                    target: target.target,
                    face: target.face,
                    start_edge: target.start_edge,
                    reverse: target.reverse,
                    internal: target.internal,
                    profile: target.profile,
                })
                .collect(),
            Self::Single(step) => vec![step],
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadFace {
    pub ends: [Vec3; 2],
    pub radii: [f64; 2],
    pub edge_keys: [Vec<EdgeKey>; 2],
    pub internal: bool,
    radial: Vec3,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadSpan {
    pub start: Vec3,
    pub axis: Vec3,
    pub radial: Vec3,
    pub length: f64,
    pub crest_radius: f64,
    pub slope: f64,
    pub internal: bool,
    pub left: bool,
    pub pitch: f64,
    pub starts: u32,
    pub gauge: Option<f64>,
}

pub(crate) struct ThreadStock {
    length: f64,
    offset: f64,
    radii: [f64; 2],
}

impl ThreadStock {
    fn radius_at(&self, z: f64) -> f64 {
        let position = (z + self.offset) / self.length;
        self.radii[0] + (self.radii[1] - self.radii[0]) * position
    }

    pub(crate) fn threaded_radii(&self, length: f64) -> [f64; 2] {
        [self.radius_at(0.0), self.radius_at(length)]
    }
}

#[derive(Serialize)]
pub(crate) struct LocatedThreadGuide {
    pub body: BodyId,
    pub guide: ThreadSpan,
}

impl ThreadFace {
    pub(crate) fn measure(
        body: &Body,
        record: &Brep,
        order: &Order,
        index: usize,
        keys: &[Option<EdgeKey>],
    ) -> Result<Self, String> {
        let face = &record.faces[index];
        let (frame, radius, slope) = match &face.surface {
            Surface::Cylinder { frame, radius } => (frame, *radius, 0.0),
            Surface::Cone {
                frame,
                radius_at_origin,
                half_angle,
            } => (frame, *radius_at_origin, half_angle.tan()),
            _ => return Err("Select a cylindrical or conical wall for Thread.".into()),
        };
        let base = Vec3::from(frame.origin);
        let radial = Vec3::from(frame.x_axis);
        let axis = unit(cross(radial, frame.y_axis.into())).ok_or(MISSING_THREAD_REFERENCE)?;
        let tolerance = record.tolerance.max(1e-7) * 4.0;
        let rims = face
            .loops
            .iter()
            .filter_map(|ring| match ring {
                Loop::Edges { edges } => Some(edges.as_slice()),
                Loop::Vertex { .. } => None,
            })
            .flatten()
            .filter_map(|link| {
                let edge = &record.edges[link.edge as usize];
                let EdgeCurve::Circle { frame, radius: r } = &edge.curve else {
                    return None;
                };
                let center = Vec3::from(frame.origin);
                let height = dot(center - base, axis);
                let axis_point = base + axis * height;
                let delta = center - axis_point;
                let normal = cross(frame.x_axis.into(), frame.y_axis.into());
                (dot(delta, delta) <= tolerance * tolerance
                    && dot(normal, axis).abs() > 1.0 - 1e-8
                    && (r - (radius + slope * height)).abs() <= tolerance)
                    .then_some((height, link.edge as usize))
            })
            .collect::<Vec<_>>();
        let low = rims
            .iter()
            .min_by(|a, b| a.0.total_cmp(&b.0))
            .ok_or(MISSING_THREAD_REFERENCE)?;
        let high = rims
            .iter()
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .ok_or(MISSING_THREAD_REFERENCE)?;
        if high.0 - low.0 <= tolerance {
            return Err("Thread needs a wall bounded by two circular rims.".into());
        }
        let center = base + axis * low.0;
        let edge = &record.edges[low.1];
        let point = Vec3::from(record.vertices[edge.vertices[0] as usize].point);
        let normal = body
            .face_normal_at_point(order, index, point.into())
            .map_err(at("Measure the thread wall"))?
            .ok_or(MISSING_THREAD_REFERENCE)?;
        let internal = dot(normal.value.into(), point - center) < 0.0;
        let edges = |height: f64| {
            rims.iter()
                .filter(|(z, _)| (z - height).abs() <= tolerance)
                .filter_map(|(_, edge)| keys[*edge].clone())
                .collect()
        };
        Ok(Self {
            ends: [center, base + axis * high.0],
            radii: [radius + slope * low.0, radius + slope * high.0],
            edge_keys: [edges(low.0), edges(high.0)],
            internal,
            radial,
        })
    }

    pub(crate) fn span(&self, step: &ThreadStep) -> Result<(ThreadSpan, ThreadStock), String> {
        if step.internal != self.internal {
            return Err(MISSING_THREAD_REFERENCE.into());
        }
        let ThreadProfile {
            pitch,
            starts,
            crest_diameter,
            blank_diameter,
            taper,
            gauge_offset,
            raised,
            ..
        } = step.profile;
        if !pitch.is_finite()
            || pitch <= 0.0
            || !(1..=MAX_STARTS).contains(&starts)
            || (raised && taper != 0.0)
            || !crest_diameter.is_finite()
            || crest_diameter <= 0.0
            || !blank_diameter.is_finite()
            || blank_diameter <= 0.0
            || !taper.is_finite()
            || !(0.0..=0.2).contains(&taper)
            || !gauge_offset.is_finite()
            || gauge_offset < 0.0
        {
            return Err("Invalid thread profile dimensions.".into());
        }
        if raised {
            Ridge::new(step.profile)?;
        } else {
            section(step.profile)?;
        }
        let mut reverse = step.reverse;
        if let Some(edge) = &step.start_edge {
            reverse = match (
                self.edge_keys[0].contains(edge),
                self.edge_keys[1].contains(edge),
            ) {
                (true, false) => false,
                (false, true) => true,
                _ => return Err(MISSING_THREAD_REFERENCE.into()),
            };
        }
        let [first, last] = if reverse { [1, 0] } else { [0, 1] };
        let delta = self.ends[last] - self.ends[first];
        let available = dot(delta, delta).sqrt();
        let axis = unit(delta).ok_or(MISSING_THREAD_REFERENCE)?;
        let length = step.length.unwrap_or(available - step.offset);
        let tolerance = (available * 1e-8).max(1e-7);
        if !step.offset.is_finite()
            || step.offset < 0.0
            || !length.is_finite()
            || length <= tolerance
            || step.offset + length > available + tolerance
        {
            return Err("Offset and length must fit within the selected thread wall.".into());
        }
        let slope = taper * if self.internal { -0.5 } else { 0.5 };
        let crest_radius = crest_diameter / 2.0 - slope * gauge_offset;
        let stock = ThreadStock {
            length: available,
            offset: step.offset,
            radii: [self.radii[first], self.radii[last]],
        };
        let span = ThreadSpan {
            start: self.ends[first] + axis * step.offset,
            axis,
            radial: self.radial,
            length,
            crest_radius,
            slope,
            internal: self.internal,
            left: step.left,
            pitch,
            starts,
            gauge: (taper > 0.0).then_some(gauge_offset),
        };
        Ok((span, stock))
    }

    pub(crate) fn locate_span(&self, span: &ThreadSpan, tolerance: f64) -> Option<(bool, f64)> {
        if self.internal != span.internal {
            return None;
        }
        let points = self.ends.map(|point| point - span.start);
        let heights = points.map(|point| dot(point, span.axis));
        if points.into_iter().zip(heights).any(|(point, height)| {
            let off_axis = point - span.axis * height;
            dot(off_axis, off_axis) > tolerance * tolerance
        }) {
            return None;
        }
        let reverse = heights[1] < heights[0];
        let [first, last] = if reverse { [1, 0] } else { [0, 1] };
        let length = heights[last] - heights[first];
        let offset = -heights[first];
        if length <= 1e-7 || offset < -tolerance || offset + span.length > length + tolerance {
            return None;
        }
        let slope = (self.radii[last] - self.radii[first]) / length;
        let r0 = self.radii[first] + slope * offset;
        let r1 = r0 + slope * span.length;
        if (r0 - span.crest_radius).abs() > tolerance
            || (r1 - (span.crest_radius + span.slope * span.length)).abs() > tolerance
        {
            return None;
        }
        Some((reverse, offset.clamp(0.0, (length - span.length).max(0.0))))
    }
}

// A round body in the thread's coordinate frame, used to confine the cut to its axial span.
fn axial_tool(span: &ThreadSpan, z: f64, length: f64, r0: f64, r1: f64) -> Result<Body, String> {
    let tool = if (r0 - r1).abs() <= 1e-9 {
        make_cylinder([0.0; 3], r0, length)
    } else {
        make_cone([0.0; 3], r0, r1, length)
    }
    .map_err(at("Build the thread limit"))?;
    let tangent = cross(span.axis, span.radial);
    let origin = span.start + span.axis * z;
    tool.transform(&[
        [span.radial.x, span.radial.y, span.radial.z, 0.0],
        [tangent.x, tangent.y, tangent.z, 0.0],
        [span.axis.x, span.axis.y, span.axis.z, 0.0],
        [origin.x, origin.y, origin.z, 1.0],
    ])
    .map_err(at("Place the thread limit"))?;
    Ok(tool)
}

/// What makes the thread on a wall that has its diameter: a groove per start to cut, or a ridge
/// per start to add.
pub(crate) fn thread_tools(
    span: &ThreadSpan,
    profile: ThreadProfile,
) -> Result<Vec<(Body, BooleanOp)>, String> {
    (0..profile.starts)
        .map(|start| {
            // Each start of a thread is the first one moved along by a pitch.
            let shift = f64::from(start) * profile.pitch;
            if profile.raised {
                Ok((ridge(span, profile, start)?, BooleanOp::Union))
            } else {
                Ok((bounded_groove(span, profile, shift)?, BooleanOp::Subtract))
            }
        })
        .collect()
}

fn bounded_groove(span: &ThreadSpan, profile: ThreadProfile, shift: f64) -> Result<Body, String> {
    let groove = groove(span, profile, shift)?;
    let radius = span
        .crest_radius
        .max(span.crest_radius + span.slope * span.length)
        + 2.0 * profile.depth;
    let window = axial_tool(span, 0.0, span.length, radius, radius)?;
    boolean(groove, window, BooleanOp::Intersect)
        .map_err(at("Trim the thread to its length"))?
        .ok_or_else(|| "The thread is outside its length limits.".into())
}

pub(crate) fn sizing_tools(
    span: &ThreadSpan,
    profile: ThreadProfile,
    stock: &ThreadStock,
) -> Result<Vec<(Body, BooleanOp)>, String> {
    let wall = [-stock.offset, stock.length - stock.offset];
    // Smooth lands on either side of a taper match the crest at the adjacent end.
    let taper = [wall[0], 0.0, span.length, wall[1]];
    let stations: &[f64] = if span.slope == 0.0 { &wall } else { &taper };
    let crest_at = |z: f64| span.crest_radius + span.slope * z.clamp(0.0, span.length);
    let tolerance = (profile.pitch * 1e-4).max(1e-6);
    let mut tools = Vec::new();
    for interval in stations.windows(2) {
        let (start, end) = (interval[0], interval[1]);
        let length = end - start;
        if length <= 1e-7 {
            continue;
        }
        let stock = [stock.radius_at(start), stock.radius_at(end)];
        let crest = [crest_at(start), crest_at(end)];
        let change = [crest[0] - stock[0], crest[1] - stock[1]];
        if span.internal {
            let needs_material = change[0].min(change[1]) < -tolerance;
            if needs_material {
                let plug = axial_tool(span, start, length, stock[0], stock[1])?;
                tools.push((plug, BooleanOp::Union));
            }
            if needs_material || change[0].max(change[1]) > tolerance {
                let bore = axial_tool(span, start, length, crest[0], crest[1])?;
                tools.push((bore, BooleanOp::Subtract));
            }
        } else {
            // Resize the annulus so adding material preserves the shaft's bore.
            for (outer, inner, difference, operation) in [
                (crest, stock, change[0].max(change[1]), BooleanOp::Union),
                (stock, crest, -change[0].min(change[1]), BooleanOp::Subtract),
            ] {
                if difference <= tolerance {
                    continue;
                }
                let outer = axial_tool(span, start, length, outer[0], outer[1])?;
                let inner = axial_tool(span, start, length, inner[0], inner[1])?;
                let tool = boolean(outer, inner, BooleanOp::Subtract)
                    .map_err(at("Prepare the thread diameter"))?;
                tools.extend(tool.map(|body| (body, operation)));
            }
        }
    }
    Ok(tools)
}

pub(crate) fn check_span(span: &ThreadSpan, stock: [f64; 2]) -> Result<(), String> {
    if span.slope == 0.0 {
        if (stock[1] - stock[0]).abs() > 1e-5 {
            return Err("A parallel thread needs a cylindrical wall.".into());
        }
    } else if stock[1] != stock[0] && (stock[1] - stock[0]).signum() != span.slope.signum() {
        return Err(
            "The selected cone narrows in the wrong direction. Flip the thread start.".into(),
        );
    }
    if span.crest_radius <= 0.0 || span.crest_radius + span.slope * span.length <= 0.0 {
        return Err("The selected thread length reaches the taper's axis.".into());
    }
    Ok(())
}

fn groove(span: &ThreadSpan, profile: ThreadProfile, shift: f64) -> Result<Body, String> {
    let ThreadProfile { pitch, depth, .. } = profile;
    let lead = pitch * f64::from(profile.starts);
    let start = shift - lead;
    let turns = span.length / lead + 2.0;
    let radius = span.crest_radius + span.slope * start;
    let side = if span.internal { -1.0 } else { 1.0 };
    let root = radius - side * depth;
    let skirt = radius + side * (depth / 2.0);
    if root <= 0.0 || skirt <= 0.0 {
        return Err("The thread profile reaches the axis.".into());
    }
    let law = [(0.0, 0.0), (turns, turns * lead * span.slope)];
    sweep(
        span,
        &section(profile)?,
        [start, root],
        0.0,
        turns,
        (span.slope != 0.0).then_some(&law),
        profile,
    )
}

/// Sweeps an outline along the thread's helix. The outline's x runs along the axis and its y away
/// from the material of a groove's wall, from `origin`: a height over the start and a radius.
fn sweep(
    span: &ThreadSpan,
    outline: &[Seg2],
    [height, radius]: [f64; 2],
    angle: f64,
    turns: f64,
    law: Option<&[(f64, f64)]>,
    profile: ThreadProfile,
) -> Result<Body, String> {
    let side = if span.internal { -1.0 } else { 1.0 };
    let radial = span.radial * angle.cos() + cross(span.axis, span.radial) * angle.sin();
    let start = span.start + span.axis * height;
    let plane = Plane {
        origin: start + radial * radius,
        x: span.axis,
        y: radial * side,
    };
    let curves = outline
        .iter()
        .map(|segment| Curve::from_seg2(segment, &plane))
        .collect::<Option<Vec<_>>>()
        .ok_or("Invalid thread profile curves.")?;
    let winding = if span.left { -1.0 } else { 1.0 };
    screw_sweep_with(
        &curves,
        start.into(),
        (span.axis * winding).into(),
        profile.pitch * f64::from(profile.starts) * winding,
        turns,
        &ScrewSweepOptions {
            law,
            tolerance: (profile.pitch * 1e-4).clamp(1e-6, 1e-4),
            // Shorter faces keep tessellation from bridging adjacent turns across the shaft.
            walls: ScrewWalls::Pieces,
        },
    )
    .map_err(at("Build the thread"))
}

const fn line(ax: f64, ay: f64, bx: f64, by: f64) -> Seg2 {
    Seg2::Line {
        a: Vec2::new(ax, ay),
        b: Vec2::new(bx, by),
    }
}

/// The section of a raised thread over its wall, from its front, which faces the start.
struct Ridge {
    /// How far the foot of the ridge reaches on either side of the middle of its crest.
    foot: [f64; 2],
    /// Half of the crest up to its unrounded corners.
    crest: f64,
    /// The part of the crest that each rounded corner takes.
    setback: [f64; 2],
    slopes: [f64; 2],
}

impl Ridge {
    fn new(profile: ThreadProfile) -> Result<Self, String> {
        let ThreadProfile {
            pitch,
            depth,
            flanks,
            crest_flat,
            crest_round,
            ..
        } = profile;
        if !depth.is_finite()
            || depth <= 0.0
            || flanks.iter().any(|flank| !(0.0..75.0).contains(flank))
            || !crest_flat.is_finite()
            || crest_flat <= 0.0
            || !crest_round.is_finite()
            || crest_round < 0.0
        {
            return Err("Invalid thread profile dimensions.".into());
        }
        let slopes = flanks.map(f64::to_radians);
        let crest = crest_flat / 2.0;
        let foot = slopes.map(|slope| crest + depth * slope.tan());
        if foot[0] + foot[1] >= pitch {
            return Err("The thread ridge must fit inside one pitch.".into());
        }
        let setback = slopes.map(|slope| crest_round * ((FRAC_PI_2 - slope) / 2.0).tan());
        if setback[0] + setback[1] > crest_flat + 1e-9
            || slopes
                .iter()
                .any(|slope| crest_round * (1.0 - slope.sin()) >= depth)
        {
            return Err("Invalid rounded thread crest.".into());
        }
        Ok(Self {
            foot,
            crest,
            setback,
            slopes,
        })
    }

    /// The outline with the wall at y = 0, going on below it by `skirt`.
    fn outline(&self, depth: f64, round: f64, skirt: f64) -> Vec<Seg2> {
        let [front, back] = self.foot;
        let [front_slope, back_slope] = self.slopes;
        // Where each flank ends: at the corner of the crest, or where its rounding begins.
        let ends = [0, 1].map(|side| {
            let slope = self.slopes[side];
            (
                self.crest - self.setback[side] + round * slope.cos(),
                depth - round + round * slope.sin(),
            )
        });
        let top = [0, 1].map(|side| self.crest - self.setback[side]);
        let mut outline = vec![
            line(-front, -skirt, -front, 0.0),
            line(-front, 0.0, -ends[0].0, ends[0].1),
        ];
        if round > 0.0 {
            outline.push(Seg2::Arc {
                center: Vec2::new(-top[0], depth - round),
                radius: round,
                start: PI - front_slope,
                sweep: front_slope - FRAC_PI_2,
            });
        }
        if top[0] + top[1] > 1e-6 {
            outline.push(line(-top[0], depth, top[1], depth));
        }
        if round > 0.0 {
            outline.push(Seg2::Arc {
                center: Vec2::new(top[1], depth - round),
                radius: round,
                start: FRAC_PI_2,
                sweep: back_slope - FRAC_PI_2,
            });
        }
        outline.extend([
            line(ends[1].0, ends[1].1, back, 0.0),
            line(back, 0.0, back, -skirt),
            line(back, -skirt, -front, -skirt),
        ]);
        outline
    }
}

/// One start of a raised thread. Its ends sink into the wall, as those of a molded thread do.
fn ridge(span: &ThreadSpan, profile: ThreadProfile, start: u32) -> Result<Body, String> {
    let shape = Ridge::new(profile)?;
    let ThreadProfile {
        pitch,
        starts,
        depth,
        ..
    } = profile;
    let lead = pitch * f64::from(starts);
    let turns = (span.length - shape.foot[0] - shape.foot[1]) / lead;
    if turns < 0.1 {
        return Err("The thread is too short for its ridge. Increase the length.".into());
    }
    // The ridge reaches into the wall just enough to join it, so that it stays out of the bore
    // of a thin neck.
    let overlap = depth * 0.05;
    let side = if span.internal { -1.0 } else { 1.0 };
    let wall = span.crest_radius;
    let sunk = -(depth + 2.0 * overlap);
    if wall + side * depth <= 0.0 || wall + side * (sunk - 2.0 * overlap) <= 0.0 {
        return Err("The thread profile reaches the axis.".into());
    }
    let fade = (turns / 3.0).min(1.0 / 12.0);
    let law = [
        (0.0, side * sunk),
        (fade, 0.0),
        (turns - fade, 0.0),
        (turns, side * sunk),
    ];
    let ridge = sweep(
        span,
        &shape.outline(depth, profile.crest_round, 2.0 * overlap),
        [shape.foot[0], wall],
        TAU * f64::from(start) / f64::from(starts),
        turns,
        Some(&law),
        profile,
    )?;
    let limit = wall - side * overlap;
    let limit = axial_tool(span, -pitch, span.length + 2.0 * pitch, limit, limit)?;
    let operation = if span.internal {
        BooleanOp::Intersect
    } else {
        BooleanOp::Subtract
    };
    boolean(ridge, limit, operation)
        .map_err(at("Trim the thread to its wall"))?
        .ok_or_else(|| "The thread is outside its wall.".into())
}

/// The outline of a groove, with its root at y = 0 and the wall at y = `depth`.
fn section(profile: ThreadProfile) -> Result<Vec<Seg2>, String> {
    let ThreadProfile {
        pitch,
        depth,
        flanks,
        root_flat,
        root_round,
        crest_round,
        ..
    } = profile;
    if !pitch.is_finite()
        || pitch <= 0.0
        || !depth.is_finite()
        || depth <= 0.0
        || flanks.iter().any(|flank| !(0.0..75.0).contains(flank))
        || !root_flat.is_finite()
        || root_flat < 0.0
        || !root_round.is_finite()
        || root_round < 0.0
        || !crest_round.is_finite()
        || crest_round < 0.0
        || (root_flat == 0.0 && root_round == 0.0)
    {
        return Err("Invalid thread profile dimensions.".into());
    }
    if let Some(offset) = profile.arch_offset {
        return arch(pitch, depth, root_round, offset);
    }
    // The side of the groove toward the start is the back of the ridge before it.
    let slopes = [flanks[1], flanks[0]].map(f64::to_radians);
    let root = slopes.map(|slope| {
        if root_round > 0.0 {
            (root_round * slope.cos(), root_round * (1.0 - slope.sin()))
        } else {
            (root_flat / 2.0, 0.0)
        }
    });
    let crest = [0, 1].map(|side| {
        let slope = slopes[side];
        let height = depth - crest_round * (1.0 - slope.sin());
        let (half, start) = root[side];
        (half + (height - start) * slope.tan(), height)
    });
    if crest
        .iter()
        .zip(&root)
        .any(|(crest, root)| crest.1 <= root.1)
        || crest[0].0 + crest[1].0 >= pitch
    {
        return Err("The thread groove must fit inside one pitch.".into());
    }
    let center = [0, 1].map(|side| crest[side].0 + crest_round * slopes[side].cos());
    // Leave a gap between successive cutters at the crown to keep the sweep manifold.
    let gap = pitch * 0.006;
    let arc_end = (gap / crest_round).acos();
    let edge = if crest_round > 0.0 {
        if !arc_end.is_finite() || slopes.iter().any(|slope| arc_end <= *slope) {
            return Err("Invalid rounded thread crest.".into());
        }
        if center[0] + center[1] >= pitch * (1.0 + 2e-6) {
            return Err("The rounded thread crest overlaps the next turn.".into());
        }
        center.map(|center| {
            (
                center - gap,
                depth - crest_round + crest_round * arc_end.sin(),
            )
        })
    } else {
        crest
    };
    let mut outline = vec![line(-root[0].0, root[0].1, -crest[0].0, crest[0].1)];
    if crest_round > 0.0 {
        outline.push(Seg2::Arc {
            center: Vec2::new(-center[0], depth - crest_round),
            radius: crest_round,
            start: slopes[0],
            sweep: arc_end - slopes[0],
        });
    }
    outline.extend(mouth(edge, depth));
    if crest_round > 0.0 {
        outline.push(Seg2::Arc {
            center: Vec2::new(center[1], depth - crest_round),
            radius: crest_round,
            start: PI - arc_end,
            sweep: arc_end - slopes[1],
        });
    }
    outline.push(line(crest[1].0, crest[1].1, root[1].0, root[1].1));
    outline.push(if root_round > 0.0 {
        Seg2::Arc {
            center: Vec2::new(0.0, root_round),
            radius: root_round,
            start: -slopes[1],
            sweep: slopes[0] + slopes[1] - PI,
        }
    } else {
        line(root_flat / 2.0, 0.0, -root_flat / 2.0, 0.0)
    });
    Ok(outline)
}

/// Goes from one edge of a groove to the other through the open space over the wall.
fn mouth([left, right]: [(f64, f64); 2], depth: f64) -> [Seg2; 3] {
    let top = depth * 1.5;
    [
        line(-left.0, left.1, -left.0, top),
        line(-left.0, top, right.0, top),
        line(right.0, top, right.0, right.1),
    ]
}

/// The groove of a ball screw. The arcs are flatter than the ball, which rests on both of them.
fn arch(pitch: f64, depth: f64, radius: f64, offset: f64) -> Result<Vec<Seg2>, String> {
    if !(0.0..radius).contains(&offset) {
        return Err("Invalid thread profile dimensions.".into());
    }
    let center = (radius * radius - offset * offset).sqrt();
    if depth > center {
        return Err("The groove of a ball screw must open outward.".into());
    }
    let below = center - depth;
    let half = (radius * radius - below * below).sqrt() - offset;
    if half <= 0.0 || 2.0 * half >= pitch {
        return Err("The thread groove must fit inside one pitch.".into());
    }
    let arc = |x: f64, from: (f64, f64), to: (f64, f64)| {
        let start = (from.1 - center).atan2(from.0 - x);
        Seg2::Arc {
            center: Vec2::new(x, center),
            radius,
            start,
            sweep: (to.1 - center).atan2(to.0 - x) - start,
        }
    };
    let mut outline = vec![arc(offset, (0.0, 0.0), (-half, depth))];
    outline.extend(mouth([(half, depth); 2], depth));
    outline.push(arc(-offset, (half, depth), (0.0, 0.0)));
    Ok(outline)
}

#[cfg(test)]
mod tests {
    use super::*;
    use solidcore_ops::boolean::boolean;
    use solidcore_ops::{BooleanOp, make_cone, make_cylinder};

    fn round_stock(z: f64, radius: f64, slope: f64, length: f64) -> Body {
        if slope == 0.0 {
            make_cylinder([0.0, 0.0, z], radius, length).unwrap()
        } else {
            make_cone([0.0, 0.0, z], radius, radius + length * slope, length).unwrap()
        }
    }

    #[test]
    fn thread_groove_cuts_and_exports_round_stock() {
        crate::model::enable_kernel_fixes();
        let profile = ThreadProfile {
            pitch: 1.25,
            depth: 0.68,
            starts: 1,
            flanks: [30.0; 2],
            arch_offset: None,
            crest_flat: 0.0,
            raised: false,
            root_flat: 0.17,
            crest_diameter: 8.0,
            blank_diameter: 8.0,
            taper: 0.0,
            gauge_offset: 0.0,
            root_round: 0.0,
            crest_round: 0.0,
        };
        let length = 5.0;
        for slope in [0.0, 1.0 / 32.0] {
            for internal in [false, true] {
                let radius = if internal { 3.4 } else { 4.0 };
                let stock = if internal {
                    let outer = make_cylinder([0.0; 3], 6.0, length).unwrap();
                    let bore = round_stock(-1.0, radius - slope, slope, length + 2.0);
                    boolean(outer, bore, BooleanOp::Subtract).unwrap().unwrap()
                } else {
                    round_stock(0.0, radius, slope, length)
                };
                let span = ThreadSpan {
                    start: Vec3::new(0.0, 0.0, 0.0),
                    axis: Vec3::Z,
                    radial: Vec3::X,
                    length,
                    crest_radius: radius,
                    slope,
                    internal,
                    left: false,
                    pitch: 1.25,
                    starts: 1,
                    gauge: None,
                };
                let before = stock.volume(1e-7).unwrap();
                let tool = groove(&span, profile, 0.0).unwrap();
                let body = boolean(stock, tool, BooleanOp::Subtract)
                    .unwrap_or_else(|err| panic!("slope {slope}, internal {internal}: {err}"))
                    .unwrap();
                assert!(body.volume(1e-7).unwrap() < before);
                crate::model::mesh_body(&body).unwrap();
                let step =
                    crate::model::write_step(&[("Thread specimen", &body)], "Thread specimen")
                        .unwrap();
                assert!(step.contains("MANIFOLD_SOLID_BREP"));
            }
        }
    }

    #[test]
    fn external_thread_sizes_both_smooth_ends_without_filling_the_shaft_bore() {
        use solidcore_ops::PointClass;

        let stock = r#"[
            {"kind":"primitive","id":1,"plane":{"axis":"XY","offset":0},"point":[0,0,0],"shape":{"type":"cylinder","diameter":6,"height":7},"operation":"new"},
            {"kind":"primitive","id":2,"plane":{"axis":"XY","offset":-1},"point":[0,0,-1],"shape":{"type":"cylinder","diameter":2,"height":9},"operation":"cut","target":1}
        ]"#;
        let mut part = crate::Part::build(serde_json::from_str(stock).unwrap()).unwrap();
        let body = part.body(1).unwrap();
        let faces = body.face_keys();
        let (face, support) = faces
            .into_iter()
            .flatten()
            .find_map(|face| {
                part.thread_face(1, &face)
                    .ok()
                    .filter(|support| !support.internal)
                    .map(|support| (face, support))
            })
            .expect("the cylinder exposes its wall as a thread support");
        assert!((support.radii[0] - 3.0).abs() < 1e-8);
        let profile = ThreadProfile {
            pitch: 1.25,
            depth: 0.68,
            starts: 1,
            flanks: [30.0; 2],
            arch_offset: None,
            crest_flat: 0.0,
            raised: false,
            root_flat: 0.17,
            crest_diameter: 8.0,
            blank_diameter: 8.0,
            taper: 0.0,
            gauge_offset: 0.0,
            root_round: 0.0,
            crest_round: 0.0,
        };
        let step = ThreadStep {
            id: 3,
            target: 1,
            face,
            length: Some(2.5),
            start_edge: support.edge_keys[0].first().cloned(),
            reverse: false,
            offset: 1.0,
            modeled: false,
            left: true,
            internal: false,
            profile,
        };
        let (guides, replacement) = part.threads(std::slice::from_ref(&step)).unwrap();
        assert_eq!(replacement.len(), 1);
        let guide = guides[0].guide;
        assert_eq!(guide.length, 2.5);
        assert_eq!(guide.crest_radius, 4.0);
        assert!(guide.left);
        let smooth_wall: Vec<_> = [-0.5, 1.0, guide.length + 0.5]
            .into_iter()
            .map(|z| (guide.start + guide.axis * z + guide.radial * 3.95).into())
            .collect();
        let classes = replacement[0]
            .solid
            .body
            .classify_points(&smooth_wall)
            .unwrap();
        assert!(
            classes
                .into_iter()
                .all(|class| class.unwrap() == PointClass::Inside)
        );
        part.apply_step(crate::Step::Thread(ThreadOperation::Single(ThreadStep {
            modeled: true,
            ..step
        })))
        .unwrap();
        let solid = &part.body(1).unwrap().solid;
        let within = guide.start + guide.axis * 1.0 + guide.radial * 3.15;
        let before = guide.start - guide.axis * 0.5;
        let after = guide.start + guide.axis * (guide.length + 0.5);
        let bore = guide.start + guide.axis * 1.0;
        let classes = solid
            .body
            .classify_points(&[
                within.into(),
                (before + guide.radial * 3.95).into(),
                (after + guide.radial * 3.95).into(),
                (before + guide.radial * 4.05).into(),
                (after + guide.radial * 4.05).into(),
                bore.into(),
            ])
            .unwrap();
        assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[2].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[3].as_ref().unwrap(), &PointClass::Outside);
        assert_eq!(classes[4].as_ref().unwrap(), &PointClass::Outside);
        assert_eq!(classes[5].as_ref().unwrap(), &PointClass::Outside);
        assert!(solid.step().unwrap().contains("MANIFOLD_SOLID_BREP"));
    }

    #[test]
    fn internal_thread_sizes_both_smooth_ends_of_a_wider_bore() {
        use solidcore_ops::PointClass;

        let stock = r#"[
            {"kind":"primitive","id":1,"plane":{"axis":"XY","offset":0},"point":[0,0,0],"shape":{"type":"cylinder","diameter":12,"height":6},"operation":"new"},
            {"kind":"primitive","id":2,"plane":{"axis":"XY","offset":-1},"point":[0,0,-1],"shape":{"type":"cylinder","diameter":5,"height":8},"operation":"cut","target":1}
        ]"#;
        let part = crate::Part::build(serde_json::from_str(stock).unwrap()).unwrap();
        let face = part
            .body(1)
            .unwrap()
            .face_keys()
            .into_iter()
            .flatten()
            .find(|face| {
                part.thread_face(1, face)
                    .is_ok_and(|support| support.internal)
            })
            .expect("the bore has a cylindrical face");
        for (major, pitch, length, offset) in [(5.0, 0.8, None, 0.0), (4.0, 0.7, Some(2.8), 1.0)] {
            let depth = 5.0 * 3.0_f64.sqrt() * pitch / 16.0;
            let step = ThreadStep {
                id: 3,
                target: 1,
                face: face.clone(),
                start_edge: None,
                reverse: length.is_some(),
                offset,
                length,
                modeled: true,
                left: false,
                internal: true,
                profile: ThreadProfile {
                    pitch,
                    depth,
                    starts: 1,
                    flanks: [30.0; 2],
                    arch_offset: None,
                    crest_flat: 0.0,
                    raised: false,
                    root_flat: pitch / 8.0,
                    crest_diameter: major - 2.0 * depth,
                    blank_diameter: major - pitch,
                    taper: 0.0,
                    gauge_offset: 0.0,
                    root_round: 0.0,
                    crest_round: 0.0,
                },
            };
            let (guides, mut result) = part
                .threads(&[step])
                .unwrap_or_else(|error| panic!("M{major}: {error}"));
            let span = guides[0].guide;
            let solid = result.pop().unwrap().solid;
            assert_eq!(span.crest_radius, major / 2.0 - depth);
            if length.is_some() {
                let within = span.start + span.axis * 1.4 + span.radial * 2.2;
                let before = span.start - span.axis * 0.5;
                let after = span.start + span.axis * (span.length + 0.5);
                let rim = span.radial * span.crest_radius;
                let margin = span.radial * 0.05;
                let classes = solid
                    .body
                    .classify_points(&[
                        within.into(),
                        (before + rim + margin).into(),
                        (after + rim + margin).into(),
                        (before + rim - margin).into(),
                        (after + rim - margin).into(),
                    ])
                    .unwrap();
                assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Inside);
                assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Inside);
                assert_eq!(classes[2].as_ref().unwrap(), &PointClass::Inside);
                assert_eq!(classes[3].as_ref().unwrap(), &PointClass::Outside);
                assert_eq!(classes[4].as_ref().unwrap(), &PointClass::Outside);
            }
            assert!(!solid.mesh().unwrap().triangles.is_empty());
            assert!(solid.step().unwrap().contains("MANIFOLD_SOLID_BREP"));
        }
    }

    #[test]
    fn resizing_nearby_bores_preserves_both_threaded_openings() {
        use solidcore_ops::PointClass;

        let stock = r#"[
            {"kind":"primitive","id":1,"plane":{"axis":"XY","offset":0},"point":[0,0,0],"shape":{"type":"cylinder","diameter":30,"height":6},"operation":"new"},
            {"kind":"primitive","id":2,"plane":{"axis":"XY","offset":-1},"point":[0,0,-1],"shape":{"type":"cylinder","diameter":2,"height":8},"operation":"cut","target":1},
            {"kind":"primitive","id":3,"plane":{"axis":"XY","offset":-1},"point":[5.5,0,-1],"shape":{"type":"cylinder","diameter":8,"height":8},"operation":"cut","target":1}
        ]"#;
        let part = crate::Part::build(serde_json::from_str(stock).unwrap()).unwrap();
        let mut bores: Vec<_> = part
            .body(1)
            .unwrap()
            .face_keys()
            .into_iter()
            .flatten()
            .filter_map(|face| {
                part.thread_face(1, &face)
                    .ok()
                    .filter(|support| support.internal)
                    .map(|support| (support.radii[0], face))
            })
            .collect();
        bores.sort_by(|(a, _), (b, _)| a.total_cmp(b));
        assert_eq!(bores.len(), 2);

        let pitch = 0.8;
        let depth = 5.0 * 3.0_f64.sqrt() * pitch / 16.0;
        let steps: Vec<_> = bores
            .into_iter()
            .map(|(_, face)| ThreadStep {
                id: 4,
                target: 1,
                face,
                start_edge: None,
                reverse: false,
                offset: 1.0,
                length: Some(2.4),
                modeled: true,
                left: false,
                internal: true,
                profile: ThreadProfile {
                    pitch,
                    depth,
                    starts: 1,
                    flanks: [30.0; 2],
                    arch_offset: None,
                    crest_flat: 0.0,
                    raised: false,
                    root_flat: pitch / 8.0,
                    crest_diameter: 5.2 - 2.0 * depth,
                    blank_diameter: 4.2,
                    taper: 0.0,
                    gauge_offset: 0.0,
                    root_round: 0.0,
                    crest_round: 0.0,
                },
            })
            .collect();
        let (guides, bodies) = part.threads(&steps).unwrap();
        let span = guides[0].guide;
        let inside_z = (span.start + span.axis * 1.2).z;
        let outside_z = (span.start - span.axis * 0.5).z;
        let classes = bodies[0]
            .solid
            .body
            .classify_points(&[
                [1.9, 0.0, inside_z],
                [-1.9, 0.0, outside_z],
                [8.5, 0.0, inside_z],
                [8.5, 0.0, outside_z],
            ])
            .unwrap()
            .into_iter()
            .map(Result::unwrap)
            .collect::<Vec<_>>();
        assert_eq!(
            classes,
            [
                PointClass::Outside,
                PointClass::Outside,
                PointClass::Inside,
                PointClass::Inside,
            ]
        );
    }

    const PLAIN: ThreadProfile = ThreadProfile {
        pitch: 0.0,
        starts: 1,
        depth: 0.0,
        flanks: [15.0; 2],
        root_flat: 0.0,
        root_round: 0.0,
        arch_offset: None,
        crest_flat: 0.0,
        crest_round: 0.0,
        raised: false,
        crest_diameter: 0.0,
        blank_diameter: 0.0,
        taper: 0.0,
        gauge_offset: 0.0,
    };

    /// Threads a shaft, or a bore through a wider one, whose wall already has the diameter.
    fn threaded(profile: ThreadProfile, length: f64, internal: bool, left: bool) -> (Body, f64) {
        crate::model::enable_kernel_fixes();
        let radius = profile.crest_diameter / 2.0;
        let mut body = if internal {
            let outer = make_cylinder([0.0; 3], radius + 3.0 * profile.depth, length).unwrap();
            let bore = make_cylinder([0.0, 0.0, -1.0], radius, length + 2.0).unwrap();
            boolean(outer, bore, BooleanOp::Subtract).unwrap().unwrap()
        } else {
            make_cylinder([0.0; 3], radius, length).unwrap()
        };
        let before = body.volume(1e-7).unwrap();
        let span = ThreadSpan {
            start: Vec3::new(0.0, 0.0, 0.0),
            axis: Vec3::Z,
            radial: Vec3::X,
            length,
            crest_radius: radius,
            slope: 0.0,
            internal,
            left,
            pitch: profile.pitch,
            starts: profile.starts,
            gauge: None,
        };
        for (tool, operation) in thread_tools(&span, profile).unwrap() {
            body = boolean(body, tool, operation).unwrap().unwrap();
        }
        crate::model::mesh_body(&body).unwrap();
        let step = crate::model::write_step(&[("Thread", &body)], "Thread").unwrap();
        assert!(step.contains("MANIFOLD_SOLID_BREP"));
        let change = body.volume(1e-7).unwrap() - before;
        (body, change)
    }

    /// The lengths of material and of air that follow one another along the axis.
    fn runs(body: &Body, radius: f64, angle: f64, from: f64, to: f64) -> Vec<(bool, f64)> {
        use solidcore_ops::PointClass;

        let step = 0.02;
        let count = ((to - from) / step) as usize;
        let points: Vec<_> = (0..count)
            .map(|index| {
                let z = from + (index as f64 + 0.5) * step;
                [radius * angle.cos(), radius * angle.sin(), z]
            })
            .collect();
        let mut runs: Vec<(bool, f64)> = Vec::new();
        for class in body.classify_points(&points).unwrap() {
            let inside = class.unwrap() == PointClass::Inside;
            match runs.last_mut() {
                Some((last, length)) if *last == inside => *length += step,
                _ => runs.push((inside, step)),
            }
        }
        runs
    }

    // Tr 8x8 P2, whose ridges and grooves are both half a pitch wide at mid depth.
    fn check_lead_screw(internal: bool, left: bool) {
        let profile = ThreadProfile {
            pitch: 2.0,
            starts: 4,
            depth: 1.0,
            root_flat: 1.0 - 15.0_f64.to_radians().tan(),
            crest_diameter: if internal { 6.0 } else { 8.0 },
            ..PLAIN
        };
        let (body, change) = threaded(profile, 12.0, internal, left);
        assert!(change < 0.0);
        let first = runs(&body, 3.5, 0.0, 3.0, 9.0);
        assert!(first.len() >= 6);
        for (_, length) in &first[1..first.len() - 1] {
            assert!((length - 1.0).abs() < 0.05, "{first:?}");
        }
        // An eighth of a turn climbs half of a pitch when the lead is four of them.
        let turned = runs(&body, 3.5, PI / 4.0, 3.0, 9.0);
        assert_ne!(first[0].0, turned[0].0);
    }

    #[test]
    fn a_lead_screw_has_a_groove_for_each_start() {
        check_lead_screw(false, false);
        check_lead_screw(false, true);
    }

    #[test]
    fn a_lead_screw_nut_has_a_groove_for_each_start() {
        check_lead_screw(true, false);
        check_lead_screw(true, true);
    }

    #[test]
    fn a_ball_screw_groove_holds_its_ball_on_two_arcs() {
        // Shaft 16, lead 5, ball 3.175 on a circle of 16.75.
        let (ball, circle) = (3.175_f64, 16.75);
        let round = 0.54 * ball;
        let offset = (round - ball / 2.0) / 2.0_f64.sqrt();
        let root = (round * round - offset * offset).sqrt() - offset;
        for internal in [false, true] {
            let wall = if internal { 17.5 } else { 16.0 };
            let profile = ThreadProfile {
                pitch: 5.0,
                depth: root - 0.375,
                root_round: round,
                arch_offset: Some(offset),
                crest_diameter: wall,
                ..PLAIN
            };
            let (body, change) = threaded(profile, 20.0, internal, false);
            assert!(change < 0.0);
            let side = if internal { 1.0 } else { -1.0 };
            // The middle of a groove passes the first radius at the start of the thread.
            let at_height = |depth: f64, z: f64| [circle / 2.0 + side * depth, 0.0, z];
            let contact = ball / 2.0 / 2.0_f64.sqrt();
            let classes: Vec<_> = body
                .classify_points(&[
                    at_height(root - 0.01, 10.0),
                    at_height(root + 0.01, 10.0),
                    at_height(contact - 0.01, 10.0 + contact - 0.01),
                    at_height(contact + 0.01, 10.0 + contact + 0.01),
                    at_height(contact + 0.01, 10.0 - contact - 0.01),
                ])
                .unwrap()
                .into_iter()
                .map(|class| class.unwrap() == solidcore_ops::PointClass::Inside)
                .collect();
            assert_eq!(classes, [false, true, false, true, true], "{internal}");
        }
    }

    #[test]
    fn a_buttress_thread_turns_its_steep_side_away_from_the_start() {
        // S 20x4.
        let pitch = 4.0;
        for internal in [false, true] {
            let depth = pitch * if internal { 0.75 } else { 0.86777 };
            let profile = ThreadProfile {
                pitch,
                depth,
                flanks: [30.0, 3.0],
                root_flat: if internal { 0.26384 * pitch } else { 0.0 },
                root_round: if internal { 0.0 } else { 0.12427 * pitch },
                crest_diameter: if internal { 14.0 } else { 20.0 },
                ..PLAIN
            };
            let (body, change) = threaded(profile, 16.0, internal, false);
            assert!(change < 0.0);
            // Of the space between two ridges, the side toward the start is the steep one.
            let radii = if internal { [14.4, 19.6] } else { [19.6, 14.4] };
            let edges = radii.map(|diameter| {
                let runs = runs(&body, diameter / 2.0, 0.0, 6.5, 12.0);
                assert!(runs[0].0 && !runs[1].0, "{runs:?}");
                [runs[0].1, runs[0].1 + runs[1].1]
            });
            let steep = edges[1][0] - edges[0][0];
            let shallow = edges[0][1] - edges[1][1];
            assert!((steep - 2.6 * 3.0_f64.to_radians().tan()).abs() < 0.03);
            assert!((shallow - 2.6 * 30.0_f64.to_radians().tan()).abs() < 0.03);
        }
    }

    /// Threads a wall with a raised ridge and checks how much it adds, and where.
    fn check_ridge(profile: ThreadProfile, length: f64, internal: bool, left: bool) {
        let context = format!("{profile:?} {internal}");
        let (body, change) = threaded(profile, length, internal, left);
        let ridge = Ridge::new(profile).unwrap();
        let foot = ridge.foot[0] + ridge.foot[1];
        let lead = profile.pitch * f64::from(profile.starts);
        let turns = (length - foot) / lead * f64::from(profile.starts);
        // Between a ridge with sharp ends that is a sixth of a turn shorter, and a full one.
        let side = if internal { -1.0 } else { 1.0 };
        let around = PI * (profile.crest_diameter + side * profile.depth);
        let section = (foot + profile.crest_flat) / 2.0 * profile.depth;
        let most = section * around * turns;
        assert!(
            change < most * 1.02 && change > most * 0.6,
            "{change} {most} {context}"
        );
        // Nothing of the ridge comes out on the other side of a thin wall.
        let beyond = profile.crest_diameter / 2.0 - side * profile.depth * 0.2;
        let points: Vec<_> = (0..240)
            .map(|step| {
                let angle = f64::from(step) * TAU / 24.0;
                let z = 0.1 + (length - 0.2) * f64::from(step) / 239.0;
                [beyond * angle.cos(), beyond * angle.sin(), z]
            })
            .collect();
        for class in body.classify_points(&points).unwrap() {
            assert_eq!(
                class.unwrap(),
                solidcore_ops::PointClass::Inside,
                "{context}"
            );
        }
        let crest = profile.crest_diameter / 2.0 + side * (profile.depth - 0.02);
        let seen = runs(&body, crest, PI, 0.0, length);
        assert!(seen.iter().any(|(inside, _)| *inside), "{seen:?} {context}");
    }

    const PCO_1881: ThreadProfile = ThreadProfile {
        pitch: 2.7,
        depth: 1.6,
        flanks: [20.0, 10.0],
        crest_flat: 0.8,
        crest_round: 0.4,
        crest_diameter: 24.2,
        raised: true,
        ..PLAIN
    };

    const SPI_28: ThreadProfile = ThreadProfile {
        pitch: 25.4 / 6.0,
        depth: 1.195,
        flanks: [30.0; 2],
        crest_flat: 1.01,
        crest_diameter: 24.99,
        raised: true,
        ..PLAIN
    };

    /// The neck of a GL 45 bottle, whose sides meet in the rounding of the crest, or its cap.
    fn gl_45(flank: f64, wall: f64) -> ThreadProfile {
        ThreadProfile {
            pitch: 4.0,
            depth: 1.35,
            flanks: [flank; 2],
            crest_flat: 2.0 * 0.99 * ((90.0 - flank) / 2.0).to_radians().tan(),
            crest_round: 0.99,
            crest_diameter: wall,
            raised: true,
            ..PLAIN
        }
    }

    #[test]
    fn a_pet_bottle_neck_and_cap_get_a_ridge() {
        check_ridge(PCO_1881, 7.0, false, false);
        let cap = ThreadProfile {
            crest_diameter: 27.66,
            depth: 1.08,
            crest_flat: 1.08,
            ..PCO_1881
        };
        check_ridge(cap, 7.0, true, false);
    }

    #[test]
    fn a_plastic_jar_neck_and_cap_get_a_ridge() {
        check_ridge(SPI_28, 6.6, false, true);
        let cap = ThreadProfile {
            crest_diameter: 27.38,
            ..SPI_28
        };
        check_ridge(cap, 9.0, true, false);
    }

    #[test]
    fn a_glass_bottle_neck_and_cap_get_a_round_ridge() {
        check_ridge(gl_45(30.0, 42.3), 9.0, false, false);
        check_ridge(gl_45(15.0, 45.15), 9.0, true, false);
    }

    #[test]
    fn a_raised_thread_can_have_several_starts() {
        let profile = ThreadProfile {
            starts: 3,
            ..SPI_28
        };
        check_ridge(profile, 9.0, false, false);
    }

    #[test]
    fn profiles_that_do_not_fit_are_refused() {
        let ridge = ThreadProfile {
            pitch: 4.0,
            depth: 1.0,
            crest_flat: 1.0,
            raised: true,
            ..PLAIN
        };
        assert!(Ridge::new(ridge).is_ok());
        for wrong in [
            ThreadProfile {
                crest_flat: 3.6,
                ..ridge
            },
            ThreadProfile {
                crest_round: 0.9,
                ..ridge
            },
            ThreadProfile {
                flanks: [30.0, f64::NAN],
                ..ridge
            },
        ] {
            assert!(Ridge::new(wrong).is_err());
        }
        let ball = ThreadProfile {
            pitch: 5.0,
            depth: 1.2,
            root_round: 1.7,
            arch_offset: Some(0.09),
            ..PLAIN
        };
        assert!(section(ball).is_ok());
        assert!(section(ThreadProfile { depth: 1.8, ..ball }).is_err());
        assert!(section(ThreadProfile { pitch: 3.0, ..ball }).is_err());
    }
}
