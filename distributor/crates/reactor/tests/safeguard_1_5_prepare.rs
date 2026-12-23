//! Safeguards 1 and 5 on the built program, from its control socket to a stand-in provider: the asked episode of a season
//! pack, and what can never be streamed, refused at once. The archives are the ones 0.8.0's own tests read
//! (`tests/fixtures/archives`), or are made here.

mod stream_world;

use std::fmt::Write as _;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;

use base64::Engine as _;
use serde_json::{Value, json};
use stream_world::{Answer, Provider, read, same, video};
use tokio::io::AsyncWriteExt;
use tokio::net::UnixStream;

const PIECE: usize = 1000;
/// `isBadSource`, `sourceOnly`, `episodeOnly`.
type Reach = (bool, bool, bool);
const WHOLE: Reach = (true, false, false);
const EPISODE: Reach = (true, false, true);

/// The built program. It ends as Codename: Kaiju ends it: its stdin closes.
struct Program {
    child: Child,
    dir: tempfile::TempDir,
    provider: Arc<Provider>,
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
        // Both lines, so that nothing is written to a closed pipe.
        assert_eq!(lines.next().as_deref(), Some("ready"));
        assert!(lines.next().is_some());
        let program = Self {
            child,
            dir,
            provider,
        };
        let config = json!({
            "providers": [{"id": "a", "host": "127.0.0.1", "port": port, "tls": false, "connections": 4}],
        });
        let said = program.ask("POST", "/v1/config", &config).await;
        assert_eq!(said.status, 200, "{}", said.json());
        program
    }

    async fn ask(&self, method: &str, path: &str, body: &Value) -> Answer {
        let body = body.to_string();
        let whole = format!(
            "{method} {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let mut s = UnixStream::connect(self.dir.path().join("socket"))
            .await
            .expect("the socket");
        s.write_all(whole.as_bytes()).await.expect("sent");
        read(s).await
    }

    /// Posts the files under ids that begin with `tag`, and gives their NZB.
    fn post(&self, tag: &str, files: &[(String, Vec<u8>)]) -> String {
        let mut nzb = "<nzb>".to_owned();
        for (at, (name, data)) in files.iter().enumerate() {
            write!(nzb, "<file subject='\"{name}\" yEnc (1/9)'><segments>").expect("text");
            let posted = self.provider.post(&format!("{tag}-{at}-"), data, PIECE);
            for (i, piece) in posted.items.iter().enumerate() {
                let (bytes, number, id) = (piece.size, i + 1, &piece.id);
                write!(
                    nzb,
                    "<segment bytes='{bytes}' number='{number}'>{id}</segment>"
                )
                .expect("text");
            }
            nzb.push_str("</segments></file>");
        }
        nzb + "</nzb>"
    }

    /// Prepares the files, for season 1's `episode` or as a film.
    async fn prepare(
        &self,
        tag: &str,
        files: &[(String, Vec<u8>)],
        episode: Option<u32>,
    ) -> Answer {
        let nzb = self.post(tag, files);
        let mut asked = json!({
            "jobId": tag, "key": tag, "lane": "blocking", "release": {"title": "Show.S01"},
            "nzb": base64::engine::general_purpose::STANDARD.encode(nzb),
        });
        if let Some(e) = episode {
            let pattern =
                format!(r"S01(?:[. _-]?E\d+|-\d{{1,2}})*(?:[. _-]?E{e:02}|-{e:02})(?!\d)");
            asked["episode"] = json!({"season": 1, "episode": e, "pattern": pattern});
        }
        self.ask("POST", "/v1/prepare", &asked).await
    }

    /// The name of the video it prepared.
    async fn finds(&self, tag: &str, files: &[(String, Vec<u8>)], episode: Option<u32>) -> String {
        let said = self.prepare(tag, files, episode).await;
        assert_eq!(said.status, 200, "{tag}: {}", said.json());
        said.json()["name"].as_str().expect("a name").to_owned()
    }

    /// Why it refused, and in which words.
    async fn refuses(
        &self,
        tag: &str,
        files: &[(String, Vec<u8>)],
        episode: Option<u32>,
        want: (&str, Reach),
    ) -> String {
        let said = self.prepare(tag, files, episode).await;
        let (status, said) = (said.status, said.json());
        let on = |field: &str| said[field] == true;
        let reach = (on("isBadSource"), on("sourceOnly"), on("episodeOnly"));
        assert_eq!(
            (status, said["reason"].as_str().unwrap_or(""), reach),
            (422, want.0, want.1),
            "{tag}: {said}"
        );
        said["error"].as_str().expect("words").to_owned()
    }

    /// How many articles of `tag` the provider was asked for.
    fn asked(&self, tag: &str) -> usize {
        let of = format!("{tag}-");
        let all = self.provider.asked();
        all.iter().filter(|line| line.contains(&of)).count()
    }
}

