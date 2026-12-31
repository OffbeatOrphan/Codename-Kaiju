//! The provider's connections shared by everyone who wants them: one player's film, another TV's prepare, the check
//! ahead and a login test, over the real routes and a stand-in provider that counts its connections.

mod stream_world;

use std::fmt::Write as _;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};
use stream_world::{Fault, World, same, video};
use tokio::io::AsyncReadExt;

const PIECE: usize = 1000;
/// How long the provider takes for one article. A connection's articles come one after the other.
const LATE: Duration = Duration::from_millis(20);

/// How long it takes to greet a new connection.
const GREETING: Duration = Duration::from_millis(60);

/// In front of the provider: counts the connections, and refuses one more than the plan.
#[derive(Default)]
struct Door {
    open: AtomicUsize,
    peak: AtomicUsize,
    refused: AtomicUsize,
}

impl Door {
    fn start(self: &Arc<Self>, to: u16, plan: usize) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
        let port = listener.local_addr().expect("its address").port();
        let door = Arc::clone(self);
        thread::spawn(move || {
            for client in listener.incoming().flatten() {
                // The thread of a connection closed just before this one sees that first.
                thread::sleep(Duration::from_millis(5));
                let open = door.open.fetch_add(1, SeqCst) + 1;
                door.peak.fetch_max(open, SeqCst);
                let door = Arc::clone(&door);
                thread::spawn(move || {
                    let left = Left(&door.open);
                    if open > plan {
                        door.refused.fetch_add(1, SeqCst);
                        let _ = (&client).write_all(b"502 too many connections\r\n");
                    } else {
                        thread::sleep(GREETING);
                        relay(&client, to, left);
                    }
                });
            }
        });
        port
    }
}

/// Counts a connection as closed when this is dropped.
struct Left<'a>(&'a AtomicUsize);

impl Drop for Left<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, SeqCst);
    }
}

/// Carries both ways until the client hangs up. It has `left` then, before the provider's side is closed too.
fn relay(client: &TcpStream, to: u16, left: Left<'_>) -> Option<()> {
    let server = TcpStream::connect(("127.0.0.1", to)).ok()?;
    let (mut from, mut back) = (server.try_clone().ok()?, client.try_clone().ok()?);
    let answers = thread::spawn(move || {
        let _ = std::io::copy(&mut from, &mut back);
        let _ = back.shutdown(Shutdown::Both);
    });
    let (mut client, mut buf) = (client, [0; 4096]);
    while let Ok(n @ 1..) = client.read(&mut buf) {
        (&server).write_all(&buf[..n]).ok()?;
    }
    drop(left);
    let _ = server.shutdown(Shutdown::Both);
    answers.join().ok()
}

struct House {
    world: World,
    door: Arc<Door>,
    provider: Value,
}

impl House {
    async fn new(plan: usize, check_ahead: bool) -> Self {
        let world = World::new().await;
        let door = Arc::<Door>::default();
        let port = door.start(world.provider.start(), plan);
        let provider = json!({"id": "one", "host": "127.0.0.1", "port": port, "tls": false, "username": "u",
                              "password": "p", "connections": plan});
        world
            .configure(json!({"providers": [provider], "settings": {"check_ahead": check_ahead}}))
            .await;
        Self {
            world,
            door,
            provider,
        }
    }

    /// A film TV 1 plays.
    fn film(&self, pieces: usize) -> Vec<u8> {
        let film = video(pieces * PIECE);
        self.world.film("one", "One.mkv", &film, PIECE);
        self.late("one-", pieces);
        film
    }

    fn late(&self, name: &str, pieces: usize) {
        for i in 0..pieces {
            let id = format!("{name}{i}@x");
            self.world.provider.fault(&id, Fault::Late(LATE));
        }
    }

