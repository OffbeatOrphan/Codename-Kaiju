//! Sends a prepared file to a player, through the memory and disk caches.

use std::collections::HashMap;
use std::future::poll_fn;
use std::io::{self, SeekFrom};
use std::ops::Range;
use std::path::{Path as FilePath, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::BytesMut;
use futures_util::StreamExt;
use infinidysk_core::crypt::{BLOCK, Chain, Chains};
use infinidysk_core::{FileMeta, media};
use infinidysk_nntp::Expect;
use infinidysk_stream::{
    Budget, Cache, CacheConfig, DiskConfig, Filler, Gaps, Layout, Segment, SegmentReader,
};
use serde::Deserialize;
use tokio::io::AsyncSeek;
use tokio::sync::Notify;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::check_ahead::Known;
use crate::checks::{Checked, Listed, Watching};
use crate::http_range;
use crate::prepare;
use crate::state::{AppState, Dirs, ensure_private_dir};
use crate::types::{
    ApiError, CacheCaps, CatalogFile, ClearRequest, ClearScope, Cleared, Config, Limits,
    MAX_BODY_BYTES, read_json,
};

/// Decoded bytes one stream fetches before the player asks for them.
const READ_AHEAD_BYTES: u64 = 64 << 20;
/// The most every stream together holds that way.
const READ_AHEAD_TOTAL: usize = 128 << 20;
/// The most streams players have open of one film. One more ends the oldest.
const MAX_STREAMS_PER_FILE: usize = 6;
/// A player closes one answer and asks for the next: its film counts as open this long after the last one.
const LINGER: Duration = Duration::from_secs(30);
/// How often the film's row of `/v1/live` is written.
const SHOW_EVERY: Duration = Duration::from_secs(1);
/// The disk cache's folder under `-cache`, with a number after it: each clearing starts the next one.
const FOLDER: &str = "articles-";

fn lock<T>(of: &Mutex<T>) -> MutexGuard<'_, T> {
    of.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The caches and the streams under way.
pub struct Streams {
    /// `-cache`.
    dir: PathBuf,
    cache: Arc<Cache>,
    read_ahead: Budget,
    /// Held while the caches change: by a new config or a clearing, never both.
    caps: tokio::sync::Mutex<Caps>,
    under_way: Arc<Mutex<UnderWay>>,
    films: Mutex<HashMap<String, Arc<Film>>>,
}

struct Caps {
    now: CacheCaps,
    /// The number of the disk cache's folder. None: the disk cache is off.
    folder: Option<u64>,
}

impl Streams {
    #[must_use]
    pub fn new(dirs: &Dirs) -> Self {
        // The disk cache starts with the first config, which nothing can be streamed before.
        let now = CacheCaps {
            disk_bytes: 0,
            ..CacheCaps::default()
        };
        Self {
            dir: dirs.cache.clone(),
            cache: Arc::new(Cache::new(true, now.memory_bytes)),
            read_ahead: Budget::new(READ_AHEAD_TOTAL),
            caps: tokio::sync::Mutex::new(Caps { now, folder: None }),
            under_way: Arc::default(),
            films: Mutex::default(),
        }
    }

    #[must_use]
    pub const fn cache(&self) -> &Arc<Cache> {
        &self.cache
    }

    /// Whether a film is open that a viewer watches, or did until less than [`LINGER`] ago. The app's own look at a
    /// first byte plays nothing.
    pub(crate) fn is_playing(&self) -> bool {
        let films = lock(&self.films);
        films.values().any(|film| lock(&film.watched).by_viewer)
    }

    /// A new config was taken: its cache caps hold from now on. (Its limits are read as each stream starts.)
    pub async fn configure(&self, config: &Config) {
        let mut caps = self.caps.lock().await;
        let smaller = caps.folder.is_some() && config.cache.disk_bytes < caps.now.disk_bytes;
        caps.now = config.cache.clone();
        if smaller {
            // Opened anew, it goes over its files and deletes what is too much; a running one waits for its next write.
            self.cache.configure(&self.tiers(&caps.now, None)).await;
        }
        self.apply(&mut caps).await;
        drop(caps);
    }

    async fn apply(&self, caps: &mut Caps) {
        if caps.now.disk_bytes > 0 {
            let _ = ensure_private_dir(&self.dir);
        }
        caps.folder = if caps.now.disk_bytes == 0 {
            None
        } else if caps.folder.is_some() {
            caps.folder
        } else {
            Some(newest(&self.dir).await.unwrap_or(0))
        };
        self.cache
            .configure(&self.tiers(&caps.now, caps.folder))
            .await;
        wipe(&self.dir, caps.folder).await;
    }

    fn tiers(&self, caps: &CacheCaps, folder: Option<u64>) -> CacheConfig {
        CacheConfig {
            memory_enabled: caps.memory_bytes > 0,
            // Off, it keeps a size: from 0 it would grow back with another share for what is read twice.
            memory_bytes: match caps.memory_bytes {
                0 => CacheCaps::default().memory_bytes,
                bytes => bytes,
            },
            disk: folder.map(|n| DiskConfig {
                dir: self.dir.join(format!("{FOLDER}{n}")),
                max_bytes: caps.disk_bytes,
                max_age: Duration::MAX, // only its size bounds it
            }),
        }
    }

    /// Empties both caches; the bytes they held.
    async fn clear(&self) -> u64 {
        let mut caps = self.caps.lock().await;
        let memory = self.cache.stats().memory_bytes;
        let off = CacheCaps {
            memory_bytes: 0,
            disk_bytes: 0,
        };
        self.cache.configure(&self.tiers(&off, None)).await;
        let last = newest(&self.dir).await;
        let disk = wipe(&self.dir, None).await;
        // A write still under way lands in the old folder, never among the new files. `apply` deletes it again.
        caps.folder = (caps.now.disk_bytes > 0).then(|| last.map_or(0, |n| n + 1));
        self.apply(&mut caps).await;
        drop(caps);
        memory + disk
    }

    /// The file's film, opened when no one plays it now. None: its catalog entry makes no sense. `watched`: for a
    /// viewer, not for the app's own look.
    fn film(&self, app: &AppState, file: &CatalogFile, watched: bool) -> Option<Viewer> {
        let id = &file.prepared.file_id;
        let mut films = lock(&self.films);
        let known = films.get(id).filter(|film| film.meta == file.meta);
        let film = if let Some(film) = known {
            Arc::clone(film)
        } else {
            let film = Arc::new(Film::open(app, file)?);
            films.insert(id.clone(), Arc::clone(&film));
            tokio::spawn(attend(app.clone(), Arc::clone(&film)));
            film
        };
        lock(&film.watched).by_viewer |= watched;
        let watching = watched.then(|| app.checks.watch(app, &film.copy));
        let viewer = Viewer::new(film, watching);
        drop(films);
        Some(viewer)
    }

    /// Lets a film go that nobody has watched for [`LINGER`]. True when it is gone, or another has its place.
    fn let_go(&self, app: &AppState, film: &Arc<Film>) -> bool {
        let mut films = lock(&self.films);
        if !films.get(&film.id).is_some_and(|f| Arc::ptr_eq(f, film)) {
            return true;
        }
        let over = {
            let watched = lock(&film.watched);
            watched.streams == 0 && watched.last.elapsed() >= LINGER
        };
        if over {
            films.remove(&film.id);
            app.live.remove(&film.id);
        }
        drop(films);
        over
    }
}

/// The numbers of the disk cache's folders under `dir`.
fn folders(dir: &FilePath) -> Vec<(u64, PathBuf)> {
    let number = |entry: std::fs::DirEntry| {
        let name = entry.file_name();
        let number = name.to_str()?.strip_prefix(FOLDER)?.parse().ok()?;
        Some((number, entry.path()))
    };
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(number)
        .collect()
}

async fn newest(dir: &FilePath) -> Option<u64> {
    let dir = dir.to_owned();
    tokio::task::spawn_blocking(move || folders(&dir).into_iter().map(|(n, _)| n).max())
        .await
        .ok()?
}

/// Deletes every folder of the disk cache but `keep`, and nothing else that is in `dir`. The bytes that were in them.
async fn wipe(dir: &FilePath, keep: Option<u64>) -> u64 {
    let dir = dir.to_owned();
    let work = move || {
        let mut freed = 0;
        for (n, folder) in folders(&dir) {
            if Some(n) == keep {
                continue;
            }
            let held = size_of(&folder);
            match std::fs::remove_dir_all(&folder) {
                Ok(()) => freed += held,
                Err(e) => {
                    freed += held.saturating_sub(size_of(&folder));
                    tracing::warn!("a folder of the disk cache could not be deleted: {e}");
                }
            }
        }
        freed
    };
    tokio::task::spawn_blocking(work).await.unwrap_or(0)
}

fn size_of(folder: &FilePath) -> u64 {
    std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| match entry.metadata() {
            Ok(is) if is.is_dir() => size_of(&entry.path()),
            Ok(is) => is.len(),
            Err(_) => 0,
        })
        .sum()
}

