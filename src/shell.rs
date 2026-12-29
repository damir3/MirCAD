use serde::{Deserialize, Serialize};
use solidcore::offset::offset_executive::p2::{OffsetOptions, ShellOptions};
use solidcore::offset::thin_features::shell_brep;
use solidcore::prism::shell::routes_taken;
use solidcore_ops::history::{FaceOrigin, History, Made, recorded_into};
use solidcore_ops::offset::{self, offset_faces, offset_sheet};
use solidcore_ops::tangent::tangent_face_chain_ordered;
use solidcore_ops::{Body, CheckLevel, Order};
use solidcore_record::brep::Brep;

use crate::model::{at, new_kernel};
use crate::pull::PullFrame;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellDirection {
    #[default]
    Inside,
    Outside,
    Both,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellParameters {
    #[serde(default)]
    pub direction: ShellDirection,
    #[serde(default = "default_thickness")]
    pub inside_thickness: f64,
    #[serde(default = "default_thickness")]
    pub outside_thickness: f64,
    #[serde(default = "default_tangent_chain")]
    pub tangent_chain: bool,
}

fn default_thickness() -> f64 {
    2.0
}

fn default_tangent_chain() -> bool {
    true
}

impl ShellParameters {
    fn offsets(&self) -> Result<(f64, f64), String> {
        let (inside, outside) = match self.direction {
            ShellDirection::Inside => (self.inside_thickness, 0.0),
            ShellDirection::Outside => (0.0, self.outside_thickness),
            ShellDirection::Both => (self.inside_thickness, self.outside_thickness),
        };
        let valid = |value: f64| (1e-6..=1e6).contains(&value);
        if (matches!(self.direction, ShellDirection::Outside) || valid(inside))
            && (matches!(self.direction, ShellDirection::Inside) || valid(outside))
            && inside + outside <= 1e6
        {
            Ok((inside, outside))
        } else {
            Err("Enter valid shell thicknesses.".into())
        }
    }
}

#[derive(Default, Serialize)]
pub struct ShellFrame {
    pub inside: Option<PullFrame>,
    pub outside: Option<PullFrame>,
}

pub(crate) struct ShellResult {
    pub body: Body,
    pub history: History,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub frame: ShellFrame,
    #[cfg(any(test, target_arch = "wasm32"))]
    pub opened: Vec<usize>,
}

pub(crate) fn hollow(
    base: &Body,
    record: &Brep,
    order: &Order,
    picks: &[usize],
    params: &ShellParameters,
    preview: bool,
) -> Result<ShellResult, String> {
    let (inside, outside) = params.offsets()?;
    let opened = if params.tangent_chain && !picks.is_empty() {
        tangent_face_chain_ordered(base, order, picks, 1e-3)
            .map_err(at("Find tangent faces"))?
            .members
    } else {
        picks.to_vec()
    };
    if opened.len() == record.faces.len() {
        return Err("Leave at least one face to form the shell.".into());
    }

    let (body, history) = if inside > 0.0 && outside > 0.0 {
        shell_both(base, order, &opened, inside, outside)?
    } else {
        let thickness = outside - inside;
        recorded_into(base, order, Made::Offset, || {
            let (copy, order) = base.copy_with_order(order)?;
            shell(&copy, &order, &opened, thickness)?;
            Ok(copy)
        })
        .map_err(at("Shell"))?
    };
    #[cfg(any(test, target_arch = "wasm32"))]
    let frame = if preview {
        wall_frame(
            base,
            record,
            order,
            picks.last().copied(),
            &opened,
            &body,
            &history,
            params.direction,
        )
    } else {
        ShellFrame::default()
    };
    #[cfg(not(any(test, target_arch = "wasm32")))]
    let _ = preview;
    Ok(ShellResult {
        body,
        history,
        #[cfg(any(test, target_arch = "wasm32"))]
        frame,
        #[cfg(any(test, target_arch = "wasm32"))]
        opened,
    })
}

/// Hollows `body` with walls of `thickness`, inward if negative.
///
/// The kernel makes the shell of a plain prism in a faster way that lists the new faces in
/// another order. Their names hold their places in the list, so sketches and holes on the walls of
/// saved documents would move to other walls: such a shell is made again the way of all others.
fn shell(body: &Body, order: &Order, open: &[usize], thickness: f64) -> solidcore_ops::Result<()> {
    let (plain, plain_order) = body.copy_with_order(order)?;
    let before = routes_taken();
    offset::shell(body, order, open, thickness)?;
    if routes_taken() == before {
        return Ok(());
    }
    let open: Vec<_> = open.iter().map(|&face| plain_order.faces[face]).collect();
    let options = ShellOptions {
        offset: OffsetOptions {
            distance: thickness,
            extend_convex_edges: true,
            merge_results: true,
        },
        create_offset_solid: true,
        merge_sheet_side_walls: true,
    };
    let made = shell_brep(&mut new_kernel(), &plain.lock(), options, &open);
    if let Ok(made) = made.map(Body::new)
        && made.is_manifold_solid()?
        && made.check(CheckLevel::All)?.is_valid()
    {
        std::mem::swap(&mut *body.lock(), &mut *made.lock());
    }
    Ok(())
}

fn shell_both(
    base: &Body,
    order: &Order,
    opened: &[usize],
    inside: f64,
    outside: f64,
) -> Result<(Body, History), String> {
    let kept: Vec<_> = (0..order.faces.len())
        .filter(|i| !opened.contains(i))
        .collect();
    // Keep the opening surfaces at their original location while moving the walls out.
    let (outer, outer_history) = recorded_into(base, order, Made::Plain, || {
        let (copy, order) = base.copy_with_order(order)?;
        if opened.is_empty() {
            offset_sheet(&copy, outside)?;
        } else {
            offset_faces(&copy, &order, &kept, outside)?;
        }
        Ok(copy)
    })
    .map_err(at("Offset outer shell walls"))?;
    let (_, outer_order) = outer.to_record().map_err(at("Read outer shell walls"))?;
    let mut openings = Vec::new();
    for source in opened {
        let before = openings.len();
        openings.extend(
            outer_history
                .faces
                .iter()
                .enumerate()
                .filter_map(|(face, entry)| {
                    (entry.origins.as_slice() == [FaceOrigin::Face(*source)]).then_some(face)
                }),
        );
        if before == openings.len() {
            return Err("An opening disappeared while offsetting the outer shell walls.".into());
        }
    }
    let mut history = solidcore_ops::history::recorded(&outer, &outer_order, Made::Offset, || {
        shell(&outer, &outer_order, &openings, -(inside + outside))
    })
    .map_err(at("Shell"))?;
    for entry in &mut history.faces {
        let mut origins = Vec::new();
        for origin in &entry.origins {
            match *origin {
                FaceOrigin::Face(index) => {
                    origins.extend(outer_history.faces[index].origins.iter().copied())
                }
                FaceOrigin::OffsetOf(index) => origins.extend(
                    outer_history.faces[index]
                        .origins
                        .iter()
                        .filter_map(|origin| match *origin {
                            FaceOrigin::Face(source) => Some(FaceOrigin::OffsetOf(source)),
                            _ => None,
                        }),
                ),
                FaceOrigin::AlongEdge(index) => origins.extend(
                    outer_history.edges[index]
                        .iter()
                        .map(|&source| FaceOrigin::AlongEdge(source)),
                ),
            }
        }
        origins.sort_unstable();
        origins.dedup();
        entry.origins = origins;
    }
    for edges in &mut history.edges {
        let mut sources: Vec<_> = edges
            .iter()
            .flat_map(|&edge| outer_history.edges[edge].iter().copied())
            .collect();
        sources.sort_unstable();
        sources.dedup();
        *edges = sources;
    }
    Ok((outer, history))
}

#[cfg(any(test, target_arch = "wasm32"))]
fn wall_frame(
    base: &Body,
    record: &Brep,
    order: &Order,
    last: Option<usize>,
    opened: &[usize],
    body: &Body,
    history: &History,
    direction: ShellDirection,
) -> ShellFrame {
    let Ok((result, result_order)) = body.to_record() else {
        return ShellFrame::default();
    };

    // Use a boundary edge of the last opening. If its neighbors were also removed,
    // walk through that opening until a retained wall is reached.
    let opening = last
        .map(|face| opening_walls(base, record, order, face, opened))
        .unwrap_or_default();
    let closed = (0..record.faces.len()).filter_map(|face| {
        if last.is_some() {
            return None;
        }
        let frame = crate::pull::pull_face_frame(base, record, order, face).ok()?;
        Some((face, None, frame.origin))
    });
    let mut fallback = ShellFrame::default();
    for (source, opening, probe) in opening.into_iter().chain(closed) {
        let frame_at = |origin| {
            history
                .faces
                .iter()
                .enumerate()
                .filter(|(_, entry)| entry.origins.contains(&origin))
                .filter_map(|(face, _)| {
                    if let Some(opening) = opening {
                        let edges = face_edges(&result, face).filter(|&edge| {
                            result.edges[edge].uses.iter().any(|usage| {
                                let neighbor = usage.face as usize;
                                neighbor != face
                                    && history.faces[neighbor].origins.iter().any(|origin| {
                                        matches!(*origin, FaceOrigin::Face(source) | FaceOrigin::OffsetOf(source) if source == opening)
                                    })
                            })
                        });
                        edges
                            .filter_map(|edge| {
                                let near =
                                    body.edge_closest_point(&result_order, edge, probe).ok()??;
                                let normal = body
                                    .face_normal_at_point(&result_order, face, near.point)
                                    .ok()
                                    .flatten()
                                    .or_else(|| {
                                        body.face_normal_at_edge(&result_order, edge, face).ok()
                                    })?;
                                Some((
                                    PullFrame {
                                        origin: near.point,
                                        normal: normal.value,
                                    },
                                    near.distance,
                                ))
                            })
                            .min_by(|a, b| a.1.total_cmp(&b.1))
                    } else {
                        let near = body
                            .closest_to_point(&result_order, &[face], &[], probe)
                            .ok()??;
                        let sample = crate::pull::pull_face_frame(body, &result, &result_order, face).ok();
                        let point = sample.map_or(near.to, |sample| {
                            let point = std::array::from_fn(|i| near.to[i] * 0.8 + sample.origin[i] * 0.2);
                            body.closest_to_point(&result_order, &[face], &[], point)
                                .ok().flatten().map_or(near.to, |point| point.to)
                        });
                        let frame = body.face_normal_at_point(&result_order, face, point)
                            .ok().flatten().map(|normal| PullFrame { origin: point, normal: normal.value })
                            .or(sample)?;
                        Some((frame, near.distance))
                    }
                })
                .min_by(|a, b| a.1.total_cmp(&b.1))
                .map(|(frame, _)| frame)
        };
        let frame = ShellFrame {
            inside: if matches!(direction, ShellDirection::Outside) {
                None
            } else {
                frame_at(FaceOrigin::OffsetOf(source))
            },
            outside: if matches!(direction, ShellDirection::Inside) {
                None
            } else {
                let origin = if matches!(direction, ShellDirection::Both) {
                    FaceOrigin::Face(source)
                } else {
                    FaceOrigin::OffsetOf(source)
                };
                frame_at(origin)
            },
        };
        if (matches!(direction, ShellDirection::Outside) || frame.inside.is_some())
            && (matches!(direction, ShellDirection::Inside) || frame.outside.is_some())
        {
            return frame;
        }
        fallback.inside = fallback.inside.or(frame.inside);
        fallback.outside = fallback.outside.or(frame.outside);
    }
    fallback
}

#[cfg(any(test, target_arch = "wasm32"))]
fn face_edges(record: &Brep, face: usize) -> impl Iterator<Item = usize> + '_ {
    use solidcore_record::brep::Loop;

    record.faces[face]
        .loops
        .iter()
        .filter_map(|boundary| match boundary {
            Loop::Edges { edges } => Some(edges),
            _ => None,
        })
        .flatten()
        .map(|edge| edge.edge as usize)
}

