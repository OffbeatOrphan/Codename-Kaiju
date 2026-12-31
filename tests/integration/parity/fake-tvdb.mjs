// Fake TVDB (API v4) for the Parity play-time suite: the episodes of the shows a scenario adds, so a daily show's
// aired date reaches the list as it does from real TVDB. It answers only the calls the title resolver makes for an
// IMDB id (login, /search/remoteid, /series/:id/episodes/default) and its search by a show's name (remake detection),
// and refuses what real TVDB refuses: a wrong API key at login and any other call without the token (401), an unknown
// series (404). Its replies keep the layout of real TVDB's, captured in tests/fixtures/tvdb/
// (tests/unit/fake-tvdb-shape.test.ts holds it to them).
// Given `captures` (tests/fixtures/tvdb/proof-titles.json, `{ path: { status, body } }`, the 15 proof titles), it
// also answers those as captured: search by IMDb id, a show's or film's extended record and translations, a show's
// episodes pages; a show a scenario adds under the same IMDb id comes first. A request the captures do not hold for a
// captured show or film answers 500 naming it: capture it.
// Contract: { url, key, addShow(imdbId, name, episodes[{ season, episode, aired, absolute?, name?, runtime? (minutes; null: none) }], native?, aliases?), addShowById(id, name, episodes)
// (a show found only by its TVDB ID), addTranslation(imdbId, language, name), addNamesake(name, year)
// (TVDB's search by name finds another show of that name), holdSearch(ms) (its search by name answers that late; 0 at
// once), holdTranslation(ms) (an added show's English name likewise), hide(imdbId) (TVDB finds no show
// under it, captured or added, until the returned undo), asked[], searched[] (each search by name's query), logins[] (each login's body),
// tokens[] (the token each accepted call came with; a key has a token of its own, TVDB_TOKENS) }. TVDB_SUBSCRIBER is a
// subscriber key that logs in only with its PIN.

export const TVDB_KEY = 'synthetic-tvdb-key';
/** A subscriber ("user-supported") key: TVDB logs it in only with its PIN. */
export const TVDB_SUBSCRIBER = { key: 'synthetic-tvdb-subscriber-key', pin: '4242' };
/** The token each key logs in to. */
export const TVDB_TOKENS = { [TVDB_KEY]: 'synthetic-tvdb-token', [TVDB_SUBSCRIBER.key]: 'synthetic-tvdb-subscriber-token' };
const PAGE_SIZE = 500;

/** A series record as real TVDB writes it (search and episodes replies), synthetic values. */
function seriesRecord(show) {
  const aired = show.episodes.map(e => e.aired).sort();
  return {
    id: show.id, name: show.native?.name ?? show.name, slug: show.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), image: null,
    nameTranslations: show.native ? [show.native.language, 'eng'] : ['eng'], overviewTranslations: ['eng'],
    aliases: (show.aliases ?? []).map(name => ({ language: 'eng', name })),
    firstAired: aired[0] ?? '', lastAired: aired.at(-1) ?? '', nextAired: '', score: 1,
    status: { id: 1, name: 'Continuing', recordType: 'series', keepUpdated: true },
    originalCountry: 'usa', originalLanguage: show.native?.language ?? 'eng', defaultSeasonType: 1, isOrderRandomized: false,
    lastUpdated: '2026-11-23 00:00:00', averageRuntime: 45, episodes: null, overview: `${show.name}, a synthetic show.`, year: '2026',
  };
}

/** A show as TVDB's search by name lists it (its SearchResult), synthetic values. */
function searchRecord({ id, name, year, translations = {} }) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return {
    objectID: `series-${id}`, aliases: [], country: 'usa', id: `series-${id}`, image_url: '', name, first_air_time: `${year}-01-01`,
    overview: `${name}, a synthetic show.`, primary_language: 'eng', primary_type: 'series', status: 'Ended', type: 'series',
    tvdb_id: String(id), year, slug, overviews: { eng: `${name}, a synthetic show.` }, translations: { ...translations, eng: name }, remote_ids: [], thumbnail: '',
  };
}

