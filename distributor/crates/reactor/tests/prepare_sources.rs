//! `/v1/prepare` on the real program, from the socket to a stand-in provider and the catalog on disk. Each archive is made
//! here, and what the catalog keeps is put together again from the articles: the same bytes as the video.

mod stream_world;

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use cbc::cipher::{BlockModeEncrypt, KeyIvInit, block_padding::NoPadding};
use infinidysk_archive::crypt::{Cipher, Kdf, Key};
use infinidysk_core::FileMeta;
use reactor::catalog::{Catalog, FileLookup};
use reactor::state::Dirs;
use serde_json::{Value, json};

const PART: usize = 1000;

/// Posted files: name and bytes.
type Files = Vec<(String, Vec<u8>)>;

// ---- the provider

#[derive(Clone)]
struct Article {
    name: String,
    offset: usize,
    size: usize,
    data: Vec<u8>,
}

/// What it holds; an article not here is a 430. An id with `slow` comes a second late, one with `fault` is a 500.
type Held = Arc<Mutex<HashMap<String, Article>>>;

fn provider(held: &Held) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let port = listener.local_addr().expect("a port").port();
    let held = Arc::clone(held);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let held = Arc::clone(&held);
            thread::spawn(move || serve(&stream, &held));
        }
    });
    port
}

fn serve(mut out: &TcpStream, held: &Held) -> Option<()> {
    out.write_all(b"200 hello\r\n").ok()?;
    for line in BufReader::new(out).lines() {
        let line = line.ok()?;
        let (verb, id) = line.split_once(' ').unwrap_or((&line, ""));
        let bare = id.trim_matches(['<', '>']);
        if bare.contains("slow") {
            thread::sleep(Duration::from_secs(1));
        }
        let article = held.lock().ok()?.get(bare).cloned();
        let answer = match (verb, article) {
            ("QUIT", _) => b"205 bye\r\n".to_vec(),
            ("STAT" | "BODY", _) if bare.contains("fault") => b"500 broken\r\n".to_vec(),
            ("STAT" | "BODY", None) => b"430 no such article\r\n".to_vec(),
            ("STAT", Some(_)) => format!("223 0 {id}\r\n").into_bytes(),
            ("BODY", Some(a)) => yenc(id, &a),
            _ => b"500 what\r\n".to_vec(),
        };
        out.write_all(&answer).ok()?;
    }
    None
}

fn yenc(id: &str, a: &Article) -> Vec<u8> {
    let (from, to, len) = (a.offset + 1, a.offset + a.data.len(), a.data.len());
    let part = a.offset / PART + 1;
    let mut out = format!(
        "222 0 {id}\r\n=ybegin part={part} line=128 size={} name={}\r\n=ypart begin={from} end={to}\r\n",
        a.size, a.name
    )
    .into_bytes();
    for line in a.data.chunks(128) {
        for (i, b) in line.iter().map(|b| b.wrapping_add(42)).enumerate() {
            match b {
                0 | b'\n' | b'\r' | b'=' => out.extend([b'=', b.wrapping_add(64)]),
                b'.' if i == 0 => out.extend(b".."),
                b => out.push(b),
            }
        }
        out.extend(b"\r\n");
    }
    let crc = crc32fast::hash(&a.data);
    out.extend(format!("=yend size={len} part={part} pcrc32={crc:08x}\r\n.\r\n").bytes());
    out
}

/// Posts the files, and gives their NZB. `tag` marks their ids.
fn post(held: &Held, tag: &str, files: &[(String, Vec<u8>)]) -> String {
    let mut nzb = "<nzb>".to_owned();
    for (f, (name, data)) in files.iter().enumerate() {
        write!(nzb, "<file subject='\"{name}\" yEnc (1/1)'><segments>").expect("a string");
        for (i, piece) in data.chunks(PART).enumerate() {
            let id = format!("{tag}-{f}-{i}@x");
            write!(
                nzb,
                "<segment bytes='{}' number='{}'>{id}</segment>",
                piece.len() + 30,
                i + 1
            )
            .expect("a string");
            let article = Article {
                name: name.clone(),
                offset: i * PART,
                size: data.len(),
                data: piece.to_vec(),
            };
            held.lock().expect("no panic").insert(id, article);
        }
        nzb.push_str("</segments></file>");
    }
    nzb + "</nzb>"
}

// ---- the program

struct Program {
    child: Child,
    dir: tempfile::TempDir,
}

impl Program {
    fn start(port: u16, limits: &Value) -> Self {
        Self::on(tempfile::tempdir().expect("a folder"), port, limits)
    }

