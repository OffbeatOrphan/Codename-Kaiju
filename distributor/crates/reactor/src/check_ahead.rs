//! What is known of each piece of a playing film, and the check of the ones nobody has asked for yet. It tells
//! `/v1/notices` of a hole at its first missing piece, and of a big one when `big_hole_pieces` in a row are missing. The
//! film is never refused for it.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::sync::{Notify, mpsc};
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::state::AppState;
use crate::types::{Lane, LiveCopy, Notice, NoticeKind};

/// Checks under way at once.
pub const AT_ONCE: usize = 4;
/// Pieces this near after the one that plays are checked as [`Lane::ReadAhead`], the others as [`Lane::Background`].
pub const SOON: usize = 100;
/// A piece that got neither yes nor no is asked again after a wait that doubles from the first to the longest.
const FIRST_AGAIN: Duration = Duration::from_secs(1);
const LONGEST_AGAIN: Duration = Duration::from_secs(30);
/// The signs of `LiveCopy::buckets`, at most.
const BUCKETS: usize = 160;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Known {
    /// Not answered yet.
    Open,
    /// Silent, or neither yes nor no: passed over, and asked until it is one of them.
    Unsure,
    /// Checked ahead: there.
    There,
    Read,
    Missing,
}

/// The pieces of one film, in file order.
pub struct Pieces {
    /// Message-IDs. An empty one is a piece the NZB leaves out.
    ids: Vec<String>,
    marks: Mutex<Marks>,
    /// The player got its first bytes.
    started: Notify,
    /// Pieces that playing found missing, for [`run`].
    found: mpsc::UnboundedSender<usize>,
}

struct Marks {
    known: Vec<Known>,
    /// The piece read last.
    plays: Option<usize>,
    /// The furthest piece checked ahead.
    ahead: Option<usize>,
}

impl Pieces {
    /// `missing`: the pieces known to be missing before the film plays.
    #[must_use]
    pub fn new(
        ids: Vec<String>,
        missing: impl IntoIterator<Item = usize>,
    ) -> (Self, mpsc::UnboundedReceiver<usize>) {
        let mut known: Vec<_> = ids
            .iter()
            .map(|id| {
                if id.is_empty() {
                    Known::Missing
                } else {
                    Known::Open
                }
            })
            .collect();
        for i in missing {
            if let Some(piece) = known.get_mut(i) {
                *piece = Known::Missing;
            }
        }
        let (found, heard) = mpsc::unbounded_channel();
        let marks = Mutex::new(Marks {
            known,
            plays: None,
            ahead: None,
        });
        let pieces = Self {
            ids,
            marks,
            started: Notify::new(),
            found,
        };
        (pieces, heard)
    }

