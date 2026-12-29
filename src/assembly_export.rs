//! An assembly as a STEP product structure: a product per part with its bodies, and the
//! assembly's product placing each part by its components.

use serde::Deserialize;
use solidcore_ops::Body;
use solidcore_step::write::product::{Colour, ExportBody, ExportProduct, Header, products};

use crate::interference::Pose;
use crate::model::at;

/// What to write, as the browser sends it: bodies are indices into the bodies it has added.
#[derive(Deserialize)]
pub struct AssemblySpec {
    pub name: String,
    pub parts: Vec<PartSpec>,
    pub components: Vec<ComponentSpec>,
}

#[derive(Deserialize)]
pub struct PartSpec {
    pub name: String,
    pub bodies: Vec<BodySpec>,
}

#[derive(Deserialize)]
pub struct BodySpec {
    pub body: usize,
    pub name: String,
    /// sRGB from 0 to 1, and opacity.
    #[serde(default)]
    pub color: Option<[f32; 4]>,
}

#[derive(Deserialize)]
pub struct ComponentSpec {
    /// An index into `parts`.
    pub part: usize,
    pub name: String,
    /// 16 numbers of a column-major matrix: the part's frame in the assembly.
    pub pose: Vec<f64>,
}

/// STEP text (AP242) for an assembly of parts placed by its components. One part without
/// components is written as itself, not as an assembly.
pub fn assembly_step(spec: &AssemblySpec, bodies: &[Body]) -> Result<String, String> {
    let alone = spec.components.is_empty() && spec.parts.len() == 1;
    if spec.components.is_empty() && !alone {
        return Err("The assembly has no components to export.".into());
    }
    let records = spec
        .parts
        .iter()
        .map(|part| {
            part.bodies
                .iter()
                .map(|entry| {
                    let body = bodies.get(entry.body).ok_or("Unknown body")?;
                    let (record, _) = body.to_record().map_err(at("Read body"))?;
                    Ok(record)
                })
                .collect::<Result<Vec<_>, String>>()
        })
        .collect::<Result<Vec<_>, String>>()?;
    // The part number is the product's id in the file. The name fills it, as programs that
    // read the file may take products with the same id for one part.
    let mut list = spec
        .parts
        .iter()
        .zip(&records)
        .map(|(part, records)| ExportProduct {
            name: part.name.clone(),
            part_number: part.name.clone(),
            revision: String::new(),
            bodies: part
                .bodies
                .iter()
                .zip(records)
                .map(|(entry, record)| ExportBody {
                    name: entry.name.clone(),
                    record,
                    color: entry.color.map(|[red, green, blue, opacity]| Colour {
                        rgb: [red, green, blue],
                        opacity,
                        name: String::new(),
                    }),
                    faces: Vec::new(),
                    layer: String::new(),
                    material: None,
                })
                .collect(),
            children: Vec::new(),
        })
        .collect::<Vec<_>>();
    let children = spec
        .components
        .iter()
        .map(|component| {
            if component.part >= spec.parts.len() {
                return Err("Unknown part".to_string());
            }
            let pose: Pose = crate::interference::pose(&component.pose)?;
            Ok((component.part, pose, component.name.clone()))
        })
        .collect::<Result<Vec<_>, String>>()?;
    if !alone {
        list.push(ExportProduct {
            name: spec.name.clone(),
            part_number: spec.name.clone(),
            revision: String::new(),
            bodies: Vec::new(),
            children,
        });
    }
    let header = Header {
        file_name: format!("{}.step", spec.name),
        originating_system: "MirCAD".into(),
        ..Header::default()
    };
    products(&list, list.len() - 1, &header).map_err(at("Write STEP"))
}

#[cfg(test)]
mod tests {
    use super::{AssemblySpec, BodySpec, ComponentSpec, PartSpec, assembly_step};
    use solidcore_ops::{make_box, make_cylinder, placed_bodies};
    use solidcore_record::step::product;
    use solidcore_step::p21;

