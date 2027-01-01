//! A second read of a refused solid. Only edit the parsed entities while reading that
//! solid, since another body can share the same geometry or have different units.

use solidcore::Vec3;
use solidcore::geom::step_matrix::frame_matrix;
use solidcore_step::{
    geom::{BSplineSurface, Curve, Placement, Surface},
    p21::{Entity, Exchange, Param, Record},
    read::Reader,
    topology, units,
};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::f64::consts::TAU;

use super::{KernelTrims, ProductStructure, body_label};

fn params<'a>(ex: &'a Exchange, id: u64, kind: &str) -> Option<&'a [Param]> {
    let e = ex.get(id)?;
    (!e.is_complex() && e.name() == kind).then(|| e.params())
}

fn edge(ex: &Exchange, usage: &Param) -> Option<(u64, bool)> {
    let p = params(ex, usage.as_ref_id()?, "ORIENTED_EDGE")?;
    Some((p.get(3)?.as_ref_id()?, p.get(4)?.as_bool()?))
}

fn circle(ex: &Exchange, id: u64) -> Option<u64> {
    let curve = params(ex, id, "EDGE_CURVE")?.get(3)?.as_ref_id()?;
    params(ex, curve, "CIRCLE")?;
    Some(curve)
}

/// Two laps of the same circular arcs, each arc written as two distinct edges.
/// Requiring identical endpoints alone would also match complementary arcs.
fn double_lap(ex: &Exchange, reader: &mut Reader, uses: &[Param]) -> Option<Vec<(u64, bool)>> {
    if uses.len() < 4 || uses.len() % 2 != 0 {
        return None;
    }
    let edges = uses
        .iter()
        .map(|u| edge(ex, u))
        .collect::<Option<Vec<_>>>()?;
    let (first, second) = edges.split_at(edges.len() / 2);
    for (&(a, forward), &(b, other)) in first.iter().zip(second) {
        let left = params(ex, a, "EDGE_CURVE")?;
        let right = params(ex, b, "EDGE_CURVE")?;
        if forward != other
            || left.get(1..3)? != right.get(1..3)?
            || left.get(4)?.as_bool()? != right.get(4)?.as_bool()?
            || reader.curve(circle(ex, a)?).ok()? != reader.curve(circle(ex, b)?).ok()?
        {
            return None;
        }
    }
    (edges.iter().map(|e| e.0).collect::<HashSet<_>>().len() == edges.len()).then_some(edges)
}

/// Collapse both sides of a shared double lap together. Keep the same edge IDs
/// on both faces even though they traverse the boundary in opposite directions.
fn paired_laps(
    ex: &Exchange,
    laps: BTreeMap<u64, Vec<(u64, bool)>>,
    edits: &mut HashMap<u64, Entity>,
) {
    let mut by_edge = HashMap::new();
    for (&id, edges) in &laps {
        let key = edges.iter().map(|e| e.0).min().unwrap();
        if let Some(other) = by_edge.insert(key, id) {
            let mate = &laps[&other];
            if !edges
                .iter()
                .rev()
                .map(|&(i, f)| (i, !f))
                .eq(mate.iter().copied())
            {
                continue;
            }
            for (loop_id, first) in [(id, true), (other, false)] {
                let mut e = ex.get(loop_id).unwrap().clone();
                if let Param::List(uses) = &mut e.records[0].params[1] {
                    let half = uses.len() / 2;
                    if first {
                        uses.truncate(half);
                    } else {
                        uses.drain(..half);
                    }
                }
                edits.insert(loop_id, e);
            }
        }
    }
}

