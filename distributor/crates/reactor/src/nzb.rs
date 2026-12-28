//! Reads an NZB's files and segments, and finds what it leaves out.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::io::Read;

use axum::http::StatusCode;
use quick_xml::Reader;
use quick_xml::events::{BytesStart, Event};

use crate::names::{
    self, ArchiveSet, Naming, Part, archive_parts_of, file_name, is_par2, quoted_name,
};
use crate::types::{ApiError, NzbHole};

/// The most an NZB may be once unpacked: a small gzip can hold a very big text.
const MAX_XML: u64 = 128 << 20;
/// The most files an NZB may list.
const MAX_FILES: usize = 50_000;
/// The most articles an NZB may list across its files.
const MAX_SEGMENTS: usize = 1_000_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NzbSegment {
    /// The Message-ID, without its angle brackets.
    pub id: String,
    /// As posted, encoded: a few percent more than the file has.
    pub bytes: u64,
    /// 0: the NZB gives none.
    pub number: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NzbFile {
    pub subject: String,
    /// The name its subject gives.
    pub name: String,
    /// In number order. Of two with one number the first is kept.
    pub segments: Vec<NzbSegment>,
    pub had_duplicate_numbers: bool,
}

impl NzbFile {
    pub fn posted(&self) -> u64 {
        self.segments
            .iter()
            .fold(0_u64, |sum, s| sum.saturating_add(s.bytes))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Nzb {
    pub files: Vec<NzbFile>,
    pub password: Option<String>,
}

fn bad(why: &str) -> ApiError {
    ApiError::bad_source(StatusCode::UNPROCESSABLE_ENTITY, "bad_nzb", why)
}

/// The NZB's text: gzipped, in zstd, or as it is.
fn unpack(raw: &[u8]) -> Result<Cow<'_, [u8]>, ApiError> {
    let mut out = Vec::new();
    let read = if raw.starts_with(&[0x1f, 0x8b]) {
        flate2::read::MultiGzDecoder::new(raw)
            .take(MAX_XML + 1)
            .read_to_end(&mut out)
    } else if raw.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        zstd::stream::read::Decoder::new(raw)
            .and_then(|z| z.take(MAX_XML + 1).read_to_end(&mut out))
    } else if raw.len() as u64 > MAX_XML {
        return Err(bad("the NZB is too large"));
    } else {
        return Ok(Cow::Borrowed(raw));
    };
    match read {
        Ok(n) if n as u64 <= MAX_XML => Ok(Cow::Owned(out)),
        Ok(_) => Err(bad("the NZB is too large")),
        Err(_) => Err(bad("the NZB does not unpack")),
    }
}

fn attribute(tag: &BytesStart<'_>, name: &[u8]) -> Option<String> {
    tag.attributes()
        .flatten()
        .find(|a| {
            let key: &[u8] = a.key.local_name().into_inner().as_ref();
            key == name
        })
        .and_then(|a| {
            a.normalized_value(quick_xml::XmlVersion::Implicit1_0)
                .ok()
                .map(Cow::into_owned)
        })
}

/// Reads an NZB. Every refusal is the NZB's own fault: `bad_nzb`.
pub fn parse(raw: &[u8]) -> Result<Nzb, ApiError> {
    enum In {
        Nothing,
        Password,
        Segment { bytes: u64, number: u32 },
    }
    let raw = unpack(raw)?;
    let text = std::str::from_utf8(&raw)
        .map_or_else(|_| encoding_rs::WINDOWS_1252.decode(&raw).0, Cow::Borrowed);
    let mut reader = Reader::from_str(&text);
    let mut nzb = Nzb::default();
    let mut file: Option<(NzbFile, HashSet<u32>)> = None;
    let (mut inside, mut words, mut root) = (In::Nothing, String::new(), false);
    let (mut files, mut segments, mut total_bytes) = (0_usize, 0_usize, 0_u64);
    let mut passwords = HashSet::new();
    loop {
        let event = reader
            .read_event()
            .map_err(|_| bad("the NZB is not whole XML"))?;
        match event {
            Event::Start(tag) => {
                words.clear();
                let name: &[u8] = tag.local_name().into_inner().as_ref();
                match name {
                    b"nzb" => root = true,
                    b"file" => {
                        if files >= MAX_FILES {
                            return Err(bad("the NZB lists too many files"));
                        }
                        files += 1;
                        let subject = attribute(&tag, b"subject").unwrap_or_default();
                        let made = NzbFile {
                            name: file_name(&subject),
                            subject,
                            ..NzbFile::default()
                        };
                        file = Some((made, HashSet::new()));
                    }
                    b"meta" => {
                        let kind = attribute(&tag, b"type").unwrap_or_default();
                        if ["password", "pass", "pwd", "password_hash"]
                            .contains(&kind.to_lowercase().as_str())
                        {
                            inside = In::Password;
                        }
                    }
                    b"segment" => {
                        let raw_bytes = attribute(&tag, b"bytes");
                        let bytes = match raw_bytes.as_deref().map(str::trim) {
                            None | Some("") => 0,
                            Some(v) => match v.parse::<u64>() {
                                Ok(n) => n,
                                Err(_) if v.bytes().all(|b| b.is_ascii_digit()) => {
                                    return Err(bad("the NZB's sizes do not add up"));
                                }
                                Err(_) => 0,
                            },
                        };
                        let number = attribute(&tag, b"number")
                            .and_then(|v| v.trim().parse::<u64>().ok())
                            .map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX));
                        inside = In::Segment { bytes, number };
                    }
                    _ => {}
                }
            }
            Event::Text(t) => words.push_str(t.as_ref()),
            Event::CData(t) => words.push_str(t.as_ref()),
            Event::GeneralRef(r) => {
                let name = AsRef::<str>::as_ref(&r).to_owned();
                if let Ok(Some(c)) = r.resolve_char_ref() {
                    words.push(c);
                } else if let Some(s) = quick_xml::escape::resolve_predefined_entity(&name) {
                    words.push_str(s);
                }
            }
            Event::End(tag) => {
                let name: &[u8] = tag.local_name().into_inner().as_ref();
                match (std::mem::replace(&mut inside, In::Nothing), name) {
                    (In::Password, b"meta") => {
                        let word = words.trim();
                        if !word.is_empty() {
                            passwords.insert(word.to_owned());
                        }
                    }
                    (In::Segment { bytes, number }, b"segment") => {
                        let id = words.trim().trim_matches(['<', '>']);
                        // What an NNTP command cannot carry is no article.
                        let sound = !id.is_empty() && id.bytes().all(|b| b.is_ascii_graphic());
                        if let Some((f, seen)) = file.as_mut().filter(|_| sound) {
                            if number > 0 && !seen.insert(number) {
                                f.had_duplicate_numbers = true;
                            } else {
                                if segments >= MAX_SEGMENTS {
                                    return Err(bad("the NZB lists too many articles"));
                                }
                                total_bytes = total_bytes
                                    .checked_add(bytes)
                                    .filter(|b| b.checked_mul(20).is_some())
                                    .ok_or_else(|| bad("the NZB's sizes do not add up"))?;
                                segments += 1;
                                f.segments.push(NzbSegment {
                                    id: id.to_owned(),
                                    bytes,
                                    number,
                                });
                            }
                        }
                    }
                    (_, b"file") => {
                        if let Some((mut f, _)) = file.take() {
                            f.segments.sort_by_key(|s| s.number);
                            nzb.files.push(f);
                        }
                    }
                    _ => {}
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !root || file.is_some() || nzb.files.iter().all(|f| f.segments.is_empty()) {
        return Err(bad("the NZB lists no article"));
    }
    // Two that differ: which one is right is not known.
    if passwords.len() == 1 {
        nzb.password = passwords.into_iter().next();
    }
    Ok(nzb)
}

/// The lowest number left out of a file; none when its numbers cannot be judged.
fn left_out(file: &NzbFile) -> Option<u32> {
    if file.had_duplicate_numbers || file.segments.first()?.number < 1 {
        return None;
    }
    (1..=u32::MAX)
        .zip(&file.segments)
        .find(|(want, s)| *want != s.number)
        .map(|(want, _)| want)
}

/// One way the NZB can hold the video: a video file, or an archive set's volumes.
pub struct Choice<'a> {
    pub files: Vec<&'a NzbFile>,
    /// Its names say what it is.
    judged: bool,
    missing_volume: Option<String>,
}

impl names::Named for Choice<'_> {
    fn names(&self) -> Vec<&str> {
        self.files.iter().map(|f| f.name.as_str()).collect()
    }
}

fn posted<'a>(files: impl IntoIterator<Item = &'a &'a NzbFile>) -> u64 {
    files
        .into_iter()
        .fold(0_u64, |sum, f| sum.saturating_add(f.posted()))
}

