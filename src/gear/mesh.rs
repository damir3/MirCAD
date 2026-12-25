//! Where a gear goes to mesh with another: its centre, how its frame turns and its phase, in
//! the frame of the gear it meshes with (see [`crate::gear::build`] for both frames).

use std::f64::consts::{FRAC_PI_2, PI, TAU};

use super::build::{GearKind, GearSpec, bevel_cone};
use super::involute::{ToothForm, external_mesh, internal_mesh};

/// A gear's place in its partner's frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement {
    /// Its axis (a rack: the origin of its datum line), in the partner's xy plane.
    pub center: [f64; 2],
    /// How far its frame turns about the partner's z axis, radians.
    pub turn: f64,
    /// Its [`GearSpec::phase`].
    pub phase: f64,
}

/// `a` less the nearest whole multiple of `period`.
fn wrap(a: f64, period: f64) -> f64 {
    a - period * (a / period).round()
}

/// Where a rack's teeth stand along x, up to whole pitches ([`super::build::rack_outline`]).
fn rack_tooth(form: &ToothForm, phase: f64) -> f64 {
    let (m, n) = (form.module, f64::from(form.teeth));
    phase * m * n / 2.0 - PI * m * (n - 1.0) / 2.0
}

/// The [`GearSpec::phase`] that stands a rack's teeth at `x`, up to whole pitches, with the
/// rack as near centred on the origin as it goes.
fn rack_phase(form: &ToothForm, x: f64) -> f64 {
    let (m, n) = (form.module, f64::from(form.teeth));
    let pitch = PI * m;
    let shift = wrap(x + pitch * (n - 1.0) / 2.0, pitch);
    shift / (m * n / 2.0)
}

/// The centre distance of two gears in mesh, for the gear `kind` with transverse `form` and
/// its `partner`.
pub fn center_distance(
    partner: &GearSpec,
    kind: GearKind,
    form: &ToothForm,
) -> Result<f64, String> {
    match (partner.kind, kind) {
        (GearKind::Pulley(_) | GearKind::Belt(_), _)
        | (_, GearKind::Pulley(_) | GearKind::Belt(_)) => {
            Err("A belt pulley does not mesh with gears.".into())
        }
        (GearKind::Bevel { .. }, _) | (_, GearKind::Bevel { .. }) => {
            Err("A bevel gear meshes only with another bevel gear.".into())
        }
        (GearKind::Worm { diameter, .. }, GearKind::WormWheel { .. }) => {
            Ok(worm_distance(diameter, form))
        }
        (GearKind::WormWheel { .. }, GearKind::Worm { diameter, .. }) => {
            Ok(worm_distance(diameter, &partner.form))
        }
        (GearKind::Worm { .. } | GearKind::WormWheel { .. }, _)
        | (_, GearKind::Worm { .. } | GearKind::WormWheel { .. }) => {
            Err("A worm meshes only with a worm wheel.".into())
        }
        (GearKind::Spur { .. }, GearKind::Spur { .. }) => {
            Ok(external_mesh(&partner.form, form)?.center_distance)
        }
        (GearKind::Spur { .. }, GearKind::Internal { .. }) => {
            Ok(internal_mesh(&partner.form, form)?.center_distance)
        }
        (GearKind::Internal { .. }, GearKind::Spur { .. }) => {
            Ok(internal_mesh(form, &partner.form)?.center_distance)
        }
        (GearKind::Spur { .. }, GearKind::Rack { .. }) => {
            Ok(partner.form.circles().pitch + partner.form.shift * partner.form.module)
        }
        (GearKind::Rack { .. }, GearKind::Spur { .. }) => {
            Ok(form.circles().pitch + form.shift * form.module)
        }
        (GearKind::Rack { .. }, GearKind::Rack { .. }) => {
            Err("A rack meshes only with an external gear.".into())
        }
        (GearKind::Internal { .. }, _) | (_, GearKind::Internal { .. }) => {
            Err("An internal gear meshes only with an external gear.".into())
        }
    }
}

