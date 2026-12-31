//! How many existence questions and how many downloads wait on one connection: each kind has a setting of its own.

mod stream_world;

use std::fmt::Write as _;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use infinidysk_nntp::{Client, Endpoint, Pool, PoolConfig, TlsMode, Workload};
use serde_json::{Value, json};
use stream_world::{Provider, World, same, video};

const PIECE: usize = 32 * 1024;
const PIECES: usize = 120;

/// A far provider: what is asked of it together waits there together.
async fn world(connections: usize, settings: Value) -> World {
    let world = World::new().await;
    world.provider.far_away(Duration::from_millis(5));
    configure(&world, connections, settings).await;
    world
}

async fn configure(world: &World, connections: usize, mut settings: Value) {
    settings["check_ahead"] = false.into();
    settings["slow_copy_sec"] = 10.0.into();
    let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                          "password": "p", "connections": connections});
    world
        .configure(json!({"providers": [provider], "settings": settings}))
        .await;
}

/// Posts a film and returns the `/v1/prepare` body so concurrent callers do not block each other encoding yEnc.
fn post_film(world: &World, name: &str, lane: &str) -> Value {
    let mut film = video(PIECES * PIECE);
    film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
    let posted = world.provider.post(name, &film, PIECE);
    let mut nzb = format!("<nzb><file subject='\"{name}.2024.mkv\" yEnc (1/{PIECES})'><segments>");
    for (i, piece) in posted.items.iter().enumerate() {
        let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
        write!(
            nzb,
            "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
        )
        .expect("text");
    }
    nzb += "</segments></file></nzb>";
    json!({"jobId": name, "key": name, "lane": lane, "release": {"title": format!("{name}.2024")},
           "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)})
}

/// Sends a prepared `/v1/prepare` body and asserts HTTP 200.
async fn send_prepare(world: &World, lane: &str, asked: &Value) {
    let said = world.post("/v1/prepare", asked).await;
    assert_eq!(said.status, 200, "{lane}: {}", said.json());
}

/// Posts a film and has it prepared.
async fn prepare(world: &World, name: &str, lane: &str) {
    let asked = post_film(world, name, lane);
    send_prepare(world, lane, &asked).await;
}

/// As many as `may` waited at once. One less will do: the next is sent once an answer is in, and only then.
fn fills(waited: usize, may: usize) {
    let least = (may - 1).max(1);
    assert!((least..=may).contains(&waited), "{waited} of {may}");
}

#[tokio::test(flavor = "multi_thread")]
async fn ten_questions_wait_on_a_connection_and_no_more_than_four_downloads() {
    for lane in ["blocking", "readAhead", "background"] {
        let world = world(1, json!({})).await;
        prepare(&world, "two", lane).await;
        fills(world.provider.most_waiting("STAT"), 10);
        assert!(world.provider.most_waiting("BODY") <= 4, "{lane}");
        fills(play(&world, "alone").await, 4);
        let (beside, ()) = tokio::join!(play(&world, "beside"), prepare(&world, "three", lane));
        assert!(beside <= 4, "{lane}: {beside}");
        assert!(world.provider.most_waiting("STAT") <= 10, "{lane}");
    }
}

/// Eight Players read a film, each its own part, and more than the connection carries at once. Says the most downloads
/// that waited on it.
async fn play(world: &World, name: &str) -> usize {
    const PART: usize = 10 * PIECE;
    let film = video(8 * PART);
    world.film(name, "One.mkv", &film, PIECE);
    let parts = (0..8).map(|i| {
        let (from, film) = (i * PART, &film);
        async move {
            let range = format!("{from}-{}", from + PART - 1);
            let said = world.part(name, &range).await;
            same(&said.body, &film[from..from + PART], "its part of the film");
        }
    });
    futures_util::future::join_all(parts).await;
    world.provider.most_waiting("BODY")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_number_counts_without_a_restart() {
    let world = world(1, json!({})).await;
    for (name, questions) in [("two", 2), ("twenty", 20), ("one", 1)] {
        configure(&world, 1, json!({"stat_inflight": questions})).await;
        prepare(&world, name, "blocking").await;
        fills(world.provider.most_waiting("STAT"), questions);
        assert!(world.provider.most_waiting("BODY") <= 4);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn gates_at_once_share_the_questions_of_the_connections() {
    let world = world(2, json!({})).await;
    world.provider.far_away(Duration::from_millis(15));
    let names = ["red", "green", "blue"];
    // Build and post all three films before joining so yEnc encoding cannot serialize the three HTTP prepares.
    let [red, green, blue] = names.map(|name| post_film(&world, name, "blocking"));
    tokio::join!(
        send_prepare(&world, "blocking", &red),
        send_prepare(&world, "blocking", &green),
        send_prepare(&world, "blocking", &blue),
    );
    // Each has a third of the 20, 6: a connection has 9 of them, or one or two more or less.
    let most = world.provider.most_waiting("STAT");
    assert!((7..=10).contains(&most), "{most}");
    let asked = world.provider.asked();
    let of = |name: &str| format!("STAT {name}");
    let first_done = names
        .iter()
        .filter_map(|name| asked.iter().rposition(|a| a.starts_with(&of(name))))
        .min()
        .expect("each asked");
    for name in names {
        let by_then = asked[..first_done]
            .iter()
            .filter(|a| a.starts_with(&of(name)))
            .count();
        assert!(
            by_then > PIECES / 2,
            "{name} had {by_then} answers when the first was done"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_next_goes_to_the_connection_with_the_most_room_not_the_fewest_requests() {
    let provider = Arc::<Provider>::default();
    provider.far_away(Duration::from_millis(200));
    let port = provider.start();
    provider.post("one", &video(4 * PIECE), PIECE);
    let pool = pool(port, 2).await;
    let questions = async {
        while provider.most_waiting("BODY") == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::join!(
            pool.stat("one1@x"),
            pool.stat("one2@x"),
            pool.stat("one3@x"),
        )
    };
    let (body, _) = tokio::join!(pool.body("one0@x"), questions);
    body.expect("a piece");
    // A download takes 5 places and a question 2: by requests the third question would go behind the download.
    let asked_on = ["BODY one0@x", "STAT one1@x", "STAT one2@x", "STAT one3@x"]
        .map(|request| provider.asked_on(request).expect("it was asked"));
    let [download, question, ..] = asked_on;
    assert_ne!(download, question);
    assert_eq!(asked_on, [download, question, question, question]);
}

/// A pool of its own at that provider, which carries 4 downloads or 10 questions a connection.
async fn pool(port: u16, connections: usize) -> Pool {
    let minute = Duration::from_secs(60);
    let endpoint = Endpoint::new("127.0.0.1", port, TlsMode::Plain, None, minute);
    let limits = PoolConfig {
        max_connections: connections,
        pipeline_depth: 4,
        idle_timeout: minute,
        min_connections: connections,
    };
    let pool = Pool::with_own_downloads(endpoint.expect("an endpoint"), limits)
        .and_then(|pool| pool.with_questions(10))
        .expect("a pool");
    pool.prewarm(connections).await;
    pool
}

#[tokio::test(flavor = "multi_thread")]
async fn two_providers_of_one_priority_are_both_filled_and_neither_is_asked_for_more() {
    const AWAY: Duration = Duration::from_millis(300);
    for workload in [Workload::Stream, Workload::Queue] {
        // Downloads and questions, one after the other and all before the first answer. A connection has 20 places, a
        // download takes 5 and a question 2: before each there is room for it on one of the two.
        for order in [
            "QDQDQDDQQ",
            "DQQDQQDQD",
            "QQQQQDDDD",
            "DDDDQQQQQ",
            "QQQQQQQQQQDDD",
        ] {
            let sides: [Arc<Provider>; 2] = std::array::from_fn(|_| Arc::default());
            let mut providers = Vec::new();
            for (i, side) in sides.iter().enumerate() {
                side.far_away(AWAY);
                let port = side.start();
                side.post("one", &video(order.len() * PIECE), PIECE);
                providers.push(infinidysk_nntp::Provider {
                    pool: pool(port, 1).await,
                    key: i.to_string(),
                    name: i.to_string(),
                    priority: 0,
                    backbone: None,
                });
            }
            let client = &Client::new(providers);
            let asked = (0_u32..).zip(order.chars()).map(|(i, kind)| async move {
                tokio::time::sleep(Duration::from_millis(10) * i).await;
                let id = format!("one{i}@x");
                if kind == 'D' {
                    client.body(&id, workload, None).await.map(drop)
                } else {
                    client.stat(&id, workload, None).await
                }
            });
            for said in futures_util::future::join_all(asked).await {
                said.expect("it is there");
            }
            let each = sides.map(|side| (side.asks("BODY", "one"), side.asks("STAT", "one")));
            let what = format!("{workload:?}, {order}: downloads and questions at each {each:?}");
            println!("{what}");
            let asked: usize = each.iter().map(|(d, q)| d + q).sum();
            assert_eq!(asked, order.len(), "{what}");
            assert!(each.iter().all(|(d, q)| d * 5 + q * 2 <= 20), "{what}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_arriving_while_a_reply_is_waited_for_are_sent_at_once() {
    const TRIP: Duration = Duration::from_millis(100);
    let provider = Arc::<Provider>::default();
    provider.far_away(TRIP / 2);
    let port = provider.start();
    provider.post("one", &video(12 * PIECE), PIECE);
    let pool = pool(port, 1).await;

    // 2 STATs flush first while the connection is idle; 8 more arrive mid-trip while the first reply is awaited.
    // All 10 must share the single round trip rather than waiting for the first 2 replies to come back.
    let since = std::time::Instant::now();
    let rest = async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let ids: Vec<String> = (2..10).map(|i| format!("one{i}@x")).collect();
        let futs = ids.iter().map(|id| pool.stat(id));
        for said in futures_util::future::join_all(futs).await {
            said.expect("it is there");
        }
    };
    let (a, b, ()) = tokio::join!(pool.stat("one0@x"), pool.stat("one1@x"), rest);
    a.expect("stat 0");
    b.expect("stat 1");
    let took = since.elapsed();
    let waited = provider.most_waiting("STAT");
    assert_eq!(waited, 10, "only {waited} of 10 waited together ({took:?})");
    assert!(took < TRIP * 7 / 4, "took two trips: {took:?}");

    // Same while a BODY reply is being awaited: 7 STATs fit alongside 1 BODY (5 + 7*2 = 19 <= 20).
    let since = std::time::Instant::now();
    let stats_beside = async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let ids: Vec<String> = (1..8).map(|i| format!("one{i}@x")).collect();
        let futs = ids.iter().map(|id| pool.stat(id));
        for said in futures_util::future::join_all(futs).await {
            said.expect("it is there");
        }
    };
    let (body, ()) = tokio::join!(pool.body("one0@x"), stats_beside);
    body.expect("body 0");
    let took = since.elapsed();
    let waited = provider.most_waiting("STAT");
    assert_eq!(
        waited, 7,
        "only {waited} of 7 waited beside BODY ({took:?})"
    );
    assert!(took < TRIP * 7 / 4, "took two trips beside BODY: {took:?}");
}
