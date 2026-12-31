# The offline anime lists

The lists Codename: Kaiju downloads from GitHub (`src/anime/animeDatabase.ts`), downloaded on 2026-12-01 (the anime names list on 2026-12-30) and trimmed to the entries of its 10 anime proof titles (One Piece, Dragon Ball Super, Attack on Titan, Spy x Family, Demon Slayer, Frieren, Solo Leveling, Jujutsu Kaisen, Chainsaw Man, Your Name): every entry whose IMDb, TMDB or TVDB id is one of theirs or whose AniList id the AniList captures hold (`tests/fixtures/anilist/`), and the names list's, Kitsu-IMDB, Anitrakt and Anime-Lists entries of those entries' MAL, Kitsu, AniList and AniDB ids. Entries are unchanged; the names list is kept minified as published.

- `fribb-anime-list-full.json`: Fribb's `anime-list-full.json`. Its layout has changed from the one `animeDatabase.ts` indexes: `imdb_id` is a list, `themoviedb_id` an object (`{ tv }` or `{ movie: [...] }`), and TVDB's id is `tvdb_id`, not `thetvdb_id`.
- `kitsu-imdb-mapping.json`: TheBeastLT's `imdb_mapping.json`.
- `anitrakt-movies_ex.json`, `anitrakt-tv_ex.json`: Anitrakt's `movies_ex.json` and `tv_ex.json`.
- `anime-lists-anime-list-master.xml`: Anime-Lists' `anime-list-master.xml`.
- `manami-releases-latest.json`: GitHub's reply to `GET /repos/cedya77/anime-offline-database/releases/latest` (`{ status, body }`, release 2026-50), the project that continues Manami's list since it stopped on 2026-07-04, and `manami-anime-offline-database-minified.json`, that release's minified database.
- `github-raw-not-found.json`, `github-api-not-found.json`: GitHub's 404 for a raw file and an API path it does not have.

The fake lists (`tests/integration/parity/fake-anime-lists.mjs`) serve them; `tests/unit/fake-anime-lists-shape.test.ts` holds it to them. When a list changes, download it again and trim it the same way.
