//! Which file of an NZB is the video, and its volumes' order.

use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

use regex::{Regex, RegexBuilder};

use crate::nzb::NzbFile;
use crate::types::EpisodeHint;

const VIDEO: &[&str] = &[
    ".mkv", ".mp4", ".avi", ".m4v", ".ts", ".m2ts", ".wmv", ".webm", ".mov", ".mpg", ".mpeg",
];
/// A file with the word "sample" in its name is dropped up to this size.
const SAMPLE_BYTES: u64 = 200 << 20;

macro_rules! re {
    ($name:ident, $text:expr) => {
        static $name: LazyLock<Regex> =
            LazyLock::new(|| Regex::new($text).expect("a pattern of this file"));
    };
}
re!(QUOTED, r#""([^"]+)""#);
re!(
    BRACKETED,
    r"(?i)\[([^\[\]]+\.(?:mkv|mp4|avi|m4v|ts|m2ts|wmv|webm|mov|mpg|mpeg|rar|r\d{2,}|zip|7z))\]"
);
re!(
    BRACKETED_SNN,
    r#"(?i)\[([^\[\]]+\.[s-y]\d{2})\]\s*-\s*\[\d+/\d+\]\s*-\s*"""#
);
re!(COUNT_BEFORE, r"^\s*\[\d+/\d+\]\s*-?\s*");
re!(COUNT_AFTER, r"(?i)(?:\s+yEnc)?\s*\(\d+/\d+\)$");
re!(PART_RAR, r"(?i)^(.+)\.part(\d+)\.rar$");
re!(R_NN, r"(?i)^(.+)\.r(\d{2,3})$");
// Past `.r99` an old-style set goes on with `.s00`, and past `.s99` with `.t00`. `.z01` is a ZIP's.
re!(S_NN, r"(?i)^(.+)\.([s-y])(\d{2})$");
re!(SEVEN_NNN, r"(?i)^(.+)\.7z\.(\d{3})$");
re!(ZIP_NNN, r"(?i)^(.+)\.zip\.(\d{3})$");
re!(NUMBER, r"^(.+)\.(\d{2,3})$");
re!(RANDOM_NUMBER, r"^([a-z0-9]{16,})\.(\d{1,4})$");
re!(RANDOM, r"^[a-z0-9]{16,}(?:\.(?:\d+|7z|zip))?$");
re!(SAYS_NOTHING, r"(?i)^[a-z0-9_+=-]{8,}(?:\.\d+)?$");
re!(
    SIDE_SET,
    r"[ ._-](?:subs?|vobsubs?|subtitles?|proof|sample)(?:\.(?:7z|zip))?$"
);
re!(SAMPLE_WORD, r"(?i)(?:^|[^a-z0-9])sample(?:[^a-z0-9]|$)");
re!(EPISODE, r"(?i)(?:^|[^a-z0-9])(s\d{1,4}[ ._-]?e\d{1,3})");
re!(
    MORE_EPISODES,
    r"(?i)^(?:\d|[^a-z0-9]*(?:(?:to|and)[^a-z0-9]*)?e\d|[ ._]?-[ ._]?\d{1,3}(?:\D|$))"
);
re!(
    MARK,
    r"(?i)(?:^|[^a-z0-9])(?:s(\d{1,2})e?(\d{2,3})|(\d{1,2})x(\d{2,3}))(?:\D|$)"
);
// The four ways a name gives its episode: `S04E07` (also chained, `S04E06E07`), `4x07`, `S0407` and `Season 4 Episode 7`,
// with a year as the season too (`S2024E04`).
re!(
    SEASON_EPISODES,
    r"(?i)s0*([0-9]{1,4})((?:[ ._-]*e0*[0-9]{1,3})+)"
);
re!(ONE_OF_THEM, r"(?i)e0*([0-9]{1,3})");
re!(
    BY_X,
    r"(?i)(?:^|[^0-9])0*([0-9]{1,2})x0*([0-9]{1,3})(?:[^0-9]|$)"
);
re!(
    WITHOUT_E,
    r"(?i)(?:^|[^a-z0-9])s([0-9]{1,2})([0-9]{2,3})(?:[^0-9]|$)"
);
re!(
    SEASON_WORD,
    r"(?i)(?-u:\b)(?:season|series|s)[ ._-]*0*([0-9]{1,2})"
);
re!(
    EPISODE_WORD,
    r"(?i)(?-u:\b)(?:episode|ep|e)[ ._-]*0*([0-9]{1,3})"
);
re!(
    EXTRAS_FOLDER,
    r"(?i)^(?:extras?|bonus|featurettes?|trailers?|deleted[ ._-]scenes|behind[ ._-]the[ ._-]scenes)$"
);
// An opening or ending without its credits.
re!(
    EXTRA_MARK,
    r"(?i)(?:^|[^a-z0-9])(?:nc[ ._-]?(?:op|ed)[0-9]*|creditless)(?:[^a-z]|$)"
);

re!(ZIP, r"(?i)\.zip(?:\.\d{2,3})?$");
re!(
    INNER_ARCHIVE,
    r"(?i)\.(?:(?:rar|zip|7z|tar)(?:\.\d{2,3})?|r\d{2,3})$"
);
re!(DISC_IMAGE, r"(?i)\.(?:iso|img|bin|mdf|nrg)(?:\.\d{2,3})?$");
re!(DISC_FOLDER, r"(?i)^(?:BDMV|VIDEO_TS)$");
// What a DVD's and a Blu-ray's folders hold beside their videos.
re!(
    DISC_FILE,
    r"(?i)^(?:(?:video_ts|vts_\d\d_\d)\.(?:vob|ifo|bup)|.+\.(?:bdmv|mpls|clpi))$"
);

/// The name a subject quotes.
pub fn quoted_name(subject: &str) -> Option<&str> {
    let name = QUOTED.captures(subject)?.get(1)?.as_str();
    (!name.trim().is_empty()).then_some(name)
}

/// The file name a subject gives.
pub fn file_name(subject: &str) -> String {
    if let Some(name) = quoted_name(subject) {
        return name.to_owned();
    }
    for pattern in [&BRACKETED, &BRACKETED_SNN] {
        if let Some(name) = pattern.captures(subject).and_then(|c| c.get(1)) {
            return name.as_str().to_owned();
        }
    }
    let cut = COUNT_BEFORE.replace(subject, "");
    COUNT_AFTER.replace(cut.trim_end(), "").trim().to_owned()
}

fn ends(name: &str, with: &[&str]) -> bool {
    let name = name.to_lowercase();
    with.iter().any(|e| name.ends_with(e))
}

pub fn is_par2(name: &str) -> bool {
    ends(name, &[".par2"])
}

/// A volume past `.r99` by its name, though a season's name (`Show.S01`) ends like one.
pub fn is_snn(name: &str) -> bool {
    S_NN.is_match(name)
}

/// One word of letters and digits, with no ending that says what it is.
pub fn says_nothing(name: &str) -> bool {
    SAYS_NOTHING.is_match(name)
}

pub fn has_video_extension(name: &str) -> bool {
    ends(name, VIDEO)
}

fn samples_in(name: &str) -> usize {
    name.to_lowercase().matches("sample").count()
}

fn base(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn number(of: &regex::Captures<'_>, group: usize) -> Option<u32> {
    of.get(group)?.as_str().parse().ok()
}

/// The season and episode of each match, one's last separator being the next one's first: `1x04-1x05`.
fn pairs(pattern: &Regex, name: &str) -> Vec<(u32, u32)> {
    let (mut out, mut from) = (Vec::new(), 0);
    while let Some(c) = pattern.captures_at(name, from) {
        from = c.get(2).map_or(name.len(), |episode| episode.end());
        out.extend(number(&c, 1).zip(number(&c, 2)));
    }
    out
}

/// The episodes a name gives as `S04E07` or `4x07`: these are trusted alone.
fn marked_episodes(name: &str) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    for c in SEASON_EPISODES.captures_iter(name) {
        let all = ONE_OF_THEM.captures_iter(&c[2]);
        out.extend(all.filter_map(|e| Some((number(&c, 1)?, number(&e, 1)?))));
    }
    // `DD5.1x264` is a sound and a codec.
    let by_x = pairs(&BY_X, name).into_iter();
    out.extend(by_x.filter(|(_, e)| !matches!(e, 264 | 265)));
    out
}

/// These, or without one those given as `S0407`.
fn numbered_episodes(name: &str) -> Vec<(u32, u32)> {
    let marked = marked_episodes(name);
    if !marked.is_empty() {
        return marked;
    }
    pairs(&WITHOUT_E, name)
}

/// Every episode a path gives, by its file's own name when that says one, else with its folders.
fn episodes_of(path: &str) -> Vec<(u32, u32)> {
    let mut out = numbered_episodes(base(path));
    if out.is_empty() {
        out = numbered_episodes(path);
    }
    if out.is_empty() {
        for s in SEASON_WORD.captures_iter(path) {
            let all = EPISODE_WORD.captures_iter(path);
            out.extend(all.filter_map(|e| Some((number(&s, 1)?, number(&e, 1)?))));
        }
    }
    out
}

/// What can never be streamed, as told before the video is looked for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unreadable {
    Zip,
    Nested,
    Disc,
}

