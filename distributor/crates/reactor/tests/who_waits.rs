//! Who waits for a Prepare: a copy a viewer pressed is served before one that is prepared in the background, and a press
//! on a copy under way raises it, with nothing asked twice.

mod stream_world;

use std::collections::HashMap;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::time::{Duration, Instant};

use base64::Engine as _;
use reactor::types::Lane;
use serde_json::{Value, json};
use stream_world::{Answer, Fault, World, until, video};

/// Not smaller, for a Prepare reads the first 256 KB one piece after the other.
const PIECE: usize = 8 * 1024;
/// So many places the questions of one connection have: `stat_inflight`.
const QUESTIONS: usize = 10;
/// The connections of these plans.
const PLAN: usize = 4;

async fn world(plan: usize) -> World {
    world_of(plan, 10.0, 10.0).await
}

/// A far provider, so that what is asked waits there, and the pieces of a Gate take their time.
async fn world_of(plan: usize, slow_copy_sec: f64, retry_late_sec: f64) -> World {
    let world = World::new().await;
    world.provider.far_away(Duration::from_millis(10));
    let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                          "password": "p", "connections": plan});
    // Pin 750 so the 500- and 740-piece races below ask for every posted piece.
    let settings = json!({"check_ahead": false, "gate_threshold": 750, "slow_copy_sec": slow_copy_sec, "retry_late_sec": retry_late_sec});
    world
        .configure(json!({"providers": [provider], "settings": settings}))
        .await;
    world
}

/// A film's bytes, with Matroska's first ones.
fn film(len: usize) -> Vec<u8> {
    let mut film = video(len);
    film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]);
    film
}

/// Posts a film of `pieces`: what a Prepare of it asks for, as job `name`.
fn posted(world: &World, name: &str, pieces: usize, lane: &str) -> Value {
    let files = [(format!("{name}.2024.mkv"), film(pieces * PIECE))];
    posted_files(world, name, &files, lane)
}

/// Posts these files, their pieces named `<name><file>-<number>@x`, or without the file when there is only one.
fn posted_files(world: &World, name: &str, files: &[(String, Vec<u8>)], lane: &str) -> Value {
    posted_in(world, name, files, lane, PIECE)
}

