// The links of a stream list, as a Player holds them. The real Codename: Kaiju server (ui-world/world.mjs) with its fakes
// on loopback, a Newznab indexer whose NZB links carry a key, and a fake Cinemeta. A Player is a plain HTTP client: it asks
// a list through the install link and plays the links the list gave it, at once, after a restart, and once the list is
// forgotten. A link from before an update, or one Codename: Kaiju no longer knows, gets the video that says to open the
// title again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';
import { marksIn } from './ui-world/leaks.mjs';
import { assertBytes } from './parity/bytes.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-STREAM-LINKS-001',
  boundaries: [...UI_WORLD_BOUNDARIES.slice(0, 2), 'A fake Newznab indexer and a fake Cinemeta', 'A Player: plain HTTP requests to the install link and the links of its list'],
  results: [],
};
let world;
const check = async (id, fn) => {
  const started = Date.now(), from = world.log().length;
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000), log: world.log().slice(from).slice(-6000) });
  }
};

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};
const fixture = (name) => JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/${name}`, 'utf8'));

const GB = 1024 ** 3;
const FILM = 'tt6718170', SHOW = 'tt9100001';
const LINK_KEY = 'marked-indexer-key';
const media = (tag) => Buffer.from(`synthetic stream-links bytes of ${tag}, 0123456789abcdefghijklmnopqrstuvwxyz`);
const NAME = 'The.Super.Mario.Bros.Movie.2023';
// Each 30 % smaller than the one above, so none is another's Gemini: the first healthy one in list order plays.
const FILMS = [1, 2, 3, 4].map((n) => ({ tag: `linkfilm${n}`, title: `${NAME}.2160p.UHD.BluRay.x265-LINK${n}`, size: Math.round(50 * 0.7 ** n * GB) }));
const PACK = { tag: 'linkpack', title: 'Linked.Monsters.S01.1080p.WEB-DL.H264-LINK', size: 30 * GB };
const EPISODES = [1, 2, 3].map((episode) => ({ season: 1, episode, media: media(`e${episode}`) }));

const play = async (url, range) => {
  const r = await fetch(url, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(30_000) });
  return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
};
const isPlayEntry = (s) => s.url.includes('/play/stream/play-entry');
const decoded = (url) => JSON.parse(Buffer.from(new URL(url).searchParams.get('t'), 'base64url').toString());
/** The link with other contents in its `t`. */
const withContents = (url, contents) => {
  const u = new URL(url);
  u.searchParams.set('t', Buffer.from(JSON.stringify(contents)).toString('base64url'));
  return u.href;
};

try {
  const indexer = await createReleaseIndexer(listen);
  const cinemeta = await createFakeCinemeta(listen, fixture('movie-tt7286456.json'), fixture('series-tt0804503.json'));
  cinemeta.add(FILM, { name: 'The Super Mario Bros. Movie', year: '2023' });
  cinemeta.addShow(SHOW, { name: 'Linked Monsters', year: '2026', episodes: EPISODES.map(({ season, episode }) => ({ season, episode })) });
  world = await createUiWorld({
    root,
    config: { indexers: [{ name: 'Link indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true,
      caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }] },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
  });
  const { backend } = world;
  backend.useNews(world.news);
  const keyed = (link) => `${link}?apikey=${LINK_KEY}`;
  const films = FILMS.map((f) => ({ ...f, link: keyed(backend.addMovie(f.tag, f.title, media(f.tag))) }));
  const pack = { ...PACK, link: keyed(backend.addSeries(PACK.tag, PACK.title, EPISODES)) };
  const user = await world.setupUser();
  const list = async (type, id, offered) => {
    indexer.offer(offered);
    const r = await fetch(`${world.base}/stremio/${user.manifestKey}/stream/${type}/${id}.json`);
    assert.equal(r.status, 200);
    const { streams } = await r.json();
    assert.ok(streams.length > 1 && isPlayEntry(streams[0]), `Pulse Hunt, then the entries: ${JSON.stringify(streams)}\n${world.log().slice(-2000)}`);
    return streams;
  };
  const filmList = () => list('movie', FILM, films);
  const entryOf = (streams, source) => streams.find((s) => !isPlayEntry(s) && decoded(s.url).title === source.title).url;
  /** Codename: Kaiju started again with its lists forgotten, as hours later. */
  const forgetLists = async () => {
    await world.kill();
    for (const f of ['regeneration-groups.json', 'play-sessions.json']) fs.rmSync(`${root}/config/${f}`, { force: true });
    await world.restart();
  };
  const sayOpenAgain = fs.existsSync(`${root}/ui/dist/open_title_again_video.mp4`) ? fs.readFileSync(`${root}/ui/dist/open_title_again_video.mp4`) : Buffer.from('missing');
  const assertOpenAgain = (r, what) => {
    assert.equal(r.status, 200, what);
    assert.equal(r.headers.get('content-type'), 'video/mp4', `${what}: a video`);
    assertBytes(r.body, sayOpenAgain, `${what}: the video that says to open the title again`);
  };

  await check('a list\'s links hold nothing of the indexer\'s, for a film and an episode', async () => {
    const streams = [...await filmList(), ...await list('series', `${SHOW}:1:2`, [pack])];
    for (const s of streams) {
      const theirs = { 'the link\'s key': LINK_KEY, 'the indexer\'s key': 'synthetic-indexer-key', 'the NZB\'s site': new URL(films[0].link).host, 'the indexer\'s site': new URL(indexer.url).host };
      assert.deepEqual(marksIn(JSON.stringify(s), theirs), [], JSON.stringify(s));
      assert.ok(!`${decodeURIComponent(s.url)} ${JSON.stringify(decoded(s.url))}`.includes('.nzb'), s.url);
      assert.ok(!JSON.stringify(decoded(s.url)).includes('://'), 'the link names its Source by reference');
    }
  });

  await check('an entry plays, and a seek of it', async () => {
    const url = entryOf(await filmList(), films[1]);
    assertBytes((await play(url)).body, media(films[1].tag), 'the entry\'s own Source');
    const asked = backend.prepares.length, handed = backend.handed.length;
    const seek = await play(url, 'bytes=10-29');
    assert.equal(seek.status, 206);
    assertBytes(seek.body, media(films[1].tag).subarray(10, 30));
    assert.deepEqual([backend.prepares.length, backend.handed.length], [asked, handed], 'a seek hands nothing over again');
  });

  await check('after a restart the links of an open list play: one watched before, one not, and Pulse Hunt', async () => {
    const streams = await filmList();
    await world.restart();
    assertBytes((await play(entryOf(streams, films[1]), 'bytes=5-')).body, media(films[1].tag).subarray(5), 'watched before: it goes on where it was');
    assertBytes((await play(entryOf(streams, films[2]))).body, media(films[2].tag), 'not watched before');
    assert.equal((await play(streams[0].url)).status, 200, 'Pulse Hunt');
  });

  await check('with the list forgotten too, its links still play, a season pack\'s its own episode', async () => {
    const streams = await filmList();
    const episode = (await list('series', `${SHOW}:1:3`, [pack])).find((s) => !isPlayEntry(s)).url;
    await forgetLists();
    assertBytes((await play(entryOf(streams, films[1]))).body, media(films[1].tag), 'watched before');
    assertBytes((await play(entryOf(streams, films[3]))).body, media(films[3].tag), 'not watched before');
    assertBytes((await play(episode)).body, EPISODES[2].media, 'the season pack\'s episode asked for');
  });

  await check('a link from before an update, and one no longer known, say to open the title again', async () => {
    const asked = [];
    const elsewhere = await listen((req, res) => { asked.push(req.url); res.end('elsewhere'); });
    const url = entryOf(await filmList(), films[0]);
    const now = decoded(url);
    const old = { ty: 'movie', title: films[0].title, indexer: 'Link indexer' };
    assertOpenAgain(await play(withContents(url, { ...old, url: films[0].link })), 'an old link');
    assertOpenAgain(await play(withContents(url, { ...old, fbg: now.fbg, idx: 0, url: films[0].link })), 'an old link of a list still held');
    assertOpenAgain(await play(withContents(url, { ...old, url: `${elsewhere}/a.nzb` })), 'an old link, another one');
    assertOpenAgain(await play(withContents(url, { ...now, ref: 'not-a-known-one' })), 'a link no longer known');
    assertOpenAgain(await play(withContents(url, { ...now, ref: { nzbUrl: `${elsewhere}/b.nzb` } })), 'a link with no reference');
    assertOpenAgain(await play(url.split('?')[0]), 'a link with nothing in it');
    const seek = await play(withContents(url, { ...old, url: films[0].link }), 'bytes=0-99');
    assert.equal(seek.status, 206);
    assertBytes(seek.body, sayOpenAgain.subarray(0, 100));
    const kept = await play(withContents(url, { ...now, url: `${elsewhere}/c.nzb`, title: 'Another', indexer: 'Another' }));
    assertBytes(kept.body, media(films[0].tag), 'the kept Source plays');
    assert.deepEqual(asked, [], 'nothing else is asked');
  });

  const FILE = `${root}/config/stream-links.jsonl`;
  const DAY = 86_400_000;
  /** The app started again `days` later, as its kept links see it. */
  const daysLater = async (days) => {
    await world.kill();
    const older = fs.readFileSync(FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((l) => ({ ...l, at: l.at - days * DAY }));
    fs.writeFileSync(FILE, older.map((l) => JSON.stringify(l) + '\n').join(''));
    await forgetLists();
  };

  await check('a stop in the middle of a write loses no other link, nor the next list\'s', async () => {
    const before = entryOf(await filmList(), films[1]);
    await world.kill();
    fs.appendFileSync(FILE, '{"ref":"cut-off","at":17');
    await world.restart();
    const late = { tag: 'linkfilm5', title: `${NAME}.2160p.UHD.BluRay.x265-LINK5`, size: 50 * GB };
    late.link = keyed(backend.addMovie(late.tag, late.title, media(late.tag)));
    const after = entryOf(await list('movie', FILM, [late, ...films]), late);
    await forgetLists();
    assertBytes((await play(before)).body, media(films[1].tag), 'the link from before');
    assertBytes((await play(after)).body, media(late.tag), 'the next list\'s new link');
  });

  await check('a link plays for 90 days after its Source was last listed or played, and a play keeps it', async () => {
    const streams = await filmList();
    const [watched, other] = [entryOf(streams, films[1]), entryOf(streams, films[2])];
    await daysLater(89);
    assertBytes((await play(watched)).body, media(films[1].tag), 'after 89 days');
    await daysLater(2);
    assertBytes((await play(watched)).body, media(films[1].tag), 'played since');
    assertOpenAgain(await play(other), 'not listed or played for 91 days');
  });

  await check('a video that is gone mid-watch: Pulse Hunt\'s link and the entry\'s go on with another Source of the list', async () => {
    const streams = await filmList();
    assertBytes((await play(streams[0].url)).body, media(films[0].tag), 'Pulse Hunt plays the first Source');
    backend.setFirstByteFault(films[0].tag, 'missing');
    const from = world.log().length;
    const next = (await play(streams[0].url, 'bytes=20-')).body.toString();
    assert.ok(films.slice(1).some((f) => media(f.tag).toString().endsWith(next) && next.length > 20), `another film's video: ${next.slice(0, 200)}`);
    assert.match(world.log().slice(from), /no longer available — Regeneration on backup/);
    const entry = await play(entryOf(streams, films[0]));
    assertBytes(entry.body, media(films[1].tag), 'the entry goes on down the list');
  });

  await check('the Sources kept for links have a limit: the one longest unused goes first', async () => {
    await world.kill();
    fs.rmSync(FILE, { force: true });
    const { linkRefsOf, linkedSource } = await import(`${root}/dist/play/streamLinks.js`);
    const source = (n) => ({ nzbUrl: `http://127.0.0.1/${n}.nzb`, title: `Source ${n}`, indexerName: 'Link indexer' });
    const first = linkRefsOf(Array.from({ length: 90_000 }, (_, n) => source(n)));
    assert.deepEqual(linkRefsOf([source(0)]), [first[0]], 'the same Source keeps its reference');
    linkRefsOf([source(90_000)]);
    assert.equal(linkedSource(first[1]), undefined, 'the longest unused is gone');
    assert.equal(linkedSource(first[0])?.title, 'Source 0', 'the one listed since is kept');
    assert.equal(linkedSource(first[2])?.title, 'Source 2');
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop().catch(() => {});
  servers.forEach((s) => { s.closeAllConnections?.(); s.close(); });
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