    fn marks(&self) -> MutexGuard<'_, Marks> {
        self.marks.lock().unwrap_or_else(PoisonError::into_inner)
    }

    #[must_use]
    pub fn known(&self, i: usize) -> Known {
        self.marks().known[i]
    }

    /// The player got bytes of piece `i`. `whole`: real ones, not filler.
    pub fn read(&self, i: usize, whole: bool) {
        let mut marks = self.marks();
        if marks.plays.replace(i).is_none() {
            self.started.notify_one();
        }
        if whole {
            marks.known[i] = Known::Read;
        }
    }

    /// Playing found piece `i` missing.
    pub fn hole(&self, i: usize) {
        self.marks().known[i] = Known::Missing;
        let _ = self.found.send(i); // nobody listens when check ahead is off
    }

    /// Takes the answer of a check, unless playing knew better meanwhile.
    fn checked(&self, i: usize, now: Known) {
        let mut marks = self.marks();
        if matches!(marks.known[i], Known::Open | Known::Unsure) {
            marks.known[i] = now;
            if now == Known::There {
                marks.ahead = marks.ahead.max(Some(i));
            }
        }
    }

    fn lane(&self, i: usize) -> Lane {
        let plays = self.marks().plays.unwrap_or(0);
        match i.checked_sub(plays) {
            Some(far) if far <= SOON => Lane::ReadAhead,
            _ => Lane::Background,
        }
    }

    /// The first missing piece of the run containing `i`, plus missing counts on its left and right sides
    /// (each capped at `big`). Only a piece that is there (`There`/`Read`) or not `looked` at yet ends a run.
    fn run_sides(&self, i: usize, looked: &[bool], big: usize) -> (usize, usize, usize) {
        let marks = self.marks();
        let (mut first, mut left, mut right) = (i, 0, 0);
        let on = |k: usize| looked[k] && !matches!(marks.known[k], Known::There | Known::Read);
        for k in (0..i).rev().take_while(|&k| on(k)) {
            if left >= big {
                break;
            }
            if marks.known[k] == Known::Missing {
                first = k;
                left += 1;
            }
        }
        for k in (i + 1..looked.len()).take_while(|&k| on(k)) {
            if right >= big {
                break;
            }
            if marks.known[k] == Known::Missing {
                right += 1;
            }
        }
        drop(marks);
        (first, left, right)
    }

    /// The first piece of the run that missing piece `i` is in, and the run's length, counted no further than one past
    /// `big`. Only a piece that is there ends a run, and one not `looked` at yet.
    #[cfg(test)]
    fn run_of(&self, i: usize, looked: &[bool], big: usize) -> (usize, usize) {
        let (first, left, right) = self.run_sides(i, looked, big);
        (first, (left + 1 + right).min(big + 1))
    }

    /// Writes what is known into the film's row of `/v1/live`.
    pub fn show(&self, row: &mut LiveCopy) {
        let marks = self.marks();
        let total = marks.known.len();
        let count = |what| marks.known.iter().filter(|&&k| k == what).count();
        (row.total, row.ahead, row.read, row.missing) = (
            total,
            count(Known::There),
            count(Known::Read),
            count(Known::Missing),
        );
        let signs = total.min(BUCKETS);
        let sign_of = |i: Option<usize>| i.map_or(0, |i| i * signs / total);
        (row.play_bucket, row.ahead_bucket) = (sign_of(marks.plays), sign_of(marks.ahead));
        row.buckets = (0..signs)
            .map(|b| {
                // The pieces i with i * signs / total == b.
                let part =
                    &marks.known[(b * total).div_ceil(signs)..((b + 1) * total).div_ceil(signs)];
                let count = |what| part.iter().filter(|&&k| k == what).count();
                let read = count(Known::Read);
                if count(Known::Missing) > 0 {
                    '4'
                } else if read * 2 >= part.len() || (read > 0 && b < row.play_bucket) {
                    '3'
                } else if count(Known::There) * 2 >= part.len() {
                    '2'
                } else {
                    '0'
                }
            })
            .collect();
        drop(marks);
    }
}

/// What [`run`] still has to do.
struct Check {
    /// The pieces looked at: answered, or passed over as unsure.
    looked: Vec<bool>,
    /// Pieces that were already part of/bridging a missing run (`Unsure` or `Missing`) when previously looked at.
    bridged: Vec<bool>,
    /// The missing ones already in `gone`.
    counted: Vec<bool>,
    gone: usize,
    big: usize,
}

impl Check {
    fn look(&mut self, app: &AppState, file_id: &str, pieces: &Pieces, i: usize) {
        self.looked[i] = true;
        let now = pieces.known(i);
        if now != Known::Missing {
            // Once it is there, it parts its two sides again.
            self.bridged[i] = now == Known::Unsure;
            return;
        }
        if std::mem::replace(&mut self.counted[i], true) {
            return;
        }
        self.gone += 1;
        let was_bridging = std::mem::replace(&mut self.bridged[i], true);
        let (first, left, right) = pieces.run_sides(i, &self.looked, self.big);
        let run = left + 1 + right;
        let prev = if was_bridging {
            left + right
        } else {
            left.max(right)
        };
        let crossed_big = prev < self.big && run >= self.big;
        for (kind, emit) in [
            (NoticeKind::Hole, run == 1),
            (NoticeKind::BigHole, crossed_big),
        ] {
            if emit {
                app.notices.send(Notice {
                    kind,
                    copy: file_id.to_owned(),
                    missing: self.gone,
                    at: first,
                    of: self.looked.len(),
                });
            }
        }
    }
}

