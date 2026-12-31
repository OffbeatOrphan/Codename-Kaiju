//! The prepared files, kept across restarts: one file each in the `-data` folder, `<fileId>.film`. Its head (what
//! `/v1/prepared` answers) is read at the start, the rest when it is asked for. One that cannot be read is dropped: the
//! Source is prepared again.

use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use infinidysk_core::blob;
use serde::Deserialize;

use crate::state::{AppState, Dirs, ensure_private_dir};
use crate::types::{ApiError, CatalogFile, Prepared};

const MARK: &[u8; 4] = b"KJF1";
const END: &str = "film";
/// Mark, checksum of all after it, length of the head.
const FIXED: usize = 12;
const MAX_HEAD: usize = 1 << 20;
/// The files whose segments stay in memory: a big film's take some MB.
pub(crate) const HELD: usize = 16;
/// The most `.film` entries and total bytes kept on disk in `reactor-catalog/`.
pub const MAX_CATALOG_FILES: usize = 512;
pub const MAX_CATALOG_BYTES: u64 = 256 << 20;

/// What the streamer asks of the catalog. A test gives it a stand-in (`AppState::with`).
pub trait FileLookup: Send + Sync {
    fn file(&self, file_id: &str) -> Option<Arc<CatalogFile>>;
    /// Forgets every prepared file (`/v1/cache/clear`, scope `all`).
    fn clear(&self);
}

#[derive(Default)]
struct Known {
    /// The `fileId` of each key.
    ids: HashMap<String, String>,
    keys: HashMap<String, String>,
    sizes: HashMap<String, u64>,
    /// From oldest to most recently prepared or hit.
    order: VecDeque<String>,
    total_bytes: u64,
    held: VecDeque<Arc<CatalogFile>>,
}

impl Known {
    fn add(&mut self, id: &str, key: &str, bytes: u64) -> Option<String> {
        if let Some(prev) = self.sizes.remove(id) {
            self.total_bytes = self.total_bytes.saturating_sub(prev);
        }
        self.order.retain(|x| x != id);
        self.order.push_back(id.to_owned());
        self.sizes.insert(id.to_owned(), bytes);
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.keys.insert(id.to_owned(), key.to_owned());
        let old = self.ids.insert(key.to_owned(), id.to_owned());
        let old = old.filter(|old| old != id);
        if let Some(old) = &old {
            self.forget(old);
        }
        old
    }

    fn touch(&mut self, id: &str) {
        if self.keys.contains_key(id) {
            self.order.retain(|x| x != id);
            self.order.push_back(id.to_owned());
        }
    }

    fn forget(&mut self, id: &str) {
        self.held.retain(|f| f.prepared.file_id != id);
        self.order.retain(|x| x != id);
        if let Some(bytes) = self.sizes.remove(id) {
            self.total_bytes = self.total_bytes.saturating_sub(bytes);
        }
        if let Some(key) = self.keys.remove(id)
            && self.ids.get(&key).is_some_and(|now| now == id)
        {
            self.ids.remove(&key);
        }
    }

    fn evict(&mut self, max_files: usize, max_bytes: u64) -> Vec<String> {
        let cap = max_files.max(1);
        let mut evicted = Vec::new();
        while self.order.len() > cap || (self.order.len() > 1 && self.total_bytes > max_bytes) {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.forget(&oldest);
            evicted.push(oldest);
        }
        evicted
    }

    /// The file when it is in memory.
    fn find(&mut self, id: &str) -> Option<Arc<CatalogFile>> {
        let held = self.held.iter().find(|f| f.prepared.file_id == id).cloned();
        if let Some(file) = &held {
            self.touch(id);
            self.hold(file);
        }
        held
    }

    fn hold(&mut self, file: &Arc<CatalogFile>) {
        self.held
            .retain(|f| f.prepared.file_id != file.prepared.file_id);
        self.held.push_front(Arc::clone(file));
        self.held.truncate(HELD);
    }
}

pub struct Catalog {
    dir: PathBuf,
    max_files: usize,
    max_bytes: u64,
    known: Mutex<Known>,
}

fn broken() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidData)
}

fn read_head(path: &std::path::Path) -> io::Result<Prepared> {
    let mut file = File::open(path)?;
    let mut fixed = [0; FIXED];
    file.read_exact(&mut fixed)?;
    let len = u32::from_le_bytes([fixed[8], fixed[9], fixed[10], fixed[11]]) as usize;
    if &fixed[..4] != MARK || len > MAX_HEAD {
        return Err(broken());
    }
    let mut head = vec![0; len];
    file.read_exact(&mut head)?;
    Ok(serde_json::from_slice(&head)?)
}

fn read_whole(path: &std::path::Path) -> io::Result<CatalogFile> {
    let prepared = read_head(path)?;
    let all = fs::read(path)?;
    let sum = crc32fast::hash(all.get(8..).ok_or_else(broken)?).to_le_bytes();
    let head = u32::from_le_bytes([all[8], all[9], all[10], all[11]]) as usize;
    if all[4..8] != sum {
        return Err(broken());
    }
    let meta = blob::decode_meta(all.get(FIXED + head..).ok_or_else(broken)?);
    Ok(CatalogFile {
        prepared,
        meta: meta.map_err(|_| broken())?,
    })
}

impl Catalog {
    /// Reads the folder. A file half written when the program ended is deleted.
    #[must_use]
    pub fn new(dirs: &Dirs) -> Self {
        Self::with_limits(dirs, MAX_CATALOG_FILES, MAX_CATALOG_BYTES)
    }

