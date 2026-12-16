//! Worms: an Archimedean (ZA) thread, straight sided in its axial section, cut into a
//! cylinder by a screw sweep of each start's thread space.
//!
//! A worm is built like the other gears, about the origin with its axis along +z and its
//! length from z = 0 to z = `width`. `form` holds the axial module and pressure angle, the
//! heights and the backlash, and `form.teeth` is the number of starts. A right-hand worm's
//! thread centres stand at the angle `phase + rate z` at height z, `rate` being
//! [`GearSpec::twist_rate`]: thread 0 crosses the +x axis (turned by `phase`) at z = 0, and
//! every axial pitch above it a thread crosses it again.

use std::f64::consts::{PI, TAU};

use solidcore_ops::boolean::boolean;
use solidcore_ops::sweep::{Curve, ScrewSweepOptions, ScrewWalls, screw_sweep_with};
use solidcore_ops::{Body, BooleanOp, make_cylinder};

use super::build::{GearKind, GearSpec, Hole, MAX_HELIX, bore_tool, hole_reach};
use super::involute::ToothForm;

/// The most starts a worm may have.
pub const MAX_STARTS: u32 = 8;

/// A worm's radii, mm.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WormRadii {
    pub pitch: f64,
    pub tip: f64,
    pub root: f64,
}

/// The radii of a worm with `form` and pitch diameter `diameter`.
pub fn worm_radii(form: &ToothForm, diameter: f64) -> WormRadii {
    let m = form.module;
    let pitch = diameter / 2.0;
    WormRadii {
        pitch,
        tip: pitch + m * form.addendum,
        root: pitch - m * (form.addendum + form.clearance),
    }
}

/// The lead angle of a worm with `starts` starts, axial module `module` and pitch diameter
/// `diameter`, radians.
pub fn lead_angle(starts: u32, module: f64, diameter: f64) -> f64 {
    super::involute::worm_lead_angle(starts, module, diameter)
}

/// The thread's axial thickness at radius `r`, mm: straight flanks at the pressure angle
/// through half the axial pitch at the pitch radius, less the backlash.
fn thickness(form: &ToothForm, radii: &WormRadii, r: f64) -> f64 {
    PI * form.module / 2.0 - form.backlash - 2.0 * (r - radii.pitch) * form.pressure_angle.tan()
}

/// Why a worm with `form` and pitch diameter `diameter` cannot be made, if it cannot.
pub fn check(form: &ToothForm, diameter: f64) -> Result<WormRadii, String> {
    let m = form.module;
    if !m.is_finite() || m <= 0.0 {
        return Err("The module must be positive.".into());
    }
    if !(1..=MAX_STARTS).contains(&form.teeth) {
        return Err(format!("A worm has 1 to {MAX_STARTS} starts."));
    }
    let alpha = form.pressure_angle;
    if !alpha.is_finite() || alpha <= 0.0 || alpha >= 45f64.to_radians() {
        return Err("The pressure angle must be between 0 and 45 degrees.".into());
    }
    if !diameter.is_finite() || diameter <= 0.0 {
        return Err("The worm diameter must be positive.".into());
    }
    let heights = [form.addendum, form.clearance, form.backlash];
    if heights.iter().any(|h| !h.is_finite() || *h < 0.0) || form.addendum <= 0.0 {
        return Err(
            "The addendum must be positive, the clearance and backlash nonnegative.".into(),
        );
    }
    let radii = worm_radii(form, diameter);
    if radii.root <= m {
        return Err(format!(
            "The worm diameter must be more than {:.2} mm to leave a core under the thread.",
            2.0 * (m * (form.addendum + form.clearance) + m)
        ));
    }
    if lead_angle(form.teeth, m, diameter) > MAX_HELIX + 1e-12 {
        return Err(
            "The lead angle is over 45 degrees: use fewer starts or a larger worm diameter.".into(),
        );
    }
    if thickness(form, &radii, radii.tip) < 0.05 * m {
        return Err(
            "The thread comes to a point: lower the addendum, the pressure angle or the backlash."
                .into(),
        );
    }
    if PI * m - thickness(form, &radii, radii.root) < 0.05 * m {
        return Err(
            "The thread space closes at its root: lower the clearance or the pressure angle."
                .into(),
        );
    }
    Ok(radii)
}

