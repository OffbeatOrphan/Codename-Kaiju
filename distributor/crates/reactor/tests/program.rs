//! The built program over its real control socket, with a stand-in provider.
#![allow(clippy::unwrap_used, reason = "a test's helpers may")]

mod provider;

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{Value, json};

struct Program {
    child: Child,
    folder: tempfile::TempDir,
    said: Vec<String>,
}

impl Program {
    fn start() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_kaiju-distributor"))
            .arg("-socket")
            .arg(folder.path().join("control.sock"))
            .arg("-data")
            .arg(folder.path().join("data"))
            .arg("-cache")
            .arg(folder.path().join("cache"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        let said = out.lines().take(2).map(Result::unwrap).collect();
        Self {
            child,
            folder,
            said,
        }
    }

    fn open(&self, method: &str, path: &str, body: &str) -> UnixStream {
        let mut s = UnixStream::connect(self.folder.path().join("control.sock")).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        let length = body.len();
        // In one write: a stub answers and closes before it has read the body.
        let whole = format!(
            "{method} {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: {length}\r\n\r\n{body}"
        );
        s.write_all(whole.as_bytes()).unwrap();
        s
    }

    fn ask(&self, method: &str, path: &str, body: &str) -> (u16, Value) {
        let mut text = String::new();
        self.open(method, path, body)
            .read_to_string(&mut text)
            .unwrap();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        (
            head[9..12].parse().unwrap(),
            serde_json::from_str(body).unwrap_or(Value::Null),
        )
    }
}

impl Drop for Program {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn spec(port: u16, password: &str) -> Value {
    json!({"id": "one", "host": "127.0.0.1", "port": port, "tls": false, "username": "someone", "password": password,
           "connections": 5, "accountType": "block", "backbone": "b"})
}

#[test]
fn it_says_ready_and_ends_when_its_stdin_closes() {
    let mut p = Program::start();
    assert_eq!(p.said, ["ready", "🧭 Distributor: ready"]);
    let mut notices = p.open("GET", "/v1/notices", "");
    let mut head = [0; 12];
    notices.read_exact(&mut head).unwrap();
    assert_eq!(&head, b"HTTP/1.1 200");
    drop(p.child.stdin.take());
    assert!(
        p.child.wait().unwrap().success(),
        "an open answer does not hold it up"
    );
}

#[test]
fn a_config_is_taken_whole_or_refused_without_repeating_a_value() {
    let p = Program::start();
    assert_eq!(p.ask("GET", "/v1/health", "").1["configured"], false);
    let mut two = spec(119, "secret-word");
    two["id"] = "two".into();
    let config = json!({"providers": [spec(119, "secret-word"), two], "settings": {"gate_threshold": 800, "quiet_zone_ms": 5, "send_threshold": 900}});
    assert_eq!(
        p.ask("POST", "/v1/config", &config.to_string()),
        (200, json!({"providers": 2, "connections": 10}))
    );
    let (_, health) = p.ask("GET", "/v1/health", "");
    assert_eq!(
        (&health["configured"], &health["pool"]["plan"]),
        (&true.into(), &10.into())
    );
    assert_eq!(
        health["providers"][0]["priority"], 1,
        "a block account is asked last"
    );
    assert_eq!(
        p.ask("GET", "/v1/live", "").1,
        json!({"plan": 10, "open": 0, "busy": 0, "by_copy": {}, "other": 0, "copies": []})
    );

    for (bad, why) in [
        (
            json!({"providers": [spec(119, "a"), spec(119, "b")]}),
            "id of its own",
        ),
        (
            json!({"providers": [], "settings": {"gate_threshold": 2900}}),
            "gate_threshold",
        ),
        (json!({}), "missing field `providers`"),
        (
            json!({"providers": [{"id": "x", "host": "h", "port": "secret-word", "connections": 1}]}),
            "wrong type",
        ),
    ] {
        let (status, said) = p.ask("POST", "/v1/config", &bad.to_string());
        assert_eq!((status, &said["isBadSource"]), (400, &false.into()));
        let error = said["error"].as_str().unwrap();
        assert!(
            error.contains(why) && !error.contains("secret-word") && !error.contains("900"),
            "{error}"
        );
    }
    assert_eq!(
        p.ask("GET", "/v1/health", "").1["pool"]["plan"],
        10,
        "a refused config changes nothing"
    );
}

#[test]
fn the_health_says_on_how_many_connections_the_check_before_a_press_asks() {
    let p = Program::start();
    for (plan, playback) in [
        (3, 3),
        (5, 4),
        (10, 8),
        (13, 11),
        (20, 12),
        (26, 12),
        (60, 30),
        (200, 50),
    ] {
        let mut one = spec(119, "a");
        one["connections"] = plan.into();
        let config = json!({"providers": [one]}).to_string();
        assert_eq!(p.ask("POST", "/v1/config", &config).0, 200);
        let pool = &p.ask("GET", "/v1/health", "").1["pool"];
        assert_eq!(
            (&pool["plan"], &pool["playback"]),
            (&plan.into(), &playback.into())
        );
    }
}

#[test]
fn a_login_is_tried_for_real() {
    let provider = provider::start(provider::Rules::default());
    let p = Program::start();
    let ask = |password| {
        p.ask(
            "POST",
            "/v1/login-test",
            &spec(provider.port, password).to_string(),
        )
    };
    assert_eq!(ask("right-word"), (200, json!({"ok": true})));
    let (status, said) = ask("wrong-word");
    assert_eq!(
        (status, &said["ok"], &said["code"]),
        (200, &false.into(), &481.into())
    );
    let message = said["message"].as_str().unwrap();
    assert!(
        message.contains("rejected the login") && !message.contains("wrong-word"),
        "{message}"
    );
}

#[test]
fn unknown_routes_and_wrong_methods_are_refused_in_json() {
    let p = Program::start();
    assert_eq!(p.ask("GET", "/v1/nothing", "").1["error"], "not found");
    assert_eq!(p.ask("PUT", "/v1/health", "").0, 405);
}

#[test]
fn an_address_that_cannot_be_read_is_refused_in_json_too() {
    let p = Program::start();
    for (method, path) in [
        ("GET", "/v1/prepared"),
        ("GET", "/v1/stream/%ff"),
        ("DELETE", "/v1/jobs/%ff"),
    ] {
        let (status, said) = p.ask(method, path, "");
        assert_eq!(
            (status, &said["reason"], &said["isBadSource"]),
            (400, &"bad_request".into(), &false.into()),
            "{method} {path}"
        );
    }
}
