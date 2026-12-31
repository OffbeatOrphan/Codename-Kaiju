// Title lookup suite: the stream list for a title in the play-time world (parity/play-time-world.mjs),
// with Cinemeta, TMDB, AniList and the offline anime lists faked on loopback from replies captured for the 15 proof
// titles.
// The one seam the title lookup is tested through.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-TITLE-LOOKUP-001', backend: 'kaiju', boundaries: PLAY_TIME_BOUNDARIES };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

/** Run `fn` with the TMDB key set, as a usual setup has it. */
async function withTmdb(w, fn) {
  const saved = w.configData.searchConfig;
  w.configData.searchConfig = { ...saved, tmdbApiKey: w.tmdb.key };
  try { return await fn(); } finally { w.configData.searchConfig = saved; }
}

/** Run `fn` with the fake TVDB's key set (TVDB knows the shows a scenario adds and the 15 proof titles). */
async function withTvdb(w, fn) {
  const saved = w.configData.searchConfig;
  w.configData.searchConfig = { ...saved, tvdbApiKey: w.tvdb.key };
  try { return await fn(); } finally { w.configData.searchConfig = saved; }
}

const LIST_DOWNLOADS = [
  'https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json',
  'https://api.github.com/repos/cedya77/anime-offline-database/releases/latest',
  'https://github.com/cedya77/anime-offline-database/releases/download/2026-50/anime-offline-database-minified.json',
  'https://raw.githubusercontent.com/TheBeastLT/stremio-kitsu-anime/master/static/data/imdb_mapping.json',
  'https://raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/movies_ex.json',
  'https://raw.githubusercontent.com/rensetsu/db.trakt.extended-anitrakt/main/json/output/tv_ex.json',
  'https://raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list-master.xml',
];

/** One stream list and every search of it in: the list goes out on the first sure Source of any search, and the late
 *  answer (a log line of its own) holds what the others found. */
async function listAndLate(w, type, id) {
  const log = console.log;
  const key = `${type} ${id.split(':')[0]}`;
  let wentEarly = false, cameLate;
  const late = new Promise(r => { cameLate = r; });
  console.log = (...a) => {
    const line = String(a[0]);
    if (line.includes(`The list for ${key} goes out while a search is still out`)) wentEarly = true;
    if (line.includes(`Late answer for ${key}:`)) cameLate();
    log(...a);
  };
  try {
    const streams = await w.list(type, id);
    if (wentEarly) await Promise.race([late, new Promise((_, no) => setTimeout(() => no(new Error(`no late answer for ${key}`)), 10_000).unref())]);
    return streams;
  } finally { console.log = log; }
}

/** What one stream list asked: the indexer's name searches and the fake TMDB's requests. */
async function asked(w, type, id) {
  const names = w.indexer.names.length, tmdb = w.tmdb.asked.length;
  await listAndLate(w, type, id);
  return { names: w.indexer.names.slice(names).map(n => n.q), tmdb: w.tmdb.asked.slice(tmdb) };
}

/** What one stream list asked, and how long it took (ms). */
async function timed(w, type, id) {
  const at = Date.now();
  const seen = await asked(w, type, id);
  return { ...seen, ms: Date.now() - at };
}

/** Run `fn` with the dev switch on (or as `dev` says), its console lines caught: { result, steps } (the `[KAIJU-STEP]`
 *  lines as objects). */
async function withSteps(w, fn, dev = true) {
  const lines = [], saved = { log: console.log, dev: w.configData.devDiagnostics };
  console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  w.configData.devDiagnostics = dev;
  try {
    const result = await fn();
    await new Promise(r => setImmediate(r));
    return { result, steps: lines.filter(l => l.includes('[KAIJU-STEP] ')).map(l => JSON.parse(l.split('[KAIJU-STEP] ')[1])) };
  } finally { console.log = saved.log; w.configData.devDiagnostics = saved.dev; }
}

/** The fake indexer's Sources for a name query (a link of its own; the list only names them), each a size of its own
 *  (two Sources of one size would be proof by size). */
const offerNamed = (w, q, titles) => w.indexer.offerByName(q, titles.map((title, i) => ({ title, link: `${w.indexer.url}/${encodeURIComponent(q)}-${i}.nzb`, size: (1 + i) * 1024 ** 3 + q.length * 1024 ** 2 })));

/** What one stream list asked by name, and each search line's way with its kept results ([release, flow, proof]). */
async function searched(w, type, id) {
  const names = w.indexer.names.length;
  const { steps } = await withSteps(w, () => listAndLate(w, type, id));
  const ways = {};
  for (const s of steps.filter(s => s.step === 'search' && s.source === 'Parity')) {
    ways[s.way] = s.results.filter(r => r.flow !== 'dropped').map(r => [r.release, r.flow, r.proof ?? null]);
  }
  return { names: w.indexer.names.slice(names).map(n => n.q), ways };
}

/** Run `fn` with the dev switch on, so the search writes its step lines, and collect Codename: Kaiju's log lines. */
async function withSearchLines(w, fn) {
  const saved = { dev: w.configData.devDiagnostics, log: console.log };
  const lines = [];
  w.configData.devDiagnostics = true;
  console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  try {
    const result = await fn();
    const search = lines.filter(l => l.includes('[KAIJU-STEP] ')).map(l => JSON.parse(l.split('[KAIJU-STEP] ')[1])).filter(s => s.step === 'search');
    return { result, search };
  } finally {
    console.log = saved.log;
    w.configData.devDiagnostics = saved.dev;
  }
}

/** The names an episode's name queries asked by: each query's text without its episode, season or episode marker, or
 *  its number counted straight through. */
const namesAsked = queries => [...new Set(queries.map(q => q.replace(/ (S\d\dE\d\d|S\d\d|E\d\d|\d{2,4})$/, '')))];

/** Each kept release of the search lines with its Search Flow mark and the ways that found it. */
function marksOf(search) {
  const out = {};
  for (const line of search) {
    for (const r of line.results ?? []) {
      if (r.flow === 'dropped') continue;
      const m = out[r.release] ??= { flow: r.flow, proof: r.proof, ways: [] };
      if (!m.ways.includes(line.way)) m.ways.push(line.way);
    }
  }
  return out;
}

/** An episode's release on the suite's indexer (its link a copy the indexer does not hold: never grabbed here), its size
 *  its own (`mb`), so no two are one upload's size (Search Flow's size proof). */
const episodeRelease = (w, name, episode, tag, mb) => ({
  title: `${name.replaceAll(' ', '.')}.S01E${String(episode).padStart(2, '0')}.1080p.WEB.H264-${tag}`,
  link: w.indexer.nzbLink(`${tag}-${episode}`), size: mb * 1024 ** 2,
});

/** Codename: Kaiju started again over the same folder, its stores kept (parity/title-lookup-child.mjs), asked for one episode:
 *  { names, anilist } its list asked. */
