//! The six kinds of post that play as they are stored, each from its NZB to the player's bytes: the built program, its
//! control socket and a stand-in provider. A password comes in the request alone, as one from `{{password}}` or
//! `?password=` does; no NZB here names one.

mod stream_world;

use std::fmt::Write as _;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

use base64::Engine as _;
use cbc::cipher::block_padding::NoPadding;
use cbc::cipher::{BlockModeEncrypt, KeyIvInit};
use infinidysk_archive::crypt::{Kdf, Key};
use serde_json::{Value, json};
use stream_world::{Answer, Provider, World, read, same, video};
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;

const PIECE: usize = 700;
const INNER: &str = "The.Film.2026.1080p.mkv";
const WORD: &str = "open sesame";
type Files = Vec<(String, Vec<u8>)>;

struct Program {
    child: Child,
    dir: tempfile::TempDir,
    provider: Arc<Provider>,
    posts: AtomicUsize,
}

impl Program {
    async fn start() -> Self {
        let provider = Arc::<Provider>::default();
        let port = provider.start();
        let dir = tempfile::tempdir().expect("a folder");
        let mut child = Command::new(env!("CARGO_BIN_EXE_kaiju-distributor"))
            .args(["-socket".into(), dir.path().join("socket")])
            .args(["-data".into(), dir.path().join("data")])
            .args(["-cache".into(), dir.path().join("cache")])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the program");
        let out = child.stdout.take().expect("piped");
        let mut lines = BufReader::new(out).lines().map_while(Result::ok);
        assert_eq!(lines.next().as_deref(), Some("ready"));
        assert!(lines.next().is_some());
        let posts = AtomicUsize::new(0);
        let program = Self {
            child,
            dir,
            provider,
            posts,
        };
        let config = json!({"providers": [
            {"id": "a", "host": "127.0.0.1", "port": port, "tls": false, "connections": 8}]});
        let said = program.ask("POST", "/v1/config", "", &config).await;
        assert_eq!(said.status, 200, "{}", said.json());
        program
    }

