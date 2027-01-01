use std::f64::consts::{FRAC_PI_2, PI, TAU};

use solidcore_ops::boolean::{boolean, union_all};
use solidcore_ops::check::CheckLevel;
use solidcore_ops::prism::{extrude_planar_regions, region_area, segment_point};
use solidcore_ops::{Body, BooleanOp};
use solidcore_record::brep::Surface;
use solidcore_record::{Loop2, Plane, Region2, Seg2, Vec2, Vec3};

use super::FlatSheet;
use super::recognize::{Place, Sheet};
use super::rounding::planar;
use super::shapes::*;
use super::unroll::OVERLAP;
use crate::model::{at, enable_kernel_fixes};
use crate::timeline::{cross, dot, unit};

/// The flat length of a bend of the usual sheet.
fn allowance(degrees: f64, radius: f64) -> f64 {
    degrees.to_radians() * (radius + K * T)
}

/// The largest flat face that looks along `way`.
fn facing(body: &Body, way: Vec3) -> usize {
    let (record, order) = body.to_record().unwrap();
    let mut best = (0.0, None);
    for face in 0..record.faces.len() {
        if !matches!(
            record.faces[face].surface,
            Surface::Plane { .. } | Surface::PlaneThrough { .. }
        ) {
            continue;
        }
        let point = body.face_internal_point(&order, face).unwrap();
        let normal = body.face_normal_at_point(&order, face, point).unwrap();
        let area = body.face_area(&order, face, 1e-9).unwrap();
        if dot(normal.unwrap().value.into(), way) > 0.999 && area > best.0 {
            best = (area, Some(face));
        }
    }
    best.1.expect("a face that way")
}

fn unroll(body: &Body, way: Vec3) -> (Sheet, FlatSheet) {
    FlatSheet::unroll(body, facing(body, way), K).unwrap()
}

fn refusal(body: &Body, way: Vec3) -> String {
    match FlatSheet::unroll(body, facing(body, way), K) {
        Ok(_) => panic!("the sheet must not unroll"),
        Err(error) => error.message,
    }
}

fn volume(body: &Body) -> f64 {
    body.volume(1e-9).unwrap()
}

#[track_caller]
fn close(actual: f64, expected: f64, tolerance: f64) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} is not {expected}"
    );
}

#[track_caller]
fn valid(body: &Body) {
    assert!(body.check(CheckLevel::All).unwrap().is_valid());
}

#[track_caller]
fn sized(flat: &FlatSheet, a: f64, b: f64) {
    let [low, high] = flat.bounds();
    let mut sides = [high.x - low.x, high.y - low.y];
    let mut wanted = [a, b];
    sides.sort_by(f64::total_cmp);
    wanted.sort_by(f64::total_cmp);
    close(sides[0], wanted[0], 1e-6);
    close(sides[1], wanted[1], 1e-6);
}

/// The box round a body.
fn bounds(body: &Body) -> [f64; 6] {
    let (low, high) = body.bounds().unwrap();
    [low[0], low[1], low[2], high[0], high[1], high[2]]
}

fn drilled(body: &Body, plane: Plane, center: Vec2, radius: f64) -> Body {
    let tool = solid(plane, disc(center, radius), -200.0, 200.0).unwrap();
    boolean(body.copy().unwrap(), tool, BooleanOp::Subtract)
        .unwrap()
        .unwrap()
}

fn cut(flat: &FlatSheet, tool: Region2) -> Vec<Region2> {
    solidcore_ops::prism::planar_regions_boolean(
        std::slice::from_ref(&flat.region),
        &[tool],
        BooleanOp::Subtract,
        1e-7,
    )
    .unwrap()
}

const FRONT: Plane = Plane {
    origin: Vec3::ZERO,
    x: Vec3::X,
    y: Vec3::Z,
};