    fn moved(x: f64, y: f64, z: f64) -> Vec<f64> {
        vec![
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, x, y, z, 1.0,
        ]
    }

    #[test]
    fn components_place_each_part_once_written() {
        crate::model::enable_kernel_fixes();
        let bodies = vec![
            make_box([0.0, 0.0, 0.0], [10.0, 10.0, 10.0]).unwrap(),
            make_cylinder([0.0, 0.0, 0.0], 2.0, 10.0).unwrap(),
        ];
        let spec = AssemblySpec {
            name: "Gearbox".into(),
            parts: vec![
                PartSpec {
                    name: "Housing".into(),
                    bodies: vec![BodySpec {
                        body: 0,
                        name: "Shell".into(),
                        color: Some([0.8, 0.2, 0.2, 1.0]),
                    }],
                },
                PartSpec {
                    name: "Pin".into(),
                    bodies: vec![BodySpec {
                        body: 1,
                        name: "Rod".into(),
                        color: None,
                    }],
                },
            ],
            components: vec![
                ComponentSpec {
                    part: 0,
                    name: "Housing:1".into(),
                    pose: moved(0.0, 0.0, 0.0),
                },
                ComponentSpec {
                    part: 1,
                    name: "Pin:1".into(),
                    pose: moved(20.0, 0.0, 0.0),
                },
                ComponentSpec {
                    part: 1,
                    name: "Pin:2".into(),
                    pose: moved(30.0, 5.0, 0.0),
                },
            ],
        };
        let text = assembly_step(&spec, &bodies).unwrap();
        let exchange = p21::parse(&text).unwrap();
        let structure = product::read(&exchange).unwrap();
        let names = structure
            .products
            .iter()
            .map(|product| product.name.as_str())
            .collect::<Vec<_>>();
        for name in ["Gearbox", "Housing", "Pin"] {
            assert!(names.contains(&name), "{names:?}");
        }
        // Each product has an id of its own.
        for name in ["Gearbox", "Housing", "Pin"] {
            assert!(
                text.contains(&format!("PRODUCT('{name}','{name}'")),
                "{text}"
            );
        }
        assert_eq!(structure.occurrences.len(), 3);
        // The pin is written once and placed twice.
        assert_eq!(text.matches("MANIFOLD_SOLID_BREP").count(), 2, "{text}");
        let placed = placed_bodies(&structure).unwrap();
        assert_eq!(placed.len(), 3);
        let mut origins = placed
            .iter()
            .map(|body| [body.transform[3][0], body.transform[3][1]])
            .collect::<Vec<_>>();
        origins.sort_by(|a, b| a[0].total_cmp(&b[0]));
        assert_eq!(origins, [[0.0, 0.0], [20.0, 0.0], [30.0, 5.0]]);
        assert!(text.contains("Pin:2"));
    }

    #[test]
    fn a_part_without_components_is_written_as_a_part() {
        crate::model::enable_kernel_fixes();
        let bodies = vec![make_box([0.0, 0.0, 0.0], [10.0, 10.0, 10.0]).unwrap()];
        let spec = AssemblySpec {
            name: "File".into(),
            parts: vec![PartSpec {
                name: "Bracket".into(),
                bodies: vec![BodySpec {
                    body: 0,
                    name: "Plate".into(),
                    color: None,
                }],
            }],
            components: Vec::new(),
        };
        let text = assembly_step(&spec, &bodies).unwrap();
        let structure = product::read(&p21::parse(&text).unwrap()).unwrap();
        assert_eq!(structure.products.len(), 1);
        assert_eq!(structure.products[0].name, "Bracket");
        assert!(structure.occurrences.is_empty());
        assert!(text.contains("Plate"));
    }

    #[test]
    fn an_empty_assembly_is_refused() {
        let spec = AssemblySpec {
            name: "Empty".into(),
            parts: Vec::new(),
            components: Vec::new(),
        };
        assert!(assembly_step(&spec, &[]).is_err());
    }
}
