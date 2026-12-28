// The settings never answer with a saved key or password, only whether one is saved; and a saved one is used only at the
// address it was saved for. Every /api route is asked, from the running server's own list of routes
// (ui-world/route-list.mjs): a route that reads is asked by itself, and one that changes something needs its requests in
// `CHANGES` below, so a new route can't be forgotten. The real Codename: Kaiju server on the UI world, over HTTP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY, TVDB_SUBSCRIBER, USENET_LOGIN } from './ui-world/world.mjs';
import { answerText, marksIn } from './ui-world/leaks.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-SAVED-SECRETS-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A fake Newznab indexer that repeats the key it was sent when it refuses it'], results: [] };
const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const servers = [];
/** A Newznab indexer whose right key is `key`. Its refusal quotes the key it was sent. `asked` holds each key it got. */
async function indexer(key) {
  const asked = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const sent = u.searchParams.get('apikey');
    asked.push(sent);
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    if (sent !== key) return res.end(`<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Incorrect user credentials (${sent})"/>`);
    res.end(u.searchParams.get('t') === 'caps'
      ? '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,imdbid,season,ep"/></searching></caps>'
      : '<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="0" offset="0"/></channel></rss>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}/api`, host: `127.0.0.1:${server.address().port}`, asked };
}

/** Every saved secret of this world, each a word found nowhere else. */
const SECRET = {
  answering: 'marked-answering-indexer-key', refused: 'marked-refused-indexer-key', inAddress: 'marked-indexer-address-password',
  inQuery: 'marked-indexer-address-key', proxy: 'marked-proxy-password', builtIn: 'marked-old-altmount-password',
  distributor: 'marked-old-distributor-password', tmdb: TMDB_KEY, tvdb: TVDB_SUBSCRIBER.key, tvdbPin: TVDB_SUBSCRIBER.pin,
  usenet: USENET_LOGIN.password, added: 'marked-added-indexer-key', altmount: 'marked-old-altmount-key',
};
/** A Biome's answers, all right ones. */
const PICKS = { screenSharpness: '4k', screenColor: 'dv', languages: [['en']], foreign: 'original', dubs: false, sharpness: [], source: [], service: [], color: [], extras: [], maxGbPerHour: null,
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false }, holdOn: 'best' };
/** This computer's address at home, where the server reaches itself. */
const HOME = 'http://192.168.1.20:1337';
const ROUTES = root + '/routes.json';
const CAPS = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] };
const onDisk = () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8'));