/// Folds `regions`, what is left of the outline of `flat` after cutting, as `sheet` was bent.
fn fold(sheet: &Sheet, flat: &FlatSheet, regions: &[Region2]) -> Result<Body, String> {
    let mut rest = regions.to_vec();
    let mut parts = Vec::new();
    for bend in sheet.bends() {
        let strip = [bend.strip(&flat.region)];
        for region in planar(&rest, &strip, BooleanOp::Intersect)? {
            parts.push(bend.solid(&region, sheet.thickness)?);
        }
        rest = planar(&rest, &strip, BooleanOp::Subtract)?;
    }
    // Without the strips of the bends the sheet falls apart into its flat walls.
    for region in rest {
        let mut owner = None;
        for (wall, whole) in sheet.walls.iter().zip(&flat.walls) {
            let Place::Flat(plane) = &wall.place else {
                continue;
            };
            let shared = planar(
                std::slice::from_ref(&region),
                std::slice::from_ref(whole),
                BooleanOp::Intersect,
            )?;
            let mut area = 0.0;
            for region in &shared {
                area += region_area(region)
                    .map_err(at("Measure the flat sheet"))?
                    .value;
            }
            if area > OVERLAP && owner.replace(plane).is_some() {
                return Err("A part of the flat sheet belongs to several of its walls.".into());
            }
        }
        parts.push(
            extrude_planar_regions(
                owner.ok_or("A part of the flat sheet belongs to none of its walls.")?,
                &[region],
                -sheet.thickness,
                0.0,
            )
            .map_err(at("Fold a wall of the sheet"))?,
        );
    }
    union_all(parts).map_err(at("Join the folded sheet"))
}

#[test]
fn a_bracket_unrolls_from_either_side() {
    enable_kernel_fixes();
    let body = bracket(FRONT).unwrap();
    close(volume(&body), 9205.4867, 1e-3);
    for (way, up) in [(Vec3::Z * -1.0, false), (Vec3::Z, true)] {
        let (_, flat) = unroll(&body, way);
        sized(&flat, 60.0, 56.0 + 16.0 + allowance(90.0, R));
        assert_eq!(flat.region.outer.segs.len(), 4);
        assert!(flat.square);
        let [bend] = flat.bends.as_slice() else {
            panic!("one bend");
        };
        assert_eq!(bend.up, up);
        close(bend.angle, FRAC_PI_2, 1e-9);
        close(bend.radius, R, 1e-9);
        close(bend.width, 4.523893, 1e-6);
        let body = flat.body().unwrap();
        valid(&body);
        close(volume(&body), 76.523893 * 60.0 * T, 1e-3);
    }
}

#[test]
fn a_flange_and_a_hem_unroll_to_the_known_length() {
    enable_kernel_fixes();
    // Plate 60 × 40, a flange 20 up and a hem 10 long of radius 1 at its top.
    let body = solid(
        FRONT,
        section(36.0, &[(90.0, R, 16.0), (180.0, 1.0, 10.0)], T),
        0.0,
        60.0,
    )
    .unwrap();
    close(volume(&body), 8759.469, 1e-3);
    let (sheet, flat) = unroll(&body, Vec3::Z * -1.0);
    sized(
        &flat,
        60.0,
        62.0 + allowance(90.0, R) + allowance(180.0, 1.0),
    );
    close(flat.bounds()[1].x - flat.bounds()[0].x, 72.43009, 1e-5);
    close(volume(&flat.body().unwrap()), 8691.6105, 1e-3);
    let folded = fold(&sheet, &flat, std::slice::from_ref(&flat.region)).unwrap();
    valid(&folded);
    close(volume(&folded), volume(&body), 1e-3);
}

