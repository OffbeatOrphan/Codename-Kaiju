// The Yamata Reactor is the only Backend: ready entries an earlier one left in the saved ready cache (untagged ones
// from before Backends, and ones tagged nzbdav or altmount) are never served; the Reactor prepares the Source and its
// own entry is reused.
// Real config, real stream route and prepare pipeline; the Backend is the fake Yamata Reactor.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createFakeReactor } from './parity/fake-reactor.mjs';
import { assertBytes } from './parity/bytes.mjs';
import { linkContents } from './parity/links.mjs';
import { useFakeNews } from './parity/fake-nntp.mjs';
import { saveLocalIndexer } from './parity/local-indexer.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const load = p => import(root + '/dist/' + p + '.js');
const report = { id: 'INT-BACKEND-SWITCH-READY-001', boundaries: ['Fake Yamata Reactor, synthetic media bytes', 'Saved NzbDAV and AltMount ready entries written as fixtures'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };
const media = Buffer.from('Codename: Kaiju backend switch bytes 0123456789abcdefghijklmnopqrstuvwxyz');
try {
  const reactor = await createFakeReactor(listen);
  // The config loads before the play modules (which read the ready cache written below).
  const { config, configData } = await load('config/index');
  saveLocalIndexer(configData, 'Switch'); // the Sources' NZBs are on loopback
  // Every Source is checked when it is played: the fake news server holds their articles.
  reactor.useNews(await useFakeNews(configData, config));
  await reactor.connect(load);
  const old = { title: 'Codename.Kaiju.Old.Movie.2026.1080p.WEB-DL.H264', tag: 'old' };
  const tagged = { title: 'Codename.Kaiju.Tagged.Movie.2026.1080p.WEB-DL.H264', tag: 'tagged' };
  const before = { title: 'Codename.Kaiju.Before.Movie.2026.1080p.WEB-DL.H264', tag: 'before' };
  const all = [old, tagged, before];
  for (const s of all) s.nzb = reactor.addMovie(s.tag, s.title, media);
  // What an earlier Backend left on disk: paths the Reactor never had.
  const entry = (s, backend) => ({ data: { nzoId: 'earlier-job', videoPath: `/content/Movies/${s.title}/${s.tag}.mkv`, videoSize: media.length },
    indexerName: 'Switch', createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, ...(backend ? { backend } : {}) });
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/healthy-nzbs.json', JSON.stringify({
    [`${old.nzb}::${old.title}`]: entry(old),
    [`${tagged.nzb}::${tagged.title}`]: entry(tagged, 'nzbdav'),
    [`${before.nzb}::${before.title}`]: entry(before, 'altmount'),
  }));

  const { default: express } = await import(root + '/node_modules/express/index.js');
  const { handleStream, prepareStream } = await load('play/streamHandler');
  const { getCacheEntries } = await load('play/streamCache');
  const { recall } = await load('play/sourceMemory');
  const findReadyStream = (nzbUrl, title) => recall({ nzbUrl, title }).ready ?? null; // a movie: no play context
  const { createPlayStreamRoutes } = await load('routes/play');
  const app = express();
  app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ config, handleStream }));
  const kaiju = await listen(app);
  const play = async s => {
    const t = linkContents({ nzbUrl: s.nzb, title: s.title, indexerName: 'Switch' }, { ty: 'movie' });
    const res = await fetch(`${kaiju}/stremio/synthetic-manifest/play/stream/movie.mkv?t=${t}`, { signal: AbortSignal.timeout(20000) });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  };

  // 1. An earlier Backend's entries are not offered as ready.
  assert.equal(getCacheEntries().ready.length, 0, 'an earlier Backend\'s ready entries are hidden');
  for (const s of all) assert.equal(findReadyStream(s.nzb, s.title), null, s.tag);

  // 2. Each Source plays through the Reactor, its NZB fetched and the Source handed over once.
  for (const s of all) {
    const r = await play(s);
    assert.equal(r.status, 200, s.tag); assertBytes(r.body, media);
    assert.equal(reactor.grabs.filter(g => g.tag === s.tag).length, 1, s.tag);
    assert.equal(reactor.handedFor(s.tag), 1, s.tag);
    assert.ok(!findReadyStream(s.nzb, s.title).videoPath.startsWith('/content/'), 'the ready entry is the Reactor\'s now');
  }
  assert.equal(getCacheEntries().ready.length, 3);

  // 3. Re-preparing reuses the Reactor's entry: nothing is asked of it again.
  const asked = reactor.prepares.length;
  const again = await prepareStream({ nzbUrl: old.nzb, title: old.title, indexerName: 'Switch' });
  assert.equal(again.videoPath, findReadyStream(old.nzb, old.title).videoPath);
  assert.deepEqual([reactor.prepares.length, reactor.grabs.length], [asked, 3], 'reuse must not prepare or fetch again');
  Object.assign(report, { status: 'pass' });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
