//! The spaces that surfaces enclose together, for Boundary Fill.

use solidcore::boolean::api_brep::non_manifold_boolean;
use solidcore::boolean::operand_tolerances::matched_tolerances;
use solidcore::geom::a_object::BooleanOperation;
use solidcore::geom::attribute::{Attribute, Behavior, ids};
use solidcore::heal::stitch::p2::find_and_set_infinite_region;
use solidcore::topology::brep::p1::{SetRegionVoidType, regions};
use solidcore::topology::brep::p3::brep_copy;
use solidcore::topology::brep::p5::{make_manifold, set_alternating_void_flags};
use solidcore::{Brep, EntityRef};
use solidcore_convert::brep::{to_kernel, to_record};
use solidcore_ops::Body;

use crate::model::{at, new_kernel};

/// A space with nothing in it.
pub(crate) struct Space {
    pub body: Body,
    /// The faces each of its faces lies on, among those of all the tools one after another.
    pub faces: Vec<Vec<usize>>,
}

/// The spaces `tools` enclose, surfaces and the skins of solids alike. None holds a part of
/// another. More than `most` of them are refused.
pub(crate) fn spaces(tools: &[Body], most: usize) -> Result<Vec<Space>, String> {
    let mut kernel = new_kernel();
    let mut whole: Option<Brep> = None;
    let mut first = 0i64;
    for tool in tools {
        let (record, _) = tool.to_record().map_err(at("Read a tool"))?;
        let (mut next, order) = to_kernel(&mut kernel, &record, true).map_err(at("Read a tool"))?;
        for &face in &order.faces {
            let mark = Attribute::long(ids::USER_1, first, Behavior::Copy);
            next.add_attribute(EntityRef::Face(face), mark)
                .map_err(at("Follow a tool"))?;
            first += 1;
        }
        whole = Some(match whole {
            None => next,
            Some(mut whole) => {
                matched_tolerances(&mut kernel, &mut whole, &mut next)
                    .map_err(at("Match tools"))?;
                let merged =
                    non_manifold_boolean(&mut kernel, whole, next, BooleanOperation::Merge)
                        .map_err(at("Bring the tools together"))?;
                let mut merged = merged.result;
                // A merge may leave another region marked as the outside.
                find_and_set_infinite_region(
                    &mut kernel,
                    &mut merged,
                    None,
                    SetRegionVoidType::InfiniteRegionOnly,
                    None,
                )
                .map_err(at("Find the outside of the tools"))?;
                merged
            }
        });
    }
    let mut whole = whole.ok_or("Select surfaces, bodies or planes.")?;
    whole.refresh_cached_topology();
    let read = |body: &Brep| regions(body, None).map_err(at("Read the enclosed spaces"));
    let infinite = whole.infinite_region();
    let all = read(&whole)?;
    let count = all.len().saturating_sub(1);
    if count > most {
        return Err(format!(
            "These tools make {count} cells, more than the {most} one step can hold. Choose fewer tools."
        ));
    }
    let mut spaces = Vec::with_capacity(count);
    for (index, region) in all.into_iter().enumerate() {
        if Some(region) == infinite {
            continue;
        }
        let mut space = brep_copy(&mut kernel, &whole).map_err(at("Copy the tools"))?;
        // A copy keeps the order of the regions, not their numbers.
        let region = read(&space)?[index];
        make_manifold(&mut kernel, &mut space, Some(&[region]), false)
            .map_err(at("Take an enclosed space"))?;
        // What the space holds is outside of it, not more of it.
        set_alternating_void_flags(&mut space).map_err(at("Take an enclosed space"))?;
        space.refresh_cached_topology();
        let (record, output) =
            to_record(&mut kernel, &mut space).map_err(at("Read an enclosed space"))?;
        let (body, imported) =
            Body::from_record(&record, true).map_err(at("Make an enclosed space"))?;
        let (_, order) = body.to_record().map_err(at("Read an enclosed space"))?;
        let from = imported.record_faces();
        let faces = order
            .faces
            .iter()
            .map(|face| {
                from.get(face).map_or_else(Vec::new, |&index| {
                    crate::fillet::marks(&space, EntityRef::Face(output.faces[index as usize]))
                })
            })
            .collect();
        spaces.push(Space { body, faces });
    }
    Ok(spaces)
}