async function restartedAsk(episode) {
  const child = spawn(process.execPath, [root + '/parity/title-lookup-child.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, EPISODE: episode } });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const code = await new Promise(r => child.on('close', r));
  const line = out.split('\n').find(l => l.startsWith('TITLE LOOKUP CHILD RESULT '));
  assert.ok(code === 0 && line, `the restarted Codename: Kaiju answered (exit ${code}): ${err.slice(-2000)}`);
  return JSON.parse(line.slice('TITLE LOOKUP CHILD RESULT '.length));
}

/** Run `fn` with the suite's indexer listing these IDs for films and shows (`tvdbid`, ...), beside the name search. */
async function withIds(w, ids, fn) {
  const saved = w.configData.indexers;
  const params = ['q', ...ids];
  w.configData.indexers = [{ ...saved[0], caps: { version: 2, movieSearchParams: params, tvSearchParams: [...params, 'season', 'ep'] } }];
  try { return await fn(); } finally { w.configData.indexers = saved; }
}

/** The IDs an indexer was asked by since its search number `from`, as `param=value`, in order of name. */
const idsSince = (indexer, from) => indexer.searches.slice(from).flatMap(s => Object.entries(s.ids).map(([k, v]) => `${k}=${v}`)).sort();

/** Run `fn` with Cinemeta, TMDB and TVDB each held past its 2 s, so that no place names the title in time. */
async function withSourcesHeld(w, fn) {
  const sources = [w.cinemeta.source, w.tmdb.source, w.tvdb.source];
  for (const s of sources) s.hold(4000);
  try { return await fn(); } finally { for (const s of sources) s.hold(0); }
}

/** Wait until the sources held have answered, and what was asked after them (TVDB's requests after its login) too. */
async function sourcesAnswered(w) {
  await Promise.all([w.cinemeta.source, w.tmdb.source, w.tvdb.source].map(s => s.answered()));
  await new Promise(r => setTimeout(r, 500));
}

/** What an indexer was asked since its search number `from` and its name query number `names`: the IDs, the name
 *  queries' text, and how many searches went out by no ID (one whose text is empty counts here alone). */
const askedSince = (indexer, { searches, names }) => ({
  ids: idsSince(indexer, searches), names: indexer.names.slice(names).map(n => n.q),
  byNoId: indexer.searches.slice(searches).filter(s => Object.keys(s.ids).length === 0).length,
});
const askedSoFar = indexer => ({ searches: indexer.searches.length, names: indexer.names.length });

/** Search memory holds `name` for a show, from its Cinemeta name, as after a play of a Source found by it. */
async function remember(w, show, name, numbering = 'season') {
  const { playedFrom } = await w.load('play/searchMemory');
  playedFrom({ show, type: 'series' }, { title: name, foundBy: [`name:cinemeta:${numbering} "${name}"`] });
}

/** The title lookup's fixed limit per source: 2 s. A list waits no longer than it, plus the search's own time. */
const LIMIT_MS = 2000, SEARCH_MS = 800;

/** Three anime the offline lists know by name and TVDB ID and by no IMDb ID, each in its second season on TVDB (no
 *  captured entry is so). The fake TVDB does not know the last. */
const NO_IMDB = {
  slow: { kitsu: 990001, tvdb: 991001, season: 2, title: 'Codename Kaiju Tide Runner' },
  down: { kitsu: 990002, tvdb: 991002, season: 2, title: 'Codename Kaiju Dune Runner' },
  unknown: { kitsu: 990003, tvdb: 991003, season: 2, title: 'Codename Kaiju Cave Runner' },
};
/** Two anime whose IMDb ID the offline lists know, with no Kitsu title: their main name comes from the sources asked
 *  alone. Each has its second cour (from its season's episode 13) as an entry of its own, which Manami names. */
const COURS = {
  played: { imdb: 'tt0481005', tvdb: 991005, title: 'Codename Kaiju Cour Harbor' },
  fresh: { imdb: 'tt0481006', tvdb: 991006, title: 'Codename Kaiju Cour Meadow' },
};
const courEntries = Object.values(COURS).flatMap(({ imdb, tvdb, title }) => [
  { kitsu: tvdb * 10, anidb: tvdb * 10, imdb, tvdb, season: 1, title },
  { kitsu: tvdb * 10 + 1, anidb: tvdb * 10 + 1, imdb, tvdb, season: 1, offset: 12, title: `${title} Part 2` },
]);
/** The episodes of two seasons of 24 and 12, as TVDB lists them: S02E05 is the 29th counted straight through. */
const TWO_SEASONS = [24, 12].flatMap((count, i) => Array.from({ length: count }, (_, e) => ({ season: i + 1, episode: e + 1, aired: `2026-0${i + 1}-${String(e + 1).padStart(2, '0')}` })));

const scenarios = [
  {
    // The seam every title lookup test goes through. Codename: Kaiju is unchanged: it downloads the lists
    // at startup, names the episode from Cinemeta and the film from TMDB; AniList is first asked when the title lookup
    // asks it.
    name: 'the stream lists of an anime episode and a foreign film are asked by the names the fakes hold',
    run: async w => withTmdb(w, async () => {
      assert.deepEqual([...w.animeLists.asked].sort(), [...LIST_DOWNLOADS].sort(), 'every offline list came from the fake lists');
      // Frieren S01E05: the lists' Kitsu title, "Sousou no Frieren", names it, its top 3 other names after it:
      // TMDB's English name, then the names given most: the two romanisations both TMDB (for one country
      // each) and Manami give.
      const anime = await asked(w, 'series', 'tt22248376:1:5');
      const frierenNames = ['Sousou no Frieren', 'Frieren Beyond Journeys End', 'Soso no Frieren', 'Soso no Furiren'];
      assert.deepEqual(namesAsked(anime.names), frierenNames, 'the anime episode asked by its Kitsu title, then its other names');
      // Each name also by the episode counted straight through, from the first search.
      for (const n of frierenNames) assert.ok(anime.names.includes(`${n} 05`), `${n} 05 asked: ${JSON.stringify(anime.names)}`);
      assert.ok(!anime.names.some(n => / E05$/.test(n)), 'no zero-result absolute fallback for anime');
      // Parasite (Korean film): TMDB names it.
      const film = await asked(w, 'movie', 'tt6751668');
      assert.ok(film.tmdb.includes('GET /3/find/tt6751668?external_source=imdb_id'), JSON.stringify(film.tmdb));
      assert.ok(film.tmdb.includes('GET /3/movie/496243?append_to_response=release_dates%2Calternative_titles'), JSON.stringify(film.tmdb));
      // Asked first by TMDB's name and year; a foreign film by its alternative titles too.
      assert.equal(film.names[0], 'Parasite 2019', 'the film asked by TMDB\'s name and year');
      assert.ok(film.names.includes('Gisaengchung 2019'), JSON.stringify(film.names));
      return { anime, film };
    }),
  },
  {
    // The title's other names reach Kaiju Search as one
    // ordered list, each tagged with where it came from and how it is asked (the asked first, then the names only
    // proof), and whether they are asked at once: an anime's are; a show's Cinemeta name, beside TVDB's, is not.
    name: 'Kaiju Search receives the title\'s other names as one ordered list, each tagged',
    run: async w => withTmdb(w, async () => {
      const { search } = await withSearchLines(w, () => w.list('series', 'tt22248376:1:11'));
      const anime = search.find(s => s.other_names);
      assert.ok(anime, `a search line names the other names: ${JSON.stringify(search.map(s => Object.keys(s)))}`);
      assert.equal(anime.at_once, true, 'an anime\'s other names are asked at once');
      const asks = anime.other_names.map(n => n.ask);
      assert.deepEqual(anime.other_names.filter(n => n.ask === 'asked').map(n => [n.name, n.from]),
        [['Frieren: Beyond Journey\'s End', 'tmdb'], ['Soso no Frieren', 'tmdb'], ['Soso no Furiren', 'tmdb']], JSON.stringify(anime.other_names));
      assert.deepEqual(asks, [...asks].sort((a, b) => ['asked', 'short', 'proof'].indexOf(a) - ['asked', 'short', 'proof'].indexOf(b)), 'the asked first, the proof last');
      assert.ok(asks.includes('proof') && anime.other_names.every(n => n.name && n.from), JSON.stringify(anime.other_names));
      const show = 'tt0382401';
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Fold Harbor', year: '2026', episodes: [{ season: 1, episode: 1 }] });
      w.tvdb.addShow(show, 'Codename Kaiju Fold Harbor Lights', [{ season: 1, episode: 1, aired: '2026-08-01' }]);
      const plain = (await withTvdb(w, () => withSearchLines(w, () => w.list('series', `${show}:1:1`)))).search.find(s => s.other_names);
      assert.deepEqual([plain.at_once, plain.other_names], [false, [{ name: 'Codename Kaiju Fold Harbor', from: 'cinemeta', ask: 'asked' }]]);
      return { anime: anime.other_names, plain: plain.other_names };
    }),
  },
  {
    // TMDB's name is an anime's other name too (no longer skipped for anime): with Cinemeta down and no TVDB key,
    // Frieren's English name is TMDB's, and what it finds says so. (Before any scenario asks TVDB of Frieren: its answer is
    // kept.)
    name: 'an anime is asked by TMDB\'s name, and found-by says it came from TMDB',
    run: async w => withTmdb(w, async () => {
      const id = 'tt22248376', episode = 9;
      const english = episodeRelease(w, 'Frieren Beyond Journeys End', episode, 'CKO4', 1700);
      w.indexer.offerByName('Frieren Beyond Journeys End S01E09', [english]);
      w.cinemeta.source.down();
      let seen;
      try { seen = await withSearchLines(w, () => asked(w, 'series', `${id}:1:${episode}`)); } finally { w.cinemeta.source.up(); }
      const { result, search } = seen;
      assert.equal(namesAsked(result.names)[1], 'Frieren Beyond Journeys End', JSON.stringify(result.names));
      const marks = marksOf(search);
      assert.deepEqual(marks[english.title]?.ways, ['name:tmdb:season "Frieren: Beyond Journey\'s End"'], JSON.stringify(marks));
      assert.equal(marks[english.title].flow, 'sure');
      return { names: result.names, marks };
    }),
  },
  {
    // TVDB held past its 2 s does not hold the list; its late answer is kept, and the show's next episode is named
    // by it at once.
    name: 'a source held past its 2 s leaves its facts out, and the next request uses its late answer at once',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const show = 'tt0382101';
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Lookup Harbor', year: '2026', episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      w.tvdb.addShow(show, 'Codename Kaiju Lookup Harbor Lights', [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-01-0${e}` })));
      w.tvdb.source.hold(4000);
      let held;
      try { held = await timed(w, 'series', `${show}:1:1`); } finally { w.tvdb.source.hold(0); }
      assert.ok(held.ms < LIMIT_MS + SEARCH_MS, `the list took ${held.ms} ms with TVDB held 4 s`);
      assert.equal(held.names[0], 'Codename Kaiju Lookup Harbor S01E01', 'asked by Cinemeta\'s name, TVDB\'s left out');
      await w.tvdb.source.answered();
      await new Promise(r => setTimeout(r, 500)); // TVDB's requests after its login, answered at once
      const next = await timed(w, 'series', `${show}:1:2`);
      assert.ok(next.ms < SEARCH_MS, `the next list took ${next.ms} ms`);
      assert.equal(next.names[0], 'Codename Kaiju Lookup Harbor Lights S01E02', 'the next episode asked by TVDB\'s late name');
      return { held, next };
    })),
  },
  {
    // A late answer is kept for the title's next request, a replay of the same episode too. With TVDB
    // held past its 2 s the list is asked by Cinemeta's name and finds nothing; once TVDB's answer is in, the same
    // episode asked again is searched again, by TVDB's name, and lists its Source (not the empty list, cached 2.5 h).
    name: 'a replay after a late answer is searched again with it',
    run: async w => withTvdb(w, async () => {
      const show = 'tt0382103', id = `${show}:1:1`;
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Replay Harbor', year: '2026', episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      w.tvdb.addShow(show, 'Codename Kaiju Replay Harbor Lights', [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-05-0${e}` })));
      w.indexer.offerByName('Codename Kaiju Replay Harbor Lights S01E01', [episodeRelease(w, 'Codename Kaiju Replay Harbor Lights', 1, 'CKRP1', 1250)]);
      const listAsked = async () => {
        const names = w.indexer.names.length;
        const streams = await w.list('series', id);
        return { names: w.indexer.names.slice(names).map(n => n.q), listed: streams.some(s => JSON.stringify(s).includes('CKRP1')) };
      };
      w.tvdb.source.hold(4000);
      let first;
      try { first = await listAsked(); } finally { w.tvdb.source.hold(0); }
      assert.equal(first.names[0], 'Codename Kaiju Replay Harbor S01E01', 'asked by Cinemeta\'s name, TVDB\'s left out');
      assert.equal(first.listed, false, 'nothing found by Cinemeta\'s name');
      await w.tvdb.source.answered();
      await new Promise(r => setTimeout(r, 500)); // TVDB's requests after its login, answered at once
      const replay = await listAsked();
      assert.ok(replay.names.includes('Codename Kaiju Replay Harbor Lights S01E01'), `the replay is searched again, by TVDB's late name: ${JSON.stringify(replay.names)}`);
      assert.equal(replay.listed, true, 'the replay lists the Source TVDB\'s name finds');
      return { first, replay };
    }),
  },
  {
    // Remake detection (TVDB's search by the show's name) stays inside the
    // lookup's one 2 s. With Cinemeta answering at 1.8 s and TVDB's search by name slow, the cold list of a remade show
    // ("Codename Kaiju Remake Harbor", 2026, beside a namesake of 1994) does not wait past the limit; the search's late
    // answer is kept, and the show's next episode leaves out the other version's.
    name: 'a remade show\'s remake check stays inside the lookup\'s 2 s, and its late answer is kept',
    run: async w => withTvdb(w, async () => {
      const show = 'tt0382301', name = 'Codename Kaiju Remake Harbor';
      w.cinemeta.addShow(show, { name, year: '2026', episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      w.tvdb.addShow(show, name, [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-06-0${e}` })));
      w.tvdb.addNamesake(name, '1994');
      const versions = e => [`Codename.Kaiju.Remake.Harbor.2026.S01E0${e}.1080p.WEB.H264-CKRM${e}A`, `Codename.Kaiju.Remake.Harbor.1994.S01E0${e}.1080p.WEB.H264-CKRM${e}B`];
      for (const e of [1, 2]) offerNamed(w, `${name} S01E0${e}`, versions(e));
      w.cinemeta.source.hold(1800);
      w.tvdb.holdSearch(3000);
      let ms;
      const at = Date.now();
      try { await w.list('series', `${show}:1:1`); ms = Date.now() - at; } finally { w.cinemeta.source.hold(0); w.tvdb.holdSearch(0); }
      assert.ok(ms < LIMIT_MS + SEARCH_MS, `the list took ${ms} ms with TVDB's search by name held 3 s`);
      await new Promise(r => setTimeout(r, 3000 - (Date.now() - at) + 500)); // the search's late answer
      // With its late searches in: one still on its way would count as the next scenario's first.
      const listed = (await listAndLate(w, 'series', `${show}:1:2`)).map(s => JSON.stringify(s));
      assert.ok(listed.some(s => s.includes('CKRM2A')), `this version's episode is listed: ${JSON.stringify(listed)}`);
      assert.ok(!listed.some(s => s.includes('CKRM2B')), `the 1994 version's episode is left out: ${JSON.stringify(listed)}`);
      return { ms, next: listed.length };
    }),
  },
  {
    // Each fact from the best source that answered. A film: TMDB before Cinemeta. A show: TVDB, then TMDB, then
    // Cinemeta. Cinemeta's names here are its own fake ones, so the name asked by says which source gave it.
    name: 'each fact comes from the best source that answered, for a show and for a film',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      w.cinemeta.add('tt0211915', { name: 'Codename Kaiju Cinemeta Amelie', year: '2002' });
      const film = await asked(w, 'movie', 'tt0211915');
      assert.equal(film.names[0], 'Amelie 2001', 'the film by TMDB\'s name and year');
      // Squid Game: TVDB (a name of its own here) before TMDB and Cinemeta.
      w.tvdb.addShow('tt10919420', 'Codename Kaiju TVDB Squid Game', [{ season: 1, episode: 1, aired: '2021-09-17' }]);
      const tvdbShow = await asked(w, 'series', 'tt10919420:1:1');
      assert.equal(tvdbShow.names[0], 'Codename Kaiju TVDB Squid Game S01E01', 'the show by TVDB\'s name');
      // Money Heist: TVDB does not know it, so TMDB's name before Cinemeta's.
      w.cinemeta.addShow('tt6468322', { name: 'Codename Kaiju Cinemeta Heist', year: '2017', episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      // TVDB's capture knows Money Heist ("Money Heist", its English title): hidden here.
      const unhide = w.tvdb.hide('tt6468322');
      let tmdbShow;
      try { tmdbShow = await asked(w, 'series', 'tt6468322:1:1'); } finally { unhide(); }
      assert.equal(tmdbShow.names[0], 'Money Heist S01E01', 'the show by TMDB\'s name, TVDB having none');
      return { film, tvdbShow, tmdbShow };
    })),
  },
  {
    // A show's year from the best place that answered, TVDB, then TMDB, then Cinemeta. A release dated the
    // show's year and with no episode marker is a maybe the loose rule keeps only by that year (it drops one dated more
    // than a year off): TVDB's 2026 over Cinemeta's 2019 for a show both know, TMDB's 2017 over Cinemeta's 2015 for
    // Money Heist with TVDB's capture hidden.
    name: 'a show\'s year comes from TVDB, then TMDB, then Cinemeta',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const show = 'tt0382104', name = 'Codename Kaiju Year Harbor';
      w.cinemeta.addShow(show, { name, year: '2019', episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      w.tvdb.addShow(show, name, [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-07-0${e}` })));
      const tvdbDated = 'Codename.Kaiju.Year.Harbor.2026.1080p.WEB.H264-CKYR1';
      offerNamed(w, `${name} S01E01`, [tvdbDated]);
      const byTvdb = await searched(w, 'series', `${show}:1:1`);
      assert.deepEqual(byTvdb.ways['name:main:season'], [[tvdbDated, 'maybe', null]], `kept by TVDB's year: ${JSON.stringify(byTvdb.ways)}`);
      w.cinemeta.addShow('tt6468322', { name: 'Codename Kaiju Cinemeta Heist', year: '2015', episodes: [1, 2, 3, 4].map(e => ({ season: 1, episode: e })) });
      const tmdbDated = 'Money.Heist.2017.1080p.WEB.H264-CKYR2';
      offerNamed(w, 'Money Heist S01E04', [tmdbDated]);
      const unhide = w.tvdb.hide('tt6468322');
      let byTmdb;
      try { byTmdb = await searched(w, 'series', 'tt6468322:1:4'); } finally { unhide(); }
      assert.deepEqual(byTmdb.ways['name:main:season'], [[tmdbDated, 'maybe', null]], `kept by TMDB's year: ${JSON.stringify(byTmdb.ways)}`);
      return { byTvdb, byTmdb };
    })),
  },
  {
    // An episode's facts from TVDB before Cinemeta. The number counted straight through that the absolute
    // fallback asks when the name found nothing is TVDB's own (S02E02: TVDB numbers it 7), else TVDB's count of the
    // seasons before (S02E03, which TVDB has not numbered: 4 + 3), not Cinemeta's (3 episodes before season 2).
    name: 'an episode\'s number counted straight through comes from TVDB before Cinemeta',
    run: async w => withTvdb(w, async () => {
      const show = 'tt0382105', name = 'Codename Kaiju Count Harbor';
      const cinemeta = [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3]];
      w.cinemeta.addShow(show, { name, year: '2026', episodes: cinemeta.map(([season, episode]) => ({ season, episode })) });
      const tvdb = [[1, 1, 1], [1, 2, 2], [1, 3, 3], [1, 4, 4], [2, 1, 6], [2, 2, 7], [2, 3, 0]]; // season 1 holds a fourth episode
      w.tvdb.addShow(show, name, tvdb.map(([season, episode, absolute], i) => ({ season, episode, absolute, aired: `2026-08-${String(i + 1).padStart(2, '0')}` })));
      const own = await searched(w, 'series', `${show}:2:2`);
      assert.ok(own.names.includes(`${name} E07`) && !own.names.includes(`${name} E05`), `asked by TVDB's own number: ${JSON.stringify(own.names)}`);
      w.forgetAnswers(); // both episodes are asked by the number 7
      const counted = await searched(w, 'series', `${show}:2:3`);
      assert.ok(counted.names.includes(`${name} E07`) && !counted.names.includes(`${name} E06`), `asked by TVDB's count: ${JSON.stringify(counted.names)}`);
      return { own: own.names, counted: counted.names };
    }),
  },
  {
    // Each source down in turn; the list still comes, at once, from the others (Cinemeta the backstop with no key).
    name: 'with each source down in turn the list still comes, from the others',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const down = async (source, type, id) => {
        source.down();
        try { return await timed(w, type, id); } finally { source.up(); }
      };
      // Cinemeta down: Money Heist named by TMDB, the one place left that knows it: TVDB's capture is hidden, and
      // the offline anime lists do not know it (they name Dragon Ball Super by its Kitsu title whatever TMDB says).
      const unhide = w.tvdb.hide('tt6468322');
      let noCinemeta;
      try { noCinemeta = await down(w.cinemeta.source, 'series', 'tt6468322:1:3'); } finally { unhide(); }
      assert.equal(noCinemeta.names[0], 'Money Heist S01E03', 'named by TMDB with Cinemeta down');
      // TMDB down: a film named by Cinemeta.
      w.cinemeta.add('tt0382201', { name: 'Codename Kaiju Lookup Lantern', year: '2026' });
      const noTmdb = await down(w.tmdb.source, 'movie', 'tt0382201');
      assert.equal(noTmdb.names[0], 'Codename Kaiju Lookup Lantern 2026', 'named by Cinemeta with TMDB down');
      // TVDB down: a show it knows named by Cinemeta.
      w.cinemeta.addShow('tt0382202', { name: 'Codename Kaiju Lookup Ferry', year: '2026', episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      w.tvdb.addShow('tt0382202', 'Codename Kaiju Lookup Ferry Line', [{ season: 1, episode: 1, aired: '2026-01-01' }]);
      const noTvdb = await down(w.tvdb.source, 'series', 'tt0382202:1:1');
      assert.equal(noTvdb.names[0], 'Codename Kaiju Lookup Ferry S01E01', 'named by Cinemeta with TVDB down');
      for (const [what, seen] of Object.entries({ noCinemeta, noTmdb, noTvdb })) {
        assert.ok(seen.ms < LIMIT_MS, `${what}: the list took ${seen.ms} ms`);
      }
      return { noCinemeta, noTmdb, noTvdb };
    })),
  },
  {
    // Fribb's list keeps an entry's IMDb ids in a list and its TVDB id as tvdb_id now. An anime asked by its IMDb
    // or TVDB id is found there (its Kitsu title names it), and a kitsu: request, which takes the IMDb id from Fribb, no
    // longer crashes.
    name: 'an anime asked by its IMDb id, its Kitsu id or its TVDB id is found in Fribb\'s list',
    run: async w => {
      const byImdb = await asked(w, 'series', 'tt22248376:1:3');
      assert.equal(byImdb.names[0], 'Sousou no Frieren S01E03', 'asked first by the Kitsu title Fribb\'s entry leads to');
      const byKitsu = await asked(w, 'series', 'kitsu:46474:5');
      assert.ok(byKitsu.names.some(n => n.startsWith('Sousou no Frieren')), JSON.stringify(byKitsu.names));
      // By its TVDB id: TVDB names it (its English title), Fribb's entry leads to the Kitsu title.
      const tvdbAsked = w.tvdb.asked.length;
      const byTvdb = await withTvdb(w, () => asked(w, 'series', 'tvdb:424536:1:4'));
      assert.ok(w.tvdb.asked.slice(tvdbAsked).includes('GET /v4/series/424536/extended'), JSON.stringify(w.tvdb.asked.slice(tvdbAsked)));
      assert.equal(byTvdb.names[0], 'Sousou no Frieren S01E04', JSON.stringify(byTvdb.names));
      return { byImdb, byKitsu, byTvdb };
    },
  },
  {
    // An anime is asked by its main name (the lists' Kitsu title) and at most 3 other names, the most common first:
    // the English name (TVDB's here), the romaji (the main name already), then the names given most, among as many in
    // the places' order: TVDB's aliases "Frieren of the Funeral" (TMDB's too) and "Frieren" (Manami's too), given
    // as often as TMDB's and Manami's romanisations ("Sósó no Frieren", "Sōsō no Furīren"), which rank after them. A
    // release named by any other name of the title is sure, by the name asked by or, found by its IMDb id, by one not
    // asked by ("Soso no Furiren", a name no asked one is part of); one naming another episode is not. Found-by names
    // the other name and its origin.
    name: 'an anime is asked by exactly its top 3 other names, and a release named by an other name is sure',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const id = 'tt22248376', episode = 7;
      const asked3 = episodeRelease(w, 'Frieren', episode, 'CKO1', 1400);
      const unasked = episodeRelease(w, 'Soso no Furiren', episode, 'CKO2', 1500);
      const otherEpisode = episodeRelease(w, 'Soso no Furiren', 8, 'CKO3', 1600);
      w.indexer.offerByName('Frieren S01E07', [asked3]);
      w.indexer.offer(id, [unasked, otherEpisode]);
      const { result, search } = await withSearchLines(w, () => asked(w, 'series', `${id}:1:${episode}`));
      assert.deepEqual(namesAsked(result.names), ['Sousou no Frieren', 'Frieren Beyond Journeys End', 'Frieren of the Funeral', 'Frieren'],
        `asked by the main name and its top 3 other names: ${JSON.stringify(result.names)}`);
      const marks = marksOf(search);
      assert.equal(marks[asked3.title]?.flow, 'sure', `named by an other name asked by: ${JSON.stringify(marks)}`);
      assert.deepEqual(marks[asked3.title].ways, ['name:tvdb:season "Frieren"'], 'found by the other name, from TVDB, in its season');
      assert.equal(marks[unasked.title]?.flow, 'sure', `named by an other name not asked by: ${JSON.stringify(marks)}`);
      assert.equal(marks[unasked.title].proof, 'other name');
      assert.notEqual(marks[otherEpisode.title]?.flow, 'sure', `another episode is never sure: ${JSON.stringify(marks)}`);
      return { names: result.names, marks };
    })),
  },
  {
    // An anime episode is asked by its number counted straight through from the first search, beside SxxEyy,
    // even when SxxEyy found a Source. Only TVDB's own absolute number is proof: a number counted from the seasons
    // before misses what TVDB files in season 0 (One Piece's 2013 special is absolute 590), so One Piece S23E24, 1154
    // episodes before season 23 on Cinemeta and TVDB, counts 1178 where TVDB and fansubs say 1179. Without TVDB the
    // counted 1178 is asked and a release numbered so stays a maybe; with TVDB, S23E25 is asked by TVDB's 1180 (not the
    // counted 1179), and a release numbered so is sure.
    name: 'a long-running anime episode is asked by its absolute number in the first search, and only TVDB\'s own number is proof',
    run: async w => {
      offerNamed(w, 'One Piece S23E24', ['One.Piece.S23E24.1080p.WEB.H264-CKAbs']);
      const counted = '[CKSubs] One Piece - 1178 (1080p) [C3D4E5F6].mkv';
      offerNamed(w, 'One Piece 1178', [counted]);
      const seen = await searched(w, 'series', 'tt0388629:23:24');
      assert.ok(seen.names.includes('One Piece S23E24'), JSON.stringify(seen.names));
      assert.ok(seen.names.includes('One Piece 1178'), `asked by its counted number: ${JSON.stringify(seen.names)}`);
      assert.ok(!seen.names.some(n => /\bE1178\b/.test(n)), 'no zero-result fallback for anime');
      assert.deepEqual(seen.ways['name:main:absolute'], [[counted, 'maybe', null]], `found by the main name counted straight through, and no proof: ${JSON.stringify(seen.ways)}`);
      const own = '[CKSubs] One Piece - 1180 (1080p) [D4E5F6A7].mkv';
      offerNamed(w, 'One Piece 1180', [own]);
      const tvdb = await withTvdb(w, () => searched(w, 'series', 'tt0388629:23:25'));
      assert.ok(tvdb.names.includes('One Piece 1180') && !tvdb.names.includes('One Piece 1179'), `asked by TVDB's own number: ${JSON.stringify(tvdb.names)}`);
      assert.deepEqual(tvdb.ways['name:main:absolute'], [[own, 'sure', 'episode number']], JSON.stringify(tvdb.ways));
      return { seen, tvdb };
    },
  },
  {
    // A split cour maps to its own entry in the Anime-Lists offsets. Spy x Family S01E14 is episode 14 counted
    // straight through, and episode 2 of "Spy x Family Part 2" (AniDB's second cour, offset 12; its Manami name);
    // Attack on Titan S04E18 is 77, and episode 2 of "The Final Season Part 2" (offset 16).
    name: 'a split-cour episode maps to its absolute number and its own cour\'s numbering',
    run: async w => {
      const spy = await searched(w, 'series', 'tt13706018:1:14');
      assert.ok(spy.names.includes('Spy x Family 14'), JSON.stringify(spy.names));
      assert.ok(spy.names.includes('Spy x Family Part 2 02'), `asked by its cour's name and number: ${JSON.stringify(spy.names)}`);
      const aot = await searched(w, 'series', 'tt2560140:4:18');
      assert.ok(aot.names.includes('Attack on Titan 77'), JSON.stringify(aot.names));
      assert.ok(aot.names.includes('Shingeki no Kyojin The Final Season Part 2 02'), JSON.stringify(aot.names));
      // The first cour of a show (Spy x Family S01E05) has no numbering of its own beside the absolute one.
      const first = await searched(w, 'series', 'tt13706018:1:5');
      assert.ok(first.names.includes('Spy x Family 05'), JSON.stringify(first.names));
      assert.ok(!first.names.some(n => n.startsWith('Spy x Family Part')), JSON.stringify(first.names));
      return { spy, aot, first };
    },
  },
  {
    // Search Flow's extra proof by the number. A fansub release whose number is the absolute episode (TVDB's own:
    // a counted one is no proof), or its cour's own episode under the cour's name, is sure; one whose number is
    // another episode is not.
    name: 'a release with the right absolute number is sure, a wrong one is not',
    run: async w => withTvdb(w, async () => {
      const right = '[SubsPlease] Spy x Family - 15 (1080p) [A1B2C3D4].mkv', wrong = '[SubsPlease] Spy x Family - 16 (1080p) [B2C3D4E5].mkv';
      offerNamed(w, 'Spy x Family 15', [right, wrong]);
      const cour = '[CKSubs] Spy x Family Part 2 - 03 [1080p].mkv', courWrong = '[CKSubs] Spy x Family Part 2 - 04 [1080p].mkv';
      const main = '[CKSubs] Spy x Family - 03 [1080p].mkv'; // the first cour's episode 3, not this one
      offerNamed(w, 'Spy x Family Part 2 03', [cour, courWrong, main]);
      const seen = await searched(w, 'series', 'tt13706018:1:15');
      const marks = Object.values(seen.ways).flat();
      const flow = name => marks.filter(([r]) => r === name).map(([, f, p]) => [f, p]);
      assert.deepEqual(flow(right)[0], ['sure', 'episode number'], JSON.stringify(seen.ways));
      assert.ok(flow(cour).some(([f, p]) => f === 'sure' && p === 'episode number'), JSON.stringify(seen.ways));
      for (const no of [wrong, courWrong, main]) assert.ok(!flow(no).some(([f]) => f === 'sure'), `${no} is not sure: ${JSON.stringify(seen.ways)}`);
      assert.ok(seen.ways['name:main:absolute']?.some(([r]) => r === right), 'found by the main name counted straight through');
      assert.ok(seen.ways['name:manami:own "Spy x Family Part 2"']?.some(([r]) => r === cour), `found by the cour's Manami name in its own numbering: ${JSON.stringify(Object.keys(seen.ways))}`);
      return seen;
    }),
  },
  {
    // The number is no proof for a release whose name says another episode anywhere, a marker after its
    // number too. Spy x Family S01E16, TVDB's own absolute 16: "Spy x Family - 16 [S02E04]" is season 2's fourth episode.
    name: 'a release whose name says another episode after its number is never sure by its number',
    run: async w => withTvdb(w, async () => {
      const right = '[CKSubs] Spy x Family - 16 [1080p] [E1F2A3B4].mkv', other = '[CKSubs] Spy x Family - 16 [S02E04] [1080p] [F2A3B4C5].mkv';
      offerNamed(w, 'Spy x Family 16', [right, other]);
      const seen = await searched(w, 'series', 'tt13706018:1:16');
      const marks = Object.values(seen.ways).flat();
      const flow = name => marks.filter(([r]) => r === name).map(([, f, p]) => [f, p]);
      assert.deepEqual(flow(right)[0], ['sure', 'episode number'], JSON.stringify(seen.ways));
      assert.ok(!flow(other).some(([f]) => f === 'sure'), `${other} is not sure: ${JSON.stringify(seen.ways)}`);
      return seen;
    }),
  },
  {
    // Each other name is asked by the absolute number too, and what it finds names the other name and
    // its origin with the numbering. Frieren S01E10 by TVDB's "Frieren": "[SubsPlease] Frieren - 10".
    name: 'an other name asked by the absolute number names itself in found-by',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const fansub = '[SubsPlease] Frieren - 10 (1080p) [D4E5F6A7].mkv';
      offerNamed(w, 'Frieren 10', [fansub]);
      const seen = await searched(w, 'series', 'tt22248376:1:10');
      assert.ok(seen.names.includes('Frieren 10'), JSON.stringify(seen.names));
      assert.deepEqual(seen.ways['name:tvdb:absolute "Frieren"'], [[fansub, 'sure', 'episode number']], JSON.stringify(seen.ways));
      return seen;
    })),
  },
  {
    // A show that is not anime keeps the absolute number for when its name search found nothing (Title E{n}).
    name: 'a show that is not anime is asked by its absolute number only when nothing was found',
    run: async w => {
      const show = 'tt0384101';
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Absolute Harbor', year: '2026', episodes: [1, 2, 3].map(e => ({ season: 1, episode: e })).concat([1, 2].map(e => ({ season: 2, episode: e }))) });
      offerNamed(w, 'Codename Kaiju Absolute Harbor S02E01', ['Codename.Kaiju.Absolute.Harbor.S02E01.1080p.WEB.H264-CKAbs']);
      const found = await searched(w, 'series', `${show}:2:1`);
      assert.ok(!found.names.some(n => /Harbor (E)?0?4$/.test(n)), `found by SxxEyy, no absolute ask: ${JSON.stringify(found.names)}`);
      const none = await searched(w, 'series', `${show}:2:2`);
      assert.ok(none.names.includes('Codename Kaiju Absolute Harbor E05'), `nothing found, the fallback asks E05: ${JSON.stringify(none.names)}`);
      assert.ok(!none.names.includes('Codename Kaiju Absolute Harbor 05'), JSON.stringify(none.names));
      return { found, none };
    },
  },
  {
    // Names are searched in Latin letters only: a show whose TVDB name has no Latin letter or digit
    // (Weekly Idol, 주간 아이돌) is never asked by that name, counted straight through or otherwise, even when nothing
    // else was found. An indexer asked so matched on the episode tag alone; a release named only that tag, or another
    // show's name in the same script, is not the show (each name is empty to the Latin name rule).
    name: 'a show is never asked by its native name, and keeps no release named only the episode tag',
    run: async w => withTvdb(w, async () => {
      const show = 'tt0409001';
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-02-0${e}` }));
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Weekly Stage', year: '2026', episodes });
      w.tvdb.addShow(show, 'Codename Kaiju Weekly Stage', episodes, { name: '주간 무대', language: 'kor' });
      const bare = { title: 'E02', link: w.indexer.nzbLink('CKBare-2'), size: 700 * 1024 ** 2 };
      const other = { title: '다른 쇼 E02 1080p WEB-DL', link: w.indexer.nzbLink('CKOther-2'), size: 1300 * 1024 ** 2 };
      // Offered composed, as Codename: Kaiju sends it, and decomposed, so this rule is tested whichever form goes out.
      for (const q of ['주간 무대 E02', '주간 무대 E02'.normalize('NFD')]) w.indexer.offerByName(q, [bare, other]);
      const names = w.indexer.names.length;
      const streams = await w.list('series', `${show}:1:2`);
      const asked = w.indexer.names.slice(names).map(n => n.q.normalize('NFC'));
      assert.deepEqual(asked.filter(q => /\p{Script=Hangul}/u.test(q)), [], `never asked by the native name: ${JSON.stringify(asked)}`);
      assert.deepEqual(streams.map(s => s.behaviorHints?.filename ?? s.title ?? s.name), [], 'no Source named only the episode tag or another show');
      return { asked };
    }),
  },
  {
    // Names are searched in Latin letters only: a
    // show TVDB names in Hangul, Cyrillic or Greek, with an English translation that finds nothing, sends no query in
    // that script (it was asked as the last resort once the main name found nothing). Its native name stays among the
    // other names, from `native`, only Search Flow's proof. (The parallel alternate-title switch that asked it at once
    // is fixed off: no setting reaches it.)
    name: 'a show TVDB names in another script is never asked by that name, which is only proof',
    run: async w => withTvdb(w, async () => {
      const seen = {};
      for (const [show, name, native, language] of [
        ['tt0412001', 'Codename Kaiju Weekly Chorus', '주간 합창', 'kor'],
        ['tt0412002', 'Codename Kaiju Hedgehog Yard', 'Мой ёжик', 'rus'],
        ['tt0412003', 'Codename Kaiju Alpha Team', 'Άλφα Ομάδα', 'ell'],
      ]) {
        const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-03-0${e}` }));
        w.cinemeta.addShow(show, { name, year: '2026', episodes });
        w.tvdb.addShow(show, name, episodes, { name: native, language });
        const names = w.indexer.names.length;
        const { search } = await withSearchLines(w, () => w.list('series', `${show}:1:2`));
        const asked = w.indexer.names.slice(names).map(n => n.q);
        assert.ok(asked.length > 0 && asked.every(q => q.startsWith(name)), `asked by "${name}" only: ${JSON.stringify(asked)}`);
        const other = search.find(l => l.other_names)?.other_names ?? [];
        assert.deepEqual(other.filter(n => n.name === native), [{ name: native, from: 'native', ask: 'proof' }], JSON.stringify(other));
        seen[native] = asked;
      }
      return seen;
    }),
  },
  {
    // Names are searched in Latin letters only, and its guard: a name in another script that reaches the list
    // from any place (here Cinemeta names the show in Hangul, beside TVDB's English name, so it is an other name asked
    // once the main name finds nothing) never leaves for an indexer; one step line names each query dropped.
    name: 'a non-Latin name in the list from any place sends no query',
    run: async w => withTvdb(w, async () => {
      const show = 'tt0477001', native = '주간 수영';
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-04-0${e}` }));
      w.cinemeta.addShow(show, { name: native, year: '2026', episodes });
      w.tvdb.addShow(show, 'Codename Kaiju Weekly Swim', episodes);
      const names = w.indexer.names.length;
      const { search } = await withSearchLines(w, () => w.list('series', `${show}:1:2`));
      const asked = w.indexer.names.slice(names).map(n => n.q);
      const other = search.find(l => l.other_names)?.other_names ?? [];
      assert.ok(other.some(n => n.name === native && n.ask === 'asked'), `the Hangul name is in the list, to be asked: ${JSON.stringify(other)}`);
      assert.deepEqual(asked.filter(q => /\p{Script=Hangul}/u.test(q)), [], `no Hangul query: ${JSON.stringify(asked)}`);
      const dropped = search.filter(l => l.never_asked).map(l => l.never_asked);
      assert.ok(dropped.length > 0 && dropped.every(q => q.startsWith(native)), `each dropped query named: ${JSON.stringify(dropped)}`);
      return { asked, dropped };
    }),
  },
  {
    // Names are searched in Latin letters only: the main name is in Latin letters. TVDB names this show only
    // in Hangul (no English translation); Cinemeta's name is in Latin letters, so the list asks by Cinemeta's name, and
    // the Hangul one is only Search Flow's proof (from `native`), never asked.
    name: 'a show TVDB names only in Hangul is asked by Cinemeta\'s Latin name',
    run: async w => withTvdb(w, async () => {
      const show = 'tt0477002', native = '주간 합창', name = 'Codename Kaiju Weekly Chorus';
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-05-0${e}` }));
      w.cinemeta.addShow(show, { name, year: '2026', episodes });
      w.tvdb.addShow(show, native, episodes);
      const names = w.indexer.names.length;
      const { search } = await withSearchLines(w, () => w.list('series', `${show}:1:2`));
      const asked = w.indexer.names.slice(names).map(n => n.q);
      assert.equal(asked[0], `${name} S01E02`, `asked first by Cinemeta's name: ${JSON.stringify(asked)}`);
      assert.deepEqual(asked.filter(q => /\p{Script=Hangul}/u.test(q)), [], JSON.stringify(asked));
      assert.deepEqual(search.filter(l => l.never_asked), [], 'no Hangul query was even made');
      const other = search.find(l => l.other_names)?.other_names ?? [];
      assert.deepEqual(other.filter(n => n.name === native), [{ name: native, from: 'native', ask: 'proof' }], JSON.stringify(other));
      return { asked, other };
    }),
  },
  {
    // Names are searched in Latin letters only: a title no place gives a Latin name (Cinemeta, TMDB and TVDB
    // all name it in Hangul) has no name ingredient: it asks every ID ingredient it has, at once (IMDb, TVDB and TMDB on
    // an indexer whose caps list them), and no name, not even one dropped at the guard.
    name: 'a show no place names in Latin letters asks every ID at once and no name',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const show = 'tt0477003', native = '주간 낚시';
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-06-0${e}` }));
      w.cinemeta.addShow(show, { name: native, year: '2026', episodes });
      w.tvdb.addShow(show, native, episodes);
      w.tmdb.addShow(show, { like: 'tt10919420', id: 990477, name: native, original: native, firstAired: '2026-06-01' });
      const saved = w.configData.indexers;
      w.configData.indexers = [{ ...saved[0], caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'tvdbid', 'tmdbid'] } }];
      const names = w.indexer.names.length;
      let search;
      try { ({ search } = await withSearchLines(w, () => w.list('series', `${show}:1:2`))); } finally { w.configData.indexers = saved; }
      assert.deepEqual(w.indexer.names.slice(names), [], 'no name query');
      assert.deepEqual(search.filter(l => l.never_asked), [], 'no name query made to be dropped');
      const ways = search.filter(l => l.source === 'Parity' && l.way).map(l => l.way).sort();
      assert.deepEqual(ways, ['id:imdb', 'id:tmdb', 'id:tvdb'], `every ID asked, no name: ${JSON.stringify(ways)}`);
      return { ways };
    })),
  },
  {
    // A show whose name is 1-3 letters (QI) asked counted straight through when nothing else was
    // found. The searcher strips the E-tag before the name rule, so a release named only that tag reaches the rule as an
    // empty name, which the 3-character tolerance accepts ("qi".startsWith("")). The right release must be the only one.
    name: 'a short-named show asked counted straight through keeps no release named only the episode tag',
    run: async w => {
      const show = 'tt0413001';
      w.cinemeta.addShow(show, { name: 'QI', year: '2026', episodes: [1, 2, 3].map(e => ({ season: 1, episode: e })).concat([1, 2].map(e => ({ season: 2, episode: e }))) });
      const bare = { title: 'E05', link: w.indexer.nzbLink('CKQIBare-5'), size: 700 * 1024 ** 2 };
      const right = { title: 'QI.E05.1080p.WEB.H264-CKQI', link: w.indexer.nzbLink('CKQI-5'), size: 1300 * 1024 ** 2 };
      w.indexer.offerByName('QI E05', [bare, right]);
      const names = w.indexer.names.length;
      const streams = await w.list('series', `${show}:2:2`);
      const asked = w.indexer.names.slice(names).map(n => n.q);
      const listed = streams.map(s => s.behaviorHints?.filename ?? s.title ?? s.name);
      assert.ok(asked.includes('QI E05'), `asked counted straight through: ${JSON.stringify(asked)}`);
      const sources = listed.filter(t => (t ?? '').startsWith('🎬 '));
      assert.ok(sources.some(t => t.startsWith('🎬 QI\n')), `the right release listed: ${JSON.stringify(listed)}`);
      assert.ok(!sources.some(t => t.startsWith('🎬 E05\n')), `no Source named only the episode tag: ${JSON.stringify(listed)}`);
      return { asked, listed };
    },
  },
  {
    // A foreign film (TMDB's original language not English) is asked by TMDB's original title from the start,
    // beside its main name, and by its alternative titles within the cap of 3 other names; found-by names where each
    // came from. Pan's Labyrinth: "El laberinto del fauno" (Spanish), then its alternatives in Latin letters, the most
    // given first, the shortest first among as many ("Ha'mavokh shel Pan"; the Bulgarian one is not in Latin letters).
    name: 'a foreign film is asked by TMDB\'s original title and alternative titles, and found-by names each',
    run: async w => withTmdb(w, async () => {
      const id = 'tt0457430';
      const original = { title: 'El.Laberinto.Del.Fauno.2006.1080p.BluRay.x264-CKF1', link: w.indexer.nzbLink('CKF1'), size: 9100 * 1024 ** 2 };
      w.indexer.offerByName('El laberinto del fauno 2006', [original]);
      const { result, search } = await withSearchLines(w, () => asked(w, 'movie', id));
      assert.equal(result.names[0], 'Pans Labyrinth 2006', JSON.stringify(result.names));
      assert.ok(result.names.includes('El laberinto del fauno 2006'), `asked by the original title: ${JSON.stringify(result.names)}`);
      assert.ok(result.names.includes('Hamavokh shel Pan 2006'), `asked by an alternative title: ${JSON.stringify(result.names)}`);
      const marks = marksOf(search);
      assert.deepEqual(marks[original.title]?.ways, ['name:tmdb-original "El laberinto del fauno"'], JSON.stringify(marks));
      assert.equal(marks[original.title].flow, 'sure');
      return { names: result.names, marks };
    }),
  },
  {
    // A foreign show with no TVDB answer (no key here) is asked by TMDB's original title too, and found-by says
    // so. Money Heist: "La casa de papel" (Spanish).
    name: 'a foreign show with TVDB off is asked by TMDB\'s original title, and found-by names it',
    run: async w => withTmdb(w, async () => {
      const id = 'tt6468322', episode = 2;
      const original = episodeRelease(w, 'La casa de papel', episode, 'CKF2', 1800);
      w.indexer.offerByName('La casa de papel S01E02', [original]);
      const { result, search } = await withSearchLines(w, () => asked(w, 'series', `${id}:1:${episode}`));
      const names = namesAsked(result.names);
      assert.equal(names[0], 'Money Heist', JSON.stringify(result.names));
      assert.ok(names.includes('La casa de papel'), `asked by the original title: ${JSON.stringify(result.names)}`);
      const marks = marksOf(search);
      assert.deepEqual(marks[original.title]?.ways, ['name:tmdb-original:season "La casa de papel"'], JSON.stringify({ marks, names: result.names, search }));
      assert.equal(marks[original.title].flow, 'sure');
      return { names: result.names, marks };
    }),
  },
  {
    // A foreign show TVDB knows is asked by its own names in the same first search as its English name, as a
    // foreign film is: TMDB's original title and alternative titles, and TVDB's native name when it is in Latin letters,
    // at most 3. Money Heist with TVDB's answer (captured: TVDB names it "La casa de papel" [spa], in English "Money
    // Heist"): its English name finds the episode, and "La casa de papel" is asked all the same. A show of Brothers' shape (Ang Probinsyano: TVDB's native name in Latin letters, an English one over it; TMDB's
    // names for it are not captured, so this one's are synthetic, TMDB's layout Money Heist's): TVDB's native name is
    // asked beside TMDB's original title.
    name: 'a foreign show TVDB knows is asked by its own names in the first search, TVDB\'s Latin native name among them',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const id = 'tt6468322', episode = 6;
      const english = episodeRelease(w, 'Money Heist', episode, 'CKF3E', 1900);
      const original = episodeRelease(w, 'La casa de papel', episode, 'CKF3O', 1800);
      w.indexer.offerByName(`Money Heist S01E0${episode}`, [english]);
      w.indexer.offerByName(`La casa de papel S01E0${episode}`, [original]);
      const { result, search } = await withSearchLines(w, () => asked(w, 'series', `${id}:1:${episode}`));
      const names = namesAsked(result.names);
      assert.equal(names[0], 'Money Heist', JSON.stringify(result.names));
      assert.ok(names.includes('La casa de papel'), `asked by the original title though the English name found the episode: ${JSON.stringify(result.names)}`);
      const heist = search.find(l => l.other_names);
      assert.equal(heist?.at_once, true, `its other names asked at once: ${JSON.stringify(heist)}`);
      const marks = marksOf(search);
      assert.deepEqual(marks[original.title]?.ways, ['name:tmdb-original:season "La casa de papel"'], JSON.stringify({ marks, names: result.names }));
      const show = 'tt0852001', native = "CK's Kaiju Probinsyano";
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-07-0${e}` }));
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Brothers', year: '2026', episodes });
      w.tvdb.addShow(show, 'Codename Kaiju Brothers', episodes, { name: native, language: 'tgl' });
      w.tmdb.addShow(show, { like: id, id: 990852, name: 'Codename Kaiju Brothers', original: 'Kaiju Probinsyano', firstAired: '2026-07-01' });
      const brothers = await withSearchLines(w, () => asked(w, 'series', `${show}:1:2`));
      const other = brothers.search.find(l => l.other_names);
      assert.equal(other?.at_once, true, JSON.stringify(other));
      assert.deepEqual(other.other_names.filter(n => n.ask === 'asked').map(n => [n.name, n.from]),
        [['Kaiju Probinsyano', 'tmdb-original'], [native, 'native']], JSON.stringify(other.other_names));
      assert.equal(namesAsked(brothers.result.names)[0], 'Codename Kaiju Brothers', JSON.stringify(brothers.result.names));
      // The indexer is asked by the native name, as the searcher writes it (no apostrophe), in the first search.
      assert.ok(brothers.result.names.includes('CKs Kaiju Probinsyano S01E02'), `asked by TVDB's native name: ${JSON.stringify(brothers.result.names)}`);
      // The cap of 3 with TVDB's native name in the pool: TMDB gives "Kaiju Province Man" twice, and once each two
      // names shorter than the native name and the native name itself. Given by TVDB too, the native name counts twice and
      // ranks after "Kaiju Province Man" (as often, shorter); the names given once are only proof, in TMDB's order (as
      // long). No fourth name is asked: IMDb's name (Cinemeta's, unlike TVDB's) and TVDB's short name find no free place
      // and are only proof too.
      const kin = 'tt0852002', kinNative = "CK's Kaiju Kinfolk Tales";
      w.cinemeta.addShow(kin, { name: 'Codename Kaiju Kindred', year: '2026', episodes });
      w.tvdb.addShow(kin, 'Codename Kaiju Kin', episodes, { name: kinNative, language: 'tgl' }, ['Kaiju Kin']);
      w.tmdb.addShow(kin, { like: id, id: 990853, name: 'Codename Kaiju Kin', original: 'Kaiju Kinsfolk', firstAired: '2026-07-01',
        alternatives: ['Kaiju Province Man', 'Kaiju Province Man', 'Kaiju Lads', 'Kaiju Clan', kinNative] });
      const capped = await withSearchLines(w, () => asked(w, 'series', `${kin}:1:2`));
      const kinNames = capped.search.find(l => l.other_names)?.other_names ?? [];
      assert.deepEqual(kinNames.filter(n => n.ask === 'asked').map(n => n.name), ['Kaiju Kinsfolk', 'Kaiju Province Man', kinNative], JSON.stringify(kinNames));
      assert.deepEqual(kinNames.filter(n => n.ask === 'proof').map(n => n.name), ['Codename Kaiju Kindred', 'Kaiju Kin', 'Kaiju Lads', 'Kaiju Clan'],
        JSON.stringify(kinNames));
      assert.deepEqual(namesAsked(capped.result.names), ['Codename Kaiju Kin', 'Kaiju Kinsfolk', 'Kaiju Province Man', 'CKs Kaiju Kinfolk Tales'],
        `the main name and exactly 3 others: ${JSON.stringify(capped.result.names)}`);
      return { names: result.names, marks, brothers: brothers.result.names, capped: capped.result.names };
    })),
  },
  {
    // Names are searched in Latin letters only, with TVDB's answer and TMDB's names asked at once: Squid Game
    // (TVDB's name its own here, as the facts' scenario set it; TMDB's original title and some alternative titles in
    // Hangul) is asked by TMDB's romanized "Ojingeo Geim", and never by a name in Hangul.
    name: 'a foreign show TVDB knows is asked by TMDB\'s romanized name and never by a Hangul one',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const squid = await asked(w, 'series', 'tt10919420:1:2');
      assert.equal(namesAsked(squid.names)[0], 'Codename Kaiju TVDB Squid Game', JSON.stringify(squid.names));
      assert.ok(namesAsked(squid.names).includes('Ojingeo Geim'), `asked by TMDB's alternative title with TVDB's answer: ${JSON.stringify(squid.names)}`);
      assert.ok(!squid.names.some(q => /\p{Script=Hangul}/u.test(q)), `never by a Hangul name: ${JSON.stringify(squid.names)}`);
      return { squid: squid.names };
    })),
  },
  {
    // A foreign show TVDB knows keeps its other names too, in the places of the 3 its foreign names
    // leave free: IMDb's name (Cinemeta's, unlike TVDB's) asked at once with
    // them, and TVDB's short name asked when nothing was found (by the air date). A Korean show (TMDB's layout Squid Game's,
    // synthetic names): TMDB gives its original title and no alternative title, TVDB an English name, a short one and a
    // native one in Hangul, which is only proof.
    name: 'a foreign show TVDB knows keeps its IMDb name and TVDB\'s short name in the places its foreign names leave free',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const show = 'tt0852003', name = 'Codename Kaiju Night Harbor Brothers', imdb = 'Codename Kaiju Harbour Nights', native = '밤 항구 형제';
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-08-0${e}` }));
      w.cinemeta.addShow(show, { name: imdb, year: '2026', episodes });
      w.tvdb.addShow(show, name, episodes, { name: native, language: 'kor' }, ['Night Harbor']);
      w.tmdb.addShow(show, { like: 'tt10919420', id: 990854, name, original: 'Bam Hanggu Hyeongje', firstAired: '2026-08-01' });
      const { result, search } = await withSearchLines(w, () => asked(w, 'series', `${show}:1:2`));
      const other = search.find(l => l.other_names);
      assert.equal(other?.at_once, true, JSON.stringify(other));
      assert.deepEqual(other.other_names.map(n => [n.name, n.from, n.ask]),
        [['Bam Hanggu Hyeongje', 'tmdb-original', 'asked'], [imdb, 'cinemeta', 'asked'], ['Night Harbor', 'tvdb', 'short'], [native, 'native', 'proof']],
        JSON.stringify(other.other_names));
      assert.ok(result.names.includes('Bam Hanggu Hyeongje S01E02') && result.names.includes(`${imdb} S01E02`),
        `asked by TMDB's original title and IMDb's name: ${JSON.stringify(result.names)}`);
      // A dated episode: the short name is asked by the air date.
      assert.ok(result.names.includes('Night Harbor 2026.08.02'), `asked by TVDB's short name, nothing found: ${JSON.stringify(result.names)}`);
      assert.ok(!result.names.some(q => /\p{Script=Hangul}/u.test(q)), JSON.stringify(result.names));
      return { names: result.names, other: other.other_names };
    })),
  },
  {
    // AniList is asked for every anime title: TMDB's original title against AniList's native title, the year (±1)
    // and TV agreeing, for the show's first season; the requested season's entry reached by SEQUEL links over TV entries
    // (Frieren's season 2: one link, to "Sousou no Frieren 2nd Season", AniList 182255, past the mini-anime ONAs). That
    // entry's romaji is an other name, and it is asked in the entry's own numbering ("Sousou no Frieren 2nd Season 05",
    // as fansubs name it); found-by names AniList as the origin.
    name: 'a later season of an anime is asked by its AniList season name, and found-by names AniList',
    run: async w => withTmdb(w, async () => {
      const fansub = '[SubsPlease] Sousou no Frieren 2nd Season - 05 (1080p) [E5F6A7B8].mkv';
      offerNamed(w, 'Sousou no Frieren 2nd Season 05', [fansub]);
      const anilist = w.anilist.asked.length;
      const seen = await searched(w, 'series', 'tt22248376:2:5');
      const askedAnilist = w.anilist.asked.slice(anilist);
      assert.ok(seen.names.includes('Sousou no Frieren 2nd Season S02E05'), `asked by the season's AniList name: ${JSON.stringify(seen.names)}`);
      assert.ok(seen.names.includes('Sousou no Frieren 2nd Season 05'), `in the season's own numbering: ${JSON.stringify(seen.names)}`);
      assert.ok(askedAnilist.some(a => a.variables?.id === 182255), `the season's entry asked by its id: ${JSON.stringify(askedAnilist)}`);
      assert.deepEqual(seen.ways['name:anilist:own "Sousou no Frieren 2nd Season"'], [[fansub, 'sure', 'episode number']], JSON.stringify(seen.ways));
      return { seen, askedAnilist };
    }),
  },
  {
    // No match, or more than one, leaves AniList out, and the list still comes. Dragon Ball Super: AniList finds
    // nothing for TMDB's original title "ドラゴンボール超（スーパー）" (captured). Solo Leveling: AniList made to answer two
    // TV entries named "俺だけレベルアップな件" of 2024 (its captured entry and a copy), so neither is taken, and its
    // season 2 is not asked by AniList's "Ore dake Level Up na Ken: Season 2 - Arise from the Shadow".
    name: 'an anime AniList finds no match or more than one for is asked without AniList, and its list still comes',
    run: async w => withTmdb(w, async () => {
      const anilistWays = ways => Object.keys(ways).filter(k => k.startsWith('name:anilist'));
      const dbs = 'Dragon.Ball.Super.S01E02.1080p.WEB.H264-CKNone';
      offerNamed(w, 'Dragon Ball Super S01E02', [dbs]);
      const missing = await searched(w, 'series', 'tt4644488:1:2');
      assert.deepEqual(anilistWays(missing.ways), [], JSON.stringify(missing.ways));
      assert.ok(missing.ways['name:main:season']?.some(([r]) => r === dbs), `the list still comes: ${JSON.stringify(missing.ways)}`);
      w.anilist.copy(151807, 990001);
      const undo = w.anilist.answerSearch('俺だけレベルアップな件', [151807, 990001, 176496]);
      const solo = 'Solo.Leveling.S02E03.1080p.WEB.H264-CKTwo';
      w.indexer.offer('tt21209876', [{ title: solo, link: w.indexer.nzbLink('CKTwo-3'), size: 1900 * 1024 ** 2 }]);
      const asked = w.anilist.asked.length;
      let ambiguous;
      try { ambiguous = await searched(w, 'series', 'tt21209876:2:3'); } finally { undo(); }
      assert.ok(w.anilist.asked.slice(asked).some(a => a.variables?.search === '俺だけレベルアップな件'), 'AniList was asked');
      assert.ok(!ambiguous.names.some(n => n.includes('Season 2')), `not asked by AniList's season name: ${JSON.stringify(ambiguous.names)}`);
      assert.deepEqual(anilistWays(ambiguous.ways), [], JSON.stringify(ambiguous.ways));
      assert.ok(Object.values(ambiguous.ways).flat().some(([r]) => r === solo), `the list still comes: ${JSON.stringify(ambiguous.ways)}`);
      return { missing, ambiguous };
    }),
  },
  {
    // AniList is asked once per show and season. Jujutsu Kaisen S03E03: the show matched by its first season, then
    // two TV sequels to season 3's entry ("Jujutsu Kaisen: Shimetsu Kaiyuu - Zenpen", AniList 172463, the Anime-Lists'
    // third own entry). The next episode asks AniList nothing, and neither does Codename: Kaiju started again with its stores
    // kept, in a real start's order: both still ask by the season's AniList name.
    name: 'AniList is asked once per show and season, and its match is kept across a restart',
    run: async w => withTmdb(w, async () => {
      const zenpen = n => names => names.some(q => q.endsWith(`Shimetsu Kaiyuu - Zenpen ${n}`));
      let at = w.anilist.asked.length;
      const first = await searched(w, 'series', 'tt12343534:3:3');
      const firstAsked = w.anilist.asked.slice(at);
      assert.deepEqual(firstAsked.map(a => a.variables), [{ search: '呪術廻戦' }, { id: 145064 }, { id: 172463 }], JSON.stringify(firstAsked));
      assert.ok(zenpen('03')(first.names), JSON.stringify(first.names));
      at = w.anilist.asked.length;
      const next = await searched(w, 'series', 'tt12343534:3:4');
      assert.deepEqual(w.anilist.asked.slice(at), [], 'the next episode asks AniList nothing');
      assert.ok(zenpen('04')(next.names), JSON.stringify(next.names));
      const restarted = await restartedAsk('tt12343534:3:5');
      assert.deepEqual(restarted.anilist, [], 'Codename: Kaiju started again asks AniList nothing');
      assert.ok(zenpen('05')(restarted.names), JSON.stringify(restarted.names));
      return { first: first.names, next: next.names, restarted };
    }),
  },
  {
    // TVDB's and TMDB's names are not skipped for anime: an anime's TMDB alternative
    // titles are among its other names. Chainsaw Man (S01E06, the TMDB key): TMDB's romanised "Chensō Man" (Japan,
    // Poland), which no other place gives, is asked by, and what it finds is sure, found-by naming TMDB.
    name: 'an anime\'s TMDB alternative titles are among its other names',
    run: async w => withTmdb(w, async () => {
      const release = episodeRelease(w, 'Chenso Man', 6, 'CKTA6', 1350);
      w.indexer.offerByName('Chenso Man S01E06', [release]);
      const { result, search } = await withSearchLines(w, () => asked(w, 'series', 'tt13616990:1:6'));
      assert.ok(namesAsked(result.names).includes('Chenso Man'), `asked by TMDB's alternative title: ${JSON.stringify(result.names)}`);
      const marks = marksOf(search);
      assert.deepEqual(marks[release.title] && [marks[release.title].flow, marks[release.title].ways], ['sure', ['name:tmdb:season "Chenso Man"']], JSON.stringify(marks));
      return { names: result.names, marks };
    }),
  },
  {
    // The 3 slots go to other names, the most common first, the names fansubs post it under:
    // a spelling of the main name is none (Spy x Family's "SPY × FAMILY", `×` for `x`), and among names as many places
    // give, the shortest does not win (Dragon Ball Super's "db s6", One Piece's "OneP" and "OP TV": abbreviations
    // Manami alone gives). With the TMDB and TVDB keys, as a usual setup has them.
    name: 'an anime\'s other names are no spellings of its main name, and a tie is not won by the shortest',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const spy = namesAsked((await asked(w, 'series', 'tt13706018:1:17')).names);
      assert.ok(spy.includes('Spy x Family') && !spy.some(n => n !== 'Spy x Family' && n.replace(/×/g, 'x').replace(/[^a-z0-9]/gi, '').toLowerCase() === 'spyxfamily'),
        `no other spelling of "Spy x Family": ${JSON.stringify(spy)}`);
      const dbs = namesAsked((await asked(w, 'series', 'tt4644488:1:3')).names);
      assert.ok(!dbs.includes('db s6'), `not the shortest of the names Manami alone gives: ${JSON.stringify(dbs)}`);
      const onePiece = namesAsked((await asked(w, 'series', 'tt0388629:23:26')).names);
      assert.ok(!onePiece.includes('OneP') && !onePiece.includes('OP TV'), `not the shortest of the names Manami alone gives: ${JSON.stringify(onePiece)}`);
      return { spy, dbs, onePiece };
    })),
  },
  {
    // A new seasonal anime the offline lists do not know yet is recognised (Cinemeta: Japan,
    // Animation) and searched by its current names: AniList is asked by TMDB's original title, its romaji is an other
    // name, and the episode is asked by its number from the start. "Codename Kaiju Seasonal Blade" (tt0410101): TMDB's and
    // AniList's captured Chainsaw Man replies, copied under names of its own.
    name: 'a new anime the offline lists do not know is recognised, and asked by AniList\'s name and its number',
    run: async w => withTmdb(w, async () => {
      const id = 'tt0410101', name = 'Codename Kaiju Seasonal Blade', romaji = 'Kaijuu Kisetsu no Yaiba', native = 'カイジュウキセツの刃';
      w.cinemeta.addShow(id, { name, year: '2026', country: 'Japan', genres: ['Animation', 'Action'], episodes: [1, 2, 3, 4].map(e => ({ season: 1, episode: e })) });
      w.tmdb.addShow(id, { like: 'tt13616990', id: 990101, name, original: native, firstAired: '2026-10-05' });
      w.anilist.copy(127230, 990101, { title: { romaji, english: name, native }, startDate: { year: 2026, month: 10, day: 5 }, seasonYear: 2026, synonyms: [], relations: { edges: [] } });
      const undo = w.anilist.answerSearch(native, [990101]);
      const fansub = `[SubsPlease] ${romaji} - 03 (1080p) [A9B8C7D6].mkv`;
      offerNamed(w, `${romaji} 03`, [fansub]);
      const at = w.anilist.asked.length;
      let seen;
      try { seen = await searched(w, 'series', `${id}:1:3`); } finally { undo(); }
      assert.ok(w.anilist.asked.slice(at).some(a => a.variables?.search === native), `AniList asked by TMDB's original title: ${JSON.stringify(w.anilist.asked.slice(at))}`);
      assert.ok(seen.names.includes(`${name} 03`), `asked by its number from the start, as an anime: ${JSON.stringify(seen.names)}`);
      assert.ok(seen.names.includes(`${romaji} S01E03`) && seen.names.includes(`${romaji} 03`), `asked by AniList's romaji: ${JSON.stringify(seen.names)}`);
      assert.deepEqual(seen.ways[`name:anilist:absolute "${romaji}"`]?.map(([r]) => r), [fansub], JSON.stringify(seen.ways));
      return seen;
    }),
  },
  {
    // AniList's entry is taken only when the Japanese title, the year (±1) and TV or film all
    // agree. With no year from TMDB (its first air date empty), nothing agrees on the year: no AniList names.
    name: 'an anime whose TMDB answer has no year gets no AniList names',
    run: async w => withTmdb(w, async () => {
      const id = 'tt0410102', name = 'Codename Kaiju Yearless Blade', romaji = 'Kaijuu Minato no Nendo', native = 'カイジュウミナトの年度';
      w.cinemeta.addShow(id, { name, year: '2026', country: 'Japan', genres: ['Animation', 'Action'], episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      w.tmdb.addShow(id, { like: 'tt13616990', id: 990102, name, original: native, firstAired: '' });
      w.anilist.copy(127230, 990102, { title: { romaji, english: name, native }, startDate: { year: 2026, month: 10, day: 5 }, seasonYear: 2026, synonyms: [], relations: { edges: [] } });
      const undo = w.anilist.answerSearch(native, [990102]);
      let seen;
      try { seen = await searched(w, 'series', `${id}:1:2`); } finally { undo(); }
      assert.ok(!seen.names.some(n => n.startsWith(romaji)), `not asked by AniList's romaji: ${JSON.stringify(seen.names)}`);
      assert.ok(!Object.keys(seen.ways).some(way => way.includes(':anilist')), JSON.stringify(Object.keys(seen.ways)));
      return seen;
    }),
  },
  {
    // The name lookup: an ID search's find whose name fits none of the title's names is looked up by its name
    // before the list goes out. Casualty S01E02's case: the indexer files another show's episode under the show's IDs,
    // and TVDB knows a show of exactly that name, so the list keeps nothing and its log says why.
    name: "an ID find whose name is exactly another show's on TVDB leaves the list, which says why",
    run: async w => withTvdb(w, async () => {
      const show = 'tt0409101';
      const episodes = [{ season: 1, episode: 2, aired: '2026-03-02' }];
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Ward', year: '2026', episodes });
      w.tvdb.addShow(show, 'Codename Kaiju Ward', episodes);
      w.tvdb.addNamesake('Codename Kaiju Ward 1900s', '2008');
      w.indexer.offer(show, [{ title: 'Codename.Kaiju.Ward.1900s.S01E02.WEBRip.x264-ION10', link: w.indexer.nzbLink('CKWard1900s-2'), size: 640 * 1024 ** 2 }]);
      const saved = console.log, lines = [];
      console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
      let streams;
      try { streams = await w.list('series', `${show}:1:2`); } finally { console.log = saved; }
      assert.deepEqual(streams.map(s => s.title ?? s.name), [], 'the other show\'s episode is not listed');
      const why = lines.find(l => l.includes('Codename.Kaiju.Ward.1900s.S01E02.WEBRip.x264-ION10') && l.includes("its name is another title's"));
      assert.ok(why?.includes('"Codename Kaiju Ward 1900s" (TVDB)'), `the list says why: ${lines.filter(l => l.includes('1900s')).join('\n')}`);
      return { why };
    }),
  },
  {
    // The allowance charges a title the name queries
    // of the title that asks most: an anime episode past its first season, with 3 other names and a cour of its own,
    // that nothing is found for. Attack on Titan S04E19 (77 + 1 counted straight through, episode 3 of "The Final Season
    // Part 2"), asked by name: in its season and counted straight through by its main name and 3 other names (8), by its
    // own cour's name (1), its season pack and the series pack from season 1 (2), then each other name again in its
    // season with its 2 packs (9): 20 name queries, beside its ID searches. The 3 other names in its season are the
    // same searches as before, answered from the kept answers: 17 reach the indexer, none of them twice.
    name: 'an anime episode that finds nothing asks the name queries the allowance charges a title, none of them twice',
    run: async w => {
      const seen = await searched(w, 'series', 'tt2560140:4:19');
      assert.equal(seen.names.length, 17, `the name queries the allowance counts, less the 3 asked before: ${JSON.stringify(seen.names)}`);
      assert.equal(new Set(seen.names).size, 17, `none is sent twice: ${JSON.stringify(seen.names)}`);
      return seen;
    },
  },
  {
    // A film is not anime only because Japan is one of its countries: The Super Mario Bros. Movie (tt6718170;
    // United States, Japan, France; Animation; TMDB original language English) is searched as a film — no AniList
    // lookup and no anime name searches for its TMDB alternative titles.
    name: 'a film with Japan among its countries (The Super Mario Bros. Movie) is searched as a film, not anime',
    run: async w => withTmdb(w, async () => {
      const id = 'tt6718170', title = 'The Super Mario Bros. Movie';
      w.cinemeta.add(id, { name: title, year: '2023', country: 'United States, Japan, France', genres: ['Animation', 'Adventure', 'Comedy'] });
      w.tmdb.addFilm(id, {
        like: 'tt5311514', id: 502356, title, original: title, language: 'en', released: '2023-04-05', runtime: 93,
        genreIds: [16, 12, 35],
        alternatives: ['Super Mario Movie', 'Super Mario Bros.', 'Super Mario Bros.: La pel·licula'],
      });
      w.indexer.offer(id, [{ title: 'The.Super.Mario.Bros.Movie.2023.2160p.WEB-DL.H265-GRP', link: w.indexer.nzbLink('mario-1011'), size: 12 * 1024 ** 3 }]);
      const anilistFrom = w.anilist.asked.length;
      const seen = await searched(w, 'movie', id);
      assert.deepEqual(w.anilist.asked.slice(anilistFrom), [], 'AniList is not asked for a non-anime film');
      assert.deepEqual(seen.names, ['The Super Mario Bros. Movie 2023'], `no anime name searches: ${JSON.stringify(seen.names)}`);
      return seen;
    }),
  },
  {
    // A real anime film that the offline anime lists do not know still counts as anime: AniList is asked by
    // TMDB's Japanese original title and its romaji name is asked alongside the main name.
    name: 'a real anime film the offline lists do not know still counts as anime',
    run: async w => withTmdb(w, async () => {
      const id = 'tt0410103', title = 'Codename Kaiju Distant Sky', romaji = 'Kaijuu Tooi Sora', native = 'カイジュウ遠い空';
      w.cinemeta.add(id, { name: title, year: '2026', country: 'Japan', genres: ['Animation', 'Fantasy'] });
      w.tmdb.addFilm(id, { like: 'tt5311514', id: 990103, title, original: native, language: 'ja', released: '2026-07-10', runtime: 108, genreIds: [16, 14] });
      w.anilist.copy(21519, 990103, { title: { romaji, english: title, native }, startDate: { year: 2026, month: 7, day: 10 }, seasonYear: 2026, synonyms: [], relations: { edges: [] } });
      const undo = w.anilist.answerSearch(native, [990103]);
      offerNamed(w, `${romaji} 2026`, [`${romaji.replaceAll(' ', '.')}.2026.1080p.BluRay.x264-GRP`]);
      const anilistFrom = w.anilist.asked.length;
      let seen;
      try { seen = await searched(w, 'movie', id); } finally { undo(); }
      assert.ok(w.anilist.asked.slice(anilistFrom).some(a => a.variables?.search === native), `AniList asked by TMDB's original title: ${JSON.stringify(w.anilist.asked.slice(anilistFrom))}`);
      assert.ok(seen.names.includes(`${title} 2026`), `asked by main name: ${JSON.stringify(seen.names)}`);
      assert.ok(seen.names.includes(`${romaji} 2026`), `asked by AniList's romaji: ${JSON.stringify(seen.names)}`);
      return seen;
    }),
  },
  {
    // TVmaze is taken out: it found nothing the other ways did not, and every new show waited for it.
    name: 'an indexer that lists tvmazeid is asked by its other IDs, and TVmaze is asked nothing',
    run: async w => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid', 'tvmazeid'], async () => {
      const show = 'tt0476001', name = 'Codename Kaiju Maze Harbor', episodes = [{ season: 1, episode: 1, aired: '2026-09-01' }];
      w.cinemeta.addShow(show, { name, year: '2026', episodes });
      w.tvdb.addShow(show, name, episodes);
      const from = w.indexer.searches.length;
      await listAndLate(w, 'series', `${show}:1:1`);
      const ids = idsSince(w.indexer, from);
      assert.deepEqual(ids.map(i => i.split('=')[0]), ['imdbid', 'tvdbid'], `no search carries tvmazeid: ${JSON.stringify(ids)}`);
      assert.deepEqual(w.tvmaze.asked, [], 'nothing is asked of TVmaze');
      return { ids };
    })),
  },
  {
    // A slow TVDB costs its 2 s once: the search goes out without its ID and does not ask for it again, the
    // backup indexers' neither; its late ID is used by the title's next request.
    name: 'a show with TVDB held past its 2 s is searched without its TVDB ID, which the next request uses',
    run: async w => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const show = 'tt0476002', name = 'Codename Kaiju Slow Harbor';
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-09-0${e}` }));
      w.cinemeta.addShow(show, { name, year: '2026', episodes });
      w.tvdb.addShow(show, name, episodes);
      const [first] = w.configData.indexers;
      w.configData.indexers = [first, { ...w.second.entry, caps: first.caps, backup: true }];
      const from = w.indexer.searches.length, backupFrom = w.second.searches.length, tvdbFrom = w.tvdb.asked.length;
      w.tvdb.source.hold(4000);
      let held;
      try { held = await timed(w, 'series', `${show}:1:1`); } finally { w.tvdb.source.hold(0); }
      assert.ok(held.ms < LIMIT_MS + SEARCH_MS, `the list took ${held.ms} ms with TVDB held 4 s`);
      assert.deepEqual(idsSince(w.indexer, from), ['imdbid=0476002'], 'searched without TVDB\'s ID');
      assert.deepEqual(idsSince(w.second, backupFrom), ['imdbid=0476002'], 'the backup too');
      await w.tvdb.source.answered();
      await new Promise(r => setTimeout(r, 500)); // TVDB's requests after the held ones, answered at once
      const lookups = w.tvdb.asked.slice(tvdbFrom).filter(a => a.includes(`/search/remoteid/${show}`));
      assert.equal(lookups.length, 2, `TVDB looked the show up for the title lookup alone, its name and its episodes: ${JSON.stringify(lookups)}`);
      const nextFrom = w.indexer.searches.length, nextBackup = w.second.searches.length;
      await listAndLate(w, 'series', `${show}:1:2`);
      const next = idsSince(w.indexer, nextFrom);
      assert.deepEqual(next.map(i => i.split('=')[0]), ['imdbid', 'tvdbid'], `the next episode is searched by TVDB's ID: ${JSON.stringify(next)}`);
      assert.deepEqual(idsSince(w.second, nextBackup), next, 'the backup is asked by the same IDs');
      return { held, next };
    })),
  },
  {
    // The one lookup left: a film's TVDB ID, which the title lookup does not ask for. It holds only the search
    // by that ID, for at most 2 s, and the ID that comes later is used by the film's next search; the backup's
    // searches take the same answer.
    name: 'a film with TVDB held is searched by IMDb ID and by name at once, and by its TVDB ID in a later search',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const film = 'tt0211915'; // Amelie, TVDB's film 863
      const [first] = w.configData.indexers;
      w.configData.indexers = [first, { ...w.second.entry, caps: first.caps, backup: true }];
      const from = w.indexer.searches.length, names = w.indexer.names.length, backupFrom = w.second.searches.length, tvdbFrom = w.tvdb.asked.length;
      const lookups = () => w.tvdb.asked.slice(tvdbFrom).filter(a => a.includes(`/search/remoteid/${film}`)).length;
      w.tvdb.source.hold(4000);
      const at = Date.now();
      let ms, answered = false;
      void new Promise(r => setTimeout(r, 100)).then(() => w.tvdb.source.answered()).then(() => { answered = true; });
      try {
        const listing = w.list('movie', film).then(() => { ms = Date.now() - at; });
        // Both searches reach the indexer while TVDB is still held, well before the lookup's limit.
        while (Date.now() - at < LIMIT_MS && !(idsSince(w.indexer, from).length && w.indexer.names.length > names)) await new Promise(r => setTimeout(r, 25));
        const reached = Date.now() - at;
        assert.deepEqual(idsSince(w.indexer, from), ['imdbid=0211915'], 'searched by IMDb ID before TVDB answered');
        assert.ok(w.indexer.names.length > names, 'and by name');
        assert.equal(answered, false, 'TVDB had not answered');
        assert.ok(reached < SEARCH_MS, `both reached the indexer after ${reached} ms`);
        await listing;
      } finally { w.tvdb.source.hold(0); }
      assert.ok(ms < LIMIT_MS + SEARCH_MS, `the list took ${ms} ms with TVDB held 4 s`);
      assert.deepEqual([idsSince(w.indexer, from), idsSince(w.second, backupFrom)], [['imdbid=0211915'], ['imdbid=0211915']], 'no search by TVDB\'s ID, the backup\'s neither');
      await w.tvdb.source.answered();
      await new Promise(r => setTimeout(r, 300)); // TVDB's search after its login, answered at once
      assert.equal(lookups(), 1, 'TVDB looked the film up once, for both indexers');
      // The film's list stays saved: the late ID clears nothing.
      const saved = w.indexer.searches.length;
      await w.list('movie', film);
      assert.equal(w.indexer.searches.length, saved, 'the saved list is served again');
      // Its next search (the list no longer saved: an indexer more or less searches a title anew) asks by the ID kept.
      w.configData.indexers = [first];
      w.forgetAnswers();
      await listAndLate(w, 'movie', film);
      const next = idsSince(w.indexer, saved);
      assert.deepEqual(next, ['imdbid=0211915', 'tvdbid=863'], 'the next search asks by the late ID');
      assert.equal(lookups(), 1, 'TVDB is not asked again');
      return { ms, next };
    }))),
  },
  {
    // Only an IMDb ID is looked up: a title without one is searched by the IDs it came with and by name. Asked
    // for by its TVDB ID, TMDB is asked nothing of it; asked for by a TMDB ID that leads only to a TVDB one, it
    // came with both.
    name: 'a title asked for by its TVDB ID or its TMDB ID is searched by the IDs it came with, and looked up by no other',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid', 'tmdbid'], async () => {
      const name = 'Money Heist', tvdbId = 327417;
      const ask = async id => {
        const from = w.indexer.searches.length, names = w.indexer.names.length, tmdbFrom = w.tmdb.asked.length;
        await listAndLate(w, 'series', id);
        return { ids: idsSince(w.indexer, from), name: w.indexer.names[names]?.q, tmdb: w.tmdb.asked.slice(tmdbFrom) };
      };
      const byTvdb = await ask(`tvdb:${tvdbId}:1:7`);
      assert.deepEqual(byTvdb, { ids: [`tvdbid=${tvdbId}`], name: `${name} S01E07`, tmdb: [] }, 'searched by its TVDB ID, and TMDB asked nothing');
      w.tmdb.addShow('tt0476004', { like: 'tt10919420', id: 990476, name, original: name, firstAired: '2017-05-02', externalIds: { imdb_id: null, tvdb_id: tvdbId } });
      const byTmdb = await ask('tmdb:990476:1:8');
      assert.equal(byTmdb.name, `${name} S01E08`);
      assert.deepEqual(byTmdb.ids, ['tmdbid=990476', `tvdbid=${tvdbId}`], 'searched by the TMDB ID it came with and the TVDB ID that gave');
      assert.deepEqual(byTmdb.tmdb, ['GET /3/tv/990476/external_ids'], 'TMDB asked only for its other IDs');
      return { byTvdb, byTmdb };
    }))),
  },
  {
    // A slow TMDB costs its 2 s once too: neither the search by its ID nor the episode's length asks it again for
    // the show in the same request.
    name: 'a show with TMDB held past its 2 s waits for it once, and TMDB is asked for the show once',
    run: async w => withTmdb(w, () => withIds(w, ['imdbid', 'tmdbid'], async () => {
      const show = 'tt0476005', name = 'Codename Kaiju Patient Harbor';
      w.cinemeta.addShow(show, { name, year: '2026', episodes: [1, 2].map(e => ({ season: 1, episode: e })) });
      w.tmdb.addShow(show, { like: 'tt10919420', id: 990477, name, original: name, firstAired: '2026-09-01' });
      const from = w.indexer.searches.length, tmdbFrom = w.tmdb.asked.length;
      w.tmdb.source.hold(4000);
      let held;
      try { held = await timed(w, 'series', `${show}:1:1`); } finally { w.tmdb.source.hold(0); }
      await w.tmdb.source.answered();
      await new Promise(r => setTimeout(r, 300));
      assert.ok(held.ms < LIMIT_MS + SEARCH_MS, `the list took ${held.ms} ms with TMDB held 4 s`);
      assert.deepEqual(idsSince(w.indexer, from), ['imdbid=0476005'], 'searched without TMDB\'s ID');
      const finds = w.tmdb.asked.slice(tmdbFrom).filter(a => a.startsWith(`GET /3/find/${show}`));
      assert.equal(finds.length, 1, `TMDB asked for the show once: ${JSON.stringify(finds)}`);
      const nextFrom = w.indexer.searches.length;
      await listAndLate(w, 'series', `${show}:1:2`);
      assert.deepEqual(idsSince(w.indexer, nextFrom), ['imdbid=0476005', 'tmdbid=990477'], 'the next episode is searched by TMDB\'s ID');
      return { held, finds };
    })),
  },
  {
    // An ID is used as soon as a place gave it, though the name beside it came too late: TVDB finds a Korean
    // show at once and is slow with its English name.
    name: 'a show whose TVDB ID came in time is searched by it, though its English name came late',
    run: async w => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const show = 'tt0476006', name = 'Codename Kaiju Translated Harbor', episodes = [{ season: 1, episode: 1, aired: '2026-09-21' }];
      w.cinemeta.addShow(show, { name, year: '2026', episodes });
      w.tvdb.addShow(show, `${name} Lights`, episodes, { name: '느린 항구', language: 'kor' });
      const from = w.indexer.searches.length;
      w.tvdb.holdTranslation(3000);
      let held;
      try { held = await timed(w, 'series', `${show}:1:1`); } finally { w.tvdb.holdTranslation(0); }
      assert.ok(held.ms < LIMIT_MS + SEARCH_MS, `the list took ${held.ms} ms`);
      assert.equal(held.names[0], `${name} S01E01`, 'asked by Cinemeta\'s name, TVDB\'s came late');
      const ids = idsSince(w.indexer, from);
      assert.deepEqual(ids.map(i => i.split('=')[0]), ['imdbid', 'tvdbid'], JSON.stringify(ids));
      return { held, ids };
    })),
  },
  {
    // An anime with no IMDb ID is named by the offline lists at once; only its episode details come from TVDB. A TVDB
    // past the 2 s, its login and its episode list together, is not waited for: the search goes out by the anime's
    // name and TVDB ID. The late details are kept, and the same episode asked again is searched again with them (by its
    // number counted straight through, which only they give).
    name: 'an anime with no IMDb ID waits 2 s at most for TVDB\'s episode details, and the next request uses the late ones',
    run: async w => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const { kitsu, tvdb, title } = NO_IMDB.slow, id = `kitsu:${kitsu}:5`;
      w.tvdb.addShowById(tvdb, title, TWO_SEASONS);
      (await w.load('idResolver')).clearTvdbToken(); // the login is part of the wait
      const from = w.indexer.searches.length, logins = w.tvdb.logins.length;
      w.tvdb.source.hold(4000);
      let held;
      try { held = await timed(w, 'series', id); } finally { w.tvdb.source.hold(0); }
      assert.ok(held.ms < LIMIT_MS + SEARCH_MS, `the list took ${held.ms} ms with TVDB held 4 s`);
      assert.deepEqual(held.names.filter(n => / (S02E05|29)$/.test(n)), [`${title} S02E05`], `asked by its name, without the episode details: ${JSON.stringify(held.names)}`);
      assert.deepEqual(idsSince(w.indexer, from), [`tvdbid=${tvdb}`], 'and by its TVDB ID');
      await w.tvdb.source.answered();
      // TVDB's episode list is asked after its held login, and answered at once.
      const episodesAsked = () => w.tvdb.asked.filter(a => a === `GET /v4/series/${tvdb}/episodes/default`).length;
      for (const end = Date.now() + 10_000; episodesAsked() === 0 && Date.now() < end;) await new Promise(r => setTimeout(r, 25));
      await new Promise(r => setTimeout(r, 300));
      assert.deepEqual([w.tvdb.logins.length - logins, episodesAsked()], [1, 1], 'TVDB kept running: one login, one episode list');
      w.forgetAnswers();
      const next = await timed(w, 'series', id);
      assert.ok(next.ms < SEARCH_MS, `the next list took ${next.ms} ms`);
      assert.ok(next.names.includes(`${title} S02E05`), `the same episode is searched again: ${JSON.stringify(next.names)}`);
      assert.ok(next.names.includes(`${title} 29`), `with TVDB's late details: ${JSON.stringify(next.names)}`);
      assert.equal(episodesAsked(), 1, 'TVDB is not asked again');
      return { held, next };
    })),
  },
  {
    // A TVDB that is down, or that does not know the show, only leaves its details out.
    name: 'an anime with no IMDb ID is searched by its name and its TVDB ID when TVDB is down or does not know it',
    run: async w => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const ask = async ({ kitsu, tvdb, title }) => {
        const from = w.indexer.searches.length;
        const seen = await timed(w, 'series', `kitsu:${kitsu}:5`);
        assert.ok(seen.ms < SEARCH_MS, `the list took ${seen.ms} ms`);
        assert.ok(seen.names.includes(`${title} S02E05`), JSON.stringify(seen.names));
        assert.deepEqual(idsSince(w.indexer, from), [`tvdbid=${tvdb}`]);
        return seen;
      };
      w.tvdb.source.down();
      let down;
      try { down = await ask(NO_IMDB.down); } finally { w.tvdb.source.up(); }
      return { down, unknown: await ask(NO_IMDB.unknown) };
    })),
  },
  {
    // What a list waited for: with the dev switch on, a line per place the lookup asked (how long it was waited for,
    // not ok when it missed its limit), one per request to it (a late one too), and one for the whole lookup.
    name: 'with the dev switch on, the step lines say what the title lookup waited for; with it off there are none',
    run: async w => withTmdb(w, () => withTvdb(w, async () => {
      const show = 'tt0476037', name = 'Codename Kaiju Waiting Harbor', episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-10-0${e}` }));
      w.cinemeta.addShow(show, { name, year: '2026', episodes });
      w.tmdb.addShow(show, { like: 'tt10919420', id: 991037, name, original: name, firstAired: '2026-10-01' });
      w.tvdb.addShow(show, name, episodes);
      (await w.load('idResolver')).clearTvdbToken(); // TVDB's login is one of its requests
      const ref = `${show}:1:1`;
      const { steps } = await withSteps(w, async () => {
        w.tvdb.source.hold(4000);
        try { await listAndLate(w, 'series', ref); } finally { w.tvdb.source.hold(0); }
        await w.tvdb.source.answered();
        await new Promise(r => setTimeout(r, 500)); // TVDB's requests after its held login
      });
      const lookup = steps.filter(s => s.step === 'title_lookup'), requests = steps.filter(s => s.step === 'title_request');
      const waits = lookup.filter(s => s.place), whole = lookup.filter(s => !s.place);
      assert.deepEqual(Object.fromEntries(waits.map(s => [s.place, s.ok])),
        { Cinemeta: true, TMDB: true, TVDB: false, 'TVDB episodes': false, 'TVDB remakes': false }, JSON.stringify(lookup));
      assert.equal(waits.length, 5, 'each place once');
      assert.equal(whole.length, 1);
      assert.equal(lookup.at(-1), whole[0], 'the whole lookup\'s line comes last');
      for (const s of [...waits.filter(s => /^TVDB( episodes)?$/.test(s.place)), whole[0]]) assert.ok(s.ms >= LIMIT_MS - 50 && s.ms < LIMIT_MS + SEARCH_MS, JSON.stringify(s));
      for (const s of waits.filter(s => s.ok)) assert.ok(s.ms < SEARCH_MS, JSON.stringify(s));
      const asked = (place, ask) => requests.filter(s => s.place === place && s.ask === ask);
      for (const [place, ask] of [['Cinemeta', 'title'], ['TMDB', 'title'], ['TVDB', 'login'], ['TVDB', 'title'], ['TVDB', 'episodes']]) {
        assert.ok(asked(place, ask).length > 0, `${place} ${ask}: ${JSON.stringify(requests)}`);
      }
      assert.ok(asked('TVDB', 'login')[0].ms >= 3900, 'a late request says how long it took');
      assert.equal(asked('TVDB', 'episodes')[0].page, 1);
      for (const s of [...lookup, ...requests]) {
        assert.equal(s.ref, ref);
        assert.ok(!('source' in s), 'a place is not an indexer');
        assert.doesNotMatch(JSON.stringify(s), /https?:|synthetic-/, 'no address, key or token');
      }
      const off = (await withSteps(w, () => listAndLate(w, 'series', `${show}:1:2`), false)).steps;
      assert.ok(off.some(s => s.step === 'list'), 'the list was searched');
      assert.deepEqual(off.filter(s => /^title_/.test(s.step)), [], 'none with the dev switch off');
      return { lookup, requests };
    })),
  },
  {
    // A title no source named in time has no name to search by: its episode's number alone ("S01E01", "E01") fits any
    // show's episode. It is asked by its IDs, the backup too, and by its name once the late answers are in.
    name: 'an episode no source named in time is searched by its ID and by no name, the backup too, and the next request by its name',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const show = 'tt0481001', name = 'Codename Kaiju Unnamed Harbor';
      const episodes = [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-11-0${e}` }));
      w.cinemeta.addShow(show, { name, year: '2026', episodes });
      w.tvdb.addShow(show, name, episodes);
      w.tmdb.addShow(show, { like: 'tt10919420', id: 991043, name, original: name, firstAired: '2026-11-01' });
      const [first] = w.configData.indexers;
      w.configData.indexers = [first, { ...w.second.entry, caps: first.caps, backup: true }];
      const from = askedSoFar(w.indexer), backupFrom = askedSoFar(w.second);
      await withSourcesHeld(w, () => listAndLate(w, 'series', `${show}:1:1`));
      const byIdOnly = { ids: ['imdbid=0481001'], names: [], byNoId: 0 };
      assert.deepEqual(askedSince(w.indexer, from), byIdOnly, 'the indexer');
      assert.deepEqual(askedSince(w.second, backupFrom), byIdOnly, 'the backup');
      await sourcesAnswered(w);
      const nextFrom = askedSoFar(w.indexer);
      await listAndLate(w, 'series', `${show}:1:2`);
      const next = askedSince(w.indexer, nextFrom);
      assert.equal(next.names[0], `${name} S01E02`, `the next episode is asked by the late name: ${JSON.stringify(next)}`);
      return { next };
    }))),
  },
  {
    // The same for a title asked for by its TVDB ID, which TVDB alone names: the lookup ends there when TVDB gives no
    // record in time.
    name: 'an episode asked for by its TVDB ID, with TVDB held, is searched by that ID and by no name',
    run: async w => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      // Squid Game, asked for by its TVDB ID in no other scenario, so TVDB's record of it is not kept yet.
      const from = askedSoFar(w.indexer), tvdb = 383275;
      await withSourcesHeld(w, () => listAndLate(w, 'series', `tvdb:${tvdb}:1:1`));
      assert.deepEqual(askedSince(w.indexer, from), { ids: [`tvdbid=${tvdb}`], names: [], byNoId: 0 });
      await sourcesAnswered(w);
      const nextFrom = askedSoFar(w.indexer);
      await listAndLate(w, 'series', `tvdb:${tvdb}:1:2`);
      const next = askedSince(w.indexer, nextFrom);
      assert.equal(next.names[0], 'Squid Game S01E02', JSON.stringify(next));
      return { next };
    })),
  },
  {
    // A show played before: Search memory holds a real name for it, which is asked though no source names it in time.
    name: 'a show no source named in time is still searched by the name Search memory holds for it',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const show = 'tt0481003', remembered = 'Codename Kaiju Remembered Quay';
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Unnamed Quay', year: '2026', episodes: [{ season: 1, episode: 1 }] });
      await remember(w, show, remembered);
      const from = askedSoFar(w.indexer);
      await withSourcesHeld(w, () => listAndLate(w, 'series', `${show}:1:1`));
      const held = askedSince(w.indexer, from);
      assert.deepEqual(held, { ids: ['imdbid=0481003'], names: [`${remembered} S01E01`], byNoId: 1 });
      await sourcesAnswered(w);
      return { held };
    }))),
  },
  {
    // Named in time, but only in another script: no name is asked, not even the one Search memory holds (unlike a title
    // no source named at all).
    name: 'a show no place names in Latin letters is not asked by the name Search memory holds either',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid'], async () => {
      const show = 'tt0481004', native = '주간 등산', episodes = [{ season: 1, episode: 1, aired: '2026-11-04' }];
      w.cinemeta.addShow(show, { name: native, year: '2026', episodes });
      w.tvdb.addShow(show, native, episodes);
      await remember(w, show, 'Codename Kaiju Remembered Trail');
      const from = askedSoFar(w.indexer);
      await listAndLate(w, 'series', `${show}:1:1`);
      const seen = askedSince(w.indexer, from);
      assert.deepEqual(seen, { ids: ['imdbid=0481004'], names: [], byNoId: 0 });
      return { seen };
    }))),
  },
  {
    // An anime's second cour: the offline lists hold its own cour's name, which is asked in that cour's numbering, and
    // never the number counted straight through alone ("14").
    name: 'an anime no source named in time is still searched by its own cour\'s name',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const { imdb, title } = COURS.fresh, from = askedSoFar(w.indexer);
      await withSourcesHeld(w, () => listAndLate(w, 'series', `${imdb}:1:14`));
      const held = askedSince(w.indexer, from);
      assert.deepEqual(held, { ids: [`imdbid=${imdb.slice(2)}`], names: [`${title} Part 2 02`], byNoId: 1 });
      await sourcesAnswered(w);
      return { held };
    }))),
  },
  {
    // An anime's names are asked at once, Search memory's among them: in its season and counted straight through (and,
    // once nothing was found, its season packs), as for an anime with a name, beside its own cour's.
    name: 'an anime no source named in time is still searched by the name Search memory holds for it',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid', 'tvdbid'], async () => {
      const { imdb, title } = COURS.played, remembered = 'Codename Kaiju Remembered Cour';
      await remember(w, imdb, remembered);
      const from = askedSoFar(w.indexer);
      await withSourcesHeld(w, () => listAndLate(w, 'series', `${imdb}:1:14`));
      const held = askedSince(w.indexer, from);
      assert.deepEqual([...new Set(held.names)].sort(), [`${title} Part 2 02`, `${remembered} 14`, `${remembered} S01`, `${remembered} S01E14`], JSON.stringify(held));
      assert.equal(held.byNoId, held.names.length, 'none by an empty name');
      assert.deepEqual(held.ids, [`imdbid=${imdb.slice(2)}`]);
      await sourcesAnswered(w);
      return { held };
    }))),
  },
  {
    // An indexer that searches by no ID has nothing to be asked for a title with no name; the list comes back all the same.
    name: 'an indexer that searches by no ID is asked nothing of an episode no source named in time',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, [], async () => {
      const show = 'tt0481007';
      w.cinemeta.addShow(show, { name: 'Codename Kaiju Unnamed Lock', year: '2026', episodes: [{ season: 1, episode: 1 }] });
      const [first] = w.configData.indexers;
      const byId = { ...w.second.entry, caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } };
      w.configData.indexers = [first, byId];
      w.second.offer(show, [episodeRelease(w, 'Codename Kaiju Unnamed Lock', 1, 'CKNL', 900)]);
      const from = askedSoFar(w.indexer), secondFrom = askedSoFar(w.second);
      const { result: streams, search } = await withSearchLines(w, () => withSourcesHeld(w, () => listAndLate(w, 'series', `${show}:1:1`)));
      assert.deepEqual(askedSince(w.indexer, from), { ids: [], names: [], byNoId: 0 });
      assert.deepEqual(askedSince(w.second, secondFrom), { ids: ['imdbid=0481007'], names: [], byNoId: 0 });
      assert.ok(JSON.stringify(streams).includes('CKNL'), `the other indexer's Source is listed: ${JSON.stringify(streams)}`);
      assert.deepEqual(search.filter(l => l.source === first.name), [], 'no search line of the indexer not asked');
      await sourcesAnswered(w);
      // Alone, so that nothing is found at all: an empty list, no error.
      w.configData.indexers = [first];
      const alone = 'tt0481008';
      const errors = [], error = console.error;
      console.error = (...a) => { errors.push(a.map(String).join(' ')); error(...a); };
      let empty;
      try { empty = await withSourcesHeld(w, () => w.list('series', `${alone}:1:1`)); } finally { console.error = error; }
      assert.deepEqual(askedSince(w.indexer, from), { ids: [], names: [], byNoId: 0 });
      assert.deepEqual([empty, errors], [[], []]);
      await sourcesAnswered(w);
      return { streams: streams.length };
    }))),
  },
  {
    // A film too: its empty name would ask for nothing but its category, the yearless film search included.
    name: 'a film no source named in time is searched by its ID and by no name, the backup too, and later by its name',
    run: async w => withTmdb(w, () => withTvdb(w, () => withIds(w, ['imdbid'], async () => {
      const film = 'tt0481009', name = 'Codename Kaiju Unnamed Lantern';
      w.cinemeta.add(film, { name, year: '2026' });
      const [first] = w.configData.indexers;
      w.configData.indexers = [first, { ...w.second.entry, caps: first.caps, backup: true }];
      const from = askedSoFar(w.indexer), backupFrom = askedSoFar(w.second);
      await withSourcesHeld(w, () => listAndLate(w, 'movie', film));
      const byIdOnly = { ids: ['imdbid=0481009'], names: [], byNoId: 0 };
      assert.deepEqual([askedSince(w.indexer, from), askedSince(w.second, backupFrom)], [byIdOnly, byIdOnly]);
      await sourcesAnswered(w);
      const nextFrom = askedSoFar(w.indexer);
      await listAndLate(w, 'movie', film);
      const next = askedSince(w.indexer, nextFrom);
      assert.equal(next.names[0], `${name} 2026`, `the next request is asked by the late name: ${JSON.stringify(next)}`);
      return { next };
    }))),
  },
];

try {
  const w = await createPlayTimeWorld({ root, listen, anime: [...Object.values(NO_IMDB), ...courEntries] });
  const results = [];
  for (const s of scenarios) {
    w.forgetAnswers(); // another scenario may have searched the same title
    try { results.push({ name: s.name, status: 'pass', seen: await s.run(w) }); } catch (e) { results.push({ name: s.name, status: 'fail', error: String(e?.stack || e) }); }
  }
  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
