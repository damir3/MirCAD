//! Small vector and rotation helpers.

use solidcore_record::{Plane, Vec3};

pub(super) fn rotate_plane(plane: Plane, origin: Vec3, axis: Vec3, angle: f64) -> Plane {
    let (sin, cos) = angle.sin_cos();
    let rotate = |v| v * cos + cross(axis, v) * sin + axis * (dot(axis, v) * (1.0 - cos));
    Plane {
        origin: origin + rotate(plane.origin - origin),
        x: rotate(plane.x),
        y: rotate(plane.y),
    }
}

pub(super) fn rodrigues(v: Vec3, axis: Vec3, angle: f64) -> Vec3 {
    let (s, c) = angle.sin_cos();
    v * c + cross(axis, v) * s + axis * (dot(axis, v) * (1.0 - c))
}

pub(super) fn mat_mul_vec(m: &[Vec3; 3], v: Vec3) -> Vec3 {
    m[0] * v.x + m[1] * v.y + m[2] * v.z
}

pub(super) fn mat_compose(a: &[Vec3; 3], b: &[Vec3; 3]) -> [Vec3; 3] {
    [
        mat_mul_vec(a, b[0]),
        mat_mul_vec(a, b[1]),
        mat_mul_vec(a, b[2]),
    ]
}

pub(crate) fn rotation_mat(axis: Vec3, angle: f64) -> [Vec3; 3] {
    [
        rodrigues(Vec3::X, axis, angle),
        rodrigues(Vec3::Y, axis, angle),
        rodrigues(Vec3::Z, axis, angle),
    ]
}

pub(super) fn orient(mut frame: Plane, outward: Vec3) -> Plane {
    if dot(cross(frame.x, frame.y), outward) < 0.0 {
        frame.y = -frame.y;
    }
    frame
}

pub(crate) fn magnitude(v: Vec3) -> f64 {
    dot(v, v).sqrt()
}

pub(crate) fn dot(a: Vec3, b: Vec3) -> f64 {
    a.x * b.x + a.y * b.y + a.z * b.z
}

pub(crate) fn cross(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
    )
}

pub(crate) fn unit(a: Vec3) -> Option<Vec3> {
    let length = a.x.hypot(a.y).hypot(a.z);
    (length.is_finite() && length > 0.0).then(|| a / length)
}