/// Bound the entire rational bicubic Bezier patch, including its interior.
/// With homogeneous numerator P (relative to the centre) and weight W, the
/// squared radius is (P.P)/(W*W). Products of cubic Bernstein bases of indices
/// i,j have index i+j and coefficient C(3,i) C(3,j) / C(6,i+j). The last
/// factor cancels in each ratio. Positive weights make these ratios bounds.
fn near_sphere(s: &BSplineSurface, center: Vec3, radius: f64, tolerance: f64) -> bool {
    if s.u_degree != 3
        || s.v_degree != 3
        || s.u_multiplicities != [4, 4]
        || s.v_multiplicities != [4, 4]
        || s.points.len() != 4
        || s.points.iter().any(|row| row.len() != 4)
        || radius <= tolerance
    {
        return false;
    }
    let Some(weights) = &s.weights else {
        return false;
    };
    if weights.len() != 4 || weights.iter().any(|row| row.len() != 4) {
        return false;
    }
    let binomial = [1., 3., 3., 1.];
    let mut num = [[0.; 7]; 7];
    let mut den = [[0.; 7]; 7];
    for i in 0..4 {
        for j in 0..4 {
            let p = Vec3::from(s.points[i][j]) - center;
            for k in 0..4 {
                for l in 0..4 {
                    let q = Vec3::from(s.points[k][l]) - center;
                    let w = weights[i][j]
                        * weights[k][l]
                        * binomial[i]
                        * binomial[j]
                        * binomial[k]
                        * binomial[l];
                    num[i + k][j + l] += w * p.dot(q);
                    den[i + k][j + l] += w;
                }
            }
        }
    }
    let range = (radius - tolerance).powi(2)..=(radius + tolerance).powi(2);
    num.iter()
        .flatten()
        .zip(den.iter().flatten())
        .all(|(&n, &d)| d > 0. && range.contains(&(n / d)))
}

/// A point of a bicubic Bezier patch.
fn patch_point(s: &BSplineSurface, u: f64, v: f64) -> Option<Vec3> {
    let basis = |t: f64| {
        let r = 1. - t;
        [r * r * r, 3. * r * r * t, 3. * r * t * t, t * t * t]
    };
    let (bu, bv) = (basis(u), basis(v));
    let weights = s.weights.as_ref()?;
    let mut sum = Vec3::from([0.; 3]);
    let mut total = 0.;
    for i in 0..4 {
        for j in 0..4 {
            let w = bu[i] * bv[j] * weights[i][j];
            sum = sum + Vec3::from(s.points[i][j]) * w;
            total += w;
        }
    }
    Some(sum * (1. / total))
}

/// The point halfway along an arc of a circle between two vertices, as its edge runs.
fn arc_middle(circle: &Placement, radius: f64, from: Vec3, to: Vec3, along: bool) -> Option<Vec3> {
    let frame = frame_matrix(circle.origin, Some(circle.axis), Some(circle.ref_direction))?;
    let axis = |row: usize| Vec3::from([frame[row][0], frame[row][1], frame[row][2]]);
    let (x, y, center) = (axis(0), axis(1), Vec3::from(circle.origin));
    let angle = |p: Vec3| (p - center).dot(y).atan2((p - center).dot(x));
    let (start, end) = if along { (from, to) } else { (to, from) };
    let middle = angle(start) + 0.5 * (angle(end) - angle(start)).rem_euclid(TAU);
    Some(center + x * (radius * middle.cos()) + y * (radius * middle.sin()))
}

/// A sphere in place of a spline corner blend.
struct Corner {
    sphere: Entity,
    /// Whether the spline faces the centre, where a sphere faces away from it.
    inward: bool,
}

