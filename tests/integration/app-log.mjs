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
import { pathToFileURL } from 'node:url';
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
  'the password an older Version made for AltMount': 'marked-old-altmount-password', 'the Distributor\'s old login': 'marked-old-distributor-password', 'the TMDB key': TMDB_KEY, 'the TVDB key': TVDB_KEY, 'the login\'s password': VIEWER.password,
  'the key an oversized indexer was sent': 'marked-big-indexer-key', 'the password in a refused address': 'marked-refused-password', 'the key in a refused address': 'marked-refused-key',
  'a typed redirect key': 'marked-typed-redirect-key',
};
/** Words only the titles, their releases and the usernames hold. */
const NAMES = ['quokkazilla', 'wombatron', 'QZGRP', FILM, SHOW, VIEWER.username, 'marked-news-user', 'marked-path-word'];
/** The two largest sizes, lowered inside the server (ui/lower-limits.mjs); an answer of 100 KB or more is past them. */
const LIMITS = { nzbBytes: 32 * 1024, indexerAnswerBytes: 64 * 1024 };
const padded = (words) => `<!-- ${words.repeat(Math.ceil(100 * 1024 / words.length))} -->`;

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
  // A site whose answers redirect to one whose address holds a key in its path and query, a code-300 reply echoing a key, and a link that is gone.
  const gone = await listen((req, res) => { res.writeHead(404); res.end('gone'); });
  const moved = await listen((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const echoed = u.searchParams.get('apikey') || SECRETS["a link's own key"];
    res.writeHead(302, { Location: `${gone}/moved/${encodeURIComponent(echoed)}/nzb?apikey=${encodeURIComponent(echoed)}` });
    res.end();
  });
  const code300 = await listen((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><error code="300" description="No such item for ${SECRETS['the repeating indexer\'s key']}"/>`);
  });
  // An indexer that finds nothing and says so with the words and the key it was sent, as an error of its own.
  const repeating = await listen((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1'), asked = u.searchParams;
    if (asked.get('t') === 'caps') return res.end('<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/></searching></caps>');
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><error code="900" description="Nothing here for ${asked.get('q')} (sent with ${asked.get('apikey')})"/>`);
  });
  // An indexer whose answer, and a link whose NZB, are past the (lowered) largest sizes, both repeating the title and the key.
  const oversizedIndexer = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end(`<?xml version="1.0" encoding="UTF-8"?><rss>${padded(`Quokkazilla Returns ${SECRETS['the key an oversized indexer was sent']} `)}</rss>`); });
  const oversizedNzb = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/x-nzb' }); res.end(`<nzb>${padded(`Quokkazilla Returns ${SECRETS["a link's own key"]} `)}</nzb>`); });
  world = await createUiWorld({
    root,
    env: { NODE_OPTIONS: `--import ${root}/ui-world/route-list.mjs --import ${root}/ui-world/lower-limits.mjs`, KAIJU_TEST_ROUTE_LIST: ROUTES,
      KAIJU_TEST_LIMITS: JSON.stringify(LIMITS), KAIJU_TEST_LIMITS_FILE: pathToFileURL(root + '/dist/limits.js').href },
    config: { altmountBuiltIn: { username: 'codename-kaiju', password: SECRETS['the password an older Version made for AltMount'] }, distributor: { altmountLogin: { username: 'altmount', password: SECRETS['the Distributor\'s old login'] } },
      indexers: [{ name: 'Repeating indexer', url: `${repeating.replace('://', `://viewer:${SECRETS['the password in an indexer\'s address']}@`)}/api?key=${SECRETS['the key in an indexer\'s address']}`,
        apiKey: SECRETS['the repeating indexer\'s key'], enabled: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] } },
        { name: 'Oversized indexer', url: `${oversizedIndexer}/api`, apiKey: SECRETS['the key an oversized indexer was sent'], enabled: true, caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] } }], searchConfig: { tmdbApiKey: TMDB_KEY, tvdbApiKey: TVDB_KEY }, proxyUrl: `http://someone:${SECRETS['the proxy password']}@127.0.0.1:9` },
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
  films[1].link = keyed(backend.addRefused('qz1', films[1].title));
  films[2].link = `${moved}/qz2.nzb?apikey=${key}`;
  // The Reactor's own words for a refusal can name the film and repeat the login: in a short answer and in a long one.
  const login = `marked-news-user / ${SECRETS['the Usenet password']}`;
  films.push(...['no video in Quokkazilla Returns', `could not read "Quokkazilla Returns" (2023) as ${login}: ${'a part of it is missing, '.repeat(20)}`, `Quokkazilla Returns: ${login}`].map((said, i) => {
    const title = `Quokkazilla.Returns.2023.720p.WEB-DL.x264-QZGRPSAID${i}`;
    return { title, size: Math.round((2 - i * 0.6) * GB), tag: `qzsaid${i}`, link: keyed(backend.addRefused(`qzsaid${i}`, title, 'no_video', said)) };
  }));
  films.push({ title: 'Quokkazilla.Returns.2023.720p.WEB-DL.x264-QZGRPBIGNZB', size: Math.round(0.3 * GB), tag: 'qzbig', link: `${oversizedNzb}/big.nzb?apikey=${key}` });
  films.push({ title: 'Quokkazilla.Returns.2023.720p.WEB-DL.x264-QZGRP300', size: Math.round(0.25 * GB), tag: 'qz300', link: `${code300}/gone.nzb?apikey=${key}` });
  films[3].link = keyed(backend.addMovie('qz3', films[3].title, bytes('qz3')));
  films[4].link = keyed(backend.addMovie('qz4', films[4].title, bytes('qz4')));
  const episodes = [{ title: 'Wombatron.Nights.S01E02.1080p.WEB-DL.x264-QZGRP', size: 2 * GB, tag: 'wn1' }, { title: 'Wombatron.Nights.S01E02.720p.WEB-DL.x264-QZGRP', size: GB, tag: 'wn2' }];
  for (const e of episodes) e.link = keyed(backend.addSeries(e.tag, e.title, [{ season: 1, episode: 2, media: bytes(e.tag) }]));
  indexer.offer([...films, ...episodes]);

  const user = await world.setupUser(VIEWER.username, VIEWER.password);
  let installKey = user.manifestKey;
  SECRETS['the install key'] = installKey;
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
    for (const page of ['status', 'indexers', 'usenet', 'biomes', 'playback', 'install', 'account', 'setup/connect', 'setup/biome', 'setup/try']) await ok(call(`/${page}`));
    const reads = JSON.parse(fs.readFileSync(ROUTES, 'utf8')).filter((r) => r.method === 'GET' && r.path.startsWith('/api/') && !r.path.includes(':'));
    assert.ok(reads.length > 10, `what the pages read: ${JSON.stringify(reads)}`);
    for (const { path } of reads) for (const p of [path, `${path}?fresh=1`]) assert.ok((await call(p)).status < 500, p);
  };
  /** What a home does: both titles opened, Pulse Hunt and every list entry played, every settings page opened, and
   *  requests that go wrong. */
  const anEvening = async () => {
    await ok(post('/api/status/clear-cache', {}));
    await ok(asked(`${base}/stremio/${installKey}/manifest.json`));
    for (const [type, id] of [['movie', FILM], ['series', `${SHOW}:1:2`]]) {
      const list = JSON.parse((await ok(call(`/stremio/${installKey}/stream/${type}/${id}.json`))).text).streams;
      assert.ok(list.length >= 3, `the list of ${id}: ${JSON.stringify(list).slice(0, 600)}`);
      for (const s of [list[0], list.at(-1), ...list.slice(1, -1)]) await play(s.url);
    }
    await everyPage();
    await call(`/stremio/${installKey}/stream/movie/%E0%A4%A.json?apikey=${SECRETS['the indexer key']}`);
    await call('/api/settings', { method: 'PUT', body: `{"apiKey":"${SECRETS['the indexer key']}", broken` });
    await post('/api/indexers/add', { name: 'Gone indexer', url: `${gone}/api`, apiKey: SECRETS['the indexer key'] });
    await post('/api/indexers/add', { name: 'Moved indexer', url: `${moved}/api`, apiKey: SECRETS['a typed redirect key'] });
    await post('/api/usenet/provider', { host: news.host, port: 9, useTLS: false, username: 'marked-news-user', password: SECRETS['the Usenet password'], connections: 4 });
    await post('/api/auth/login', { ...VIEWER, password: SECRETS['the Usenet password'] });
    await post('/api/auth/recovery', { proof: { kind: 'provider-password', value: 'typed-now' }, username: VIEWER.username, password: VIEWER.password });
    await ok(post('/api/auth/login', VIEWER));
    await refusals();
  };
  /** An address that is no web address, with a login and a key in it, and a file path that climbs out of its folder. */
  const refused = `ftp://viewer:${SECRETS['the password in a refused address']}@127.0.0.1/api?key=${SECRETS['the key in a refused address']}`;
  const refusals = async () => ({
    indexer: await post('/api/indexers/add', { name: 'Refused indexer', url: refused, apiKey: SECRETS['the indexer key'] }),
    path: await asked(`${base}/stremio/${installKey}/play/v?path=${encodeURIComponent('../../marked-path-word/film.mkv')}`),
  });
  const said = () => world.log().slice(from);
  let from = 0;
  const noSecret = (log) => {
    assert.deepEqual(log.split('\n').map((line) => [marksIn(line, SECRETS), line]).filter(([marks]) => marks.length), [], 'no key or password is in the log');
    const queries = log.split('\n').filter((l) => /[a-z]+:\/\/[^\s"']*\?[^\s"'*]/i.test(l) || /\/[\w.%-]+\?\w+=/.test(l));
    assert.deepEqual(queries, [], 'no web address keeps its query');
    for (const file of ['stats.json', 'dead-nzbs.json']) {
      const full = `${root}/config/${file}`;
      if (fs.existsSync(full)) {
        assert.deepEqual(marksIn(fs.readFileSync(full, 'utf8'), SECRETS), [], `no saved key or password is in config/${file}`);
      }
    }
    const nzbs = fs.readdirSync(`${root}/config/nzb-cache`);
    assert.ok(nzbs.length > 0, 'NZBs were kept');
    for (const file of nzbs) {
      assert.match(file, /^[0-9a-f]{64}\.nzb(\.\d+\.tmp)?$/);
      assert.deepEqual(marksIn(fs.readFileSync(`${root}/config/nzb-cache/${file}`, 'utf8'), SECRETS), [], 'no saved key or password is in a kept NZB');
    }
  };
  const noName = (log) => { for (const n of NAMES) assert.deepEqual(linesWith(log, n).slice(0, 12), [], `"${n}" is not in the log`); };

  await check('the indexer, the provider and the login are saved through the settings', async () => {
    await ok(post('/api/indexers/add', { name: 'Release indexer', url: indexer.url, apiKey: SECRETS['the indexer key'] }));
    await ok(post('/api/usenet/provider', { host: news.host, port: news.port, useTLS: false, username: 'marked-news-user', password: SECRETS['the Usenet password'], connections: 4 }));
  });

  await check('with Field Notes off, as it comes, an evening leaves no title, release name, username, key or address query in the log', async () => {
    assert.equal(JSON.parse((await call('/api/config')).text).detailedLog, false, 'off by default');
    await anEvening();
    assert.ok(fs.existsSync(`${root}/config/stats.json`) && fs.existsSync(`${root}/config/dead-nzbs.json`), 'stats.json and dead-nzbs.json were written');
    noSecret(said());
    noName(said());
  });

  await check('an NZB and an indexer answer past the largest size, an address that is no web address and a path that climbs out: skipped or refused, and none repeats a title, key, login or path', async () => {
    const start = world.log().length, mine = () => world.log().slice(start);
    const { indexer, path } = await refusals();
    { const said = JSON.parse(indexer.text); assert.match(said.error ?? said.message, /web address/i, indexer.text); }
    assert.equal(indexer.status, 400, indexer.text);
    assert.equal(path.status, 400);
    assert.equal(path.text, 'Bad path parameter');
    noSecret(mine());
    noName(mine());
    assert.match(world.log(), /larger than the limit \(32768 bytes\)/, 'the NZB past the limit was skipped, and the log says so');
    const answered = (await call(`/stremio/${installKey}/stream/movie/${FILM}.json`)).text;
    assert.ok(JSON.parse(answered).streams.length >= 3, 'the other releases are still listed');
    assert.ok(world.log().split('\n').some((l) => /Oversized indexer/.test(l)), 'the indexer past its limit is named in the log');
  });

  await check('the Reactor has the provider\'s login, and nobody else\'s words', async () => {
    const [p] = backend.configs.at(-1).providers;
    assert.deepEqual([p.username, p.password], ['marked-news-user', SECRETS['the Usenet password']]);
    const { 'the Usenet password': _login, ...others } = SECRETS;
    assert.deepEqual(marksIn(JSON.stringify([backend.configs, backend.starts()]), others), []);
    assert.ok(['qzsaid0', 'qzsaid1', 'qzsaid2'].every((tag) => backend.preparesFor(tag) > 0), 'each refusal that repeats a name or the login was met');
  });

  await check('and the log still says which indexer was asked and where each NZB came from', async () => {
    const steps = said().split('\n').filter((l) => l.startsWith('[KAIJU-STEP] ')).map((l) => JSON.parse(l.slice(13)));
    assert.ok(steps.some((s) => s.step === 'indexer_page' && s.source === 'Release indexer'), 'a page asked of the indexer, by its name');
    const hosts = [...said().matchAll(/Downloading NZB from indexer: (\S+)/g)].map((m) => new URL(m[1]).hostname);
    assert.ok(hosts.length > 0 && hosts.every((h) => h === '127.0.0.1'), `each NZB's site: ${hosts}`);
    // What a refusal said, whose words repeat the title and the key: the search's and a download's.
    const refused = said().split('\n').filter((l) => l.includes('🚧'));
    assert.ok(refused.some((l) => /Repeating indexer answered a search request with status 200, error 900, "Nothing here for /.test(l)), refused.join('\n'));
    assert.ok(refused.some((l) => /Release indexer answered a grab request with status 200, error 300, "No such item for /.test(l)), refused.join('\n'));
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

  await check('a replaced install link: the new key stays out of the log at once, the old one too, through a restart', async () => {
    const was = installKey;
    const renewed = JSON.parse((await ok(post(`/api/profiles/${was}/new-link`, {}))).text);
    assert.notEqual(renewed.key, was);
    installKey = renewed.key;
    SECRETS['the new install key'] = installKey;
    SAVED['the old install key'] = was;
    from = world.log().length;
    await anEvening();
    noSecret(said());
    await world.restart();
    from = world.log().length;
    await anEvening();
    // The old key opens nothing, and no answer or link after the change repeats it, even as it refuses it.
    for (const path of [`/stremio/${was}/manifest.json`, `/stremio/${was}/stream/movie/${FILM}.json`, `/stremio/${was}/play/v?path=a/b.mkv`]) {
      const r = await asked(base + path);
      assert.ok(r.status >= 400, `${path} answers ${r.status}`);
    }
    noSecret(said());
    assert.ok(world.log().includes('profile-'), 'the log still names the profile by its short mark');
  });

  await check('after Clear history no title is in the plays\' answer or in its file, through a restart too', async () => {
    const file = root + '/config/plays.json';
    const shown = async () => JSON.parse((await ok(call('/api/status'))).text);
    const before = await shown();
    assert.ok(before.plays.length > 0 && fs.readFileSync(file, 'utf8').toLowerCase().includes('quokkazilla'), 'plays were saved, with their titles');
    await ok(post('/api/status/clear-history', {}));
    for (const again of [false, true]) {
      if (again) await world.restart();
      const { plays, today } = await shown();
      assert.deepEqual(plays, []);
      assert.equal(JSON.stringify(today).match(/quokkazilla|wombatron|qzgrp/i), null, 'no title in Today');
      const saved = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      for (const n of NAMES) assert.ok(!saved.toLowerCase().includes(n.toLowerCase()), `"${n}" is not in the saved plays`);
    }
    assert.deepEqual(marksIn((await call('/api/status')).text, SAVED), []);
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
