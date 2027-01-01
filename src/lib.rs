#[cfg(any(test, target_arch = "wasm32"))]
mod analysis;
mod assembly_export;
mod cell_grid;
mod chamfer;
mod draft;
mod emboss;
mod enclosed;
mod fillet;
mod gear;
mod hole;
mod interference;
#[cfg(any(test, target_arch = "wasm32"))]
mod measure;
#[cfg(any(test, target_arch = "wasm32"))]
mod mesh_convert;
mod mirror;
mod model;
mod move_copy;
mod pattern;
mod primitive;
#[cfg(any(test, target_arch = "wasm32"))]
mod print_mesh;
mod probe;
mod pull;
mod remove;
mod scale;
mod sheet_metal;
mod shell;
#[cfg(any(test, target_arch = "wasm32"))]
mod sketch_reference;
mod split_body;
#[cfg(any(test, target_arch = "wasm32"))]
mod step_import;
mod sweep_follow;
mod thread;
mod timeline;

pub use timeline::{
    BodyId, ChamferStep, CombineOperation, CombineStep, DatumAxis, DatumPlane, EdgeKey,
    EmbossEffect, EmbossStep, ExtrudeDirection, ExtrusionExtents, ExtrusionStep, FaceKey, FacePick,
    FilletEdge, FilletStep, LoftProfile, LoftStep, Operation, Part, ProfilePlane, PullStep,
    RevolutionAxis, RevolutionStep, ShellStep, Step, SweepOrientation, SweepPathItem, SweepStep,
};

pub use assembly_export::{AssemblySpec, assembly_step};
pub use cell_grid::step::CellGridStep;
pub use chamfer::{ChamferCornerType, ChamferFrame, ChamferParameters};
pub use draft::{DraftNeutralPlane, DraftStep};
pub use emboss::EmbossAlignment;
pub use fillet::{FilletCornerType, FilletParameters};
pub use hole::{HolePosition, HoleReference, HoleSeat, HoleSite, HoleStep};
pub use interference::{Contact, Pose as InterferencePose, interference, pose};
pub use mirror::{MirrorOperation, MirrorPlane, MirrorStep};
pub use model::Solid;
pub use move_copy::{MoveObject, MoveStep};
pub use pattern::{
    CircularAxis, CircularDistribution, CircularPatternObject, CircularPatternStep, GlobalAxis,
    PathOrientation, PathPatternStep, PathStartType, PatternAxis, PatternDirection, PatternObject,
    RectangularPatternStep, SampledPath,
};
pub use primitive::{CoilSection, CoilType, GearType, PipeStep, PrimitiveShape, PrimitiveStep};
pub use probe::{KernelProbe, run_probe};
pub use pull::PullFrame;
pub use remove::{RemovePick, RemoveStep};
pub use scale::{ScaleStep, ScaleType};
pub use shell::{ShellDirection, ShellFrame, ShellParameters};
pub use split_body::{SplitBodyStep, SplitTool};
pub use thread::{ThreadOperation, ThreadProfile, ThreadStep, ThreadTarget};

#[cfg(target_arch = "wasm32")]
mod browser {
    use crate::{
        BodyId, Part, mesh_convert, model, probe, step_import,
        timeline::{FaceAxis, NamedFace, Step},
    };
    use js_sys::{Array, Uint8Array};
    use serde::Serialize;
    use solidcore_tess::Mesh;
    use wasm_bindgen::{JsCast, prelude::*};

    #[wasm_bindgen]
    pub struct DisplayMesh(Mesh);

    #[wasm_bindgen]
    pub struct PrintMesh(solidcore_tess::WeldedMesh);

    /// A finer mesh than the one on display, with two principal curvatures at each vertex.
    #[wasm_bindgen]
    pub struct CurvedMesh(crate::analysis::CurvedMesh);

    #[wasm_bindgen]
    impl CurvedMesh {
        /// The mesh, once.
        pub fn mesh(&mut self) -> DisplayMesh {
            DisplayMesh(std::mem::take(&mut self.0.mesh))
        }

        pub fn curvatures(&self) -> Vec<f32> {
            self.0.curvatures.iter().flatten().copied().collect()
        }
    }

    #[wasm_bindgen]
    impl PrintMesh {
        pub fn positions(&self) -> Vec<f64> {
            self.0
                .positions
                .iter()
                .flat_map(|p| [p.x, p.y, p.z])
                .collect()
        }

        pub fn indices(&self) -> Vec<u32> {
            self.0.triangles.iter().flatten().copied().collect()
        }
    }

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

        pub fn edge_offsets(&self) -> Vec<u32> {
            let mut offset = 0;
            std::iter::once(0)
                .chain(self.0.edges.iter().map(|edge| {
                    offset += edge.len() as u32;
                    offset
                }))
                .collect()
        }

        pub fn edge_points(&self) -> Vec<f32> {
            self.0
                .edges
                .iter()
                .flatten()
                .flat_map(|p| [p.x as f32, p.y as f32, p.z as f32])
                .collect()
        }

