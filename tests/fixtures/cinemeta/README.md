# Cinemeta replies

A real reply of Stremio's Cinemeta (`v3-cinemeta.strem.io`, keyless and public), captured on 2026-11-24: `GET /meta/movie/tt7286456.json` (Joker, 2019), saved as Cinemeta sent it. An ID Cinemeta does not know gets `404` with an HTML page (`Cannot GET /movie/<id>.json`), after a 307 to `cinemeta-live.strem.io`.

The fake Cinemeta (`tests/integration/parity/fake-cinemeta.mjs`) answers a title a scenario adds with this reply, its `id`, `imdb_id`, `name`, `releaseInfo`, `year` and `behaviorHints.defaultVideoId` replaced, so it keeps Cinemeta's layout, and answers any other ID 404 as Cinemeta does. When Cinemeta changes its replies, capture a new one here.

`movie-tt0211915.json` (Amélie, 2001), captured the same way on 2026-11-24: `tests/unit/tmdb-other-names.test.ts` resolves the film's title with it and TMDB's replies (`tests/fixtures/tmdb/`).

`proof-titles.json`: Cinemeta's real replies for the 15 proof titles (the titles are listed in `tests/fixtures/tmdb/README.md`), taken on 2026-12-01 with `GET /meta/<movie|series>/<imdb>.json` (Money Heist after Cinemeta's 307), as `{ path: reply }`. Each episode's `overview` (and `description`) is blanked to keep the file small (One Piece alone has 1,242 episodes); every field and episode is kept. The fake Cinemeta answers these titles with them.

`series-tt0804503.json` (Mad Men), captured the same way on 2026-12-01: `GET /meta/series/tt0804503.json`. The fake Cinemeta answers a show a scenario adds with it, the same fields replaced and its `videos` (one per episode, Cinemeta's layout) made the scenario's episodes.
