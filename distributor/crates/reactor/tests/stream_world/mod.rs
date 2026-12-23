//! What the streamer's tests share: a stand-in provider whose articles are really posted, prepared films, and the routes
//! over a real socket.
#![allow(dead_code, reason = "each test file uses its own part of it")]

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use aes::cipher::{Array, BlockCipherEncrypt, KeyInit};
use infinidysk_core::crypt::{Crypt, Key};
use infinidysk_core::{ByteRange, FileMeta, FilePart, MultipartFile, NzbFile, Segment, Segments};
use reactor::catalog::FileLookup;
use reactor::repair_hook::{NoopRepair, RepairLookup};
use reactor::server;
use reactor::state::{AppState, Dirs};
use reactor::types::{ArchiveKind, CatalogFile, Prepared, Timings};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};

pub fn lock<T>(of: &Mutex<T>) -> MutexGuard<'_, T> {
    of.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What a provider does with one article.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    None,
    Gone,
    /// Gone too, but that is said only while [`Provider::hold`] is off.
    GoneHeld,
    /// Its checksum is wrong.
    Corrupt,
    /// It is answered this late.
    Late(Duration),
    /// It is answered with neither yes nor no.
    Refused,
}

struct Posted {
    bytes: Vec<u8>,
    offset: usize,
    of: usize,
    fault: Fault,
}

#[derive(Default)]
pub struct Provider {
    articles: Mutex<HashMap<String, Posted>>,
    asked: Mutex<Vec<String>>,
    held: Mutex<bool>,
    let_go: Condvar,
}

impl Provider {
    /// Listens until the test ends, on the port it answers with.
    pub fn start(self: &Arc<Self>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
        let port = listener.local_addr().expect("its address").port();
        let shared = Arc::clone(self);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let provider = Arc::clone(&shared);
                thread::spawn(move || provider.serve(&stream));
            }
        });
        port
    }

    fn serve(&self, stream: &TcpStream) -> Option<()> {
        let mut out = stream;
        out.write_all(b"200 hello\r\n").ok()?;
        for line in BufReader::new(stream).lines() {
            let line = line.ok()?;
            let (verb, id) = line.split_once(' ').unwrap_or((&line, ""));
            let id = id.trim_matches(['<', '>']);
            if !matches!(verb, "BODY" | "STAT") {
                out.write_all(match verb {
                    "AUTHINFO" if id.starts_with("USER") => b"381 go on\r\n",
                    "AUTHINFO" => b"281 welcome\r\n",
                    _ => b"500 what\r\n",
                })
                .ok()?;
                continue;
            }
            lock(&self.asked).push(format!("{verb} {id}"));
            let fault = lock(&self.articles)
                .get(id)
                .map_or(Fault::Gone, |a| a.fault);
            if let Fault::Late(late) = fault {
                thread::sleep(late);
            }
            if fault == Fault::GoneHeld {
                let held = self.let_go.wait_while(lock(&self.held), |held| *held);
                drop(held.unwrap_or_else(PoisonError::into_inner));
            }
            let answer = match (fault, verb) {
                (Fault::Gone | Fault::GoneHeld, _) => b"430 no such article\r\n".to_vec(),
                (Fault::Refused, _) => b"503 not now\r\n".to_vec(),
                (_, "STAT") => format!("223 0 <{id}>\r\n").into_bytes(),
                _ => {
                    let articles = lock(&self.articles);
                    yenc(id, articles.get(id)?)
                }
            };
            out.write_all(&answer).ok()?;
        }
        None
    }

    /// Whether the answers for [`Fault::GoneHeld`] wait.
    pub fn hold(&self, on: bool) {
        *lock(&self.held) = on;
        self.let_go.notify_all();
    }

    pub fn fault(&self, id: &str, fault: Fault) {
        lock(&self.articles)
            .get_mut(id)
            .expect("an article of the test")
            .fault = fault;
    }

    /// How often it was asked for `verb` of an article whose name starts with `id`.
    pub fn asks(&self, verb: &str, id: &str) -> usize {
        let start = format!("{verb} {id}");
        lock(&self.asked)
            .iter()
            .filter(|a| a.starts_with(&start))
            .count()
    }

    pub fn asked(&self) -> Vec<String> {
        lock(&self.asked).clone()
    }

    /// Posts `volume` in pieces of `piece` bytes named `<name><number>@x`, and says how the catalog lists them.
    pub fn post(&self, name: &str, volume: &[u8], piece: usize) -> Segments {
        let mut articles = lock(&self.articles);
        let items = volume.chunks(piece).enumerate().map(|(i, bytes)| {
            let id = format!("{name}{i}@x");
            let posted = Posted {
                bytes: bytes.to_vec(),
                offset: i * piece,
                of: volume.len(),
                fault: Fault::None,
            };
            articles.insert(id.clone(), posted);
            Segment {
                id,
                size: u32::try_from(bytes.len()).expect("a small piece"),
                fallbacks: Vec::new(),
            }
        });
        Segments {
            items: items.collect(),
            sizes_trusted: true,
            ..Segments::default()
        }
    }
}

