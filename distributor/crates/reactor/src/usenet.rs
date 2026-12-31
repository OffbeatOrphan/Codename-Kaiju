//! The one way to Usenet: one client for every Biome and provider, and a [`Lane`] on every call.

use std::sync::{Arc, PoisonError, RwLock, RwLockReadGuard};

use futures_util::FutureExt;
use infinidysk_nntp::{Body, Client, Demand, Error, Expect, Provider, Workload};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::repair_hook::{self, RepairLookup};
use crate::types::{Lane, Settings};
use crate::who_waits::WhoWaits;

/// What one connection carries at once: so many downloads of pieces, or so many existence questions, or some of both.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Carries {
    pub downloads: usize,
    pub questions: usize,
}

impl Carries {
    pub const fn of(settings: &Settings) -> Self {
        Self {
            downloads: settings.piece_inflight,
            questions: settings.stat_inflight,
        }
    }

    /// The places of one connection, as the shared client counts them: a download takes more of them than a question.
    pub const fn places(self) -> usize {
        infinidysk_nntp::places(self.downloads, self.questions)
    }
}

struct Line {
    places: Arc<Semaphore>,
    /// One for each connection: the downloads of the Prepares nobody waits for, all together.
    prepares: Arc<Semaphore>,
    carries: Carries,
}

impl Line {
    fn new(connections: usize, carries: Carries) -> Self {
        let connections = connections.max(1);
        Self {
            places: Arc::new(Semaphore::new(connections * carries.places())),
            prepares: Arc::new(Semaphore::new(connections)),
            carries,
        }
    }
}

/// The shared client has two places in line for a STAT: a player's, and one for all else. So [`Lane::Background`] waits
/// here, for as many places as the providers have for it, and [`Lane::ReadAhead`] finds nobody of it in line before it.
pub struct Usenet {
    client: Arc<Client>,
    background: RwLock<Line>,
}

impl Usenet {
    pub fn new(repairs: Arc<dyn RepairLookup>) -> Self {
        let client = Client::new([]);
        client.set_repairs(repair_hook::for_client(repairs));
        let one = Carries {
            downloads: 1,
            questions: 1,
        };
        Self {
            client: Arc::new(client),
            background: RwLock::new(Line::new(1, one)),
        }
    }

    /// Every request from now on goes to `providers`. Those under way end on their connections, which count toward the
    /// plan until they are closed. What nobody waits for gets as many places as `background` connections have.
    pub(crate) fn set_providers(
        &self,
        providers: Vec<Provider>,
        background: usize,
        carries: Carries,
    ) {
        self.client.retire(providers);
        *self
            .background
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Line::new(background, carries);
    }

    fn background(&self) -> RwLockReadGuard<'_, Line> {
        self.background
            .read()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// The places of one download or question among the requests nobody waits for. `None` never comes: the line is
    /// never closed.
    async fn background_place(
        &self,
        at_once: fn(Carries) -> usize,
    ) -> Option<OwnedSemaphorePermit> {
        let (places, cost) = {
            let line = self.background();
            let cost = line.carries.places() / at_once(line.carries);
            (Arc::clone(&line.places), cost)
        };
        places
            .acquire_many_owned(u32::try_from(cost).ok()?)
            .await
            .ok()
    }

    /// For a `SegmentReader`, which names the lane of each article it reads by itself. Never change its providers here.
    #[must_use]
    pub const fn client(&self) -> &Arc<Client> {
        &self.client
    }

    /// An article's decoded bytes, a repaired one's first.
    pub async fn body(&self, lane: Lane, id: &str, expect: Option<Expect>) -> Result<Body, Error> {
        let demand = match lane {
            Lane::Background => {
                let _place = self.background_place(|c| c.downloads).await;
                return self
                    .client
                    .body_with(id, Workload::Queue, None, None, expect)
                    .await;
            }
            Lane::Blocking => Demand::blocking(),
            Lane::ReadAhead => Demand::read_ahead(),
        };
        if let Ok(Some(body)) = self.client.repaired(id, expect).await {
            return Ok(body);
        }
        self.client
            .provider_stream_body(id, None, None, expect, &demand)
            .await
    }

    /// Whether the article is there.
    pub async fn stat(&self, lane: Lane, id: &str) -> Result<(), Error> {
        self.stat_for(lane, id, false).await
    }

    /// An article for a Prepare, in the lane that holds when it is sent.
    pub async fn prepare_body(&self, who: &WhoWaits, id: &str) -> Result<Body, Error> {
        if who.lane() != Lane::Background {
            return self.body(who.lane(), id, None).await;
        }
        let sent = Demand::read_ahead();
        let asked = async {
            // One on a connection: what was sent runs to its end, and a press has to wait behind it.
            let turns = Arc::clone(&self.background().prepares);
            let _turn = turns.acquire_owned().await;
            // Downloads share the line, whatever their lane: beside one a viewer waits for, none is begun.
            let _place = loop {
                who.others_first().await;
                let place = self.background_place(|c| c.downloads).await;
                if !who.goes_after() {
                    break place;
                }
            };
            self.client.background_body(id, &sent).await
        };
        match unless_raised(asked, who, &sent).await {
            Some(said) => said,
            None => self.body(Lane::Blocking, id, None).await,
        }
    }