#[test]
fn a_tray_unrolls_to_a_cross_and_folds_back() {
    enable_kernel_fixes();
    let body = tray().unwrap();
    close(volume(&body), 24_378.336, 1e-2);
    for way in [Vec3::Z * -1.0, Vec3::Z] {
        let (sheet, flat) = unroll(&body, way);
        assert_eq!(flat.bends.len(), 4);
        assert_eq!(flat.region.outer.segs.len(), 12);
        let wall = 2.0 * (21.0 + allowance(90.0, R));
        sized(&flat, 92.0 + wall, 52.0 + wall);
        valid(&flat.body().unwrap());
        let folded = fold(&sheet, &flat, std::slice::from_ref(&flat.region)).unwrap();
        valid(&folded);
        close(volume(&folded), volume(&body), 1e-3);
        for (a, b) in bounds(&folded).into_iter().zip(bounds(&body)) {
            close(a, b, 1e-6);
        }
    }
}

#[test]
fn any_angle_unrolls_and_folds_back() {
    enable_kernel_fixes();
    for angle in [5.0, 45.0, 90.0, 135.0, 180.0] {
        for sign in [1.0, -1.0] {
            let shape = section(30.0, &[(angle * sign, R, 12.0)], T);
            let body = solid(FRONT, shape, 0.0, 25.0).unwrap();
            for (way, up) in [(Vec3::Z * -1.0, sign < 0.0), (Vec3::Z, sign > 0.0)] {
                let (sheet, flat) = unroll(&body, way);
                sized(&flat, 25.0, 42.0 + allowance(angle, R));
                assert_eq!(flat.bends[0].up, up, "{angle} {sign}");
                close(flat.bends[0].angle.to_degrees(), angle, 1e-7);
                let folded = fold(&sheet, &flat, std::slice::from_ref(&flat.region)).unwrap();
                valid(&folded);
                close(volume(&folded), volume(&body), 1e-3);
            }
        }
    }
}

#[test]
fn unrolling_does_not_depend_on_where_the_sheet_is() {
    enable_kernel_fixes();
    for side in [1.0, -1.0] {
        for start in [0.0, 30.0] {
            for turn in [0.0_f64, 0.3] {
                let plane = Plane {
                    origin: Vec3::new(start, 60.0 * side, 0.0),
                    x: Vec3::new(turn.cos(), turn.sin(), 0.0),
                    y: Vec3::Z,
                };
                let (_, flat) = unroll(&bracket(plane).unwrap(), Vec3::Z * -1.0);
                sized_area(&flat, 76.523893 * 60.0);
            }
        }
    }
    // Along no axis at all.
    let x = unit(Vec3::new(0.3, -0.7, 0.5)).unwrap();
    let y = unit(cross(x, Vec3::new(0.2, 0.4, 0.9))).unwrap();
    let origin = Vec3::new(311.0, -97.3, 45.1);
    let body = bracket(Plane { origin, x, y }).unwrap();
    let (sheet, flat) = unroll(&body, y * -1.0);
    sized_area(&flat, 76.523893 * 60.0);
    let folded = fold(&sheet, &flat, std::slice::from_ref(&flat.region)).unwrap();
    close(volume(&folded), volume(&body), 1e-3);
}

#[track_caller]
fn sized_area(flat: &FlatSheet, area: f64) {
    assert_eq!(flat.region.outer.segs.len(), 4);
    close(region_area(&flat.region).unwrap().value, area, 1e-3);
}

#[test]
fn a_hole_in_a_wall_stays_round() {
    enable_kernel_fixes();
    let side = Plane {
        origin: Vec3::ZERO,
        x: Vec3::Y,
        y: Vec3::Z,
    };
    let body = drilled(&bracket(FRONT).unwrap(), side, Vec2::new(-30.0, 12.0), 4.0);
    let (_, flat) = unroll(&body, Vec3::Z * -1.0);
    let [hole] = flat.region.holes.as_slice() else {
        panic!("one hole");
    };
    assert!(
        matches!(hole.segs.as_slice(), [Seg2::Arc { radius, sweep, .. }]
            if (radius - 4.0).abs() < 1e-9 && (sweep + TAU).abs() < 1e-9),
        "{hole:?}"
    );
    assert!(flat.square);
}