    fn on(dir: tempfile::TempDir, port: u16, limits: &Value) -> Self {
        let at = |name: &str| dir.path().join(name);
        let log = std::fs::File::create(at("log")).expect("a file");
        let mut child = Command::new(env!("CARGO_BIN_EXE_kaiju-distributor"))
            .args([
                "-socket".into(),
                at("socket"),
                "-data".into(),
                at("data"),
                "-cache".into(),
                at("cache"),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(log)
            .spawn()
            .expect("the program");
        let mut ready = String::new();
        BufReader::new(child.stdout.as_mut().expect("piped"))
            .read_line(&mut ready)
            .expect("a line");
        assert_eq!(ready, "ready\n");
        let program = Self { child, dir };
        let config = json!({
            "providers": [{"id": "a", "host": "127.0.0.1", "port": port, "tls": false, "connections": 8}],
            "settings": {"slow_copy_sec": 1.0, "retry_late_sec": 0.2},
            "limits": limits,
        });
        assert_eq!(program.ask("POST", "/v1/config", &config).0, 200);
        program
    }

    fn stop(mut self) -> tempfile::TempDir {
        drop(self.child.stdin.take());
        self.child.wait().expect("ended");
        let empty = tempfile::tempdir().expect("a folder");
        std::mem::replace(&mut self.dir, empty)
    }

    fn ask(&self, method: &str, path: &str, body: &Value) -> (u16, Value) {
        ask(&self.dir.path().join("socket"), method, path, body)
    }

    fn prepare(&self, nzb: &str, more: Value) -> (u16, Value) {
        self.ask("POST", "/v1/prepare", &request(nzb, more))
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("log")).expect("the log")
    }

    fn catalog(&self) -> Catalog {
        catalog(self.dir.path())
    }
}

impl Drop for Program {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn catalog(dir: &Path) -> Catalog {
    Catalog::new(&Dirs {
        data: dir.join("data"),
        cache: dir.join("cache"),
    })
}

fn request(nzb: &str, more: Value) -> Value {
    let mut body = json!({
        "jobId": "j", "key": "k", "lane": "blocking",
        "nzb": base64::engine::general_purpose::STANDARD.encode(nzb),
        "release": {"title": "Film.2024", "indexer": "Indexer"},
    });
    if let (Some(body), Value::Object(more)) = (body.as_object_mut(), more) {
        body.extend(more);
    }
    body
}

fn ask(socket: &Path, method: &str, path: &str, body: &Value) -> (u16, Value) {
    let (status, _, said) = fetch(socket, method, path, "", &body.to_string());
    (status, serde_json::from_slice(&said).unwrap_or_default())
}

/// The status, the head and the bytes of an answer.
fn fetch(
    socket: &Path,
    method: &str,
    path: &str,
    headers: &str,
    body: &str,
) -> (u16, String, Vec<u8>) {
    let mut to = UnixStream::connect(socket).expect("the socket");
    let head = format!(
        "{method} {path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n{headers}content-length: {}\r\n\r\n",
        body.len()
    );
    to.write_all((head + body).as_bytes()).expect("sent");
    let mut said = Vec::new();
    to.read_to_end(&mut said).expect("an answer");
    let ends = said.windows(4).position(|w| w == b"\r\n\r\n");
    let body = said.split_off(ends.expect("a head") + 4);
    let head = String::from_utf8(said).expect("text");
    let status = head
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .expect("a status");
    (status, head, body)
}

/// The video as a streamer would read it from what the catalog keeps.
fn put_together(meta: &FileMeta, held: &Held) -> Vec<u8> {
    let held = held.lock().expect("no panic").clone();
    let mut out = Vec::new();
    for run in meta.runs() {
        let mut posted = Vec::new();
        for s in &run.segments.items {
            let data = &held[&s.id].data;
            assert_eq!(
                (data.len(), run.segments.sizes_trusted),
                (s.size as usize, true)
            );
            posted.extend(data);
        }
        let at = |n: u64| usize::try_from(n - run.offset).expect("small");
        out.extend(&posted[at(run.data.start)..at(run.data.end)]);
    }
    if let FileMeta::Multipart(f) = meta
        && let Some(crypt) = &f.crypt
    {
        Cipher::new(&crypt.key).decrypt(&mut crypt.iv.clone(), &mut out);
        out.truncate(usize::try_from(crypt.size).expect("small"));
    }
    out
}

// ---- the archives

/// A Matroska head of 90 minutes, then noise.
fn film(size: usize) -> Vec<u8> {
    let mut out = vec![0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff];
    out.extend([0x15, 0x49, 0xa9, 0x66, 0x8b, 0x44, 0x89, 0x88]);
    out.extend(5_400_000_f64.to_be_bytes());
    let mut n = 7_u32;
    out.resize_with(size, || {
        n = n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        n.to_le_bytes()[2]
    });
    out
}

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

#[derive(Clone, Copy)]
struct Cut<'a> {
    name: &'a str,
    of: usize,
    /// Each volume's, and how many there are.
    data: &'a [u8],
    volume: usize,
    volumes: usize,
    method: usize,
}

fn rar5(c: Cut<'_>, crypt: &[u8]) -> Vec<u8> {
    let numbered = if c.volume > 0 {
        3
    } else {
        usize::from(c.volumes > 1)
    };
    let mut main = [vint(1), vint(0), vint(numbered)].concat();
    if c.volume > 0 {
        main.extend(vint(c.volume));
    }
    let more = c.volume + 1 < c.volumes;
    let flags = 2
        | usize::from(!crypt.is_empty())
        | (usize::from(c.volume > 0) * 8)
        | (usize::from(more) * 16);
    let mut file = [vint(2), vint(flags)].concat();
    if !crypt.is_empty() {
        file.extend(vint(crypt.len()));
    }
    for n in [c.data.len(), 0, c.of, 0, c.method << 7, 0, c.name.len()] {
        file.extend(vint(n));
    }
    file.extend(c.name.bytes());
    file.extend(crypt);
    let end = [vint(5), vint(0), vint(usize::from(more))].concat();
    [
        b"Rar!\x1a\x07\x01\x00".to_vec(),
        rar5_block(&main),
        rar5_block(&file),
        c.data.to_vec(),
        rar5_block(&end),
    ]
    .concat()
}

fn rar4_block(kind: u8, flags: u16, rest: &[u8]) -> Vec<u8> {
    let size = u16::try_from(7 + rest.len()).expect("small").to_le_bytes();
    let head = [&[kind][..], &flags.to_le_bytes(), &size, rest].concat();
    let crc = crc32fast::hash(&head).to_le_bytes();
    [&crc[..2], &head].concat()
}

fn rar4(c: Cut<'_>, salt: Option<[u8; 8]>) -> Vec<u8> {
    let u32le = |n: usize| u32::try_from(n).expect("small").to_le_bytes();
    let more = c.volume + 1 < c.volumes;
    let mut flags = 0x8000 | u16::from(c.volume > 0) | (u16::from(more) * 2);
    let mut file = [u32le(c.data.len()), u32le(c.of)].concat();
    file.push(3);
    file.extend([0; 8]);
    file.extend([29, 0x30]);
    file.extend(u16::try_from(c.name.len()).expect("small").to_le_bytes());
    file.extend([0; 4]);
    file.extend(c.name.bytes());
    if let Some(salt) = salt {
        flags |= 0x0404;
        file.extend(salt);
    }
    let main = u16::from(c.volumes > 1) | if c.volume == 0 { 0x100 } else { 0 };
    let number = u16::try_from(c.volume).expect("small").to_le_bytes();
    [
        b"Rar!\x1a\x07\x00".to_vec(),
        rar4_block(0x73, main, &[0; 6]),
        rar4_block(0x74, flags, &file),
        c.data.to_vec(),
        rar4_block(0x7b, u16::from(more) | 8, &number),
    ]
    .concat()
}

/// A stored 7z of one file.
fn seven(name: &str, data: &[u8]) -> Vec<u8> {
    let num = |n: usize| {
        let b = u32::try_from(n).expect("small").to_le_bytes();
        [&[0xe0, b[0], b[1], b[2]][..]].concat() // three bytes follow
    };
    let utf16: Vec<u8> = name
        .encode_utf16()
        .chain([0])
        .flat_map(u16::to_le_bytes)
        .collect();
    let mut head = vec![1, 4, 6, 0, 1, 9];
    head.extend(num(data.len()));
    head.extend([0, 7, 11, 1, 0, 1, 1, 0, 12]);
    head.extend(num(data.len()));
    head.extend([0, 0, 5, 1, 0x11]);
    head.push(u8::try_from(utf16.len() + 1).expect("a short name"));
    head.push(0);
    head.extend(utf16);
    head.extend([0, 0]);
    let mut start = (data.len() as u64).to_le_bytes().to_vec();
    start.extend((head.len() as u64).to_le_bytes());
    start.extend(crc32fast::hash(&head).to_le_bytes());
    let crc = crc32fast::hash(&start).to_le_bytes();
    [
        b"7z\xbc\xaf\x27\x1c\x00\x04".to_vec(),
        crc.to_vec(),
        start,
        data.to_vec(),
        head,
    ]
    .concat()
}

/// Cuts `data` in three, each made a volume.
fn volumes(data: &[u8], of: usize, make: impl Fn(Cut<'_>) -> Vec<u8>) -> Vec<Vec<u8>> {
    let size = data.len().div_ceil(3);
    let cuts = data.chunks(size).enumerate();
    cuts.map(|(volume, data)| {
        make(Cut {
            name: "Film.2024.mkv",
            of,
            data,
            volume,
            volumes: 3,
            method: 0,
        })
    })
    .collect()
}

fn encrypted(plain: &[u8], key: &Key, iv: [u8; 16]) -> Vec<u8> {
    let mut data = plain.to_vec();
    data.resize(plain.len().next_multiple_of(16), 0);
    let len = data.len();
    match key {
        Key::Aes128(k) => cbc::Encryptor::<aes::Aes128>::new(k.into(), &iv.into())
            .encrypt_padded::<NoPadding>(&mut data, len)
            .map(|_| ()),
        Key::Aes256(k) => cbc::Encryptor::<aes::Aes256>::new(k.into(), &iv.into())
            .encrypt_padded::<NoPadding>(&mut data, len)
            .map(|_| ()),
    }
    .expect("whole blocks");
    data
}

fn named(names: &[&str], data: Vec<Vec<u8>>) -> Files {
    names.iter().map(|n| (*n).to_owned()).zip(data).collect()
}

/// The size of a joined video's pieces and of a split 7z's volumes, and where a 7z's data starts.
const JOINED_CUT: usize = 7_000;
const SEVEN_CUT: usize = 9_000;
const SEVEN_START: usize = 32;

const RAR5: [&str; 3] = ["f.part1.rar", "f.part2.rar", "f.part3.rar"];

fn rar5_set(film: &[u8]) -> Files {
    named(&RAR5, volumes(film, film.len(), |c| rar5(c, &[])))
}

fn rar4_set(film: &[u8]) -> Files {
    let set = volumes(film, film.len(), |c| rar4(c, None));
    named(&["f.rar", "f.r00", "f.r01"], set)
}

/// A set encrypted with "word": RAR5 with AES-256, RAR4 with AES-128.
fn locked_set(film: &[u8], old: bool) -> Files {
    locked_as("Film.2024.mkv", film, old)
}

/// The same, with the video under this name.
fn locked_as(name: &str, film: &[u8], old: bool) -> Files {
    if old {
        let salt = [5; 8];
        let made = Kdf::Rar4 { salt: Some(salt) }
            .derive("word")
            .expect("a key");
        let data = encrypted(film, &made.key, made.iv.expect("RAR4 makes it"));
        return named(
            &["f.rar", "f.r00", "f.r01"],
            volumes(&data, film.len(), |c| rar4(Cut { name, ..c }, Some(salt))),
        );
    }
    let (salt, iv) = ([3; 16], [9; 16]);
    let made = Kdf::Rar5 {
        salt,
        lg2: 4,
        check: None,
    }
    .derive("word")
    .expect("a key");
    let data = encrypted(film, &made.key, iv);
    let record = [&[1, 0, 0, 4][..], &salt, &iv].concat();
    let record = [vint(record.len()), record].concat();
    let set = volumes(&data, film.len(), |c| rar5(Cut { name, ..c }, &record));
    named(&RAR5, set)
}

// ---- the tests

/// A post of each kind an answer names, some in more than one form: its key, its files and the kind.
fn every_kind(film: &[u8]) -> Vec<(&'static str, Files, &'static str)> {
    let cut = |size| film.chunks(size).map(<[u8]>::to_vec).collect::<Vec<_>>();
    let scramble = |mut set: Files| {
        for ((name, _), number) in set.iter_mut().zip([12, 10, 11]) {
            *name = format!("d41d8cd98f00b204e9800998.{number}");
        }
        set
    };
    let whole = seven("Film.2024.mkv", film);
    let split = whole.chunks(SEVEN_CUT).map(<[u8]>::to_vec).collect();
    vec![
        (
            "plain",
            named(&["Film.2024.mkv"], vec![film.to_vec()]),
            "plain",
        ),
        (
            "bare",
            named(&["d41d8cd98f00b204e9800998ecf8427e"], vec![film.to_vec()]),
            "plain",
        ),
        (
            "joined",
            named(&["f.mkv.001", "f.mkv.002", "f.mkv.003"], cut(JOINED_CUT)),
            ".001",
        ),
        ("rar5", rar5_set(film), "rar5"),
        ("scrambled5", scramble(rar5_set(film)), "scrambled-rar5"),
        ("rar4", rar4_set(film), "rar4"),
        ("scrambled4", scramble(rar4_set(film)), "scrambled-rar4"),
        ("aes256", locked_set(film, false), "encrypted"),
        ("aes128", locked_set(film, true), "encrypted"),
        ("7z", named(&["f.7z"], vec![whole]), "7z"),
        (
            "7zsplit",
            named(&["f.7z.001", "f.7z.002", "f.7z.003"], split),
            "7z",
        ),
    ]
}

#[test]
fn every_kind_of_post_gives_the_videos_own_bytes_and_says_its_kind() {
    let held = Held::default();
    let port = provider(&held);
    let p = Program::start(port, &json!({}));
    let film = film(20_011);
    let posts = every_kind(&film);
    let mut nzbs = Vec::new();
    for (key, files, kind) in &posts {
        let nzb = post(&held, key, files);
        let (status, said) = p.prepare(&nzb, json!({"key": key, "password": "word"}));
        assert_eq!(status, 200, "{key}: {said}");
        assert_eq!(
            (
                &said["size"],
                &said["archiveKind"],
                &said["durationSec"],
                &said["libraryHit"],
                &said["mime"]
            ),
            (
                &film.len().into(),
                &(*kind).into(),
                &5400.0.into(),
                &false.into(),
                &"video/x-matroska".into()
            ),
            "{key}"
        );
        let file = p
            .catalog()
            .file(said["fileId"].as_str().expect("an id"))
            .expect("kept");
        assert!(
            put_together(&file.meta, &held) == film,
            "{key}: other bytes"
        );
        assert!(
            !p.log().contains("import_wait"),
            "{key}: Codename: Kaiju writes that line, with this answer's numbers"
        );
        assert!(said["timings"]["totalMs"].is_u64(), "{key}");
        nzbs.push(nzb);
    }
    let live = p.ask("GET", "/v1/live", &json!({})).1;
    assert_eq!(live["copies"], json!([]), "no row stays behind");

    // A library hit says the same kind: at once, and from the catalog on disk after a restart.
    let replayed = |p: &Program, when: &str| {
        for ((key, _, kind), nzb) in posts.iter().zip(&nzbs) {
            for (status, said) in [
                p.ask("GET", &format!("/v1/prepared?key={key}"), &json!({})),
                p.prepare(nzb, json!({"key": key, "password": "word"})),
            ] {
                assert_eq!(
                    (status, &said["libraryHit"], &said["archiveKind"]),
                    (200, &true.into(), &(*kind).into()),
                    "{key}, {when}"
                );
            }
        }
    };
    replayed(&p, "at once");
    replayed(&Program::on(p.stop(), port, &json!({})), "after a restart");
}

/// The video's name says nothing, so its first 256 KB are looked at to tell what it is; and they lie in nine articles, one
/// more than a volume keeps.
#[test]
fn the_videos_start_is_fetched_once() {
    const PIECE: usize = 30_000;
    let bare = "d41d8cd98f00b204e9800998ecf8427e";
    let provider = Arc::<stream_world::Provider>::default();
    let port = provider.start();
    let p = Program::start(port, &json!({}));
    // An article that is late on a busy computer is not asked for again.
    let config = json!({
        "providers": [{"id": "a", "host": "127.0.0.1", "port": port, "tls": false, "connections": 8}],
        "settings": {"slow_copy_sec": 10.0, "retry_late_sec": 10.0},
    });
    assert_eq!(p.ask("POST", "/v1/config", &config).0, 200);
    let film = film(PIECE * 30);
    let whole = seven(bare, &film);
    let split = whole.chunks(PIECE * 11).map(<[u8]>::to_vec).collect();
    let rar5s = volumes(&film, film.len(), |c| rar5(Cut { name: bare, ..c }, &[]));
    let rar4s = volumes(&film, film.len(), |c| rar4(Cut { name: bare, ..c }, None));
    let sets = [
        ("loose", named(&[bare], vec![film.clone()])),
        ("rar5", named(&RAR5, rar5s)),
        ("rar4", named(&["f.rar", "f.r00", "f.r01"], rar4s)),
        ("7z", named(&["f.7z"], vec![whole])),
        (
            "7zsplit",
            named(&["f.7z.001", "f.7z.002", "f.7z.003"], split),
        ),
        ("locked5", locked_as(bare, &film, false)),
        ("locked4", locked_as(bare, &film, true)),
    ];
    for (key, files) in sets {
        let mut nzb = "<nzb>".to_owned();
        for (f, (name, data)) in files.iter().enumerate() {
            write!(nzb, "<file subject='\"{name}\" yEnc (1/1)'><segments>").expect("a string");
            let posted = provider.post(&format!("{key}-{f}-"), data, PIECE);
            for (i, piece) in posted.items.iter().enumerate() {
                let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
                write!(
                    nzb,
                    "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
                )
                .expect("a string");
            }
            nzb.push_str("</segments></file>");
        }
        nzb.push_str("</nzb>");
        let (status, said) = p.prepare(&nzb, json!({"key": key, "password": "word"}));
        assert_eq!(status, 200, "{key}: {said}");
        let fetched = (0..9).map(|i| provider.asks("BODY", &format!("{key}-0-{i}@x")));
        assert_eq!(fetched.collect::<Vec<_>>(), [1; 9], "{key}");
    }
}

/// Around each edge between two volumes, where the next byte is in another file: a part that starts one byte before it, on
/// it and one after it, one that ends there, and one byte alone. A mistake of one byte in where a volume's data starts or
/// ends shows in each.
#[test]
fn a_seek_around_each_volumes_edge_gives_the_videos_own_bytes() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let film = film(20_011);
    let third = film.len().div_ceil(3);
    // The encrypted bytes are cut in three, so the video's blocks are too.
    let locked = film.len().next_multiple_of(16).div_ceil(3);
    let socket = p.dir.path().join("socket");
    for (key, files, _) in every_kind(&film) {
        let first_edge = match key {
            "joined" => JOINED_CUT,
            "rar5" | "scrambled5" | "rar4" | "scrambled4" => third,
            "aes256" | "aes128" => locked,
            "7zsplit" => SEVEN_CUT - SEVEN_START,
            _ => continue, // one file
        };
        let each = if key == "7zsplit" {
            SEVEN_CUT
        } else {
            first_edge
        };
        let nzb = post(&held, key, &files);
        let (status, said) = p.prepare(&nzb, json!({"key": key, "password": "word"}));
        assert_eq!(status, 200, "{key}: {said}");
        let path = format!("/v1/stream/{}", said["fileId"].as_str().expect("an id"));
        for edge in [first_edge, first_edge + each] {
            for at in [edge - 1, edge, edge + 1] {
                for (from, to) in [(at, at), (at, at + 40), (at - 40, at)] {
                    let range = format!("range: bytes={from}-{to}\r\n");
                    let (status, head, got) = fetch(&socket, "GET", &path, &range, "");
                    let what = format!("{key}, edge {edge}, {from}-{to}");
                    assert_eq!(status, 206, "{what}");
                    let says = format!("content-range: bytes {from}-{to}/{}", film.len());
                    assert!(head.to_lowercase().contains(&says), "{what}: {head}");
                    assert!(got == film[from..=to], "{what}: other bytes");
                }
            }
        }
        let (status, _, got) = fetch(&socket, "GET", &path, "", "");
        assert!((status, got) == (200, film.clone()), "{key}: the whole");
    }
}

#[test]
fn a_bad_source_is_told_from_a_fault_and_says_how_far_it_reaches() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let film = film(9_000);
    let refused = |key: &str, nzb: &str, more: Value| {
        let mut more = more;
        more["key"] = key.into();
        let (status, said) = p.prepare(nzb, more);
        let on = |field: &str| said[field] == true;
        (
            status,
            said["reason"].as_str().unwrap_or("").to_owned(),
            on("isBadSource"),
            on("sourceOnly"),
            on("episodeOnly"),
        )
    };
    let r = |status, reason: &str, bad, source, episode| {
        (status, reason.to_owned(), bad, source, episode)
    };

