//! The gate asks for all its pieces in one run: an answer that is late holds back no other, and a copy that is too slow is
//! given up wherever in the gate that is.

mod stream_world;

use std::collections::HashSet;
use std::fmt::Write as _;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{Value, json};
use stream_world::{Answer, Fault, World, until, video};

/// Not smaller, for a Prepare reads the first 256 KB one piece after the other.
const PIECE: usize = 8 * 1024;
/// The gate's number, as it is when nobody changed it.
const GATE: usize = 300;
/// The pieces that hold a film's first 256 KB.
const START: usize = 32;
/// The pieces of a film that is little more than its start, and one of them that the start does not need.
const SMALL: usize = 40;
const AFTER_START: &str = "film36@x";
/// Two pieces the film's start does not need: one in the opening 100 and one in the evenly spread rest.
const EARLY: &str = "film50@x";
const LATER: &str = "film200@x";

async fn world(slow_copy_sec: f64) -> World {
    let settings = json!({"check_ahead": false, "slow_copy_sec": slow_copy_sec});
    world_of(20, settings).await
}

/// More connections than a Prepare of a [`SMALL`] film asks questions, so that nothing stands in line behind an answer that
/// is held back, and nothing is asked twice.
async fn roomy_world() -> World {
    let settings = json!({"check_ahead": false, "slow_copy_sec": 10.0, "retry_late_sec": 10.0});
    world_of(100, settings).await
}

async fn world_of(connections: usize, settings: Value) -> World {
    let world = World::new().await;
    let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                          "password": "p", "connections": connections});
    world
        .configure(json!({"providers": [provider], "settings": settings}))
        .await;
    world
}

/// Posts a film of `pieces`: what a Prepare of it asks for.
fn posted(world: &World, pieces: usize, lane: &str) -> Value {
    let mut film = video(pieces * PIECE);
    film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
    posted_as(world, "Film.2024.mkv", &film, lane)
}