/// The centre distance of a worm of pitch diameter `diameter` and its wheel with `wheel`'s
/// form: the wheel's profile shift moves it away from the worm.
fn worm_distance(diameter: f64, wheel: &ToothForm) -> f64 {
    (diameter + wheel.module * f64::from(wheel.teeth)) / 2.0 + wheel.shift * wheel.module
}

/// The gear `kind` with transverse `form` placed to mesh with `partner`: at `at` radians
/// about a round partner's axis, or `at` mm along a rack partner's datum line. Its teeth
/// stand in the partner's tooth spaces at the z = 0 face.
pub fn place(
    partner: &GearSpec,
    kind: GearKind,
    form: &ToothForm,
    at: f64,
) -> Result<Placement, String> {
    if !at.is_finite() {
        return Err("The mesh position must be a number.".into());
    }
    let distance = center_distance(partner, kind, form)?;
    let (u, theta) = ([at.cos(), at.sin()], at);
    let along = |d: f64| [u[0] * d, u[1] * d];
    let own_pitch = TAU / f64::from(form.teeth);
    match (partner.kind, kind) {
        (GearKind::Spur { .. }, GearKind::Spur { .. }) => {
            // The partner's tooth nearest the line of centres, and the space facing it.
            let z1 = f64::from(partner.form.teeth);
            let offset = wrap(theta - partner.phase, TAU / z1);
            let ratio = z1 / f64::from(form.teeth);
            Ok(Placement {
                center: along(distance),
                turn: 0.0,
                phase: theta + PI + own_pitch / 2.0 + offset * ratio,
            })
        }
        (GearKind::Spur { .. }, GearKind::Internal { .. }) => {
            // The ring's centre is past the pinion's axis; they touch on the far side.
            let z1 = f64::from(partner.form.teeth);
            let offset = wrap(theta + PI - partner.phase, TAU / z1);
            Ok(Placement {
                center: along(distance),
                turn: 0.0,
                phase: theta + PI - offset * z1 / f64::from(form.teeth),
            })
        }
        (GearKind::Internal { .. }, GearKind::Spur { .. }) => {
            let z1 = f64::from(partner.form.teeth);
            let offset = wrap(theta - partner.phase, TAU / z1);
            Ok(Placement {
                center: along(distance),
                turn: 0.0,
                phase: theta - offset * z1 / f64::from(form.teeth),
            })
        }
        (GearKind::Spur { .. }, GearKind::Rack { .. }) => {
            // The rack's x runs along the pinion's motion where they touch, its teeth facing
            // the pinion.
            let z1 = f64::from(partner.form.teeth);
            let offset = wrap(theta - partner.phase, TAU / z1);
            let radius = partner.form.circles().pitch;
            let tooth = PI * form.module / 2.0 - radius * offset;
            Ok(Placement {
                center: along(distance),
                turn: theta + FRAC_PI_2,
                phase: rack_phase(form, tooth),
            })
        }
        (GearKind::Rack { .. }, GearKind::Spur { .. }) => {
            let pitch = PI * partner.form.module;
            let offset = wrap(at - rack_tooth(&partner.form, partner.phase), pitch);
            Ok(Placement {
                center: [at, distance],
                turn: 0.0,
                phase: -FRAC_PI_2 + own_pitch / 2.0 - offset / form.circles().pitch,
            })
        }
        _ => Err("These gears cannot mesh.".into()),
    }
}

/// The helix of a gear meshing with a partner of helix `helix` (radians, positive for a
/// right hand): an external pair and a rack and pinion have opposite hands, an internal pair
/// and a worm and its wheel the same hand.
pub fn mate_helix(partner: GearKind, kind: GearKind, helix: f64) -> f64 {
    match (partner, kind) {
        (GearKind::Internal { .. }, _)
        | (_, GearKind::Internal { .. })
        | (GearKind::Worm { .. } | GearKind::WormWheel { .. }, _) => helix,
        _ => -helix,
    }
}

