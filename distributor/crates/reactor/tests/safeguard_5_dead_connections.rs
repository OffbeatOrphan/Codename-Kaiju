//! A jump in a video never freezes, also when connections to the provider died without a sign while they had no work.

mod stream_world;

use std::time::{Duration, Instant};

use serde_json::json;
use stream_world::{Fault, Provider, World, same, video};

const PIECE: usize = 16 * 1024;
/// What one jump asks for.
const JUMP: usize = 24 * PIECE;

struct Watching {
    world: World,
    film: Vec<u8>,
}

impl Watching {
    /// A film under way over `plan` connections, all of them open.
    async fn new(plan: usize) -> Self {
        let world = World::new().await;
        world
            .configure(json!({
                "providers": [{"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                               "password": "p", "connections": plan}],
            }))
            .await;
        let film = video(40 * JUMP);
        world.film("film", "film.mkv", &film, PIECE);
        let watching = Self { world, film };
        watching.jump(0).await;
        watching.world.app.usenet.client().prewarm(plan).await;
        watching
    }

    /// Jumps to a part nothing was read of, and says how long all of it took.
    async fn jump(&self, to: usize) -> Duration {
        let from = to * JUMP;
        let started = Instant::now();
        let got = self
            .world
            .part("film", &format!("{from}-{}", from + JUMP - 1))
            .await;
        let took = started.elapsed();
        assert_eq!(got.status, 206, "jump {to} after {took:?}: {}", got.json());
        same(&got.body, &self.film[from..from + JUMP], "the jump");
        took
    }
}

/// A pause in which every connection is without work: the player plays from its full cache.
const PAUSE: Duration = Duration::from_millis(700);

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_right_after_every_idle_connection_died_does_not_freeze() {
    for plan in [1, 2, 4, 10, 20, 100] {
        let watching = Watching::new(plan).await;
        tokio::time::sleep(PAUSE).await;
        let healthy = watching.jump(10).await;
        tokio::time::sleep(PAUSE).await;
        watching.world.provider.die();
        let dead = watching.jump(20).await;
        println!("plan {plan}: healthy {healthy:?}, dead {dead:?}");
        // Half a second to know it, and a login; the rest is for a slow machine. It was 10 s.
        assert!(dead < Duration::from_millis(2500), "plan {plan}: {dead:?}");
        let peak = watching.world.provider.peak();
        assert!(peak <= plan, "plan {plan}: {peak} at once");
    }
}

/// Waits until `plan` connections that work are open.
async fn replaced(provider: &Provider, plan: usize) {
    let wait = async {
        while provider.alive() < plan {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let done = tokio::time::timeout(Duration::from_secs(25), wait).await;
    assert!(done.is_ok(), "{} of {plan} work again", provider.alive());
}

#[tokio::test(flavor = "multi_thread")]
async fn connections_that_died_are_all_replaced_although_the_provider_first_refuses() {
    let watching = Watching::new(20).await;
    let provider = &watching.world.provider;
    provider.die();
    provider.refuse(3);
    // All but the free places, which opening ahead of need leaves.
    replaced(provider, 18).await;
    assert!(provider.peak() <= 20, "{}", provider.peak());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_waits_while_the_provider_still_counts_the_dead_connections() {
    for plan in [1, 4] {
        let watching = Watching::new(plan).await;
        tokio::time::sleep(PAUSE).await;
        let provider = &watching.world.provider;
        provider.die();
        provider.refuse(plan + 2);
        let took = watching.jump(20).await;
        println!("plan {plan}, refused {} times: {took:?}", plan + 2);
        assert!(took < Duration::from_secs(5), "plan {plan}: {took:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn one_late_answer_among_many_costs_no_connection() {
    let watching = Watching::new(20).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    let logins = provider.logins();
    provider.tell_time_late_on(10, Duration::from_millis(1200));
    let took = watching.jump(20).await;
    println!("one late: {took:?}");
    assert!(took < Duration::from_millis(1100), "{took:?}");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(provider.logins(), logins, "none was taken for dead");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_that_says_goodbye_costs_a_jump_nothing_but_a_login() {
    let watching = Watching::new(20).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    provider.say_goodbye();
    let took = watching.jump(20).await;
    assert!(took < Duration::from_millis(2500), "{took:?}");
    assert!(provider.peak() <= 20, "{}", provider.peak());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_answer_on_a_busy_line_is_waited_for() {
    let watching = Watching::new(20).await;
    let provider = &watching.world.provider;
    tokio::time::sleep(PAUSE).await;
    let logins = provider.logins();
    provider.fault("film-240@x", Fault::Halting(Duration::from_secs(3)));
    let slow = watching.jump(10);
    let asked = async {
        tokio::time::sleep(PAUSE).await;
        provider.tell_time_late(Duration::from_millis(1200));
        watching.jump(20).await;
        // Until long after the late answers came, and after 2 s, when a silent one is closed.
        let until = Instant::now() + Duration::from_millis(3500);
        while Instant::now() < until {
            // A login is counted before its connection is.
            let all_open = async {
                while provider.open() != provider.logins() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            };
            let all_open = tokio::time::timeout(Duration::from_millis(300), all_open).await;
            let (open, all) = (provider.open(), provider.logins());
            assert!(all_open.is_ok(), "none was taken for dead: {open} of {all}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(provider.logins() <= logins + 2, "only in the free places");
        assert!(provider.peak() <= 20, "{}", provider.peak());
    };
    tokio::join!(slow, asked);
}

#[tokio::test(flavor = "multi_thread")]
async fn connections_that_died_are_replaced_before_the_next_jump() {
    let mut all = Vec::new();
    // The plan, and what opening ahead of need opens of it: all but the free places.
    for (plan, opened) in [(4, 4), (20, 18), (100, 95)] {
        let watching = Watching::new(plan).await;
        tokio::time::sleep(PAUSE).await;
        let healthy = watching.jump(10).await;
        watching.world.provider.die();
        all.push((plan, opened, watching, healthy));
    }
    for (plan, opened, watching, healthy) in all {
        let provider = &watching.world.provider;
        // Each is asked after 10 s without work.
        replaced(provider, opened).await;
        let logins = provider.logins();
        let after = watching.jump(20).await;
        println!("plan {plan}: healthy {healthy:?}, after {after:?}");
        assert!(
            after < healthy + Duration::from_millis(400),
            "plan {plan}: {healthy:?}, then {after:?}"
        );
        assert_eq!(
            provider.logins(),
            logins,
            "plan {plan}: nothing left to open"
        );
        assert_eq!(provider.open(), opened, "plan {plan}");
        assert!(provider.peak() <= plan, "plan {plan}: {}", provider.peak());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_article_is_waited_for_and_costs_no_connection() {
    let watching = Watching::new(20).await;
    let provider = &watching.world.provider;
    for piece in 20 * 24..21 * 24 {
        provider.fault(
            &format!("film-{piece}@x"),
            Fault::Late(Duration::from_millis(1200)),
        );
    }
    tokio::time::sleep(PAUSE).await;
    let logins = provider.logins();
    let took = watching.jump(20).await;
    println!("late: {took:?}");
    assert_eq!(provider.logins(), logins, "none was taken for dead");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_does_not_freeze_when_only_the_older_connections_died() {
    let watching = Watching::new(20).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    provider.die_up_to(10);
    let took = watching.jump(20).await;
    println!("half dead: {took:?}");
    assert!(took < Duration::from_millis(2500), "{took:?}");
    assert!(provider.peak() <= 20, "{}", provider.peak());
}

/// How often the provider was asked for a piece of jump `to`.
fn pieces_asked(provider: &Provider, to: usize) -> usize {
    (to * 24..(to + 1) * 24)
        .map(|piece| provider.asks("BODY", &format!("film-{piece}@x")))
        .sum()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_moves_on_early_when_another_connection_answers() {
    for plan in [4, 10, 20, 100] {
        let watching = Watching::new(plan).await;
        tokio::time::sleep(PAUSE).await;
        let provider = &watching.world.provider;
        let logins = provider.logins();
        provider.die_up_to(plan / 2);
        let took = watching.jump(20).await;
        println!("plan {plan}, half dead: {took:?}");
        // A tenth of a second to ask elsewhere; the rest is for a slow machine. It was half a second.
        assert!(took < Duration::from_millis(400), "plan {plan}: {took:?}");
        assert!(provider.peak() <= plan, "plan {plan}: {}", provider.peak());
        // The silent ones keep their 2 s, and so their places.
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert!(provider.open() >= logins, "plan {plan}: closed too soon");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ordinary_late_answer_sends_nothing_twice() {
    let watching = Watching::new(20).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    let logins = provider.logins();
    provider.tell_time_late_on(1, Duration::from_millis(50));
    watching.jump(20).await;
    assert_eq!(pieces_asked(provider, 20), 24);
    assert_eq!(provider.logins(), logins);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_answer_is_waited_for_when_there_is_no_other_way() {
    let watching = Watching::new(4).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    let logins = provider.logins();
    provider.tell_time_late(Duration::from_millis(300));
    watching.jump(20).await;
    assert_eq!(pieces_asked(provider, 20), 24);
    assert_eq!(provider.logins(), logins, "none was taken for dead");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_login_is_tried_again_soon_but_not_over_and_over() {
    let watching = Watching::new(1).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    let logins = provider.logins();
    provider.die();
    provider.refuse(3);
    let took = watching.jump(20).await;
    println!("refused 3 times: {took:?}");
    // Half a second to know it, then pauses of 0.1, 0.2 and 0.4 s. It was 2.5 s.
    assert!(took < Duration::from_millis(1700), "{took:?}");
    assert_eq!(provider.logins(), logins + 4);

    // One that goes on refusing is not asked more often than once in 0.8 s, after the first few.
    tokio::time::sleep(PAUSE).await;
    let logins = provider.logins();
    provider.die();
    provider.refuse(1000);
    let _ = tokio::time::timeout(
        Duration::from_secs(5),
        watching.world.part("film", "11800000-11900000"),
    )
    .await;
    let tries = provider.logins() - logins;
    println!("tries in 5 s: {tries}");
    assert!((3..=9).contains(&tries), "{tries}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_few_places_of_the_plan_stay_free_for_replacing_the_dead() {
    for (plan, opened) in [
        (1, 1),
        (4, 4),
        (9, 9),
        (10, 9),
        (20, 18),
        (50, 45),
        (100, 95),
    ] {
        let watching = Watching::new(plan).await;
        let provider = &watching.world.provider;
        // More at once than all connections take.
        tokio::join!(
            watching.jump(10),
            watching.jump(12),
            watching.jump(14),
            watching.jump(16),
            watching.jump(18),
        );
        assert_eq!(provider.peak(), opened, "plan {plan}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn with_free_places_a_jump_after_every_connection_died_waits_for_no_half_second() {
    for (plan, opened) in [(10, 9), (20, 18), (100, 95)] {
        let watching = Watching::new(plan).await;
        tokio::time::sleep(PAUSE).await;
        let provider = &watching.world.provider;
        provider.die();
        let took = watching.jump(20).await;
        println!("plan {plan}, all dead, free places: {took:?}");
        // A tenth of a second and a login. It was 0.6 s.
        assert!(took < Duration::from_millis(450), "plan {plan}: {took:?}");
        // The dead ones are replaced, and the free places are free again for the next time.
        replaced(provider, opened).await;
        tokio::time::sleep(Duration::from_secs(8)).await;
        assert_eq!(provider.alive(), opened, "plan {plan}");
        assert!(provider.peak() <= plan, "plan {plan}: {}", provider.peak());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jump_does_not_pile_onto_the_one_connection_that_still_works() {
    let watching = Watching::new(20).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    let logins = provider.logins();
    provider.die_up_to(17);
    let took = watching.jump(20).await;
    println!("all but one dead: {took:?}");
    assert!(took < Duration::from_millis(450), "{took:?}");
    assert_eq!(provider.logins(), logins + 2, "the free places are used");
    tokio::time::sleep(Duration::from_secs(9)).await;
    assert_eq!(provider.alive(), 18, "the free places are given back");
    assert!(provider.peak() <= 20, "{}", provider.peak());
}

#[tokio::test(flavor = "multi_thread")]
async fn one_late_answer_does_not_slow_the_next_jumps() {
    let watching = Watching::new(20).await;
    let provider = &watching.world.provider;
    provider.tell_time_late_on(1, Duration::from_millis(1200));
    for to in [20, 22, 24] {
        tokio::time::sleep(PAUSE).await;
        let took = watching.jump(to).await;
        println!("late again and again: {took:?}");
        assert!(took < Duration::from_millis(400), "jump {to}: {took:?}");
        tokio::time::sleep(Duration::from_millis(1300)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_login_that_hangs_after_a_refusal_holds_back_no_other() {
    let watching = Watching::new(4).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    let logins = provider.logins();
    provider.die();
    // All four places are asked for at once and refused. The one tried after that gets no answer.
    provider.refuse(4);
    provider.fell(&[logins + 5]);
    let took = watching.jump(20).await;
    println!("the login after the refusal hangs: {took:?}");
    assert!(took < Duration::from_millis(2500), "{took:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn free_places_are_given_back_when_the_others_were_only_late() {
    let watching = Watching::new(20).await;
    tokio::time::sleep(PAUSE).await;
    let provider = &watching.world.provider;
    let logins = provider.logins();
    provider.tell_time_late(Duration::from_millis(300));
    watching.jump(20).await;
    provider.tell_time_late(Duration::ZERO);
    assert_eq!(provider.logins(), logins + 2, "the free places are used");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(provider.open(), 20, "and no late one is closed");
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert_eq!(provider.open(), 18, "they are free for the next time");
    assert_eq!(provider.logins(), logins + 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_login_that_hangs_in_a_free_place_holds_up_no_jump() {
    for (plan, places) in [(10, 1), (20, 2)] {
        let watching = Watching::new(plan).await;
        tokio::time::sleep(PAUSE).await;
        let provider = &watching.world.provider;
        let logins = provider.logins();
        provider.die();
        // The dead still have all places but the free ones, and a new connection there gets no answer either.
        let hang: Vec<_> = (logins + 1..=logins + places).collect();
        provider.fell(&hang);
        let took = watching.jump(20).await;
        println!("plan {plan}, the login in the free place hangs: {took:?}");
        // A tenth of a second, half a second for the login, and one more. It was 3 s.
        assert!(took < Duration::from_millis(2000), "plan {plan}: {took:?}");
    }
}
