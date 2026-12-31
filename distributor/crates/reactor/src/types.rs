//! The words of CONTRACT.md: every JSON body, and what the modules share.

use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroUsize;
use std::sync::LazyLock;

use axum::Json;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use infinidysk_core::FileMeta;
use regex::Regex;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// The most a request's body may hold, `/v1/prepare` apart.
pub const MAX_BODY_BYTES: usize = 32 << 20;
/// `/v1/prepare` carries a whole NZB in base64.
pub const MAX_PREPARE_BODY_BYTES: usize = 128 << 20;

/// Who waits for an article. Every call to Usenet names one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Lane {
    /// A player or a user waits for it now.
    #[default]
    Blocking,
    /// A playing film will want it soon.
    ReadAhead,
    /// Nobody waits: an Ambush, a check.
    Background,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountType {
    #[default]
    Unlimited,
    /// Paid by the gigabyte: asked last unless `priority` says otherwise.
    Block,
}

const fn yes() -> bool {
    true
}

/// A server and its login. Its `Debug` shows neither.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderLogin {
    pub host: String,
    pub port: u16,
    #[serde(default = "yes")]
    pub tls: bool,
    /// `verify_tls` is its name in the older program's body.
    #[serde(default = "yes", alias = "verify_tls")]
    pub verify_tls: bool,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
}

impl fmt::Debug for ProviderLogin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ProviderLogin (hidden)")
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSpec {
    /// Stable across edits, and shown by `/v1/health`.
    pub id: String,
    #[serde(flatten)]
    pub login: ProviderLogin,
    pub connections: usize,
    /// Lower is asked first. Left out: 0, or 1 for a block account.
    pub priority: Option<u32>,
    /// Providers on one backbone hold the same articles: one miss counts for all.
    pub backbone: Option<String>,
    #[serde(default)]
    pub account_type: AccountType,
}

/// The tuning numbers, under the names they are saved by. Any other key is ignored, a retired one too.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub piece_inflight: usize,
    pub stat_inflight: usize,
    pub check_ahead_inflight: usize,
    pub gate_threshold: usize,
    pub slow_copy_sec: f64,
    pub gate_wait_sec: f64,
    pub retry_late_sec: f64,
    pub silent_provider_sec: f64,
    pub check_ahead: bool,
    pub big_hole_pieces: usize,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            piece_inflight: 4,
            stat_inflight: 10,
            check_ahead_inflight: 500,
            gate_threshold: 300,
            slow_copy_sec: 4.5,
            gate_wait_sec: 2.0,
            retry_late_sec: 0.5,
            silent_provider_sec: 2.0,
            check_ahead: true,
            big_hole_pieces: 5,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CacheCaps {
    pub memory_bytes: u64,
    /// 0 turns the disk cache off.
    pub disk_bytes: u64,
}

impl Default for CacheCaps {
    fn default() -> Self {
        Self {
            memory_bytes: 128 << 20,
            disk_bytes: 3 << 30,
        }
    }
}

/// The default cap on prepares under way at once when `limits.maxPrepares` is left out.
pub const DEFAULT_MAX_PREPARES: usize = 16;

#[allow(
    clippy::option_option,
    reason = "serde distinguishes a field left out from explicit null"
)]
fn optional_limit<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<usize>, D::Error> {
    Option::<usize>::deserialize(d)
}

/// None (`null`): no limit but the connections'. Left out, `maxPrepares` defaults to [`DEFAULT_MAX_PREPARES`].
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Limits {
    #[serde(deserialize_with = "optional_limit")]
    pub max_prepares: Option<usize>,
    pub max_streams: Option<usize>,
    pub max_streams_per_biome: Option<usize>,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_prepares: Some(DEFAULT_MAX_PREPARES),
            max_streams: None,
            max_streams_per_biome: None,
        }
    }
}

/// The body of `POST /v1/config`: the whole of it each time.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub providers: Vec<ProviderSpec>,
    #[serde(default)]
    pub settings: Settings,
    #[serde(default)]
    pub cache: CacheCaps,
    #[serde(default)]
    pub limits: Limits,
}

#[derive(Debug, Serialize)]
pub struct Configured {
    pub providers: usize,
    pub connections: usize,
}

