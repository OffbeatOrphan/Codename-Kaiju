//! One film from its NZB to the player's bytes: the built program, its control socket and a stand-in provider. The
//! catalog is the program's own, so the streamer reads what prepare wrote, and reads it again after a restart.

mod stream_world;

use std::fmt::Write as _;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;

use base64::Engine as _;
use serde_json::{Value, json};
use stream_world::{Answer, Provider, read, same, video};
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;

const PIECE: usize = 1000;

/// The built program over `dir`, which outlives it. It ends as Codename: Kaiju ends it: its stdin closes.
struct Program<'a> {
    child: Child,
    dir: &'a Path,
}

impl<'a> Program<'a> {
    async fn start(dir: &'a Path, port: u16) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_kaiju-distributor"))
            .args(["-socket".into(), dir.join("socket")])
            .args(["-data".into(), dir.join("data")])
            .args(["-cache".into(), dir.join("cache")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the program");
        let out = child.stdout.take().expect("piped");
        let program = Self { child, dir };
        let mut lines = BufReader::new(out).lines().map_while(Result::ok);
        // Both lines, so that nothing is written to a closed pipe.
        assert_eq!(lines.next().as_deref(), Some("ready"));
        assert!(lines.next().is_some());
        let config = json!({
            "providers": [{"id": "a", "host": "127.0.0.1", "port": port, "tls": false, "connections": 4}],
        });
        let said = program.ask("POST", "/v1/config", "", &config).await;
        assert_eq!(said.status, 200, "{}", said.json());
        program
    }

    async fn ask(&self, method: &str, path: &str, headers: &str, body: &Value) -> Answer {
        let body = body.to_string();
        let length = body.len();
        let whole = format!(
            "{method} {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n{headers}Content-Length: {length}\r\n\r\n{body}"
        );
        let mut s = UnixStream::connect(self.dir.join("socket"))
            .await
            .expect("the socket");
        s.write_all(whole.as_bytes()).await.expect("sent");
        read(s).await
    }

    /// Ranges over the film's first byte, an edge between two pieces and its end, then the whole of it.
    async fn plays(&self, file_id: &str, film: &[u8], when: &str) {
        let path = format!("/v1/stream/{file_id}");
        let last = film.len() - 1;
        for (from, to) in [(0, 0), (PIECE - 1, 2 * PIECE), (last - 1500, last)] {
            let range = format!("Range: bytes={from}-{to}\r\n");
            let part = self.ask("GET", &path, &range, &Value::Null).await;
            assert_eq!(part.status, 206, "{when}: {}", part.json());
            assert_eq!(
                part.header("content-range"),
                format!("bytes {from}-{to}/{}", film.len()),
                "{when}"
            );
            same(
                &part.body,
                &film[from..=to],
                &format!("{when}, {from}-{to}"),
            );
        }
        let whole = self.ask("GET", &path, "", &Value::Null).await;
        assert_eq!(whole.status, 200, "{when}");
        same(&whole.body, film, when);
    }
}

impl Drop for Program<'_> {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

/// Posts `film`, and gives its NZB.
fn post(provider: &Provider, film: &[u8]) -> String {
    let mut nzb = "<nzb><file subject='\"Film.2024.mkv\" yEnc (1/50)'><segments>".to_owned();
    for (i, piece) in provider.post("film", film, PIECE).items.iter().enumerate() {
        // An NZB counts the encoded bytes, more than the piece has.
        let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
        write!(
            nzb,
            "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
        )
        .expect("text");
    }
    nzb + "</segments></file></nzb>"
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prepared_film_plays_from_the_catalog_also_after_a_restart() {
    let mut film = video(50 * PIECE);
    film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
    let provider = Arc::<Provider>::default();
    let nzb = post(&provider, &film);
    let port = provider.start();
    let dir = tempfile::tempdir().expect("a folder");

    let program = Program::start(dir.path(), port).await;
    let asked = json!({
        "jobId": "j", "key": "k", "lane": "blocking", "release": {"title": "Film.2024"},
        "nzb": base64::engine::general_purpose::STANDARD.encode(nzb),
    });
    let made = program.ask("POST", "/v1/prepare", "", &asked).await;
    assert_eq!(made.status, 200, "{}", made.json());
    let made = made.json();
    assert_eq!(
        (&made["size"], &made["libraryHit"]),
        (&film.len().into(), &false.into())
    );
    let file_id = made["fileId"].as_str().expect("an id");
    program.plays(file_id, &film, "just prepared").await;
    drop(program);

    let again = Program::start(dir.path(), port).await;
    let known = again
        .ask("GET", "/v1/prepared?key=k", "", &Value::Null)
        .await
        .json();
    assert_eq!(
        (&known["fileId"], &known["libraryHit"]),
        (&made["fileId"], &true.into())
    );
    again.plays(file_id, &film, "after a restart").await;
}
