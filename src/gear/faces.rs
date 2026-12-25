//! Names for a gear's faces that outlast changes to its parameters: the faces of tooth `k`
//! keep their names while the gear has a tooth `k`, so references to them (a fillet's edges)
//! survive a new module, width or tooth count.
//!
//! A face is told by its kind and its vertices, given in the gear's frame (see
//! [`super::build`]): tooth `k` is centred at `phase + k * pitch angle` (on an internal gear,
//! half a pitch on), turned on along the helix at each height.
//!
//! The names: `tooth{k}:tip`, `tooth{k}:flank:ccw` and `:cw` (the flank turned
//! counter-clockwise or clockwise from the tooth's centre), `tooth{k}:fillet:ccw` and `:cw` (the
//! root fillet below that flank), `tooth{k}:chamfer:start` and
//! `:end`, `space{k}:root` (the root land after tooth `k`, counter-clockwise), `bore`,
//! `bore:key:ccw`, `:cw` and `:bottom`, `bore:flat` and `rim`. A double helical gear's
//! tooth faces end in `:lower` or `:upper` when they lie in one half. A belt pulley's faces
//! have names like these, told in [`super::pulley`], and so do a belt's ([`super::belt`]).

use std::f64::consts::TAU;

use super::build::{GearKind, GearSpec, Hole, hole_reach, internal_radii};
use super::involute::tooth_profile;

/// What a face's surface is, as far as naming needs.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FaceKind {
    Plane,
    /// A cylinder about the gear's axis.
    Cylinder {
        radius: f64,
    },
    Cone,
    Other,
}

