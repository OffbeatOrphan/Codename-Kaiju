//! The gate: how many pieces are found before a film is let out.

use std::collections::HashSet;
use std::convert::Infallible;
use std::ops::Range;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use axum::http::StatusCode;
use futures_util::stream::FuturesUnordered;
use futures_util::{FutureExt, StreamExt};
use infinidysk_nntp::{Demand, Error};
use tokio::sync::watch;
use tokio::time::Instant;

use crate::types::{ApiError, Config, Lane};
use crate::usenet::Usenet;
use crate::who_waits::WhoWaits;

/// Fewer than this are never asked at once, however small the plan.
const LEAST_AT_ONCE: usize = 4;

/// Only a 430 of every provider condemns a Source. All else says nothing about it.
pub fn refusal(error: &Error) -> ApiError {
    if matches!(error, Error::NotFound) {
        return ApiError::bad_source(
            StatusCode::UNPROCESSABLE_ENTITY,
            "missing_articles",
            "an article of it is on no provider",
        );
    }
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "provider_unavailable",
        "no provider gave an answer that can be used",
    )
}

fn on_all_connections(config: &Config, each: usize) -> usize {
    let connections: usize = config.providers.iter().map(|p| p.connections).sum();
    (connections * each).max(LEAST_AT_ONCE)
}

/// The most downloads one job may have under way.
pub fn at_once(config: &Config) -> usize {
    on_all_connections(config, config.settings.piece_inflight)
}

/// The most existence questions all gates together may have under way.
fn questions_at_once(config: &Config) -> usize {
    on_all_connections(config, config.settings.stat_inflight)
}

/// The first pieces of a post that are all asked for.
const OPENING: usize = 100;

/// `count` of the items, spread evenly; all when there are no more than that.
fn evenly(items: &[usize], count: usize) -> Vec<usize> {
    let (n, count) = (items.len(), count.min(items.len()));
    (0..count)
        .map(|i| items[(2 * i + 1) * n / (2 * count)])
        .collect()
}

/// A count that waiters can watch for changes without missing a wakeup.
struct ReadingCount(watch::Sender<usize>);

impl Default for ReadingCount {
    fn default() -> Self {
        Self(watch::Sender::new(0))
    }
}

impl ReadingCount {
    fn load(&self) -> usize {
        *self.0.borrow()
    }

    fn inc(&self) {
        self.0.send_modify(|n| *n += 1);
    }

    fn dec(&self) {
        self.0.send_modify(|n| *n -= 1);
    }

    fn subscribe(&self) -> watch::Receiver<usize> {
        self.0.subscribe()
    }
}

/// The gates under way: together they ask no more than the connections carry.
#[derive(Default)]
pub struct Running {
    all: AtomicUsize,
    /// Those a viewer waits for: they share with each other only.
    waited_for: AtomicUsize,
    /// Prepares currently downloading archive headers or the video's start.
    reading_all: AtomicUsize,
    /// Those among them a viewer waits for: a background Head start never throttles a pressed gate, and yields its own
    /// gate questions while a pressed archive is reading so background requests do not steal the download headroom.
    reading_blocking: ReadingCount,
}

/// The same items in an order that reaches everywhere from the start: every 2nd comes before those between, every 4th
/// before those, and so on.
fn scattered(items: &[usize]) -> impl Iterator<Item = usize> {
    let mut order: Vec<usize> = (0..items.len()).collect();
    order.sort_unstable_by_key(|i| i.reverse_bits());
    order.into_iter().map(|i| items[i])
}