    let nzb = post(&held, "gone", &rar5_set(&film));
    held.lock().expect("no panic").remove("gone-1-2@x");
    assert_eq!(
        refused("gone", &nzb, json!({})),
        r(422, "missing_articles", true, false, false)
    );
    let nzb = post(&held, "fault", &rar5_set(&film));
    assert_eq!(
        refused("fault", &nzb, json!({})),
        r(503, "provider_unavailable", false, false, false)
    );
    let packed = volumes(&film, film.len(), |c| rar5(Cut { method: 3, ..c }, &[]));
    let nzb = post(&held, "packed", &named(&RAR5, packed));
    assert_eq!(
        refused("packed", &nzb, json!({})),
        r(422, "unsupported_archive", true, false, false)
    );
    for (key, old) in [("locked5", false), ("locked4", true)] {
        let nzb = post(&held, key, &locked_set(&film, old));
        assert_eq!(
            refused(key, &nzb, json!({})),
            r(422, "wrong_password", true, false, false)
        );
        assert_eq!(
            refused(key, &nzb, json!({"password": "other"})),
            r(422, "wrong_password", true, false, false)
        );
    }
    assert_eq!(
        refused("no", "<nzb/>", json!({})),
        r(422, "bad_nzb", true, false, false)
    );
    let nzb = post(
        &held,
        "text",
        &named(&["a.txt"], vec![b"words".repeat(500)]),
    );
    assert_eq!(
        refused("text", &nzb, json!({})),
        r(422, "no_video", true, false, false)
    );

