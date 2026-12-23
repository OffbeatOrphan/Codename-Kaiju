//! The memory and disk caches under the streamer, and `/v1/cache/clear`.

mod stream_world;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use infinidysk_stream::DiskStats;
use reactor::repair_hook::NoopRepair;
use reactor::types::CacheCaps;
use serde_json::{Value, json};
use stream_world::{World, same, until, video};

const MB: u64 = 1 << 20;
/// What a file of the disk cache holds before the article's name and its bytes.
const HEADER: u64 = 32;
const FLOOR: u64 = 1_000_000_000;

fn caps(memory: u64, disk: u64) -> Value {
    json!({"cache": {"memoryBytes": memory, "diskBytes": disk}})
}

fn files(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            found.extend(files(&path));
        } else {
            found.push(path);
        }
    }
    found
}

impl World {
    fn disk(&self) -> Option<DiskStats> {
        self.app.streams.cache().stats().disk
    }

    fn on_disk(&self) -> (u64, u64) {
        self.disk().map_or((0, 0), |d| (d.items, d.bytes))
    }

    /// Plays the film, and says how many pieces the provider was asked for meanwhile.
    async fn asks_to_play(&self, id: &str, film: &[u8]) -> usize {
        let before = self.provider.asks("BODY", "");
        same(&self.get(id).await.body, film, id);
        self.provider.asks("BODY", "") - before
    }
}

#[tokio::test]
async fn what_was_played_is_in_memory_up_to_the_cap() {
    let world = World::new().await;
    let film = video(100_000);
    world.film("f", "film.mkv", &film, 1000);
    for (memory, asks) in [(0, 100), (128 * MB, 0)] {
        world.configure(caps(memory, 0)).await;
        world.asks_to_play("f", &film).await;
        assert_eq!(world.asks_to_play("f", &film).await, asks, "{memory}");
    }
    // A cap below what the film needs holds, whatever is played.
    for memory in [1, 49_999, 50_000, 50_001, 0] {
        world.configure(caps(memory, 0)).await;
        let held = |world: &World| world.app.streams.cache().stats().memory_bytes;
        assert!(
            held(&world) <= memory.next_multiple_of(2),
            "lowered to {memory}"
        );
        world.asks_to_play("f", &film).await;
        assert!(held(&world) <= memory.next_multiple_of(2), "{memory}");
    }
}

/// The memory cache has 2 parts, and of each at most half is for what is read twice: no bigger piece is kept.
#[tokio::test]
async fn a_piece_as_big_as_a_share_of_its_shard_is_kept() {
    const PIECE: u64 = 40_000;
    let world = World::new().await;
    let film = video(40_000);
    world.film("f", "film.mkv", &film, 40_000);
    for (memory, asks) in [
        (0, 1),
        (4 * PIECE - 4, 1),
        (4 * PIECE, 0),
        (4 * PIECE + 4, 0),
    ] {
        world.configure(caps(0, 0)).await;
        world.configure(caps(memory, 0)).await;
        world.asks_to_play("f", &film).await;
        assert_eq!(world.asks_to_play("f", &film).await, asks, "{memory}");
    }
}

#[tokio::test]
async fn the_caps_are_the_configs_and_the_disk_cache_is_on_without_any() {
    let world = World::new().await;
    assert_eq!(
        (
            CacheCaps::default().memory_bytes,
            CacheCaps::default().disk_bytes
        ),
        (128 * MB, 3072 * MB)
    );
    let stats = world.app.streams.cache().stats();
    assert_eq!(stats.memory_capacity, 128 * MB);
    assert_eq!(stats.disk.map(|d| d.limit), Some(3072 * MB));
    let whole = 128 * MB;
    for memory in [whole - 1, whole, whole + 1] {
        world.configure(caps(memory, 3072 * MB + 1)).await;
        let stats = world.app.streams.cache().stats();
        assert_eq!(stats.memory_capacity, memory.next_multiple_of(2));
        assert_eq!(stats.disk.map(|d| d.limit), Some(3072 * MB + 1));
    }
}

