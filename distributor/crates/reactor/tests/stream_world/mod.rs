//! What the streamer's tests share: a stand-in provider whose articles are really posted, prepared films, and the routes
//! over a real socket.
#![allow(dead_code, reason = "each test file uses its own part of it")]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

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
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    None,
    Gone,
    /// Gone too, but that is said only while [`Provider::hold`] is off.
    GoneHeld,
    /// It is there, and that is said only while [`Provider::hold`] is off.
    Held,
    /// Its checksum is wrong.
    Corrupt,
    /// It is answered this late.
    Late(Duration),
    /// Its second half comes this much after the first.
    Halting(Duration),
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
    /// Every connection so far, and the most that were open at once.
    logins: AtomicUsize,
    open: AtomicUsize,
    /// The numbers of the connections that were greeted and are open.
    greeted: Mutex<HashSet<usize>>,
    peak: AtomicUsize,
    /// Connections up to this number died without a sign: they stay open and answer nothing.
    dead: AtomicUsize,
    /// The whole line is broken: no connection is answered, a new one neither.
    broken: AtomicBool,
    /// So many new connections are still one too many.
    full: AtomicUsize,
    /// Connections up to this number answer the time with a goodbye.
    goodbye: AtomicUsize,
    /// How late the time is told, by one connection or each.
    late_date: Mutex<(Option<usize>, Duration)>,
    /// How often each connection told the time.
    told_time: Mutex<HashMap<usize, usize>>,
    /// Connections that died without a sign, by number.
    fallen: Mutex<HashSet<usize>>,
    /// The way there and back.
    away: Mutex<Duration>,
    /// How many requests wait for their answer, by connection and verb, and the most that did at once.
    waiting: Mutex<HashMap<(usize, String), (usize, usize)>>,
    /// Which connection was asked each request last.
    asked_on: Mutex<HashMap<String, usize>>,
    /// Every request so far, with those that waited before it on its connection when it came.
    came: Mutex<Vec<(String, Vec<String>)>>,
    /// The requests each connection has not answered, in order.
    unanswered: Mutex<HashMap<usize, Vec<String>>>,
    /// Whether new connections wait for their greeting.
    doors_shut: AtomicBool,
    /// Off until [`Provider::narrow`]: how long a byte takes on the line, and when the line is free again.
    line: Mutex<Option<(Duration, Instant)>>,
    /// Off until [`Provider::keep_to_plan`].
    door: Mutex<Option<Door>>,
}

/// How a provider keeps an account to its plan.
#[derive(Default)]
struct Door {
    plan: usize,
    /// So long it goes on counting a connection that was closed.
    still_counts: Duration,
    /// The connections the other side has open.
    open: HashSet<usize>,
    /// When it stops counting each closed one.
    closed: Vec<Instant>,
    peak: usize,
    refused: usize,
}

impl Door {
    fn counted(&mut self) -> usize {
        let now = Instant::now();
        self.closed.retain(|&until| until > now);
        self.open.len() + self.closed.len()
    }

    /// Counts a new connection. False: it is one too many.
    fn lets_in(&mut self, number: usize, port: u16) -> bool {
        self.open.insert(number);
        let mut open = self.open.len();
        if open > self.plan {
            // The thread of one closed before this one may not have seen that yet. The system has, but reads its table
            // line by line while others come and go: so it has to say it for a few milliseconds.
            for _ in 0..5 {
                open = established(port).min(open);
                if open <= self.plan {
                    break;
                }
                thread::sleep(Duration::from_millis(1));
            }
        }
        self.peak = self.peak.max(open);
        let counted = if self.still_counts.is_zero() {
            open
        } else {
            self.counted()
        };
        let let_in = counted <= self.plan;
        if !let_in {
            self.open.remove(&number);
            self.refused += 1;
        }
        let_in
    }
}

/// How many connections to `port` the other side has open, as the system knows it.
fn established(port: u16) -> usize {
    let all = std::fs::read_to_string("/proc/net/tcp").expect("the system's connections");
    let local = format!(":{port:04X}");
    all.lines()
        .filter(|line| {
            let mut fields = line.split_whitespace().skip(1);
            // 01: open. It is another as soon as the other side closes.
            fields.next().is_some_and(|at| at.ends_with(&local)) && fields.nth(1) == Some("01")
        })
        .count()
}