    /// Whether the article is there, for a Prepare, in the lane that holds when it is sent. `sent` hears of that; when
    /// `behind_downloads` is set for a pressed copy, existence questions go on the stream lane behind blocking downloads
    /// and ahead of background work.
    pub async fn prepare_stat(
        &self,
        who: &WhoWaits,
        id: &str,
        sent: &Demand,
        behind_downloads: bool,
    ) -> Result<(), Error> {
        if who.lane() == Lane::Background {
            let asked = async {
                let _place = self.background_place(|c| c.questions).await;
                self.client.background_stat(id, sent).await
            };
            if let Some(said) = unless_raised(asked, who, sent).await {
                return said;
            }
        }
        if behind_downloads && who.lane() == Lane::Blocking {
            self.client.stream_stat(id, sent).await
        } else {
            sent.mark_connected();
            self.stat(who.lane(), id).await
        }
    }

    /// The same ahead of a film, over the connections playback may open.
    pub async fn film_stat(&self, lane: Lane, id: &str) -> Result<(), Error> {
        self.stat_for(lane, id, true).await
    }

    async fn stat_for(&self, lane: Lane, id: &str, film: bool) -> Result<(), Error> {
        let (workload, _place) = match lane {
            Lane::Blocking => (Workload::Stream, None),
            Lane::ReadAhead => (Workload::Queue, None),
            Lane::Background => (
                Workload::Health,
                self.background_place(|c| c.questions).await,
            ),
        };
        if film {
            self.client.film_stat(id, workload).await
        } else {
            self.client.stat(id, workload, None).await
        }
    }
}

/// The answer to a background request. None: a press came while it still stood in line, which it has left. One that was
/// sent is waited for, or it would be asked for twice.
async fn unless_raised<T>(
    asked: impl Future<Output = T>,
    who: &WhoWaits,
    sent: &Demand,
) -> Option<T> {
    tokio::pin!(asked);
    tokio::select! {
        biased;
        said = &mut asked => return Some(said),
        _ = who.raised() => {}
    }
    let was_sent = sent.wait_connected().now_or_never().is_some();
    if was_sent { Some(asked.await) } else { None }
}

#[cfg(test)]
#[path = "../tests/provider/mod.rs"]
pub(crate) mod provider;

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering::SeqCst};
    use std::time::{Duration, UNIX_EPOCH};

    use infinidysk_nntp::{Downloads, Endpoint, Pool, PoolConfig, TlsMode};

    use super::*;
    use crate::repair_hook::NoopRepair;

    /// The connections open now.
    fn open(usenet: &Usenet) -> Vec<u32> {
        let stats = usenet.client().stats();
        stats
            .iter()
            .flat_map(|s| s.connections.iter().map(|c| c.id))
            .collect()
    }

    async fn ask(usenet: &Usenet, lane: Lane, body: bool) {
        let said = if body {
            usenet.body(lane, "a@x", None).await.map(drop)
        } else {
            usenet.stat(lane, "a@x").await
        };
        said.expect("the article is there");
    }

    #[tokio::test]
    async fn no_lane_gives_work_to_a_connection_that_slept_with_the_machine() {
        let port = provider::start(provider::Rules::default()).port;
        for plan in [1, 3, 4, 5] {
            for lane in [Lane::Blocking, Lane::ReadAhead, Lane::Background] {
                for (body, secs) in [
                    (true, 69),
                    (true, 70),
                    (true, 71),
                    (false, 69),
                    (false, 70),
                    (false, 71),
                ] {
                    let clock = Arc::new(AtomicU64::new(1_800_000_000));
                    let wall = Arc::clone(&clock);
                    let timeout = Duration::from_secs(10);
                    let endpoint = Endpoint::new("127.0.0.1", port, TlsMode::Plain, None, timeout);
                    let limits = PoolConfig {
                        max_connections: plan,
                        pipeline_depth: 4,
                        idle_timeout: Duration::from_secs(60),
                        min_connections: 0,
                    };
                    let downloads = Downloads::new(plan * 4);
                    let pool = Pool::new(endpoint.expect("an endpoint"), limits, downloads)
                        .expect("a pool")
                        .with_wall_clock(move || {
                            UNIX_EPOCH + Duration::from_secs(wall.load(SeqCst))
                        });
                    let usenet = Usenet::new(Arc::new(NoopRepair));
                    let one = Provider {
                        pool,
                        key: "one".into(),
                        name: "one".into(),
                        priority: 0,
                        backbone: None,
                    };
                    let carries = Carries {
                        downloads: 4,
                        questions: 4,
                    };
                    usenet.set_providers(vec![one], 1, carries);

                    ask(&usenet, lane, body).await;
                    let before = open(&usenet);
                    clock.fetch_add(secs, SeqCst);
                    ask(&usenet, lane, body).await;
                    let same = open(&usenet) == before;
                    assert_eq!(before.len(), 1);
                    assert_eq!(same, secs <= 70, "plan {plan}, {lane:?}, {secs} s");
                }
            }
        }
    }
}