/// A failed corner blend bounded by three great-circle arcs with a common
/// centre and radius. Use the first circle's placement in the original units.
fn corner(
    ex: &Exchange,
    reader: &mut Reader,
    surface: u64,
    uses: &[Param],
    tolerance: f64,
) -> Option<Corner> {
    let [a, _, _] = uses else { return None };
    let first = circle(ex, edge(ex, a)?.0)?;
    let first_curve = reader.curve(first).ok()?;
    let Curve::Circle { position, radius } = first_curve.as_ref() else {
        return None;
    };
    let center = Vec3::from(position.origin);
    let source = reader.surface(surface).ok()?;
    let Surface::BSpline(patch) = source.as_ref() else {
        return None;
    };
    if !near_sphere(patch, center, *radius, tolerance) {
        return None;
    }
    // A different octant of the same sphere passes the radial check too, so the rim must run
    // over the patch. It may pass the sides of the patch a little, and the face may take only
    // some of the patch.
    const STEPS: usize = 32;
    let mut grid = Vec::with_capacity((STEPS + 1) * (STEPS + 1));
    for i in 0..=STEPS {
        for j in 0..=STEPS {
            let [u, v] = [i, j].map(|n| n as f64 / STEPS as f64);
            grid.push(patch_point(patch, u, v)?);
        }
    }
    for usage in uses {
        let id = edge(ex, usage)?.0;
        let curve = reader.curve(circle(ex, id)?).ok()?;
        let Curve::Circle {
            position: other,
            radius: r,
        } = curve.as_ref()
        else {
            return None;
        };
        // Producers round the arcs of one sphere apart in the last digits.
        if center.distance(other.origin.into()) > tolerance || (r - radius).abs() > tolerance {
            return None;
        }
        let p = params(ex, id, "EDGE_CURVE")?;
        let vertex = |index: usize| {
            let vertex = params(ex, p.get(index)?.as_ref_id()?, "VERTEX_POINT")?;
            Some(Vec3::from(reader.point(vertex.get(1)?.as_ref_id()?).ok()?))
        };
        let (from, to) = (vertex(1)?, vertex(2)?);
        let middle = arc_middle(other, *r, from, to, p.get(4)?.as_bool()?)?;
        for point in [from, middle, to] {
            if !grid.iter().any(|&g| g.distance(point) <= 0.1 * radius) {
                return None;
            }
        }
    }
    let at = |u, v| patch_point(patch, u, v);
    let du = at(0.51, 0.5)? - at(0.49, 0.5)?;
    let dv = at(0.5, 0.51)? - at(0.5, 0.49)?;
    let outward = du.cross(dv).dot(at(0.5, 0.5)? - center);
    if outward == 0. {
        return None;
    }
    Some(Corner {
        sphere: Entity {
            records: vec![Record {
                name: "SPHERICAL_SURFACE".into(),
                params: params(ex, first, "CIRCLE")?.to_vec(),
            }],
        },
        inward: outward < 0.,
    })
}

/// Read the refused solids again: repaired, else without the faces that cannot be read. Returns
/// a warning for each that is not whole.
pub(super) fn recover(
    ex: &mut Exchange,
    structure: &ProductStructure,
    read: &mut topology::Solids,
    trims: &KernelTrims,
) -> Vec<String> {
    // Keep the original units even when the file uses several representations.
    let mut contexts = HashMap::new();
    for rep in &structure.representations {
        if let Some(id) = rep.context {
            for item in &rep.items {
                contexts.entry(item.entity).or_insert(id);
            }
        }
    }
    let mut warnings = Vec::new();
    for failure in std::mem::take(&mut read.failures) {
        let id = failure.item;
        let context = contexts
            .get(&id)
            .map(|&ctx| units::context(ex, ctx))
            .unwrap_or_default();
        if topology::named_face(&failure.message).is_some()
            && let Some(solid) = retry(ex, id, context, trims)
        {
            read.solids.push(solid);
            continue;
        }
        let name = ex
            .get(id)
            .and_then(|e| e.params().first())
            .and_then(Param::as_str)
            .unwrap_or_default();
        let label = body_label(id, name);
        warnings.push(match partial(ex, id, context, trims) {
            Some((solid, left_out)) => {
                let total = solid.brep.faces.len() + left_out.len();
                read.solids.push(solid);
                open_warning(&label, &left_out, total, &failure.message)
            }
            None => format!("STEP {label} was left out: {}", failure.message),
        });
    }
    warnings
}

fn open_warning(label: &str, left_out: &BTreeSet<u64>, total: usize, reason: &str) -> String {
    const LISTED: usize = 10;
    let why = if left_out.is_empty() {
        reason.to_string()
    } else {
        let mut faces = left_out
            .iter()
            .take(LISTED)
            .map(|face| format!("#{face}"))
            .collect::<Vec<_>>()
            .join(", ");
        if left_out.len() > LISTED {
            faces.push_str(", …");
        }
        format!(
            "{} of its {total} faces could not be read ({faces}).",
            left_out.len()
        )
    };
    format!("STEP {label} came in as an open surface, not a solid: {why}")
}

