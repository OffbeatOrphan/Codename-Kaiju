// An indexer's Rate limits in the real Codename: Kaiju server: burst, requests per minute, "most at once" and "searches
// only", with lists opened on several Biomes and a press, as players ask for them. The stand-in indexers note each
// request in the order it came and how many were open at once, and hold their answers for as long as a scenario needs
// a full line, so the order is proven by what came, not by the clock. Requests per minute run on the real clock.
// The title service and the Yamata Reactor are fakes on loopback. The Ambush is off: only a press downloads.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-INDEXER-LIMITS-001', boundaries: [...UI_WORLD_BOUNDARIES.slice(0, 2), 'Stand-in Newznab indexers and a fake Cinemeta'] };

/** A wait in line may last 15 s. A list that did not wait there is out well before; the rest is a slow computer's. */
const WELL_BEFORE_MS = 9_000;
/** How much closer together two requests may arrive than they were sent, on a slow computer. */
const ARRIVAL_SLACK_MS = 500;

/** A film some indexer has is asked of each indexer twice: by its ID and by its name. */
const SEARCHES = 2;

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};
const until = async (is, what, ms = 12_000) => {
  for (const end = Date.now() + ms; !is(); await new Promise((r) => setTimeout(r, 10))) assert.ok(Date.now() < end, `in ${ms / 1000} s: ${what}`);
};

let world, user, cinemeta;
let made = 0;

/** A film of its own, with one release that is sure. `word` is in its name alone. */
function newFilm() {
  const n = ++made;
  const word = 'quokka' + String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26)) + 'zilla';
  const film = { id: `tt9991${String(n).padStart(4, '0')}`, word, tag: `limits-${n}`, title: `${word}.Returns.2023.1080p.WEB-DL.x264-KEPT` };
  cinemeta.add(film.id, { name: `${word} Returns`, year: '2023' });
  film.nzb = world.backend.addMovie(film.tag, film.title, Buffer.from(`the bytes of ${film.tag}`));
  return film;
}

/**
 * A stand-in indexer, saved in the app through its API. It has the films in `has`. `came`: each search and NZB download
 * in the order it came, { kind, film, at }; `most`: the most open at once. While `holding`, a search stays open until
 * `release()` (the oldest one) or `releaseAll()`.
 */
async function indexer(name, films, { has = films, rateLimits, backup } = {}) {
  const its = { name, came: [], open: 0, most: 0, holding: false, held: [] };
  its.of = (film, kind = 'search') => its.came.filter((r) => r.film === film && r.kind === kind);
  its.release = () => its.held.shift()?.();
  its.releaseAll = () => { its.holding = false; while (its.held.length) its.release(); };
  const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const base = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1'), t = u.searchParams.get('t');
    if (t === 'caps') {
      return res.end('<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
        + '<movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,imdbid,season,ep"/></searching></caps>');
    }
    const download = /^\/nzb\/(.+)\.nzb$/.exec(u.pathname)?.[1];
    const asked = `${u.searchParams.get('q') ?? ''} ${u.searchParams.get('imdbid') ?? ''}`.toLowerCase();
    const film = films.find((f) => (download ? f.tag === download : asked.includes(f.word) || asked.includes(f.id.slice(2))));
    its.came.push({ kind: download ? 'grab' : 'search', film, at: performance.now() });
    its.most = Math.max(its.most, ++its.open);
    let over = false;
    const closed = () => { if (!over) { over = true; its.open--; } };
    res.on('close', closed);
    // Counted as over just before its answer goes out: the app may send the next one as soon as it has read it.
    const answer = (type, body) => { closed(); res.writeHead(200, { 'Content-Type': type }); res.end(body); };
    if (download) return answer('application/x-nzb', await fetch(film.nzb, { headers: { 'x-fake-copy': '1' } }).then((r) => r.text()));
    if (its.holding) await new Promise((r) => its.held.push(r));
    const found = has.includes(film) ? [film] : [];
    answer('application/xml', `<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="${found.length}" offset="0"/>`
      + found.map((f) => `<item><title>${xml(f.title)}</title><link>${base}/nzb/${f.tag}.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
        + `<newznab:attr name="size" value="${8 * 1024 ** 3}"/><newznab:attr name="category" value="2040"/></item>`).join('')
      + '</channel></rss>');
  });
  await post('/api/indexers/add', { name, url: base + '/api', apiKey: 'marked-indexer-key' });
  if (rateLimits) await saveLimits(name, rateLimits);
  if (backup) await post(`/api/indexers/${name}/backup`, { place: 1 });
  Object.assign(its, { came: [], most: 0 }); // the test search of its adding
  using.push(its);
  return its;
}
let using = [];

async function post(path, body) {
  const r = await fetch(world.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` }, body: JSON.stringify(body) });
  const text = await r.text();
  assert.equal(r.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}