/// The worst hole when every choice of the asked episode's has one, and whether it is that episode's alone.
fn hole_in_every(
    all: &[Choice<'_>],
    files: &[NzbFile],
    episode: Option<&names::Episode>,
) -> Option<(NzbHole, bool)> {
    let choices = names::choices_for(all, episode);
    let known: HashSet<*const NzbFile> = all
        .iter()
        .flat_map(|c| c.files.iter().map(|f| std::ptr::from_ref(*f)))
        .collect();
    let unknown: u64 = files
        .iter()
        .filter(|f| !known.contains(&std::ptr::from_ref(*f)) && !is_par2(&f.name))
        .fold(0_u64, |sum, f| sum.saturating_add(f.posted()));
    let chosen: u64 = choices
        .iter()
        .fold(0_u64, |sum, c| sum.saturating_add(posted(&c.files)));
    if u128::from(unknown) * 2 >= u128::from(chosen) {
        return None;
    }
    let mut named: HashMap<String, usize> = HashMap::new();
    for f in files {
        *named.entry(f.name.to_lowercase()).or_default() += 1;
    }
    let mut worst: Option<NzbHole> = None;
    for choice in &choices {
        let holes: Vec<NzbHole> = if let Some(file) = &choice.missing_volume {
            vec![NzbHole {
                file: file.clone(),
                article: None,
            }]
        } else if choice.judged {
            let once = |f: &&&NzbFile| named.get(&f.name.to_lowercase()) == Some(&1);
            let hole = |f: &&NzbFile| {
                Some(NzbHole {
                    file: f.name.clone(),
                    article: Some(left_out(f)?),
                })
            };
            choice.files.iter().filter(once).filter_map(hole).collect()
        } else {
            Vec::new()
        };
        worst = Some(
            worst
                .into_iter()
                .chain(
                    holes
                        .into_iter()
                        .min_by_key(|h| h.article.unwrap_or(0))
                        .map(Some)?,
                )
                .min_by_key(|h| h.article.unwrap_or(0))?,
        );
    }
    Some((worst?, choices.len() < all.len()))
}

/// The hole in the NZB's loose videos.
pub fn hole_in_video(
    videos: &[&NzbFile],
    files: &[NzbFile],
    episode: Option<&names::Episode>,
) -> Option<(NzbHole, bool)> {
    let all: Vec<_> = videos
        .iter()
        .map(|f| Choice {
            files: vec![f],
            judged: true,
            missing_volume: None,
        })
        .collect();
    hole_in_every(&all, files, episode)
}

/// Each file's place in a RAR or 7z set, when all are named one way and no place is taken twice.
fn places_in(set: &ArchiveSet<'_>) -> Option<Vec<Part>> {
    let parts: Vec<Part> = archive_parts_of(&set.files)
        .into_iter()
        .collect::<Option<_>>()?;
    let naming = parts.first()?.naming;
    let places: HashSet<u32> = parts.iter().map(|p| p.order).collect();
    (!set.random
        && matches!(naming, Naming::PartRar | Naming::Rar | Naming::SevenZip)
        && parts.iter().all(|p| p.naming == naming)
        && places.len() == parts.len())
    .then_some(parts)
}

fn is_one_set(set: &ArchiveSet<'_>, places: Option<&[Part]>) -> bool {
    if let [lone] = set.files.as_slice()
        && !set.random
        && lone.name.to_lowercase().ends_with(".7z")
    {
        return true;
    }
    places.is_some_and(|p| p[0].naming != Naming::Rar || p.iter().any(|p| p.order == 0))
}

fn volume_size(set: &ArchiveSet<'_>) -> u64 {
    set.files.iter().map(|f| f.posted()).max().unwrap_or(0)
}

/// Volumes across candidate archive sets, keyed by `(naming, order)` and sorted by size.
struct VolumeIndex<'a>(HashMap<(Naming, u32), Vec<(u64, *const ArchiveSet<'a>)>>);