impl Unreadable {
    pub const fn why(self) -> &'static str {
        match self {
            Self::Zip => "it is a ZIP archive, which cannot be streamed",
            Self::Nested => "its archive holds another archive, which cannot be streamed",
            Self::Disc => "it is a disc image or a disc's folders, which cannot be streamed",
        }
    }
}

/// A ZIP archive, or a piece of one: `Film.zip`, `Film.zip.001`.
pub fn is_zip(name: &str) -> bool {
    ZIP.is_match(name)
}

/// An archive, or the volume of one, among the files of another.
pub fn is_inner_archive(path: &str) -> bool {
    INNER_ARCHIVE.is_match(path)
}

/// Which of the files, all of one post or archive, are of a disc: an image, or anything in a raw disc's folders. Blu-ray's
/// videos are told without their folder too, by the files beside them.
pub fn of_disc(paths: &[&str]) -> Vec<bool> {
    let blu_ray = paths.iter().any(|p| ends(p, &[".bdmv", ".mpls", ".clpi"]));
    let is = |path: &&str| {
        DISC_IMAGE.is_match(path)
            || DISC_FILE.is_match(base(path))
            || path.split(['/', '\\']).any(|f| DISC_FOLDER.is_match(f))
            || (blu_ray && ends(path, &[".m2ts"]))
    };
    paths.iter().map(is).collect()
}