const saveLimits = (name, rateLimits) => post(`/api/indexers/${name}/limits`, { rateLimits });

let biomes;
/** The list of `film` as the player of a Biome gets it: { streams, ms }. */
async function list(film, biome = 0) {
  const from = performance.now();
  const r = await fetch(`${world.base}/stremio/${biomes[biome]}/stream/movie/${film.id}.json`);
  const { streams } = await r.json();
  return { streams, ms: performance.now() - from };
}
const askedInFull = (films, ...indexers) => indexers.every((i) => films.every((f) => i.of(f).length === SEARCHES));
const from = ({ streams }, its) => JSON.stringify(streams).includes(its.name);
const plays = async ({ streams }, film) => {
  const r = await fetch(streams.at(-1).url, { headers: { Range: 'bytes=0-' } });
  assert.ok(r.ok, `it plays: ${r.status}`);
  assert.equal(await r.text(), `the bytes of ${film.tag}`);
};
/** Resolves when an NZB is asked for after `mark` of the app's log: it is in line then, or sent. */
const nzbAskedFor = async (mark) => {
  await until(() => world.log().indexOf('Downloading NZB from indexer', mark) >= 0, 'the press asks for its NZB');
  for (let i = 0; i < 5; i++) await fetch(world.base + '/health').then((r) => r.text()); // the app has gone on from that line of its log
};

/** No stretch of time holds more than the burst and what the pace gives in it. */
function assertPace(came, { burst, perMinute }) {
  for (let i = 0; i < came.length; i++) {
    for (let j = i + 1; j < came.length; j++) {
      const ms = came[j].at - came[i].at, may = burst + (ms + ARRIVAL_SLACK_MS) * perMinute / 60_000;
      assert.ok(j - i + 1 <= may, `${j - i + 1} requests in ${Math.round(ms)} ms, over burst ${burst} and ${perMinute} a minute`);
    }
  }
}

