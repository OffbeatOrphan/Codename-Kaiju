//! Codename: Kaiju's own file (VENDORED.md): whether a connection that had no work is still alive. One that died without
//! a sign looks as healthy as any other, and what was asked of it waited 10 s. So it is asked the time (DATE), which a
//! provider answers at once however slow its articles are: before the first request after a pause, in the same packet, and
//! now and then while it has no work. Without an answer after about four times the way there and back, what was asked of it
//! goes to another one that answers, or to a new one where the plan has room. It is closed only after 2 s, for a full line
//! makes answers late, or after half a second when no other one hears anything either.

use std::sync::atomic::Ordering;
use std::time::Duration;

use infinidysk_core::wait::now_ns;

use crate::Error;
use crate::pool::{State, WorkerRun};

/// Without work for this long, a connection is asked before it is trusted again.
pub(crate) const UNPROVEN: Duration = Duration::from_millis(100);
/// How often a connection without work is asked.
pub(crate) const CHECK_EVERY: Duration = Duration::from_secs(10);
/// The shortest wait for the answer when nothing else can be asked; a far provider gets longer (`Connection::proof_wait`).
pub(crate) const WAIT: Duration = Duration::from_millis(500);
/// The shortest wait before something else is asked, where there is something else. A jump on a real provider has its
/// first data after 0.11 to 0.22 s, so much less than this would ask for ordinary jumps twice.
pub(crate) const EARLY_WAIT: Duration = Duration::from_millis(100);
/// The longest wait: then it is dead.
pub(crate) const LONG_WAIT: Duration = Duration::from_secs(2);
const LOOK_AGAIN: Duration = Duration::from_millis(50);
/// Two questions this close together were asked at the same time.
const TOGETHER: u64 = 100_000_000;
/// The system tries a connect that got lost again after 1 s, so one that took this long met a line that was away.
const LINE_AWAY: Duration = Duration::from_millis(900);
/// Dead connections are replaced for this long, however often the provider refuses a new one.
const REPLACE_FOR: Duration = Duration::from_secs(30);

/// Connections in the free places are closed after this long without work: they are the ones known to be good right after
/// the others were in doubt, and none is closed while it may be needed again at once.
const GIVE_BACK_AFTER: Duration = Duration::from_secs(5);

/// How many places of a plan of `plan` connections stay free: the dead keep theirs for up to 2 s, and the provider may
/// count them longer, so what was asked of them needs a place of its own. A tenth, for each one kept free is speed not
/// used, and so none of a plan under 10. At most 5: a jump needs no more until the dead are replaced.
pub(crate) const fn free_places(plan: usize) -> usize {
    let tenth = plan / 10;
    if tenth < 5 { tenth } else { 5 }
}

/// What a pool knows of its connections' lives.
#[derive(Debug, Default)]
pub(crate) struct Proofs {
    /// Connections that died and are not in the log yet, and when the first of them was asked.
    died: usize,
    first: u64,
    /// How many connections there were before some died, until there are as many again, and until when that counts.
    wanted: usize,
    wanted_until: u64,
    /// How long answers take now: on a busy line all of them get slower, and a single late one says little.
    answer_time: Duration,
}

impl Proofs {
    /// How long to wait before something else is asked, for a connection whose way there and back is `round_trip`: that
    /// was measured when the line was free, and on a busy one all answers take longer.
    fn early_wait(&self, round_trip: Duration) -> Duration {
        (round_trip.max(self.answer_time) * 4).clamp(EARLY_WAIT, LONG_WAIT)
    }

    fn took(&mut self, took: Duration) {
        self.answer_time = if self.answer_time.is_zero() {
            took
        } else {
            took.min(self.answer_time * 2)
        };
    }

    /// How long a login may take before another one is tried beside it: eight times the way there and back, for it asks
    /// about six times. One that was under way when the line died never ends.
    pub(crate) fn login_patience(&self) -> Duration {
        (self.answer_time * 8).clamp(WAIT, LONG_WAIT)
    }

