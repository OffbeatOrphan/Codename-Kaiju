// The leak test over the whole app: the real Codename: Kaiju server's answers, the links it gives a Player, and its log as
// Docker shows it, read whole. Every saved key and password in the world is a word of its own, and so are the film's,
// the show's and the releases' names. The viewer opens both titles, plays them, meets failures of every kind (programs
// whose answers repeat the title and the key they were sent too), opens every settings page and asks for a reset code.
// No saved word may be in an answer, a link or the log.
// With Field Notes off (the default) no title, release name or username is in it, yet an indexer's requests can still
// be counted from it; switched on through the settings, at once, titles are there and
// the saved keys still are not.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY, TVDB_KEY } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';
import { answerText, marksIn } from './ui-world/leaks.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-APP-LOG-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A fake Newznab indexer offering made-up releases, and a fake Cinemeta naming their titles'],
  results: [],
};

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};

const FILM = 'tt99900011', SHOW = 'tt99900022', GB = 1024 ** 3;
const VIEWER = { username: 'marked-viewer-name', password: 'marked-viewer-password' };
/** What is saved and must never be in the log, by what it is. */
const SECRETS = {
  'the indexer key': 'marked-indexer-key', 'a link\'s own key': 'marked-link-key', 'the Usenet password': 'marked+news/pass word',
  'the proxy password': 'marked-proxy-password', 'the repeating indexer\'s key': 'marked-repeating-indexer-key',
  'the password in an indexer\'s address': 'marked-address-password', 'the key in an indexer\'s address': 'marked-address-key',
  'AltMount\'s own password': 'marked-altmount-password', 'the Distributor\'s password': 'marked-distributor-password', 'the AltMount key': 'synthetic-altmount-key', 'the TMDB key': TMDB_KEY, 'the TVDB key': TVDB_KEY, 'the login\'s password': VIEWER.password,
};
/** Words only the titles, their releases and the usernames hold. */
const NAMES = ['quokkazilla', 'wombatron', 'QZGRP', FILM, SHOW, VIEWER.username, 'marked-news-user'];

/** What an answer may never hold. The install key and the log's other secrets are the owner's to see. */
const SAVED = { ...SECRETS };
const ROUTES = root + '/routes.json';

const linesWith = (log, word) => log.split('\n').filter((l) => l.toLowerCase().includes(word.toLowerCase()));

let world, failed = false;
const check = async (id, fn) => {
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 6000) });
  }
};

