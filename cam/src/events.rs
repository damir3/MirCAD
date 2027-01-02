//! What goes wrong on the way of a toolpath.

use crate::compare::Part;
use crate::stock::{Cut, Stock, TOUCH, Watch, Worst, worse};
use crate::tool::Tool;
use crate::toolpath::Point;

/// Numbers per tool in the flat form that JavaScript sends.
pub const BODY_FIELDS: usize = 5;
/// Numbers per event in the flat form that JavaScript gets.
pub const EVENT_FIELDS: usize = 9;

/// Less than this, in mm³, is taken by rounding.
const CRUMB: f64 = 0.05;
/// How many events are told apart. What comes after joins the last of its kind.
const MAX_EVENTS: usize = 2000;

/// A tool above its cutting end. What is over the holder is taken to be as wide as it is.
#[derive(Clone, Copy, Debug)]
pub struct Body {
    /// How far up from the tip the flutes go, and where the holder starts.
    flutes: f64,
    stickout: f64,
    /// Only when they are wider than the tool.
    shank: Option<Tool>,
    holder: Option<Tool>,
    /// A drill or a tap: in a hole deeper than its flutes the chips have no way out.
    bores: bool,
}

impl Body {
    /// The height of the flutes, the diameter of the shank, the stickout, the diameter of the
    /// holder, and 1 for a tool that only goes down.
    pub fn read(tool: &Tool, fields: &[f64; BODY_FIELDS]) -> Result<Self, String> {
        let &[flutes, shank, stickout, holder, bores] = fields;
        if !(flutes > 0.0 && stickout >= flutes && stickout.is_finite()) {
            return Err("The flutes of a tool must be shorter than its stickout.".into());
        }
        let wider = |diameter: f64| {
            let round = Tool::flat(diameter)?;
            Ok::<_, String>(
                (round.radius() > tool.radius() + TOUCH)
                    .then(|| round.slimmer(TOUCH))
                    .flatten(),
            )
        };
        Ok(Self {
            flutes,
            stickout,
            shank: wider(shank)?,
            holder: wider(holder)?,
            bores: bores != 0.0,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A rapid move takes material: the amount is in mm³. All others are in mm.
    Rapid,
    Holder,
    Shank,
    Fixture,
    Gouge,
    /// The cut is deeper than the flutes are long.
    Flutes,
}

/// Something that goes wrong on a length of the toolpath, by places among its moves.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Event {
    pub kind: Kind,
    pub operation: u16,
    pub from: f64,
    pub to: f64,
    /// Where it is worst, and the place of that in the coordinates of the program.
    pub at: f64,
    pub place: Point,
    pub amount: f64,
}

impl Event {
    pub fn packed(&self) -> [f64; EVENT_FIELDS] {
        let [x, y, z] = self.place;
        [
            self.kind as u8 as f64,
            f64::from(self.operation),
            self.from,
            self.to,
            self.at,
            x,
            y,
            z,
            self.amount,
        ]
    }
}

/// What a toolpath is checked against.
#[derive(Default)]
pub struct Checks {
    /// One for each tool of the path, or none.
    pub bodies: Vec<Body>,
    pub part: Option<Part>,
    pub fixtures: Option<Stock>,
    pub events: Vec<Event>,
    /// How many moves have been checked.
    pub checked: usize,
}

/// What was found in a piece of a move, with each place on it from 0 to 1.
#[derive(Default)]
pub struct Found {
    volume: f64,
    bare_volume: f64,
    worst: [Option<Worst>; 6],
}

impl Checks {
    pub fn watch(&self, operation: u16) -> Watch<'_> {
        Watch {
            part: self.part.as_ref(),
            flutes: self
                .bodies
                .get(usize::from(operation))
                .map(|body| body.flutes),
        }
    }

    /// Look at a straight piece of a move, after its cut. `piece` is where on the move it is.
    /// Returns how many rays that took.
    pub fn look(
        &self,
        (tool, operation): (&Tool, u16),
        stock: &Stock,
        [from, to]: [Point; 2],
        piece: [f64; 2],
        cut: &Cut,
        found: &mut Found,
    ) -> usize {
        let mut looked = 0;
        let mut add = |kind: Kind, origin: Point, worst: Option<Worst>| {
            if let Some(worst) = worst {
                worse(
                    &mut found.worst[kind as usize],
                    Worst {
                        place: [0, 1, 2].map(|axis| worst.place[axis] + origin[axis]),
                        when: piece[0] + (piece[1] - piece[0]) * worst.when,
                        ..worst
                    },
                );
            }
        };
        let origin = stock.origin();
        found.volume += cut.volume;
        found.bare_volume += cut.bare_volume;
        add(Kind::Gouge, origin, cut.gouge);
        add(Kind::Flutes, origin, cut.bare);
        // A rapid move is as bad at its end as anywhere.
        add(
            Kind::Rapid,
            origin,
            (cut.volume > 0.0).then(|| Worst {
                amount: cut.volume,
                place: [0, 1, 2].map(|axis| to[axis] - origin[axis]),
                when: 1.0,
            }),
        );
        let up = |by: f64| [from, to].map(|[x, y, z]| [x, y, z + by]);
        let body = self.bodies.get(usize::from(operation));
        let parts = [
            (
                Kind::Shank,
                body.and_then(|body| body.shank),
                body.map(|body| body.flutes),
            ),
            (
                Kind::Holder,
                body.and_then(|body| body.holder),
                body.map(|body| body.stickout),
            ),
        ];
        for (kind, part, height) in parts {
            if let (Some(part), Some(height)) = (part, height) {
                let [from, to] = up(height);
                add(kind, origin, stock.meets(&part, from, to, &mut looked));
                if let Some(fixtures) = &self.fixtures {
                    let hit = fixtures.meets(&part, from, to, &mut looked);
                    add(Kind::Fixture, fixtures.origin(), hit);
                }
            }
        }
        if let (Some(fixtures), Some(tool)) = (&self.fixtures, tool.slimmer(TOUCH)) {
            let hit = fixtures.meets(&tool, from, to, &mut looked);
            add(Kind::Fixture, fixtures.origin(), hit);
        }
        if let Some(body) = body
            && body.bores
            && from[2] > to[2]
            && let Some(around) =
                Tool::flat(tool.radius() * 2.0 + 4.0 * stock.step[0].max(stock.step[1])).ok()
        {
            // The wall of the hole beside the tool, above its flutes.
            let [_, to] = up(body.flutes);
            add(
                Kind::Flutes,
                origin,
                stock.meets(&around, to, to, &mut looked),
            );
        }
        looked
    }

    /// Keep what was found in a move, or in a part of it between two places among the moves.
    pub fn keep(&mut self, operation: u16, rapid: bool, [from, to]: [f64; 2], found: &Found) {
        for kind in [
            Kind::Rapid,
            Kind::Holder,
            Kind::Shank,
            Kind::Fixture,
            Kind::Gouge,
            Kind::Flutes,
        ] {
            let Some(worst) = found.worst[kind as usize] else {
                continue;
            };
            let amount = match kind {
                Kind::Rapid if !rapid || found.volume < CRUMB => continue,
                Kind::Rapid => found.volume,
                Kind::Flutes
                    if !self.bodies[usize::from(operation)].bores && found.bare_volume < CRUMB =>
                {
                    continue;
                }
                _ => worst.amount,
            };
            let next = Event {
                kind,
                operation,
                from,
                to,
                at: from.floor() + worst.when,
                place: worst.place,
                amount,
            };
            let full = self.events.len() >= MAX_EVENTS;
            let last = self
                .events
                .iter_mut()
                .rev()
                .find(|event| event.kind == kind && event.operation == operation);
            match last {
                // It goes on from the move before.
                Some(last) if full || last.to >= from => {
                    last.to = last.to.max(to);
                    if kind == Kind::Rapid {
                        last.amount += amount;
                    } else if amount > last.amount {
                        (last.amount, last.at, last.place) = (amount, next.at, next.place);
                    }
                }
                _ => self.events.push(next),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Body, Kind};
    use crate::player::Simulation;
    use crate::solid::tests::{block, cylinder};
    use crate::stock::Stock;
    use crate::tool::Tool;
    use crate::toolpath::{Move, Point, Shape, Toolpath};

    /// A mill of 6 mm that cuts 12 mm high and stands out 20 mm, in a holder of 30 mm.
    const BODY: [f64; 5] = [12.0, 6.0, 20.0, 30.0, 0.0];

    struct Run {
        tool: Tool,
        body: [f64; 5],
        moves: Vec<Move>,
        part: Vec<[Point; 3]>,
        fixtures: Vec<[Point; 3]>,
    }

    /// A stock of 60 × 40 × 30 from zero down.
    fn run() -> Run {
        Run {
            tool: Tool::flat(6.0).unwrap(),
            body: BODY,
            moves: Vec::new(),
            part: Vec::new(),
            fixtures: Vec::new(),
        }
    }

    impl Run {
        fn go(mut self, feed: Option<f64>, places: &[Point]) -> Self {
            self.moves.extend(places.iter().map(|&to| Move {
                to,
                shape: Shape::Line,
                feed,
                operation: 0,
            }));
            self
        }

        fn cut(self, places: &[Point]) -> Self {
            self.go(Some(600.0), places)
        }

        fn rapid(self, places: &[Point]) -> Self {
            self.go(None, places)
        }

        fn play(&self) -> Simulation {
            let stock = Stock::block([0.0, 0.0, -30.0], [60.0, 40.0, 30.0], 0.25).unwrap();
            let path = Toolpath::new(vec![self.tool], self.moves.clone()).unwrap();
            let mut simulation = Simulation::new(stock, path);
            let bodies = vec![Body::read(&self.tool, &self.body).unwrap()];
            let part = (!self.part.is_empty()).then_some((&self.part[..], 0.1));
            simulation.check(bodies, part, &self.fixtures).unwrap();
            simulation.seek(f64::MAX, usize::MAX);
            simulation
        }

        /// The kind, the moves and the amount of each event.
        fn found(&self) -> Vec<(Kind, [f64; 2], f64)> {
            (self.play().events().iter())
                .map(|event| (event.kind, [event.from, event.to], event.amount))
                .collect()
        }

        fn one(&self) -> (Kind, [f64; 2], f64) {
            let found = self.found();
            assert_eq!(found.len(), 1, "{found:?}");
            found[0]
        }
    }

    fn assert_near(found: f64, expected: f64, within: f64) {
        assert!((found - expected).abs() <= within, "{found} for {expected}");
    }

    /// Slots in three passes, along the outline of a part and out again.
    fn sound() -> Run {
        let mut run = run().rapid(&[[7.0, 7.0, 10.0]]);
        for z in [-4.0, -8.0, -10.0] {
            run = run.cut(&[
                [7.0, 7.0, z],
                [7.0, 33.0, z],
                [53.0, 33.0, z],
                [53.0, 7.0, z],
                [7.0, 7.0, z],
            ]);
        }
        run = run.rapid(&[[7.0, 7.0, 10.0]]);
        run.part = block([10.0, 10.0, -30.0], [50.0, 30.0, 0.0]);
        run.fixtures = block([-20.0, 10.0, -30.0], [0.0, 30.0, 9.0]);
        run
    }

    #[test]
    fn a_sound_path_has_no_events() {
        assert_eq!(sound().found(), []);
    }

    #[test]
    fn rapid_moves_in_the_material_are_found() {
        let run = run()
            .rapid(&[[7.0, 7.0, 5.0]])
            .cut(&[[7.0, 7.0, -2.0]])
            .rapid(&[[27.0, 7.0, -2.0], [27.0, 7.0, 5.0], [7.0, 7.0, 5.0]]);
        let (kind, moves, amount) = run.one();
        assert_eq!((kind, moves), (Kind::Rapid, [2.0, 3.0]));
        assert_near(amount, 20.0 * 6.0 * 2.0, 3.0);
        // Coming down into the stock, where the path starts.
        assert_eq!(
            super::tests::run().rapid(&[[20.0, 20.0, -1.0]]).one().0,
            Kind::Rapid
        );
    }

    #[test]
    fn the_holder_is_found_where_the_tool_is_too_short() {
        let mut run = run().rapid(&[[10.0, 20.0, 5.0]]);
        run.body = [30.0, 6.0, 30.0, 30.0, 0.0];
        for step in 1..=5 {
            let z = f64::from(step) * -5.0;
            run = run.cut(&[[10.0, 20.0, z], [50.0, 20.0, z], [10.0, 20.0, z]]);
        }
        assert_eq!(run.found(), []);
        // The last pass, 25 mm deep, with 5 mm less.
        run.body[0] = 22.0;
        run.body[2] = 22.0;
        let found = run.found();
        let holder = found.iter().find(|event| event.0 == Kind::Holder).unwrap();
        assert_eq!(holder.1[1], 16.0);
        assert!(holder.1[0] >= 13.0);
        assert_near(holder.2, 3.0, 0.001);
        assert!(
            found.iter().all(|event| event.0 == Kind::Holder),
            "{found:?}"
        );
    }

    #[test]
    fn a_wide_shank_is_found() {
        let mut run = run().rapid(&[[10.0, 20.0, 5.0]]);
        run.body[1] = 10.0;
        for z in [-5.0, -10.0, -14.0] {
            run = run.cut(&[[10.0, 20.0, z], [50.0, 20.0, z]]);
        }
        let (kind, moves, amount) = run.one();
        assert_eq!((kind, moves), (Kind::Shank, [5.0, 7.0]));
        assert_near(amount, 2.0, 0.001);
    }

    #[test]
    fn a_cut_over_the_flutes_is_found() {
        // In one pass, 15 mm deep with flutes of 12.
        let run = run()
            .rapid(&[[-10.0, 20.0, 5.0], [-10.0, 20.0, -15.0]])
            .cut(&[[50.0, 20.0, -15.0]]);
        let (kind, moves, amount) = run.one();
        assert_eq!((kind, moves), (Kind::Flutes, [2.0, 3.0]));
        assert_near(amount, 3.0, 0.001);
        // Straight down, the material is cut by the end of the mill. A drill does not get its chips out.
        let mut run = self::run()
            .rapid(&[[20.0, 20.0, 5.0]])
            .cut(&[[20.0, 20.0, -15.0]])
            .rapid(&[[20.0, 20.0, 5.0]]);
        assert_eq!(run.found(), []);
        run.body[4] = 1.0;
        let (kind, _, amount) = run.one();
        assert_eq!(kind, Kind::Flutes);
        assert_near(amount, 3.0, 0.001);
    }

    #[test]
    fn clamps_are_found_by_every_part_of_the_tool() {
        let path = || {
            run()
                .rapid(&[[10.0, 20.0, 5.0]])
                .cut(&[[10.0, 20.0, -2.0], [50.0, 20.0, -2.0]])
        };
        for (low, high, hit) in [
            // In the way of the mill, beside it, and as high as the holder.
            ([40.0, 15.0, 0.0], [45.0, 25.0, 4.0], true),
            ([40.0, 23.0, 0.0], [45.0, 30.0, 17.0], false),
            ([40.0, 23.0, 0.0], [45.0, 30.0, 19.0], true),
            ([40.0, 35.5, 0.0], [45.0, 40.0, 60.0], false),
        ] {
            let mut run = path();
            run.fixtures = block(low, high);
            let found = run.found();
            assert_eq!(!found.is_empty(), hit, "{low:?}: {found:?}");
            assert!(found.iter().all(|event| event.0 == Kind::Fixture));
        }
    }

    #[test]
    fn a_gouge_is_found_with_its_depth() {
        // 0.5 mm too near to the part, along one of its sides and in the last pass alone.
        let mut run = sound();
        for step in &mut run.moves[11..=12] {
            step.to[0] = 7.5;
        }
        let (kind, moves, amount) = run.one();
        assert_eq!((kind, moves), (Kind::Gouge, [12.0, 13.0]));
        assert_near(amount, 0.5, 0.01);
        // Within the tolerance nothing is said.
        for step in &mut run.moves[11..=12] {
            step.to[0] = 7.08;
        }
        assert_eq!(run.found(), []);
        // Too deep into a floor.
        let mut run = self::run()
            .rapid(&[[7.0, 20.0, 5.0]])
            .cut(&[[7.0, 20.0, -3.0], [50.0, 20.0, -3.0]]);
        run.part = block([0.0, 0.0, -30.0], [60.0, 40.0, -2.6]);
        let (kind, _, amount) = run.one();
        assert_eq!(kind, Kind::Gouge);
        assert_near(amount, 0.4, 0.001);
    }

    /// The mesh of a round hole is a little inside of it, which is not a gouge.
    #[test]
    fn a_drill_makes_its_hole() {
        let mut run = run()
            .rapid(&[[20.0, 20.0, 5.0]])
            .cut(&[[20.0, 20.0, -30.0]])
            .rapid(&[[20.0, 20.0, 5.0]]);
        run.body = [40.0, 6.0, 50.0, 30.0, 1.0];
        run.part = block([0.0, 0.0, -30.0], [60.0, 40.0, 0.0]);
        run.part.extend(
            cylinder([20.0, 20.0], 3.0, -30.0, 0.0)
                .into_iter()
                .map(|[a, b, c]| [a, c, b]),
        );
        let simulation = run.play();
        assert_eq!(simulation.events(), []);
        let left = simulation.left().unwrap();
        assert!(left.area < 0.01 * left.whole, "{left:?}");
        // Too wide a drill takes of the wall.
        run.tool = Tool::flat(7.0).unwrap();
        assert_near(run.one().2, 0.5, 0.02);
    }

    /// Each move is checked once, however it is played.
    #[test]
    fn events_do_not_repeat() {
        let mut run = sound();
        for step in &mut run.moves[11..=12] {
            step.to[0] = 7.5;
        }
        let mut simulation = run.play();
        let events = simulation.events().to_vec();
        simulation.seek(3.0, usize::MAX);
        simulation.seek(12.5, usize::MAX);
        simulation.seek(f64::MAX, usize::MAX);
        assert_eq!(simulation.events(), events);
        let [event] = events[..] else { panic!() };
        assert!(event.at >= event.from && event.at <= event.to);
        assert_near(event.place[0], 10.5, 0.3);
    }

    #[test]
    fn refuses_broken_tools() {
        let tool = Tool::flat(6.0).unwrap();
        assert!(Body::read(&tool, &[20.0, 6.0, 12.0, 30.0, 0.0]).is_err());
        assert!(Body::read(&tool, &[12.0, 0.0, 20.0, 30.0, 0.0]).is_err());
    }
}
