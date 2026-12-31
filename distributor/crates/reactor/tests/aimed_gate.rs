//! Which pieces the gate asks for, and in what order: the opening, the end, one of every part, then the rest spread over
//! the whole post.

mod stream_world;

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::ops::Range;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{Value, json};
use stream_world::{Answer, Fault, World, video};

/// Not smaller, for a Prepare reads the first 256 KB one piece after the other.
const PIECE: usize = 8 * 1024;
/// The least the setting may be.
const GATE: usize = 300;
const OPENING: usize = 100;

/// A film posted in parts, and what the gate asked of it. Pieces are told by their place in the whole post.
struct Post {
    world: World,
    ids: Vec<String>,
    parts: Vec<Range<usize>>,
    asked: Value,
}

impl Post {
    /// `parts`: how many pieces each has. One connection keeps the questions in the order they were asked.
    async fn new(parts: &[usize], gate: usize, connections: usize) -> Self {
        let world = World::new().await;
        let provider = json!({"id": "one", "host": "127.0.0.1", "port": world.port(), "tls": false, "username": "u",
                              "password": "p", "connections": connections});
        let mut settings = json!({"check_ahead": false, "gate_threshold": gate});
        if connections == 1 {
            // One question at a time so pipelining never reorders answers on the single connection.
            settings["stat_inflight"] = 1.into();
        }
        world
            .configure(json!({"providers": [provider], "settings": settings}))
            .await;
        let mut film = video(parts.iter().sum::<usize>() * PIECE);
        film[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
        let (mut ids, mut places) = (Vec::new(), Vec::new());
        let mut nzb = "<nzb>".to_owned();
        for (part, pieces) in parts.iter().enumerate() {
            let from = ids.len();
            let bytes = &film[from * PIECE..(from + pieces) * PIECE];
            let posted = world.provider.post(&format!("p{part}-"), bytes, PIECE);
            let name = match parts.len() {
                1 => "Film.2024.mkv".to_owned(),
                _ => format!("Film.2024.mkv.{:03}", part + 1),
            };
            write!(
                nzb,
                "<file subject='\"{name}\" yEnc (1/{pieces})'><segments>"
            )
            .expect("text");
            for (i, piece) in posted.items.into_iter().enumerate() {
                let (bytes, number, id) = (piece.size + 30, i + 1, piece.id);
                write!(
                    nzb,
                    "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
                )
                .expect("text");
                ids.push(id);
            }
            nzb += "</segments></file>";
            places.push(from..ids.len());
        }
        nzb += "</nzb>";
        // Nobody waits for it, so no piece is asked for a second time for being late.
        let asked = json!({"jobId": "film", "key": "film", "lane": "readAhead", "release": {"title": "Film.2024"},
                           "nzb": base64::engine::general_purpose::STANDARD.encode(nzb)});
        Self {
            world,
            ids,
            parts: places,
            asked,
        }
    }

    fn gone(&self, pieces: Range<usize>) {
        for id in &self.ids[pieces] {
            self.world.provider.fault(id, Fault::Gone);
        }
    }

    async fn prepare(&self) -> Answer {
        let said = self.world.post("/v1/prepare", &self.asked);
        tokio::time::timeout(Duration::from_secs(20), said)
            .await
            .expect("an answer")
    }

    /// The pieces a gate that opened asked for, in its order; none of them twice.
    async fn asked_for(&self) -> Vec<usize> {
        let said = self.prepare().await;
        assert_eq!(said.status, 200, "{}", said.json());
        let asked = self.questions();
        let once: HashSet<_> = asked.iter().collect();
        assert_eq!(once.len(), asked.len(), "no piece is asked for twice");
        asked
    }

    fn questions(&self) -> Vec<usize> {
        let ids = self.ids.iter().enumerate();
        let places: HashMap<&str, usize> = ids.map(|(i, id)| (id.as_str(), i)).collect();
        let asked = self.world.provider.asked();
        let asked = asked.iter().filter_map(|line| line.strip_prefix("STAT "));
        asked.map(|id| places[id]).collect()
    }

    fn part_of(&self, piece: usize) -> usize {
        let holds = |part: &Range<usize>| part.contains(&piece);
        self.parts.iter().position(holds).expect("a part")
    }
}

/// The most pieces in a row that are not in `asked`, of a post of `pieces`.
fn widest_gap(asked: &[usize], pieces: usize) -> usize {
    let mut asked = asked.to_vec();
    asked.push(pieces);
    asked.sort_unstable();
    let mut next = 0;
    let gaps = asked.into_iter().map(|at| {
        let gap = at.saturating_sub(next);
        next = at + 1;
        gap
    });
    gaps.max().unwrap_or(0)
}

#[tokio::test(flavor = "multi_thread")]
async fn one_piece_missing_in_the_opening_or_at_the_end_refuses_the_copy() {
    let pieces = 1500;
    for missing in [57, 58, OPENING - 1, pieces - 1] {
        let post = Post::new(&[pieces], GATE, 20).await;
        post.gone(missing..missing + 1);
        let said = post.prepare().await;
        let bad = (422, "missing_articles".to_owned(), true);
        assert_eq!(said.reason(), bad, "piece {missing}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_piece_of_every_part_is_asked_for_however_small_the_part() {
    // The second has as many parts as there are pieces to ask for: none is left for an opening.
    for small in [240, GATE - 1] {
        let mut parts = vec![1500];
        parts.resize(1 + small, 2);
        let post = Post::new(&parts, GATE, 20).await;
        let asked = post.asked_for().await;
        assert_eq!(asked.len(), GATE);
        let seen: HashSet<usize> = asked.iter().map(|at| post.part_of(*at)).collect();
        assert_eq!(seen.len(), parts.len(), "parts asked, of {}", parts.len());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn of_more_parts_than_pieces_to_ask_for_every_other_one_is_asked() {
    let post = Post::new(&[4; 400], GATE, 20).await;
    let asked = post.asked_for().await;
    assert_eq!(asked.len(), GATE);
    assert!((0..OPENING).all(|at| asked.contains(&at)), "the opening");
    assert!(asked.contains(&1599), "the end");
    // 199 pieces are left for the 374 parts between them.
    let seen: HashSet<usize> = asked.iter().map(|at| post.part_of(*at)).collect();
    let seen: Vec<usize> = seen.into_iter().collect();
    assert_eq!(seen.len(), 25 + 199 + 1);
    assert_eq!(widest_gap(&seen, 400), 1, "parts in a row not asked");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_post_of_fewer_pieces_is_asked_for_whole() {
    for parts in [vec![250], vec![50; 5]] {
        let post = Post::new(&parts, GATE, 20).await;
        assert_eq!(post.asked_for().await.len(), 250);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn each_episode_of_a_whole_season_is_held_to_the_gates_number() {
    let mut post = Post::new(&[2400], GATE, 20).await;
    post.asked["episodes"] = 3.into();
    let asked = post.asked_for().await;
    for episode in 0..3 {
        let its = episode * 800..(episode + 1) * 800;
        let count = asked.iter().filter(|&at| its.contains(at)).count();
        assert_eq!(count, GATE, "episode {episode}");
    }
    assert!((0..OPENING).all(|at| asked.contains(&at)), "the opening");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_aimed_pieces_are_asked_for_first_and_the_rest_from_all_over_the_post() {
    let post = Post::new(&[50; 40], GATE, 1).await;
    let asked = post.asked_for().await;
    assert_eq!(asked.len(), GATE);
    let (opening, others) = asked.split_at(OPENING);
    assert!(opening.iter().copied().eq(0..OPENING), "{opening:?}");
    assert_eq!(others[0], 1999, "the end");
    // The opening holds two parts, the end is in the last.
    let (parts, rest) = others[1..].split_at(37);
    let seen: HashSet<usize> = parts.iter().map(|at| post.part_of(*at)).collect();
    assert_eq!(seen, (2..39).collect(), "one of each other part");
    let whole = widest_gap(&asked, 2000);
    assert!(whole <= 12, "162 pieces over 1,900: {whole} in a row");
    // Each quarter asked of the rest reaches everywhere by itself.
    let early = widest_gap(&[opening, &rest[..rest.len() / 4]].concat(), 2000);
    assert!(early <= 100, "{early} pieces in a row not asked at first");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_with_a_stretch_cut_out_is_refused_within_300_answers() {
    for cut in [1800..2000, 1000..1100, 1850..1950] {
        let post = Post::new(&[2000], 750, 1).await;
        post.gone(cut.clone());
        let said = post.prepare().await;
        assert_eq!(said.status, 422, "{cut:?}: {}", said.json());
        let asked = post.questions().len();
        assert!(asked <= 300, "{cut:?}: {asked} were asked");
    }
}