try {
  const indexer = await createReleaseIndexer(listen);
  const capture = (f) => JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/${f}`, 'utf8'));
  const shows = fs.readdirSync(`${root}/fixtures/cinemeta`).find((f) => /^(series|show)-.*\.json$/.test(f));
  const cinemeta = await createFakeCinemeta(listen, capture('movie-tt7286456.json'), capture(shows));
  cinemeta.add(FILM, { name: 'Quokkazilla Returns', year: '2023' });
  cinemeta.addShow(SHOW, { name: 'Wombatron Nights', year: '2021', episodes: [1, 2, 3].map((episode) => ({ season: 1, episode })) });
  // A site whose answers redirect to one whose address holds a key, and a link that is gone.
  const gone = await listen((req, res) => { res.writeHead(404); res.end('gone'); });
  const moved = await listen((req, res) => { res.writeHead(302, { Location: `${gone}/moved/nzb?apikey=${SECRETS["a link's own key"]}` }); res.end(); });
  // An indexer that finds nothing and says so with the words and the key it was sent, as an error of its own.
  const repeating = await listen((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1'), asked = u.searchParams;
    if (asked.get('t') === 'caps') return res.end('<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/></searching></caps>');
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><error code="900" description="Nothing here for ${asked.get('q')} (sent with ${asked.get('apikey')})"/>`);
  });
  world = await createUiWorld({
    root,
    env: { NODE_OPTIONS: `--import ${root}/ui-world/route-list.mjs`, KAIJU_TEST_ROUTE_LIST: ROUTES },
    config: { altmountBuiltIn: { username: 'codename-kaiju', password: SECRETS['AltMount\'s own password'] }, distributor: { altmountLogin: { username: 'altmount', password: SECRETS['the Distributor\'s password'] } },
      indexers: [{ name: 'Repeating indexer', url: `${repeating.replace('://', `://viewer:${SECRETS['the password in an indexer\'s address']}@`)}/api?key=${SECRETS['the key in an indexer\'s address']}`,
        apiKey: SECRETS['the repeating indexer\'s key'], enabled: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] } }], searchConfig: { tmdbApiKey: TMDB_KEY, tvdbApiKey: TVDB_KEY }, proxyUrl: `http://someone:${SECRETS['the proxy password']}@127.0.0.1:9` },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
  });
  const { base, backend, news } = world;
  backend.useNews(news);
  const key = SECRETS["a link's own key"];
  const keyed = (link) => `${link}?t=get&r=${key}&apikey=${encodeURIComponent(SECRETS['the indexer key'])}`;
  const bytes = (tag) => Buffer.from(`synthetic bytes ${tag}`);
  const films = ['2160p.UHD.BluRay.REMUX.x265-QZGRPGONE', '2160p.UHD.BluRay.x265-QZGRPREFUSED', '2160p.WEB-DL.x265-QZGRPMOVED', '2160p.WEB-DL.H265-QZGRPTOP', '1080p.BluRay.x264-QZGRPTWO']
    .map((tail, i) => ({ title: `Quokkazilla.Returns.2023.${tail}`, size: Math.round(60 * 0.6 ** i * GB), tag: `qz${i}` }));
  films[0].link = keyed(backend.addMovie('qz0', films[0].title, bytes('qz0'), { dead: true }));
  films[1].link = keyed(backend.addRejected('qz1', films[1].title));
  films[2].link = `${moved}/qz2.nzb?apikey=${key}`;
  // AltMount's own words for a failure can name the film: in a short answer, in one too long to be kept whole, and in none of JSON's.
  const said500 = { error: `could not import "Quokkazilla Returns" (2023): ${'a part of it is missing, '.repeat(20)}` };
  films.push(...[[500, { error: 'no video in Quokkazilla Returns' }], [500, said500], [400, 'Quokkazilla Returns is already here']].map(([status, body], i) => {
    const title = `Quokkazilla.Returns.2023.720p.WEB-DL.x264-QZGRPSAID${i}`;
    return { title, size: Math.round((2 - i * 0.6) * GB), tag: `qzsaid${i}`, link: keyed(backend.addScripted(`qzsaid${i}`, title, status, body)) };
  }));
  films[3].link = keyed(backend.addMovie('qz3', films[3].title, bytes('qz3')));
  films[4].link = keyed(backend.addMovie('qz4', films[4].title, bytes('qz4')));
  const episodes = [{ title: 'Wombatron.Nights.S01E02.1080p.WEB-DL.x264-QZGRP', size: 2 * GB, tag: 'wn1' }, { title: 'Wombatron.Nights.S01E02.720p.WEB-DL.x264-QZGRP', size: GB, tag: 'wn2' }];
  for (const e of episodes) e.link = keyed(backend.addSeries(e.tag, e.title, [{ season: 1, episode: 2, media: bytes(e.tag) }]));
  indexer.offer([...films, ...episodes]);

  const user = await world.setupUser(VIEWER.username, VIEWER.password);
  SECRETS['the install key'] = user.manifestKey;
  /** One request; no saved word is in its answer. */
  const asked = async (url, init) => {
    const r = await fetch(url, init);
    const text = await r.text();
    assert.deepEqual(marksIn(answerText(r, text), SAVED), [], `${init?.method ?? 'GET'} ${url} answers with what is saved: ${text.slice(0, 600)}`);
    return { status: r.status, text };
  };
  const call = (path, init = {}) => asked(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}`, ...init.headers } });
  const post = (path, body) => call(path, { method: 'POST', body: JSON.stringify(body) });
  const ok = async (p) => { const r = await p; assert.equal(r.status, 200, r.text); return r; };

  const play = (url) => asked(url, { headers: { Range: 'bytes=0-', 'User-Agent': 'a player' } });
  /** Every settings page with all it reads, from the server's own list of routes, and both ways a search can be opened. */
  const everyPage = async () => {
    for (const page of ['status', 'indexers', 'usenet', 'results', 'playback', 'install', 'account', 'setup/connect', 'setup/try']) await ok(call(`/${page}`));
    const reads = JSON.parse(fs.readFileSync(ROUTES, 'utf8')).filter((r) => r.method === 'GET' && r.path.startsWith('/api/') && !r.path.includes(':'));
    assert.ok(reads.length > 10, `what the pages read: ${JSON.stringify(reads)}`);
    for (const { path } of reads) for (const p of [path, `${path}?fresh=1`]) assert.ok((await call(p)).status < 500, p);
  };
  /** What a home does: both titles opened, Pulse Hunt and every list entry played, every settings page opened, and
   *  requests that go wrong. */
  const anEvening = async () => {
    await ok(post('/api/status/clear-cache', {}));
    await ok(asked(`${base}/stremio/${user.manifestKey}/manifest.json`));
    for (const [type, id] of [['movie', FILM], ['series', `${SHOW}:1:2`]]) {
      const list = JSON.parse((await ok(call(`/stremio/${user.manifestKey}/stream/${type}/${id}.json`))).text).streams;
      assert.ok(list.length >= 3, `the list of ${id}: ${JSON.stringify(list).slice(0, 600)}`);
      for (const s of [list[0], list.at(-1), ...list.slice(1, -1)]) await play(s.url);
    }
    await everyPage();
    await call(`/stremio/${user.manifestKey}/stream/movie/%E0%A4%A.json?apikey=${SECRETS['the indexer key']}`);
    await call('/api/settings', { method: 'PUT', body: `{"apiKey":"${SECRETS['the indexer key']}", broken` });
    await post('/api/indexers/add', { name: 'Gone indexer', url: `${gone}/api`, apiKey: SECRETS['the indexer key'] });
    await post('/api/usenet/provider', { host: news.host, port: 9, useTLS: false, username: 'marked-news-user', password: SECRETS['the Usenet password'], connections: 4 });
    await post('/api/auth/login', { ...VIEWER, password: SECRETS['the Usenet password'] });
    await post('/api/auth/recovery', { proof: { kind: 'provider-password', value: 'typed-now' }, username: VIEWER.username, password: VIEWER.password });
    await ok(post('/api/auth/login', VIEWER));
  };
  const said = () => world.log().slice(from);
  let from = 0;
  const noSecret = (log) => {
    assert.deepEqual(log.split('\n').map((line) => [marksIn(line, SECRETS), line]).filter(([marks]) => marks.length), [], 'no key or password is in the log');
    const queries = log.split('\n').filter((l) => /[a-z]+:\/\/[^\s"']*\?[^\s"'*]/i.test(l) || /\/[\w.%-]+\?\w+=/.test(l));
    assert.deepEqual(queries, [], 'no web address keeps its query');
  };
  const noName = (log) => { for (const n of NAMES) assert.deepEqual(linesWith(log, n).slice(0, 12), [], `"${n}" is not in the log`); };

  await check('the indexer, the provider and the login are saved through the settings', async () => {
    await ok(post('/api/indexers/add', { name: 'Release indexer', url: indexer.url, apiKey: SECRETS['the indexer key'] }));
    await ok(post('/api/usenet/provider', { host: news.host, port: news.port, useTLS: false, username: 'marked-news-user', password: SECRETS['the Usenet password'], connections: 4 }));
  });

  await check('with Field Notes off, as it comes, an evening leaves no title, release name, username, key or address query in the log', async () => {
    assert.equal(JSON.parse((await call('/api/config')).text).detailedLog, false, 'off by default');
    await anEvening();
    noSecret(said());
    noName(said());
  });

  await check('and the log still says which indexer was asked and where each NZB came from', async () => {
    const steps = said().split('\n').filter((l) => l.startsWith('[KAIJU-STEP] ')).map((l) => JSON.parse(l.slice(13)));
    assert.ok(steps.some((s) => s.step === 'indexer_page' && s.source === 'Release indexer'), 'a page asked of the indexer, by its name');
    const hosts = [...said().matchAll(/Downloading NZB from indexer: (\S+)/g)].map((m) => new URL(m[1]).hostname);
    assert.ok(hosts.length > 0 && hosts.every((h) => h === '127.0.0.1'), `each NZB's site: ${hosts}`);
  });

  await check('"Lost both?" leaves its code only in its file, which only the app\'s user can read', async () => {
    const file = root + '/config/reset-code.txt';
    fs.writeFileSync(file, 'an older one', { mode: 0o644 });
    await ok(fetch(base + '/api/auth/recovery/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(async (r) => ({ status: r.status, text: await r.text() })));
    const code = fs.readFileSync(file, 'utf8').match(/reset code: ([A-Z0-9]{4}-[A-Z0-9]{4})/)[1];
    assert.deepEqual(linesWith(said(), code), []);
    assert.match(said(), /config\/reset-code\.txt/, 'the log says where it is');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  await check('a Field Notes value that is not on or off is refused in words', async () => {
    const r = await call('/api/settings', { method: 'PUT', body: JSON.stringify({ detailedLog: 'yes' }) });
    assert.equal(r.status, 400);
    assert.match(JSON.parse(r.text).error, /Field Notes is on or off/);
  });

  await check('with Field Notes switched on, titles and releases are there at once, and still no key or query', async () => {
    await ok(call('/api/settings', { method: 'PUT', body: JSON.stringify({ detailedLog: true }) }));
    from = world.log().length;
    await anEvening();
    noSecret(said());
    for (const name of ['Quokkazilla Returns', films[3].title, episodes[0].title, FILM]) assert.ok(linesWith(said(), name).length > 0, `"${name}" is in the field notes`);
    const steps = said().split('\n').filter((l) => l.startsWith('[KAIJU-STEP] ')).map((l) => JSON.parse(l.slice(13)));
    assert.ok(steps.some((s) => s.step === 'played' && films.some((f) => f.title === s.title)), 'the played line names its release');
    assert.ok(steps.some((s) => s.step === 'play_check' && s.ref === FILM && films.some((f) => f.title === s.title)), 'a check names its title and its release');
  });

  await check('it stays on through a restart, and off means off again at once', async () => {
    await world.restart();
    assert.equal(JSON.parse((await call('/api/config')).text).detailedLog, true);
    await ok(call('/api/settings', { method: 'PUT', body: JSON.stringify({ detailedLog: false }) }));
    from = world.log().length;
    await anEvening();
    noSecret(world.log());
    noName(said());
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
