// What a player of its own (Orochi Player) relies on in Codename: Kaiju, one test for each agreement: change one here
// only together with the player. The player is a plain HTTP client here, as it is there: it keeps only the install
// link, follows an entry's redirects by hand, and gives its video program the address that plays. The server is the real
// one with its fakes on loopback (npm run build && npm run build:ui first).
// Agreements held elsewhere: how long one step of the wait may take (parity-keep-alive.mjs, the first;
// parity-play-time-failures.mjs, the later ones), how long a list's addresses play (stream-links.mjs), a Range and its 206 in full
// (kaiju-play-doorway.test.ts, safeguard-2-player-guards.test.ts), and a login or settings file that can't be read
// answering 503, never 404 (ui-users-unreadable.mjs, ui-config-unreadable.mjs).
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/player-contract.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from './redirect-config.ts';
import { createFakeCinemeta } from '../integration/parity/fake-cinemeta.mjs';
import { createFakeTmdb, TMDB_KEY } from '../integration/parity/fake-tmdb.mjs';
import { createFakeTvdb, TVDB_KEY } from '../integration/parity/fake-tvdb.mjs';
import { createFakeAnimeLists } from '../integration/parity/fake-anime-lists.mjs';
import { createReleaseIndexer } from '../integration/ui/release-indexer.mjs';
import { assertBytes } from '../integration/parity/bytes.mjs';

interface Entry { name: string; title: string; url: string }