/// Asks for every piece nobody asked for yet, from the one that plays to the end and then from the start, until every
/// one is there or missing; then it listens for the holes that playing finds. It ends when it is dropped.
pub async fn run(
    app: &AppState,
    file_id: &str,
    pieces: &Pieces,
    mut found: mpsc::UnboundedReceiver<usize>,
) {
    let config = app.config();
    let count = pieces.ids.len();
    if !config.settings.check_ahead || count == 0 {
        return;
    }
    let late = Duration::from_secs_f64(config.settings.retry_late_sec);
    // Only now is it known where the film plays, and the first bytes had the connections for themselves.
    pieces.started.notified().await;
    let start = pieces.marks().plays.unwrap_or(0);
    let nth = |n: usize| (start + n) % count;
    let mut check = Check {
        looked: vec![false; count],
        bridged: vec![false; count],
        counted: vec![false; count],
        gone: 0,
        big: config.settings.big_hole_pieces,
    };
    // Counted along `nth`: the pieces asked or passed over, and those looked at.
    let (mut next, mut looked) = (0, 0);
    let mut due = VecDeque::new();
    let mut tries = HashMap::<usize, u32>::new();
    let mut asked_at = HashMap::<usize, Instant>::new();
    let mut asks = JoinSet::new();
    let mut waits = JoinSet::new();
    loop {
        while asks.len() < AT_ONCE {
            let i = if let Some(again) = due.pop_front() {
                again
            } else if next < count {
                next += 1;
                nth(next - 1)
            } else {
                break;
            };
            if !matches!(pieces.known(i), Known::Open | Known::Unsure) {
                continue;
            }
            asked_at.entry(i).or_insert_with(Instant::now);
            let (app, id, lane) = (app.clone(), pieces.ids[i].clone(), pieces.lane(i));
            asks.spawn(async move { (i, app.usenet.stat(lane, &id).await) });
        }
        while looked < next && pieces.known(nth(looked)) != Known::Open {
            check.look(app, file_id, pieces, nth(looked));
            looked += 1;
        }
        // The first piece not looked at holds back the notices of the others this long, no longer.
        let held = (looked < next)
            .then(|| asked_at.get(&nth(looked)))
            .flatten()
            .map(|&at| at + late);
        tokio::select! {
            Some(Ok((i, answer))) = asks.join_next() => {
                match answer {
                    Ok(()) => pieces.checked(i, Known::There),
                    Err(infinidysk_nntp::Error::NotFound) => pieces.checked(i, Known::Missing),
                    Err(_) => {
                        pieces.checked(i, Known::Unsure);
                        let tried = tries.entry(i).or_default();
                        let wait = (FIRST_AGAIN * (1 << *tried)).min(LONGEST_AGAIN);
                        *tried = (*tried + 1).min(5);
                        waits.spawn(async move {
                            tokio::time::sleep(wait).await;
                            i
                        });
                    }
                }
                if check.looked[i] {
                    check.look(app, file_id, pieces, i);
                }
            }
            Some(Ok(i)) = waits.join_next() => due.push_back(i),
            Some(i) = found.recv() => if check.looked[i] {
                check.look(app, file_id, pieces, i);
            },
            () = tokio::time::sleep_until(held.unwrap_or_else(Instant::now)), if held.is_some() => {
                pieces.checked(nth(looked), Known::Unsure);
            }
            else => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pieces(known: &str) -> Pieces {
        let ids = (0..known.len()).map(|i| format!("{i}@x")).collect();
        let (pieces, _) = Pieces::new(ids, []);
        for (i, c) in known.chars().enumerate() {
            match c {
                '4' => pieces.hole(i),
                '3' => pieces.marks().known[i] = Known::Read,
                '2' => pieces.checked(i, Known::There),
                'u' => pieces.checked(i, Known::Unsure),
                _ => {}
            }
        }
        pieces
    }

    #[test]
    fn a_run_is_counted_to_one_past_a_big_hole_and_over_unsure_pieces() {
        let all = |n| vec![true; n];
        for (known, i, want) in [
            ("24442", 2, (1, 3)),
            ("4", 0, (0, 1)),
            ("4444", 3, (0, 4)),
            ("44444", 0, (0, 5)),
            ("444444", 0, (0, 6)),
            ("4444444", 0, (0, 6)),
            ("4u4u4", 4, (0, 3)),
            ("43424", 2, (2, 1)),
        ] {
            assert_eq!(
                pieces(known).run_of(i, &all(known.len()), 5),
                want,
                "{known}"
            );
        }
        let one_unseen = [true, false, true];
        assert_eq!(pieces("444").run_of(2, &one_unseen, 5), (2, 1));
    }

    #[test]
    fn the_near_pieces_go_before_the_far_ones() {
        let p = pieces(&"0".repeat(500));
        assert_eq!(p.lane(0), Lane::ReadAhead);
        p.read(200, true);
        for (i, lane) in [
            (0, Lane::Background),
            (199, Lane::Background),
            (200, Lane::ReadAhead),
            (200 + SOON - 1, Lane::ReadAhead),
            (200 + SOON, Lane::ReadAhead),
            (200 + SOON + 1, Lane::Background),
        ] {
            assert_eq!(p.lane(i), lane, "{i}");
        }
    }

    #[test]
    fn what_playing_found_stands_over_a_check() {
        let p = pieces("34");
        p.checked(0, Known::Missing);
        p.checked(1, Known::There);
        assert_eq!((p.known(0), p.known(1)), (Known::Read, Known::Missing));
        p.read(1, false);
        assert_eq!(p.known(1), Known::Missing);
        p.read(1, true);
        assert_eq!(p.known(1), Known::Read, "it was repaired or came back");
    }

    #[test]
    fn a_row_has_a_sign_for_each_part_at_every_length() {
        for (total, signs) in [
            (0, 0),
            (1, 1),
            (BUCKETS - 1, BUCKETS - 1),
            (BUCKETS, BUCKETS),
            (BUCKETS + 1, BUCKETS),
            (50_000, BUCKETS),
        ] {
            let p = pieces(&"2".repeat(total));
            let mut row = LiveCopy::default();
            p.show(&mut row);
            assert_eq!(row.buckets, "2".repeat(signs), "{total}");
            assert_eq!((row.total, row.ahead), (total, total));
            assert_eq!(row.ahead_bucket, signs.saturating_sub(1), "{total}");
        }
    }

    #[test]
    fn a_row_says_what_is_read_checked_and_missing() {
        let p = pieces("332204");
        p.read(1, true);
        let mut row = LiveCopy::default();
        p.show(&mut row);
        assert_eq!(row.buckets, "332204");
        assert_eq!((row.read, row.ahead, row.missing), (2, 2, 1));
        assert_eq!((row.play_bucket, row.ahead_bucket), (1, 3));
    }

    #[test]
    fn a_piece_the_nzb_leaves_out_is_missing_from_the_start() {
        let (p, _) = Pieces::new(vec!["a@x".into(), String::new(), "c@x".into()], [2, 9]);
        let known: Vec<_> = (0..3).map(|i| p.known(i)).collect();
        assert_eq!(known, [Known::Open, Known::Missing, Known::Missing]);
    }
}