    // A volume its names show, and one only its headers do: the last.
    let set = rar5_set(&film);
    let nzb = post(&held, "hole", &[set[0].clone(), set[2].clone()]);
    assert_eq!(
        refused("hole", &nzb, json!({})),
        r(422, "nzb_hole", true, true, false)
    );
    let nzb = post(&held, "last", &set[..2]);
    let (_, said) = p.prepare(&nzb, json!({"key": "last"}));
    assert_eq!(
        (&said["reason"], &said["hole"]),
        (&"nzb_hole".into(), &json!({"file": "f.part3.rar"}))
    );
    let nzb = post(&held, "told", &set);
    let holes = json!({"nzbHoles": [{"file": "f.part2.rar", "article": 2}]});
    assert_eq!(
        refused("told", &nzb, holes),
        r(422, "nzb_hole", true, true, false)
    );

    let pack = named(&["S.S01E01.mkv", "S.S01E02.mkv"], vec![film.clone(), film]);
    let nzb = post(&held, "pack", &pack);
    held.lock().expect("no panic").remove("pack-0-0@x");
    let of = |episode: u32| json!({"episode": {"season": 1, "episode": episode}, "episodes": 2});
    assert_eq!(
        refused("e1", &nzb, of(1)),
        r(422, "missing_articles", true, false, true)
    );
    assert_eq!(
        refused("e3", &nzb, of(3)),
        r(422, "no_episode", true, false, true)
    );
    assert_eq!(
        p.prepare(&nzb, {
            let mut m = of(2);
            m["key"] = "e2".into();
            m
        })
        .1["name"],
        "S.S01E02.mkv"
    );
}