/** An episode as real TVDB writes it in a series' episodes page, synthetic values. */
function episodeRecord(show, e, i) {
  return {
    id: show.id * 100 + i, seriesId: show.id, name: e.name ?? `Episode ${e.episode}`, aired: e.aired, runtime: e.runtime === undefined ? 45 : e.runtime,
    nameTranslations: ['eng'], overview: null, overviewTranslations: [], image: null, imageType: null, isMovie: 0,
    seasons: null, number: e.episode, absoluteNumber: e.absolute ?? 0, seasonNumber: e.season, lastUpdated: '2026-11-23 00:00:00',
    finaleType: null, year: e.aired.slice(0, 4),
  };
}

export async function createFakeTvdb(listen, captures = {}) {
  // The shows and films the captures hold ("series/424536"), so a request for one they do not hold is named.
  const captured = new Set(Object.keys(captures).map(p => /^\/v4\/(series|movies)\/(\d+)\//.exec(p)).filter(Boolean).map(m => `${m[1]}/${m[2]}`));
  const shows = new Map(); // imdb id (with "tt") -> { id, name, episodes }
  const hidden = new Set(); // imdb ids TVDB finds nothing under (hide)
  const namesakes = []; // { id, name, year }: other shows a search by name finds (addNamesake)
  const byId = new Map();
  const asked = [];
  const searched = []; // each search by name's query, as asked
  const logins = []; // each login's body, as sent
  const tokens = []; // the token of each call after a login, as accepted
  let nextId = 900001;
  let searchHoldMs = 0; // holdSearch
  let translationHoldMs = 0; // holdTranslation
  const url = await listen(async (req, res) => {
    // Codename: Kaiju can go away mid-request (a suite stops it with SIGKILL): an unanswered read must not end the suite.
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    const u = new URL(req.url, 'http://127.0.0.1'), path = u.pathname;
    asked.push(`${req.method} ${path}`);
    const json = (status, x) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(x)); };
    const refuse = (status, message) => json(status, { status: 'failure', message, data: null });
    if (req.method === 'POST' && path === '/v4/login') {
      let apikey, body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); apikey = body.apikey; } catch { /* no body */ }
      logins.push(body);
      const subscriber = apikey === TVDB_SUBSCRIBER.key && body.pin === TVDB_SUBSCRIBER.pin;
      return apikey === TVDB_KEY || subscriber ? json(200, { status: 'success', data: { token: TVDB_TOKENS[apikey] } }) : refuse(401, 'InvalidAPIKey: apikey invalid');
    }
    const token = Object.values(TVDB_TOKENS).find(t => req.headers.authorization === `Bearer ${t}`);
    if (!token) return json(401, { message: 'Unauthorized' });
    tokens.push(token);
    // A show a scenario adds comes before the captures (its search by IMDb id, its episodes).
    const added = /^\/v4\/search\/remoteid\/([^/]+)$/.exec(path);
    if (added && hidden.has(decodeURIComponent(added[1]))) return json(200, { status: 'success', data: [] });
    const capture = !(added && shows.has(decodeURIComponent(added[1]))) && Object.hasOwn(captures, path + u.search) && captures[path + u.search];
    if (capture) return json(capture.status, capture.body);
    const title = /^\/v4\/(series|movies)\/(\d+)\//.exec(path);
    if (title && captured.has(`${title[1]}/${title[2]}`)) {
      return json(500, { fake: `the fake TVDB holds no ${path + u.search} for ${title[1]}/${title[2]}: capture it (tests/fixtures/tvdb/README.md)` });
    }
    const remote = /^\/v4\/search\/remoteid\/([^/]+)$/.exec(path);
    if (remote) {
      const show = shows.get(decodeURIComponent(remote[1]));
      return json(200, { status: 'success', data: show ? [{ series: seriesRecord(show) }] : [] });
    }
    // A search by name (Codename: Kaiju's remake detection): the added shows of that name and their namesakes, as TVDB's
    // SearchResult (its documented layout: no capture holds one, as the key is private); none for any other name.
    if (path === '/v4/search') {
      if (searchHoldMs > 0) await new Promise(r => setTimeout(r, searchHoldMs));
      searched.push(u.searchParams.get('query') ?? '');
      const query = (u.searchParams.get('query') ?? '').toLowerCase();
      // An added show is found by its name or one of its translations (addTranslation), listing those.
      const found = [...shows.values()].filter(s => s.name.toLowerCase() === query || Object.values(s.translations ?? {}).some(t => t.toLowerCase() === query))
        .map(s => ({ id: s.id, name: s.name, year: '2026', translations: s.translations }))
        .concat(namesakes.filter(n => n.name.toLowerCase() === query));
      return json(200, {
        status: 'success', data: found.map(searchRecord),
        links: { prev: null, self: `${url}${path}${u.search}`, next: null, total_items: found.length, page_size: 50 },
      });
    }
    // An added show in another language: its English name, as TVDB translates it.
    const english = /^\/v4\/series\/(\d+)\/translations\/eng$/.exec(path);
    if (english && byId.get(Number(english[1]))?.native) {
      if (translationHoldMs > 0) await new Promise(r => setTimeout(r, translationHoldMs));
      return json(200, { status: 'success', data: { name: byId.get(Number(english[1])).name, overview: null, language: 'eng', aliases: [] } });
    }
    const eps = /^\/v4\/series\/(\d+)\/episodes\/default$/.exec(path);
    if (eps) {
      const show = byId.get(Number(eps[1]));
      if (!show) return refuse(404, 'NotFoundException: Season not found');
      return json(200, {
        status: 'success',
        data: { series: seriesRecord(show), episodes: show.episodes.map((e, i) => episodeRecord(show, e, i)) },
        links: { prev: null, self: `${url}${path}?page=0`, next: null, total_items: show.episodes.length, page_size: PAGE_SIZE },
      });
    }
    return refuse(404, 'NotFoundException');
  });
  return {
    url,
    key: TVDB_KEY,
    asked,
    searched,
    logins,
    tokens,
    /** A show TVDB knows under this IMDB id, with its episodes ({ season, episode, aired: 'YYYY-MM-DD' }). */
    hide(imdbId) {
      hidden.add(imdbId);
      return () => hidden.delete(imdbId);
    },
    /** `native` ({ name, language }): a show in another language, its TVDB name `native.name` and `name` its English one.
     *  An episode's `absolute` is TVDB's own absolute number for it (0, TVDB's "none", when not given). `aliases`: its
     *  English aliases, as TVDB lists them in the record (`{ language: 'eng', name }`). */
    addShow(imdbId, name, episodes, native, aliases) {
      const show = { id: nextId++, name, episodes, ...(native ? { native } : {}), ...(aliases ? { aliases } : {}) };
      shows.set(imdbId, show);
      byId.set(show.id, show);
    },
    /** A show TVDB knows under its own ID `id`, with its episodes, and under no IMDb ID (an anime of the offline lists). */
    addShowById(id, name, episodes) { byId.set(id, { id, name, episodes }); },
    /** Another show of this name from `year`, which TVDB's search by name finds beside an added one (a remake's
     *  namesake). An added show is from 2026. */
    addNamesake(name, year) { namesakes.push({ id: nextId++, name, year }); },
    /** The added show under `imdbId` has this name in `language` (`deu`): TVDB's search by name finds the show by it
     *  and lists it among the show's translations, as real TVDB's SearchResult does; the title lookup, which reads
     *  only the English translation, does not learn it. */
    addTranslation(imdbId, language, name) {
      const show = shows.get(imdbId);
      show.translations = { ...(show.translations ?? {}), [language]: name };
    },
    /** TVDB's search by name (remake detection) answers `ms` late from now on; 0, at once. */
    holdSearch(ms) { searchHoldMs = ms; },
    /** An added show's English name answers `ms` late from now on; 0, at once. */
    holdTranslation(ms) { translationHoldMs = ms; },
  };
}
