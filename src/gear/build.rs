//! Gear solids: spur, helical, herringbone and internal gears and racks, swept from exact
//! transverse tooth outlines. Worms and belt pulleys have modules of their own.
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
use solidcore_ops::{Body, BooleanOp, make_cone, make_cylinder};
use solidcore_record::{Plane, Seg2, Vec2};

use super::belt::Belt;
use super::bspline::{BSpline2, fit_cubic};
use super::involute::{ToothForm, inv, tooth_profile};
use super::pulley::Pulley;

/// What kind of toothed part to build.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum GearKind {
    /// External spur gear with an optional centre bore.
    Spur { bore: f64 },
    /// Ring with teeth on its inside, `rim` its outside diameter.
    Internal { rim: f64 },
    /// Straight rack of `form.teeth` teeth along x, `base` its height below the tooth roots.
    Rack { base: f64 },
    /// Straight bevel gear with an optional centre bore, made to mesh with a bevel gear of
    /// `mate_teeth` teeth whose axis meets its own at `shaft_angle` radians. `form` holds the
    /// sizes at the heel (the outer end); the face width runs along the pitch cone.
    Bevel {
        bore: f64,
        mate_teeth: u32,
        shaft_angle: f64,
    },
    /// Worm of `form.teeth` starts and pitch diameter `diameter`, with an optional centre bore
    /// (see [`super::worm`]). `helix` is its signed lead angle.
    Worm { diameter: f64, bore: f64 },
    /// Helical wheel for a worm of `starts` starts and pitch diameter `worm_diameter`, with an
    /// optional centre bore: its `form` is transverse with the worm's axial module and
    /// pressure angle, its `helix` the worm's signed lead angle (the same hand).
    WormWheel {
        bore: f64,
        starts: u32,
        worm_diameter: f64,
    },
    /// Pulley for a timing belt of `form.teeth` teeth (see [`super::pulley`]). Of its `form`
    /// only these and the module, the belt's pitch over pi, count; its `width` is that of the
    /// toothed rim between the flanges.
    Pulley(Pulley),
    /// Timing belt of `form.teeth` teeth around two pulleys (see [`super::belt`]): it has a tooth
    /// at the angle `phase` about the first one.
    Belt(Belt),
}

/// A bevel gear's pitch cone.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BevelCone {
    /// Half the cone's opening angle, radians.
    pub pitch_angle: f64,
    /// From the apex to the heel's pitch circle along the cone, mm.
    pub cone_distance: f64,
    /// The heel's pitch radius, mm.
    pub pitch_radius: f64,
}

impl BevelCone {
    /// Height of the apex above the heel's pitch circle, mm.
    pub fn apex(&self) -> f64 {
        self.cone_distance * self.pitch_angle.cos()
    }
}

/// The pitch cone of a bevel gear with `form`'s teeth meshing with `mate_teeth` at
/// `shaft_angle`.
pub fn bevel_cone(
    form: &ToothForm,
    mate_teeth: u32,
    shaft_angle: f64,
) -> Result<BevelCone, String> {
    if mate_teeth < 4 {
        return Err("The mating bevel gear needs at least 4 teeth.".into());
    }
    if !shaft_angle.is_finite()
        || !(10f64.to_radians()..=170f64.to_radians()).contains(&shaft_angle)
    {
        return Err("The shaft angle must be between 10 and 170 degrees.".into());
    }
    let (pitch_angle, _) = super::involute::bevel_pitch_angles(form.teeth, mate_teeth, shaft_angle);
    if pitch_angle >= 85f64.to_radians() {
        return Err("The pitch cone is too flat: use fewer teeth or a smaller shaft angle.".into());
    }
    let pitch_radius = form.module * f64::from(form.teeth) / 2.0;
    Ok(BevelCone {
        pitch_angle,
        cone_distance: pitch_radius / pitch_angle.sin(),
        pitch_radius,
    })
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
            GearKind::Rack { .. } | GearKind::Bevel { .. } => 0.0,
            GearKind::Worm { .. } => super::worm::twist_rate(&self.form, self.helix),
            _ => 2.0 * self.helix.tan() / (self.form.module * f64::from(self.form.teeth)),
        }
    }

    /// How far the gear reaches along its axis, mm: a bevel gear's face width runs along its
    /// pitch cone, and a pulley's flanges add to its own.
    pub fn length(&self) -> f64 {
        match self.kind {
            GearKind::Pulley(pulley) => {
                let (start, end) = pulley.flange_widths();
                start + self.width + end
            }
            GearKind::Bevel {
                mate_teeth,
                shaft_angle,
                ..
            } => bevel_cone(&self.form, mate_teeth, shaft_angle)
                .map_or(self.width, |cone| self.width * cone.pitch_angle.cos()),
            _ => self.width,
        }
    }
}

/// The largest helix angle, radians (45 degrees).
pub const MAX_HELIX: f64 = std::f64::consts::FRAC_PI_4;

/// Flank splines follow the exact curves to within this fraction of the module.
const FIT: f64 = 1e-4;
const MAX_SPANS: usize = 32;

/// The shape of a centre bore.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Hole {
    /// A plain round bore.
    #[default]
    Round,
    /// A keyway `width` wide cut `depth` past the bore, centred on the gear's +x axis.
    Keyway { width: f64, depth: f64 },
    /// A flat `depth` in from the bore on the gear's +x side, for a D-shaped shaft.
    Flat { depth: f64 },
}

/// How far from the axis a bore of `diameter` shaped `hole` reaches, mm, or why the hole
/// cannot be made.
pub fn hole_reach(diameter: f64, hole: Hole) -> Result<f64, String> {
    let r = diameter / 2.0;
    match hole {
        Hole::Round => Ok(r),
        Hole::Keyway { width, depth } => {
            if !width.is_finite() || width <= 0.0 || width >= diameter {
                return Err("The keyway must be narrower than the bore.".into());
            }
            if !depth.is_finite() || depth <= 0.0 {
                return Err("The keyway depth must be positive.".into());
            }
            Ok((r + depth).hypot(width / 2.0))
        }
        Hole::Flat { depth } => {
            if !depth.is_finite() || depth <= 0.0 || depth >= r {
                return Err("The flat's depth must be between 0 and the bore's radius.".into());
            }
            Ok(r)
        }
    }
}