/// Every stream that is open, the oldest first.
#[derive(Default)]
struct UnderWay {
    last: u64,
    streams: Vec<Stream>,
}

/// What the limits and a film's other streams need to know of one stream.
struct Stream {
    number: u64,
    file_id: String,
    /// None: the app itself looks at the film, for no player.
    biome: Option<String>,
    /// Asked for without a `Range`.
    whole: bool,
    open: Arc<Open>,
}

impl UnderWay {
    /// The numbers of the streams that end when `new` starts. A player that asks for a part has given up its whole-file
    /// stream; parts beside each other are normal, up to [`MAX_STREAMS_PER_FILE`].
    fn ended_by(&self, new: &Stream) -> Vec<u64> {
        if new.biome.is_none() {
            return Vec::new();
        }
        let (mut ended, mut stay) = (Vec::new(), Vec::new());
        for old in &self.streams {
            if old.file_id == new.file_id && old.biome.is_some() {
                let given_up = old.whole && !new.whole;
                if given_up { &mut ended } else { &mut stay }.push(old.number);
            }
        }
        let too_many = (stay.len() + 1).saturating_sub(MAX_STREAMS_PER_FILE);
        ended.extend(stay.drain(..too_many));
        ended
    }
}

/// One stream's place among those the limits allow.
struct Place {
    under_way: Arc<Mutex<UnderWay>>,
    number: u64,
}