#[test]
fn a_prepared_file_is_a_library_hit_and_outlives_the_program() {
    let held = Held::default();
    let port = provider(&held);
    let p = Program::start(port, &json!({}));
    let film = film(5_000);
    let nzb = post(&held, "a", &named(&["Film.mkv"], vec![film]));
    assert_eq!(
        p.ask("GET", "/v1/prepared?key=k", &json!({})).1["reason"],
        "not_prepared"
    );
    let made = p.prepare(&nzb, json!({})).1;
    let p = Program::on(p.stop(), port, &json!({}));
    held.lock().expect("no panic").clear();
    for said in [
        p.ask("GET", "/v1/prepared?key=k", &json!({})),
        p.prepare(&nzb, json!({})),
    ] {
        assert_eq!(
            (said.0, &said.1["fileId"], &said.1["libraryHit"]),
            (200, &made["fileId"], &true.into())
        );
    }
}

#[test]
fn a_job_is_cancelled_by_its_id_and_the_limit_refuses_at_once() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({"maxPrepares": 1}));
    let nzb = post(&held, "slow", &rar5_set(&film(60_000)));
    let socket = p.dir.path().join("socket");
    let body = request(&nzb, json!({"lane": "background"}));
    let job = thread::spawn(move || ask(&socket, "POST", "/v1/prepare", &body));
    let limit = Instant::now() + Duration::from_secs(10);
    while p.ask("GET", "/v1/live", &json!({})).1["copies"] == json!([]) {
        assert!(Instant::now() < limit, "the first job never began");
    }
    let (status, said) = p.prepare(&nzb, json!({"jobId": "other", "key": "other"}));
    assert_eq!(
        (status, &said["reason"], &said["isBadSource"]),
        (503, &"busy".into(), &false.into())
    );
    let started = Instant::now();
    assert_eq!(p.ask("DELETE", "/v1/jobs/j", &json!({})).0, 204);
    let (status, said) = job.join().expect("an answer");
    assert_eq!(
        (status, &said["reason"], &said["isBadSource"]),
        (409, &"cancelled".into(), &false.into())
    );
    assert!(
        started.elapsed() < Duration::from_millis(900),
        "it did not wait for its articles"
    );
    assert_eq!(
        p.ask("DELETE", "/v1/jobs/j", &json!({})).1["reason"],
        "unknown_job"
    );
    let others: BTreeMap<_, _> = [
        ("nzb", json!({"nzbPath": "/x"})),
        ("key", json!({"key": ""})),
    ]
    .into();
    for (what, more) in others {
        assert_eq!(p.prepare(&nzb, more).0, 400, "{what}");
    }
}

