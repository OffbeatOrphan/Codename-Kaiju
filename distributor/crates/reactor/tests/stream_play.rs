//! `/v1/stream/{fileId}` over a real socket, with films really posted at a stand-in provider.

mod stream_world;

use std::sync::Arc;
use std::time::Duration;

use infinidysk_core::{FileMeta, MultipartFile, Slice, SlicedFile};
use infinidysk_nntp::{ArticleFuture, Body, RepairKey};
use reactor::repair_hook::RepairLookup;
use serde_json::json;
use stream_world::{
    Fault, World, catalog_file, crypt, encrypt, read, read_on, read_some, same, until, video,
};
use tokio::io::AsyncReadExt;

#[tokio::test]
async fn a_range_gets_206_and_everything_else_the_whole_file() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 700);

    for (range, want) in [
        ("0-0", 0..1),
        ("0-", 0..10_000),
        ("699-700", 699..701),
        ("700-1399", 700..1400),
        ("9998-", 9998..10_000),
        ("9999-", 9999..10_000),
        ("0-9998", 0..9999),
        ("0-9999", 0..10_000),
        ("0-10000", 0..10_000),
        ("-1", 9999..10_000),
        ("-10001", 0..10_000),
    ] {
        let got = world.part("f", range).await;
        assert_eq!(got.status, 206, "{range}");
        let says = format!("bytes {}-{}/10000", want.start, want.end - 1);
        assert_eq!(got.header("content-range"), says, "{range}");
        assert!(got.whole(), "{range}");
        same(&got.body, &film[want], range);
    }
    for bad in ["10000-", "10001-", "5-4", "-0", "x", "0-1,5-6"] {
        let got = world.part("f", bad).await;
        assert_eq!(
            (got.status, got.header("content-range")),
            (200, ""),
            "{bad}"
        );
        same(&got.body, &film, bad);
    }
    let got = world
        .ask("GET", "/v1/stream/f?_norange=1", "Range: bytes=5-9\r\n", "")
        .await;
    assert_eq!(got.status, 200);
    same(&got.body, &film, "_norange=1");
    let got = world
        .ask("GET", "/v1/stream/f?_norange=0", "Range: bytes=5-9\r\n", "")
        .await;
    assert_eq!(got.status, 206);
    assert_eq!(got.header("accept-ranges"), "bytes");
    assert_eq!(got.header("content-type"), "video/x-matroska");
    assert_eq!(got.header("etag"), "\"f\"");
    let old = world
        .ask(
            "GET",
            "/v1/stream/f",
            "Range: bytes=5-9\r\nIf-Range: \"g\"\r\n",
            "",
        )
        .await;
    assert_eq!(old.status, 200, "another file's ETag");
}

#[tokio::test]
async fn a_head_says_the_same_and_asks_the_provider_nothing() {
    let world = World::new().await;
    world.film("f", "film.mkv", &video(10_000), 700);
    for (range, status, length) in [("", 200, "10000"), ("Range: bytes=5-9\r\n", 206, "5")] {
        let head = world.ask("HEAD", "/v1/stream/f", range, "").await;
        assert_eq!(
            (head.status, head.header("content-length")),
            (status, length)
        );
        assert_eq!(head.body, Vec::<u8>::new());
        let mut get = world.ask("GET", "/v1/stream/f", range, "").await;
        let mut head = head.headers;
        head.remove("date");
        get.headers.remove("date");
        assert_eq!(head, get.headers);
    }
    let world = World::new().await;
    world.film("f", "film.mkv", &video(10_000), 700);
    world.ask("HEAD", "/v1/stream/f", "", "").await;
    assert_eq!(world.provider.asked(), [""; 0]);
}

#[tokio::test]
async fn a_file_nobody_prepared_is_not_a_bad_source() {
    let world = World::new().await;
    let unknown = (404, "unknown_file".to_owned(), false);
    assert_eq!(world.get("f").await.reason(), unknown);
    assert_eq!(world.ask("HEAD", "/v1/stream/f", "", "").await.status, 404);
    // Its bytes would end after its last piece.
    let mut parts = world.volumes("f", &video(1000), 1000, 300);
    parts[0].data.end += 34;
    let meta = FileMeta::Multipart(MultipartFile { parts, crypt: None });
    world.add(catalog_file("f", "film.mkv", meta));
    assert_eq!(world.get("f").await.reason(), unknown);
}

