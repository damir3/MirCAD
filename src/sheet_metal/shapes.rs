//! Bent sheets to try the unrolling and folding on.

use std::f64::consts::{FRAC_PI_2, TAU};

use solidcore_ops::Body;
use solidcore_ops::boolean::union_all;
use solidcore_ops::prism::extrude_planar_regions;
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use crate::model::at;
use crate::timeline::reverse_seg2;

pub(super) const T: f64 = 2.0;
pub(super) const R: f64 = 2.0;
pub(super) const K: f64 = 0.44;

/// A strip of a sheet in section: flat pieces of these lengths with bends between them, each given
/// by its angle in degrees (up where it is above zero) and its inner radius. It starts at the
/// origin and goes along x, `thickness` above it.
pub(super) fn section(first: f64, bends: &[(f64, f64, f64)], thickness: f64) -> Region2 {
    let mut below = Vec::new();
    let mut above = Vec::new();
    let mut at = Vec2::ZERO;
    let mut heading = 0.0_f64;
    let mut straight = |at: &mut Vec2, heading: f64, length: f64| {
        let (way, up) = ways(heading);
        let next = *at + way * length;
        if length > 0.0 {
            below.push(Seg2::Line { a: *at, b: next });
            above.push(Seg2::Line {
                a: *at + up * thickness,
                b: next + up * thickness,
            });
        }
        *at = next;
    };
    let mut arcs: Vec<(usize, [Seg2; 2])> = Vec::new();
    straight(&mut at, heading, first);
    let mut placed = usize::from(first > 0.0);
    for &(angle, radius, length) in bends {
        let angle = angle.to_radians();
        let (_, up) = ways(heading);
        // The center is above the sheet for a bend up, and under it for one down.
        let (lift, radii) = if angle > 0.0 {
            (radius + thickness, [radius + thickness, radius])
        } else {
            (-radius, [radius, radius + thickness])
        };
        let center = at + up * lift;
        let start = heading - FRAC_PI_2 * angle.signum();
        arcs.push((
            placed,
            radii.map(|radius| Seg2::Arc {
                center,
                radius,
                start,
                sweep: angle,
            }),
        ));
        let end = start + angle;
        at = center + Vec2::new(end.cos(), end.sin()) * radii[0];
        heading += angle;
        straight(&mut at, heading, length);
        placed += usize::from(length > 0.0);
    }
    for (index, [low, high]) in arcs.into_iter().rev() {
        below.insert(index, low);
        above.insert(index, high);
    }
    let (_, up) = ways(heading);
    let mut segs = below;
    segs.push(Seg2::Line {
        a: at,
        b: at + up * thickness,
    });
    segs.extend(above.into_iter().rev().map(reverse_seg2));
    segs.push(Seg2::Line {
        a: Vec2::Y * thickness,
        b: Vec2::ZERO,
    });
    Region2 {
        outer: Loop2 { segs },
        holes: Vec::new(),
    }
}

fn ways(heading: f64) -> (Vec2, Vec2) {
    let (sin, cos) = heading.sin_cos();
    (Vec2::new(cos, sin), Vec2::new(-sin, cos))
}

pub(super) fn solid(plane: Plane, region: Region2, from: f64, to: f64) -> Result<Body, String> {
    extrude_planar_regions(&plane, &[region], from, to).map_err(at("Build a sheet"))
}

/// A plate with a wall 20 high bent up from it, 60 long outside and 60 wide.
pub(super) fn bracket(plane: Plane) -> Result<Body, String> {
    solid(plane, section(56.0, &[(90.0, R, 16.0)], T), 0.0, 60.0)
}

/// A tray 100 × 60 and 25 high, open at its corners.
pub(super) fn tray() -> Result<Body, String> {
    let edge = R + T;
    let base = section(100.0 - 2.0 * edge, &[], T);
    let mut parts = vec![solid(
        Plane {
            origin: Vec3::new(edge, 60.0 - edge, 0.0),
            x: Vec3::X,
            y: Vec3::Z,
        },
        base,
        0.0,
        60.0 - 2.0 * edge,
    )?];
    let (right, back) = (100.0 - edge, 60.0 - edge);
    for (origin, x, width) in [
        (Vec3::new(right, back, 0.0), Vec3::X, back - edge),
        (Vec3::new(edge, edge, 0.0), -Vec3::X, back - edge),
        (Vec3::new(edge, back, 0.0), Vec3::Y, right - edge),
        (Vec3::new(right, edge, 0.0), -Vec3::Y, right - edge),
    ] {
        let wall = section(0.0, &[(90.0, R, 21.0)], T);
        parts.push(solid(
            Plane {
                origin,
                x,
                y: Vec3::Z,
            },
            wall,
            0.0,
            width,
        )?);
    }
    union_all(parts).map_err(at("Join a tray"))
}

pub(super) fn disc(center: Vec2, radius: f64) -> Region2 {
    Region2 {
        outer: Loop2 {
            segs: vec![Seg2::Arc {
                center,
                radius,
                start: 0.0,
                sweep: TAU,
            }],
        },
        holes: Vec::new(),
    }
}
