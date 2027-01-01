//! Sheet metal: a body of one thickness read as flat walls joined by round bends, laid flat, and
//! folded back.
//!
//! The bends are found in the geometry, not in how the body was made, so a cut across a bend, a
//! plate drawn by hand and an imported part are all read the same way. Lengths across a bend are
//! kept on its neutral layer, `K` of the thickness out from the inner side.

pub(crate) mod bend;
pub(crate) mod cross_slot;
pub(crate) mod flange;
mod reader;
mod recognize;
mod rounding;
mod section;
#[cfg(test)]
mod shapes;
mod sites;
mod tab_shape;
pub(crate) mod tab_slot;
#[cfg(test)]
mod tests;
pub(crate) mod unfold;
mod unroll;

pub(crate) use section::{Strip, bent};
pub(crate) use sites::sites;
pub(crate) use unroll::{BendLine, FlatSheet, TOUCHING, Trouble};

use solidcore_record::Vec2;

/// The least cosine of the angle between two faces that run smoothly into one another.
const SMOOTH: f64 = 1.0 - 5e-7;
/// How close two places must come to be one (mm).
const TOUCH: f64 = 1e-4;

fn dot2(a: Vec2, b: Vec2) -> f64 {
    a.x * b.x + a.y * b.y
}

fn length2(a: Vec2) -> f64 {
    a.x.hypot(a.y)
}
