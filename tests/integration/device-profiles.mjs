// Device profiles through the real server: each install link's own list. The real Codename: Kaiju
// server (ui-world/world.mjs) with its fakes on loopback, plus a Newznab indexer offering one film in 4K, 1080p and 720p
// and a fake Cinemeta naming it. A Player is a plain HTTP client asking the stream list through a profile's link and
// pressing its entries, as Stremio does:
//  - the default profile ("King of the Kaiju") keeps today's settings, 4K first; a profile made through the settings API starts
//    from Codename: Kaiju's defaults with its own link, and one with 4K hidden gets no 4K, from the same search;
//  - Pulse Hunt through that profile's link plays a 1080p Source; a clicked entry that fails hunts on down that
//    profile's list only;
//  - a profile added with no name gets a kaiju name from the list that no other profile has, the page can ask for one
//    first, and past the 25 a sequel of one, never a number;
//  - a profile is renamed (the default too, which stays the default) and keeps a note; Delete makes its link stop
//    working and the default can't be deleted;
//  - today's link, unchanged, is the default profile "King of the Kaiju" after the upgrade, on the old routes without
//    /stremio/ too.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const report = {
  id: 'INT-DEVICE-PROFILES-001',
  boundaries: [...UI_WORLD_BOUNDARIES.slice(0, 2), 'A fake Newznab indexer offering one film in 4K, 1080p and 720p, and a fake Cinemeta naming it',
    'A Player: plain HTTP requests to a profile\'s install link'],
  results: [],
};

let failed = false;
const step = async (id, fn) => {
  const started = Date.now();
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

/** Wait (20 s at most) until `test` holds. */
const until = async (test, what) => {
  const deadline = Date.now() + 20_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`${what} not within 20 s`);
    await new Promise((r) => setTimeout(r, 25));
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
/** Another title, the Cinemeta fixture's. */
const OTHER_FILM = 'tt7286456';
const GB = 1024 ** 3;
const NAME = 'The.Super.Mario.Bros.Movie.2023';
// The film's Sources, by tag. Sizes go down the list, so each resolution's biggest comes first within it.
const SOURCES = [
  { tag: 'dpuhd', title: `${NAME}.2160p.UHD.BluRay.x265-DPUHD`, size: 30 * GB },
  { tag: 'dpfhdone', title: `${NAME}.1080p.BluRay.x264-DPFHDONE`, size: 12 * GB },
  { tag: 'dpfhdtwo', title: `${NAME}.1080p.WEB-DL.x264-DPFHDTWO`, size: 6 * GB },
  { tag: 'dphd', title: `${NAME}.720p.WEB-DL.x264-DPHD`, size: 2 * GB },
];
/** Codename: Kaiju's own defaults for the three Results settings: every resolution shown, resolution first, no limit. */
const DEFAULTS = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} } };
/** Mom's TV: 4K and 1440p left out, so 1080p is on top. */
const TV = { sortOrder: DEFAULTS.sortOrder, enabledPriorities: { resolution: { '4k': false, '1440p': false } } };

/** The 25 kaiju names a profile added with no name is given, in the owner's order. */
const KAIJU_NAMES = ['Shimagon', 'Funagon', 'Kirigon', 'Buchira', 'Hoshira', 'Inkora', 'Kemora', 'Yamirax', 'Kurerax',
  'Sunarax', 'Terulon', 'Nemulon', 'Utalon', 'Sawagar', 'Numagar', 'Tokagar', 'Akadax', 'Hebidax', 'Mizudax', 'Gorotor',
  'Mushitor', 'Hanetor', 'Kazemos', 'Otomos', 'Soramos'];

/** A list entry's Source, by the tile envelope its link carries (the Play entry has none). */
const sourceOf = (stream) => {
  const t = new URL(stream.url).searchParams.get('t');
  return JSON.parse(Buffer.from(t, 'base64url').toString()).title;
};
const tagOf = (title) => SOURCES.find((s) => s.title === title)?.tag;