    async fn open(&self, method: &str, path: &str, headers: &str, body: &Value) -> UnixStream {
        let body = body.to_string();
        let whole = format!(
            "{method} {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n{headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let mut s = UnixStream::connect(self.dir.path().join("socket"))
            .await
            .expect("the socket");
        s.write_all(whole.as_bytes()).await.expect("sent");
        s
    }

    async fn ask(&self, method: &str, path: &str, headers: &str, body: &Value) -> Answer {
        read(self.open(method, path, headers, body).await).await
    }

    /// Posts the files, and gives what prepare is asked for them.
    fn request(&self, files: &[(String, Vec<u8>)], more: &Value) -> Value {
        let key = format!("post{}", self.posts.fetch_add(1, SeqCst));
        let mut nzb = "<nzb>".to_owned();
        for (f, (name, bytes)) in files.iter().enumerate() {
            write!(nzb, "<file subject='\"{name}\" yEnc (1/9)'><segments>").expect("text");
            let posted = self.provider.post(&format!("{key}-{f}-"), bytes, PIECE);
            for (i, piece) in posted.items.iter().enumerate() {
                let (bytes, id) = (piece.size + 20, &piece.id);
                write!(
                    nzb,
                    "<segment bytes='{bytes}' number='{}'>{id}</segment>",
                    i + 1
                )
                .expect("text");
            }
            nzb += "</segments></file>";
        }
        nzb += "</nzb>";
        let mut asked = json!({
            "jobId": key, "key": key, "lane": "blocking", "release": {"title": "a1b2c3 obfuscated"},
            "nzb": base64::engine::general_purpose::STANDARD.encode(nzb),
        });
        asked
            .as_object_mut()
            .expect("one")
            .extend(more.as_object().expect("one").clone());
        asked
    }

    async fn prepare(&self, files: &[(String, Vec<u8>)], more: Value) -> Answer {
        self.ask("POST", "/v1/prepare", "", &self.request(files, &more))
            .await
    }

    /// Prepares the files, and plays the film: its start, over each of `edges`, its end, and the whole of it.
    async fn plays(
        &self,
        what: &str,
        files: &[(String, Vec<u8>)],
        more: Value,
        kind: &str,
        edges: &[usize],
    ) {
        let film = film();
        let made = self.prepare(files, more).await;
        let said = made.json();
        assert_eq!(made.status, 200, "{what}: {said}");
        assert_eq!(
            (
                &said["name"],
                &said["durationSec"],
                &said["size"],
                &said["archiveKind"]
            ),
            (
                &INNER.into(),
                &5400.0.into(),
                &film.len().into(),
                &kind.into()
            ),
            "{what}"
        );
        let path = format!("/v1/stream/{}", said["fileId"].as_str().expect("an id"));
        let last = film.len() - 1;
        let around = edges.iter().map(|e| (e - 40, e + 40));
        for (from, to) in around.chain([(0, 0), (last - 900, last)]) {
            let part = self
                .ask(
                    "GET",
                    &path,
                    &format!("Range: bytes={from}-{to}\r\n"),
                    &Value::Null,
                )
                .await;
            assert_eq!(part.status, 206, "{what}, {from}-{to}");
            same(
                &part.body,
                &film[from..=to],
                &format!("{what}, {from}-{to}"),
            );
        }
        let whole = self.ask("GET", &path, "", &Value::Null).await;
        assert_eq!(whole.status, 200, "{what}");
        same(&whole.body, &film, what);
    }

    async fn refuses(&self, what: &str, files: &[(String, Vec<u8>)], more: Value, reason: &str) {
        let since = Instant::now();
        let said = self.prepare(files, more).await;
        assert_eq!(said.reason(), (422, reason.to_owned(), true), "{what}");
        assert!(
            since.elapsed() < Duration::from_secs(10),
            "{what}: not at once"
        );
    }

    /// The processor time the program has used, in the kernel's ticks of 10 ms.
    fn worked(&self) -> u64 {
        let stat =
            std::fs::read_to_string(format!("/proc/{}/stat", self.child.id())).expect("it runs");
        let after = stat.rsplit(')').next().expect("its name before");
        after
            .split_whitespace()
            .skip(11)
            .take(2)
            .map(|n| n.parse::<u64>().expect("ticks"))
            .sum()
    }
}

impl Drop for Program {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

/// A Matroska film that says it is 5400 s long.
fn film() -> Vec<u8> {
    let mut head = vec![0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff];
    head.extend([0x15, 0x49, 0xa9, 0x66, 0x8b, 0x44, 0x89, 0x88]);
    head.extend(5_400_000_f64.to_be_bytes());
    head.extend(video(20_000));
    head
}

fn encrypted(plain: &[u8], key: &Key, iv: [u8; 16]) -> Vec<u8> {
    let mut data = plain.to_vec();
    data.resize(plain.len().next_multiple_of(16), 0);
    let len = data.len();
    let done = match key {
        Key::Aes128(k) => cbc::Encryptor::<aes::Aes128>::new(k.into(), &iv.into())
            .encrypt_padded::<NoPadding>(&mut data, len)
            .is_ok(),
        Key::Aes256(k) => cbc::Encryptor::<aes::Aes256>::new(k.into(), &iv.into())
            .encrypt_padded::<NoPadding>(&mut data, len)
            .is_ok(),
    };
    assert!(done, "whole blocks");
    data
}

/// How an archive is locked: not, its data alone (`-p`), or its headers too (`-hp`, `-mhe=on`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lock {
    No,
    Data,
    Headers,
}

const SALT4: [u8; 8] = [5; 8];

fn rar4_block(kind: u8, flags: u16, rest: &[u8]) -> Vec<u8> {
    let size = u16::try_from(7 + rest.len()).expect("small").to_le_bytes();
    let head = [&[kind][..], &flags.to_le_bytes(), &size, rest].concat();
    [&crc32fast::hash(&head).to_le_bytes()[..2], &head].concat()
}

/// The volumes of a stored RAR4 of the film, `each` bytes of it in each.
fn rar4(name: &str, each: usize, lock: Lock, method: u8) -> Vec<Vec<u8>> {
    let film = film();
    let made =
        (lock != Lock::No).then(|| Kdf::Rar4 { salt: Some(SALT4) }.derive(WORD).expect("a key"));
    let data = made.as_ref().map_or_else(
        || film.clone(),
        |m| encrypted(&film, &m.key, m.iv.expect("RAR4's")),
    );
    let u32le = |n: usize| u32::try_from(n).expect("small").to_le_bytes();
    let hide = |block: Vec<u8>| match (&made, lock) {
        (Some(m), Lock::Headers) => [
            &SALT4[..],
            &encrypted(&block, &m.key, m.iv.expect("RAR4's")),
        ]
        .concat(),
        _ => block,
    };
    let count = data.len().div_ceil(each);
    data.chunks(each)
        .enumerate()
        .map(|(i, cut)| {
            let more = u16::from(i + 1 < count);
            let mut file = [u32le(cut.len()), u32le(film.len())].concat();
            file.extend([3, 0, 0, 0, 0, 0, 0, 0, 0, 29, method]);
            file.extend(u16::try_from(name.len()).expect("small").to_le_bytes());
            file.extend([0; 4]);
            file.extend(name.bytes());
            let mut flags = 0x8000 | u16::from(i > 0) | (more * 2);
            if made.is_some() {
                flags |= 0x0404;
                file.extend(SALT4);
            }
            let main = 1 | (u16::from(i == 0) * 0x100) | (u16::from(lock == Lock::Headers) * 0x80);
            let number = u16::try_from(i).expect("small").to_le_bytes();
            [
                b"Rar!\x1a\x07\x00".to_vec(),
                rar4_block(0x73, main, &[0; 6]),
                hide(rar4_block(0x74, flags, &file)),
                cut.to_vec(),
                hide(rar4_block(0x7b, more | 8, &number)),
            ]
            .concat()
        })
        .collect()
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

/// The volumes of a stored RAR5 of the film, its key made in 2^`cost` rounds.
fn rar5(each: usize, lock: Lock, cost: u8) -> Vec<Vec<u8>> {
    let film = film();
    let (salt, iv) = ([3; 16], [9; 16]);
    // A cost no test waits out needs no right key.
    let made = (lock != Lock::No).then(|| {
        Kdf::Rar5 {
            salt,
            lg2: cost.min(8),
            check: None,
        }
        .derive(WORD)
        .expect("a key")
    });
    let data = made
        .as_ref()
        .map_or_else(|| film.clone(), |m| encrypted(&film, &m.key, iv));
    let block = |parts: &[Vec<u8>]| {
        let content = parts.concat();
        let sized = [vint(content.len()), content].concat();
        [crc32fast::hash(&sized).to_le_bytes().to_vec(), sized].concat()
    };
    let hide = |block: Vec<u8>| match (&made, lock) {
        (Some(m), Lock::Headers) => [&iv[..], &encrypted(&block, &m.key, iv)].concat(),
        _ => block,
    };
    let count = data.len().div_ceil(each);
    data.chunks(each)
        .enumerate()
        .map(|(i, cut)| {
            let more = usize::from(i + 1 < count);
            let record = [&[1, 0, 0, cost][..], &salt, &iv].concat();
            let record = if made.is_some() {
                [vint(record.len()), record].concat()
            } else {
                Vec::new()
            };
            let mut file = vec![
                vint(2),
                vint(2 | usize::from(made.is_some()) | (usize::from(i > 0) * 8) | (more * 16)),
            ];
            if made.is_some() {
                file.push(vint(record.len()));
            }
            file.extend([cut.len(), 0, film.len(), 0, 0, 0, INNER.len()].map(vint));
            file.extend([INNER.into(), record]);
            let main = if i > 0 {
                vec![vint(1), vint(0), vint(3), vint(i)]
            } else {
                vec![vint(1), vint(0), vint(1)]
            };
            let head = if lock == Lock::Headers {
                block(&[
                    vint(4),
                    vint(0),
                    vint(0),
                    vint(0),
                    vec![cost],
                    salt.to_vec(),
                ])
            } else {
                Vec::new()
            };
            [
                b"Rar!\x1a\x07\x01\x00".to_vec(),
                head,
                hide(block(&main)),
                hide(block(&file)),
                cut.to_vec(),
                hide(block(&[vint(5), vint(0), vint(more)])),
            ]
            .concat()
        })
        .collect()
}

/// A stored 7z of the film, encrypted in 2^`cost` rounds.
fn seven(lock: Lock, cost: u8) -> Vec<u8> {
    let film = film();
    let iv = [6; 16];
    let made = Kdf::SevenZip {
        salt: vec![],
        cycles: cost.min(8),
    }
    .derive(WORD)
    .expect("a key");
    let num = |n: usize| {
        [
            &[0xe0][..],
            &u32::try_from(n).expect("small").to_le_bytes()[..3],
        ]
        .concat()
    };
    let aes = [&[0x24, 6, 0xf1, 7, 1, 18, 0x40 | cost, 0x0f][..], &iv].concat();
    // Where a packed stream is, its size, and the one coder it went through.
    let streams = |at: usize, packed: usize, size: usize| {
        [
            vec![6],
            num(at),
            vec![1, 9],
            num(packed),
            vec![0, 7, 11, 1, 0, 1],
            aes.clone(),
            vec![12],
            num(size),
            vec![0],
        ]
        .concat()
    };
    let data = encrypted(&film, &made.key, iv);
    let name: Vec<u8> = INNER
        .encode_utf16()
        .chain([0])
        .flat_map(u16::to_le_bytes)
        .collect();
    let mut head = [
        vec![1, 4],
        streams(0, data.len(), film.len()),
        vec![0, 5, 1, 0x11],
    ]
    .concat();
    head.extend([u8::try_from(name.len() + 1).expect("short"), 0]);
    head.extend(name);
    head.extend([0, 0]);
    let mut body = data.clone();
    if lock == Lock::Headers {
        let hidden = encrypted(&head, &made.key, iv);
        head = [
            vec![23],
            streams(data.len(), hidden.len(), head.len()),
            vec![0],
        ]
        .concat();
        body.extend(hidden);
    }
    let start = [
        &(body.len() as u64).to_le_bytes()[..],
        &(head.len() as u64).to_le_bytes(),
        &crc32fast::hash(&head).to_le_bytes(),
    ]
    .concat();
    [
        &b"7z\xbc\xaf\x27\x1c\x00\x04"[..],
        &crc32fast::hash(&start).to_le_bytes(),
        &start,
        &body,
        &head,
    ]
    .concat()
}

/// A 7z that is its header alone, not packed.
fn seven_of(head: &[u8]) -> Vec<u8> {
    let start = [
        &0_u64.to_le_bytes()[..],
        &(head.len() as u64).to_le_bytes(),
        &crc32fast::hash(head).to_le_bytes(),
    ]
    .concat();
    [
        &b"7z\xbc\xaf\x27\x1c\x00\x04"[..],
        &crc32fast::hash(&start).to_le_bytes(),
        &start,
        head,
    ]
    .concat()
}

/// A 7z number of four bytes.
fn number(n: usize) -> Vec<u8> {
    let n = u32::try_from(n).expect("small").to_le_bytes();
    assert_eq!(n[3], 0, "three bytes hold it");
    [&[0xe0][..], &n[..3]].concat()
}

fn named(data: Vec<Vec<u8>>, name: impl Fn(usize) -> String) -> Files {
    data.into_iter()
        .enumerate()
        .map(|(i, bytes)| (name(i), bytes))
        .collect()
}

/// A name of 32 letters and digits that no other volume has.
fn hash(i: usize) -> String {
    format!(
        "{:032x}",
        (i as u128 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15_f39c_c060_5ced_c835)
    )
}

/// What the volume `i` of an old-style set ends in.
fn old_style(i: usize) -> String {
    match i.checked_sub(1) {
        None => "rar".to_owned(),
        Some(n) => format!("{}{:02}", char::from(b"rst"[n / 100]), n % 100),
    }
}

fn backwards(mut files: Files) -> Files {
    files.reverse();
    files
}

fn word() -> Value {
    json!({"password": WORD})
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stored_rar4_plays_however_its_volumes_are_named() {
    let p = Program::start().await;
    let set = |each| rar4(INNER, each, Lock::No, 0x30);
    let few = [5000, 10_000];
    p.plays(
        "parts",
        &backwards(named(set(5000), |i| format!("f.part{}.rar", i + 1))),
        json!({}),
        "rar4",
        &few,
    )
    .await;
    p.plays(
        "old",
        &backwards(named(set(5000), |i| format!("f.{}", old_style(i)))),
        json!({}),
        "rar4",
        &few,
    )
    .await;
    // 223 volumes: past `.r99` and past `.s99`.
    let many = named(set(90), |i| format!("f.{}", old_style(i)));
    assert!(many.iter().any(|(n, _)| n == "f.t00"));
    p.plays(
        "many",
        &backwards(many),
        json!({}),
        "rar4",
        &[9_000, 9_090, 18_000, 18_090],
    )
    .await;
    let hashed = backwards(named(set(1500), hash));
    p.plays(
        "hashed",
        &hashed,
        json!({}),
        "scrambled-rar4",
        &[1500, 15_000],
    )
    .await;
    // Its subtitles, in an archive of their own under such a name too, are no volume of it.
    let mut beside = hashed;
    let subs = rar4("subs.idx", 30_000, Lock::No, 0x30).remove(0);
    beside.insert(3, (hash(77), subs));
    p.plays(
        "beside",
        &beside,
        json!({}),
        "scrambled-rar4",
        &[1500, 15_000],
    )
    .await;
    // Numbers of one digit and of two, against the order of the volumes, and a par2 with the first of them.
    let mut numbered = named(set(1500), |i| {
        format!("d41d8cd98f00b204e9800998.{}", 20 - i)
    });
    numbered.push((
        "d41d8cd98f00b204e9800998.1".into(),
        [&b"PAR2\0PKT"[..], &[7; 900]].concat(),
    ));
    p.plays(
        "numbered",
        &numbered,
        json!({}),
        "scrambled-rar4",
        &[1500, 15_000],
    )
    .await;
    // Short names, and names with dashes.
    p.plays(
        "short",
        &backwards(named(set(1500), |i| hash(i)[20..].to_owned())),
        json!({}),
        "scrambled-rar4",
        &[1500],
    )
    .await;
    let dashed = named(set(1500), |i| {
        format!("{}-{}", &hash(i)[..8], &hash(i)[8..])
    });
    p.plays(
        "dashed",
        &backwards(dashed),
        json!({}),
        "scrambled-rar4",
        &[1500],
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stored_rar4_with_misleading_part_names_follows_its_headers_and_refuses_bad_numbers() {
    let p = Program::start().await;
    let raw = rar4(INNER, 4500, Lock::No, 0x30);
    assert_eq!(raw.len(), 5);

    let mut swapped_raw = raw.clone();
    swapped_raw.swap(1, 2); // `.part2.rar` / `.r00` and `.part3.rar` / `.r01` hold swapped volume contents
    let swapped_parts = named(swapped_raw.clone(), |i| format!("f.part{}.rar", i + 1));
    p.plays(
        "swapped .partNN.rar",
        &swapped_parts,
        json!({}),
        "scrambled-rar4",
        &[4500, 9000, 13_500, 18_000],
    )
    .await;

    let swapped_old = named(swapped_raw, |i| format!("f.{}", old_style(i)));
    p.plays(
        "swapped .rNN",
        &swapped_old,
        json!({}),
        "scrambled-rar4",
        &[4500, 9000, 13_500, 18_000],
    )
    .await;

    // Duplicate volume number in RAR4 end header (both part2 and part3 claim volume 1) is refused cleanly.
    let mut dup = raw;
    dup[2] = dup[1].clone();
    let dup_parts = named(dup, |i| format!("d.part{}.rar", i + 1));
    p.refuses(
        "duplicate RAR4 header volume number",
        &dup_parts,
        json!({}),
        "unsupported_archive",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_locked_rar_or_7z_plays_with_the_requests_password_and_no_other() {
    let p = Program::start().await;
    for lock in [Lock::Data, Lock::Headers] {
        let old = named(rar4(INNER, 5003, lock, 0x30), |i| {
            format!("x.{}", old_style(i))
        });
        let hashed = backwards(named(rar4(INNER, 5003, lock, 0x30), hash));
        let new = named(rar5(5003, lock, 6), |i| format!("x.part{}.rar", i + 1));
        let whole = seven(lock, 6);
        let split = whole.chunks(5003).map(<[u8]>::to_vec).collect();
        let sets = [
            ("RAR4", old, 5003),
            ("hashed RAR4", hashed, 5003),
            ("RAR5", new, 5003),
            ("7z", vec![("x.7z".into(), whole)], 5003),
            (
                "split 7z",
                named(split, |i| format!("x.7z.{:03}", i + 1)),
                5003 - 32,
            ),
        ];
        for (name, files, edge) in sets {
            let what = format!("{name}, {lock:?}");
            p.plays(&what, &files, word(), "encrypted", &[edge]).await;
            p.refuses(
                &format!("{what}, no word"),
                &files,
                json!({}),
                "wrong_password",
            )
            .await;
            p.refuses(
                &format!("{what}, another"),
                &files,
                json!({"password": "guess"}),
                "wrong_password",
            )
            .await;
        }
    }
    // RAR4 keeps no proof of a password but its headers': the film's own first bytes say it, whatever its ending.
    for ending in ["ts", "wmv", "mov", "mpg"] {
        let files = named(
            rar4(&format!("film.{ending}"), 50_000, Lock::Data, 0x30),
            |_| "x.rar".into(),
        );
        p.refuses(
            ending,
            &files,
            json!({"password": "guess"}),
            "wrong_password",
        )
        .await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_video_cut_in_pieces_plays_over_their_edges() {
    let p = Program::start().await;
    let film = film();
    let pieces = |each| film.chunks(each).map(<[u8]>::to_vec).collect::<Vec<_>>();
    let files = named(pieces(7000), |i| format!("{INNER}.{:03}", i + 1));
    assert_eq!(files.len(), 3);
    p.plays("cut", &backwards(files), json!({}), ".001", &[7000, 14_000])
        .await;
    p.plays(
        "alone",
        &[(format!("{INNER}.001"), film.clone())],
        json!({}),
        "plain",
        &[],
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pack_gives_the_episode_however_it_is_numbered() {
    let p = Program::start().await;
    let cases = [
        (
            4,
            7,
            r"S04E07(?!\d)",
            ["Show.S0406.mkv", "Show.S0407.mkv", "Show.S0470.mkv"],
        ),
        (
            1,
            71,
            r"S01E71(?!\d)",
            ["Show.S01070.mkv", "Show.S01071.mkv", "Show.S01007.mkv"],
        ),
        (
            4,
            7,
            r"S04E07(?!\d)",
            ["Show.S04E06.mkv", "Show.S04E07.mkv", "Show.S04E08.mkv"],
        ),
        (
            4,
            7,
            r"S04E07(?!\d)",
            ["Show.4x06.mkv", "Show.4x07.mkv", "Show.4x08.mkv"],
        ),
        (
            9,
            3,
            r"(?:S09E03(?!\d)|\b2026[. _-]?03[. _-]?05\b)",
            [
                "Show.2026.03.04.mkv",
                "Show.2026.03.05.mkv",
                "Show.2026.03.06.mkv",
            ],
        ),
    ];
    for (season, episode, pattern, names) in cases {
        let more = json!({"episode": {"season": season, "episode": episode, "pattern": pattern}, "episodes": 3});
        let loose: Files = names.iter().map(|n| ((*n).to_owned(), film())).collect();
        let said = p.prepare(&loose, more.clone()).await.json();
        assert_eq!(said["name"], names[1], "{said}");
        // And with an archive for each.
        let sets: Files = names
            .iter()
            .map(|n| {
                (
                    n.replace("mkv", "rar"),
                    rar4(n, 50_000, Lock::No, 0x30).remove(0),
                )
            })
            .collect();
        let said = p.prepare(&sets, more).await.json();
        assert_eq!(said["name"], names[1], "{said}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_be_streamed_is_refused_at_once() {
    let p = Program::start().await;
    for method in 0x31..=0x35 {
        let files = named(rar4(INNER, 5000, Lock::No, method), hash);
        p.refuses("compressed", &files, json!({}), "unsupported_archive")
            .await;
    }
    for inner in [
        "film.rar",
        "film.zip",
        "film.7z",
        "film.iso",
        "BDMV/STREAM/00001.m2ts",
    ] {
        let files = named(rar4(inner, 50_000, Lock::No, 0x30), |_| "x.rar".into());
        p.refuses(inner, &files, json!({}), "unsupported_archive")
            .await;
    }
}

/// The first encrypted header of a RAR5 says how long it is in a number of up to ten bytes.
#[tokio::test(flavor = "multi_thread")]
async fn an_encrypted_header_that_says_it_is_longer_than_any_file_is_refused() {
    let p = Program::start().await;
    let (salt, iv) = ([3; 16], [9; 16]);
    let kdf = Kdf::Rar5 {
        salt,
        lg2: 8,
        check: None,
    };
    let key = kdf.derive(WORD).expect("a key").key;
    // Lengths that no header has.
    for size in [u64::MAX - 12, u64::MAX] {
        let mut vol = rar5(50_000, Lock::Headers, 8).remove(0);
        // After the signature and the header that says the rest are encrypted: the IV, then the first of them.
        assert_eq!(vol[34..50], iv);
        let mut first = [0x80; 16];
        for (i, byte) in first[4..14].iter_mut().enumerate() {
            *byte |= u8::try_from((size >> (7 * i)) & 0x7f).expect("7 bits");
        }
        first[13] &= 0x7f;
        first[14] = 1;
        vol.splice(50..66, encrypted(&first, &key, iv));
        let files = [("x.rar".to_owned(), vol)];
        p.refuses(&format!("{size}"), &files, word(), "wrong_password")
            .await;
    }
    // It answers on.
    let files = named(rar5(50_000, Lock::Headers, 8), |_| "x.rar".into());
    p.plays("after them", &files, word(), "encrypted", &[])
        .await;
}

/// A 7z's header says how its folders are cut in substreams once, and their checksums once.
#[tokio::test(flavor = "multi_thread")]
async fn a_7z_header_that_says_a_thing_twice_is_refused() {
    let p = Program::start().await;
    // One folder without a coder, and twice how it is cut in substreams.
    let cut = vec![1, 4, 7, 11, 1, 0, 0, 12, 0, 8, 0, 8, 0, 0, 0];
    // One folder of one coder, cut in two substreams of no bytes, and their checksums twice.
    let mut sums = vec![1, 4, 7, 11, 1, 0, 1, 0, 12, 0, 0, 8, 13, 2, 9, 0, 10, 1];
    sums.extend([0; 8]);
    sums.extend([10, 1, 0, 0, 0]);
    for (what, head) in [("its substreams", cut), ("their checksums", sums)] {
        let files = [("x.7z".to_owned(), seven_of(&head))];
        p.refuses(what, &files, json!({}), "unsupported_archive")
            .await;
    }
}

/// One thread runs all of it here, as on a computer with one processor. The header is a long one: 1.6 million packed
/// streams, and 20 times that none of them has a checksum.
#[tokio::test]
async fn what_else_runs_gets_its_turn_while_a_long_7z_header_is_read() {
    let world = World::new().await;
    let streams = 1_600_000;
    let mut head = [vec![1, 4, 6, 0], number(streams)].concat();
    for _ in 0..20 {
        head.extend([10, 0]);
        head.extend(vec![0; streams / 8]);
    }
    head.extend([0, 0, 0]);
    let posted = world.provider.post("long-", &seven_of(&head), 400_000);
    let mut nzb = "<nzb><file subject='\"x.7z\" yEnc (1/9)'><segments>".to_owned();
    for (i, piece) in posted.items.iter().enumerate() {
        let (bytes, id) = (piece.size + 20, &piece.id);
        write!(
            nzb,
            "<segment bytes='{bytes}' number='{}'>{id}</segment>",
            i + 1
        )
        .expect("text");
    }
    nzb += "</segments></file></nzb>";
    let asked = json!({
        "jobId": "long", "key": "long", "lane": "blocking", "release": {"title": "a1b2c3 obfuscated"},
        "nzb": base64::engine::general_purpose::STANDARD.encode(nzb),
    });
    // A task asks for its turn every 2 ms, and notes when it had one, and the longest it went without.
    let since = Instant::now();
    let micros = move || u64::try_from(since.elapsed().as_micros()).expect("a short test");
    let (last, longest) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicU64::new(0)));
    let (had, went) = (Arc::clone(&last), Arc::clone(&longest));
    let turns = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(2)).await;
            let now = micros();
            went.fetch_max(now - had.swap(now, SeqCst), SeqCst);
        }
    });
    let said = world.post("/v1/prepare", &asked).await;
    turns.abort();
    // The turn it still waits for at the end counts too.
    let took = micros();
    let longest = longest.load(SeqCst).max(took - last.load(SeqCst));
    // It lists no file.
    assert_eq!(said.reason(), (422, "no_video".to_owned(), true));
    assert!(
        longest < took / 4,
        "of the {took} microseconds it took, a turn was waited {longest} for"
    );
}

/// Its key takes far longer than the test: only a derivation that is given up ends.
#[tokio::test(flavor = "multi_thread")]
async fn a_key_under_way_is_given_up_with_its_job() {
    let p = Program::start().await;
    let costly = [
        (
            "RAR5",
            named(rar5(50_000, Lock::Headers, 24), |_| "x.rar".into()),
        ),
        ("7z", vec![("x.7z".to_owned(), seven(Lock::Headers, 24))]),
    ];
    for (what, files) in costly {
        for by_id in [true, false] {
            let asked = p.request(&files, &word());
            let before = p.worked();
            let job = p.open("POST", "/v1/prepare", "", &asked).await;
            let limit = Instant::now() + Duration::from_secs(10);
            while p.worked() < before + 30 {
                assert!(Instant::now() < limit, "{what}: no key is made");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if by_id {
                let path = format!("/v1/jobs/{}", asked["jobId"].as_str().expect("an id"));
                assert_eq!(
                    p.ask("DELETE", &path, "", &Value::Null).await.status,
                    204,
                    "{what}"
                );
                assert_eq!(
                    read(job).await.reason(),
                    (409, "cancelled".into(), false),
                    "{what}"
                );
            } else {
                drop(job); // the caller is gone
            }
            // It has stopped once a while passes with hardly any work.
            loop {
                let at = p.worked();
                tokio::time::sleep(Duration::from_millis(300)).await;
                if p.worked() < at + 10 {
                    break;
                }
                assert!(Instant::now() < limit, "{what}, by id {by_id}: it works on");
            }
        }
    }
}