/// Every face that a refusal names.
fn named_faces(message: &str) -> impl Iterator<Item = u64> {
    message
        .match_indices("face #")
        .filter_map(|(at, _)| topology::named_face(&message[at..]))
}

/// What can be read of a refused solid: a surface of the faces that can, and those left out.
fn partial(
    ex: &Exchange,
    item: u64,
    context: units::Context,
    trims: &KernelTrims,
) -> Option<(topology::Solid, BTreeSet<u64>)> {
    /// Most reads of one solid: each leaves out the faces that the one before it names.
    const MAX_READS: usize = 6;
    let faces = topology::read_faces_with(ex, item, context, trims).ok()?;
    let mut left_out = faces
        .iter()
        .filter_map(|face| face.record.is_err().then_some(face.face))
        .collect::<HashSet<_>>();
    for _ in 0..MAX_READS {
        if left_out.len() >= faces.len() {
            return None;
        }
        let read = if left_out.is_empty() {
            topology::read_solid_as_sheets(ex, item, context, trims)
        } else {
            topology::read_solid_without(ex, item, context, trims, &left_out)
        };
        match read {
            Ok(solid) => return Some((solid, left_out.into_iter().collect())),
            Err(message) => {
                let known = left_out.len();
                left_out.extend(named_faces(&message));
                if left_out.len() == known {
                    return None;
                }
            }
        }
    }
    None
}