const GB = 1024 ** 3;
const SHOW = 'tt9200002';
/** A show TMDB knows no IMDb number of: its TMDB number, and the TVDB number TMDB gives for it (a captured show's). */
const NUMBERED = { name: 'Money Heist', tmdb: 990901, tvdb: 327417 };
/** A film for each test that needs one, as a title's search is saved. */
const FILMS = {
  plays: { id: 'tt9200011', name: 'Playing Monsters' },
  ordered: { id: 'tt9200016', name: 'Ordered Monsters' },
  ranged: { id: 'tt9200012', name: 'Ranged Monsters' },
  dead: { id: 'tt9200013', name: 'Dead Monsters' },
  cinema: { id: 'tt9200014', name: 'Cinema Monsters' },
  replaced: { id: 'tt9200015', name: 'Replaced Monsters' },
};
/** The address set for Codename: Kaiju itself. Nothing answers there: a player asks at its link's own address. */
const NAMED_ADDRESS = 'http://kaiju.example:1337';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-player-contract-'));
const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener) => {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tests/fixtures', name), 'utf8'));
const media = (tag: string) => Buffer.from(`synthetic bytes of ${tag}, 0123456789abcdefghijklmnopqrstuvwxyz`);
let world: any, indexer: any, token: string, link: string;

before(async () => {
  for (const [from, to] of [['dist', 'dist'], ['ui/dist', 'ui/dist'], ['tests/integration/ui', 'ui-world'], ['tests/integration/parity', 'parity'], ['package.json', 'package.json']]) {
    fs.cpSync(path.join(REPO_ROOT, from), path.join(root, to), { recursive: true });
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  indexer = await createReleaseIndexer(listen);
  const cinemeta = await createFakeCinemeta(listen, fixture('cinemeta/movie-tt7286456.json'), fixture('cinemeta/series-tt0804503.json'));
  for (const { id, name } of Object.values(FILMS)) cinemeta.add(id, { name, year: '2026' } as any);
  cinemeta.addShow(SHOW, { name: 'Agreed Monsters', year: '2026', episodes: [{ season: 0, episode: 1 }, { season: 1, episode: 2 }] } as any);
  const tmdb = await createFakeTmdb(listen, fixture('tmdb/proof-titles.json'));
  tmdb.addShow('tt9200003', { like: 'tt10919420', id: NUMBERED.tmdb, name: NUMBERED.name, original: NUMBERED.name, firstAired: '2017-05-02',
    externalIds: { imdb_id: null, tvdb_id: NUMBERED.tvdb } } as any);
  const tvdb = await createFakeTvdb(listen, fixture('tvdb/proof-titles.json'));
  const animeLists = await createFakeAnimeLists(listen, path.join(REPO_ROOT, 'tests/fixtures/anime-lists'));
  const lists = ['raw.githubusercontent.com', 'api.github.com', 'github.com'].map((host) => [`https://${host}`, `${animeLists.url}/${host}`]);
  world = await (await import(path.join(root, 'ui-world/world.mjs'))).createUiWorld({
    root,
    config: {
      indexers: [{ name: 'Fake indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true,
        caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }],
      searchConfig: { tmdbApiKey: TMDB_KEY, tvdbApiKey: TVDB_KEY },
    },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url, ...Object.fromEntries(lists) },
    env: { UI_WORLD_TMDB: tmdb.url, UI_WORLD_TVDB: tvdb.url, BASE_URL: NAMED_ADDRESS },
  });
  world.backend.useNews(world.news);
  const user = await world.setupUser();
  token = user.token;
  link = `/stremio/${user.manifestKey}`;
});
after(async () => {
  await world?.stop();
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  fs.rmSync(root, { recursive: true, force: true });
});

/** The settings API as the signed-in viewer. */
const api = async (method: string, address: string, body: unknown): Promise<any> => {
  const res = await fetch(world.base + address, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `${method} ${address}`);
  return res.json();
};

/** One request of the player's: it follows no redirect by itself. */
const ask = async (address: string, range?: string) => {
  const res = await fetch(world.base + address, { redirect: 'manual', headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(60_000) });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
};
/** The address the player asks for one Codename: Kaiju names: the same at the link's own host. It must stay under the link. */
const own = (named: string, under = link) => {
  const { pathname, search, username, password } = new URL(named, world.base);
  assert.equal(username + password, '', 'no login in an address');
  assert.ok(pathname.startsWith(`${under}/`), `an address under the install link's path, not ${pathname}`);
  return pathname + search;
};
const list = async (wanted: string, under = link): Promise<Entry[]> => {
  const res = await ask(`${under}/stream/${wanted}.json`);
  assert.equal(res.status, 200, wanted);
  return JSON.parse(res.body.toString()).streams;
};
/** Follow an entry until it answers something else than a redirect, or the video's own address is reached. */
const follow = async (entry: Entry, under = link) => {
  let address = own(entry.url, under);
  for (let steps = 0; steps < 20; steps++) {
    if (address.split('?')[0] === `${under}/play/v`) return { video: address };
    const answer = await ask(address);
    if (answer.status !== 302) return { answer };
    address = own(answer.headers.get('location')!, under);
  }
  throw new Error('no end to the redirects');
};
/** What plays at the end of an entry's redirects. */
const played = async (entry: Entry, under = link) => {
  const { video } = await follow(entry, under);
  assert.ok(video, 'the entry leads to the video\'s own address, /play/v');
  return (await ask(video)).body;
};
const film = (tag: keyof typeof FILMS, { source = 'BluRay', ...how }: { source?: string; dead?: boolean } = {}) => {
  const title = `${FILMS[tag].name.replace(' ', '.')}.2026.1080p.${source}.x264-AGREED`;
  return { title, size: 9 * GB, link: world.backend.addMovie(`${tag}-${source}`, title, media(tag), how) };
};
const episode = (tag: string, name: string, season: number, number: number) => {
  const title = `${name}.S0${season}E0${number}.1080p.WEB-DL.H264-${tag.toUpperCase()}`;
  return { title, size: 2 * GB, link: world.backend.addSeries(tag, title, [{ season, episode: number, media: media(tag) }]) };
};

test('a player knows Codename: Kaiju by the add-on id in the manifest, at both forms of the install link', async () => {
  for (const form of [link, link.replace('/stremio', '')]) {
    const res = await ask(`${form}/manifest.json`);
    assert.equal(res.status, 200, form);
    assert.equal(JSON.parse(res.body.toString()).id, 'com.codenamekaiju.addon', form);
  }
});

test('a player asks for a movie as movie/<IMDb number>, and gets Pulse Hunt first, then the Sources, each with a name, a title and an address that stays under the link', async () => {
  indexer.offer([film('plays')]);
  for (const form of [link, link.replace('/stremio', '')]) {
    const entries = await list(`movie/${FILMS.plays.id}`, form);
    assert.equal(entries.length, 2, form);
    for (const entry of entries) {
      assert.ok(entry.name && entry.title, JSON.stringify(entry));
      assertBytes(await played(entry, form), media('plays'), entry.name);
    }
  }
});

test('a player plays the first entry when the viewer picks none: it finds a copy that plays when the best Source does not', async () => {
  const lesser = film('ordered', { source: 'WEB-DL' });
  indexer.offer([lesser, film('ordered', { dead: true })]);
  const entries = await list(`movie/${FILMS.ordered.id}`);
  assert.deepEqual(entries.slice(1).map(({ name }) => /BluRay|WEB-DL/.exec(name)?.[0]), ['BluRay', 'WEB-DL'], 'the best Source first');
  assertBytes(await played(entries[0]), media('ordered'));
});

test('a player asks for an episode as series/<IMDb number>:<season>:<episode>, and for a special as season 0', async () => {
  indexer.offer([episode('regular', 'Agreed.Monsters', 1, 2)]);
  assertBytes(await played((await list(`series/${SHOW}:1:2`))[0]), media('regular'), 'the episode');
  indexer.offer([episode('special', 'Agreed.Monsters', 0, 1)]);
  assertBytes(await played((await list(`series/${SHOW}:0:1`))[0]), media('special'), 'the special');
});

test('a player asks for a show without an IMDb number as series/tmdb:<number>:<season>:<episode>, found by its TVDB number', async () => {
  indexer.offer([episode('numbered', NUMBERED.name.replace(' ', '.'), 1, 2)]);
  assertBytes(await played((await list(`series/tmdb:${NUMBERED.tmdb}:1:2`))[0]), media('numbered'));
});

test('a player reads an empty list as nothing found: it is no error', async () => {
  indexer.offer([]);
  assert.deepEqual(await list('movie/tt9200009'), []);
});

test('a player gives its video program the one address /play/v, which answers every Range with 206 and exactly those bytes', async () => {
  indexer.offer([film('ranged')]);
  const { video } = await follow((await list(`movie/${FILMS.ranged.id}`))[0]);
  const whole = media('ranged');
  for (const [from, to] of [[0, 9], [20, 39], [5, whole.length - 1]]) {
    const res = await ask(video!, `bytes=${from}-${to}`);
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), `bytes ${from}-${to}/${whole.length}`);
    assertBytes(res.body, whole.subarray(from, to + 1), `bytes ${from} to ${to}`);
  }
});

