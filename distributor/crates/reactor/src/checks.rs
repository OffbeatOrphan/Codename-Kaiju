//! The copies whose pieces are checked ahead, and what is known of each: one check for a copy, whoever wants it, the app
//! for the copy that would play (`/v1/check/{fileId}`) or an open film. [`check_ahead::run`] does the asking.

use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use infinidysk_core::FileMeta;
use serde::{Deserialize, Serialize};
use tokio::runtime::Handle;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::catalog::HELD;
use crate::check_ahead::{self, AT_ONCE, Known, Pieces};
use crate::config::background_connections;
use crate::prepare;
use crate::state::AppState;
use crate::stream;
use crate::types::{ApiError, ArchiveKind, CatalogFile, MAX_BODY_BYTES, Release, read_json};

/// The most runs of missing pieces one log line names.
const MOST_PLACES: usize = 50;
/// How often a press looks whether connections are free: a small part of the way to any provider.
const LOOK_AGAIN: Duration = Duration::from_millis(2);

/// The pieces a file lists.
pub struct Listed {
    /// Message-IDs, in file order.
    ids: Vec<String>,
    /// Those known to be missing or corrupt.
    pub missing: Vec<usize>,
    /// How many each part of the video has.
    parts: Vec<usize>,
}

impl Listed {
    #[must_use]
    pub fn of(meta: &FileMeta) -> Self {
        let (mut ids, mut missing, mut parts) = (Vec::new(), Vec::new(), Vec::new());
        for list in meta.segment_lists() {
            let first = ids.len();
            let known = list.missing.iter().chain(&list.corrupt);
            missing.extend(known.filter_map(|&i| Some(first + usize::try_from(i).ok()?)));
            ids.extend(list.items.iter().map(|piece| piece.id.clone()));
            parts.push(list.items.len());
        }
        Self {
            ids,
            missing,
            parts,
        }
    }

    /// Two lists of the same pieces have the same print.
    fn print(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.ids.hash(&mut hasher);
        hasher.finish()
    }
}

/// A copy whose pieces are checked, or could be.
pub struct Checked {
    pub id: String,
    pub pieces: Pieces,
    print: u64,
    parts: Vec<usize>,
    kind: ArchiveKind,
}

/// One turn of a copy's check.
#[derive(Clone)]
struct Run {
    /// Cancelled when nobody wants it any more.
    stop: CancellationToken,
    /// Cancelled once it has ended.
    over: CancellationToken,
}

#[allow(clippy::struct_excessive_bools, reason = "each is a fact of its own")]
struct Entry {
    copy: Arc<Checked>,
    release: Release,
    /// The pieces its Gate found.
    gate: usize,
    /// The app wants the check: this is the copy that would play.
    asked_for: bool,
    films: usize,
    viewers: usize,
    /// The app ended the check and nobody pressed since: a film closed a moment ago does not go on with it.
    ended: bool,
    /// A viewer watched one of `films`: one only the app looked at begins no check and holds up nobody.
    viewed: bool,
    /// Its check has not found every piece yet.
    asking: bool,
    run: Option<Run>,
    /// What is known of it is not kept.
    forgotten: bool,
}

impl Entry {
    const fn is_wanted(&self) -> bool {
        self.asked_for || self.films > 0 && self.viewed && !self.ended
    }

    fn is_watched(&self) -> bool {
        self.films > 0 && self.viewed && self.copy.pieces.is_pressed()
    }
}

/// What is known of a copy nobody has open.
struct Kept {
    id: String,
    print: u64,
    known: Vec<Known>,
    release: Release,
    gate: usize,
}

#[derive(Default)]
struct Copies {
    open: HashMap<String, Entry>,
    /// The newest first.
    kept: VecDeque<Kept>,
}

impl Copies {
    /// The entry of this very copy: another one can have its name when it was prepared anew.
    fn of(&mut self, copy: &Arc<Checked>) -> Option<&mut Entry> {
        let entry = self.open.get_mut(&copy.id)?;
        Arc::ptr_eq(&entry.copy, copy).then_some(entry)
    }