#[tokio::test]
async fn an_empty_file_is_an_empty_answer() {
    let world = World::new().await;
    world.film("f", "film.mkv", &[], 700);
    let got = world.part("f", "0-").await;
    assert_eq!((got.status, got.header("content-length")), (200, "0"));
}

/// Ranges that start and end one before, at and one after each of `edges`.
fn around(edges: &[usize], len: usize) -> Vec<std::ops::Range<usize>> {
    let near = |&e: &usize| [e.saturating_sub(1), e, e + 1];
    let edges: Vec<_> = edges.iter().flat_map(near).filter(|&e| e <= len).collect();
    let pairs = |&a: &usize| edges.iter().map(move |&b| (a, b));
    let pairs = edges.iter().flat_map(pairs);
    pairs.filter(|(a, b)| a < b).map(|(a, b)| a..b).collect()
}

#[tokio::test]
async fn a_film_in_an_archive_comes_without_the_archives_own_bytes() {
    let world = World::new().await;
    let film = video(5000);
    world.archive("f", "film.mkv", &film, 2000, 300);
    // 223: the end of the first piece, of which 77 bytes are the archive's.
    world
        .compare("f", &film, around(&[0, 223, 2000, 4000, 5000], 5000))
        .await;
    same(&world.get("f").await.body, &film, "whole");
}

#[tokio::test]
async fn an_encrypted_film_is_decrypted_from_any_byte() {
    let world = World::new().await;
    let film = video(5003);
    let parts = world.volumes("f", &encrypt(&film), 1999, 300);
    let meta = FileMeta::Multipart(MultipartFile {
        parts,
        crypt: Some(crypt(film.len())),
    });
    world.add(catalog_file("f", "film.mkv", meta));
    world
        .compare("f", &film, around(&[0, 16, 32, 1999, 3998, 5003], 5003))
        .await;
    same(&world.get("f").await.body, &film, "whole");
}

#[tokio::test]
async fn a_film_of_separately_encrypted_slices_is_put_together() {
    let world = World::new().await;
    let film = video(3000);
    let mut slices = Vec::new();
    for (n, (part, skip)) in [(0..1000, 0_u8), (1000..1001, 15), (1001..3000, 5)]
        .into_iter()
        .enumerate()
    {
        let plain = [&vec![0xAA; skip.into()][..], &film[part]].concat();
        slices.push(Slice {
            parts: world.volumes(&format!("f{n}"), &encrypt(&plain), 700, 300),
            crypt: crypt(plain.len()),
            skip,
        });
    }
    let meta = FileMeta::Sliced(SlicedFile { slices });
    world.add(catalog_file("f", "film.mkv", meta));
    world
        .compare("f", &film, around(&[0, 11, 1000, 3000], 3000))
        .await;
    same(&world.get("f").await.body, &film, "whole");
}

#[tokio::test]
async fn a_film_without_its_first_piece_is_a_bad_source() {
    let world = World::new().await;
    let film = video(5000);
    let want = (404, "missing_articles".to_owned(), true);
    // An mkv may have filled holes, an avi has another limit, and an archive's first piece is the volume's.
    for name in ["a.mkv", "a.avi", "a.ts"] {
        let id = name.replace('.', "");
        world.film(&id, name, &film, 500);
        world.provider.fault(&format!("{id}-0@x"), Fault::Gone);
        assert_eq!(world.get(&id).await.reason(), want, "{name}");
        assert_eq!(world.part(&id, "0-9").await.reason(), want, "{name} again");
        let later = world.part(&id, "500-").await;
        assert_eq!(later.status, 206, "{name}");
        same(&later.body, &film[500..], name);
    }
    world.archive("r", "a.mkv", &film, 2000, 500);
    world.provider.fault("r-0-0@x", Fault::Gone);
    assert_eq!(world.get("r").await.reason(), want);
}

#[tokio::test]
async fn a_film_whose_first_piece_is_corrupt_is_refused_once_that_is_known() {
    let world = World::new().await;
    world.film("f", "film.mkv", &video(5000), 500);
    world.provider.fault("f-0@x", Fault::Corrupt);
    // Its bytes go out as they come, and its checksum comes last.
    let first = world.get("f").await;
    assert!(first.status == 404 || !first.whole());
    let want = (404, "missing_articles".to_owned(), true);
    assert_eq!(world.get("f").await.reason(), want);
}

