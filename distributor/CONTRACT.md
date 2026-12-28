# `control.sock`: the locked contract

HTTP/1.1 and JSON on a Unix socket only Codename: Kaiju can open. The Rust types are in `crates/reactor/src/types.rs`; the two change together. New keys are camelCase; keys the older program or saved settings already had keep their snake_case.

**The program:** `kaiju-distributor -socket <path> -data <dir> -cache <dir>`, all three required. The socket's folder is deleted with each run, so the other two are lasting folders: `/app/config/reactor-catalog/` and `/app/config/reactor-cache/` in the container. Whoever keeps files there makes the folder. Once it listens, stdout gets `ready` (what `src/distributor/program.ts` waits for), then `🧭 Distributor: ready`. Its log goes to stderr. It ends when its stdin closes or on SIGTERM, within 1 s.

**Every refusal:** `{"error": "plain words", "isBadSource": bool, "sourceOnly": bool, "episodeOnly": bool, "reason": "word", "hole"?: {file, article?}}`, never a login, a host or a value of the request (`hole` apart). `isBadSource: true` marks the Source dead for good, so only for a Source that is itself bad. How far the mark reaches, both at once possible:

- neither: the Release, on every indexer and for every episode;
- `sourceOnly`: this indexer's Source alone;
- `episodeOnly`: the asked episode alone, in a post with a file or an archive set for each (`ApiError::for_this_episode_only`).

 Always possible: 400 `bad_request`, 404 `not_found`, 405 `method_not_allowed`, 413 `too_large` (bodies over 32 MB; prepare 128 MB), 501 `not_implemented`.

## Live now

| Call | Answer |
|---|---|
| `GET /v1/health` | 200 `{configured, pool: {plan, open, busy, login_error?}, providers: [{id, plan, open, busy, priority, login_error}], playing, copies}` |
| `GET /v1/live` | 200 `{plan, open, busy, by_copy: {id: n}, other, copies: [{id, backend, playing, total, checked, ahead, read, missing, play_bucket, ahead_bucket, buckets}]}`. `by_copy` is empty: the shared pool does not know which file a connection serves |
| `GET /v1/notices` | 200 `application/x-ndjson`, stays open: `{type: "hole"\|"big_hole", copy: <fileId>, missing, at, of}` a line |
| `POST /v1/config` | 200 `{providers: <count>, connections: <sum>}` |
| `POST /v1/login-test` | 200 `{ok, code?, message?}`: `code` is the provider's, for a refusal only; 480 when it needs a login and was given no username. Body: `host`, `port`, `tls`, `verifyTls`, `username`, `password`. A login with a saved provider's `host` and `username` is that account's, whatever else differs: its test's connection takes a place of that provider's `connections`, in the place of one without work when all are open. When each has work for 5 s it answers `ok: false` without a `code`, and tries no login |

`POST /v1/config` (the whole of it each time):

- `providers` (required, may be empty): `[{id, host, port, tls = true, verifyTls = true, username, password, connections, priority?, backbone?, accountType = "unlimited" | "block"}]`. Lower `priority` is asked first; left out it is 0, or 1 for a block account. A blank `backbone` is none.
- `settings`: `piece_inflight` 4, `stat_inflight` 10, `send_threshold` 300, `gate_threshold` 750, `slow_copy_sec` 4.5, `gate_wait_sec` 2, `retry_late_sec` 0.5, `silent_provider_sec` 2, `check_ahead` true, `big_hole_pieces` 5. Any other key is ignored.
- `cache`: `memoryBytes` (128 MB), `diskBytes` (3 GB; 0 is off). `limits`: `maxPrepares` (16 when left out; null is none), `maxStreams`, `maxStreamsPerBiome`; null is none. Over one of them: 503 `busy` at once (`ApiError::busy`), never a wait and never a bad Source. A library hit and a `HEAD` do not count; a stream without `biome` counts toward `maxStreams` only.
- A change never goes over a provider's plan: requests under way end on their connections, and new ones wait until those are closed.
- `gate_wait_sec` and `silent_provider_sec` are checked and not used: prepare answers once its gate is open, and a silent provider is given up after a fixed 10 s.
- `stat_inflight` is read and not used: the shared pool sends at most `piece_inflight` requests down a connection, BODY and STAT alike. So connections x `piece_inflight` is the most a gate can have under way.

## Prepare, stream and clear: live too

**`POST /v1/prepare`** `{jobId, key, nzb, release: {title, indexer?, guid?, sizeBytes?}, password?, episode?: {season, episode, pattern?}, episodes?, nzbHoles?: [{file, article?}], lane: "blocking" | "readAhead" | "background", biome?}`. `nzb` is base64, gzipped or not. `episodes` (1 or more; left out: 1) is how many a whole season's post holds: the gate checks `gate_threshold` times that, but for a post with a file for each episode, where only the asked one's is checked. Codename: Kaiju writes the `import_wait` step line, from this answer; the program writes `gate_send` and `gate_open`. 200:
`{fileId, key, name, size, mime, durationSec | null, archiveKind, libraryHit, timings: {parseMs, gateMs, archiveMs, durationMs, totalMs}}`.

