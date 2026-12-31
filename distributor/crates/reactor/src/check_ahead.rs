//! What is known of each piece of a film, and the check of the ones nobody has asked for yet: of a playing film, and
//! before a press of the copy that would play (`checks.rs` says who wants it and how fast it may go). It tells
//! `/v1/notices` of a hole at its first missing piece, and of a big one when `big_hole_pieces` in a row are missing. The
//! film is never refused for it.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use infinidysk_nntp::Error;
use tokio::sync::Notify;
use tokio::task::JoinSet;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::checks::Checked;
use crate::prepare;
use crate::state::AppState;
use crate::types::{Lane, LiveCopy, Notice, NoticeKind};

/// Checks under way at once, once a viewer watches.
pub const AT_ONCE: usize = 4;
/// Pieces this near after the one that plays are checked as [`Lane::ReadAhead`], the others as [`Lane::Background`].
pub const SOON: usize = 100;
/// A piece that got neither yes nor no is asked again after a wait that doubles from the first to the longest.
const FIRST_AGAIN: Duration = Duration::from_secs(1);
const LONGEST_AGAIN: Duration = Duration::from_secs(30);
/// How often it looks whether the first bytes of another copy came, for which it waits.
const LOOK_AGAIN: Duration = Duration::from_millis(50);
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
    /// Another piece plays, playing found a hole, or [`run`] may ask in another way.
    changed: Notify,
}

struct Marks {
    known: Vec<Known>,
    /// The piece read last.
    plays: Option<usize>,
    /// The furthest piece checked ahead.
    ahead: Option<usize>,
    /// Pieces that playing found missing, for [`run`].
    holes: Vec<usize>,
    /// Where the asking begins, and how often that changed.
    from: (usize, u64),
    /// The missing pieces known at the viewer's press.
    at_press: Option<usize>,
    /// A viewer waits for the first bytes.
    waited_for: bool,
}

/// What is known of a copy, for its line in the log.
pub struct Said {
    pub missing: Vec<usize>,
    /// How many of them were known at the press. None: nobody pressed.
    pub at_press: Option<usize>,
    /// The pieces without a sure answer.
    pub left: usize,
}

fn is_open(known: Known) -> bool {
    matches!(known, Known::Open | Known::Unsure)
}

impl Marks {
    fn missing(&self) -> impl Iterator<Item = usize> {
        let all = self.known.iter().enumerate();
        all.filter(|&(_, &k)| k == Known::Missing).map(|(i, _)| i)
    }
}

impl Pieces {
    /// `missing`: the pieces known to be missing before the film plays.
    #[must_use]
    pub fn new(ids: Vec<String>, missing: impl IntoIterator<Item = usize>) -> Self {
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
        Self {
            ids,
            marks: Mutex::new(Marks {
                known,
                plays: None,
                ahead: None,
                holes: Vec::new(),
                from: (0, 0),
                at_press: None,
                waited_for: false,
            }),
            changed: Notify::new(),
        }
    }

    /// What is worth keeping once nobody has the copy open: what is there, and what is missing.
    pub(crate) fn to_keep(&self) -> Vec<Known> {
        let mut known = self.marks().known.clone();
        for piece in &mut known {
            *piece = match piece {
                Known::Read | Known::There => Known::There,
                Known::Open | Known::Unsure => Known::Open,
                Known::Missing => Known::Missing,
            };
        }
        known
    }

    /// Takes over what [`Self::to_keep`] gave.
    pub(crate) fn recall(&self, kept: &[Known]) {
        for (i, &known) in kept.iter().enumerate() {
            if known != Known::Open {
                self.checked(i, known);
            }
        }
    }

    pub(crate) fn found(&self) -> Said {
        let marks = self.marks();
        Said {
            missing: marks.missing().collect(),
            at_press: marks.at_press,
            left: marks.known.iter().filter(|&&k| is_open(k)).count(),
        }
    }

    /// A viewer wants the film. The first time, the asking begins anew at the piece that plays, once its bytes came.
    /// [`run`] lets go of what it asked. Whether it was the first time.
    pub(crate) fn press(&self) -> bool {
        let mut marks = self.marks();
        let first = marks.at_press.is_none();
        if first {
            marks.at_press = Some(marks.missing().count());
            marks.waited_for = true;
            drop(marks);
            self.wake();
        }
        first
    }

    pub(crate) fn is_pressed(&self) -> bool {
        self.marks().at_press.is_some()
    }

    pub(crate) fn is_waited_for(&self) -> bool {
        self.marks().waited_for
    }

    /// The film is over: what comes next is before a press again.
    pub(crate) fn forget_press(&self) {
        let mut marks = self.marks();
        (marks.at_press, marks.waited_for) = (None, false);
    }

    /// No viewer waits for the first bytes any more.
    pub(crate) fn nobody_waits(&self) {
        self.marks().waited_for = false;
        self.wake();
    }

