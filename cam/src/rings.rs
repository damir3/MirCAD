//! Clearing an area along its walls, from the inside out.

use crate::peel::Before;
use crate::region::{Loop, Region};
use crate::track::{Piece, Point2, Track, distance};

/// How the tool gets to where a ring starts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    /// There is material all around: down along a circle beside it or along the ring itself.
    Down,
    /// From above: it is clear there.
    Over,
    /// From where the last one ended, at the same depth.
    On,
}

#[derive(Debug)]
pub struct Ring {
    pub reach: Reach,
    /// From a place inside to the ring.
    pub link: Vec<Piece>,
    pub track: Track,
    /// It is the one along the wall.
    pub wall: bool,
}

struct Item {
    level: usize,
    track: Track,
    /// Those one step farther from the walls, and where this one is nearest to each.
    inner: Vec<(usize, Point2)>,
}

/// Rings from `off` the walls on, `step` from each other. With an earlier tool, only what it left.
pub fn rings(
    region: &Region,
    off: f64,
    step: f64,
    radius: f64,
    before: Option<&Before>,
) -> Vec<Ring> {
    let mut items: Vec<Item> = Vec::new();
    for level in 0.. {
        let loops = region.inset(off + step * level as f64);
        if loops.is_empty() {
            break;
        }
        for Loop { track, .. } in loops {
            let tracks = match before {
                Some(before) => left(&track, before, radius),
                None => vec![track],
            };
            items.extend(tracks.into_iter().map(|track| Item {
                level,
                track,
                inner: Vec::new(),
            }));
        }
    }
    for outer in 0..items.len() {
        let mut inner = Vec::new();
        for (index, item) in items.iter().enumerate() {
            if item.level == items[outer].level + 1
                && let Some(place) = beside(&item.track, &items[outer].track, step)
            {
                inner.push((index, place));
            }
        }
        items[outer].inner = inner;
    }
    order(region, off, items)
}

/// Where a track is a step away from the next one out: in the middle of its longest piece there.
fn beside(inner: &Track, outer: &Track, step: f64) -> Option<Point2> {
    inner
        .pieces()
        .flat_map(|(_, piece)| {
            [0.5, 0.02, 0.98].map(|t| (piece.at(t).0, piece.length() * (1.0 - (t - 0.5).abs())))
        })
        .filter(|(place, _)| outer.nearest(*place).1 <= step + 2e-3)
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(place, _)| place)
}

/// The parts of a ring on which the tool meets what an earlier one left. They start and end where it is clear.
fn left(track: &Track, before: &Before, radius: f64) -> Vec<Track> {
    let length = track.length();
    let count = (length / (radius * 0.05)).ceil().max(8.0) as usize;
    let needed: Vec<bool> = (0..count)
        .map(|index| before.meets(track.at(length * index as f64 / count as f64).0, radius))
        .collect();
    let Some(start) = (0..count).find(|&index| !needed[index]) else {
        return vec![track.clone()];
    };
    let mut result = Vec::new();
    let mut index = start;
    while index < start + count {
        if needed[index % count] {
            let from = index - 1;
            while needed[index % count] {
                index += 1;
            }
            let at = |index: usize| length * index as f64 / count as f64;
            result.extend(Track::new(track.between(at(from), at(index)), false));
        }
        index += 1;
    }
    result
}

/// One after the other, each only when all inside of it is done.
fn order(region: &Region, off: f64, items: Vec<Item>) -> Vec<Ring> {
    let mut result: Vec<Ring> = Vec::with_capacity(items.len());
    let mut done = vec![false; items.len()];
    let mut last: Option<(usize, Point2)> = None;
    let free = |from: Point2, to: Point2| {
        (0..=16).all(|index| {
            let t = f64::from(index) / 16.0;
            let place = [0, 1].map(|axis| from[axis] + (to[axis] - from[axis]) * t);
            region.clearance(place) >= off - 2e-3
        })
    };
    while let Some(next) = (0..items.len())
        .filter(|&index| !done[index] && items[index].inner.iter().all(|&(inner, _)| done[inner]))
        .min_by(|&a, &b| {
            // What goes on from the last one is first, then the nearest.
            let worth = |index: usize| {
                last.map_or((false, 0.0), |(ring, place)| {
                    let linked = items[index].inner.iter().any(|&(inner, _)| inner == ring);
                    (!linked, items[index].track.nearest(place).1)
                })
            };
            let (a_worth, b_worth) = (worth(a), worth(b));
            a_worth
                .0
                .cmp(&b_worth.0)
                .then(a_worth.1.total_cmp(&b_worth.1))
                .then(items[b].level.cmp(&items[a].level))
        })
    {
        done[next] = true;
        let item = &items[next];
        let (mut link, mut reach) = (Vec::new(), Reach::Down);
        let mut track = item.track.clone();
        if track.closed {
            let linked = last.and_then(|(ring, place)| {
                let &(_, beside) = item.inner.iter().find(|(inner, _)| *inner == ring)?;
                let own = &items[ring].track;
                let from = own.nearest(place).0;
                // From a corner it may be far: first along the last ring to where it is not.
                let near = item.track.nearest(place).1
                    <= own.nearest(beside).1
                        + distance(beside, item.track.at(item.track.nearest(beside).0).0)
                        + 2e-3;
                if near || !own.closed {
                    return near.then_some((Vec::new(), place));
                }
                let mut to = own.nearest(beside).0;
                if to < from {
                    to += own.length();
                }
                Some((own.between(from, to), beside))
            });
            let entry = match linked {
                Some((pieces, place)) => {
                    link = pieces;
                    reach = Reach::On;
                    Some(place)
                }
                None => item.inner.first().map(|&(_, place)| {
                    reach = Reach::Over;
                    place
                }),
            };
            let start = match entry {
                Some(place) => {
                    let (at, _) = track.nearest(place);
                    link.push(Piece::Line {
                        from: place,
                        to: track.at(at).0,
                    });
                    at
                }
                // In the middle of its longest piece, with room for a helix beside it.
                None => track
                    .pieces()
                    .map(|(from, piece)| (from + piece.length() / 2.0, piece.length()))
                    .max_by(|a, b| a.1.total_cmp(&b.1))
                    .map_or(0.0, |(at, _)| at),
            };
            track = track.started_at(start);
        } else {
            reach = Reach::Over;
            let start = track.at(0.0).0;
            if let Some((_, place)) = last
                && distance(place, start) < 8.0 * off
                && free(place, start)
            {
                reach = Reach::On;
                link.push(Piece::Line {
                    from: place,
                    to: start,
                });
            }
        }
        last = Some((next, track.at(track.length()).0));
        if track.closed {
            last = Some((next, track.at(0.0).0));
        }
        result.push(Ring {
            reach,
            link,
            track,
            wall: item.level == 0,
        });
    }
    result
}
