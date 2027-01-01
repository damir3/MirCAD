//! The shapes of tabs and slots: the two corners at the tip of a tab, and the room for a milling
//! cutter, which is round, in the corners of a slot.

use std::f64::consts::{FRAC_1_SQRT_2, FRAC_PI_2, PI};

use solidcore_record::{Region2, Seg2, Vec2};

use super::flange::{SHORT, line, region};
use super::length2;

/// Corners this close, in mm, are one.
const SAME: f64 = 1e-7;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TabCornerShape {
    None,
    Chamfer,
    Fillet,
}

/// The corners at the tip of a tab, which make it easy to put in.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct TabCorners {
    pub shape: TabCornerShape,
    /// The distance of a chamfer, or the radius of a fillet.
    pub size: f64,
}

impl Default for TabCorners {
    fn default() -> Self {
        Self {
            shape: TabCornerShape::None,
            size: 1.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotReliefShape {
    None,
    /// The cutter goes into each corner until it touches its point.
    Dogbone,
    /// The slot is longer by half of the cutter at each end, and round there.
    Rounded,
}

/// What is cut from the corners of a slot, so that a tab with sharp edges goes in.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
pub struct SlotRelief {
    pub shape: SlotReliefShape,
    /// The diameter of the cutter.
    pub cutter: f64,
}

impl Default for SlotRelief {
    fn default() -> Self {
        Self {
            shape: SlotReliefShape::None,
            cutter: 2.0,
        }
    }
}

pub(super) fn check(corners: &TabCorners, relief: &SlotRelief) -> Result<(), String> {
    let good = |size: f64| size.is_finite() && size >= SHORT;
    if corners.shape != TabCornerShape::None && !good(corners.size) {
        return Err(format!(
            "The corners of the tabs must be at least {SHORT} mm."
        ));
    }
    if relief.shape != SlotReliefShape::None && !good(relief.cutter) {
        return Err(format!("The cutter must be at least {SHORT} mm across."));
    }
    Ok(())
}

/// A corner of an outline that runs counter-clockwise.
enum Corner {
    Sharp(Vec2),
    Slanted([Vec2; 2]),
    Round {
        center: Vec2,
        radius: f64,
        start: f64,
        sweep: f64,
    },
}

impl Corner {
    fn ends(&self) -> [Vec2; 2] {
        match *self {
            Self::Sharp(point) => [point; 2],
            Self::Slanted(ends) => ends,
            Self::Round {
                center,
                radius,
                start,
                sweep,
            } => [start, start + sweep].map(|angle| {
                let (sin, cos) = angle.sin_cos();
                center + Vec2::new(cos, sin) * radius
            }),
        }
    }
}

fn outline(corners: [Corner; 4]) -> Region2 {
    let mut segs = Vec::with_capacity(8);
    for (index, corner) in corners.iter().enumerate() {
        let [from, to] = corner.ends();
        match *corner {
            Corner::Sharp(_) => {}
            Corner::Slanted(_) => segs.push(line(from, to)),
            Corner::Round {
                center,
                radius,
                start,
                sweep,
            } => segs.push(Seg2::Arc {
                center,
                radius,
                start,
                sweep,
            }),
        }
        let [next, _] = corners[(index + 1) % 4].ends();
        if length2(next - to) > SAME {
            segs.push(line(to, next));
        }
    }
    region(segs)
}

impl TabCorners {
    /// Says why they do not fit a tab that is so wide and comes so far out of the sheet.
    pub fn fit(&self, width: f64, length: f64) -> Result<(), String> {
        let most = (0.5 * width).min(length);
        if self.shape == TabCornerShape::None || self.size <= most + SAME {
            return Ok(());
        }
        Err(format!(
            "The corners of the tabs are too large. They can be up to {most:.2} mm."
        ))
    }

    /// A tab along its edge and out of the sheet, where its tip is.
    pub fn outline(&self, [left, right]: [f64; 2], [root, tip]: [f64; 2]) -> Region2 {
        let size = self.size.min(0.5 * (right - left));
        let inner = tip - size;
        let p = Vec2::new;
        let round = |x: f64, start: f64| Corner::Round {
            center: p(x, inner),
            radius: size,
            start,
            sweep: FRAC_PI_2,
        };
        let [far, near] = match self.shape {
            TabCornerShape::None => [p(right, tip), p(left, tip)].map(Corner::Sharp),
            TabCornerShape::Chamfer => [
                [p(right, inner), p(right - size, tip)],
                [p(left + size, tip), p(left, inner)],
            ]
            .map(Corner::Slanted),
            TabCornerShape::Fillet => [round(right - size, 0.0), round(left + size, FRAC_PI_2)],
        };
        outline([
            Corner::Sharp(p(left, root)),
            Corner::Sharp(p(right, root)),
            far,
            near,
        ])
    }
}

impl SlotRelief {
    fn radius(&self) -> f64 {
        0.5 * self.cutter
    }

    /// How far the middle of the cutter is from the sides of a slot when it touches the point of
    /// a corner.
    fn inset(&self) -> f64 {
        self.radius() * FRAC_1_SQRT_2
    }

    /// How far it goes past the sides of a slot: along it and across.
    pub fn reach(&self) -> [f64; 2] {
        match self.shape {
            SlotReliefShape::None => [0.0; 2],
            SlotReliefShape::Dogbone => [self.radius() - self.inset(); 2],
            SlotReliefShape::Rounded => [self.radius(), 0.0],
        }
    }

    /// Says why the cutter does not go into a slot of this size.
    pub fn fit(&self, along: f64, across: f64) -> Result<(), String> {
        let room = match self.shape {
            SlotReliefShape::None => return Ok(()),
            SlotReliefShape::Dogbone => along.min(across),
            SlotReliefShape::Rounded => across,
        };
        if self.cutter <= room + SAME {
            return Ok(());
        }
        Err(format!(
            "The cutter does not go into the slots, which are {room:.2} mm wide. Use a thinner one or a larger clearance."
        ))
    }

    /// A slot along its edge and across it.
    pub fn outline(&self, [left, right]: [f64; 2], [low, high]: [f64; 2]) -> Region2 {
        let p = Vec2::new;
        let radius = self.radius();
        outline(match self.shape {
            SlotReliefShape::None => {
                [p(left, low), p(right, low), p(right, high), p(left, high)].map(Corner::Sharp)
            }
            SlotReliefShape::Dogbone => {
                let inset = self.inset();
                // Two cuts that meet on a short side end half way along it.
                let turn = |side: f64| {
                    (inset.min(0.5 * side - inset) / radius)
                        .clamp(-1.0, 1.0)
                        .asin()
                };
                let [along, across] = [turn(right - left), turn(high - low)];
                let cut = |x: f64, y: f64, quarter: f64, before: f64, after: f64| Corner::Round {
                    center: p(x, y),
                    radius,
                    start: PI + quarter * FRAC_PI_2 - before,
                    sweep: FRAC_PI_2 + before + after,
                };
                let [a, b] = [left + inset, right - inset];
                let [c, d] = [low + inset, high - inset];
                [
                    cut(a, c, 0.0, across, along),
                    cut(b, c, 1.0, along, across),
                    cut(b, d, 2.0, across, along),
                    cut(a, d, 3.0, along, across),
                ]
            }
            SlotReliefShape::Rounded => {
                let [c, d] = inward([low, high], radius);
                [(left, c), (right, c), (right, d), (left, d)]
                    .into_iter()
                    .enumerate()
                    .map(|(quarter, (x, y))| Corner::Round {
                        center: p(x, y),
                        radius,
                        start: PI + quarter as f64 * FRAC_PI_2,
                        sweep: FRAC_PI_2,
                    })
                    .collect::<Vec<_>>()
                    .try_into()
                    .unwrap_or_else(|_| unreachable!("there are four corners"))
            }
        })
    }

    /// The slot as boxes, along and across, each with everything that is so far off it.
    pub fn boxes(&self, along: [f64; 2], across: [f64; 2]) -> Vec<([[f64; 2]; 2], f64)> {
        let plain = ([along, across], 0.0);
        let radius = self.radius();
        match self.shape {
            SlotReliefShape::None => vec![plain],
            SlotReliefShape::Dogbone => {
                let [xs, ys] = [along, across].map(|side| inward(side, self.inset()));
                let cuts = xs
                    .into_iter()
                    .flat_map(|x| ys.map(|y| ([[x; 2], [y; 2]], radius)));
                std::iter::once(plain).chain(cuts).collect()
            }
            SlotReliefShape::Rounded => vec![([along, inward(across, radius)], radius)],
        }
    }
}

/// A span with so much less at each end, which may leave just its middle.
fn inward([from, to]: [f64; 2], less: f64) -> [f64; 2] {
    let middle = 0.5 * (from + to);
    [(from + less).min(middle), (to - less).max(middle)]
}

#[cfg(test)]
mod tests {
    use super::*;
    use solidcore_ops::prism::region_area;

    fn area(region: &Region2) -> f64 {
        region_area(region).unwrap().value
    }

    #[track_caller]
    fn close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-9,
            "{actual} is not {expected}"
        );
    }

    fn corners(shape: TabCornerShape, size: f64) -> TabCorners {
        TabCorners { shape, size }
    }

    fn relief(shape: SlotReliefShape, cutter: f64) -> SlotRelief {
        SlotRelief { shape, cutter }
    }

    #[test]
    fn corners_of_tabs_take_what_they_should() {
        let tab = |shape, size| corners(shape, size).outline([5.0, 15.0], [0.0, 6.0]);
        close(area(&tab(TabCornerShape::None, 1.0)), 60.0);
        close(area(&tab(TabCornerShape::Chamfer, 2.0)), 56.0);
        close(
            area(&tab(TabCornerShape::Fillet, 2.0)),
            60.0 - 2.0 * 4.0 * (1.0 - PI / 4.0),
        );
        // The tip comes to a point, or is a half circle.
        let sharp = tab(TabCornerShape::Chamfer, 5.0);
        close(area(&sharp), 35.0);
        assert_eq!(sharp.outer.segs.len(), 5);
        let round = tab(TabCornerShape::Fillet, 5.0);
        close(area(&round), 10.0 + 12.5 * PI);
        assert_eq!(round.outer.segs.len(), 5);
    }

    #[test]
    fn corners_may_take_all_of_the_length() {
        let chamfer = corners(TabCornerShape::Chamfer, 2.0);
        assert!(chamfer.fit(10.0, 2.0).is_ok());
        let tab = chamfer.outline([0.0, 10.0], [0.0, 2.0]);
        close(area(&tab), 16.0);
        assert_eq!(tab.outer.segs.len(), 4);
    }

    #[test]
    fn a_cutter_makes_room_in_the_corners() {
        let slot = |shape, cutter, high| relief(shape, cutter).outline([0.0, 20.0], [0.0, high]);
        // Each corner gets a half circle without the triangle that is in the slot.
        let bone = slot(SlotReliefShape::Dogbone, 2.0, 10.0);
        close(area(&bone), 200.0 + 4.0 * (PI / 2.0 - 1.0));
        assert_eq!(bone.outer.segs.len(), 8);
        // Two that meet on the short side.
        let narrow = slot(SlotReliefShape::Dogbone, 2.0, 2.2);
        assert_eq!(narrow.outer.segs.len(), 6);
        let extra = area(&narrow) - 44.0;
        assert!(extra > 2.0 * (PI / 2.0 - 1.0) && extra < 4.0 * (PI / 2.0 - 1.0));

        let long = slot(SlotReliefShape::Rounded, 2.0, 10.0);
        close(area(&long), 20.0 * 10.0 + 2.0 * (10.0 - 2.0) + PI);
        assert_eq!(long.outer.segs.len(), 8);
        let full = slot(SlotReliefShape::Rounded, 2.0, 2.0);
        close(area(&full), 40.0 + PI);
        assert_eq!(full.outer.segs.len(), 6);
    }

    #[test]
    fn what_does_not_fit_is_refused() {
        let chamfer = |size| corners(TabCornerShape::Chamfer, size);
        assert!(chamfer(5.0).fit(10.0, 6.0).is_ok());
        assert!((chamfer(5.1).fit(10.0, 6.0).unwrap_err()).contains("up to 5.00 mm"));
        assert!((chamfer(3.0).fit(10.0, 2.0).unwrap_err()).contains("up to 2.00 mm"));
        let bone = relief(SlotReliefShape::Dogbone, 2.2);
        assert!(bone.fit(10.0, 2.2).is_ok());
        assert!((bone.fit(2.0, 2.2).unwrap_err()).contains("2.00 mm wide"));
        // A round end does not ask for a long slot.
        assert!(relief(SlotReliefShape::Rounded, 2.2).fit(2.0, 2.2).is_ok());
    }
}
