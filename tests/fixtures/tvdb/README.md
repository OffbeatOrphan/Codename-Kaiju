# TVDB v4 replies

Real replies of api4.thetvdb.com, captured on 2026-11-23. Each file is `{ status, body }`. The API key and the token are replaced (`<token>`), and the episodes page is trimmed to its first 5 of 500 episodes.

- `tvdb-v4-login.json`: `POST /v4/login` with a good key.
- `tvdb-v4-login-wrong-key.json`: `POST /v4/login` with a wrong key (401).
- `tvdb-v4-no-token.json`: a call without the token (401).
- `tvdb-v4-search-remoteid.json`: `GET /v4/search/remoteid/tt0115147` (The Daily Show, series 71256).
- `tvdb-v4-series-episodes-default.json`: `GET /v4/series/71256/episodes/default?page=0`, trimmed.
- `tvdb-v4-series-unknown.json`: the episodes of a series TVDB does not know (404).

`proof-titles.json`: TVDB's real replies for the 15 proof titles, captured on 2026-12-01 (key and token never in the file), as `{ path: { status, body } }`, one capture per line. Per title: `GET /v4/search/remoteid/<imdb>`; per show `/v4/series/<id>/extended`, `/translations/eng` and `/translations/jpn`, and every page of `/episodes/default?page=<n>`; per film `/v4/movies/<id>/extended` and its two translations (two `jpn` translations are TVDB's 404). Trimmed to what Codename: Kaiju reads (`src/idResolver.ts`), every key kept so the layout stays TVDB's: in a show's or film's record the fields it does not read are null and its unread lists keep their first element (artworks, characters, seasons, ...); in an episode only id, name, aired, runtime, nameTranslations, number, absoluteNumber and seasonNumber keep their values; a translation keeps name, language and aliases. Every episode of every page is kept (the 9 anime shows' for their numbering; One Piece's three pages). Trimmed by a key-for-key rule, so it can be redone by the same rule.

`tests/unit/fake-tvdb-shape.test.ts` holds the fake TVDB (`tests/integration/parity/fake-tvdb.mjs`) to their layout. The fake answers the proof titles' captured requests as captured and names any other request for one of their shows or films (500). When TVDB changes its replies, capture new ones here.