#[tokio::test]
async fn the_disk_cache_keeps_as_much_as_its_cap() {
    // 10 pieces, each a file of 1000 bytes, its header and its name (`f-0@x`).
    let (each, film) = (1000 + HEADER + 5, video(10_000));
    let full = 10 * each;
    for (cap, kept) in [
        (0, None),
        (full - 1, Some(8)),
        (full, Some(10)),
        (full + 1, Some(10)),
    ] {
        let world = World::new().await;
        world.configure(caps(0, cap)).await;
        world.film("f", "film.mkv", &film, 1000);
        world.asks_to_play("f", &film).await;
        let written = || world.disk().is_none_or(|d| d.written == full);
        until("every piece is written", written).await;
        tokio::time::sleep(Duration::from_millis(50)).await; // the writer deletes after its write
        assert_eq!(world.disk().map(|d| d.items), kept, "{cap}");
        let there = files(&world.cache_dir);
        assert_eq!(there.len() as u64, kept.unwrap_or(0), "{cap}");
        // What is not in memory comes from the disk, and what was deleted from the provider.
        let asks = 10 - usize::try_from(kept.unwrap_or(0)).expect("a few");
        assert_eq!(world.asks_to_play("f", &film).await, asks, "{cap}");
        for file in there {
            let head = std::fs::read(&file).expect("a file of the cache");
            assert_eq!(head[..6], *b"IDSC\x02\x00");
        }
    }
}

#[tokio::test]
async fn a_lowered_cap_deletes_at_once_and_0_deletes_everything() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    world.asks_to_play("f", &film).await;
    until("every piece is written", || world.on_disk().0 == 10).await;
    std::fs::write(world.cache_dir.join("mine"), b"not the cache's").expect("a file beside it");
    world.configure(caps(128 * MB, 5 * 1037)).await;
    until("the oldest are deleted", || {
        files(&world.cache_dir).len() == 5
    })
    .await;
    world.configure(caps(128 * MB, 0)).await;
    assert_eq!(files(&world.cache_dir), [world.cache_dir.join("mine")]);
}

#[tokio::test]
async fn the_disk_cache_outlives_the_program() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    world.asks_to_play("f", &film).await;
    until("every piece is written", || world.on_disk().0 == 10).await;
    let again = world.again();
    again.configure(json!({})).await;
    until("they are found again", || again.on_disk().0 == 10).await;
    assert_eq!(again.asks_to_play("f", &film).await, 0);
}

#[tokio::test]
async fn a_disk_that_cannot_be_written_holds_nothing_up() {
    let file = tempfile::NamedTempFile::new().expect("a file");
    let world = World::unconfigured(Arc::new(NoopRepair), Some(file.path().join("cache")));
    world.configure(json!({})).await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    assert_eq!(world.asks_to_play("f", &film).await, 10);
    assert_eq!(world.asks_to_play("f", &film).await, 0, "from memory");
}

#[tokio::test]
async fn clearing_the_cache_empties_both_and_keeps_the_prepared_files() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    for round in 0..3 {
        assert_eq!(world.asks_to_play("f", &film).await, 10, "round {round}");
        until("every piece is written", || world.on_disk().0 == 10).await;
        let said = world
            .post("/v1/cache/clear", &json!({"scope": "cache"}))
            .await;
        // In memory each piece is its 1000 bytes.
        let freed = 10 * 1000 + 10 * 1037;
        assert_eq!(said.status, 200);
        assert_eq!(said.json(), json!({"scope": "cache", "freedBytes": freed}));
        assert_eq!(files(&world.cache_dir), Vec::<PathBuf>::new());
    }
    let said = world
        .post("/v1/cache/clear", &json!({"scope": "cache"}))
        .await;
    assert_eq!(said.json()["freedBytes"], 0);
}

#[tokio::test]
async fn clearing_all_forgets_the_prepared_files_too() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    world.asks_to_play("f", &film).await;
    let said = world
        .post("/v1/cache/clear", &json!({"scope": "all"}))
        .await;
    assert_eq!((said.status, &said.json()["scope"]), (200, &json!("all")));
    assert_eq!(world.get("f").await.reason().1, "unknown_file");
    world.film("f", "film.mkv", &film, 1000);
    assert_eq!(world.asks_to_play("f", &film).await, 10);
}

#[tokio::test]
async fn a_clearing_that_names_no_scope_clears_nothing() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    world.asks_to_play("f", &film).await;
    for body in [json!({}), json!({"scope": "everything"}), json!([])] {
        let said = world.post("/v1/cache/clear", &body).await;
        assert_eq!(said.reason(), (400, "bad_request".to_owned(), false));
    }
    assert_eq!(world.asks_to_play("f", &film).await, 0);
}

