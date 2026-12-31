# Developing Codename: Kaiju

How Codename: Kaiju is built and tested, and the settings only development uses (the dev switch and the tuning numbers). Using Codename: Kaiju is the [README](README.md)'s part.

## Building it

Use an isolated development environment with the Node.js version the [Dockerfile](Dockerfile) builds on, from the committed lockfiles.

```sh
npm ci
npm run build
cd ui
npm ci
npm run build
```

The Yamata Reactor, the Rust program that checks, prepares and streams (`distributor/`, its contract in [distributor/CONTRACT.md](distributor/CONTRACT.md)), needs the Rust that `distributor/rust-toolchain.toml` names. In the image it is `/app/kaiju-distributor`; `KAIJU_REACTOR_BIN` names another one to run.

```sh
cd distributor
cargo build --locked --bin kaiju-distributor   # makes target/debug/kaiju-distributor
```

## Testing it

```sh
npm run check              # what CI runs: build, the upstream guard, unit tests, typecheck of the tests, the Installer
npm run test:unit
npm run test:integration   # commit first: it rebuilds dist/ from committed code
npm run test:a4            # the built app in a sealed network namespace, on synthetic data only, and its cache across a restart
npm run check:release      # the Installer and what publishes a Version: compile, lint, tests
npm run check:upstream     # the upstream guard alone: nothing of the upstream project is left, in the files or in the build
```

The Yamata Reactor's own tests, in `distributor/`: `cargo fmt --check` and `cargo test --workspace --locked`.

Use fabricated credentials and synthetic fixtures for testing.

## The dev switch

One setting, `devDiagnostics` in `config/config.json`, turns on what only development needs:

- the extra log lines and fields: with it on, every step line ends with `dev: true`, so a log made without it is never read as complete;
- the tuning numbers below.

It is off by default, so it is off in a Version. It has no switch in the settings app; add `"devDiagnostics": true` as a top-level key inside the existing JSON object in `config/config.json` without replacing the other keys:

```json
"devDiagnostics": true
```

## The log

Every line Codename: Kaiju writes passes through [src/utils/appLog.ts](src/utils/appLog.ts), which takes out saved keys and passwords, install keys and what follows an address's `?`. Titles, release names and usernames are written only with **Detailed log** on (the Status page's switch, `detailedLog` in `config.json`, off by default): a line that writes one wraps it in `named()`. The test copies run with it on, since the checks read titles from the log. `tests/integration/app-log.mjs` reads the real server's whole log for what must not be in it.

## The tuning numbers

The tuning numbers are env-only values that change how Codename: Kaiju plays. They live in one list, [src/config/tuning.ts](src/config/tuning.ts), and work only with the dev switch on: with it off each gives its default, and one startup line names those that were set and ignored (`Tuning numbers set but ignored, since the dev switch is off: …`). With it on the startup line names those in use. They are left out of `.env.example`, since a user who set one would change how Codename: Kaiju plays.

| Env | What it sets | Default |
|---|---|---|
| `PLAY_MOVIES_TIMEOUT` | How long the Play entry waits for the Backend to prepare a film's Source, in seconds (0 to 90; 0 sets no limit here). The Yamata Reactor itself gives up after 30 | 30 |
| `PLAY_TV_TIMEOUT` | The same for an episode | 15 |
| `PLAY_SEASON_PACK_TIMEOUT` | The same for an episode in a season pack | 30 |
| `PLAY_CANDIDATE_COUNT` | The Sources the Play-time check checks at once, from the top of the list down (1 to 10) | 3 |
| `PLAY_WHEN_TO_RESOLVE` | When the Play entry begins: `on-results` (the Head start: as soon as a player asks for the list) or `on-tile-selection` (on a press of the Play entry). It overrides the Playback page's Head start setting; with the dev switch off that setting applies | the saved setting, else `on-results` |
| `PLAY_FIRST_SOURCE_SWITCH_MS` | The slow-click time: a clicked list entry still loading after this long gets Pulse Hunt's next Source prepared beside it, and whichever is ready first plays, in milliseconds (0 turns it off, 50000 at most). It overrides the Playback page's seconds; with the dev switch off that setting applies | the saved setting, else 5000 |
| `PLAY_MAX_SELF_REDIRECTS` | The self-redirect limit of a play: how often Codename: Kaiju answers a waiting player with a redirect to itself before it stops redirecting | 500 |

The settings env can set for a user are not tuning numbers and work with the dev switch off: the indexers' search timeout (`SEARCH_TIMEOUT`) and the User-Agent override (`CODENAME_KAIJU_USER_AGENT`). They are in [.env.example](.env.example).
