mod model;
mod probe;
mod timeline;

pub use timeline::{FaceKey, Operation, Part, Step};

pub use model::Solid;
pub use probe::{KernelProbe, run_probe};

#[cfg(target_arch = "wasm32")]
mod browser {
    use crate::{Part, model, probe};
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
    pub struct Extrusion {
        part: Option<Part>,
        failure: Option<String>,
    }

    impl Extrusion {
        fn part(&self) -> Result<&Part, JsError> {
            self.part
                .as_ref()
                .ok_or_else(|| JsError::new("No solid was built"))
        }
    }

    #[wasm_bindgen]
    impl Extrusion {
        pub fn mesh(&self) -> Result<DisplayMesh, JsError> {
            self.part()?.solid.mesh().map(DisplayMesh).map_err(js_error)
        }

        pub fn volume(&self) -> Result<f64, JsError> {
            self.part()?.solid.volume().map_err(js_error)
        }

        pub fn step(&self) -> Result<String, JsError> {
            self.part()?.solid.step().map_err(js_error)
        }
    }

    #[wasm_bindgen]
    impl Extrusion {
        pub fn has_part(&self) -> bool {
            self.part.is_some()
        }

        pub fn failure(&self) -> Option<String> {
            self.failure.clone()
        }

        pub fn projection(&self, reference: &str) -> Result<String, JsError> {
            let reference = serde_json::from_str(reference)
                .map_err(model::at("Read face reference"))
                .map_err(js_error)?;
            let edges = self.part()?.projection(&reference).map_err(js_error)?;
            serde_json::to_string(&edges)
                .map_err(model::at("Write face projection"))
                .map_err(js_error)
        }

        pub fn faces(&self) -> Result<String, JsError> {
            serde_json::to_string(&self.part()?.faces)
                .map_err(model::at("Write face references"))
                .map_err(js_error)
        }
    }

    #[wasm_bindgen]
    pub fn rebuild_part(steps: &str) -> Result<Extrusion, JsError> {
        let steps = serde_json::from_str(steps)
            .map_err(model::at("Read operations"))
            .map_err(js_error)?;
        let (part, failure) = Part::replay(steps);
        Ok(Extrusion { part, failure })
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