/// Posts these bytes under this name.
fn posted_as(world: &World, name: &str, film: &[u8], lane: &str) -> Value {
    let posted = world.provider.post("film", film, PIECE);
    let pieces = posted.items.len();
    let mut nzb = format!("<nzb><file subject='\"{name}\" yEnc (1/{pieces})'><segments>");
    for (i, piece) in posted.items.iter().enumerate() {
        let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
        write!(
            nzb,
            "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
        )
        .expect("text");
    }
    nzb += "</segments></file></nzb>";
    json!({"jobId": "film", "key": "film", "lane": lane, "release": {"title": "Film.2024"},
           "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)})
}

/// The pieces the gate asked for, each once.
fn looked_for(world: &World) -> HashSet<String> {
    let asked = world.provider.asked().into_iter();
    asked
        .filter_map(|line| line.strip_prefix("STAT ").map(str::to_owned))
        .collect()
}

async fn prepare(world: &World, asked: &Value) -> Answer {
    tokio::time::timeout(Duration::from_secs(8), world.post("/v1/prepare", asked))
        .await
        .expect("an answer, though a piece is held back")
}

#[tokio::test(flavor = "multi_thread")]
async fn one_answer_held_back_holds_back_no_other() {
    let world = world(10.0).await;
    let asked = posted(&world, GATE, "blocking");
    let provider = &world.provider;
    provider.fault(EARLY, Fault::GoneHeld);
    provider.hold(true);
    let meanwhile = async {
        until("every other piece is asked for", || {
            looked_for(&world).len() == GATE
        })
        .await;
        // The connection that holds it back answers nothing: this is another one.
        until("the late piece is asked for again", || {
            provider.asks("STAT", EARLY) == 2
        })
        .await;
        provider.hold(false);
    };
    let (said, ()) = tokio::join!(prepare(&world, &asked), meanwhile);
    let missing = (422, "missing_articles".to_owned(), true);
    assert_eq!(said.reason(), missing, "one piece missing refuses the copy");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_that_is_slow_anywhere_is_given_up_and_is_not_bad() {
    for piece in [EARLY, LATER] {
        let world = world(1.0).await;
        let asked = posted(&world, GATE, "blocking");
        world.provider.fault(piece, Fault::GoneHeld);
        world.provider.hold(true);
        let said = prepare(&world, &asked).await;
        world.provider.hold(false);
        assert_eq!(said.reason(), (504, "slow".to_owned(), false), "{piece}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_films_start_is_read_while_the_gate_still_waits_for_an_answer() {
    let world = roomy_world().await;
    let asked = posted(&world, SMALL, "blocking");
    let provider = &world.provider;
    provider.fault(AFTER_START, Fault::Held);
    provider.hold(true);
    let prepared = async {
        let said = prepare(&world, &asked).await;
        assert!(!provider.holds(), "an answer before the gate has opened");
        said
    };
    let meanwhile = async {
        until("the whole start is asked for", || {
            (0..START).all(|i| provider.asks("BODY", &format!("film{i}@x")) > 0)
        })
        .await;
        provider.hold(false);
    };
    let (said, ()) = tokio::join!(prepared, meanwhile);
    assert_eq!(said.status, 200, "{}", said.json());
}

/// A copy with two faults: a piece is missing, and its start is no video's. The one that is known first ends both.
#[tokio::test(flavor = "multi_thread")]
async fn the_gate_and_the_start_each_refuse_without_waiting_for_the_other() {
    let mut disc = video(SMALL * PIECE);
    disc[0x8001..0x8006].copy_from_slice(b"CD001"); // where a disc image says that it is one
    let noise = video(SMALL * PIECE);
    let bare = "d41d8cd98f00b204e9800998ecf8427e";
    let unsupported = "unsupported_archive";
    for (name, film, no_video) in [
        ("Film.2024.mkv", &disc, unsupported),
        (bare, &disc, unsupported),
        (bare, &noise, "no_video"),
    ] {
        for (gone, held, reason) in [
            (Fault::GoneHeld, Fault::None, no_video),
            (Fault::Gone, Fault::Held, "missing_articles"),
        ] {
            let world = roomy_world().await;
            let asked = posted_as(&world, name, film, "blocking");
            world.provider.fault(AFTER_START, gone);
            world.provider.fault("film3@x", held); // in the start
            world.provider.hold(true);
            let said = prepare(&world, &asked).await;
            world.provider.hold(false);
            assert_eq!(said.reason(), (422, reason.to_owned(), true), "{name}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_nobody_waits_for_may_be_slow() {
    let world = world(1.0).await;
    let asked = posted(&world, GATE, "readAhead");
    let late = Fault::Late(Duration::from_millis(1500));
    world.provider.fault(EARLY, late);
    let said = prepare(&world, &asked).await;
    assert_eq!(said.status, 200, "{}", said.json());
}

/// An upload that broke off: its last 2% are on no provider.
#[tokio::test(flavor = "multi_thread")]
async fn a_copy_whose_end_is_missing_is_refused_long_before_the_last_question() {
    let pieces = 5000;
    // Pin a 750-piece gate so the refusal check (<= 300) genuinely fails if the gate asks all pieces before refusing.
    let settings = json!({"check_ahead": false, "gate_threshold": 750, "slow_copy_sec": 10.0});
    let world = world_of(20, settings).await;
    let asked = posted(&world, pieces, "blocking");
    for piece in pieces * 98 / 100..pieces {
        world.provider.fault(&format!("film{piece}@x"), Fault::Gone);
    }
    let said = prepare(&world, &asked).await;
    let missing = (422, "missing_articles".to_owned(), true);
    assert_eq!(said.reason(), missing);
    let questions = looked_for(&world).len();
    assert!(
        questions <= 300,
        "{questions} questions before it was refused"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn as_many_pieces_are_asked_for_as_the_gates_number_says() {
    let world = world(10.0).await;
    let asked = posted(&world, GATE + 150, "blocking");
    let said = prepare(&world, &asked).await;
    assert_eq!(said.status, 200, "{}", said.json());
    assert_eq!(looked_for(&world).len(), GATE);
}

/// Posts a multi-part `.mkv.001..` set of `parts` parts totaling `pieces` pieces.
fn posted_parts(world: &World, parts: usize, pieces: usize, lane: &str) -> Value {
    let mut film = video(pieces * PIECE);
    film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
    let each = pieces / parts;
    let extra = pieces % parts;
    let mut nzb = "<nzb>".to_owned();
    let mut offset = 0;
    for part in 0..parts {
        let count = each + usize::from(part < extra);
        let bytes = &film[offset * PIECE..(offset + count) * PIECE];
        offset += count;
        let posted = world.provider.post(&format!("p{part}-"), bytes, PIECE);
        let name = format!("Film.2024.mkv.{:03}", part + 1);
        write!(
            nzb,
            "<file subject='\"{name}\" yEnc (1/{count})'><segments>"
        )
        .expect("text");
        for (i, piece) in posted.items.into_iter().enumerate() {
            let (bytes, number, id) = (piece.size + 30, i + 1, piece.id);
            write!(
                nzb,
                "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
            )
            .expect("text");
        }
        nzb += "</segments></file>";
    }
    nzb += "</nzb>";
    json!({"jobId": "film", "key": "film", "lane": lane, "release": {"title": "Film.2024"},
           "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)})
}

/// While a pressed Prepare downloads its archive parts alongside a full Gate, downloads take freed slots ahead of Gate
/// questions and the Gate leaves download headroom, so the archive's BODYs finish far ahead of the Gate's STATs instead
/// of fighting them in the same blocking FIFO queue.
#[tokio::test(flavor = "multi_thread")]
async fn archive_downloads_go_ahead_of_pressed_gate_questions() {
    const FULL_GATE: usize = 750;
    let settings = json!({
        "check_ahead": false,
        "gate_threshold": FULL_GATE,
        "slow_copy_sec": 10.0,
        "retry_late_sec": 10.0,
    });
    let world = world_of(4, settings).await;
    world.provider.far_away(Duration::from_millis(20));
    world.app.usenet.client().prewarm(4).await;
    // 40 parts -> 40 parallel BODYs in open_all alongside 750 Gate STATs.
    let asked = posted_parts(&world, 40, FULL_GATE, "blocking");
    let said = tokio::time::timeout(Duration::from_secs(20), world.post("/v1/prepare", &asked))
        .await
        .expect("an answer");
    assert_eq!(said.status, 200, "{}", said.json());
    // Count how many Gate STATs arrived before all 40 archive part opens finished (40th BODY).
    let asked_lines = world.provider.asked();
    let mut body_count = 0;
    let mut stats_before_40th_body = 0;
    for line in &asked_lines {
        if line.starts_with("BODY ") {
            body_count += 1;
            if body_count == 40 {
                break;
            }
        } else if line.starts_with("STAT ") {
            stats_before_40th_body += 1;
        }
    }
    assert_eq!(body_count, 40, "all 40 part BODYs were fetched");
    let timings = &said.json()["timings"];
    // With BODY strictly ahead of Gate STAT and Gate leaving headroom while located runs, the 40 archive BODYs take over
    // the pool after the initial STAT burst (<= ~150 STATs), rather than fighting hundreds of STATs in FIFO.
    assert!(
        stats_before_40th_body <= 150,
        "{stats_before_40th_body} Gate STATs went out before the 40th archive BODY (archiveMs={}, gateMs={})",
        timings["archiveMs"],
        timings["gateMs"]
    );
}

/// Single-file films do not throttle their own Gate to 75%: on 4 connections they reach full 40-question concurrency.
#[tokio::test(flavor = "multi_thread")]
async fn a_single_file_film_uses_full_gate_room_from_the_start() {
    let settings = json!({
        "check_ahead": false,
        "gate_threshold": GATE,
        "slow_copy_sec": 10.0,
        "retry_late_sec": 10.0,
    });
    let world = world_of(4, settings).await;
    world.provider.far_away(Duration::from_millis(20));
    world.app.usenet.client().prewarm(4).await;
    let asked = posted(&world, GATE, "blocking");
    let said = tokio::time::timeout(Duration::from_secs(20), world.post("/v1/prepare", &asked))
        .await
        .expect("an answer");
    assert_eq!(said.status, 200, "{}", said.json());
    let most = world.provider.most_waiting("STAT");
    // `most_waiting` is the per-connection peak: full room on 4 connections reaches 10 per connection,
    // whereas a 75%-throttled Gate (30 STATs balanced across 4 connections) tops out at 8 per connection.
    assert!(
        most >= 9,
        "single-file film only reached {most} concurrent STATs on a connection (expected 9-10, not <= 8)"
    );
}

/// A second viewer opening a multi-part archive beside an actively playing film promotes its Gate questions to blocking
/// as soon as archive header reads finish, so playback never starves the Gate.
#[tokio::test(flavor = "multi_thread")]
async fn a_pressed_archive_gate_finishes_beside_a_playing_film() {
    let settings = json!({
        "check_ahead": false,
        "gate_threshold": GATE,
        "slow_copy_sec": 5.0,
        "retry_late_sec": 10.0,
    });
    let world = world_of(2, settings).await;
    world.provider.far_away(Duration::from_millis(15));
    let film = video(160 * PIECE);
    world.film("playing", "Playing.mkv", &film, PIECE);
    let archive = posted_parts(&world, 6, GATE, "blocking");

    let streaming = async {
        let mut at = 0;
        let step = 20 * PIECE;
        while at < film.len() {
            let end = (at + step).min(film.len()) - 1;
            let said = world.part("playing", &format!("{at}-{end}")).await;
            assert_eq!(said.status, 206);
            at += step;
        }
    };
    let preparing = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        tokio::time::timeout(Duration::from_secs(10), world.post("/v1/prepare", &archive))
            .await
            .expect("pressed archive must not starve behind playback")
    };
    let ((), said) = tokio::join!(streaming, preparing);
    assert_eq!(said.status, 200, "{}", said.json());
}