    /// The file's entry, made from what is kept when it has none.
    fn open(&mut self, file: &CatalogFile, listed: Listed) -> &mut Entry {
        let (id, print) = (&file.prepared.file_id, listed.print());
        if self.open.get(id).is_some_and(|e| e.copy.print != print)
            && let Some(old) = self.open.remove(id)
            && let Some(run) = old.run
        {
            run.stop.cancel();
        }
        let kept = &mut self.kept;
        self.open.entry(id.clone()).or_insert_with(|| {
            let pieces = Pieces::new(listed.ids, listed.missing);
            let at = kept.iter().position(|k| k.id == *id && k.print == print);
            let known = at.and_then(|at| kept.remove(at));
            let (release, gate) = known.map_or_else(Default::default, |kept| {
                pieces.recall(&kept.known);
                (kept.release, kept.gate)
            });
            Entry {
                copy: Arc::new(Checked {
                    id: id.clone(),
                    pieces,
                    print,
                    parts: listed.parts,
                    kind: file.prepared.archive_kind,
                }),
                release,
                gate,
                asked_for: false,
                films: 0,
                viewers: 0,
                ended: false,
                viewed: false,
                asking: false,
                run: None,
                forgotten: false,
            }
        })
    }

    fn keep(&mut self, kept: Kept) {
        self.kept.retain(|k| k.id != kept.id);
        self.kept.push_front(kept);
        self.kept.truncate(HELD);
    }

    /// Starts or stops the copy's check, as it is wanted, and lets go of a copy nobody has open.
    fn settle(&mut self, app: &AppState, id: &str) {
        let Some(entry) = self.open.get_mut(id) else {
            return;
        };
        match &entry.run {
            // One being stopped sees at its end that it is wanted again.
            Some(_) if entry.is_wanted() => {}
            Some(run) => run.stop.cancel(),
            None if entry.is_wanted() => {
                // Without a runtime the program is stopping.
                if let Ok(runtime) = Handle::try_current() {
                    let run = entry.begin(app);
                    runtime.spawn(attend(app.clone(), Arc::clone(&entry.copy), run));
                }
            }
            None if entry.films == 0 => {
                if let Some(entry) = self.open.remove(id)
                    && !entry.forgotten
                {
                    self.keep(Kept {
                        id: id.to_owned(),
                        print: entry.copy.print,
                        known: entry.copy.pieces.to_keep(),
                        release: entry.release,
                        gate: entry.gate,
                    });
                }
            }
            None => {}
        }
    }
}

impl Entry {
    fn begin(&mut self, app: &AppState) -> Run {
        let run = Run {
            stop: app.stop.child_token(),
            over: CancellationToken::new(),
        };
        self.asking = true;
        self.run = Some(run.clone());
        run
    }
}

/// How the check of a copy may ask now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pace {
    pub at_once: usize,
    /// Every question goes behind all others.
    pub behind: bool,
    /// It asks nothing, for a viewer waits for the first bytes of another copy.
    pub held: bool,
}

/// What the check of a copy found, as the log and `DELETE /v1/check/{fileId}` say it.
#[derive(Serialize)]
pub struct Findings {
    copy: String,
    kind: ArchiveKind,
    of: usize,
    /// The pieces of each part of the video: `59x240 12`.
    parts: String,
    missing: usize,
    /// The missing ones: `5-7 30`.
    at: String,
    /// So many of them were known when the viewer pressed, or are without a press.
    before_press: usize,
    pressed: bool,
    /// So many got no answer yet.
    left: usize,
    gate: usize,
}

#[derive(Default)]
pub struct Checks {
    copies: Mutex<Copies>,
    /// The questions of all checks that have no answer yet.
    under_way: watch::Sender<usize>,
    /// How often a viewer pressed: a copy's stream or its Prepare, whichever copy that was.
    presses: watch::Sender<u64>,
}

/// So many of the questions under way are one check's.
pub(crate) struct UnderWay<'a>(&'a watch::Sender<usize>, usize);

impl UnderWay<'_> {
    pub fn set(&mut self, now: usize) {
        let before = std::mem::replace(&mut self.1, now);
        if before != now {
            self.0.send_modify(|all| *all = *all - before + now);
        }
    }
}

impl Drop for UnderWay<'_> {
    fn drop(&mut self) {
        self.set(0);
    }
}