/// The places of the pieces to ask for, `threshold` for each episode and none twice, in the order of asking: the opening,
/// the very end, one of every part, and the rest spread evenly. `parts`: where each file of the video lies among the
/// pieces, one after the other.
pub fn aim(parts: &[Range<usize>], threshold: usize, episodes: usize) -> Vec<usize> {
    let pieces = parts.last().map_or(0, |last| last.end);
    let count = threshold.saturating_mul(episodes).min(pieces);
    if count == 0 {
        return Vec::new();
    }
    let end = pieces - 1;
    // The end is the last part's piece, the opening that of the parts it reaches. A part's first piece holds its header.
    let starts: Vec<usize> = parts
        .iter()
        .filter(|part| !part.is_empty() && part.end <= end)
        .map(|part| part.start)
        .collect();
    let beyond = |opening: usize| &starts[starts.partition_point(|start| *start < opening)..];
    // A piece of every part comes before a full opening. With more parts than pieces some are left out anyway.
    let opening = if starts.len() < count {
        let fits = |opening: &usize| {
            opening + beyond(*opening).len() + usize::from(*opening <= end) <= count
        };
        (0..=OPENING.min(pieces)).rev().find(fits).unwrap_or(0)
    } else {
        OPENING.min(count - 1)
    };
    let mut aimed: Vec<usize> = (0..opening).collect();
    if opening <= end {
        aimed.push(end);
    }
    aimed.extend(scattered(&evenly(beyond(opening), count - aimed.len())));

    let mut chosen = vec![false; pieces];
    for at in &aimed {
        chosen[*at] = true;
    }
    // Where an episode begins is not known: each has an equal stretch of the post, and the same share of the pieces.
    let episodes = episodes.min(pieces);
    let share = |of: usize, episode: usize| of * episode / episodes;
    let mut rest = Vec::new();
    for episode in 0..episodes {
        let stretch = share(pieces, episode)..share(pieces, episode + 1);
        let its = share(count, episode + 1) - share(count, episode);
        let free: Vec<usize> = stretch.clone().filter(|at| !chosen[*at]).collect();
        let had = stretch.len() - free.len();
        rest.extend(evenly(&free, its.saturating_sub(had)));
    }
    // Less is left when a stretch has more parts than its share.
    let rest = evenly(&rest, count - aimed.len());
    aimed.extend(scattered(&rest));
    aimed
}

pub struct Gate<'a> {
    pub usenet: &'a Usenet,
    pub running: &'a Running,
    pub config: &'a Config,
    pub who: &'a WhoWaits,
    /// Whether something goes before work nobody waits for: a Prepare a viewer waits for, or a film that plays.
    pub goes_before: &'a (dyn Fn() -> bool + Send + Sync),
    /// The pieces that are there: neither the gate nor a later check asks for them again.
    pub there: Mutex<HashSet<String>>,
    pub here: Here,
}

/// What one gate has under way.
#[derive(Default)]
pub struct Here(watch::Sender<State>);

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum ReadState {
    #[default]
    Idle,
    /// Downloading archive headers or start in the background (`reading_all` only).
    Background,
    /// Downloading while a viewer waits (`reading_all` and `reading_blocking`).
    Blocking,
}

#[derive(Clone, Copy, Default)]
struct State {
    /// It is counted among the gates a viewer waits for.
    waited_for: bool,
    /// Whether this Prepare's archive/start downloads are active, and which counters hold them.
    reading: ReadState,
    /// The questions without an answer.
    asked: usize,
    /// The time for the gate is up.
    late: bool,
}

/// Keeps a reading count on [`Running`] while a Prepare downloads archive headers or the video's start, so gates leave
/// room for a download on every connection until those reads finish.
pub struct Reading<'a> {
    gate: &'a Gate<'a>,
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        let running = self.gate.running;
        self.gate.here.0.send_modify(|here| {
            let was = std::mem::take(&mut here.reading);
            if was != ReadState::Idle {
                running.reading_all.fetch_sub(1, Relaxed);
            }
            if was == ReadState::Blocking {
                running.reading_blocking.dec();
            }
        });
    }
}

/// One run of questions: counts the gate among all that are under way while it lives.
struct Run<'a> {
    gate: &'a Gate<'a>,
    asked: usize,
}

impl<'a> Run<'a> {
    fn new(gate: &'a Gate<'a>) -> Self {
        gate.running.all.fetch_add(1, Relaxed);
        let run = Self { gate, asked: 0 };
        run.room(); // the others make room from now on
        run
    }

