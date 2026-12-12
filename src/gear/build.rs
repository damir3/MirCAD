//! Gear solids: spur, helical, herringbone and internal gears and racks, swept from exact
//! transverse tooth outlines.
//!
//! A gear is built about the origin with its axis along +z and its face from z = 0 to
//! z = `width`; tooth 0 (for an internal gear, tooth space 0; for a rack, tooth 0 at x = 0)
//! is centred on +x turned by `phase`. A helical gear's z = 0 section is that outline, and
//! each section above it turns about the axis (a rack's slides along x) at the rate its
//! helix sets.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use solidcore_ops::boolean::boolean;
use solidcore_ops::sweep::controlled::{
    ControlledSweep, Orientation, Piece, RailFit, sweep_controlled,
};
use solidcore_ops::sweep::{Curve, DraftCorner, extrude};
use solidcore_ops::{Body, BooleanOp, make_cylinder};
use solidcore_record::{Plane, Seg2, Vec2};

use super::bspline::{BSpline2, fit_cubic};
use super::involute::{ToothForm, inv, tooth_profile};

/// What kind of toothed part to build.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum GearKind {
    /// External spur gear with an optional centre bore.
    Spur { bore: f64 },
    /// Ring with teeth on its inside, `rim` its outside diameter.
    Internal { rim: f64 },
    /// Straight rack of `form.teeth` teeth along x, `base` its height below the tooth roots.
    Rack { base: f64 },
}

/// A gear to build.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GearSpec {
    pub kind: GearKind,
    pub form: ToothForm,
    /// Face width along +z, mm.
    pub width: f64,
    /// Rotation of the teeth about the axis, radians; a rack shifts along x instead (see
    /// [`rack_outline`]).
    pub phase: f64,
    /// Helix angle of the teeth at the pitch circle, radians: positive for a right hand, 0 for
    /// straight teeth. `form` is the transverse form ([`ToothForm::transverse`]).
    pub helix: f64,
    /// Whether the helix turns back at mid-face (a double helical gear); external gears only.
    pub herringbone: bool,
}

impl GearSpec {
    /// How far the teeth turn about the axis per mm of face width, radians (0 for a rack).
    pub fn twist_rate(&self) -> f64 {
        match self.kind {
            GearKind::Rack { .. } => 0.0,
            _ => 2.0 * self.helix.tan() / (self.form.module * f64::from(self.form.teeth)),
        }
    }
}

/// The largest helix angle, radians (45 degrees).
pub const MAX_HELIX: f64 = std::f64::consts::FRAC_PI_4;

/// Flank splines follow the exact curves to within this fraction of the module.
const FIT: f64 = 1e-4;
const MAX_SPANS: usize = 32;

/// The gear's solid.
pub fn build(spec: &GearSpec) -> Result<Body, String> {
    let m = spec.form.module;
    if !spec.width.is_finite() || spec.width <= 0.0 {
        return Err("The face width must be positive.".into());
    }
    if !spec.helix.is_finite() || spec.helix.abs() > MAX_HELIX + 1e-12 {
        return Err("The helix angle must be between -45 and 45 degrees.".into());
    }
    let straight = spec.helix.abs() < 1e-12;
    if spec.herringbone && (straight || !matches!(spec.kind, GearKind::Spur { .. })) {
        return Err("Only an external helical gear can be double helical.".into());
    }
    let rate = spec.twist_rate();
    let solid = |curves: &[Curve]| -> Result<Body, String> {
        if !spec.herringbone {
            return prism(curves, spec.width, rate * spec.width);
        }
        // Two helical halves, the upper one turning back from where the lower one ends.
        let half = spec.width / 2.0;
        let lower = prism(curves, half, rate * half)?;
        let upper = prism(curves, half, -rate * half)?;
        let upper = placed(upper, rate * half, [0.0, 0.0, half])?;
        boolean(lower, upper, BooleanOp::Union)
            .map_err(|error| format!("Join gear halves: {error}"))?
            .ok_or_else(|| "The gear halves do not join.".to_string())
    };
    let cut = |body: Body, tool: Body| -> Result<Body, String> {
        boolean(body, tool, BooleanOp::Subtract)
            .map_err(|error| format!("Cut gear: {error}"))?
            .ok_or_else(|| "The gear has no material left.".to_string())
    };
    // Tools pass the faces they cut by this much, so no faces coincide.
    let over = 0.5 * m;
    match spec.kind {
        GearKind::Spur { bore } => {
            let body = solid(&spur_outline(&spec.form, spec.phase)?)?;
            if !bore.is_finite() || bore < 0.0 {
                return Err("The bore diameter must be nonnegative.".into());
            }
            if bore == 0.0 {
                return Ok(body);
            }
            let root = spec.form.circles().root;
            if bore / 2.0 > root - m {
                return Err(
                    "The bore must leave at least one module of material under the teeth.".into(),
                );
            }
            let hole = make_cylinder([0.0, 0.0, -over], bore / 2.0, spec.width + 2.0 * over)
                .map_err(|error| format!("Bore: {error}"))?;
            cut(body, hole)
        }
        GearKind::Internal { rim } => {
            let (curves, root) = internal_outline(&spec.form, spec.phase)?;
            if !rim.is_finite() || rim / 2.0 < root + m {
                return Err(
                    "The rim must leave at least one module of material outside the teeth.".into(),
                );
            }
            let ring = make_cylinder([0.0; 3], rim / 2.0, spec.width)
                .map_err(|error| format!("Rim: {error}"))?;
            // The cutter runs past both faces, turning at the gear's rate all the way.
            let length = spec.width + 2.0 * over;
            let teeth = prism(&curves, length, rate * length)?;
            let teeth = placed(teeth, -rate * over, [0.0, 0.0, -over])?;
            cut(ring, teeth)
        }
        GearKind::Rack { base } => {
            let curves = rack_outline(&spec.form, base, spec.phase)?;
            if straight {
                return solid(&curves);
            }
            // The teeth of a right-hand rack lean to -x as they rise (seen from the teeth,
            // to the right), so that they mesh with a left-hand pinion.
            let slope = -spec.helix.tan();
            let length = spec.width.hypot(spec.width * slope);
            let direction = [slope * spec.width / length, 0.0, spec.width / length];
            extrude(
                &curves,
                direction,
                length,
                0.0,
                DraftCorner::Curvature,
                true,
            )
            .map_err(|error| format!("Extrude rack: {error}"))
        }
    }
}

