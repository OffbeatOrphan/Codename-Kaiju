//! The provider's connections are for whoever needs them: a Prepare lets go of those it opened for itself.

mod stream_world;

use std::fmt::Write as _;
use std::time::{Duration, Instant};

use base64::Engine as _;
use reactor::catalog::FileLookup as _;
use serde_json::{Value, json};
use stream_world::{Answer, Fault, World, read_some, same, until, video};
use tokio::io::AsyncReadExt as _;
use tokio::task::JoinSet;

/// Not smaller, for a Prepare reads the first 256 KB one piece after the other.
const PIECE: usize = 8 * 1024;
/// What stays open for the film's start.
const SPARE: usize = 12;
/// Upper cap on what playback opens by itself, all films together (half of a priority level's plan, up to this).
const PLAYBACK_MOST: usize = 50;

fn playback_limit(total: usize) -> usize {
    (total / 2).clamp(SPARE, PLAYBACK_MOST).min(total)
}

async fn world(plan: usize) -> World {
    world_of(&[plan], false).await
}

/// Several providers with these plans, on one level. All are the one stand-in, which counts the connections of all.
async fn world_of(plans: &[usize], check_ahead: bool) -> World {
    let world = World::new().await;
    let providers: Vec<_> = plans
        .iter()
        .enumerate()
        .map(|(i, plan)| {
            json!({"id": format!("p{i}"), "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                   "password": "p", "connections": plan})
        })
        .collect();
    world
        .configure(json!({ "providers": providers, "settings": {"check_ahead": check_ahead} }))
        .await;
    world
}

/// Posts a film of `pieces`, each answered `late` so that a Prepare opens many connections: its bytes, and what a Prepare
/// of it asks for.
fn posted(world: &World, name: &str, pieces: usize, late: Duration) -> (Vec<u8>, Value) {
    let mut film = video(pieces * PIECE);
    film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
    let posted = world.provider.post(name, &film, PIECE);
    let mut nzb = format!("<nzb><file subject='\"{name}.2024.mkv\" yEnc (1/{pieces})'><segments>");
    for (i, piece) in posted.items.iter().enumerate() {
        world.provider.fault(&piece.id, Fault::Late(late));
        let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
        write!(
            nzb,
            "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
        )
        .expect("text");
    }
    nzb += "</segments></file></nzb>";
    let asked = json!({"jobId": name, "key": name, "lane": "blocking", "release": {"title": format!("{name}.2024")},
                       "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)});
    (film, asked)
}

/// How many of a plan's connections are opened while none died: the rest are its free places.
fn usable(plan: usize) -> usize {
    match plan {
        1 | 4 => plan,
        10 => 9,
        20 => 18,
        50 => 45,
        100 => 95,
        _ => panic!("say how many for {plan}"),
    }
}

/// A small plan needs quicker answers to be done in time.
fn late(plan: usize) -> Duration {
    Duration::from_millis(plan.min(20) as u64)
}

async fn prepare(world: &World, asked: &Value) -> Answer {
    let said = world.post("/v1/prepare", asked).await;
    assert_eq!(said.status, 200, "{}", said.json());
    said
}

/// No more than `most` are open soon, and it stays so.
async fn goes_down_to(world: &World, most: usize) {
    until("the spare connections are closed", || {
        world.provider.open() <= most
    })
    .await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(world.provider.open() <= most, "{}", world.provider.open());
}

/// Runs `check` for each plan, all at the same time: each has its own world.
async fn each_plan<F: Future<Output = ()> + Send + 'static>(check: impl Fn(usize) -> F) {
    let mut plans = JoinSet::new();
    for plan in [1, 4, 10, 20, 100] {
        plans.spawn(check(plan));
    }
    while let Some(done) = plans.join_next().await {
        done.expect("a plan's check");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_prepare_its_spare_connections_are_closed() {
    each_plan(|plan| async move {
        let world = world(plan).await;
        let (film, asked) = posted(&world, "one", 600, late(plan));
        let said = prepare(&world, &asked).await.json();
        let provider = &world.provider;
        assert_eq!(provider.peak(), usable(plan), "a Prepare takes what it can");
        goes_down_to(&world, usable(plan).min(SPARE)).await;
        assert_eq!(provider.open(), usable(plan).min(SPARE), "plan {plan}");

        // The film's start finds its connections open.
        let logins = provider.logins();
        let id = said["fileId"].as_str().expect("a file");
        world.add((*world.app.catalog.file(id).expect("in the catalog")).clone());
        let got = world.part(id, &format!("0-{}", 12 * PIECE - 1)).await;
        assert_eq!(got.status, 206, "plan {plan}: {}", got.json());
        same(&got.body, &film[..12 * PIECE], "the film's start");
        assert_eq!(provider.logins(), logins, "plan {plan}: it had to log in");
        assert!(provider.peak() <= plan, "plan {plan}: {}", provider.peak());
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_refused_prepare_too() {
    each_plan(|plan| async move {
        let world = world(plan).await;
        let (_, asked) = posted(&world, "gone", 600, late(plan));
        for piece in 300..600 {
            world
                .provider
                .fault(&format!("gone{piece}@x"), Fault::GoneHeld);
        }
        // It is refused only once there are spare connections, whichever piece is asked for first.
        world.provider.hold(true);
        let open = async {
            until("there are spare connections", || {
                world.provider.peak() >= usable(plan).min(SPARE + 1)
            })
            .await;
            world.provider.hold(false);
        };
        let (said, ()) = tokio::join!(world.post("/v1/prepare", &asked), open);
        let missing = (422, "missing_articles".to_owned(), true);
        assert_eq!(said.reason(), missing, "plan {plan}");
        goes_down_to(&world, usable(plan).min(SPARE)).await;
        assert!(world.provider.peak() <= plan, "plan {plan}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_cancelled_prepare_too() {
    each_plan(|plan| async move {
        let world = world(plan).await;
        // So late that its connections are still at work when the first look comes.
        let (_, asked) = posted(&world, "one", 600, Duration::from_millis(600));
        let cancel = async {
            until("all are open", || world.provider.open() == usable(plan)).await;
            tokio::time::sleep(Duration::from_millis(200)).await; // and most have logged in
            world.ask("DELETE", "/v1/jobs/one", "", "").await
        };
        let (said, cancelled) = tokio::join!(world.post("/v1/prepare", &asked), cancel);
        assert_eq!((said.status, cancelled.status), (409, 204), "plan {plan}");
        goes_down_to(&world, usable(plan).min(SPARE)).await;
        assert!(world.provider.peak() <= plan, "plan {plan}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prepare_soon_after_another_finds_the_connections_open() {
    let world = world(100).await;
    // Posted before, for on a busy machine that takes long enough to make the pause between two too long.
    let films: Vec<_> = (0..5)
        .map(|n| posted(&world, &format!("n{n}-"), 600, late(100)).1)
        .collect();
    let (mut before, mut logins) = (0, Vec::new());
    for asked in &films {
        prepare(&world, asked).await;
        let now = world.provider.logins();
        logins.push(now - before);
        before = now;
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    println!("logins of each Prepare: {logins:?}");
    // Closed once, 83 are opened anew. A request that is given up while its connection logs in costs one.
    let more: usize = logins[1..].iter().sum();
    assert!(more < 40, "{more} new logins: they were closed");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prepare_that_begins_as_the_spare_ones_close_goes_well() {
    let mut worlds = JoinSet::new();
    for first in 0..5 {
        worlds.spawn(async move {
            let world = world(20).await;
            for n in 0..3 {
                let name = format!("n{n}-");
                let (_, asked) = posted(&world, &name, 200, Duration::from_millis(5));
                prepare(&world, &asked).await;
                // Around the pause of one second, a little before to a little after.
                tokio::time::sleep(Duration::from_millis(990 + 2 * (first * 3 + n))).await;
            }
            let peak = world.provider.peak();
            assert!(peak <= 20, "{peak}");
        });
    }
    while let Some(done) = worlds.join_next().await {
        done.expect("a world's Prepares");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn several_providers_share_the_numbers() {
    // All that is opened ahead of need: each plan but its free places.
    for (plans, all) in [
        (&[50, 50][..], 90),
        (&[1, 100], 96),
        (&[3, 50, 7], 55),
        (&[4, 4], 8),
    ] {
        let world = world_of(plans, false).await;
        let (provider, client) = (&world.provider, world.app.usenet.client());
        for ask in [1, 25, 200] {
            client.prewarm(ask).await;
            assert_eq!(provider.open(), all.min(ask), "{plans:?}: asked for {ask}");
        }
        for keep in [25, SPARE] {
            assert_eq!(client.let_go_of_spare(keep), 0);
            goes_down_to(&world, all.min(keep)).await;
            assert_eq!(provider.open(), all.min(keep), "{plans:?}: kept {keep}");
        }
        assert_eq!(provider.peak(), all, "{plans:?}");
    }
}

/// Bigger pieces, for a film opens connections ahead of need only from 8 MB on.
const BIG: usize = 64 * 1024;

/// A film of `pieces` big pieces, each answered `late`.
fn big_film(world: &World, id: &str, pieces: usize, late: Duration) -> Vec<u8> {
    let film = video(pieces * BIG);
    world.film(id, &format!("{id}.mkv"), &film, BIG);
    for i in 0..pieces {
        let piece = format!("{id}-{i}@x");
        world.provider.fault(&piece, Fault::Late(late));
    }
    film
}

/// A player that reads the film from `piece` on, 3 MB a second, until this is dropped.
async fn player(world: &World, id: &str, piece: usize) -> JoinSet<()> {
    let head = format!("Range: bytes={}-\r\n", piece * BIG);
    let path = format!("/v1/stream/{id}?biome=tv");
    let mut stream = world.open("GET", &path, &head, "").await;
    let mut reading = JoinSet::new();
    reading.spawn(async move {
        let mut buf = vec![0; 1 << 16];
        while !matches!(stream.read(&mut buf).await, Ok(0) | Err(_)) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    reading
}

#[tokio::test(flavor = "multi_thread")]
async fn playback_by_itself_opens_no_more_than_its_share() {
    let mut cases = JoinSet::new();
    // Each opens half the plan, capped at 50; the last has two providers of one level sharing 50.
    for (plans, check_ahead) in [
        (&[4][..], false),
        (&[20], false),
        (&[50], false),
        (&[100], false),
        (&[100], true),
        (&[50, 50], false),
    ] {
        cases.spawn(async move {
            let world = world_of(plans, check_ahead).await;
            for id in ["a", "b"] {
                big_film(&world, id, 400, Duration::from_millis(150));
            }
            let provider = &world.provider;
            let first = player(&world, "a", 0).await;
            tokio::time::sleep(Duration::from_secs(3)).await;
            let alone = provider.peak();
            let second = player(&world, "b", 0).await;
            tokio::time::sleep(Duration::from_secs(3)).await;
            let both = provider.peak();
            println!(
                "plans {plans:?}, check ahead {check_ahead}: {alone} alone, {both} with another"
            );
            drop((first, second));
            // On a busy machine a reader comes to wait. All second asks for late pieces open 2 more at most, and a first ask
            // that a reader waits for never makes do: it opens its own.
            let total: usize = plans.iter().sum();
            let limit = playback_limit(total);
            let usable: usize = plans.iter().map(|&plan| usable(plan)).sum();
            let some = usable.min(limit)..=usable.min(limit + 5);
            // Two films at 150 ms latency keep ~15 pieces in flight; when `limit` is smaller (plan 20 -> 12),
            // the second film's waiting reader intentionally opens up to `usable` instead of waiting behind the first.
            let both_ok = if limit >= 20 {
                some.contains(&both)
            } else {
                (usable.min(limit)..=usable).contains(&both)
            };
            assert!(
                some.contains(&alone) && both_ok,
                "plans {plans:?}, check ahead {check_ahead}: alone {alone}, both {both}, expected {some:?}"
            );
        });
    }
    while let Some(done) = cases.join_next().await {
        done.expect("a plan's films");
    }
}

/// How long a jump takes: four big pieces from `piece` on.
async fn jump(world: &World, id: &str, film: &[u8], piece: usize) -> Duration {
    jump_over(world, id, film, piece, 4).await
}

/// The same with this many pieces.
async fn jump_over(world: &World, id: &str, film: &[u8], piece: usize, pieces: usize) -> Duration {
    let (from, to) = (piece * BIG, (piece + pieces) * BIG);
    let started = Instant::now();
    let id = format!("{id}?biome=tv");
    let got = world.part(&id, &format!("{from}-{}", to - 1)).await;
    let took = started.elapsed();
    assert_eq!(got.status, 206, "after {took:?}: {}", got.json());
    same(&got.body, &film[from..to], "the jump");
    took
}

/// Far longer than a jump may take, so that one that waited for such a piece is told from one that did not.
const BUSY: Duration = Duration::from_secs(8);

/// A film that keeps all of playback's connections busy, for its first 300 pieces take [`BUSY`] each.
async fn all_busy(plan: usize) -> (World, Vec<u8>, JoinSet<()>) {
    let world = world(plan).await;
    let film = big_film(&world, "a", 400, Duration::from_millis(20));
    for piece in 0..300 {
        let piece = format!("a-{piece}@x");
        world.provider.fault(&piece, Fault::Late(BUSY));
    }
    let reading = player(&world, "a", 0).await;
    until("all are open", || world.provider.open() == PLAYBACK_MOST).await;
    until("all are busy", || {
        world.provider.asks("BODY", "a-") >= PLAYBACK_MOST
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    (world, film, reading)
}

/// A reader that waits for a piece asks for it a second time after 0.5 s, on a connection of its own. That hides that the
/// first one waited, so a jump has to be done before.
const NOT_WAITED: Duration = Duration::from_millis(450);

/// A slow one may be the machine's, but where the program makes a jump wait, all are slow: one fast one is enough. Each has
/// its own world, for the first jump leaves a free connection to the next.
#[tokio::test(flavor = "multi_thread")]
async fn a_jump_does_not_wait_while_all_50_are_busy() {
    let mut tries = Vec::new();
    while tries.len() < 4 && !tries.iter().any(|&took| took < NOT_WAITED) {
        let (world, film, _reading) = all_busy(100).await;
        tries.push(jump(&world, "a", &film, 350).await);
    }
    println!("all busy: {tries:?}");
    assert!(tries.iter().any(|&took| took < NOT_WAITED), "{tries:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_does_not_freeze_when_all_50_died() {
    let world = world(100).await;
    let film = big_film(&world, "a", 400, Duration::from_millis(20));
    jump(&world, "a", &film, 0).await;
    world.app.usenet.client().prewarm(PLAYBACK_MOST).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    world.provider.die();
    let took = jump(&world, "a", &film, 350).await;
    println!("all dead: {took:?}");
    assert!(took < Duration::from_millis(2500), "{took:?}");
}

/// A jump that finds all 50 busy may open one more. How many come of ten in a row, each given up for the next?
#[tokio::test(flavor = "multi_thread")]
async fn ten_quick_jumps_open_one_more_each_at_most() {
    let (world, _, _reading) = all_busy(100).await;
    for n in 0..10 {
        let head = format!("Range: bytes={}-\r\n", (300 + 10 * n) * BIG);
        let mut stream = world.open("GET", "/v1/stream/a", &head, "").await;
        let got = read_some(&mut stream, BIG).await;
        assert!(got.starts_with(b"HTTP/1.1 206"), "jump {n} was refused");
        assert!(got.len() > BIG, "jump {n} got {} bytes", got.len());
    }
    let peak = world.provider.peak();
    println!("ten quick jumps: {peak} at most");
    assert!(peak <= PLAYBACK_MOST + 10, "{peak}");
}

#[tokio::test(flavor = "multi_thread")]
async fn connections_that_died_before_the_spare_ones_closed_do_not_all_come_back() {
    let world = world(100).await;
    let film = big_film(&world, "a", 400, Duration::from_millis(20));
    jump(&world, "a", &film, 0).await; // the film is open from now on
    world.app.usenet.client().prewarm(100).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    world.provider.die_up_to(60);
    jump(&world, "a", &film, 350).await;
    let (_, asked) = posted(&world, "two", 600, late(100));
    prepare(&world, &asked).await;
    goes_down_to_alive(&world, PLAYBACK_MOST).await;
}

/// A film that is open keeps what playback may use (half the plan, capped at 50), and without one the film's start is all there is to keep.
#[tokio::test(flavor = "multi_thread")]
async fn a_prepare_leaves_an_open_film_its_connections() {
    let check = async |plan: usize, watched: bool, stay: usize| {
        let world = world(plan).await;
        let film = big_film(&world, "a", 400, Duration::from_millis(20));
        if watched {
            jump(&world, "a", &film, 0).await; // the film is open from now on
        }
        let (_, asked) = posted(&world, "two", 600, late(plan));
        prepare(&world, &asked).await;
        let peak = world.provider.peak();
        assert!(peak > stay, "plan {plan}: the Prepare opened only {peak}");
        goes_down_to(&world, stay).await;
        let open = world.provider.open();
        println!("plan {plan}, a film is open {watched}: {open} stay");
        assert_eq!(open, stay, "plan {plan}, a film is open: {watched}");
    };
    tokio::join!(
        check(100, true, PLAYBACK_MOST),
        check(100, false, SPARE),
        check(20, true, playback_limit(20)),
        check(50, true, playback_limit(50)),
    );
}

/// The dead ones are not counted: the provider sees them close later.
async fn goes_down_to_alive(world: &World, most: usize) {
    until("the spare connections are closed", || {
        world.provider.alive() <= most
    })
    .await;
    // Some were being opened then, and are closed at one of the next looks, a second apart. The dead are replaced every
    // second while a film is open.
    let mut alive = Vec::new();
    for _ in 0..24 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        alive.push(world.provider.alive());
    }
    println!("alive, every 250 ms: {alive:?}");
    assert!(alive[12..].iter().all(|&n| n <= most), "{alive:?}");
}

/// The provider takes new connections but greets none, and twelve are open and healthy: a start and a jump go over those at
/// once. Only a jump beside another player tells whether it waited, for that one keeps all twelve at work: it took 0.15 to
/// 0.25 s, and 0.52 to 0.56 s where it waited. The film is so long that the player's reading ahead does not end meanwhile,
/// which would end the waiting too. How long the whole start takes is the same either way, so that is not looked at.
#[tokio::test(flavor = "multi_thread")]
async fn a_start_does_not_wait_for_connections_that_are_not_greeted() {
    let (mut first, mut beside, mut alone) = (Vec::new(), Vec::new(), Vec::new());
    let fast = |tries: &[Duration]| tries.iter().filter(|&&took| took < NOT_WAITED).count();
    // A slow try may be the machine's, a fast one hardly the program's: two are enough.
    while beside.len() < 6 && fast(&beside) < 2 {
        let world = world(100).await;
        let film = big_film(&world, "a", 800, Duration::from_millis(20));
        world.app.usenet.client().prewarm(SPARE).await;
        world.provider.shut_doors(true);
        let started = Instant::now();
        let mut player = world.open("GET", "/v1/stream/a", "", "").await;
        let mut got = vec![0; 4 * SPARE * BIG];
        let start = player.read_exact(&mut got[..BIG]).await;
        start.expect("its first data");
        first.push(started.elapsed());
        player.read_exact(&mut got).await.expect("more of it");
        beside.push(jump(&world, "a", &film, 700).await);
        drop(player);
        alone.push(jump_over(&world, "a", &film, 750, 2 * SPARE).await);
    }
    println!("none greeted: first {first:?}, jump beside it {beside:?}, alone {alone:?}");
    let soon = Duration::from_millis(200);
    assert!(first.iter().any(|&took| took < soon), "{first:?}");
    assert!(fast(&beside) >= 2, "{beside:?}");
    assert!(fast(&alone) >= 1, "{alone:?}");
}

/// Catches: a reader whose pieces are late again and again, and who gets one more connection for each, until the plan
/// is full: what is read ahead took the one opened for the last late piece.
#[tokio::test(flavor = "multi_thread")]
async fn a_reader_with_many_late_pieces_opens_no_more_and_more() {
    let mut cases = JoinSet::new();
    for (each, late) in [(3, 900), (5, 1200), (10, 1500)] {
        cases.spawn(async move {
            let world = world(100).await;
            let pieces = 2000;
            big_film(&world, "a", pieces, Duration::from_millis(100));
            for i in (0..pieces).step_by(each) {
                let late = Fault::Late(Duration::from_millis(late));
                world.provider.fault(&format!("a-{i}@x"), late);
            }
            // As fast as it goes: whatever is read ahead keeps every connection busy.
            let mut stream = world.open("GET", "/v1/stream/a", "", "").await;
            let mut got = 0;
            let reading = async {
                let mut buf = vec![0; 1 << 16];
                while let Ok(n @ 1..) = stream.read(&mut buf).await {
                    got += n;
                }
            };
            let _ = tokio::time::timeout(Duration::from_secs(6), reading).await;
            let peak = world.provider.peak();
            println!(
                "one in {each} is {late} ms late: {} MB in 6 s, {peak} connections",
                got >> 20
            );
            (each, peak)
        });
    }
    for (each, peak) in cases.join_all().await {
        assert!(
            // Besides the 2 second asks, the first ask of a reader that waits may open one.
            (PLAYBACK_MOST..=PLAYBACK_MOST + 5).contains(&peak),
            "one in {each} is late: {peak}"
        );
    }
}