    /// The most questions the gate may have under way: an equal share of what the connections carry, leaving one download
    /// slot open per connection while a Prepare downloads archive headers or the video's start.
    fn room(&self) -> usize {
        let Gate { running, here, .. } = self.gate;
        if self.gate.who.lane() == Lane::Background && running.reading_blocking.load() > 0 {
            return 0;
        }
        let (sharing, reading) = if self.gate.who.lane() == Lane::Blocking {
            here.0.send_if_modified(|here| {
                let first = !std::mem::replace(&mut here.waited_for, true);
                if first {
                    running.waited_for.fetch_add(1, Relaxed);
                    if here.reading == ReadState::Background {
                        here.reading = ReadState::Blocking;
                        running.reading_blocking.inc();
                    }
                }
                first
            });
            (&running.waited_for, running.reading_blocking.load() > 0)
        } else {
            (&running.all, running.reading_all.load(Relaxed) > 0)
        };
        let mut cap = questions_at_once(self.gate.config);
        let downloads = self.gate.config.settings.piece_inflight;
        if reading && downloads > 1 {
            cap = cap * (downloads - 1) / downloads;
        }
        (cap / sharing.load(Relaxed).max(1)).max(1)
    }

    /// Whether it may ask one more. Looked at for each question: gates that begin together would else ask for more than
    /// their share.
    fn may_ask(&self) -> bool {
        self.asked < self.room()
    }

    fn asks(&mut self) {
        self.asked += 1;
        self.gate.here.0.send_modify(|here| here.asked += 1);
    }

    fn answered(&mut self) {
        self.asked -= 1;
        self.gate.here.0.send_modify(|here| here.asked -= 1);
    }

    /// The time is up.
    fn is_late(&self) -> bool {
        self.gate.here.0.borrow().late
    }
}

impl Drop for Run<'_> {
    fn drop(&mut self) {
        let running = self.gate.running;
        self.gate.here.0.send_modify(|here| {
            here.asked -= self.asked;
            running.all.fetch_sub(1, Relaxed);
            if std::mem::take(&mut here.waited_for) {
                running.waited_for.fetch_sub(1, Relaxed);
            }
        });
    }
}

