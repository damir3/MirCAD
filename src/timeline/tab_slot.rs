//! Tab & Slot: tabs added to sheets, and slots for them cut in the walls that the sheets face.

use std::collections::BTreeMap;
use std::collections::btree_map::Entry;

use serde::Serialize;
use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::history::{Made, recorded_into};
use solidcore_ops::{Body, BooleanOp, Error};
use solidcore_record::Vec3;

use super::naming::finish_body;
use super::sheet_metal::{Names, label, volume};
use super::sheets::{Label, MISSING_SHEET_FACE};
use super::steps::{EdgeKey, FaceKey, FacePick, TabJoint, TabSlotStep};
use super::{BodyId, BodyKind, ModelBody, Part};
use crate::model::at;
use crate::sheet_metal::flange::Site;
use crate::sheet_metal::sites;
use crate::sheet_metal::tab_slot::{self, Beside, Block, CLEAR, Facing, Flaw, Row, Walls};

const TWICE: &str = "An edge can only be selected once.";
pub(super) const NOT_SOLID: &str = "Tabs and slots need solid sheets, not surfaces.";
const ONE_SHEET: &str = "Walls of one sheet need a gap and a clearance of at least 0.01 mm between them, or they become one and cannot be laid flat.";
const SLOTS_MEET: &str =
    "Two of the slots run into each other. Change their width, number or offsets.";
const TABS_RUN_IN: &str =
    "The tabs run into the sheet they are on or into each other. Change their sizes or offsets.";

/// What a Tab & Slot made, to show in its panel.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct TabSlotMade {
    /// Of the edges that were found.
    pub joints: Vec<JointMade>,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct JointMade {
    /// Which of the joints of the step it is.
    pub joint: usize,
    pub wall: FacePick,
    /// The end of the edge that the first offset is from.
    pub start: [f64; 3],
    /// How long the edge is, and the ways along it from there and out of the sheet.
    pub edge: f64,
    pub along: [f64; 3],
    pub out: [f64; 3],
    pub count: u32,
    pub width: f64,
    /// How far the tabs come out of the edge.
    pub length: f64,
    /// Along the edge and across it, on the wall.
    pub slot: [f64; 2],
    /// From the narrow side of the sheet to the wall, where it is closest.
    pub gap: f64,
    /// Between the sheet and the wall, in degrees.
    pub angle: f64,
}

/// The bodies with tabs and slots, and how many of the joints were not found.
pub(super) struct TabSlotted {
    bodies: Vec<ModelBody>,
    pub missing: usize,
    made: TabSlotMade,
}

/// A tab or a slot, and the place of it among those of the step.
pub(super) struct Piece {
    /// What the block is laid out from.
    pub site: Site,
    pub block: Block,
    /// Names its faces, if the edge has a name.
    pub name: Option<String>,
    /// How a message calls it.
    pub called: String,
    /// Whether nothing else may be cut into, such as a hole.
    pub strict: bool,
}

/// What a body gets.
#[derive(Default)]
pub(super) struct Changes {
    pub slots: Vec<Piece>,
    pub tabs: Vec<Piece>,
}

impl Part {
    pub(super) fn take_tab_slot(&mut self, id: u32, made: TabSlotted) {
        self.replace_bodies(made.bodies);
        self.tab_slots.insert(id, made.made);
    }

    /// Puts bodies in the place of those with the same ids. A preview has none yet.
    pub(super) fn replace_bodies(&mut self, bodies: Vec<ModelBody>) {
        for body in bodies {
            match self.bodies.iter_mut().find(|slot| slot.id == body.id) {
                Some(slot) => *slot = body,
                None => self.bodies.push(body),
            }
        }
    }