/// A hole cut in the flat sheet goes round the bend and comes back as it was.
#[test]
fn a_round_hole_goes_round_a_bend_and_back() {
    enable_kernel_fixes();
    let body = bracket(FRONT).unwrap();
    for way in [Vec3::Z * -1.0, Vec3::Z] {
        // Within the bend, over both of its ends, and over one of them.
        for (radius, off) in [(1.5, 0.0), (5.0, 0.0), (3.0, 2.0)] {
            let (sheet, flat) = unroll(&body, way);
            let [a, b] = flat.bends[0].ends;
            let square = Vec2::new(-(b - a).y, (b - a).x) * (off / 60.0);
            let center = (a + b) * 0.5 + square;
            let holed = cut(&flat, disc(center, radius));
            let folded = fold(&sheet, &flat, &holed).unwrap();
            valid(&folded);
            let (_, again) = unroll(&folded, way);
            assert!(again.square);
            assert_eq!(again.bends.len(), 1);
            let [hole] = again.region.holes.as_slice() else {
                panic!("one hole");
            };
            let points: Vec<Vec2> = hole
                .segs
                .iter()
                .flat_map(|segment| (0..20).map(|i| segment_point(segment, f64::from(i) / 20.0)))
                .collect();
            let middle = |read: fn(&Vec2) -> f64| {
                let values = points.iter().map(read);
                (values.clone().fold(f64::INFINITY, f64::min)
                    + values.fold(f64::NEG_INFINITY, f64::max))
                    / 2.0
            };
            let center = Vec2::new(middle(|p| p.x), middle(|p| p.y));
            let most = points
                .iter()
                .map(|p| ((*p - center).x.hypot((*p - center).y) - radius).abs())
                .fold(0.0, f64::max);
            // It is as far from the middle of the bend and from its ends as it was.
            let [a, b] = again.bends[0].ends;
            let (along, from) = ((b - a) * (1.0 / 60.0), center - a);
            close((along.x * from.y - along.y * from.x).abs(), off, 1e-3);
            close(along.x * from.x + along.y * from.y, 30.0, 1e-3);
            assert!(most <= 1e-3, "{most}");
            close(
                region_area(&again.region).unwrap().value,
                region_area(&flat.region).unwrap().value - PI * radius * radius,
                1e-3,
            );
        }
    }
}

/// The two sides of the sheet have different holes then.
#[test]
fn a_hole_drilled_across_a_bend_is_told_from_one_cut_flat() {
    enable_kernel_fixes();
    let top = Plane::XY;
    let body = drilled(&bracket(FRONT).unwrap(), top, Vec2::new(55.0, -30.0), 2.0);
    for way in [Vec3::Z * -1.0, Vec3::Z] {
        let (_, flat) = unroll(&body, way);
        assert_eq!(flat.region.holes.len(), 1);
        assert!(!flat.square);
        valid(&flat.body().unwrap());
    }
}

#[test]
fn a_flat_plate_is_its_own_flat_sheet() {
    enable_kernel_fixes();
    let body = solid(FRONT, section(60.0, &[], T), 0.0, 40.0).unwrap();
    let (_, flat) = unroll(&body, Vec3::Z);
    assert!(flat.bends.is_empty());
    sized(&flat, 60.0, 40.0);
    close(volume(&flat.body().unwrap()), 4800.0, 1e-6);
}

fn square_ring(half: f64, corner: f64, reverse: bool) -> Loop2 {
    let mut segs = Vec::new();
    let flat = half - corner;
    for i in 0..4 {
        let turn = f64::from(i) * FRAC_PI_2;
        let (sin, cos) = turn.sin_cos();
        let on = |x: f64, y: f64| Vec2::new(x * cos - y * sin, x * sin + y * cos);
        segs.push(Seg2::Line {
            a: on(-flat, -half),
            b: on(flat, -half),
        });
        segs.push(Seg2::Arc {
            center: on(flat, -flat),
            radius: corner,
            start: turn - FRAC_PI_2,
            sweep: FRAC_PI_2,
        });
    }
    if reverse {
        segs = segs
            .into_iter()
            .rev()
            .map(crate::timeline::reverse_seg2)
            .collect();
    }
    Loop2 { segs }
}