/// The solid a bore of `diameter` shaped `hole` cuts, from z = `from` up `length`.
pub fn bore_tool(diameter: f64, hole: Hole, from: f64, length: f64) -> Result<Body, String> {
    let r = diameter / 2.0;
    let curves = match hole {
        Hole::Round => {
            return make_cylinder([0.0, 0.0, from], r, length)
                .map_err(|error| format!("Bore: {error}"));
        }
        Hole::Keyway { width, depth } => {
            let h = width / 2.0;
            let x = (r * r - h * h).sqrt();
            let a = (h / r).asin();
            vec![
                line([x, -h], [r + depth, -h]),
                line([r + depth, -h], [r + depth, h]),
                line([r + depth, h], [x, h]),
                arc(r, a, TAU - a),
            ]
        }
        Hole::Flat { depth } => {
            let x = r - depth;
            let a = (x / r).acos();
            let h = r * a.sin();
            vec![arc(r, a, TAU - a), line([x, -h], [x, h])]
        }
    };
    let body = extrude(
        &curves,
        [0.0, 0.0, 1.0],
        length,
        0.0,
        DraftCorner::Curvature,
        true,
    )
    .map_err(|error| format!("Bore: {error}"))?;
    moved(body, [0.0, 0.0, from])
}

/// The gear's solid.
pub fn build(spec: &GearSpec) -> Result<Body, String> {
    build_with(spec, Hole::Round, 0.0)
}

/// The gear's solid, its bore (if it has one) shaped `hole`, and its teeth's tips chamfered
/// `chamfer` mm at 45 degrees on both faces (none for 0; bevel gears, racks, pulleys and belts take none).
pub fn build_with(spec: &GearSpec, hole: Hole, chamfer: f64) -> Result<Body, String> {
    let body = body_with(spec, hole)?;
    if matches!(
        spec.kind,
        GearKind::Bevel { .. } | GearKind::Rack { .. } | GearKind::Pulley(_) | GearKind::Belt(_)
    ) {
        return Ok(body);
    }
    if !chamfer.is_finite() || chamfer < 0.0 {
        return Err("The chamfer must be nonnegative.".into());
    }
    if chamfer == 0.0 {
        return Ok(body);
    }
    let m = spec.form.module;
    if chamfer > spec.form.addendum * m + 1e-9 {
        return Err(format!(
            "The chamfer must be at most the addendum, {:.2} mm.",
            spec.form.addendum * m
        ));
    }
    if 2.0 * chamfer >= spec.width {
        return Err("The chamfers must leave some face width between them.".into());
    }
    let (length, over) = (spec.width, m);
    let height = length + 2.0 * over;
    let clip = |body: Body, tool: Body, op: BooleanOp| -> Result<Body, String> {
        boolean(body, tool, op)
            .map_err(|error| format!("Chamfer the teeth: {error}"))?
            .ok_or_else(|| "The chamfer leaves no material.".to_string())
    };
    let cone = |z: f64, base: f64, top: f64, h: f64| {
        make_cone([0.0, 0.0, z], base, top, h).map_err(|error| format!("Chamfer: {error}"))
    };
    if let GearKind::Internal { .. } = spec.kind {
        // Open the tips' circle into a cone at each face.
        let (tip, _) = internal_radii(&spec.form);
        let wide = tip + chamfer + over;
        let narrow = tip - over;
        let h = chamfer + 2.0 * over;
        let body = clip(body, cone(-over, wide, narrow, h)?, BooleanOp::Subtract)?;
        return clip(
            body,
            cone(length - chamfer - over, narrow, wide, h)?,
            BooleanOp::Subtract,
        );
    }
    // Keep what lies inside a cone narrowing toward each face.
    let tip = match spec.kind {
        GearKind::Worm { diameter, .. } => super::worm::worm_radii(&spec.form, diameter).tip,
        _ => spec.form.circles().tip,
    };
    let narrow = tip - chamfer - over;
    let wide = narrow + height;
    let body = clip(
        body,
        cone(-over, narrow, wide, height)?,
        BooleanOp::Intersect,
    )?;
    clip(
        body,
        cone(-over, wide, narrow, height)?,
        BooleanOp::Intersect,
    )
}