/// Whether a video is an extra and no episode: in a folder of extras, or named as an opening or ending without credits.
pub fn is_extra(path: &str) -> bool {
    let mut folders = path.rsplit(['/', '\\']);
    let name = folders.next().unwrap_or(path);
    marked_episodes(path).is_empty()
        && (EXTRA_MARK.is_match(name) || folders.any(|f| EXTRAS_FOLDER.is_match(f)))
}

/// Whether a file of an archive is a video, and no clip of the release.
pub fn is_video_in_archive(path: &str, size: u64, release: &str) -> bool {
    has_video_extension(path)
        && (samples_in(path) == 0
            || (samples_in(base(path)) <= samples_in(release)
                && (!SAMPLE_WORD.is_match(base(path)) || size > SAMPLE_BYTES)))
}

fn mark(name: &str) -> Option<(u32, u32)> {
    let c = MARK.captures(name)?;
    let n = |a, b| c.get(a).or_else(|| c.get(b))?.as_str().parse().ok();
    Some((n(1, 3)?, n(2, 4)?))
}

/// The NZB's loose videos, without its samples.
pub fn videos_of<'a>(files: &'a [NzbFile], release: &str) -> Vec<&'a NzbFile> {
    let videos = files.iter().filter(|f| has_video_extension(&f.name));
    let marks: HashSet<_> = videos
        .clone()
        .filter(|f| samples_in(&f.name) == 0)
        .filter_map(|f| mark(&f.name))
        .collect();
    let archives: u64 = files
        .iter()
        .filter(|f| is_archive(&f.name))
        .fold(0_u64, |sum, f| sum.saturating_add(f.posted()));
    let largest = files.iter().map(NzbFile::posted).fold(archives, u64::max);
    videos
        .filter(|f| {
            let titled = if samples_in(release) > 0 {
                samples_in(base(&f.name)) <= samples_in(release)
            } else {
                !marks.is_empty() && mark(&f.name).is_some_and(|m| !marks.contains(&m))
            };
            samples_in(&f.name) == 0
                || (titled
                    && u128::from(f.posted()) * 3 >= u128::from(largest)
                    && (!SAMPLE_WORD.is_match(base(&f.name))
                        || f.posted() / 21 * 20 > SAMPLE_BYTES))
        })
        .collect()
}

