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
- `vendor/simd-yenc/`: its `Cargo.lock`, `fuzz/`, `CHANGELOG.md` and `rust-toolchain.toml` are left out.
- The workspace's own `Cargo.toml` is ours. Its `Cargo.lock` began as upstream's, so shared packages have the versions upstream tests.

Never edit a `.rs` file here, beyond what is listed above: change it upstream, or wrap it in `crates/reactor/`. Not vendored on purpose: `allocator`, `db`, `vfs`,
`webdav`, `mount`, `arr`, `queue`, `health` (no database, no FUSE, no glibc calls: the image is Alpine).