`archiveKind` is exactly one of these. It is kept in the catalog, so a library hit and `GET /v1/prepared` say the same word, also after a restart; an entry with any other word is dropped and its Source prepared again. Codename: Kaiju writes it as `archive_kind` in the `play_check` and `import_wait` step lines, which the check tools read.

| `archiveKind` | The video is |
|---|---|
| `plain` | a loose file |
| `rar4`, `rar5` | stored in a RAR of that format, whose names give its volumes' order: `.partNN.rar`, or `.rar`, `.r00` to `.r99`, then `.s00`, `.t00` |
| `scrambled-rar4`, `scrambled-rar5` | the same, but its names do not: the volumes' own headers do. Without a number in each it is refused, never guessed |
| `7z` | stored in a 7z, whole or cut in volumes |
| `.001` | cut into plain pieces (`film.mkv.001`), with no archive |
| `encrypted` | stored in a RAR or 7z of any format and order, that a password opened: the request's `password`, else the NZB's, else the title's `{{password}}`. `name` and `durationSec` are always the opened video's own |

Bad Source: 422 `missing_articles`, `bad_nzb`, `no_video`, `no_episode`, `wrong_password`, `unsupported_archive`, `nzb_hole` (with `sourceOnly` and `hole`: `ApiError::nzb_hole`); 404 `gone`. Not the Source's fault: 409 `cancelled`, 503 `provider_unavailable`, `not_configured` or `busy`, 504 `slow`.

**`GET /v1/prepared?key=`** 200 as prepare's, `libraryHit: true`, also after a restart; 404 `not_prepared`. **`DELETE /v1/jobs/{id}`** 204; 404 `unknown_job`.

**`GET`, `HEAD /v1/stream/{fileId}?biome=&_norange=1`** 206 with `Content-Range` for a good `Range`; 200 and the whole file without one, for a bad one, and with `_norange=1`; never 416. Headers: `Accept-Ranges: bytes`, `Content-Length`, `Content-Type`, `ETag`. 404 `unknown_file` (not bad: prepare it again), 404 `missing_articles` (bad: the first byte asked for is not there, at the film's start or after a seek into a hole that cannot be filled), 503 `provider_unavailable` or `busy`.

What keeps a TV's player going. Codename: Kaiju's own `/play/v` doorway (`src/routes/play.ts`) does the same for the player's side of each stream, and names the viewer in `biome`:

- **A `Range` ends the whole-file streams.** A player that asks for a part has given up its download of the whole file, so a `GET` with a `Range` ends every open whole-file `GET` of the same file at once, and so frees its place and its reader. Whole-file is no `Range`, or `_norange=1`. A `Range` never ends another `Range`, and a whole-file `GET` ends nothing.
- **6 streams of one file.** The seventh ends the oldest (`MAX_STREAMS_PER_FILE`). Both rules count one file over all Biomes; other files are left alone. A stream ended before its first byte answers 503 `busy`, never a bad Source; one ended later breaks off.
- **A stale `Range` starts over.** One that starts at or past the file's end (a player that kept its place in another file) gets 200 from byte 0. The program never answers 416; should the doorway ever get one, it asks once more without `Range`.
- **200 and 206 are never mixed up.** Without a `Range` it is 200 with no `Content-Range`; with a good one, 206 with it. Some players fail on anything else.
- **No `biome`: the app's own look at the first byte.** It ends nobody, nobody ends it, and it does not count among the 6. A `HEAD`, and a request refused for a limit, end nobody either.

**`POST /v1/cache/clear`** `{scope: "cache" | "all"}`: 200 `{scope, freedBytes}`. `all` also forgets the prepared files (`state.files.clear()`). 500 `failed` when the disk refused.

## Who owns which file

| Files in `crates/reactor/src/` | Builder |
|---|---|
| `nzb.rs`, `names.rs`, `gate.rs`, `prepare.rs`, `duration.rs`, `catalog.rs` | prepare |
| `http_range.rs`, `stream.rs`, `check_ahead.rs`, `repair_hook.rs` | stream |
| the rest, `Cargo.toml`, `Cargo.lock` | neither |

Keep each stub's function names and arguments. The streamer reads a file through `app.files.file(id)`; its tests pass a stand-in to `AppState::with`. All Usenet calls go through `app.usenet`, which takes a `Lane`: `blocking` goes first, then `readAhead`, then `background`, for BODY and STAT alike (a `readAhead` STAT waits behind the `background` requests already sent, never behind those in line). `Path` and `Query` may be used as they are: the router turns their refusals into JSON. Both tell `app.live` and `app.notices` what they do.