#[test]
fn a_post_whose_pieces_come_late_is_slow_and_not_bad() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let nzb = post(&held, "slow", &rar5_set(&film(60_000)));
    let (status, said) = p.prepare(&nzb, json!({}));
    assert_eq!(
        (status, &said["reason"], &said["isBadSource"]),
        (504, &"slow".into(), &false.into())
    );
    let line = &gate_lines(&p)[0];
    assert_eq!(
        (&line["ok"], &line["ended"], &line["reason"]),
        (&false.into(), &"slow".into(), &"slow_copy".into())
    );
}

#[test]
fn an_episodes_own_file_is_not_gated_as_the_whole_season() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let config = json!({
        "providers": [{"id": "a", "host": "127.0.0.1", "port": provider(&held), "tls": false, "connections": 8}],
        "settings": {"gate_threshold": 300},
    });
    assert_eq!(p.ask("POST", "/v1/config", &config).0, 200);
    let film = film(PART * 700);
    let pack = named(&["S.S01E01.mkv", "S.S01E02.mkv"], vec![film.clone(), film]);
    let nzb = post(&held, "season", &pack);
    let more = json!({"episode": {"season": 1, "episode": 1}, "episodes": 2});
    assert_eq!(p.prepare(&nzb, more).0, 200);
    let lines = gate_lines(&p);
    assert_eq!(lines.len(), 1, "one line for the gate: {lines:?}");
    assert_eq!(
        (&lines[0]["ok"], &lines[0]["ended"], &lines[0]["reason"]),
        (&true.into(), &"open".into(), &Value::Null)
    );
    assert_eq!(lines[0]["yes"], 300, "the gate of one episode, not of two");
}

/// The step lines the gate wrote, whatever they are called.
fn gate_lines(p: &Program) -> Vec<Value> {
    let log = p.log();
    let lines = log.lines().filter_map(|l| l.strip_prefix("[KAIJU-STEP] "));
    let lines = lines.map(|l| serde_json::from_str::<Value>(l).expect("JSON"));
    let gates: Vec<_> = lines
        .filter(|l| l["step"].as_str().is_some_and(|s| s.starts_with("gate")))
        .collect();
    assert!(gates.iter().all(|l| l["step"] == "gate"), "{gates:?}");
    gates
}

#[test]
fn sparse_and_high_segment_numbers_do_not_overflow_or_amplify_layout() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let data = film(PART * 2);
    for (key, high, claimed_count) in [
        ("u32max", u32::MAX, 2_usize),
        ("sparse", 500_000_u32, 500_001_usize),
        ("huge", 500_000_000_u32, 500_000_001_usize),
    ] {
        let (first_id, last_id) = (format!("{key}-0@x"), format!("{key}-1@x"));
        held.lock().expect("no panic").insert(
            first_id.clone(),
            Article {
                name: "Film.mkv".into(),
                offset: 0,
                size: claimed_count * PART,
                data: data[..PART].to_vec(),
            },
        );
        held.lock().expect("no panic").insert(
            last_id.clone(),
            Article {
                name: "Film.mkv".into(),
                offset: PART,
                size: claimed_count * PART,
                data: data[PART..].to_vec(),
            },
        );
        let nzb = format!(
            "<nzb><file subject='\"Film.mkv\" yEnc (1/2)'><segments>\
             <segment bytes='{b}' number='0'>{first_id}</segment>\
             <segment bytes='{b}' number='{high}'>{last_id}</segment>\
             </segments></file></nzb>",
            b = PART + 30
        );
        let (status, said) = p.prepare(&nzb, json!({"jobId": key, "key": key}));
        assert_eq!(status, 200, "{key}: {said}");
        let kept = p
            .catalog()
            .file(said["fileId"].as_str().expect("an id"))
            .expect("kept");
        let lists = kept.meta.segment_lists();
        assert_eq!(lists.len(), 1);
        assert_eq!(lists[0].items.len(), 2, "{key}: amplified sparse segments");
        assert!(
            !lists[0].sizes_trusted,
            "{key}: sparse layout cannot be trusted"
        );
    }
}