#[tokio::test]
async fn a_clearing_before_the_first_config_deletes_the_last_runs_files() {
    let world = World::new().await;
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    world.asks_to_play("f", &film).await;
    until("every piece is written", || world.on_disk().0 == 10).await;
    let again = world.again();
    let said = again
        .post("/v1/cache/clear", &json!({"scope": "cache"}))
        .await;
    assert_eq!(said.json()["freedBytes"], 10 * 1037);
    assert_eq!(files(&again.cache_dir), Vec::<PathBuf>::new());
    again.configure(json!({})).await;
    assert_eq!(again.asks_to_play("f", &film).await, 10);
}

#[tokio::test]
async fn a_film_plays_on_while_the_cache_is_cleared() {
    let world = World::new().await;
    let film = video(3_000_000);
    world.film("f", "film.mkv", &film, 10_000);
    let clear = async {
        for _ in 0..20 {
            let said = world
                .post("/v1/cache/clear", &json!({"scope": "cache"}))
                .await;
            assert_eq!(said.status, 200);
        }
    };
    let (played, ()) = tokio::join!(world.get("f"), clear);
    same(&played.body, &film, "while clearing");
}

const VOLUME: &str = "KAIJU_TEST_VOLUME";

/// On a volume of its own, whose free space the test decides: a tmpfs in a user namespace. It takes no memory.
#[test]
fn the_disk_cache_leaves_1_gb_of_the_volume_free() {
    let test = std::env::current_exe().expect("this test's own program");
    let script = "mount -t tmpfs -o size=\"$1\" kaiju \"$2\" && shift 2 && exec \"$@\"";
    let run = |size: u64, program: &[&str]| {
        let volume = tempfile::tempdir().expect("a folder");
        Command::new("unshare")
            .args(["-Urm", "sh", "-c", script, "sh"])
            .arg(size.to_string())
            .arg(volume.path())
            .args(program)
            .env(VOLUME, volume.path())
            .output()
    };
    if !run(4096, &["true"]).is_ok_and(|ran| ran.status.success()) {
        eprintln!("SKIPPED: this machine lets no test mount a volume");
        return;
    }
    let inner = [
        test.to_str().expect("a path"),
        "--exact",
        "on_a_volume_of_its_own",
        "--ignored",
        "--nocapture",
    ];
    // The cache may use what is over the floor: nothing, one page, or room for the film.
    for size in [0, FLOOR - 4096, FLOOR, FLOOR + 4096, FLOOR + MB] {
        // tmpfs takes a size of 0 as "no limit".
        let ran = run(size.next_multiple_of(4096).max(40_960), &inner).expect("it ran");
        let said = String::from_utf8_lossy(&ran.stdout).into_owned();
        let why = String::from_utf8_lossy(&ran.stderr).into_owned();
        assert!(
            ran.status.success() && said.contains("1 passed"),
            "{size}: {said}{why}"
        );
    }
}

#[tokio::test]
#[ignore = "the test above runs it on a volume of its own"]
async fn on_a_volume_of_its_own() {
    let volume = PathBuf::from(std::env::var_os(VOLUME).expect("run by the test above"));
    let world = World::unconfigured(Arc::new(NoopRepair), Some(volume.clone()));
    world.configure(caps(0, 3072 * MB)).await;
    let free = infinidysk_stream::free_space(&volume).expect("its free space");
    let film = video(10_000);
    world.film("f", "film.mkv", &film, 1000);
    assert_eq!(world.asks_to_play("f", &film).await, 10);
    let done = || {
        world
            .disk()
            .is_some_and(|d| d.written + d.failed * 1037 >= 10 * 1037)
    };
    until("every piece was written or could not be", done).await;
    tokio::time::sleep(Duration::from_millis(100)).await; // the writer deletes after its write
    let left = infinidysk_stream::free_space(&volume).expect("its free space");
    let (kept, _) = world.on_disk();
    if free >= FLOOR + MB / 2 {
        assert_eq!(kept, 10);
        assert!(left >= FLOOR);
    } else {
        assert_eq!(kept, 0, "a file takes more than one page here");
    }
    assert_eq!(
        world.asks_to_play("f", &film).await,
        10 - usize::try_from(kept).expect("a few")
    );
}