pub fn is_archive(name: &str) -> bool {
    let name = name.to_lowercase();
    !ends(
        &name,
        &[".par2", ".nfo", ".sfv", ".txt", ".srt", ".idx", ".sub"],
    ) && (ends(&name, &[".rar", ".zip", ".7z", ".tar", ".gz", ".bz2"])
        || [&R_NN, &S_NN, &NUMBER, &RANDOM]
            .iter()
            .any(|p| p.is_match(&name)))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Naming {
    PartRar,
    Rar,
    SevenZip,
    Zip,
    Number,
}

/// A file's place in a split set.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Part {
    pub set: String,
    pub order: u32,
    pub naming: Naming,
}

/// None for a name with no part in it, as a lone `.7z`.
pub fn archive_part_of(name: &str) -> Option<Part> {
    let name = name.to_lowercase();
    let read = |pattern: &Regex, naming, plus: u32| {
        let c = pattern.captures(&name)?;
        Some(Part {
            set: c[1].to_owned(),
            order: c[2].parse::<u32>().ok()?.checked_add(plus)?,
            naming,
        })
    };
    read(&PART_RAR, Naming::PartRar, 0)
        .or_else(|| read(&R_NN, Naming::Rar, 1))
        .or_else(|| {
            let c = S_NN.captures(&name)?;
            let past = u32::from(c[2].as_bytes()[0] - b's');
            Some(Part {
                set: c[1].to_owned(),
                order: 101 + past * 100 + c[3].parse::<u32>().ok()?,
                naming: Naming::Rar,
            })
        })
        .or_else(|| {
            Some(Part {
                set: name.strip_suffix(".rar")?.to_owned(),
                order: 0,
                naming: Naming::Rar,
            })
        })
        .or_else(|| read(&SEVEN_NNN, Naming::SevenZip, 0))
        .or_else(|| read(&ZIP_NNN, Naming::Zip, 0))
        .or_else(|| read(&NUMBER, Naming::Number, 0))
        // `<hash>.1` to `<hash>.9` belong with `<hash>.10`.
        .or_else(|| read(&RANDOM_NUMBER, Naming::Number, 0))
}

/// Read beside each other: `x.part1.rar` beside `x.part1.r00` is the first volume of that old-style set.
pub fn archive_parts_of(files: &[&NzbFile]) -> Vec<Option<Part>> {
    let parts: Vec<_> = files.iter().map(|f| archive_part_of(&f.name)).collect();
    let old: HashSet<String> = parts
        .iter()
        .flatten()
        .filter(|p| p.naming == Naming::Rar && p.order > 0)
        .map(|p| p.set.clone())
        .collect();
    let beside = |(part, file): (Option<Part>, &&NzbFile)| {
        let stem = file.name.to_lowercase().trim_end_matches(".rar").to_owned();
        match part {
            Some(p) if p.naming == Naming::PartRar && old.contains(&stem) => Some(Part {
                set: stem,
                order: 0,
                naming: Naming::Rar,
            }),
            part => part,
        }
    };
    parts.into_iter().zip(files).map(beside).collect()
}

