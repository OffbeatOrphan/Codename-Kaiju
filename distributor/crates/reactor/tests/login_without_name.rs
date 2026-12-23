//! A login test without a username, on a server that greets everyone and asks for a login at the first real question.

mod stream_world;

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::thread;

use reactor::repair_hook::NoopRepair;
use serde_json::{Value, json};
use stream_world::World;

/// `open`: it asks nobody for a login.
fn server(open: bool) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
    let port = listener.local_addr().expect("its address").port();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            thread::spawn(move || {
                let mut out = &stream;
                out.write_all(b"200 hello\r\n").ok()?;
                for line in BufReader::new(&stream).lines() {
                    let answer: &[u8] = match line.ok()?.split(' ').next()? {
                        "QUIT" => b"205 bye\r\n",
                        "STAT" | "BODY" | "DATE" if !open => b"480 authentication required\r\n",
                        "STAT" | "BODY" => b"430 no such article\r\n",
                        "DATE" => b"111 20261223000000\r\n",
                        _ => b"500 what\r\n",
                    };
                    out.write_all(answer).ok()?;
                }
                Some(())
            });
        }
    });
    port
}

#[tokio::test(flavor = "multi_thread")]
async fn a_login_without_a_username_passes_only_where_none_is_needed() {
    for (open, code) in [(false, json!(480)), (true, Value::Null)] {
        let world = World::unconfigured(Arc::new(NoopRepair), None);
        let login = json!({"host": "127.0.0.1", "port": server(open), "tls": false, "verifyTls": true,
                           "username": "", "password": ""});
        let test = async |when: &str| {
            let said = world.post("/v1/login-test", &login).await.json();
            assert_eq!(
                (&said["ok"], &said["code"]),
                (&open.into(), &code),
                "{when}: {said}"
            );
        };
        test("not saved").await;
        let mut saved = login.clone();
        saved["id"] = "one".into();
        saved["connections"] = 2.into();
        let config = json!({"providers": [saved], "settings": {"check_ahead": false}});
        assert_eq!(world.post("/v1/config", &config).await.status, 200);
        test("saved").await;
        test("saved, asked again").await;
    }
}