#[cfg(any(test, target_arch = "wasm32"))]
fn opening_walls(
    body: &Body,
    record: &Brep,
    order: &Order,
    last: usize,
    opened: &[usize],
) -> Vec<(usize, Option<usize>, [f64; 3])> {
    use std::collections::{HashSet, VecDeque};

    let mut queue = VecDeque::from([last]);
    let mut visited = HashSet::from([last]);
    let mut walls = Vec::new();
    while let Some(face) = queue.pop_front() {
        let mut adjacent = Vec::new();
        for index in face_edges(record, face) {
            for usage in &record.edges[index].uses {
                let neighbor = usage.face as usize;
                if neighbor == face {
                    continue;
                }
                if opened.contains(&neighbor) {
                    if visited.insert(neighbor) {
                        queue.push_back(neighbor);
                    }
                } else {
                    adjacent.push((
                        index,
                        neighbor,
                        body.edge_length(order, index, 1e-3).unwrap_or_default(),
                    ));
                }
            }
        }
        adjacent.sort_by(|a, b| b.2.total_cmp(&a.2));
        for (edge, wall, _) in adjacent {
            if let Some(point) = body
                .edge_points(order, edge, 3)
                .ok()
                .and_then(|p| p.get(1).copied())
            {
                walls.push((wall, Some(face), point));
            }
        }
    }
    walls
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_offsets_each_wall_from_the_original_and_anchors_to_the_opening() {
        let base = solidcore_ops::make_box([0.0; 3], [10.0; 3]).unwrap();
        let (record, order) = base.to_record().unwrap();
        let top = (0..order.faces.len())
            .find(|&i| base.face_centroid(&order, i, 1e-8).unwrap().centroid[2] > 9.9)
            .unwrap();
        for (direction, open_volume, closed_volume) in [
            (ShellDirection::Inside, 424.0, 488.0),
            (ShellDirection::Outside, 1352.0, 1744.0),
            (ShellDirection::Both, 1776.0, 2232.0),
        ] {
            let params = ShellParameters {
                direction,
                inside_thickness: 1.0,
                outside_thickness: 2.0,
                tangent_chain: true,
            };
            let opened = hollow(&base, &record, &order, &[top], &params, true).unwrap();
            assert_eq!(opened.opened, [top]);
            let volume = opened.body.volume(1e-8).unwrap();
            assert!((volume - open_volume).abs() < 1e-6, "open volume {volume}");
            for (frame, offset) in [(opened.frame.inside, 1.0), (opened.frame.outside, -2.0)] {
                if let Some(frame) = frame {
                    let axis = (0..2)
                        .find(|&axis| frame.normal[axis].abs() > 0.99)
                        .unwrap();
                    let position = frame.origin[axis];
                    assert!(
                        (position - offset).abs() < 1e-6
                            || (position - (10.0 - offset)).abs() < 1e-6
                    );
                    assert!((frame.origin[2] - 10.0).abs() < 1e-6);
                } else {
                    assert!(matches!(
                        (direction, offset),
                        (ShellDirection::Inside, -2.0) | (ShellDirection::Outside, 1.0)
                    ));
                }
            }
            let closed = hollow(&base, &record, &order, &[], &params, false).unwrap();
            let volume = closed.body.volume(1e-8).unwrap();
            assert!(
                (volume - closed_volume).abs() < 1e-6,
                "closed volume {volume}"
            );
        }
        let bottom = (0..order.faces.len())
            .find(|&i| base.face_centroid(&order, i, 1e-8).unwrap().centroid[2] < 0.1)
            .unwrap();
        let params = ShellParameters {
            direction: ShellDirection::Both,
            inside_thickness: 1.0,
            outside_thickness: 2.0,
            tangent_chain: false,
        };
        let near_top = hollow(&base, &record, &order, &[bottom, top], &params, true).unwrap();
        let near_bottom = hollow(&base, &record, &order, &[top, bottom], &params, true).unwrap();
        for frame in [
            near_top.frame.inside.unwrap(),
            near_top.frame.outside.unwrap(),
        ] {
            assert!((frame.origin[2] - 10.0).abs() < 1e-6);
        }
        for frame in [
            near_bottom.frame.inside.unwrap(),
            near_bottom.frame.outside.unwrap(),
        ] {
            assert!(frame.origin[2].abs() < 1e-6);
        }
        assert!((base.volume(1e-8).unwrap() - 1000.0).abs() < 1e-6);
    }
    #[test]
    fn shell_opens_the_smooth_neighbours_of_a_selected_face() {
        use solidcore_ops::sweep::{Curve, DraftCorner, extrude};
        use std::f64::consts::FRAC_PI_2;

        let profile = [
            Curve::Line {
                start: [-10.0, 0.0, 0.0],
                end: [10.0, 0.0, 0.0],
            },
            Curve::Arc {
                center: [10.0, 5.0, 0.0],
                axis: [0.0, 0.0, 1.0],
                reference: [1.0, 0.0, 0.0],
                radius: 5.0,
                start: -FRAC_PI_2,
                end: FRAC_PI_2,
            },
            Curve::Line {
                start: [10.0, 10.0, 0.0],
                end: [0.0, 10.0, 0.0],
            },
            Curve::Line {
                start: [0.0, 10.0, 0.0],
                end: [0.0, 15.0, 0.0],
            },
            Curve::Line {
                start: [0.0, 15.0, 0.0],
                end: [-10.0, 15.0, 0.0],
            },
            Curve::Line {
                start: [-10.0, 15.0, 0.0],
                end: [-10.0, 0.0, 0.0],
            },
        ];
        let base = extrude(
            &profile,
            [0.0, 0.0, 1.0],
            10.0,
            0.0,
            DraftCorner::default(),
            true,
        )
        .unwrap();
        let (record, order) = base.to_record().unwrap();
        let seed = (0..order.faces.len())
            .find(|&face| base.face_centroid(&order, face, 1e-8).unwrap().centroid[1].abs() < 1e-6)
            .unwrap();
        let params: ShellParameters = serde_json::from_str("{}").unwrap();
        assert!(params.tangent_chain);
        let output = hollow(&base, &record, &order, &[seed], &params, true).unwrap();
        assert_eq!(output.opened.len(), 3);
        assert_eq!(output.opened[0], seed);
        assert!(output.frame.inside.is_some());
        assert!(output.body.is_manifold_solid().unwrap());
    }
}
