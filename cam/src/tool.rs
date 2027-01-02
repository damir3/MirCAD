//! The cutting part of a tool, as a shape turned around the vertical axis through its tip.

use crate::track::long;
/// What the end of a tool looks like. Above it every tool goes on as a cylinder.
#[derive(Clone, Copy, Debug, PartialEq)]
enum End {
    Flat,
    Ball,
    /// A flat end whose edge is rounded with this radius.
    Bull(f64),
    /// A cone from a tip of this radius that widens by `slope` per unit of height: V-bits,
    /// chamfer mills and the points of drills.
    Cone {
        tip: f64,
        slope: f64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tool {
    radius: f64,
    end: End,
}

/// How the radius of a tool changes over a range of heights above its tip.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Wall {
    Cylinder,
    Sphere,
    Cone { tip: f64, slope: f64 },
    Torus,
}

/// Which way a tool's surface faces at a place, turned over: towards the axis and up. Of length 1.
pub(crate) type Facing = [f64; 2];

impl Tool {
    pub fn flat(diameter: f64) -> Result<Self, String> {
        Self::new(diameter, End::Flat)
    }

    pub fn ball(diameter: f64) -> Result<Self, String> {
        Self::new(diameter, End::Ball)
    }

    pub fn bull(diameter: f64, corner: f64) -> Result<Self, String> {
        if !(corner > 0.0 && corner <= diameter / 2.0) {
            return Err("The corner radius of a tool must fit its diameter.".into());
        }
        Self::new(diameter, End::Bull(corner))
    }

    /// `angle` is that of the whole point, in degrees.
    pub fn cone(diameter: f64, angle: f64, tip: f64) -> Result<Self, String> {
        if !(angle > 0.0 && angle < 180.0) {
            return Err("The angle of a tool's point must be between 0° and 180°.".into());
        }
        if !(tip >= 0.0 && tip < diameter) {
            return Err("The tip of a tool must be narrower than the tool.".into());
        }
        Self::new(
            diameter,
            End::Cone {
                tip: tip / 2.0,
                slope: (angle.to_radians() / 2.0).tan(),
            },
        )
    }

    fn new(diameter: f64, end: End) -> Result<Self, String> {
        if !(diameter.is_finite() && diameter > 0.0) {
            return Err("The diameter of a tool must be greater than zero.".into());
        }
        Ok(Self {
            radius: diameter / 2.0,
            end,
        })
    }

    /// The same tool with a little less on its sides, or nothing if it is too thin for that.
    pub(crate) fn slimmer(&self, by: f64) -> Option<Self> {
        let radius = self.radius - by;
        let end = match self.end {
            End::Bull(corner) => End::Bull(corner.min(radius)),
            End::Cone { tip, slope } => End::Cone {
                tip: (tip - by).max(0.0),
                slope,
            },
            end => end,
        };
        (radius > 0.0).then_some(Self { radius, end })
    }

    pub fn radius(&self) -> f64 {
        self.radius
    }

    /// The radius of the flat end: what a level pass leaves flat.
    pub fn flat_radius(&self) -> f64 {
        match self.end {
            End::Flat => self.radius,
            End::Ball => 0.0,
            End::Bull(corner) => self.radius - corner,
            End::Cone { tip, .. } => tip,
        }
    }

    /// How high above the tip the cylinder starts.
    pub fn end_height(&self) -> f64 {
        match self.end {
            End::Flat => 0.0,
            End::Ball => self.radius,
            End::Bull(corner) => corner,
            End::Cone { tip, slope } => (self.radius - tip) / slope,
        }
    }

    /// The end below `end_height`, if there is one.
    pub(crate) fn end_wall(&self) -> Option<Wall> {
        match self.end {
            End::Flat => None,
            End::Ball => Some(Wall::Sphere),
            End::Bull(_) => Some(Wall::Torus),
            End::Cone { tip, slope } => Some(Wall::Cone { tip, slope }),
        }
    }

