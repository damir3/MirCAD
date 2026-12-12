//! Involute tooth geometry for spur and helical gears, independent of the modeling kernel.
//!
//! A gear is described by the basic rack that generates it (ISO 53): module `m`, pressure
//! angle, addendum `ha*`, clearance `c*` and tip radius `rho_f*`, all relative to `m`. The
//! profile shift `x` moves the rack away from the gear centre, and the backlash `j` thins
//! every tooth along the pitch circle.
//!
//! Angles are radians. A profile lies in the transverse plane with the gear centre at the
//! origin and tooth 0 centred on the +x axis.

use std::f64::consts::PI;

/// The involute function `tan a - a`.
pub fn inv(angle: f64) -> f64 {
    angle.tan() - angle
}

/// The pressure angle in `[0, pi/2)` whose involute function is `value` (`value >= 0`).
pub fn inv_inverse(value: f64) -> f64 {
    if value <= 0.0 {
        return 0.0;
    }
    // inv(a) ~ a^3 / 3 for small a, and Newton converges from above for this convex function.
    let mut angle = (3.0 * value).cbrt().min(1.4);
    for _ in 0..64 {
        let slope = angle.tan().powi(2);
        let step = (inv(angle) - value) / slope;
        angle -= step;
        if step.abs() <= 1e-15 * angle.max(1.0) {
            break;
        }
    }
    angle
}

/// The tooth form of one gear: its basic rack, tooth count, profile shift and backlash.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ToothForm {
    /// Transverse module, mm.
    pub module: f64,
    /// Number of teeth.
    pub teeth: u32,
    /// Transverse pressure angle, radians.
    pub pressure_angle: f64,
    /// Profile shift coefficient `x`.
    pub shift: f64,
    /// Addendum coefficient `ha*`.
    pub addendum: f64,
    /// Bottom clearance coefficient `c*`.
    pub clearance: f64,
    /// Root fillet coefficient `rho_f*`: the tip radius of the basic rack, relative to `m`.
    pub root_radius: f64,
    /// Circular backlash taken from each tooth along the pitch circle, mm.
    pub backlash: f64,
    /// Tredgold's equivalent tooth count on a bevel gear's back cone, which stands in for
    /// `teeth` in the tooth's shape; `None` for a cylindrical gear.
    pub virtual_teeth: Option<f64>,
}

impl ToothForm {
    /// ISO 53 profile A: 20 degrees, `ha* = 1`, `c* = 0.25`, `rho_f* = 0.38`, no shift or
    /// backlash.
    pub fn standard(module: f64, teeth: u32) -> Self {
        ToothForm {
            module,
            teeth,
            pressure_angle: 20f64.to_radians(),
            shift: 0.0,
            addendum: 1.0,
            clearance: 0.25,
            root_radius: 0.38,
            backlash: 0.0,
            virtual_teeth: None,
        }
    }

    /// The tooth count the tooth's shape follows: [`ToothForm::virtual_teeth`] if set.
    pub fn z(&self) -> f64 {
        self.virtual_teeth.unwrap_or(f64::from(self.teeth))
    }

    /// The transverse form of a helical gear whose normal form is `self`, its teeth at
    /// `helix` radians to the axis: transverse module and pressure angle, with the shift,
    /// heights, root fillet radius and backlash kept the same in mm.
    pub fn transverse(&self, helix: f64) -> Self {
        let c = helix.cos();
        let (module, pressure_angle) = helical_transverse(self.module, self.pressure_angle, helix);
        ToothForm {
            module,
            teeth: self.teeth,
            pressure_angle,
            shift: self.shift * c,
            addendum: self.addendum * c,
            clearance: self.clearance * c,
            root_radius: self.root_radius * c,
            backlash: self.backlash / c,
            virtual_teeth: self.virtual_teeth,
        }
    }

    /// Pitch, base, tip and root radii.
    pub fn circles(&self) -> Circles {
        let m = self.module;
        let pitch = m * self.z() / 2.0;
        Circles {
            pitch,
            base: pitch * self.pressure_angle.cos(),
            tip: pitch + m * (self.addendum + self.shift),
            root: pitch - m * (self.addendum + self.clearance - self.shift),
        }
    }

    /// Tooth thickness along the pitch circle, mm.
    pub fn pitch_thickness(&self) -> f64 {
        self.module * (PI / 2.0 + 2.0 * self.shift * self.pressure_angle.tan()) - self.backlash
    }

