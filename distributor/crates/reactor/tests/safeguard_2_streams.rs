//! What keeps a TV's player going, over a real socket: a whole-file stream ends when the player asks for parts, one film
//! has at most 6 streams, a stale `Range` starts over, and 200 and 206 are never mixed up.

mod stream_world;

use std::time::Duration;

use serde_json::json;
use stream_world::{Fault, World, read, same, video};
use tokio::io::AsyncReadExt;
use tokio::net::UnixStream;

/// More than the sockets between a stream and a player that does not read can hold.
const LONG: usize = 4_000_000;
/// Longer than any step here takes when it works.
const PATIENCE: Duration = Duration::from_secs(10);

/// A player that has the first bytes of an answer and reads no further.
struct Player {
    status: u16,
    head: Vec<u8>,
    socket: UnixStream,
}

impl Player {
    async fn asks(world: &World, path: &str, range: Option<&str>) -> Self {
        let range = range.map_or_else(String::new, |r| format!("Range: bytes={r}\r\n"));
        let mut socket = world
            .open("GET", &format!("/v1/stream/{path}"), &range, "")
            .await;
        let mut head = vec![0; 12];
        socket.read_exact(&mut head).await.expect("a status line");
        let status = String::from_utf8_lossy(&head[9..]).parse();
        Self {
            status: status.expect("a status"),
            head,
            socket,
        }
    }

    /// Reads on to the end. Whether the whole film came.
    async fn got_all(mut self) -> bool {
        let read = self.socket.read_to_end(&mut self.head);
        let _ = tokio::time::timeout(PATIENCE, read)
            .await
            .expect("a stream ends or breaks off");
        self.head.len() > LONG
    }
}

async fn world() -> World {
    let world = World::new().await;
    for id in ["f", "g"] {
        world.film(id, "film.mkv", &video(LONG), 100_000);
    }
    world
}

#[tokio::test]
async fn a_range_ends_the_whole_file_stream_of_the_same_film_alone() {
    let world = world().await;
    let whole = Player::asks(&world, "f?biome=a", None).await;
    let no_range = Player::asks(&world, "f?biome=a&_norange=1", Some("5-")).await;
    let part = Player::asks(&world, "f?biome=a", Some("0-")).await;
    let other_film = Player::asks(&world, "g?biome=a", None).await;
    let second_part = Player::asks(&world, "f?biome=a", Some("0-")).await;
    let later_whole = Player::asks(&world, "f?biome=a", None).await;
    assert_eq!((whole.status, no_range.status), (200, 200));
    assert_eq!((part.status, second_part.status), (206, 206));
    assert!(!whole.got_all().await, "the abandoned download");
    assert!(!no_range.got_all().await, "_norange=1 is the whole file");
    assert!(part.got_all().await, "a Range does not end a Range");
    assert!(second_part.got_all().await, "nor does a whole-file request");
    assert!(other_film.got_all().await, "another film");
    assert!(later_whole.got_all().await, "asked for after the Range");
}

