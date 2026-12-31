# `control.sock`: the locked contract

HTTP/1.1 and JSON on a Unix socket only Codename: Kaiju can open. The Rust types are in `crates/reactor/src/types.rs`; the two change together. New keys are camelCase; keys the older program or saved settings already had keep their snake_case.

**The program:** `kaiju-distributor -socket <path> -data <dir> -cache <dir>`, all three required. The socket's folder is deleted with each run, so the other two are lasting folders: `/app/config/reactor-catalog/` and `/app/config/reactor-cache/` in the container. Whoever keeps files there makes the folder. Once it listens, stdout gets `ready` (what `src/distributor/program.ts` waits for), then `🧭 Distributor: ready`. Its log goes to stderr. It ends when its stdin closes or on SIGTERM, within 1 s.

**Every refusal:** `{"error": "plain words", "isBadSource": bool, "sourceOnly": bool, "episodeOnly": bool, "reason": "word", "hole"?: {file, article?}}`, never a login, a host or a value of the request (`hole` apart). `isBadSource: true` marks the Source dead for good, so only for a Source that is itself bad. How far the mark reaches, both at once possible:

- neither: the Release, on every indexer and for every episode;
- `sourceOnly`: this indexer's Source alone;
- `episodeOnly`: the asked episode alone, in a post with a file or an archive set for each (`ApiError::for_this_episode_only`).

 Always possible: 400 `bad_request`, 404 `not_found`, 405 `method_not_allowed`, 413 `too_large` (bodies over 32 MB; prepare 128 MB).

## Live now

| Call | Answer |
|---|---|
| `GET /v1/health` | 200 `{configured, pool: {plan, playback, open, busy, login_error?}, providers: [{id, plan, open, busy, priority, login_error}], playing, copies}`. `playback`: on how many connections the check of every piece before a press asks: as many as playback may open, and no more than work nobody waits for may use (fewer on a plan of 4 to 13, and of 26) |
| `GET /v1/live` | 200 `{plan, open, busy, by_copy: {id: n}, other, copies: [{id, backend, playing, total, checked, ahead, read, missing, play_bucket, ahead_bucket, buckets}]}`. `by_copy` is empty: the shared pool does not know which file a connection serves |
| `GET /v1/notices` | 200 `application/x-ndjson`, stays open: `{type: "hole"\|"big_hole", copy: <fileId>, missing, at, of}` a line |
| `POST /v1/config` | 200 `{providers: <count>, connections: <sum>}` |
| `POST /v1/login-test` | 200 `{ok, code?, message?}`: `code` is the provider's, for a refusal only; 480 when it needs a login and was given no username. Body: `host`, `port`, `tls`, `verifyTls`, `username`, `password`. A login with a saved provider's `host` and `username` is that account's, whatever else differs: its test's connection takes a place of that provider's `connections`, in the place of one without work when all are open. When each has work for 5 s it answers `ok: false` without a `code`, and tries no login |

`POST /v1/config` (the whole of it each time):

- `providers` (required, may be empty): `[{id, host, port, tls = true, verifyTls = true, username, password, connections, priority?, backbone?, accountType = "unlimited" | "block"}]`. Lower `priority` is asked first; left out it is 0, or 1 for a block account. A blank `backbone` is none.
- `settings`: `piece_inflight` 4, `stat_inflight` 10, `check_ahead_inflight` 500, `gate_threshold` 300, `slow_copy_sec` 4.5, `gate_wait_sec` 2, `retry_late_sec` 0.5, `silent_provider_sec` 2, `check_ahead` true, `big_hole_pieces` 5. Any other key is ignored, a retired one too (`send_threshold`, until 0.9.6).
- `cache`: `memoryBytes` (128 MB), `diskBytes` (3 GB; 0 is off). `limits`: `maxPrepares` (16 when left out; null is none), `maxStreams`, `maxStreamsPerBiome`; null is none. Over one of them: 503 `busy` at once (`ApiError::busy`), never a wait and never a bad Source. A library hit and a `HEAD` do not count; a stream without `biome` counts toward `maxStreams` only.
- A change never goes over a provider's plan: requests under way end on their connections, and new ones wait until those are closed.
- `gate_wait_sec` and `silent_provider_sec` are checked and not used: prepare answers once its gate is open, and a silent provider is given up after a fixed 10 s.
- The gate asks for all its pieces in one run, the ones that matter most first (below, at `POST /v1/prepare`). What a Prepare found to be there it does not ask for again, nor does the check of every piece. All of it has `slow_copy_sec`: 504 `slow` past that, never a bad Source. In the `background` lane that clock stands still while something goes before it: a prepare a viewer waits for, or a film (until nobody has watched it for 30 s). In the `readAhead` lane it has no limit of its own. A question whose answer is `retry_late_sec` late is asked once more, but for `readAhead`: counted from when it was asked for, in the `background` lane from when it left the line.
- `piece_inflight` is how many downloads of pieces (BODY) wait on one connection at once, `stat_inflight` how many existence questions (STAT). A connection that has some of both has fewer of each: a download takes 1/`piece_inflight` of it, a question 1/`stat_inflight`. So connections x `stat_inflight` is the most all gates together ask at once, less what a plan keeps free (next line). The gates a viewer waits for share all of that equally, as if they were alone; any other gets an equal share among all, and goes after them in line. While a multi-part archive reads its volume headers, gates leave one download slot open per connection (at most (`piece_inflight` - 1) / `piece_inflight` of their question limit when `piece_inflight` > 1), a pressed copy's gate asks behind blocking downloads and promotes to blocking as soon as its header reads finish, and background gates pause while a pressed archive reads headers. Single-file films keep full gate room. A change of either makes new connections, within the plan.
- Of a plan's `connections` a tenth, at most 5 and none under 10, stays free for what was asked of connections that died; a Prepare may use the rest. Work nobody waits for (`background`) leaves 12 connections to a press where it keeps at least 12 itself, so from a plan of 26 on; a smaller plan leaves one, and one under 4 none. Playback by itself opens at most half the plan (at least 12, capped at 50, never above the plan), all films together, and one more only for a reader that would wait.
- One second after the last Prepare its spare connections are closed: 12 stay open, or half the plan (12 to 50) while a film is open (one nobody has watched for 30 s is not).

