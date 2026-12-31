//! Codename: Kaiju's own test (VENDORED.md): newly arrived requests flush while a connection waits for a reply, across
//! idle-proof waits, multi-chunk bandwidth-paced bodies, unbuffered TLS with partial records, `Room` overflow/cancelled
//! requests, cross-owner diagnostic boundaries, and abandoned `DRAIN_STALL` drains.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use infinidysk_nntp::{
    Bandwidth, Client, DiagnosticRequest, DiagnosticTarget, Endpoint, OpenPlan, Pool, PoolConfig,
    Provider, Reserve, TlsMode, Usage, Workload,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::{ServerConfig, ServerConnection};
use simd_yenc::crc32;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Builds a valid yEnc BODY response for `size` zero bytes (encodes as `*`, never needing escape).
fn yenc_body(id: &str, size: usize) -> Vec<u8> {
    let raw = vec![0_u8; size];
    let crc = crc32(0, &raw);
    let mut out = Vec::with_capacity(size + size / 64 + 128);
    write!(
        out,
        "222 0 <{id}> body\r\n=ybegin line=128 size={size} name=big.bin\r\n"
    )
    .expect("write header");
    let line = [b'*'; 128];
    let mut left = size;
    while left > 0 {
        let take = left.min(line.len());
        out.extend_from_slice(&line[..take]);
        out.extend_from_slice(b"\r\n");
        left -= take;
    }
    write!(out, "=yend size={size} pcrc32={crc:08x}\r\n.\r\n").expect("write trailer");
    out
}

/// Minimal pipelining plain-TCP NNTP server with configurable per-request RTT, optional large body,
/// and optional silent-hang article id.
struct PlainServer {
    rtt: Duration,
    body_bytes: Vec<u8>,
    hang_id: Option<String>,
    /// `(connection_num, arrived_at, command_line)` recorded as soon as the server reads each command.
    arrived: Mutex<Vec<(usize, Instant, String)>>,
    /// Currently unanswered `STAT` commands per connection and peak seen.
    waiting_stat: Mutex<(usize, usize)>,
    /// Currently unanswered `Room` places (`BODY`=5, `STAT`=2) and peak seen.
    waiting_places: Mutex<(usize, usize)>,
    logins: AtomicUsize,
    stop: AtomicBool,
}

impl PlainServer {
    fn new(rtt: Duration) -> Arc<Self> {
        Arc::new(Self {
            rtt,
            body_bytes: yenc_body("big0@x", 320 * 1024),
            hang_id: None,
            arrived: Mutex::default(),
            waiting_stat: Mutex::default(),
            waiting_places: Mutex::default(),
            logins: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
        })
    }

    fn with_hang(rtt: Duration, hang_id: &str) -> Arc<Self> {
        Arc::new(Self {
            rtt,
            body_bytes: Vec::new(),
            hang_id: Some(hang_id.to_owned()),
            arrived: Mutex::default(),
            waiting_stat: Mutex::default(),
            waiting_places: Mutex::default(),
            logins: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
        })
    }