    /// Something asked at `asked` was answered, by an old connection or a new one: the line is whole now. Says in the log
    /// what died before it.
    pub(crate) fn answered(&mut self, asked: u64, host: &str) {
        if self.died == 0 || asked + TOGETHER < self.first {
            return;
        }
        let connections = std::mem::take(&mut self.died);
        let took = Duration::from_nanos(now_ns().saturating_sub(asked));
        let took_ms = took.as_millis();
        if took < LINE_AWAY {
            tracing::info!(
                host,
                connections,
                took_ms,
                "idle provider connections had died; the line itself is whole, for another connection answers"
            );
        } else {
            tracing::warn!(
                host,
                connections,
                took_ms,
                "provider connections stopped answering and no other one answered until now: the whole line was away"
            );
        }
    }

    /// Some died and are not replaced yet.
    pub(crate) const fn lacks(&self) -> bool {
        self.wanted > 0
    }

    /// Connections were let go of: of those that died, no more are replaced than until there are `most`.
    pub(crate) fn want_at_most(&mut self, most: usize) {
        self.wanted = self.wanted.min(most);
    }

    /// No new connection can be made either.
    pub(crate) fn unreachable(&mut self, host: &str) {
        let connections = std::mem::take(&mut self.died);
        if connections > 0 {
            tracing::warn!(
                host,
                connections,
                "provider connections stopped answering and a new one cannot be made: the whole line or the provider is away"
            );
        }
    }
}

impl State {
    /// Connection `id` is dead: it gets no more work.
    fn found_dead(&mut self, id: u32, asked: u64, plan: usize) {
        let proofs = &mut self.proofs;
        if proofs.died == 0 {
            proofs.first = asked;
        }
        proofs.died += 1;
        let there_were = (self.live() + self.connecting).min(plan - free_places(plan));
        self.proofs.wanted = self.proofs.wanted.max(there_were);
        self.proofs.wanted_until = now_ns() + u64::try_from(REPLACE_FOR.as_nanos()).unwrap_or(0);
        self.workers.retain(|w| w.link.id != id);
        // The provider may count it a while longer: its refusal then pauses nobody.
        self.begin_recovery(1, crate::sim::Instant::now());
        self.doubt_idle(asked);
    }

    /// Every connection that was without work when the silent one was asked is asked now. One that was heard shortly
    /// before that is as good as new.
    fn doubt_idle(&self, asked: u64) {
        let unproven = UNPROVEN + Duration::from_nanos(now_ns().saturating_sub(asked));
        for w in &self.workers {
            if w.load.load(Ordering::Relaxed) == 0
                && !w.link.is_doubted()
                && w.link.idle_for() >= unproven
            {
                w.link.doubt();
            }
        }
    }

    /// How many silent connections a request may open others for: all of them if it is a `rescue`, for its connection died
    /// or is silent. While all are in doubt every request is one.
    pub(crate) fn replaceable(&self, rescue: bool) -> usize {
        let silent = self.workers.iter().filter(|w| w.link.is_doubted()).count();
        if rescue || silent == self.workers.len() {
            silent
        } else {
            0
        }
    }

    /// How many connections may be open in a plan of `plan`: all but the free places. A `rescue` may use one of
    /// those for each silent connection that still holds its place.
    pub(crate) fn may_open(&self, plan: usize, rescue: bool) -> usize {
        self.limit(plan)
            .min((plan - free_places(plan)).saturating_add(self.replaceable(rescue)))
    }

    /// Lets go of connections in the free places that are not needed any more, the newest first: each says goodbye.
    pub(crate) fn give_back(&mut self, plan: usize) {
        if self.proofs.lacks() || self.workers.iter().any(|w| w.link.is_doubted()) {
            return;
        }
        let surplus = (self.live() + self.connecting).saturating_sub(plan - free_places(plan));
        for _ in 0..surplus {
            let unused = |w: &crate::pool::Worker| {
                w.load.load(Ordering::Relaxed) == 0 && w.link.idle_for() >= GIVE_BACK_AFTER
            };
            let Some(at) = self.workers.iter().rposition(unused) else {
                return;
            };
            self.let_go(at);
        }
    }