impl Checks {
    fn copies(&self) -> MutexGuard<'_, Copies> {
        self.copies.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) const fn under_way(&self) -> UnderWay<'_> {
        UnderWay(&self.under_way, 0)
    }

    /// A viewer pressed: every check lets go of its questions under way, and asks them again later.
    pub(crate) fn press(&self) {
        self.presses.send_modify(|count| *count += 1);
    }

    pub(crate) fn presses(&self) -> watch::Receiver<u64> {
        self.presses.subscribe()
    }

    /// After a press: until enough connections have answered the many questions sent before it, one way to the provider
    /// and back. With one on every connection the film's first bytes would have to log in on a new one, which takes
    /// several.
    pub(crate) async fn give_way(&self, app: &AppState, copy: &Checked) {
        if copy.pieces.is_waited_for() {
            let late = Duration::from_secs_f64(app.config().settings.retry_late_sec);
            self.enough_free(app, late).await;
        }
    }

    /// Until few questions are under way, or many connections have none. A slow answer holds up its own connection alone,
    /// so not all are waited for: as many as a film's start needs, or half of the few there are.
    pub(crate) async fn enough_free(&self, app: &AppState, late: Duration) {
        let free = async {
            loop {
                let (open, idle) = app.usenet.client().open_and_idle();
                if *self.under_way.borrow() <= AT_ONCE
                    || idle >= prepare::SPARE.min(open.div_ceil(2))
                {
                    return;
                }
                tokio::time::sleep(LOOK_AGAIN).await;
            }
        };
        let _ = tokio::time::timeout(late, free).await;
    }

    /// A new config was taken: `check_ahead` may be on or off now.
    pub fn configure(&self) {
        for entry in self.copies().open.values() {
            entry.copy.pieces.wake();
        }
    }

    /// The app wants every piece of this copy checked: it is the one that would play.
    fn begin(&self, app: &AppState, file: &CatalogFile, listed: Listed, release: Release) {
        let mut copies = self.copies();
        let entry = copies.open(file, listed);
        if !release.title.is_empty() {
            entry.release = release;
        }
        if !entry.asked_for && entry.viewers == 0 {
            entry.copy.pieces.forget_press();
        }
        (entry.asked_for, entry.ended, entry.forgotten) = (true, false, false);
        entry.copy.pieces.wake();
        copies.settle(app, &file.prepared.file_id);
        drop(copies);
    }

    /// Ends what [`Self::begin`] began, once the answers under way have come. A film that plays goes on with it.
    async fn end(&self, app: &AppState, id: &str) -> Option<Findings> {
        let (copy, gate, stopped) = {
            let mut copies = self.copies();
            let entry = copies.open.get_mut(id).filter(|e| e.asked_for)?;
            entry.asked_for = false;
            entry.ended = !entry.copy.pieces.is_pressed();
            let stopped = entry.run.clone().filter(|_| !entry.is_wanted());
            let (copy, gate) = (Arc::clone(&entry.copy), entry.gate);
            copies.settle(app, id);
            drop(copies);
            (copy, gate, stopped)
        };
        if let Some(run) = stopped {
            run.over.cancelled().await;
        }
        Some(findings(&copy, gate))
    }

    /// A film of the copy opens. It shares what is known of the pieces.
    pub fn film_opened(&self, app: &AppState, file: &CatalogFile, listed: Listed) -> Arc<Checked> {
        let mut copies = self.copies();
        let entry = copies.open(file, listed);
        entry.films += 1;
        let copy = Arc::clone(&entry.copy);
        copies.settle(app, &copy.id);
        drop(copies);
        copy
    }

    pub fn film_closed(&self, app: &AppState, copy: &Arc<Checked>) {
        let mut copies = self.copies();
        if let Some(entry) = copies.of(copy) {
            entry.films -= 1;
            entry.viewed &= entry.films > 0;
            copies.settle(app, &copy.id);
        }
    }

    /// A viewer waits for the copy's bytes from now on: only few questions are asked beside it, and none before the first
    /// bytes came.
    pub fn watch(&self, app: &AppState, copy: &Arc<Checked>) -> Watching {
        let mut copies = self.copies();
        if copy.pieces.press() {
            self.press();
        }
        if let Some(entry) = copies.of(copy) {
            entry.viewers += 1;
            entry.viewed = true;
            entry.ended = false;
            copies.settle(app, &copy.id);
        }
        drop(copies);
        Watching {
            app: app.clone(),
            copy: Arc::clone(copy),
        }
    }

    /// A Prepare found that these pieces are there, `gate` of them by its gate: they are not asked for again.
    pub fn found_by_gate(
        &self,
        file: &CatalogFile,
        there: &HashSet<String>,
        gate: usize,
        release: &Release,
    ) {
        let listed = Listed::of(&file.meta);
        let (id, print) = (&file.prepared.file_id, listed.print());
        let mut copies = self.copies();
        if let Some(entry) = copies.open.get_mut(id).filter(|e| e.copy.print == print) {
            for (i, piece) in listed.ids.iter().enumerate() {
                if there.contains(piece.as_str()) {
                    entry.copy.pieces.checked(i, Known::There);
                }
            }
            (entry.gate, entry.release) = (gate, release.clone());
            return;
        }
        let known = listed.ids.iter().map(|piece| {
            if there.contains(piece.as_str()) {
                Known::There
            } else {
                Known::Open
            }
        });
        let known = known.collect();
        copies.keep(Kept {
            id: id.clone(),
            print,
            known,
            release: release.clone(),
            gate,
        });
    }

    /// Whether a check that the app began still asks: it needs more connections than stay open for a film's start.
    pub(crate) fn is_asking(&self, app: &AppState) -> bool {
        app.config().settings.check_ahead
            && (self.copies().open.values()).any(|e| e.asked_for && e.asking)
    }

    /// How many connections carry the checks before a press: playback's, less what a plan of 4 to 13, or of 26, keeps free of what
    /// nobody waits for. More questions than they carry would stand in line, and go out only after a press.
    pub(crate) fn connections(app: &AppState) -> usize {
        let free_for_them = background_connections(&app.config().providers);
        app.usenet.client().playback_most().min(free_for_them)
    }

    /// How the copy's check may ask now. Before a press all checks together ask as many at once as `check_ahead_inflight`
    /// says, but no more than their [`connections`](Self::connections) carry; once a viewer watches it is [`AT_ONCE`].
    pub(crate) fn pace(&self, app: &AppState, copy: &Arc<Checked>) -> Pace {
        let mut copies = self.copies();
        let watched = copies.open.values().any(Entry::is_watched);
        let waited_for =
            (copies.open.values()).any(|e| e.viewers > 0 && e.copy.pieces.is_waited_for());
        let many = |e: &Entry| e.asked_for && e.asking && !e.copy.pieces.is_pressed();
        let sharing = copies.open.values().filter(|e| many(e)).count();
        let Some(asked_for) = copies.of(copy).map(|e| e.asked_for) else {
            return Pace {
                at_once: 0,
                behind: true,
                held: false,
            };
        };
        drop(copies);
        let behind = asked_for && !copy.pieces.is_pressed();
        let held = behind && waited_for;
        let at_once = if !copy.pieces.may_ask(asked_for) {
            0
        } else if behind && !watched {
            let config = app.config();
            let set = &config.settings;
            let carried = Self::connections(app) * set.stat_inflight;
            (carried.min(set.check_ahead_inflight) / sharing.max(1)).max(1)
        } else {
            AT_ONCE
        };
        Pace {
            at_once: if held { 0 } else { at_once },
            behind,
            held,
        }
    }

    /// The copy's check asks no more: it is done, or stopped. Writes its line in the log.
    pub(crate) fn finished(&self, copy: &Arc<Checked>, ended: &str, took: Duration) {
        let mut copies = self.copies();
        let Some(entry) = copies.of(copy) else {
            return;
        };
        entry.asking = false;
        let (release, gate) = (entry.release.clone(), entry.gate);
        drop(copies);
        let found = findings(copy, gate);
        let ok = found.missing == 0;
        let mut more = serde_json::to_value(found).unwrap_or_default();
        more["ended"] = ended.into();
        let ms = u64::try_from(took.as_millis()).unwrap_or(u64::MAX);
        prepare::step_of("forewatch", &release, ms, ok, more);
    }

    /// A turn is over. The next one, when the check is wanted again by now.
    fn over(&self, app: &AppState, copy: &Arc<Checked>, run: &Run) -> Option<Run> {
        let mut copies = self.copies();
        let next = copies.of(copy).and_then(|entry| {
            (entry.run, entry.asking) = (None, false);
            (entry.is_wanted() && !app.stop.is_cancelled()).then(|| entry.begin(app))
        });
        if next.is_none() && copies.of(copy).is_some_and(|e| !e.is_wanted()) {
            copies.settle(app, &copy.id);
        }
        drop(copies);
        run.over.cancel();
        next
    }

    /// Ends what the app began, and forgets what is known. A film that plays keeps its own.
    pub fn clear(&self, app: &AppState) {
        let mut copies = self.copies();
        copies.kept.clear();
        let ids: Vec<_> = copies.open.keys().cloned().collect();
        for id in ids {
            if let Some(entry) = copies.open.get_mut(&id) {
                entry.ended |= entry.asked_for && !entry.copy.pieces.is_pressed();
                (entry.asked_for, entry.forgotten) = (false, true);
            }
            copies.settle(app, &id);
        }
    }
}