    /// The bodies with tabs and slots, or none when none of the joints is still there.
    pub(super) fn tab_slot(&self, step: &TabSlotStep) -> Result<Option<TabSlotted>, String> {
        let sizes = &step.sizes;
        if step.joints.is_empty() {
            return Err("Select edges of a sheet.".into());
        }
        tab_slot::check(sizes)?;
        let places = self.tab_sites(&step.joints)?;

        let mut read = BTreeMap::new();
        let mut changes = BTreeMap::<BodyId, Changes>::new();
        let mut joints = Vec::new();
        let mut least = Beside::default();
        for (index, (joint, site)) in step.joints.iter().zip(&places).enumerate() {
            let Some(site) = site else {
                continue;
            };
            let row = Row::new(sizes, site.length, site.thickness)?;
            let Some((wall, facing)) = self.wall_facing(&mut read, joint, site, &row)? else {
                continue;
            };
            let source = joint.edge.body;
            let clear = if sizes.make.slots() {
                facing.gap.min(facing.clear(sizes.clearance))
            } else {
                facing.gap
            };
            if source == wall.body && sizes.make.tabs() && clear < CLEAR {
                return Err(ONE_SHEET.into());
            }
            let edge = match &joint.edge.edge {
                EdgeKey::Faces { faces: [a, b] } => Some(format!(
                    "edge:{}:{}|{}:{}",
                    a.feature, a.role, b.feature, b.role
                )),
                _ => None,
            };
            if sizes.make.slots() {
                least.take(&Beside {
                    strip: row.strip(sizes, facing.thickness),
                    ..Beside::default()
                });
            }
            for (place, center) in row.centers().enumerate() {
                let [tab, mut slot] =
                    Block::tab_and_slot(site, sizes, &row, &facing, place, center)?;
                let piece = |block, site: &Site, kind: &str| Piece {
                    site: site.clone(),
                    block,
                    name: edge.as_ref().map(|edge| format!("{edge}/{kind}:{place}")),
                    called: match step.joints.len() {
                        1 => format!("Slot {}", place + 1),
                        _ => format!("Slot {} of edge {}", place + 1, index + 1),
                    },
                    strict: true,
                };
                if sizes.make.slots() {
                    let walls = walls_of(&mut read, self.body(wall.body)?)?;
                    if sizes.clearance < 0.0 {
                        let loose = slot.without([sizes.clearance; 2]);
                        walls.open(&facing, &mut slot, &loose)?;
                    }
                    let piece = piece(slot, &facing.site, "slot");
                    if !walls.even(&facing, &slot)? {
                        return Err(format!(
                            "{} is where the wall has another thickness.",
                            piece.called
                        ));
                    }
                    let beside = walls.beside(&facing, &slot)?;
                    if beside.bent {
                        return Err(format!("{} {}.", piece.called, Flaw::Cuts.message()));
                    }
                    least.take(&beside);
                    changes.entry(wall.body).or_default().slots.push(piece);
                }
                if sizes.make.tabs() {
                    let tabs = &mut changes.entry(source).or_default().tabs;
                    tabs.push(piece(tab, site, "tab"));
                }
            }
            let length = facing.length(sizes);
            let [from, to] = facing.across(site, length);
            joints.push(JointMade {
                joint: index,
                wall,
                start: array(site.origin),
                edge: site.length,
                along: array(site.along),
                out: array(site.out),
                count: row.count,
                width: row.width,
                length,
                slot: [row.width, to - from].map(|size| size + 2.0 * sizes.clearance),
                gap: facing.gap,
                angle: facing.angle(),
            });
        }
        if joints.is_empty() {
            return Ok(None);
        }

        let mut bodies = Vec::with_capacity(changes.len());
        for (id, changes) in changes {
            bodies.push(
                self.body(id)?
                    .with_tabs_and_slots(step.id, &changes, SLOTS_MEET)?,
            );
        }
        Ok(Some(TabSlotted {
            bodies,
            missing: step.joints.len() - joints.len(),
            made: TabSlotMade {
                joints,
                warnings: least.warnings("wall"),
            },
        }))
    }

    /// Where the edge of each joint is, or none for one that is not found.
    fn tab_sites(&self, joints: &[TabJoint]) -> Result<Vec<Option<Site>>, String> {
        let mut groups = BTreeMap::<BodyId, Vec<usize>>::new();
        for (index, joint) in joints.iter().enumerate() {
            let group = groups.entry(joint.edge.body).or_default();
            if group
                .iter()
                .any(|&other| joints[other].edge.edge == joint.edge.edge)
            {
                return Err(TWICE.into());
            }
            group.push(index);
        }
        let mut places: Vec<Option<Site>> = joints.iter().map(|_| None).collect();
        for (id, group) in groups {
            let source = self.body(id)?;
            if source.kind != BodyKind::Solid {
                return Err(NOT_SOLID.into());
            }
            let (record, _) = source
                .solid
                .body
                .to_record()
                .map_err(at("Read the sheet"))?;
            let (found, edges): (Vec<usize>, Vec<usize>) = group
                .into_iter()
                .filter_map(|index| {
                    Some((index, source.edge_index(&record, &joints[index].edge.edge)?))
                })
                .unzip();
            for (index, site) in found
                .into_iter()
                .zip(sites(&source.solid.body, &edges, false)?)
            {
                places[index] = Some(site);
            }
        }
        Ok(places)
    }