impl Place {
    /// Ends the streams that `new` takes over from. None: the limits have no room for it, and nothing was ended.
    fn take(under_way: &Arc<Mutex<UnderWay>>, limits: &Limits, mut new: Stream) -> Option<Self> {
        let full = |now: usize, limit: Option<usize>| limit.is_some_and(|limit| now >= limit);
        let mut now = lock(under_way);
        let ended = now.ended_by(&new);
        let stay = || now.streams.iter().filter(|s| !ended.contains(&s.number));
        let of_biome = || stay().filter(|s| s.biome == new.biome).count();
        if full(stay().count(), limits.max_streams)
            || new.biome.is_some() && full(of_biome(), limits.max_streams_per_biome)
        {
            return None;
        }
        now.last += 1;
        let number = now.last;
        new.number = number;
        let (ended, stay) = std::mem::take(&mut now.streams)
            .into_iter()
            .partition::<Vec<_>, _>(|s| ended.contains(&s.number));
        now.streams = stay;
        now.streams.push(new);
        drop(now);
        for stream in ended {
            stream.open.end();
        }
        Some(Self {
            under_way: Arc::clone(under_way),
            number,
        })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        lock(&self.under_way)
            .streams
            .retain(|s| s.number != self.number);
    }
}

/// A stream's reader, where another request can take it away: a player that stopped reading never asks for the next
/// bytes, so its stream would not notice by itself that it was ended.
struct Open {
    ended: CancellationToken,
    /// None while it reads, and once it ended.
    reader: Mutex<Option<Reader>>,
}

impl Open {
    fn new(stop: &CancellationToken) -> Self {
        Self {
            ended: stop.child_token(),
            reader: Mutex::default(),
        }
    }

    fn end(&self) {
        // In this order: a reader put back meanwhile is either taken here or dropped by `put_back`.
        self.ended.cancel();
        drop(self.take());
    }

    fn take(&self) -> Option<Reader> {
        lock(&self.reader).take()
    }

    fn put_back(&self, reader: Reader) {
        let mut place = lock(&self.reader);
        if !self.ended.is_cancelled() {
            *place = Some(reader);
        }
    }
}

/// Bytes of the posted volumes that belong to the video, in order.
struct Span {
    /// Where they are among all such bytes: in the video itself, or in its ciphertext.
    at: u64,
    len: u64,
    /// Where they are in the [`Layout`], which holds every piece whole, archive headers too.
    laid: u64,
}