#[derive(Debug, Serialize)]
pub struct LoginTest {
    pub ok: bool,
    /// The provider's code, for a refusal only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// The answer of `GET /v1/health`, under the older program's names. `open` and `busy` count connections.
#[derive(Debug, Serialize)]
pub struct Health {
    pub configured: bool,
    pub pool: PoolHealth,
    pub providers: Vec<ProviderHealth>,
    pub playing: bool,
    pub copies: usize,
}

#[derive(Debug, Serialize)]
pub struct PoolHealth {
    pub plan: usize,
    /// On so many of them the check of every piece before a press asks: half the plan, as playback.
    pub playback: usize,
    pub open: usize,
    pub busy: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ProviderHealth {
    pub id: String,
    pub plan: usize,
    pub open: usize,
    pub busy: usize,
    pub priority: u32,
    /// Empty: none.
    pub login_error: String,
}

/// The answer of `GET /v1/live`.
#[derive(Debug, Serialize)]
pub struct LiveNow {
    pub plan: usize,
    pub open: usize,
    pub busy: usize,
    /// Empty, and every busy connection is `other`: the shared pool does not know which file one works for.
    pub by_copy: BTreeMap<String, usize>,
    pub other: usize,
    pub copies: Vec<LiveCopy>,
}

/// One file's pieces, summed up. `buckets`: one sign for each part of it, `0` unchecked, `1` checked by the gate,
/// `2` checked ahead, `3` read, `4` missing.
#[derive(Clone, Debug, Default, Serialize)]
pub struct LiveCopy {
    pub id: String,
    pub backend: String,
    pub playing: bool,
    pub total: usize,
    pub checked: usize,
    pub ahead: usize,
    pub read: usize,
    pub missing: usize,
    pub play_bucket: usize,
    pub ahead_bucket: usize,
    pub buckets: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeKind {
    Hole,
    BigHole,
}

/// One line of `GET /v1/notices`.
#[derive(Clone, Debug, Serialize)]
pub struct Notice {
    #[serde(rename = "type")]
    pub kind: NoticeKind,
    /// The `fileId`.
    pub copy: String,
    pub missing: usize,
    pub at: usize,
    pub of: usize,
}

/// What the video was found in, in the words the check tools read. There is no default: an answer or a catalog entry
/// without one of these words is refused, never taken for a loose file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArchiveKind {
    /// A loose file.
    Plain,
    Rar4,
    /// A RAR4 set whose names do not say its order: its own headers do.
    ScrambledRar4,
    Rar5,
    ScrambledRar5,
    #[serde(rename = "7z")]
    SevenZip,
    /// A video cut into plain pieces (`film.mkv.001`): no archive.
    #[serde(rename = ".001")]
    Pieces,
    /// A RAR or a 7z whose video a password opened, whatever its format.
    Encrypted,
}

impl ArchiveKind {
    #[must_use]
    pub const fn is_archive(self) -> bool {
        !matches!(self, Self::Plain | Self::Pieces)
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Release {
    pub title: String,
    pub indexer: Option<String>,
    pub guid: Option<String>,
    pub size_bytes: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EpisodeHint {
    pub season: u32,
    pub episode: u32,
    /// A regular expression a file of the episode matches.
    pub pattern: Option<String>,
}

/// An article (or, without `article`, a whole volume) the NZB leaves out, as Codename: Kaiju found it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NzbHole {
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub article: Option<u32>,
}

/// The body of `POST /v1/prepare`: `nzb` in base64 (never a local file path).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareRequest {
    pub job_id: String,
    pub key: String,
    /// The NZB in base64, gzipped or not.
    pub nzb: Option<String>,
    pub nzb_path: Option<serde::de::IgnoredAny>,
    #[serde(default)]
    pub release: Release,
    pub password: Option<String>,
    pub episode: Option<EpisodeHint>,
    /// The episodes a whole season's post holds: the gate checks `gate_threshold` pieces for each. Left out: one.
    pub episodes: Option<NonZeroUsize>,
    #[serde(default)]
    pub nzb_holes: Vec<NzbHole>,
    #[serde(default)]
    pub lane: Lane,
    pub biome: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timings {
    pub parse_ms: u64,
    pub gate_ms: u64,
    /// Beside the gate: finding where the video is, and reading its start.
    pub archive_ms: u64,
    /// After both: the length.
    pub duration_ms: u64,
    pub total_ms: u64,
}

/// The answer of `POST /v1/prepare` and `GET /v1/prepared`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    pub file_id: String,
    pub key: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub duration_sec: Option<f64>,
    pub archive_kind: ArchiveKind,
    pub library_hit: bool,
    pub timings: Timings,
}

/// A prepared file as the catalog keeps it and the streamer reads it.
#[derive(Clone, Debug)]
pub struct CatalogFile {
    pub prepared: Prepared,
    /// Where each byte is: segments, volume slices and the AES key.
    pub meta: FileMeta,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClearScope {
    Cache,
    All,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct ClearRequest {
    pub scope: ClearScope,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cleared {
    pub scope: ClearScope,
    pub freed_bytes: u64,
}

/// Every refusal. Never a login, a host or a value of the request, but for `hole`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    #[serde(skip)]
    pub status: StatusCode,
    pub error: String,
    /// True only when the Source itself is bad: it is then marked dead for good.
    pub is_bad_source: bool,
    /// Only this indexer's copy of the Source is bad: another indexer's may be whole.
    pub source_only: bool,
    /// Only the asked episode is bad: the post's others may play.
    pub episode_only: bool,
    pub reason: &'static str,
    /// What the NZB leaves out, for the dead mark's words.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hole: Option<NzbHole>,
}

impl ApiError {
    pub fn new(status: StatusCode, reason: &'static str, error: impl Into<String>) -> Self {
        Self {
            status,
            error: error.into(),
            is_bad_source: false,
            source_only: false,
            episode_only: false,
            reason,
            hole: None,
        }
    }

    pub fn bad_request(error: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "bad_request", error)
    }

    /// The Source is dead: 422, or 404 when what it names is gone.
    pub fn bad_source(status: StatusCode, reason: &'static str, error: impl Into<String>) -> Self {
        Self {
            is_bad_source: true,
            ..Self::new(status, reason, error)
        }
    }

    /// The NZB leaves out a piece the video needs: that indexer's Source alone is dead.
    #[must_use]
    pub fn nzb_hole(hole: NzbHole) -> Self {
        Self {
            source_only: true,
            hole: Some(hole),
            ..Self::bad_source(
                StatusCode::UNPROCESSABLE_ENTITY,
                "nzb_hole",
                "the NZB leaves out a piece the video needs",
            )
        }
    }

    /// For a bad Source with a file or an archive set for each episode.
    #[must_use]
    pub fn for_this_episode_only(mut self) -> Self {
        self.episode_only = true;
        self
    }

    /// A number of [`Limits`] is reached. Nobody waits in line: Codename: Kaiju asks again.
    #[must_use]
    pub fn busy() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "busy",
            "as many are under way as the limit allows",
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self)).into_response()
    }
}

/// Takes `{{password}}` (encoded or not) and query secrets (`?password=`, `?apikey=`) out of a log line.
#[must_use]
pub fn without_secrets(text: &str) -> String {
    static BRACED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:\{|%7b){2}.*?(?:\}|%7d){2}").expect("a pattern of this file")
    });
    static QUERY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)([?&](?:password|pass|pwd|apikey|api_key|token)=)[^&#\s"']*"#)
            .expect("a pattern of this file")
    });
    let no_braces = BRACED.replace_all(text, "{{***}}");
    QUERY.replace_all(&no_braces, "${1}***").into_owned()
}

/// Reads a JSON body of at most `max` bytes. What it says of a bad one never repeats a value: it can be a password.
pub async fn read_json<T: DeserializeOwned>(request: Request, max: usize) -> Result<T, ApiError> {
    let body = axum::body::to_bytes(request.into_body(), max)
        .await
        .map_err(|_| {
            ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                format!(
                    "the body could not be read whole, or is over {} MB",
                    max >> 20
                ),
            )
        })?;
    serde_json::from_slice(&body).map_err(|e| {
        let said = e.to_string();
        ApiError::bad_request(if e.is_data() && said.starts_with("missing field") {
            said
        } else if e.is_data() {
            format!(
                "a field has the wrong type or value (line {}, column {})",
                e.line(),
                e.column()
            )
        } else {
            "the body is not one whole JSON value".to_owned()
        })
    })
}
