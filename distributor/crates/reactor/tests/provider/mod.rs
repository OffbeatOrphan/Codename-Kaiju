//! A stand-in Usenet provider. It has every article but `gone…`, and is late with one named `slow…`.
#![allow(dead_code, reason = "each test file uses its own part of it")]

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

pub const BYTES: &[u8] = b"kaiju";

#[derive(Clone, Copy)]
pub struct Rules {
    pub password: &'static str,
    /// The connections it allows: one more is answered 502.
    pub plan: usize,
    /// How late a `slow…` article is.
    pub late: Duration,
    /// It has no article at all.
    pub empty: bool,
    /// How much longer it counts a connection that said goodbye.
    pub lingers: Duration,
}

impl Default for Rules {
    fn default() -> Self {
        Self {
            password: "right-word",
            plan: 100,
            late: Duration::from_millis(300),
            empty: false,
            lingers: Duration::ZERO,
        }
    }
}

#[derive(Default)]
pub struct Seen {
    pub open: AtomicUsize,
    /// The most connections it saw at once, refused ones too.
    pub peak: AtomicUsize,
    pub refused: AtomicUsize,
    /// Every BODY and STAT, in order.
    pub asked: Mutex<Vec<String>>,
}

pub struct Provider {
    pub port: u16,
    pub seen: Arc<Seen>,
}

impl Provider {
    /// Another port of the same account: its connections count in the same plan.
    pub fn another_port(&self, rules: Rules) -> u16 {
        listen(rules, &self.seen)
    }
}

pub fn start(rules: Rules) -> Provider {
    let seen = Arc::<Seen>::default();
    let port = listen(rules, &seen);
    Provider { port, seen }
}

fn listen(rules: Rules, seen: &Arc<Seen>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let shared = Arc::clone(seen);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let seen = Arc::clone(&shared);
            let open = seen.open.fetch_add(1, SeqCst) + 1;
            seen.peak.fetch_max(open, SeqCst);
            thread::spawn(move || {
                if open > rules.plan {
                    seen.refused.fetch_add(1, SeqCst);
                    let _ = (&stream).write_all(b"502 too many connections\r\n");
                    seen.open.fetch_sub(1, SeqCst);
                } else if serve(&stream, rules, &seen) != Some("quit") {
                    seen.open.fetch_sub(1, SeqCst);
                }
            });
        }
    });
    port
}

fn serve(stream: &TcpStream, rules: Rules, seen: &Seen) -> Option<&'static str> {
    let mut out = stream;
    let mut user = String::new();
    out.write_all(b"200 hello\r\n").ok()?;
    for line in BufReader::new(stream).lines() {
        let line = line.ok()?;
        let id = line.split_once(' ').map_or("", |(_, id)| id);
        if line.starts_with("STAT") || line.starts_with("BODY") {
            seen.asked.lock().ok()?.push(line.clone());
            if id.starts_with("<slow") {
                thread::sleep(rules.late);
            }
        }
        let answer = if let Some(given) = line.strip_prefix("AUTHINFO USER ") {
            given.clone_into(&mut user);
            "381 go on\r\n".to_owned()
        } else if let Some(given) = line.strip_prefix("AUTHINFO PASS ") {
            // As some providers do, a refusal repeats what it was sent.
            if given == rules.password {
                "281 welcome\r\n".to_owned()
            } else {
                format!("481 no such login {user} {given} at 127.0.0.1\r\n")
            }
        } else if rules.empty || id.starts_with("<gone") {
            "430 no such article\r\n".to_owned()
        } else if line.starts_with("STAT") {
            format!("223 0 {id}\r\n")
        } else if line.starts_with("BODY") {
            let (size, crc) = (BYTES.len(), crc32fast::hash(BYTES));
            out.write_all(
                format!("222 0 {id}\r\n=ybegin line=128 size={size} name=x\r\n").as_bytes(),
            )
            .ok()?;
            // yEnc of these letters is over 127: bytes, not text.
            out.write_all(&BYTES.iter().map(|b| b + 42).collect::<Vec<_>>())
                .ok()?;
            format!("\r\n=yend size={size} crc32={crc:08x}\r\n.\r\n")
        } else if line.starts_with("QUIT") && !rules.lingers.is_zero() {
            out.write_all(b"205 bye\r\n").ok();
            let _ = stream.shutdown(std::net::Shutdown::Both);
            thread::sleep(rules.lingers);
            seen.open.fetch_sub(1, SeqCst);
            return Some("quit");
        } else if line.starts_with("QUIT") {
            // Counted as closed before the client hears it, so its next connection never seems one too many.
            seen.open.fetch_sub(1, SeqCst);
            out.write_all(b"205 bye\r\n").ok();
            return Some("quit");
        } else {
            "500 what\r\n".to_owned()
        };
        out.write_all(answer.as_bytes()).ok()?;
    }
    None
}
