//! Gear geometry. `involute` and `bspline` hold the tooth math and know nothing of the
//! modeling kernel; the gear feature builds solids from them.

// The gear feature that uses these lands in the next phase.
#![allow(dead_code)]

pub mod bspline;
pub mod involute;
