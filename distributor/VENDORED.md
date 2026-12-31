# Vendored source

Other people's code, MIT, copied at a fixed commit. Each folder keeps its `LICENSE`.

| Folder | From | Commit |
|---|---|---|
| `vendor/simd-yenc/` | github.com/infinidysk/simd-yenc v0.2.0 | `a6dfceebe189a8980ffb4769546b981b09854870` |
| `crates/core/`, `crates/archive/`, `crates/nntp/`, `crates/stream/`, `providers/` | github.com/infinidysk/infinidysk v2.3.0 | `5d8f8f339d1a8ca3b5ca3a3df049cb6e9f5dfe8a` |

`providers/` is the list of known providers that `crates/nntp/build.rs` reads.

What differs from upstream, all of it:

- `crates/nntp/Cargo.toml` and `crates/stream/Cargo.toml`: the `infinidysk-testkit` dev-dependency is gone and `[lib] test = false`
  is added. The crates' own tests need that test crate, which is not vendored; their `tests/` folders are left out with it.
- `crates/archive/src/rar.rs`: `Scanner::has_decrypted` says that an encrypted header was read, so the password is right.
- `crates/archive/src/rar.rs`: the length an encrypted RAR5 header states is added to its checksum's and its own with
  `checked_add`, as `rar5_block` adds its sizes, and `rar5_block` reads a block shorter than its checksum as corrupt.
  `tests/header_limits.rs` is ours.
- `crates/archive/src/sevenzip.rs`: a 7z's header is read in a time that its length and its index budget set. All of it:
  `substreams_info` takes the substreams' checksums once, and `streams` one `SUBSTREAMS` section: a second of either is
  an unknown property. `files_info` counts the empty streams when it reads them, not again for each `EMPTY_FILE`, and
  `entries` adds each folder's packed sizes to a running offset, not from the first one again for every folder. A header
  that repeats neither reads as before, with the same errors.
- `crates/nntp/`: a connection that slept with the machine gets no work. Upstream's clocks stand still while Linux is
  suspended, so a connection that died meanwhile looked just used, and what was asked of it waited 10 s. Now one without work
  and unheard for over 70 s by the clock on the wall is closed before any work goes out, on every plan. All of the change:
  - `src/wall_clock.rs` and `tests/safeguard_4_sleep.rs` are ours. `[lib] test = false` stays: only that test runs.
  - `src/lib.rs`: `mod wall_clock;`.
  - `src/connection.rs`: `Link` has a field `heard`, when the connection was last heard from.
  - `src/pool.rs`: `Pool` and `Slot` have a field `wall`; `Pool::with_wall_clock` gives a test its own clock. `Slot::start`
    and each reply read in `run_loop` stamp `heard`. `State::drop_slept` stands in for `workers.retain(..)` where work is
    given out (`wait_fresh_ready`, `worker_with_budget`, `has_fresh_fallback`, `lend_idle`) and is new in `try_early_body`.
    Such a connection has 0.5 s to answer its QUIT, not 2 s: its place in the plan is held meanwhile.
- `crates/nntp/`: a login test is a login. Upstream's `Pool::retry` said yes as soon as a connection was open, so a cancelled
  account, or a connection that slept, still passed. All of the change:
  - `src/pool.rs`: `Pool::retry` makes a new connection within the plan; on a full plan it closes one without work first, and
    asks over an open one (`Pool::answers`) only when each has work. It uses `drop_slept` too. After it,
    without a username, it asks for an article that does not exist: a server may ask for a login (480) only then. `Endpoint::credentials` is `pub(crate)` for it. It fails with a new
    `LoginRefused`, which has the number of the provider's answer: `DialFailure` has a field `code`, `State` a `connect_code`.
  - `src/lib.rs`: `Error::reply_code`, and `LoginRefused` is public. `src/client.rs`: the type `Client::retry` returns.
- `crates/nntp/`: a place in the plan for a connection that is not the pool's own. The test of a saved account's login
  with another password, port or TLS setting makes its own connection, and that connection counts in the account's plan.
  All of the change:
  - `src/pool.rs`: `Pool::place` gives one place of the plan, as a `Place`. On a full plan it first lets go of a connection
    without work, as `Pool::log_in` does, and never of one that has work. The pool counts the place in its own role
    (`Role::Place`, `State::places`) until the `Place` is dropped, and then begins the grace it gives after any closed
    connection (`begin_recovery`). `Pool::place` and `Pool::log_in` count `state.serving() + state.places` against
    `state.slots` so a held place does not block letting go of a free idle worker for another login test, `Pool::log_in`
    waits rather than asking when no pool worker is open, and `Pool::quiescent` checks `state.places == 0`.
  - `src/client.rs`: `Client::place`, by a provider's settings id. `src/lib.rs`: `Place` is public.
