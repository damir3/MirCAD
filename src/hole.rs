use std::f64::consts::TAU;

use serde::Deserialize;
use solidcore_ops::Body;
use solidcore_ops::sweep::{Curve, revolve};
use solidcore_record::{Vec2, Vec3};

use crate::model::at;
use crate::timeline::{BodyId, EdgeKey, FaceKey};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HoleStep {
    pub id: u32,
    pub target: BodyId,
    pub face: FaceKey,
    pub position: HolePosition,
    pub diameter: f64,
    pub depth: Option<f64>,
    pub tip_angle: Option<f64>,
    pub thread_depth: Option<f64>,
    pub seat: HoleSeat,
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HolePosition {
    Face {
        center: Vec2,
        references: Vec<HoleReference>,
        anchor: Option<Vec3>,
    },
    #[serde(alias = "sketch")]
    Points { sites: Vec<HoleSite> },
}

#[derive(Clone, Deserialize)]
pub struct HoleSite {
    pub key: String,
    pub point: Vec3,
}

#[derive(Clone, Deserialize)]
pub struct HoleReference {
    pub edge: EdgeKey,
    pub normal: Vec2,
    pub distance: f64,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HoleSeat {
    Simple,
    Counterbore { diameter: f64, depth: f64 },
    Countersink { diameter: f64, angle: f64 },
}

pub(crate) const MISSING_HOLE_REFERENCE: &str =
    "A Hole face or reference edge is missing or ambiguous. Select it again.";

const MIN_SIZE: f64 = 1e-6;
const MAX_SIZE: f64 = 1e6;

pub(crate) fn reference_center(center: Vec2, lines: &[(Vec2, f64)]) -> Result<Vec2, String> {
    let dot = |a: Vec2, b: Vec2| a.x * b.x + a.y * b.y;
    match lines {
        [] => Ok(center),
        [(n, d)] => Ok(center + *n * (*d - dot(center, *n))),
        [(a, da), (b, db)] => {
            let determinant = a.x * b.y - a.y * b.x;
            if determinant.abs() <= 1e-8 {
                return Err("Choose two nonparallel reference edges for Hole.".into());
            }
            Ok(Vec2::new(
                (da * b.y - a.y * db) / determinant,
                (a.x * db - da * b.x) / determinant,
            ))
        }
        _ => Err("Choose up to two reference edges for Hole.".into()),
    }
}

impl HoleStep {
    pub(crate) fn check_material_depth(
        &self,
        profile: &[(Vec2, &str)],
        available: f64,
        tolerance: f64,
    ) -> Result<(), String> {
        let seat_depth = match self.seat {
            HoleSeat::Simple => 0.0,
            _ => profile[2].0.y,
        };
        if seat_depth > available + tolerance {
            return Err(
                "The Hole entry seat is deeper than the material under the selected point.".into(),
            );
        }
        if let Some(thread_depth) = self.thread_depth {
            let max_depth = self.depth.unwrap_or(available).min(available) - seat_depth;
            if !(MIN_SIZE..=MAX_SIZE).contains(&thread_depth)
                || thread_depth > max_depth + tolerance
            {
                return Err(
                    "Thread depth must fit within the full-diameter portion of the Hole.".into(),
                );
            }
        }
        Ok(())
    }

    pub(crate) fn profile(
        &self,
        through_depth: f64,
        lead: f64,
    ) -> Result<Vec<(Vec2, &'static str)>, String> {
        let size = |value: f64| (MIN_SIZE..=MAX_SIZE).contains(&value);
        let cone_slope = |angle: f64| {
            if !angle.is_finite() || angle <= 0.0 || angle >= 180.0 {
                return Err("Enter an angle between 0 and 180 degrees.".to_string());
            }
            Ok((angle.to_radians() / 2.0).tan())
        };
        if !size(self.diameter) || self.depth.is_some_and(|depth| !size(depth)) {
            return Err("Enter a positive Hole diameter and depth.".into());
        }
        let depth = self.depth.unwrap_or(through_depth);
        let radius = self.diameter / 2.0;
        let mut profile = vec![(Vec2::new(0.0, -lead), "outside")];
        match self.seat {
            HoleSeat::Simple => profile.push((Vec2::new(radius, -lead), "wall")),
            HoleSeat::Counterbore {
                diameter,
                depth: seat_depth,
            } => {
                if !size(diameter)
                    || !size(seat_depth)
                    || diameter <= self.diameter
                    || seat_depth >= depth
                {
                    return Err(
                        "Counterbore needs a larger diameter and a shallower depth than the Hole."
                            .into(),
                    );
                }
                profile.extend([
                    (Vec2::new(diameter / 2.0, -lead), "counterbore"),
                    (Vec2::new(diameter / 2.0, seat_depth), "shoulder"),
                    (Vec2::new(radius, seat_depth), "wall"),
                ]);
            }
            HoleSeat::Countersink { diameter, angle } => {
                let slope = cone_slope(angle)?;
                let seat_depth = (diameter - self.diameter) / (2.0 * slope);
                if !size(diameter) || !size(seat_depth) || seat_depth >= depth {
                    return Err(
                        "Countersink needs a larger diameter and must fit within the Hole depth."
                            .into(),
                    );
                }
                profile.extend([
                    (
                        Vec2::new(diameter / 2.0 + lead * slope, -lead),
                        "countersink",
                    ),
                    (Vec2::new(radius, seat_depth), "wall"),
                ]);
            }
        }
        let tip_height = if let (Some(_), Some(angle)) = (self.depth, self.tip_angle) {
            let height = radius / cone_slope(angle)?;
            if !size(height) {
                return Err("The Tip Angle makes the drill point too short or too long.".into());
            }
            height
        } else {
            0.0
        };
        profile.push((
            Vec2::new(radius, depth),
            if tip_height > 0.0 { "tip" } else { "bottom" },
        ));
        profile.push((Vec2::new(0.0, depth + tip_height), "axis"));
        Ok(profile)
    }
}

pub(crate) fn cutter(
    profile: &[(Vec2, &str)],
    center: Vec3,
    radial: Vec3,
    axis: Vec3,
) -> Result<Body, String> {
    let world = |p: Vec2| center + radial * p.x + axis * p.y;
    let curves: Vec<_> = profile
        .iter()
        .zip(profile.iter().cycle().skip(1))
        .map(|((a, _), (b, _))| Curve::Line {
            start: world(*a).into(),
            end: world(*b).into(),
        })
        .collect();
    revolve(&curves, center.into(), axis.into(), TAU, true).map_err(at("Make Hole cutter"))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::{Part, Step};

    fn box_step(id: u32, x: f64, height: f64) -> Step {
        serde_json::from_value(json!({
            "kind": "primitive", "id": id, "plane": { "axis": "XY", "offset": 0.0 },
            "point": [x, 0.0, 0.0], "operation": "new",
            "shape": { "type": "box", "length": 30.0, "width": 20.0, "height": height }
        }))
        .unwrap()
    }

    #[test]
    fn hole_cuts_blind_tips_and_entry_seats_with_exact_volume() {
        for (seat, tip, extra) in [
            (json!({"kind":"simple"}), None, 0.0),
            (
                json!({"kind":"simple"}),
                Some(118.0),
                4.0 * (2.0 / 59.0_f64.to_radians().tan()) / 3.0,
            ),
            (
                json!({"kind":"simple"}),
                Some(135.0),
                4.0 * (2.0 / 67.5_f64.to_radians().tan()) / 3.0,
            ),
            (
                json!({"kind":"counterbore", "diameter":8.0, "depth":2.0}),
                None,
                24.0,
            ),
            (
                json!({"kind":"countersink", "diameter":8.0, "angle":90.0}),
                None,
                32.0 / 3.0,
            ),
        ] {
            let (part, failure) = Part::replay(vec![
                box_step(1, 0.0, 10.0),
                serde_json::from_value(json!({
                    "kind":"hole", "id":2, "target":1, "face":{"feature":1,"role":"end"},
                    "position":{"kind":"face","center":[0.0,0.0],"references":[]},
                    "diameter":4.0, "depth":5.0, "tipAngle":tip, "seat":seat,
                }))
                .unwrap(),
            ]);
            assert!(failure.is_none(), "{seat}: {failure:?}");
            let part = part.unwrap();
            let target = part.body(1).unwrap();
            let removed = 6000.0 - target.solid.volume().unwrap();
            assert!(
                (removed - (20.0 + extra) * std::f64::consts::PI).abs() < 1e-3,
                "{seat}: {removed}"
            );
            assert!(
                target
                    .face_keys()
                    .iter()
                    .flatten()
                    .any(|key| key.role == "hole:center:wall")
            );
        }
    }

    #[test]
    fn hole_replays_several_through_sites_on_one_target() {
        for height in [10.0, 14.0] {
            let (part, failure) = Part::replay(vec![box_step(1, 0.0, height), box_step(2, 40.0, height), serde_json::from_value(json!({
                "kind":"hole", "id":3, "target":1, "face":{"feature":1,"role":"end"},
                "position":{"kind":"sketch","sites":[{"key":"a","point":[-6.0,0.0,height]}, {"key":"b","point":[6.0,0.0,height]}]},
                "diameter":4.0, "depth":null, "tipAngle":null, "seat":{"kind":"simple"},
            })).unwrap()]);
            assert!(failure.is_none(), "{failure:?}");
            let part = part.unwrap();
            let target = part.body(1).unwrap();
            assert!(
                (target.solid.volume().unwrap() - height * (600.0 - 8.0 * std::f64::consts::PI))
                    .abs()
                    < 1e-3
            );
            assert!((part.body(2).unwrap().solid.volume().unwrap() - height * 600.0).abs() < 1e-3);
        }
    }

    #[test]
    fn hole_projects_a_center_onto_the_entry_face_and_can_enlarge_a_round_opening() {
        let entry = json!({"feature": 1, "role": "end"});
        let hole = |id, diameter, position| {
            serde_json::from_value(json!({
                "kind": "hole", "id": id, "target": 1, "face": entry, "position": position,
                "diameter": diameter, "depth": null, "tipAngle": null, "seat": {"kind":"simple"}
            }))
            .unwrap()
        };
        let (part, failure) = Part::replay(vec![
            box_step(1, 0.0, 10.0),
            hole(
                2,
                4.0,
                json!({"kind":"face", "center":[0.0,0.0], "references":[]}),
            ),
            hole(
                3,
                6.0,
                json!({"kind":"face", "center":[1.0,1.0], "references":[], "anchor":[0.0,0.0,42.0]}),
            ),
            hole(
                4,
                4.0,
                json!({"kind":"points", "sites":[{"key":"c", "point":[8.0,0.0,-3.0]}]}),
            ),
        ]);
        assert!(failure.is_none(), "{failure:?}");
        let part = part.unwrap();
        let expected = (600.0 - 13.0 * std::f64::consts::PI) * 10.0;
        assert!((part.body(1).unwrap().solid.volume().unwrap() - expected).abs() < 1e-3);
    }

    #[test]
    fn hole_edge_offsets_follow_the_resized_entry_face() {
        for length in [30.0, 46.0] {
            let face = |role: &str| json!({ "feature": 1, "role": role });
            let (part, failure) = Part::replay(vec![
                serde_json::from_value(json!({
                    "kind": "primitive", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
                    "point": [0.0, 0.0, 0.0], "operation": "new",
                    "shape": { "type": "box", "length": length, "width": 20.0, "height": 10.0 }
                })).unwrap(),
                serde_json::from_value(json!({
                    "kind":"hole", "id":2, "target":1, "face":face("end"),
                    "position":{"kind":"face","center":[-7.0, -4.0],"references":[
                        {"edge":{"faces":[face("end"),face("left")]},"normal":[1.0,0.0],"distance":6.0},
                        {"edge":{"faces":[face("end"),face("front")]},"normal":[0.0,1.0],"distance":5.0}
                    ]},
                    "diameter":4.0, "depth":null, "tipAngle":null, "seat":{"kind":"simple"},
                })).unwrap(),
            ]);
            assert!(failure.is_none(), "{failure:?}");
            let part = part.unwrap();
            let target = part.body(1).unwrap();
            let axis = target
                .face_axes
                .iter()
                .flatten()
                .find(|axis| axis.key.role == "hole:center:wall")
                .unwrap();
            let axis = serde_json::to_value(axis).unwrap();
            let origin: solidcore_record::Vec3 =
                serde_json::from_value(axis["origin"].clone()).unwrap();
            assert!((origin.x + length / 2.0 - 6.0).abs() < 1e-6);
            assert!((origin.y + 5.0).abs() < 1e-6);
        }
    }
}
