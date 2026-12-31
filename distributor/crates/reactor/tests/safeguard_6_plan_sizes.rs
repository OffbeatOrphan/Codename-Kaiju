//! The provider's plan, however small or large, seen from outside: the program is asked over its routes, and what it did
//! is what the stand-in provider counted. Plans of 1, 4, 10, 20 and 100 connections.
//!
//! How the time bounds are made, so that a loaded machine breaks none: a slow machine only ever adds time, now and then,
//! and what a bound is there to catch comes back in try after try. So a jump is tried again, each time after new deaths,
//! until the fast ones or the slow ones clearly win ([`Tries`]).

mod stream_world;

use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::json;
use stream_world::{Answer, Fault, Provider, World, same, video};
use tokio::io::AsyncReadExt;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

const PLANS: [usize; 5] = [1, 4, 10, 20, 100];
const PIECE: usize = 16 * 1024;
/// The pieces one jump asks for, and how many jumps a film has room for.
const JUMP: usize = 24;
/// What a jump beside a Prepare asks for: the Prepare has most of the connections, and that is not what is measured.
const SHORT_JUMP: usize = 8;
const JUMPS: usize = 20;
/// A provider nearby: so far there, and as far back.
const NEAR: Duration = Duration::from_millis(5);
/// How long it looks for an article of the other film. A connection's articles come one after the other.
const LATE: Duration = Duration::from_millis(5);
/// Every connection is without work for this long: a player plays from its full cache.
const PAUSE: Duration = Duration::from_millis(300);

/// With a free place or a healthy connection, a jump waits four times the way there and back (40 ms) for the silent one,
/// logs in (greeting, name and password: 30 ms) and reads its pieces (up to 100 ms with the line at a few connections).
/// The rest, over 200 ms, is room. It is under the 500 ms that a silent connection was waited for in any case.
const FAST: Duration = Duration::from_millis(400);
/// Neither a free place nor a healthy connection: it is waited for as before, 0.5 s and at most 2 s, and then comes a
/// login. It was 10 s once.
const WAITED: Duration = Duration::from_millis(2500);
/// The same while the provider counts the dead ones for [`STILL_COUNTS`] more, and refuses.
const REFUSED: Duration = Duration::from_secs(5);
const STILL_COUNTS: Duration = Duration::from_secs(1);
/// How often the film beside a Prepare is tried: one try without a gap is enough.
const TRIES: usize = 4;

/// Tries that are fast or slow, until one side wins.
#[derive(Default, Debug)]
struct Tries {
    fast: Vec<Duration>,
    slow: Vec<Duration>,
    /// Beside a Prepare a jump takes now this, now that, by what the Prepare has just asked for: one fast try is enough.
    one_will_do: bool,
}

impl Tries {
    /// So many there are at most.
    const MOST: usize = 8;

    /// None: try again. Fast wins with two more than slow, slow with four more than fast.
    fn count(&mut self, took: Duration, bound: Duration) -> Option<bool> {
        if took <= bound {
            self.fast.push(took);
        } else {
            self.slow.push(took);
        }
        let (fast, slow) = (self.fast.len(), self.slow.len());
        if fast >= slow + 2 || (self.one_will_do && fast > 0) {
            Some(true)
        } else if slow >= fast + 4 || fast + slow == Self::MOST {
            Some(false)
        } else {
            None
        }
    }
}

/// Playback by itself opens half the plan, capped at this many, and so many stay open after a Prepare while a film is open.
const PLAYBACK_MAX: usize = 50;
const KEPT: usize = 15;
/// What the program closes down to after a Prepare while no film is open: `SPARE` in `prepare.rs`.
const SPARE: usize = 12;

fn playback_limit(plan: usize) -> usize {
    (plan / 2).clamp(12, PLAYBACK_MAX).min(plan)
}

/// What the plan keeps free for the replacing of dead connections: a tenth, at most 5.
fn free_places(plan: usize) -> usize {
    (plan / 10).min(5)
}

/// So many worlds run side by side, whatever the test: more would slow each other down. One with a large plan counts for
/// several ([`turns`]).
static TURNS: Semaphore = Semaphore::const_new(16);

/// The stand-in provider has two threads for each connection, so a plan of 100 is as much work as many small ones: at most
/// five of those run at once.
fn turns(plan: usize) -> u32 {
    if plan >= 100 { 3 } else { 1 }
}