let world;
try {
  const good = await indexer(SECRET.answering), refusing = await indexer('another-key'), elsewhere = await indexer(SECRET.answering), added = await indexer(SECRET.added);
  const indexers = [
    { name: 'Answering', url: good.url, apiKey: SECRET.answering, enabled: true, caps: CAPS },
    { name: 'Refusing', url: refusing.url, apiKey: SECRET.refused, enabled: true, caps: CAPS },
    { name: 'Login in its address', url: `http://viewer:${SECRET.inAddress}@${refusing.host}/api`, apiKey: SECRET.refused, enabled: true, caps: CAPS },
    { name: 'Key in its address', url: `${good.url}?key=${SECRET.inQuery}`, apiKey: SECRET.answering, enabled: true, caps: CAPS },
  ];
  const PROXY = `http://viewer:${SECRET.proxy}@10.0.0.2:8888`;
  world = await createUiWorld({
    root, selfAliases: [HOME], env: { NODE_OPTIONS: `--import ${root}/ui-world/route-list.mjs`, KAIJU_TEST_ROUTE_LIST: ROUTES },
    config: {
      indexers, proxyMode: 'http', proxyUrl: PROXY,
      searchConfig: { tmdbApiKey: TMDB_KEY, tvdbApiKey: TVDB_SUBSCRIBER.key, tvdbPin: TVDB_SUBSCRIBER.pin },
      // What an older Version saved for AltMount.
      altmountUrl: 'http://10.0.0.3:8080', altmountApiKey: SECRET.altmount,
      altmountBuiltIn: { username: 'codename-kaiju', password: SECRET.builtIn },
      distributor: { altmountLogin: { username: 'altmount', password: SECRET.distributor } },
    },
  });
  const { base, usenet, backend } = world;
  const user = await world.setupUser();
  await world.setUpBiome(user);
  let token = user.token;
  /** One request; its answer holds no saved secret, in any way one is written. */
  const ask = async (method, path, json) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: json === undefined ? undefined : JSON.stringify(json) });
    const text = await r.text();
    assert.deepEqual(marksIn(answerText(r, text), SECRET), [], `${method} ${path} answers with what is saved: ${text.slice(0, 600)}`);
    let body; try { body = JSON.parse(text); } catch { /* not JSON */ }
    if (typeof body?.token === 'string') token = body.token;
    return { status: r.status, json: body };
  };
  const post = (path, json = {}) => ask('POST', path, json);
  const provider = { host: usenet.host, port: usenet.port, useTLS: false, username: USENET_LOGIN.username, connections: 10 };
  assert.equal((await post('/api/usenet/provider', { ...provider, password: USENET_LOGIN.password })).status, 200);

  const at = (name) => `/api/indexers/${encodeURIComponent(name)}`;
  const { username, password } = user;
  let undo, profile;
  /** What each route that changes something is asked: [its answer's status, the body, the path when it has a name in it].
   *  A route that answers in several ways is asked in several. A body can be made when it is asked. */
  const CHANGES = {
    'POST /api/indexers': [[201, { name: 'Seeded', url: added.url, apiKey: SECRET.added }], [400, { name: 'Seeded', url: added.url, apiKey: SECRET.added }], [400, {}]],
    'POST /api/indexers/add': [[200, { name: 'Added', url: added.url, apiKey: SECRET.added }], [422, { name: 'Wrong', url: refusing.url, apiKey: 'typed-now' }], [400, {}]],
    'POST /api/indexers/:name/update': [[422, { apiKey: 'typed-now' }, at('Refusing') + '/update'], [200, { apiKey: SECRET.answering }, at('Answering') + '/update'], [400, {}, at('Answering') + '/update']],
    'POST /api/indexers/:name/switch': [[200, { on: false }, at('Added') + '/switch'], [400, {}, at('Added') + '/switch'], [404, { on: true }, at('Nobody') + '/switch']],
    'POST /api/indexers/:name/backup': [[200, { on: true }, at('Added') + '/backup']],
    'POST /api/indexers/:name/remove': [[200, {}, at('Login in its address') + '/remove', (j) => { undo = j.undo; }]],
    'POST /api/indexers/restore': [[200, () => ({ undo })], [410, { undo: 'nothing' }]],
    'PUT /api/settings': [[200, { play: { whenToResolve: 'on-tile-selection' } }], [400, { play: { whenToResolve: 'never' } }]],
    'PUT /api/distributor-settings': [[200, {}]],
    'DELETE /api/distributor-settings': [[200]],
    'POST /api/usenet/provider': [[200, provider], [422, { ...provider, password: 'typed-now' }], [400, {}]],
    'POST /api/setup/try': [[200, {}]],
    'POST /api/setup/finish': [[200, {}]],
    'POST /api/profiles': [[200, { name: 'Bedroom' }, undefined, (j) => { profile = j.key ?? j.id; }]],
    'PUT /api/profiles/:key/picks': [[400, { picks: {} }, () => `/api/profiles/${profile}/picks`], [200, { picks: PICKS }, () => `/api/profiles/${profile}/picks`]],
    'PATCH /api/profiles/:key': [[200, { name: 'Den' }, () => `/api/profiles/${profile}`]],
    'POST /api/profiles/:key/new-link': [[404, undefined, '/api/profiles/nobody/new-link'], [200, undefined, () => `/api/profiles/${profile}/new-link`, (j) => { profile = j.key; }]],
    'DELETE /api/profiles/:key': [[200, undefined, () => `/api/profiles/${profile}`]],
    'POST /api/install/address': [[200, { address: HOME }], [400, { address: '' }]],
    'POST /api/version/update': [[400, {}]],
    'POST /api/version/go-back': [[400, {}]],
    'POST /api/version/close': [[200, {}]],
    'POST /api/version/not-now': [[400, {}]],
    'POST /api/lookups/tmdb': [[422, { key: 'typed-now' }], [200, { key: TMDB_KEY }]],
    'POST /api/lookups/tvdb': [[422, { key: 'typed-now' }], [200, { key: TVDB_SUBSCRIBER.key, pin: TVDB_SUBSCRIBER.pin }]],
    'POST /api/status/clear-cache': [[200, {}]],
    'POST /api/status/clear-history': [[200, {}]],
    'POST /api/addresses': [[400, { address: '' }]],
    'POST /api/addresses/remove': [[200, { address: 'nothing' }]],
    'POST /api/auth/setup': [[403, { username, password }]],
    'POST /api/auth/login': [[200, { username, password }], [401, { username, password: 'typed-now' }]],
    'POST /api/auth/recovery/code': [[200, {}]],
    'POST /api/auth/recovery': [[200, { proof: { kind: 'provider-password', value: USENET_LOGIN.password } }], [403, { proof: { kind: 'provider-password', value: 'typed-now' } }]],
    'POST /api/account/login': [[200, { username, currentPassword: password }], [403, { username, currentPassword: 'typed-now' }]],
  };

  const routes = JSON.parse(fs.readFileSync(ROUTES, 'utf8')).filter((r) => /^\/api(\/|$)/.test(r.path));
  const reads = routes.filter((r) => r.method === 'GET');
  const nameOf = (r) => `${r.method} ${r.path}`;
  const readAll = async () => {
    const wrong = [];
    for (const { path } of reads) {
      assert.ok(!path.includes(':'), `GET ${path} needs a name in its address: ask it here`);
      for (const p of [path, `${path}?fresh=1`]) await ask('GET', p).catch((e) => wrong.push(e.message));
    }
    assert.deepEqual(wrong, []);
  };

  await check('every /api route is in this suite: one that reads by itself, one that changes something with its requests', async () => {
    for (const known of ['GET /api/indexers', 'GET /api/indexers/table', 'GET /api/usenet/provider', 'GET /api/setup/try', 'POST /api/indexers/:name/update']) {
      assert.ok(routes.some((r) => nameOf(r) === known), `${known} is in the server's list: ${routes.map(nameOf).join(', ')}`);
    }
    assert.deepEqual(routes.filter((r) => r.method !== 'GET' && !CHANGES[nameOf(r)]).map(nameOf), [], 'a new route: say in CHANGES what it is asked');
    // No page called these: the old POST save (a page saves with PUT), the Distributor reset's alias (DELETE) and the old Backend test.
    for (const gone of ['POST /api/settings', 'POST /api/distributor-settings/reset', 'POST /api/play/test']) {
      assert.ok(!routes.some((r) => nameOf(r) === gone), `${gone} is gone`);
    }
  });

  await check('no route that reads answers with a saved key or password', readAll);

  await check('no route that changes something answers with one, when it works and when it refuses', async () => {
    const wrong = [];
    for (const [name, asks] of Object.entries(CHANGES)) {
      if (!routes.some((r) => nameOf(r) === name)) continue;
      const [method, path] = name.split(' ');
      const made = (v) => (typeof v === 'function' ? v() : v);
      for (const [status, json, p, then] of asks) {
        try {
          const r = await ask(method, made(p) ?? path, made(json));
          assert.equal(r.status, status, `${name} ${JSON.stringify(r.json)}`);
          then?.(r.json);
        } catch (e) { wrong.push(e.message); }
      }
    }
    assert.deepEqual(wrong, []);
  });

  await check('nor does one that reads, after all of that', readAll);

  await check('the pages are told that a key or password is saved', async () => {
    const { json: list } = await ask('GET', '/api/indexers');
    assert.deepEqual(list.map((i) => [i.name, i.hasKey]), ['Answering', 'Refusing', 'Login in its address', 'Key in its address', 'Seeded', 'Added'].map((n) => [n, true]));
    const { json: table } = await ask('GET', '/api/indexers/table');
    assert.equal(table.indexers.find((i) => i.name === 'Login in its address').url, refusing.url, 'the address without its login');
    assert.equal(table.indexers.find((i) => i.name === 'Key in its address').url, good.url, 'the address without its key');
    assert.equal(table.proxy, undefined, 'the indexer proxy is gone');
    assert.equal((await ask('GET', '/api/usenet/provider')).json.provider.hasPassword, true);
    assert.deepEqual((await ask('GET', '/api/lookups')).json, { tmdb: { saved: true }, tvdb: { saved: true, hasPin: true } });
  });

  /** Refused in words that `said` matches, with nothing saved. */
  const refused = async (path, json, said) => {
    const before = onDisk();
    const r = await post(path, json);
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match(r.json.message, said);
    assert.deepEqual(onDisk(), before, 'nothing is saved');
  };

  await check('an indexer\'s new address asks for its key again: without it the save is refused and the address is not asked', async () => {
    const path = at('Answering') + '/update';
    for (const url of [elsewhere.url, good.url + '/v2', good.url.replace('127.0.0.1', 'localhost')]) {
      for (const apiKey of [undefined, '', '  ']) await refused(path, { url, apiKey }, /Paste the API key too/);
    }
    assert.deepEqual(elsewhere.asked, []);
    assert.equal((await post(path, { url: elsewhere.url, apiKey: SECRET.answering })).status, 200, 'with its key it is saved');
    assert.equal((await post(path, { url: good.url, apiKey: SECRET.answering })).status, 200);
  });

  await check('an indexer\'s new key is saved beside its address as it was, when the page sends the address it was shown', async () => {
    const path = at('Key in its address') + '/update';
    for (const url of [good.url, good.url + '/', undefined]) assert.equal((await post(path, { url, apiKey: SECRET.answering })).status, 200);
    assert.equal(onDisk().indexers.find((i) => i.name === 'Key in its address').url, `${good.url}?key=${SECRET.inQuery}`);
  });

  await check('the provider\'s new server or port asks for its password again: without it nothing is sent there', async () => {
    const before = usenet.logins.length;
    await refused('/api/usenet/provider', { ...provider, host: 'localhost' }, /Enter the password/);
    await refused('/api/usenet/provider', { ...provider, port: Number(new URL(elsewhere.url).port) }, /Enter the password/);
    assert.equal(usenet.logins.length, before);
    assert.equal((await post('/api/usenet/provider', { ...provider, connections: 12 })).status, 200, 'another setting keeps it');
    assert.deepEqual([world.savedProviders()[0].password, world.savedProviders()[0].connections], [USENET_LOGIN.password, 12]);
  });

  await check('after all those saves every key and password is still saved as it was', async () => {
    const c = onDisk();
    const saved = Object.fromEntries(c.indexers.map((i) => [i.name, [i.url, i.apiKey]]));
    assert.deepEqual(saved, { ...Object.fromEntries(indexers.map((i) => [i.name, [i.url, i.apiKey]])), Seeded: [added.url, SECRET.added], Added: [added.url, SECRET.added] });
    assert.deepEqual([c.proxyMode, c.proxyUrl], [undefined, undefined], 'the indexer proxy, removed: its saved address went at startup');
    assert.ok(!JSON.stringify(c).includes(SECRET.proxy), 'its password with it');
    assert.deepEqual(c.searchConfig, { tmdbApiKey: TMDB_KEY, tvdbApiKey: TVDB_SUBSCRIBER.key, tvdbPin: TVDB_SUBSCRIBER.pin });
    assert.equal(world.savedProviders()[0].password, USENET_LOGIN.password);
    // What an older Version saved for AltMount: its key and login stay for that Version, the Distributor's login to it is gone.
    assert.deepEqual([c.altmountApiKey, c.altmountBuiltIn.password], [SECRET.altmount, SECRET.builtIn]);
    assert.ok(!JSON.stringify(c).includes(SECRET.distributor), 'the login the Distributor had for AltMount went at startup');
  });

  await check('the Reactor is given the provider\'s login and no other saved word, and none on its command line', async () => {
    const { password: given, ...rest } = backend.configs.at(-1).providers[0];
    assert.deepEqual([given, rest.host, rest.port, rest.username], [USENET_LOGIN.password, usenet.host, usenet.port, USENET_LOGIN.username], 'the login it needs, in its place');
    const { usenet: _login, ...others } = SECRET;
    for (const c of backend.configs) {
      assert.equal(c.providers.length, 1);
      assert.deepEqual(marksIn(JSON.stringify(c), others), [], 'nothing else that is saved');
      assert.deepEqual(marksIn(JSON.stringify({ ...c, providers: c.providers.map((p) => ({ ...p, password: '' })) }), SECRET), [], 'the login nowhere else');
    }
    assert.ok(backend.starts().length > 0, 'the server started it');
    assert.deepEqual(marksIn(JSON.stringify(backend.starts()), SECRET), [], 'every user of the computer can read a command line');
  });

  await check('a Reactor that refuses its settings and repeats the login in its words: neither the answer nor the log does', async () => {
    const from = world.log().length;
    backend.refuseConfigs(`provider "${USENET_LOGIN.username}" with password "${USENET_LOGIN.password}" was refused`);
    try {
      const r = await post('/api/usenet/provider', { ...provider, connections: 14 }); // `post` reads the answer for every saved word
      assert.match(JSON.stringify(r.json), /was refused/, 'the refusal is passed on');
    } finally { backend.refuseConfigs(undefined); }
    const said = world.log().slice(from).split('\n').filter((line) => /was refused/.test(line));
    assert.ok(said.length > 0, 'the log says it');
    assert.deepEqual(said.filter((line) => marksIn(line, SECRET).length), []);
    assert.equal((await post('/api/usenet/provider', { ...provider, connections: 12 })).status, 200);
  });

  await check('and the log of all that was asked holds none, nor the login\'s password', async () => {
    const marked = { ...SECRET, login: password };
    assert.deepEqual(world.log().split('\n').filter((line) => marksIn(line, marked).length), []);
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
  await world?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
