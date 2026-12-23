use solidcore_ops::boolean::boolean;
use solidcore_ops::{Body, BooleanOp};

use crate::model::{at, is_surface};

/// A placement as `Body::transform` takes it: the images of the X, Y and Z axes, then the origin
/// with 1. Three.js keeps a `Matrix4` in the same order.
pub type Pose = [[f64; 4]; 4];

/// Read a pose from 16 numbers in that order.
pub fn pose(values: &[f64]) -> Result<Pose, String> {
    if values.len() != 16 || values.iter().any(|value| !value.is_finite()) {
        return Err("A component's placement must be 16 finite numbers.".into());
    }
    let mut pose = [[0.0; 4]; 4];
    for (index, value) in values.iter().enumerate() {
        pose[index / 4][index % 4] = *value;
    }
    Ok(pose)
}

/// Bodies this close, in mm, touch.
const CONTACT: f64 = 1e-5;

/// How two placed bodies meet.
pub enum Contact {
    Apart,
    /// Along a face, an edge or at a point, with no material shared.
    Touching,
    /// The shared solid and its volume.
    Overlap(Box<Body>, f64),
}

/// How two placed solids meet: apart, touching, or sharing material.
pub fn interference(a: &Body, pose_a: &Pose, b: &Body, pose_b: &Pose) -> Result<Contact, String> {
    if is_surface(a)? || is_surface(b)? {
        return Err("Interference checks solids only.".into());
    }
    let first = placed(a, pose_a)?;
    let second = placed(b, pose_b)?;
    // The boolean takes its operands, so contact is measured on copies.
    let shared = boolean(
        first.copy().map_err(at("Copy body"))?,
        second.copy().map_err(at("Copy body"))?,
        BooleanOp::Intersect,
    )
    .map_err(at("Intersect bodies"))?;
    if let Some(shared) = shared {
        let volume = shared.volume(1e-8).map_err(at("Measure the overlap"))?;
        return Ok(Contact::Overlap(Box::new(shared), volume.abs()));
    }
    Ok(if distance(&first, &second)? <= CONTACT {
        Contact::Touching
    } else {
        Contact::Apart
    })
}

/// The least distance between two bodies' faces.
fn distance(a: &Body, b: &Body) -> Result<f64, String> {
    let (record_a, order_a) = a.to_record().map_err(at("Read body"))?;
    let (record_b, order_b) = b.to_record().map_err(at("Read body"))?;
    let faces_a = (0..record_a.faces.len()).collect::<Vec<_>>();
    let faces_b = (0..record_b.faces.len()).collect::<Vec<_>>();
    let closest = a
        .closest_faces(&order_a, &faces_a, b, &order_b, &faces_b)
        .map_err(at("Measure the gap"))?;
    Ok(closest.distance)
}

/// A copy of `body` moved by `pose`.
pub(crate) fn placed(body: &Body, pose: &Pose) -> Result<Body, String> {
    let copy = body.copy().map_err(at("Copy body"))?;
    copy.transform(pose).map_err(at("Place body"))?;
    Ok(copy)
}

#[cfg(test)]
mod tests {
    use super::{Contact, Pose, interference, pose};

    fn volume(contact: Contact) -> Option<f64> {
        match contact {
            Contact::Overlap(_, volume) => Some(volume),
            _ => None,
        }
    }
    use solidcore_ops::make_box;

    const IDENTITY: Pose = [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ];

    fn moved(x: f64, y: f64, z: f64) -> Pose {
        let mut pose = IDENTITY;
        pose[3] = [x, y, z, 1.0];
        pose
    }

    #[test]
    fn overlapping_boxes_share_the_volume_where_they_meet() {
        let cube = make_box([0.0; 3], [10.0; 3]).unwrap();
        let volume =
            volume(interference(&cube, &IDENTITY, &cube, &moved(6.0, 5.0, 0.0)).unwrap()).unwrap();
        assert!((volume - 4.0 * 5.0 * 10.0).abs() < 1e-6, "{volume}");
    }

    #[test]
    fn apart_or_touching_boxes_do_not_interfere() {
        let cube = make_box([0.0; 3], [10.0; 3]).unwrap();
        let apart = interference(&cube, &IDENTITY, &cube, &moved(30.0, 0.0, 0.0)).unwrap();
        assert!(matches!(apart, Contact::Apart));
        let near = interference(&cube, &IDENTITY, &cube, &moved(10.01, 0.0, 0.0)).unwrap();
        assert!(matches!(near, Contact::Apart));
        let face = interference(&cube, &IDENTITY, &cube, &moved(10.0, 0.0, 0.0)).unwrap();
        assert!(matches!(face, Contact::Touching), "along a face");
        let edge = interference(&cube, &IDENTITY, &cube, &moved(10.0, 10.0, 0.0)).unwrap();
        assert!(matches!(edge, Contact::Touching), "along an edge");
    }

    #[test]
    fn a_turned_box_overlaps_by_its_turned_shape() {
        let bar = make_box([-10.0, -1.0, 0.0], [20.0, 2.0, 2.0]).unwrap();
        // Turned a quarter about Z: the bars cross in a 2 × 2 × 2 block.
        let turned = pose(&[
            0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ])
        .unwrap();
        let volume = volume(interference(&bar, &IDENTITY, &bar, &turned).unwrap()).unwrap();
        assert!((volume - 8.0).abs() < 1e-6, "{volume}");
        assert!(pose(&[1.0; 15]).is_err());
    }
}

#[cfg(test)]
mod record_tests {
    use super::{Contact, interference};
    use solidcore_ops::{Body, make_box, make_cylinder};

    fn through_record(body: &Body) -> Body {
        let (record, _) = body.to_record().unwrap();
        let bytes = crate::step_import::encode_record(record).unwrap();
        let saved = solidcore_record::native::decode(&bytes).unwrap();
        Body::from_record(&saved.solid, true).unwrap().0
    }

    #[test]
    fn bodies_read_from_records_overlap_too() {
        let cube = through_record(&make_box([0.0; 3], [10.0; 3]).unwrap());
        let rod = through_record(&make_cylinder([5.0, 5.0, 0.0], 2.0, 10.0).unwrap());
        let identity = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let Contact::Overlap(_, volume) = interference(&cube, &identity, &rod, &identity).unwrap()
        else {
            panic!("the rod is inside the cube");
        };
        assert!(
            (volume - 40.0 * std::f64::consts::PI).abs() < 1e-3,
            "{volume}"
        );
    }
}
