//! The routes over a real socket, in the test's own process: what only the modules behind them can bring about.
#![allow(clippy::unwrap_used, reason = "a test's helpers may")]

mod provider;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::time::{Duration, Instant};

use base64::Engine as _;
use infinidysk_nntp::{ArticleFuture, Body, RepairKey};
use provider::{BYTES, Rules};
use reactor::repair_hook::{NoopRepair, RepairLookup};
use reactor::server;
use reactor::state::{AppState, Dirs};
use reactor::types::{ApiError, Lane, MAX_BODY_BYTES, Notice, NoticeKind, NzbHole, PrepareRequest};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, UnixListener, UnixStream};
use tokio::sync::Notify;

struct Inside {
    app: AppState,
    folder: tempfile::TempDir,
}

impl Inside {
    fn start(repairs: Arc<dyn RepairLookup>) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let dirs = Dirs {
            data: folder.path().join("data"),
            cache: folder.path().join("cache"),
        };
        let app = AppState::with(dirs, None, repairs);
        let listener = UnixListener::bind(folder.path().join("control.sock")).unwrap();
        let routes = server::router(app.clone());
        tokio::spawn(async move { axum::serve(listener, routes).await });
        Self { app, folder }
    }

    async fn open(&self, method: &str, path: &str, body: &[u8]) -> UnixStream {
        let mut s = UnixStream::connect(self.folder.path().join("control.sock"))
            .await
            .unwrap();
        let head = format!(
            "{method} {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        s.write_all(head.as_bytes()).await.unwrap();
        let _ = s.write_all(body).await; // a body that is too big may not be read to its end
        s
    }

    async fn ask(&self, method: &str, path: &str, body: &[u8]) -> (u16, Value) {
        let mut text = String::new();
        self.open(method, path, body)
            .await
            .read_to_string(&mut text)
            .await
            .unwrap();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        (
            head[9..12].parse().unwrap(),
            serde_json::from_str(body).unwrap(),
        )
    }

    async fn configure(&self, config: &Value) -> Value {
        let (status, said) = self
            .ask("POST", "/v1/config", config.to_string().as_bytes())
            .await;
        assert_eq!(status, 200, "{said}");
        said
    }

    /// Asks for `n` articles at once, each named `<name><number>@x`.
    fn bodies(&self, name: &str, n: usize) -> Vec<tokio::task::JoinHandle<Result<Body, String>>> {
        let one = |i| {
            let (app, id) = (self.app.clone(), format!("{name}{i}@x"));
            tokio::spawn(async move {
                let got = app.usenet.body(Lane::Blocking, &id, None).await;
                got.map_err(|e| e.to_string())
            })
        };
        (0..n).map(one).collect()
    }
}

fn spec(id: &str, port: u16, connections: usize) -> Value {
    json!({"id": id, "host": "127.0.0.1", "port": port, "tls": false, "username": "someone",
           "password": "right-word", "connections": connections})
}

async fn until(what: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while !what() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("it never came to that");
}