/// A gear's frame and phase in its partner's frame, for a pair whose axes are not parallel.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SpatialPlacement {
    /// Its frame's origin (a bevel gear: the centre of its heel's pitch circle).
    pub origin: [f64; 3],
    /// Its x and y axes (its z axis, toward its apex, is `x` cross `y`).
    pub x: [f64; 3],
    pub y: [f64; 3],
    /// Its [`GearSpec::phase`].
    pub phase: f64,
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

fn combine(a: f64, u: [f64; 3], b: f64, v: [f64; 3]) -> [f64; 3] {
    [
        a * u[0] + b * v[0],
        a * u[1] + b * v[1],
        a * u[2] + b * v[2],
    ]
}

/// The bevel gear `own` placed to mesh with the bevel gear `partner`: their apexes meet,
/// their pitch cones touch along the element at `at` radians about the partner's axis, and
/// its teeth stand in the partner's tooth spaces there.
pub fn place_bevel(
    partner: &GearSpec,
    own: &GearSpec,
    at: f64,
) -> Result<SpatialPlacement, String> {
    let (
        GearKind::Bevel {
            mate_teeth: partner_mate,
            shaft_angle,
            ..
        },
        GearKind::Bevel { mate_teeth, .. },
    ) = (partner.kind, own.kind)
    else {
        return Err("A bevel gear meshes only with another bevel gear.".into());
    };
    if !at.is_finite() {
        return Err("The mesh position must be a number.".into());
    }
    if partner_mate != own.form.teeth || mate_teeth != partner.form.teeth {
        return Err(format!(
            "Set the partner's Mate Teeth to {}, this gear's tooth count.",
            own.form.teeth
        ));
    }
    let first = bevel_cone(&partner.form, partner_mate, shaft_angle)?;
    let second = bevel_cone(&own.form, mate_teeth, shaft_angle)?;
    let axis = [0.0, 0.0, 1.0];
    let toward = [at.cos(), at.sin(), 0.0];
    let apex = [0.0, 0.0, first.apex()];
    // The own axis, toward its apex, leans the shaft angle away from the partner's.
    let z = combine(shaft_angle.cos(), axis, -shaft_angle.sin(), toward);
    // The pitch element both cones share, from the apex outward.
    let (sin, cos) = first.pitch_angle.sin_cos();
    let element = combine(-cos, axis, sin, toward);
    let radial = combine(1.0, element, -dot(element, z), z);
    let length = dot(radial, radial).sqrt();
    let x = radial.map(|c| c / length);
    let y = cross(z, x);
    let origin = combine(1.0, apex, -second.apex(), z);
    // Turning the partner turns this gear about its own axis the way the contact moves.
    let motion = cross(axis, toward);
    let sense = dot(motion, y).signum();
    let (z1, z2) = (f64::from(partner.form.teeth), f64::from(own.form.teeth));
    let offset = wrap(at - partner.phase, TAU / z1);
    Ok(SpatialPlacement {
        origin,
        x,
        y,
        phase: PI / z2 - sense * offset * z1 / z2,
    })
}

/// The worm `worm` placed to mesh with the worm wheel `wheel`: its axis crosses the wheel's
/// mid-face at the centre distance, tangent to the circle about the wheel's axis at `at`
/// radians, with the worm's length centred there; its x axis points at the wheel's axis and
/// its y axis along it. A thread stands in the wheel's tooth space nearest `at`.
pub fn place_worm(wheel: &GearSpec, worm: &GearSpec, at: f64) -> Result<SpatialPlacement, String> {
    let GearKind::Worm { .. } = worm.kind else {
        return Err("A worm wheel meshes only with a worm.".into());
    };
    if !at.is_finite() {
        return Err("The mesh position must be a number.".into());
    }
    let distance = center_distance(wheel, worm.kind, &worm.form)?;
    let u = [at.cos(), at.sin(), 0.0];
    let t = [-at.sin(), at.cos(), 0.0];
    let z = [0.0, 0.0, 1.0];
    let origin = combine(distance, u, wheel.width / 2.0, z);
    let origin = combine(1.0, origin, -worm.width / 2.0, t);
    // The wheel's tooth space nearest `at` at mid-face, and how far along the worm it is.
    let z2 = f64::from(wheel.form.teeth);
    let space = wheel.phase + PI / z2 + wheel.twist_rate() * wheel.width / 2.0;
    let offset = wrap(space - at, TAU / z2);
    let along = worm.width / 2.0 + wheel.form.circles().pitch * offset;
    let starts = f64::from(worm.form.teeth);
    Ok(SpatialPlacement {
        origin,
        x: u.map(|c| -c),
        y: z,
        phase: wrap(-worm.twist_rate() * along, TAU / starts),
    })
}