/// Where each byte of a video is.
struct Map {
    layout: Arc<Layout>,
    /// Where each piece ends in the layout.
    ends: Vec<u64>,
    spans: Vec<Span>,
    chains: Option<Chains>,
    size: u64,
}

impl Map {
    /// None: the numbers contradict each other.
    fn new(meta: &FileMeta) -> Option<Self> {
        let (mut segments, mut ends, mut spans) = (Vec::new(), Vec::new(), Vec::new());
        let (mut laid, mut at) = (0_u64, 0_u64);
        for run in meta.runs() {
            let (from, trusted) = (laid, run.segments.sizes_trusted);
            let mut offset = run.offset;
            let last = run.segments.items.len().saturating_sub(1);
            for (i, piece) in run.segments.items.iter().enumerate() {
                segments.push(Segment {
                    message_id: piece.id.clone(),
                    size: piece.size.into(),
                    expect: Some(if trusted || i < last {
                        Expect::exact(offset, piece.size)
                    } else {
                        Expect::at_least(offset, piece.size)
                    }),
                    trusted,
                });
                offset = offset.checked_add(piece.size.into())?;
                laid = laid.checked_add(piece.size.into())?;
                ends.push(laid);
            }
            let len = run.data.end.checked_sub(run.data.start)?;
            let into = run.data.start.checked_sub(run.offset)?;
            if run.data.end > offset {
                return None;
            }
            if len > 0 {
                spans.push(Span {
                    at,
                    len,
                    laid: from + into,
                });
                at = at.checked_add(len)?;
            }
        }
        let chains = match meta {
            FileMeta::Multipart(f) => match &f.crypt {
                Some(crypt) => Some(Chains::single(crypt, at).ok()?),
                None => None,
            },
            FileMeta::Sliced(f) => Some(Chains::from_slices(&f.slices).ok()?),
            FileMeta::Nzb(_) => None,
        };
        Some(Self {
            size: chains.as_ref().map_or(at, |c| c.size),
            layout: Arc::new(Layout::new(segments)),
            ends,
            spans,
            chains,
        })
    }

    fn span_at(&self, posted: u64) -> usize {
        self.spans.partition_point(|s| s.at + s.len <= posted)
    }

    fn span_of(&self, posted: u64) -> Option<&Span> {
        self.spans.get(self.span_at(posted))
    }

    /// The piece that byte `laid` of the layout is in.
    fn piece_of(&self, laid: u64) -> usize {
        self.ends.partition_point(|&end| end <= laid)
    }
}

/// A video being played, by one stream or more.
struct Film {
    id: String,
    meta: FileMeta,
    map: Map,
    /// What is known of its pieces, shared with the check before a press.
    copy: Arc<Checked>,
    gaps: Arc<Gaps>,
    /// What stands in for a missing piece.
    filler: Filler,
    watched: Mutex<Watched>,
    /// A stream began or ended.
    changed: Notify,
}

struct Watched {
    streams: usize,
    /// A viewer had one of them, not only the app for its own look at the first byte.
    by_viewer: bool,
    /// When a stream began or ended last.
    last: Instant,
}

impl Film {
    /// Counts as open in `Checks` until [`Checks::film_closed`](crate::checks::Checks::film_closed).
    fn open(app: &AppState, file: &CatalogFile) -> Option<Self> {
        let map = Map::new(&file.meta)?;
        let listed = Listed::of(&file.meta);
        let gaps = Gaps::default();
        // Up to 4 pieces in a row are filled in a container that plays on past them, else 2.
        gaps.refresh(
            listed.missing.iter().copied().collect(),
            media::is_gap_tolerant(&file.prepared.name),
        );
        Some(Self {
            id: file.prepared.file_id.clone(),
            meta: file.meta.clone(),
            map,
            copy: app.checks.film_opened(app, file, listed),
            gaps: Arc::new(gaps),
            filler: Filler::for_name(&file.prepared.name),
            watched: Mutex::new(Watched {
                streams: 0,
                by_viewer: false,
                last: Instant::now(),
            }),
            changed: Notify::new(),
        })
    }

    /// Playing found `piece` missing or damaged.
    fn hole(&self, piece: usize) {
        self.copy.pieces.hole(piece);
    }

    fn show(&self, app: &AppState) {
        let playing = lock(&self.watched).streams > 0;
        app.live.update(&self.id, |row| {
            row.playing = playing;
            self.copy.pieces.show(row);
        });
    }
}

