//! Pieces of a flat sheet laid round a bend.

use std::f64::consts::FRAC_PI_2;

use solidcore_ops::prism::{EXTRUDE_TOLERANCE, planar_regions_boolean};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::{Loop2, Region2, Seg2, Vec2, Vec3};

use super::dot2;
use super::recognize::Bend;
use crate::emboss::{Wall, Wrap};
use crate::model::at;
use crate::timeline::{cross, normalize_region, reverse_seg2};

const NO_BEND: &str = "The flat sheet cannot be laid round a bend.";

pub(super) fn planar(
    a: &[Region2],
    b: &[Region2],
    operation: BooleanOp,
) -> Result<Vec<Region2>, String> {
    if a.is_empty() {
        return Ok(Vec::new());
    }
    Ok(planar_regions_boolean(a, b, operation, EXTRUDE_TOLERANCE)
        .map_err(at("Cut the flat sheet along a bend"))?
        .into_iter()
        .map(normalize_region)
        .collect())
}

impl Bend {
    /// Whether the ways round and along the axis go the other way about on the flat sheet.
    pub(super) fn mirrored(&self) -> bool {
        self.across.x * self.along.y - self.across.y * self.along.x < 0.0
    }

    /// The part of the bend over `region` of the flat sheet.
    pub(super) fn solid(&self, region: &Region2, thickness: f64) -> Result<Body, String> {
        self.between(region, [-thickness, 0.0])
    }

    /// The same between two lifts off the side of the sheet read.
    pub(super) fn between(&self, region: &Region2, lifts: [f64; 2]) -> Result<Body, String> {
        // Lengths across the bend hold on its neutral layer, and the wall is laid on its side.
        let scale = self.radius / self.neutral;
        let to = |p: Vec2| {
            let p = p - self.seam;
            Vec2::new(dot2(p, self.across) * scale, dot2(p, self.along))
        };
        let ring = |ring: &Loop2| {
            let ring = Loop2 {
                segs: ring.segs.iter().flat_map(|s| stretched(s, to)).collect(),
            };
            if self.mirrored() {
                reversed(ring)
            } else {
                ring
            }
        };
        let region = Region2 {
            outer: ring(&region.outer),
            holes: region.holes.iter().map(ring).collect(),
        };
        let wall = Wall::Round {
            origin: self.origin,
            axis: self.axis,
            radius: self.radius,
            slope: 0.0,
        };
        Wrap::laid(
            &wall,
            self.origin + self.out * self.radius,
            [cross(self.axis, self.out), self.axis],
            Vec3::ZERO,
            self.open,
        )
        .ok_or(NO_BEND)?
        .over(std::slice::from_ref(&region))
        .solid(&region, lifts[0], lifts[1])
    }
}

pub(super) fn reversed(ring: Loop2) -> Loop2 {
    Loop2 {
        segs: ring.segs.into_iter().rev().map(reverse_seg2).collect(),
    }
}

/// The segment as `to`, which keeps straight lines straight and even, carries it: an arc turns
/// into pieces of an ellipse, exactly.
fn stretched(segment: &Seg2, to: impl Fn(Vec2) -> Vec2) -> Vec<Seg2> {
    match *segment {
        Seg2::Line { a, b } => vec![Seg2::Line { a: to(a), b: to(b) }],
        Seg2::Arc {
            center,
            radius,
            start,
            sweep,
        } => {
            let pieces = (sweep.abs() / FRAC_PI_2 - 1e-9).ceil().max(1.0);
            let half = sweep / pieces / 2.0;
            let on =
                |angle: f64, radius: f64| to(center + Vec2::new(angle.cos(), angle.sin()) * radius);
            (0..pieces as usize)
                .map(|i| {
                    let middle = start + half * (2.0 * i as f64 + 1.0);
                    Seg2::Conic {
                        a: on(middle - half, radius),
                        apex: on(middle, radius / half.cos()),
                        b: on(middle + half, radius),
                        w: half.cos(),
                    }
                })
                .collect()
        }
        Seg2::Cubic { p0, p1, p2, p3 } => vec![Seg2::Cubic {
            p0: to(p0),
            p1: to(p1),
            p2: to(p2),
            p3: to(p3),
        }],
        Seg2::Conic { a, apex, b, w } => vec![Seg2::Conic {
            a: to(a),
            apex: to(apex),
            b: to(b),
            w,
        }],
        Seg2::Bezier { n, p } => vec![Seg2::Bezier { n, p: p.map(to) }],
    }
}