impl Gate<'_> {
    /// Marks this Prepare's archive/start downloads as active until the returned guard drops.
    pub fn reading(&self) -> Reading<'_> {
        let blocking = self.who.lane() == Lane::Blocking;
        self.here.0.send_modify(|here| {
            self.running.reading_all.fetch_add(1, Relaxed);
            if blocking || here.waited_for {
                here.reading = ReadState::Blocking;
                self.running.reading_blocking.inc();
            } else {
                here.reading = ReadState::Background;
            }
        });
        Reading { gate: self }
    }

    /// Promotes an active background archive read on this Gate to blocking so other Head starts pause immediately on a
    /// press, even after all questions of this Gate have been sent or answered.
    fn promote_reading(&self) {
        self.here.0.send_if_modified(|here| {
            let promoted = here.reading == ReadState::Background;
            if promoted {
                here.reading = ReadState::Blocking;
                self.running.reading_blocking.inc();
            }
            promoted
        });
    }

    /// Asks for one piece: while this Prepare's archive/start downloads are active, a pressed gate's question enters the
    /// stream read-ahead lane behind downloads, and promotes to blocking in place as soon as those downloads finish so
    /// playing films never starve a second viewer's gate. Once no archive downloads are active, questions take the direct
    /// blocking path with no extra coordination overhead.
    async fn stat_one(&self, id: &str, sent: &Demand) -> Result<(), Error> {
        if self.here.0.borrow().reading == ReadState::Idle {
            return self.usenet.prepare_stat(self.who, id, sent, false).await;
        }
        let mut hears = self.here.0.subscribe();
        let reading =
            |h: &mut watch::Receiver<State>| h.borrow_and_update().reading != ReadState::Idle;
        let mut blocker = (!reading(&mut hears)).then(|| sent.block());
        let asked = self.usenet.prepare_stat(self.who, id, sent, true);
        tokio::pin!(asked);
        loop {
            tokio::select! {
                biased;
                said = &mut asked => return said,
                Ok(()) = hears.changed(), if blocker.is_none() => {
                    if !reading(&mut hears) {
                        blocker = Some(sent.block());
                    }
                }
            }
        }
    }

    /// Asked again on another connection when the answer is late, counted from when it was sent: a request nobody waits for
    /// may stand in line long before that. The first yes or 430 wins.
    async fn ask(&self, id: &str) -> Result<(), Error> {
        let sent = Demand::read_ahead();
        let first = self.stat_one(id, &sent);
        if self.who.lane() == Lane::ReadAhead {
            return first.await;
        }
        tokio::pin!(first);
        let late = async {
            sent.wait_connected().await;
            tokio::time::sleep(Duration::from_secs_f64(self.config.settings.retry_late_sec)).await;
        };
        tokio::select! {
            biased;
            said = &mut first => return said,
            () = late => {}
        }
        let sent_again = Demand::read_ahead();
        let again = self.stat_one(id, &sent_again);
        tokio::pin!(again);
        let sure = |said: &Result<(), Error>| matches!(said, Ok(()) | Err(Error::NotFound));
        tokio::select! {
            said = &mut first => if sure(&said) { said } else { again.await },
            said = &mut again => if sure(&said) { said } else { first.await },
        }
    }

    /// Comes when the pieces should all have been found. A viewer waits `slow_copy_sec`, for a copy under way counted from
    /// the press. Work nobody waits for has as long, but its clock stands still while something goes before it.
    async fn time_is_up(&self) {
        /// How often it is looked at whether something goes before it.
        const LOOK: Duration = Duration::from_millis(50);
        let began = Instant::now();
        let time = Duration::from_secs_f64(self.config.settings.slow_copy_sec);
        let unwaited = async {
            if self.who.lane() == Lane::ReadAhead {
                return std::future::pending().await;
            }
            let mut left = time;
            while !left.is_zero() {
                let since = Instant::now();
                let stood = (self.goes_before)();
                tokio::time::sleep(left.min(LOOK)).await;
                if !stood && !(self.goes_before)() {
                    left = left.saturating_sub(since.elapsed());
                }
            }
        };
        let since = tokio::select! {
            biased;
            since = self.who.raised() => {
                self.promote_reading();
                since
            }
            () = unwaited => return,
        };
        tokio::time::sleep_until(since.max(began) + time).await;
    }

    /// Does `work`, in which the pieces are asked for: all of them have one time, [`Self::time_is_up`].
    pub async fn in_its_time<T>(
        &self,
        work: impl Future<Output = Result<T, ApiError>>,
    ) -> Result<T, ApiError> {
        let clock = async {
            self.time_is_up().await;
            self.here.0.send_modify(|here| here.late = true);
            std::future::pending::<Infallible>().await
        };
        tokio::select! {
            biased;
            done = work => done,
            never = clock => match never {},
        }
    }

    /// Asks for `gate_threshold` of the pieces for each episode the post holds, all in one run: no answer is waited for
    /// before the next piece is asked for. Which ones, and in what order: [`aim`]. `parts` says where each file of the
    /// video lies among the pieces. `found` hears of each piece with the count so far. A copy whose pieces are not all
    /// found within `slow_copy_sec` is given up ([`Self::in_its_time`]).
    pub async fn check(
        &self,
        pieces: &[&str],
        parts: &[Range<usize>],
        episodes: usize,
        found: impl FnMut(usize),
    ) -> Result<(), ApiError> {
        let aimed = aim(parts, self.config.settings.gate_threshold, episodes);
        let ids: Vec<&str> = aimed.into_iter().map(|at| pieces[at]).collect();
        self.ask_each(&ids, found).await
    }

    /// `found` counts those too that are known to be there already.
    async fn ask_each(&self, ids: &[&str], mut found: impl FnMut(usize)) -> Result<(), ApiError> {
        let all = ids.len();
        let there = || self.there.lock().unwrap_or_else(PoisonError::into_inner);
        let ids: Vec<&str> = {
            let there = there();
            (ids.iter().copied())
                .filter(|id| !there.contains(*id))
                .collect()
        };
        let mut yes = all - ids.len();
        if yes > 0 {
            found(yes);
        }
        let mut run = Run::new(self);
        let mut next = ids.into_iter();
        let mut asked = FuturesUnordered::new();
        let mut hears = self.here.0.subscribe();
        let mut blocking_reads = self.running.reading_blocking.subscribe();
        let mut waited_for = self.who.lane() == Lane::Blocking;
        loop {
            hears.mark_unchanged();
            blocking_reads.mark_unchanged();
            if run.is_late() {
                return Err(ApiError::new(
                    StatusCode::GATEWAY_TIMEOUT,
                    "slow",
                    "its pieces were not found in time",
                ));
            }
            while next.len() > 0 && run.may_ask() {
                let Some(id) = next.next() else { break };
                run.asks();
                asked.push(self.ask(id).map(move |said| (id, said)));
            }
            if asked.is_empty() && next.len() == 0 {
                return Ok(());
            }
            let (id, said) = tokio::select! {
                biased;
                Some(said) = asked.next() => said,
                // A press: it may ask for more at once, and any active archive read becomes blocking.
                _ = self.who.raised(), if !waited_for => {
                    waited_for = true;
                    run.room();
                    continue;
                }
                // A pressed archive finished reading headers: a paused background gate may resume.
                Ok(()) = blocking_reads.changed(), if !waited_for => continue,
                // The time is up, or archive header reads finished.
                Ok(()) = hears.changed() => continue,
            };
            run.answered();
            let Err(mut why) = said else {
                there().insert(id.to_owned());
                yes += 1;
                found(yes);
                continue;
            };
            // A 430 that came in the same instant says more than a fault.
            while let Some(Some((_, other))) = asked.next().now_or_never() {
                if let Err(e @ Error::NotFound) = other {
                    why = e;
                }
            }
            return Err(refusal(&why));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use super::*;
    use crate::repair_hook::NoopRepair;
    use crate::usenet::provider;
    use crate::who_waits::Pressed;

    const PLAN: usize = 4;
    /// 10 questions on each connection.
    const SHARE: usize = PLAN * 10;

    /// A provider with every answer 50 ms late, and what a gate needs to ask it.
    struct World {
        usenet: Usenet,
        running: Running,
        config: Config,
        seen: Arc<provider::Seen>,
    }

    impl World {
        fn new(slow_copy_sec: f64) -> Self {
            Self::with_connections(PLAN, slow_copy_sec)
        }

        fn with_connections(connections: usize, slow_copy_sec: f64) -> Self {
            let late = Duration::from_millis(50);
            let rules = provider::Rules {
                late,
                ..provider::Rules::default()
            };
            let provider = provider::start(rules);
            let config = serde_json::from_value(json!({
                "providers": [{"id": "one", "host": "127.0.0.1", "port": provider.port, "tls": false, "username": "u",
                               "password": rules.password, "connections": connections}],
                "settings": {"slow_copy_sec": slow_copy_sec, "retry_late_sec": 10.0},
            }));
            let config = config.expect("a config");
            let usenet = Usenet::new(Arc::new(NoopRepair));
            crate::config::connect(&usenet, &config).expect("its provider");
            Self {
                usenet,
                running: Running::default(),
                config,
                seen: provider.seen,
            }
        }

        fn gate<'a>(&'a self, who: &'a WhoWaits) -> Gate<'a> {
            Gate {
                usenet: &self.usenet,
                running: &self.running,
                config: &self.config,
                who,
                goes_before: &|| false,
                there: Mutex::default(),
                here: Here::default(),
            }
        }
    }

    fn ids(name: &str, count: usize) -> Vec<String> {
        (0..count).map(|i| format!("slow-{name}{i}@x")).collect()
    }

    fn who(lane: Lane) -> WhoWaits {
        WhoWaits::new(lane, Instant::now(), &Pressed::default())
    }

    #[tokio::test]
    async fn a_gate_leaves_room_for_a_download_while_the_start_is_read() {
        let world = World::new(10.0);
        let who = who(Lane::Blocking);
        let gate = world.gate(&who);
        let pieces = ids("read", 240);
        let pieces: Vec<&str> = pieces.iter().map(String::as_str).collect();
        let whole = 0..pieces.len();
        let parts = std::slice::from_ref(&whole);
        let cap_while_reading = SHARE * 3 / 4;
        let seen_during = AtomicUsize::new(0);
        let seen_after = AtomicUsize::new(0);
        let reading_done = std::sync::atomic::AtomicBool::new(false);

        let guard = gate.reading();
        let drop_midway = async {
            tokio::time::sleep(Duration::from_millis(120)).await;
            drop(guard);
            reading_done.store(true, Relaxed);
        };
        let looking = async {
            loop {
                tokio::time::sleep(Duration::from_millis(5)).await;
                let asked = gate.here.0.borrow().asked;
                if reading_done.load(Relaxed) {
                    seen_after.fetch_max(asked, Relaxed);
                } else {
                    seen_during.fetch_max(asked, Relaxed);
                }
            }
        };
        let checking = async {
            tokio::select! {
                said = gate.check(&pieces, parts, 1, |_| {}) => said,
                () = looking => unreachable!("it goes on"),
            }
        };
        let (said, ()) = tokio::join!(checking, drop_midway);
        said.expect("all are there");
        assert_eq!(seen_during.load(Relaxed), cap_while_reading);
        assert_eq!(seen_after.load(Relaxed), SHARE);
        assert_eq!(world.running.reading_all.load(Relaxed), 0);
        assert_eq!(world.running.reading_blocking.load(), 0);
    }

    #[tokio::test]
    async fn a_head_starts_read_does_not_slow_a_pressed_gate() {
        let world = World::new(10.0);
        let bg_who = who(Lane::Background);
        let bg_gate = world.gate(&bg_who);
        let bg_reading = bg_gate.reading();

        let pressed_who = who(Lane::Blocking);
        let pressed_gate = world.gate(&pressed_who);
        let pieces = ids("plain", 160);
        let pieces: Vec<&str> = pieces.iter().map(String::as_str).collect();
        let whole = 0..pieces.len();
        let parts = std::slice::from_ref(&whole);
        let most = AtomicUsize::new(0);
        let looking = async {
            loop {
                tokio::time::sleep(Duration::from_millis(5)).await;
                most.fetch_max(pressed_gate.here.0.borrow().asked, Relaxed);
            }
        };
        let said = tokio::select! {
            said = pressed_gate.check(&pieces, parts, 1, |_| {}) => said,
            () = looking => unreachable!("it goes on"),
        };
        said.expect("all are there");
        assert_eq!(most.load(Relaxed), SHARE);

        // Raising the background read promotes it into reading_blocking, and dropping clears both counters.
        bg_who.raise();
        let first = 0..1;
        let _ = bg_gate
            .check(&pieces[..1], std::slice::from_ref(&first), 1, |_| {})
            .await;
        assert_eq!(world.running.reading_blocking.load(), 1);
        drop(bg_reading);
        assert_eq!(world.running.reading_all.load(Relaxed), 0);
        assert_eq!(world.running.reading_blocking.load(), 0);
    }

    #[tokio::test]
    async fn a_background_gate_pauses_while_a_pressed_archive_reads_and_resumes_after() {
        let world = World::new(10.0);
        let pressed_who = who(Lane::Blocking);
        let pressed_gate = world.gate(&pressed_who);
        let guard = pressed_gate.reading();

        let bg_who = who(Lane::Background);
        let bg_gate = world.gate(&bg_who);
        let pieces = ids("bg", 80);
        let pieces: Vec<&str> = pieces.iter().map(String::as_str).collect();
        let whole = 0..pieces.len();
        let parts = std::slice::from_ref(&whole);

        let release = async {
            tokio::time::sleep(Duration::from_millis(120)).await;
            assert_eq!(bg_gate.here.0.borrow().asked, 0);
            assert_eq!(world.seen.asked.lock().expect("asked").len(), 0);
            drop(guard);
        };
        let (said, ()) = tokio::join!(bg_gate.check(&pieces, parts, 1, |_| {}), release);
        said.expect("resumes and finishes");
        assert_eq!(world.seen.asked.lock().expect("asked").len(), 80);
        assert_eq!(world.running.reading_blocking.load(), 0);
    }

    #[tokio::test]
    async fn raising_a_head_start_mid_archive_read_pauses_other_background_gates() {
        let world = World::new(10.0);
        let first_who = who(Lane::Background);
        let first_gate = world.gate(&first_who);
        let first_pieces = ids("first", 10);
        let first_pieces: Vec<&str> = first_pieces.iter().map(String::as_str).collect();
        let first_range = 0..first_pieces.len();

        let other_who = who(Lane::Background);
        let other_gate = world.gate(&other_who);
        let other_pieces = ids("other", 160);
        let other_pieces: Vec<&str> = other_pieces.iter().map(String::as_str).collect();
        let other_range = 0..other_pieces.len();

        let done_reading = tokio::sync::Notify::new();
        let first_work = first_gate.in_its_time(async {
            let _guard = first_gate.reading();
            // Finish this Gate's check completely while `_guard` is still held, then wait to be released.
            first_gate
                .check(&first_pieces, std::slice::from_ref(&first_range), 1, |_| {})
                .await?;
            done_reading.notified().await;
            Ok(())
        });

        let steer = async {
            // Wait until the first Gate has finished its 10 questions and the other background Gate is actively asking.
            while other_gate.here.0.borrow().asked == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
            assert_eq!(world.running.reading_blocking.load(), 0);

            // Press the first copy AFTER its Gate has finished: its active archive read promotes immediately.
            first_who.raise();
            tokio::time::timeout(Duration::from_secs(2), async {
                while world.running.reading_blocking.load() != 1
                    || other_gate.here.0.borrow().asked != 0
                {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("raised archive read promotes and other background gate drains to 0");
            let paused_at = world.seen.asked.lock().expect("asked").len();
            assert!(
                paused_at < 10 + 160,
                "other background gate must pause mid-run ({paused_at})"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert_eq!(
                other_gate.here.0.borrow().asked,
                0,
                "other background gate stays paused while raised archive reads"
            );
            assert_eq!(
                world.seen.asked.lock().expect("asked").len(),
                paused_at,
                "no new background questions sent while raised archive reads"
            );

            done_reading.notify_one();
        };

        let (first_said, other_said, ()) = tokio::join!(
            first_work,
            other_gate.check(&other_pieces, std::slice::from_ref(&other_range), 1, |_| {}),
            steer
        );
        first_said.expect("first ok");
        other_said.expect("other resumes and finishes");
        assert_eq!(world.running.reading_blocking.load(), 0);
    }

    #[tokio::test]
    async fn a_queued_gate_question_promotes_to_blocking_when_reading_ends() {
        let world = World::with_connections(1, 10.0);
        let playing = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let stop_play = Arc::clone(&playing);
        let playback = async {
            // Keep 5 concurrent blocking downloads in flight on the single connection (capacity 4 downloads),
            // so `Downloads::blocking` is continuously non-empty and starves `readahead` until promoted.
            let mut tasks = FuturesUnordered::new();
            for worker in 0..5 {
                let usenet = &world.usenet;
                let playing = &playing;
                tasks.push(async move {
                    let mut n = 0usize;
                    while playing.load(Relaxed) {
                        let id = format!("slow-play-{worker}-{n}@x");
                        n += 1;
                        let _ = usenet.body(Lane::Blocking, &id, None).await;
                    }
                });
            }
            while tasks.next().await.is_some() {}
        };

        let who = who(Lane::Blocking);
        let gate = world.gate(&who);
        let pieces = ids("promo", 12);
        let pieces: Vec<&str> = pieces.iter().map(String::as_str).collect();
        let whole = 0..pieces.len();
        let found_during = AtomicUsize::new(0);
        let reading_done = std::sync::atomic::AtomicBool::new(false);

        let guard = gate.reading();
        let check_and_promote = async {
            // Let blocking playback saturate the single connection first.
            tokio::time::sleep(Duration::from_millis(80)).await;
            let checking = gate.check(&pieces, std::slice::from_ref(&whole), 1, |yes| {
                if !reading_done.load(Relaxed) {
                    found_during.store(yes, Relaxed);
                }
            });
            let release = async {
                tokio::time::sleep(Duration::from_millis(160)).await;
                assert_eq!(
                    found_during.load(Relaxed),
                    0,
                    "while reading, pressed gate stays behind continuous blocking playback"
                );
                reading_done.store(true, Relaxed);
                drop(guard);
            };
            let (said, ()) = tokio::join!(checking, release);
            stop_play.store(false, Relaxed);
            said
        };

        let (said, ()) = tokio::time::timeout(Duration::from_secs(6), async {
            tokio::join!(check_and_promote, playback)
        })
        .await
        .expect("promoted gate must not starve behind blocking playback");
        said.expect("all pieces found after promotion");
    }
}
