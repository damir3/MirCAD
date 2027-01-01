//! STEP physical properties are separate from the presentation styles of bodies and faces.
use std::collections::HashMap;

use serde::Serialize;
use solidcore_ops::Order;
use solidcore_record::{
    brep::envelope::{FacePaint, Paint},
    step::product::{Colour, ProductStructure},
};
use solidcore_step::{
    material::{self, Target},
    p21::{Exchange, Param},
    topology::Solid,
    units,
};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Color([u8; 3], u8);

impl Color {
    fn rgb(self) -> [f32; 3] {
        self.0.map(|n| n as f32 / 255.)
    }
    fn opacity(self) -> f32 {
        self.1 as f32 / 255.
    }
}

#[derive(Clone, Default, Serialize)]
pub(crate) struct Material {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    density: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<[u8; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    opacity: Option<f32>,
}

pub(super) struct Materials {
    physical: HashMap<u64, Material>,
    colors: HashMap<u64, Color>,
}

// Some Autodesk exports give a named density in kg/m³ as kg·m³. Accept only
// that exact convention, and only while reading the material properties.
fn autodesk_volume(ex: &Exchange, item: &[Param]) -> Option<u64> {
    if item.first()?.as_str()? != "density measure"
        || !matches!(item.get(1)?,Param::Typed(t,_) if t=="POSITIVE_RATIO_MEASURE")
    {
        return None;
    }
    let list = ex
        .get(item.get(2)?.as_ref_id()?)?
        .record("DERIVED_UNIT")?
        .first()?
        .as_list()?;
    let [a, b] = list else { return None };
    let element = |p: &Param| {
        let id = p.as_ref_id()?;
        let e = ex.get(id)?.record("DERIVED_UNIT_ELEMENT")?;
        Some((id, e.first()?.as_ref_id()?, e.get(1)?.as_i64()?))
    };
    let (a, b) = (element(a)?, element(b)?);
    let (mass, length) = if a.2 == 1 { (a, b) } else { (b, a) };
    (mass.2 == 1
        && length.2 == 3
        && units::grams(ex, mass.1)? == 1000.
        && units::length_mm(ex, length.1)? == 1000.)
        .then_some(length.0)
}

impl Materials {
    pub(super) fn read(ex: &mut Exchange, structure: &ProductStructure) -> Self {
        if ex
            .originating_system
            .starts_with("Autodesk Translation Framework")
        {
            let ids: Vec<_> = ex
                .entities
                .values()
                .filter_map(|e| autodesk_volume(ex, e.record("MEASURE_REPRESENTATION_ITEM")?))
                .collect();
            for id in ids {
                if let Some(e) = ex.entities.get_mut(&id).and_then(|e| {
                    e.records
                        .iter_mut()
                        .find(|r| r.name == "DERIVED_UNIT_ELEMENT")
                }) {
                    e.params[1] = Param::Int(-3);
                }
            }
        }
        let mut physical = HashMap::new();
        for stated in material::read(ex) {
            let m = Material {
                name: stated.name,
                density: stated.density,
                ..Default::default()
            };
            match stated.target {
                Target::Definition(def) => {
                    let Some(index) = structure.definitions.iter().position(|d| d.entity == def)
                    else {
                        continue;
                    };
                    for rep in super::representation_closure(structure, index) {
                        for item in &structure.representations[rep].items {
                            physical.entry(item.entity).or_insert_with(|| m.clone());
                        }
                    }
                }
                Target::Items { items, .. } => {
                    for id in items {
                        physical.insert(id, m.clone());
                    }
                }
            }
        }
        let mut colors = HashMap::new();
        for style in &structure.styles {
            if let Some(color) = style.surface.iter().find_map(|s| {
                let rgb = match s.rendering.as_ref().or(s.fill.as_ref())? {
                    Colour::Rgb { rgb, .. } => *rgb,
                    Colour::PreDefined { rgb, .. } => (*rgb)?,
                };
                let byte = |x: f64| (255. * x.clamp(0., 1.)).round() as u8;
                Some(Color(
                    rgb.map(byte),
                    byte(1. - s.transparency.unwrap_or(0.)),
                ))
            }) {
                colors.insert(style.item, color);
            }
        }
        Self { physical, colors }
    }

    pub(super) fn for_body(&self, solid: &Solid) -> (Option<Material>, FaceColors) {
        let mut base = self.colors.get(&solid.item).copied();
        let mut faces = Vec::new();
        let mut counts = HashMap::new();
        for (i, id) in solid.face_origin.iter().enumerate() {
            if let Some(&color) = self.colors.get(id) {
                *counts.entry(color).or_insert(0usize) += 1;
                faces.push((i, color));
            }
        }
        // A uniform face style overrides the body's own style. If a body only
        // has face styles, use the most common one as its editable material.
        if base.is_none() || faces.len() == solid.face_origin.len() && !faces.is_empty() {
            base = faces.iter().map(|&(_, c)| c).max_by_key(|c| counts[c]);
        }
        let mut material = self.physical.get(&solid.item).cloned();
        if let Some(c) = base {
            let m = material.get_or_insert_default();
            m.color = Some(c.0);
            m.opacity = Some(c.opacity());
            faces.retain(|(_, color)| *color != c);
        }
        (material, FaceColors(faces))
    }
}

pub(super) struct FaceColors(Vec<(usize, Color)>);

impl FaceColors {
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    // The record is saved in canonical order. Map each colour through the
    // kernel's face IDs, never by the position of the face in the STEP shell.
    pub(super) fn paint(&self, input: &Order, output: &Order) -> Option<Paint> {
        let indices: HashMap<_, _> = output
            .faces
            .iter()
            .enumerate()
            .map(|(i, id)| (id, i))
            .collect();
        let faces: Vec<_> = self
            .0
            .iter()
            .filter_map(|&(i, c)| {
                let face = *indices.get(input.faces.get(i)?)? as u32;
                Some(FacePaint {
                    face,
                    color: c.rgb(),
                    opacity: c.opacity(),
                })
            })
            .collect();
        (!faces.is_empty()).then_some(Paint { opacity: 1., faces })
    }
}

impl Material {
    pub(crate) fn rgb(&self) -> Option<[f32; 3]> {
        self.color.map(|rgb| Color(rgb, 255).rgb())
    }
}
