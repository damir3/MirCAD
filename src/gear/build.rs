//! Gear solids: spur and internal gears and racks, extruded from exact tooth outlines.
//!
//! A gear is built about the origin with its axis along +z and its face from z = 0 to
//! z = `width`; tooth 0 (for an internal gear, tooth space 0; for a rack, tooth 0 at x = 0)
//! is centred on +x turned by `phase`.

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use solidcore_ops::boolean::boolean;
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
}

/// Flank splines follow the exact curves to within this fraction of the module.
const FIT: f64 = 1e-4;
const MAX_SPANS: usize = 32;

/// The gear's solid.
pub fn build(spec: &GearSpec) -> Result<Body, String> {
    let m = spec.form.module;
    if !spec.width.is_finite() || spec.width <= 0.0 {
        return Err("The face width must be positive.".into());
    }
    let up = [0.0, 0.0, 1.0];
    let solid = |curves: &[Curve]| {
        extrude(curves, up, spec.width, 0.0, DraftCorner::Curvature, true)
            .map_err(|error| format!("Extrude gear: {error}"))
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
            let teeth = extrude(
                &curves,
                up,
                spec.width + 2.0 * over,
                0.0,
                DraftCorner::Curvature,
                true,
            )
            .map_err(|error| format!("Extrude gear: {error}"))?;
            let teeth = moved(teeth, [0.0, 0.0, -over])?;
            cut(ring, teeth)
        }
        GearKind::Rack { base } => solid(&rack_outline(&spec.form, base, spec.phase)?),
    }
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
    let flank = fit(&samples, m)?;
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
        curves.push(arc(root, a - half(root), a + half(root)));
        curves.push(nurbs(&flank, upper, true));
        if radial {
            curves.push(line(upper(knee), upper(foot)));
        }
        curves.push(arc(tip, a + half(low), a + step - half(low)));
    }
    Ok((curves, root))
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
        })
        .unwrap();
        let bored = build(&GearSpec {
            kind: GearKind::Spur { bore: 5.0 },
            form,
            width: 4.0,
            phase: 0.1,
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
                phase: 0.0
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
            })
            .unwrap();
            // The wheel turns the other way by the gear ratio, with a space facing the pinion.
            let wheel_phase = PI + PI / 30.0 - turn * 12.0 / 30.0;
            let wheel = build(&GearSpec {
                kind: GearKind::Spur { bore: 0.0 },
                form: b,
                width: 3.0,
                phase: wheel_phase,
            })
            .unwrap();
            let wheel = moved(wheel, [mesh.center_distance, 0.0, 0.0]).unwrap();
            let overlap = boolean(pinion, wheel, BooleanOp::Intersect).unwrap();
            let volume = overlap.map_or(0.0, |body| body.volume(1e-6).unwrap_or(0.0));
            assert!(volume < 1e-6, "step {k}: overlap {volume}");
        }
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
        let annulus = |inner: f64| PI * (25.0f64.powi(2) - inner * inner) * 5.0;
        let volume = body.volume(1e-7).unwrap();
        assert!(volume > annulus(root) && volume < annulus(tip), "{volume}");
        assert!(
            build(&GearSpec {
                kind: GearKind::Internal { rim: 42.0 },
                form,
                width: 5.0,
                phase: 0.0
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
}