test('a player takes an entry that answers 200 itself, with no redirect to /play/v, as nothing plays', async () => {
  indexer.offer([film('dead', { dead: true })]);
  for (const entry of await list(`movie/${FILMS.dead.id}`)) {
    const { answer } = await follow(entry);
    assert.equal(answer?.status, 200, entry.name);
    assert.equal(answer?.headers.get('content-type'), 'video/mp4', 'the video that says why');
  }
});

test('a player knows by an address that ends in /never-plays that the viewer\'s own answers rule out every copy', async () => {
  const { key } = await api('POST', '/api/profiles', { name: 'Never cinema recordings' });
  const { ANY_PICKS } = await import('../integration/ui/world.mjs');
  await api('PUT', `/api/profiles/${key}/picks`, { picks: ANY_PICKS });
  indexer.offer([film('cinema', { source: 'HDCAM' })]);
  const entries = await list(`movie/${FILMS.cinema.id}`, `/stremio/${key}`);
  assert.equal(entries.length, 1, JSON.stringify(entries));
  assert.ok(own(entries[0].url, `/stremio/${key}`).endsWith('/never-plays'), entries[0].url);
});

test('a player reads 404 as a link that is wrong or was replaced, on the manifest, a list, an entry and a video', async () => {
  indexer.offer([film('replaced')]);
  const [entry] = await list(`movie/${FILMS.replaced.id}`);
  const { video } = await follow(entry);
  assert.equal((await ask(`${link}x/manifest.json`)).status, 404, 'a link nobody has');
  const asked = [`${link}/manifest.json`, `${link}/stream/movie/${FILMS.replaced.id}.json`, own(entry.url), video!];
  await api('POST', `/api/profiles/${link.split('/').pop()}/new-link`, {});
  for (const address of asked) assert.equal((await ask(address)).status, 404, address.split('?')[0]);
});
