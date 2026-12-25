//! Gear geometry. `involute` and `bspline` hold the tooth math and know nothing of the
//! modeling kernel; the gear feature builds solids from them.

// Mesh and helical relations are used by the frontend's inspector and later gear types.
#![allow(dead_code)]

pub mod belt;
pub mod bspline;
pub mod build;
pub mod faces;
pub mod involute;
pub mod mesh;
pub mod pulley;
pub mod worm;