/// Keeps the film's row of `/v1/live` true, until nobody watches it any more: its check ahead ends then too.
async fn attend(app: AppState, film: Arc<Film>) {
    let watch = async {
        while !app.streams.let_go(&app, &film) {
            film.show(&app);
            let client = Arc::clone(app.usenet.client());
            tokio::spawn(async move { client.replace_dead().await });
            tokio::select! {
                () = film.changed.notified() => {}
                () = tokio::time::sleep(SHOW_EVERY) => {}
            }
        }
    };
    tokio::select! {
        () = watch => {}
        () = app.stop.cancelled() => {}
    }
    app.checks.film_closed(&app, &film.copy);
    let by_viewer = lock(&film.watched).by_viewer;
    if by_viewer && !app.stop.is_cancelled() {
        // What it had open was left to it by the last Prepare or check, and nothing else looks at that again.
        prepare::give_back(&app);
    }
}

/// One stream of a film. The second is there for a viewer's, not for the app's own look.
struct Viewer(
    Arc<Film>,
    #[allow(dead_code, reason = "it counts while it lives")] Option<Watching>,
);

impl Viewer {
    fn new(film: Arc<Film>, watching: Option<Watching>) -> Self {
        Self::count(&film, |n| n + 1);
        Self(film, watching)
    }

    fn count(film: &Film, change: impl FnOnce(usize) -> usize) {
        let mut watched = lock(&film.watched);
        watched.streams = change(watched.streams);
        watched.last = Instant::now();
        drop(watched);
        film.changed.notify_one();
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        Self::count(&self.0, |n| n - 1);
    }
}

/// Reads part of a film.
struct Reader {
    viewer: Viewer,
    segments: SegmentReader,
    /// The video's bytes still to give.
    left: Range<u64>,
    /// The next byte to take from the spans.
    posted: u64,
    decrypting: Option<Decrypting>,
}

/// Where the reader is in one encrypted run.
struct Decrypting {
    chain: usize,
    /// None: the next block read is it.
    iv: Option<[u8; BLOCK]>,
    /// Decrypted bytes before the first one asked for.
    skip: usize,
    held: BytesMut,
    /// Where `held` begins among the posted bytes.
    from: u64,
    /// The posted bytes that are missing.
    holes: Vec<Range<u64>>,
}

impl Reader {
    fn new(app: &AppState, viewer: Viewer, part: Range<u64>) -> Self {
        let film = &viewer.0;
        let map = &film.map;
        let largest = map
            .ends
            .iter()
            .scan(0, |from, &end| Some(end - std::mem::replace(from, end)))
            .max()
            .unwrap_or(0);
        let pieces = usize::try_from(READ_AHEAD_BYTES / largest.max(1)).unwrap_or(usize::MAX);
        let told = Arc::clone(film);
        let mut segments = SegmentReader::new(
            Arc::clone(app.usenet.client()),
            Arc::clone(&map.layout),
            pieces.clamp(4, 256),
        )
        .with_cache(Arc::clone(&app.streams.cache))
        .with_budget(app.streams.read_ahead.clone())
        .with_gaps(Arc::clone(&film.gaps))
        .with_report(Arc::new(move |piece, _| told.hole(piece)))
        .with_item(&film.id);
        if matches!(film.meta, FileMeta::Nzb(_)) {
            // Only here is the layout the video itself, so its packets fall where the video's do. See `mend`.
            segments = segments.with_filler(film.filler);
        }
        if let Some(last) = part.end.checked_sub(1) {
            let last = map.chains.as_ref().map_or(last, |chains| {
                let chain = &chains.chains[chains.chain_of(last)];
                chain.at
                    + (last - chain.start + chain.skip) / BLOCK as u64 * BLOCK as u64
                    + (BLOCK as u64 - 1)
            });
            if let Some(span) = map.span_of(last) {
                let end = span.laid + (last - span.at) + 1;
                segments.set_end_bounded(end, part.end < map.size);
            }
        }
        Self {
            segments,
            posted: part.start,
            left: part,
            decrypting: None,
            viewer,
        }
    }

    /// The next bytes. None: all were given.
    async fn next(&mut self) -> io::Result<Option<Bytes>> {
        if self.left.is_empty() {
            return Ok(None);
        }
        let bytes = self.some().await?;
        self.left.start += bytes.len() as u64;
        Ok(Some(bytes))
    }