## Prepare, stream and clear: live too

**`POST /v1/prepare`** `{jobId, key, nzb, release: {title, indexer?, guid?, sizeBytes?}, password?, episode?: {season, episode, pattern?}, episodes?, nzbHoles?: [{file, article?}], lane: "blocking" | "readAhead" | "background", biome?}`. `nzb` is base64, gzipped or not. `episodes` (1 or more; left out: 1) is how many a whole season's post holds: the gate checks `gate_threshold` times that, but for a post with a file for each episode, where only the asked one's is checked. They are asked for in this order: the first 100, the last, one of every other file of the video, then the rest, spread evenly. When there are too few for all of that, a piece of every file comes before a full 100; with more files than pieces to ask for, the 100 stay and the files are spread evenly. Codename: Kaiju writes the `import_wait` step line, from this answer; the program writes the gate's, `gate`, when it opened or ended: `yes` (the pieces found), `ended` (`open`, else `bad`, `slow` or `incomplete`) and, when not open, `reason`. 200:
`{fileId, key, name, size, mime, durationSec | null, archiveKind, libraryHit, timings: {parseMs, gateMs, archiveMs, durationMs, totalMs}}`. While the gate asks, the video is found and its first 256 KB read, once (`archiveMs`); `durationMs` is what its length takes after both. Either one failing ends both, and gives the reason.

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

**Who waits.** `lane` says whether a viewer waits for the file (`blocking`) or nobody does (`background`: a Head start). Codename: Kaiju says it each time; left out, it is `blocking`.

- **A press raises it.** `POST /v1/jobs/{id}/raise`: 204, and from then on the job is as one a viewer waits for, for good; a second one changes nothing. 404 `unknown_job` when there is none, also while its request is still read: ask again. What was sent is waited for, what still stood in line is asked for in front: nothing is asked for twice, and no connection is closed.
- **One key is prepared once.** A job for a `key` already being prepared joins that work, and raises it when its own `lane` is `blocking`. Its answer is a library hit's: `libraryHit: true`, and of the `timings` only `totalMs`. Each job ends alone (`DELETE`, or its caller gone); the work ends with the last of them. `maxPrepares` counts the work, not the jobs.
- **How long it may take.** `blocking` 30 s, else 120 s. A press gives the whole 30 s, and what is left of the gate `slow_copy_sec`, both counted from the press and never past the 120 s from its start.
- **What goes first.** Until it is raised, a prepare begins no download while a viewer waits for another one, for downloads share the line whatever their lane, and it has one download under way on a connection, not `piece_inflight`. What was sent runs to its end.

**`GET /v1/prepared?key=`** 200 as prepare's, `libraryHit: true`, also after a restart; 404 `not_prepared`. **`DELETE /v1/jobs/{id}`** 204; 404 `unknown_job`. **`POST /v1/jobs/{id}/raise`** the same ("Who waits" above).