impl Provider {
    /// Listens until the test ends, on the port it answers with.
    pub fn start(self: &Arc<Self>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
        let port = listener.local_addr().expect("its address").port();
        let shared = Arc::clone(self);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                // Else an answer waits 40 ms for the word that the one before it came, and the line seems twice as long.
                let _ = stream.set_nodelay(true);
                let provider = Arc::clone(&shared);
                let number = provider.logins.fetch_add(1, SeqCst) + 1;
                let let_in = lock(&provider.door)
                    .as_mut()
                    .is_none_or(|door| door.lets_in(number, port));
                thread::spawn(move || {
                    if provider.dead.load(SeqCst) > 0 {
                        // The thread of a connection closed just before this one sees that first. One left open is
                        // still counted.
                        thread::sleep(Duration::from_millis(50));
                    }
                    let open = provider.open.fetch_add(1, SeqCst) + 1;
                    provider.peak.fetch_max(open, SeqCst);
                    if let_in {
                        provider.serve(&stream, number);
                    } else {
                        thread::sleep(*lock(&provider.away));
                        let _ = (&stream).write_all(b"502 too many connections\r\n");
                    }
                    // Whoever still reads it holds the socket too.
                    let _ = stream.shutdown(Shutdown::Both);
                    provider.hung_up(number);
                    provider.open.fetch_sub(1, SeqCst);
                    lock(&provider.greeted).remove(&number);
                });
            }
        });
        port
    }

    /// From now on one connection more than `plan` is refused, and a closed one is counted for `still_counts` more.
    pub fn keep_to_plan(&self, plan: usize, still_counts: Duration) {
        *lock(&self.door) = Some(Door {
            plan,
            still_counts,
            ..Door::default()
        });
    }

    /// The other side closed a connection, or this one did.
    fn hung_up(&self, number: usize) {
        if let Some(door) = lock(&self.door).as_mut()
            && door.open.remove(&number)
            && !door.still_counts.is_zero()
        {
            door.closed.push(Instant::now() + door.still_counts);
        }
    }

    fn at_door<T>(&self, of: impl FnOnce(&mut Door) -> T) -> T {
        of(lock(&self.door).as_mut().expect("keep_to_plan came first"))
    }

    /// The most connections the other side had open at once. This and the next three need [`Provider::keep_to_plan`].
    pub fn most(&self) -> usize {
        self.at_door(|door| door.peak)
    }

    /// [`Provider::most`] counts anew, from what is open now.
    pub fn most_from_now(&self) {
        self.at_door(|door| door.peak = door.open.len());
    }

    /// How many new connections were one too many.
    pub fn refused(&self) -> usize {
        self.at_door(|door| door.refused)
    }

    /// The numbers of the connections that are open, dead ones too, the oldest first.
    pub fn numbers(&self) -> Vec<usize> {
        let mut all: Vec<_> = self.at_door(|door| door.open.iter().copied().collect());
        all.sort_unstable();
        all
    }

    /// No connection that died is still open, and none that was closed is still counted.
    pub fn forgot_the_dead(&self) -> bool {
        let numbers = self.numbers();
        !numbers.iter().any(|&n| self.is_dead(n))
            && self.at_door(|door| door.counted() == door.open.len())
    }

    fn is_dead(&self, number: usize) -> bool {
        number <= self.dead.load(SeqCst) || lock(&self.fallen).contains(&number)
    }

    /// These connections die without a sign.
    pub fn fell(&self, numbers: &[usize]) {
        lock(&self.fallen).extend(numbers);
    }

    /// Everything takes this long there and as long back: the greeting, each answer. Only the TCP connect does not,
    /// which the system answers by itself. Set it before the first connection.
    pub fn far_away(&self, each_way: Duration) {
        *lock(&self.away) = 2 * each_way;
    }

    /// All connections together get so many bytes a second, each a small piece in turn. No [`Provider::stood_behind`] then.
    pub fn narrow(&self, bytes_a_second: u32) {
        *lock(&self.line) = Some((Duration::from_secs(1) / bytes_a_second, Instant::now()));
    }

    /// Sends an answer, over the narrow line when there is one.
    fn send(&self, mut out: &TcpStream, answer: &[u8]) -> std::io::Result<()> {
        /// So much of one connection is on the line at once.
        const TURN: usize = 2 << 10;
        for bytes in answer.chunks(TURN) {
            let over = lock(&self.line).as_mut().map(|(a_byte, free)| {
                let takes = *a_byte * u32::try_from(bytes.len()).expect("a small piece");
                *free = (*free).max(Instant::now()) + takes;
                *free
            });
            let Some(over) = over else {
                return out.write_all(answer);
            };
            thread::sleep(over.saturating_duration_since(Instant::now()));
            out.write_all(bytes)?;
        }
        Ok(())
    }

    /// New connections are taken but not greeted, until this is off again.
    pub fn shut_doors(&self, on: bool) {
        self.doors_shut.store(on, SeqCst);
    }

    /// How often connection `number` told the time.
    pub fn told_time(&self, number: usize) -> usize {
        lock(&self.told_time).get(&number).copied().unwrap_or(0)
    }

    /// The lines of a connection, each with the time its answer may leave. A far provider reads on while its answers are
    /// on the way, so that those asked together are answered together.
    fn lines(
        self: &Arc<Self>,
        stream: &TcpStream,
        number: usize,
        away: Duration,
    ) -> Option<Box<dyn Iterator<Item = (Option<Instant>, String)>>> {
        let lines = BufReader::new(stream.try_clone().ok()?)
            .lines()
            .map_while(Result::ok);
        if away.is_zero() {
            return Some(Box::new(lines.map(|line| (None, line))));
        }
        let (tell, told) = std::sync::mpsc::channel();
        let provider = Arc::clone(self);
        thread::spawn(move || {
            for line in lines {
                provider.waits(number, &line);
                if tell.send((Some(Instant::now() + away), line)).is_err() {
                    break;
                }
            }
            provider.hung_up(number);
        });
        Some(Box::new(told.into_iter()))
    }

    fn waits(&self, number: usize, line: &str) {
        let verb = line.split(' ').next().unwrap_or_default().to_owned();
        lock(&self.waiting)
            .entry((number, verb))
            .and_modify(|(now, most)| {
                *now += 1;
                *most = (*most).max(*now);
            })
            .or_insert((1, 1));
        let counts = lock(&self.line).is_none();
        if counts && matches!(line.split(' ').next(), Some("BODY" | "STAT")) {
            let mut unanswered = lock(&self.unanswered);
            let before = unanswered.entry(number).or_default();
            lock(&self.came).push((line.to_owned(), before.clone()));
            before.push(line.to_owned());
            drop(unanswered);
        }
    }

    /// Every `BODY` and `STAT` request received so far, in wire arrival order (before the per-connection `far_away`
    /// reply delay). Only a provider that is [`Provider::far_away`] records them.
    pub fn came(&self) -> Vec<String> {
        lock(&self.came)
            .iter()
            .map(|(line, _)| line.clone())
            .collect()
    }

    /// Of each request whose article's name starts with `name`: how many for an article of `other` waited before it on
    /// its connection when it came. Only a provider that is [`Provider::far_away`] counts them.
    pub fn stood_behind(&self, name: &str, other: &str) -> Vec<usize> {
        let of = |line: &String, name: &str| line.contains(&format!(" <{name}"));
        let came = lock(&self.came);
        came.iter()
            .filter(|(line, _)| of(line, name))
            .map(|(_, before)| before.iter().filter(|b| of(b, other)).count())
            .collect()
    }

    /// The most requests of `verb` that waited on one connection at once since this was last asked. Only a provider that
    /// is [`Provider::far_away`] counts them: another reads one after the other.
    pub fn most_waiting(&self, verb: &str) -> usize {
        lock(&self.waiting)
            .iter_mut()
            .filter(|((_, of), _)| of == verb)
            .map(|(_, (now, most))| std::mem::replace(most, *now))
            .max()
            .unwrap_or(0)
    }

    /// Every connection open now dies without a sign.
    pub fn die(&self) {
        self.dead.store(self.logins.load(SeqCst), SeqCst);
    }

    /// The first `count` connections die without a sign.
    pub fn die_up_to(&self, count: usize) {
        self.dead.store(count, SeqCst);
    }

    /// The next `count` new connections are refused.
    pub fn refuse(&self, count: usize) {
        self.full.store(count, SeqCst);
    }

    /// Every connection open now says goodbye when it is asked the time.
    pub fn say_goodbye(&self) {
        self.goodbye.store(self.logins(), SeqCst);
    }

    pub fn tell_time_late(&self, late: Duration) {
        *lock(&self.late_date) = (None, late);
    }

    /// Only connection `number` tells it late.
    pub fn tell_time_late_on(&self, number: usize, late: Duration) {
        *lock(&self.late_date) = (Some(number), late);
    }

    /// The whole line breaks, or is whole again. What was sent meanwhile is lost.
    pub fn break_line(&self, on: bool) {
        self.broken.store(on, SeqCst);
    }

    pub fn logins(&self) -> usize {
        self.logins.load(SeqCst)
    }

    pub fn open(&self) -> usize {
        self.open.load(SeqCst)
    }

    /// How many connections that work are open.
    pub fn alive(&self) -> usize {
        let dead = self.dead.load(SeqCst);
        lock(&self.greeted).iter().filter(|&&n| n > dead).count()
    }

    pub fn peak(&self) -> usize {
        self.peak.load(SeqCst)
    }

    fn serve(self: &Arc<Self>, stream: &TcpStream, number: usize) -> Option<()> {
        let mut out = stream;
        let away = *lock(&self.away);
        thread::sleep(away);
        while self.broken.load(SeqCst) || self.doors_shut.load(SeqCst) {
            thread::sleep(Duration::from_millis(20));
        }
        let one_less = |n: usize| n.checked_sub(1);
        if self.full.try_update(SeqCst, SeqCst, one_less).is_ok() {
            out.write_all(b"502 too many connections\r\n").ok()?;
            return None;
        }
        out.write_all(b"200 hello\r\n").ok()?;
        lock(&self.greeted).insert(number);
        for (due, line) in self.lines(stream, number, away)? {
            if let Some(due) = due {
                thread::sleep(due.saturating_duration_since(Instant::now()));
            }
            if self.is_dead(number) || self.broken.load(SeqCst) {
                continue;
            }
            let (verb, id) = line.split_once(' ').unwrap_or((&line, ""));
            let id = id.trim_matches(['<', '>']);
            if verb == "DATE" {
                let (only, late) = *lock(&self.late_date);
                if only.is_none_or(|only| only == number) {
                    thread::sleep(late);
                }
                *lock(&self.told_time).entry(number).or_default() += 1;
                if number <= self.goodbye.load(SeqCst) {
                    out.write_all(b"400 idle for too long\r\n").ok()?;
                    return None;
                }
            }
            if verb == "QUIT" && lock(&self.door).is_some() {
                out.write_all(b"205 bye\r\n").ok()?;
                return None;
            }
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
            lock(&self.asked_on).insert(format!("{verb} {id}"), number);
            let fault = lock(&self.articles)
                .get(id)
                .map_or(Fault::Gone, |a| a.fault);
            if let Fault::Late(late) = fault {
                thread::sleep(late);
            }
            if matches!(fault, Fault::GoneHeld | Fault::Held) {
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
            // Before the answer, for the next request comes right after it.
            if let Some((waits, _)) = lock(&self.waiting).get_mut(&(number, verb.to_owned())) {
                *waits -= 1;
            }
            if let Some(before) = lock(&self.unanswered).get_mut(&number)
                && !before.is_empty()
            {
                before.remove(0);
            }
            let (now, later) = match fault {
                Fault::Halting(_) => answer.split_at(answer.len() / 2),
                _ => (&answer[..], &[][..]),
            };
            self.send(out, now).ok()?;
            if let Fault::Halting(halt) = fault {
                // Something comes all the time.
                for bytes in later.chunks(later.len() / 20 + 1) {
                    thread::sleep(halt / 20);
                    out.write_all(bytes).ok()?;
                }
            }
        }
        None
    }

    /// Whether the answers for [`Fault::GoneHeld`] and [`Fault::Held`] wait.
    pub fn hold(&self, on: bool) {
        *lock(&self.held) = on;
        self.let_go.notify_all();
    }

    pub fn holds(&self) -> bool {
        *lock(&self.held)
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

    /// The number of the connection that was asked this last, as `STAT a@x`.
    pub fn asked_on(&self, request: &str) -> Option<usize> {
        lock(&self.asked_on).get(request).copied()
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
    server: tokio::task::AbortHandle,
}

impl Drop for World {
    fn drop(&mut self) {
        self.app.stop.cancel();
        self.app.usenet.client().retire([]);
        self.server.abort();
    }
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
        Self::start(
            folder, provider, port, films, cache_dir, repairs, "a.sock", false,
        )
    }

    /// Without a config, and its films are those that were prepared: the program's own catalog, not [`World::films`].
    pub fn that_prepares() -> Self {
        let folder = Arc::new(tempfile::tempdir().expect("a folder"));
        let provider = Arc::<Provider>::default();
        let port = provider.start();
        let cache_dir = folder.path().join("cache");
        let (films, repairs) = (Arc::default(), Arc::new(NoopRepair));
        Self::start(
            folder, provider, port, films, cache_dir, repairs, "a.sock", true,
        )
    }

    #[expect(clippy::too_many_arguments, reason = "all a world is made of")]
    fn start(
        folder: Arc<tempfile::TempDir>,
        provider: Arc<Provider>,
        port: u16,
        films: Arc<Films>,
        cache_dir: PathBuf,
        repairs: Arc<dyn RepairLookup>,
        socket: &str,
        own_catalog: bool,
    ) -> Self {
        let dirs = Dirs {
            data: folder.path().join("data"),
            cache: cache_dir.clone(),
        };
        let stand_in = (!own_catalog).then(|| Arc::<Films>::clone(&films) as Arc<dyn FileLookup>);
        let app = AppState::with(dirs, stand_in, repairs);
        let socket = folder.path().join(socket);
        let listener = UnixListener::bind(&socket).expect("a socket");
        let routes = server::router(app.clone());
        let server =
            tokio::spawn(async move { axum::serve(listener, routes).await }).abort_handle();
        Self {
            app,
            provider,
            films,
            port,
            cache_dir,
            folder,
            socket,
            server,
        }
    }

    pub const fn port(&self) -> u16 {
        self.port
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
            false,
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