static FILM: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let mut film = video(JUMPS * JUMP * PIECE);
    film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
    film
});

/// Runs one world for each plan, side by side, and names every plan that failed.
async fn each<F: Future<Output = ()> + Send + 'static>(
    plans: impl IntoIterator<Item = usize>,
    world: impl Fn(usize) -> F,
) {
    let mut all = JoinSet::new();
    for plan in plans {
        let world = world(plan);
        all.spawn(async move {
            let turn = (TURNS.acquire_many(turns(plan)).await).expect("never closed");
            let said = tokio::spawn(world).await;
            drop(turn);
            (plan, said.is_ok())
        });
    }
    let mut failed: Vec<_> = (all.join_all().await.into_iter())
        .filter_map(|(plan, good)| (!good).then_some(plan))
        .collect();
    failed.sort_unstable();
    assert!(
        failed.is_empty(),
        "plans that failed, each said why above: {failed:?}"
    );
}

/// Whether it comes to that within `most`.
async fn within(most: Duration, is: impl Fn() -> bool) -> bool {
    let wait = async {
        while !is() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(most, wait).await.is_ok()
}

struct House {
    world: World,
    plan: usize,
    /// The film that is played: its id, bytes and size of a piece.
    id: String,
    film: Vec<u8>,
    piece: usize,
}

impl House {
    /// A provider nearby, and a film that was prepared.
    async fn new(plan: usize, still_counts: Duration) -> Arc<Self> {
        Self::with(plan, still_counts, NEAR, FILM.clone(), PIECE).await
    }

    async fn with(
        plan: usize,
        still_counts: Duration,
        each_way: Duration,
        film: Vec<u8>,
        piece: usize,
    ) -> Arc<Self> {
        let world = World::that_prepares();
        world.provider.far_away(each_way);
        world.provider.keep_to_plan(plan, still_counts);
        world
            .configure(json!({
                "providers": [{"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                               "password": "p", "connections": plan}],
                "settings": {"check_ahead": false, "slow_copy_sec": 10},
            }))
            .await;
        let mut house = Self {
            world,
            plan,
            id: String::new(),
            film,
            piece,
        };
        let nzb = house.post("film", &house.film, piece);
        let made = house.prepare("film", &nzb).await;
        assert_eq!(made.status, 200, "plan {plan}: {}", made.json());
        made.json()["fileId"]
            .as_str()
            .expect("an id")
            .clone_into(&mut house.id);
        Arc::new(house)
    }

    fn provider(&self) -> &Provider {
        &self.world.provider
    }

    /// Posts a film in pieces named `<name>-<number>@x`, and gives its NZB in base64.
    fn post(&self, name: &str, film: &[u8], piece: usize) -> String {
        let posted = self.provider().post(&format!("{name}-"), film, piece);
        let of = posted.items.len();
        let mut nzb = format!("<nzb><file subject='\"{name}.2024.mkv\" yEnc (1/{of})'><segments>");
        for (i, piece) in posted.items.iter().enumerate() {
            // An NZB counts the encoded bytes, more than the piece has.
            let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
            write!(
                nzb,
                "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
            )
            .expect("text");
        }
        nzb += "</segments></file></nzb>";
        base64::engine::general_purpose::STANDARD.encode(nzb)
    }

    async fn prepare(&self, key: &str, nzb: &str) -> Answer {
        let asked = json!({"jobId": key, "key": key, "lane": "blocking", "release": {"title": "Film.2024"}, "nzb": nzb});
        self.world.post("/v1/prepare", &asked).await
    }

    /// Another film, which wants every connection it can get for a while.
    fn other(&self) -> String {
        let pieces = (self.plan * 40).min(750);
        let nzb = self.post("other", &FILM[..pieces * 1000], 1000);
        for i in 0..pieces {
            self.provider()
                .fault(&format!("other-{i}@x"), Fault::Late(LATE));
        }
        nzb
    }

    /// Prepares it, again and again, until told to stop. Says how often it did.
    fn keep_preparing(
        self: &Arc<Self>,
        name: &str,
        nzb: &str,
        stop: &Arc<AtomicBool>,
    ) -> tokio::task::JoinHandle<usize> {
        let (house, stop) = (Arc::clone(self), Arc::clone(stop));
        let (name, nzb) = (name.to_owned(), nzb.to_owned());
        tokio::spawn(async move {
            for n in 0.. {
                if stop.load(SeqCst) {
                    return n;
                }
                let made = house.prepare(&format!("{name}-{n}"), &nzb).await;
                assert_eq!(made.status, 200, "plan {}: {}", house.plan, made.json());
            }
            0
        })
    }

    /// Waits until another film's Prepare is under way: it has a row of its own then.
    async fn another_is_prepared(&self) {
        let wait = async {
            loop {
                let live = self.world.ask("GET", "/v1/live", "", "").await.json();
                let rows = live["copies"].as_array().cloned().unwrap_or_default();
                if rows.iter().any(|row| row["id"] != *self.id) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        };
        let came = tokio::time::timeout(Duration::from_secs(15), wait).await;
        assert!(
            came.is_ok(),
            "plan {}: no Prepare of another film",
            self.plan
        );
    }

    /// Reads these pieces, and says how long it took.
    async fn read(&self, from: usize, pieces: usize) -> Duration {
        let bytes = from * self.piece..(from + pieces) * self.piece;
        let started = Instant::now();
        let range = format!("{}-{}", bytes.start, bytes.end - 1);
        let id = format!("{}?biome=tv", self.id);
        let got = self.world.part(&id, &range).await;
        let took = started.elapsed();
        let plan = self.plan;
        assert_eq!(
            got.status,
            206,
            "plan {plan}, after {took:?}: {}",
            got.json()
        );
        same(
            &got.body,
            &self.film[bytes],
            &format!("plan {plan}, from piece {from}"),
        );
        took
    }

    /// Jumps to a part nothing was read of.
    async fn jump(&self, to: usize) -> Duration {
        self.read(to * JUMP, JUMP).await
    }

    /// Gives the program the time to close what a Prepare left over. That it does is
    /// `after_a_prepare_few_stay_open_and_the_film_starts_on_them`'s to say. It waits for the last of them: one that is
    /// still to be closed would pass for a healthy one that is lost later.
    async fn settle(&self) {
        within(Duration::from_secs(3), || {
            self.provider().numbers().len() <= SPARE
        })
        .await;
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Dies {
    All,
    /// The older half: the program gives work to the oldest ones first.
    Half,
}

impl Dies {
    fn now(self, house: &House) {
        let open = house.provider().numbers();
        let dead = match self {
            Self::All => &open[..],
            Self::Half => &open[..open.len().div_ceil(2)],
        };
        house.provider().fell(dead);
    }
}

/// Jumps right after connections without work died, over and over.
async fn jumps_after_deaths(plan: usize, dies: Dies, still_counts: Duration, preparing: bool) {
    let house = House::new(plan, still_counts).await;
    let provider = house.provider();
    let other = house.other();
    let mut tries = Tries {
        one_will_do: preparing,
        ..Tries::default()
    };
    let pieces = if preparing { SHORT_JUMP } else { JUMP };
    for n in 0..Tries::MOST {
        house.settle().await;
        let healthy = house.jump(1 + 2 * n).await;
        tokio::time::sleep(PAUSE).await;
        let open = provider.numbers().len();
        dies.now(&house);
        let stop = Arc::<AtomicBool>::default();
        let prepares =
            preparing.then(|| house.keep_preparing(&format!("other-{n}"), &other, &stop));
        if preparing {
            house.another_is_prepared().await;
        }
        let jump = house.read((2 + 2 * n) * JUMP, pieces).await;
        stop.store(true, SeqCst);
        if let Some(prepares) = prepares {
            prepares.await.expect("every Prepare ends well");
        }
        // From 10 connections up a place is kept free. Below that there is one when not all are open.
        let place = plan >= 10 || open < plan || dies == Dies::Half;
        let bound = match (place, still_counts.is_zero()) {
            (true, _) => FAST,
            (false, true) => WAITED,
            (false, false) => REFUSED,
        };
        println!(
            "plan {plan}, {dies:?} of {open} died, counted {still_counts:?} more, preparing {preparing}: healthy \
             {healthy:?}, jump {jump:?} of at most {bound:?}, refused {}",
            provider.refused()
        );
        assert!(jump < REFUSED, "plan {plan}: a freeze of {jump:?}");
        if let Some(won) = tries.count(jump, bound) {
            assert!(won, "plan {plan}: jumps are not in time: {tries:?}");
            break;
        }
        let over = within(Duration::from_secs(15), || provider.forgot_the_dead()).await;
        assert!(over, "plan {plan}: the dead ones are never closed");
    }
    assert!(provider.most() <= plan, "plan {plan}: {}", provider.most());
}

/// Catches: a silent connection that is waited for 0.5 s although a place is free.
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_after_every_idle_connection_died() {
    each(PLANS, |plan| {
        jumps_after_deaths(plan, Dies::All, Duration::ZERO, false)
    })
    .await;
}

/// Catches: no place left that the provider gives at once, so that the jump waits until it forgets the dead ones (1 s).
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_after_every_idle_connection_died_and_the_provider_still_counts_them() {
    each(PLANS, |plan| {
        jumps_after_deaths(plan, Dies::All, STILL_COUNTS, false)
    })
    .await;
}

/// Catches: a Prepare that takes the free places, or the healthy connections, before the one who waits.
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_after_every_idle_connection_died_while_another_film_is_prepared() {
    each(PLANS, |plan| {
        jumps_after_deaths(plan, Dies::All, Duration::ZERO, true)
    })
    .await;
}

/// The most existence questions one connection is asked at once: `stat_inflight`.
const QUESTIONS: usize = 10;

/// All that a Prepare asked of the dead connections is asked again of the one new connection there is place for. Catches:
/// a piece of the film that waits there behind all of it (about 100 questions). It is counted, not timed; a machine that
/// halts may spoil one try.
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_after_deaths_waits_behind_few_questions_of_another_film() {
    let house = House::new(10, Duration::ZERO).await;
    let provider = house.provider();
    let other = house.other();
    let mut most = Vec::new();
    for n in 0..TRIES {
        house.settle().await;
        house.jump(1 + 2 * n).await;
        tokio::time::sleep(PAUSE).await;
        Dies::All.now(&house);
        let stop = Arc::<AtomicBool>::default();
        let prepares = house.keep_preparing(&format!("other-{n}"), &other, &stop);
        house.another_is_prepared().await;
        let before = provider.asked().len();
        house.read((2 + 2 * n) * JUMP, SHORT_JUMP).await;
        let asked = provider.asked().split_off(before);
        stop.store(true, SeqCst);
        prepares.await.expect("every Prepare ends well");
        let of_film = |a: &String| a.starts_with("BODY film-");
        let first = asked.iter().position(of_film).expect("the jump's first");
        let last = asked.iter().rposition(of_film).expect("the jump's last");
        let gaps = asked[first..=last].split(of_film).map(<[_]>::len);
        most.push(gaps.max().unwrap_or(0));
        let over = within(Duration::from_secs(15), || provider.forgot_the_dead()).await;
        assert!(over, "the dead ones are never closed");
    }
    println!("questions between one piece of a jump and the next, at most: {most:?}");
    let many = most.iter().filter(|&&n| n > 4 * QUESTIONS).count();
    assert!(
        many <= 1,
        "so many questions went before a piece of the film: {most:?}"
    );
}

/// Half of one connection is none: from 4 up. Catches: a silent connection that is waited for 0.5 s although another one
/// answers.
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_after_half_the_idle_connections_died() {
    each(PLANS.into_iter().skip(1), |plan| {
        jumps_after_deaths(plan, Dies::Half, Duration::ZERO, false)
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_after_half_the_idle_connections_died_and_the_provider_still_counts_them() {
    each(PLANS.into_iter().skip(1), |plan| {
        jumps_after_deaths(plan, Dies::Half, STILL_COUNTS, false)
    })
    .await;
}

/// The Prepare is often the first to ask a dead one, and the jump then finds a healthy one: green from the start, and it
/// has to stay so.
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_after_half_the_idle_connections_died_while_another_film_is_prepared() {
    each(PLANS.into_iter().skip(1), |plan| {
        jumps_after_deaths(plan, Dies::Half, Duration::ZERO, true)
    })
    .await;
}

/// The other side's connections are counted, and those it closed for 300 ms more. Who asks for one too many is refused,
/// and that is never anybody's error.
#[tokio::test(flavor = "multi_thread")]
async fn the_plan_is_never_passed() {
    each(PLANS, |plan| async move {
        let house = House::new(plan, Duration::from_millis(300)).await;
        let provider = house.provider();
        let other = house.other();
        // A film's id is its key's, so the second film is the same video under another one.
        let second = house.post("second", &house.film, PIECE);
        let second = house.prepare("second", &second).await.json();
        let second = format!("/v1/stream/{}", second["fileId"].as_str().expect("an id"));
        let check = |when: &str| {
            println!(
                "plan {plan}, {when}: at most {}, refused {}",
                provider.most(),
                provider.refused()
            );
            assert!(
                provider.most() <= plan,
                "plan {plan}, {when}: {} at once",
                provider.most()
            );
        };
        let made = house.prepare("alone", &other).await;
        assert_eq!(made.status, 200, "plan {plan}: {}", made.json());
        check("a Prepare");

        // While it counts the dead ones the provider refuses. One try for each place of the plan at once, and then one
        // now and then, are no storm.
        for (n, (dies, when)) in [
            (Dies::All, "a jump after all died"),
            (Dies::Half, "a jump after half died"),
        ]
        .into_iter()
        .enumerate()
        {
            house.jump(1 + 2 * n).await;
            tokio::time::sleep(PAUSE).await;
            let refused = provider.refused();
            dies.now(&house);
            house.jump(2 + 2 * n).await;
            check(when);
            let over = within(Duration::from_secs(15), || provider.forgot_the_dead()).await;
            assert!(over, "plan {plan}: the dead ones are never closed");
            check(when);
            let refused = provider.refused() - refused;
            assert!(
                refused <= plan + 20,
                "plan {plan}, {when}: refused {refused} times"
            );
        }

        let stop = Arc::<AtomicBool>::default();
        let prepares = house.keep_preparing("beside a jump", &other, &stop);
        house.another_is_prepared().await;
        house.jump(5).await;
        house.jump(6).await;
        check("a jump while a Prepare runs");

        let head = format!("Range: bytes=0-{}\r\n", 5 * JUMP * PIECE - 1);
        let (_, film) = tokio::join!(
            house.read(7 * JUMP, 5 * JUMP),
            house.world.ask("GET", &second, &head, "")
        );
        let want = &house.film[..5 * JUMP * PIECE];
        same(&film.body, want, &format!("plan {plan}, film two"));
        stop.store(true, SeqCst);
        prepares.await.expect("every Prepare ends well");
        check("two films and a Prepare");
    })
    .await;
}

const SMALL: usize = 1000;
/// Small pieces, many of them, each late: the film comes only as fast as its connections bring it.
async fn slow_film(plan: usize) -> Arc<House> {
    let film = FILM[..7500 * SMALL].to_vec();
    let house = House::with(plan, Duration::ZERO, NEAR, film, SMALL).await;
    for i in 0..7500 {
        (house.provider()).fault(&format!("film-{i}@x"), Fault::Late(2 * LATE));
    }
    house
}

/// The player takes all it gets, so each time it waits is one between two pieces from the provider. Catches: a Prepare
/// whose questions all stand before the film's in line, or that takes the film's connections: the film then stands still
/// for most of a Prepare, 200 ms and more, in every try.
#[tokio::test(flavor = "multi_thread")]
async fn a_film_plays_on_while_another_is_prepared() {
    each(PLANS, |plan| async move {
        let house = slow_film(plan).await;
        let other = house.other();
        let mut longest = Vec::new();
        for n in 0..TRIES {
            // Each try has its own part of the film: nothing of it is in the cache.
            let from = 100 + n * 1850;
            let range = format!(
                "Range: bytes={}-{}\r\n",
                from * SMALL,
                (from + 1800) * SMALL - 1
            );
            let path = format!("/v1/stream/{}?biome=tv", house.id);
            let mut player = house.world.open("GET", &path, &range, "").await;
            let mut buf = vec![0; 1 << 16];
            let mut got = 0;
            while got < 100 * SMALL {
                got += player.read(&mut buf).await.expect("the film");
            }
            let stop = Arc::<AtomicBool>::default();
            // On a large plan one alone is over too soon.
            let prepares: Vec<_> = (0..if plan < 20 { 1 } else { 3 })
                .map(|m| house.keep_preparing(&format!("other-{n}-{m}"), &other, &stop))
                .collect();
            house.another_is_prepared().await;
            let started = Instant::now();
            let mut last = started;
            let mut gap = Duration::ZERO;
            while started.elapsed() < Duration::from_millis(800) {
                let more = player.read(&mut buf).await.expect("the film");
                gap = gap.max(last.elapsed());
                last = Instant::now();
                if more == 0 {
                    break;
                }
                got += more;
            }
            let measured = started.elapsed();
            stop.store(true, SeqCst);
            let mut done = 0;
            for prepares in prepares {
                done += prepares.await.expect("every Prepare ends well");
            }
            drop(player);
            println!(
                "plan {plan}: longest wait {gap:?} in {measured:?}, {got} bytes, {done} Prepares"
            );
            longest.push(gap);
            if gap < Duration::from_millis(100) {
                break;
            }
        }
        assert!(
            longest.iter().any(|&gap| gap < Duration::from_millis(100)),
            "plan {plan}: the film stood still in every try: {longest:?}"
        );
        assert!(house.provider().most() <= plan, "plan {plan}");
    })
    .await;
}

/// The provider greets nobody while the film starts, so a start that needs a new login waits out that login's own 10 s.
async fn starts_without_a_login(house: &House, to: usize) {
    let (plan, provider) = (house.plan, house.provider());
    provider.shut_doors(true);
    let start = tokio::time::timeout(Duration::from_secs(8), house.jump(to)).await;
    provider.shut_doors(false);
    assert!(start.is_ok(), "plan {plan}: the start waits for a login");
}

/// Catches: connections of a Prepare that stay open without work, each of which can die.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_prepare_few_stay_open_and_the_film_starts_on_them() {
    each(PLANS, |plan| async move {
        let house = House::new(plan, Duration::from_millis(300)).await;
        let provider = house.provider();
        let other = house.other();
        let few = |when: &'static str, most: usize| async move {
            let fell = within(Duration::from_secs(5), || provider.numbers().len() <= most).await;
            let open = provider.numbers().len();
            println!("plan {plan}, {when}: {open} open");
            assert!(fell, "plan {plan}, {when}: {open} stay open");
            let min_open = (plan - free_places(plan)).min(most).min(9);
            assert!(
                open >= min_open, // of a plan of 10 one place stays free; playback keeps half the plan
                "plan {plan}, {when}: only {open} are left"
            );
        };
        let made = house.prepare("other", &other).await;
        assert_eq!(made.status, 200, "plan {plan}: {}", made.json());
        few("after a Prepare", KEPT).await;
        starts_without_a_login(&house, 1).await;

        let last = (plan * 40).min(750) - 1;
        provider.fault(&format!("other-{last}@x"), Fault::Gone);
        let made = house.prepare("gone", &other).await;
        assert_eq!(made.status, 422, "plan {plan}: {}", made.json());
        // The film that started above is still open.
        few("after a Prepare that failed", playback_limit(plan)).await;
        starts_without_a_login(&house, 2).await;
        assert!(provider.most() <= plan, "plan {plan}");
    })
    .await;
}

/// Prepare takes all of the plan but the free places, together with a film that plays. Catches: a Prepare that is held
/// lower than that, and places that are not kept free.
#[tokio::test(flavor = "multi_thread")]
async fn a_prepare_and_a_film_leave_the_free_places() {
    each(PLANS, |plan| async move {
        let house = slow_film(plan).await;
        let provider = house.provider();
        let other = house.other();
        let all = plan - free_places(plan);
        let stop = Arc::<AtomicBool>::default();
        let prepares = [0, 1, 2].map(|n| house.keep_preparing(&format!("{n}"), &other, &stop));
        house.read(100, 1000).await;
        let reached = within(Duration::from_secs(10), || provider.most() >= all).await;
        stop.store(true, SeqCst);
        for prepares in prepares {
            prepares.await.expect("every Prepare ends well");
        }
        let most = provider.most();
        println!("plan {plan}: {most} at once");
        assert!(reached, "plan {plan}: only {most} of {all} were used");
        assert!(most <= all, "plan {plan}: {most} at once, of {all}");
    })
    .await;
}

/// Catches: a film that opens a connection for each piece it reads ahead. A few more than the number are let pass: a
/// reader that really waits may open one.
#[tokio::test(flavor = "multi_thread")]
async fn a_film_alone_opens_a_part_of_a_large_plan() {
    each([100], |plan| async move {
        let house = slow_film(plan).await;
        house.settle().await;
        house.provider().most_from_now();
        house.read(100, 3000).await;
        let most = house.provider().most();
        println!("plan {plan}: a film alone has {most}");
        assert!(
            most <= playback_limit(plan) + 5,
            "plan {plan}: {most} for one film"
        );
    })
    .await;
}

/// The oldest connection tells the time only after 1.2 s, the others at once. On a plan of 1 there is no other one.
async fn one_is_late(plan: usize) -> (Arc<House>, usize) {
    let house = House::new(plan, Duration::ZERO).await;
    // Else a Prepare's end might close the very one.
    house.settle().await;
    house.jump(1).await;
    tokio::time::sleep(PAUSE).await;
    let late = house.provider().numbers()[0];
    (house.provider()).tell_time_late_on(late, Duration::from_millis(1200));
    (house, late)
}

/// Catches: a connection that is closed as soon as what was asked of it is asked elsewhere.
#[tokio::test(flavor = "multi_thread")]
async fn a_connection_that_is_slow_but_alive_is_not_closed() {
    each(PLANS.into_iter().skip(1), |plan| async move {
        let (house, late) = one_is_late(plan).await;
        let provider = house.provider();
        let told = provider.told_time(late);
        let open = || provider.numbers().contains(&late);
        house.jump(2).await;
        // It is asked with the jump, or by itself when it had no work for 10 s.
        let said = within(Duration::from_secs(20), || {
            provider.told_time(late) > told || !open()
        });
        assert!(said.await, "plan {plan}: it is never asked");
        assert!(open(), "plan {plan}: closed before it could answer");
        provider.tell_time_late(Duration::ZERO);
        house.jump(3).await;
        tokio::time::sleep(PAUSE).await;
        house.jump(4).await;
        assert!(open(), "plan {plan}: closed although it answered");
    })
    .await;
}

/// Catches: a late connection that is waited for 0.5 s although others are there.
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_does_not_wait_for_the_one_connection_that_is_late() {
    each(PLANS.into_iter().skip(1), |plan| async move {
        let (house, late) = one_is_late(plan).await;
        let mut tries = Tries::default();
        for n in 0..Tries::MOST {
            let told = house.provider().told_time(late);
            let jump = house.jump(2 + n).await;
            println!("plan {plan}: one late, jump {jump:?}");
            if let Some(won) = tries.count(jump, FAST) {
                assert!(won, "plan {plan}: jumps are not in time: {tries:?}");
                break;
            }
            // Its late answer is over before it is asked anew.
            within(Duration::from_secs(3), || {
                house.provider().told_time(late) > told
            })
            .await;
            tokio::time::sleep(PAUSE).await;
        }
    })
    .await;
}

/// The provider is 150 ms away, so each answer takes 300 ms. Four times that is waited for: all healthy ones answer in
/// time. Catches: a wait that is made for a provider nearby. Each piece is then asked twice, and new connections are made
/// in place of healthy ones.
#[tokio::test(flavor = "multi_thread")]
async fn a_healthy_provider_far_away_is_asked_once() {
    const READ: usize = 8;
    each(PLANS, |plan| async move {
        let film = FILM[..48 * PIECE].to_vec();
        let away = Duration::from_millis(150);
        let house = House::with(plan, Duration::ZERO, away, film, PIECE).await;
        let provider = house.provider();
        house.settle().await;
        let (before, logins) = (provider.numbers(), provider.logins());
        // The first pieces were read to prepare it.
        for from in [16, 24, 32, 40] {
            tokio::time::sleep(PAUSE).await;
            let took = house.read(from, READ).await;
            let asked: Vec<_> = (from..from + READ)
                .map(|i| provider.asks("BODY", &format!("film-{i}@x")))
                .collect();
            println!("plan {plan}, far away, from piece {from}: {took:?}, asked {asked:?}");
            assert!(
                asked.iter().sum::<usize>() <= READ + READ / 4,
                "plan {plan}: a storm of second asks: {asked:?}"
            );
        }
        let after = provider.numbers();
        let lost: Vec<_> = before.iter().filter(|n| !after.contains(n)).collect();
        assert!(
            lost.is_empty(),
            "plan {plan}: healthy ones closed: {lost:?}"
        );
        let new = provider.logins() - logins;
        let room = playback_limit(plan).saturating_sub(before.len());
        println!("plan {plan}, far away: {} open, {new} more", before.len());
        assert!(
            new <= room,
            "plan {plan}: {new} new logins, with room for {room}"
        );
    })
    .await;
}