#[tokio::test]
async fn an_ended_stream_gives_everything_back_though_its_player_never_reads() {
    let world = world().await;
    world.configure(json!({"limits": {"maxStreams": 1}})).await;
    let abandoned = Player::asks(&world, "f?biome=a", None).await;
    // All that is read ahead has come, and the sockets are full: from here on nobody asks this stream for more.
    stream_world::until("the film is read ahead", || {
        world.provider.asks("BODY", "f-") == LONG / 100_000
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let path = "/v1/stream/f?biome=a";
    let part = world.ask("GET", path, "Range: bytes=0-9\r\n", "").await;
    assert_eq!(part.status, 206, "the only place is free at once");
    let stopped = async {
        while world.ask("GET", "/v1/live", "", "").await.json()["copies"][0]["playing"] != false {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(PATIENCE, stopped)
        .await
        .expect("nothing is read for the abandoned stream any more");
    drop(abandoned);
}

#[tokio::test]
async fn a_stream_that_has_no_bytes_yet_is_ended_as_busy_and_never_as_a_bad_source() {
    let world = world().await;
    let late = Fault::Late(Duration::from_secs(3));
    world.provider.fault("f-0@x", late);
    let waiting = world.open("GET", "/v1/stream/f?biome=a", "", "").await;
    stream_world::until("it is asked for", || {
        world.provider.asks("BODY", "f-0@x") == 1
    })
    .await;
    let path = "/v1/stream/f?biome=a";
    let range = "Range: bytes=200000-200009\r\n";
    assert_eq!(world.ask("GET", path, range, "").await.status, 206);
    let ended = tokio::time::timeout(Duration::from_secs(1), read(waiting)).await;
    let ended = ended.expect("at once, not when the piece comes");
    assert_eq!(ended.reason(), (503, "busy".to_owned(), false));
}

#[tokio::test]
async fn the_seventh_stream_of_a_film_ends_the_oldest() {
    for (streams, ended) in [(5, 0), (6, 0), (7, 1), (8, 2)] {
        let world = world().await;
        let other_film = Player::asks(&world, "g?biome=a", Some("0-")).await;
        let mut open = Vec::new();
        for _ in 0..streams {
            let player = Player::asks(&world, "f?biome=a", Some("0-")).await;
            assert_eq!(player.status, 206);
            open.push(player);
        }
        for (n, player) in open.into_iter().enumerate() {
            let what = format!("stream {} of {streams}", n + 1);
            assert_eq!(player.got_all().await, n >= ended, "{what}");
        }
        assert!(other_film.got_all().await, "another film, {streams}");
    }
}

#[tokio::test]
async fn what_is_no_players_stream_ends_none() {
    let world = world().await;
    let whole = Player::asks(&world, "f?biome=a", None).await;
    // The app's own look at a film's first byte names no Biome.
    assert_eq!(world.part("f", "0-0").await.status, 206);
    let path = "/v1/stream/f?biome=a";
    let head = world.ask("HEAD", path, "Range: bytes=0-0\r\n", "").await;
    assert_eq!(head.status, 206);
    // Refused for its own Biome's limit, so it takes nobody's place.
    let limits = json!({"limits": {"maxStreamsPerBiome": 1}});
    world.configure(limits).await;
    let of_b = Player::asks(&world, "g?biome=b", None).await;
    let refused = world
        .ask("GET", "/v1/stream/f?biome=b", "Range: bytes=0-9\r\n", "")
        .await;
    assert_eq!(refused.reason(), (503, "busy".to_owned(), false));
    assert!(whole.got_all().await);
    assert!(of_b.got_all().await);
}

#[tokio::test]
async fn a_stale_range_past_the_end_starts_over_from_byte_0() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 700);
    for (range, status, says, from) in [
        ("9999-", 206, "bytes 9999-9999/10000", 9999),
        ("10000-", 200, "", 0),
        ("10001-", 200, "", 0),
        ("9999-20000", 206, "bytes 9999-9999/10000", 9999),
        ("10000-20000", 200, "", 0),
        ("10001-20000", 200, "", 0),
    ] {
        for method in ["GET", "HEAD"] {
            let header = format!("Range: bytes={range}\r\n");
            let path = "/v1/stream/f?biome=a";
            let got = world.ask(method, path, &header, "").await;
            let said = (got.status, got.header("content-range"));
            assert_eq!(said, (status, says), "{method} {range}");
            assert_eq!(got.header("accept-ranges"), "bytes", "{method} {range}");
            let want = &film[from..];
            let length = want.len().to_string();
            assert_eq!(got.header("content-length"), length, "{method} {range}");
            let body = if method == "HEAD" { &[] } else { want };
            same(&got.body, body, &format!("{method} {range}"));
        }
    }
}

#[tokio::test]
async fn without_a_range_it_is_200_and_with_one_206() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 700);
    for (query, header, status, says, want) in [
        ("", "", 200, "", 0..10_000),
        (
            "",
            "Range: bytes=0-\r\n",
            206,
            "bytes 0-9999/10000",
            0..10_000,
        ),
        ("", "Range: bytes=5-9\r\n", 206, "bytes 5-9/10000", 5..10),
        ("&_norange=1", "Range: bytes=5-9\r\n", 200, "", 0..10_000),
        // A bad one, over the socket too.
        ("", "Range: bytes=9-5\r\n", 200, "", 0..10_000),
        ("", "Range: bytes=a-b\r\n", 200, "", 0..10_000),
        ("", "Range: items=5-9\r\n", 200, "", 0..10_000),
    ] {
        for method in ["GET", "HEAD"] {
            let path = format!("/v1/stream/f?biome=a{query}");
            let got = world.ask(method, &path, header, "").await;
            let what = format!("{method} {query} {header}");
            assert_eq!(got.status, status, "{what}");
            // Not even an empty one.
            let range = got.headers.get("content-range").map(String::as_str);
            assert_eq!(range, (status == 206).then_some(says), "{what}");
            assert_eq!(got.header("accept-ranges"), "bytes", "{what}");
            let length = want.len().to_string();
            assert_eq!(got.header("content-length"), length, "{what}");
            let body = if method == "HEAD" {
                &[]
            } else {
                &film[want.clone()]
            };
            same(&got.body, body, &what);
        }
    }
}