        pub fn triangle_faces(&self) -> Vec<u32> {
            self.0.tri_face.clone()
        }
    }

    #[wasm_bindgen]
    pub struct Model {
        part: Option<Part>,
        failure: Option<String>,
        fillet_chain: Vec<FilletChain>,
        pull_meta: Vec<PullMeta>,
    }

    #[derive(Serialize)]
    struct FilletChain {
        body: BodyId,
        indices: Vec<usize>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct PullMeta {
        body: BodyId,
        moved_faces: Vec<usize>,
        face_map: Vec<Option<usize>>,
    }

    #[wasm_bindgen]
    pub struct FaceToolPreview {
        mesh: Option<DisplayMesh>,
        metadata: String,
    }

    #[wasm_bindgen]
    impl FaceToolPreview {
        pub fn take_mesh(&mut self) -> Option<DisplayMesh> {
            self.mesh.take()
        }

        pub fn metadata(&self) -> String {
            self.metadata.clone()
        }
    }

    #[wasm_bindgen]
    pub struct ThreadPreview {
        bodies: Vec<crate::timeline::ModelBody>,
        guides: String,
    }

    #[wasm_bindgen]
    impl ThreadPreview {
        pub fn body_ids(&self) -> Vec<BodyId> {
            self.bodies.iter().map(|body| body.id).collect()
        }

        pub fn mesh(&self, id: BodyId) -> Result<DisplayMesh, JsError> {
            let body = self
                .bodies
                .iter()
                .find(|body| body.id == id)
                .ok_or_else(|| JsError::new("No thread preview for this body"))?;
            body.solid.mesh().map(DisplayMesh).map_err(js_error)
        }

        pub fn guides(&self) -> String {
            self.guides.clone()
        }
    }

    impl Model {
        fn part(&self) -> Result<&Part, JsError> {
            self.part
                .as_ref()
                .ok_or_else(|| JsError::new("No solid was built"))
        }
    }

    #[wasm_bindgen]
    impl Model {
        pub fn mesh(&self, body: BodyId) -> Result<DisplayMesh, JsError> {
            self.part()?
                .body(body)
                .map_err(js_error)?
                .solid
                .mesh()
                .map(DisplayMesh)
                .map_err(js_error)
        }

        pub fn curved_mesh(&self, body: BodyId) -> Result<CurvedMesh, JsError> {
            let body = self.part()?.body(body).map_err(js_error)?;
            crate::analysis::curved_mesh(&body.solid.body)
                .map(CurvedMesh)
                .map_err(js_error)
        }

        /// How smoothly the faces of these bodies meet.
        pub fn seams(&self, bodies: Vec<BodyId>) -> Result<String, JsError> {
            let seams = crate::analysis::seams(self.part()?, &bodies).map_err(js_error)?;
            serde_json::to_string(&seams)
                .map_err(model::at("Write seams"))
                .map_err(js_error)
        }

        /// The model without its flat patterns, or one body alone.
        pub fn step(&self, only: Option<BodyId>) -> Result<String, JsError> {
            let part = self.part()?;
            only.map_or_else(|| part.step(), |id| part.body_step(id))
                .map_err(js_error)
        }

        /// The body as a native solid record, for a part that starts from a copy of it.
        pub fn body_record(&self, id: BodyId) -> Result<Vec<u8>, JsError> {
            let body = self.part()?.body(id).map_err(js_error)?;
            let (record, _) = body
                .solid
                .body
                .to_record()
                .map_err(model::at("Read body"))
                .map_err(js_error)?;
            match &body.step_paint {
                Some(p) => {
                    step_import::encode_painted_record(record, Some(p.base), Some(p.paint.clone()))
                }
                None => step_import::encode_record(record),
            }
            .map_err(js_error)
        }

        pub fn print_mesh(&self, id: BodyId) -> Result<PrintMesh, JsError> {
            let body = self.part()?.body(id).map_err(js_error)?;
            crate::print_mesh::print_mesh(&body.solid.body)
                .map(PrintMesh)
                .map_err(|error| js_error(format!("Body #{id}: {error}")))
        }

        pub fn has_part(&self) -> bool {
            self.part.is_some()
        }

        pub fn failure(&self) -> Option<String> {
            self.failure.clone()
        }

        pub fn append_step(&mut self, step: &str) -> Result<Option<String>, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read operation"))
                .map_err(js_error)?;
            self.append_operation(step, &|| {})
        }

        pub fn append_native_step(
            &mut self,
            id: u32,
            records: Array,
            progress: Option<js_sys::Function>,
        ) -> Result<Option<String>, JsError> {
            let records = records
                .iter()
                .map(|value| {
                    value
                        .dyn_into::<Uint8Array>()
                        .map(|record| record.to_vec())
                        .map_err(|_| JsError::new("Invalid binary imported solid"))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let count = records.len();
            self.append_operation(
                Step::NativeImport { id, count, records },
                &built_counter(progress),
            )
        }

        fn append_operation(
            &mut self,
            step: Step,
            built: &dyn Fn(),
        ) -> Result<Option<String>, JsError> {
            let part = self
                .part
                .as_mut()
                .ok_or_else(|| JsError::new("No solid was built"))?;
            Ok(part.apply_step_reporting(step, built).err())
        }

        pub fn projection(&self, reference: &str) -> Result<String, JsError> {
            let request = serde_json::from_str(reference)
                .map_err(model::at("Read face reference"))
                .map_err(js_error)?;
            let projection = crate::sketch_reference::project_sketch(self.part.as_ref(), &request)
                .map_err(js_error)?;
            serde_json::to_string(&projection)
                .map_err(model::at("Write face projection"))
                .map_err(js_error)
        }

        pub fn preview_combine(&self, step: &str) -> Result<Model, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read Combine"))
                .map_err(js_error)?;
            let mut part = Part::default();
            part.bodies = self.part()?.combine(&step).map_err(js_error)?;
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_split_body(&self, step: &str) -> Result<Model, JsError> {
            let step: crate::SplitBodyStep = serde_json::from_str(step)
                .map_err(model::at("Read Split Body"))
                .map_err(js_error)?;
            let result = self.part()?.split_body(&step).map_err(js_error)?;
            let mut part = Part::default();
            part.split_seam_edges = result.seam_edges;
            for body in result.updated {
                part.split_sources.insert(body.id, body.id);
                part.bodies.push(body);
            }
            for (body, source_id) in result.created {
                part.split_sources.insert(body.id, source_id);
                part.bodies.push(body);
            }
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_hole(&self, step: &str) -> Result<Model, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read Hole"))
                .map_err(js_error)?;
            let mut part = Part::default();
            part.bodies
                .push(self.part()?.hole(&step).map_err(js_error)?);
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_cell_grid(&self, step: &str) -> Result<String, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read Cell Grid"))
                .map_err(js_error)?;
            let preview = self.part()?.cell_grid_preview(&step).map_err(js_error)?;
            serde_json::to_string(&preview)
                .map_err(model::at("Write cell grid preview"))
                .map_err(js_error)
        }

        pub fn preview_emboss(&self, step: &str) -> Result<String, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read Emboss"))
                .map_err(js_error)?;
            let preview = self.part()?.emboss_preview(&step).map_err(js_error)?;
            serde_json::to_string(&preview)
                .map_err(model::at("Write Emboss preview"))
                .map_err(js_error)
        }

        pub fn thread_face(&self, pick: &str) -> Result<String, JsError> {
            let pick: crate::FacePick = serde_json::from_str(pick)
                .map_err(model::at("Read Thread pick"))
                .map_err(js_error)?;
            let info = self
                .part()?
                .thread_face(pick.body, &pick.face)
                .map_err(js_error)?;
            serde_json::to_string(&info)
                .map_err(model::at("Write Thread face"))
                .map_err(js_error)
        }

        pub fn measure(&self, picks: &str) -> Result<String, JsError> {
            let picks: Vec<crate::measure::Pick> = serde_json::from_str(picks)
                .map_err(model::at("Read Measure selection"))
                .map_err(js_error)?;
            let report = crate::measure::measure(self.part.as_ref(), &picks).map_err(js_error)?;
            serde_json::to_string(&report)
                .map_err(model::at("Write measurement"))
                .map_err(js_error)
        }

        pub fn preview_thread(&self, step: &str) -> Result<ThreadPreview, JsError> {
            let step: crate::ThreadOperation = serde_json::from_str(step)
                .map_err(model::at("Read Thread"))
                .map_err(js_error)?;
            let (guides, bodies) = self.part()?.threads(&step.steps()).map_err(js_error)?;
            let guides = serde_json::to_string(&guides)
                .map_err(model::at("Write Thread preview"))
                .map_err(js_error)?;
            Ok(ThreadPreview { bodies, guides })
        }

        pub fn preview_mirror(&self, step: &str) -> Result<Model, JsError> {
            let step: crate::Step = serde_json::from_str(step)
                .map_err(model::at("Read Mirror"))
                .map_err(js_error)?;
            let mut part = Part::default();
            part.bodies = self.part()?.preview_copies(&step).map_err(js_error)?;
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        /// The bodies an operation on surfaces or sheets would make, and for Trim the pieces it cuts.
        pub fn preview_sheets(&self, step: &str) -> Result<Model, JsError> {
            let step: crate::Step = serde_json::from_str(step)
                .map_err(model::at("Read surface operation"))
                .map_err(js_error)?;
            let part = self.part()?.preview_sheets(&step).map_err(js_error)?;
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_pattern(&self, step: &str) -> Result<Model, JsError> {
            let step: crate::Step = serde_json::from_str(step)
                .map_err(model::at("Read Rectangular Pattern"))
                .map_err(js_error)?;
            let mut part = Part::default();
            part.bodies = self.part()?.preview_copies(&step).map_err(js_error)?;
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_circular_pattern(&self, step: &str) -> Result<Model, JsError> {
            let step: crate::Step = serde_json::from_str(step)
                .map_err(model::at("Read Circular Pattern"))
                .map_err(js_error)?;
            let mut part = Part::default();
            part.bodies = self.part()?.preview_copies(&step).map_err(js_error)?;
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_path_pattern(&self, step: &str) -> Result<Model, JsError> {
            let step: crate::Step = serde_json::from_str(step)
                .map_err(model::at("Read Pattern on Path"))
                .map_err(js_error)?;
            let mut part = Part::default();
            part.bodies = self.part()?.preview_copies(&step).map_err(js_error)?;
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta: Vec::new(),
            })
        }

        pub fn sample_path(
            &self,
            path: &str,
            chain_selection: bool,
            anchor: Option<String>,
        ) -> Result<String, JsError> {
            let path: Vec<crate::SweepPathItem> = serde_json::from_str(path)
                .map_err(model::at("Read pattern path"))
                .map_err(js_error)?;
            let anchor: Option<[f64; 3]> = match anchor {
                Some(raw) if !raw.is_empty() => Some(
                    serde_json::from_str(&raw)
                        .map_err(model::at("Read path anchor"))
                        .map_err(js_error)?,
                ),
                _ => None,
            };
            let sampled = self
                .part()?
                .sample_path(&path, chain_selection, anchor)
                .map_err(js_error)?;
            serde_json::to_string(&sampled)
                .map_err(model::at("Write sampled path"))
                .map_err(js_error)
        }

        pub fn extrusion_targets(&self, step: &str) -> Result<String, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read Extrude"))
                .map_err(js_error)?;
            let (operation, targets) = self.part()?.extrusion_targets(step).map_err(js_error)?;
            Ok(serde_json::json!({ "operation": operation, "targets": targets }).to_string())
        }

        pub fn preview_fillet(&self, step: &str) -> Result<Model, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read fillet"))
                .map_err(js_error)?;
            let results = self
                .part()?
                .fillet(&step)
                .map_err(js_error)?
                .ok_or_else(|| JsError::new(crate::timeline::MISSING_FILLET_EDGE))?
                .bodies;
            let mut part = Part::default();
            let mut fillet_chain = Vec::new();
            for rounded in results {
                if !rounded.chain.is_empty() {
                    fillet_chain.push(FilletChain {
                        body: rounded.body.id,
                        indices: rounded.chain,
                    });
                }
                part.bodies.push(rounded.body);
            }
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain,
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_chamfer(&self, step: &str) -> Result<Model, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read chamfer"))
                .map_err(js_error)?;
            let results = self
                .part()?
                .chamfer(&step)
                .map_err(js_error)?
                .ok_or_else(|| JsError::new(crate::timeline::MISSING_CHAMFER_EDGE))?
                .bodies;
            let mut part = Part::default();
            let mut fillet_chain = Vec::new();
            for bevelled in results {
                if !bevelled.chain.is_empty() {
                    fillet_chain.push(FilletChain {
                        body: bevelled.body.id,
                        indices: bevelled.chain,
                    });
                }
                part.bodies.push(bevelled.body);
            }
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain,
                pull_meta: Vec::new(),
            })
        }

        pub fn preview_draft(&self, step: &str) -> Result<FaceToolPreview, JsError> {
            let step: crate::DraftStep = serde_json::from_str(step)
                .map_err(model::at("Read draft"))
                .map_err(js_error)?;
            let input = self.part()?.draft_input(&step).map_err(js_error)?;
            let mut face_map = Vec::new();
            let mut mesh = None;
            let mut failure = None;
            let frame = input.frame;
            let faces = input.indices.clone();
            if step.angle != 0.0 {
                let result = Part::draft_body(input, &step).and_then(|(body, history)| {
                    face_map = history
                        .faces
                        .iter()
                        .map(|entry| match entry.origins.as_slice() {
                            [solidcore_ops::history::FaceOrigin::Face(source)] => Some(*source),
                            _ => None,
                        })
                        .collect();
                    body.solid.mesh().map(DisplayMesh)
                });
                match result {
                    Ok(result) => mesh = Some(result),
                    Err(error) => failure = Some(error),
                }
            }
            let metadata = serde_json::to_string(&serde_json::json!({
                "frame": frame,
                "faces": faces,
                "faceMap": face_map,
                "failure": failure,
            }))
            .map_err(model::at("Write draft metadata"))
            .map_err(js_error)?;
            Ok(FaceToolPreview { mesh, metadata })
        }

        pub fn preview_shell(&self, step: &str) -> Result<FaceToolPreview, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read shell"))
                .map_err(js_error)?;
            let result = self.part()?.shell(&step, true).map_err(js_error)?;
            let metadata = serde_json::to_string(&serde_json::json!({
                "frame": result.frame,
                "openedFaces": result.opened_faces,
                "faceMap": result.face_map,
            }))
            .map_err(model::at("Write shell metadata"))
            .map_err(js_error)?;
            let mesh = result
                .body
                .solid
                .mesh()
                .map(DisplayMesh)
                .map_err(js_error)?;
            Ok(FaceToolPreview {
                mesh: Some(mesh),
                metadata,
            })
        }

        pub fn preview_pull(&self, step: &str) -> Result<Model, JsError> {
            let step = serde_json::from_str(step)
                .map_err(model::at("Read pull"))
                .map_err(js_error)?;
            let results = self
                .part()?
                .pull(&step)
                .map_err(js_error)?
                .ok_or_else(|| JsError::new(crate::timeline::MISSING_PULL_FACE))?;
            let mut part = Part::default();
            let mut pull_meta = Vec::new();
            for pulled in results {
                pull_meta.push(PullMeta {
                    body: pulled.body.id,
                    moved_faces: pulled.moved_faces,
                    face_map: pulled.face_map,
                });
                part.bodies.push(pulled.body);
            }
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta,
            })
        }

        pub fn preview_move_faces(&self, step: &str) -> Result<Model, JsError> {
            let step: crate::MoveStep = serde_json::from_str(step)
                .map_err(model::at("Read move"))
                .map_err(js_error)?;
            let results = self
                .part()?
                .move_faces(&step)
                .map_err(js_error)?
                .ok_or_else(|| JsError::new(crate::timeline::MISSING_MOVE_FACE))?;
            let mut part = Part::default();
            let mut pull_meta = Vec::new();
            for moved in results {
                pull_meta.push(PullMeta {
                    body: moved.body.id,
                    moved_faces: moved.moved_faces,
                    face_map: moved.face_map,
                });
                part.bodies.push(moved.body);
            }
            Ok(Model {
                part: Some(part),
                failure: None,
                fillet_chain: Vec::new(),
                pull_meta,
            })
        }

        pub fn pull_meta(&self) -> Result<String, JsError> {
            serde_json::to_string(&self.pull_meta)
                .map_err(model::at("Write pull metadata"))
                .map_err(js_error)
        }

        pub fn pull_frame(&self, faces: &str) -> Result<Option<String>, JsError> {
            let faces: Vec<crate::FacePick> = serde_json::from_str(faces)
                .map_err(model::at("Read pull faces"))
                .map_err(js_error)?;
            let Some(frame) = self.part()?.pull_frame(&faces).map_err(js_error)? else {
                return Ok(None);
            };
            serde_json::to_string(&frame)
                .map(Some)
                .map_err(model::at("Write pull frame"))
                .map_err(js_error)
        }

        pub fn chamfer_frame(
            &self,
            edges: &str,
            tangent_chain: bool,
        ) -> Result<Option<String>, JsError> {
            let edges: Vec<crate::FilletEdge> = serde_json::from_str(edges)
                .map_err(model::at("Read chamfer edges"))
                .map_err(js_error)?;
            let Some(frame) = self
                .part()?
                .chamfer_frame(&edges, tangent_chain)
                .map_err(js_error)?
            else {
                return Ok(None);
            };
            serde_json::to_string(&frame)
                .map(Some)
                .map_err(model::at("Write chamfer frame"))
                .map_err(js_error)
        }

        /// The cells of a Boundary Fill preview, in the order of its bodies.
        pub fn fill_cells(&self) -> Result<String, JsError> {
            serde_json::to_string(&self.part()?.fill_cells)
                .map_err(model::at("Write cells"))
                .map_err(js_error)
        }

        /// Where the last wall of a Flange preview is, for its handles; `null` in any other.
        pub fn flange_frame(&self) -> Result<String, JsError> {
            serde_json::to_string(&self.part()?.flange_frame)
                .map_err(model::at("Write flange frame"))
                .map_err(js_error)
        }

        /// What a Tab & Slot made, its walls, sizes and warnings; `null` if nothing.
        pub fn tab_slot(&self, id: u32) -> Result<String, JsError> {
            serde_json::to_string(&self.part()?.tab_slots.get(&id))
                .map_err(model::at("Write tabs"))
                .map_err(js_error)
        }

        /// What Cross Slots made, its crossings, sizes and warnings; `null` if nothing.
        pub fn cross_slot(&self, id: u32) -> Result<String, JsError> {
            serde_json::to_string(&self.part()?.cross_slots.get(&id))
                .map_err(model::at("Write slots"))
                .map_err(js_error)
        }

        /// Why a Flat Pattern preview has no body: a message and the faces of the sheet it is
        /// about; `null` if it has one.
        pub fn flat_trouble(&self) -> Result<String, JsError> {
            let trouble = self
                .part()?
                .flat_trouble
                .as_ref()
                .map(|trouble| (&trouble.message, &trouble.faces));
            serde_json::to_string(&trouble)
                .map_err(model::at("Write flat pattern"))
                .map_err(js_error)
        }

        /// What each body of a Trim preview is, in the order of the bodies.
        pub fn trim_pieces(&self) -> Result<String, JsError> {
            serde_json::to_string(&self.part()?.trim_pieces)
                .map_err(model::at("Write trimmed pieces"))
                .map_err(js_error)
        }

        pub fn fillet_chain(&self) -> Result<String, JsError> {
            serde_json::to_string(&self.fillet_chain)
                .map_err(model::at("Write fillet chain"))
                .map_err(js_error)
        }

        pub fn edge_tangent_chain(&self, edges: &str) -> Result<String, JsError> {
            let edges: Vec<crate::FilletEdge> = serde_json::from_str(edges)
                .map_err(model::at("Read edges"))
                .map_err(js_error)?;
            let chains = self
                .part()?
                .edge_tangent_chain(&edges)
                .map_err(js_error)?
                .into_iter()
                .map(|(body, indices)| FilletChain { body, indices })
                .collect::<Vec<_>>();
            serde_json::to_string(&chains)
                .map_err(model::at("Write edge tangent chain"))
                .map_err(js_error)
        }

        pub fn blocked_fillets(&self) -> Vec<u32> {
            self.part
                .as_ref()
                .map_or_else(Vec::new, |part| part.blocked_fillets.clone())
        }

        /// Fillets and chamfers built without some of their edges: for each, its id, how many
        /// edges were not found and how many it has.
        pub fn lost_edges(&self) -> Vec<u32> {
            self.part.as_ref().map_or_else(Vec::new, |part| {
                part.lost_edges
                    .iter()
                    .flat_map(|&(id, missing, total)| [id, missing as u32, total as u32])
                    .collect()
            })
        }

        pub fn body_ids(&self) -> Vec<BodyId> {
            self.part.as_ref().map_or_else(Vec::new, |part| {
                part.bodies.iter().map(|body| body.id).collect()
            })
        }

        pub fn bodies(&self, only: Option<BodyId>) -> Result<String, JsError> {
            #[derive(Serialize)]
            struct DisplayBody<'a> {
                id: BodyId,
                kind: crate::timeline::BodyKind,
                /// The edges only one face uses: the borders of a surface.
                #[serde(rename = "openEdges")]
                open_edges: Vec<usize>,
                #[serde(rename = "sourceBody", skip_serializing_if = "Option::is_none")]
                source_body: Option<BodyId>,
                #[serde(rename = "seamEdges", skip_serializing_if = "Option::is_none")]
                seam_edges: Option<&'a [usize]>,
                /// Flat faces named by their sketch or as pieces of a face cut apart.
                faces: Vec<Option<NamedFace>>,
                #[serde(rename = "stepPaint", skip_serializing_if = "Option::is_none")]
                step_paint: Option<&'a crate::timeline::StepPaint>,
                #[serde(rename = "faceKeys")]
                face_keys: Vec<Option<crate::FaceKey>>,
                /// Each axis under its face's name, so a pick made from it names the face as
                /// `faceKeys` does.
                #[serde(rename = "faceAxes")]
                face_axes: Vec<Option<FaceAxis>>,
                #[serde(rename = "roundCenters")]
                round_centers: Vec<Option<solidcore_record::Vec3>>,
                #[serde(rename = "roundSurfaces")]
                round_surfaces: Vec<Option<crate::timeline::RoundSurface>>,
                edges: Vec<Option<crate::EdgeKey>>,
                #[serde(rename = "faceEdges")]
                face_edges: Vec<Vec<u32>>,
                #[serde(rename = "straightEdges")]
                straight_edges: Vec<Option<[solidcore_record::Vec3; 2]>>,
                #[serde(rename = "arcCenters")]
                arc_centers: Vec<Option<solidcore_record::Vec3>>,
                #[serde(rename = "arcNormals")]
                arc_normals: Vec<Option<solidcore_record::Vec3>>,
                #[serde(skip_serializing_if = "Vec::is_empty")]
                threads: Vec<crate::thread::ThreadSpan>,
                /// Of a body that is a flat pattern.
                #[serde(skip_serializing_if = "Option::is_none")]
                flat: Option<&'a crate::timeline::FlatPattern>,
            }
            let part = self.part()?;
            let selected = only.map(|id| part.body(id)).transpose().map_err(js_error)?;
            let bodies = selected
                .map_or(part.bodies.as_slice(), std::slice::from_ref)
                .iter()
                .map(|body| {
                    let (record, _) = body
                        .solid
                        .body
                        .to_record()
                        .map_err(model::at("Read body edges"))
                        .map_err(js_error)?;
                    let face_keys = body.placed_face_keys(&record);
                    let faces: Vec<_> = (0..body.faces.len())
                        .map(|index| body.placed_flat_face(index, face_keys[index].as_ref()))
                        .collect();
                    let face_axes = body
                        .face_axes
                        .iter()
                        .zip(&faces)
                        .zip(&face_keys)
                        .map(|((axis, face), key)| {
                            let mut axis =
                                axis.clone().or_else(|| face.as_ref().map(FaceAxis::from))?;
                            if let Some(key) = key {
                                axis.key = key.clone();
                            }
                            Some(axis)
                        })
                        .collect();
                    Ok(DisplayBody {
                        id: body.id,
                        kind: body.kind,
                        open_edges: crate::timeline::open_edges(&record),
                        source_body: part.split_sources.get(&body.id).copied(),
                        seam_edges: part.split_seam_edges.get(&body.id).map(Vec::as_slice),
                        faces,
                        face_keys,
                        step_paint: body.step_paint.as_ref(),
                        face_axes,
                        threads: part.thread_guides(body.id),
                        flat: part.flat_patterns.get(&body.id),
                        round_centers: record
                            .faces
                            .iter()
                            .map(|face| match &face.surface {
                                solidcore_record::brep::Surface::Sphere { frame, .. }
                                | solidcore_record::brep::Surface::Torus { frame, .. } => {
                                    Some(frame.origin.into())
                                }
                                solidcore_record::brep::Surface::BallPatch { center, .. } => {
                                    Some((*center).into())
                                }
                                _ => None,
                            })
                            .collect(),
                        round_surfaces: record
                            .faces
                            .iter()
                            .map(|face| crate::timeline::round_surface(&record, face))
                            .collect(),
                        edges: body.edge_keys(&record),
                        face_edges: record
                            .faces
                            .iter()
                            .map(|face| {
                                face.loops
                                    .iter()
                                    .flat_map(|boundary| match boundary {
                                        solidcore_record::brep::Loop::Edges { edges } => {
                                            edges.as_slice()
                                        }
                                        _ => &[],
                                    })
                                    .map(|edge| edge.edge)
                                    .collect()
                            })
                            .collect(),
                        straight_edges: record
                            .edges
                            .iter()
                            .map(|edge| crate::timeline::straight_edge_points(&record, edge))
                            .collect(),
                        arc_centers: record
                            .edges
                            .iter()
                            .map(crate::timeline::edge_arc_center)
                            .collect(),
                        arc_normals: record
                            .edges
                            .iter()
                            .map(crate::timeline::edge_arc_normal)
                            .collect(),
                    })
                })
                .collect::<Result<Vec<_>, JsError>>()?;
            serde_json::to_string(&bodies)
                .map_err(model::at("Write display bodies"))
                .map_err(js_error)
        }
    }

    #[wasm_bindgen]
    pub struct ImportedNativeBody {
        material: Option<String>,
        name: String,
        record: Vec<u8>,
    }

    fn native(body: step_import::ImportedBody) -> Result<ImportedNativeBody, JsError> {
        let color = body.material.as_ref().and_then(|m| m.rgb());
        Ok(ImportedNativeBody {
            name: body.name,
            material: body
                .material
                .as_ref()
                .map(serde_json::to_string)
                .transpose()
                .map_err(model::at("Read STEP material"))
                .map_err(js_error)?,
            record: step_import::encode_painted_record(body.record, color, body.paint)
                .map_err(js_error)?,
        })
    }

    #[wasm_bindgen]
    impl ImportedNativeBody {
        pub fn material(&self) -> Option<String> {
            self.material.clone()
        }

        pub fn name(&self) -> String {
            self.name.clone()
        }

        pub fn take_record(&mut self) -> Vec<u8> {
            std::mem::take(&mut self.record)
        }
    }

    /// `progress`, when given, is called with the percent read each time it rises.
    fn with_progress<T>(
        progress: Option<js_sys::Function>,
        read: impl FnOnce(&step_import::Progress) -> T,
    ) -> T {
        match progress {
            Some(callback) => {
                // The kernel wants a listener that threads can share, and a JavaScript function
                // is not one: it stays with the thread that got it.
                thread_local! {
                    static LISTENER: std::cell::RefCell<Option<js_sys::Function>> =
                        const { std::cell::RefCell::new(None) };
                }
                LISTENER.set(Some(callback));
                let report = |percent: u32| {
                    LISTENER.with_borrow(|listener| {
                        if let Some(callback) = listener {
                            // A failing listener must not stop the read.
                            let _ = callback.call1(&JsValue::NULL, &JsValue::from(percent));
                        }
                    });
                };
                let result = read(&step_import::Progress::new(&report));
                LISTENER.set(None);
                result
            }
            None => read(&step_import::Progress::none()),
        }
    }

    /// Every body of a STEP file that can be read, placed in its world frame, with no layout.
    /// `progress` gets the percent read.
    #[wasm_bindgen]
    pub fn import_step_native(
        contents: &str,
        progress: Option<js_sys::Function>,
    ) -> Result<ImportedStep, JsError> {
        let read = with_progress(progress, |progress| {
            step_import::read_step(contents, progress)
        })
        .map_err(js_error)?;
        Ok(ImportedStep {
            bodies: read
                .contents
                .into_iter()
                .map(native)
                .collect::<Result<_, _>>()?,
            layout: None,
            warnings: read.warnings,
        })
    }

    /// The solids that a mesh became.
    #[wasm_bindgen]
    pub struct ConvertedMesh {
        records: Vec<Vec<u8>>,
        faceted: usize,
        faces: usize,
    }

    #[wasm_bindgen]
    impl ConvertedMesh {
        /// The native records of the bodies.
        pub fn take_records(&mut self) -> Vec<Uint8Array> {
            std::mem::take(&mut self.records)
                .iter()
                .map(|record| Uint8Array::from(record.as_slice()))
                .collect()
        }

        /// How many of the bodies kept the flat facets of the mesh.
        pub fn faceted(&self) -> usize {
            self.faceted
        }

        /// The faces of all the bodies.
        pub fn faces(&self) -> usize {
            self.faces
        }
    }

    /// The solids of a closed mesh: `positions` has three coordinates a vertex, multiplied by
    /// `scale` and placed by the rigid `placement`, and `triangles` three vertices a triangle.
    #[wasm_bindgen]
    pub fn convert_mesh(
        positions: &[f32],
        triangles: &[u32],
        scale: f64,
        placement: &[f64],
    ) -> Result<ConvertedMesh, JsError> {
        let positions: Vec<_> = positions
            .chunks_exact(3)
            .map(|p| solidcore::math::Vec3::new(p[0].into(), p[1].into(), p[2].into()))
            .collect();
        let triangles: Vec<_> = triangles
            .chunks_exact(3)
            .map(|t| [t[0], t[1], t[2]])
            .collect();
        if placement.len() != 16 {
            return Err(js_error("The placement must have 16 numbers.".into()));
        }
        let placement =
            [0, 1, 2, 3].map(|row| [0, 1, 2, 3].map(|column| placement[4 * row + column]));
        let converted = mesh_convert::convert_mesh(&positions, &triangles, scale, &placement)
            .map_err(js_error)?;
        Ok(ConvertedMesh {
            faceted: converted.faceted,
            faces: converted.faces,
            records: converted
                .records
                .into_iter()
                .map(step_import::encode_record)
                .collect::<Result<_, _>>()
                .map_err(js_error)?,
        })
    }

    /// A STEP file as the browser opens it: its bodies' native records, and, for an assembly,
    /// which part each belongs to and where each component places a part.
    #[wasm_bindgen]
    pub struct ImportedStep {
        bodies: Vec<ImportedNativeBody>,
        layout: Option<String>,
        warnings: Vec<String>,
    }

    #[wasm_bindgen]
    impl ImportedStep {
        pub fn take_bodies(&mut self) -> Vec<ImportedNativeBody> {
            std::mem::take(&mut self.bodies)
        }

        /// For an assembly, JSON `{ parts: { name, bodies: number[] }[], components: { part,
        /// matrix: number[16] }[] }`, the matrices column-major; none for a part.
        pub fn layout(&self) -> Option<String> {
            self.layout.clone()
        }

        /// What of the file could not be read, for the user.
        pub fn warnings(&self) -> Vec<String> {
            self.warnings.clone()
        }
    }

    /// `progress` gets the percent read each time it rises.
    #[wasm_bindgen]
    pub fn import_step_document(
        contents: &str,
        progress: Option<js_sys::Function>,
    ) -> Result<ImportedStep, JsError> {
        #[derive(Serialize)]
        struct Part {
            name: String,
            bodies: Vec<usize>,
        }
        #[derive(Serialize)]
        struct Component {
            part: usize,
            matrix: Vec<f64>,
        }
        #[derive(Serialize)]
        struct Layout {
            parts: Vec<Part>,
            components: Vec<Component>,
        }
        let step_import::StepRead { contents, warnings } = with_progress(progress, |progress| {
            step_import::read_step_document(contents, progress)
        })
        .map_err(js_error)?;
        match contents {
            step_import::StepDocument::Part(bodies) => Ok(ImportedStep {
                bodies: bodies.into_iter().map(native).collect::<Result<_, _>>()?,
                layout: None,
                warnings,
            }),
            step_import::StepDocument::Assembly(assembly) => {
                let mut bodies = Vec::new();
                let mut parts = Vec::new();
                for part in assembly.parts {
                    let start = bodies.len();
                    for body in part.bodies {
                        bodies.push(native(body)?);
                    }
                    parts.push(Part {
                        name: part.name,
                        bodies: (start..bodies.len()).collect(),
                    });
                }
                let components = assembly
                    .components
                    .into_iter()
                    .map(|(part, matrix)| Component {
                        part,
                        matrix: matrix.into_iter().flatten().collect(),
                    })
                    .collect();
                let layout = serde_json::to_string(&Layout { parts, components })
                    .map_err(model::at("Write STEP assembly"))
                    .map_err(js_error)?;
                Ok(ImportedStep {
                    bodies,
                    layout: Some(layout),
                    warnings,
                })
            }
        }
    }

    /// Tells `progress`, when given, how many times it was called.
    fn built_counter(progress: Option<js_sys::Function>) -> impl Fn() {
        let count = std::cell::Cell::new(0u32);
        move || {
            if let Some(callback) = &progress {
                count.set(count.get() + 1);
                // A failing listener must not stop the build.
                let _ = callback.call1(&JsValue::NULL, &JsValue::from(count.get()));
            }
        }
    }

    /// `progress` gets how many operations are built after each one; every body of an import
    /// counts as an operation.
    #[wasm_bindgen]
    pub fn rebuild_part(
        steps: &str,
        native_records: Option<Array>,
        progress: Option<js_sys::Function>,
    ) -> Result<Model, JsError> {
        let mut steps: Vec<Step> = serde_json::from_str(steps)
            .map_err(model::at("Read operations"))
            .map_err(js_error)?;
        let records = native_records.unwrap_or_default();
        let mut records = records.iter();
        for step in &mut steps {
            if let Step::NativeImport {
                count,
                records: own,
                ..
            } = step
            {
                *own = (0..*count)
                    .map(|_| {
                        records
                            .next()
                            .and_then(|value| value.dyn_into::<Uint8Array>().ok())
                            .map(|record| record.to_vec())
                            .ok_or_else(|| JsError::new("Missing binary imported solid"))
                    })
                    .collect::<Result<_, _>>()?;
            }
        }
        if records.next().is_some() {
            return Err(JsError::new("Unexpected binary imported solid"));
        }
        let (part, failure) = Part::replay_reporting(steps, &built_counter(progress));
        Ok(Model {
            part,
            failure,
            fillet_chain: Vec::new(),
            pull_meta: Vec::new(),
        })
    }

    /// Bodies placed in an assembly, read once from their native records, checked pair by pair.
    #[wasm_bindgen]
    /// Bodies of an assembly's parts, each read once from its native record, for checks and
    /// exports that place them by their components.
    pub struct AssemblyBodies {
        bodies: Vec<solidcore_ops::Body>,
    }

    #[wasm_bindgen]
    pub struct Overlap {
        volume: f64,
        mesh: Option<DisplayMesh>,
    }

    #[wasm_bindgen]
    impl Overlap {
        /// In mm³; 0 for bodies that only touch.
        pub fn volume(&self) -> f64 {
            self.volume
        }

        /// The shared solid in assembly coordinates, when it could be meshed.
        pub fn take_mesh(&mut self) -> Option<DisplayMesh> {
            self.mesh.take()
        }
    }

    impl Default for AssemblyBodies {
        fn default() -> Self {
            Self::new()
        }
    }

    #[wasm_bindgen]
    impl AssemblyBodies {
        #[wasm_bindgen(constructor)]
        pub fn new() -> Self {
            model::enable_kernel_fixes();
            Self { bodies: Vec::new() }
        }

        /// Read a body's native record; its index for the other methods.
        pub fn add(&mut self, record: Vec<u8>) -> Result<u32, JsError> {
            let saved = solidcore_record::native::decode(&record)
                .map_err(model::at("Read body"))
                .map_err(js_error)?;
            let (body, _) = solidcore_ops::Body::from_record(&saved.solid, true)
                .map_err(model::at("Build body"))
                .map_err(js_error)?;
            self.bodies.push(body);
            Ok((self.bodies.len() - 1) as u32)
        }

        /// How bodies `a` and `b` meet, each placed by 16 numbers of a column-major matrix: none
        /// when apart, a volume of 0 when they touch.
        pub fn overlap(
            &self,
            a: u32,
            pose_a: Vec<f64>,
            b: u32,
            pose_b: Vec<f64>,
        ) -> Result<Option<Overlap>, JsError> {
            let body = |index: u32| {
                self.bodies
                    .get(index as usize)
                    .ok_or_else(|| JsError::new("Unknown body"))
            };
            let pose_a = crate::pose(&pose_a).map_err(js_error)?;
            let pose_b = crate::pose(&pose_b).map_err(js_error)?;
            let found =
                crate::interference(body(a)?, &pose_a, body(b)?, &pose_b).map_err(js_error)?;
            Ok(match found {
                crate::interference::Contact::Apart => None,
                crate::interference::Contact::Touching => Some(Overlap {
                    volume: 0.0,
                    mesh: None,
                }),
                crate::interference::Contact::Overlap(shared, volume) => Some(Overlap {
                    volume,
                    mesh: model::mesh_body(&shared).ok().map(DisplayMesh),
                }),
            })
        }

        fn body(&self, index: u32) -> Result<&solidcore_ops::Body, JsError> {
            self.bodies
                .get(index as usize)
                .ok_or_else(|| JsError::new("Unknown body"))
        }

        /// Whether a body is a surface, which has an area and no volume.
        pub fn is_surface(&self, index: u32) -> Result<bool, JsError> {
            model::is_surface(self.body(index)?).map_err(js_error)
        }

        /// A solid's volume in mm³.
        pub fn volume(&self, index: u32) -> Result<f64, JsError> {
            let volume = self
                .body(index)?
                .volume(1e-8)
                .map_err(model::at("Measure body"))
                .map_err(js_error)?;
            Ok(volume.abs())
        }

        /// A surface's area in mm², of one of its two sides.
        pub fn area(&self, index: u32) -> Result<f64, JsError> {
            self.body(index)?
                .area(1e-8)
                .map_err(model::at("Measure body"))
                .map_err(js_error)
        }

        /// A body's mesh for printing, in its part's frame.
        pub fn print_mesh(&self, index: u32) -> Result<PrintMesh, JsError> {
            crate::print_mesh::print_mesh(self.body(index)?)
                .map(PrintMesh)
                .map_err(js_error)
        }

        /// Measure bodies where their components stand: `placements` a JSON list of
        /// `{ body, pose }`, each a body's index and 16 numbers placing it as
        /// [`AssemblyBodies::overlap`] takes them; `picks` JSON `PlacedPick`s naming the
        /// placements by index. The report as JSON.
        pub fn measure(&self, placements: &str, picks: &str) -> Result<String, JsError> {
            #[derive(serde::Deserialize)]
            struct Placement {
                body: u32,
                pose: Vec<f64>,
            }
            let placements: Vec<Placement> = serde_json::from_str(placements)
                .map_err(model::at("Read Measure placements"))
                .map_err(js_error)?;
            let picks: Vec<crate::measure::PlacedPick> = serde_json::from_str(picks)
                .map_err(model::at("Read Measure selection"))
                .map_err(js_error)?;
            let bodies = placements
                .iter()
                .map(|placement| {
                    let pose = crate::pose(&placement.pose)?;
                    let body = self
                        .body(placement.body)
                        .map_err(|_| "Unknown body".to_string())?;
                    crate::interference::placed(body, &pose)
                })
                .collect::<Result<Vec<_>, String>>()
                .map_err(js_error)?;
            let report = crate::measure::measure_placed(&bodies, &picks).map_err(js_error)?;
            serde_json::to_string(&report)
                .map_err(model::at("Write measurement"))
                .map_err(js_error)
        }

        /// STEP text for the assembly a JSON `AssemblySpec` describes.
        pub fn step(&self, spec: &str) -> Result<String, JsError> {
            let spec: crate::AssemblySpec = serde_json::from_str(spec)
                .map_err(model::at("Read assembly"))
                .map_err(js_error)?;
            crate::assembly_step(&spec, &self.bodies).map_err(js_error)
        }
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
