//! Cell grid: a lattice of cells (regular shapes, or Voronoi cells) laid over a planar
//! field and kept where they fit clear of the field's edge and its keep-outs. `lattice` and
//! `shapes` are plain geometry; `plan` decides which cells are kept; `build` cuts them out of a
//! body, in batches the kernel unites without booleans.

// Phase 0: the planner is used by its tests only, until the feature step lands.
#![allow(dead_code)]

pub mod build;
pub mod clip;
pub mod lattice;
pub mod plan;
pub mod shapes;
pub mod sketch_cell;
pub mod snap;
pub mod step;
pub mod voronoi;

#[cfg(test)]
mod preview;
#[cfg(test)]
mod spike;