/// The name of the RAR volume at `order` in the set of the volume `name`, its number as wide.
pub fn volume_name_like(name: &str, naming: Naming, order: u32) -> Option<String> {
    if naming == Naming::PartRar {
        let c = PART_RAR.captures(name)?;
        return Some(format!("{}.part{order:0w$}.rar", &c[1], w = c[2].len()));
    }
    let digits = R_NN.captures(name).map_or(2, |c| c[2].len());
    let stem = &name[..name.rfind('.')?];
    Some(match order.checked_sub(1) {
        None => format!("{stem}.rar"),
        Some(n @ 100..=799) if digits == 2 => {
            let letter = char::from(b"stuvwxy"[(n / 100 - 1) as usize]);
            format!("{stem}.{letter}{:02}", n % 100)
        }
        Some(n) => format!("{stem}.r{n:0digits$}"),
    })
}

#[derive(Clone, Debug)]
pub struct ArchiveSet<'a> {
    /// In their names' order.
    pub files: Vec<&'a NzbFile>,
    /// Files with a random name each: whether they are one set, and in which order, their names do not say.
    pub random: bool,
}

/// The archive sets of the NZB; small subtitle, proof and sample sets are left out.
pub fn archive_sets<'a>(archives: &[&'a NzbFile]) -> Vec<ArchiveSet<'a>> {
    let mut named: BTreeMap<String, Vec<(u32, &'a NzbFile)>> = BTreeMap::new();
    for (part, file) in archive_parts_of(archives).into_iter().zip(archives) {
        let (set, order) = part.map_or_else(|| (file.name.to_lowercase(), 0), |p| (p.set, p.order));
        named.entry(set).or_default().push((order, file));
    }
    let size = |side: bool| -> u128 {
        named
            .iter()
            .filter(|(name, _)| SIDE_SET.is_match(name) == side)
            .flat_map(|(_, files)| files.iter().map(|(_, f)| u128::from(f.posted())))
            .sum()
    };
    let drop_side = size(true) * 20 < size(false);
    let (mut sets, mut lone) = (Vec::new(), Vec::new());
    for (name, mut files) in named {
        if drop_side && SIDE_SET.is_match(&name) {
            continue;
        }
        files.sort_by_key(|(order, _)| *order);
        let files: Vec<_> = files.into_iter().map(|(_, f)| f).collect();
        if files.len() == 1 && RANDOM.is_match(&name) {
            lone.extend(files);
        } else {
            sets.push(ArchiveSet {
                files,
                random: false,
            });
        }
    }
    if !lone.is_empty() {
        sets.push(ArchiveSet {
            random: lone.len() > 1,
            files: lone,
        });
    }
    sets
}

/// The asked episode, by the pattern Codename: Kaiju sends or, without one that can be read, by its numbers.
pub struct Episode {
    pattern: Regex,
    numbers: (u32, u32),
}

impl Episode {
    pub fn new(hint: &EpisodeHint) -> Self {
        let compile = |text: &str| {
            RegexBuilder::new(text)
                .case_insensitive(true)
                .size_limit(1 << 20)
                .build()
        };
        let (s, e) = (hint.season, hint.episode);
        // This engine has no look-ahead; at a pattern's end these two say the same.
        let sent = hint
            .pattern
            .as_deref()
            .map(|p| p.replace(r"(?!\d)", r"(?:\D|$)"));
        let own = format!(r"S0*{s}(?:[. _-]?E\d+|-\d{{1,2}})*(?:[. _-]?E0*{e}|-0*{e})(?:\D|$)");
        let pattern = sent
            .and_then(|p| compile(&p).ok())
            .or_else(|| compile(&own).ok())
            .unwrap_or_else(|| MARK.clone());
        Self {
            pattern,
            numbers: (s, e),
        }
    }

    pub fn is_in(&self, path: &str) -> bool {
        let own = base(path);
        let says = if numbered_episodes(own).is_empty() {
            path
        } else {
            own
        };
        self.pattern.is_match(says) || episodes_of(path).contains(&self.numbers)
    }

    /// Whether a path names an episode, and not this one.
    pub fn is_not_in(&self, path: &str) -> bool {
        !episodes_of(path).is_empty() && !self.is_in(path)
    }
}

pub trait Named {
    fn names(&self) -> Vec<&str>;
}

impl Named for ArchiveSet<'_> {
    fn names(&self) -> Vec<&str> {
        self.files.iter().map(|f| f.name.as_str()).collect()
    }
}