impl Drop for Program {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

fn film(size: usize) -> Vec<u8> {
    let mut out = video(size);
    out[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]); // Matroska's first bytes
    out
}

fn named(names: &[&str], size: usize) -> Vec<(String, Vec<u8>)> {
    names
        .iter()
        .map(|n| ((*n).to_owned(), film(size)))
        .collect()
}

fn fixture(name: &str) -> Vec<u8> {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../tests/fixtures/archives");
    std::fs::read(folder.join(name)).expect("an archive of 0.8.0's tests")
}

/// Its parts `from`, posted under the names `to`.
fn set(from: &str, count: usize, to: impl Fn(usize) -> String) -> Vec<(String, Vec<u8>)> {
    let part = |n: usize| (to(n), fixture(&from.replace('#', &n.to_string())));
    (1..=count).map(part).collect()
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

/// A file of a RAR5 volume: its name, its whole size, the bytes here, whether it goes on from the volume before and into
/// the next, and its method (0: stored).
struct Entry<'a> {
    name: &'a str,
    of: usize,
    data: &'a [u8],
    before: bool,
    after: bool,
    method: usize,
}

fn stored<'a>(name: &'a str, data: &'a [u8]) -> Entry<'a> {
    Entry {
        name,
        of: data.len(),
        data,
        before: false,
        after: false,
        method: 0,
    }
}

