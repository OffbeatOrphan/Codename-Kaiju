// The settings always need a login. A copy of Codename: Kaiju set up with no sign-in by an older Version, updated: its
// users.json and config.json are written as that Version leaves them, then the real server (ui-world/world.mjs) starts
// over them with its fakes on loopback. Until a login is made its Players go on (the add-on, the list, a play, through
// each profile's link) and the settings stay closed; the first login made is that same user's, so its profiles, links
// and settings are kept, and an older Version started over the same folder signs in with it.
// The page's side is ui-login.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';
import { assertBytes } from './parity/bytes.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-LOGIN-NEEDED-001',
  boundaries: [...UI_WORLD_BOUNDARIES.slice(0, 2), 'A fake Newznab indexer offering one film, and a fake Cinemeta naming it',
    'A browser or Player: plain HTTP requests'], results: [] };
let failed = false;
const step = async (id, fn) => {
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};

const FILM = 'tt6718170';
const NAME = 'The.Super.Mario.Bros.Movie.2023';
const SOURCES = [
  { tag: 'lnuhd', title: `${NAME}.2160p.UHD.BluRay.x265-LNUHD`, size: 30 * 1024 ** 3 },
  { tag: 'lnfhd', title: `${NAME}.1080p.BluRay.x264-LNFHD`, size: 12 * 1024 ** 3 },
];
const media = (tag) => Buffer.from(`synthetic login-needed bytes ${tag}`);
const ROUTES = root + '/routes.json';

// As the Version before writes them: setup's "No sign-in", and a Device profile added.
const LINK = '11111111-1111-4111-8111-111111111111', TV_LINK = '22222222-2222-4222-8222-222222222222';
const TV = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '4k': false } } };
const OLD_USER = { id: 'synthetic-user', username: '', passwordHash: '', createdAt: '2026-11-01T00:00:00.000Z', manifests: [
  { id: LINK, name: 'King of the Kaiju', createdAt: '2026-11-01T00:00:00.000Z' },
  { id: TV_LINK, name: 'Mom\'s TV', createdAt: '2026-11-02T00:00:00.000Z', filters: TV, note: 'The bedroom' },
] };
const USERS_FILE = root + '/config/users.json', CONFIG = root + '/config/config.json';
const users = () => JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
/** A user's profiles without what a Player's visit notes on them. */
const profilesIn = (data) => data.users[0].manifests.map(({ lastUsedAt, playerAddress, ...m }) => m);

