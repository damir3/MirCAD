use serde::{Deserialize, Serialize};
use solidcore_ops::boolean::boolean;
use solidcore_ops::sweep::{Curve, ScrewSweepOptions, ScrewWalls, screw_sweep_with};
use solidcore_ops::{Body, BooleanOp, Order, make_cone, make_cylinder};
use solidcore_record::brep::{Brep, Curve as EdgeCurve, Loop, Surface};
use solidcore_record::{Plane, Seg2, Vec2, Vec3};

use crate::model::at;
use crate::timeline::{BodyId, EdgeKey, FaceKey, cross, dot, unit};

pub(crate) const MISSING_THREAD_REFERENCE: &str =
    "The thread face or starting rim is missing or ambiguous. Select it again.";

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadProfile {
    pub pitch: f64,
    pub depth: f64,
    pub angle: f64,
    pub root_flat: f64,
    #[serde(default)]
    pub root_round: f64,
    #[serde(default)]
    pub crest_round: f64,
    pub crest_diameter: f64,
    pub blank_diameter: f64,
    pub taper: f64,
    pub gauge_offset: f64,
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
            crest_diameter,
            blank_diameter,
            taper,
            gauge_offset,
            ..
        } = step.profile;
        if !pitch.is_finite()
            || pitch <= 0.0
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
        section(step.profile)?;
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

pub(crate) fn bounded_groove(span: &ThreadSpan, profile: ThreadProfile) -> Result<Body, String> {
    let groove = groove(span, profile)?;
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

pub(crate) fn groove(span: &ThreadSpan, profile: ThreadProfile) -> Result<Body, String> {
    let ThreadProfile { pitch, depth, .. } = profile;
    let start = span.start - span.axis * pitch;
    let turns = span.length / pitch + 2.0;
    let radius = span.crest_radius - span.slope * pitch;
    let side = if span.internal { -1.0 } else { 1.0 };
    let root = radius - side * depth;
    let skirt = radius + side * (depth / 2.0);
    if root <= 0.0 || skirt <= 0.0 {
        return Err("The thread profile reaches the axis.".into());
    }
    let plane = Plane {
        origin: start + span.radial * root,
        x: span.axis,
        y: span.radial * side,
    };
    let curves = section(profile)?
        .iter()
        .map(|segment| Curve::from_seg2(segment, &plane))
        .collect::<Option<Vec<_>>>()
        .ok_or("Invalid thread profile curves.")?;
    let winding = if span.left { -1.0 } else { 1.0 };
    let radial_law = [(0.0, 0.0), (turns, turns * pitch * span.slope)];
    screw_sweep_with(
        &curves,
        start.into(),
        (span.axis * winding).into(),
        pitch * winding,
        turns,
        &ScrewSweepOptions {
            law: (span.slope != 0.0).then_some(&radial_law),
            tolerance: (pitch * 1e-4).clamp(1e-6, 1e-4),
            // Shorter faces keep tessellation from bridging adjacent turns across the shaft.
            walls: ScrewWalls::Pieces,
        },
    )
    .map_err(at("Build the thread groove"))
}

fn section(profile: ThreadProfile) -> Result<Vec<Seg2>, String> {
    use std::f64::consts::PI;
    let ThreadProfile {
        pitch,
        depth,
        angle,
        root_flat,
        root_round,
        crest_round,
        ..
    } = profile;
    if !pitch.is_finite()
        || pitch <= 0.0
        || !depth.is_finite()
        || depth <= 0.0
        || !angle.is_finite()
        || !(0.0..90.0).contains(&angle)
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
    let beta = angle.to_radians() / 2.0;
    let root_height = root_round * (1.0 - beta.sin());
    let root_half = if root_round > 0.0 {
        root_round * beta.cos()
    } else {
        root_flat / 2.0
    };
    let crest_height = depth - crest_round * (1.0 - beta.sin());
    let crest_half = root_half + (crest_height - root_height) * beta.tan();
    if crest_height <= root_height || crest_half >= pitch / 2.0 {
        return Err("The thread groove must fit inside one pitch.".into());
    }
    let line = |ax, ay, bx, by| Seg2::Line {
        a: Vec2::new(ax, ay),
        b: Vec2::new(bx, by),
    };
    let mut outline = vec![line(-root_half, root_height, -crest_half, crest_height)];
    let (edge_half, edge_height) = if crest_round > 0.0 {
        // Leave a gap between successive cutters at the crown to keep the sweep manifold.
        let gap = pitch * 0.006;
        let arc_end = (gap / crest_round).acos();
        if !arc_end.is_finite() || arc_end <= beta {
            return Err("Invalid rounded thread crest.".into());
        }
        let center = crest_half + crest_round * beta.cos();
        if center >= pitch / 2.0 + pitch * 1e-6 {
            return Err("The rounded thread crest overlaps the next turn.".into());
        }
        outline.push(Seg2::Arc {
            center: Vec2::new(-center, depth - crest_round),
            radius: crest_round,
            start: beta,
            sweep: arc_end - beta,
        });
        (
            center - gap,
            depth - crest_round + crest_round * arc_end.sin(),
        )
    } else {
        (crest_half, crest_height)
    };
    outline.extend([
        line(-edge_half, edge_height, -edge_half, depth * 1.5),
        line(-edge_half, depth * 1.5, edge_half, depth * 1.5),
        line(edge_half, depth * 1.5, edge_half, edge_height),
    ]);
    if crest_round > 0.0 {
        let arc_end = (pitch * 0.006 / crest_round).acos();
        outline.push(Seg2::Arc {
            center: Vec2::new(crest_half + crest_round * beta.cos(), depth - crest_round),
            radius: crest_round,
            start: PI - arc_end,
            sweep: arc_end - beta,
        });
    }
    outline.push(line(crest_half, crest_height, root_half, root_height));
    outline.push(if root_round > 0.0 {
        Seg2::Arc {
            center: Vec2::new(0.0, root_round),
            radius: root_round,
            start: -beta,
            sweep: 2.0 * beta - PI,
        }
    } else {
        line(root_half, 0.0, -root_half, 0.0)
    });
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
            angle: 60.0,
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
                    gauge: None,
                };
                let before = stock.volume(1e-7).unwrap();
                let tool = groove(&span, profile).unwrap();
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
            angle: 60.0,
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
                    angle: 60.0,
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
                    angle: 60.0,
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
}
