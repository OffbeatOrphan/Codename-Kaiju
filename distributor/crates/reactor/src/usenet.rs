//! The one way to Usenet: one client for every Biome and provider, and a [`Lane`] on every call.

use std::sync::{Arc, PoisonError, RwLock};

use infinidysk_nntp::{Body, Client, Demand, Error, Expect, Provider, Workload};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::repair_hook::{self, RepairLookup};
use crate::types::Lane;

/// The shared client has two places in line for a STAT: a player's, and one for all else. So [`Lane::Background`] waits
/// here, for as many places as the providers have for it, and [`Lane::ReadAhead`] finds nobody of it in line before it.
pub struct Usenet {
    client: Arc<Client>,
    background: RwLock<Arc<Semaphore>>,
}

impl Usenet {
    pub fn new(repairs: Arc<dyn RepairLookup>) -> Self {
        let client = Client::new([]);
        client.set_repairs(repair_hook::for_client(repairs));
        Self {
            client: Arc::new(client),
            background: RwLock::new(Arc::new(Semaphore::new(1))),
        }
    }

    /// Every request from now on goes to `providers`. Those under way end on their connections, which count toward the
    /// plan until they are closed.
    pub(crate) fn set_providers(&self, providers: Vec<Provider>, background_slots: usize) {
        self.client.retire(providers);
        *self
            .background
            .write()
            .unwrap_or_else(PoisonError::into_inner) =
            Arc::new(Semaphore::new(background_slots.max(1)));
    }

    /// A place among the requests nobody waits for. `None` never comes: the line is never closed.
    async fn background_place(&self) -> Option<OwnedSemaphorePermit> {
        let line = Arc::clone(
            &self
                .background
                .read()
                .unwrap_or_else(PoisonError::into_inner),
        );
        line.acquire_owned().await.ok()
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
                let _place = self.background_place().await;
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
        let (workload, _place) = match lane {
            Lane::Blocking => (Workload::Stream, None),
            Lane::ReadAhead => (Workload::Queue, None),
            Lane::Background => (Workload::Health, self.background_place().await),
        };
        self.client.stat(id, workload, None).await
    }
}

#[cfg(test)]
#[path = "../tests/provider/mod.rs"]
mod provider;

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
                    usenet.set_providers(vec![one], 1);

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