#[test]
fn a_tube_does_not_unroll_until_it_is_slit() {
    enable_kernel_fixes();
    let tube = Region2 {
        outer: square_ring(20.0, R + T, false),
        holes: vec![square_ring(20.0 - T, R, true)],
    };
    let body = solid(FRONT, tube, 0.0, 30.0).unwrap();
    assert!(refusal(&body, Vec3::Z).contains("closes on itself"));
    let slit = solid(
        FRONT,
        Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(-1.0, -30.0),
                Vec2::new(1.0, -30.0),
                Vec2::new(1.0, 0.0),
                Vec2::new(-1.0, 0.0),
            ]),
            holes: Vec::new(),
        },
        -10.0,
        40.0,
    )
    .unwrap();
    let body = boolean(body, slit, BooleanOp::Subtract).unwrap().unwrap();
    let (sheet, flat) = unroll(&body, Vec3::Z);
    sized(&flat, 30.0, 4.0 * 32.0 - 2.0 + 4.0 * allowance(90.0, R));
    let folded = fold(&sheet, &flat, std::slice::from_ref(&flat.region)).unwrap();
    valid(&folded);
    close(volume(&folded), volume(&body), 1e-3);
}

#[test]
fn a_sheet_of_two_thicknesses_is_refused() {
    enable_kernel_fixes();
    // The inner side of the bend is of radius 1, not 2, and the wall is 3 thick.
    let c = Vec2::new(30.0, 4.0);
    let line = |a: [f64; 2], b: [f64; 2]| Seg2::Line {
        a: a.into(),
        b: b.into(),
    };
    let region = Region2 {
        outer: Loop2 {
            segs: vec![
                line([0.0, 0.0], [30.0, 0.0]),
                Seg2::Arc {
                    center: c,
                    radius: 4.0,
                    start: -FRAC_PI_2,
                    sweep: FRAC_PI_2,
                },
                line([34.0, 4.0], [34.0, 20.0]),
                line([34.0, 20.0], [31.0, 20.0]),
                line([31.0, 20.0], [31.0, 3.0]),
                Seg2::Arc {
                    center: Vec2::new(30.0, 3.0),
                    radius: 1.0,
                    start: 0.0,
                    sweep: -FRAC_PI_2,
                },
                line([30.0, 2.0], [0.0, 2.0]),
                line([0.0, 2.0], [0.0, 0.0]),
            ],
        },
        holes: Vec::new(),
    };
    let body = solid(FRONT, region, 0.0, 30.0).unwrap();
    for way in [Vec3::Z, Vec3::Z * -1.0] {
        let Err(trouble) = FlatSheet::unroll(&body, facing(&body, way), K) else {
            panic!("the sheet must not unroll")
        };
        assert!(trouble.message.contains("thickness"));
        // It names what to look at.
        assert!(!trouble.faces.is_empty());
    }
}

