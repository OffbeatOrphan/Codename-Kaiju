//! `/v1/check/{fileId}`: every piece of the copy that would play is asked for before a press, behind everything else.

mod stream_world;

use std::collections::HashMap;
use std::fmt::Write as _;
use std::time::{Duration, Instant};

use base64::Engine as _;
use reactor::check_ahead::AT_ONCE;
use reactor::types::Timings;
use serde_json::{Value, json};
use stream_world::{Fault, World, read_some, until, video};
use tokio::io::AsyncReadExt as _;

const PIECE: usize = 8 * 1024;
/// What stays open after a Prepare, and playback's half of a plan of 100.
const SPARE: usize = 12;
const HALF: usize = 50;
/// Held alone by a test that measures: the others would take its processor.
static TIMED: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

async fn configure(world: &World, connections: usize) {
    let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                          "password": "p", "connections": connections});
    let settings = json!({"check_ahead": true, "gate_threshold": 300, "slow_copy_sec": 10});
    world
        .configure(json!({"providers": [provider], "settings": settings}))
        .await;
}

async fn world(connections: usize) -> World {
    let world = World::new().await;
    configure(&world, connections).await;
    world
}

/// A film named `id`, each of its pieces answered as `fault` says.
fn film(world: &World, id: &str, pieces: usize, fault: Fault) {
    world.film(id, &format!("{id}.mkv"), &video(pieces * 100), 100);
    for i in 0..pieces {
        world.provider.fault(&format!("{id}-{i}@x"), fault);
    }
}

async fn begin(world: &World, id: &str) {
    let said = world.post(&format!("/v1/check/{id}"), &json!({})).await;
    assert_eq!(said.status, 204);
}

/// Ends the check. What it found.
async fn end(world: &World, id: &str) -> Value {
    let said = world
        .ask("DELETE", &format!("/v1/check/{id}"), "", "")
        .await;
    assert_eq!(said.status, 200);
    said.json()
}

/// What was asked with `verb` for pieces whose name starts with `id`, in the order it came.
fn asked(world: &World, verb: &str, id: &str) -> Vec<String> {
    let start = format!("{verb} {id}");
    let mut asked = world.provider.asked();
    asked.retain(|a| a.starts_with(&start));
    asked
}

/// The questions asked for pieces whose name starts with `id`: none is there twice.
fn once_each(world: &World, id: &str) -> usize {
    let mut stats = asked(world, "STAT", id);
    let all = stats.len();
    stats.sort();
    stats.dedup();
    assert_eq!(stats.len(), all, "a piece was asked for twice");
    all
}

