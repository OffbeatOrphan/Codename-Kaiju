// Device profiles through the real server: each install link's own list. The real Codename: Kaiju
// server (ui-world/world.mjs) with its fakes on loopback, plus a Newznab indexer offering one film in 4K, 1080p and 720p
// and a fake Cinemeta naming it. A Player is a plain HTTP client asking the stream list through a profile's link and
// pressing its entries, as Stremio does:
//  - the default profile ("King of the Kaiju") keeps today's settings, 4K first; a profile made through the settings API starts
//    from Codename: Kaiju's defaults with its own link, and one of before Version 0.9.2 with 4K hidden gets no 4K, from the
//    same search; no call changes those three old settings;
//  - Pulse Hunt through that profile's link plays a 1080p Source; a clicked entry that fails hunts on down that
//    profile's list only;
//  - a profile added with no name gets a kaiju name from the list that no other profile has, the page can ask for one
//    first, and past the 25 a sequel of one, never a number;
//  - a new link for a profile: the old one answers nothing, and what it had under way ends (a list being built, a hunt, a
//    press, a video being sent), another profile's not; the plays' history keeps the profile's name;
//  - a profile is renamed (the default too, which stays the default) and keeps a note; Delete makes its link stop
//    working and the default can't be deleted;
//  - today's link, unchanged, is the default profile "King of the Kaiju" after the upgrade, on the old routes without
//    /stremio/ too.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { ANY_PICKS, createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';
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
/** Codename: Kaiju's own defaults for the three old settings: every resolution shown, resolution first, no limit. */
const DEFAULTS = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} } };
/** Mom's TV: 4K and 1440p left out, so 1080p is on top. */
const TV = { sortOrder: DEFAULTS.sortOrder, enabledPriorities: { resolution: { '4k': false, '1440p': false } } };
/** A Biome's answers with 1080p wanted and nothing else asked: its list has 1080p on top, then the rest. */
const FHD_FIRST = { ...ANY_PICKS, sharpness: [['1080p']], holdOn: 'sharpness' };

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
  // Every Source plays (its articles are all on the fake news server, the fake Reactor takes it), so the list alone decides.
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
  const answers = async (key, picks) => assert.equal((await api(`/api/profiles/${key}/picks`, { method: 'PUT', body: JSON.stringify({ picks }) })).status, 200);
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
    await world.giveOldSettings(tv.key, TV);

    // Each list's Ambush prepares its top Source; the prepares are held, so both are still under way below.
    backend.slowPrepares('dpfhdone', 60_000);
    backend.slowPrepares('dpuhd', 60_000);
    const tvList = tagsOf(await list(tv.key));
    assert.deepEqual(tvList, ['dpfhdone', 'dpfhdtwo', 'dphd'], 'no 4K, 1080p on top');
    const searched = indexer.searches.length;
    const laptopList = tagsOf(await list(user.manifestKey));
    assert.deepEqual(laptopList, ['dpuhd', 'dpfhdone', 'dpfhdtwo', 'dphd'], 'the default link: 4K first');
    assert.equal(indexer.searches.length, searched, 'the default link\'s list came from the same search (its cache)');
    await until(() => backend.preparing('dpfhdone') && backend.preparing('dpuhd'), 'both Ambushs prepare their top Source');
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
    await until(() => !backend.preparing('dpuhd'), 'what it was preparing is stopped too');
    assert.equal(backend.preparing('dpfhdone'), true, 'its prepare still under way');
    backend.slowPrepares('dpfhdone', 0);
    backend.slowPrepares('dpuhd', 0);
    backend.finishPrepares('dpfhdone');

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
    await until(() => backend.handedFor('dpfhdone') > 0, 'its Ambush made the top Source ready');
    const before = [backend.grabs.length, backend.prepares.length];
    assertBytes(await press(streams[0]), media('dpfhdone'), 'Pulse Hunt played the TV list\'s top Source, 1080p');
    assert.deepEqual([backend.grabs.length, backend.prepares.length], before, 'from its Ambush: no new grab, nothing prepared again');
  });

  await step('a clicked entry that fails hunts on down that profile\'s list only, never into 4K', async () => {
    // A 720p Source whose articles are missing, last on the TV's list: Pulse Hunt takes over, from that list's own top,
    // which on the TV is 1080p (on the default it would be 4K). The Ambush is off, so nothing checks it first.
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

    for (const [name, error] of [['LAPTOP', /already a Biome named "LAPTOP"/], ['otomos', /already a Biome named/], ['x'.repeat(41), /at most 40 characters/], ['   ', /Give the Biome a name/]]) {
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

  await step('a new link for a profile: the old link answers nothing at once, the new one lists by the same answers, with its name and place', async () => {
    const made = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Bedroom' }) })).json;
    await answers(made.key, FHD_FIRST);
    await api(`/api/profiles/${made.key}`, { method: 'PATCH', body: JSON.stringify({ note: 'Over the bed' }) });
    const before = (await api('/api/profiles')).json;
    assertBytes(await press((await list(made.key))[0]), media('dpfhdone'), 'the old link lists and plays');
    /** The Status page's plays that name this profile: the one through its first link. */
    const playsOfIt = async () => (await api('/api/status')).json.plays.filter((p) => p.profile === 'Bedroom').map((p) => p.result);
    assert.deepEqual(await playsOfIt(), ['played'], 'the play through the old link is the profile\'s');
    const renewed = await api(`/api/profiles/${made.key}/new-link`, { method: 'POST' });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
    assert.notEqual(renewed.json.key, made.key, 'a new key');
    assert.deepEqual([renewed.json.name, renewed.json.note, renewed.json.picks, renewed.json.default],
      ['Bedroom', 'Over the bed', FHD_FIRST, false], 'its name, note and answers stay');
    const after = (await api('/api/profiles')).json;
    assert.deepEqual(after.map((p) => p.name), before.map((p) => p.name), 'its place in the list stays');
    assert.equal(after.length, before.length);
    for (const prefix of ['/stremio', '']) {
      for (const path of ['manifest.json', `stream/movie/${FILM}.json`, 'play/stream/anything', 'play/v']) {
        assert.equal((await fetch(`${base}${prefix}/${made.key}/${path}`)).status, 404, `the old link's ${prefix}/${path}`);
      }
    }
    assert.equal(tagsOf(await list(renewed.json.key))[0], 'dpfhdone', 'the new link lists by the same answers: 1080p on top');
    assert.equal((await fetch(`${base}/stremio/${renewed.json.key}/manifest.json`)).status, 200);
    assert.equal((await api(`/api/profiles/${made.key}/new-link`, { method: 'POST' })).status, 404, 'the old key is no profile\'s now');
    assert.equal((await api(`/api/profiles/${made.key}`, { method: 'PATCH', body: JSON.stringify({ name: 'x' }) })).status, 404);
    // On disk: the profile in the same place, with its old key set aside, and the file an older Version reads as it did.
    const file = JSON.parse(fs.readFileSync(root + '/config/users.json', 'utf8'));
    const manifests = file.users[0].manifests;
    assert.deepEqual(manifests.map((m) => m.name), after.map((p) => p.name));
    const mine = manifests.find((m) => m.name === 'Bedroom');
    assert.deepEqual([mine.id, mine.formerKeys, mine.note], [renewed.json.key, [made.key], 'Over the bed']);
    // The app's log holds neither key, now or from its own start-up reading the file.
    assert.ok(!world.log().includes(made.key) && !world.log().includes(renewed.json.key), 'no install key in the log');
    // The plays' history still names it, after a second new link too.
    assert.deepEqual(await playsOfIt(), ['played'], 'the play keeps the profile\'s name once its link is replaced');
    await api(`/api/profiles/${renewed.json.key}/new-link`, { method: 'POST' });
    assert.deepEqual(await playsOfIt(), ['played'], 'and once that one is replaced');
    const third = (await api('/api/profiles')).json.find((p) => p.name === 'Bedroom');
    assert.deepEqual(JSON.parse(fs.readFileSync(root + '/config/users.json', 'utf8')).users[0].manifests.find((m) => m.name === 'Bedroom').formerKeys,
      [made.key, renewed.json.key], 'both earlier keys are kept');
    assert.equal((await api(`/api/profiles/${third.key}`, { method: 'DELETE' })).status, 200);
  });

  await step('a new link ends a press the old link had under way, and what it prepared; another profile\'s goes on', async () => {
    const mine = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Den' }) })).json;
    // Sources of its own: the Reactor keeps what it prepared, so one of the others would play at once.
    const own = [['denuhd', '2160p.WEB-DL.x265-DENUHD', 20], ['denfhd', '1080p.WEB-DL.x264-DENFHD', 5]].map(([tag, tail, gb]) => ({ tag, title: `${NAME}.${tail}`, size: gb * GB }));
    indexer.offer(own.map((s) => ({ ...s, link: backend.addMovie(s.tag, s.title, media(s.tag)) })));
    assert.equal((await api('/api/status/clear-cache', { method: 'POST' })).status, 200);
    backend.slowPrepares('den', 60_000);
    const streams = await list(mine.key);
    const pressed = fetch(streams[0].url).then((r) => r.arrayBuffer().then((b) => `finished ${r.status} ${b.length} ${Buffer.from(b).toString().slice(0, 200)}`, () => 'cut'), () => 'cut');
    // The press is under way once it has reached the server and waits on its Source's prepare (held above).
    const early = await Promise.race([pressed, new Promise((r) => setTimeout(() => r('waiting'), 1500))]);
    assert.equal(early, 'waiting', 'the press waits on the held prepare');
    assert.equal(backend.preparing('denuhd'), true, 'its Source is being prepared');
    const renewed = await api(`/api/profiles/${mine.key}/new-link`, { method: 'POST' });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
    assert.equal(await Promise.race([pressed, new Promise((r) => setTimeout(() => r('still open'), 5000))]), 'cut', 'the press under way is cut');
    await until(() => !backend.preparing('denuhd'), 'the Reactor is told to stop too');
    backend.slowPrepares('den', 0);
    indexer.offer(offered);
    assert.equal((await fetch(streams[0].url)).status, 404, 'the old press link answers nothing afterwards');
    assert.equal((await list(user.manifestKey)).length > 1, true, 'the default\'s link goes on');
    await api(`/api/profiles/${renewed.json.key}`, { method: 'DELETE' });
  });

  /** The short mark an install key has in the log, which never holds the key. */
  const markOf = (key) => `profile-${createHash('sha256').update(key).digest('hex').slice(0, 6)}`;
  const sessionsOnDisk = () => fs.readFileSync(root + '/config/play-sessions.json', 'utf8');

  // A list, or a press that searches its title again, asked while the indexer still answers: each `begin` gets it
  // going, and `end` is what becomes of the link meanwhile.
  const newLink = (key) => api(`/api/profiles/${key}/new-link`, { method: 'POST' });
  for (const { tag, what, when, begin, end } of [
    { tag: 'listnew', what: 'a list still being built when its link is replaced', when: 'on-results', end: newLink },
    { tag: 'listgone', what: 'a list still being built when its profile is deleted', when: 'on-results', end: (key) => api(`/api/profiles/${key}`, { method: 'DELETE' }) },
    { tag: 'pressnew', what: 'a press still searching its title again when its link is replaced', when: 'on-tile-selection', end: newLink,
      begin: async (key) => {
        const [entry] = await list(key);
        assert.equal((await api('/api/status/clear-cache', { method: 'POST' })).status, 200); // its list expired
        return () => fetch(entry.url);
      } },
  ]) {
    await step(`${what} begins no hunt once the indexer answers; another profile's does`, async () => {
      // Sources of its own, so every NZB fetched below is this step's: 4K on top, which the TV profile never lists.
      const top = { tag: `${tag}uhd`, title: `${NAME}.2160p.WEB-DL.x265-${tag.toUpperCase()}UHD`, size: 20 * GB };
      const tvs = { tag: `${tag}fhd`, title: `${NAME}.1080p.WEB-DL.x264-${tag.toUpperCase()}FHD`, size: 5 * GB };
      indexer.offer([top, tvs].map((s) => ({ ...s, link: backend.addMovie(s.tag, s.title, media(s.tag)) })));
      assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ play: { whenToResolve: when } }) })).status, 200);
      assert.equal((await api('/api/status/clear-cache', { method: 'POST' })).status, 200);
      const { key } = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: `Attic ${tag}` }) })).json;
      const ask = await begin?.(key) ?? (() => fetch(`${base}/stremio/${key}/stream/movie/${FILM}.json`));

      const searched = indexer.searches.length, listed = world.log().split('Results Processing').length;
      const release = indexer.hold();
      let asked, ended;
      try {
        asked = ask().then((r) => r.arrayBuffer()).catch(() => 'cut');
        await until(() => indexer.searches.length > searched, 'its search reached the indexer');
        ended = await end(key);
      } finally { release(); }
      assert.equal(ended.status, 200, JSON.stringify(ended.json));
      assert.equal(await asked, 'cut', 'its request is cut with its link');
      await until(() => world.log().split('Results Processing').length > listed, 'its list built');

      // The TV's press of the same title, begun after it: once it plays, the first one's hunt would be well under way.
      assertBytes(await press((await list(tv.key))[0]), media(tvs.tag), 'the TV\'s plays its own top Source');
      assert.equal(backend.grabs.filter((g) => g.tag === tvs.tag).length, 1, 'the TV\'s one NZB');
      assert.equal(backend.grabs.filter((g) => g.tag === top.tag).length, 0, 'no NZB is fetched for the ended link');
      assert.equal(backend.preparesFor(top.tag), 0, 'nothing is prepared for it');
      assert.ok(sessionsOnDisk().includes(tv.key) && !sessionsOnDisk().includes(key), 'and nothing is saved under it');
      // A list's own Ambush is refused, and says so. A press begins its hunt itself, for the request that waits on it: that
      // one was cut, so the press ends as when its player left, once it had searched again.
      const session = `${markOf(key)}:movie:<id>::`;
      assert.ok(world.log().includes(begin ? `Play entry pressed after its list expired (sk=${session}` : `Play entry [${session}] no hunt: its link was replaced, or its profile deleted`));
      assert.ok(!world.log().includes(`Play entry [${session}] Starting`), 'no hunt is begun for it');
      if (end === newLink) await api(`/api/profiles/${ended.json.key}`, { method: 'DELETE' });
    });
  }

  await step('a new link stops what the old link was hunting for and forgets what it had prepared; another profile\'s goes on', async () => {
    assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ play: { whenToResolve: 'on-results' } }) })).status, 200);
    assert.equal((await api('/api/status/clear-cache', { method: 'POST' })).status, 200);
    const top = { tag: 'enduhd', title: `${NAME}.2160p.WEB-DL.x265-ENDUHD`, size: 20 * GB };
    const tvs = { tag: 'endfhd', title: `${NAME}.1080p.WEB-DL.x264-ENDFHD`, size: 5 * GB };
    indexer.offer([top, tvs].map((s) => ({ ...s, link: backend.addMovie(s.tag, s.title, media(s.tag)) })));
    const add = async (name) => (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name }) })).json.key;

    // Hunting: both screens' lists prepare their top Source, its prepare held, when the first one's link is replaced.
    backend.slowPrepares('end', 60_000);
    const hunting = await add('Hunting');
    await list(hunting);
    await list(tv.key);
    await until(() => backend.preparing(top.tag) && backend.preparing(tvs.tag), 'both prepare their top Source');
    const renewed = await newLink(hunting);
    assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
    await until(() => !backend.preparing(top.tag), 'the first one\'s prepare stopped');
    assert.equal(backend.preparing(tvs.tag), true, 'the TV\'s goes on');
    backend.slowPrepares('end', 0);
    backend.finishPrepares('end');
    await until(() => sessionsOnDisk().includes(tv.key), 'the TV\'s is prepared');
    const readyFor = (key) => world.log().split('\n').filter((l) => l.includes(`Play entry [${markOf(key)}:`) && /✅ (Stream ready|Resolved)/.test(l));
    assert.notDeepEqual(readyFor(tv.key), []);
    assert.deepEqual(readyFor(hunting), [], 'the replaced link\'s hunt stopped: nothing is made ready for it');
    assert.equal(sessionsOnDisk().includes(hunting), false);

    // Prepared: a list whose top Source is ready is saved for its press, until the link is replaced.
    const prepared = await add('Prepared');
    await list(prepared);
    await until(() => sessionsOnDisk().includes(prepared), 'its top Source is ready');
    const again = await newLink(prepared);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(sessionsOnDisk().includes(prepared), false, 'what the old link had prepared is forgotten');
    assert.equal(sessionsOnDisk().includes(tv.key), true, 'the TV\'s stays');
    for (const r of [renewed, again]) await api(`/api/profiles/${r.json.key}`, { method: 'DELETE' });
  });

  /** Press an entry until the video's first bytes are here; `rest` is the whole video once it ends, or 'cut'. */
  const watch = async ([entry]) => {
    const r = await fetch(entry.url);
    assert.equal(r.status, 200);
    assert.match(r.url, /\/play\/v\?/, 'the video itself');
    const reader = r.body.getReader();
    const got = [Buffer.from((await reader.read()).value)];
    const rest = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(got);
        got.push(Buffer.from(value));
      }
    })().catch(() => 'cut');
    return { first: got[0].length, rest };
  };

  await step('a new link stops a video the old link is sending; the same video on another profile goes on to its end', async () => {
    const { key } = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Study' }) })).json;
    await answers(key, FHD_FIRST);
    const release = backend.holdStreams('endfhd');
    let old, other;
    try {
      old = await watch(await list(key));
      other = await watch(await list(tv.key));
      for (const w of [old, other]) assert.ok(w.first > 0 && w.first < media('endfhd').length, `part of the video: ${w.first} bytes`);
      const renewed = await newLink(key);
      assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
      assert.equal(await Promise.race([old.rest, new Promise((r) => setTimeout(() => r('still open'), 5000))]), 'cut', 'the old link\'s video stops');
      await api(`/api/profiles/${renewed.json.key}`, { method: 'DELETE' });
    } finally { release(); }
    assertBytes(await other.rest, media('endfhd'), 'the TV\'s video goes on to its end');
  });

  await step('deleting a profile stops a video it is sending and forgets its prepared sessions; another profile\'s goes on', async () => {
    const { key } = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Guest' }) })).json;
    await answers(key, FHD_FIRST);
    const guestList = await list(key);
    await until(() => sessionsOnDisk().includes(key), 'its top Source is ready');
    assert.equal(sessionsOnDisk().includes(tv.key), true, 'the TV\'s session is ready');
    const release = backend.holdStreams('endfhd');
    let gone, other;
    try {
      gone = await watch(guestList);
      other = await watch(await list(tv.key));
      for (const w of [gone, other]) assert.ok(w.first > 0 && w.first < media('endfhd').length, `part of the video: ${w.first} bytes`);
      const deleted = await api(`/api/profiles/${key}`, { method: 'DELETE' });
      assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
      assert.equal(await Promise.race([gone.rest, new Promise((r) => setTimeout(() => r('still open'), 5000))]), 'cut', 'the deleted profile\'s video stops');
      assert.equal(sessionsOnDisk().includes(key), false, 'what the deleted profile had prepared is forgotten');
      assert.equal(sessionsOnDisk().includes(tv.key), true, 'the TV\'s stays');
    } finally { release(); }
    assertBytes(await other.rest, media('endfhd'), 'the TV\'s video goes on to its end');
  });

  await step('Delete makes a profile\'s link stop working, on the old routes too, and frees its name; the default is never deleted', async () => {
    const gone = await api(`/api/profiles/${user.manifestKey}`, { method: 'DELETE' });
    assert.equal(gone.status, 400, JSON.stringify(gone.json));
    assert.match(gone.json.error, /default Biome can't be deleted/);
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
    assert.equal((await api(`/api/profiles/${tv.key}/picks`, { method: 'PUT', body: JSON.stringify({ picks: FHD_FIRST }) })).status, 404);
    assert.equal((await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'mom\'s tv' }) })).status, 200, 'its name is free again');
    assert.equal((await list(user.manifestKey)).length > 1, true, 'the default\'s link still lists');
  });

  await step('a new Biome is not set up; the default\'s answers and an added one\'s are saved, leave the three old settings alone and are there after a restart; a wrong one is refused in words, and no call changes the three', async () => {
    const added = (await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'Attic' }) })).json;
    assert.deepEqual([added.setUp, 'picks' in added], [false, false]);
    await world.giveOldSettings(added.key, TV);
    const both = async () => (await api('/api/profiles')).json.filter((p) => [user.manifestKey, added.key].includes(p.key));
    const before = await both();
    const PICKS = { screenSharpness: '4k', screenColor: 'dv', languages: [['en'], ['nl']], foreign: 'original', dubs: false, sharpness: [['4k', '1080p']], source: [['remux'], ['web']], service: [['nf']], color: [],
      extras: [['atmos']], maxGbPerHour: 20, lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false }, holdOn: 'source' };
    const wanted = [PICKS, { ...PICKS, sharpness: [['1080p']], maxGbPerHour: null }];
    const save = (key, picks) => api(`/api/profiles/${key}/picks`, { method: 'PUT', body: JSON.stringify({ picks }) });
    for (const [i, { key }] of before.entries()) {
      const wrong = await save(key, { ...PICKS, languages: [] });
      assert.deepEqual([wrong.status, wrong.json], [400, { error: 'Language: pick at least one.' }]);
      const saved = await save(key, wanted[i]);
      assert.equal(saved.status, 200, JSON.stringify(saved.json));
    }
    // What the old Results page sent, one left open over the update: the default's three are not saved, another's address is gone.
    assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ filters: TV }) })).status, 200);
    assert.equal((await api(`/api/profiles/${added.key}`, { method: 'PUT', body: JSON.stringify({ filters: DEFAULTS }) })).status, 404);
    const kept = before.map((p, i) => [p.key, p.filters, true, wanted[i]]);
    assert.deepEqual((await both()).map((p) => [p.key, p.filters, p.setUp, p.picks]), kept);
    await world.restart();
    assert.deepEqual((await both()).map((p) => [p.key, p.filters, p.setUp, p.picks]), kept, 'after a restart');
  });

  // The upgrade: a Codename: Kaiju of before Device profiles, its one install link already installed, with its own
  // three old settings (720p hidden, one entry per resolution) and no sign-in. Started again over its config folder.
  await world.stop();
  failed = false;
  const OLD_KEY = 'synthetic-installed-link-key';
  const OLD_SETTINGS = { sortOrder: ['size', 'quality', 'videoTag', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '720p': false } }, maxStreamsPerResolution: 1 };
  fs.rmSync(root + '/config', { recursive: true, force: true });
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/users.json', JSON.stringify({ jwtSecret: 'synthetic-jwt-secret', signIn: false,
    users: [{ id: 'synthetic-user', username: '', passwordHash: '', createdAt: '2026-11-01T00:00:00.000Z', manifestKey: OLD_KEY,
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

  await step('a new link for the default profile after the upgrade: its settings stay in config.json, it stays first and keeps its name, and the file still reads for an older Version', async () => {
    const renewed = await (await fetch(`${upgraded}/api/profiles/${OLD_KEY}/new-link`, { method: 'POST', headers: signedIn })).json();
    assert.notEqual(renewed.key, OLD_KEY);
    assert.deepEqual([renewed.name, renewed.default, renewed.filters], ['King of the Kaiju', true, OLD_SETTINGS]);
    for (const prefix of ['/stremio', '']) {
      assert.equal((await fetch(`${upgraded}${prefix}/${OLD_KEY}/stream/movie/${FILM}.json`)).status, 404, `the old link through ${prefix || 'the old route'}`);
      assert.equal((await fetch(`${upgraded}${prefix}/${renewed.key}/stream/movie/${FILM}.json`)).status, 200);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).filters, OLD_SETTINGS, 'config.json\'s settings as they were');
    // An older Version reads users.json as: a user with `manifestKey` and no `manifests` is migrated, one with `manifests` is used as it is.
    const file = JSON.parse(fs.readFileSync(root + '/config/users.json', 'utf8'));
    const u = file.users[0];
    assert.equal(u.manifestKey, renewed.key, 'the legacy key follows');
    assert.equal(u.manifests[0].id, renewed.key);
    assert.equal(u.manifests[0].name, 'King of the Kaiju');
    assert.deepEqual(u.manifests[0].formerKeys, [OLD_KEY]);
    assert.equal(typeof u.manifests[0].createdAt, 'string');
    assert.equal(world.log().includes(OLD_KEY), false, 'the old key is not in the log');
    assert.equal(world.log().includes(renewed.key), false, 'nor the new one');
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
