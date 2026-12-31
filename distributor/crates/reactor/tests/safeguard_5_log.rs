//! The log tells connections that died from a break of the whole line. One test, for the log is the whole program's.

mod stream_world;

use std::io::{self, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reactor::types::Lane;
use stream_world::{World, lock, video};

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Write for Log {
    fn write(&mut self, said: &[u8]) -> io::Result<usize> {
        lock(&self.0).extend_from_slice(said);
        Ok(said.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Log {
    fn take(&self) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut *lock(&self.0))).into_owned()
    }
}

const DIED: &str = "idle provider connections had died; the line itself is whole";
const BACK: &str = "no other one answered until now: the whole line was away";
const AWAY: &str = "a new one cannot be made: the whole line or the provider is away";

#[tokio::test(flavor = "multi_thread")]
async fn the_log_tells_dead_connections_from_a_broken_line() {
    let log = Log::default();
    let writer = log.clone();
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_max_level(tracing::Level::INFO)
        .with_writer(move || writer.clone())
        .init();
    let world = World::new().await;
    world.film("film", "film.mkv", &video(2_000_000), 16 * 1024);
    let pause = || tokio::time::sleep(Duration::from_millis(700));

    // One dies while no film is open, and nobody asks for anything for a while after it: no broken line.
    let ask = || async { world.app.usenet.stat(Lane::Blocking, "film-0@x").await };
    ask().await.expect("the article is there");
    world.provider.die();
    tokio::time::sleep(Duration::from_secs(15)).await;
    ask().await.expect("over a new connection");
    let said = log.take();
    assert!(said.contains(DIED) && !said.contains("away"), "{said}");

    assert_eq!(world.part("film", "0-99999").await.status, 206);
    pause().await;
    world.provider.die();
    log.take();
    assert_eq!(world.part("film", "500000-599999").await.status, 206);
    let said = log.take();
    assert!(said.contains(DIED) && !said.contains("away"), "{said}");

    // A line that comes back after 4 s.
    pause().await;
    world.provider.break_line(true);
    let back = async {
        tokio::time::sleep(Duration::from_secs(4)).await;
        world.provider.break_line(false);
    };
    tokio::join!(world.part("film", "1100000-1199999"), back);
    tokio::time::sleep(Duration::from_secs(1)).await;
    let said = log.take();
    assert!(said.contains(BACK) && !said.contains(DIED), "{said}");

    pause().await;
    world.provider.break_line(true);
    let status = world.part("film", "1500000-1599999").await.status;
    tokio::time::sleep(Duration::from_secs(11)).await;
    let said = log.take();
    assert!(
        said.contains(AWAY) && !said.contains(DIED),
        "{status}: {said}"
    );
}