- `crates/nntp/`: a connection that died without work costs no freeze. Upstream sends nothing over a connection
  without work, so one that died without a sign looked healthy, and what was asked of it waited 10 s. Now it is asked the
  time (`DATE`): in one packet with the first request after 0.1 s without work, and every 10 s without work. Any answer but
  400 proves it alive. Without one after four times the way there and back (at least 0.1 s) what was asked of it is asked
  elsewhere, when another one answers or the plan has room for a new one. The way is the shortest time a login step or
  `DATE` took on that connection, or what answers take now, if that is longer: the TCP connect's time is only the way to
  a proxy, where there is one. With no other way out it is waited for 0.5 s (longer for a far provider, at most 2 s), and
  is closed then if no other one that was there when something else was first asked hears anything either. Else it is closed after 2 s. A tenth of the
  plan, at most 5, stays free (`free_places` in `proof.rs`): only what was asked of a silent or dead connection may open a
  new one there, one for each silent one that still has its place. If those were only late, as many are closed again after
  5 s without work. All of the change:
  - `src/proof.rs` is ours. `src/lib.rs`: `mod proof;`.
  - `src/connection.rs`: `Connection::ask_proof`, `read_proof`, `proof_wait`, `answered_in`, `round_trip` and `login_step`
    (which `authenticate` uses), and its fields `connect` and `answer`; `pay` is
    `pub(crate)`. `Link` has the fields `doubted` and `ask`, and `doubt`, `suspect`, `trust`, `is_doubted`, `last_byte` and
    `idle_for`.
  - `src/transport.rs`: `TrackedTcp::confirm_at_once`, or a provider may hold back what follows its answer for 40 ms.
    It needs the feature `all` of `socket2` (`Cargo.toml`).
  - `src/pool.rs`: `run_loop` asks (`Idle::Check`, `WorkerRun::idle_until`) and closes a dead one with `bury`; a check does
    not make the idle time longer. `Request::let_go` sends its caller elsewhere, and gives
    its download permits back (`Ticket`'s fields `held`, `shared_download` and `download`), or silent connections hold them. `State` has a field `proofs`.
    `wait_fresh_ready`, `has_fresh_fallback`, `fresh_fallback_candidate`, `stream_ready` and `try_early_body` pass over a
    doubted connection, and `worker_with_budget` does while a new one can be made or is being made. While the provider
    still counts the dead ones and none is left (`State::dead_still_count`, `State::next_try`), `blocked` says no, and `worker_with_budget` and
    `open_with_cancel` wait for the next try, not fail. `open_with_cancel` tells `proofs` how a connect ended, for the log.
    `RECOVERY_STEPS` begins at 0.1 s, not 0.25 s.
    A login that hangs, as one does that was under way when the line died, holds others back for eight times the way there
    and back (0.5 to 2 s), not until it times out (`Recovery::probe_until`), and once a request then tries another one
    beside its own (`State::hurried_login`), also for a login in a free place; one that was refused does not count.
    `State::may_open` (`proof.rs`) says how many may be open in `prewarm_inner`, `stream_ready`, `wait_fresh_ready` and
    `worker_with_budget`, the last two with a new argument `rescue` from `fetch_inner`; the admission's limit is still the
    whole plan. `Pool::replace_dead` and `State::has_new` are new, and what `proof.rs` needs is `pub(crate)`.
  - `src/client.rs`: `Client::replace_dead`. The reactor calls it every second while a film is open.
- `crates/nntp/`: how many connections stay open. A provider's plan is one pot for all, and upstream keeps what one job
  opened until it has had no work for its idle time. All of the change:
  - `src/trim.rs` is ours. `src/lib.rs`: `mod trim;`, and `PLAYBACK_MOST` and `playback_limit` are public.
  - `src/pool.rs`: `Worker::is_open`; `Pool::lock` is `pub(crate)`. `Tag` and `AdmissionBudget` have a field `film`, and
    `Pool` has `playback_most`: at that many connections `worker_with_budget` opens none for a film's request that no
    reader waits for (`Pool::makes_do`): that one shares a connection. A reader that has to make do at a start shares one
    at once, and opens its own when the logins take longer than eight ways there and back (0.5 to 2 s). What was asked of
    silent connections may open as many others (`State::replaceable`).
    A second ask for a late article (`fresh`) is a film's too: all of them open `Pool::second_asks` more at most (2, split as
    playback's share is) and then use one that still answers (`Pool::second_ask_makes_do`, also in `wait_fresh_ready`). One reader
    on a line with many late articles opened one more for each, until the plan was full.
    What is let go of may be refused for a while when it is opened again, and that pauses nobody (`State::let_go`), nor
    does `Pool::replace_dead` bring it back (`Proofs::want_at_most`).
  - `src/client.rs`: `Client::playback_most` returns playback's cap for the first healthy level (half its plan, 12 to 50), and `Client::open_and_idle` how many connections are open there and how many of them have no work. `Client::let_go_of_spare` closes connections without work down to a number, and `Client::let_go_of_spare_for_playback` trims each provider to its playback share. The reactor calls them after
    the last Prepare. `Client::prewarm` splits what it is asked for over the providers of a level without opening more in
    total (`trim::shares`); it rounded up for each. `provider_stream_body_ramping` and the new `film_stat` mark a request
    as a film's, as `provider_hedge_with` does, `provider_stream_body` does not. `swap` splits playback's limit (`trim::playback_limit`: half the level's plan, 12 to 50) over the providers of each level.
- `crates/nntp/`: more existence questions than downloads wait on one connection. Upstream sends as many STATs as BODYs
  down one, and counts both alike. Now a connection has places both numbers divide (4 and 10: 20), and a BODY takes more of
  them than a STAT (5 and 2). The lanes, the background's headroom and the shared budget count in them, so who goes first is
  as it was; a pool made without `Pool::with_questions` counts as upstream's. All of the change:
  - `src/room.rs` is ours. `src/lib.rs`: `mod room;`, and `places` is public, for who makes a shared budget.
  - `src/pool.rs`: `Pool` and `Slot` have a field `room`, and what took `pipeline_depth` for a connection's worth of the
    budget takes `Room::places`. `fetch_inner` asks for a STAT's own weight. `run_loop` sends what fits (`Room::fits`) and
    parks what does not. `Worker` and `Member` have a field `line` (`room::Line`) with the places taken on the connection,
    which `Load` counts too (`Load::take`, `AdmissionBudget::cost`): `worker_with_budget` picks the connection with the
    fewest taken, not the fewest requests. `effective_admission`, `Request::command` are `pub(crate)`. `dispatch` puts no
    more STATs in a connection's line than it carries at once: the others wait for a turn (`Taken::wait_turn`), so that a
    BODY is not behind all that dead connections left unanswered. `Request::let_go` ends the turn; for that
    `Ticket::load` lost its underscore.
  - `src/client.rs`, `src/client/checks.rs`, `src/client/diagnostic.rs`: a connection's worth of the budget is
    `Room::places`; `checks.rs` counts the slots for checks by a STAT's own places (`Room::cost`).
- `crates/nntp/`: background work that a press may raise, and stream-lane existence questions behind downloads. All of the change:
  - `src/client.rs`: `Client::background_body` and `Client::background_stat` ask as upstream's `Workload::Queue` and
    `Workload::Health` do, and `Client::stream_stat` asks on `Workload::Stream`, each with a `Demand` passed in by the
    caller (`gate.rs` creates a `Demand::read_ahead()` so existence questions stand behind blocking downloads and ahead of
    background work until promoted in place via `Demand::block()`, and `Demand::wait_connected` hears when a connection
    took it).
  - `src/room.rs`: `background_most`, how many connections of a plan such work may use. `src/lib.rs`: it is public.
- `crates/nntp/`: newly arrived requests are flushed while a connection waits for a reply (including during an idle
  `DATE` proof and across multi-chunk or bandwidth-paced `BODY` reads). Upstream's `run_loop` only checked `state.rx`
  between replies, so any burst that split across the initial flush waited a full round trip and locked into
  alternating partial waves. All of the change:
  - `tests/pipeline_pumping.rs` is ours.
  - `src/room.rs`: `Room::taken`, `Room::fits_more`, and `Room::has_room` count an optional popped head request
    alongside `in_flight`; `Room::fits` delegates to `Room::taken`.
  - `src/connection.rs`: `Pipeline`, `NoopPipeline`, `Connection::flush_within`, `Connection::flush_bounded`,
    `Connection::wait_for_read`, `Connection::wait_for_read_step`, `Connection::read_stat_pumping`,
    `Connection::read_body_pumping`, `Connection::read_status_pumping`, `Connection::read_line_step`,
    `Connection::prepare_proof`, `Connection::poll_proof_until` (replacing `read_proof`), and `bounded_with`;
    `Connection::read_stat`, `Connection::flush`, `Connection::read_body_for`, `Connection::read_line_timeout`, and
    `bounded` delegate to those helpers. `read_line_budget`, `poll_proof_until`, and `read_body_pumping` drain ready
    requests non-blockingly before pacing or socket reads and flush newly arrived requests whenever
    `DrainOutcome::NeedRead` blocks on TCP, keeping the `DRAIN_STALL` deadline across flushes and writes.
  - `src/pool.rs`: `WorkerPipeline` (`pub(crate)`) implements `Pipeline` in `run_loop`, preserving owner boundaries
    and parking any request that does not fit or belongs to another owner; `Slot::room` and `WorkerRun::owner` are
    `pub(crate)` and `Idle::Check` counts `in_flight` on drop.
  - `src/proof.rs`: `prove` drives `Connection::prepare_proof` / `poll_proof_until` with `WorkerPipeline` while
    `!link.is_doubted()`.
- `crates/stream/src/lib.rs`: `start_prewarm` opens at most `client.playback_most()` ahead of need.
- `vendor/simd-yenc/`: its `Cargo.lock`, `fuzz/`, `CHANGELOG.md` and `rust-toolchain.toml` are left out.
- The workspace's own `Cargo.toml` is ours. Its `Cargo.lock` began as upstream's, so shared packages have the versions upstream tests.

Never edit a `.rs` file here, beyond what is listed above: change it upstream, or wrap it in `crates/reactor/`. Not vendored on purpose: `allocator`, `db`, `vfs`,
`webdav`, `mount`, `arr`, `queue`, `health` (no database, no FUSE, no glibc calls: the image is Alpine).