/// The same, in pieces of so many bytes.
fn posted_in(
    world: &World,
    name: &str,
    files: &[(String, Vec<u8>)],
    lane: &str,
    piece: usize,
) -> Value {
    let mut nzb = "<nzb>".to_owned();
    for (at, (file, bytes)) in files.iter().enumerate() {
        let ids = if files.len() == 1 {
            name.to_owned()
        } else {
            format!("{name}{at}-")
        };
        let posted = world.provider.post(&ids, bytes, piece);
        let pieces = posted.items.len();
        write!(
            nzb,
            "<file subject='\"{file}\" yEnc (1/{pieces})'><segments>"
        )
        .expect("text");
        for (i, piece) in posted.items.iter().enumerate() {
            let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
            write!(
                nzb,
                "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
            )
            .expect("text");
        }
        nzb += "</segments></file>";
    }
    nzb += "</nzb>";
    json!({"jobId": name, "key": name, "lane": lane, "release": {"title": format!("{name}.2024")},
           "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)})
}

/// A number as RAR5 writes it.
fn vint(mut n: usize) -> Vec<u8> {
    let mut out = Vec::new();
    while n > 127 {
        out.push(u8::try_from(n & 127).expect("7 bits") | 128);
        n >>= 7;
    }
    out.push(u8::try_from(n).expect("7 bits"));
    out
}

fn rar5_block(content: &[u8]) -> Vec<u8> {
    let sized = [vint(content.len()), content.to_vec()].concat();
    [crc32fast::hash(&sized).to_le_bytes().to_vec(), sized].concat()
}

/// A film in a scrambled RAR5 set of `parts`, two pieces each: only the parts' own headers say their order, so a Prepare
/// has to open every one.
fn scrambled(name: &str, parts: usize, piece: usize) -> Vec<(String, Vec<u8>)> {
    let film = film(parts * (piece + piece / 2));
    let inside = format!("{name}.2024.mkv");
    let volumes = film.chunks(piece + piece / 2).enumerate();
    volumes
        .map(|(i, data)| {
            let more = i + 1 < parts;
            let mut main = [vint(1), vint(0), vint(if i > 0 { 3 } else { 1 })].concat();
            if i > 0 {
                main.extend(vint(i));
            }
            let flags = 2 | (usize::from(i > 0) * 8) | (usize::from(more) * 16);
            let mut file = [vint(2), vint(flags)].concat();
            for n in [data.len(), 0, film.len(), 0, 0, 0, inside.len()] {
                file.extend(vint(n));
            }
            file.extend(inside.bytes());
            let end = [vint(5), vint(0), vint(usize::from(more))].concat();
            let volume = [
                b"Rar!\x1a\x07\x01\x00".to_vec(),
                rar5_block(&main),
                rar5_block(&file),
                data.to_vec(),
                rar5_block(&end),
            ];
            assert_ne!(parts % 7, 0, "two parts would share a name");
            let number = 100 + (i * 7 + 3) % parts;
            (
                format!("d41d8cd98f00b204e9800998.{number}"),
                volume.concat(),
            )
        })
        .collect()
}

/// The same copy, asked for by another job in another lane.
fn asked_again(asked: &Value, job: &str, lane: &str) -> Value {
    let mut again = asked.clone();
    again["jobId"] = job.into();
    again["lane"] = lane.into();
    again
}

async fn prepare(world: &World, asked: &Value) -> Answer {
    tokio::time::timeout(Duration::from_secs(20), world.post("/v1/prepare", asked))
        .await
        .expect("an answer")
}

async fn raise(world: &World, job: &str) -> u16 {
    let path = format!("/v1/jobs/{job}/raise");
    world.ask("POST", &path, "", "").await.status
}

/// How many pieces of `name` the Gate asked for.
fn questions(world: &World, name: &str) -> usize {
    world.provider.asks("STAT", name)
}

/// Its Gate is well under way.
async fn begun(world: &World, name: &str) {
    until("its Gate asks", || {
        questions(world, name) >= 2 * PLAN * QUESTIONS
    })
    .await;
}

/// No piece of `name` was asked for twice in the same way.
#[track_caller]
fn nothing_twice(world: &World, name: &str) {
    let mut times = HashMap::<String, usize>::new();
    for line in world.provider.asked() {
        if line.contains(&format!(" {name}")) {
            *times.entry(line).or_default() += 1;
        }
    }
    let twice: Vec<_> = times.iter().filter(|(_, n)| **n > 1).collect();
    assert!(twice.is_empty(), "asked for more than once: {twice:?}");
}

/// The Head start began first, with questions alone or with the many parts of an archive, and the pressed copy needs
/// each kind of work: questions, archive parts, the video's start. Before a request of the pressed copy stands no more
/// than what one connection had been sent already, and while the pressed copy asks all it may the Head start asks for
/// nothing new.
#[tokio::test(flavor = "multi_thread")]
async fn a_pressed_copy_is_served_before_a_head_starts() {
    for early_in_archive in [false, true] {
        for pressed_in_archive in [false, true] {
            let world = world(PLAN).await;
            let head_start = if early_in_archive {
                posted_files(
                    &world,
                    "early",
                    &scrambled("early", 351, PIECE),
                    "background",
                )
            } else {
                posted(&world, "early", 740, "background")
            };
            let pressed = if pressed_in_archive {
                posted_files(
                    &world,
                    "pressed",
                    &scrambled("pressed", 151, PIECE),
                    "blocking",
                )
            } else {
                posted(&world, "pressed", 302, "blocking")
            };
            let press = async {
                begun(&world, "early").await;
                let of_early =
                    || world.provider.asks("STAT", "early") + world.provider.asks("BODY", "early");
                let before = of_early();
                let said = prepare(&world, &pressed);
                let all_asked = async {
                    until("each piece of the pressed copy is asked for", || {
                        questions(&world, "pressed") == 302
                    })
                    .await;
                    of_early() - before
                };
                tokio::join!(said, all_asked)
            };
            let (early, (said, meanwhile)) = tokio::join!(prepare(&world, &head_start), press);
            let case =
                format!("early in an archive {early_in_archive}, pressed {pressed_in_archive}");
            assert_eq!(early.status, 200, "{case}: {}", early.json());
            assert_eq!(said.status, 200, "{case}: {}", said.json());
            let ahead = world.provider.stood_behind("pressed", "early");
            let most = ahead.iter().max().copied().unwrap_or(0);
            eprintln!(
                "{case}: at most {most} before one of the pressed copy, {meanwhile} meanwhile"
            );
            assert!(
                most <= QUESTIONS,
                "{case}: {most} before one of the pressed copy"
            );
            assert!(
                meanwhile <= 2 * PLAN * QUESTIONS,
                "{case}: {meanwhile} requests of the Head start went out while the pressed copy still asked"
            );
        }
    }
}

/// A copy with a piece that never comes, prepared in the background with nothing else going on, is left as a viewer's is.
#[tokio::test(flavor = "multi_thread")]
async fn a_head_starts_slow_copy_is_left_when_nothing_goes_before_it() {
    let world = world_of(PLAN, 1.0, 10.0).await;
    let asked = posted(&world, "early", 100, "background");
    world.provider.fault("early90@x", Fault::Held);
    world.provider.hold(true);
    let began = Instant::now();
    let said = prepare(&world, &asked).await;
    let took = began.elapsed();
    world.provider.hold(false);
    assert_eq!(said.reason(), (504, "slow".to_owned(), false));
    assert!(
        (1.0..2.0).contains(&took.as_secs_f64()),
        "it took {took:?}, not 1 s"
    );
}

/// The Head start's clock stands still while a pressed copy goes before it, and goes on after that.
#[tokio::test(flavor = "multi_thread")]
async fn a_head_starts_clock_stands_still_while_a_pressed_copy_goes_first() {
    let world = world_of(20, 1.0, 10.0).await;
    let early = posted(&world, "early", 100, "background");
    let pressed = posted(&world, "pressed", 100, "blocking");
    for held in ["early90@x", "pressed90@x"] {
        world.provider.fault(held, Fault::Held);
    }
    world.provider.hold(true);
    let began = Instant::now();
    let press = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        prepare(&world, &pressed).await
    };
    let early = async {
        let said = prepare(&world, &early).await;
        (said, began.elapsed())
    };
    // The pressed copy is slow too, and left after 1 s: from 0.5 to 1.5 s.
    let ((early, took), pressed) = tokio::join!(early, press);
    world.provider.hold(false);
    assert_eq!(pressed.reason().1, "slow");
    assert_eq!(early.reason().1, "slow");
    assert!(
        (1.9..3.0).contains(&took.as_secs_f64()),
        "it took {took:?}, not 1 s of its own and 1 s of the pressed copy's"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_head_starts_clock_stands_still_while_a_film_plays() {
    let world = world_of(PLAN, 1.0, 10.0).await;
    world.film("film", "Film.mkv", &film(20 * PIECE), PIECE);
    let asked = posted(&world, "early", 100, "background");
    let late = Fault::Late(Duration::from_millis(1800));
    world.provider.fault("early90@x", late);
    assert_eq!(world.part("film?biome=tv", "0-1000").await.status, 206);
    let said = prepare(&world, &asked).await;
    assert_eq!(said.status, 200, "{}", said.json());
}

/// The app looks at the first byte of each copy it prepared. That is no film that plays.
#[tokio::test(flavor = "multi_thread")]
async fn a_head_starts_clock_goes_on_beside_a_film_only_the_app_looked_at() {
    let world = world_of(PLAN, 1.0, 10.0).await;
    world.film("film", "Film.mkv", &film(20 * PIECE), PIECE);
    let asked = posted(&world, "early", 100, "background");
    world.provider.fault("early90@x", Fault::Held);
    world.provider.hold(true);
    assert_eq!(world.part("film", "0-0").await.status, 206);
    let began = Instant::now();
    let said = prepare(&world, &asked).await;
    let took = began.elapsed();
    world.provider.hold(false);
    assert_eq!(said.reason(), (504, "slow".to_owned(), false));
    assert!(took < Duration::from_secs(2), "it took {took:?}, not 1 s");
}

/// From the press on, what is left of the Gate has as long as a pressed copy's whole Gate.
#[tokio::test(flavor = "multi_thread")]
async fn a_raised_copys_time_counts_from_the_press() {
    let world = world_of(PLAN, 1.0, 10.0).await;
    let asked = posted(&world, "early", 100, "background");
    world.provider.fault("early90@x", Fault::Held);
    world.provider.hold(true);
    let began = Instant::now();
    let press = async {
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(raise(&world, "early").await, 204);
    };
    let (said, ()) = tokio::join!(prepare(&world, &asked), press);
    let took = began.elapsed();
    world.provider.hold(false);
    assert_eq!(said.reason().1, "slow");
    assert!(
        (1.6..2.6).contains(&took.as_secs_f64()),
        "it took {took:?}, not 1 s from the press at 0.7 s"
    );
}

/// The connection that holds a piece back answers nothing: another one is asked, for a Head start too.
#[tokio::test(flavor = "multi_thread")]
async fn a_head_starts_late_piece_is_asked_for_again() {
    let world = world_of(PLAN, 10.0, 0.3).await;
    let asked = posted(&world, "early", 100, "background");
    world.provider.fault("early90@x", Fault::Held);
    world.provider.hold(true);
    let again = async {
        let began = Instant::now();
        until("the late piece is asked for again", || {
            world.provider.asks("STAT", "early90@x") == 2
        })
        .await;
        let took = began.elapsed();
        world.provider.hold(false);
        // The client gives up on a silent connection by itself, after 10 s.
        assert!(took < Duration::from_secs(3), "only after {took:?}");
    };
    let (said, ()) = tokio::join!(prepare(&world, &asked), again);
    assert_eq!(said.status, 200, "{}", said.json());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_press_raises_the_copy_under_way() {
    let world = world(PLAN).await;
    let other = posted(&world, "other", 700, "background");
    let pressed = posted(&world, "pressed", 500, "background");
    let press = async {
        begun(&world, "other").await;
        begun(&world, "pressed").await;
        let (others, logins) = (questions(&world, "other"), world.provider.logins());
        assert_eq!(raise(&world, "pressed").await, 204);
        until("the pressed copy is asked for whole", || {
            questions(&world, "pressed") == 500
        })
        .await;
        let meanwhile = questions(&world, "other") - others;
        // Background work left the last connection to it, and it may open that one.
        assert!(world.provider.logins() <= logins + 1);
        until("every connection is still open", || {
            world.provider.open() == world.provider.logins()
        })
        .await;
        meanwhile
    };
    let (one, two, meanwhile) =
        tokio::join!(prepare(&world, &other), prepare(&world, &pressed), press);
    assert_eq!((one.status, two.status), (200, 200));
    assert!(
        meanwhile <= 150,
        "{meanwhile} questions of the other went before the last of the pressed copy"
    );
    nothing_twice(&world, "pressed");
}

/// The clicked entry is a copy the Head start has under way: another job, the same copy.
#[tokio::test(flavor = "multi_thread")]
async fn a_press_on_the_same_copy_joins_the_work_under_way() {
    let world = world(PLAN).await;
    let other = posted(&world, "other", 700, "background");
    let head_start = posted(&world, "pressed", 500, "background");
    let press = async {
        begun(&world, "other").await;
        begun(&world, "pressed").await;
        let others = questions(&world, "other");
        let click = asked_again(&head_start, "click", "blocking");
        let all_asked = async {
            until("the pressed copy is asked for whole", || {
                questions(&world, "pressed") == 500
            })
            .await;
            questions(&world, "other") - others
        };
        tokio::join!(prepare(&world, &click), all_asked)
    };
    let (_, first, (second, meanwhile)) =
        tokio::join!(prepare(&world, &other), prepare(&world, &head_start), press);
    assert_eq!((first.status, second.status), (200, 200));
    let (first_json, second_json) = (first.json(), second.json());
    assert_eq!(first_json["fileId"], second_json["fileId"]);
    assert_eq!(first_json["libraryHit"], false, "{first_json}");
    assert_eq!(second_json["libraryHit"], true, "{second_json}");
    for step in ["parseMs", "gateMs", "archiveMs", "durationMs"] {
        assert_eq!(second_json["timings"][step], 0, "{step}: {second_json}");
    }
    assert!(second_json["timings"]["totalMs"].is_u64(), "{second_json}");
    assert!(
        meanwhile <= 150,
        "{meanwhile} questions of the other went before the last of the pressed copy"
    );
    nothing_twice(&world, "pressed");
}

/// `maxPrepares` counts unique works under way, not callers joined on the same key.
#[tokio::test(flavor = "multi_thread")]
async fn a_joined_copy_takes_no_second_prepare_place() {
    let world = World::new().await;
    world.provider.far_away(Duration::from_millis(10));
    let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                          "password": "p", "connections": PLAN});
    let settings = json!({"check_ahead": false, "slow_copy_sec": 10.0, "retry_late_sec": 10.0});
    world
        .configure(
            json!({"providers": [provider], "settings": settings, "limits": {"maxPrepares": 1}}),
        )
        .await;
    let head_start = posted(&world, "pressed", 500, "background");
    let click = asked_again(&head_start, "click", "blocking");
    let another = posted(&world, "another", 100, "blocking");
    let callers = async {
        begun(&world, "pressed").await;
        let busy = prepare(&world, &another).await;
        let joined = prepare(&world, &click).await;
        (busy, joined)
    };
    let (first, (busy, joined)) = tokio::join!(prepare(&world, &head_start), callers);
    assert_eq!(busy.reason(), (503, "busy".to_owned(), false));
    assert_eq!((first.status, joined.status), (200, 200));
    assert_eq!(first.json()["fileId"], joined.json()["fileId"]);
    assert_eq!(joined.json()["libraryHit"], true, "{}", joined.json());
}

/// Either of the two that ask for one copy may leave: the work goes on for the one that is left.
#[tokio::test(flavor = "multi_thread")]
async fn a_joined_copy_goes_on_for_who_is_left() {
    for (leaves, stays) in [("pressed", "click"), ("click", "pressed")] {
        let world = world(PLAN).await;
        let head_start = posted(&world, "pressed", 500, "background");
        let click = asked_again(&head_start, "click", "blocking");
        let press = async {
            begun(&world, "pressed").await;
            let leave = async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let path = format!("/v1/jobs/{leaves}");
                assert_eq!(world.ask("DELETE", &path, "", "").await.status, 204);
            };
            tokio::join!(prepare(&world, &click), leave).0
        };
        let (first, second) = tokio::join!(prepare(&world, &head_start), press);
        let of = |job| if job == "click" { &second } else { &first };
        assert_eq!(
            of(leaves).reason().1,
            "cancelled",
            "{leaves} left and is told so"
        );
        assert_eq!(of(stays).status, 200, "{}", of(stays).json());
        nothing_twice(&world, "pressed");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_nobody_asks_for_any_more_is_let_go_of() {
    let world = world(PLAN).await;
    let head_start = posted(&world, "pressed", 700, "background");
    let click = asked_again(&head_start, "click", "blocking");
    let both_leave = async {
        begun(&world, "pressed").await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        for job in ["pressed", "click"] {
            let path = format!("/v1/jobs/{job}");
            assert_eq!(world.ask("DELETE", &path, "", "").await.status, 204);
        }
    };
    let joined = async {
        begun(&world, "pressed").await;
        prepare(&world, &click).await
    };
    let (first, second, ()) = tokio::join!(prepare(&world, &head_start), joined, both_leave);
    assert_eq!(first.reason().1, "cancelled");
    assert_eq!(second.reason().1, "cancelled");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let asked = questions(&world, "pressed");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(questions(&world, "pressed"), asked, "it is still asked for");
    assert!(asked < 700, "it was let go of before its end");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_that_is_not_there_cannot_be_raised() {
    let world = world(PLAN).await;
    let said = world.ask("POST", "/v1/jobs/none/raise", "", "").await;
    assert_eq!(said.reason(), (404, "unknown_job".to_owned(), false));
}

/// A Head start's Prepare counts as any other: what it opened for itself is given back one second after it.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_head_starts_prepare_its_spare_connections_are_closed() {
    let world = world(100).await;
    let asked = posted(&world, "early", 900, "background");
    let said = prepare(&world, &asked).await;
    assert_eq!(said.status, 200, "{}", said.json());
    assert!(world.provider.peak() > 12, "{}", world.provider.peak());
    assert!(world.provider.peak() <= 94, "{}", world.provider.peak());
    until("the spare connections are closed", || {
        world.provider.open() == 12
    })
    .await;
}

/// What fills the background's share of the connections while a copy is pressed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Beside {
    Nothing,
    /// Nothing, and the connections are open already, as they are beside the other two.
    NothingButOpen,
    Questions,
    /// A Head start that reads a scrambled set of 351 parts.
    Archive,
}

/// How long a pressed copy of 800 pieces takes on a plan of 100, all sizes and the line a tenth of the real ones: pieces of
/// 70 KB on a line of 11 MB/s. Gives how long the background Prepare took, too.
async fn time_a_press(beside: Beside) -> (Duration, Option<Duration>) {
    const PIECE: usize = 70 * 1000;
    let world = world_of(100, 4.5, 0.5).await;
    let pressed = [("pressed.2024.mkv".to_owned(), film(800 * PIECE))];
    let pressed = posted_in(&world, "pressed", &pressed, "blocking", PIECE);
    let parts = scrambled("early", 351, PIECE);
    let archive = posted_in(&world, "early", &parts, "background", PIECE);
    world.provider.post("asked", &video(1000), 1000);
    world.provider.narrow(11_000_000);

    let app = &world.app;
    let ask = || async { app.usenet.stat(Lane::Background, "asked0@x").await };
    if beside == Beside::NothingButOpen {
        futures_util::future::join_all((0..1000).map(|_| ask())).await;
    }
    let over = AtomicBool::new(false);
    let background = async {
        let began = Instant::now();
        match beside {
            Beside::Nothing | Beside::NothingButOpen => return None,
            Beside::Questions => {
                let one = || async {
                    while !over.load(SeqCst) {
                        ask().await.expect("it is there");
                    }
                };
                futures_util::future::join_all((0..1000).map(|_| one())).await;
            }
            Beside::Archive => {
                let said = prepare(&world, &archive).await;
                assert_eq!(said.status, 200, "{}", said.json());
            }
        }
        Some(began.elapsed())
    };
    let press = async {
        match beside {
            Beside::Archive => {
                until("the archive is read", || {
                    world.provider.asks("BODY", "early") >= 100
                })
                .await;
            }
            Beside::Questions => tokio::time::sleep(Duration::from_millis(300)).await,
            Beside::Nothing | Beside::NothingButOpen => {}
        }
        let began = Instant::now();
        let said = prepare(&world, &pressed).await;
        let took = began.elapsed();
        over.store(true, SeqCst);
        assert_eq!(said.status, 200, "{}", said.json());
        eprintln!("{beside:?}: {took:?}, {}", said.json()["timings"]);
        took
    };
    let (background, took) = tokio::join!(background, press);
    (took, background)
}

/// How much later a pressed copy is ready beside background work than alone: compare these. One at a time
/// (`--test-threads=1`), on a quiet computer.
async fn time_presses(beside: Beside) {
    let mut all = Vec::new();
    for _ in 0..5 {
        all.push(time_a_press(beside).await);
    }
    all.sort();
    let (took, background) = all[2];
    eprintln!("[MEASURED] {beside:?}: {took:?} (middle of 5), the background work {background:?}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement"]
async fn a_press_alone() {
    time_presses(Beside::Nothing).await;
    time_presses(Beside::NothingButOpen).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement"]
async fn a_press_beside_questions() {
    time_presses(Beside::Questions).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement"]
async fn a_press_beside_an_archive() {
    time_presses(Beside::Archive).await;
}

/// How long a Head start's Prepare takes with nothing beside it, measured as above. Until 0.9.6 it was asked for as
/// `blocking`: compare the two lanes.
async fn time_alone(what: &str, files: &[(String, Vec<u8>)], piece: usize) {
    for lane in ["blocking", "background"] {
        let mut all = Vec::new();
        for _ in 0..5 {
            let world = world_of(100, 4.5, 0.5).await;
            let asked = posted_in(&world, "early", files, lane, piece);
            world.provider.narrow(11_000_000);
            let began = Instant::now();
            let said = prepare(&world, &asked).await;
            assert_eq!(said.status, 200, "{}", said.json());
            all.push(began.elapsed());
        }
        all.sort();
        eprintln!("[MEASURED] {what} alone, {lane}: {all:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measurement"]
async fn a_head_start_alone() {
    const PIECE: usize = 70 * 1000;
    let loose = [("early.2024.mkv".to_owned(), film(800 * PIECE))];
    time_alone("a film", &loose, PIECE).await;
    time_alone("an archive", &scrambled("early", 351, PIECE), PIECE).await;
}