    async fn some(&mut self) -> io::Result<Bytes> {
        let most = self.left.end - self.left.start;
        if self.viewer.0.map.chains.is_some() {
            self.decrypted(most).await
        } else {
            Ok(self.taken(most).await?.0)
        }
    }

    /// At most `most` bytes from the spans, as they were posted, and the hole they are in: all of it.
    async fn taken(&mut self, most: u64) -> io::Result<(Bytes, Option<Range<u64>>)> {
        let short = || io::Error::from(io::ErrorKind::UnexpectedEof);
        let film = &self.viewer.0;
        let span = film.map.span_of(self.posted).ok_or_else(short)?;
        let into = self.posted - span.at;
        let laid = span.laid + into;
        Pin::new(&mut self.segments).start_seek(SeekFrom::Start(laid))?;
        let most = usize::try_from(most.min(span.len - into)).unwrap_or(usize::MAX);
        let bytes = poll_fn(|cx| self.segments.poll_chunk(cx, most))
            .await?
            .ok_or_else(short)?;
        let (bytes, hole) = film.mend(span, laid, bytes);
        self.posted += bytes.len() as u64;
        Ok((bytes, hole))
    }

    async fn decrypted(&mut self, most: u64) -> io::Result<Bytes> {
        const SIXTEEN: u64 = BLOCK as u64;
        let film = Arc::clone(&self.viewer.0);
        let short = || io::Error::from(io::ErrorKind::UnexpectedEof);
        let chains = film.map.chains.as_ref().ok_or_else(short)?;
        let chain = &chains.chains[chains.chain_of(self.left.start)];
        let ends = chain.at + chain.size.next_multiple_of(SIXTEEN);
        let number = chains.chain_of(self.left.start);
        let mut now = if let Some(now) = self.decrypting.take().filter(|d| d.chain == number) {
            now
        } else {
            let into = self.left.start - chain.start + chain.skip;
            let block = into / SIXTEEN;
            // Each block is decrypted with the one before it.
            self.posted = chain.at + block.saturating_sub(1) * SIXTEEN;
            Decrypting {
                chain: number,
                iv: (block == 0).then_some(chain.iv),
                skip: usize::try_from(into % SIXTEEN).unwrap_or(0),
                held: BytesMut::new(),
                from: self.posted,
                holes: Vec::new(),
            }
        };
        loop {
            if now.iv.is_none() && now.held.len() >= BLOCK {
                let mut iv = [0; BLOCK];
                iv.copy_from_slice(&now.held.split_to(BLOCK));
                now.iv = Some(iv);
                now.from += SIXTEEN;
            }
            let blocks = now.held.len() / BLOCK * BLOCK;
            if let Some(iv) = now.iv.as_mut().filter(|_| blocks > 0) {
                let mut plain = now.held.split_to(blocks);
                chains.ciphers[chain.cipher].decrypt(iv, &mut plain);
                for hole in &now.holes {
                    blank(&mut plain, now.from, hole, chain, film.filler);
                }
                now.from += blocks as u64;
                let _ = plain.split_to(std::mem::take(&mut now.skip));
                let of_chain = chain.start + (chain.size - chain.skip) - self.left.start;
                plain.truncate(usize::try_from(most.min(of_chain)).unwrap_or(usize::MAX));
                self.decrypting = Some(now);
                return Ok(plain.freeze());
            }
            let (more, hole) = self.taken(ends - self.posted).await?;
            now.held.extend_from_slice(&more);
            if let Some(hole) = hole.filter(|hole| now.holes.last() != Some(hole)) {
                now.holes.push(hole);
            }
        }
    }
}

/// Puts filler over what a hole made noise of: `plain`, decrypted from the posted bytes from `from` on. A block needs the
/// one before it, so the block after the hole is noise too.
fn blank(plain: &mut [u8], from: u64, hole: &Range<u64>, chain: &Chain, filler: Filler) {
    const SIXTEEN: u64 = BLOCK as u64;
    let first = chain.at + chain.skip;
    let start = (hole.start - (hole.start - chain.at) % SIXTEEN).max(first);
    let end = (chain.at + (hole.end - chain.at).next_multiple_of(SIXTEEN) + SIXTEEN)
        .min(chain.at + chain.size);
    let (now, until) = (start.max(from), end.min(from + plain.len() as u64));
    if now >= until {
        return;
    }
    // Made for the whole hole each time, so that its packets fall alike wherever a reader comes in.
    let filled = filler.fill(chain.start + (start - first), size(end - start));
    plain[size(now - from)..size(until - from)]
        .copy_from_slice(&filled[size(now - start)..size(until - start)]);
}