    /// The radius at a height above the tip, which must not be negative.
    pub fn radius_at(&self, height: f64) -> f64 {
        if height >= self.end_height() {
            return self.radius;
        }
        let round = |corner: f64| (height * (2.0 * corner - height)).max(0.0).sqrt();
        match self.end {
            End::Flat => self.radius,
            End::Ball => round(self.radius),
            End::Bull(corner) => self.radius - corner + round(corner),
            End::Cone { tip, slope } => tip + height * slope,
        }
    }

    /// How high above the tip the tool is at a distance from its axis, which must be within its radius.
    pub fn height_at(&self, distance: f64) -> f64 {
        let round = |corner: f64, from: f64| {
            let out = (distance - from).clamp(0.0, corner);
            corner - (corner * corner - out * out).sqrt()
        };
        match self.end {
            End::Flat => 0.0,
            End::Ball => round(self.radius, 0.0),
            End::Bull(corner) => round(corner, self.radius - corner),
            End::Cone { tip, slope } => (distance - tip).max(0.0) / slope,
        }
    }

    /// Which way the surface faces at a distance from the axis. At an edge these are the two
    /// surfaces that meet there, elsewhere both are the same.
    pub(crate) fn facings_at_distance(&self, distance: f64) -> [Facing; 2] {
        let round = |corner: f64, from: f64| {
            let side = ((distance - from) / corner).clamp(0.0, 1.0);
            [[side, (1.0 - side * side).sqrt()]; 2]
        };
        match self.end {
            End::Flat => self.edge(distance, self.radius, UP, SIDE),
            End::Ball => round(self.radius, 0.0),
            End::Bull(corner) => round(corner, self.radius - corner),
            End::Cone { tip, slope } if distance < (tip + self.radius) / 2.0 => {
                self.edge(distance, tip, UP, cone_facing(slope))
            }
            End::Cone { slope, .. } => self.edge(distance, self.radius, cone_facing(slope), SIDE),
        }
    }

    /// As `facings_at_distance`, at a height above the tip.
    pub(crate) fn facings_at_height(&self, height: f64) -> [Facing; 2] {
        let round = |corner: f64| {
            let up = (1.0 - height / corner).clamp(0.0, 1.0);
            [[(1.0 - up * up).sqrt(), up]; 2]
        };
        let joint = self.end_height();
        match self.end {
            End::Flat => self.edge(height, 0.0, UP, SIDE),
            End::Ball => round(self.radius),
            End::Bull(corner) => round(corner),
            End::Cone { slope, .. } if height < joint / 2.0 => {
                self.edge(height, 0.0, UP, cone_facing(slope))
            }
            End::Cone { slope, .. } => self.edge(height, joint, cone_facing(slope), SIDE),
        }
    }

    fn edge(&self, place: f64, edge: f64, before: Facing, after: Facing) -> [Facing; 2] {
        let near = 1e-7 * self.radius;
        [
            if place <= edge + near { before } else { after },
            if place >= edge - near { after } else { before },
        ]
    }
}

const UP: Facing = [0.0, 1.0];
const SIDE: Facing = [1.0, 0.0];

fn cone_facing(slope: f64) -> Facing {
    let length = long(slope, 1.0);
    [1.0 / length, slope / length]
}

#[cfg(test)]
mod tests {
    use super::Tool;

    #[test]
    fn height_and_radius_are_inverse() {
        for tool in [
            Tool::ball(6.0),
            Tool::bull(10.0, 2.0),
            Tool::cone(8.0, 90.0, 1.0),
        ] {
            let tool = tool.unwrap();
            for step in 1..10 {
                let height = tool.end_height() * f64::from(step) / 10.0;
                let back = tool.height_at(tool.radius_at(height));
                assert!((back - height).abs() < 1e-9, "{tool:?} at {height}: {back}");
            }
        }
    }

    #[test]
    fn refuses_impossible_tools() {
        assert!(Tool::flat(0.0).is_err());
        assert!(Tool::flat(f64::NAN).is_err());
        assert!(Tool::bull(6.0, 4.0).is_err());
        assert!(Tool::cone(6.0, 180.0, 0.0).is_err());
        assert!(Tool::cone(6.0, 90.0, 6.0).is_err());
    }
}
