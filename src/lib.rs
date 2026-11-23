mod model;
mod probe;

pub use model::Solid;
pub use probe::{KernelProbe, run_probe};

#[cfg(target_arch = "wasm32")]
mod browser {
    use crate::{Solid, model, probe};
    use solidcore_tess::Mesh;
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub struct DisplayMesh(Mesh);

    #[wasm_bindgen]
    impl DisplayMesh {
        pub fn positions(&self) -> Vec<f32> {
            self.0
                .positions
                .iter()
                .flat_map(|p| [p.x as f32, p.y as f32, p.z as f32])
                .collect()
        }

        pub fn normals(&self) -> Vec<f32> {
            self.0
                .normals
                .iter()
                .flat_map(|n| [n.x as f32, n.y as f32, n.z as f32])
                .collect()
        }

        pub fn indices(&self) -> Vec<u32> {
            self.0.triangles.iter().flatten().copied().collect()
        }

        pub fn triangle_faces(&self) -> Vec<u32> {
            self.0.tri_face.clone()
        }
    }

    #[wasm_bindgen]
    pub struct Extrusion(Solid);

    #[wasm_bindgen]
    impl Extrusion {
        pub fn mesh(&self) -> Result<DisplayMesh, JsError> {
            self.0.mesh().map(DisplayMesh).map_err(js_error)
        }

        pub fn volume(&self) -> Result<f64, JsError> {
            self.0.volume().map_err(js_error)
        }

        pub fn step(&self) -> Result<String, JsError> {
            self.0.step().map_err(js_error)
        }
    }

    #[wasm_bindgen]
    pub fn extrude_profile(profile: &str, depth: f64) -> Result<Extrusion, JsError> {
        let region = serde_json::from_str(profile)
            .map_err(model::at("Read profile"))
            .map_err(js_error)?;
        Solid::extrude(region, depth)
            .map(Extrusion)
            .map_err(js_error)
    }

    #[wasm_bindgen]
    pub struct ProbeOutput {
        values: probe::KernelProbe,
    }

    #[wasm_bindgen]
    impl ProbeOutput {
        pub fn volumes(&self) -> Vec<f64> {
            self.values.volumes.to_vec()
        }

        pub fn take_mesh(&mut self) -> DisplayMesh {
            DisplayMesh(std::mem::take(&mut self.values.mesh))
        }

        pub fn step(&self) -> String {
            self.values.step.clone()
        }
    }

    #[wasm_bindgen]
    pub fn run_probe() -> Result<ProbeOutput, JsError> {
        probe::run_probe()
            .map(|values| ProbeOutput { values })
            .map_err(js_error)
    }

    fn js_error(error: String) -> JsError {
        JsError::new(&error)
    }
}