/// The name of a face of `spec`'s gear with `hole` in it, of `kind` and with `vertices` (in the
/// gear's frame), or `None` when the face is not one of those named.
pub fn face_role(
    spec: &GearSpec,
    hole: Hole,
    kind: FaceKind,
    vertices: &[[f64; 3]],
) -> Option<String> {
    if vertices.is_empty() && !matches!(kind, FaceKind::Cylinder { .. }) {
        return None;
    }
    let m = spec.form.module;
    let tol = 1e-4 * m.max(0.1);
    let radii: Vec<f64> = vertices.iter().map(|p| p[0].hypot(p[1])).collect();
    let (low, high) = radii.iter().fold((f64::INFINITY, 0.0_f64), |(lo, hi), &r| {
        (lo.min(r), hi.max(r))
    });
    let (low, high) = match kind {
        FaceKind::Cylinder { radius } if vertices.is_empty() => (radius, radius),
        _ => (low, high),
    };

    if let GearKind::Belt(belt) = &spec.kind {
        return super::belt::face_role(spec, belt, vertices, tol);
    }

    let bore = match spec.kind {
        GearKind::Spur { bore }
        | GearKind::WormWheel { bore, .. }
        | GearKind::Bevel { bore, .. }
        | GearKind::Worm { bore, .. } => bore,
        GearKind::Pulley(pulley) => pulley.bore,
        GearKind::Internal { .. } | GearKind::Rack { .. } | GearKind::Belt(_) => 0.0,
    };
    if bore > 0.0 {
        let reach = hole_reach(bore, hole).ok()?;
        if high <= reach + tol {
            return bore_role(bore / 2.0, hole, kind, vertices, tol);
        }
    }

    if let GearKind::Pulley(pulley) = &spec.kind {
        return super::pulley::face_role(spec, pulley, kind, vertices, tol);
    }

    let internal = match spec.kind {
        GearKind::Spur { .. } | GearKind::WormWheel { .. } => false,
        GearKind::Internal { rim } => {
            if let FaceKind::Cylinder { radius } = kind
                && (radius - rim / 2.0).abs() <= tol
            {
                return Some("rim".into());
            }
            true
        }
        // A rack's, a bevel gear's and a worm's teeth are not named.
        _ => return None,
    };
    let profile = tooth_profile(&spec.form).ok()?;
    let (tip, root) = if internal {
        internal_radii(&spec.form)
    } else {
        (profile.circles.tip, profile.circles.root)
    };
    let on = |a: f64, b: f64| (a - b).abs() <= tol;

    let z = f64::from(spec.form.teeth);
    let step = TAU / z;
    // Teeth stand at these angles at z = 0; an internal gear's tooth spaces do.
    let first = spec.phase + if internal { step / 2.0 } else { 0.0 };
    let rate = spec.twist_rate();
    let half = spec.width / 2.0;
    let twist = |h: f64| {
        rate * if spec.herringbone {
            h.min(spec.width - h)
        } else {
            h
        }
    };
    // The vertices turned back to z = 0 and averaged: the face's angle about the axis there.
    let (sx, sy) = vertices.iter().fold((0.0, 0.0), |(sx, sy), p| {
        let a = p[1].atan2(p[0]) - twist(p[2]);
        (sx + a.cos(), sy + a.sin())
    });
    let angle = sy.atan2(sx);
    let nearest = |offset: f64| {
        let k = ((angle - first - offset) / step).round();
        let delta = angle - first - offset - k * step;
        ((k as i64).rem_euclid(i64::from(spec.form.teeth)), delta)
    };
    let half_suffix = || {
        if !spec.herringbone {
            return "";
        }
        if vertices.iter().all(|p| p[2] <= half + tol) {
            ":lower"
        } else if vertices.iter().all(|p| p[2] >= half - tol) {
            ":upper"
        } else {
            ""
        }
    };

    let role = match kind {
        FaceKind::Cone => {
            let (tooth, _) = nearest(0.0);
            let mean = vertices.iter().map(|p| p[2]).sum::<f64>() / vertices.len() as f64;
            let end = if mean < half { "start" } else { "end" };
            format!("tooth{tooth}:chamfer:{end}")
        }
        _ if on(low, tip) && on(high, tip) => {
            let (tooth, _) = nearest(0.0);
            format!("tooth{tooth}:tip{}", half_suffix())
        }
        _ if on(low, root) && on(high, root) => {
            let (space, _) = nearest(step / 2.0);
            format!("space{space}:root{}", half_suffix())
        }
        FaceKind::Plane => return None,
        _ if low >= tip.min(root) - tol && high <= tip.max(root) + tol => {
            let (tooth, delta) = nearest(0.0);
            if delta.abs() < 1e-9 {
                return None;
            }
            let side = if delta > 0.0 { "ccw" } else { "cw" };
            // The root fillet is a face of its own where it meets the involute at an edge.
            let part = if internal {
                // It runs up from the root, and the involute down from the tip.
                if on(high, root) && !on(low, tip) {
                    "fillet"
                } else {
                    "flank"
                }
            } else {
                let junction = profile
                    .involute
                    .first()
                    .map_or(f64::NAN, |p| p[0].hypot(p[1]));
                let (near, far) = (root.min(junction) - tol, root.max(junction) + tol);
                if low >= near && high <= far {
                    "fillet"
                } else {
                    "flank"
                }
            };
            format!("tooth{tooth}:{part}:{side}{}", half_suffix())
        }
        _ => return None,
    };
    Some(role)
}

fn bore_role(
    r: f64,
    hole: Hole,
    kind: FaceKind,
    vertices: &[[f64; 3]],
    tol: f64,
) -> Option<String> {
    if let FaceKind::Cylinder { radius } = kind {
        return (radius - r).abs().le(&tol).then(|| "bore".into());
    }
    if kind != FaceKind::Plane {
        return None;
    }
    let n = vertices.len() as f64;
    let (x, y) = vertices
        .iter()
        .fold((0.0, 0.0), |(x, y), p| (x + p[0] / n, y + p[1] / n));
    match hole {
        Hole::Round => None,
        Hole::Flat { .. } => Some("bore:flat".into()),
        Hole::Keyway { width, .. } => Some(
            if y.abs() < width / 2.0 - tol && x > 0.0 {
                "bore:key:bottom"
            } else if y > 0.0 {
                "bore:key:ccw"
            } else {
                "bore:key:cw"
            }
            .into(),
        ),
    }
}
