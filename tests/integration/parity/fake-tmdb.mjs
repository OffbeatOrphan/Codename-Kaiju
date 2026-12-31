// Fake TMDB (API v3) for the integration world: it answers from replies captured from
// api.themoviedb.org for the 15 proof titles (tests/fixtures/tmdb/proof-titles.json, `{ path: [status, body] }`), and
// like TMDB for anything else: an IMDb id it does not know is found nowhere (200, empty results), a title or path it
// does not hold is TMDB's 404 (status_code 34), a wrong or missing key TMDB's 401 (status_code 7).
// A title's details, its parts (alternative_titles, external_ids, release_dates) and append_to_response are composed
// from the captures, so `/tv/1?append_to_response=external_ids` and `/tv/1/external_ids` answer alike, in any order. A
// part the captures do not hold for a title answers 500 naming it: capture it (README in the fixtures folder).
// tests/unit/fake-tmdb-shape.test.ts holds the fake to the captured replies.
// A scenario may add a show TMDB knows under an IMDb id of its own (`addShow`): a captured show's replies, its id, names,
// first air date and alternative titles replaced (a new title no capture holds keeps a captured one's layout).
// A scenario may also give a show's episode its details (`addEpisode`): `/tv/<id>/season/<s>/episode/<e>`, in the
// layout TMDB documents for its episode details, written by hand (no capture holds one yet); an episode it was not given
// is TMDB's 404, as for an episode TMDB does not have.
// A film likewise (`addFilm`): a captured film's replies, its id, names, date and runtime replaced, no alternative
// titles and no release dates. TMDB's search for a film by its name is answered once a scenario has given it a film to
// find there (`addNamesake`), with the added films of exactly that name; until then it is a 404, as any path not held.
// Contract: { url, key, asked[] ("GET /3/<path>?<query>", the key left out), addShow, addEpisode, addFilm, addNamesake }.

export const TMDB_KEY = 'synthetic-tmdb-key';
const REFUSED = { status_code: 7, status_message: 'Invalid API key: You must be granted a valid key.', success: false };
const NOT_FOUND = { success: false, status_code: 34, status_message: 'The resource you requested could not be found.' };
const FOUND_NOTHING = { movie_results: [], person_results: [], tv_results: [], tv_episode_results: [], tv_season_results: [] };

