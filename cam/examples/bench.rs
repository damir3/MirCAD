//! How long the simulation takes, on a pocket and on a wavy surface:
//! `cargo run --release --example bench -- 0.2` in `cam/`. With `checked` after the distance between
//! rays, a part below the cuts and a holder that is often lower than the stock are checked too.

use std::time::Instant;

use mircad_cam::events::Body;
use mircad_cam::player::Simulation;
use mircad_cam::stock::Stock;
use mircad_cam::tool::Tool;
use mircad_cam::toolpath::{Move, Point, Shape, Toolpath};

/// A pocket of 80 × 60 × 15 mm in five levels, from the middle out.
fn pocket() -> Vec<Point> {
    let mut points = Vec::new();
    for level in 1..=5 {
        for ring in 0..=18 {
            let y = f64::from(ring) * 1.5;
            for (sx, sy) in [
                (-1.0, -1.0),
                (1.0, -1.0),
                (1.0, 1.0),
                (-1.0, 1.0),
                (-1.0, -1.0),
            ] {
                points.push([
                    50.0 + sx * (y + 10.0),
                    40.0 + sy * y,
                    20.0 - 3.0 * f64::from(level),
                ]);
            }
        }
    }
    points
}

/// Rows 0.3 mm from each other, with a point each 0.5 mm.
fn waves() -> Vec<Point> {
    (0..=266)
        .flat_map(|row| {
            (0..=200).map(move |place| {
                let x = f64::from(if row % 2 == 0 { place } else { 200 - place }) * 0.5;
                let y = f64::from(row) * 0.3;
                [x, y, 12.0 + 4.0 * (x * 0.12).sin() * (y * 0.1).cos()]
            })
        })
        .collect()
}

/// A box of 100 × 80 mm as triangles.
fn slab(height: f64) -> Vec<[Point; 3]> {
    let at =
        |corner: usize| {
            [(0, 100.0), (1, 80.0), (2, height)].map(|(axis, size)| {
                if corner >> axis & 1 == 1 { size } else { 0.0 }
            })
        };
    [
        [0, 2, 3, 1],
        [4, 5, 7, 6],
        [0, 1, 5, 4],
        [2, 6, 7, 3],
        [0, 4, 6, 2],
        [1, 3, 7, 5],
    ]
    .into_iter()
    .flat_map(|[a, b, c, d]| [[at(a), at(b), at(c)], [at(a), at(c), at(d)]])
    .collect()
}

fn main() {
    let checked = std::env::args().any(|argument| argument == "checked");
    let step = std::env::args()
        .nth(1)
        .and_then(|step| step.parse().ok())
        .unwrap_or(0.2);
    for (name, tool, points) in [
        ("pocket", Tool::flat(6.0), pocket()),
        ("waves", Tool::ball(6.0), waves()),
    ] {
        let moves = points
            .into_iter()
            .map(|to| Move {
                to,
                shape: Shape::Line,
                feed: Some(1000.0),
                operation: 0,
            })
            .collect::<Vec<_>>();
        let count = moves.len();
        let stock = Stock::block([0.0; 3], [100.0, 80.0, 20.0], step).unwrap();
        let tool = tool.unwrap();
        let mut simulation = Simulation::new(stock, Toolpath::new(vec![tool], moves).unwrap());
        if checked {
            let body = Body::read(&tool, &[8.0, 6.0, 9.0, 40.0, 0.0]).unwrap();
            simulation
                .check(vec![body], Some((&slab(5.0), 0.1)), &[])
                .unwrap();
        }
        let started = Instant::now();
        simulation.seek(count as f64, usize::MAX);
        let cut = started.elapsed();
        let started = Instant::now();
        let triangles = simulation
            .changed()
            .into_iter()
            .map(|chunk| simulation.surface(chunk).unwrap().indices.len() / 3)
            .sum::<usize>();
        let drawn = started.elapsed();
        let started = Instant::now();
        simulation.seek(count as f64 * 0.7, usize::MAX);
        let volumes = [0, 1, 2].map(|axis| simulation.stock().volume(axis).round());
        println!(
            "{name}, step {step}: {count} moves in {cut:.2?}, {triangles} triangles in {drawn:.0?}, back in {:.0?}, {volumes:?} mm³ left there",
            started.elapsed()
        );
    }
}