    /// Reads the folder with explicit entry-count and byte-size caps.
    #[must_use]
    pub fn with_limits(dirs: &Dirs, max_files: usize, max_bytes: u64) -> Self {
        let mut known = Known::default();
        let mut found: Vec<_> = fs::read_dir(&dirs.data)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| {
                let meta = e.metadata().ok()?;
                Some((meta.modified().ok()?, meta.len(), e.path()))
            })
            .collect();
        found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2))); // of two with one key the newer stays
        for (_, bytes, path) in found {
            let ext = path.extension().and_then(|e| e.to_str());
            let stem = path.file_stem().and_then(|s| s.to_str());
            let gone = match (ext, stem) {
                (Some("tmp"), Some(stem)) if stem.rsplit('.').next() == Some(END) => {
                    Some(path.clone())
                }
                (Some(END), Some(id)) => match read_head(&path) {
                    Ok(p) if p.file_id == id => {
                        let old = known.add(id, &p.key, bytes);
                        old.map(|old| dirs.data.join(format!("{old}.{END}")))
                    }
                    _ => Some(path.clone()),
                },
                _ => None,
            };
            if let Some(gone) = gone {
                let _ = fs::remove_file(gone);
            }
        }
        for evicted in known.evict(max_files, max_bytes) {
            let _ = fs::remove_file(dirs.data.join(format!("{evicted}.{END}")));
        }
        Self {
            dir: dirs.data.clone(),
            max_files,
            max_bytes,
            known: Mutex::new(known),
        }
    }

    fn known(&self) -> MutexGuard<'_, Known> {
        self.known.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.{END}"))
    }

    /// The file prepared under `key`, as a library hit. Its whole entry is read, so what it names can be streamed.
    pub fn prepared(&self, key: &str) -> Option<Prepared> {
        let id = self.known().ids.get(key).cloned()?;
        Some(Prepared {
            library_hit: true,
            ..self.file(&id)?.prepared.clone()
        })
    }

    /// Keeps a prepared file, in the place of the one its key had. Not on disk (`Err`), it is known until the next restart.
    pub fn keep(&self, file: CatalogFile) -> io::Result<()> {
        let id = file.prepared.file_id.clone();
        let file = Arc::new(file);
        let written = self.write(&id, &file);
        let bytes = written.as_ref().copied().unwrap_or(0);
        let removed = {
            let mut known = self.known();
            known.hold(&file);
            let old = known.add(&id, &file.prepared.key, bytes);
            let mut removed = known.evict(self.max_files, self.max_bytes);
            drop(known);
            removed.extend(old);
            removed
        };
        for gone in removed {
            let _ = fs::remove_file(self.path(&gone));
        }
        written.map(drop)
    }

    fn write(&self, id: &str, file: &CatalogFile) -> io::Result<u64> {
        let head = serde_json::to_vec(&file.prepared)?;
        let meta = blob::encode_meta(&file.meta).map_err(|_| broken())?;
        let len = u32::try_from(head.len())
            .map_err(|_| broken())?
            .to_le_bytes();
        let body = [&len[..], &head, &meta].concat();
        let total = (MARK.len() + 4 + body.len()) as u64;
        ensure_private_dir(&self.dir)?;
        let tmp = self
            .dir
            .join(format!("{id}.{}.film.tmp", uuid::Uuid::new_v4()));
        let done = (|| {
            // It can hold an archive's key: for this user alone.
            let mut out = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            out.write_all(MARK)?;
            out.write_all(&crc32fast::hash(&body).to_le_bytes())?;
            out.write_all(&body)?;
            out.sync_all()?;
            fs::rename(&tmp, self.path(id))?;
            Ok(total)
        })();
        if done.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        done
    }
}

impl FileLookup for Catalog {
    fn file(&self, file_id: &str) -> Option<Arc<CatalogFile>> {
        if !self.known().keys.contains_key(file_id) {
            return None; // never a path a caller made up
        }
        if let Some(held) = self.known().find(file_id) {
            return Some(held);
        }
        match read_whole(&self.path(file_id)) {
            Ok(file) => {
                let file = Arc::new(file);
                let mut known = self.known();
                known.touch(file_id);
                known.hold(&file);
                drop(known);
                Some(file)
            }
            Err(why) => {
                self.known().forget(file_id);
                if why.kind() != io::ErrorKind::NotFound {
                    tracing::warn!(
                        "a prepared file could not be read and is dropped: {}",
                        why.kind()
                    );
                    let _ = fs::remove_file(self.path(file_id));
                }
                None
            }
        }
    }

    fn clear(&self) {
        let known = std::mem::take(&mut *self.known());
        for id in known.keys.keys() {
            let _ = fs::remove_file(self.path(id));
        }
    }
}

#[derive(Deserialize)]
pub struct PreparedQuery {
    pub key: String,
}

/// `GET /v1/prepared?key=`
pub async fn get_prepared(State(app): State<AppState>, query: Query<PreparedQuery>) -> Response {
    let catalog = Arc::clone(&app.catalog);
    let found = tokio::task::spawn_blocking(move || catalog.prepared(&query.key)).await;
    found.ok().flatten().map_or_else(
        || ApiError::new(StatusCode::NOT_FOUND, "not_prepared", "not prepared").into_response(),
        |prepared| Json(prepared).into_response(),
    )
}