    /// The wall the edge of a joint faces: the one chosen, if it is found, or else the nearest.
    fn wall_facing<'a>(
        &'a self,
        read: &mut BTreeMap<BodyId, Walls<'a>>,
        joint: &TabJoint,
        site: &Site,
        row: &Row,
    ) -> Result<Option<(FacePick, Facing)>, String> {
        if let Some(pick) = &joint.wall {
            let body = self.body(pick.body)?;
            if body.kind != BodyKind::Solid {
                return Err(NOT_SOLID.into());
            }
            let Some(face) = body.face_index(&pick.face) else {
                return Ok(None);
            };
            let facing = walls_of(read, body)?.facing(site, row, face)?;
            return Ok(Some((pick.clone(), facing)));
        }
        let mut nearest: Option<(&ModelBody, usize, f64)> = None;
        for body in self.solids() {
            if let Some((face, gap)) = walls_of(read, body)?.nearest(site, row)?
                && nearest.is_none_or(|(.., other)| gap < other)
            {
                nearest = Some((body, face, gap));
            }
        }
        let (body, face, _) = nearest.ok_or(tab_slot::NO_WALL)?;
        let facing = walls_of(read, body)?.facing(site, row, face)?;
        let name: Option<FaceKey> = body.face_keys().swap_remove(face);
        let pick = FacePick {
            body: body.id,
            face: name.ok_or(MISSING_SHEET_FACE)?,
        };
        Ok(Some((pick, facing)))
    }
}

pub(super) fn array(vector: Vec3) -> [f64; 3] {
    [vector.x, vector.y, vector.z]
}

/// The body read for its walls, once for all the joints.
pub(super) fn walls_of<'a, 'b>(
    read: &'b mut BTreeMap<BodyId, Walls<'a>>,
    body: &'a ModelBody,
) -> Result<&'b mut Walls<'a>, String> {
    Ok(match read.entry(body.id) {
        Entry::Occupied(known) => known.into_mut(),
        Entry::Vacant(place) => place.insert(Walls::new(&body.solid.body)?),
    })
}

impl ModelBody {
    /// This sheet with slots cut in it, and then tabs added. `meet` says that slots overlap.
    pub(super) fn with_tabs_and_slots(
        &self,
        feature: u32,
        changes: &Changes,
        meet: &str,
    ) -> Result<ModelBody, String> {
        let base = &self.solid.body;
        let (_, order) = base.to_record().map_err(at("Read the sheet"))?;
        let run = Label::next_run();
        let mut names = Names::new();
        let mut build = |pieces: &[Piece]| -> Result<Vec<Body>, String> {
            pieces
                .iter()
                .map(|piece| {
                    let body = piece.block.body(&piece.site)?;
                    if let Some(name) = &piece.name {
                        label(&body, run, &mut names, |point, normal, _| {
                            let role = piece.block.role(&piece.site, point, normal)?;
                            let key = FaceKey {
                                feature,
                                role: format!("{name}/{role}"),
                                place: Default::default(),
                            };
                            Some((key, None))
                        })?;
                    }
                    Ok(body)
                })
                .collect()
        };
        let cutters = build(&changes.slots)?;
        let tabs = build(&changes.tabs)?;
        let size = |pieces: &[Piece]| -> Result<f64, String> {
            pieces.iter().map(|piece| piece.block.volume()).sum()
        };
        let whole = volume(base)?;
        let near = 1e-6 * whole.max(1.0);

        let mut kept = whole;
        let (body, history) = recorded_into(base, &order, Made::Plain, || {
            let mut sheet = base.copy()?;
            if !cutters.is_empty() {
                sheet = boolean(sheet, union_all(cutters)?, BooleanOp::Subtract)?
                    .ok_or(Error::Empty)?;
                kept = sheet.volume(1e-9)?;
            }
            if tabs.is_empty() {
                return Ok(sheet);
            }
            union_all(std::iter::once(sheet).chain(tabs).collect())
        })
        .map_err(at("Make tabs and slots"))?;
        if (whole - kept - size(&changes.slots)?).abs() > near {
            // Something is amiss with a slot, or it is open at a side of the wall.
            let taken = self.taken(&changes.slots)?;
            if (whole - kept - taken).abs() > near {
                return Err(meet.into());
            }
        }
        if (volume(&body)? - kept - size(&changes.tabs)?).abs() > near {
            return Err(TABS_RUN_IN.into());
        }
        let mut body = finish_body(self.id, body, Some((self, &history)), feature, &[])?;
        body.name_labelled(feature, run, &names)?;
        Ok(body)
    }

    /// How much the slots take, each by itself, or what is wrong with one of them.
    fn taken(&self, slots: &[Piece]) -> Result<f64, String> {
        let mut taken = 0.0;
        for slot in slots {
            let sheet = self.solid.body.copy().map_err(at("Copy the sheet"))?;
            let piece = boolean(sheet, slot.block.body(&slot.site)?, BooleanOp::Intersect)
                .map_err(at("Measure a slot"))?;
            if slot.strict
                && let Some(flaw) = slot.block.flaw(&slot.site, piece.as_ref())?
            {
                return Err(format!("{} {}.", slot.called, flaw.message()));
            }
            taken += piece.as_ref().map_or(Ok(0.0), volume)?;
        }
        Ok(taken)
    }
}