#[tokio::test]
async fn a_config_change_under_load_stays_within_the_plan_and_fails_no_read() {
    let provider = provider::start(Rules {
        plan: 4,
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    let mut one = spec("one", provider.port, 4);
    inside
        .configure(&json!({"providers": [one], "settings": {"piece_inflight": 1}}))
        .await;
    let mut reads = inside.bodies("slow", 4);
    until(|| provider.seen.asked.lock().unwrap().len() == 4).await;
    one["priority"] = 5.into();
    inside
        .configure(&json!({"providers": [one], "settings": {"piece_inflight": 1}}))
        .await;
    reads.extend(inside.bodies("new", 4));
    for read in reads {
        assert_eq!(&read.await.unwrap().unwrap().data[..], BYTES);
    }
    let seen = &provider.seen;
    assert_eq!((seen.peak.load(SeqCst), seen.refused.load(SeqCst)), (4, 0));
}

#[tokio::test]
async fn every_lane_reaches_the_provider_through_one_client() {
    let provider = provider::start(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    inside
        .configure(&json!({"providers": [spec("one", provider.port, 2)]}))
        .await;
    let usenet = &inside.app.usenet;
    for lane in [Lane::Blocking, Lane::ReadAhead, Lane::Background] {
        assert_eq!(
            &usenet.body(lane, "here@x", None).await.unwrap().data[..],
            BYTES
        );
        usenet.stat(lane, "here@x").await.unwrap();
        assert!(matches!(
            usenet.stat(lane, "gone@x").await,
            Err(infinidysk_nntp::Error::NotFound)
        ));
    }
}

#[tokio::test]
async fn a_blank_backbone_is_none() {
    let empty = provider::start(Rules {
        empty: true,
        ..Rules::default()
    });
    let full = provider::start(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    let (mut a, mut b) = (spec("a", empty.port, 1), spec("b", full.port, 1));
    b["priority"] = 1.into();
    for blank in ["", " "] {
        a["backbone"] = blank.into();
        b["backbone"] = blank.into();
        inside.configure(&json!({"providers": [a, b]})).await;
        let id = format!("here{}@x", blank.len());
        let got = inside.app.usenet.body(Lane::Blocking, &id, None).await;
        assert_eq!(&got.unwrap().data[..], BYTES);
    }
    a["backbone"] = "same".into();
    b["backbone"] = " same ".into();
    inside.configure(&json!({"providers": [a, b]})).await;
    let got = inside.app.usenet.stat(Lane::Blocking, "third@x").await;
    assert!(
        matches!(got, Err(infinidysk_nntp::Error::NotFound)),
        "one miss counts for a named backbone"
    );
}

#[tokio::test]
async fn a_read_ahead_check_does_not_wait_behind_the_background_ones() {
    let provider = provider::start(Rules {
        late: Duration::from_millis(50),
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    inside
        .configure(&json!({"providers": [spec("one", provider.port, 1)]}))
        .await;
    let ended = Arc::<AtomicUsize>::default();
    let background: Vec<_> = (0..12)
        .map(|i| {
            let (app, ended) = (inside.app.clone(), Arc::clone(&ended));
            tokio::spawn(async move {
                let id = format!("slow{i}@x");
                // A check and an Ambush's read: neither may hold up what a playing film needs.
                if i % 2 == 0 {
                    app.usenet.stat(Lane::Background, &id).await.unwrap();
                } else {
                    app.usenet.body(Lane::Background, &id, None).await.unwrap();
                }
                ended.fetch_add(1, SeqCst);
            })
        })
        .collect();
    until(|| !provider.seen.asked.lock().unwrap().is_empty()).await;
    inside
        .app
        .usenet
        .stat(Lane::ReadAhead, "here@x")
        .await
        .unwrap();
    let before = ended.load(SeqCst);
    assert!(before <= 6, "{before} of 12 background ones came first");
    for one in background {
        one.await.unwrap();
    }
}

#[tokio::test]
async fn a_notice_is_one_json_line_and_a_slow_reader_misses_only_the_oldest() {
    let inside = Inside::start(Arc::new(NoopRepair));
    let mut lines = BufReader::new(inside.open("GET", "/v1/notices", b"").await).lines();
    let mut head = String::new();
    loop {
        let line = lines.next_line().await.unwrap().unwrap();
        if line.is_empty() {
            break;
        }
        head.push_str(&line.to_lowercase());
    }
    assert!(
        head.contains("content-type: application/x-ndjson"),
        "{head}"
    );
    let notice = |kind, at| Notice {
        kind,
        copy: "f".into(),
        missing: 1,
        at,
        of: 200,
    };
    // Nothing is read between these: the 64 last ones are kept.
    for at in 0..100 {
        inside.app.notices.send(notice(NoticeKind::Hole, at));
    }
    let mut heard = Vec::new();
    while heard.len() < 64 {
        let line = lines.next_line().await.unwrap().unwrap();
        if line.starts_with('{') {
            heard.push(serde_json::from_str::<Value>(&line).unwrap());
        }
    }
    assert_eq!(
        heard[0],
        json!({"type": "hole", "copy": "f", "missing": 1, "at": 36, "of": 200})
    );
    assert_eq!(heard[63]["at"], 99);
    inside.app.notices.send(notice(NoticeKind::BigHole, 100));
    loop {
        let line = lines.next_line().await.unwrap().unwrap();
        if line.starts_with('{') {
            let said: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(
                (&said["type"], &said["at"]),
                (&"big_hole".into(), &100.into())
            );
            break;
        }
    }
}

#[tokio::test]
async fn health_and_live_show_the_files_under_way_and_no_login() {
    let provider = provider::start(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    let mut wrong = spec("one", provider.port, 2);
    wrong["password"] = "wrong-word".into();
    inside.configure(&json!({"providers": [wrong]})).await;
    assert!(
        inside
            .app
            .usenet
            .stat(Lane::Blocking, "here@x")
            .await
            .is_err()
    );
    let (_, health) = inside.ask("GET", "/v1/health", b"").await;
    for said in [
        &health["pool"]["login_error"],
        &health["providers"][0]["login_error"],
    ] {
        let said = said.as_str().unwrap();
        assert!(said.contains("[redacted]"), "{said}");
        for secret in ["someone", "wrong-word", "127.0.0.1"] {
            assert!(!said.contains(secret), "{said}");
        }
    }
    assert_eq!(
        (&health["playing"], &health["copies"]),
        (&false.into(), &0.into())
    );

    inside.app.live.update("f", |c| c.total = 9);
    inside.app.live.update("f", |c| c.playing = true);
    let (_, health) = inside.ask("GET", "/v1/health", b"").await;
    assert_eq!(
        (&health["playing"], &health["copies"]),
        (&true.into(), &1.into())
    );
    let (_, live) = inside.ask("GET", "/v1/live", b"").await;
    assert_eq!(
        live["copies"],
        json!([{"id": "f", "backend": "kaiju", "playing": true, "total": 9, "checked": 0, "ahead": 0, "read": 0,
                "missing": 0, "play_bucket": 0, "ahead_bucket": 0, "buckets": ""}])
    );
    inside.app.live.remove("f");
    let (_, live) = inside.ask("GET", "/v1/live", b"").await;
    assert_eq!(live["copies"], json!([]));
}

/// Has a repair for `repaired@x`, and counts how often it is asked for it.
#[derive(Default)]
struct OneRepair(AtomicUsize);

impl RepairLookup for OneRepair {
    fn lookup(self: Arc<Self>, key: RepairKey<'_>) -> Option<ArticleFuture<'_, Option<Body>>> {
        if !matches!(key, RepairKey::Article("repaired@x")) {
            return None;
        }
        self.0.fetch_add(1, SeqCst);
        let body = Body {
            data: b"fixed".as_slice().into(),
            offset: 0,
            file_size: 5,
            part: None,
            total: None,
            announced: 5,
        };
        let found: Pin<Box<dyn Future<Output = _> + Send>> = Box::pin(async { Ok(Some(body)) });
        Some(found)
    }
}

#[tokio::test]
async fn a_repaired_article_is_looked_up_once_and_never_asked_of_the_provider() {
    let provider = provider::start(Rules::default());
    let repairs = Arc::<OneRepair>::default();
    let inside = Inside::start(Arc::<OneRepair>::clone(&repairs));
    inside
        .configure(&json!({"providers": [spec("one", provider.port, 1)]}))
        .await;
    for (n, lane) in [Lane::Blocking, Lane::ReadAhead, Lane::Background]
        .into_iter()
        .enumerate()
    {
        let body = inside.app.usenet.body(lane, "repaired@x", None).await;
        assert_eq!(&body.unwrap().data[..], b"fixed");
        assert_eq!(repairs.0.load(SeqCst), n + 1, "{lane:?}");
    }
    assert!(provider.seen.asked.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_login_whose_plan_is_full_is_tested_without_one_more_connection() {
    let provider = provider::start(Rules {
        plan: 1,
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    let one = spec("one", provider.port, 1);
    inside.configure(&json!({"providers": [one]})).await;
    inside
        .app
        .usenet
        .stat(Lane::Blocking, "here@x")
        .await
        .unwrap();
    let tested = inside
        .ask("POST", "/v1/login-test", one.to_string().as_bytes())
        .await;
    assert_eq!(tested, (200, json!({"ok": true})));
    assert_eq!(provider.seen.peak.load(SeqCst), 1);
}

/// What a login test of `login` says, as `ok` and the number of the provider's answer.
async fn tested(inside: &Inside, login: &Value) -> (Value, Value) {
    let said = inside
        .ask("POST", "/v1/login-test", login.to_string().as_bytes())
        .await;
    assert_eq!(said.0, 200, "{}", said.1);
    (said.1["ok"].clone(), said.1["code"].clone())
}

/// The saved account with another password, another certificate check and another port: the plan is the account's.
#[tokio::test]
async fn a_changed_login_of_a_saved_account_is_tested_within_its_plan() {
    let provider = provider::start(Rules {
        plan: 1,
        ..Rules::default()
    });
    let second_port = provider.another_port(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    let mut one = spec("one", provider.port, 1);
    one["host"] = "localhost".into();
    inside.configure(&json!({"providers": [one]})).await;
    let with = |name: &str, value: Value| {
        let mut login = one.clone();
        login[name] = value;
        login
    };
    for (what, login, said) in [
        (
            "password",
            with("password", "another".into()),
            (false.into(), 481.into()),
        ),
        (
            "certificate check",
            with("verifyTls", false.into()),
            (true.into(), Value::Null),
        ),
        (
            "port",
            with("port", second_port.into()),
            (true.into(), Value::Null),
        ),
        (
            "host, written otherwise",
            with("host", " LocalHost".into()),
            (true.into(), Value::Null),
        ),
    ] {
        // The one connection of the plan is open, without work.
        let stat = inside.app.usenet.stat(Lane::Blocking, "here@x").await;
        stat.unwrap();
        assert_eq!(provider.seen.open.load(SeqCst), 1, "{what}");
        assert_eq!(tested(&inside, &login).await, said, "{what}");
        let (peak, refused) = (&provider.seen.peak, &provider.seen.refused);
        assert_eq!((peak.load(SeqCst), refused.load(SeqCst)), (1, 0), "{what}");
        // A connection whose login it refused is closed without a goodbye: the provider sees that a moment later.
        until(|| provider.seen.open.load(SeqCst) == 0).await;
    }
    // The pool works on with the saved login.
    let stat = inside.app.usenet.stat(Lane::Blocking, "here@x").await;
    stat.unwrap();
}

#[tokio::test]
async fn a_changed_login_is_tested_after_the_work_of_the_one_connection_not_in_its_place() {
    let provider = provider::start(Rules {
        plan: 1,
        late: Duration::from_millis(700),
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    let one = spec("one", provider.port, 1);
    inside.configure(&json!({"providers": [one]})).await;
    let mut login = one.clone();
    login["verifyTls"] = false.into();
    let (body, said) = tokio::join!(
        inside.app.usenet.body(Lane::Blocking, "slow-film@x", None),
        async {
            until(|| provider.seen.asked.lock().unwrap().len() == 1).await;
            tested(&inside, &login).await
        }
    );
    assert_eq!(&body.unwrap().data[..], BYTES);
    assert_eq!(said, (true.into(), Value::Null));
    // The article was asked for once: its connection was not closed under it.
    assert_eq!(provider.seen.asked.lock().unwrap().len(), 1);
    let (peak, refused) = (&provider.seen.peak, &provider.seen.refused);
    assert_eq!((peak.load(SeqCst), refused.load(SeqCst)), (1, 0));
}

/// Nothing is open yet: the test's connection and the pool's first are asked for at once.
#[tokio::test]
async fn a_changed_login_and_the_pools_first_connection_share_a_plan_of_one() {
    let provider = provider::start(Rules {
        plan: 1,
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    let one = spec("one", provider.port, 1);
    inside.configure(&json!({"providers": [one]})).await;
    let mut login = one.clone();
    login["verifyTls"] = false.into();
    let (said, stat) = tokio::join!(
        tested(&inside, &login),
        inside.app.usenet.stat(Lane::Blocking, "here@x")
    );
    assert_eq!(said, (true.into(), Value::Null));
    stat.unwrap();
    let (peak, refused) = (&provider.seen.peak, &provider.seen.refused);
    assert_eq!((peak.load(SeqCst), refused.load(SeqCst)), (1, 0));
}

/// Work that goes on for longer than a login test waits for a place.
#[tokio::test]
async fn a_changed_login_is_not_tested_while_every_connection_has_work() {
    let provider = provider::start(Rules {
        plan: 1,
        late: Duration::from_secs(7),
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    let one = spec("one", provider.port, 1);
    inside.configure(&json!({"providers": [one]})).await;
    let mut login = one.clone();
    login["password"] = "another".into();
    let (body, said) = tokio::join!(
        inside.app.usenet.body(Lane::Blocking, "slow-film@x", None),
        async {
            until(|| provider.seen.asked.lock().unwrap().len() == 1).await;
            inside
                .ask("POST", "/v1/login-test", login.to_string().as_bytes())
                .await
        }
    );
    assert_eq!(&body.unwrap().data[..], BYTES);
    assert_eq!(
        said,
        (
            200,
            json!({"ok": false, "message": "Every connection of this account is in use. Try again in a moment."})
        )
    );
    assert_eq!(provider.seen.asked.lock().unwrap().len(), 1);
    let (peak, refused) = (&provider.seen.peak, &provider.seen.refused);
    assert_eq!((peak.load(SeqCst), refused.load(SeqCst)), (1, 0));
}

/// A provider that counts a connection for a while after its goodbye says "too many" to the one that takes its place.
#[tokio::test]
async fn a_changed_login_is_tried_again_while_the_provider_still_counts_the_closed_connection() {
    let provider = provider::start(Rules {
        plan: 1,
        lingers: Duration::from_millis(400),
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    let one = spec("one", provider.port, 1);
    inside.configure(&json!({"providers": [one]})).await;
    let stat = inside.app.usenet.stat(Lane::Blocking, "here@x").await;
    stat.unwrap();
    let mut login = one.clone();
    login["verifyTls"] = false.into();
    assert_eq!(tested(&inside, &login).await, (true.into(), Value::Null));
}

/// On a plan of two connections, a held place does not stop a second login test from taking an idle connection's place.
#[tokio::test]
async fn a_second_login_test_uses_a_free_connection_on_a_plan_of_two_while_the_first_holds_a_place()
{
    let provider = provider::start(Rules {
        plan: 2,
        late: Duration::from_millis(120),
        ..Rules::default()
    });
    let second_port = provider.another_port(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    let one = spec("one", provider.port, 2);
    inside.configure(&json!({"providers": [one]})).await;
    // Open both connections of the plan and let both become idle.
    let (a, b) = tokio::join!(
        inside.app.usenet.stat(Lane::Blocking, "a@x"),
        inside.app.usenet.stat(Lane::Blocking, "b@x"),
    );
    a.unwrap();
    b.unwrap();
    until(|| provider.seen.open.load(SeqCst) == 2).await;

    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let silent_port = silent.local_addr().unwrap().port();
    let accepted = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let (accepted_task, release_task) = (Arc::clone(&accepted), Arc::clone(&release));
    tokio::spawn(async move {
        if let Ok((stream, _)) = silent.accept().await {
            accepted_task.notify_one();
            release_task.notified().await;
            drop(stream);
        }
    });

    let mut held_login = one.clone();
    held_login["port"] = silent_port.into();
    let mut second_login = one.clone();
    second_login["port"] = second_port.into();

    let (first, ()) = tokio::join!(tested(&inside, &held_login), async {
        accepted.notified().await;
        until(|| provider.seen.open.load(SeqCst) == 1).await;
        // A second changed-login test evicts the free idle worker instead of timing out on the held place.
        let second = tokio::time::timeout(Duration::from_secs(2), tested(&inside, &second_login))
            .await
            .expect("second changed-login test does not wait on the held place");
        assert_eq!(second, (true.into(), Value::Null));
        // Re-open the second worker, then run a saved-login test while the first still holds its place.
        inside.app.usenet.stat(Lane::Blocking, "c@x").await.unwrap();
        until(|| provider.seen.open.load(SeqCst) == 1).await;
        let saved = tokio::time::timeout(Duration::from_secs(2), tested(&inside, &one))
            .await
            .expect("saved-login test does not wait on the held place");
        assert_eq!(saved, (true.into(), Value::Null));
        release.notify_one();
    });
    assert_eq!(first, (false.into(), Value::Null));
    let (peak, refused) = (&provider.seen.peak, &provider.seen.refused);
    assert!(peak.load(SeqCst) <= 2, "peak {}", peak.load(SeqCst));
    assert_eq!(refused.load(SeqCst), 0);
}

/// Another name at the same server, and the same name at another server: neither is the saved account.
#[tokio::test]
async fn another_account_is_tested_on_its_own_plan() {
    let ours = provider::start(Rules {
        plan: 1,
        ..Rules::default()
    });
    let theirs = provider::start(Rules {
        plan: 1,
        ..Rules::default()
    });
    let inside = Inside::start(Arc::new(NoopRepair));
    // The saved account is at `localhost`, the other one at the same computer's number.
    let mut one = spec("one", ours.port, 1);
    one["host"] = "localhost".into();
    inside.configure(&json!({"providers": [one]})).await;
    let stat = inside.app.usenet.stat(Lane::Blocking, "here@x").await;
    stat.unwrap();
    let mut other_name = spec("one", theirs.port, 1);
    other_name["host"] = "localhost".into();
    other_name["username"] = "someone-else".into();
    for login in [other_name, spec("one", theirs.port, 1)] {
        assert_eq!(tested(&inside, &login).await, (true.into(), Value::Null));
        // Ours kept its connection, and was not asked for another.
        let seen = (&ours.seen.open, &ours.seen.peak);
        assert_eq!((seen.0.load(SeqCst), seen.1.load(SeqCst)), (1, 1));
    }
    assert_eq!(theirs.seen.peak.load(SeqCst), 1);
}

#[tokio::test]
async fn a_prepare_refuses_an_nzb_listing_too_many_files() {
    let provider = provider::start(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    inside
        .configure(&json!({"providers": [spec("one", provider.port, 1)]}))
        .await;
    let mut xml = String::with_capacity(50_001 * 36 + 128);
    xml.push_str(
        "<nzb><file subject='\"a.mkv\"'><segments><segment bytes='10' number='1'>a@x</segment></segments></file>",
    );
    for _ in 1..50_001 {
        xml.push_str("<file subject='\"b.txt\"'></file>");
    }
    xml.push_str("</nzb>");
    let body = json!({
        "jobId": "many-files",
        "key": "many-files",
        "lane": "blocking",
        "release": {"title": "Film.2024"},
        "nzb": base64::engine::general_purpose::STANDARD.encode(xml),
    });
    let (status, said) = inside
        .ask("POST", "/v1/prepare", body.to_string().as_bytes())
        .await;
    assert_eq!(status, 422, "{said}");
    assert_eq!(
        (&said["reason"], &said["isBadSource"]),
        (&"bad_nzb".into(), &true.into()),
        "{said}"
    );
}

#[tokio::test]
async fn a_prepare_checks_archive_holes_linearly_over_many_files() {
    let provider = provider::start(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    inside
        .configure(&json!({"providers": [spec("one", provider.port, 1)]}))
        .await;
    let build = |files: &[String]| {
        let mut xml = String::with_capacity(files.len() * 96 + 32);
        xml.push_str("<nzb>");
        for (i, name) in files.iter().enumerate() {
            xml.push_str("<file subject=\"&quot;");
            xml.push_str(name);
            xml.push_str("&quot;\"><segments><segment bytes=\"700\" number=\"1\">");
            xml.push_str("id-");
            xml.push_str(&i.to_string());
            xml.push_str("@x");
            xml.push_str("</segment></segments></file>");
        }
        xml.push_str("</nzb>");
        xml
    };
    let payload = |job: &str, xml: &str| {
        json!({
            "jobId": job,
            "key": job,
            "lane": "blocking",
            "release": {"title": "Film.2024"},
            "nzb": base64::engine::general_purpose::STANDARD.encode(xml),
        })
        .to_string()
    };

    let mut many: Vec<String> = (1..=5_000)
        .map(|i| format!("film.part{i:04}.rar"))
        .collect();
    for i in 0..15_000 {
        many.push(format!("note{i:05}.txt"));
    }
    let many_xml = build(&many);

    let mut split: Vec<String> = Vec::with_capacity(1_000);
    for i in 0..500 {
        split.push(format!("s{i:03}.part01.rar"));
        split.push(format!("s{i:03}.part03.rar"));
    }
    let split_xml = build(&split);

    let mut elsewhere = split;
    elsewhere.push("extra.part01.rar".into());
    elsewhere.push("extra.part02.rar".into());
    let elsewhere_xml = build(&elsewhere);

    let started = Instant::now();
    let (s_split, r_split) = inside
        .ask(
            "POST",
            "/v1/prepare",
            payload("hole-split", &split_xml).as_bytes(),
        )
        .await;
    assert_eq!(s_split, 422, "{r_split}");
    assert_eq!(r_split["reason"], "nzb_hole", "{r_split}");

    let (s_many, r_many) = inside
        .ask(
            "POST",
            "/v1/prepare",
            payload("hole-many", &many_xml).as_bytes(),
        )
        .await;
    assert_eq!(s_many, 422, "{r_many}");
    assert_ne!(r_many["reason"], "nzb_hole", "{r_many}");

    let (s_else, r_else) = inside
        .ask(
            "POST",
            "/v1/prepare",
            payload("hole-elsewhere", &elsewhere_xml).as_bytes(),
        )
        .await;
    assert_eq!(s_else, 422, "{r_else}");
    assert_ne!(r_else["reason"], "nzb_hole", "{r_else}");

    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(5),
        "POST /v1/prepare over large archive NZBs took {elapsed:?}"
    );
}

#[tokio::test]
async fn an_empty_config_lets_every_provider_go() {
    let provider = provider::start(Rules::default());
    let inside = Inside::start(Arc::new(NoopRepair));
    inside
        .configure(&json!({"providers": [spec("one", provider.port, 1)]}))
        .await;
    inside
        .app
        .usenet
        .stat(Lane::Blocking, "here@x")
        .await
        .unwrap();
    assert_eq!(
        inside.configure(&json!({"providers": []})).await,
        json!({"providers": 0, "connections": 0})
    );
    let (_, health) = inside.ask("GET", "/v1/health", b"").await;
    assert_eq!(
        (&health["configured"], &health["pool"]["plan"]),
        (&false.into(), &0.into())
    );
    for lane in [Lane::Blocking, Lane::ReadAhead, Lane::Background] {
        assert!(matches!(
            inside.app.usenet.stat(lane, "here@x").await,
            Err(infinidysk_nntp::Error::Unavailable)
        ));
    }
    until(|| provider.seen.open.load(SeqCst) == 0).await;
}

#[tokio::test]
async fn a_body_may_be_as_big_as_the_limit_and_no_bigger() {
    let inside = Inside::start(Arc::new(NoopRepair));
    let mut body = json!({"providers": []}).to_string().into_bytes();
    body.resize(MAX_BODY_BYTES, b' ');
    assert_eq!(inside.ask("POST", "/v1/config", &body).await.0, 200);
    body.push(b' ');
    let (status, said) = inside.ask("POST", "/v1/config", &body).await;
    assert_eq!((status, &said["reason"]), (413, &"too_large".into()));
}

#[tokio::test]
async fn a_refusal_says_how_far_it_reaches() {
    let said = async |refusal: ApiError| {
        let answer = axum::response::IntoResponse::into_response(refusal);
        let status = answer.status().as_u16();
        let body = axum::body::to_bytes(answer.into_body(), 4096).await;
        let body: Value = serde_json::from_slice(&body.unwrap()).unwrap();
        (status, body)
    };
    let hole = |article| NzbHole {
        file: "part24.rar".into(),
        article,
    };
    let error = "the NZB leaves out a piece the video needs";
    assert_eq!(
        said(ApiError::nzb_hole(hole(Some(2)))).await,
        (
            422,
            json!({"error": error, "isBadSource": true, "sourceOnly": true, "episodeOnly": false, "reason": "nzb_hole",
                   "hole": {"file": "part24.rar", "article": 2}})
        )
    );
    assert_eq!(
        said(ApiError::nzb_hole(hole(None)).for_this_episode_only()).await,
        (
            422,
            json!({"error": error, "isBadSource": true, "sourceOnly": true, "episodeOnly": true, "reason": "nzb_hole",
                   "hole": {"file": "part24.rar"}})
        )
    );
    assert_eq!(
        said(ApiError::busy()).await,
        (
            503,
            json!({"error": "as many are under way as the limit allows", "isBadSource": false, "sourceOnly": false,
                   "episodeOnly": false, "reason": "busy"})
        )
    );
}

#[test]
fn a_prepare_says_how_many_episodes_the_post_holds() {
    let read = |body: Value| serde_json::from_value::<PrepareRequest>(body);
    let mut body = json!({"jobId": "j", "key": "k", "nzb": ""});
    assert_eq!(read(body.clone()).unwrap().episodes, None);
    body["episodes"] = 10.into();
    assert_eq!(read(body.clone()).unwrap().episodes.unwrap().get(), 10);
    body["episodes"] = 0.into();
    assert!(read(body).is_err());
}

#[tokio::test]
async fn max_prepares_has_a_safe_default_and_null_turns_it_off() {
    let inside = Inside::start(Arc::new(NoopRepair));
    inside.configure(&json!({"providers": []})).await;
    assert_eq!(inside.app.config().limits.max_prepares, Some(16));

    inside
        .configure(&json!({"providers": [], "limits": {"maxStreams": 4}}))
        .await;
    assert_eq!(inside.app.config().limits.max_prepares, Some(16));

    inside
        .configure(&json!({"providers": [], "limits": {"maxPrepares": 6}}))
        .await;
    assert_eq!(inside.app.config().limits.max_prepares, Some(6));

    inside
        .configure(&json!({"providers": [], "limits": {"maxPrepares": null}}))
        .await;
    assert_eq!(inside.app.config().limits.max_prepares, None);
}
