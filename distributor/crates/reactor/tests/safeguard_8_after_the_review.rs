//! Connections that are let go of, hang or are slow: what the review of the faster switch and the spare connections found.

mod stream_world;

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;
use stream_world::{Fault, Provider, World, same, until, video};

const PIECE: usize = 16 * 1024;
/// The pieces one jump asks for.
const JUMP: usize = 24;
/// What stays open for a film's start, and what playback opens by itself on a 100-connection plan.
const SPARE: usize = 12;
const PLAYBACK_MOST: usize = 50;
/// Every connection is without work for this long: a player plays from its full cache.
const PAUSE: Duration = Duration::from_millis(300);

struct House {
    world: World,
    film: Vec<u8>,
}

impl House {
    /// A film, and a provider that keeps to a plan of `plan` and counts a closed connection for `still_counts` more.
    async fn new(plan: usize, still_counts: Duration) -> Self {
        Self::far(plan, still_counts, Duration::ZERO).await
    }

    /// The same with a provider so far away.
    async fn far(plan: usize, still_counts: Duration, each_way: Duration) -> Self {
        let world = World::new().await;
        world.provider.far_away(each_way);
        world.provider.keep_to_plan(plan, still_counts);
        world
            .configure(json!({
                "providers": [{"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                               "password": "p", "connections": plan}],
            }))
            .await;
        let film = video(20 * JUMP * PIECE);
        world.film("film", "film.mkv", &film, PIECE);
        Self { world, film }
    }

    fn provider(&self) -> &Arc<Provider> {
        &self.world.provider
    }

    async fn open(&self, connections: usize) {
        self.world.app.usenet.client().prewarm(connections).await;
    }

    fn let_go_of_spare(&self, keep: usize) -> usize {
        self.world.app.usenet.client().let_go_of_spare(keep)
    }

    /// The connections the pool counts, those that are saying goodbye too.
    fn counted(&self) -> usize {
        let stats = self.world.app.usenet.client().stats();
        stats.iter().map(|provider| provider.live).sum()
    }

    /// Jumps to a part nothing was read of, and says how long all of it took.
    async fn jump(&self, to: usize) -> Duration {
        self.read(to * JUMP, JUMP).await
    }

    async fn read(&self, from: usize, pieces: usize) -> Duration {
        let bytes = from * PIECE..(from + pieces) * PIECE;
        let started = Instant::now();
        let range = format!("{}-{}", bytes.start, bytes.end - 1);
        let got = self.world.part("film?biome=tv", &range).await;
        let took = started.elapsed();
        assert_eq!(got.status, 206, "piece {from}, {took:?}: {}", got.json());
        same(&got.body, &self.film[bytes], "the jump");
        took
    }
}

/// Catches: closed connections the provider still counts, for whose refusal the pool cuts its plan down for minutes.
#[tokio::test(flavor = "multi_thread")]
async fn a_refusal_after_spare_connections_were_let_go_of_costs_no_plan() {
    for (plan, usable) in [(20, 18), (100, 95)] {
        let house = House::new(plan, Duration::from_secs(1)).await;
        let provider = house.provider();
        house.open(plan).await;
        assert_eq!(provider.open(), usable);
        assert_eq!(house.let_go_of_spare(SPARE), 0);
        until("the spare ones are closed", || provider.open() == SPARE).await;
        // The next Prepare wants them all, while the provider still counts those just closed.
        let started = Instant::now();
        while provider.open() < usable {
            house.open(plan).await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            let (open, took) = (provider.open(), started.elapsed());
            assert!(
                took < Duration::from_secs(5),
                "plan {plan}: {open} after {took:?}"
            );
        }
        println!(
            "plan {plan}: all open again after {:?}, refused {}",
            started.elapsed(),
            provider.refused()
        );
        assert!(provider.refused() > 0, "the test is no test");
    }
}

/// Catches: logins under way that count as open, so that those which are logged in are closed for them.
#[tokio::test(flavor = "multi_thread")]
async fn logins_that_hang_cost_no_connection_that_is_there() {
    let house = House::new(100, Duration::ZERO).await;
    let provider = house.provider();
    house.open(SPARE).await;
    provider.shut_doors(true);
    let app = house.world.app.clone();
    let more = tokio::spawn(async move { app.usenet.client().prewarm(SPARE + 8).await });
    until("eight more are being opened", || {
        provider.open() == SPARE + 8
    })
    .await;
    assert_eq!(
        house.let_go_of_spare(SPARE),
        8,
        "so many are still too many"
    );
    tokio::time::sleep(PAUSE).await;
    assert_eq!(provider.alive(), SPARE);
    provider.shut_doors(false);
    more.await.expect("the rest opens");
    assert_eq!(house.let_go_of_spare(SPARE), 0);
    until("the spare ones are closed", || provider.open() == SPARE).await;
}

/// Catches: a trim that goes on limiting how many of a film's own connections are replaced when they die later.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_trim_a_films_dead_connections_are_all_replaced() {
    let house = House::new(100, Duration::ZERO).await;
    let provider = house.provider();
    house.open(100).await;
    tokio::time::sleep(PAUSE).await;
    provider.fell(&provider.numbers()[..1]);
    let all = provider.open();
    house.jump(1).await;
    until("the dead one is closed", || provider.open() < all).await;
    house.let_go_of_spare(SPARE);
    // The pool counts one until its goodbye is over, a little longer than the provider, and would open that many fewer.
    until("the spare ones are closed", || {
        provider.open() <= SPARE && house.counted() <= SPARE
    })
    .await;
    house.open(PLAYBACK_MOST).await;
    tokio::time::sleep(PAUSE).await;
    let numbers = provider.numbers();
    assert_eq!(numbers.len(), PLAYBACK_MOST);
    provider.fell(&numbers[..15]);
    house.jump(3).await;
    until("the film has its connections again", || {
        provider.forgot_the_dead() && provider.open() >= PLAYBACK_MOST
    })
    .await;
}

/// Catches: what is read ahead and is not sent, because the answers before it are on their way for a while.
#[tokio::test(flavor = "multi_thread")]
async fn a_far_provider_is_asked_ahead_on_a_small_plan() {
    let there_and_back = Duration::from_millis(1000);
    let house = House::far(4, Duration::ZERO, there_and_back / 2).await;
    house.open(4).await;
    let second = async {
        tokio::time::sleep(there_and_back / 3).await;
        house.read(200, 4).await
    };
    let (first, second) = tokio::join!(house.read(100, 4), second);
    println!("four pieces on four connections: {first:?}, four more behind them: {second:?}");
    // 1.67 s, as before there was a limit for playback. When it waited for the first four it was 2.7 s.
    assert!(second < Duration::from_millis(2100), "{second:?}");
}

/// Catches: what is read ahead and goes back to the dying connections, for playback has its 50.
#[tokio::test(flavor = "multi_thread")]
async fn when_all_of_playbacks_connections_died_reading_ahead_opens_as_many() {
    let house = House::far(100, Duration::ZERO, Duration::from_millis(20)).await;
    let provider = house.provider();
    house.open(PLAYBACK_MOST).await;
    house.jump(1).await;
    tokio::time::sleep(PAUSE).await;
    let logins = provider.logins();
    provider.die();
    let started = Instant::now();
    let reading = house.jump(3);
    let opened = async {
        // The dead are closed after half a second, and replaced then in any case.
        tokio::time::sleep(Duration::from_millis(400)).await;
        provider.logins() - logins
    };
    let (took, opened) = tokio::join!(reading, opened);
    println!(
        "all 50 died: {took:?}, {opened} opened in 0.4 s, {:?}",
        started.elapsed()
    );
    assert!(
        (10..=PLAYBACK_MOST + 1).contains(&opened),
        "{opened} opened"
    );
}

/// Catches: a reader who waits for logins that never end, although the plan has room.
#[tokio::test(flavor = "multi_thread")]
async fn a_reader_does_not_wait_for_playbacks_logins_that_hang() {
    for there in [0, SPARE] {
        let house = House::new(100, Duration::ZERO).await;
        let provider = house.provider();
        house.open(there).await;
        // Those which are there are slow, and those on their way get no answer.
        let hang: Vec<_> = (there + 1..=PLAYBACK_MOST).collect();
        provider.fell(&hang);
        for piece in 0..there {
            let piece = format!("film-{piece}@x");
            provider.fault(&piece, Fault::Late(Duration::from_secs(4)));
        }
        let app = house.world.app.clone();
        let busy = tokio::spawn({
            let app = app.clone();
            async move { app.usenet.client().prewarm(PLAYBACK_MOST).await }
        });
        until("the logins hang", || provider.open() == PLAYBACK_MOST).await;
        let ((), took) = tokio::join!(
            async {
                if there > 0 {
                    let busy = house.read(0, there);
                    let _ = tokio::time::timeout(Duration::from_secs(3), busy).await;
                }
            },
            async {
                tokio::time::sleep(Duration::from_millis(400)).await;
                house.jump(3).await
            }
        );
        busy.abort();
        println!("{there} there, the other logins hang: {took:?}");
        // Half a second for the logins, and one of its own.
        assert!(
            took < Duration::from_millis(1500),
            "{there} there: {took:?}"
        );
    }
}

/// Catches: a slow connection that is closed after half a second although another one, opened at the same time as it was
/// asked, says that the line is whole. It has 2 s, as ever.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_connection_is_not_closed_because_only_a_new_one_answers() {
    let house = House::new(20, Duration::ZERO).await;
    let provider = house.provider();
    house.open(1).await;
    let slow = provider.numbers();
    assert_eq!(slow.len(), 1);
    tokio::time::sleep(PAUSE).await;
    provider.tell_time_late_on(slow[0], Duration::from_millis(1200));
    // More pieces than one connection takes at once, so new ones are opened right away.
    let took = house.jump(5).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    let open = provider.numbers();
    println!("jump {took:?}, slow {slow:?}, open {open:?}");
    assert!(open.contains(&slow[0]), "it was only slow: {open:?}");
}