let world;
try {
  const indexer = await createReleaseIndexer(listen);
  const cinemeta = await createFakeCinemeta(listen, JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/movie-tt7286456.json`, 'utf8')));
  cinemeta.add(FILM, { name: 'The Super Mario Bros. Movie', year: '2023' });
  world = await createUiWorld({
    root,
    config: {
      indexers: [{ name: 'Release indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true,
        caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }],
      filters: DEFAULTS,
    },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
  });
  const { base, backend, news } = world;
  backend.useNews(news);
  // Every Source plays (its articles are all on the fake news server, AltMount takes it), so the list alone decides.
  const media = (tag) => Buffer.from(`synthetic device-profile bytes ${tag}`);
  const offered = SOURCES.map((s) => ({ ...s, link: backend.addMovie(s.tag, s.title, media(s.tag)) }));
  indexer.offer(offered);

  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  /** The stream list a Player gets through a link (`prefix` '/stremio' or '' for the old routes). */
  const list = async (key, prefix = '/stremio') => {
    const r = await fetch(`${base}${prefix}/${key}/stream/movie/${FILM}.json`);
    assert.equal(r.status, 200, `the list through ${prefix}/${key}`);
    return (await r.json()).streams;
  };
  /** The list's entries, by Source tag, top first (the Play entry left out). */
  const tagsOf = (streams) => streams.slice(1).map((s) => tagOf(sourceOf(s)));

  let tv;
  await step('a new profile starts from Codename: Kaiju\'s defaults with its own link; with 4K hidden its list has no 4K and 1080p on top, the default\'s 4K first, from the same search', async () => {
    const made = await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Mom\'s TV' }) });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    tv = made.json;
    assert.equal(tv.name, 'Mom\'s TV');
    assert.equal(tv.default, false);
    assert.deepEqual(tv.filters, DEFAULTS, 'a new profile starts from the defaults');
    assert.notEqual(tv.key, user.manifestKey, 'its own link');
    const saved = await api(`/api/profiles/${tv.key}`, { method: 'PUT', body: JSON.stringify({ filters: TV }) });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual(saved.json.filters, TV);
    // A save with no settings is refused in words, the default's as any other's, and changes nothing.
    for (const key of [user.manifestKey, tv.key]) {
      const none = await api(`/api/profiles/${key}`, { method: 'PUT', body: JSON.stringify({}) });
      assert.equal(none.status, 400, `${key === tv.key ? 'the TV' : 'the default'}: ${JSON.stringify(none.json)}`);
      assert.equal(none.json.error, 'The Results settings are missing.');
    }

    // Each list's Ambush prepares its top Source; the imports are held, so both are still under way below.
    backend.slowImports('dpfhdone', 60_000);
    backend.slowImports('dpuhd', 60_000);
    const tvList = tagsOf(await list(tv.key));
    assert.deepEqual(tvList, ['dpfhdone', 'dpfhdtwo', 'dphd'], 'no 4K, 1080p on top');
    const searched = indexer.searches.length;
    const laptopList = tagsOf(await list(user.manifestKey));
    assert.deepEqual(laptopList, ['dpuhd', 'dpfhdone', 'dpfhdtwo', 'dphd'], 'the default link: 4K first');
    assert.equal(indexer.searches.length, searched, 'the default link\'s list came from the same search (its cache)');
    await until(() => backend.queued('dpfhdone') === 'processing' && backend.queued('dpuhd') === 'processing', 'both Ambushs prepare their top Source');
  });

  await step('a list of another title through the default\'s link stops the default\'s Ambush, never the TV\'s', async () => {
    indexer.offer([]); // the other title finds nothing, so it starts no Ambush of its own
    try {
      assert.equal((await fetch(`${base}/stremio/${user.manifestKey}/stream/movie/${OTHER_FILM}.json`)).status, 200);
    } finally {
      indexer.offer(offered);
    }
    // The log never holds an install key: each profile's lines carry its own short mark, and no title with Field Notes off.
    const mark = (key) => `profile-${createHash('sha256').update(key).digest('hex').slice(0, 6)}`;
    const stopped = (key) => world.log().includes(`Play entry [${mark(key)}:movie:<id>::] Ambush stopped`);
    await until(() => stopped(user.manifestKey), 'the default\'s Ambush stopped');
    assert.equal(stopped(tv.key), false, 'the TV\'s Ambush goes on');
    assert.equal(backend.queued('dpfhdone'), 'processing', 'its import still under way');
    backend.slowImports('dpfhdone', 0);
    backend.slowImports('dpuhd', 0);
    backend.finishImport('dpfhdone');

    const profiles = (await api('/api/profiles')).json;
    assert.deepEqual(profiles.map((p) => [p.name, p.default]), [['King of the Kaiju', true], ['Mom\'s TV', false]], 'a fresh setup\'s default');
    for (const p of profiles) assert.ok(Date.parse(p.createdAt) > Date.now() - 3600e3, `${p.name}'s creation time: ${p.createdAt}`);
    assert.deepEqual(profiles[0].filters, DEFAULTS, 'the default keeps today\'s settings');
  });

  /** Press an entry as a Player does, and read the video it gets. */
  const press = async (stream) => {
    const r = await fetch(stream.url);
    assert.equal(r.status, 200, 'the press answers with a video');
    return Buffer.from(await r.arrayBuffer());
  };

  await step('Pulse Hunt through the TV profile\'s link plays a 1080p Source', async () => {
    const streams = await list(tv.key);
    assert.match(streams[0].url, new RegExp(`/stremio/${tv.key}/play/stream/`), 'the Play entry, through the TV\'s link');
    assertBytes(await press(streams[0]), media('dpfhdone'), 'Pulse Hunt played the TV list\'s top Source, 1080p');
    assert.equal(backend.submitsFor('dpfhdone'), 1, 'from its Ambush: no new grab');
  });

  await step('a clicked entry that fails hunts on down that profile\'s list only, never into 4K', async () => {
    // A 720p Source whose articles are missing, last on the TV's list: its hunt walks on from it, round to the list's
    // top, which on the TV is 1080p (on the default it would be 4K). The Ambush is off, so nothing checks it first.
    const gone = { tag: 'dpgone', title: `${NAME}.720p.WEB-DL.x264-DPGONE`, size: 1 * GB };
    SOURCES.push(gone);
    indexer.offer([...offered, { ...gone, link: backend.addMovie(gone.tag, gone.title, media(gone.tag), { dead: true }) }]);
    assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ play: { whenToResolve: 'on-tile-selection' } }) })).status, 200);
    assert.equal((await api('/api/status/clear-cache', { method: 'POST' })).status, 200);
    const streams = await list(tv.key);
    assert.deepEqual(tagsOf(streams), ['dpfhdone', 'dpfhdtwo', 'dphd', 'dpgone']);
    assertBytes(await press(streams.at(-1)), media('dpfhdone'), 'the failed entry\'s hunt went on to the TV list\'s top, 1080p');
  });

  await step('a profile added with no name gets a kaiju name no other profile has, offered first if the page asks; past the 25, a sequel of one', async () => {
    const offered = await api('/api/profiles/new-name');
    assert.equal(offered.status, 200, JSON.stringify(offered.json));
    assert.ok(KAIJU_NAMES.includes(offered.json.name), `offered ${offered.json.name}`);
    // A profile some name of the list already has, typed in another case: never given again.
    assert.equal((await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'otomos' }) })).status, 200);
    const given = [];
    for (let i = 0; i < 24; i++) {
      const made = await api('/api/profiles', { method: 'POST', body: JSON.stringify(i % 2 ? {} : { name: '  ' }) });
      assert.equal(made.status, 200, JSON.stringify(made.json));
      given.push(made.json.name);
    }
    assert.deepEqual([...given].sort(), KAIJU_NAMES.filter((n) => n !== 'Otomos').sort(), 'each of the other 24 once');
    const sequel = (await api('/api/profiles/new-name')).json.name;
    assert.match(sequel, /^[A-Za-z ]+ of [A-Z][a-z]+$/, `past the 25: ${sequel}`);
    const made = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({}) })).json;
    assert.match(made.name, /^[A-Za-z ]+ of [A-Z][a-z]+$/);
    const names = (await api('/api/profiles')).json.map((p) => p.name.toLowerCase());
    assert.equal(names.length, 28);
    assert.equal(new Set(names).size, 28, 'no two the same');
  });

  await step('a profile is renamed, the default too, which stays the default with its link and settings; a note is kept with it; a name too long, blank or another\'s (any case) is refused', async () => {
    const patch = (key, body) => api(`/api/profiles/${key}`, { method: 'PATCH', body: JSON.stringify(body) });
    const renamed = await patch(user.manifestKey, { name: '  Laptop ' });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    assert.deepEqual([renamed.json.key, renamed.json.name, renamed.json.default], [user.manifestKey, 'Laptop', true]);
    let profiles = (await api('/api/profiles')).json;
    assert.deepEqual([profiles[0].key, profiles[0].name, profiles[0].default], [user.manifestKey, 'Laptop', true], 'the renamed default is still the default, first');
    assert.equal(profiles.filter((p) => p.default).length, 1);
    assert.equal(tagsOf(await list(user.manifestKey))[0], 'dpuhd', 'its link and settings as they were: 4K first');

    for (const [name, error] of [['LAPTOP', /already a profile named "LAPTOP"/], ['otomos', /already a profile named/], ['x'.repeat(41), /at most 40 characters/], ['   ', /Give the profile a name/]]) {
      const r = await patch(tv.key, { name });
      assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.json)}`);
      assert.match(r.json.error, error);
    }
    const own = await patch(tv.key, { name: 'MOM\'S TV' });
    assert.equal(own.status, 200, 'its own name in another case is no clash');
    assert.equal(own.json.name, 'MOM\'S TV');
    assert.equal((await patch(tv.key, { name: 'y'.repeat(40) })).status, 200, '40 characters is allowed');
    assert.equal((await patch(tv.key, { name: 'Mom\'s TV' })).status, 200);

    const noted = await patch(tv.key, { note: '  The 1080p TV in the living room  ' });
    assert.equal(noted.status, 200, JSON.stringify(noted.json));
    assert.deepEqual([noted.json.name, noted.json.note], ['Mom\'s TV', 'The 1080p TV in the living room'], 'a note alone leaves the name');
    assert.equal((await patch(user.manifestKey, { note: 'The 4K laptop' })).json.note, 'The 4K laptop', 'the default has a note too');
    assert.equal((await patch(tv.key, { note: 'z'.repeat(1001) })).status, 400, 'a note has at most 1000 characters');
    profiles = (await api('/api/profiles')).json;
    assert.deepEqual(profiles.slice(0, 2).map((p) => [p.name, p.note]), [['Laptop', 'The 4K laptop'], ['Mom\'s TV', 'The 1080p TV in the living room']]);
    assert.deepEqual(profiles[1].filters, TV, 'a rename or a note leaves its settings');
    assert.ok(Date.parse(profiles[1].lastUsedAt) > Date.now() - 600e3, `its link's last use: ${profiles[1].lastUsedAt}`);
    const cleared = await patch(tv.key, { note: ' ' });
    assert.equal(cleared.status, 200);
    assert.equal('note' in cleared.json, false, 'a blank note is no note');
    assert.equal((await patch('no-such-profile', { name: 'Nobody' })).status, 404);
    const tvList = tagsOf(await list(tv.key));
    assert.equal(tvList[0], 'dpfhdone', 'the renamed TV keeps its link and settings: 1080p on top');
    assert.ok(!tvList.includes('dpuhd'), 'and no 4K');
  });

  await step('Delete makes a profile\'s link stop working, on the old routes too, and frees its name; the default is never deleted', async () => {
    const gone = await api(`/api/profiles/${user.manifestKey}`, { method: 'DELETE' });
    assert.equal(gone.status, 400, JSON.stringify(gone.json));
    assert.match(gone.json.error, /default profile can't be deleted/);
    assert.equal((await api('/api/profiles')).json[0].key, user.manifestKey);
    const before = (await api('/api/profiles')).json.length;
    const deleted = await api(`/api/profiles/${tv.key}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    const profiles = (await api('/api/profiles')).json;
    assert.equal(profiles.length, before - 1);
    assert.ok(!profiles.some((p) => p.key === tv.key));
    for (const prefix of ['/stremio', '']) {
      assert.equal((await fetch(`${base}${prefix}/${tv.key}/stream/movie/${FILM}.json`)).status, 404, `no list through ${prefix}/<deleted key>`);
    }
    assert.equal((await api(`/api/profiles/${tv.key}`, { method: 'DELETE' })).status, 404, 'deleted already');
    assert.equal((await api(`/api/profiles/${tv.key}`, { method: 'PUT', body: JSON.stringify({ filters: TV }) })).status, 404);
    assert.equal((await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'mom\'s tv' }) })).status, 200, 'its name is free again');
    assert.equal((await list(user.manifestKey)).length > 1, true, 'the default\'s link still lists');
  });

  // The upgrade: a Codename: Kaiju of before Device profiles, its one install link already installed, with its own
  // Results settings (720p hidden, one entry per resolution) and no sign-in. Started again over its config folder.
  await world.stop();
  failed = false;
  const OLD_KEY = 'synthetic-installed-link-key';
  const OLD_SETTINGS = { sortOrder: ['size', 'quality', 'videoTag', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '720p': false } }, maxStreamsPerResolution: 1 };
  fs.rmSync(root + '/config', { recursive: true, force: true });
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/users.json', JSON.stringify({ jwtSecret: 'synthetic-jwt-secret', signIn: false,
    users: [{ id: 'synthetic-user', username: '', passwordHash: '', createdAt: '2026-11-01T00:00:00.000Z',
      manifests: [{ id: OLD_KEY, name: 'Default', createdAt: '2026-11-01T00:00:00.000Z' }] }] }));
  world = await createUiWorld({
    root,
    config: {
      indexers: [{ name: 'Release indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true,
        caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }],
      filters: OLD_SETTINGS,
      // The address its player last reached it at, kept before Device profiles for the whole app.
      playerAddress: 'http://192.168.1.20:1337',
    },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
  });
  world.backend.useNews(world.news);
  indexer.offer(SOURCES.slice(0, 4).map((s) => ({ ...s, link: world.backend.addMovie(s.tag, s.title, media(s.tag)) })));
  const upgraded = world.base;
  // Its settings open once the login that copy never had is made.
  const { token } = await world.setupUser();
  const signedIn = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  await step('after the upgrade, today\'s link, unchanged, is the default profile "King of the Kaiju" with today\'s settings kept, on the old routes without /stremio/ too', async () => {
    const profiles = await (await fetch(upgraded + '/api/profiles', { headers: signedIn })).json();
    assert.deepEqual(profiles.map((p) => [p.key, p.name, p.default, p.filters]), [[OLD_KEY, 'King of the Kaiju', true, OLD_SETTINGS]]);
    for (const prefix of ['/stremio', '']) {
      const r = await fetch(`${upgraded}${prefix}/${OLD_KEY}/stream/movie/${FILM}.json`);
      assert.equal(r.status, 200, `the list through ${prefix}/${OLD_KEY}`);
      const streams = (await r.json()).streams;
      assert.deepEqual(tagsOf(streams), ['dpuhd', 'dpfhdone'], `today's settings through ${prefix || 'the old route'}: one per resolution, 720p hidden`);
      assert.match(streams[0].url, new RegExp(`${prefix}/${OLD_KEY}/play/stream/`));
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).filters, OLD_SETTINGS, 'config.json\'s settings as they were');
  });

  await step('the address the player last used before the upgrade is the default profile\'s: its row warns when the computer\'s address moved, a new profile\'s does not', async () => {
    // The Installer's helper names the computer's address now (it moved from .20 to .30).
    fs.writeFileSync(root + '/config/helper.json', JSON.stringify({ address: '192.168.1.30', port: 1337 }));
    const made = await fetch(upgraded + '/api/profiles', { method: 'POST', headers: signedIn, body: JSON.stringify({ name: 'Mom\'s TV' }) });
    assert.equal(made.status, 200, await made.clone().text());
    const link = await (await fetch(upgraded + '/api/install/link', { headers: signedIn })).json();
    assert.deepEqual(link.profiles.map((p) => [p.name, p.default, p.url, p.tvAddress]), [
      ['King of the Kaiju', true, `http://192.168.1.30:1337/stremio/${OLD_KEY}/manifest.json`, 'http://192.168.1.20:1337'],
      ['Mom\'s TV', false, `http://192.168.1.30:1337/stremio/${(await made.json()).key}/manifest.json`, undefined],
    ]);
    fs.rmSync(root + '/config/helper.json', { force: true });
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop().catch(() => {});
  servers.forEach((s) => { s.closeAllConnections?.(); s.close(); });
}
if (report.status !== 'pass' && world) report.log = world.log().slice(-6000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