impl<'a> VolumeIndex<'a> {
    fn build(wanted: &[(&ArchiveSet<'a>, Option<&[Part]>)]) -> Self {
        let mut by_part: HashMap<(Naming, u32), Vec<(u64, *const ArchiveSet<'a>)>> = HashMap::new();
        for &(other, parts) in wanted {
            let Some(parts) = parts else {
                continue;
            };
            let ptr = std::ptr::from_ref(other);
            for (p, f) in parts.iter().zip(&other.files) {
                by_part
                    .entry((p.naming, p.order))
                    .or_default()
                    .push((f.posted(), ptr));
            }
        }
        for list in by_part.values_mut() {
            list.sort_unstable_by_key(|(size, _)| *size);
        }
        Self(by_part)
    }

    fn has_other(&self, set: &ArchiveSet<'a>, naming: Naming, want: u32, largest: u64) -> bool {
        let Some(list) = self.0.get(&(naming, want)) else {
            return false;
        };
        let me = std::ptr::from_ref(set);
        let start = list.partition_point(|(size, _)| u128::from(*size) * 2 < u128::from(largest));
        // Each set has distinct part orders (checked by `places_in`), so `me` appears at most once.
        list[start..]
            .iter()
            .take_while(|(size, _)| u128::from(*size) <= u128::from(largest) * 2)
            .take(2)
            .any(|(_, ptr)| *ptr != me)
    }
}

/// The lowest volume left out of a RAR set, by the names of those it lists. `wanted`: the sets the video can be in too,
/// where a volume posted under another name can be.
fn missing_volume<'a>(
    set: &ArchiveSet<'a>,
    places: Option<&[Part]>,
    wanted: &[(&ArchiveSet<'a>, Option<&[Part]>)],
    index: &mut Option<VolumeIndex<'a>>,
) -> Option<String> {
    let places = places?;
    let naming = places[0].naming;
    if naming == Naming::SevenZip {
        return None;
    }
    let mut volumes: Vec<(u32, &str)> = places
        .iter()
        .zip(&set.files)
        .map(|(p, f)| (p.order, f.name.as_str()))
        .filter(|(_, name)| !names::is_snn(name))
        .collect();
    volumes.sort_unstable();
    if volumes.len() < 2 {
        return None;
    }
    let old = naming == Naming::Rar;
    let first = if old { 0 } else { volumes[0].0.min(1) };
    // From `.rar` to `.r01`: the poster can have numbered it so.
    let skipped = u32::from(old && volumes[0].0 == 0 && volumes[1].0 == 2);
    let (at, want) = (0..)
        .zip(&volumes)
        .map(|(i, (order, _))| (i, first + i + if i > 0 { skipped } else { 0 }, *order))
        .find(|(_, want, order)| want != order)
        .map(|(i, want, _)| (i as usize, want))?;
    let largest = volume_size(set);
    let elsewhere = index
        .get_or_insert_with(|| VolumeIndex::build(wanted))
        .has_other(set, naming, want, largest);
    if elsewhere {
        return None;
    }
    names::volume_name_like(volumes[at.saturating_sub(1)].1, naming, want)
}

/// The hole in the archive sets the video can be in: an article of a volume, or a whole volume.
pub fn hole_in_archive(
    sets: &[ArchiveSet<'_>],
    archives: &[&NzbFile],
    files: &[NzbFile],
    episode: Option<&names::Episode>,
) -> Option<(NzbHole, bool)> {
    let archive_ptrs: HashSet<*const NzbFile> =
        archives.iter().map(|a| std::ptr::from_ref(*a)).collect();
    // A file that may be a volume under another name: any when its subject quotes none.
    let mut unknown = 0;
    for f in files {
        let quoted = quoted_name(&f.subject).is_some();
        if !quoted {
            unknown = u64::MAX;
        } else if !archive_ptrs.contains(&std::ptr::from_ref(f))
            && !is_par2(&f.name)
            && !names::has_video_extension(&f.name)
        {
            unknown = unknown.max(f.posted());
        }
    }
    let places: Vec<Option<Vec<Part>>> = sets.iter().map(places_in).collect();
    let mut choices: Vec<Choice<'_>> = sets
        .iter()
        .zip(&places)
        .map(|(s, p)| Choice {
            files: s.files.clone(),
            judged: is_one_set(s, p.as_deref()),
            missing_volume: None,
        })
        .collect();
    let wanted: Vec<(&ArchiveSet<'_>, Option<&[Part]>)> = {
        let of_episode = names::choices_for(&choices, episode);
        let chosen: HashSet<*const Choice<'_>> =
            of_episode.iter().map(|o| std::ptr::from_ref(*o)).collect();
        sets.iter()
            .zip(&places)
            .zip(&choices)
            .filter(|(_, c)| chosen.contains(&std::ptr::from_ref(*c)))
            .map(|((s, p), _)| (s, p.as_deref()))
            .collect()
    };
    let mut volume_index = None;
    for ((set, p), choice) in sets.iter().zip(&places).zip(&mut choices) {
        if unknown.saturating_mul(2) < volume_size(set) {
            choice.missing_volume = missing_volume(set, p.as_deref(), &wanted, &mut volume_index);
        }
    }
    hole_in_every(&choices, files, episode)
}