/** `captures`: `{ path: [status, body] }` as tests/fixtures/tmdb/proof-titles.json holds them. */
export async function createFakeTmdb(listen, captures) {
  const found = new Map();   // imdb id -> /find reply
  const details = new Map(); // "tv/209867" -> the title's details, no parts
  const parts = new Map();   // "tv/209867/external_ids" -> the part as appended (no id)
  for (const [path, [status, body]] of Object.entries(captures)) {
    if (status !== 200) continue;
    const u = new URL(path, 'http://tmdb');
    const find = /^\/find\/(tt\d+)$/.exec(u.pathname);
    if (find) { found.set(find[1], body); continue; }
    const m = /^\/(movie|tv)\/(\d+)(?:\/(\w+))?$/.exec(u.pathname);
    if (!m) continue;
    const title = `${m[1]}/${m[2]}`;
    if (m[3]) {
      const { id: _id, ...part } = body;
      parts.set(`${title}/${m[3]}`, part);
      continue;
    }
    const appended = (u.searchParams.get('append_to_response') ?? '').split(',').filter(Boolean);
    const own = { ...body };
    for (const p of appended) { parts.set(`${title}/${p}`, body[p]); delete own[p]; }
    details.set(title, own);
  }
  const asked = [];
  const episodes = new Map(); // "tv/990477/season/1/episode/2" -> the episode's details
  const films = []; // the films a search by name finds: the added ones and their namesakes
  let searchable = false; // addNamesake
  const url = await listen((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const key = u.searchParams.get('api_key') ?? (req.headers.authorization ?? '').replace(/^Bearer /, '');
    u.searchParams.delete('api_key');
    asked.push(`${req.method} ${u.pathname}${u.search}`);
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8' }); res.end(JSON.stringify(body)); };
    if (key !== TMDB_KEY) return json(401, REFUSED);
    const path = u.pathname.replace(/^\/3/, '');
    const find = /^\/find\/([^/]+)$/.exec(path);
    if (find) return json(200, found.get(find[1]) ?? FOUND_NOTHING);
    if (searchable && path === '/search/movie') {
      const query = (u.searchParams.get('query') ?? '').toLowerCase();
      const results = films.filter(f => f.title.toLowerCase() === query);
      return json(200, { page: 1, results, total_pages: 1, total_results: results.length });
    }
    const episode = /^\/(tv\/\d+\/season\/\d+\/episode\/\d+)$/.exec(path);
    if (episode) return episodes.has(episode[1]) ? json(200, episodes.get(episode[1])) : json(404, NOT_FOUND);
    const m = /^\/(movie|tv)\/(\d+)(?:\/(\w+))?$/.exec(path);
    const title = m && `${m[1]}/${m[2]}`;
    if (!title || !details.has(title)) return json(404, NOT_FOUND);
    const notCaptured = p => json(500, { fake: `the fake TMDB holds no ${p} for ${title}: capture it (tests/fixtures/tmdb/README.md)` });
    if (m[3]) {
      if (!['alternative_titles', 'external_ids', 'release_dates'].includes(m[3])) return json(404, NOT_FOUND);
      const part = parts.get(`${title}/${m[3]}`);
      return part === undefined ? notCaptured(m[3]) : json(200, { id: Number(m[2]), ...part });
    }
    const reply = { ...details.get(title) };
    for (const p of (u.searchParams.get('append_to_response') ?? '').split(',').filter(Boolean)) {
      if (!parts.has(`${title}/${p}`)) return notCaptured(p);
      reply[p] = parts.get(`${title}/${p}`);
    }
    return json(200, reply);
  });
  /** A show TMDB knows under `imdbId`: the captured show found under `like`'s IMDb id, as `id` with these names; `externalIds`:
   *  its other IDs TMDB gives, where they differ (`{ imdb_id: null }`: TMDB knows no IMDb ID of it). */
  const addShow = (imdbId, { like, id, name, original, firstAired, alternatives = [], externalIds = {} }) => {
    const hit = found.get(like).tv_results[0];
    const own = { id, name, original_name: original, first_air_date: firstAired };
    found.set(imdbId, { ...FOUND_NOTHING, tv_results: [{ ...hit, ...own }] });
    details.set(`tv/${id}`, { ...details.get(`tv/${hit.id}`), ...own });
    parts.set(`tv/${id}/alternative_titles`, { results: alternatives.map(title => ({ iso_3166_1: 'JP', title, type: '' })) });
    parts.set(`tv/${id}/external_ids`, { ...parts.get(`tv/${hit.id}/external_ids`), imdb_id: imdbId, ...externalIds });
  };
  /** Episode `episode` of season `season` of the show TMDB knows as `id` (addShow's): its details, its `runtime` in
   *  minutes (null: TMDB has none, as for an episode not yet aired). */
  const addEpisode = (id, season, episode, { runtime, name = `Episode ${episode}`, airDate = '2026-03-02' }) => {
    episodes.set(`tv/${id}/season/${season}/episode/${episode}`, {
      air_date: airDate, crew: [], episode_number: episode, episode_type: 'standard', guest_stars: [], name, overview: '',
      id: id * 1000 + season * 100 + episode, production_code: '', runtime, season_number: season, still_path: null,
      vote_average: 0, vote_count: 0,
    });
  };
  /** A film TMDB knows under `imdbId`: the captured film found under `like`'s IMDb id, as `id` with this title, date and
   *  `runtime` (minutes), and optional original title, original language, genre IDs and alternative titles. No `imdbId`
   *  (null): TMDB knows no IMDb ID of it, so it is had by its own number alone. */
  const addFilm = (imdbId, { like, id, title, original = title, language, released, runtime, alternatives = [], genreIds }) => {
    const hit = found.get(like).movie_results[0];
    const own = {
      id, title, original_title: original, release_date: released,
      ...(language ? { original_language: language } : {}),
      ...(genreIds ? { genre_ids: genreIds } : {}),
    };
    if (imdbId) found.set(imdbId, { ...FOUND_NOTHING, movie_results: [{ ...hit, ...own }] });
    films.push({ ...hit, ...own });
    const { genre_ids: _ids, ...detail } = own; // a film's details name its genres instead
    details.set(`movie/${id}`, { ...details.get(`movie/${hit.id}`), ...detail, ...(genreIds ? { genres: genreIds.map(g => ({ id: g, name: `Genre ${g}` })) } : {}), imdb_id: imdbId, runtime });
    parts.set(`movie/${id}/external_ids`, { ...parts.get(`movie/${hit.id}/external_ids`), imdb_id: imdbId });
    parts.set(`movie/${id}/translations`, { translations: [] });
    parts.set(`movie/${id}/alternative_titles`, { titles: alternatives.map(t => ({ iso_3166_1: 'US', title: t, type: '' })) });
    parts.set(`movie/${id}/release_dates`, { results: [] });
  };
  /** Another film TMDB's search by name finds, as `title` of `released`. */
  const addNamesake = (title, released) => {
    searchable = true;
    films.push({ id: 980000 + films.length, title, original_title: title, original_language: 'en', release_date: released, genre_ids: [] });
  };
  return { url, key: TMDB_KEY, asked, addShow, addEpisode, addFilm, addNamesake };
}