/// A length that is in memory.
fn size(n: u64) -> usize {
    usize::try_from(n).unwrap_or(usize::MAX)
}

impl Film {
    /// Notes the piece as read. When it is missing, also says which bytes of `span` are, and puts null packets there
    /// where the stream's own filler cannot: into a transport stream inside an archive. `laid` is where `bytes` are in
    /// the layout, all in one piece and in `span`.
    fn mend(&self, span: &Span, laid: u64, bytes: Bytes) -> (Bytes, Option<Range<u64>>) {
        let map = &self.map;
        let piece = map.piece_of(laid);
        let pieces = &self.copy.pieces;
        if pieces.known(piece) != Known::Missing {
            pieces.read(piece, true);
            return (bytes, None);
        }
        let from = piece.checked_sub(1).map_or(0, |i| map.ends[i]);
        let start = from.max(span.laid);
        let end = map.ends[piece].min(span.laid + span.len);
        let hole = span.at + (start - span.laid)..span.at + (end - span.laid);
        let filled = self.filler.fill(hole.start, size(end - start));
        let filled = &filled[size(laid - start)..][..bytes.len()];
        // It may have come after all: from a repair, or from a provider that was away.
        let missing = bytes.iter().all(|&b| b == 0) || bytes == filled;
        pieces.read(piece, !missing);
        if !missing {
            (bytes, None)
        } else if map.chains.is_some() {
            (bytes, Some(hole))
        } else {
            (Bytes::copy_from_slice(filled), Some(hole))
        }
    }
}

/// Why a stream cannot go on. The words of the error itself may name a server.
fn refusal(error: &io::Error) -> ApiError {
    let said = error
        .get_ref()
        .and_then(|e| e.downcast_ref::<Arc<infinidysk_nntp::Error>>());
    match said.map(AsRef::as_ref) {
        Some(infinidysk_nntp::Error::NotFound) => first_piece_missing(),
        // More is missing here than is filled.
        None if error.kind() == io::ErrorKind::Other => first_piece_missing(),
        _ => ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "provider_unavailable",
            "no provider could answer for this part of the video",
        ),
    }
}

fn first_piece_missing() -> ApiError {
    ApiError::bad_source(
        StatusCode::NOT_FOUND,
        "missing_articles",
        "the first piece asked for is on none of the providers",
    )
}

fn unknown_file() -> ApiError {
    ApiError::new(
        StatusCode::NOT_FOUND,
        "unknown_file",
        "this file is not prepared (any more)",
    )
}

#[derive(Deserialize)]
struct StreamQuery {
    biome: Option<String>,
    /// `1`: the whole file, whatever `Range` says.
    #[serde(rename = "_norange")]
    no_range: Option<String>,
}

/// `GET` and `HEAD /v1/stream/{fileId}`
pub async fn get_stream(
    State(app): State<AppState>,
    Path(file_id): Path<String>,
    request: Request,
) -> Response {
    match answer(&app, &file_id, &request.into_parts().0).await {
        Ok(answer) => answer,
        Err(refusal) => refusal.into_response(),
    }
}

/// The prepared file of this id. The catalog may have to read it from the disk.
pub(crate) async fn prepared_file(app: &AppState, id: &str) -> Result<Arc<CatalogFile>, ApiError> {
    let (files, id) = (Arc::clone(&app.files), id.to_owned());
    let file = tokio::task::spawn_blocking(move || files.file(&id)).await;
    file.ok().flatten().ok_or_else(unknown_file)
}