/// A film's NZB, posted with `piece`-byte segments, as a Prepare asks for it. Includes a Matroska duration header so
/// Prepare reads only the start.
fn posted_sized(world: &World, name: &str, pieces: usize, piece: usize) -> Value {
    let len = pieces * piece;
    let mut film = vec![0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67];
    film.extend((1_u64 << 56 | (len - 17) as u64).to_be_bytes());
    film.extend([0x15, 0x49, 0xa9, 0x66, 0x8b, 0x44, 0x89, 0x88]);
    film.extend(5_400_000_f64.to_be_bytes());
    // Only the start is downloaded; the rest is checked with STAT only, so fill it cheaply.
    let head = (256 * 1024).min(len);
    if head > film.len() {
        film.extend(video(head - film.len()));
    }
    film.resize(len, 1);
    let posted = world.provider.post(name, &film, piece);
    let mut nzb = format!("<nzb><file subject='\"{name}.2024.mkv\" yEnc (1/{pieces})'><segments>");
    for (i, seg) in posted.items.iter().enumerate() {
        let (bytes, number, id) = (seg.size + 30, i + 1, &seg.id);
        write!(
            nzb,
            "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
        )
        .expect("text");
    }
    nzb += "</segments></file></nzb>";
    json!({"jobId": name, "key": name, "lane": "background", "release": {"title": format!("{name}.2024")},
           "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)})
}

/// A film's NZB, posted with `PIECE`-byte segments.
fn posted(world: &World, name: &str, pieces: usize) -> Value {
    posted_sized(world, name, pieces, PIECE)
}

#[tokio::test(flavor = "multi_thread")]
async fn every_piece_is_asked_for_once_and_none_is_downloaded() {
    let _beside_others = TIMED.read().await;
    let world = world(100).await;
    film(&world, "f", 2000, Fault::None);
    for gone in [7, 900, 901, 902, 1999] {
        world.provider.fault(&format!("f-{gone}@x"), Fault::Gone);
    }
    begin(&world, "f").await;
    until("every piece", || world.provider.asks("STAT", "f-") >= 2000).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(once_each(&world, "f-"), 2000);
    assert_eq!(world.provider.asks("BODY", ""), 0);
    let found = end(&world, "f").await;
    assert_eq!(
        (&found["of"], &found["missing"], &found["at"]),
        (&2000.into(), &5.into(), &"7 900-902 1999".into())
    );
    assert_eq!(
        (&found["pressed"], &found["left"]),
        (&false.into(), &0.into())
    );
}

#[tokio::test]
async fn an_unknown_file_and_one_not_checked_are_refused() {
    let _beside_others = TIMED.read().await;
    let world = world(4).await;
    let said = world.post("/v1/check/none", &json!({})).await;
    assert_eq!(said.reason(), (404, "unknown_file".to_owned(), false));
    film(&world, "f", 10, Fault::None);
    let said = world.ask("DELETE", "/v1/check/f", "", "").await;
    assert_eq!(said.reason(), (404, "not_checked".to_owned(), false));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_film_that_starts_takes_over_what_is_known() {
    /// 10 on each of playback's 12 connections.
    const UNDER_WAY: usize = 120;
    let _beside_others = TIMED.read().await;
    let world = world(20).await;
    film(&world, "f", 3000, Fault::Late(Duration::from_millis(5)));
    world.provider.fault("f-2@x", Fault::Gone);
    world.provider.fault("f-2990@x", Fault::Gone);
    begin(&world, "f").await;
    until("some answers", || world.provider.asks("STAT", "f-") >= 400).await;
    // One piece, or the player itself would read the rest of so small a film.
    let range = format!("Range: bytes={}-{}\r\n", 2000 * 100, 2000 * 100 + 99);
    let before = once_each(&world, "f-");
    // The player's second request is the same press.
    for _ in 0..2 {
        let said = world.ask("GET", "/v1/stream/f?biome=b", &range, "").await;
        assert_eq!(said.status, 206);
    }
    until("what comes next", || {
        world.provider.asks("STAT", "f-2500@") == 1
    })
    .await;
    assert_eq!(world.provider.asks("STAT", "f-1900@"), 0, "it is behind");
    until("the last one", || {
        world.provider.asks("STAT", "f-1999@") == 1
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Only a question that was under way at the press is asked again, once.
    let stats = asked(&world, "STAT", "f-");
    let mut turns = HashMap::<_, Vec<usize>>::new();
    for (turn, piece) in stats.iter().enumerate() {
        turns.entry(piece).or_default().push(turn);
    }
    turns.retain(|_, turns| turns.len() > 1);
    println!("{} of {} asked again", turns.len(), stats.len());
    assert!(turns.len() <= UNDER_WAY, "{} asked again", turns.len());
    for (piece, turns) in turns {
        assert_eq!(turns.len(), 2, "{piece} came at {turns:?}");
        assert!(turns[0] + UNDER_WAY >= before, "{piece} had its answer");
    }
    // And nothing is downloaded but what the player wants.
    let bodies = asked(&world, "BODY", "f-");
    assert!(bodies.iter().all(|b| b == "BODY f-2000@x"), "{bodies:?}");
    let found = end(&world, "f").await;
    assert_eq!(
        (&found["missing"], &found["before_press"], &found["at"]),
        (&2.into(), &1.into(), &"2 2990".into())
    );
    assert_eq!(found["pressed"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_the_gate_found_is_not_asked_for_again() {
    let _beside_others = TIMED.read().await;
    let world = World::that_prepares();
    configure(&world, 20).await;
    let asked = posted(&world, "one", 1000);
    let said = world.post("/v1/prepare", &asked).await;
    assert_eq!(said.status, 200, "{}", said.json());
    assert_eq!(once_each(&world, "one"), 300);
    let id = said.json()["fileId"].as_str().expect("a file").to_owned();
    begin(&world, &id).await;
    until("every piece", || world.provider.asks("STAT", "one") >= 1000).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(once_each(&world, "one"), 1000);
}

#[tokio::test(flavor = "multi_thread")]
async fn stopped_it_asks_no_more_and_gives_its_connections_back() {
    let _beside_others = TIMED.read().await;
    let world = world(100).await;
    film(&world, "f", 20_000, Fault::Late(Duration::from_millis(20)));
    begin(&world, "f").await;
    until("its connections", || world.provider.open() > SPARE).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(world.provider.peak() <= HALF, "{}", world.provider.peak());
    let found = end(&world, "f").await;
    assert!(found["left"].as_u64() > Some(0), "{found}");
    tokio::time::sleep(Duration::from_millis(400)).await;
    let asked = world.provider.asks("STAT", "f-");
    until("12 are left", || world.provider.open() == SPARE).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(world.provider.open(), SPARE);
    assert_eq!(world.provider.asks("STAT", "f-"), asked);

    // What is known is not lost with it.
    begin(&world, "f").await;
    until("it goes on", || {
        world.provider.asks("STAT", "f-") > asked + 50
    })
    .await;
    once_each(&world, "f-");
}

#[tokio::test(flavor = "multi_thread")]
async fn done_it_gives_its_connections_back_by_itself() {
    let _beside_others = TIMED.read().await;
    let world = world(100).await;
    film(&world, "f", 3000, Fault::Late(Duration::from_millis(20)));
    begin(&world, "f").await;
    until("its connections", || world.provider.open() > SPARE).await;
    until("every piece", || world.provider.asks("STAT", "f-") >= 3000).await;
    until("12 are left", || world.provider.open() == SPARE).await;
}

/// Runs a Prepare in `lane` beside a running check, or without one, on a plan of `plan` connections.
async fn prepare_beside(
    plan: usize,
    pieces: usize,
    piece: usize,
    check: bool,
    lane: &str,
) -> Timings {
    let world = world(plan).await;
    world.provider.far_away(Duration::from_millis(20));
    film(&world, "f", 30_000, Fault::None);
    let mut asked = posted_sized(&world, "one", pieces, piece);
    asked["lane"] = lane.into();
    // As many connections are open and logged in for both cases: only the check itself differs.
    let health = world.ask("GET", "/v1/health", "", "").await.json();
    let open =
        usize::try_from(health["pool"]["playback"].as_u64().expect("playback")).expect("a count");
    if check {
        begin(&world, "f").await;
        until("check logged in on all its connections", || {
            world.provider.alive() >= open
        })
        .await;
        let warmed = world.provider.asks("STAT", "f-");
        until("one full wave of questions after login", || {
            world.provider.asks("STAT", "f-") >= warmed + open * 10
        })
        .await;
    } else {
        world.app.usenet.client().prewarm(open).await;
        until("prewarmed connections logged in", || {
            world.provider.alive() >= open
        })
        .await;
    }
    let said = world.post("/v1/prepare", &asked).await;
    assert_eq!(said.status, 200, "{}", said.json());
    let body = said.json();
    let timings: Timings =
        serde_json::from_value(body["timings"].clone()).expect("prepare timings");
    let after = world.provider.asks("STAT", "f-");
    if check {
        // Check wire arrival order (`came`, before per-connection reply delays): once the second BODY arrives
        // (one full round trip into Prepare), any Forewatch question sent before Prepare began has already arrived,
        // and no further Forewatch questions may arrive while the Prepare runs.
        let log = world.provider.came();
        let second_body = log
            .iter()
            .position(|a| a == "BODY <one1@x>")
            .expect("second BODY of Prepare");
        let last_one = log
            .iter()
            .rposition(|a| a.starts_with("BODY <one") || a.starts_with("STAT <one"))
            .expect("last request of Prepare");
        assert!(second_body < last_one, "Prepare still running past BODY 1");
        let during_prepare = log[second_body..last_one]
            .iter()
            .filter(|a| a.starts_with("STAT <f-"))
            .count();
        assert_eq!(
            during_prepare, 0,
            "plan {plan} ({lane}): {during_prepare} Forewatch questions arrived while Prepare was under way"
        );
        until("it goes on", || {
            world.provider.asks("STAT", "f-") > after + 50
        })
        .await;
        let _ = end(&world, "f").await;
    }
    timings
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prepare_in_the_middle_is_no_later() {
    // A Prepare started beside a check must be ready within 0.1 s of running alone (excluding local NZB XML parsing).
    const NO_LATER_MS: u64 = 100;
    // 64 KiB segments for pressed timings mean HEAD (256 KiB) takes 4 sequential BODY trips rather than 32, so the
    // Gate and HEAD share the critical path instead of accumulating 32 trips of OS scheduling jitter.
    const PREPARE_PIECE: usize = 64 * 1024;
    let _alone = TIMED.write().await;
    // A Head start's Prepare stops new questions over a long (~1.3 s) 32-piece read without letting go of sent ones.
    let _ = prepare_beside(100, 600, PIECE, true, "background").await;
    // A pressed Prepare finishes no later across plan sizes (letting go of sent questions is proved by
    // `a_press_of_another_copy_lets_go_of_the_questions_under_way`).
    for (plan, pieces) in [(100, 300), (20, 120), (12, 120), (10, 120), (4, 120)] {
        let alone = prepare_beside(plan, pieces, PREPARE_PIECE, false, "blocking").await;
        let beside = prepare_beside(plan, pieces, PREPARE_PIECE, true, "blocking").await;
        let alone_ready = alone.total_ms.saturating_sub(alone.parse_ms);
        let beside_ready = beside.total_ms.saturating_sub(beside.parse_ms);
        println!(
            "plan {plan}: ready alone {alone_ready}ms beside {beside_ready}ms (gate {}ms/{}ms, archive {}ms/{}ms)",
            alone.gate_ms, beside.gate_ms, alone.archive_ms, beside.archive_ms
        );
        assert!(
            beside_ready <= alone_ready + NO_LATER_MS,
            "plan {plan}: {alone_ready}ms and {beside_ready}ms"
        );
    }
}

/// What the check does when the press comes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Check {
    Off,
    Runs,
    /// And one of the answers under way does not come, nor what stands behind it on its connection.
    OneSlow,
}

/// The way to the provider and back in the test of a press: long beside what the computer itself takes.
const TRIP: Duration = Duration::from_millis(100);

/// How long a press waits for the film's first bytes, on a plan of so many connections.
async fn press_beside(connections: usize, check: Check) -> Duration {
    const SLOW: usize = 900;
    let world = world(connections).await;
    world.provider.far_away(TRIP / 2);
    film(&world, "f", 30_000, Fault::None);
    let slow = format!("f-{SLOW}@x");
    if check == Check::OneSlow {
        world.provider.fault(&slow, Fault::Held);
        world.provider.hold(true);
    }
    if check == Check::Off {
        world.app.usenet.client().prewarm(SPARE).await;
    } else {
        begin(&world, "f").await;
        until("the slow one", || world.provider.asks("STAT", &slow) > 0).await;
        tokio::time::sleep(TRIP).await;
    }
    let since = Instant::now();
    let mut player = world
        .open("GET", "/v1/stream/f?biome=b", "Range: bytes=0-\r\n", "")
        .await;
    read_some(&mut player, 1).await;
    let first = since.elapsed();
    let mut more = Vec::new();
    while more.len() < 900 && matches!(player.read_buf(&mut more).await, Ok(1..)) {}
    println!(
        "plan {connections}, {check:?}: the first piece {first:?}, ten {:?}",
        since.elapsed()
    );
    world.provider.hold(false);
    first
}

#[tokio::test(flavor = "multi_thread")]
async fn a_press_while_it_runs_starts_as_soon() {
    let _alone = TIMED.write().await;
    let mut later = Vec::new();
    for connections in [100, 20, 4] {
        let alone = press_beside(connections, Check::Off).await;
        for check in [Check::Runs, Check::OneSlow] {
            let beside = press_beside(connections, check).await;
            // One trip for the answers under way, never two.
            if beside > alone + TRIP * 3 / 2 {
                later.push((connections, check, alone, beside));
            }
        }
    }
    assert!(later.is_empty(), "{later:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn beside_a_playing_film_few_are_under_way() {
    let _beside_others = TIMED.read().await;
    let world = world(100).await;
    film(&world, "g", 10, Fault::None);
    film(&world, "f", 3000, Fault::Held);
    let said = world
        .ask("GET", "/v1/stream/g?biome=b", "Range: bytes=0-9\r\n", "")
        .await;
    assert_eq!(said.status, 206);
    world.provider.hold(true);
    begin(&world, "f").await;
    until("the first", || world.provider.asks("STAT", "f-") > 0).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let most = world.provider.asks("STAT", "f-");
    assert!(most <= AT_ONCE, "{most} at once");
    world.provider.hold(false);
}

#[tokio::test(flavor = "multi_thread")]
async fn no_more_are_under_way_than_the_setting_and_the_connections_allow() {
    let _beside_others = TIMED.read().await;
    // A plan of one connection, with 10 questions on it.
    let set = async |world: &World, at_once: usize| {
        let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                              "password": "p", "connections": 1});
        let settings = json!({"check_ahead": true, "check_ahead_inflight": at_once});
        world
            .configure(json!({"providers": [provider], "settings": settings}))
            .await;
    };
    for (at_once, most) in [(4, 4), (8, 8), (1000, 10)] {
        let world = World::new().await;
        world.provider.far_away(Duration::from_millis(100));
        film(&world, "f", 30_000, Fault::None);
        set(&world, at_once).await;
        begin(&world, "f").await;
        // One or two are between an answer and the next question.
        until("as many as may be", || {
            world.provider.most_waiting("STAT") > most / 2
        })
        .await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let seen = world.provider.most_waiting("STAT");
        assert!(seen <= most, "set to {at_once}: {seen}");
        if at_once == 4 {
            // Changed while the check runs, it holds from then on.
            set(&world, 9).await;
            until("more at once", || world.provider.most_waiting("STAT") > 4).await;
        }
    }
}

/// Not a check of anything: says how long a whole film takes at a stand-in 100 ms away.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement"]
async fn how_long_a_whole_film_takes() {
    let _alone = TIMED.write().await;
    for plan in [100, 50, 20] {
        let world = world(plan).await;
        world.provider.far_away(Duration::from_millis(50));
        film(&world, "f", 15_000, Fault::None);
        begin(&world, "f").await;
        let since = Instant::now();
        while world.provider.asks("STAT", "f-") < 15_000 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        println!(
            "plan {plan}: 15,000 pieces in {:?} on {} connections",
            since.elapsed(),
            world.provider.peak()
        );
    }
}

/// The app's own look at the film's first byte.
async fn probe(world: &World, id: &str) {
    let said = world.part(id, "0-0").await;
    assert_eq!(said.status, 206, "{}", said.json());
}

/// As a Head start goes: the Prepare, the app's look at the first byte, the check of every piece.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_head_start_with_its_look_at_the_first_byte_twelve_connections_stay() {
    let _beside_others = TIMED.read().await;
    for check in [false, true] {
        let world = World::that_prepares();
        configure(&world, 100).await;
        let asked = posted(&world, "one", 3000);
        let said = world.post("/v1/prepare", &asked).await;
        assert_eq!(said.status, 200, "{}", said.json());
        let id = said.json()["fileId"].as_str().expect("a file").to_owned();
        probe(&world, &id).await;
        if check {
            begin(&world, &id).await;
            until("every piece", || world.provider.asks("STAT", "one") >= 3000).await;
        }
        assert!(world.provider.peak() > SPARE, "{}", world.provider.peak());
        until("12 are left", || world.provider.open() == SPARE).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_look_at_the_first_byte_begins_no_check() {
    let _beside_others = TIMED.read().await;
    let world = world(20).await;
    film(&world, "f", 300, Fault::None);
    probe(&world, "f").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(world.provider.asks("STAT", "f-"), 0);
    let said = world.part("f?biome=b", "0-0").await;
    assert_eq!(said.status, 206);
    until("a viewer's does", || {
        world.provider.asks("STAT", "f-") == 299
    })
    .await;
}

/// It keeps its connections for 30 s after its viewer left, and nothing else looks at them after that.
#[tokio::test(flavor = "multi_thread")]
async fn a_film_that_is_over_gives_its_connections_back() {
    let _beside_others = TIMED.read().await;
    let world = world(100).await;
    film(&world, "f", 10, Fault::None);
    let said = world.part("f?biome=b", "0-0").await;
    assert_eq!(said.status, 206);
    world.app.usenet.client().prewarm(HALF).await;
    // Longer than the time after which one without work is closed, unless something keeps it.
    let since = Instant::now();
    while world.provider.open() > SPARE {
        assert!(
            since.elapsed() < Duration::from_secs(45),
            "{} are open still",
            world.provider.open()
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(
        since.elapsed() > Duration::from_secs(28),
        "after {:?}",
        since.elapsed()
    );
    assert_eq!(world.provider.open(), SPARE);
}

/// What a viewer can press while the check of a copy runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Press {
    /// Nothing is pressed: a Head start's Prepare begins.
    None,
    Stream,
    Prepare,
    Raise,
}

/// Every answer to the check of `f` is held back when another copy is pressed. Its questions are let go of, so they are
/// asked again, each once; without a press they are only waited for.
#[tokio::test(flavor = "multi_thread")]
async fn a_press_of_another_copy_lets_go_of_the_questions_under_way() {
    const PIECES: usize = 1000;
    let _beside_others = TIMED.read().await;
    for press in [Press::None, Press::Stream, Press::Prepare, Press::Raise] {
        let world = world(20).await;
        film(&world, "f", PIECES, Fault::Held);
        film(&world, "g", 10, Fault::None);
        let mut other = posted(&world, "other", 100);
        // So its Prepare is not over before the raise.
        world.provider.fault("other90@x", Fault::Held);
        world.provider.hold(true);
        begin(&world, "f").await;
        // One held question is read on each of playback's 12 connections; the rest stand behind them in the pool.
        until("as many connections as may be", || {
            world.provider.asks("STAT", "f-") == 12
        })
        .await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        if press == Press::Prepare {
            other["lane"] = "blocking".into();
        }
        let pressed = async {
            if press == Press::Stream {
                let said = world.part("g?biome=b", "0-9").await;
                assert_eq!(said.status, 206, "{press:?}");
            } else {
                let said = world.post("/v1/prepare", &other).await;
                assert_eq!(said.status, 200, "{press:?}: {}", said.json());
            }
        };
        let goes_on = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if press == Press::Raise {
                let said = world.ask("POST", "/v1/jobs/other/raise", "", "").await;
                assert_eq!(said.status, 204);
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
            world.provider.hold(false);
        };
        tokio::join!(pressed, goes_on);
        until("every piece", || {
            world.provider.asks("STAT", &format!("f-{}@x", PIECES - 1)) > 0
        })
        .await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut stats = asked(&world, "STAT", "f-");
        if press == Press::None {
            assert_eq!(stats.len(), PIECES, "{press:?}");
        } else {
            assert!(
                (PIECES + 12..=PIECES + 120).contains(&stats.len()),
                "{press:?}: {} questions",
                stats.len()
            );
        }
        stats.sort();
        stats.dedup();
        assert_eq!(stats.len(), PIECES, "{press:?}");
        let found = end(&world, "f").await;
        assert_eq!(
            (&found["missing"], &found["left"]),
            (&json!(0), &json!(0)),
            "{press:?}: {found}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn clearing_all_ends_active_checks_and_forgets_what_they_found() {
    let _beside_others = TIMED.read().await;
    let world = world(100).await;
    film(&world, "f", 20_000, Fault::Late(Duration::from_millis(20)));
    film(&world, "g", 300, Fault::None);

    // A finished check's findings are remembered until cleared.
    begin(&world, "g").await;
    until("every piece of g", || {
        world.provider.asks("STAT", "g-") >= 300
    })
    .await;
    let _ = end(&world, "g").await;
    let after_g = world.provider.asks("STAT", "g-");
    begin(&world, "g").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        world.provider.asks("STAT", "g-"),
        after_g,
        "remembered before clear"
    );
    let _ = end(&world, "g").await;

    // An active check is stopped and forgotten by scope "all".
    begin(&world, "f").await;
    until("f asks", || world.provider.asks("STAT", "f-") > 0).await;
    let cleared = world
        .post("/v1/cache/clear", &json!({"scope": "all"}))
        .await;
    assert_eq!(cleared.status, 200, "{}", cleared.json());
    tokio::time::sleep(Duration::from_millis(400)).await;
    let stopped = world.provider.asks("STAT", "f-");
    assert!(stopped < 20_000, "it finished before clear");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        world.provider.asks("STAT", "f-"),
        stopped,
        "kept asking after clear"
    );
    let gone = world.ask("DELETE", "/v1/check/f", "", "").await;
    assert_eq!(gone.status, 404, "{}", gone.json());

    // What g found before clear was forgotten too, so once prepared again a new check asks every piece again.
    film(&world, "g", 300, Fault::None);
    begin(&world, "g").await;
    until("g asked again", || {
        world.provider.asks("STAT", "g-") >= after_g + 300
    })
    .await;
    let _ = end(&world, "g").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn turned_off_it_stops_and_turned_on_again_it_goes_on() {
    let _beside_others = TIMED.read().await;
    let world = world(100).await;
    film(&world, "f", 20_000, Fault::Late(Duration::from_millis(20)));
    let switch = async |on: bool| {
        let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                              "password": "p", "connections": 100});
        world
            .configure(json!({"providers": [provider], "settings": {"check_ahead": on}}))
            .await;
    };
    begin(&world, "f").await;
    until("its connections", || world.provider.open() > SPARE).await;
    switch(false).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    let asked = world.provider.asks("STAT", "f-");
    assert!(asked < 20_000, "it was over before");
    until("12 are left", || world.provider.open() == SPARE).await;
    assert_eq!(world.provider.asks("STAT", "f-"), asked);
    switch(true).await;
    until("it goes on", || {
        world.provider.asks("STAT", "f-") > asked + 50
    })
    .await;
    once_each(&world, "f-");
}
