//! Cross Slots: sheets that cross, each slotted half way so that one goes into the other.

use std::collections::{BTreeMap, VecDeque};

use serde::Serialize;
use solidcore_ops::BooleanOp;
use solidcore_ops::boolean::boolean;
use solidcore_record::Vec3;

use super::combine::{separate_solids, solid_parts};
use super::sheet_metal::volume;
use super::steps::CrossSlotStep;
use super::tab_slot::{Changes, NOT_SOLID, Piece, array, walls_of};
use super::{BodyId, BodyKind, ModelBody, Part};
use crate::model::at;
use crate::sheet_metal::cross_slot::{self, CrossSlot, Crossing};
use crate::sheet_metal::tab_slot::Beside;

const FEW: &str = "Select two or more sheets that cross each other.";
const TWICE: &str = "A sheet can only be selected once.";
const ALL_CROSS: &str = "Three of the sheets cross each other, so that they cannot all go together. Make the slots of two of them at a time.";
const SLOTS_MEET: &str = "Two of the slots run into each other. Move the sheets further apart.";
const LEFT_IN: &str = "The sheets would still run into each other beside the slots.";

/// What Cross Slots made, to show in its panel.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct CrossSlotsMade {
    pub crossings: Vec<CrossingMade>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct CrossingMade {
    /// The first is slotted from above, as `line` goes, and the other one from below.
    pub bodies: [BodyId; 2],
    /// Where the slots meet.
    pub middle: [f64; 3],
    pub line: [f64; 3],
    /// Between the sheets, in degrees, from 90 down.
    pub angle: f64,
    /// Of the slot in each of them: how wide it is, and how deep from the edge.
    pub slots: [[f64; 2]; 2],
}

/// Two of the sheets, by their places in the step, and where they cross.
struct Pair {
    sheets: [usize; 2],
    crossings: Vec<Crossing>,
}

impl Part {
    pub(super) fn take_cross_slots(
        &mut self,
        id: u32,
        bodies: Vec<ModelBody>,
        made: CrossSlotsMade,
    ) {
        self.replace_bodies(bodies);
        self.cross_slots.insert(id, made);
    }

    /// The sheets with slots where they cross.
    pub(super) fn cross_slot(
        &self,
        step: &CrossSlotStep,
    ) -> Result<(Vec<ModelBody>, CrossSlotsMade), String> {
        cross_slot::check(&step.sizes)?;
        let clearance = step.sizes.clearance;
        if step.bodies.len() < 2 {
            return Err(FEW.into());
        }
        let mut sheets = Vec::with_capacity(step.bodies.len());
        for (index, &id) in step.bodies.iter().enumerate() {
            if step.bodies[..index].contains(&id) {
                return Err(TWICE.into());
            }
            let body = self.body(id)?;
            if body.kind != BodyKind::Solid {
                return Err(NOT_SOLID.into());
            }
            sheets.push(body);
        }
        let mut read = BTreeMap::new();
        let mut pairs = Vec::new();
        for (a, b) in crossed(&sheets)? {
            let [first, second] = [a, b].map(|sheet| sheets[sheet]);
            let Some(shared) = both(first, second)? else {
                continue;
            };
            let crossings = separate_solids(&shared, None)?
                .iter()
                .map(|(piece, _)| {
                    let (low, high) = piece.bounds().map_err(at("Read where sheets cross"))?;
                    let middle = (Vec3::from(low) + Vec3::from(high)) * 0.5;
                    let first = walls_of(&mut read, first)?.layer(middle)?;
                    let second = walls_of(&mut read, second)?.layer(middle)?;
                    Crossing::new(piece, middle, [first, second])
                })
                .collect::<Result<Vec<_>, _>>()?;
            pairs.push(Pair {
                sheets: [a, b],
                crossings,
            });
        }
        let above = from_above(sheets.len(), &pairs).map_err(|trouble| match trouble {
            Trouble::Alone(sheet) => format!(
                "Body #{} crosses none of the other sheets. Move it into them, or leave it out.",
                sheets[sheet].id
            ),
            Trouble::AllCross => ALL_CROSS.into(),
        })?;

        let mut slots = Vec::new();
        let mut made = Vec::new();
        let mut least = Beside::default();
        for Pair {
            sheets: pair,
            crossings,
        } in &pairs
        {
            for (place, crossing) in crossings.iter().enumerate() {
                let mut sizes = [[0.0; 2]; 2];
                for own in 0..2 {
                    let (sheet, other) = (sheets[pair[own]], sheets[pair[1 - own]]);
                    let up = above[pair[own]] != step.sizes.flip;
                    let solid = &sheet.solid.body;
                    let mut slot = crossing.slot(own, up, solid, &step.sizes)?;
                    if clearance < 0.0 {
                        let loose = slot.loose(clearance);
                        walls_of(&mut read, sheet)?.open(&slot.facing, &mut slot.block, &loose)?;
                    }
                    let called = format!("The slot in Body #{} for Body #{}", sheet.id, other.id);
                    let beside = slot.beside(walls_of(&mut read, sheet)?)?;
                    let size = slot.size(solid)?.filter(|_| !beside.bent).ok_or_else(|| {
                        format!(
                            "{called} runs into a bend or a wall of the sheet, so that the other one cannot be put in. Flip the slots."
                        )
                    })?;
                    least.take(&beside);
                    sizes[own] = size;
                    slots.push((pair[own], slot, other.id, place, called));
                }
                let own = usize::from(above[pair[0]] == step.sizes.flip);
                made.push(CrossingMade {
                    bodies: [own, 1 - own].map(|own| sheets[pair[own]].id),
                    middle: array(crossing.middle),
                    line: array(crossing.line),
                    angle: crossing.angle(),
                    slots: [own, 1 - own].map(|own| sizes[own]),
                });
            }
        }

        let bodies = sheets
            .iter()
            .enumerate()
            .map(|(index, sheet)| {
                let own = slots.iter().filter(|(of, ..)| *of == index);
                let changes = Changes {
                    slots: own
                        .map(|(_, slot, other, place, called)| piece(slot, *other, *place, called))
                        .collect(),
                    ..Changes::default()
                };
                let body = sheet.with_tabs_and_slots(step.id, &changes, SLOTS_MEET)?;
                if solid_parts(&body.solid.body)?.len() != solid_parts(&sheet.solid.body)?.len() {
                    return Err(format!("A slot would cut Body #{} in two.", sheet.id));
                }
                Ok(body)
            })
            .collect::<Result<Vec<_>, String>>()?;
        for &Pair { sheets: [a, b], .. } in &pairs {
            let mut left = both(&bodies[a], &bodies[b])?;
            if clearance < 0.0 {
                // What tight slots are to hold is in the way on purpose.
                let ids = [a, b].map(|sheet| sheets[sheet].id);
                for (sheet, slot, other, ..) in &slots {
                    if ids.contains(&sheets[*sheet].id)
                        && ids.contains(other)
                        && let Some(body) = left
                    {
                        let loose = slot.loose(clearance).body(&slot.facing.site)?;
                        left = boolean(body, loose, BooleanOp::Subtract)
                            .map_err(at("Find where sheets cross"))?;
                    }
                }
            }
            if let Some(left) = left
                && volume(&left)? > 1e-6
            {
                return Err(LEFT_IN.into());
            }
        }
        Ok((
            bodies,
            CrossSlotsMade {
                crossings: made,
                warnings: least.warnings("sheet"),
            },
        ))
    }
}

