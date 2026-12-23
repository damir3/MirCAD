use std::collections::HashMap;

use solidcore_ops::Body;
use solidcore_tess::{MeshSpec, MeshTolerance, WeldedMesh, mesh};

use crate::model::{at, body_size};
use crate::timeline::BodyKind;

pub(crate) fn print_mesh(body: &Body) -> Result<WeldedMesh, String> {
    let (record, _) = body.to_record().map_err(at("Read B-rep"))?;
    if BodyKind::of(&record) == BodyKind::Surface {
        return Err("A surface cannot be printed. Export a solid.".into());
    }
    let size = body_size(body)?;
    let spec = MeshSpec::chord(MeshTolerance::export_of(size).chord);
    let (plan, stats) = mesh(&record, &spec, size, None).map_err(at("Tessellate for export"))?;
    if let Some(face) = stats.lenient.first() {
        return Err(format!(
            "Could not tessellate face {} for export: {}",
            face.face, face.reason
        ));
    }
    let (mesh, refused) = plan.welded().map_err(at("Join mesh vertices"))?;
    if let Some(face) = refused.first() {
        return Err(format!(
            "Could not tessellate face {} for export: {}",
            face.face, face.reason
        ));
    }
    if mesh.triangles.is_empty() {
        return Err("The body has no triangles to export.".into());
    }
    if mesh
        .positions
        .iter()
        .any(|p| !p.x.is_finite() || !p.y.is_finite() || !p.z.is_finite())
    {
        return Err("The export mesh contains non-finite coordinates.".into());
    }
    validate_edges(&mesh)?;
    Ok(mesh)
}

fn validate_edges(mesh: &WeldedMesh) -> Result<(), String> {
    // A printable boundary uses each edge twice, once in each direction.
    let mut directions = HashMap::<_, u8>::new();
    for &[a, b, c] in &mesh.triangles {
        for (from, to) in [(a, b), (b, c), (c, a)] {
            if from == to || from as usize >= mesh.positions.len() {
                return Err("The export mesh contains an invalid triangle.".into());
            }
            let used = directions.entry((from.min(to), from.max(to))).or_default();
            let direction = if from < to { 1 } else { 2 };
            if *used & direction != 0 {
                return Err(
                    "The export mesh has a non-manifold or inconsistently oriented edge.".into(),
                );
            }
            *used |= direction;
        }
    }
    if directions.values().any(|&used| used != 3) {
        return Err("The export mesh has an open boundary.".into());
    }
    Ok(())
}