#[test]
fn overflowing_encrypted_rar_and_volume_sizes_are_bad_sources_without_panicking() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let salt = [5_u8; 8];

    // 1. Encrypted RAR4 with 64-bit unpacked size u64::MAX - 1 (panics in u64::next_multiple_of(16)).
    let name = b"Film.mkv";
    let mut file4 = Vec::new();
    file4.extend_from_slice(&32_u32.to_le_bytes()); // packed low
    file4.extend_from_slice(&0xffff_fffe_u32.to_le_bytes()); // unpacked low
    file4.extend([3, 0, 0, 0, 0, 0, 0, 0, 0, 29, 0x30]);
    file4.extend_from_slice(&u16::try_from(name.len()).expect("short name").to_le_bytes());
    file4.extend([0; 4]);
    file4.extend_from_slice(&0_u32.to_le_bytes()); // packed high
    file4.extend_from_slice(&0xffff_ffff_u32.to_le_bytes()); // unpacked high -> u64::MAX - 1
    file4.extend_from_slice(name);
    file4.extend_from_slice(&salt);
    let rar4_huge = [
        b"Rar!\x1a\x07\x00".to_vec(),
        rar4_block(0x73, 0x0100, &[0; 6]),
        rar4_block(0x74, 0x8000 | 0x0100 | 0x0404, &file4),
        vec![0; 32],
        rar4_block(0x7b, 0, &[]),
    ]
    .concat();
    let nzb4 = post(&held, "rar4huge", &[("f.rar".into(), rar4_huge)]);
    let (status, said) = p.prepare(
        &nzb4,
        json!({"jobId": "r4h", "key": "r4h", "password": "word"}),
    );
    assert_eq!(
        (
            status,
            said["reason"].as_str(),
            said["isBadSource"].as_bool()
        ),
        (422, Some("unsupported_archive"), Some(true)),
        "rar4huge: {said}"
    );

    // 2. Encrypted RAR5 with unpacked size u64::MAX and extensionless entry name (exercises pick *2 + next_multiple_of).
    let max_vint = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01];
    let rec_body = [&[1, 0, 0, 4][..], &[3_u8; 16], &[9_u8; 16]].concat();
    let rec = [vint(rec_body.len()), rec_body].concat();
    let entry_name = b"obfuscatedname";
    let mut head5 = [vint(2), vint(3), vint(rec.len()), vint(32), vint(0)].concat();
    head5.extend_from_slice(&max_vint); // unpacked size = u64::MAX
    head5.extend([vint(0), vint(0), vint(0), vint(entry_name.len())].concat());
    head5.extend_from_slice(entry_name);
    head5.extend_from_slice(&rec);
    let block5 = |content: &[u8]| {
        let sized = [vint(content.len()), content.to_vec()].concat();
        [crc32fast::hash(&sized).to_le_bytes().to_vec(), sized].concat()
    };
    let rar5_huge = [
        b"Rar!\x1a\x07\x01\x00".to_vec(),
        block5(&[vint(1), vint(0), vint(0)].concat()),
        block5(&head5),
        vec![0; 32],
        block5(&[vint(5), vint(0), vint(0)].concat()),
    ]
    .concat();
    let nzb5 = post(&held, "rar5huge", &[("f.rar".into(), rar5_huge)]);
    let (status, said) = p.prepare(
        &nzb5,
        json!({"jobId": "r5h", "key": "r5h", "password": "word"}),
    );
    assert_eq!(
        (
            status,
            said["reason"].as_str(),
            said["isBadSource"].as_bool()
        ),
        (422, Some("unsupported_archive"), Some(true)),
        "rar5huge: {said}"
    );

    // 3. Multi-volume .001 and 7z whose yEnc volume sizes overflow u64 when summed.
    for (tag, first_name, second_name, head_bytes) in [
        ("cutovf", "Film.mkv.001", "Film.mkv.002", film(64)),
        (
            "7zovf",
            "Film.7z.001",
            "Film.7z.002",
            b"7z\xbc\xaf\x27\x1c\x00\x04".to_vec(),
        ),
    ] {
        let (id1, id2) = (format!("{tag}-0@x"), format!("{tag}-1@x"));
        for (id, fname) in [(&id1, first_name), (&id2, second_name)] {
            held.lock().expect("no panic").insert(
                id.clone(),
                Article {
                    name: fname.into(),
                    offset: 0,
                    size: usize::try_from(10_000_000_000_000_000_000_u64).expect("64-bit"),
                    data: head_bytes.clone(),
                },
            );
        }
        let nzb = format!(
            "<nzb>\
             <file subject='\"{first_name}\" yEnc (1/1)'><segments><segment bytes='100' number='1'>{id1}</segment></segments></file>\
             <file subject='\"{second_name}\" yEnc (1/1)'><segments><segment bytes='100' number='1'>{id2}</segment></segments></file>\
             </nzb>"
        );
        let (status, said) = p.prepare(&nzb, json!({"jobId": tag, "key": tag}));
        assert_eq!(
            (
                status,
                said["reason"].as_str(),
                said["isBadSource"].as_bool()
            ),
            (422, Some("unsupported_archive"), Some(true)),
            "{tag}: {said}"
        );
    }
}

#[test]
fn step_lines_on_stderr_hide_braced_passwords_and_query_secrets() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let locked = locked_set(&film(5_000), false);
    let nzb = post(&held, "secretlog", &locked);
    let title = "Film.2024.{{word}}.%7B%7BextraSecret%7D%7D?password=querySecret&apikey=apiSecret";
    let indexer = "https://indexer.example/get?apikey=apiSecret&password=querySecret";
    let (status, said) = p.prepare(
        &nzb,
        json!({
            "jobId": "secretlog",
            "key": "secretlog",
            "release": {"title": title, "indexer": indexer},
        }),
    );
    assert_eq!(
        status, 200,
        "title brace password still opens archive: {said}"
    );
    let log = p.log();
    assert!(log.contains("[KAIJU-STEP]"), "{log}");
    assert!(log.contains("{{***}}"), "{log}");
    assert!(log.contains("password=***"), "{log}");
    assert!(log.contains("apikey=***"), "{log}");
    for leaked in ["{{word}}", "extraSecret", "querySecret", "apiSecret"] {
        assert!(!log.contains(leaked), "stderr leaked {leaked}: {log}");
    }
}

#[test]
fn a_7z_claiming_an_oversized_header_is_refused_without_breaking_210_part_rar5() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));

    // 1. Hostile 7z start header claiming a 40 MiB (> 32 MiB cap) next-header at offset 0.
    // Total virtual archive size is 64 MiB via yEnc header, with only segment 1 present; if the
    // reader tried to fetch the 40 MiB header instead of rejecting the size upfront, it would hit
    // missing segments / hole rather than unsupported_archive.
    let next_offset = 0_u64.to_le_bytes();
    let next_size = (40_u64 << 20).to_le_bytes();
    let next_crc = 0_u32.to_le_bytes();
    let start_body = [&next_offset[..], &next_size, &next_crc].concat();
    let start_crc = crc32fast::hash(&start_body).to_le_bytes();
    let mut head_7z = [&b"7z\xbc\xaf\x27\x1c\x00\x04"[..], &start_crc, &start_body].concat();
    head_7z.resize(PART, 0);
    held.lock().expect("no panic").insert(
        "7zbig-0@x".into(),
        Article {
            name: "Huge.7z".into(),
            offset: 0,
            size: 64 << 20,
            data: head_7z,
        },
    );
    let nzb_7z = "<nzb><file subject='\"Huge.7z\" yEnc (1/1)'><segments>\
                  <segment bytes='1030' number='1'>7zbig-0@x</segment>\
                  </segments></file></nzb>";
    let (status, said) = p.prepare(nzb_7z, json!({"jobId": "7zbig", "key": "7zbig"}));
    assert_eq!(
        (
            status,
            said["reason"].as_str(),
            said["isBadSource"].as_bool()
        ),
        (422, Some("unsupported_archive"), Some(true)),
        "7zbig: {said}"
    );

    // 2. Legitimate 210-part RAR5 release prepares and plays intact.
    let big_film = film(210 * 120);
    let vols: Files = big_film
        .chunks(120)
        .enumerate()
        .map(|(i, data)| {
            let v = rar5(
                Cut {
                    name: "Film.2024.mkv",
                    of: big_film.len(),
                    data,
                    volume: i,
                    volumes: 210,
                    method: 0,
                },
                &[],
            );
            (format!("Movie.part{:03}.rar", i + 1), v)
        })
        .collect();
    assert_eq!(vols.len(), 210);
    let nzb_210 = post(&held, "r210", &vols);
    let (status, said) = p.prepare(&nzb_210, json!({"jobId": "r210", "key": "r210"}));
    assert_eq!(status, 200, "210-part RAR5: {said}");
    assert_eq!(said["archiveKind"], "rar5");
    let kept = p
        .catalog()
        .file(said["fileId"].as_str().expect("an id"))
        .expect("kept");
    assert!(put_together(&kept.meta, &held) == big_film);
}