/// A viewer's stream of a copy, as long as this lives.
pub struct Watching {
    app: AppState,
    copy: Arc<Checked>,
}

impl Drop for Watching {
    fn drop(&mut self) {
        let mut copies = self.app.checks.copies();
        if let Some(entry) = copies.of(&self.copy) {
            entry.viewers -= 1;
            if entry.viewers == 0 {
                // Its first bytes may never have come: the check does not wait for them for ever.
                entry.copy.pieces.nobody_waits();
            }
        }
    }
}

async fn attend(app: AppState, copy: Arc<Checked>, mut run: Run) {
    loop {
        check_ahead::run(&app, &copy, &run.stop).await;
        match app.checks.over(&app, &copy, &run) {
            Some(next) => run = next,
            None => return,
        }
    }
}

/// Equal numbers beside each other as one: `59x240 12`.
fn parts(sizes: &[usize]) -> String {
    let runs = sizes.chunk_by(|a, b| a == b);
    let said = runs.map(|run| match run {
        [one] => one.to_string(),
        _ => format!("{}x{}", run.len(), run[0]),
    });
    said.collect::<Vec<_>>().join(" ")
}

/// Pieces beside each other as one: `5-7 30`. No more than [`MOST_PLACES`] of them, then `...`.
fn places(pieces: &[usize]) -> String {
    let mut runs = pieces.chunk_by(|a, b| a + 1 == *b);
    let mut said: Vec<_> = runs
        .by_ref()
        .take(MOST_PLACES)
        .map(|run| match run {
            [one] => one.to_string(),
            _ => format!("{}-{}", run[0], run[run.len() - 1]),
        })
        .collect();
    if runs.next().is_some() {
        said.push("...".to_owned());
    }
    said.join(" ")
}