const scenarios = [
  {
    name: 'two titles opened on two Biomes at once: together they keep to the burst, the pace and the most at once',
    async run() {
      const films = [newFilm(), newFilm()];
      const pace = { burst: 2, perMinute: 60 };
      const paced = await indexer('Paced', films, { rateLimits: pace });
      const few = await indexer('Few', films, { rateLimits: { maxConcurrent: 2 } });
      const free = await indexer('Free', films);
      few.holding = free.holding = true;
      const opened = films.map((f, i) => list(f, i));
      await until(() => free.open > 2 && films.every((f) => free.of(f).length > 0) && few.open === 2, 'both titles are asked for, and one line is full');
      few.releaseAll();
      free.releaseAll();
      const lists = await Promise.all(opened);
      for (const l of lists) assert.ok(l.streams.length > 0, 'both are listed');
      await until(() => askedInFull(films, free, few, paced), 'every search is sent in the end');
      assertPace(paced.came, pace);
      assert.equal(few.most, 2, 'never more at once, and as many as it may');
      return { searches: free.came.length, mostWithoutLimits: free.most, pacedAt: paced.came.map((r) => Math.round(r.at - paced.came[0].at)) };
    },
  },
  {
    name: 'an indexer without limits has a sure Source: the list does not wait for the other one\'s line',
    async run() {
      const [filler, film] = [newFilm(), newFilm()], films = [filler, film];
      const tight = await indexer('Tight', films, { rateLimits: { maxConcurrent: 1 } });
      const free = await indexer('Open', films);
      tight.holding = true;
      const first = list(filler, 1);
      await until(() => tight.came.length === 1, 'the only turn is taken');
      const seen = await list(film, 0);
      assert.ok(from(seen, free), 'its Source is listed');
      assert.ok(!from(seen, tight));
      assert.deepEqual(tight.of(film), [], 'the other indexer\'s searches still waited when the list came');
      assert.equal(tight.came.length, 1);
      tight.releaseAll();
      await first;
      await until(() => tight.of(film).length > 0, 'they kept their places and are sent');
      return { ms: Math.round(seen.ms) };
    },
  },
  {
    name: 'nothing sure and the searches only wait in line: the Backup indexer is asked at once',
    async run() {
      const [filler, film] = [newFilm(), newFilm()], films = [filler, film];
      const tight = await indexer('Main', films, { has: [filler], rateLimits: { maxConcurrent: 1 } });
      const spare = await indexer('Spare', films, { has: [film], backup: true });
      tight.holding = true;
      const first = list(filler, 1);
      await until(() => tight.came.length === 1, 'the only turn is taken');
      const seen = await list(film, 0);
      assert.ok(from(seen, spare), 'the Backup\'s Source is listed');
      assert.deepEqual(tight.of(film), [], 'the searches in line still waited when the list came');
      assert.ok(seen.ms < WELL_BEFORE_MS, `the list took ${Math.round(seen.ms)} ms`);
      assert.deepEqual(spare.of(filler), [], 'a search that was sent is waited for: no Backup for that title');
      tight.releaseAll();
      assert.ok(from(await first, tight));
      await until(() => tight.of(film).length > 0, 'the waiting searches kept their places and are sent');
      return { ms: Math.round(seen.ms) };
    },
  },
  {
    name: 'a press\'s download goes out before the searches that wait',
    async run() {
      const [film, ...fillers] = [newFilm(), newFilm(), newFilm()], films = [film, ...fillers];
      const its = await indexer('Whole', films, { rateLimits: { maxConcurrent: 1 } });
      const witness = await indexer('WitnessOne', films, { has: [] });
      const listed = await list(film, 0);
      assert.ok(from(listed, its));
      await until(() => its.open === 0 && askedInFull([film], its, witness), 'every search of its list is over');
      its.holding = true;
      const before = its.came.length;
      const others = fillers.map((f, i) => list(f, i + 1));
      // Asked of the indexer without limits, so asked of this one too: one search is open, the rest wait.
      await until(() => its.came.length === before + 1 && askedInFull(fillers, witness), 'the line is full');
      const mark = world.log().length, press = plays(listed, film);
      await nzbAskedFor(mark);
      assert.deepEqual(its.came.slice(before).map((r) => r.kind), ['search'], 'with the turn taken the download waits too');
      its.release();
      await until(() => its.came.length >= before + 2, 'the next turn is given');
      assert.equal(its.came[before + 1].kind, 'grab', 'the press, which came last, goes first');
      await press;
      its.most = its.open;
      its.releaseAll();
      await Promise.all(others);
      await until(() => askedInFull(fillers, its), 'the searches that waited are sent after it');
      assert.equal(its.most, 1, 'one at a time');
      assert.equal(its.of(film, 'grab').length, 1, 'one download');
      return { order: its.came.slice(before).map((r) => r.kind) };
    },
  },
  {
    name: 'a limit changed through the settings works without a restart, for those that wait too',
    async run() {
      const [film, ...two] = [newFilm(), newFilm(), newFilm()], films = [film, ...two];
      const its = await indexer('Changed', films, { has: two, rateLimits: { burst: 1, perMinute: 1 } });
      const witness = await indexer('WitnessTwo', films, { has: [] });
      const waiting = list(film, 0);
      await until(() => its.came.length === 1 && witness.of(film).length > 1, 'one is sent, and the rest wait for a minute');
      await saveLimits('Changed', { burst: 10, perMinute: 600 });
      const { ms } = await waiting;
      assert.equal(its.of(film).length, witness.of(film).length, 'those that waited were sent');
      assert.ok(ms < WELL_BEFORE_MS, `none waited its 15 s out: ${Math.round(ms)} ms`);
      // And tighter: the next two titles have one turn between them.
      await saveLimits('Changed', { maxConcurrent: 1 });
      Object.assign(its, { most: 0, holding: true });
      const lists = two.map((f, i) => list(f, i));
      await until(() => its.held.length === 1 && askedInFull(two, witness), 'the line is full');
      its.releaseAll();
      await Promise.all(lists);
      await until(() => askedInFull(two, its), 'every search is sent');
      assert.equal(its.most, 1, 'one at a time');
      return { ms: Math.round(ms) };
    },
  },
];

try {
  const capture = (f) => JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/${f}`, 'utf8'));
  const show = fs.readdirSync(`${root}/fixtures/cinemeta`).find((f) => /^(series|show)-.*\.json$/.test(f));
  cinemeta = await createFakeCinemeta(listen, capture('movie-tt7286456.json'), capture(show));
  world = await createUiWorld({ root, redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url }, config: { indexers: [], play: { whenToResolve: 'on-tile-selection' } } });
  world.backend.useNews(world.news);
  user = await world.setupUser();
  biomes = [user.manifestKey];
  for (const name of ['Second', 'Third']) biomes.push((await post('/api/profiles', { name })).key);
  const results = [];
  for (const s of scenarios) {
    const began = performance.now();
    const took = () => Math.round(performance.now() - began);
    try { results.push({ name: s.name, status: 'pass', seen: await s.run(), took: took() }); }
    catch (e) { results.push({ name: s.name, status: 'fail', error: String(e?.stack || e), took: took(), came: using.map((i) => [i.name, i.most, ...i.came.map((r) => `${r.kind} ${r.film?.tag} ${Math.round(r.at - began)}`)]) }); }
    // The next scenario has its own indexers, each with a line of its own.
    for (const its of using) { its.releaseAll(); await post(`/api/indexers/${its.name}/switch`, { on: false }); }
    using = [];
  }
  assert.doesNotMatch(world.log(), /marked-indexer-key/);
  Object.assign(report, { status: results.every((r) => r.status === 'pass') ? 'pass' : 'fail', results });
  if (report.status === 'fail') report.log = world.log().slice(-8000);
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), log: world?.log().slice(-6000) });
} finally {
  await world?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
