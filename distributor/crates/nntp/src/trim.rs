//! Codename: Kaiju's own file (VENDORED.md): how many connections stay open, and who may open more. A provider's plan is
//! one pot for all, so what a Prepare opened for itself and no longer needs is given back.

use std::collections::BTreeSet;
use std::sync::atomic::Ordering;
use std::time::Duration;

use tokio::time::Instant;

use crate::client::Provider;
use crate::pool::{Pool, State, Worker};

/// Lower bound on playback's cap (matches idle `SPARE` so starting a film never closes healthy idle connections).
const PLAYBACK_LEAST: usize = 12;

/// Upper cap on connections playback opens by itself, all films together: half of a priority level's plan,
/// between [`PLAYBACK_LEAST`] and [`PLAYBACK_MOST`] (and never above the plan).
pub const PLAYBACK_MOST: usize = 50;

/// How many connections playback opens on a priority level whose providers have total plan `total`: half of the plan,
/// clamped between [`PLAYBACK_LEAST`] and [`PLAYBACK_MOST`], and never more than `total`.
pub fn playback_limit(total: usize) -> usize {
    (total / 2).clamp(PLAYBACK_LEAST, PLAYBACK_MOST).min(total)
}

/// So many more the second asks for late articles may open, all films together. The first ask goes on meanwhile, so it is
/// no reader's only chance; and one for each late article, on a line where many are late, fills the plan.
pub(crate) const SECOND_ASKS: usize = 2;

/// A busy connection that brought nothing for this long is slow, and a reader is not put behind it.
const SILENT: Duration = Duration::from_millis(200);

/// Splits `most` over providers with these plans, by their size, with never more in total. Each gets one while there are
/// enough, and none gets more than its plan.
pub(crate) fn shares(plans: &[usize], most: usize) -> Vec<usize> {
    let total: usize = plans.iter().sum();
    let most = most.min(total);
    let each = usize::from(most >= plans.len());
    let (rest, weights) = (most - each * plans.len(), total - each * plans.len());
    let mut before = 0;
    plans
        .iter()
        .map(|plan| {
            // Rounding each sum, not each share, loses nothing and adds nothing.
            let upto = |sum: usize| (rest * sum).checked_div(weights).unwrap_or(0);
            let from = upto(before);
            before += plan - each;
            each + upto(before) - from
        })
        .collect()
}

/// Sets how many connections playback opens at each provider: [`playback_limit`] of one priority level's total plan.
pub(crate) fn share_playback(providers: &mut [Provider]) {
    let levels: BTreeSet<_> = providers.iter().map(|p| p.priority).collect();
    for level in levels {
        let of_level = || providers.iter().filter(|p| p.priority == level);
        let plans: Vec<_> = of_level().map(|p| p.pool.max_connections()).collect();
        let total: usize = plans.iter().sum();
        let level = providers.iter_mut().filter(|p| p.priority == level);
        let both = shares(&plans, playback_limit(total))
            .into_iter()
            .zip(shares(&plans, SECOND_ASKS));
        for (provider, (most, second_asks)) in level.zip(both) {
            provider.pool.playback_most = most.max(1);
            provider.pool.second_asks = second_asks;
        }
    }
}

impl Worker {
    pub(crate) fn is_silent(&self, now: u64) -> bool {
        self.link.is_suspected_stalled_at(now, SILENT)
    }
}

impl State {
    /// Lets go of worker `at`, which has no work: it says goodbye by itself, and its place counts as taken until that is
    /// over. The provider may count it a while longer: its refusal then pauses nobody.
    pub(crate) fn let_go(&mut self, at: usize) {
        drop(self.workers.remove(at));
        self.begin_recovery(1, crate::sim::Instant::now());
    }
}

impl Pool {
    /// Whether a film's request has to make do with the connections there are. One a reader waits for never has to, but
    /// at a start: while most are still being opened, one of those is there as soon as another would be. That is so until
    /// `patience` is over, for a login may hang. A request that is a `rescue` counts none that is in doubt.
    pub(crate) fn makes_do(&self, state: &State, patience: Option<Instant>, rescue: bool) -> bool {
        let live = state.live();
        let starting = |until| {
            Instant::now() < until
                && state.connecting >= live.max(1)
                && !state.workers.iter().any(|w| w.link.is_doubted())
        };
        (live + state.connecting).saturating_sub(state.replaceable(rescue)) >= self.playback_most
            && patience.is_none_or(starting)
    }

    /// Whether a second ask has to make do with the connections there are, of which one still answers. Those in doubt do
    /// not count.
    pub(crate) fn second_ask_makes_do(&self, state: &State) -> bool {
        (state.live() + state.connecting).saturating_sub(state.replaceable(true))
            >= self.playback_most + self.second_asks
    }

    /// Closes connections without work until `keep` are open, those in doubt first; says how many are still too many.
    /// One being opened is one too many as well, but may never be greeted: none that is logged in is closed for it.
    /// Work is given out under the same lock, so none of these can get any.
    pub(crate) fn let_go_of_spare(&self, keep: usize) -> usize {
        let mut state = self.lock();
        // Of those that died, no more are replaced than would be kept.
        state.proofs.want_at_most(keep);
        let mut spare = state.live().saturating_sub(keep);
        for doubted in [true, false] {
            let mut at = state.workers.len();
            // From the end, for work goes to the first one that has none.
            while spare > 0 && at > 0 {
                at -= 1;
                let worker = &state.workers[at];
                if worker.is_open()
                    && worker.link.is_doubted() == doubted
                    && worker.load.load(Ordering::Relaxed) == 0
                {
                    state.let_go(at);
                    spare -= 1;
                }
            }
        }
        (state.live() + state.connecting).saturating_sub(keep)
    }
}