/// The worm wheel `wheel` placed to mesh with the worm `worm`: its axis crosses the worm's
/// at the centre distance, `at` radians about the worm's axis, its mid-face through the
/// worm's axis; its x axis points at the worm's axis. It stands at the thread nearest the
/// worm's middle, a tooth space on that thread.
pub fn place_wheel(worm: &GearSpec, wheel: &GearSpec, at: f64) -> Result<SpatialPlacement, String> {
    let GearKind::Worm { .. } = worm.kind else {
        return Err("A worm meshes only with a worm wheel.".into());
    };
    if !at.is_finite() {
        return Err("The mesh position must be a number.".into());
    }
    let distance = center_distance(worm, wheel.kind, &wheel.form)?;
    let toward = [at.cos(), at.sin(), 0.0];
    let axis = [0.0, 0.0, 1.0];
    // A thread centre crosses the direction `at` every axial pitch.
    let rate = worm.twist_rate();
    let pitch = PI * worm.form.module;
    let middle = worm.width / 2.0;
    let along = middle + wrap((at - worm.phase) / rate - middle, pitch);
    let z = cross(axis, toward);
    let origin = combine(along, axis, distance, toward);
    let origin = combine(1.0, origin, -wheel.width / 2.0, z);
    let z2 = f64::from(wheel.form.teeth);
    Ok(SpatialPlacement {
        origin,
        x: toward.map(|c| -c),
        y: axis,
        phase: -PI / z2 - wheel.twist_rate() * wheel.width / 2.0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gear::build::internal_radii;
    use crate::gear::involute::inv;

    fn rotate(p: [f64; 2], a: f64) -> [f64; 2] {
        let (s, c) = a.sin_cos();
        [p[0] * c - p[1] * s, p[0] * s + p[1] * c]
    }

    fn polar_angle(r: f64, base: f64) -> f64 {
        inv((base / r).min(1.0).acos())
    }

    /// Whether `p` (in the gear's frame) is in its material, where the involute flanks decide it.
    fn inside(spec: &GearSpec, p: [f64; 2]) -> Option<bool> {
        let f = &spec.form;
        let m = f.module;
        match spec.kind {
            GearKind::Bevel { .. }
            | GearKind::Worm { .. }
            | GearKind::WormWheel { .. }
            | GearKind::Pulley(_)
            | GearKind::Belt(_) => {
                unreachable!("bevel gears and worms are tested in 3D")
            }
            GearKind::Spur { .. } => {
                let c = f.circles();
                let r = p[0].hypot(p[1]);
                if r > c.tip {
                    return Some(false);
                }
                if r < c.root {
                    return Some(true);
                }
                if r < c.base {
                    return None;
                }
                let a = wrap(p[1].atan2(p[0]) - spec.phase, TAU / f64::from(f.teeth));
                Some(a.abs() < f.half_angle(r) - 1e-9)
            }
            GearKind::Internal { .. } => {
                let (tip, root) = internal_radii(f);
                let c = f.circles();
                let r = p[0].hypot(p[1]);
                if r < tip {
                    return Some(false);
                }
                if r > root {
                    return Some(true);
                }
                if r < c.base {
                    return None;
                }
                let half = (PI * m - f.pitch_thickness()) / (2.0 * c.pitch) + inv(f.pressure_angle)
                    - polar_angle(r, c.base);
                let a = wrap(p[1].atan2(p[0]) - spec.phase, TAU / f64::from(f.teeth));
                Some(a.abs() > half + 1e-9)
            }
            GearKind::Rack { .. } => {
                let (tip, root) = (f.addendum * m, -(f.addendum + f.clearance) * m);
                if p[1] > tip {
                    return Some(false);
                }
                if p[1] < root {
                    return Some(true);
                }
                if p[1] < -f.addendum * m {
                    return None;
                }
                let half = (PI * m / 2.0 - f.backlash) / 2.0 - p[1] * f.pressure_angle.tan();
                let a = wrap(p[0] - rack_tooth(f, spec.phase), PI * m);
                Some(a.abs() < half - 1e-9)
            }
        }
    }

    /// Points along the involute (rack: straight) flanks of every tooth, in the gear's frame.
    fn flanks(spec: &GearSpec) -> Vec<[f64; 2]> {
        let f = &spec.form;
        let m = f.module;
        let pitch = TAU / f64::from(f.teeth);
        let mut points = Vec::new();
        let steps = 24;
        for i in 0..f.teeth {
            for k in 0..=steps {
                let t = f64::from(k) / f64::from(steps);
                match spec.kind {
                    GearKind::Bevel { .. }
                    | GearKind::Worm { .. }
                    | GearKind::WormWheel { .. }
                    | GearKind::Pulley(_)
                    | GearKind::Belt(_) => {
                        unreachable!("bevel gears and worms are tested in 3D")
                    }
                    GearKind::Spur { .. } => {
                        let c = f.circles();
                        let r = c.base.max(c.root) + (c.tip - c.base.max(c.root)) * t;
                        let h = f.half_angle(r);
                        for s in [-1.0, 1.0] {
                            points
                                .push(rotate([r, 0.0], spec.phase + pitch * f64::from(i) + s * h));
                        }
                    }
                    GearKind::Internal { .. } => {
                        let (tip, root) = internal_radii(f);
                        let c = f.circles();
                        let r = tip.max(c.base) + (root - tip.max(c.base)) * t;
                        let half = (PI * m - f.pitch_thickness()) / (2.0 * c.pitch)
                            + inv(f.pressure_angle)
                            - polar_angle(r, c.base);
                        for s in [-1.0, 1.0] {
                            points.push(rotate(
                                [r, 0.0],
                                spec.phase + pitch * f64::from(i) + s * half,
                            ));
                        }
                    }
                    GearKind::Rack { .. } => {
                        let y = -f.addendum * m + 2.0 * f.addendum * m * t;
                        let half = (PI * m / 2.0 - f.backlash) / 2.0 - y * f.pressure_angle.tan();
                        let x = rack_tooth(f, spec.phase) + PI * m * f64::from(i);
                        points.push([x - half, y]);
                        points.push([x + half, y]);
                    }
                }
            }
        }
        points
    }

    fn spec(kind: GearKind, form: ToothForm, phase: f64) -> GearSpec {
        GearSpec {
            kind,
            form,
            width: 1.0,
            phase,
            helix: 0.0,
            herringbone: false,
        }
    }

    /// How many of the placed gear's flank points fall in the partner's material.
    fn collisions(partner: &GearSpec, kind: GearKind, form: ToothForm, at: f64) -> usize {
        let place = place(partner, kind, &form, at).unwrap();
        let own = spec(kind, form, place.phase);
        flanks(&own)
            .into_iter()
            .map(|p| {
                let q = rotate(p, place.turn);
                [q[0] + place.center[0], q[1] + place.center[1]]
            })
            .filter(|&p| inside(partner, p) == Some(true))
            .count()
    }

    fn with(form: ToothForm, backlash: f64) -> ToothForm {
        ToothForm { backlash, ..form }
    }

    /// The pair meshes with play, and binds when the teeth are made thicker than the spaces.
    fn meshes(partner: GearSpec, kind: GearKind, form: ToothForm, positions: &[f64]) {
        for &at in positions {
            let loose = GearSpec {
                form: with(partner.form, 0.03),
                ..partner
            };
            let tight = GearSpec {
                form: with(partner.form, -0.03),
                ..partner
            };
            assert_eq!(
                collisions(&loose, kind, with(form, 0.03), at),
                0,
                "{kind:?} at {at} collides with play"
            );
            assert!(
                collisions(&tight, kind, with(form, -0.03), at) > 0,
                "{kind:?} at {at} misses its partner"
            );
        }
    }

    const SPUR: GearKind = GearKind::Spur { bore: 0.0 };
    const RING: GearKind = GearKind::Internal { rim: 0.0 };
    const RACK: GearKind = GearKind::Rack { base: 1.0 };

    #[test]
    fn external_gears_mesh_anywhere_around_the_partner() {
        let a = ToothForm {
            shift: 0.3,
            ..ToothForm::standard(1.0, 12)
        };
        let b = ToothForm::standard(1.0, 31);
        let positions = [0.0, 0.4, 2.0, -2.9];
        meshes(spec(SPUR, a, 0.0), SPUR, b, &positions);
        meshes(spec(SPUR, a, 0.17), SPUR, b, &positions);
        meshes(spec(SPUR, b, -0.05), SPUR, a, &positions);
        // A helical pair meshes in its transverse section.
        let beta = 25f64.to_radians();
        meshes(
            spec(SPUR, a.transverse(beta), 0.3),
            SPUR,
            b.transverse(beta),
            &positions,
        );
    }

    #[test]
    fn pinion_and_ring_mesh_either_way_round() {
        let pinion = ToothForm {
            shift: 0.3,
            ..ToothForm::standard(1.0, 14)
        };
        let ring = ToothForm::standard(1.0, 40);
        let positions = [0.0, 1.1, -2.5];
        meshes(spec(SPUR, pinion, 0.2), RING, ring, &positions);
        meshes(spec(RING, ring, 0.1), SPUR, pinion, &positions);
    }

    #[test]
    fn rack_and_pinion_mesh_either_way_round() {
        let pinion = ToothForm {
            shift: 0.2,
            ..ToothForm::standard(2.0, 15)
        };
        let rack = ToothForm::standard(2.0, 9);
        meshes(spec(SPUR, pinion, 0.1), RACK, rack, &[0.0, 0.7, -2.0]);
        meshes(spec(RACK, rack, 0.3), SPUR, pinion, &[0.0, 2.5, -7.3]);
        let even = ToothForm::standard(2.0, 8);
        meshes(spec(SPUR, pinion, 0.0), RACK, even, &[1.0]);
        // The rack stays centred where it touches the pinion.
        let place = place(&spec(SPUR, pinion, 0.0), RACK, &rack, 0.0).unwrap();
        assert!(rack_tooth(&rack, place.phase).abs() < PI * 2.0 * 5.0);
        assert!(super::rack_phase(&rack, 0.0).abs() * 9.0 < PI);
    }

    #[test]
    fn mates_that_cannot_mesh_are_refused() {
        let f = ToothForm::standard(1.0, 20);
        assert!(place(&spec(RACK, f, 0.0), RACK, &f, 0.0).is_err());
        assert!(
            place(
                &spec(RING, ToothForm::standard(1.0, 40), 0.0),
                RING,
                &f,
                0.0
            )
            .is_err()
        );
        assert!(
            place(
                &spec(SPUR, f, 0.0),
                SPUR,
                &ToothForm::standard(2.0, 20),
                0.0
            )
            .is_err()
        );
        assert!(place(&spec(SPUR, f, 0.0), SPUR, &f, f64::NAN).is_err());
        assert_eq!(mate_helix(SPUR, SPUR, 0.3), -0.3);
        assert_eq!(mate_helix(SPUR, RACK, 0.3), -0.3);
        assert_eq!(mate_helix(RING, SPUR, 0.3), 0.3);
    }
}