impl Named for &NzbFile {
    fn names(&self) -> Vec<&str> {
        vec![&self.name]
    }
}

/// Whether a name gives one episode alone: no range (`S05E12-E14`) and no chain (`S05E12E13`).
pub fn names_one_episode(path: &str) -> bool {
    let own = base(path);
    let name = if EPISODE.is_match(own) { own } else { path };
    if !EPISODE.is_match(name) {
        return episodes_of(path).len() == 1;
    }
    let mut found = EPISODE
        .captures_iter(name)
        .filter_map(|c| c.get(1))
        .filter(|m| !MORE_EPISODES.is_match(&name[m.end()..]));
    found.next().is_some() && found.next().is_none()
}

/// The choices the asked episode can come from: those named for it when each other one is an extra or named for one other
/// episode; else every one.
pub fn choices_for<'a, T: Named>(all: &'a [T], episode: Option<&Episode>) -> Vec<&'a T> {
    let Some(episode) = episode else {
        return all.iter().collect();
    };
    let (wanted, others): (Vec<&T>, Vec<&T>) = all
        .iter()
        .partition(|c| c.names().iter().any(|n| episode.is_in(n)));
    let another = |c: &&T| (c.names().iter()).all(|n| names_one_episode(n) || is_extra(n));
    if !wanted.is_empty() && others.iter().all(another) {
        wanted
    } else {
        all.iter().collect()
    }
}

/// The asked episode's one of `(name, size)`: the largest named for it; a video that is no extra and whose name says no
/// episode when it is the only one but for extras. None: the episode is not there. Without an episode, the largest that is no
/// extra, else the largest.
pub fn pick_video(videos: &[(&str, u64)], episode: Option<&Episode>) -> Option<usize> {
    let largest = |of: &dyn Fn(&str) -> bool| {
        let fit = videos.iter().enumerate().filter(|(_, (name, _))| of(name));
        fit.max_by_key(|(i, (_, size))| (*size, std::cmp::Reverse(*i)))
            .map(|(i, _)| i)
    };
    let Some(episode) = episode else {
        return largest(&|name| !is_extra(name)).or_else(|| largest(&|_| true));
    };
    largest(&|name| episode.is_in(name)).or_else(|| {
        // Beside other episodes, one without a number is what came with them: a recap, a gag reel.
        let mut own = (videos.iter().enumerate()).filter(|(_, (name, _))| !is_extra(name));
        let (at, (name, _)) = own.next()?;
        (own.next().is_none() && episodes_of(name).is_empty()).then_some(at)
    })
}

/// What a video's first bytes say it is: its type, none when they say nothing.
pub fn sniff(head: &[u8]) -> Option<&'static str> {
    let at = |i: usize, is: &[u8]| head.get(i..).is_some_and(|h| h.starts_with(is));
    if at(0, &[0x1a, 0x45, 0xdf, 0xa3]) {
        Some("video/x-matroska")
    } else if at(4, b"ftyp") || at(4, b"moov") || at(4, b"mdat") {
        Some("video/mp4")
    } else if [b"wide", b"free", b"skip"].iter().any(|a| at(4, *a)) {
        // An older QuickTime film may begin with room it left free.
        Some("video/mp4")
    } else if at(0, b"RIFF") && at(8, b"AVI ") {
        Some("video/x-msvideo")
    } else if at(0, &[0x30, 0x26, 0xb2, 0x75]) {
        Some("video/x-ms-wmv")
    } else if at(0, &[0, 0, 1, 0xba]) || at(0, &[0, 0, 1, 0xb3]) {
        Some("video/mpeg")
    } else if (at(0, b"G") && at(188, b"G")) || (at(4, b"G") && at(196, b"G")) {
        Some("video/mp2t")
    } else {
        None
    }
}

/// The type its name gives, else its first bytes.
pub fn mime(name: &str, head: &[u8]) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or_default().to_lowercase();
    match ext.as_str() {
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "wmv" => "video/x-ms-wmv",
        "ts" | "m2ts" => "video/mp2t",
        "mpg" | "mpeg" => "video/mpeg",
        _ => sniff(head).unwrap_or("application/octet-stream"),
    }
}