async fn answer(app: &AppState, file_id: &str, request: &Parts) -> Result<Response, ApiError> {
    let Query(query) = Query::<StreamQuery>::try_from_uri(&request.uri)
        .map_err(|_| ApiError::bad_request("a part of the address cannot be read"))?;
    let file = prepared_file(app, file_id).await?;
    let etag = format!("\"{file_id}\"");
    let whole = query.no_range.as_deref() == Some("1");
    let asked = |size| {
        (!whole)
            .then(|| http_range::asked(&request.headers, &etag, size))
            .flatten()
    };
    if request.method == Method::HEAD {
        let size = Map::new(&file.meta).ok_or_else(unknown_file)?.size;
        return Ok(with_headers(&file, &etag, asked(size), size, Body::empty()));
    }
    let biome = query.biome.filter(|biome| !biome.is_empty());
    let watched = biome.is_some();
    let open = Arc::new(Open::new(&app.stop));
    let stream = Stream {
        number: 0,
        file_id: file_id.to_owned(),
        biome,
        whole: whole || !request.headers.contains_key(header::RANGE),
        open: Arc::clone(&open),
    };
    let place = Place::take(&app.streams.under_way, &app.config().limits, stream)
        .ok_or_else(ApiError::busy)?;
    let viewer = app.streams.film(app, &file, watched);
    let viewer = viewer.ok_or_else(unknown_file)?;
    let film = Arc::clone(&viewer.0);
    app.checks.give_way(app, &film.copy).await;
    let size = film.map.size;
    let part = asked(size);
    let mut reader = Reader::new(app, viewer, part.clone().unwrap_or(0..size));
    let from_the_start = reader.left.start == 0;
    // Nothing is said before the first bytes are there: after that it is too late to refuse.
    let first = tokio::select! {
        biased;
        first = reader.next() => first.map_err(|e| refusal(&e))?,
        () = app.stop.cancelled() => return Err(refusal(&io::ErrorKind::Interrupted.into())),
        // Not the film's fault: the player asked anew.
        () = open.ended.cancelled() => return Err(ApiError::busy()),
    };
    let film = &reader.viewer.0;
    if from_the_start && first.is_some() {
        let piece = film.map.spans.first().map(|s| film.map.piece_of(s.laid));
        if piece.is_some_and(|i| film.copy.pieces.known(i) == Known::Missing) {
            return Err(first_piece_missing());
        }
    }
    open.put_back(reader);
    let ended = open.ended.clone();
    let rest = futures_util::stream::unfold(Some((open, place)), |state| async {
        let (open, place) = state?;
        let mut reader = open.take()?;
        match reader.next().await {
            Ok(None) => None,
            Ok(Some(bytes)) => {
                open.put_back(reader);
                Some((Ok(bytes), Some((open, place))))
            }
            Err(e) => {
                tracing::warn!("a stream stopped: {}", refusal(&e).error);
                Some((Err(e), None))
            }
        }
    });
    let body = futures_util::stream::iter(first.map(Ok))
        .chain(rest)
        .take_until(ended.cancelled_owned());
    Ok(with_headers(
        &file,
        &etag,
        part,
        size,
        Body::from_stream(body),
    ))
}

/// 206 for a part, 200 for the whole file.
fn with_headers(
    file: &CatalogFile,
    etag: &str,
    part: Option<Range<u64>>,
    size: u64,
    body: Body,
) -> Response {
    let mut headers = HeaderMap::new();
    let mut set = |name, value: &str| {
        // A name or type no header can hold is left out.
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    };
    set(header::ACCEPT_RANGES, "bytes");
    set(header::CONTENT_TYPE, &file.prepared.mime);
    set(header::ETAG, etag);
    let (status, length) = part.map_or((StatusCode::OK, size), |part| {
        let last = part.end - 1;
        set(
            header::CONTENT_RANGE,
            &format!("bytes {}-{last}/{size}", part.start),
        );
        (StatusCode::PARTIAL_CONTENT, part.end - part.start)
    });
    set(header::CONTENT_LENGTH, &length.to_string());
    (status, headers, body).into_response()
}

/// `POST /v1/cache/clear`
pub async fn post_clear(State(app): State<AppState>, request: Request) -> Response {
    let scope = match read_json::<ClearRequest>(request, MAX_BODY_BYTES).await {
        Ok(asked) => asked.scope,
        Err(refusal) => return refusal.into_response(),
    };
    if scope == ClearScope::All {
        let files = Arc::clone(&app.files);
        if tokio::task::spawn_blocking(move || files.clear())
            .await
            .is_err()
        {
            return ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "failed",
                "the prepared files could not be forgotten",
            )
            .into_response();
        }
        app.checks.clear(&app);
    }
    let freed_bytes = app.streams.clear().await;
    Json(Cleared { scope, freed_bytes }).into_response()
}
