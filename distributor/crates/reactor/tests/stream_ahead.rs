//! Check ahead: a playing film's other pieces are asked for, and `/v1/notices` hears of the missing ones.

mod stream_world;

use std::time::Duration;

use reactor::check_ahead::AT_ONCE;
use serde_json::{Value, json};
use stream_world::{Fault, World, until, video};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader, Lines};
use tokio::net::UnixStream;

const PIECE: usize = 1000;

/// A film of `pieces` pieces, with check ahead on and `more` settings beside it.
async fn world(pieces: usize, more: Value) -> World {
    let world = World::new().await;
    world.film("f", "film.mkv", &video(pieces * PIECE), PIECE);
    let mut settings = json!({"check_ahead": true});
    if let (Value::Object(settings), Value::Object(more)) = (&mut settings, more) {
        settings.extend(more);
    }
    world.configure(json!({"settings": settings})).await;
    world
}

struct Notices(Lines<BufReader<UnixStream>>);

impl Notices {
    async fn listen(world: &World) -> Self {
        let s = world.open("GET", "/v1/notices", "", "").await;
        let mut lines = BufReader::new(s).lines();
        while lines
            .next_line()
            .await
            .expect("a head")
            .is_some_and(|l| !l.is_empty())
        {}
        Self(lines)
    }

    /// The next one as (type, at, missing), or None when none comes for `wait`.
    async fn next(&mut self, wait: Duration) -> Option<(String, u64, u64)> {
        let next = async {
            loop {
                let line = self.0.next_line().await.ok()??;
                if line.starts_with('{') {
                    let said: Value = serde_json::from_str(&line).ok()?;
                    assert_eq!(said["copy"], "f");
                    return Some((
                        said["type"].as_str()?.to_owned(),
                        said["at"].as_u64()?,
                        said["missing"].as_u64()?,
                    ));
                }
            }
        };
        tokio::time::timeout(wait, next).await.ok()?
    }

    async fn all(&mut self) -> Vec<(String, u64, u64)> {
        let mut all = Vec::new();
        while let Some(one) = self.next(Duration::from_millis(400)).await {
            all.push(one);
        }
        all
    }
}

/// Starts the film by one byte, `at` it.
async fn play(world: &World, at: usize) {
    let got = world.part("f?biome=tv", &format!("{at}-{at}")).await;
    assert_eq!(got.status, 206);
}

/// Waits until the film's row says that `count` pieces are missing.
async fn missing(world: &World, count: usize) {
    let row = async || world.ask("GET", "/v1/live", "", "").await.json()["copies"][0].clone();
    let says = async {
        while row().await["missing"] != count {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(15), says)
        .await
        .unwrap_or_else(|_| panic!("its row never said {count} missing"));
}

fn hole(at: u64, missing: u64) -> (String, u64, u64) {
    ("hole".to_owned(), at, missing)
}

fn big(at: u64, missing: u64) -> (String, u64, u64) {
    ("big_hole".to_owned(), at, missing)
}

#[tokio::test]
async fn a_hole_is_told_at_its_first_piece_and_a_big_one_at_its_size() {
    for (gone, want) in [
        (0, vec![]),
        (1, vec![hole(50, 1)]),
        (2, vec![hole(50, 1)]),
        (3, vec![hole(50, 1), big(50, 3)]),
        (4, vec![hole(50, 1), big(50, 3)]),
    ] {
        let world = world(100, json!({"big_hole_pieces": 3})).await;
        for i in 50..50 + gone {
            world.provider.fault(&format!("f-{i}@x"), Fault::Gone);
        }
        let mut notices = Notices::listen(&world).await;
        play(&world, 0).await;
        assert_eq!(notices.all().await, want, "{gone} missing");
        missing(&world, gone).await;
    }
}

#[tokio::test]
async fn every_other_piece_is_asked_for_once_from_where_the_film_plays() {
    let world = world(300, json!({})).await;
    play(&world, 200 * PIECE).await;
    until("every other piece", || {
        world.provider.asks("STAT", "f-") == 299
    })
    .await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let asked = world.provider.asked();
    let mut stats: Vec<_> = asked.iter().filter(|a| a.starts_with("STAT")).collect();
    let place = |id: &str| stats.iter().position(|a| *a == &format!("STAT f-{id}@x"));
    assert!(place("250") < place("10"), "what comes next is asked first");
    stats.sort();
    stats.dedup();
    assert_eq!(stats.len(), 299);
}

#[tokio::test]
async fn no_more_checks_are_under_way_than_its_number() {
    let world = world(40, json!({"retry_late_sec": 10})).await;
    for i in 1..40 {
        let late = Fault::Late(Duration::from_millis(1500));
        world.provider.fault(&format!("f-{i}@x"), late);
    }
    play(&world, 0).await;
    until("the first checks", || {
        world.provider.asks("STAT", "f-") >= 1
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let most = world.provider.asks("STAT", "f-");
    assert!((1..=AT_ONCE).contains(&most), "{most} at once");
}

#[tokio::test]
async fn a_piece_without_an_answer_neither_ends_a_hole_nor_holds_it_back() {
    let world = world(60, json!({"big_hole_pieces": 3, "retry_late_sec": 0.1})).await;
    for i in [30, 31, 33] {
        world.provider.fault(&format!("f-{i}@x"), Fault::Gone);
    }
    world.provider.fault("f-32@x", Fault::Refused);
    let mut notices = Notices::listen(&world).await;
    play(&world, 0).await;
    assert_eq!(notices.all().await, [hole(30, 1), big(30, 3)]);
    world.provider.fault("f-32@x", Fault::Gone);
    // It is asked again until it is known.
    missing(&world, 4).await;
}

#[tokio::test]
async fn a_hole_that_only_playing_finds_is_told_too() {
    // Its header is there, so a check says yes; its bytes are no good.
    let world = world(300, json!({})).await;
    world.provider.fault("f-150@x", Fault::Corrupt);
    let mut notices = Notices::listen(&world).await;
    play(&world, 0).await;
    until("every other piece", || {
        world.provider.asks("STAT", "f-") == 299
    })
    .await;
    assert_eq!(notices.all().await, []);
    let got = world.part("f?biome=tv", "149000-").await;
    assert_eq!(got.status, 206);
    assert_eq!(notices.all().await, [hole(150, 1)]);
}

#[tokio::test]
async fn nothing_is_checked_when_it_is_off() {
    let world = world(100, json!({"check_ahead": false})).await;
    world.provider.fault("f-50@x", Fault::Gone);
    let mut notices = Notices::listen(&world).await;
    let mut s = world.open("GET", "/v1/stream/f?biome=tv", "", "").await;
    let _ = s.read_to_end(&mut Vec::new()).await;
    assert_eq!(notices.all().await, []);
    assert_eq!(world.provider.asks("STAT", ""), 0);
}
