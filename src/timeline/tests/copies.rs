//! Names of the faces and edges of copies, which are those of the bodies they are copies of.

use serde_json::{Value, json};
use solidcore_record::Vec3;
use solidcore_record::brep::Surface;

use super::tab_slot::{body, build, new, with};
use crate::timeline::math::magnitude;
use crate::timeline::naming::edge_middle;
use crate::timeline::steps::{EdgeKey, FaceKey};
use crate::timeline::{ModelBody, Part};

/// The bodies that [`copies`] makes of body 1: a turned copy, its mirror image, and two of a row.
const COPIES: [u64; 4] = [2, 3, 4, 4_299_161_600];

/// A sheet bent of one line at 45°, its far end moved by `noise`.
fn sheet(noise: f64) -> Value {
    json!({
        "kind": "contour_flange", "id": 1, "support": null,
        "plane": { "origin": [0, 0, 0], "x_dir": [1, 0, 0], "y_dir": [0, 0, 1] },
        "curves": [{ "id": "Line-2", "segments": [{
            "type": "line",
            "a": [-142.73506473596325, 3.999999999999943],
            "b": [223.34523779106416 + noise, 370.08030252702736 + noise],
        }] }],
        "thickness": 4, "radius": 4, "length": 300,
        "symmetric": false, "flipSide": false, "reverse": false,
    })
}

/// A copy of body 1 turned over, the mirror image of that copy, and a row of two more.
fn copies(source: Value, more: Value) -> Part {
    build(vec![
        source,
        with(
            json!({
                "kind": "move", "id": 2, "object": "bodies", "bodies": [1], "faces": [],
                "pivot": [0, 0, 0], "translation": [0, 0, 900], "rotation": [0, 180, 0],
                "createCopy": true,
            }),
            more.clone(),
        ),
        with(
            json!({
                "kind": "mirror", "id": 3, "object": "bodies", "bodies": [2],
                "plane": { "kind": "datum", "axis": "XZ" }, "operation": "new",
            }),
            more.clone(),
        ),
        with(
            json!({
                "kind": "rectangular_pattern", "id": 4, "object": "bodies", "bodies": [1],
                "axis1": { "kind": "global", "axis": "Y" }, "quantity1": 3, "spacing1": 900,
                "quantity2": 1, "operation": "new",
            }),
            more,
        ),
    ])
}

fn named() -> Value {
    json!({ "sourceNames": true })
}

/// The role of each face, in the order the kernel lists them.
fn roles(body: &ModelBody) -> Vec<String> {
    let names = body.face_keys().into_iter();
    names.map(|key| key.unwrap().role).collect()
}

/// The name of each edge but a seam, and where its middle is.
fn edges(body: &ModelBody) -> Vec<(EdgeKey, Vec3)> {
    let (record, _) = body.solid.body.to_record().unwrap();
    let names = body.edge_keys(&record).into_iter();
    names
        .zip(&record.edges)
        .filter_map(|(key, edge)| Some((key?, edge_middle(edge).unwrap())))
        .collect()
}

#[test]
fn edges_of_copies_stay_when_the_kernel_lists_the_faces_in_another_order() {
    let [before, after] = [0.0, 1e-11].map(|noise| copies(sheet(noise), named()));
    assert_ne!(
        roles(body(&before, 1)),
        roles(body(&after, 1)),
        "the kernel has one order for both now, so this needs another sheet"
    );
    for id in COPIES {
        let then = edges(body(&before, id));
        let now = edges(body(&after, id));
        assert_eq!(then.len(), 12);
        let (record, _) = body(&after, id).solid.body.to_record().unwrap();
        for (key, middle) in then {
            assert!(matches!(key, EdgeKey::Faces { .. }), "{key:?}");
            let index = body(&after, id).edge_index(&record, &key).unwrap();
            assert!(magnitude(now[index].1 - middle) < 1e-6, "{id}: {key:?}");
        }
    }
}

#[test]
fn faces_of_copies_are_named_after_their_sources() {
    let part = copies(sheet(0.0), named());
    let source = ["end", "side:Line-2", "side:Line-2/back", "side:from"];
    for (id, copy) in COPIES.into_iter().zip([
        "copy:0:of:1",
        "mirror:0:of:2:copy:0:of:1",
        "copy:0:of:1",
        "copy:1:of:1",
    ]) {
        let names = roles(body(&part, id));
        assert_eq!(names.len(), 6);
        for role in source.iter().chain(&["side:to", "start"]) {
            assert!(names.contains(&format!("{copy}:{role}")), "{id}: {names:?}");
        }
    }
}

#[test]
fn round_faces_of_copies_are_named_after_their_sources() {
    let plate = new(1, [0.0; 3], [60.0, 40.0, 5.0]);
    let circle = json!({
        "type": "arc", "center": [20.0, 20.0], "radius": 5.0, "start": 0.0,
        "sweep": std::f64::consts::TAU,
    });
    let pin = json!({
        "kind": "extrusion", "id": 1, "plane": { "axis": "XY", "offset": 0.0 },
        "profile": { "outer": { "segs": [circle] }, "holes": [] },
        "circularSides": [{ "id": "Circle-1", "center": [20.0, 20.0], "radius": 5.0 }],
        "sides": [], "depth": 8.0, "taperAngle": 0.0, "operation": "new", "target": null,
        "reverse": false,
    });
    let part = copies(pin, named());
    for id in COPIES {
        let copy = body(&part, id);
        let (record, _) = copy.solid.body.to_record().unwrap();
        let round = roles(copy)
            .iter()
            .position(|role| role.ends_with(":of:1:side:Circle-1"))
            .unwrap();
        assert!(matches!(
            record.faces[round].surface,
            Surface::Cylinder { .. }
        ));
        for (key, _) in edges(copy) {
            assert!(matches!(key, EdgeKey::Faces { .. }), "{key:?}");
        }
    }
    // A number at the end of a name that a sketch gave is no count of faces, so it has no place.
    let part = copies(plate, named());
    for id in COPIES {
        let copy = body(&part, id);
        let (record, _) = copy.solid.body.to_record().unwrap();
        for key in copy.placed_face_keys(&record) {
            let key = key.unwrap();
            assert!(key.place.0.is_none(), "{key:?}");
        }
    }
}

/// Files made before copies took the names of their sources have names by number, which the
/// operations of those files hold.
#[test]
fn copies_of_older_files_keep_their_numbers() {
    let part = copies(sheet(0.0), json!({}));
    for (id, copy) in COPIES
        .into_iter()
        .zip(["copy:0", "mirror:0", "copy:0", "copy:1"])
    {
        let copied = body(&part, id);
        let numbered: Vec<_> = (0..6).map(|face| format!("{copy}:face:{face}")).collect();
        assert_eq!(roles(copied), numbered);
        for (face, role) in numbered.into_iter().enumerate() {
            let feature = if id == COPIES[3] { 4 } else { id as u32 };
            let key = FaceKey {
                feature,
                role,
                place: Default::default(),
            };
            assert_eq!(copied.face_index(&key), Some(face));
        }
    }
}