    fn start(self: &Arc<Self>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind tcp");
        let port = listener.local_addr().expect("local addr").port();
        let shared = Arc::clone(self);
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                if shared.stop.load(SeqCst) {
                    break;
                }
                let server = Arc::clone(&shared);
                let conn_id = server.logins.fetch_add(1, SeqCst) + 1;
                thread::spawn(move || server.serve(stream, conn_id));
            }
        });
        port
    }

    fn serve(&self, mut stream: TcpStream, conn_id: usize) {
        let _ = stream.set_nodelay(true);
        if stream.write_all(b"200 hello\r\n").is_err() {
            return;
        }
        let Ok(reader_stream) = stream.try_clone() else {
            return;
        };
        let (tx, rx) = std::sync::mpsc::channel::<(Instant, String)>();
        let rtt = self.rtt;
        let arrived_tx = tx;
        // Reader thread records arrival times immediately even while the writer waits out RTT.
        thread::scope(|scope| {
            scope.spawn(|| {
                for line in BufReader::new(reader_stream).lines().map_while(Result::ok) {
                    let now = Instant::now();
                    lock(&self.arrived).push((conn_id, now, line.clone()));
                    if line.starts_with("STAT ") {
                        {
                            let mut w = lock(&self.waiting_stat);
                            w.0 += 1;
                            w.1 = w.1.max(w.0);
                        }
                        let mut p = lock(&self.waiting_places);
                        p.0 += 2;
                        p.1 = p.1.max(p.0);
                    } else if line.starts_with("BODY ") {
                        let mut p = lock(&self.waiting_places);
                        p.0 += 5;
                        p.1 = p.1.max(p.0);
                    }
                    if arrived_tx.send((now + rtt, line)).is_err() {
                        break;
                    }
                }
            });
            for (ready_at, line) in rx {
                if line == "QUIT" {
                    let _ = stream.write_all(b"205 bye\r\n");
                    break;
                }
                let wait = ready_at.saturating_duration_since(Instant::now());
                if !wait.is_zero() {
                    thread::sleep(wait);
                }
                if self
                    .hang_id
                    .as_deref()
                    .is_some_and(|hang| line.contains(hang))
                {
                    // Stay silent until the client closes this socket.
                    let mut sink = [0_u8; 64];
                    while stream.read(&mut sink).is_ok_and(|n| n > 0) {}
                    break;
                }
                let res = if line == "DATE" {
                    stream.write_all(b"111 20261231120000\r\n")
                } else if let Some(id) = line.strip_prefix("STAT ") {
                    let out = format!("223 0 {id}\r\n");
                    let written = stream.write_all(out.as_bytes());
                    lock(&self.waiting_stat).0 -= 1;
                    lock(&self.waiting_places).0 -= 2;
                    written
                } else if let Some(id) = line.strip_prefix("BODY ") {
                    let clean = id.trim_matches(['<', '>']);
                    let reply = if clean == "big0@x" {
                        self.body_bytes.clone()
                    } else {
                        yenc_body(clean, 1024)
                    };
                    let written = stream.write_all(&reply);
                    lock(&self.waiting_places).0 -= 5;
                    written
                } else {
                    stream.write_all(b"500 unknown\r\n")
                };
                if res.is_err() {
                    break;
                }
            }
        });
    }

    fn peak_stat(&self) -> usize {
        lock(&self.waiting_stat).1
    }

    fn peak_places(&self) -> usize {
        lock(&self.waiting_places).1
    }

    fn arrived(&self) -> Vec<(usize, Instant, String)> {
        lock(&self.arrived).clone()
    }
}

async fn make_pool(port: u16, timeout: Duration, bandwidth: Option<Arc<Bandwidth>>) -> Pool {
    let mut endpoint =
        Endpoint::new("127.0.0.1", port, TlsMode::Plain, None, timeout).expect("endpoint");
    if let Some(bw) = bandwidth {
        endpoint = endpoint.with_bandwidth(bw);
    }
    let config = PoolConfig {
        max_connections: 1,
        pipeline_depth: 4,
        idle_timeout: Duration::from_secs(60),
        min_connections: 1,
    };
    let pool = Pool::with_own_downloads(endpoint, config)
        .and_then(|pool| pool.with_questions(10))
        .expect("pool");
    pool.prewarm(1).await;
    pool
}

fn ephemeral_tls_config() -> Arc<ServerConfig> {
    let key_out = Command::new("openssl")
        .args(["genpkey", "-algorithm", "ED25519", "-outform", "DER"])
        .stderr(Stdio::null())
        .output()
        .expect("openssl genpkey");
    assert!(key_out.status.success(), "openssl genpkey failed");

    let mut cert_cmd = Command::new("openssl")
        .args([
            "req",
            "-new",
            "-x509",
            "-key",
            "/dev/stdin",
            "-keyform",
            "DER",
            "-subj",
            "/CN=127.0.0.1",
            "-days",
            "1",
            "-outform",
            "DER",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("openssl req");
    cert_cmd
        .stdin
        .take()
        .expect("stdin")
        .write_all(&key_out.stdout)
        .expect("write key");
    let cert_out = cert_cmd.wait_with_output().expect("openssl req wait");
    assert!(cert_out.status.success(), "openssl req failed");

    let cert = CertificateDer::from(cert_out.stdout);
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_out.stdout));
    let config = ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .expect("tls versions")
    .with_no_client_auth()
    .with_single_cert(vec![cert], key)
    .expect("server tls config");
    Arc::new(config)
}

