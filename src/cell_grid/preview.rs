//! Debug SVG of a field and its planned cells, to look at a plan by eye:
//!
//! `cargo test --lib cell_grid::preview -- --ignored` writes `cell_grid_preview.svg`.

use std::f64::consts::TAU;
use std::fmt::Write;

use solidcore_ops::prism::segment_point;
use solidcore_record::{Loop2, Region2, Seg2, Vec2};

use super::plan::CellPlan;

fn path(lp: &Loop2, out: &mut String) {
    let mut first = true;
    for seg in &lp.segs {
        let steps = match seg {
            Seg2::Line { .. } => 1,
            Seg2::Arc { sweep, .. } => ((sweep.abs() / TAU) * 64.0).ceil().max(2.0) as usize,
            _ => 16,
        };
        for k in 0..steps {
            let p = segment_point(seg, k as f64 / steps as f64);
            let _ = write!(
                out,
                "{}{:.3},{:.3} ",
                if first { "M" } else { "L" },
                p.x,
                -p.y
            );
            first = false;
        }
    }
    out.push_str("Z ");
}

fn region_path(region: &Region2) -> String {
    let mut d = String::new();
    for lp in region.loops() {
        path(lp, &mut d);
    }
    d
}

/// The field (grey, keep-outs cut out) with its cells (blue) over it, y up.
pub fn svg(field: &Region2, plan: &CellPlan) -> String {
    let (mut min, mut max) = (Vec2::new(f64::MAX, f64::MAX), Vec2::new(f64::MIN, f64::MIN));
    for seg in &field.outer.segs {
        for k in 0..=32 {
            let p = segment_point(seg, k as f64 / 32.0);
            min = Vec2::new(min.x.min(p.x), min.y.min(p.y));
            max = Vec2::new(max.x.max(p.x), max.y.max(p.y));
        }
    }
    let pad = 0.05 * (max.x - min.x).max(max.y - min.y);
    let (w, h) = (max.x - min.x + 2.0 * pad, max.y - min.y + 2.0 * pad);
    let mut out = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"{:.3} {:.3} {w:.3} {h:.3}\" \
         width=\"{:.0}\" height=\"{:.0}\">\n",
        min.x - pad,
        -max.y - pad,
        w * 8.0,
        h * 8.0
    );
    let _ = writeln!(
        out,
        "<path d=\"{}\" fill=\"#d9d9d9\" fill-rule=\"evenodd\" stroke=\"#333\" \
         stroke-width=\"0.2\"/>",
        region_path(field)
    );
    out.push_str("<g fill=\"#4a7bd0\" stroke=\"#1d3f80\" stroke-width=\"0.1\">\n");
    for cell in &plan.cells {
        let _ = writeln!(out, "<path d=\"{}\"/>", region_path(&cell.region));
    }
    out.push_str("</g>\n");
    let o = plan.lattice.origin;
    let _ = writeln!(
        out,
        "<circle cx=\"{:.3}\" cy=\"{:.3}\" r=\"0.6\" fill=\"#d04a4a\"/>",
        o.x, -o.y
    );
    let _ = writeln!(
        out,
        "<text x=\"{:.3}\" y=\"{:.3}\" font-size=\"3\" font-family=\"sans-serif\">{} cells, \
         open {:.1}%</text>",
        min.x,
        -max.y - pad * 0.3,
        plan.count(),
        100.0 * plan.open_fraction()
    );
    out.push_str("</svg>\n");
    out
}