#[test]
fn parts_that_would_lie_on_one_another_are_refused() {
    enable_kernel_fixes();
    // Two walls bent into a 20 mm wide window from its opposite sides, each 15 long.
    let half = |mirror: f64| {
        let plane = Plane {
            origin: Vec3::new(-40.0 * mirror, 30.0 * mirror, 0.0),
            x: Vec3::X * mirror,
            y: Vec3::Z,
        };
        solid(plane, section(26.0, &[(90.0, R, 15.0)], T), 0.0, 60.0).unwrap()
    };
    let bar = |from: f64| {
        let plane = Plane {
            origin: Vec3::new(0.0, from, 0.0),
            x: Vec3::X,
            y: Vec3::Z,
        };
        let plate = Region2 {
            outer: Loop2::polygon(&[
                Vec2::new(-40.0, 0.0),
                Vec2::new(40.0, 0.0),
                Vec2::new(40.0, T),
                Vec2::new(-40.0, T),
            ]),
            holes: Vec::new(),
        };
        solid(plane, plate, 0.0, 10.0).unwrap()
    };
    let body = union_all(vec![half(1.0), half(-1.0), bar(40.0), bar(-30.0)]).unwrap();
    assert!(refusal(&body, Vec3::Z * -1.0).contains("lie on one another"));
}

/// Rounding the rim of a sheet does not make it another sheet, but its two sides differ.
#[test]
fn a_rounded_or_chamfered_rim_is_not_a_bend() {
    enable_kernel_fixes();
    let c = |x: f64, y: f64| Vec2::new(x, y);
    for round in [true, false] {
        let corner = if round {
            Seg2::Arc {
                center: c(39.0, 1.0),
                radius: 1.0,
                start: -FRAC_PI_2,
                sweep: FRAC_PI_2,
            }
        } else {
            Seg2::Line {
                a: c(39.0, 0.0),
                b: c(40.0, 1.0),
            }
        };
        let line = |a, b| Seg2::Line { a, b };
        let region = Region2 {
            outer: Loop2 {
                segs: vec![
                    line(c(0.0, 0.0), c(39.0, 0.0)),
                    corner,
                    line(c(40.0, 1.0), c(40.0, 2.0)),
                    line(c(40.0, 2.0), c(0.0, 2.0)),
                    line(c(0.0, 2.0), c(0.0, 0.0)),
                ],
            },
            holes: Vec::new(),
        };
        let body = solid(FRONT, region, 0.0, 25.0).unwrap();
        for (way, long) in [(Vec3::Z * -1.0, 39.0), (Vec3::Z, 40.0)] {
            let (_, flat) = unroll(&body, way);
            assert!(flat.bends.is_empty());
            assert!(!flat.square);
            sized(&flat, long, 25.0);
        }
    }
}

#[test]
fn cuts_of_any_shape_fold_round_a_blunt_bend() {
    cuts_fold(FRONT, 45.0);
    cuts_fold(FRONT, -135.0);
}

#[test]
fn cuts_of_any_shape_fold_round_a_hem() {
    cuts_fold(FRONT, 180.0);
}

#[test]
fn cuts_of_any_shape_fold_wherever_the_sheet_is() {
    let x = unit(Vec3::new(0.3, -0.7, 0.5)).unwrap();
    let y = unit(cross(x, Vec3::new(0.2, 0.4, 0.9))).unwrap();
    let turned = Plane {
        origin: Vec3::new(311.0, -97.3, 45.1),
        x,
        y,
    };
    cuts_fold(turned, 90.0);
    cuts_fold(turned, -60.0);
}

/// Cuts a sheet with one bend by the angle in the flat, folds it and unrolls it again: the area of
/// the cuts holds.
fn cuts_fold(plane: Plane, angle: f64) {
    enable_kernel_fixes();
    let shape = section(30.0, &[(angle, R, 20.0)], T);
    let body = solid(plane, shape, 0.0, 40.0).unwrap();
    for way in [plane.y, plane.y * -1.0] {
        let (sheet, flat) = unroll(&body, way);
        let [a, b] = flat.bends[0].ends;
        let along = (b - a) * (1.0 / 40.0);
        let on = |u: f64, v: f64| a + along * v + Vec2::new(-along.y, along.x) * u;
        // A slanted window over the bend, a notch in its side and a hole in the middle of it.
        let tools = [
            Region2 {
                outer: Loop2::polygon(&[
                    on(-7.0, 8.0),
                    on(8.0, 11.0),
                    on(6.0, 17.0),
                    on(-5.0, 14.0),
                ]),
                holes: Vec::new(),
            },
            disc(on(1.0, 40.0), 6.0),
            disc(on(0.5, 25.0), 1.0),
        ];
        let mut left = vec![flat.region.clone()];
        for tool in tools {
            left = solidcore_ops::prism::planar_regions_boolean(
                &left,
                &[tool],
                BooleanOp::Subtract,
                1e-7,
            )
            .unwrap();
        }
        let [left] = left.as_slice() else {
            panic!("one piece");
        };
        let folded = fold(&sheet, &flat, std::slice::from_ref(left)).unwrap();
        valid(&folded);
        let (_, again) = unroll(&folded, way);
        assert!(again.square);
        assert_eq!((again.bends.len(), again.region.holes.len()), (1, 2));
        let area = |region| region_area(region).unwrap().value;
        close(area(&again.region), area(left), 1e-3);
    }
}