    /// What TV 2 asks to prepare.
    fn second(&self, name: &str, pieces: usize) -> Value {
        let mut film = video(pieces * PIECE);
        film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
        let posted = self.world.provider.post(name, &film, PIECE);
        self.late(name, pieces);
        let mut nzb =
            format!("<nzb><file subject='\"{name}.2024.mkv\" yEnc (1/{pieces})'><segments>");
        for (i, piece) in posted.items.iter().enumerate() {
            let (bytes, number, id) = (piece.size + 30, i + 1, &piece.id);
            write!(
                nzb,
                "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
            )
            .expect("text");
        }
        nzb += "</segments></file></nzb>";
        json!({"jobId": name, "key": name, "lane": "blocking", "release": {"title": format!("{name}.2024")},
               "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)})
    }

    async fn prepare(&self, asked: &Value) -> Duration {
        let started = Instant::now();
        let said = self.world.post("/v1/prepare", asked).await;
        assert_eq!(said.status, 200, "{}", said.json());
        started.elapsed()
    }

    fn login(&self) -> Value {
        let mut login = self.provider.clone();
        for more in ["id", "connections"] {
            login.as_object_mut().expect("an object").remove(more);
        }
        login
    }
}

/// The most articles one connection is asked for at once: `piece_inflight`, unless a config says otherwise.
const DEPTH: usize = 4;

#[tokio::test(flavor = "multi_thread")]
async fn a_second_tv_opens_its_film_while_the_first_takes_all_it_can() {
    let plans = [3, 4, 5].map(|plan| {
        tokio::spawn(async move {
            let house = House::new(plan, false).await;
            house.film(6000);
            // Three answers at once, each read as fast as it comes: a read that waits, and all it reads ahead.
            let mut readers = tokio::task::JoinSet::new();
            for from in [0, 2_000_000, 4_000_000] {
                let head = format!("Range: bytes={from}-\r\n");
                let mut player = house
                    .world
                    .open("GET", "/v1/stream/one?biome=tv", &head, "")
                    .await;
                readers.spawn(async move {
                    let mut buf = vec![0; 1 << 16];
                    while !matches!(player.read(&mut buf).await, Ok(0) | Err(_)) {}
                });
            }
            let provider = &house.world.provider;
            stream_world::until("TV 1 has every connection busy", || {
                provider.asks("BODY", "one-") > 10 * plan * DEPTH
            })
            .await;
            let took = house.prepare(&house.second("two", 60)).await;
            assert!(
                readers.try_join_next().is_none(),
                "plan {plan}: TV 1 played on all the while"
            );
            assert!(took < Duration::from_secs(15), "plan {plan}: {took:?}");

            // What TV 1 got between one article of TV 2 and the next: not more than was on the way already, the
            // article it waited for a place behind and those before it on its connection.
            let asked = provider.asked();
            let of_two = |a: &String| a.contains(" two");
            let first = asked.iter().position(of_two).expect("TV 2 asked");
            let last = asked.iter().rposition(of_two).expect("TV 2 asked");
            let gaps: Vec<_> = asked[first..=last].split(of_two).map(<[_]>::len).collect();
            let longest = gaps.iter().max().copied().unwrap_or(0);
            assert!(
                longest <= 2 * plan * DEPTH,
                "plan {plan}: {longest} articles of TV 1 went before one of TV 2"
            );
            assert!(gaps.iter().sum::<usize>() > 0, "plan {plan}: TV 1 went on");
            let peak = house.door.peak.load(SeqCst);
            assert_eq!((peak, house.door.refused.load(SeqCst)), (plan, 0));
        })
    });
    for plan in plans {
        plan.await.expect("this plan");
    }
}

/// The most existence questions one connection is asked at once: `stat_inflight`.
const QUESTIONS: usize = 10;

/// Another TV's Gate asks for far more pieces than the connections carry at once, and a film's reader waits for each of
/// its own: a piece of the film waits for the questions that were on the way, never for the whole Gate. The same with a Head
/// start beside both.
#[tokio::test(flavor = "multi_thread")]
async fn a_film_plays_on_beside_a_gate_that_asks_all_it_may() {
    let cases = [1, 2, 3, 4, 5]
        .into_iter()
        .flat_map(|plan| [(plan, false), (plan, true)]);
    let cases = cases.map(|(plan, head_start)| {
        tokio::spawn(async move {
            let house = House::new(plan, false).await;
            let film = house.film(20 * plan);
            let second = house.second("two", 120 * plan);
            let provider = &house.world.provider;
            let mut early = house.second("early", 120 * plan);
            early["lane"] = "background".into();
            let gates = async {
                let early = async {
                    if head_start {
                        house.prepare(&early).await;
                    }
                };
                tokio::join!(house.prepare(&second), early)
            };
            let play = async {
                stream_world::until("the Gate asks", || {
                    provider.asks("STAT", "two") > plan * QUESTIONS
                })
                .await;
                house.world.get("one?biome=tv").await
            };
            let (_, played) = tokio::join!(gates, play);
            same(&played.body, &film, "the film");
            // How many questions went between one piece of the film and the next.
            let asked = provider.asked();
            let of_film = |a: &String| a.starts_with("BODY one-");
            let first = asked.iter().position(of_film).expect("the film's first");
            let last = asked.iter().rposition(of_film).expect("the film's last");
            let gaps = asked[first..=last].split(of_film).map(<[_]>::len);
            let longest = gaps.max().unwrap_or(0);
            assert!(longest > 0, "{plan}, {head_start}: the Gate went on");
            assert!(
                longest <= 2 * plan * QUESTIONS,
                "{plan}, {head_start}: {longest} questions went before one piece of the film"
            );
            assert_eq!(house.door.refused.load(SeqCst), 0, "plan {plan}");
        })
    });
    for case in cases.collect::<Vec<_>>() {
        case.await.expect("this plan");
    }
}

/// Prepare, a film and its check ahead at once, and a login test while they are under way: of the saved login, or
/// `changed`, of the same account with another password.
async fn all_at_once(plan: usize, changed: bool) {
    let house = House::new(plan, true).await;
    let film = house.film(100);
    let (second, mut login) = (house.second("two", 30), house.login());
    if changed {
        login["password"] = "another".into();
    }
    let all = async {
        tokio::join!(
            house.prepare(&second),
            house.world.get("one?biome=tv"),
            async {
                tokio::time::sleep(Duration::from_millis(200)).await;
                house.world.post("/v1/login-test", &login).await
            },
        )
    };
    let (_, played, tried) = tokio::time::timeout(Duration::from_secs(30), all)
        .await
        .expect("nobody waits forever");
    same(&played.body, &film, "the film");
    let tried = tried.json();
    // A changed login is tested on a connection of its own, or not at all while each has work.
    let no_place = "Every connection of this account is in use. Try again in a moment.";
    assert!(
        tried["ok"] == true || (changed && tried["message"] == no_place),
        "plan {plan}: {tried}"
    );
    let ahead = house.world.provider.asks("STAT", "one-");
    assert!(ahead > 0, "plan {plan}: the check ahead got its turn");
    let (peak, refused) = (
        house.door.peak.load(SeqCst),
        house.door.refused.load(SeqCst),
    );
    assert!(peak <= plan, "plan {plan}: {peak} connections at once");
    assert_eq!(refused, 0, "plan {plan}");
}

#[tokio::test(flavor = "multi_thread")]
async fn one_connection_is_shared_by_all_who_want_it_at_once() {
    let plans = [1, 2, 3, 4, 5].map(|plan| tokio::spawn(all_at_once(plan, false)));
    for plan in plans {
        plan.await.expect("this plan");
    }
}

/// The changed login names a port where a server takes the connection and never says a word: the test has the one
/// place of the plan until it gives up on that server.
#[tokio::test(flavor = "multi_thread")]
async fn a_film_on_a_plan_of_one_plays_whole_while_a_changed_login_is_tested_at_a_silent_server() {
    let house = House::new(1, false).await;
    let film = house.film(60);
    let silent = TcpListener::bind("127.0.0.1:0").expect("a free port");
    let mut login = house.login();
    login["port"] = silent.local_addr().expect("its address").port().into();
    let (played, tried) = tokio::join!(
        async {
            // The test has the place by now.
            tokio::time::sleep(Duration::from_millis(300)).await;
            house.world.get("one?biome=tv").await
        },
        house.world.post("/v1/login-test", &login)
    );
    same(&played.body, &film, "the film");
    assert_eq!(tried.json()["ok"], false, "{}", tried.json());
    let (peak, refused) = (
        house.door.peak.load(SeqCst),
        house.door.refused.load(SeqCst),
    );
    assert_eq!((peak, refused), (1, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_login_is_tested_within_the_plan_that_all_the_others_share() {
    let plans = [1, 2, 3, 4, 5].map(|plan| tokio::spawn(all_at_once(plan, true)));
    for plan in plans {
        plan.await.expect("this plan");
    }
}

/// A server that answers each connect with 502 after `delay`, and one that greets and streams a body slowly.
fn slow_502_server(delay: Duration) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
    let port = listener.local_addr().expect("its address").port();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            thread::spawn(move || {
                thread::sleep(delay);
                let _ = (&stream).write_all(b"502 too many connections\r\n");
            });
        }
    });
    port
}

fn slow_body_server() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a free port");
    let port = listener.local_addr().expect("its address").port();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            thread::spawn(move || {
                let mut out = &stream;
                if out.write_all(b"200 hello\r\n").is_err() {
                    return;
                }
                let mut line = String::new();
                if BufReader::new(&stream).read_line(&mut line).is_err() {
                    return;
                }
                if out
                    .write_all(
                        b"222 0 <login-test@kaiju.invalid>\r\n=ybegin line=128 size=2000000 name=t.bin\r\n",
                    )
                    .is_err()
                {
                    return;
                }
                let chunk = b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n";
                loop {
                    if out.write_all(chunk).is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            });
        }
    });
    port
}