#[tokio::test]
async fn requests_arriving_during_idle_proof_are_sent_at_once() {
    const TRIP: Duration = Duration::from_millis(120);
    let server = PlainServer::new(TRIP);
    let port = server.start();
    let pool = make_pool(port, Duration::from_secs(10), None).await;

    // Wait past UNPROVEN (100 ms) so the next request triggers DATE + prove().
    tokio::time::sleep(Duration::from_millis(150)).await;

    let since = Instant::now();
    let rest = async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let mut set = JoinSet::new();
        for i in 2..10 {
            let id = format!("s{i}@x");
            // Use tokio::join via a slice of futures borrowing `pool`.
            set.spawn(async move { id });
        }
        let mut ids = Vec::new();
        while let Some(Ok(id)) = set.join_next().await {
            ids.push(id);
        }
        let [i2, i3, i4, i5, i6, i7, i8, i9]: [String; 8] = ids.try_into().expect("8 ids");
        let (r2, r3, r4, r5, r6, r7, r8, r9) = tokio::join!(
            pool.stat(&i2),
            pool.stat(&i3),
            pool.stat(&i4),
            pool.stat(&i5),
            pool.stat(&i6),
            pool.stat(&i7),
            pool.stat(&i8),
            pool.stat(&i9),
        );
        for res in [r2, r3, r4, r5, r6, r7, r8, r9] {
            res.expect("stat ok");
        }
    };
    let (r0, r1, ()) = tokio::join!(pool.stat("s0@x"), pool.stat("s1@x"), rest);
    r0.expect("stat 0");
    r1.expect("stat 1");
    let took = since.elapsed();

    let saw_date = server.arrived().iter().any(|(_, _, line)| line == "DATE");
    assert!(saw_date, "expected DATE proof after >100 ms idle");
    assert_eq!(
        server.peak_stat(),
        10,
        "only {} of 10 waited together during idle proof ({took:?})",
        server.peak_stat()
    );
    assert!(took < TRIP * 7 / 4, "took two trips during proof: {took:?}");
}

#[tokio::test]
async fn requests_arriving_during_paced_multi_chunk_body_are_not_starved() {
    const TRIP: Duration = Duration::from_millis(60);
    let server = PlainServer::new(TRIP);
    let port = server.start();
    // 256 KiB/s on a 320 KiB body takes ~1.25 s across three 128 KiB chunks while the server
    // writes all 320 KiB into the loopback TCP receive buffer at t = 60 ms.
    let bandwidth = Arc::new(Bandwidth::new(Some(256 * 1024)));
    let pool = make_pool(port, Duration::from_secs(10), Some(bandwidth)).await;

    let body_done = Arc::new(Mutex::new(None::<Instant>));
    let body_done_w = Arc::clone(&body_done);
    let body_fut = async {
        let body = pool.body("big0@x").await.expect("body ok");
        assert_eq!(body.data.len(), 320 * 1024);
        *lock(&body_done_w) = Some(Instant::now());
    };
    let stats_sent = Arc::new(Mutex::new(None::<Instant>));
    let stats_sent_w = Arc::clone(&stats_sent);
    let stats_fut = async {
        // Wait until chunk 1 has arrived and chunks 2..3 are sitting in the kernel receive buffer.
        tokio::time::sleep(Duration::from_millis(200)).await;
        *lock(&stats_sent_w) = Some(Instant::now());
        let (r1, r2, r3, r4, r5, r6, r7) = tokio::join!(
            pool.stat("p1@x"),
            pool.stat("p2@x"),
            pool.stat("p3@x"),
            pool.stat("p4@x"),
            pool.stat("p5@x"),
            pool.stat("p6@x"),
            pool.stat("p7@x"),
        );
        for res in [r1, r2, r3, r4, r5, r6, r7] {
            res.expect("stat ok");
        }
    };
    tokio::join!(body_fut, stats_fut);

    let finished_at = lock(&body_done).expect("body finished");
    let sent_at = lock(&stats_sent).expect("stats sent");
    let arrived = server.arrived();
    let stat_times: Vec<Instant> = arrived
        .iter()
        .filter(|(_, _, line)| line.starts_with("STAT <p"))
        .map(|(_, t, _)| *t)
        .collect();
    assert_eq!(stat_times.len(), 7, "all 7 STATs arrived");
    let last_stat = *stat_times.iter().max().expect("last stat");
    assert!(
        last_stat + Duration::from_millis(200) < finished_at,
        "STATs starved behind buffered BODY chunks: sent+{:?}, body_done+{:?}",
        last_stat.saturating_duration_since(sent_at),
        finished_at.saturating_duration_since(sent_at),
    );
}

