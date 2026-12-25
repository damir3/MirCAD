use std::f64::consts::TAU;

use serde::Deserialize;
use solidcore_ops::sweep::{Affine, Curve, Ends, MAX_STATIONS, screw_sweep, sweep_stations};
use solidcore_ops::{Body, Error, make_box, make_cone, make_cylinder, make_sphere, make_torus};
use solidcore_record::{Loop2, Plane, Seg2, Vec2, Vec3};

use crate::gear::belt::Belt;
use crate::gear::build::{self as gear, GearKind, GearSpec, Hole};
use crate::gear::involute::ToothForm;
use crate::gear::mesh;
use crate::gear::pulley::{FlangeEnds, Groove, Pulley};
use crate::model::at;
use crate::timeline::{BodyId, FaceKey, Operation, ProfilePlane, SweepPathItem, cross};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveStep {
    pub id: u32,
    pub support: Option<FaceKey>,
    pub plane: Option<ProfilePlane>,
    pub point: Vec3,
    #[serde(default, deserialize_with = "read_plane_point")]
    pub plane_point: Option<Vec3>,
    #[serde(default)]
    pub point_offset: f64,
    pub shape: PrimitiveShape,
    pub operation: Operation,
    pub target: Option<BodyId>,
}

fn read_plane_point<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<Vec3>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Point {
        Spatial([f64; 3]),
        Planar([f64; 2]),
    }

    Ok(
        Option::<Point>::deserialize(input)?.map(|point| match point {
            Point::Spatial([x, y, z]) => Vec3::new(x, y, z),
            Point::Planar([x, y]) => Vec3::new(x, y, 0.0),
        }),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipeStep {
    pub id: u32,
    pub path: Vec<SweepPathItem>,
    pub chain_selection: bool,
    pub diameter: f64,
    pub wall: Option<f64>,
    pub operation: Operation,
    pub target: Option<BodyId>,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum PrimitiveShape {
    Box {
        length: f64,
        width: f64,
        height: f64,
    },
    Cylinder {
        diameter: f64,
        height: f64,
    },
    Cone {
        diameter: f64,
        top_diameter: f64,
        height: f64,
    },
    Sphere {
        radius: f64,
    },
    Torus {
        major_radius: f64,
        minor_radius: f64,
    },
    Coil {
        coil_type: CoilType,
        diameter: f64,
        revolutions: f64,
        pitch: f64,
        height: f64,
        /// How far the coil widens as it rises, degrees from its axis; a spiral has none.
        #[serde(default)]
        coil_angle: f64,
        section_size: f64,
        section: CoilSection,
        start_angle: f64,
        clockwise: bool,
        reverse_direction: bool,
    },
    /// An involute gear or rack, a belt pulley or a belt.
    Gear(GearShape),
}

/// An involute gear or rack: angles in degrees, lengths in mm. A helical gear's module,
/// pressure angle and profile coefficients are normal to its teeth. A belt pulley has its
/// belt's groove instead of these.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GearShape {
    pub gear_type: GearType,
    pub module: f64,
    pub teeth: u32,
    pub pressure_angle: f64,
    pub shift: f64,
    pub addendum: f64,
    pub clearance: f64,
    pub root_radius: f64,
    pub backlash: f64,
    pub width: f64,
    #[serde(default)]
    pub bore: f64,
    #[serde(default)]
    pub rim: f64,
    #[serde(default)]
    pub base: f64,
    #[serde(default)]
    pub phase: f64,
    /// Helix angle at the pitch circle; spur gears ignore it.
    #[serde(default)]
    pub helix: f64,
    #[serde(default)]
    pub hand: Hand,
    /// The gear this one meshes with: it then takes that gear's module, pressure angle, helix
    /// and plane, and its place and phase come from the mesh.
    #[serde(default)]
    pub mate: Option<GearMate>,
    /// A bevel gear's: the tooth count of the bevel gear it is made for, and the angle
    /// between their axes (degrees). A meshing bevel gear takes them from its partner.
    #[serde(default)]
    pub mate_teeth: u32,
    #[serde(default = "right_angle")]
    pub shaft_angle: f64,
    /// A worm's starts and pitch diameter (mm); a worm wheel's are its worm's. A worm and its
    /// wheel take them from the partner they mesh with.
    #[serde(default = "one_start")]
    pub starts: u32,
    #[serde(default = "worm_diameter")]
    pub worm_diameter: f64,
    /// The bore's shape, and its keyway's or flat's sizes (mm).
    #[serde(default)]
    pub bore_type: BoreType,
    #[serde(default = "key_width")]
    pub key_width: f64,
    #[serde(default = "key_depth")]
    pub key_depth: f64,
    #[serde(default = "flat_depth")]
    pub flat_depth: f64,
    /// The 45 degree chamfer on the teeth's tips at both faces, mm (0 for none).
    #[serde(default)]
    pub chamfer: f64,
    /// Whether `module` or `diametral_pitch` (teeth per inch of pitch diameter) sets the
    /// tooth size.
    #[serde(default)]
    pub pitch_type: PitchType,
    #[serde(default = "diametral_pitch")]
    pub diametral_pitch: f64,
    /// A belt pulley's: the groove of its belt, the backlash that makes each one wider and
    /// deeper (mm; it makes a belt's teeth narrower and lower, and a negative one the whole belt
    /// larger), and the flanges beside its toothed rim.
    #[serde(default)]
    pub groove: Option<Groove>,
    #[serde(default)]
    pub groove_play: f64,
    #[serde(default)]
    pub flanges: FlangeEnds,
    #[serde(default)]
    pub flange_height: f64,
    #[serde(default)]
    pub flange_thickness: f64,
    /// A timing belt's: its tooth, told as the groove it would fill in a straight rack, and
    /// its thickness with the teeth (mm). It goes around the pulley it meshes with and one of
    /// `mate_teeth` teeth, which meshes with the belt in turn.
    #[serde(default)]
    pub belt_tooth: Option<Groove>,
    #[serde(default)]
    pub belt_thickness: f64,
}

fn diametral_pitch() -> f64 {
    24.0
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum PitchType {
    #[default]
    Module,
    DiametralPitch,
}

fn key_width() -> f64 {
    2.0
}

fn key_depth() -> f64 {
    1.0
}

fn flat_depth() -> f64 {
    0.5
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum BoreType {
    #[default]
    Round,
    Keyway,
    DFlat,
}

fn one_start() -> u32 {
    1
}

fn worm_diameter() -> f64 {
    10.0
}

fn right_angle() -> f64 {
    90.0
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GearMate {
    /// The id of the primitive step that made the partner gear.
    pub gear: u32,
    /// Where around a round partner (degrees from its x axis), or along a rack (mm).
    #[serde(default)]
    pub position: f64,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Hand {
    #[default]
    Right,
    Left,
}

/// A gear as built, for gears that mesh with it later in the timeline.
#[derive(Clone, Copy)]
pub(crate) struct PlacedGear {
    /// Its frame: origin on its axis (a rack: on its datum line), z along the axis.
    pub frame: Plane,
    pub spec: GearSpec,
    /// Normal module and pressure angle (radians).
    pub module: f64,
    pub pressure_angle: f64,
    /// Its bore's shape.
    pub hole: Hole,
    /// Its teeth's tip chamfer, mm.
    pub chamfer: f64,
}

const NO_PULLEY: &str = "Choose the pulley that the belt goes on.";

impl GearShape {
    fn kind(&self) -> Result<GearKind, String> {
        Ok(match self.gear_type {
            GearType::Spur | GearType::Helical | GearType::Herringbone => {
                GearKind::Spur { bore: self.bore }
            }
            GearType::Internal => GearKind::Internal { rim: self.rim },
            GearType::Rack => GearKind::Rack { base: self.base },
            GearType::Bevel => GearKind::Bevel {
                bore: self.bore,
                mate_teeth: self.mate_teeth,
                shaft_angle: self.shaft_angle.to_radians(),
            },
            GearType::Worm => GearKind::Worm {
                diameter: self.worm_diameter,
                bore: self.bore,
            },
            GearType::WormWheel => GearKind::WormWheel {
                bore: self.bore,
                starts: self.starts,
                worm_diameter: self.worm_diameter,
            },
            GearType::Pulley => GearKind::Pulley(Pulley {
                groove: self.belt_groove()?,
                bore: self.bore,
                play: self.groove_play,
                flanges: self.flanges,
                flange_height: self.flange_height,
                flange_thickness: self.flange_thickness,
            }),
            GearType::Belt => return Err(NO_PULLEY.into()),
        })
    }

    fn belt_groove(&self) -> Result<Groove, String> {
        self.groove
            .ok_or_else(|| "Choose the belt of the pulley.".into())
    }

    fn hole(&self) -> Hole {
        match self.bore_type {
            BoreType::Round => Hole::Round,
            BoreType::Keyway => Hole::Keyway {
                width: self.key_width,
                depth: self.key_depth,
            },
            BoreType::DFlat => Hole::Flat {
                depth: self.flat_depth,
            },
        }
    }

    /// The module, mm: an inch gear's from its diametral pitch, a pulley's from its belt's.
    fn module(&self) -> Result<f64, String> {
        if self.gear_type == GearType::Pulley {
            return Ok(self.belt_groove()?.pitch / std::f64::consts::PI);
        }
        match self.pitch_type {
            PitchType::Module => Ok(self.module),
            PitchType::DiametralPitch => {
                if !self.diametral_pitch.is_finite() || self.diametral_pitch <= 0.0 {
                    return Err("The diametral pitch must be positive.".into());
                }
                Ok(25.4 / self.diametral_pitch)
            }
        }
    }

    fn is_worm(&self) -> bool {
        matches!(self.gear_type, GearType::Worm | GearType::WormWheel)
    }

    /// A worm's or worm wheel's signed lead angle, radians: positive for a right hand.
    fn lead(&self, module: f64) -> Result<f64, String> {
        use crate::gear::worm::{MAX_STARTS, lead_angle};
        if !(1..=MAX_STARTS).contains(&self.starts) {
            return Err(format!("A worm has 1 to {MAX_STARTS} starts."));
        }
        if !self.worm_diameter.is_finite() || self.worm_diameter <= 0.0 {
            return Err("The worm diameter must be positive.".into());
        }
        let gamma = lead_angle(self.starts, module, self.worm_diameter);
        if gamma > gear::MAX_HELIX + 1e-12 {
            return Err(
                "The lead angle is over 45 degrees: use fewer starts or a larger worm diameter."
                    .into(),
            );
        }
        Ok(if self.hand == Hand::Left {
            -gamma
        } else {
            gamma
        })
    }

    fn normal_form(&self, module: f64, pressure_angle: f64) -> ToothForm {
        ToothForm {
            module,
            teeth: self.teeth,
            pressure_angle,
            shift: self.shift,
            addendum: self.addendum,
            clearance: self.clearance,
            root_radius: self.root_radius,
            backlash: self.backlash,
            virtual_teeth: None,
        }
    }

    /// The gear's spec from its normal `form` (a worm's and worm wheel's is axial and
    /// transverse already; a worm's teeth are its starts).
    fn spec(
        &self,
        form: ToothForm,
        helix: f64,
        herringbone: bool,
        phase: f64,
    ) -> Result<GearSpec, String> {
        let form = match self.gear_type {
            GearType::Worm => ToothForm {
                teeth: self.starts,
                ..form
            },
            GearType::WormWheel => form,
            _ => form.transverse(helix),
        };
        Ok(GearSpec {
            kind: self.kind()?,
            form,
            width: self.width,
            phase,
            helix,
            herringbone,
        })
    }

    /// The gear standing on its own: its spec in its own frame.
    pub(crate) fn placed(&self, frame: Plane) -> Result<PlacedGear, String> {
        let helix = match self.gear_type {
            GearType::Belt => return Err(NO_PULLEY.into()),
            GearType::Spur | GearType::Bevel | GearType::Pulley => 0.0,
            GearType::Worm | GearType::WormWheel => self.lead(self.module()?)?,
            _ => {
                if !self.helix.is_finite() || !(0.0..=45.0).contains(&self.helix) {
                    return Err("The helix angle must be between 0 and 45 degrees.".into());
                }
                let beta = self.helix.to_radians();
                if self.hand == Hand::Left { -beta } else { beta }
            }
        };
        let herringbone = self.gear_type == GearType::Herringbone;
        if herringbone && helix == 0.0 {
            return Err("A double helical gear needs a helix angle.".into());
        }
        let pressure_angle = self.pressure_angle.to_radians();
        let module = self.module()?;
        let form = self.normal_form(module, pressure_angle);
        Ok(PlacedGear {
            frame,
            spec: self.spec(form, helix, herringbone, self.phase.to_radians())?,
            module,
            pressure_angle,
            hole: self.hole(),
            chamfer: self.chamfer,
        })
    }

    /// The gear placed to mesh with `partner`.
    pub(crate) fn meshed(&self, partner: &PlacedGear, position: f64) -> Result<PlacedGear, String> {
        match (partner.spec.kind, self.gear_type) {
            (GearKind::Pulley(pulley), GearType::Belt) => {
                return self.on_pulley(partner, &pulley, position);
            }
            (GearKind::Belt(belt), GearType::Pulley) => return self.in_belt(partner, &belt),
            (_, GearType::Belt) => return Err("A belt goes on a belt pulley.".into()),
            (GearKind::Belt(_), _) => return Err("Only a belt pulley goes in a belt.".into()),
            (GearKind::Pulley(_), _) | (_, GearType::Pulley) => {
                return Err("A belt pulley does not mesh with gears.".into());
            }
            _ => {}
        }
        if let GearKind::Bevel { shaft_angle, .. } = partner.spec.kind {
            // A bevel pair is made together: this gear has the teeth its partner was made for,
            // and is made for the partner's teeth at the partner's shaft angle.
            let GearKind::Bevel {
                mate_teeth: teeth, ..
            } = partner.spec.kind
            else {
                unreachable!()
            };
            let own = GearShape {
                teeth,
                mate_teeth: partner.spec.form.teeth,
                shaft_angle: shaft_angle.to_degrees(),
                ..*self
            };
            if own.gear_type != GearType::Bevel {
                return Err("A bevel gear meshes only with another bevel gear.".into());
            }
            let form = own.normal_form(partner.module, partner.pressure_angle);
            let mut spec = own.spec(form, 0.0, false, 0.0)?;
            spec.kind = GearKind::Bevel {
                bore: own.bore,
                mate_teeth: partner.spec.form.teeth,
                shaft_angle,
            };
            let place = mesh::place_bevel(&partner.spec, &spec, position.to_radians())?;
            spec.phase = place.phase;
            let f = partner.frame;
            let normal = cross(f.x, f.y);
            let map = |v: [f64; 3]| f.x * v[0] + f.y * v[1] + normal * v[2];
            return Ok(PlacedGear {
                frame: Plane {
                    origin: f.origin + map(place.origin),
                    x: map(place.x),
                    y: map(place.y),
                },
                spec,
                module: partner.module,
                pressure_angle: partner.pressure_angle,
                hole: self.hole(),
                chamfer: self.chamfer,
            });
        }
        if self.is_worm()
            || matches!(
                partner.spec.kind,
                GearKind::Worm { .. } | GearKind::WormWheel { .. }
            )
        {
            return self.meshed_worm(partner, position);
        }
        let kind = self.kind()?;
        let external = matches!(kind, GearKind::Spur { .. });
        let herringbone = partner.spec.herringbone;
        if herringbone && !external {
            return Err("A double helical gear meshes only with another one.".into());
        }
        let helix = mesh::mate_helix(partner.spec.kind, kind, partner.spec.helix);
        let form = self.normal_form(partner.module, partner.pressure_angle);
        let mut spec = self.spec(form, helix, herringbone, 0.0)?;
        let at = match partner.spec.kind {
            GearKind::Rack { .. } => position,
            _ => position.to_radians(),
        };
        let place = mesh::place(&partner.spec, kind, &spec.form, at)?;
        spec.phase = place.phase;
        let f = partner.frame;
        let (s, c) = place.turn.sin_cos();
        Ok(PlacedGear {
            frame: Plane {
                origin: f.origin + f.x * place.center[0] + f.y * place.center[1],
                x: f.x * c + f.y * s,
                y: f.y * c - f.x * s,
            },
            spec,
            module: partner.module,
            pressure_angle: partner.pressure_angle,
            hole: self.hole(),
            chamfer: self.chamfer,
        })
    }
}

impl GearShape {
    /// A belt on its first pulley, in the middle of its toothed rim, with the second pulley
    /// `position` degrees around the first.
    fn on_pulley(
        &self,
        partner: &PlacedGear,
        pulley: &Pulley,
        position: f64,
    ) -> Result<PlacedGear, String> {
        let tooth = self.belt_tooth.ok_or("Choose the belt.")?;
        if (tooth.pitch - pulley.groove.pitch).abs() > 1e-9 {
            return Err("The belt and its pulley have different pitches.".into());
        }
        let rim = partner.spec.width;
        if pulley.flanges != FlangeEnds::None && self.width > rim + 1e-9 {
            return Err(format!(
                "The belt is wider than its pulley, {rim:.2} mm beside the flanges."
            ));
        }
        let belt = Belt {
            tooth,
            thickness: self.belt_thickness,
            swell: 0.0,
            pulleys: [partner.spec.form.teeth, self.mate_teeth],
            direction: position.to_radians(),
        };
        let kind = GearKind::Belt(belt.loosened(self.groove_play)?);
        let form = self.normal_form(partner.module, partner.pressure_angle);
        // A tooth stands in the groove after the pulley's tooth 0.
        let phase = partner.spec.phase + std::f64::consts::PI / f64::from(partner.spec.form.teeth);
        Ok(PlacedGear {
            frame: shifted(
                partner.frame,
                [
                    0.0,
                    0.0,
                    pulley.flange_widths().0 + (rim - self.width) / 2.0,
                ],
            ),
            spec: GearSpec {
                kind,
                form,
                width: self.width,
                phase,
                helix: 0.0,
                herringbone: false,
            },
            module: partner.module,
            pressure_angle: partner.pressure_angle,
            hole: self.hole(),
            chamfer: 0.0,
        })
    }

    /// The second pulley of a belt, its toothed rim in the middle of the belt: it has the teeth
    /// the belt was made for.
    fn in_belt(&self, partner: &PlacedGear, belt: &Belt) -> Result<PlacedGear, String> {
        let own = GearShape {
            teeth: belt.pulleys[1],
            ..*self
        };
        let GearKind::Pulley(pulley) = own.kind()? else {
            unreachable!("only a pulley goes in a belt")
        };
        if (belt.tooth.pitch - pulley.groove.pitch).abs() > 1e-9 {
            return Err("The belt and its pulley have different pitches.".into());
        }
        if pulley.flanges != FlangeEnds::None && partner.spec.width > self.width + 1e-9 {
            return Err(format!(
                "The pulley is narrower than its belt, {:.2} mm wide.",
                partner.spec.width
            ));
        }
        let (distance, groove) = belt.second(partner.spec.form.teeth, partner.spec.phase)?;
        let phase = groove - std::f64::consts::PI / f64::from(own.teeth);
        let mut placed = own.placed(shifted(
            partner.frame,
            [
                distance * belt.direction.cos(),
                distance * belt.direction.sin(),
                (partner.spec.width - self.width) / 2.0 - pulley.flange_widths().0,
            ],
        ))?;
        placed.spec.phase = phase;
        Ok(placed)
    }

    /// A worm placed on its wheel, or a worm wheel on its worm: it takes the partner's module,
    /// pressure angle, starts, worm diameter and hand.
    fn meshed_worm(&self, partner: &PlacedGear, position: f64) -> Result<PlacedGear, String> {
        let (starts, worm_diameter) = match (partner.spec.kind, self.gear_type) {
            (
                GearKind::WormWheel {
                    starts,
                    worm_diameter,
                    ..
                },
                GearType::Worm,
            ) => (starts, worm_diameter),
            (GearKind::Worm { diameter, .. }, GearType::WormWheel) => {
                (partner.spec.form.teeth, diameter)
            }
            (GearKind::Worm { .. }, _) => {
                return Err("A worm meshes only with a worm wheel.".into());
            }
            (GearKind::WormWheel { .. }, _) => {
                return Err("A worm wheel meshes only with a worm.".into());
            }
            _ => return Err("A worm and a worm wheel mesh only with each other.".into()),
        };
        let own = GearShape {
            starts,
            worm_diameter,
            hand: if partner.spec.helix < 0.0 {
                Hand::Left
            } else {
                Hand::Right
            },
            pressure_angle: partner.pressure_angle.to_degrees(),
            ..*self
        };
        let helix = own.lead(partner.module)?;
        let form = own.normal_form(partner.module, partner.pressure_angle);
        let mut spec = own.spec(form, helix, false, 0.0)?;
        let at = position.to_radians();
        let place = match self.gear_type {
            GearType::Worm => mesh::place_worm(&partner.spec, &spec, at)?,
            _ => mesh::place_wheel(&partner.spec, &spec, at)?,
        };
        spec.phase = place.phase;
        let f = partner.frame;
        let normal = cross(f.x, f.y);
        let map = |v: [f64; 3]| f.x * v[0] + f.y * v[1] + normal * v[2];
        Ok(PlacedGear {
            frame: Plane {
                origin: f.origin + map(place.origin),
                x: map(place.x),
                y: map(place.y),
            },
            spec,
            module: partner.module,
            pressure_angle: partner.pressure_angle,
            hole: self.hole(),
            chamfer: self.chamfer,
        })
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum GearType {
    Spur,
    Helical,
    Herringbone,
    Internal,
    Rack,
    Bevel,
    Worm,
    WormWheel,
    Pulley,
    Belt,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoilType {
    RevolutionPitch,
    RevolutionHeight,
    HeightPitch,
    Spiral,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoilSection {
    Circular,
    Square,
    TriangularExternal,
    TriangularInternal,
}

type PlacedBody = (Body, Vec<(String, Plane)>);

pub(crate) fn build(
    mut plane: Plane,
    point: Vec3,
    shape: PrimitiveShape,
) -> Result<PlacedBody, String> {
    let normal = cross(plane.x, plane.y);
    plane.origin = point;
    let zero = [0.0; 3];
    let caps = |height| {
        vec![
            ("start".into(), Plane::XY),
            (
                "end".into(),
                Plane {
                    origin: Vec3::Z * height,
                    ..Plane::XY
                },
            ),
        ]
    };
    let (body, faces) = match shape {
        PrimitiveShape::Box {
            length,
            width,
            height,
        } => {
            let half_length = length / 2.0;
            let half_width = width / 2.0;
            let mut faces = caps(height);
            for (label, origin, x, y) in [
                ("left", Vec3::X * -half_length, Vec3::Y, Vec3::Z),
                ("right", Vec3::X * half_length, Vec3::Y, Vec3::Z),
                ("front", Vec3::Y * -half_width, Vec3::X, Vec3::Z),
                ("back", Vec3::Y * half_width, Vec3::X, Vec3::Z),
            ] {
                faces.push((label.into(), Plane { origin, x, y }));
            }
            (
                make_box([-half_length, -half_width, 0.0], [length, width, height]),
                faces,
            )
        }
        PrimitiveShape::Cylinder { diameter, height } => {
            (make_cylinder(zero, diameter / 2.0, height), caps(height))
        }
        PrimitiveShape::Cone {
            diameter,
            top_diameter,
            height,
        } => {
            let make = if diameter == top_diameter {
                make_cylinder(zero, diameter / 2.0, height)
            } else {
                make_cone(zero, diameter / 2.0, top_diameter / 2.0, height)
            };
            (make, caps(height))
        }
        PrimitiveShape::Sphere { radius } => (make_sphere(zero, radius), vec![]),
        PrimitiveShape::Torus {
            major_radius,
            minor_radius,
        } => (make_torus(zero, major_radius, minor_radius), vec![]),
        PrimitiveShape::Coil {
            coil_type,
            diameter,
            revolutions,
            pitch,
            height,
            coil_angle,
            section_size,
            section,
            start_angle,
            clockwise,
            reverse_direction,
        } => {
            let (turns, pitch) = match coil_type {
                CoilType::RevolutionPitch | CoilType::Spiral => (revolutions, pitch),
                CoilType::RevolutionHeight => (revolutions, height / revolutions),
                CoilType::HeightPitch => (height / pitch, pitch),
            };
            let (body, faces) = coil(
                turns,
                pitch,
                diameter / 2.0,
                coil_angle,
                section_size,
                section,
                start_angle,
                clockwise,
                reverse_direction,
                matches!(coil_type, CoilType::Spiral),
            )?;
            (Ok(body), faces)
        }
        PrimitiveShape::Gear(shape) => {
            let spec = shape.placed(Plane::XY)?.spec;
            (
                Ok(gear::build_with(&spec, shape.hole(), shape.chamfer)?),
                caps(spec.length()),
            )
        }
    };
    let body = body.map_err(at("Create primitive"))?;
    let axes = [plane.x, plane.y, normal];
    if plane != Plane::XY {
        let [x, y, z] = axes.map(|axis| [axis.x, axis.y, axis.z, 0.0]);
        let o = plane.origin;
        body.transform(&[x, y, z, [o.x, o.y, o.z, 1.0]])
            .map_err(at("Place primitive"))?;
    }
    let vector = |v: Vec3| axes[0] * v.x + axes[1] * v.y + axes[2] * v.z;
    let faces = faces
        .into_iter()
        .map(|(name, frame)| {
            (
                name,
                Plane {
                    origin: plane.origin + vector(frame.origin),
                    x: vector(frame.x),
                    y: vector(frame.y),
                },
            )
        })
        .collect();
    Ok((body, faces))
}

/// `frame` moved `by` along its own axes.
fn shifted(frame: Plane, by: [f64; 3]) -> Plane {
    let normal = cross(frame.x, frame.y);
    Plane {
        origin: frame.origin + frame.x * by[0] + frame.y * by[1] + normal * by[2],
        ..frame
    }
}

/// A gear built in its frame.
pub(crate) fn build_gear(gear: &PlacedGear) -> Result<PlacedBody, String> {
    let body = gear::build_with(&gear.spec, gear.hole, gear.chamfer)?;
    let frame = gear.frame;
    let [x, y, z] = [frame.x, frame.y, cross(frame.x, frame.y)].map(|a| [a.x, a.y, a.z, 0.0]);
    let o = frame.origin;
    body.transform(&[x, y, z, [o.x, o.y, o.z, 1.0]])
        .map_err(at("Place gear"))?;
    let normal = cross(frame.x, frame.y);
    let faces = vec![
        ("start".into(), frame),
        (
            "end".into(),
            Plane {
                origin: o + normal * gear.spec.length(),
                ..frame
            },
        ),
    ];
    Ok((body, faces))
}

pub(crate) fn circle(radius: f64) -> Loop2 {
    Loop2 {
        segs: vec![Seg2::Arc {
            center: Vec2::new(0.0, 0.0),
            radius,
            start: 0.0,
            sweep: TAU,
        }],
    }
}

fn polygon(points: &[Vec2]) -> Loop2 {
    Loop2 {
        segs: points
            .iter()
            .zip(points.iter().cycle().skip(1))
            .map(|(&a, &b)| Seg2::Line { a, b })
            .collect(),
    }
}

fn coil_section(section: CoilSection, size: f64) -> Loop2 {
    let half = size / 2.0;
    match section {
        CoilSection::Circular => circle(half),
        CoilSection::Square => polygon(&[
            Vec2::new(-half, -half),
            Vec2::new(half, -half),
            Vec2::new(half, half),
            Vec2::new(-half, half),
        ]),
        CoilSection::TriangularExternal | CoilSection::TriangularInternal => {
            let tip = size / 3.0_f64.sqrt();
            let points = if matches!(section, CoilSection::TriangularExternal) {
                [
                    Vec2::new(tip, 0.0),
                    Vec2::new(-tip / 2.0, half),
                    Vec2::new(-tip / 2.0, -half),
                ]
            } else {
                [
                    Vec2::new(-tip, 0.0),
                    Vec2::new(tip / 2.0, -half),
                    Vec2::new(tip / 2.0, half),
                ]
            };
            polygon(&points)
        }
    }
}

const COIL_SWEEP_TOLERANCE: f64 = 1e-4;

#[allow(clippy::too_many_arguments)]
fn coil(
    turns: f64,
    pitch: f64,
    radius: f64,
    taper: f64,
    size: f64,
    section: CoilSection,
    start: f64,
    clockwise: bool,
    reverse: bool,
    spiral: bool,
) -> Result<PlacedBody, String> {
    if !turns.is_finite()
        || turns <= 0.0
        || !pitch.is_finite()
        || pitch <= 0.0
        || !radius.is_finite()
        || radius <= 0.0
        || !size.is_finite()
        || size <= 0.0
        || !start.is_finite()
    {
        return Err("Coil dimensions and revolutions must be positive and finite.".into());
    }
    if !spiral && !(taper.is_finite() && taper.abs() < 90.0) {
        return Err("The coil angle must be between -90 and 90 degrees.".into());
    }
    // How far the section moves off the axis in each turn.
    let widening = if spiral {
        0.0
    } else {
        pitch * taper.to_radians().tan()
    };
    let inner = match section {
        CoilSection::Circular | CoilSection::Square => size / 2.0,
        CoilSection::TriangularExternal => size / 12.0_f64.sqrt(),
        CoilSection::TriangularInternal => size / 3.0_f64.sqrt(),
    };
    if widening < 0.0 && radius + widening * turns <= inner {
        return Err("The coil reaches its axis: use a larger diameter or coil angle.".into());
    }
    let direction = if reverse { -1.0 } else { 1.0 };
    let winding = if clockwise { -1.0 } else { 1.0 };
    let start = start.rem_euclid(360.0).to_radians();
    let frame = |turn| {
        let angle: f64 = start + winding * TAU * turn;
        let radial = Vec3::new(angle.cos(), angle.sin(), 0.0);
        let origin = if spiral {
            let radial_turns = if reverse { turns - turn } else { turn };
            radial * (radius + pitch * radial_turns)
        } else {
            radial * (radius + widening * turn) + Vec3::Z * (direction * pitch * turn)
        };
        Plane {
            origin,
            x: radial,
            y: Vec3::Z,
        }
    };
    let first = frame(0.0);
    let curves = |size, plane: &Plane| {
        coil_section(section, size)
            .segs
            .iter()
            .map(|seg| Curve::from_seg2(seg, plane))
            .collect::<Option<Vec<_>>>()
            .ok_or("Invalid coil section.".to_string())
    };
    let closed_pitch = turns >= 1.0 && (pitch - size).abs() <= COIL_SWEEP_TOLERANCE;
    // Line contact between adjacent turns is not a manifold solid. Preserve pitch and keep
    // the section's shape, with a gap large enough for the approximated sweep surfaces.
    let clear_size = pitch.min(size) - (4.0 * COIL_SWEEP_TOLERANCE).min(size * 0.01);
    let skin = |size| {
        let count = (turns * 24.0).ceil().max(2.0) as usize;
        if count >= MAX_STATIONS {
            return Err("The coil has too many revolutions.".to_string());
        }
        let stations = (0..=count)
            .map(|i| {
                let f = frame(turns * (i as f64 / count as f64));
                Affine {
                    m: [f.x.into(), f.y.into(), cross(f.x, f.y).into()],
                    t: f.origin.into(),
                }
            })
            .collect::<Vec<_>>();
        sweep_stations(&curves(size, &Plane::XY)?, &stations, Ends::Capped)
            .map_err(at("Create coil"))
    };
    let body = if spiral {
        if radius <= size / 3.0_f64.sqrt() {
            return Err("The spiral section must stay clear of its axis.".into());
        }
        // The station sweep does not join flanks of touching square turns.
        let size = if closed_pitch && matches!(section, CoilSection::Circular | CoilSection::Square)
        {
            clear_size
        } else {
            size
        };
        skin(size)?
    } else if widening != 0.0 && turns >= 1.0 && size >= pitch + COIL_SWEEP_TOLERANCE {
        // The screw sweep takes no turns that share a height when they widen, though the angle
        // may hold them apart.
        let (gap, reach) = match section {
            CoilSection::Circular => (widening.hypot(pitch), size),
            CoilSection::Square => (widening.abs().max(pitch), size),
            CoilSection::TriangularExternal | CoilSection::TriangularInternal => {
                (widening.hypot(pitch), 2.0 * size / 3.0_f64.sqrt())
            }
        };
        if gap < reach * 1.01 {
            return Err(
                "The turns of the coil run into each other: use a larger pitch or a smaller section."
                    .into(),
            );
        }
        skin(size)?
    } else {
        let law = [(0.0, 0.0), (turns, widening * turns)];
        let sweep = |profile: &[Curve]| {
            screw_sweep(
                profile,
                [0.0; 3],
                [0.0, 0.0, winding],
                pitch * direction * winding,
                turns,
                (widening != 0.0).then_some(&law[..]),
                COIL_SWEEP_TOLERANCE,
            )
        };
        let touching = widening != 0.0 && closed_pitch;
        match sweep(&curves(if touching { clear_size } else { size }, &first)?) {
            Err(Error::Refused {
                reason: "neighbouring turns touch along a line without overlapping: the result would not be a solid",
                ..
            }) if closed_pitch => sweep(&curves(clear_size, &first)?),
            result => result,
        }
        .map_err(at("Create coil"))?
    };
    Ok((
        body,
        vec![("start".into(), first), ("end".into(), frame(turns))],
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::mesh_body;

    #[test]
    fn builds_and_meshes_all_primitive_shapes() {
        crate::model::enable_kernel_fixes();
        for (shape, expected_volume) in [
            (
                PrimitiveShape::Box {
                    length: 10.0,
                    width: 10.0,
                    height: 10.0,
                },
                1000.0,
            ),
            (
                PrimitiveShape::Cylinder {
                    diameter: 10.0,
                    height: 10.0,
                },
                250.0 * std::f64::consts::PI,
            ),
            (
                PrimitiveShape::Cone {
                    diameter: 10.0,
                    top_diameter: 0.0,
                    height: 10.0,
                },
                250.0 * std::f64::consts::PI / 3.0,
            ),
            (
                PrimitiveShape::Sphere { radius: 10.0 },
                4000.0 * std::f64::consts::PI / 3.0,
            ),
            (
                PrimitiveShape::Torus {
                    major_radius: 10.0,
                    minor_radius: 5.0,
                },
                125.0 * TAU * TAU,
            ),
        ] {
            let plane = Plane {
                origin: Vec3::new(0.0, 5.0, 0.0),
                x: Vec3::Z,
                y: Vec3::X,
            };
            let (body, _) = build(plane, Vec3::new(2.0, 9.0, 4.0), shape).unwrap();
            let volume = body.volume(1e-8).unwrap();
            assert!(
                (volume / expected_volume - 1.0).abs() < 1e-5,
                "volume = {volume}"
            );
            mesh_body(&body).unwrap();
        }
    }

    #[test]
    fn builds_coils_when_pitch_equals_section_size() {
        crate::model::enable_kernel_fixes();
        for (section, spiral) in [
            (CoilSection::Circular, false),
            (CoilSection::Square, false),
            (CoilSection::TriangularExternal, false),
            (CoilSection::TriangularInternal, false),
            (CoilSection::Circular, true),
            (CoilSection::Square, true),
        ] {
            let (body, faces) =
                coil(4.0, 3.0, 10.0, 0.0, 3.0, section, 0.0, false, false, spiral).unwrap();
            let end = faces[1].1.origin;
            if spiral {
                assert!((end.x - 22.0).abs() < 1e-9);
            } else {
                assert!((end.z - 12.0).abs() < 1e-9);
            }
            assert_eq!(body.solid_count().unwrap(), 1);
            mesh_body(&body).unwrap();
        }
    }

    #[test]
    fn builds_all_coil_sections_and_modes() {
        crate::model::enable_kernel_fixes();
        for (coil_type, section, clockwise, reverse_direction) in [
            (
                CoilType::RevolutionPitch,
                CoilSection::Circular,
                false,
                false,
            ),
            (CoilType::RevolutionHeight, CoilSection::Square, true, false),
            (
                CoilType::HeightPitch,
                CoilSection::TriangularExternal,
                false,
                true,
            ),
            (
                CoilType::Spiral,
                CoilSection::TriangularInternal,
                true,
                true,
            ),
        ] {
            let (body, _) = build(
                Plane::XY,
                Vec3::ZERO,
                PrimitiveShape::Coil {
                    coil_type,
                    diameter: 20.0,
                    revolutions: 4.0,
                    pitch: 6.0,
                    height: 24.0,
                    coil_angle: 0.0,
                    section_size: 3.0,
                    section,
                    start_angle: 25.0,
                    clockwise,
                    reverse_direction,
                },
            )
            .unwrap();
            mesh_body(&body).unwrap();
        }
    }

    #[test]
    fn coil_angle_widens_and_narrows_a_coil() {
        crate::model::enable_kernel_fixes();
        let area = std::f64::consts::PI * 2.25;
        for (angle, clockwise, reverse) in [
            (20.0, false, false),
            (-15.0, true, false),
            (30.0, false, true),
        ] {
            let (turns, pitch, radius) = (4.0, 6.0, 12.0);
            let (body, faces) = coil(
                turns,
                pitch,
                radius,
                angle,
                3.0,
                CoilSection::Circular,
                25.0,
                clockwise,
                reverse,
                false,
            )
            .unwrap();
            let end = faces[1].1.origin;
            let end_radius = radius + turns * pitch * f64::to_radians(angle).tan();
            assert!((end.x.hypot(end.y) - end_radius).abs() < 1e-9);
            assert!((end.z - if reverse { -24.0 } else { 24.0 }).abs() < 1e-9);
            // Each point of the section goes round the axis at its own radius, so the section's
            // area times the way round of its center is the volume.
            let volume = body.volume(1e-6).unwrap();
            let expected = area * TAU * turns * (radius + end_radius) / 2.0;
            assert!(
                (volume / expected - 1.0).abs() < 1e-3,
                "{angle}: {volume} for {expected}"
            );
            assert_eq!(body.solid_count().unwrap(), 1);
            mesh_body(&body).unwrap();
        }
    }

    #[test]
    fn coils_with_an_angle_build_when_turns_touch() {
        crate::model::enable_kernel_fixes();
        for section in [
            CoilSection::Circular,
            CoilSection::Square,
            CoilSection::TriangularExternal,
            CoilSection::TriangularInternal,
        ] {
            for angle in [0.5, -10.0] {
                let (body, _) = coil(
                    4.0, 3.0, 10.0, angle, 3.0, section, 0.0, false, false, false,
                )
                .unwrap();
                assert_eq!(body.solid_count().unwrap(), 1);
                mesh_body(&body).unwrap();
            }
        }
    }

    #[test]
    fn coil_angle_holds_apart_turns_that_share_a_height() {
        crate::model::enable_kernel_fixes();
        let flat = |section, angle| {
            coil(
                3.0, 2.0, 10.0, angle, 3.0, section, 0.0, false, false, false,
            )
        };
        let volume = |section, area: f64| {
            let (body, _) = flat(section, 70.0).unwrap();
            assert_eq!(body.solid_count().unwrap(), 1);
            mesh_body(&body).unwrap();
            let end_radius = 10.0 + 6.0 * 70.0_f64.to_radians().tan();
            let expected = area * TAU * 3.0 * (10.0 + end_radius) / 2.0;
            let volume = body.volume(1e-6).unwrap();
            assert!(
                (volume / expected - 1.0).abs() < 1e-3,
                "{volume} for {expected}"
            );
        };
        volume(CoilSection::Circular, std::f64::consts::PI * 2.25);
        volume(CoilSection::Square, 9.0);
        volume(CoilSection::TriangularExternal, 9.0 * 3.0_f64.sqrt() / 4.0);
        let error = flat(CoilSection::Circular, 20.0).err().unwrap();
        assert!(error.contains("run into each other"), "{error}");
    }

    #[test]
    fn refuses_coil_angles_that_reach_the_axis() {
        let error = |angle| {
            coil(
                4.0,
                6.0,
                10.0,
                angle,
                3.0,
                CoilSection::Circular,
                0.0,
                false,
                false,
                false,
            )
            .err()
            .unwrap()
        };
        assert!(error(-30.0).contains("reaches its axis"));
        assert!(error(90.0).contains("between -90 and 90"));
    }
}