    /// Half the angle a tooth spans at radius `r` (`r` at or above the base circle).
    pub fn half_angle(&self, r: f64) -> f64 {
        let circles = self.circles();
        let alpha_r = (circles.base / r).min(1.0).acos();
        self.pitch_thickness() / (2.0 * circles.pitch) + inv(self.pressure_angle) - inv(alpha_r)
    }

    /// Depth of the straight rack flank below the rack's datum line, relative to `m`: below it
    /// the rack tip is rounded.
    fn rack_flank_depth(&self) -> f64 {
        self.addendum + self.clearance - self.root_radius * (1.0 - self.pressure_angle.sin())
    }

    /// Whether the generating rack cuts into the involute near the base circle.
    pub fn undercut(&self) -> bool {
        let r = self.circles().pitch;
        let depth = (self.rack_flank_depth() - self.shift) * self.module;
        depth > r * self.pressure_angle.sin().powi(2) + 1e-12
    }

    /// The smallest profile shift that avoids undercut.
    pub fn min_shift(&self) -> f64 {
        self.rack_flank_depth() - self.z() * self.pressure_angle.sin().powi(2) / 2.0
    }
}

/// The characteristic radii of a gear, mm.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Circles {
    pub pitch: f64,
    pub base: f64,
    pub tip: f64,
    pub root: f64,
}

/// The fewest teeth an unshifted gear has without undercut, by the classic rack formula
/// `2 (ha* - x) / sin^2 alpha`.
pub fn min_teeth(addendum: f64, shift: f64, pressure_angle: f64) -> f64 {
    2.0 * (addendum - shift) / pressure_angle.sin().powi(2)
}

/// One tooth of an external gear, as point samples of its lower flank (the flank at
/// negative angles). The upper flank is its mirror image in the x axis.
#[derive(Clone, Debug, PartialEq)]
pub struct ToothProfile {
    pub circles: Circles,
    /// Half the angle of the tip land, centred on the tooth.
    pub tip_half_angle: f64,
    /// Half the angle of the root land, centred on each tooth space.
    pub root_half_angle: f64,
    /// The root fillet (a trochoid offset), from the root circle up to `junction`.
    pub fillet: Vec<[f64; 2]>,
    /// The involute, from `junction` up to the tip circle.
    pub involute: Vec<[f64; 2]>,
    /// Radius where the fillet meets the involute.
    pub junction: f64,
    /// Whether the root fillet cuts into the involute.
    pub undercut: bool,
}

/// Samples per fillet or involute: dense enough to fit splines to and to check them against.
const SAMPLES: usize = 241;