#[tokio::test]
async fn requests_arriving_while_a_tls_reply_is_waited_for_are_sent_at_once() {
    const TRIP: Duration = Duration::from_millis(120);
    let tls_config = ephemeral_tls_config();
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind tls");
    let port = listener.local_addr().expect("tls addr").port();
    let saw_count = Arc::new(AtomicUsize::new(0));
    let saw_count_s = Arc::clone(&saw_count);

    thread::spawn(move || {
        let Ok((mut tcp, _)) = listener.accept() else {
            return;
        };
        let _ = tcp.set_nodelay(true);
        let mut conn = ServerConnection::new(tls_config).expect("server conn");
        // Complete TLS handshake.
        while conn.is_handshaking() {
            if conn.wants_read() {
                let mut raw = [0_u8; 4096];
                let Ok(n) = tcp.read(&mut raw) else { return };
                if n == 0 {
                    return;
                }
                let mut slice = &raw[..n];
                while !slice.is_empty() {
                    let taken = conn.read_tls(&mut slice).expect("read_tls");
                    if taken == 0 {
                        break;
                    }
                    conn.process_new_packets().expect("process");
                }
            }
            while conn.wants_write() {
                let mut out = Vec::new();
                conn.write_tls(&mut out).expect("write_tls");
                if tcp.write_all(&out).is_err() {
                    return;
                }
            }
        }
        // Send greeting.
        conn.writer()
            .write_all(b"200 tls hello\r\n")
            .expect("greet");
        while conn.wants_write() {
            let mut out = Vec::new();
            conn.write_tls(&mut out).expect("write_tls");
            let _ = tcp.write_all(&out);
        }

        // Read commands non-blockingly so we can send a partial TLS ciphertext record after the
        // first 2 STATs, wait for the remaining 8 STATs to arrive during the partial record,
        // and then deliver the remainder + all replies.
        tcp.set_nonblocking(true).expect("nonblocking");
        let mut plain = Vec::new();
        let mut cmds: Vec<String> = Vec::new();
        let mut partial_tail: Vec<u8> = Vec::new();
        let mut sent_partial = false;
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut release_at: Option<Instant> = None;

        while Instant::now() < deadline {
            let mut raw = [0_u8; 4096];
            match tcp.read(&mut raw) {
                Ok(0) => break,
                Ok(n) => {
                    let mut slice = &raw[..n];
                    while !slice.is_empty() {
                        let taken = conn.read_tls(&mut slice).expect("read_tls");
                        if taken == 0 {
                            break;
                        }
                        conn.process_new_packets().expect("process");
                    }
                    let mut dec = [0_u8; 4096];
                    loop {
                        match conn.reader().read(&mut dec) {
                            Ok(0) => break,
                            Ok(m) => plain.extend_from_slice(&dec[..m]),
                            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                            Err(_) => return,
                        }
                    }
                    while let Some(nl) = plain.iter().position(|&b| b == b'\n') {
                        let line_bytes: Vec<u8> = plain.drain(..=nl).collect();
                        let line = String::from_utf8_lossy(&line_bytes)
                            .trim_end_matches(['\r', '\n'])
                            .to_owned();
                        if line == "QUIT" {
                            conn.writer().write_all(b"205 bye\r\n").expect("bye");
                            let mut out = Vec::new();
                            while conn.wants_write() {
                                conn.write_tls(&mut out).expect("write_tls");
                            }
                            let _ = tcp.set_nonblocking(false);
                            let _ = tcp.write_all(&out);
                            return;
                        }
                        if line.starts_with("STAT ") {
                            if release_at.is_none() {
                                release_at = Some(Instant::now() + TRIP);
                            }
                            cmds.push(line);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(_) => break,
            }

            // Once the first 2 STATs arrive, encrypt reply 0 and transmit ONLY the first 10 bytes
            // of its TLS record so the client's `rx_buf` holds an incomplete TLS ciphertext record
            // while `wait_for_read` flushes the next 8 STATs via `write_all_flushed`.
            if !sent_partial && cmds.len() >= 2 {
                sent_partial = true;
                let id0 = cmds[0].strip_prefix("STAT ").expect("stat 0");
                conn.writer()
                    .write_all(format!("223 0 {id0}\r\n").as_bytes())
                    .expect("reply 0");
                let mut record = Vec::new();
                while conn.wants_write() {
                    conn.write_tls(&mut record).expect("tls rec");
                }
                assert!(record.len() > 10, "tls record too short");
                let _ = tcp.write_all(&record[..10]);
                partial_tail.extend_from_slice(&record[10..]);
            }

            if let Some(at) = release_at
                && Instant::now() >= at
            {
                saw_count_s.store(cmds.len(), SeqCst);
                let _ = tcp.set_nonblocking(false);
                if !partial_tail.is_empty() {
                    let _ = tcp.write_all(&partial_tail);
                    partial_tail.clear();
                }
                for cmd in cmds.iter().skip(1) {
                    let id = cmd.strip_prefix("STAT ").expect("stat");
                    conn.writer()
                        .write_all(format!("223 0 {id}\r\n").as_bytes())
                        .expect("reply");
                }
                let mut out = Vec::new();
                while conn.wants_write() {
                    conn.write_tls(&mut out).expect("write_tls");
                }
                let _ = tcp.write_all(&out);
                cmds.clear();
                release_at = None;
                let _ = tcp.set_nonblocking(true);
            }
            thread::sleep(Duration::from_millis(2));
        }
    });

    let endpoint = Endpoint::new(
        "127.0.0.1",
        port,
        TlsMode::Unverified,
        None,
        Duration::from_secs(10),
    )
    .expect("tls endpoint");
    let config = PoolConfig {
        max_connections: 1,
        pipeline_depth: 4,
        idle_timeout: Duration::from_secs(60),
        min_connections: 1,
    };
    let pool = Pool::with_own_downloads(endpoint, config)
        .and_then(|pool| pool.with_questions(10))
        .expect("tls pool");
    pool.prewarm(1).await;

    let since = Instant::now();
    let rest = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        let (r2, r3, r4, r5, r6, r7, r8, r9) = tokio::join!(
            pool.stat("t2@x"),
            pool.stat("t3@x"),
            pool.stat("t4@x"),
            pool.stat("t5@x"),
            pool.stat("t6@x"),
            pool.stat("t7@x"),
            pool.stat("t8@x"),
            pool.stat("t9@x"),
        );
        for res in [r2, r3, r4, r5, r6, r7, r8, r9] {
            res.expect("tls stat ok");
        }
    };
    let (r0, r1, ()) = tokio::join!(pool.stat("t0@x"), pool.stat("t1@x"), rest);
    r0.expect("tls stat 0");
    r1.expect("tls stat 1");
    let took = since.elapsed();

    assert_eq!(
        saw_count.load(SeqCst),
        10,
        "only {} of 10 TLS STATs arrived before the partial record finished ({took:?})",
        saw_count.load(SeqCst)
    );
    assert!(took < TRIP * 7 / 4, "TLS took two trips: {took:?}");
}

#[tokio::test]
async fn overflow_and_cancelled_requests_preserve_room_and_order() {
    const TRIP: Duration = Duration::from_millis(120);
    let server = PlainServer::new(TRIP);
    let port = server.start();
    let pool = Arc::new(make_pool(port, Duration::from_secs(10), None).await);

    // 1 BODY (5 places) + 7 STATs (14 places) = 19/20 places.
    // A second BODY (5 places) overflows 20 -> must park until BODY 0 returns.
    // An 8th STAT sent after BODY 1 must stay parked behind BODY 1 (FIFO order).
    let p_body0 = Arc::clone(&pool);
    let body0 = tokio::spawn(async move { p_body0.body("b0@x").await });

    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut stats = Vec::new();
    for i in 1..=7 {
        let p = Arc::clone(&pool);
        stats.push(tokio::spawn(
            async move { p.stat(&format!("q{i}@x")).await },
        ));
    }
    tokio::time::sleep(Duration::from_millis(15)).await;

    // Queue BODY 1 (overflows 19+5=24 > 20 -> parked) and then a cancelled STAT and STAT 8 behind it.
    let p_body1 = Arc::clone(&pool);
    let body1 = tokio::spawn(async move { p_body1.body("b1@x").await });
    tokio::time::sleep(Duration::from_millis(10)).await;

    // A request whose caller leaves while queued in `rx` must be dropped without sending.
    let p_drop = Arc::clone(&pool);
    let dropped = tokio::spawn(async move { p_drop.stat("cancelled@x").await });
    tokio::time::sleep(Duration::from_millis(5)).await;
    dropped.abort();
    let _ = dropped.await;

    let p_q8 = Arc::clone(&pool);
    let q8 = tokio::spawn(async move { p_q8.stat("q8@x").await });

    body0.await.expect("join b0").expect("b0 ok");
    for s in stats {
        s.await.expect("join q").expect("q ok");
    }
    body1.await.expect("join b1").expect("b1 ok");
    q8.await.expect("join q8").expect("q8 ok");

    assert!(
        server.peak_places() <= 20,
        "exceeded Room capacity: {} > 20",
        server.peak_places()
    );
    let cmds: Vec<String> = server.arrived().into_iter().map(|(_, _, l)| l).collect();
    let pos_b1 = cmds
        .iter()
        .position(|c| c == "BODY <b1@x>")
        .expect("BODY b1");
    let pos_q8 = cmds
        .iter()
        .position(|c| c == "STAT <q8@x>")
        .expect("STAT q8");
    assert!(
        pos_b1 < pos_q8,
        "FIFO broken: BODY b1 at {pos_b1}, STAT q8 at {pos_q8}: {cmds:?}"
    );
    assert!(
        !cmds.iter().any(|c| c == "STAT <cancelled@x>"),
        "cancelled queued request should not be sent: {cmds:?}"
    );
}

#[tokio::test]
#[allow(clippy::significant_drop_tightening)]
async fn cross_owner_production_request_parks_behind_diagnostic_reply() {
    const TRIP: Duration = Duration::from_millis(180);
    let server = PlainServer::new(TRIP);
    let port = server.start();

    let prod_usage = Arc::new(Usage::default());
    let endpoint = Endpoint::new(
        "127.0.0.1",
        port,
        TlsMode::Plain,
        None,
        Duration::from_secs(10),
    )
    .expect("endpoint")
    .with_usage(Arc::clone(&prod_usage));
    let config = PoolConfig {
        max_connections: 1,
        pipeline_depth: 4,
        idle_timeout: Duration::from_secs(60),
        min_connections: 1,
    };
    let pool = Pool::with_own_downloads(endpoint, config)
        .and_then(|pool| pool.with_questions(10))
        .expect("pool");
    pool.prewarm(1).await;

    let client = Arc::new(Client::new([Provider {
        pool,
        key: "p1".to_owned(),
        name: "p1".to_owned(),
        priority: 0,
        backbone: None,
    }]));

    let diag_meter = Arc::new(Usage::within(Arc::clone(&prod_usage)));
    {
        let mut diag = client
            .diagnose(DiagnosticRequest {
                target: DiagnosticTarget::Enabled {
                    key: "p1".to_owned(),
                    reserve: Reserve::None,
                },
                siblings: Vec::new(),
                depth: 4,
                meter: Arc::clone(&diag_meter),
                uncapped: false,
                wait: Duration::from_secs(2),
                cancel: CancellationToken::new(),
            })
            .await
            .expect("diagnose");
        let opened = diag
            .open(OpenPlan {
                connections: 1,
                parallel: 1,
                starts_per_second: 10,
            })
            .await;
        assert_eq!(opened.reused + opened.dialed, 1);

        // Send a diagnostic STAT (takes 180 ms).
        diag.stat(0, "diag0@x").expect("diag stat");
        tokio::time::sleep(Duration::from_millis(25)).await;

        // Playback preempts the diagnostic and sends a production STAT while diag0@x is still in flight.
        // Because owner differs, WorkerPipeline MUST park prod0@x rather than flushing it behind diag0@x.
        let prod_client = Arc::clone(&client);
        let prod_task = tokio::spawn(async move {
            prod_client
                .stat("prod0@x", Workload::Stream, None)
                .await
                .expect("prod stat ok");
        });

        prod_task.await.expect("prod task join");
        let _ = diag.finish().await;
    }

    let arrived = server.arrived();
    let diag_at = arrived
        .iter()
        .find(|(_, _, l)| l == "STAT <diag0@x>")
        .expect("diag0 arrived")
        .1;
    let prod_at = arrived
        .iter()
        .find(|(_, _, l)| l == "STAT <prod0@x>")
        .expect("prod0 arrived")
        .1;
    let gap = prod_at.saturating_duration_since(diag_at);
    assert!(
        gap >= Duration::from_millis(140),
        "production STAT flushed before diagnostic reply finished (gap {gap:?} < 140 ms)"
    );
    // Diagnostic meter counted only diag0@x's reply ("223 0 <diag0@x>\r\n" = 17 bytes), never prod0@x.
    assert_eq!(
        diag_meter.used(),
        "223 0 <diag0@x>\r\n".len() as u64,
        "diagnostic meter billed production bytes"
    );
}

#[tokio::test]
async fn abandoned_drain_stall_deadline_is_not_extended_by_pipelined_flushes() {
    let server = PlainServer::with_hang(Duration::from_millis(10), "hang0@x");
    let port = server.start();
    // Long read timeout (10 s) so only DRAIN_STALL (2 s) can terminate the silent abandoned reply.
    let pool = Arc::new(make_pool(port, Duration::from_secs(10), None).await);

    let p0 = Arc::clone(&pool);
    let hung = tokio::spawn(async move { p0.stat("hang0@x").await });
    // Let hang0@x flush onto connection 1, then abandon it so DRAIN_STALL (2 s) starts.
    tokio::time::sleep(Duration::from_millis(100)).await;
    hung.abort();
    let _ = hung.await;
    let abandoned_at = Instant::now();

    // Feed new requests every 500 ms during the silent drain; none may reset DRAIN_STALL.
    let mut tasks = Vec::new();
    for i in 1..=3 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let p = Arc::clone(&pool);
        tasks.push(tokio::spawn(
            async move { p.stat(&format!("after{i}@x")).await },
        ));
    }
    for task in tasks {
        task.await.expect("join").expect("requeued stat ok");
    }
    let elapsed = abandoned_at.elapsed();
    assert!(
        elapsed < Duration::from_millis(3200),
        "DRAIN_STALL was extended by pipelined flushes: {elapsed:?}"
    );
    assert!(
        server.logins.load(SeqCst) >= 2,
        "expected a fresh connection after DRAIN_STALL"
    );
}