**`GET`, `HEAD /v1/stream/{fileId}?biome=&_norange=1`** 206 with `Content-Range` for a good `Range`; 200 and the whole file without one, for a bad one, and with `_norange=1`; never 416. Headers: `Accept-Ranges: bytes`, `Content-Length`, `Content-Type`, `ETag`. 404 `unknown_file` (not bad: prepare it again), 404 `missing_articles` (bad: the first byte asked for is not there, at the film's start or after a seek into a hole that cannot be filled), 503 `provider_unavailable` or `busy`.

What keeps a TV's player going. Codename: Kaiju's own `/play/v` doorway (`src/routes/play.ts`) does the same for the player's side of each stream, and names the viewer in `biome`:

- **A `Range` ends the whole-file streams.** A player that asks for a part has given up its download of the whole file, so a `GET` with a `Range` ends every open whole-file `GET` of the same file at once, and so frees its place and its reader. Whole-file is no `Range`, or `_norange=1`. A `Range` never ends another `Range`, and a whole-file `GET` ends nothing.
- **6 streams of one file.** The seventh ends the oldest (`MAX_STREAMS_PER_FILE`). Both rules count one file over all Biomes; other files are left alone. A stream ended before its first byte answers 503 `busy`, never a bad Source; one ended later breaks off.
- **A stale `Range` starts over.** One that starts at or past the file's end (a player that kept its place in another file) gets 200 from byte 0. The program never answers 416; should the doorway ever get one, it asks once more without `Range`.
- **A film that breaks while it plays is held.** For a viewer already sent bytes of the film, the doorway takes any 503, `busy` too, a stream that breaks off and a program that is away as things that may pass: it keeps the player's request open for up to 45 s and asks again after 1 s, then every 2 s, from the next byte on. It goes on only with the right bytes: the same file, from that byte to the same end, and for a held `Range` a 206 that begins where it asked; anything else ends the request, with a 502 when nothing was sent yet. A viewer who was sent nothing of the film yet hears `busy` at once. The program itself holds nothing.
- **200 and 206 are never mixed up.** Without a `Range` it is 200 with no `Content-Range`; with a good one, 206 with it. Some players fail on anything else.
- **No `biome`: the app's own look at the first byte.** It ends nobody, nobody ends it, and it does not count among the 6. Its film does not count as playing: it keeps no connections open, holds up no Head start and begins no check. A `HEAD`, and a request refused for a limit, end nobody either.

**`POST /v1/check/{fileId}`** `{release?: {title, indexer}}`: 204, 404 `unknown_file`. This copy would play: every piece nobody asked for yet is asked for, existence only, behind everything else; what the gate found is not asked for again, and one begun twice goes on. **`DELETE`** ends it: 200 `{copy, kind, of, parts, missing, at, before_press, pressed, left, gate}`, once the answers under way came (`retry_late_sec` at most); 404 `not_checked`.

- **How many at once.** `check_ahead_inflight` for all checks together, but no more than the connections it has (`playback` in `GET /v1/health`: half of the plan, 12 to 50; of a plan of 4 to 9 all but one, of 10 to 13 all but two, of 26 only 12) times `stat_inflight`. From a press on (a `GET` with `biome`), and while any viewer has a film open, 4 (`AT_ONCE`). `check_ahead` off: none, and a check that runs is stopped; on again, it goes on.
- **What goes first.** While a Prepare is under way, and until 1 s after the last one, nothing is asked but the pieces just after the one that plays. At a press every check lets go of its questions, whichever copy was pressed: at a `GET` with `biome`, at a Prepare in lane `blocking` and at a raise. Those not sent yet never are, and all are asked again later; without a press none is asked twice. Until the first bytes of a pressed copy came, no check of another copy that nobody pressed asks anything. The film starts once 12 connections, or half of those open when that is fewer, have answered the sent ones, one way there and back (`retry_late_sec` at most): its first bytes then find a connection without work, and one slow answer holds up nobody but a plan of one connection.
- **A film that opens** shares what is known, and once a viewer has it (a `GET` with `biome`) its own check goes on from the piece that plays. What is known of the 16 newest copies is kept until the program ends.
- When it is done or stopped it gives its connections back as a Prepare does, and writes one `[KAIJU-STEP]` line, `forewatch`: the answer of `DELETE` with `ended` (`done` or `stopped`), `ms` and `ok` (none is missing). `at` names 50 places at most, then `...`.

**`POST /v1/cache/clear`** `{scope: "cache" | "all"}`: 200 `{scope, freedBytes}`. `all` also forgets the prepared files (`state.files.clear()`), ends the checks and forgets what they found. 500 `failed` when the disk refused.

## Who owns which file

| Files in `crates/reactor/src/` | Builder |
|---|---|
| `nzb.rs`, `names.rs`, `gate.rs`, `prepare.rs`, `duration.rs`, `catalog.rs` | prepare |
| `http_range.rs`, `stream.rs`, `check_ahead.rs`, `repair_hook.rs` | stream |
| the rest, `Cargo.toml`, `Cargo.lock` | neither |

Keep each stub's function names and arguments. The streamer reads a file through `app.files.file(id)`; its tests pass a stand-in to `AppState::with`. All Usenet calls go through `app.usenet`, which takes a `Lane`: `blocking` goes first, then `readAhead`, then `background`, for BODY and STAT alike (a `readAhead` STAT waits behind the `background` requests already sent, never behind those in line). `Path` and `Query` may be used as they are: the router turns their refusals into JSON. Both tell `app.live` and `app.notices` what they do.