let world;
try {
  const indexer = await createReleaseIndexer(listen);
  const cinemeta = await createFakeCinemeta(listen, JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/movie-tt7286456.json`, 'utf8')));
  cinemeta.add(FILM, { name: 'The Super Mario Bros. Movie', year: '2023' });
  const env = { NODE_OPTIONS: `--import ${root}/ui-world/route-list.mjs`, KAIJU_TEST_ROUTE_LIST: ROUTES, CODENAME_KAIJU_VERSION: '9.9.9' };
  const start = (oldUsers) => {
    fs.mkdirSync(root + '/config', { recursive: true });
    fs.writeFileSync(USERS_FILE, JSON.stringify(oldUsers, null, 2));
    return createUiWorld({ root, env,
      config: { indexers: [{ name: 'Release indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true,
        caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }], entryStyle: 'compact' },
      redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url } });
  };
  world = await start({ jwtSecret: 'synthetic-jwt-secret', users: [OLD_USER], signIn: false, deviceProfiles: true });
  const { base, backend, news } = world;
  backend.useNews(news);
  indexer.offer(SOURCES.map((s) => ({ ...s, link: backend.addMovie(s.tag, s.title, media(s.tag)) })));
  const call = async (path, { method = 'GET', body, token, headers = {} } = {}) => {
    const r = await fetch(base + path, { method, body: body && JSON.stringify(body),
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, json };
  };
  const post = (path, body, more) => call(path, { method: 'POST', body, ...more });
  /** A Player's evening through a link: the add-on, the list and its Play entry, which must give `tag`'s video. */
  const plays = async (link, tag) => {
    assert.equal((await call(`${link}/manifest.json`)).status, 200, link);
    const list = await call(`${link}/stream/movie/${FILM}.json`);
    assert.equal(list.status, 200, list.text);
    const r = await fetch(list.json.streams[0].url);
    assert.equal(r.status, 200, `the Play entry of ${link}`);
    assertBytes(Buffer.from(await r.arrayBuffer()), media(tag), `${link} plays ${tag}`);
  };
  const everyLinkPlays = async () => {
    for (const prefix of ['/stremio', '']) {
      await plays(`${prefix}/${LINK}`, 'lnuhd');
      await plays(`${prefix}/${TV_LINK}`, 'lnfhd');
    }
  };
  const LOGIN = { username: 'someone', password: 'synthetic-login-1' };

  await step('updated with no sign-in: every install link still lists and plays before a login exists', async () => {
    await everyLinkPlays();
  });

  await step('the settings say a login is needed, and no route of them answers until it is made', async () => {
    const status = await call('/api/auth/status');
    assert.deepEqual([status.status, status.json], [200, { status: 'login_needed' }]);
    const open = ['GET /api/auth/status', 'POST /api/auth/setup', 'GET /api/auth/recovery'];
    const routes = JSON.parse(fs.readFileSync(ROUTES, 'utf8')).filter((r) => /^\/api(\/|$)/.test(r.path) && !open.includes(`${r.method} ${r.path}`))
      .map((r) => ({ ...r, path: r.path.replace(':name', 'Release%20indexer').replace(/:\w+\??/g, TV_LINK) }));
    assert.ok(routes.length > 40, `${routes.length} routes`);
    const before = [fs.readFileSync(CONFIG, 'utf8'), profilesIn(users())];
    for (const { method, path } of routes) {
      const r = await call(path, { method, body: method === 'GET' ? undefined : { on: true, ...LOGIN } });
      assert.ok(!r.text.includes(LINK), `${method} ${path} names an install link`);
      // A page left open across the update asks this to see that another Version runs; /health says that number to anyone too.
      if (`${method} ${path}` === 'GET /api/version') assert.deepEqual([r.status, r.json], [200, { running: '9.9.9' }]);
      else assert.ok([401, 409].includes(r.status), `${method} ${path}: ${r.status} ${r.text.slice(0, 200)}`);
      if (r.status !== 200) assert.match(r.json.error, /has no login yet/, `${method} ${path}`);
    }
    assert.deepEqual([fs.readFileSync(CONFIG, 'utf8'), profilesIn(users())], before);
  });

  await step('another website can\'t make the login, nor can a login with no name, a short password or none at all', async () => {
    for (const headers of [{ Origin: 'http://website.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      assert.equal((await post('/api/auth/setup', LOGIN, { headers })).status, 403);
    }
    for (const body of [{}, { noSignIn: true }, { username: ' ', password: LOGIN.password }, { username: LOGIN.username, password: '123456789' }, { username: ['a'], password: 1234567890 }]) {
      const r = await post('/api/auth/setup', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.ok(r.json.error, 'said in words');
    }
    assert.equal((await call('/api/auth/status')).json.status, 'login_needed');
  });

  await step('RESET_PASSWORD in the environment is ignored and makes no login', async () => {
    env.RESET_PASSWORD = LOGIN.password;
    await world.restart();
    delete env.RESET_PASSWORD;
    assert.equal((await call('/api/auth/status')).json.status, 'login_needed');
    assert.deepEqual([users().signIn, users().users[0].passwordHash], [false, '']);
    await world.restart();
  });

  await step('a login that can\'t be saved says so and is not made', async () => {
    fs.chmodSync(root + '/config', 0o555); // a read-only config folder
    try {
      const r = await post('/api/auth/setup', LOGIN);
      assert.equal(r.status, 500, r.text);
      assert.match(r.json.error, /could not save the login/);
    } finally {
      fs.chmodSync(root + '/config', 0o755);
    }
    assert.equal((await call('/api/auth/status')).json.status, 'login_needed');
  });

  let token;
  await step('the first login made is that same user\'s: only one is made, and its settings, profiles and links are kept', async () => {
    const config = fs.readFileSync(CONFIG, 'utf8');
    const tries = await Promise.all(['someone', 'another'].map((username) => post('/api/auth/setup', { username, password: LOGIN.password })));
    assert.deepEqual(tries.map((r) => r.status).sort(), [200, 403], 'the first one there makes it');
    const made = tries.find((r) => r.status === 200).json;
    LOGIN.username = made.username;
    assert.match(made.recoveryKey, /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/);
    token = made.token;
    assert.equal((await post('/api/auth/setup', { username: 'third', password: LOGIN.password })).status, 403);
    assert.equal((await call('/api/config')).status, 401, 'still closed without it');
    assert.equal((await call('/api/config', { token })).json.entryStyle, 'compact');
    assert.deepEqual((await call('/api/profiles', { token })).json.map((p) => [p.key, p.name, p.default, p.note]),
      [[LINK, 'King of the Kaiju', true, undefined], [TV_LINK, 'Mom\'s TV', false, 'The bedroom']]);
    assert.deepEqual((await call('/api/profiles', { token })).json[1].filters, TV);
    assert.equal(fs.readFileSync(CONFIG, 'utf8'), config, 'config.json is untouched');
    await everyLinkPlays();
  });

  await step('the users file is one an older Version signs in with: the same user and links, the login, and sign-in on', async () => {
    const data = users(), user = data.users[0];
    assert.equal(data.users.length, 1);
    assert.deepEqual([data.signIn, data.jwtSecret, data.deviceProfiles], [true, 'synthetic-jwt-secret', true]);
    assert.deepEqual([user.id, user.username, user.createdAt], [OLD_USER.id, LOGIN.username, OLD_USER.createdAt]);
    assert.match(user.passwordHash, /^\$2/);
    assert.match(user.recoveryKeyHash, /^\$2/);
    assert.deepEqual(profilesIn(data), OLD_USER.manifests);
  });

  await step('after a restart the login is still needed and signs in; RESET_PASSWORD is ignored and sign-in can\'t be turned off', async () => {
    env.RESET_PASSWORD = `${LOGIN.username}:ignored-reset-password`;
    await world.restart();
    delete env.RESET_PASSWORD;
    assert.equal((await call('/api/config')).status, 401);
    assert.equal((await post('/api/auth/login', { username: LOGIN.username, password: 'ignored-reset-password' })).status, 401);
    const signed = await post('/api/auth/login', LOGIN);
    assert.equal(signed.status, 200, signed.text);
    assert.equal((await call('/api/auth/status', { token })).json.status, 'authenticated', 'the session made with the login goes on');
    const before = fs.readFileSync(USERS_FILE, 'utf8');
    assert.equal((await post('/api/account/sign-in', { on: false, currentPassword: LOGIN.password }, { token })).status, 404);
    assert.deepEqual([users().signIn, users().users[0].passwordHash], [true, JSON.parse(before).users[0].passwordHash]);
    assert.equal((await call('/api/config')).status, 401);
    await everyLinkPlays();
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop().catch(() => {});
  servers.forEach((s) => { s.closeAllConnections?.(); s.close(); });
}
if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