/// `curves` (in the z = 0 plane) swept `length` up +z while turning `twist` radians about the
/// z axis.
fn prism(curves: &[Curve], length: f64, twist: f64) -> Result<Body, String> {
    if twist.abs() < 1e-12 {
        return extrude(
            curves,
            [0.0, 0.0, 1.0],
            length,
            0.0,
            DraftCorner::Curvature,
            true,
        )
        .map_err(|error| format!("Extrude gear: {error}"));
    }
    let laws = ControlledSweep {
        orientation: Orientation::Parallel,
        twist,
        end_scale: 1.0,
        rails: Vec::new(),
        rail_fit: RailFit::Scale,
    };
    let path = [Piece::Line {
        a: [0.0; 3],
        b: [0.0, 0.0, length],
    }];
    sweep_controlled(curves, [0.0, 0.0, 1.0], &path, &laws)
        .map(|(body, _)| body)
        .map_err(|error| format!("Sweep helical teeth: {error}"))
}

/// `body` turned `angle` radians about the z axis, then moved by `by`.
fn placed(body: Body, angle: f64, by: [f64; 3]) -> Result<Body, String> {
    let (s, c) = angle.sin_cos();
    body.transform(&[
        [c, s, 0.0, 0.0],
        [-s, c, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [by[0], by[1], by[2], 1.0],
    ])
    .map_err(|error| format!("Place gear: {error}"))?;
    Ok(body)
}

fn moved(body: Body, by: [f64; 3]) -> Result<Body, String> {
    body.transform(&[
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [by[0], by[1], by[2], 1.0],
    ])
    .map_err(|error| format!("Place gear: {error}"))?;
    Ok(body)
}

fn rotate(p: [f64; 2], angle: f64) -> [f64; 2] {
    let (s, c) = angle.sin_cos();
    [p[0] * c - p[1] * s, p[0] * s + p[1] * c]
}

/// `spline` mapped point by point into the z = 0 plane, reversed if asked.
fn nurbs(spline: &BSpline2, map: impl Fn([f64; 2]) -> [f64; 2], reversed: bool) -> Curve {
    let mut points = spline
        .points
        .iter()
        .map(|p| {
            let q = map(*p);
            [q[0], q[1], 0.0, 1.0]
        })
        .collect::<Vec<_>>();
    let mut knots = spline.knots.clone();
    if reversed {
        points.reverse();
        knots = knots.iter().rev().map(|k| 1.0 - k).collect();
    }
    Curve::Nurbs {
        degree: spline.degree,
        points,
        knots,
    }
}

/// Counter-clockwise arc about the origin.
fn arc(radius: f64, start: f64, end: f64) -> Curve {
    Curve::Arc {
        center: [0.0; 3],
        axis: [0.0, 0.0, 1.0],
        reference: [1.0, 0.0, 0.0],
        radius,
        start,
        end,
    }
}

fn line(a: [f64; 2], b: [f64; 2]) -> Curve {
    Curve::Line {
        start: [a[0], a[1], 0.0],
        end: [b[0], b[1], 0.0],
    }
}

fn fit(samples: &[[f64; 2]], module: f64) -> Result<BSpline2, String> {
    fit_cubic(samples, FIT * module, MAX_SPANS)
}

/// The closed outline of an external gear, counter-clockwise.
pub fn spur_outline(form: &ToothForm, phase: f64) -> Result<Vec<Curve>, String> {
    let profile = tooth_profile(form)?;
    let fillet = fit(&profile.fillet, form.module)?;
    let involute = fit(&profile.involute, form.module)?;
    let z = form.teeth;
    let step = TAU / f64::from(z);
    let (tip, root) = (profile.circles.tip, profile.circles.root);
    let mut curves = Vec::with_capacity(z as usize * 6);
    for i in 0..z {
        let a = phase + step * f64::from(i);
        let lower = |p: [f64; 2]| rotate(p, a);
        let upper = |p: [f64; 2]| rotate([p[0], -p[1]], a);
        curves.push(nurbs(&fillet, lower, false));
        curves.push(nurbs(&involute, lower, false));
        curves.push(arc(
            tip,
            a - profile.tip_half_angle,
            a + profile.tip_half_angle,
        ));
        curves.push(nurbs(&involute, upper, true));
        curves.push(nurbs(&fillet, upper, true));
        if profile.root_half_angle > 1e-12 {
            let space = a + step / 2.0;
            curves.push(arc(
                root,
                space - profile.root_half_angle,
                space + profile.root_half_angle,
            ));
        }
    }
    Ok(curves)
}

/// Tip and root radii of an internal gear (ISO 21771 with the shift `x` signed so that a
/// positive shift thickens the teeth and moves the profile toward the axis).
pub fn internal_radii(form: &ToothForm) -> (f64, f64) {
    let m = form.module;
    let r = m * f64::from(form.teeth) / 2.0;
    (
        r - m * (form.addendum + form.shift),
        r + m * (form.addendum + form.clearance - form.shift),
    )
}

/// The closed outline of an internal gear's tooth spaces, counter-clockwise, and its root
/// radius. Each space is bounded by the involutes of its two teeth, the root circle and the
/// tooth tips; below the base circle the flanks run radially.
pub fn internal_outline(form: &ToothForm, phase: f64) -> Result<(Vec<Curve>, f64), String> {
    let m = form.module;
    if form.teeth < 8 {
        return Err("An internal gear needs at least 8 teeth.".into());
    }
    let (tip, root) = internal_radii(form);
    let r = m * f64::from(form.teeth) / 2.0;
    let base = r * form.pressure_angle.cos();
    let space = PI * m - form.pitch_thickness();
    let half = |radius: f64| {
        let alpha = (base / radius).min(1.0).acos();
        space / (2.0 * r) + inv(form.pressure_angle) - inv(alpha)
    };
    if tip <= 0.0 {
        return Err("The tooth tips reach the gear axis.".into());
    }
    if half(root) <= 0.0 {
        return Err("The tooth spaces close before the root: reduce the shift or addendum.".into());
    }
    let step = TAU / f64::from(form.teeth);
    let low = tip.max(base);
    if step - 2.0 * half(low) <= 0.0 {
        return Err("The internal teeth are pointed: increase the profile shift.".into());
    }
    let roll = |radius: f64| ((radius / base).powi(2) - 1.0).max(0.0).sqrt();
    let (t0, t1) = (roll(low), roll(root));
    let samples = (0..241)
        .map(|k| {
            let t = t0 + (t1 - t0) * f64::from(k) / 240.0;
            let radius = base * (1.0 + t * t).sqrt();
            let angle = -half(radius);
            [radius * angle.cos(), radius * angle.sin()]
        })
        .collect::<Vec<_>>();
    let fillet = root_fillet(&samples, root, form.root_radius * m);
    let samples = match &fillet {
        Some(f) => {
            let mut kept: Vec<[f64; 2]> = samples
                .iter()
                .copied()
                .take_while(|p| p[0].hypot(p[1]) < f.flank[0].hypot(f.flank[1]) - 1e-9 * m)
                .collect();
            kept.push(f.flank);
            kept
        }
        None => samples,
    };
    let flank = fit(&samples, m)?;
    // Where the root arc starts: at the fillet's foot, or at the flank's end.
    let root_half = fillet.as_ref().map_or(half(root), |f| -f.foot);
    let radial = tip < base - 1e-9;
    let mut curves = Vec::new();
    for i in 0..form.teeth {
        let a = phase + step * f64::from(i);
        let lower = |p: [f64; 2]| rotate(p, a);
        let upper = |p: [f64; 2]| rotate([p[0], -p[1]], a);
        let foot = [tip * half(low).cos(), -tip * half(low).sin()];
        let knee = samples[0];
        if radial {
            curves.push(line(lower(foot), lower(knee)));
        }
        curves.push(nurbs(&flank, lower, false));
        if let Some(f) = &fillet {
            curves.push(round(lower(f.center), f.radius, f.start + a, f.end + a));
        }
        curves.push(arc(root, a - root_half, a + root_half));
        if let Some(f) = &fillet {
            curves.push(round(upper(f.center), f.radius, a - f.end, a - f.start));
        }
        curves.push(nurbs(&flank, upper, true));
        if radial {
            curves.push(line(upper(knee), upper(foot)));
        }
        curves.push(arc(tip, a + half(low), a + step - half(low)));
    }
    Ok((curves, root))
}

/// A root fillet of an internal gear's tooth space: a circle tangent to the lower flank and,
/// from inside, to the root circle.
struct SpaceFillet {
    center: [f64; 2],
    radius: f64,
    /// Where it leaves the flank.
    flank: [f64; 2],
    /// Polar angle of where it meets the root circle (negative, on the lower flank's side).
    foot: f64,
    /// Its arc's start and end angles about `center`, counter-clockwise.
    start: f64,
    end: f64,
}

/// The closest point to `c` of the polyline `points`, and its index of the segment it lies on.
fn closest_on(points: &[[f64; 2]], c: [f64; 2]) -> ([f64; 2], usize) {
    let mut best = (f64::INFINITY, points[0], 0);
    for (i, w) in points.windows(2).enumerate() {
        let d = [w[1][0] - w[0][0], w[1][1] - w[0][1]];
        let len = d[0] * d[0] + d[1] * d[1];
        let t = if len > 0.0 {
            (((c[0] - w[0][0]) * d[0] + (c[1] - w[0][1]) * d[1]) / len).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let p = [w[0][0] + d[0] * t, w[0][1] + d[1] * t];
        let dist = (p[0] - c[0]).hypot(p[1] - c[1]);
        if dist < best.0 {
            best = (dist, p, i);
        }
    }
    (best.1, best.2)
}

/// The fillet of `radius` between the lower flank (`flank`, from its inner end out to the
/// root circle, at negative angles) and the root circle, or none where the space is too
/// narrow for it.
fn root_fillet(flank: &[[f64; 2]], root: f64, radius: f64) -> Option<SpaceFillet> {
    if radius.is_nan() || radius <= 0.0 {
        return None;
    }
    let rc = root - radius;
    let center = |phi: f64| [rc * phi.cos(), rc * phi.sin()];
    let gap = |phi: f64| {
        let c = center(phi);
        let (p, _) = closest_on(flank, c);
        (p[0] - c[0]).hypot(p[1] - c[1]) - radius
    };
    // The flank's angle where it crosses the centre circle; the centre lies between it and 0.
    let crossing = flank.windows(2).find(|w| w[1][0].hypot(w[1][1]) >= rc)?;
    let (mut lo, mut hi) = (crossing[1][1].atan2(crossing[1][0]), 0.0);
    if gap(hi) < 0.0 {
        return None;
    }
    for _ in 0..80 {
        let mid = (lo + hi) / 2.0;
        if gap(mid) < 0.0 {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let c = center(hi);
    let (p, segment) = closest_on(flank, c);
    if segment == 0 || segment + 2 >= flank.len() {
        return None;
    }
    let foot = hi;
    let start = (p[1] - c[1]).atan2(p[0] - c[0]);
    let mut end = foot;
    while end <= start {
        end += TAU;
    }
    Some(SpaceFillet {
        center: c,
        radius,
        flank: p,
        foot,
        start,
        end,
    })
}

/// Counter-clockwise arc of `radius` about `center` in the z = 0 plane.
fn round(center: [f64; 2], radius: f64, start: f64, end: f64) -> Curve {
    Curve::Arc {
        center: [center[0], center[1], 0.0],
        axis: [0.0, 0.0, 1.0],
        reference: [1.0, 0.0, 0.0],
        radius,
        start,
        end,
    }
}

/// The closed outline of a rack, counter-clockwise: `form.teeth` teeth of the basic rack along
/// x centred on the origin, the datum line on y = 0, `base` of material below the roots. A
/// nonzero `phase` shifts the teeth by `phase` radians of a gear with the same module and
/// tooth count, `phase * m * z / 2` along x.
pub fn rack_outline(form: &ToothForm, base: f64, phase: f64) -> Result<Vec<Curve>, String> {
    let m = form.module;
    let alpha = form.pressure_angle;
    let n = form.teeth;
    if n == 0 {
        return Err("A rack needs at least one tooth.".into());
    }
    if !base.is_finite() || base <= 0.0 {
        return Err("The rack base height must be positive.".into());
    }
    let pitch = PI * m;
    let thickness = pitch / 2.0 - form.backlash;
    let tip_y = form.addendum * m;
    let root_y = -(form.addendum + form.clearance) * m;
    let rho = form.root_radius * m;
    let tip_half = thickness / 2.0 - tip_y * alpha.tan();
    if thickness <= 0.0 || tip_half <= 0.0 {
        return Err("The rack teeth are pointed: reduce the addendum or backlash.".into());
    }
    let center_y = root_y + rho;
    let center_x = thickness / 2.0 - center_y * alpha.tan() + rho / alpha.cos();
    if center_x > pitch / 2.0 + 1e-12 {
        return Err("The root fillet radius is too large for the rack.".into());
    }
    let contact = [center_x - rho * alpha.cos(), center_y - rho * alpha.sin()];
    let shift = phase * m * f64::from(n) / 2.0 - pitch * f64::from(n - 1) / 2.0;
    let seg = |a: [f64; 2], b: [f64; 2]| Seg2::Line {
        a: Vec2::new(a[0], a[1]),
        b: Vec2::new(b[0], b[1]),
    };
    let round = |c: [f64; 2], start: f64, sweep: f64| Seg2::Arc {
        center: Vec2::new(c[0], c[1]),
        radius: rho,
        start,
        sweep,
    };
    let mut segs = Vec::new();
    let push_line = |segs: &mut Vec<Seg2>, a: [f64; 2], b: [f64; 2]| {
        if (a[0] - b[0]).hypot(a[1] - b[1]) > 1e-9 {
            segs.push(seg(a, b));
        }
    };
    let left_end = shift - pitch / 2.0;
    let right_end = shift + pitch * f64::from(n - 1) + pitch / 2.0;
    let bottom = root_y - base;
    // Along the top from left to right (clockwise), reversed below.
    for i in 0..n {
        let x = shift + pitch * f64::from(i);
        push_line(&mut segs, [x - pitch / 2.0, root_y], [x - center_x, root_y]);
        if rho > 0.0 {
            segs.push(round([x - center_x, center_y], 1.5 * PI, FRAC_PI_2 - alpha));
        }
        push_line(
            &mut segs,
            [x - contact[0], contact[1]],
            [x - tip_half, tip_y],
        );
        push_line(&mut segs, [x - tip_half, tip_y], [x + tip_half, tip_y]);
        push_line(
            &mut segs,
            [x + tip_half, tip_y],
            [x + contact[0], contact[1]],
        );
        if rho > 0.0 {
            segs.push(round(
                [x + center_x, center_y],
                PI + alpha,
                FRAC_PI_2 - alpha,
            ));
        }
        push_line(&mut segs, [x + center_x, root_y], [x + pitch / 2.0, root_y]);
    }
    push_line(&mut segs, [right_end, root_y], [right_end, bottom]);
    push_line(&mut segs, [right_end, bottom], [left_end, bottom]);
    push_line(&mut segs, [left_end, bottom], [left_end, root_y]);
    let reversed = segs.into_iter().rev().map(|s| match s {
        Seg2::Line { a, b } => Seg2::Line { a: b, b: a },
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => Seg2::Arc {
            center,
            radius,
            start: start + sweep,
            sweep: -sweep,
        },
        other => other,
    });
    reversed
        .map(|s| Curve::from_seg2(&s, &Plane::XY))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| "Invalid rack outline.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gear::involute::{external_mesh, internal_mesh};
    use solidcore_ops::PointClass;

    fn area_of(form: &ToothForm) -> f64 {
        // Shoelace area of the sampled outline of one tooth pitch, times the tooth count.
        let p = tooth_profile(form).unwrap();
        let mut pts = p.fillet.clone();
        pts.extend(p.involute.iter().skip(1));
        let mut upper = pts.iter().rev().map(|q| [q[0], -q[1]]).collect::<Vec<_>>();
        pts.append(&mut upper);
        // Closed through the origin, the fan's shoelace sum is twice the tooth's sector area.
        let z = f64::from(form.teeth);
        let mut area = 0.0;
        for w in pts.windows(2) {
            area += w[0][0] * w[1][1] - w[1][0] * w[0][1];
        }
        // The samples cut the tip arc as a chord: add its segment.
        let psi = p.tip_half_angle;
        area += p.circles.tip.powi(2) * (2.0 * psi - (2.0 * psi).sin());
        // Root lands: a sector of the root circle per tooth.
        let root_sector = p.circles.root.powi(2) * p.root_half_angle;
        area / 2.0 * z + root_sector * z
    }

    #[test]
    fn spur_gear_has_the_outline_volume_and_teeth_where_expected() {
        crate::model::enable_kernel_fixes();
        let form = ToothForm::standard(2.0, 18);
        let width = 6.0;
        let body = build(&GearSpec {
            kind: GearKind::Spur { bore: 0.0 },
            form,
            width,
            phase: 0.0,
            helix: 0.0,
            herringbone: false,
        })
        .unwrap();
        let volume = body.volume(1e-7).unwrap();
        let expected = area_of(&form) * width;
        assert!(
            (volume - expected).abs() < 2e-3 * expected,
            "{volume} vs {expected}"
        );
        let c = form.circles();
        let mid = (c.tip + c.root) / 2.0;
        let space = PI / 18.0;
        let points = [
            [mid, 0.0, width / 2.0],
            [mid * space.cos(), mid * space.sin(), width / 2.0],
        ];
        let classes = body.classify_points(&points).unwrap();
        assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Outside);
        crate::model::mesh_body(&body).unwrap();
        let step = crate::model::write_step(&[("Gear", &body)], "Gear").unwrap();
        assert!(step.contains("MANIFOLD_SOLID_BREP"));
    }

    #[test]
    fn spur_gear_with_bore_and_phase() {
        crate::model::enable_kernel_fixes();
        let form = ToothForm::standard(1.0, 24);
        let solid = build(&GearSpec {
            kind: GearKind::Spur { bore: 0.0 },
            form,
            width: 4.0,
            phase: 0.1,
            helix: 0.0,
            herringbone: false,
        })
        .unwrap();
        let bored = build(&GearSpec {
            kind: GearKind::Spur { bore: 5.0 },
            form,
            width: 4.0,
            phase: 0.1,
            helix: 0.0,
            herringbone: false,
        })
        .unwrap();
        let hole = PI * 2.5 * 2.5 * 4.0;
        let (a, b) = (solid.volume(1e-7).unwrap(), bored.volume(1e-7).unwrap());
        assert!((a - b - hole).abs() < 1e-3 * hole, "{a} - {b} != {hole}");
        let r = (form.circles().tip + form.circles().root) / 2.0;
        let classes = bored
            .classify_points(&[[r * 0.1f64.cos(), r * 0.1f64.sin(), 2.0], [0.0, 0.0, 2.0]])
            .unwrap();
        assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Outside);
        assert!(
            build(&GearSpec {
                kind: GearKind::Spur { bore: 20.0 },
                form,
                width: 4.0,
                phase: 0.0,
                helix: 0.0,
                herringbone: false,
            })
            .is_err()
        );
    }

    #[test]
    fn meshing_spur_gears_do_not_overlap() {
        crate::model::enable_kernel_fixes();
        let mut a = ToothForm::standard(1.0, 12);
        let mut b = ToothForm::standard(1.0, 30);
        a.shift = 0.3;
        a.backlash = 0.1;
        b.backlash = 0.1;
        let mesh = external_mesh(&a, &b).unwrap();
        for k in 0..3 {
            let turn = f64::from(k) * TAU / 12.0 / 3.0;
            let pinion = build(&GearSpec {
                kind: GearKind::Spur { bore: 0.0 },
                form: a,
                width: 3.0,
                phase: turn,
                helix: 0.0,
                herringbone: false,
            })
            .unwrap();
            // The wheel turns the other way by the gear ratio, with a space facing the pinion.
            let wheel_phase = PI + PI / 30.0 - turn * 12.0 / 30.0;
            let wheel = build(&GearSpec {
                kind: GearKind::Spur { bore: 0.0 },
                form: b,
                width: 3.0,
                phase: wheel_phase,
                helix: 0.0,
                herringbone: false,
            })
            .unwrap();
            let wheel = moved(wheel, [mesh.center_distance, 0.0, 0.0]).unwrap();
            let overlap = boolean(pinion, wheel, BooleanOp::Intersect).unwrap();
            let volume = overlap.map_or(0.0, |body| body.volume(1e-6).unwrap_or(0.0));
            assert!(volume < 1e-6, "step {k}: overlap {volume}");
        }
    }

    #[test]
    fn internal_root_fillet_touches_flank_and_root() {
        let (_, root) = internal_radii(&ToothForm::standard(2.0, 40));
        let (curves, _) = internal_outline(&ToothForm::standard(2.0, 40), 0.0).unwrap();
        // Per space: flank, fillet, root arc, fillet, flank, tip arc.
        assert_eq!(curves.len(), 40 * 6);
        let Curve::Arc {
            center,
            radius,
            start,
            end,
            ..
        } = curves[1]
        else {
            panic!("no fillet after the flank");
        };
        assert!((radius - 0.76).abs() < 1e-12);
        assert!((center[0].hypot(center[1]) - (root - radius)).abs() < 1e-9);
        assert!(end > start && end - start < PI);
        // It ends where the root arc begins.
        let Curve::Arc {
            start: root_start, ..
        } = curves[2]
        else {
            panic!("no root arc");
        };
        assert!((end - root_start).abs() < 1e-9);
        let narrow = ToothForm {
            root_radius: 5.0,
            ..ToothForm::standard(2.0, 40)
        };
        let (curves, _) = internal_outline(&narrow, 0.0).unwrap();
        assert_eq!(
            curves.len(),
            40 * 4,
            "a fillet too big for the space is left out"
        );
    }

    #[test]
    fn internal_gear_ring() {
        crate::model::enable_kernel_fixes();
        let form = ToothForm::standard(1.0, 40);
        let body = build(&GearSpec {
            kind: GearKind::Internal { rim: 50.0 },
            form,
            width: 5.0,
            phase: 0.0,
            helix: 0.0,
            herringbone: false,
        })
        .unwrap();
        let (tip, root) = internal_radii(&form);
        let mid = (tip + root) / 2.0;
        let step = TAU / 40.0;
        let classes = body
            .classify_points(&[
                [mid, 0.0, 2.5],
                [mid * (step / 2.0).cos(), mid * (step / 2.0).sin(), 2.5],
                [0.0, 0.0, 2.5],
                [24.0, 0.0, 2.5],
            ])
            .unwrap();
        // Space 0 sits on +x; a tooth sits half a pitch away.
        assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Outside);
        assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[2].as_ref().unwrap(), &PointClass::Outside);
        assert_eq!(classes[3].as_ref().unwrap(), &PointClass::Inside);
        // The space's corners at the root are rounded: just inside the sharp corner is material.
        let r = root - 0.05;
        let base = form.circles().base;
        let flank = (PI - form.pitch_thickness()) / (2.0 * 20.0) + inv(form.pressure_angle)
            - inv((base / r).acos());
        let corner = -flank + 0.03 / r;
        let filleted = body
            .classify_points(&[[r * corner.cos(), r * corner.sin(), 2.5]])
            .unwrap();
        assert_eq!(filleted[0].as_ref().unwrap(), &PointClass::Inside);
        let annulus = |inner: f64| PI * (25.0f64.powi(2) - inner * inner) * 5.0;
        let volume = body.volume(1e-7).unwrap();
        assert!(volume > annulus(root) && volume < annulus(tip), "{volume}");
        assert!(
            build(&GearSpec {
                kind: GearKind::Internal { rim: 42.0 },
                form,
                width: 5.0,
                phase: 0.0,
                helix: 0.0,
                herringbone: false,
            })
            .is_err()
        );
    }

    #[test]
    fn pinion_turns_inside_an_internal_gear() {
        crate::model::enable_kernel_fixes();
        let mut pinion = ToothForm::standard(1.0, 14);
        pinion.shift = 0.3;
        pinion.backlash = 0.1;
        let mut ring = ToothForm::standard(1.0, 40);
        ring.backlash = 0.1;
        let mesh = internal_mesh(&pinion, &ring).unwrap();
        assert!(mesh.center_distance < 13.0);
        let outer = build(&GearSpec {
            kind: GearKind::Internal { rim: 50.0 },
            form: ring,
            width: 3.0,
            phase: 0.0,
            helix: 0.0,
            herringbone: false,
        })
        .unwrap();
        // The pinion's outline, sampled, turned through one tooth: a tooth faces ring space 0.
        let profile = tooth_profile(&pinion).unwrap();
        let mut half = profile.fillet.clone();
        half.extend(profile.involute.iter().skip(1));
        for k in 0..8 {
            let turn = f64::from(k) * TAU / 14.0 / 8.0;
            let ring_turn = turn * 14.0 / 40.0;
            let points = (0..14)
                .flat_map(|i| {
                    let a = turn + TAU * f64::from(i) / 14.0;
                    half.iter()
                        .flat_map(move |p| [rotate(*p, a), rotate([p[0], -p[1]], a)])
                })
                .step_by(7)
                .map(|p| {
                    // Turn the pinion frame back by the ring's rotation so the ring stays put.
                    let q = rotate([p[0] + mesh.center_distance, p[1]], -ring_turn);
                    [q[0], q[1], 1.5]
                })
                .collect::<Vec<_>>();
            let classes = outer.classify_points(&points).unwrap();
            let inside = classes
                .iter()
                .filter(|c| c.as_ref().unwrap() == &PointClass::Inside)
                .count();
            assert_eq!(
                inside, 0,
                "step {k}: {inside} pinion points inside the ring"
            );
        }
    }

    #[test]
    fn rack_has_its_teeth_on_the_datum() {
        crate::model::enable_kernel_fixes();
        let form = ToothForm::standard(2.0, 5);
        let body = build(&GearSpec {
            kind: GearKind::Rack { base: 4.0 },
            form,
            width: 3.0,
            phase: 0.0,
            helix: 0.0,
            herringbone: false,
        })
        .unwrap();
        // Middle tooth at x = 0; datum line at y = 0 is half tooth, half space.
        let pitch = PI * 2.0;
        let classes = body
            .classify_points(&[[0.0, 0.0, 1.5], [pitch / 2.0, 0.0, 1.5], [0.0, -4.0, 1.5]])
            .unwrap();
        assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Inside);
        assert_eq!(classes[1].as_ref().unwrap(), &PointClass::Outside);
        assert_eq!(classes[2].as_ref().unwrap(), &PointClass::Inside);
        // Half of the tooth zone is material at the datum line.
        let volume = body.volume(1e-7).unwrap();
        let length = pitch * 5.0;
        let solid_part = length * 4.0 * 3.0;
        assert!(volume > solid_part && volume < length * (4.0 + 2.25 * 2.0 + 2.0) * 3.0);
    }

    #[test]
    fn gear_primitive_builds_in_a_part() {
        let steps = r#"[
            {"kind":"primitive","id":1,"plane":{"axis":"XY","offset":0},"point":[0,0,0],
             "shape":{"type":"gear","gearType":"spur","module":1.5,"teeth":20,"pressureAngle":20,
                      "shift":0,"addendum":1,"clearance":0.3,"rootRadius":0.38,"backlash":0.15,
                      "width":8,"bore":6,"phase":0},"operation":"new"},
            {"kind":"primitive","id":2,"plane":{"axis":"XY","offset":0},"point":[40,0,0],
             "shape":{"type":"gear","gearType":"internal","module":1,"teeth":36,"pressureAngle":20,
                      "shift":0,"addendum":1,"clearance":0.3,"rootRadius":0.38,"backlash":0.15,
                      "width":5,"rim":46},"operation":"new"},
            {"kind":"primitive","id":3,"plane":{"axis":"XZ","offset":0},"point":[0,0,30],
             "shape":{"type":"gear","gearType":"rack","module":1,"teeth":10,"pressureAngle":20,
                      "shift":0,"addendum":1,"clearance":0.3,"rootRadius":0.38,"backlash":0.15,
                      "width":5,"base":3},"operation":"new"}
        ]"#;
        let part = crate::Part::build(serde_json::from_str(steps).unwrap()).unwrap();
        for id in [1, 2, 3] {
            assert!(part.body(id).is_ok(), "gear body {id}");
        }
    }

    fn helical(
        kind: GearKind,
        form: ToothForm,
        width: f64,
        helix: f64,
        herringbone: bool,
    ) -> GearSpec {
        GearSpec {
            kind,
            form: form.transverse(helix.abs()),
            width,
            phase: 0.0,
            helix,
            herringbone,
        }
    }

    #[test]
    fn right_hand_teeth_turn_counterclockwise_as_they_rise() {
        crate::model::enable_kernel_fixes();
        let normal = ToothForm::standard(2.0, 18);
        // Wide enough that the teeth turn half a pitch across the face.
        let probe = helical(GearKind::Spur { bore: 0.0 }, normal, 1.0, 0.4, false);
        let half_pitch = PI / 18.0;
        let width = half_pitch / probe.twist_rate();
        for hand in [1.0, -1.0] {
            let spec = helical(
                GearKind::Spur { bore: 0.0 },
                normal,
                width,
                0.4 * hand,
                false,
            );
            let body = build(&spec).unwrap();
            let c = spec.form.circles();
            let r = (c.tip + c.root) / 2.0;
            let at = |a: f64, z: f64| [r * a.cos(), r * a.sin(), z];
            let top = width - 0.01;
            let classes = body
                .classify_points(&[
                    at(0.0, 0.01),
                    at(hand * half_pitch, top),
                    at(0.0, top),
                    at(hand * half_pitch / 2.0, width / 2.0),
                ])
                .unwrap();
            let classes: Vec<_> = classes.into_iter().map(Result::unwrap).collect();
            assert_eq!(
                classes,
                [
                    PointClass::Inside,
                    PointClass::Inside,
                    PointClass::Outside,
                    PointClass::Inside
                ],
                "hand {hand}"
            );
            // Sections are the transverse outline, turned: the volume is the flat one's.
            let flat = build(&GearSpec { helix: 0.0, ..spec }).unwrap();
            let (v, f) = (body.volume(1e-6).unwrap(), flat.volume(1e-6).unwrap());
            assert!((v - f).abs() < 1e-3 * f, "{v} vs {f}");
        }
    }

    #[test]
    fn herringbone_turns_back_at_mid_face() {
        crate::model::enable_kernel_fixes();
        let normal = ToothForm::standard(1.0, 20);
        // Wide enough that the teeth turn half a pitch up to mid-face and back.
        let probe = helical(GearKind::Spur { bore: 4.0 }, normal, 1.0, 0.5, true);
        let turn = PI / 20.0;
        let width = 2.0 * turn / probe.twist_rate();
        let spec = GearSpec { width, ..probe };
        let body = build(&spec).unwrap();
        let c = spec.form.circles();
        let r = (c.tip + c.root) / 2.0;
        let mid = width / 2.0;
        let at = |a: f64, z: f64| [r * a.cos(), r * a.sin(), z];
        let classes: Vec<_> = body
            .classify_points(&[
                at(0.0, 0.01),
                at(turn, mid),
                at(0.0, width - 0.01),
                at(0.0, mid),
            ])
            .unwrap()
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(classes[..3], [PointClass::Inside; 3]);
        assert_eq!(classes[3], PointClass::Outside);
        crate::model::mesh_body(&body).unwrap();
        let plain = build(&GearSpec {
            helix: 0.0,
            herringbone: false,
            ..spec
        })
        .unwrap();
        let (v, f) = (body.volume(1e-6).unwrap(), plain.volume(1e-6).unwrap());
        assert!((v - f).abs() < 1e-3 * f, "{v} vs {f}");
        assert!(
            build(&helical(
                GearKind::Rack { base: 2.0 },
                normal,
                5.0,
                0.3,
                true
            ))
            .is_err()
        );
        assert!(
            build(&helical(
                GearKind::Spur { bore: 0.0 },
                normal,
                5.0,
                0.0,
                true
            ))
            .is_err()
        );
        assert!(
            build(&helical(
                GearKind::Spur { bore: 0.0 },
                normal,
                5.0,
                0.9,
                false
            ))
            .is_err()
        );
    }

    #[test]
    fn helical_internal_gear_and_rack() {
        crate::model::enable_kernel_fixes();
        let ring = helical(
            GearKind::Internal { rim: 56.0 },
            ToothForm::standard(1.0, 40),
            6.0,
            0.35,
            false,
        );
        let body = build(&ring).unwrap();
        let flat = build(&GearSpec { helix: 0.0, ..ring }).unwrap();
        let (v, f) = (body.volume(1e-6).unwrap(), flat.volume(1e-6).unwrap());
        assert!((v - f).abs() < 1e-3 * f, "{v} vs {f}");
        // Tooth space 0 is on +x at the bottom face and turned at the top.
        let (tip, root) = internal_radii(&ring.form);
        let r = (tip + root) / 2.0;
        let turn = ring.twist_rate() * 6.0;
        let classes: Vec<_> = body
            .classify_points(&[[r, 0.0, 0.01], [r * turn.cos(), r * turn.sin(), 5.99]])
            .unwrap()
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(classes, [PointClass::Outside; 2]);

        let rack = helical(
            GearKind::Rack { base: 3.0 },
            ToothForm::standard(1.0, 7),
            6.0,
            0.35,
            false,
        );
        let body = build(&rack).unwrap();
        let flat = build(&GearSpec { helix: 0.0, ..rack }).unwrap();
        let (v, f) = (body.volume(1e-6).unwrap(), flat.volume(1e-6).unwrap());
        assert!((v - f).abs() < 1e-6 * f, "{v} vs {f}");
        // A right-hand rack's middle tooth leans to -x as it rises.
        let lean = -0.35f64.tan() * 6.0;
        let classes: Vec<_> = body
            .classify_points(&[[0.0, 0.5, 0.01], [lean, 0.5, 5.99], [0.0, 0.5, 5.99]])
            .unwrap()
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            classes,
            [PointClass::Inside, PointClass::Inside, PointClass::Outside]
        );
    }

    fn gear_json(id: u32, extra: &str) -> String {
        format!(
            r#"{{"kind":"primitive","id":{id},"plane":{{"axis":"XY","offset":0}},"point":[0,0,0],
              "shape":{{"type":"gear","module":1,"pressureAngle":20,"shift":0,"addendum":1,
                        "clearance":0.25,"rootRadius":0.38,"backlash":0.1,{extra}}},
              "operation":"new"}}"#
        )
    }

    #[test]
    fn helical_gears_mesh_through_the_part() {
        crate::model::enable_kernel_fixes();
        // A right-hand pinion on a raised plane, a wheel meshing with it at 30 degrees, and a
        // ring and a rack meshing with the pinion.
        let steps =
            format!(
            "[{},{},{},{}]",
            gear_json(1, r#""gearType":"helical","teeth":13,"helix":20,"width":4,"phase":7"#)
                .replace(r#""point":[0,0,0]"#, r#""point":[0,0,4]"#),
            gear_json(
                2,
                r#""gearType":"helical","teeth":19,"width":4,"module":9,"helix":5,"hand":"right",
                   "mate":{"gear":1,"position":30}"#
            )
            .replace(r#""module":1,"#, ""),
            gear_json(
                3,
                r#""gearType":"internal","teeth":31,"width":4,"rim":40,
                   "mate":{"gear":1,"position":200}"#
            ),
            gear_json(
                4,
                r#""gearType":"rack","teeth":5,"width":4,"base":3,"mate":{"gear":1,"position":-90}"#
            ),
        );
        let part = crate::Part::build(serde_json::from_str(&steps).unwrap()).unwrap();
        let pinion = part.gears[&1];
        let wheel = part.gears[&2];
        // The mate takes the pinion's module and the opposite hand, whatever it was given.
        assert_eq!(wheel.module, 1.0);
        assert!((wheel.spec.helix + 20f64.to_radians()).abs() < 1e-12);
        assert!((part.gears[&3].spec.helix - 20f64.to_radians()).abs() < 1e-12);
        let a = crate::gear::involute::external_mesh(&pinion.spec.form, &wheel.spec.form)
            .unwrap()
            .center_distance;
        let o = wheel.frame.origin - pinion.frame.origin;
        assert!((o.x - a * 30f64.to_radians().cos()).abs() < 1e-9);
        assert!((o.y - a * 30f64.to_radians().sin()).abs() < 1e-9);
        assert!(o.z.abs() < 1e-12 && (pinion.frame.origin.z - 4.0).abs() < 1e-12);
        // No gear cuts into the pinion anywhere across the face.
        let body = |id| part.body(id).unwrap().solid.body.copy().unwrap();
        for id in [2, 3, 4] {
            let overlap = boolean(body(1), body(id), BooleanOp::Intersect)
                .unwrap_or_else(|error| panic!("intersect gear {id}: {error}"));
            let volume = overlap.map_or(0.0, |b| b.volume(1e-6).unwrap_or(0.0));
            assert!(volume < 1e-4, "gear {id} overlaps the pinion by {volume}");
        }
        // A missing or later partner is refused.
        let steps = format!(
            "[{}]",
            gear_json(
                5,
                r#""gearType":"spur","teeth":20,"width":3,"mate":{"gear":9}"#
            )
        );
        assert!(crate::Part::build(serde_json::from_str(&steps).unwrap()).is_err());
    }
}
