//! Milling for MirCAD: toolpaths and the simulation of what they leave of the stock.
//!
//! This crate knows nothing of the modeling kernel. It gets numbers and gives triangles, so that
//! a worker can load it in an instant.

pub mod compare;
pub mod events;
pub mod fit;
pub mod ground;
pub mod heights;
pub mod linking;
pub mod paths;
pub mod peel;
pub mod player;
pub mod region;
pub mod rings;
pub mod solid;
pub mod stock;
pub mod surface;
mod sweep;
pub mod tool;
pub mod toolpath;
pub mod track;

#[cfg(target_arch = "wasm32")]
mod wasm {
    use wasm_bindgen::prelude::*;

    use crate::events::{BODY_FIELDS, Body};
    use crate::player::Simulation as Player;
    use crate::solid::read_triangles;
    use crate::stock::Stock;
    use crate::surface::Surface;
    use crate::toolpath::Toolpath;

    fn failure(message: String) -> JsError {
        JsError::new(&message)
    }

    /// The moves of one operation.
    #[wasm_bindgen]
    pub struct OperationPath(crate::paths::Planned);

    #[wasm_bindgen]
    impl OperationPath {
        /// Packed as `toolpath.ts` reads them.
        pub fn moves(&self) -> Vec<f64> {
            crate::toolpath::pack_moves(&self.0.moves)
        }

        /// Canned cycles: see `Cycle::packed`.
        pub fn cycles(&self) -> Vec<f64> {
            self.0
                .cycles
                .iter()
                .flat_map(|cycle| cycle.packed())
                .collect()
        }

        /// For each tab: its contour, how far along it it is from 0 to 1, and where its middle is.
        pub fn tabs(&self) -> Vec<f64> {
            self.0
                .tabs
                .iter()
                .flat_map(|tab| {
                    [
                        tab.wall as f64,
                        tab.at,
                        tab.place[0],
                        tab.place[1],
                        tab.place[2],
                    ]
                })
                .collect()
        }

        /// What could not be made as it was asked for.
        pub fn notes(&self) -> Vec<String> {
            self.0.notes.clone()
        }
    }

    /// Work out an operation from its description: see `paths::Job`. `part` is the surface of the part,
    /// nine numbers for a triangle, which only operations in three dimensions need.
    #[wasm_bindgen]
    pub fn plan_operation(job: &str, part: Option<Vec<f64>>) -> Result<OperationPath, JsError> {
        let part = read_triangles(&part.unwrap_or_default()).map_err(failure)?;
        crate::paths::plan(job, &part)
            .map(OperationPath)
            .map_err(failure)
    }

    /// Triangles of one chunk of the stock.
    #[wasm_bindgen]
    pub struct StockSurface(Surface);

    #[wasm_bindgen]
    impl StockSurface {
        pub fn positions(&self) -> Vec<f32> {
            self.0.positions.clone()
        }

        pub fn indices(&self) -> Vec<u32> {
            self.0.indices.clone()
        }

        /// The operation that left each vertex: 0 is the stock itself, 1 the first operation.
        pub fn operations(&self) -> Vec<u16> {
            self.0.operations.clone()
        }

        /// How each vertex lies to the part: 0 within the tolerance, 1 and 2 with more and much more
        /// on it, -1 and -2 cut too deep.
        pub fn bands(&self) -> Vec<i8> {
            self.0.bands.clone()
        }
    }

    /// A toolpath played on a stock.
    #[wasm_bindgen]
    pub struct Simulation(Player);

    #[wasm_bindgen]
    impl Simulation {
        /// `stock` is the lowest corner of a box and its size, and `solid` the triangles of a stock that
        /// does not fill it, with nine numbers each. `step` is the distance between rays,
        /// or 0 to choose it. `tools` and `moves` are packed as `toolpath.ts` packs them.
        #[wasm_bindgen(constructor)]
        pub fn new(
            stock: &[f64],
            solid: &[f64],
            step: f64,
            tools: &[f64],
            moves: &[f64],
        ) -> Result<Self, JsError> {
            let &[x, y, z, width, depth, height] = stock else {
                return Err(JsError::new("The stock is a corner and a size."));
            };
            let path = Toolpath::read(tools, moves).map_err(failure)?;
            let size = [width, depth, height];
            let step = if step == 0.0 {
                Stock::good_step(size, &path.tools)
            } else {
                step
            };
            let stock = if solid.is_empty() {
                Stock::block([x, y, z], size, step)
            } else {
                read_triangles(solid).and_then(|solid| Stock::solid([x, y, z], size, step, &solid))
            }
            .map_err(failure)?;
            Ok(Self(Player::new(stock, path)))
        }

        /// Check the moves while they are played first, against the part, the clamps and the whole of
        /// each tool. `bodies` has five numbers for each: see `Body::read`.
        pub fn check(
            &mut self,
            bodies: &[f64],
            part: &[f64],
            tolerance: f64,
            fixtures: &[f64],
        ) -> Result<(), JsError> {
            let bodies = (self.0.path().tools.iter())
                .zip(bodies.as_chunks::<BODY_FIELDS>().0)
                .map(|(tool, fields)| Body::read(tool, fields))
                .collect::<Result<Vec<_>, _>>()
                .map_err(failure)?;
            let part = read_triangles(part).map_err(failure)?;
            let fixtures = read_triangles(fixtures).map_err(failure)?;
            let part = (!part.is_empty()).then_some((&part[..], tolerance));
            self.0.check(bodies, part, &fixtures).map_err(failure)
        }

        /// What went wrong so far, nine numbers each: its kind, its operation, from which place among
        /// the moves to which, where it is worst, x, y, z of that, and how much it is.
        pub fn events(&self) -> Vec<f64> {
            self.0
                .events()
                .iter()
                .flat_map(|event| event.packed())
                .collect()
        }

        /// What is still on the part: on how many mm² of how many, how thick at most, and where.
        pub fn left(&self) -> Vec<f64> {
            self.0.left().map_or(Vec::new(), |left| {
                let [x, y, z] = left.place;
                vec![left.area, left.whole, left.thickness, x, y, z]
            })
        }

        /// The distance between rays, in mm.
        pub fn step(&self) -> f64 {
            self.0.stock().step.into_iter().fold(0.0, f64::max)
        }

        /// Go on or back to a place among the moves, such as 2.5 for the middle of the third.
        /// Returns false when it stopped on the way after about `work` rays: call it again.
        pub fn seek(&mut self, to: f64, work: u32) -> bool {
            self.0.seek(to, work as usize)
        }

        pub fn position(&self) -> f64 {
            self.0.position()
        }

        /// The tip of the tool, or nothing before the first move.
        pub fn tip(&self) -> Option<Vec<f64>> {
            self.0.tip().map(|tip| tip.to_vec())
        }

        /// The chunks to draw again since this was last asked.
        pub fn changed(&mut self) -> Vec<u32> {
            self.0.changed()
        }

        pub fn surface(&self, chunk: u32) -> Result<StockSurface, JsError> {
            self.0.surface(chunk).map(StockSurface).map_err(failure)
        }

        /// What is left of the stock, in mm³.
        pub fn volume(&self) -> f64 {
            (0..3).map(|axis| self.0.stock().volume(axis)).sum::<f64>() / 3.0
        }
    }
}