    /// How many connections there should be, while some that died are not replaced; else 0.
    pub(crate) fn wanted(&mut self) -> usize {
        if self.proofs.wanted > 0
            && (now_ns() > self.proofs.wanted_until
                || self.live() + self.connecting >= self.proofs.wanted)
        {
            self.proofs.wanted = 0;
        }
        self.proofs.wanted
    }
}

/// Waits for the answer to the question sent at `asked`. [`Error::Timeout`]: the connection is dead, and the pool knows.
pub(crate) async fn prove(run: &mut WorkerRun, asked: u64) -> Result<(), Error> {
    run.conn.pay().await;
    let WorkerRun {
        conn,
        rx,
        config,
        host,
        in_flight,
        parked,
        slot,
        owner,
        ..
    } = run;
    let link = std::sync::Arc::clone(conn.link());
    let started = tokio::time::Instant::now();
    let wait = conn.proof_wait();
    let early = slot.lock().proofs.early_wait(conn.round_trip());
    let mut look = started + early.min(wait);
    // The newest one there was when something else was first asked.
    let mut newest = None;
    let mut proof_remaining = conn.prepare_proof();
    let answer = loop {
        let step = if link.is_doubted() {
            conn.poll_proof_until(
                look,
                &mut proof_remaining,
                &mut crate::connection::NoopPipeline,
            )
            .await
        } else {
            let mut pipeline =
                crate::pool::WorkerPipeline::new(rx, in_flight, parked, *owner, slot.room, None);
            conn.poll_proof_until(look, &mut proof_remaining, &mut pipeline)
                .await
        };
        match step {
            Ok(Some(())) => break Ok(()),
            Err(err) => break Err(err),
            Ok(None) => {}
        }
        let waited = started.elapsed();
        if waited >= LONG_WAIT {
            break Err(Error::Timeout);
        }
        look = tokio::time::Instant::now() + LOOK_AGAIN;
        if in_flight.is_empty() && rx.is_empty() && !link.is_doubted() {
            continue; // nobody waits for it
        }
        let state = slot.lock();
        let heard = |w: &crate::pool::Worker| w.link.id != link.id && w.link.last_byte() > asked;
        let newest_now = || state.workers.iter().map(|w| w.link.id).max();
        let newest = *newest.get_or_insert_with(newest_now);
        // One opened since then, for what this one leaves unanswered, says nothing for it: it is as dead as when
        // nothing else is asked.
        let old = |w: &&crate::pool::Worker| Some(w.link.id) <= newest;
        if waited >= wait {
            if !state.workers.iter().filter(old).any(heard) {
                break Err(Error::Timeout);
            }
        } else if !state.workers.iter().any(heard) && !state.has_new(config.max_connections) {
            // Too soon to call it dead. Whether another one is alive is known after an answer from it.
            state.doubt_idle(asked);
            look = look.min(started + wait);
            continue;
        }
        // It may only be late, but something else can be asked: what was asked of it is asked there.
        link.suspect();
        state.doubt_idle(asked);
        drop(state);
        for request in in_flight.iter_mut() {
            request.let_go();
        }
        *parked = None;
        while rx.try_recv().is_ok() {}
    };
    let mut state = slot.lock();
    match &answer {
        Ok(()) => {
            state.proofs.answered(asked, host);
            let took = Duration::from_nanos(now_ns().saturating_sub(asked));
            state.proofs.took(took);
            drop(state);
            conn.answered_in(took);
            slot.wall.stamp(&link.heard);
            if link.trust() {
                slot.changed.notify_waiters();
            }
        }
        Err(Error::Timeout) => state.found_dead(link.id, asked, config.max_connections),
        Err(_) => {}
    }
    answer
}