/// The worm's solid ([`GearKind::Worm`]).
pub fn body(spec: &GearSpec, hole: Hole) -> Result<Body, String> {
    let GearKind::Worm { diameter, bore } = spec.kind else {
        return Err("Not a worm.".into());
    };
    let form = &spec.form;
    let radii = check(form, diameter)?;
    let m = form.module;
    let length = spec.width;
    if !length.is_finite() || length <= 0.0 {
        return Err("The worm length must be positive.".into());
    }
    if !bore.is_finite() || bore < 0.0 {
        return Err("The bore diameter must be nonnegative.".into());
    }
    if bore > 0.0 && hole_reach(bore, hole)? > radii.root - m {
        return Err("The bore must leave at least one module of material under the thread.".into());
    }
    let starts = form.teeth;
    let pitch = PI * m;
    let lead = pitch * f64::from(starts);
    let left = spec.helix < 0.0;
    let winding = if left { -1.0 } else { 1.0 };
    let stock =
        make_cylinder([0.0; 3], radii.tip, length).map_err(|error| format!("Worm: {error}"))?;
    // Each space's section runs past the tip, no wider than an axial pitch less a sliver so
    // that a start's turns never touch.
    let tip_thickness = thickness(form, &radii, radii.tip);
    let tan = form.pressure_angle.tan();
    let skirt = (0.5 * m).min(0.4 * tip_thickness / (2.0 * tan));
    let outer = radii.tip + skirt;
    let half = |r: f64| (pitch - thickness(form, &radii, r)) / 2.0;
    let (s, c) = spec.phase.sin_cos();
    let at = |r: f64, z: f64| [r * c, r * s, z];
    let tolerance = (m * 1e-4).clamp(1e-6, 1e-4);
    let turns = length / lead + 2.0;
    let mut worm = stock;
    for j in 0..starts {
        // The space between thread j and the next, one lead below the worm.
        let centre = pitch * (f64::from(j) + 0.5) - lead;
        let corners = [
            at(radii.root, centre - half(radii.root)),
            at(outer, centre - half(outer)),
            at(outer, centre + half(outer)),
            at(radii.root, centre + half(radii.root)),
        ];
        let section: Vec<Curve> = (0..4)
            .map(|i| Curve::Line {
                start: corners[i],
                end: corners[(i + 1) % 4],
            })
            .collect();
        let space = screw_sweep_with(
            &section,
            [0.0; 3],
            [0.0, 0.0, winding],
            lead * winding,
            turns,
            &ScrewSweepOptions {
                law: None,
                tolerance,
                walls: ScrewWalls::Joined,
            },
        )
        .map_err(|error| format!("Sweep the worm thread: {error}"))?;
        worm = boolean(worm, space, BooleanOp::Subtract)
            .map_err(|error| format!("Cut the worm thread: {error}"))?
            .ok_or_else(|| "The worm has no material left.".to_string())?;
    }
    if bore > 0.0 {
        let over = 0.5 * m;
        let hole = bore_tool(bore, hole, -over, length + 2.0 * over)?;
        worm = boolean(worm, hole, BooleanOp::Subtract)
            .map_err(|error| format!("Cut the worm bore: {error}"))?
            .ok_or_else(|| "The worm has no material left.".to_string())?;
    }
    Ok(worm)
}