#[test]
fn a_sheet_read_from_step_unrolls_the_same() {
    enable_kernel_fixes();
    let body = tray().unwrap();
    let step = crate::model::write_step(&[("tray", &body)], "tray").unwrap();
    let none = crate::step_import::Progress::none();
    let mut read = crate::step_import::read_step(&step, &none)
        .unwrap()
        .contents;
    let (body, _) = Body::from_record(&read.pop().unwrap().record, false).unwrap();
    let (sheet, flat) = unroll(&body, Vec3::Z * -1.0);
    let wall = 2.0 * (21.0 + allowance(90.0, R));
    sized(&flat, 92.0 + wall, 52.0 + wall);
    assert_eq!(flat.bends.len(), 4);
    let folded = fold(&sheet, &flat, std::slice::from_ref(&flat.region)).unwrap();
    close(volume(&folded), volume(&body), 1e-3);
}

/// A step along the side of the sheet, over its bend: one side of the sheet is narrower there.
#[test]
fn a_step_over_a_bend_is_not_square() {
    enable_kernel_fixes();
    let shape = section(56.0, &[(90.0, R, 16.0)], T);
    // The outer side of the sheet, moved in by 1 over the first 1 of its width.
    let whole = solid(FRONT, shape, 1.0, 60.0).unwrap();
    let inner = section(56.0, &[(90.0, R, 16.0)], T / 2.0);
    let step = Plane {
        origin: Vec3::Z,
        ..FRONT
    };
    let thin = solid(step, inner, 0.0, 1.0).unwrap();
    let body = union_all(vec![whole, thin]).unwrap();
    // Seen from outside it is 59 wide, the step left out.
    let (_, flat) = unroll(&body, Vec3::Z * -1.0);
    sized(&flat, 59.0, 72.0 + allowance(90.0, R));
    assert!(!flat.square);
}

#[test]
fn motions_of_a_sheet_stay_rigid() {
    // Two axes read off a face may be a little out of square, which adds up.
    let mut skew = [[0.0; 4]; 4];
    for (i, row) in skew.iter_mut().enumerate() {
        row[i] = 1.0;
    }
    (skew[0][1], skew[0][2], skew[1][2]) = (0.6, 0.8 + 3e-15, 4e-15);
    skew[0][0] = 0.0;
    skew[1] = [0.0, 0.8, -0.6 + 2e-15, 0.0];
    skew[2] = [-1.0, 0.0, 0.0, 0.0];
    let twice = super::unfold::then(&skew, &skew);
    for motion in [
        super::unfold::back(&skew),
        twice,
        super::unfold::then(&twice, &twice),
    ] {
        for a in 0..3 {
            for b in 0..3 {
                let product: f64 = (0..3).map(|i| motion[a][i] * motion[b][i]).sum();
                let expected = if a == b { 1.0 } else { 0.0 };
                assert!(
                    (product - expected).abs() <= 3.0 * f64::EPSILON,
                    "{motion:?}"
                );
            }
        }
    }
}