fn findings(copy: &Checked, gate: usize) -> Findings {
    let said = copy.pieces.found();
    Findings {
        copy: copy.id.clone(),
        kind: copy.kind,
        of: copy.parts.iter().sum(),
        parts: parts(&copy.parts),
        missing: said.missing.len(),
        at: places(&said.missing),
        before_press: said.at_press.unwrap_or(said.missing.len()),
        pressed: said.at_press.is_some(),
        left: said.left,
        gate,
    }
}

#[derive(Deserialize)]
pub struct CheckRequest {
    #[serde(default)]
    release: Release,
}

/// `POST /v1/check/{fileId}`: this copy would play. Every piece of it is asked for, behind everything else. One that is
/// checked already goes on.
pub async fn post_check(
    State(app): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Result<StatusCode, ApiError> {
    let asked: CheckRequest = read_json(request, MAX_BODY_BYTES).await?;
    let file = stream::prepared_file(&app, &id).await?;
    let listed = Listed::of(&file.meta);
    app.checks.begin(&app, &file, listed, asked.release);
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /v1/check/{fileId}`: it would not play any more. What the check found.
pub async fn delete_check(
    State(app): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Findings>, ApiError> {
    let found = app.checks.end(&app, &id).await;
    found.map(Json).ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "not_checked",
            "no check of this file was begun",
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_lies_together_is_said_as_one() {
        assert_eq!(parts(&[]), "");
        assert_eq!(parts(&[40]), "40");
        assert_eq!(parts(&[240, 240, 240, 12]), "3x240 12");
        assert_eq!(places(&[]), "");
        assert_eq!(places(&[5, 6, 7, 30]), "5-7 30");
        assert_eq!(places(&[1, 3, 4]), "1 3-4");
        let apart: Vec<_> = (0..=MOST_PLACES).map(|i| i * 2).collect();
        assert!(places(&apart).ends_with(" 98 ..."));
        assert!(places(&apart[1..]).ends_with(" 100"));
    }
}