#[test]
fn nzb_path_is_refused_and_prepared_names_strip_backslashes_and_control_bytes() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let data = film(5_000);

    // 1. `nzbPath` is rejected with 400 bad_request even when pointing to a real NZB on disk.
    let real_nzb = post(&held, "disknzb", &named(&["Film.mkv"], vec![data.clone()]));
    let on_disk = p.dir.path().join("real.nzb");
    std::fs::write(&on_disk, &real_nzb).expect("written");
    let (status, said) = p.ask(
        "POST",
        "/v1/prepare",
        &json!({
            "jobId": "disknzb",
            "key": "disknzb",
            "nzbPath": on_disk,
            "release": {"title": "Film.2024"},
        }),
    );
    assert_eq!(
        (
            status,
            said["reason"].as_str(),
            said["isBadSource"].as_bool()
        ),
        (400, Some("bad_request"), Some(false)),
        "nzbPath must not read local files: {said}"
    );

    // 2. Backslashes and NUL/control bytes in an archive entry's name are stripped from Prepared.name.
    let dirty_entry = rar5(
        Cut {
            name: "Folder\\Sub\\Dirty\0\x07Film.2024.mkv",
            of: data.len(),
            data: &data,
            volume: 0,
            volumes: 1,
            method: 0,
        },
        &[],
    );
    let nzb_dirty = post(&held, "dirtyname", &[("f.rar".into(), dirty_entry)]);
    let (status, said) = p.prepare(&nzb_dirty, json!({"jobId": "dirty", "key": "dirty"}));
    assert_eq!(status, 200, "dirtyname: {said}");
    assert_eq!(said["name"], "DirtyFilm.2024.mkv");
    assert_eq!(said["mime"], "video/x-matroska");
}

#[test]
fn equal_unnamed_volumes_prepare_from_eight_characters_and_not_seven() {
    let held = Held::default();
    let p = Program::start(provider(&held), &json!({}));
    let data = film(6_000);
    let raw: Vec<Vec<u8>> = volumes(&data, data.len(), |c| rar5(c, &[]));

    for (tag, names, expect_ok) in [
        ("len7", ["a1b2c3d", "e5f6g7h", "i9j0k1l"], false),
        ("len8", ["a1b2c3d4", "e5f6g7h8", "i9j0k1l2"], true),
        ("len9", ["a1b2c3d4e", "e5f6g7h8i", "i9j0k1l2m"], true),
    ] {
        let files = named(&names, raw.clone());
        let nzb = post(&held, tag, &files);
        let (status, said) = p.prepare(&nzb, json!({"jobId": tag, "key": tag}));
        if expect_ok {
            assert_eq!(status, 200, "{tag}: {said}");
            assert_eq!(said["archiveKind"], "scrambled-rar5", "{tag}");
            let kept = p
                .catalog()
                .file(said["fileId"].as_str().expect("an id"))
                .expect("kept");
            assert!(put_together(&kept.meta, &held) == data, "{tag}");
        } else {
            assert_eq!(
                (
                    status,
                    said["reason"].as_str(),
                    said["isBadSource"].as_bool()
                ),
                (422, Some("no_video"), Some(true)),
                "{tag}: {said}"
            );
        }
    }
}

#[test]
fn the_check_of_every_piece_writes_one_line_that_says_where_the_missing_ones_are() {
    let held = Held::default();
    let nzb = post(&held, "loose", &[("Film.2024.mkv".into(), film(PART * 40))]);
    let first = Program::start(provider(&held), &json!({}));
    assert_eq!(first.prepare(&nzb, json!({})).0, 200);
    // Started again it does not know what the gate found, and since then pieces went.
    let p = Program::on(first.stop(), provider(&held), &json!({}));
    for gone in [5, 6, 7, 30] {
        let id = format!("loose-0-{gone}@x");
        held.lock().expect("no panic").remove(&id).expect("posted");
    }
    let id = p.prepare(&nzb, json!({})).1["fileId"]
        .as_str()
        .expect("a file")
        .to_owned();
    let path = format!("/v1/check/{id}");
    let release = json!({"release": {"title": "Film.2024.{{secret}}", "indexer": "Indexer"}});
    assert_eq!(p.ask("POST", &path, &release).0, 204);
    let lines = || {
        let log = p.log();
        let lines = log.lines().filter_map(|l| l.strip_prefix("[KAIJU-STEP] "));
        let lines = lines.map(|l| serde_json::from_str::<Value>(l).expect("JSON"));
        lines
            .filter(|l| l["step"] == "forewatch")
            .collect::<Vec<_>>()
    };
    let until = std::time::Instant::now() + Duration::from_secs(15);
    while lines().is_empty() && std::time::Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(p.ask("DELETE", &path, &json!({})).0, 200);
    let lines = lines();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let line = &lines[0];
    let want = json!({"step": "forewatch", "source": "Indexer", "title": "Film.2024.{{***}}", "ok": false,
                      "copy": id, "kind": "plain", "of": 40, "parts": "40", "missing": 4, "at": "5-7 30",
                      "before_press": 4, "pressed": false, "left": 0, "gate": 0, "ended": "done"});
    for (name, value) in want.as_object().expect("an object") {
        assert_eq!(&line[name], value, "{name}: {line}");
    }
}