fn yenc(id: &str, article: &Posted) -> Vec<u8> {
    let (len, offset) = (article.bytes.len(), article.offset);
    let mut crc = crc32fast::hash(&article.bytes);
    if article.fault == Fault::Corrupt {
        crc ^= 1;
    }
    let mut out = format!(
        "222 0 <{id}>\r\n=ybegin part=1 line=128 size={} name=x\r\n=ypart begin={} end={}\r\n",
        article.of,
        offset + 1,
        offset + len
    )
    .into_bytes();
    for line in article.bytes.chunks(128) {
        let from = out.len();
        for byte in line {
            match byte.wrapping_add(42) {
                escaped @ (0 | b'\n' | b'\r' | b'=') => {
                    out.extend([b'=', escaped.wrapping_add(64)]);
                }
                plain => out.push(plain),
            }
        }
        if out.get(from) == Some(&b'.') {
            out.insert(from, b'.');
        }
        out.extend(b"\r\n");
    }
    out.extend(format!("=yend size={len} part=1 pcrc32={crc:08x}\r\n.\r\n").bytes());
    out
}

/// A video's bytes: none is 0, and no two parts of a test's film are alike.
pub fn video(len: usize) -> Vec<u8> {
    let mut x = 7_u32;
    (0..len)
        .map(|_| {
            x = x.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            u8::try_from(x >> 16 & 0xFF).unwrap_or(1).max(1)
        })
        .collect()
}

pub fn catalog_file(id: &str, name: &str, meta: FileMeta) -> CatalogFile {
    CatalogFile {
        prepared: Prepared {
            file_id: id.to_owned(),
            key: format!("key-{id}"),
            name: name.to_owned(),
            size: meta.size(),
            mime: "video/x-matroska".to_owned(),
            duration_sec: None,
            archive_kind: ArchiveKind::Plain,
            library_hit: false,
            timings: Timings::default(),
        },
        meta,
    }
}

const IV: [u8; 16] = [9; 16];
const KEY: [u8; 32] = [7; 32];

/// `plain` in AES-256-CBC, filled up to whole blocks.
pub fn encrypt(plain: &[u8]) -> Vec<u8> {
    let cipher = aes::Aes256::new(&Array(KEY));
    let mut out = Vec::new();
    let mut before = IV;
    for part in plain.chunks(16) {
        let mut block = [0; 16];
        block[..part.len()].copy_from_slice(part);
        for (b, p) in block.iter_mut().zip(before) {
            *b ^= p;
        }
        let mut block = Array(block);
        cipher.encrypt_block(&mut block);
        before.copy_from_slice(&block);
        out.extend(before);
    }
    out
}

pub fn crypt(size: usize) -> Crypt {
    Crypt {
        key: Key::Aes256(KEY),
        iv: IV,
        size: size as u64,
    }
}

/// The prepared files, as the catalog would give them.
#[derive(Default)]
pub struct Films(Mutex<HashMap<String, Arc<CatalogFile>>>);

impl FileLookup for Films {
    fn file(&self, file_id: &str) -> Option<Arc<CatalogFile>> {
        lock(&self.0).get(file_id).cloned()
    }

    fn clear(&self) {
        lock(&self.0).clear();
    }
}