/// Plays a film of 200 pieces with `gone` of them missing in a row from the sixth on. A stream that breaks off loses
/// what its connection has not sent yet, so the provider says they are missing only once the player has all before them.
async fn with_hole(world: &World, name: &str, gone: usize) -> (bool, Vec<u8>, Vec<u8>) {
    let id = format!("{}{gone}", name.replace('.', ""));
    let film = video(200_000);
    world.film(&id, name, &film, 1000);
    for i in 5..5 + gone {
        world
            .provider
            .fault(&format!("{id}-{i}@x"), Fault::GoneHeld);
    }
    world.provider.hold(true);
    let path = format!("/v1/stream/{id}");
    let mut s = world.open("GET", &path, "", "").await;
    let wait = tokio::time::timeout(Duration::from_secs(15), read_some(&mut s, 5000));
    let before = wait.await.expect("the pieces before the hole");
    world.provider.hold(false);
    let got = read_on(before, s).await;
    assert_eq!(got.status, 200);
    (got.whole(), got.body, film)
}

#[tokio::test]
async fn a_small_hole_is_filled_and_a_big_one_ends_the_stream() {
    let world = World::new().await;
    for (name, most) in [("a.mkv", 4), ("a.avi", 2)] {
        for gone in [0, 1, most - 1, most, most + 1] {
            let (whole, got, mut film) = with_hole(&world, name, gone).await;
            assert_eq!(whole, gone <= most, "{name}, {gone} missing");
            film[5000..5000 + 1000 * gone].fill(0);
            // One that ends says so at the latest where no more is filled.
            let n = got.len();
            let ends = if whole {
                film.len()..=film.len()
            } else {
                5000..=5000 + 1000 * most
            };
            assert!(ends.contains(&n), "{name}, {gone} missing: {n} bytes came");
            same(&got, &film[..n], &format!("{name}, {gone} missing"));
        }
    }
}

#[tokio::test]
async fn a_seek_into_a_big_hole_is_refused_and_into_a_small_one_is_filled() {
    let world = World::new().await;
    let film = video(200_000);
    world.film("f", "film.mkv", &film, 1000);
    for i in (50..55).chain([100]) {
        world.provider.fault(&format!("f-{i}@x"), Fault::Gone);
    }
    let small = world.part("f", "100000-101999").await;
    assert_eq!(small.status, 206);
    let filled = [&[0; 1000], &film[101_000..102_000]].concat();
    same(&small.body, &filled, "small");
    let into_its_end = world.part("f", "54000-55999").await;
    assert_eq!(into_its_end.status, 206, "one piece of it is filled");
    // It breaks off so soon that its head may be lost too.
    let range = "Range: bytes=50000-\r\n";
    let big = world.open("GET", "/v1/stream/f", range, "").await;
    assert!(read_all(big).await < 150_000, "five in a row are not");
    let want = (404, "missing_articles".to_owned(), true);
    assert_eq!(world.part("f", "50000-").await.reason(), want);
}

/// Bytes as a transport stream has them: packets of 188 bytes, each with its sync byte.
fn transport_stream(packets: usize) -> Vec<u8> {
    let mut film = video(188 * packets);
    film.iter_mut().step_by(188).for_each(|b| *b = 0x47);
    film
}

#[tokio::test]
async fn a_hole_in_a_transport_stream_is_null_packets_where_its_packets_fall() {
    let world = World::new().await;
    let film = transport_stream(500);
    world.film("plain", "film.ts", &film, 1000);
    world.archive("inside", "film.ts", &film, 4000, 1000);
    world.provider.fault("plain-3@x", Fault::Gone);
    world.provider.fault("inside-1-1@x", Fault::Gone);
    // The second volume's second piece, less the 77 bytes of its archive header.
    for (id, hole) in [("plain", 3000..4000), ("inside", 4923..5923)] {
        let got = world.get(id).await;
        assert!(got.whole(), "{id}");
        same(&got.body[..hole.start], &film[..hole.start], id);
        same(&got.body[hole.end..], &film[hole.end..], id);
        let mut nulls = 0;
        for at in (0..film.len()).step_by(188) {
            let packet = &got.body[at..at + 188];
            if hole.contains(&at) && at + 188 <= hole.end {
                assert_eq!(
                    packet[..4],
                    [0x47, 0x1F, 0xFF, 0x10],
                    "{id}: packet at {at}"
                );
                nulls += 1;
            } else if at + 188 <= hole.start || at >= hole.end {
                same(packet, &film[at..at + 188], id);
            }
        }
        assert!(nulls >= 4, "{id}: {nulls}");
        // A seek into the middle of the hole gives the same bytes.
        let part = world
            .part(id, &format!("{}-{}", hole.start + 300, hole.end + 99))
            .await;
        same(&part.body, &got.body[hole.start + 300..hole.end + 100], id);
    }
}