fn retry(
    ex: &mut Exchange,
    item: u64,
    context: units::Context,
    trims: &KernelTrims,
) -> Option<topology::Solid> {
    let faces = topology::read_faces_with(ex, item, context, trims).ok()?;
    let mut reader = Reader::new(ex, context.units);
    let mut edits = HashMap::new();
    let mut laps = BTreeMap::new();
    let mut surfaces = HashSet::new();
    let tolerance = topology::tolerance(&context).min(topology::DEFAULT_TOLERANCE);
    for face in faces {
        let Some(p) = params(ex, face.face, "ADVANCED_FACE") else {
            continue;
        };
        let bounds = p.get(1)?.as_list()?;
        let surface = p.get(2)?.as_ref_id()?;
        // Replacing a shared support would also change another face's trims.
        let unique = surfaces.insert(surface);
        if !unique {
            edits.remove(&surface);
            edits.retain(|&id, _| {
                params(ex, id, "ADVANCED_FACE")
                    .is_none_or(|p| p.get(2).and_then(Param::as_ref_id) != Some(surface))
            });
        }
        for bound in bounds {
            let bound = ex.get(bound.as_ref_id()?)?;
            if !matches!(bound.name(), "FACE_OUTER_BOUND" | "FACE_BOUND") {
                continue;
            }
            let id = bound.params().get(1)?.as_ref_id()?;
            let Some(l) = params(ex, id, "EDGE_LOOP") else {
                continue;
            };
            let uses = l.get(1)?.as_list()?;
            if let Some(edges) = double_lap(ex, &mut reader, uses) {
                laps.insert(id, edges);
            }
            if unique
                && bounds.len() == 1
                && face.record.is_err()
                && ex.get(surface)?.has("RATIONAL_B_SPLINE_SURFACE")
                && let Some(Corner { sphere, inward }) =
                    corner(ex, &mut reader, surface, uses, tolerance)
            {
                if inward {
                    let mut turned = ex.get(face.face)?.clone();
                    let sense = turned.records[0].params.get_mut(3)?;
                    *sense = Param::Enum(if sense.as_bool()? { "F" } else { "T" }.into());
                    edits.insert(face.face, turned);
                }
                edits.insert(surface, sphere);
            }
        }
    }
    paired_laps(ex, laps, &mut edits);
    if edits.is_empty() {
        return None;
    }
    for (id, e) in &mut edits {
        std::mem::swap(ex.entities.get_mut(id).unwrap(), e);
    }
    let result = topology::read_solid_with(ex, item, context, trims);
    ex.entities.extend(edits);
    result.ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::step_import::{Progress, read_step};
    use solidcore_ops::Body;
    use solidcore_step::p21;

    const RIM: &str = include_str!("../../tests/assets/double-rim.step");
    const CORNER: &str = include_str!("../../tests/assets/spherical-corner.step");

    #[test]
    fn shared_double_rim_imports_as_one_hemisphere() {
        let read = read_step(RIM, &Progress::none()).unwrap();
        assert!(read.warnings.is_empty(), "{:?}", read.warnings);
        let bodies = read.contents;
        assert_eq!(bodies.len(), 1);
        assert_eq!(bodies[0].name, "Hemisphere");
        let (body, _) = Body::from_record(&bodies[0].record, true).unwrap();
        assert!(body.is_manifold_solid().unwrap());
        assert!((body.volume(1e-8).unwrap() - 2. * std::f64::consts::PI / 3.).abs() < 1e-6);
    }

    #[test]
    fn an_unpaired_double_rim_reports_the_body_and_face() {
        let unpaired = RIM.replace("#20,#21,#22,#23", "#22,#23");
        let read = read_step(&unpaired, &Progress::none()).unwrap();
        let [warning] = read.warnings.as_slice() else {
            panic!("{:?}", read.warnings)
        };
        assert!(
            warning.contains("body #31 (Hemisphere)") && warning.contains("#28"),
            "{warning}"
        );
        // The other face is still there, as a surface.
        assert_eq!(read.contents.len(), 1);
        assert_eq!(read.contents[0].record.faces.len(), 1);
    }

    #[test]
    fn arcs_with_the_same_endpoints_can_take_different_paths() {
        let text = RIM.replace(
            "#14=EDGE_CURVE('',#10,#11,#9,.T.)",
            "#14=EDGE_CURVE('',#10,#11,#9,.F.)",
        );
        let ex = p21::parse(&text).unwrap();
        let uses = ex.get(24).unwrap().params()[1].as_list().unwrap();
        assert!(double_lap(&ex, &mut Reader::new(&ex, Default::default()), uses).is_none());
    }

    #[test]
    fn a_corner_must_match_the_entire_patch_and_all_three_arcs() {
        // A unit sphere octant, degree elevated to bicubic, with the last
        // 0.05 radians of each parameter direction missing from the patch.
        let accepts = |text: &str| {
            let ex = p21::parse(text).unwrap();
            let uses = ex.get(23).unwrap().params()[1].as_list().unwrap();
            corner(
                &ex,
                &mut Reader::new(&ex, Default::default()),
                26,
                uses,
                1e-3,
            )
            .is_some()
        };
        assert!(accepts(CORNER));
        // Arcs of one sphere that a producer rounded apart in the last digits.
        assert!(accepts(&CORNER.replace(
            "#13=CIRCLE('',#10,1.)",
            "#13=CIRCLE('',#10,1.0000000000000004)"
        )));
        // The same patch with its rows the other way round faces the centre.
        let inward = |text: &str| {
            let ex = p21::parse(text).unwrap();
            let uses = ex.get(23).unwrap().params()[1].as_list().unwrap();
            let mut reader = Reader::new(&ex, Default::default());
            corner(&ex, &mut reader, 26, uses, 1e-3).unwrap().inward
        };
        let rows = [
            "(#30,#31,#32,#33)",
            "(#34,#35,#36,#37)",
            "(#38,#39,#40,#41)",
            "(#42,#43,#44,#45)",
        ];
        let turned = CORNER.replace(
            &rows.join(","),
            &rows.iter().rev().copied().collect::<Vec<_>>().join(","),
        );
        assert_ne!(turned, CORNER);
        assert_ne!(inward(CORNER), inward(&turned));
        // Moving an interior pole leaves the entire rim of the patch unchanged.
        assert!(!accepts(&CORNER.replace(
            "#35=CARTESIAN_POINT('',(1,",
            "#35=CARTESIAN_POINT('',(1.3,"
        )));
        assert!(!accepts(
            &CORNER.replace("#13=CIRCLE('',#10,1.)", "#13=CIRCLE('',#10,1.1)")
        ));
    }
}