fn piece(slot: &CrossSlot, other: BodyId, place: usize, called: &str) -> Piece {
    Piece {
        site: slot.facing.site.clone(),
        block: slot.block,
        name: Some(format!("cross:{other}:{place}")),
        called: called.into(),
        strict: false,
    }
}

/// What two sheets have in common.
fn both(a: &ModelBody, b: &ModelBody) -> Result<Option<solidcore_ops::Body>, String> {
    let [a, b] = [a, b].map(|sheet| sheet.solid.body.copy().map_err(at("Copy a sheet")));
    boolean(a?, b?, BooleanOp::Intersect).map_err(at("Find where sheets cross"))
}

/// The pairs of sheets whose bounds overlap.
fn crossed(sheets: &[&ModelBody]) -> Result<Vec<(usize, usize)>, String> {
    let bounds = sheets
        .iter()
        .map(|sheet| sheet.solid.body.bounds().map_err(at("Measure a sheet")))
        .collect::<Result<Vec<_>, _>>()?;
    let overlap = |a: usize, b: usize| {
        let ((from, to), (start, end)) = (&bounds[a], &bounds[b]);
        (0..3).all(|axis| from[axis] < end[axis] && start[axis] < to[axis])
    };
    Ok((0..sheets.len())
        .flat_map(|a| (a + 1..sheets.len()).map(move |b| (a, b)))
        .filter(|&(a, b)| overlap(a, b))
        .collect())
}

#[derive(Debug, PartialEq)]
enum Trouble {
    /// A sheet crosses no other.
    Alone(usize),
    /// Sheets cross in a ring of an odd number.
    AllCross,
}

/// Which sheets are slotted from above, so that the two of each pair are not slotted the same way.
/// The first of those that hang together is.
fn from_above(count: usize, pairs: &[Pair]) -> Result<Vec<bool>, Trouble> {
    let mut above = vec![None; count];
    for first in 0..count {
        if above[first].is_some() {
            continue;
        }
        above[first] = Some(true);
        let mut next = VecDeque::from([first]);
        let mut alone = true;
        while let Some(sheet) = next.pop_front() {
            for &Pair { sheets: [a, b], .. } in pairs {
                if a != sheet && b != sheet {
                    continue;
                }
                alone = false;
                let other = if a == sheet { b } else { a };
                if above[other].is_none() {
                    above[other] = above[sheet].map(|up: bool| !up);
                    next.push_back(other);
                } else if above[other] == above[sheet] {
                    return Err(Trouble::AllCross);
                }
            }
        }
        if alone {
            return Err(Trouble::Alone(first));
        }
    }
    Ok(above.into_iter().map(|up| up == Some(true)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sheets_that_cross_are_slotted_from_two_sides() {
        let ways = |count, pairs: &[[usize; 2]]| {
            let pairs: Vec<Pair> = pairs
                .iter()
                .map(|&sheets| Pair {
                    sheets,
                    crossings: Vec::new(),
                })
                .collect();
            from_above(count, &pairs)
        };
        // Two by two, in any order.
        let grid = ways(4, &[[0, 1], [0, 3], [1, 2], [2, 3]]);
        assert_eq!(grid, Ok(vec![true, false, true, false]));
        // Two crosses apart from each other.
        assert_eq!(
            ways(4, &[[0, 1], [2, 3]]),
            Ok(vec![true, false, true, false])
        );
        assert_eq!(ways(3, &[[0, 1]]), Err(Trouble::Alone(2)));
        assert_eq!(ways(3, &[[0, 1], [1, 2], [0, 2]]), Err(Trouble::AllCross));
    }
}