#[tokio::test]
async fn a_hole_in_an_encrypted_film_is_filler_and_not_decrypted_noise() {
    let world = World::new().await;
    let film = transport_stream(500);
    for (name, filler) in [("film.mkv", [0; 4]), ("film.ts", [0x47, 0x1F, 0xFF, 0x10])] {
        let id = name.replace('.', "");
        let parts = world.volumes(&id, &encrypt(&film), 4000, 1000);
        let meta = FileMeta::Multipart(MultipartFile {
            parts,
            crypt: Some(crypt(film.len())),
        });
        world.add(catalog_file(&id, name, meta));
        world.provider.fault(&format!("{id}-1-1@x"), Fault::Gone);
        // The piece is 4923..5923; each block needs the one before it, so the last one spoils one more.
        let hole = 4912..5952;
        let got = world.get(&id).await;
        assert!(got.whole(), "{name}");
        same(&got.body[..hole.start], &film[..hole.start], name);
        same(&got.body[hole.end..], &film[hole.end..], name);
        for at in (0..film.len()).step_by(188) {
            if hole.start <= at && at + 188 <= hole.end {
                assert_eq!(got.body[at..at + 4], filler, "{name}: packet at {at}");
            }
        }
        for from in [hole.start, 5000, 5922, 5923, 5936, hole.end - 1, hole.end] {
            let part = world.part(&id, &format!("{from}-{}", hole.end + 99)).await;
            same(
                &part.body,
                &got.body[from..hole.end + 100],
                &format!("{name} from {from}"),
            );
        }
    }
}

#[tokio::test]
async fn no_answer_from_a_provider_is_not_the_sources_fault() {
    let world = World::new().await;
    world.film("f", "film.mkv", &video(5000), 500);
    let want = (503, "provider_unavailable".to_owned(), false);
    world.provider.fault("f-0@x", Fault::Refused);
    assert_eq!(world.get("f").await.reason(), want);
    world.film("g", "film.mkv", &video(5000), 500);
    world.configure(json!({"providers": []})).await;
    assert_eq!(world.get("g").await.reason(), want);
}

/// Has a repair for the piece `f-2@x`.
struct OneRepair(Vec<u8>);

impl RepairLookup for OneRepair {
    fn lookup(self: Arc<Self>, key: RepairKey<'_>) -> Option<ArticleFuture<'_, Option<Body>>> {
        if !matches!(key, RepairKey::Article("f-2@x")) {
            return None;
        }
        Some(Box::pin(async move {
            Ok(Some(Body {
                data: self.0.clone().into(),
                offset: 1000,
                file_size: 5000,
                part: None,
                total: None,
                announced: 500,
            }))
        }))
    }
}

#[tokio::test]
async fn a_repaired_piece_is_played_and_never_a_hole() {
    let film = video(5000);
    let world = World::with(Arc::new(OneRepair(film[1000..1500].to_vec()))).await;
    world.film("f", "film.mkv", &film, 500);
    world.provider.fault("f-2@x", Fault::Gone);
    world
        .configure(json!({"settings": {"check_ahead": true}}))
        .await;
    same(&world.get("f?biome=tv").await.body, &film, "repaired");
    assert_eq!(world.provider.asks("BODY", "f-2@x"), 0);
    let live = world.ask("GET", "/v1/live", "", "").await.json();
    assert_eq!(live["copies"][0]["missing"], 0, "{live}");
}

/// Opens a stream whose film is not sent to its end, and waits for its first bytes.
async fn hold(world: &World, query: &str) -> (u16, tokio::net::UnixStream) {
    let mut s = world
        .open("GET", &format!("/v1/stream/f{query}"), "", "")
        .await;
    let mut head = [0; 12];
    s.read_exact(&mut head).await.expect("a status line");
    let status = String::from_utf8_lossy(&head[9..]).parse();
    (status.expect("a status"), s)
}

async fn world_with_a_long_film() -> World {
    let world = World::new().await;
    world.film("f", "film.mkv", &video(20_000_000), 700_000);
    world
}

#[tokio::test]
async fn as_many_streams_as_the_limit_allows() {
    let world = world_with_a_long_film().await;
    for limit in [1, 2, 3] {
        world
            .configure(json!({"limits": {"maxStreams": limit}}))
            .await;
        let mut open = Vec::new();
        for n in 1..=limit {
            let (status, s) = hold(&world, "").await;
            assert_eq!(status, 200, "stream {n} of {limit}");
            open.push(s);
        }
        let over = world.get("f").await;
        assert_eq!(over.reason(), (503, "busy".to_owned(), false), "{limit}");
        let head = world.ask("HEAD", "/v1/stream/f", "", "").await;
        assert_eq!(head.status, 200, "a HEAD does not count");
        open.pop();
        let again = async {
            while hold(&world, "").await.0 != 200 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), again)
            .await
            .expect("a closed stream gives its place back");
        drop(open);
        world.configure(json!({})).await;
        assert_eq!(world.part("f", "0-9").await.status, 206, "no limit");
    }
    let none = json!({"providers": [], "limits": {"maxStreams": 0}});
    assert_eq!(world.post("/v1/config", &none).await.status, 400);
}