/// How far a worm's threads turn per mm along its axis, radians: positive for a right hand.
pub fn twist_rate(form: &ToothForm, helix: f64) -> f64 {
    let lead = PI * form.module * f64::from(form.teeth);
    TAU / lead * if helix < 0.0 { -1.0 } else { 1.0 }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gear::build::build;
    use crate::gear::involute::tooth_profile;
    use crate::gear::mesh::{SpatialPlacement, place_wheel, place_worm};
    use solidcore_ops::PointClass;
    use solidcore_record::Plane;

    fn worm(starts: u32, diameter: f64, length: f64, phase: f64, left: bool) -> GearSpec {
        let mut form = ToothForm::standard(1.0, starts);
        form.clearance = 0.3;
        form.backlash = 0.15;
        let lead = lead_angle(starts, 1.0, diameter);
        GearSpec {
            kind: GearKind::Worm {
                diameter,
                bore: 0.0,
            },
            form,
            width: length,
            phase,
            helix: if left { -lead } else { lead },
            herringbone: false,
        }
    }

    fn wheel(teeth: u32, of: &GearSpec, width: f64) -> GearSpec {
        let GearKind::Worm { diameter, .. } = of.kind else {
            unreachable!()
        };
        let mut form = ToothForm::standard(1.0, teeth);
        form.clearance = 0.3;
        form.backlash = 0.15;
        GearSpec {
            kind: GearKind::WormWheel {
                bore: 0.0,
                starts: of.form.teeth,
                worm_diameter: diameter,
            },
            form,
            width,
            phase: 0.0,
            helix: of.helix,
            herringbone: false,
        }
    }

    fn inside(body: &Body, points: &[[f64; 3]]) -> Vec<bool> {
        body.classify_points(points)
            .unwrap()
            .into_iter()
            .map(|c| c.unwrap() == PointClass::Inside)
            .collect()
    }

    #[test]
    fn worm_threads_turn_with_their_hand() {
        crate::model::enable_kernel_fixes();
        for (starts, left) in [(1, false), (2, true)] {
            let spec = worm(starts, 10.0, 8.0, 0.3, left);
            let body = build(&spec).unwrap();
            let rate = spec.twist_rate();
            assert_eq!(rate < 0.0, left);
            let n = f64::from(starts);
            let point = |angle: f64, r: f64, z: f64| [r * angle.cos(), r * angle.sin(), z];
            let mut points = Vec::new();
            for z in [2.5, 4.0, 5.5] {
                let thread = spec.phase + rate * z;
                // On a thread, in the space beside it, and the space half a start round.
                points.push(point(thread, 5.0, z));
                points.push(point(thread, 5.0, z + PI / 2.0));
                points.push(point(thread + PI / n, 5.0, z));
                // The core under the thread, and outside the tip.
                points.push(point(thread + 1.0, 3.6, z));
                points.push(point(thread, 6.2, z));
            }
            let expected = [true, false, false, true, false];
            for (i, got) in inside(&body, &points).into_iter().enumerate() {
                assert_eq!(got, expected[i % 5], "{starts} starts, point {i}");
            }
        }
    }

    #[test]
    fn worm_bore_takes_a_keyway() {
        crate::model::enable_kernel_fixes();
        let mut spec = worm(1, 12.0, 6.0, 0.0, false);
        spec.kind = GearKind::Worm {
            diameter: 12.0,
            bore: 5.0,
        };
        let body = body(
            &spec,
            Hole::Keyway {
                width: 2.0,
                depth: 1.0,
            },
        )
        .unwrap();
        let classes = inside(&body, &[[3.2, 0.0, 3.0], [-3.2, 0.0, 3.0], [0.0, 3.2, 3.0]]);
        assert_eq!(classes, [false, true, true]);
        assert!(
            super::body(
                &spec,
                Hole::Keyway {
                    width: 2.0,
                    depth: 2.0
                }
            )
            .is_err()
        );
        // A chamfer takes the thread's crest off at each end.
        let chamfered = crate::gear::build::build_with(&spec, Hole::Round, 0.8).unwrap();
        let rate = spec.twist_rate();
        let crest = |z: f64| {
            let a = rate * z;
            [6.7 * a.cos(), 6.7 * a.sin(), z]
        };
        assert_eq!(inside(&body, &[crest(0.1), crest(5.9)]), [true, true]);
        assert_eq!(
            inside(&chamfered, &[crest(0.1), crest(5.9), crest(3.0)]),
            [false, false, true]
        );
    }

    #[test]
    fn worm_checks_its_proportions() {
        let mut form = ToothForm::standard(1.0, 1);
        assert!(check(&form, 4.0).is_err(), "no core");
        assert!(check(&form, 10.0).is_ok());
        form.teeth = 9;
        assert!(check(&form, 30.0).is_err(), "too many starts");
        form.teeth = 8;
        assert!(check(&form, 6.0).is_err(), "lead angle");
        form.teeth = 1;
        form.addendum = 2.5;
        assert!(check(&form, 20.0).is_err(), "pointed thread");
    }

    /// `p` in the frame `frame` gives in its parent's frame.
    fn into(frame: &SpatialPlacement, p: [f64; 3]) -> [f64; 3] {
        let d = [
            p[0] - frame.origin[0],
            p[1] - frame.origin[1],
            p[2] - frame.origin[2],
        ];
        let z = [
            frame.x[1] * frame.y[2] - frame.x[2] * frame.y[1],
            frame.x[2] * frame.y[0] - frame.x[0] * frame.y[2],
            frame.x[0] * frame.y[1] - frame.x[1] * frame.y[0],
        ];
        let dot = |a: [f64; 3]| a[0] * d[0] + a[1] * d[1] + a[2] * d[2];
        [dot(frame.x), dot(frame.y), dot(z)]
    }

    fn out_of(frame: &SpatialPlacement, p: [f64; 3]) -> [f64; 3] {
        let z = [
            frame.x[1] * frame.y[2] - frame.x[2] * frame.y[1],
            frame.x[2] * frame.y[0] - frame.x[0] * frame.y[2],
            frame.x[0] * frame.y[1] - frame.x[1] * frame.y[0],
        ];
        std::array::from_fn(|i| {
            frame.origin[i] + frame.x[i] * p[0] + frame.y[i] * p[1] + z[i] * p[2]
        })
    }

    /// Samples of the wheel's tooth outlines near `at` at a few heights, in its frame, with the
    /// wheel turned `turn` radians.
    ///
    /// Classifying points against a worm's thread is slow, so the samples are sparse: every
    /// thirty-second point of the outline (about 0.3 mm apart) and its ends, on the teeth the 14 mm
    /// worm reaches (about ±2.2 pitches) with one to spare, at the middle and near each face. A
    /// thread out of place still cuts a whole flank, so they still find it.
    fn wheel_points(spec: &GearSpec, at: f64, turn: f64) -> Vec<[f64; 3]> {
        let profile = tooth_profile(&spec.form).unwrap();
        let mut outline = profile.fillet.clone();
        outline.extend(profile.involute.iter().skip(1));
        let mut half: Vec<_> = outline.iter().step_by(32).copied().collect();
        if (outline.len() - 1) % 32 != 0 {
            half.extend(outline.last());
        }
        let z = f64::from(spec.form.teeth);
        let mut points = Vec::new();
        for h in [0.2, 0.5, 0.8].map(|f| f * spec.width) {
            for i in 0..spec.form.teeth {
                let a = spec.phase + TAU * f64::from(i) / z + spec.twist_rate() * h + turn;
                let off = (a - at + PI).rem_euclid(TAU) - PI;
                if off.abs() > 3.0 * TAU / z {
                    continue;
                }
                for p in &half {
                    for q in [*p, [p[0], -p[1]]] {
                        let (s, c) = a.sin_cos();
                        points.push([q[0] * c - q[1] * s, q[0] * s + q[1] * c, h]);
                    }
                }
            }
        }
        points
    }

    /// How many points of each group, in the worm's frame, are inside `body`, the worm `spec`
    /// built. Each call to classify points against a thread costs seconds whatever the number
    /// of points, so every group goes in one call; and only points within the tip cylinder and
    /// between the ends can be inside, so the rest are left out.
    fn worm_hits(body: &Body, spec: &GearSpec, groups: &[Vec<[f64; 3]>]) -> Vec<usize> {
        let GearKind::Worm { diameter, .. } = spec.kind else {
            unreachable!()
        };
        let tip = worm_radii(&spec.form, diameter).tip + 0.05;
        let mut owners = Vec::new();
        let mut near = Vec::new();
        for (group, points) in groups.iter().enumerate() {
            for p in points {
                if p[0].hypot(p[1]) <= tip && (-0.05..=spec.width + 0.05).contains(&p[2]) {
                    owners.push(group);
                    near.push(*p);
                }
            }
        }
        let mut hits = vec![0; groups.len()];
        for (group, hit) in owners.into_iter().zip(inside(body, &near)) {
            hits[group] += usize::from(hit);
        }
        hits
    }

    /// `p` turned `angle` about the z axis.
    fn turn_point(p: [f64; 3], angle: f64) -> [f64; 3] {
        let (s, c) = angle.sin_cos();
        [p[0] * c - p[1] * s, p[0] * s + p[1] * c, p[2]]
    }

    /// A worm with `starts` starts, left-handed when `left`, meshes with its wheel as either
    /// is placed on the other, and as they turn. One test for each hand, so they build their
    /// worms side by side.
    fn worm_and_wheel_mesh_either_way_round(starts: u32, left: bool) {
        crate::model::enable_kernel_fixes();
        // Building worm wheels is covered by `worm_and_wheels_mesh_through_the_part`.
        let mut gear = wheel(30, &worm(starts, 10.0, 1.0, 0.0, left), 6.0);
        gear.phase = 0.07;
        // The worm placed on the wheel.
        let at = 0.4;
        let mut spec = worm(starts, 10.0, 14.0, 0.0, left);
        let place = place_worm(&gear, &spec, at).unwrap();
        spec.phase = place.phase;
        let body = build(&spec).unwrap();
        let r2 = gear.form.circles().pitch;
        // Where they start, and with the wheel turned a quarter pitch: the worm then turns a
        // quarter of its thread's period, so turning it the wrong way is as far out as can
        // be (half a pitch would look the same turned either way).
        let steps = [0.0, 0.25];
        let mut groups: Vec<Vec<[f64; 3]>> = steps
            .iter()
            .map(|step| {
                // Turning the wheel by `turn` drives the thread along by its pitch arc. The
                // worm turned by `worm_turn` holds what it held turned back by as much.
                let turn = step * TAU / 30.0;
                let worm_turn = -spec.twist_rate() * r2 * turn;
                wheel_points(&gear, at, turn)
                    .into_iter()
                    .map(|p| turn_point(into(&place, p), -worm_turn))
                    .collect()
            })
            .collect();
        // The wheel placed on the worm, back the other way.
        let at = -0.8;
        let mut gear = wheel(30, &spec, 6.0);
        let place = place_wheel(&spec, &gear, at).unwrap();
        gear.phase = place.phase;
        groups.push(
            wheel_points(&gear, 0.0, 0.0)
                .into_iter()
                .map(|p| out_of(&place, p))
                .collect(),
        );
        let hits = worm_hits(&body, &spec, &groups);
        for (step, hits) in steps.iter().zip(&hits) {
            assert_eq!(
                *hits, 0,
                "{starts} starts, turned {step} pitch: wheel points in the worm"
            );
            // And the thread fills the space: points just off the wheel's flanks reach it.
        }
        assert_eq!(
            hits[steps.len()],
            0,
            "{starts} starts: wheel placed on the worm cuts it"
        );
        // Its axis is at the centre distance, crossing the worm's square.
        let toward = [at.cos(), at.sin(), 0.0];
        let centre = out_of(&place, [0.0, 0.0, gear.width / 2.0]);
        let distance = centre[0] * toward[0] + centre[1] * toward[1];
        assert!((distance - (5.0 + 15.0)).abs() < 1e-9);
    }

    #[test]
    fn single_start_worm_and_wheel_mesh_either_way_round() {
        worm_and_wheel_mesh_either_way_round(1, false);
    }

    #[test]
    fn double_start_left_hand_worm_and_wheel_mesh_either_way_round() {
        worm_and_wheel_mesh_either_way_round(2, true);
    }

    #[test]
    fn worm_thread_fills_the_wheel_space() {
        // A wheel with no backlash and its worm without: the thread's middle sits in the
        // space's middle, so a point just inside each wheel flank at the pitch circle is
        // free while the space's centre is in the thread.
        crate::model::enable_kernel_fixes();
        let mut spec = worm(1, 10.0, 12.0, 0.0, false);
        let gear = wheel(30, &spec, 6.0);
        let place = place_worm(&gear, &spec, 0.0).unwrap();
        spec.phase = place.phase;
        let body = build(&spec).unwrap();
        let z2 = 30.0;
        let r2 = gear.form.circles().pitch;
        let h = gear.width / 2.0;
        let space = gear.phase + PI / z2 + gear.twist_rate() * h;
        let space = space - TAU / z2 * (space / (TAU / z2)).round();
        let at = |a: f64| into(&place, [r2 * a.cos(), r2 * a.sin(), h]);
        let got = inside(
            &body,
            &[at(space), at(space + 0.4 * PI / z2), at(space + PI / z2)],
        );
        assert_eq!(got, [true, true, false]);
        // The same with the wheel placed on the worm.
        let mut gear = wheel(30, &spec, 6.0);
        let place = place_wheel(&spec, &gear, 2.0).unwrap();
        gear.phase = place.phase;
        let space = gear.phase + PI / z2 + gear.twist_rate() * h;
        let space = space - TAU / z2 * (space / (TAU / z2)).round();
        let at = |a: f64| out_of(&place, [r2 * a.cos(), r2 * a.sin(), h]);
        let got = inside(
            &body,
            &[at(space), at(space + 0.4 * PI / z2), at(space + PI / z2)],
        );
        assert_eq!(got, [true, true, false]);
    }

    fn gear_json(id: u32, extra: &str) -> String {
        format!(
            r#"{{"kind":"primitive","id":{id},"plane":{{"axis":"XY","offset":0}},"point":[0,0,0],
              "shape":{{"type":"gear","module":1,"pressureAngle":20,"shift":0,"addendum":1,
                        "clearance":0.3,"rootRadius":0.38,"backlash":0.15,{extra}}},
              "operation":"new"}}"#
        )
    }

    #[test]
    fn worm_and_wheels_mesh_through_the_part() {
        crate::model::enable_kernel_fixes();
        let steps = format!(
            "[{},{},{}]",
            gear_json(
                1,
                r#""gearType":"worm_wheel","teeth":30,"starts":2,"wormDiameter":12,
                   "hand":"left","width":6,"bore":5,
                   "boreType":"keyway","keyWidth":2,"keyDepth":1"#
            ),
            gear_json(
                2,
                r#""gearType":"worm","teeth":20,"starts":1,"wormDiameter":10,"width":16,
                   "mate":{"gear":1,"position":30}"#
            ),
            gear_json(
                3,
                r#""gearType":"worm_wheel","teeth":20,"width":5,"mate":{"gear":2,"position":180}"#
            ),
        );
        let part = crate::Part::build(serde_json::from_str(&steps).unwrap()).unwrap();
        let (first, worm, second) = (part.gears[&1], part.gears[&2], part.gears[&3]);
        // The worm takes the wheel's starts, diameter and hand.
        assert_eq!(worm.spec.form.teeth, 2);
        assert_eq!(
            worm.spec.kind,
            GearKind::Worm {
                diameter: 12.0,
                bore: 0.0
            }
        );
        assert!(worm.spec.helix < 0.0 && (worm.spec.helix - first.spec.helix).abs() < 1e-12);
        assert_eq!(
            second.spec.kind,
            GearKind::WormWheel {
                bore: 0.0,
                starts: 2,
                worm_diameter: 12.0
            }
        );
        let axis = |f: Plane| crate::timeline::cross(f.x, f.y);
        // Square axes, at the centre distances 6 + 15 and 6 + 10.
        assert!(crate::timeline::dot(axis(worm.frame), axis(first.frame)).abs() < 1e-12);
        assert!(crate::timeline::dot(axis(worm.frame), axis(second.frame)).abs() < 1e-12);
        let middle = worm.frame.origin + axis(worm.frame) * 8.0;
        let off_axis = |gear: crate::primitive::PlacedGear, d: f64| {
            let c = gear.frame.origin + axis(gear.frame) * (gear.spec.width / 2.0);
            let v = c - middle;
            let along = crate::timeline::dot(v, axis(worm.frame));
            assert!(along.abs() < PI / 2.0 + 1e-9, "{along}");
            assert!(((crate::timeline::dot(v, v) - along * along).sqrt() - d).abs() < 1e-9);
        };
        off_axis(first, 21.0);
        off_axis(second, 16.0);
        for id in [1, 2, 3] {
            assert!(part.body(id).is_ok(), "gear {id}");
        }
        // The first wheel's bore has its keyway on its x axis.
        let keyway = first.frame.origin + first.frame.x * 3.2 + axis(first.frame) * 3.0;
        let classes = part
            .body(1)
            .unwrap()
            .solid
            .body
            .classify_points(&[[keyway.x, keyway.y, keyway.z]])
            .unwrap();
        assert_eq!(classes[0].as_ref().unwrap(), &PointClass::Outside);
        // A spur gear does not mesh with a worm, nor a worm with a spur gear.
        for (a, b) in [
            (
                r#""gearType":"worm","teeth":20,"starts":1,"wormDiameter":10,"width":10"#,
                r#""gearType":"spur","teeth":20,"width":5,"mate":{"gear":1}"#,
            ),
            (
                r#""gearType":"spur","teeth":20,"width":5"#,
                r#""gearType":"worm","teeth":20,"starts":1,"wormDiameter":10,"width":10,"mate":{"gear":1}"#,
            ),
        ] {
            let steps = format!("[{},{}]", gear_json(1, a), gear_json(2, b));
            assert!(
                crate::Part::build(serde_json::from_str(&steps).unwrap()).is_err(),
                "{b}"
            );
        }
    }
}