/// A login test that connects or asks slowly gives up within its own time limit and frees the plan's place.
#[tokio::test(flavor = "multi_thread")]
async fn a_login_test_gives_up_within_its_own_time_limit_and_returns_the_place() {
    let slow_connect = async {
        let house = House::new(1, false).await;
        let film = house.film(60);
        let mut login = house.login();
        login["port"] = slow_502_server(Duration::from_millis(6500)).into();
        let (played, tried) = tokio::time::timeout(Duration::from_secs(22), async {
            tokio::join!(
                async {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    house.world.get("one?biome=tv").await
                },
                house.world.post("/v1/login-test", &login)
            )
        })
        .await
        .expect("slow 502 login test ends within its time limit");
        same(&played.body, &film, "the film");
        let tried = tried.json();
        assert_eq!(tried["ok"], false, "{tried}");
        assert_eq!(tried["message"], "The server did not answer in time.");
        let (peak, refused) = (
            house.door.peak.load(SeqCst),
            house.door.refused.load(SeqCst),
        );
        assert_eq!((peak, refused), (1, 0));
    };

    let slow_ask = async {
        let world = World::new().await;
        let door = Arc::<Door>::default();
        let port = door.start(world.provider.start(), 1);
        let provider = json!({"id": "one", "host": "127.0.0.1", "port": port, "tls": false,
                              "username": "", "password": "", "connections": 1});
        world
            .configure(json!({"providers": [provider], "settings": {"check_ahead": false}}))
            .await;
        let film = video(60 * PIECE);
        world.film("one", "One.mkv", &film, PIECE);
        for i in 0..60 {
            world
                .provider
                .fault(&format!("one-{i}@x"), Fault::Late(LATE));
        }
        let login = json!({"host": "127.0.0.1", "port": slow_body_server(), "tls": false,
                           "username": "", "password": ""});
        let (played, tried) = tokio::time::timeout(Duration::from_secs(22), async {
            tokio::join!(
                async {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    world.get("one?biome=tv").await
                },
                world.post("/v1/login-test", &login)
            )
        })
        .await
        .expect("slow body login test ends within its time limit");
        same(&played.body, &film, "the film");
        let tried = tried.json();
        assert_eq!(tried["ok"], false, "{tried}");
        assert_eq!(tried["message"], "The server did not answer in time.");
        let (peak, refused) = (door.peak.load(SeqCst), door.refused.load(SeqCst));
        assert_eq!((peak, refused), (1, 0));
    };

    tokio::join!(slow_connect, slow_ask);
}