fn body_with(spec: &GearSpec, hole: Hole) -> Result<Body, String> {
    let m = spec.form.module;
    if !spec.width.is_finite() || spec.width <= 0.0 {
        return Err("The face width must be positive.".into());
    }
    if !spec.helix.is_finite() || spec.helix.abs() > MAX_HELIX + 1e-12 {
        return Err("The helix angle must be between -45 and 45 degrees.".into());
    }
    if let GearKind::Worm { .. } = spec.kind {
        return super::worm::body(spec, hole);
    }
    if let GearKind::Pulley(_) = spec.kind {
        return super::pulley::body(spec, hole);
    }
    if let GearKind::Belt(_) = spec.kind {
        return super::belt::body(spec);
    }
    let straight = spec.helix.abs() < 1e-12;
    if !straight && matches!(spec.kind, GearKind::Bevel { .. }) {
        return Err("Bevel gears have straight teeth.".into());
    }
    if let GearKind::WormWheel {
        starts,
        worm_diameter,
        ..
    } = spec.kind
    {
        let lead = super::worm::lead_angle(starts, m, worm_diameter);
        if (spec.helix.abs() - lead).abs() > 1e-9 {
            return Err("A worm wheel's helix must be its worm's lead angle.".into());
        }
    }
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
        GearKind::Spur { bore } | GearKind::WormWheel { bore, .. } => {
            let body = solid(&spur_outline(&spec.form, spec.phase)?)?;
            if !bore.is_finite() || bore < 0.0 {
                return Err("The bore diameter must be nonnegative.".into());
            }
            if bore == 0.0 {
                return Ok(body);
            }
            let root = spec.form.circles().root;
            if hole_reach(bore, hole)? > root - m {
                return Err(
                    "The bore must leave at least one module of material under the teeth.".into(),
                );
            }
            cut(body, bore_tool(bore, hole, -over, spec.width + 2.0 * over)?)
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
        GearKind::Bevel {
            bore,
            mate_teeth,
            shaft_angle,
        } => {
            let cone = bevel_cone(&spec.form, mate_teeth, shaft_angle)?;
            if spec.width > cone.cone_distance / 2.0 {
                return Err(format!(
                    "The face width must be at most half the cone distance, {:.2} mm.",
                    cone.cone_distance / 2.0
                ));
            }
            if !bore.is_finite() || bore < 0.0 {
                return Err("The bore diameter must be nonnegative.".into());
            }
            bevel_body(&spec.form, &cone, spec.width, bore, hole, spec.phase)
        }
        GearKind::Worm { .. } | GearKind::Pulley(_) | GearKind::Belt(_) => {
            unreachable!("worms, pulleys and belts are built above")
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

pub(super) fn moved(body: Body, by: [f64; 3]) -> Result<Body, String> {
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

/// Height above the heel's pitch plane of the back cone at `rho` (mm along its element from
/// its apex, as in the development).
fn back_cone_height(cone: &BevelCone, rho: f64) -> f64 {
    let (sin, cos) = cone.pitch_angle.sin_cos();
    -cone.pitch_radius * sin / cos + rho * sin
}

/// A point of a bevel gear's tooth, given in the development of its back cone (Tredgold:
/// the equivalent spur gear, tooth 0 on +x), carried along the ray from the apex into the
/// plane z = `level`.
fn back_cone_to_plane(cone: &BevelCone, p: [f64; 2], level: f64) -> [f64; 2] {
    let cos = cone.pitch_angle.cos();
    let rho = p[0].hypot(p[1]);
    let angle = p[1].atan2(p[0]) / cos;
    // On the back cone: its apex sits on the axis at -r tan(delta), its elements leave the
    // axis at the pitch angle's complement.
    let radius = rho * cos;
    let apex = cone.apex();
    let r = radius * (apex - level) / (apex - back_cone_height(cone, rho));
    [r * angle.cos(), r * angle.sin()]
}

/// The closed outline, counter-clockwise, where the plane z = `level` cuts the cones of a
/// bevel gear's teeth, and its root radius there.
pub fn bevel_outline(
    form: &ToothForm,
    cone: &BevelCone,
    phase: f64,
    level: f64,
) -> Result<(Vec<Curve>, f64), String> {
    let equivalent = bevel_equivalent(form, cone);
    let profile = tooth_profile(&equivalent)?;
    let section = |points: &[[f64; 2]]| {
        points
            .iter()
            .map(|&p| back_cone_to_plane(cone, p, level))
            .collect::<Vec<_>>()
    };
    let fillet = fit(&section(&profile.fillet), form.module)?;
    let involute = fit(&section(&profile.involute), form.module)?;
    let radius = |rho: f64| back_cone_to_plane(cone, [rho, 0.0], level)[0];
    let (tip, root) = (radius(profile.circles.tip), radius(profile.circles.root));
    let cos = cone.pitch_angle.cos();
    let (tip_half, root_half) = (profile.tip_half_angle / cos, profile.root_half_angle / cos);
    let z = form.teeth;
    let step = TAU / f64::from(z);
    let mut curves = Vec::with_capacity(z as usize * 6);
    for i in 0..z {
        let a = phase + step * f64::from(i);
        let lower = |p: [f64; 2]| rotate(p, a);
        let upper = |p: [f64; 2]| rotate([p[0], -p[1]], a);
        curves.push(nurbs(&fillet, lower, false));
        curves.push(nurbs(&involute, lower, false));
        curves.push(arc(tip, a - tip_half, a + tip_half));
        curves.push(nurbs(&involute, upper, true));
        curves.push(nurbs(&fillet, upper, true));
        if root_half > 1e-12 {
            let space = a + step / 2.0;
            curves.push(arc(root, space - root_half, space + root_half));
        }
    }
    Ok((curves, root))
}

/// Tredgold's equivalent spur gear of a bevel gear, on its back cone.
fn bevel_equivalent(form: &ToothForm, cone: &BevelCone) -> ToothForm {
    ToothForm {
        virtual_teeth: Some(f64::from(form.teeth) / cone.pitch_angle.cos()),
        ..*form
    }
}

/// A straight bevel gear: its teeth are cones from the apex through the Tredgold profile on
/// the back cone, from the heel (the back cone) to the toe (the back cone scaled toward the
/// apex by the face width).
fn bevel_body(
    form: &ToothForm,
    cone: &BevelCone,
    width: f64,
    bore: f64,
    hole: Hole,
    phase: f64,
) -> Result<Body, String> {
    let m = form.module;
    let apex = cone.apex();
    let circles = bevel_equivalent(form, cone).circles();
    let scale = 1.0 - width / cone.cone_distance;
    // The teeth run between planes past the lowest heel root and the highest toe tip.
    let low = back_cone_height(cone, circles.root) - 0.5 * m;
    let high = apex - scale * (apex - back_cone_height(cone, circles.tip)) + 0.5 * m * scale;
    if high >= apex {
        return Err("The face width reaches the apex.".into());
    }
    let (curves, _) = bevel_outline(form, cone, phase, low)?;
    let laws = ControlledSweep {
        orientation: Orientation::Parallel,
        twist: 0.0,
        end_scale: (apex - high) / (apex - low),
        rails: Vec::new(),
        rail_fit: RailFit::Scale,
    };
    let path = [Piece::Line {
        a: [0.0, 0.0, low],
        b: [0.0, 0.0, high],
    }];
    // The sweep lays the outline where the path starts: draw it there.
    let curves = curves
        .into_iter()
        .map(|curve| lifted(curve, low))
        .collect::<Vec<_>>();
    let teeth = sweep_controlled(&curves, [0.0, 0.0, 1.0], &path, &laws)
        .map(|(body, _)| body)
        .map_err(|error| format!("Sweep bevel teeth: {error}"))?;
    // Keep what lies above the back cone and below the toe's cone, the back cone scaled.
    let (sin, cos) = cone.pitch_angle.sin_cos();
    let back_apex = -cone.pitch_radius * sin / cos;
    let solid_above = |from: f64, k: f64| -> Result<Body, String> {
        // The cone opening from `from` (scaled by `k` about the apex), cut off below `low`
        // and above the apex.
        let tip = apex - k * (apex - back_apex);
        let base = (low - m).max(tip + 1e-3 * m).max(from);
        let slope = cos / sin;
        let height = apex + m - base;
        make_cone(
            [0.0, 0.0, base],
            (base - tip) * slope,
            (base + height - tip) * slope,
            height,
        )
        .map_err(|error| format!("Bevel cone: {error}"))
    };
    let back = solid_above(f64::NEG_INFINITY, 1.0)?;
    let body = boolean(teeth, back, BooleanOp::Intersect)
        .map_err(|error| format!("Trim bevel heel: {error}"))?
        .ok_or_else(|| "The bevel gear has no material left.".to_string())?;
    // The toe's cone trims the teeth only: inside their roots the hub ends flat, level with
    // where the toe meets the root cone, so no tooth space notches its edge.
    let toe = solid_above(f64::NEG_INFINITY, scale)?;
    let hub = circles.root * cos * scale - 0.25 * m * scale;
    let hub_top = bevel_hub_top(cone, &circles, scale);
    let core = make_cylinder([0.0, 0.0, low - 2.0 * m], hub, hub_top - low + 2.0 * m)
        .map_err(|error| format!("Bevel hub: {error}"))?;
    let toe = boolean(toe, core, BooleanOp::Subtract)
        .map_err(|error| format!("Bevel toe: {error}"))?
        .ok_or_else(|| "The bevel toe has no material.".to_string())?;
    let body = boolean(body, toe, BooleanOp::Subtract)
        .map_err(|error| format!("Trim bevel toe: {error}"))?
        .ok_or_else(|| "The bevel gear has no material left.".to_string())?;
    if bore == 0.0 {
        return Ok(body);
    }
    // The bore must clear the toe's roots.
    let toe_root = (circles.root * cos) * scale;
    if hole_reach(bore, hole)? > toe_root - m * scale {
        return Err("The bore must leave at least one module of material under the teeth.".into());
    }
    let hole = bore_tool(bore, hole, low - m, high - low + 2.0 * m)?;
    boolean(body, hole, BooleanOp::Subtract)
        .map_err(|error| format!("Cut gear: {error}"))?
        .ok_or_else(|| "The gear has no material left.".to_string())
}

/// Height of a bevel gear's flat hub face: where its toe meets the root cone.
fn bevel_hub_top(cone: &BevelCone, circles: &super::involute::Circles, scale: f64) -> f64 {
    let apex = cone.apex();
    apex - scale * (apex - back_cone_height(cone, circles.root))
}

/// `curve`, drawn in the plane z = 0, moved up to z = `level`.
fn lifted(curve: Curve, level: f64) -> Curve {
    match curve {
        Curve::Line { start, end } => Curve::Line {
            start: [start[0], start[1], level],
            end: [end[0], end[1], level],
        },
        Curve::Arc {
            center,
            axis,
            reference,
            radius,
            start,
            end,
        } => Curve::Arc {
            center: [center[0], center[1], level],
            axis,
            reference,
            radius,
            start,
            end,
        },
        Curve::Nurbs {
            degree,
            points,
            knots,
        } => Curve::Nurbs {
            degree,
            points: points
                .into_iter()
                .map(|p| [p[0], p[1], level * p[3], p[3]])
                .collect(),
            knots,
        },
    }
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
    fn bore_takes_a_keyway_or_a_flat() {
        crate::model::enable_kernel_fixes();
        let mut form = ToothForm::standard(1.5, 20);
        form.backlash = 0.15;
        let spec = GearSpec {
            kind: GearKind::Spur { bore: 8.0 },
            form,
            width: 5.0,
            phase: 0.0,
            helix: 0.0,
            herringbone: false,
        };
        let at = |x: f64, y: f64| [x, y, 2.5];
        let keyed = build_with(
            &spec,
            Hole::Keyway {
                width: 2.0,
                depth: 1.5,
            },
            0.0,
        )
        .unwrap();
        let classes = keyed
            .classify_points(&[
                at(4.0 + 1.4, 0.0),
                at(4.0 + 1.4, 1.2),
                at(-4.2, 0.0),
                at(-3.9, 0.0),
            ])
            .unwrap();
        let got: Vec<_> = classes
            .iter()
            .map(|c| c.as_ref().unwrap() == &PointClass::Inside)
            .collect();
        assert_eq!(got, [false, true, true, false]);
        let flat = build_with(&spec, Hole::Flat { depth: 0.5 }, 0.0).unwrap();
        let classes = flat
            .classify_points(&[at(3.7, 0.0), at(3.3, 0.0), at(0.0, 3.9), at(-3.9, 0.0)])
            .unwrap();
        let got: Vec<_> = classes
            .iter()
            .map(|c| c.as_ref().unwrap() == &PointClass::Inside)
            .collect();
        assert_eq!(got, [true, false, false, false]);
        // A keyway must leave a module under the teeth, and fit the bore.
        let root = spec.form.circles().root;
        let deep = Hole::Keyway {
            width: 2.0,
            depth: root - 1.5 - 4.0 + 0.1,
        };
        assert!(build_with(&spec, deep, 0.0).is_err());
        assert!(
            hole_reach(
                8.0,
                Hole::Keyway {
                    width: 8.0,
                    depth: 1.0
                }
            )
            .is_err()
        );
        assert!(hole_reach(8.0, Hole::Flat { depth: 4.0 }).is_err());
        // A bevel gear takes one too.
        let mut bored = bevel(16, 24, FRAC_PI_2, 5.0, 0.0);
        bored.kind = GearKind::Bevel {
            bore: 5.0,
            mate_teeth: 24,
            shaft_angle: FRAC_PI_2,
        };
        build_with(&bored, Hole::Flat { depth: 0.5 }, 0.0).unwrap();
    }

    #[test]
    fn teeth_tips_take_a_chamfer_on_both_faces() {
        crate::model::enable_kernel_fixes();
        let mut form = ToothForm::standard(2.0, 20);
        form.backlash = 0.15;
        let at = |r: f64, z: f64| [r, 0.0, z];
        let inside = |body: &Body, points: &[[f64; 3]]| -> Vec<bool> {
            body.classify_points(points)
                .unwrap()
                .iter()
                .map(|c| c.as_ref().unwrap() == &PointClass::Inside)
                .collect()
        };
        // Tooth 0 stands on +x: its tip corner is gone at both faces, its middle stays.
        for (helix, herringbone) in [(0.0, false), (0.3, true)] {
            let spec = helical(GearKind::Spur { bore: 0.0 }, form, 8.0, helix, herringbone);
            let tip = spec.form.circles().tip;
            let body = build_with(&spec, Hole::Round, 1.0).unwrap();
            let turn = spec.twist_rate() * 4.0;
            let middle = [(tip - 0.1) * turn.cos(), (tip - 0.1) * turn.sin(), 4.0];
            let got = inside(
                &body,
                &[
                    at(tip - 0.3, 0.2),
                    at(tip - 0.3, 7.8),
                    at(tip - 1.5, 0.2),
                    middle,
                ],
            );
            assert_eq!(got, [false, false, true, true], "helix {helix}");
        }
        // An internal gear's tips open out at each face.
        let ring = GearSpec {
            kind: GearKind::Internal { rim: 100.0 },
            form: ToothForm { teeth: 40, ..form },
            width: 6.0,
            phase: 0.0,
            helix: 0.0,
            herringbone: false,
        };
        let (tip, _) = internal_radii(&ring.form);
        // Tooth 0's middle is half a pitch round from space 0 on +x.
        let a = PI / 40.0;
        let p = |r: f64, z: f64| [r * a.cos(), r * a.sin(), z];
        let body = build_with(&ring, Hole::Round, 1.0).unwrap();
        assert_eq!(
            inside(
                &body,
                &[
                    p(tip + 0.3, 0.2),
                    p(tip + 0.3, 5.8),
                    p(tip + 0.3, 3.0),
                    p(tip + 1.5, 0.2)
                ]
            ),
            [false, false, true, true]
        );
        // Too large a chamfer is refused; a rack ignores it.
        let spur = helical(GearKind::Spur { bore: 0.0 }, form, 8.0, 0.0, false);
        assert!(build_with(&spur, Hole::Round, 2.5).is_err());
        assert!(build_with(&GearSpec { width: 1.5, ..spur }, Hole::Round, 1.0).is_err());
    }

    #[test]
    fn inch_gears_take_their_module_from_the_diametral_pitch() {
        crate::model::enable_kernel_fixes();
        let steps = format!(
            "[{},{}]",
            gear_json(
                1,
                r#""gearType":"spur","teeth":32,"width":4,
                   "pitchType":"diametral_pitch","diametralPitch":32"#
            ),
            gear_json(
                2,
                r#""gearType":"spur","teeth":16,"width":4,"mate":{"gear":1,"position":0}"#
            ),
        );
        let part = crate::Part::build(serde_json::from_str(&steps).unwrap()).unwrap();
        let (first, second) = (part.gears[&1], part.gears[&2]);
        assert!((first.spec.form.module - 25.4 / 32.0).abs() < 1e-12);
        assert!((second.spec.form.module - 25.4 / 32.0).abs() < 1e-12);
        // An inch and half an inch of pitch diameter: 0.75 in apart.
        let d = second.frame.origin - first.frame.origin;
        assert!((crate::timeline::dot(d, d).sqrt() - 0.75 * 25.4).abs() < 1e-9);
    }

    #[test]
    fn spur_gears_build_at_every_small_tooth_count() {
        // Near the undercut limit the fillet meets the involute at the base circle.
        crate::model::enable_kernel_fixes();
        for clearance in [0.25, 0.3] {
            for z in 6..=40 {
                let mut form = ToothForm::standard(1.0, z);
                form.backlash = 0.1;
                form.clearance = clearance;
                let spec = helical(GearKind::Spur { bore: 0.0 }, form, 2.0, 0.0, false);
                assert!(build(&spec).is_ok(), "{z} teeth, clearance {clearance}");
            }
        }
        for z in 12..=18 {
            let mut form = ToothForm::standard(1.0, z);
            form.backlash = 0.15;
            form.clearance = 0.3;
            let spec = helical(GearKind::Spur { bore: 0.0 }, form, 2.0, 0.35, false);
            assert!(build(&spec).is_ok(), "{z} helical teeth");
        }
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

    /// The face roles a gear part's edges are keyed by.
    fn edge_roles(part: &crate::Part, body: u64) -> std::collections::HashSet<String> {
        let body = part.body(body).unwrap();
        let (record, _) = body.solid.body.to_record().unwrap();
        body.edge_keys(&record)
            .into_iter()
            .flatten()
            .filter_map(|key| match key {
                crate::timeline::EdgeKey::Faces { faces } => Some(faces),
                _ => None,
            })
            .flat_map(|faces| faces.map(|face| face.role))
            .collect()
    }

    #[test]
    fn gear_faces_are_named_by_tooth_and_a_fillet_outlives_new_parameters() {
        crate::model::enable_kernel_fixes();
        let gear = |extra: &str| {
            gear_json(
                1,
                &format!(
                    r#""gearType":"spur","width":6,"bore":6,"boreType":"keyway","keyWidth":2,"keyDepth":1,{extra}"#
                ),
            )
        };
        let part = crate::Part::build(
            serde_json::from_str(&format!("[{}]", gear(r#""teeth":20"#))).unwrap(),
        )
        .unwrap();
        let roles = edge_roles(&part, 1);
        for role in [
            "start",
            "end",
            "tooth0:tip",
            "tooth19:tip",
            "tooth3:flank:ccw",
            "tooth3:flank:cw",
            "tooth3:fillet:ccw",
            "space19:root",
            "bore",
            "bore:key:ccw",
            "bore:key:cw",
            "bore:key:bottom",
        ] {
            assert!(roles.contains(role), "{role} missing from {roles:?}");
        }
        // Every tooth face is named: 20 tips, 40 flanks, 40 fillets and 20 root lands.
        assert_eq!(
            roles
                .iter()
                .filter(|role| role.starts_with("tooth"))
                .count(),
            100,
            "{roles:?}"
        );
        assert_eq!(
            roles
                .iter()
                .filter(|role| role.starts_with("space"))
                .count(),
            20,
            "{roles:?}"
        );

        // A fillet on tooth 3's tip edge and on the keyway's bottom edges keeps them through
        // a new module and tooth count.
        let fillet = r#"{"kind":"fillet","id":2,"edges":[
            {"body":1,"edge":{"faces":[{"feature":1,"role":"end"},{"feature":1,"role":"tooth3:tip"}]}},
            {"body":1,"edge":{"faces":[{"feature":1,"role":"bore:key:bottom"},{"feature":1,"role":"bore:key:ccw"}]}}
          ],"parameters":{"type":"constant","radius":0.2},"tangentChain":false}"#;
        for (module, extra) in [
            (1.0, r#""teeth":20"#),
            (1.25, r#""teeth":27"#),
            (1.0, r#""teeth":16"#),
        ] {
            let gear = gear(extra).replace(r#""module":1,"#, &format!(r#""module":{module},"#));
            let part =
                crate::Part::build(serde_json::from_str(&format!("[{gear},{fillet}]")).unwrap())
                    .unwrap();
            assert!(
                part.blocked_fillets.is_empty(),
                "{extra}: the fillet lost its edges"
            );
            assert!(
                part.body(1)
                    .unwrap()
                    .solid
                    .body
                    .is_manifold_solid()
                    .unwrap(),
                "{extra}"
            );
        }
    }

    #[test]
    fn double_helical_and_internal_gear_faces_are_named() {
        crate::model::enable_kernel_fixes();
        let steps = format!(
            "[{},{}]",
            gear_json(
                1,
                r#""gearType":"herringbone","teeth":18,"width":8,"helix":20,"hand":"right","chamfer":0.3"#
            ),
            gear_json(2, r#""gearType":"internal","teeth":40,"width":5,"rim":50"#)
                .replace(r#""point":[0,0,0]"#, r#""point":[100,0,0]"#),
        );
        let part = crate::Part::build(serde_json::from_str(&steps).unwrap()).unwrap();
        let roles = edge_roles(&part, 1);
        for role in [
            "tooth5:flank:ccw:lower",
            "tooth5:flank:ccw:upper",
            "tooth5:chamfer:start",
            "tooth17:chamfer:end",
        ] {
            assert!(roles.contains(role), "{role} missing from {roles:?}");
        }
        let roles = edge_roles(&part, 2);
        for role in ["rim", "tooth0:tip", "tooth39:flank:cw", "space0:root"] {
            assert!(roles.contains(role), "{role} missing from {roles:?}");
        }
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

    fn bevel(teeth: u32, mate_teeth: u32, shaft: f64, width: f64, phase: f64) -> GearSpec {
        GearSpec {
            kind: GearKind::Bevel {
                bore: 0.0,
                mate_teeth,
                shaft_angle: shaft.to_radians(),
            },
            form: ToothForm::standard(2.0, teeth),
            width,
            phase,
            helix: 0.0,
            herringbone: false,
        }
    }

    #[test]
    fn bevel_gear_tapers_to_its_apex() {
        crate::model::enable_kernel_fixes();
        let spec = bevel(20, 30, 90.0, 10.0, 0.0);
        let cone = bevel_cone(&spec.form, 30, FRAC_PI_2).unwrap();
        assert!((cone.pitch_angle - (20.0f64 / 30.0).atan()).abs() < 1e-12);
        assert!((cone.cone_distance - 20.0f64.hypot(30.0)).abs() < 1e-9);
        let body = build(&spec).unwrap();
        // The heel is the back cone: across it at the tooth's tip, material only on the apex
        // side; the toe is the back cone scaled toward the apex by the face width.
        let (sin, cos) = cone.pitch_angle.sin_cos();
        let tip = bevel_equivalent(&spec.form, &cone).circles().tip - 0.05;
        let on_back = |rho: f64, off: f64| {
            // `off` mm along the pitch element, toward the apex for positive `off`.
            [
                rho * cos - off * sin,
                0.0,
                back_cone_height(&cone, rho) + off * cos,
            ]
        };
        let s = 1.0 - 10.0 / cone.cone_distance;
        let apex = cone.apex();
        let at_toe = |p: [f64; 3]| [p[0] * s, p[1] * s, apex - s * (apex - p[2])];
        let classes: Vec<_> = body
            .classify_points(&[
                on_back(tip, 0.05),
                on_back(tip, -0.05),
                at_toe(on_back(tip, -0.05)),
                at_toe(on_back(tip, 0.05)),
            ])
            .unwrap()
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            classes,
            [
                PointClass::Inside,
                PointClass::Outside,
                PointClass::Inside,
                PointClass::Outside
            ]
        );
        // Near the axis the hub runs up to where the toe meets the root cone, and ends flat.
        let top = bevel_hub_top(&cone, &bevel_equivalent(&spec.form, &cone).circles(), s);
        let hub: Vec<_> = body
            .classify_points(&[[3.5, 0.0, top - 0.05], [3.5, 0.0, top + 0.05]])
            .unwrap()
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(hub, [PointClass::Inside, PointClass::Outside]);
        // At least the frustum of the root cone over the face, at most the blank's cylinder.
        let volume = body.volume(1e-7).unwrap();
        let length = 10.0 * cone.pitch_angle.cos();
        let c = bevel_equivalent(&spec.form, &cone).circles();
        let frustum = PI * (c.root * cos).powi(2) * length * (1.0 + s + s * s) / 3.0;
        let blank = PI * (c.tip * cos).powi(2) * (length + 2.0 * 2.0);
        assert!(volume > frustum && volume < blank, "{volume}");
        let step = crate::model::write_step(&[("Bevel", &body)], "Bevel").unwrap();
        assert!(step.contains("MANIFOLD_SOLID_BREP"));
        // On the heel the pitch circle crosses tooth 0 and the space beside it; up the face,
        // the same points along the cone element.
        let r = cone.pitch_radius;
        let half = PI / 20.0;
        let up = |p: [f64; 3], t: f64| {
            let apex = cone.apex();
            [p[0] * (1.0 - t), p[1] * (1.0 - t), p[2] + (apex - p[2]) * t]
        };
        let tooth = [r, 0.0, 0.01];
        let space = [r * half.cos(), r * half.sin(), 0.01];
        let t = 0.9 * 10.0 / cone.cone_distance;
        let classes: Vec<_> = body
            .classify_points(&[tooth, space, up(tooth, t), up(space, t)])
            .unwrap()
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            classes,
            [
                PointClass::Inside,
                PointClass::Outside,
                PointClass::Inside,
                PointClass::Outside
            ]
        );
        crate::model::mesh_body(&body).unwrap();
        // Tooth thickness on the heel's pitch circle is the equivalent spur gear's.
        let thickness = |angle: f64| {
            body.classify_points(&[[r * angle.cos(), r * angle.sin(), 1e-3]])
                .unwrap()[0]
                .as_ref()
                .unwrap()
                == &PointClass::Inside
        };
        let half_tooth = PI * 2.0 / 2.0 / 2.0 / r;
        assert!(thickness(half_tooth * 0.98) && !thickness(half_tooth * 1.05));
        // Width and shaft limits.
        assert!(build(&bevel(20, 30, 90.0, 20.0, 0.0)).is_err());
        assert!(build(&bevel(20, 30, 5.0, 5.0, 0.0)).is_err());
        assert!(build(&GearSpec { helix: 0.2, ..spec }).is_err());
    }

    #[test]
    fn bevel_gears_mesh_at_any_shaft_angle() {
        crate::model::enable_kernel_fixes();
        for (shaft, at, phase) in [(90.0, 0.0, 0.0), (60.0, 1.0, 0.13), (110.0, -2.0, 0.4)] {
            let (z1, z2) = (14, 23);
            let pinion = GearSpec {
                form: ToothForm {
                    backlash: 0.05,
                    ..ToothForm::standard(2.0, z1)
                },
                ..bevel(z1, z2, shaft, 6.0, phase)
            };
            let wheel = GearSpec {
                form: ToothForm {
                    backlash: 0.05,
                    ..ToothForm::standard(2.0, z2)
                },
                ..bevel(z2, z1, shaft, 6.0, 0.0)
            };
            let place = crate::gear::mesh::place_bevel(&pinion, &wheel, at).unwrap();
            let placed = |phase: f64| {
                let body = build(&GearSpec { phase, ..wheel }).unwrap();
                let (x, y) = (place.x, place.y);
                let z = [
                    x[1] * y[2] - x[2] * y[1],
                    x[2] * y[0] - x[0] * y[2],
                    x[0] * y[1] - x[1] * y[0],
                ];
                let o = place.origin;
                body.transform(&[
                    [x[0], x[1], x[2], 0.0],
                    [y[0], y[1], y[2], 0.0],
                    [z[0], z[1], z[2], 0.0],
                    [o[0], o[1], o[2], 1.0],
                ])
                .unwrap();
                body
            };
            // Points packed around the shared pitch element, from heel to toe: how many lie in
            // both gears. (The two trimmed cones of a pair meet along a circle, which the
            // kernel's intersection does not always close.)
            let a = build(&pinion).unwrap();
            let cone = bevel_cone(&pinion.form, z2, shaft.to_radians()).unwrap();
            let (sin, cos) = cone.pitch_angle.sin_cos();
            let (u, v) = (at.cos(), at.sin());
            let element = [sin * u, sin * v, -cos];
            let across = [-v, u, 0.0];
            let normal = [cos * u, cos * v, sin];
            let samples: Vec<[f64; 3]> = (0..6)
                .flat_map(|i| (0..17).flat_map(move |j| (0..7).map(move |k| (i, j, k))))
                .map(|(i, j, k)| {
                    let t = cone.cone_distance - 6.0 * (f64::from(i) + 0.5) / 6.0;
                    let w = -3.0 + 6.0 * f64::from(j) / 16.0;
                    let h = -2.0 + 4.0 * f64::from(k) / 6.0;
                    let apex = cone.apex();
                    [
                        element[0] * t + across[0] * w + normal[0] * h,
                        element[1] * t + across[1] * w + normal[1] * h,
                        apex + element[2] * t + across[2] * w + normal[2] * h,
                    ]
                })
                .collect();
            let first: Vec<bool> = a
                .classify_points(&samples)
                .unwrap()
                .into_iter()
                .map(|c| c.unwrap() == PointClass::Inside)
                .collect();
            let overlap = |phase: f64| {
                placed(phase)
                    .classify_points(&samples)
                    .unwrap()
                    .into_iter()
                    .zip(&first)
                    .filter(|(c, inside)| **inside && c.as_ref().unwrap() == &PointClass::Inside)
                    .count() as f64
            };
            assert!(
                first.iter().filter(|x| **x).count() > 50,
                "the samples reach the teeth"
            );
            let fit = overlap(place.phase);
            assert!(fit == 0.0, "shaft {shaft}: {fit} points in both gears");
            // Half a pitch off, the teeth run into each other: the cones really touch.
            let clash = overlap(place.phase + PI / f64::from(z2));
            assert!(clash > 1.0, "shaft {shaft}: clash {clash}");
        }
    }

    #[test]
    fn bevel_gears_mesh_through_the_part() {
        crate::model::enable_kernel_fixes();
        let steps = format!(
            "[{},{}]",
            gear_json(
                1,
                r#""gearType":"bevel","teeth":16,"mateTeeth":24,"shaftAngle":90,"width":5,"bore":4"#
            ),
            gear_json(
                2,
                r#""gearType":"bevel","teeth":20,"width":5,"mateTeeth":3,"shaftAngle":45,
                   "mate":{"gear":1,"position":90}"#
            ),
        );
        let part = crate::Part::build(serde_json::from_str(&steps).unwrap()).unwrap();
        let (pinion, wheel) = (part.gears[&1], part.gears[&2]);
        // The wheel stands on the pinion's apex with its axis square to the pinion's.
        let cone = bevel_cone(&wheel.spec.form, 16, FRAC_PI_2).unwrap();
        let normal = |f: Plane| {
            let n = crate::timeline::cross(f.x, f.y);
            [n.x, n.y, n.z]
        };
        let (n1, n2) = (normal(pinion.frame), normal(wheel.frame));
        assert!((n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2]).abs() < 1e-12);
        let apex =
            wheel.frame.origin + crate::timeline::cross(wheel.frame.x, wheel.frame.y) * cone.apex();
        assert!(apex.x.abs() < 1e-9 && apex.y.abs() < 1e-9);
        // Module 1: the pinion's pitch radius is 8 and its apex 8 cot(delta) = 12 above it.
        assert!((apex.z - 12.0).abs() < 1e-9, "{}", apex.z);
        let body = |id| part.body(id).unwrap().solid.body.copy().unwrap();
        let overlap = boolean(body(1), body(2), BooleanOp::Intersect)
            .unwrap()
            .map_or(0.0, |b| b.volume(1e-6).unwrap_or(0.0));
        assert!(overlap < 1e-4, "{overlap}");
        // The wheel has the teeth the pinion was made for, whatever its own field says.
        assert_eq!(wheel.spec.form.teeth, 24);
        // A bevel gear does not mesh with a spur gear.
        for extra in [r#""gearType":"spur","teeth":24,"width":5,"mate":{"gear":1}"#] {
            let steps = format!(
                "[{},{}]",
                gear_json(
                    1,
                    r#""gearType":"bevel","teeth":16,"mateTeeth":24,"width":5"#
                ),
                gear_json(2, extra)
            );
            assert!(
                crate::Part::build(serde_json::from_str(&steps).unwrap()).is_err(),
                "{extra}"
            );
        }
    }
}

#[cfg(test)]
mod export_tests {
    use super::*;

    /// The largest distance from a mesh edge between two outline points to the outline itself.
    fn mesh_deviation(m: f64, teeth: u32) -> (f64, usize) {
        crate::model::enable_kernel_fixes();
        let form = ToothForm::standard(m, teeth);
        let body = build(&GearSpec {
            kind: GearKind::Spur { bore: 0.0 },
            form,
            width: 2.0,
            phase: 0.0,
            helix: 0.0,
            herringbone: false,
        })
        .unwrap();
        let p = tooth_profile(&form).unwrap();
        let mut half = p.fillet.clone();
        half.extend(p.involute.iter().skip(1));
        let mut tooth = half.clone();
        tooth.extend(half.iter().rev().map(|q| [q[0], -q[1]]));
        let step = std::f64::consts::TAU / f64::from(teeth);
        // The tooth on +x and its neighbours' flanks that face it, which bound its half-pitch sector.
        let mut outline = Vec::new();
        for k in [-1.0, 0.0, 1.0] {
            let (s, c) = (k * step).sin_cos();
            outline.extend(
                tooth
                    .iter()
                    .map(|q| [c * q[0] - s * q[1], s * q[0] + c * q[1]]),
            );
        }
        let distance = |x: f64, y: f64| {
            let r = x.hypot(y);
            if r <= p.circles.root + 1e-9 || r >= p.circles.tip - 1e-9 {
                return 0.0; // On the root or tip circle, which the samples cut as chords.
            }
            // Turned into the sector of the tooth on +x.
            let turn = (y.atan2(x) / step).round() * step;
            let (s, c) = (-turn).sin_cos();
            let (x, y) = (c * x - s * y, s * x + c * y);
            let mut best = f64::INFINITY;
            for i in 0..outline.len() - 1 {
                let (a, b) = (outline[i], outline[i + 1]);
                let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
                let t = (((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
                best = best.min((x - a[0] - t * dx).hypot(y - a[1] - t * dy));
            }
            best
        };
        // As print_mesh exports it (that module builds only for the web).
        use solidcore_tess::{MeshSpec, MeshTolerance, mesh};
        let (record, _) = body.to_record().unwrap();
        let size = crate::model::body_size(&body).unwrap();
        let spec = MeshSpec::chord(MeshTolerance::export_of(size).chord);
        let (plan, _) = mesh(&record, &spec, size, None).unwrap();
        let (mesh, _) = plan.welded().unwrap();
        let on = |v: &solidcore_record::Vec3| distance(v.x, v.y) < 1e-4 * m;
        let mut worst: f64 = 0.0;
        for tri in &mesh.triangles {
            // Only the side faces: an end face's triangles join outline points across the teeth.
            let [p, q, r] = tri.map(|i| &mesh.positions[i as usize]);
            let (u, v) = (
                [q.x - p.x, q.y - p.y, q.z - p.z],
                [r.x - p.x, r.y - p.y, r.z - p.z],
            );
            let n = [
                u[1] * v[2] - u[2] * v[1],
                u[2] * v[0] - u[0] * v[2],
                u[0] * v[1] - u[1] * v[0],
            ];
            if n[2].abs() > 1e-6 * n[0].hypot(n[1]).hypot(n[2]) {
                continue;
            }
            for (a, b) in [(tri[0], tri[1]), (tri[1], tri[2]), (tri[2], tri[0])] {
                let (a, b) = (&mesh.positions[a as usize], &mesh.positions[b as usize]);
                if on(a) && on(b) {
                    worst = worst.max(distance((a.x + b.x) / 2.0, (a.y + b.y) / 2.0));
                }
            }
        }
        (worst, mesh.triangles.len())
    }

    #[test]
    fn export_mesh_follows_the_flanks_finer_than_a_printer() {
        for (m, z) in [(0.5, 20), (0.5, 200), (2.0, 18)] {
            let (worst, triangles) = mesh_deviation(m, z);
            println!("m {m} z {z}: {triangles} triangles, worst flank chord {worst:.5} mm");
            // Finer than a printer resolves (about 0.02 mm across, at best).
            assert!(
                worst < 0.02,
                "m {m} z {z}: the export mesh strays {worst} mm from the flanks"
            );
        }
    }
}