pub struct Answer {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

impl Answer {
    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", String::as_str)
    }

    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    pub fn reason(&self) -> (u16, String, bool) {
        let said = self.json();
        (
            self.status,
            said["reason"].as_str().unwrap_or_default().to_owned(),
            said["isBadSource"] == true,
        )
    }

    /// It came to its end.
    pub fn whole(&self) -> bool {
        self.header("content-length") == self.body.len().to_string()
    }
}

/// Whether two long byte strings are the same, without printing them.
#[track_caller]
pub fn same(got: &[u8], want: &[u8], what: &str) {
    assert_eq!(got.len(), want.len(), "{what}: length");
    let first = got.iter().zip(want).position(|(a, b)| a != b);
    assert_eq!(first, None, "{what}: first byte that differs");
}

pub struct World {
    pub app: AppState,
    pub provider: Arc<Provider>,
    pub films: Arc<Films>,
    port: u16,
    pub cache_dir: PathBuf,
    folder: Arc<tempfile::TempDir>,
    socket: PathBuf,
}

impl World {
    pub async fn new() -> Self {
        Self::with(Arc::new(NoopRepair)).await
    }

    pub async fn with(repairs: Arc<dyn RepairLookup>) -> Self {
        let world = Self::unconfigured(repairs, None);
        world.configure(json!({})).await;
        world
    }

    /// `cache_dir`: another place for the disk cache than the test's own folder.
    pub fn unconfigured(repairs: Arc<dyn RepairLookup>, cache_dir: Option<PathBuf>) -> Self {
        let folder = Arc::new(tempfile::tempdir().expect("a folder"));
        let provider = Arc::<Provider>::default();
        let port = provider.start();
        let cache_dir = cache_dir.unwrap_or_else(|| folder.path().join("cache"));
        let films = Arc::default();
        Self::start(folder, provider, port, films, cache_dir, repairs, "a.sock")
    }

    fn start(
        folder: Arc<tempfile::TempDir>,
        provider: Arc<Provider>,
        port: u16,
        films: Arc<Films>,
        cache_dir: PathBuf,
        repairs: Arc<dyn RepairLookup>,
        socket: &str,
    ) -> Self {
        let dirs = Dirs {
            data: folder.path().join("data"),
            cache: cache_dir.clone(),
        };
        let app = AppState::with(dirs, Some(Arc::<Films>::clone(&films)), repairs);
        let socket = folder.path().join(socket);
        let listener = UnixListener::bind(&socket).expect("a socket");
        let routes = server::router(app.clone());
        tokio::spawn(async move { axum::serve(listener, routes).await });
        Self {
            app,
            provider,
            films,
            port,
            cache_dir,
            folder,
            socket,
        }
    }

    /// The program started again over the same folders, without a config.
    pub fn again(&self) -> Self {
        Self::start(
            Arc::clone(&self.folder),
            Arc::clone(&self.provider),
            self.port,
            Arc::clone(&self.films),
            self.cache_dir.clone(),
            Arc::new(NoopRepair),
            "b.sock",
        )
    }

    /// Takes a config with the stand-in provider, and with what `more` adds. Check ahead is off unless `more` says so.
    pub async fn configure(&self, more: Value) {
        let mut config = json!({
            "providers": [{"id": "one", "host": "127.0.0.1", "port": self.port, "tls": false, "username": "u",
                           "password": "p", "connections": 4}],
            "settings": {"check_ahead": false},
        });
        if let (Value::Object(config), Value::Object(more)) = (&mut config, more) {
            config.extend(more);
        }
        let said = self.post("/v1/config", &config).await;
        assert_eq!(said.status, 200, "{}", said.json());
    }