#[tokio::test]
async fn a_biomes_limit_counts_its_own_streams_alone() {
    let world = world_with_a_long_film().await;
    let limits = json!({"limits": {"maxStreams": 4, "maxStreamsPerBiome": 2}});
    world.configure(limits).await;
    let mut open = Vec::new();
    for (query, want) in [
        ("?biome=a", 200),
        ("?biome=a", 200),
        ("?biome=a", 503),
        ("?biome=b", 200),
        ("", 200),
        ("?biome=b", 503),
        ("", 503),
    ] {
        let (status, s) = hold(&world, query).await;
        assert_eq!(status, want, "{query:?} with {} open", open.len());
        if status == 200 {
            open.push(s);
        }
    }
}

#[tokio::test]
async fn a_refused_stream_gives_its_place_back() {
    let world = World::new().await;
    world.film("f", "film.mkv", &video(5000), 500);
    world.provider.fault("f-0@x", Fault::Gone);
    world.configure(json!({"limits": {"maxStreams": 1}})).await;
    for _ in 0..3 {
        assert_eq!(world.get("f").await.status, 404);
    }
}

#[tokio::test]
async fn an_open_stream_ends_when_the_program_stops() {
    let world = world_with_a_long_film().await;
    let (_, s) = hold(&world, "").await;
    world.app.stop.cancel();
    let ended = tokio::time::timeout(Duration::from_secs(1), read_all(s)).await;
    assert!(ended.is_ok_and(|n| n < 20_000_000), "it broke off");
}

async fn read_all(mut s: tokio::net::UnixStream) -> usize {
    let mut all = Vec::new();
    let _ = s.read_to_end(&mut all).await;
    all.len()
}

#[tokio::test]
async fn a_playing_film_has_a_row_until_nobody_watches_it_for_a_while() {
    let world = world_with_a_long_film().await;
    let row = async || world.ask("GET", "/v1/live", "", "").await.json()["copies"].clone();
    let (_, s) = hold(&world, "").await;
    let playing = row().await;
    assert_eq!(playing[0]["id"], "f");
    assert_eq!(playing[0]["playing"], true);
    assert_eq!(playing[0]["total"], 29);
    drop(s);
    let stopped = async {
        while row().await[0]["playing"] != false {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), stopped)
        .await
        .expect("it stops playing");
    tokio::time::pause();
    for (wait, rows) in [(25, 1), (10, 0)] {
        tokio::time::advance(Duration::from_secs(wait)).await;
        tokio::time::sleep(Duration::from_millis(1)).await;
        assert_eq!(row().await.as_array().map(Vec::len), Some(rows), "{wait}");
    }
}

#[tokio::test]
async fn two_streams_of_one_film_ask_for_each_piece_once() {
    let world = World::new().await;
    let film = video(50_000);
    world.film("f", "film.mkv", &film, 1000);
    let (a, b) = tokio::join!(world.get("f"), world.get("f"));
    same(&a.body, &film, "one");
    same(&b.body, &film, "the other");
    assert_eq!(world.provider.asks("BODY", "f-"), 50);
}

#[tokio::test]
async fn a_request_half_way_is_read_without_the_pieces_before_it() {
    let world = World::new().await;
    let film = video(50_000);
    world.film("f", "film.mkv", &film, 1000);
    let s = world
        .open("GET", "/v1/stream/f", "Range: bytes=25000-26999\r\n", "")
        .await;
    same(&read(s).await.body, &film[25_000..27_000], "two pieces");
    let mut asked = world.provider.asked();
    asked.sort();
    assert_eq!(asked, ["BODY f-25@x", "BODY f-26@x"]);
    until("its film is known", || {
        world.provider.asks("BODY", "f-") == 2
    })
    .await;
}