    /// Whether [`run`] may ask at all: never while a viewer waits for the first bytes, which have the connections for
    /// themselves. `at_once`: and before anything plays too.
    pub(crate) fn may_ask(&self, at_once: bool) -> bool {
        let marks = self.marks();
        !marks.waited_for && (at_once || marks.plays.is_some())
    }

    /// [`run`] looks again at how it may ask.
    pub(crate) fn wake(&self) {
        self.changed.notify_one();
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
        let before = marks.plays.replace(i);
        if whole {
            marks.known[i] = Known::Read;
        }
        if std::mem::take(&mut marks.waited_for) || before.is_none() {
            marks.from = (i, marks.from.1 + 1);
        }
        drop(marks);
        if before != Some(i) {
            self.wake();
        }
    }

    /// Playing found piece `i` missing.
    pub fn hole(&self, i: usize) {
        let mut marks = self.marks();
        if std::mem::replace(&mut marks.known[i], Known::Missing) != Known::Missing {
            marks.holes.push(i);
            drop(marks);
            self.wake();
        }
    }

    /// Takes the answer of a check, unless playing knew better meanwhile.
    pub(crate) fn checked(&self, i: usize, now: Known) {
        let mut marks = self.marks();
        if is_open(marks.known[i]) {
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
    /// How often each piece without a sure answer was asked for.
    tries: HashMap<usize, u32>,
}

impl Check {
    fn new(count: usize, big: usize) -> Self {
        Self {
            looked: vec![false; count],
            bridged: vec![false; count],
            counted: vec![false; count],
            gone: 0,
            big,
            tries: HashMap::new(),
        }
    }

    /// Takes the answer for piece `i`. When it was neither yes nor no: how long to wait before it is asked again.
    fn take(
        &mut self,
        app: &AppState,
        copy: &Checked,
        i: usize,
        answer: &Result<(), Error>,
    ) -> Option<Duration> {
        let (now, again) = match answer {
            Ok(()) => (Known::There, None),
            Err(Error::NotFound) => (Known::Missing, None),
            Err(_) => {
                let tried = self.tries.entry(i).or_default();
                let wait = (FIRST_AGAIN * (1 << *tried)).min(LONGEST_AGAIN);
                *tried = (*tried + 1).min(5);
                (Known::Unsure, Some(wait))
            }
        };
        copy.pieces.checked(i, now);
        if self.looked[i] {
            self.look(app, &copy.id, &copy.pieces, i);
        }
        again
    }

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
/// one is there or missing; then it listens for the holes that playing finds. While a Prepare is under way it asks
/// nothing that would stand in the background line. Stopped or turned off, it waits a moment for the answers under way.
pub async fn run(app: &AppState, copy: &Arc<Checked>, stop: &CancellationToken) {
    let (file_id, pieces) = (&copy.id, &copy.pieces);
    let count = pieces.ids.len();
    while count == 0 || !app.config().settings.check_ahead {
        tokio::select! {
            () = stop.cancelled() => return,
            () = pieces.changed.notified() => {}
        }
    }
    let config = app.config();
    let late = Duration::from_secs_f64(config.settings.retry_late_sec);
    let mut preparing = app.prepares.under_way();
    let mut check = Check::new(count, config.settings.big_hole_pieces);
    // Where the asking begins; it begins anew when a viewer's film starts elsewhere.
    let mut from = pieces.marks().from;
    let nth = |from: (usize, u64), n: usize| (from.0 + n) % count;
    // Counted along `nth`: the pieces asked or passed over, and those looked at.
    let (mut next, mut looked) = (0, 0);
    let mut due = VecDeque::new();
    let mut asked_at = HashMap::<usize, Instant>::new();
    // The questions under way, and their pieces.
    let (mut asks, mut asking) = (JoinSet::new(), HashSet::new());
    let mut waits = JoinSet::new();
    let mut under_way = app.checks.under_way();
    let mut presses = app.checks.presses();
    let mut seen = *presses.borrow();
    // When it first asked, whether it ever asked more at once than beside a viewer, and whether every piece is known.
    let (mut began, mut opened_more, mut done) = (None, false, false);
    loop {
        if !app.config().settings.check_ahead {
            break; // It was turned off.
        }
        let now = *presses.borrow_and_update();
        let pressed = std::mem::replace(&mut seen, now) != now;
        if (pressed || pieces.is_waited_for()) && asks.len() > AT_ONCE {
            // A press, of this copy or another. A connection sends what stands in its line only after an answer, so the viewer would wait for two
            // trips to the provider. What is let go of is not sent any more, and only the sent ones are waited for. They
            // are all asked again.
            asks.abort_all();
            while asks.join_next().await.is_some() {}
            for i in asking.drain() {
                asked_at.remove(&i);
            }
            (next, looked) = (0, 0);
            tokio::select! {
                () = stop.cancelled() => break,
                () = app.checks.enough_free(app, late) => {}
            }
        }
        let now = pieces.marks().from;
        if now != from {
            (from, next, looked) = (now, 0, 0);
        }
        let pace = app.checks.pace(app, copy);
        if pace.at_once > 0 {
            began.get_or_insert_with(Instant::now);
        }
        let lane = |i| {
            if pace.behind {
                Lane::Background
            } else {
                pieces.lane(i)
            }
        };
        let paused = *preparing.borrow_and_update();
        let waits_for_prepare = |i| paused && lane(i) == Lane::Background;
        due.retain(|&i| is_open(pieces.known(i)));
        // One asked for before is under way still, or waits for its next turn.
        let is_new =
            |i, asked_at: &HashMap<_, _>| is_open(pieces.known(i)) && !asked_at.contains_key(&i);
        while asks.len() < pace.at_once {
            // Passed by first: a piece the film has just played lies behind the viewer, where a question would wait for a
            // Prepare, and the ones that play next must not wait with it.
            while next < count && !is_new(nth(from, next), &asked_at) {
                next += 1;
            }
            let again = due.iter().position(|&i| !waits_for_prepare(i));
            let i = if let Some(again) = again.and_then(|at| due.remove(at)) {
                again
            } else if next < count && !waits_for_prepare(nth(from, next)) {
                next += 1;
                nth(from, next - 1)
            } else {
                break;
            };
            asked_at.entry(i).or_insert_with(Instant::now);
            asking.insert(i);
            let (app, id, lane) = (app.clone(), pieces.ids[i].clone(), lane(i));
            asks.spawn(async move { (i, app.usenet.film_stat(lane, &id).await) });
        }
        under_way.set(asks.len());
        opened_more |= asks.len() > AT_ONCE;
        while looked < next && pieces.known(nth(from, looked)) != Known::Open {
            check.look(app, file_id, pieces, nth(from, looked));
            looked += 1;
        }
        if !done && looked == count && asks.is_empty() && pieces.found().left == 0 {
            done = true;
            finish(app, copy, "done", began, opened_more);
        }
        // The first piece not looked at holds back the notices of the others this long, no longer. With many under way
        // most are late only because they stand in line, and pieces passed over could join holes far apart into one.
        let held = (looked < next && asks.len() <= AT_ONCE)
            .then(|| asked_at.get(&nth(from, looked)))
            .flatten()
            .map(|&at| at + late);
        tokio::select! {
            () = stop.cancelled() => break,
            Some(Ok((i, answer))) = asks.join_next() => {
                asking.remove(&i);
                if let Some(wait) = check.take(app, copy, i, &answer) {
                    waits.spawn(async move {
                        tokio::time::sleep(wait).await;
                        i
                    });
                }
            }
            Some(Ok(i)) = waits.join_next() => due.push_back(i),
            () = pieces.changed.notified() => {
                let holes = std::mem::take(&mut pieces.marks().holes);
                for i in holes {
                    if check.looked[i] {
                        check.look(app, file_id, pieces, i);
                    }
                }
            }
            Ok(()) = preparing.changed() => {}
            Ok(()) = presses.changed() => {}
            () = tokio::time::sleep(LOOK_AGAIN), if pace.held => {}
            () = tokio::time::sleep_until(held.unwrap_or_else(Instant::now)), if held.is_some() => {
                pieces.checked(nth(from, looked), Known::Unsure);
            }
        }
    }
    let wait = tokio::time::sleep(late);
    tokio::pin!(wait);
    while !asks.is_empty() {
        tokio::select! {
            Some(Ok((i, answer))) = asks.join_next() => {
                check.take(app, copy, i, &answer);
                under_way.set(asks.len());
            }
            () = &mut wait => break,
            () = app.stop.cancelled() => break,
        }
    }
    if !done && began.is_some() && !app.stop.is_cancelled() {
        // Nothing holds back a notice any more.
        for i in 0..count {
            if !check.looked[i] && pieces.known(i) != Known::Open {
                check.look(app, file_id, pieces, i);
            }
        }
        finish(app, copy, "stopped", began, opened_more);
    }
}

/// The check asks no more: its line in the log, and the connections that only it needed.
fn finish(
    app: &AppState,
    copy: &Arc<Checked>,
    ended: &str,
    began: Option<Instant>,
    opened_more: bool,
) {
    let took = began.map_or(Duration::ZERO, |began| began.elapsed());
    app.checks.finished(copy, ended, took);
    if opened_more {
        prepare::give_back(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pieces(known: &str) -> Pieces {
        let ids = (0..known.len()).map(|i| format!("{i}@x")).collect();
        let pieces = Pieces::new(ids, []);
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
        let p = Pieces::new(vec!["a@x".into(), String::new(), "c@x".into()], [2, 9]);
        let known: Vec<_> = (0..3).map(|i| p.known(i)).collect();
        assert_eq!(known, [Known::Open, Known::Missing, Known::Missing]);
    }
}