    pub async fn open(&self, method: &str, path: &str, headers: &str, body: &str) -> UnixStream {
        let mut s = UnixStream::connect(&self.socket).await.expect("the socket");
        let whole = format!(
            "{method} {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n{headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        );
        s.write_all(whole.as_bytes()).await.expect("a request");
        s
    }

    pub async fn ask(&self, method: &str, path: &str, headers: &str, body: &str) -> Answer {
        read(self.open(method, path, headers, body).await).await
    }

    pub async fn post(&self, path: &str, body: &Value) -> Answer {
        self.ask("POST", path, "", &body.to_string()).await
    }

    pub async fn get(&self, id: &str) -> Answer {
        self.ask("GET", &format!("/v1/stream/{id}"), "", "").await
    }

    pub async fn part(&self, id: &str, range: &str) -> Answer {
        let header = format!("Range: bytes={range}\r\n");
        self.ask("GET", &format!("/v1/stream/{id}"), &header, "")
            .await
    }

    pub fn add(&self, file: CatalogFile) {
        lock(&self.films.0).insert(file.prepared.file_id.clone(), Arc::new(file));
    }

    /// A film posted as it is: `bytes` in pieces of `piece`, named `<id>-<number>@x`.
    pub fn film(&self, id: &str, name: &str, bytes: &[u8], piece: usize) {
        let segments = self.provider.post(&format!("{id}-"), bytes, piece);
        let meta = FileMeta::Nzb(NzbFile {
            segments,
            proof: None,
        });
        self.add(catalog_file(id, name, meta));
    }

    /// Posts `inside` cut into volumes of `each` bytes, with an archive's own bytes before and after each. Their pieces
    /// are named `<id>-<volume>-<number>@x`.
    pub fn volumes(&self, id: &str, inside: &[u8], each: usize, piece: usize) -> Vec<FilePart> {
        const BEFORE: usize = 77;
        let posted = inside.chunks(each).enumerate().map(|(v, bytes)| {
            let volume = [&[0xEE; BEFORE][..], bytes, &[0xDD; 33]].concat();
            FilePart {
                segments: self.provider.post(&format!("{id}-{v}-"), &volume, piece),
                offset: 0,
                data: ByteRange {
                    start: BEFORE as u64,
                    end: (BEFORE + bytes.len()) as u64,
                },
                split_after: false,
                proof: None,
            }
        });
        posted.collect()
    }

    /// A film inside an archive of several volumes.
    pub fn archive(&self, id: &str, name: &str, bytes: &[u8], each: usize, piece: usize) {
        let parts = self.volumes(id, bytes, each, piece);
        let meta = FileMeta::Multipart(MultipartFile { parts, crypt: None });
        self.add(catalog_file(id, name, meta));
    }

    /// Asks for each range, and compares it with the film's own bytes.
    pub async fn compare(
        &self,
        id: &str,
        film: &[u8],
        ranges: impl IntoIterator<Item = Range<usize>>,
    ) {
        for range in ranges {
            let got = self
                .part(id, &format!("{}-{}", range.start, range.end - 1))
                .await;
            assert_eq!(got.status, 206, "{range:?}: {}", got.json());
            same(&got.body, &film[range.clone()], &format!("{range:?}"));
        }
    }
}

/// Where an answer's head ends and its body starts.
fn body_at(all: &[u8]) -> Option<usize> {
    all.windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|at| at + 4)
}

/// Reads until `body` bytes of an answer's body are there, or it ends.
pub async fn read_some(s: &mut UnixStream, body: usize) -> Vec<u8> {
    let mut all = Vec::new();
    while body_at(&all).is_none_or(|at| all.len() < at + body) {
        if !matches!(s.read_buf(&mut all).await, Ok(1..)) {
            break;
        }
    }
    all
}

pub async fn read(s: UnixStream) -> Answer {
    read_on(Vec::new(), s).await
}

/// Reads an answer to its end, after what [`read_some`] read of it.
pub async fn read_on(mut all: Vec<u8>, mut s: UnixStream) -> Answer {
    let _ = s.read_to_end(&mut all).await; // an answer that breaks off is looked at too
    let end = body_at(&all).expect("an answer's head") - 4;
    let head = String::from_utf8_lossy(&all[..end]).into_owned();
    let mut lines = head.lines();
    let status = lines.next().and_then(|l| l.get(9..12)?.parse().ok());
    Answer {
        status: status.expect("a status"),
        headers: lines
            .filter_map(|l| l.split_once(": "))
            .map(|(k, v)| (k.to_lowercase(), v.to_owned()))
            .collect(),
        body: all[end + 4..].to_vec(),
    }
}

pub async fn until(what: &str, is: impl Fn() -> bool) {
    let wait = async {
        while !is() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(15), wait)
        .await
        .unwrap_or_else(|_| panic!("it never came to that: {what}"));
}