/// The profile of one tooth of an external gear generated by its basic rack.
pub fn tooth_profile(form: &ToothForm) -> Result<ToothProfile, String> {
    check(form)?;
    let m = form.module;
    let alpha = form.pressure_angle;
    let circles = form.circles();
    let r = circles.pitch;
    let z = form.z();

    // The rack in the frame of a tooth space centred on +x: `v` runs outward from the pitch
    // circle, `u` along the pitch line. The rack tooth fills the space, its datum line sits
    // `x m` outside the pitch circle and its flank is `u = width / 2 + v tan(alpha)`.
    let width = PI * m - form.pitch_thickness();
    let rho = form.root_radius * m;
    let v_center = form.shift * m - (form.addendum + form.clearance) * m + rho;
    let u_center = width / 2.0 + v_center * alpha.tan() - rho / alpha.cos();
    if u_center < -1e-12 * m {
        return Err("The root fillet radius is too large for the tooth space.".into());
    }
    let u_center = u_center.max(0.0);

    // As the gear turns by `phi` the rack moves `r phi` along the pitch line. The fillet point
    // is where the rack's tip circle touches the gear: its normal passes through the pitch
    // point.
    let fillet_at = |phi: f64| -> [f64; 2] {
        let center = [r + v_center, u_center + r * phi];
        let d = [-v_center, -center[1]];
        let len = d[0].hypot(d[1]);
        let p = if len > 0.0 {
            [center[0] - rho * d[0] / len, center[1] - rho * d[1] / len]
        } else {
            [center[0] - rho, center[1]]
        };
        // Into the gear's frame, then from the space at angle 0 to the space below tooth 0.
        rotate(p, -phi - PI / z)
    };
    let phi_root = -u_center / r;
    let phi_flank = (-v_center / alpha.tan() - u_center) / r;

    let undercut = form.undercut();
    let lower = |p: [f64; 2]| -> f64 { p[1].atan2(p[0]) };
    // Positive where the fillet reaches further into the tooth than the involute, which runs
    // on radially below the base circle: near the undercut limit the crossing lies there.
    let gap = |phi: f64| -> Option<f64> {
        let p = fillet_at(phi);
        let radius = p[0].hypot(p[1]);
        Some(lower(p) + form.half_angle(radius.max(circles.base)))
    };
    let mut phi_end = phi_flank;
    if undercut {
        // The fillet trochoid crosses the involute: the profile switches at the crossing
        // farthest from the root.
        let steps = 400;
        let at = |k: usize| phi_root + (phi_flank - phi_root) * k as f64 / steps as f64;
        let mut crossing = None;
        for k in (0..steps).rev() {
            if let (Some(a), Some(b)) = (gap(at(k)), gap(at(k + 1)))
                && (a > 0.0) != (b > 0.0)
            {
                crossing = Some((at(k), at(k + 1), a > 0.0));
                break;
            }
        }
        if let Some((mut lo, mut hi, lo_positive)) = crossing {
            for _ in 0..80 {
                let mid = (lo + hi) / 2.0;
                if (gap(mid).unwrap_or(1.0) > 0.0) == lo_positive {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            phi_end = (lo + hi) / 2.0;
        }
    }

    let mut fillet = (0..SAMPLES)
        .map(|k| fillet_at(phi_root + (phi_end - phi_root) * k as f64 / (SAMPLES - 1) as f64))
        .collect::<Vec<_>>();
    let junction_point = *fillet.last().unwrap();
    let end = junction_point[0].hypot(junction_point[1]);
    if end < circles.base - 1e-9 * m {
        // The fillet meets the flank below the base circle: rise along it to the involute.
        let angle = -form.half_angle(circles.base);
        fillet.push([circles.base * angle.cos(), circles.base * angle.sin()]);
    }
    let junction = junction_point[0].hypot(junction_point[1]).max(circles.base);
    if junction >= circles.tip {
        return Err("The root fillet reaches the tip: the teeth have no involute flank.".into());
    }

    // Involute samples, uniform in roll angle `t` where `r = r_b sqrt(1 + t^2)`.
    let roll = |radius: f64| ((radius / circles.base).powi(2) - 1.0).max(0.0).sqrt();
    let (t0, t1) = (roll(junction), roll(circles.tip));
    let involute = (0..SAMPLES)
        .map(|k| {
            let t = t0 + (t1 - t0) * k as f64 / (SAMPLES - 1) as f64;
            let radius = circles.base * (1.0 + t * t).sqrt();
            let angle = -form.half_angle(radius);
            [radius * angle.cos(), radius * angle.sin()]
        })
        .collect();

    Ok(ToothProfile {
        circles,
        tip_half_angle: form.half_angle(circles.tip),
        root_half_angle: u_center / r,
        fillet,
        involute,
        junction,
        undercut,
    })
}

fn check(form: &ToothForm) -> Result<(), String> {
    let ToothForm {
        module,
        teeth,
        pressure_angle,
        shift,
        addendum,
        clearance,
        root_radius,
        backlash,
        virtual_teeth,
    } = *form;
    let finite = [
        module,
        pressure_angle,
        shift,
        addendum,
        clearance,
        root_radius,
        backlash,
    ];
    if finite.iter().any(|value| !value.is_finite()) {
        return Err("Gear parameters must be finite.".into());
    }
    if module <= 0.0 {
        return Err("The module must be positive.".into());
    }
    if teeth < 4 || virtual_teeth.is_some_and(|z| !(z >= 4.0 && z.is_finite())) {
        return Err("A gear needs at least 4 teeth.".into());
    }
    if pressure_angle <= 0.0 || pressure_angle >= 45f64.to_radians() {
        return Err("The pressure angle must be between 0 and 45 degrees.".into());
    }
    if addendum <= 0.0 || clearance < 0.0 || root_radius < 0.0 {
        return Err("The addendum must be positive; clearance and root radius nonnegative.".into());
    }
    if backlash < 0.0 || backlash >= form.module * PI / 2.0 {
        return Err("The backlash must be nonnegative and less than half the pitch.".into());
    }
    let circles = form.circles();
    if circles.root <= 0.0 {
        return Err("The root circle must stay outside the gear centre.".into());
    }
    if form.half_angle(circles.tip) <= 0.0 {
        return Err("The teeth are pointed: reduce the profile shift or addendum.".into());
    }
    Ok(())
}

fn rotate(p: [f64; 2], angle: f64) -> [f64; 2] {
    let (s, c) = angle.sin_cos();
    [p[0] * c - p[1] * s, p[0] * s + p[1] * c]
}

/// How two external gears mesh.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mesh {
    /// Working pressure angle, radians.
    pub pressure_angle: f64,
    /// Centre distance for zero backlash along the line of action, mm.
    pub center_distance: f64,
    /// Transverse contact ratio.
    pub contact_ratio: f64,
}

/// The mesh of two external gears cut by the same rack.
pub fn external_mesh(a: &ToothForm, b: &ToothForm) -> Result<Mesh, String> {
    if (a.module - b.module).abs() > 1e-12 * a.module
        || (a.pressure_angle - b.pressure_angle).abs() > 1e-12
    {
        return Err("Meshing gears need the same module and pressure angle.".into());
    }
    let (m, alpha) = (a.module, a.pressure_angle);
    let teeth = f64::from(a.teeth + b.teeth);
    let inv_w = inv(alpha) + 2.0 * (a.shift + b.shift) * alpha.tan() / teeth;
    if inv_w <= 0.0 {
        return Err("The profile shifts are too negative to mesh.".into());
    }
    let alpha_w = inv_inverse(inv_w);
    let center_distance = m * teeth / 2.0 * alpha.cos() / alpha_w.cos();
    let (ca, cb) = (a.circles(), b.circles());
    let reach = |c: Circles| (c.tip * c.tip - c.base * c.base).sqrt();
    let contact_ratio =
        (reach(ca) + reach(cb) - center_distance * alpha_w.sin()) / (PI * m * alpha.cos());
    Ok(Mesh {
        pressure_angle: alpha_w,
        center_distance,
        contact_ratio,
    })
}

/// The mesh of an external `pinion` inside an internal `ring` (ISO 21771 with the ring's
/// shift signed as in [`crate::gear::build::internal_radii`]). The contact ratio is left out
/// (NaN): it needs the ring's tip geometry relative to the pinion's.
pub fn internal_mesh(pinion: &ToothForm, ring: &ToothForm) -> Result<Mesh, String> {
    if (pinion.module - ring.module).abs() > 1e-12 * pinion.module
        || (pinion.pressure_angle - ring.pressure_angle).abs() > 1e-12
    {
        return Err("Meshing gears need the same module and pressure angle.".into());
    }
    if ring.teeth <= pinion.teeth {
        return Err("The internal gear needs more teeth than the pinion.".into());
    }
    let (m, alpha) = (pinion.module, pinion.pressure_angle);
    let teeth = f64::from(ring.teeth - pinion.teeth);
    let inv_w = inv(alpha) - 2.0 * (pinion.shift + ring.shift) * alpha.tan() / teeth;
    if inv_w <= 0.0 {
        return Err("The profile shifts are too large to mesh.".into());
    }
    let alpha_w = inv_inverse(inv_w);
    Ok(Mesh {
        pressure_angle: alpha_w,
        center_distance: m * teeth / 2.0 * alpha.cos() / alpha_w.cos(),
        contact_ratio: f64::NAN,
    })
}

/// Transverse module and pressure angle of a helical gear from its normal module and
/// pressure angle and its helix angle.
pub fn helical_transverse(normal_module: f64, normal_pressure: f64, helix: f64) -> (f64, f64) {
    let c = helix.cos();
    (normal_module / c, (normal_pressure.tan() / c).atan())
}

/// How far a helical gear's profile turns across its face width.
pub fn helical_twist(face_width: f64, helix: f64, pitch_diameter: f64) -> f64 {
    2.0 * face_width * helix.tan() / pitch_diameter
}

/// Pitch cone angles of two bevel gears whose axes meet at `shaft_angle`.
pub fn bevel_pitch_angles(teeth: u32, mate_teeth: u32, shaft_angle: f64) -> (f64, f64) {
    let ratio = f64::from(mate_teeth) / f64::from(teeth);
    let delta = shaft_angle.sin().atan2(ratio + shaft_angle.cos());
    (delta, shaft_angle - delta)
}

/// Lead angle of a worm with `starts` threads, axial module `module` and pitch diameter
/// `pitch_diameter`.
pub fn worm_lead_angle(starts: u32, module: f64, pitch_diameter: f64) -> f64 {
    (f64::from(starts) * module / pitch_diameter).atan()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f64, b: f64, tol: f64) {
        assert!((a - b).abs() <= tol, "{a} != {b} (tolerance {tol})");
    }

    fn deg(value: f64) -> f64 {
        value.to_radians()
    }

    #[test]
    fn transverse_form_keeps_normal_sizes() {
        let normal = ToothForm {
            shift: 0.3,
            backlash: 0.1,
            ..ToothForm::standard(2.0, 30)
        };
        let beta = deg(20.0);
        let t = normal.transverse(beta);
        close(t.module, 2.0 / beta.cos(), 1e-12);
        close(t.pressure_angle, deg(21.17283), 1e-6);
        // Heights in mm survive: tip and root circles move by the normal amounts.
        let c = t.circles();
        close(c.tip - c.pitch, 2.0 * 1.3, 1e-12);
        close(c.pitch - c.root, 2.0 * 0.95, 1e-12);
        close(t.root_radius * t.module, 0.38 * 2.0, 1e-12);
        close(t.backlash, 0.1 / beta.cos(), 1e-12);
        assert_eq!(normal.transverse(0.0), normal);
    }

    #[test]
    fn involute_function_matches_tables_and_inverts() {
        close(inv(deg(20.0)), 0.014_904_383_867, 1e-12);
        close(inv(deg(14.5)), 0.005_544_8, 1e-7);
        for angle in [0.01, 0.2, deg(20.0), deg(30.0), 1.2] {
            close(inv_inverse(inv(angle)), angle, 1e-12);
        }
        assert_eq!(inv_inverse(0.0), 0.0);
    }

    #[test]
    fn standard_circles() {
        let c = ToothForm::standard(2.0, 20).circles();
        close(c.pitch * 2.0, 40.0, 1e-12);
        close(c.tip * 2.0, 44.0, 1e-12);
        close(c.root * 2.0, 35.0, 1e-12);
        close(c.base * 2.0, 37.587_704_831, 1e-8);
        let mut shifted = ToothForm::standard(2.0, 20);
        shifted.shift = 0.5;
        let c = shifted.circles();
        close(c.tip * 2.0, 46.0, 1e-12);
        close(c.root * 2.0, 37.0, 1e-12);
    }

    #[test]
    fn half_angle_at_pitch_circle() {
        let form = ToothForm::standard(1.5, 24);
        close(
            form.half_angle(form.circles().pitch),
            PI / 2.0 / 24.0,
            1e-14,
        );
        let mut thin = form;
        thin.backlash = 0.1;
        let r = form.circles().pitch;
        close(form.half_angle(r) - thin.half_angle(r), 0.05 / r, 1e-14);
    }

    #[test]
    fn undercut_limits() {
        close(min_teeth(1.0, 0.0, deg(20.0)), 17.097, 1e-3);
        assert!(ToothForm::standard(1.0, 17).undercut());
        assert!(!ToothForm::standard(1.0, 18).undercut());
        let mut shifted = ToothForm::standard(1.0, 10);
        assert!(shifted.undercut());
        close(
            shifted.min_shift(),
            1.0 - 10.0 * deg(20.0).sin().powi(2) / 2.0,
            1e-3,
        );
        shifted.shift = shifted.min_shift() + 1e-9;
        assert!(!shifted.undercut());
    }

    #[test]
    fn invalid_forms_are_rejected() {
        let mut pointed = ToothForm::standard(1.0, 6);
        pointed.shift = 1.0;
        assert!(tooth_profile(&pointed).is_err());
        assert!(tooth_profile(&ToothForm::standard(1.0, 3)).is_err());
        assert!(tooth_profile(&ToothForm::standard(-1.0, 20)).is_err());
        let mut fat_root = ToothForm::standard(1.0, 20);
        fat_root.root_radius = 0.8;
        assert!(tooth_profile(&fat_root).is_err());
    }

    fn radius(p: [f64; 2]) -> f64 {
        p[0].hypot(p[1])
    }

    #[test]
    fn profile_runs_from_root_to_tip_and_joins_smoothly() {
        for teeth in [18, 30, 80] {
            let form = ToothForm::standard(2.0, teeth);
            let profile = tooth_profile(&form).unwrap();
            assert!(!profile.undercut);
            let c = profile.circles;
            close(radius(profile.fillet[0]), c.root, 1e-9);
            close(radius(*profile.involute.last().unwrap()), c.tip, 1e-9);
            // The fillet starts at the root land's edge and ends on the involute.
            let start = profile.fillet[0];
            close(
                start[1].atan2(start[0]),
                -PI / f64::from(teeth) + profile.root_half_angle,
                1e-12,
            );
            let joint = *profile.fillet.last().unwrap();
            let first = profile.involute[0];
            close(joint[0], first[0], 1e-9);
            close(joint[1], first[1], 1e-9);
            // Tangent continuity at the joint.
            let n = profile.fillet.len();
            let a = profile.fillet[n - 2];
            let b = profile.involute[1];
            let ta = [joint[0] - a[0], joint[1] - a[1]];
            let tb = [b[0] - joint[0], b[1] - joint[1]];
            let cos = (ta[0] * tb[0] + ta[1] * tb[1]) / (ta[0].hypot(ta[1]) * tb[0].hypot(tb[1]));
            assert!(cos > 0.999, "kink at the fillet joint: cos {cos}");
            // Radii grow monotonically along the flank.
            let all = profile
                .fillet
                .iter()
                .chain(&profile.involute)
                .map(|p| radius(*p))
                .collect::<Vec<_>>();
            assert!(all.windows(2).all(|w| w[1] >= w[0] - 1e-12));
            // The flank stays inside its tooth pitch.
            assert!(
                profile
                    .fillet
                    .iter()
                    .all(|p| p[1].atan2(p[0]) > -PI / f64::from(teeth) - 1e-12)
            );
        }
    }

    #[test]
    fn undercut_profile_meets_the_involute() {
        let form = ToothForm::standard(1.0, 10);
        let profile = tooth_profile(&form).unwrap();
        assert!(profile.undercut);
        assert!(profile.junction > profile.circles.base);
        let joint = *profile.fillet.last().unwrap();
        close(
            joint[1].atan2(joint[0]),
            -form.half_angle(radius(joint)),
            1e-9,
        );
    }

    #[test]
    fn standard_pair_meshes_at_the_reference_distance() {
        let a = ToothForm::standard(1.0, 20);
        let mesh = external_mesh(&a, &a).unwrap();
        close(mesh.pressure_angle, deg(20.0), 1e-12);
        close(mesh.center_distance, 20.0, 1e-12);
        close(mesh.contact_ratio, 1.557, 1e-3);
    }

    #[test]
    fn shifted_pair_spreads_apart() {
        // ISO 21771 example values: m 3, z 12/24, x 0.6/0.36.
        let mut a = ToothForm::standard(3.0, 12);
        let mut b = ToothForm::standard(3.0, 24);
        a.shift = 0.6;
        b.shift = 0.36;
        let mesh = external_mesh(&a, &b).unwrap();
        close(inv(mesh.pressure_angle), 0.034_316, 1e-6);
        close(mesh.pressure_angle.to_degrees(), 26.0886, 1e-3);
        close(mesh.center_distance, 56.4999, 1e-3);
        let mut other = b;
        other.module = 2.0;
        assert!(external_mesh(&a, &other).is_err());
    }

    #[test]
    fn helical_bevel_and_worm_relations() {
        let (mt, at) = helical_transverse(2.0, deg(20.0), deg(30.0));
        close(mt, 2.309_401_077, 1e-9);
        close(at.to_degrees(), 22.7959, 1e-4);
        close(helical_twist(10.0, deg(45.0), 40.0), 0.5, 1e-12);
        let (d1, d2) = bevel_pitch_angles(20, 20, deg(90.0));
        close(d1, deg(45.0), 1e-12);
        close(d2, deg(45.0), 1e-12);
        let (d1, d2) = bevel_pitch_angles(15, 30, deg(90.0));
        close(d1, (0.5f64).atan(), 1e-12);
        close(d1 + d2, deg(90.0), 1e-12);
        close(worm_lead_angle(2, 2.0, 40.0).to_degrees(), 5.710_593, 1e-6);
    }
}