/// Volume `at` of a RAR5 set, or a whole RAR5 with `more` false.
fn rar5(at: usize, more: bool, files: &[Entry<'_>]) -> Vec<u8> {
    let block = |content: &[u8]| {
        let sized = [vint(content.len()), content.to_vec()].concat();
        [crc32fast::hash(&sized).to_le_bytes().to_vec(), sized].concat()
    };
    let flags = usize::from(at > 0 || more) | (usize::from(at > 0) * 2);
    let mut main = [vint(1), vint(0), vint(flags)].concat();
    if at > 0 {
        main.extend(vint(at));
    }
    let mut out = [b"Rar!\x1a\x07\x01\x00".to_vec(), block(&main)].concat();
    for f in files {
        let flags = 2 | (usize::from(f.before) * 8) | (usize::from(f.after) * 16);
        let mut head = [vint(2), vint(flags)].concat();
        for n in [f.data.len(), 0, f.of, 0, f.method << 7, 0, f.name.len()] {
            head.extend(vint(n));
        }
        head.extend(f.name.bytes());
        out.extend(block(&head));
        out.extend(f.data);
    }
    out.extend(block(&[vint(5), vint(0), vint(usize::from(more))].concat()));
    out
}

fn one_rar(name: &str, files: &[Entry<'_>]) -> Vec<(String, Vec<u8>)> {
    vec![(name.to_owned(), rar5(0, false, files))]
}

// ---- Safeguard 1: the asked episode

#[tokio::test(flavor = "multi_thread")]
async fn a_pack_of_loose_videos_gives_the_asked_episode() {
    let p = Program::start().await;
    let packs: [(&str, &[&str], &str); 5] = [
        ("e", &["S.S01E03.mkv", "S.S01E04.mkv"], "S.S01E04.mkv"),
        ("x", &["S.1x03.mkv", "S.1x04.mkv"], "S.1x04.mkv"),
        ("no-e", &["S.S0103.mkv", "S.S0104.mkv"], "S.S0104.mkv"),
        ("no-e-3", &["S.S01003.mkv", "S.S01004.mkv"], "S.S01004.mkv"),
        ("extra", &["S - NCOP1.mkv", "S - 4.mkv"], "S - 4.mkv"),
    ];
    for (tag, names, want) in packs {
        assert_eq!(p.finds(tag, &named(names, 3000), Some(4)).await, want);
    }
    let random = "a8Fk2LqP9zXw3RtY7mNb.mkv";
    assert_eq!(
        p.finds("random", &named(&[random], 3000), Some(4)).await,
        random
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pack_without_the_episode_is_refused_for_it_alone_before_an_article_is_asked() {
    let p = Program::start().await;
    let packs: [(&str, &[&str]); 7] = [
        ("others", &["S.S01E01.mkv", "S.S01E02.mkv"]),
        ("no-e", &["S.S0101.mkv", "S.S0102.mkv"]),
        ("two", &["S.S01E01-E02.mkv"]),
        ("ten", &["S.S01E01-E10.mkv"]),
        ("folder", &["Extras/S - Opening.mkv"]),
        ("marks", &["S - NCOP.mkv", "S - NCED.mkv"]),
        ("beside", &["S.S01E01.mkv", "Trailers/S.mkv"]),
    ];
    for (tag, names) in packs {
        p.refuses(tag, &named(names, 3000), Some(4), ("no_episode", EPISODE))
            .await;
        assert_eq!(p.asked(tag), 0, "{tag}");
    }
    // Nor is a hole in another episode's file a reason: the pack does not have this one.
    let files = named(&["S.S01E01.mkv", "S.S01E02.mkv"], 3000);
    let nzb = p.post("hole", &files);
    let nzb = nzb.replace("<segment bytes='1000' number='2'>hole-0-1@x</segment>", "");
    let nzb = nzb.replace("<segment bytes='1000' number='2'>hole-1-1@x</segment>", "");
    let asked = json!({
        "jobId": "hole", "key": "hole", "release": {"title": "S.S01"}, "episode": {"season": 1, "episode": 4},
        "nzb": base64::engine::general_purpose::STANDARD.encode(nzb),
    });
    let said = p.ask("POST", "/v1/prepare", &asked).await.json();
    assert_eq!(
        (&said["reason"], &said["episodeOnly"], &said["sourceOnly"]),
        (&"no_episode".into(), &true.into(), &false.into())
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_of_a_whole_season_gives_the_asked_episode_or_says_it_lacks_it() {
    let p = Program::start().await;
    let bloom = set("soul-mate-bloom.7z.00#", 3, |n| format!("b.7z.00{n}"));
    let name = p.finds("bloom", &bloom, Some(3)).await;
    assert!(name.starts_with("Soul.Mate.S01E03."), "{name}");
    let none = ("no_episode", EPISODE);
    p.refuses("bloom-71", &bloom, Some(71), none).await;
    let ivy = set("star-wars-ivy.part#.rar", 6, |n| format!("i.part{n}.rar"));
    for (tag, episode, there) in [
        ("ivy-1", 1, true),
        ("ivy-4", 4, false),
        ("ivy-10", 10, true),
    ] {
        if there {
            p.finds(tag, &ivy, Some(episode)).await;
        } else {
            p.refuses(tag, &ivy, Some(episode), none).await;
        }
    }
    let extras = vec![("r.7z".to_owned(), fixture("rent-a-girlfriend-extras.7z"))];
    p.refuses("extras", &extras, Some(41), none).await;
    let (a, b) = (film(3000), film(5000));
    let beside = [stored("Extras/NCOP.mkv", &b), stored("Show/a.mkv", &a)];
    assert_eq!(
        p.finds("beside", &one_rar("s.rar", &beside), Some(4)).await,
        "a.mkv"
    );
    let numbered = [stored("Show.S0103.mkv", &b), stored("Show.S0104.mkv", &a)];
    assert_eq!(
        p.finds("no-e", &one_rar("s.rar", &numbered), Some(4)).await,
        "Show.S0104.mkv"
    );
}

/// A small volume holds the end of one episode and the start of the next.
#[tokio::test(flavor = "multi_thread")]
async fn every_episode_of_a_rar_set_is_found_wherever_it_starts() {
    let p = Program::start().await;
    let small = set("show-s01-pack.part#.rar", 7, |n| format!("s.part{n}.rar"));
    for episode in 1..=4 {
        let said = p
            .prepare(&format!("small-{episode}"), &small, Some(episode))
            .await
            .json();
        let want = format!("Show.S01E0{episode}.2160p.WEB.H265-GRP.mkv");
        assert_eq!(said["name"], want, "{said}");
    }
    // A big one too: the next episode starts `rest` bytes before its end, on either side of 128 KiB.
    let (one, two) = (film(2000), film(140_000));
    for rest in [1, 5_000, 131_071, 131_072, 131_073] {
        let volumes = [
            rar5(
                0,
                true,
                &[
                    stored("S.S01E01.mkv", &one),
                    Entry {
                        of: two.len(),
                        after: true,
                        ..stored("S.S01E02.mkv", &two[..rest])
                    },
                ],
            ),
            rar5(
                1,
                false,
                &[Entry {
                    of: two.len(),
                    before: true,
                    ..stored("S.S01E02.mkv", &two[rest..])
                }],
            ),
        ];
        let names = ["b.part1.rar", "b.part2.rar"].map(str::to_owned);
        let files: Vec<_> = names.into_iter().zip(volumes).collect();
        let said = p.prepare(&format!("big-{rest}"), &files, Some(2)).await;
        assert_eq!(said.status, 200, "{rest}: {}", said.json());
        let id = said.json()["fileId"].as_str().expect("an id").to_owned();
        let played = p
            .ask("GET", &format!("/v1/stream/{id}"), &Value::Null)
            .await;
        same(&played.body, &two, &format!("{rest}"));
    }
}

/// What follows the last file is no reason to refuse it: some posters' volumes end in bytes that are no header.
#[tokio::test(flavor = "multi_thread")]
async fn bytes_after_a_volumes_last_file_do_no_harm() {
    let p = Program::start().await;
    let film = film(5000);
    for (rest, plays) in [
        (300, true),
        (131_071, true),
        (131_072, false),
        (131_073, false),
    ] {
        let mut files = one_rar("s.rar", &[stored("Film.mkv", &film)]);
        let end = files[0].1.len() - 8;
        files[0].1.truncate(end);
        files[0].1.resize(end + rest, 0x55);
        let tag = format!("after-{rest}");
        if plays {
            assert_eq!(p.finds(&tag, &files, None).await, "Film.mkv");
        } else {
            p.refuses(&tag, &files, None, UNSUPPORTED).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pack_with_an_archive_for_each_episode_gives_the_asked_one() {
    let p = Program::start().await;
    let videos: Vec<_> = (1..=4)
        .map(|e| (format!("Show.S01E0{e}.mkv"), film(3000 + e)))
        .collect();
    let packed = |name: &dyn Fn(usize) -> String| -> Vec<(String, Vec<u8>)> {
        let one = |(i, (inside, data)): (usize, &(String, Vec<u8>))| {
            (name(i + 1), rar5(0, false, &[stored(inside, data)]))
        };
        videos.iter().enumerate().map(one).collect()
    };
    let mut by_name = packed(&|e| format!("Show.S01E0{e}.rar"));
    assert_eq!(p.finds("named", &by_name, Some(2)).await, "Show.S01E02.mkv");
    // The largest of them holds no episode.
    by_name.push(("Show.S01.Extras.7z".into(), fixture("compressed.7z")));
    let big = film(9000);
    let extras = rar5(0, false, &[stored("Extras/NCOP.mkv", &big)]);
    by_name.push(("Show.S01.Bonus.rar".into(), extras));
    assert_eq!(
        p.finds("extras", &by_name, Some(2)).await,
        "Show.S01E02.mkv"
    );
    let no_e = packed(&|e| format!("Show.S010{e}.rar"));
    assert_eq!(p.finds("no-e", &no_e, Some(2)).await, "Show.S01E02.mkv");
    // Names that say nothing: each is looked into.
    let blank = packed(&|e| format!("part-{e}-of-it.rar"));
    assert_eq!(p.finds("blank", &blank, Some(2)).await, "Show.S01E02.mkv");
    p.refuses("blank-9", &blank, Some(9), ("no_episode", EPISODE))
        .await;
}

/// The one video without a number among a season's episodes is never played for the episode the season lacks: loose, in one
/// archive, in an archive for each, and with one of the two loose and the other packed.
#[tokio::test(flavor = "multi_thread")]
async fn a_pack_without_the_episode_never_gives_its_one_unnumbered_video() {
    let p = Program::start().await;
    let none = ("no_episode", EPISODE);
    let gag = "Probe.Show.S01.Gag.Reel.mkv";
    let names = [
        "Probe.Show.S01E01.mkv",
        "Probe.Show.S01E02.mkv",
        "Probe.Show.S01E03.mkv",
        gag,
    ];
    let loose = named(&names, 3000);
    p.refuses("gag-loose", &loose, Some(9), none).await;
    assert_eq!(p.asked("gag-loose"), 0, "told by the names alone");
    assert_eq!(p.finds("gag-two", &loose, Some(2)).await, names[1]);

    let data = film(3000);
    let inside: Vec<_> = names.iter().map(|n| stored(n, &data)).collect();
    let one = one_rar("Probe.Show.S01.rar", &inside);
    p.refuses("gag-one-rar", &one, Some(9), none).await;
    assert_eq!(p.finds("gag-one-two", &one, Some(2)).await, names[1]);

    // An archive for each. The unnumbered one is the largest or the smallest: the order they are looked into.
    let each = |size: usize, rar: &dyn Fn(usize) -> String, inside: &dyn Fn(usize) -> String| {
        let big = film(size);
        let one = |i: usize| {
            let data = if i == 3 { &big } else { &data };
            (rar(i), rar5(0, false, &[stored(&inside(i), data)]))
        };
        (0..4).map(one).collect::<Vec<_>>()
    };
    let own = |i: usize| names[i].to_owned();
    let random = |i: usize| ["Tq8Zr1Lm5Vx.bin", "Tq8Zr1Lm5Vx"][i % 2].to_owned();
    let by_name = |i: usize| names[i].replace(".mkv", ".rar");
    let blank = |i: usize| format!("part-{i}-of-it.rar");
    for size in [2000, 4000] {
        for (tag, rar, inside) in [
            (
                "own",
                &by_name as &dyn Fn(usize) -> String,
                &own as &dyn Fn(usize) -> String,
            ),
            ("unnamed-inside", &by_name, &random),
            ("blank", &blank, &own),
        ] {
            let tag = format!("gag-{tag}-{size}");
            p.refuses(&tag, &each(size, rar, inside), Some(9), none)
                .await;
        }
        let tag = format!("gag-each-two-{size}");
        assert_eq!(
            p.finds(&tag, &each(size, &blank, &own), Some(2)).await,
            names[1]
        );
    }

    let mut mixed = named(&[gag], 3000);
    mixed.extend(one_rar("Probe.Show.S01E01.rar", &[stored(names[0], &data)]));
    p.refuses("gag-loose-beside", &mixed, Some(9), none).await;
    let mut mixed = named(&names[..1], 1000);
    mixed.extend(one_rar("Probe.Show.rar", &[stored(gag, &film(9000))]));
    p.refuses("gag-packed-beside", &mixed, Some(9), none).await;
}

/// Where nothing beside it names an episode, a video whose name says nothing passes as before.
#[tokio::test(flavor = "multi_thread")]
async fn a_lone_unnumbered_video_passes_beside_what_names_no_episode() {
    let p = Program::start().await;
    let (small, big) = (film(1000), film(5000));
    let random = "a8Fk2LqP9zXw3RtY7mNb.mkv";
    for (tag, other) in [("small", &small), ("big", &big)] {
        let extras = rar5(0, false, &[stored("Extras/NCOP.mkv", other)]);
        let files = vec![
            (
                "one.rar".to_owned(),
                rar5(0, false, &[stored(random, &film(3000))]),
            ),
            ("two.rar".to_owned(), extras),
        ];
        assert_eq!(
            p.finds(&format!("lone-{tag}"), &files, Some(4)).await,
            random
        );
    }
    // An archive named for the episode is trusted, whatever the name inside.
    let files: Vec<_> = (4..=5)
        .map(|e| {
            (
                format!("S.S01E0{e}.rar"),
                rar5(0, false, &[stored(random, &big)]),
            )
        })
        .collect();
    assert_eq!(p.finds("trusted", &files, Some(4)).await, random);
    let mut one = named(&["S.S01E03.mkv"], 1000);
    one.push(files[0].clone());
    assert_eq!(p.finds("trusted-one", &one, Some(4)).await, random);
}

/// `tests/unit/health-archive-sets.test.ts`: a season pack of one 7z an episode, each under a random name.
#[tokio::test(flavor = "multi_thread")]
async fn a_random_name_for_each_episodes_7z_is_looked_into() {
    let p = Program::start().await;
    let random = [
        "5baed1d96e67c3022da58e2ebe084361",
        "659589efe8ef46a95633340a18f1bdd7",
    ];
    let bloom: Vec<u8> = (1..=3)
        .flat_map(|n| fixture(&format!("soul-mate-bloom.7z.00{n}")))
        .collect();
    let files = vec![
        (random[0].to_owned(), fixture("show-s01e01.7z")),
        (random[1].to_owned(), bloom),
    ];
    let name = p.finds("random", &files, Some(5)).await;
    assert!(name.starts_with("Soul.Mate.S01E05."), "{name}");
    p.refuses("random-9", &files, Some(9), ("no_episode", EPISODE))
        .await;
    // Another one's missing article is not this one's.
    p.provider.fault("random-0-1@x", stream_world::Fault::Gone);
    let nzb_of_five = p.provider.asks("STAT", "random-0-1@x");
    assert_eq!(nzb_of_five, 0, "only the archive that holds it is checked");
}

// ---- Safeguard 5: what can never be streamed

const UNSUPPORTED: (&str, Reach) = ("unsupported_archive", WHOLE);

#[tokio::test(flavor = "multi_thread")]
async fn a_zip_is_refused_before_an_article_is_asked() {
    let p = Program::start().await;
    let zip = fixture("stored.zip");
    let cases: [(&str, &[&str]); 5] = [
        ("lone", &["Film.zip"]),
        ("upper", &["Film.ZIP"]),
        ("split", &["Film.zip.001", "Film.zip.002"]),
        ("split-one", &["Film.zip.001"]),
        ("spanned", &["Film.z01", "Film.zip"]),
    ];
    for (tag, names) in cases {
        let files: Vec<_> = names
            .iter()
            .map(|n| ((*n).to_owned(), zip.clone()))
            .collect();
        let why = p.refuses(tag, &files, None, UNSUPPORTED).await;
        assert!(why.contains("ZIP"), "{tag}: {why}");
        assert_eq!(p.asked(tag), 0, "{tag}");
    }
    // Under names that do not say it, its first bytes do.
    for (tag, names) in [
        ("random", &["5baed1d96e67c3022da58e2ebe084361"][..]),
        ("cut", &["f.001", "f.002"]),
    ] {
        let files: Vec<_> = names
            .iter()
            .map(|n| ((*n).to_owned(), zip.clone()))
            .collect();
        let why = p.refuses(tag, &files, None, UNSUPPORTED).await;
        assert!(why.contains("ZIP"), "{tag}: {why}");
    }
    // One episode's zip is that episode's alone; a small one beside the video is no matter.
    let files: Vec<_> = ["S.S01E01.zip", "S.S01E02.zip"]
        .map(|n| (n.to_owned(), zip.clone()))
        .into();
    p.refuses("pack", &files, Some(2), ("unsupported_archive", EPISODE))
        .await;
    let mut beside = named(&["Film.mkv"], 3000);
    beside.push(("Film.zip".into(), film(9000)));
    assert_eq!(p.finds("beside", &beside, None).await, "Film.mkv");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_compressed_7z_is_refused() {
    let p = Program::start().await;
    for (tag, name, episode) in [
        ("film", "compressed.7z", None),
        ("episode", "compressed.7z", Some(4)),
    ] {
        let files = vec![("f.7z".to_owned(), fixture(name))];
        let why = p.refuses(tag, &files, episode, UNSUPPORTED).await;
        assert!(why.contains("compressed"), "{tag}: {why}");
    }
    let whole = fixture("compressed.7z");
    let split: Vec<_> = whole
        .chunks(1200)
        .enumerate()
        .map(|(i, part)| (format!("f.7z.00{}", i + 1), part.to_vec()))
        .collect();
    let why = p.refuses("split", &split, None, UNSUPPORTED).await;
    assert!(why.contains("compressed"), "{why}");
    // A RAR of another episode, compressed: no episode of it plays.
    let data = film(3000);
    let packed = Entry {
        method: 3,
        ..stored("S.S01E01.mkv", &data)
    };
    let why = p
        .refuses("rar", &one_rar("s.rar", &[packed]), Some(4), UNSUPPORTED)
        .await;
    assert!(why.contains("compressed"), "{why}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_archive_in_an_archive_is_refused() {
    let p = Program::start().await;
    let data = film(3000);
    for (tag, file) in [("7z", "nested.7z"), ("rar", "rar5-nested.rar")] {
        let name = format!("f.{}", if tag == "7z" { "7z" } else { "rar" });
        for (tag, episode) in [(format!("{tag}-film"), None), (format!("{tag}-e"), Some(4))] {
            let files = vec![(name.clone(), fixture(file))];
            let why = p.refuses(&tag, &files, episode, UNSUPPORTED).await;
            assert!(why.contains("another archive"), "{tag}: {why}");
        }
    }
    for (i, inner) in [
        "a.rar",
        "a.RAR",
        "a.zip",
        "a.7z",
        "a.tar",
        "a.r00",
        "a.part1.rar",
        "a.7z.001",
        "a.zip.001",
    ]
    .into_iter()
    .enumerate()
    {
        let files = one_rar("s.rar", &[stored(inner, &data)]);
        let why = p
            .refuses(&format!("in{i}"), &files, None, UNSUPPORTED)
            .await;
        assert!(why.contains("another archive"), "{inner}: {why}");
    }
    // Its name says nothing, its first bytes do.
    for (i, inner) in ["show-s01e01.7z", "stored.zip", "rar5-stored.part1.rar"]
        .into_iter()
        .enumerate()
    {
        let inner = fixture(inner);
        let files = one_rar(
            "s.rar",
            &[stored("5baed1d96e67c3022da58e2ebe084361", &inner)],
        );
        let why = p
            .refuses(&format!("blind{i}"), &files, None, UNSUPPORTED)
            .await;
        assert!(why.contains("another archive"), "{why}");
    }
    // Beside the video in it too, however small and wherever it is: a film with its subtitles packed, or a season.
    for (i, inner) in ["in.rar", "Subs/Film.zip", "Subs.7z.001"]
        .into_iter()
        .enumerate()
    {
        for size in [0, 1, 2999, 3000, 3001] {
            let small = film(3001)[..size].to_vec();
            let inside = [stored("S.S01E04.mkv", &data), stored(inner, &small)];
            for (kind, episode) in [("film", None), ("asked", Some(4)), ("lacks", Some(5))] {
                let tag = format!("beside-{i}-{size}-{kind}");
                let why = p
                    .refuses(&tag, &one_rar("s.rar", &inside), episode, UNSUPPORTED)
                    .await;
                assert!(why.contains("another archive"), "{tag}: {why}");
            }
        }
    }
    // Beside the archive, and not in it, another one does no harm.
    let mut files = one_rar("Film.rar", &[stored("Film.mkv", &data)]);
    files.extend(one_rar("Film.Subs.rar", &[stored("Film.srt", b"1")]));
    assert_eq!(p.finds("two-archives", &files, None).await, "Film.mkv");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_disc_image_or_folder_is_refused() {
    let p = Program::start().await;
    let loose: [(&str, &[&str]); 12] = [
        ("iso", &["Film.iso"]),
        ("iso-upper", &["Film.ISO"]),
        ("img", &["Film.img"]),
        ("bin", &["Film.bin", "Film.cue"]),
        ("mdf", &["Film.mdf"]),
        ("nrg", &["Film.nrg"]),
        ("iso-cut", &["Film.iso.001", "Film.iso.002"]),
        (
            "bdmv",
            &["BDMV/STREAM/00001.m2ts", "BDMV/STREAM/00002.m2ts"],
        ),
        ("bdmv-in", &[r"Film\BDMV\STREAM\00001.m2ts"]),
        ("bdmv-flat", &["00001.m2ts", "00002.m2ts", "index.bdmv"]),
        (
            "dvd",
            &[
                "VIDEO_TS/VTS_01_1.VOB",
                "VIDEO_TS/VTS_01_2.VOB",
                "VIDEO_TS/VTS_01_0.IFO",
            ],
        ),
        (
            "dvd-flat",
            &["VIDEO_TS.IFO", "VTS_01_1.VOB", "VTS_01_2.VOB"],
        ),
    ];
    let disc = |why: &str, tag: &str| assert!(why.contains("disc"), "{tag}: {why}");
    for (tag, names) in loose {
        for (tag, episode) in [(tag.to_owned(), None), (format!("{tag}-e"), Some(4))] {
            let why = p
                .refuses(&tag, &named(names, 3000), episode, UNSUPPORTED)
                .await;
            disc(&why, &tag);
            assert_eq!(p.asked(&format!("{tag}-0")), 0, "{tag}");
        }
        // The same files in an archive.
        let data = film(3000);
        let inside: Vec<_> = names.iter().map(|n| stored(n, &data)).collect();
        let tag = format!("in-{tag}");
        let why = p
            .refuses(&tag, &one_rar("s.rar", &inside), None, UNSUPPORTED)
            .await;
        disc(&why, &tag);
    }
    // Its name says nothing, its first bytes do: loose and in an archive.
    let mut iso = vec![0; 40_000];
    iso[32_769..32_774].copy_from_slice(b"CD001");
    let random = "5baed1d96e67c3022da58e2ebe084361";
    let why = p
        .refuses("blind", &[(random.into(), iso.clone())], None, UNSUPPORTED)
        .await;
    disc(&why, "blind");
    let files = one_rar("s.rar", &[stored(random, &iso)]);
    let why = p.refuses("blind-in", &files, None, UNSUPPORTED).await;
    disc(&why, "blind-in");
    // Beside a video it is no matter, as in `tests/unit/health-disc-image.test.ts`.
    let mut files = named(&["Movie.mkv"], 3000);
    files.push(("Extras.iso".into(), film(9000)));
    assert_eq!(p.finds("beside", &files, None).await, "Movie.mkv");
    // Nor beside a larger file that no name tells.
    let mut files = named(&["film-of-it"], 9000);
    files.push(("side.bin".into(), film(3000)));
    assert_eq!(p.finds("side", &files, None).await, "film-of-it");
    assert_eq!(
        p.finds("m2ts", &named(&["Film.m2ts"], 3000), None).await,
        "Film.m2ts"
    );
}
