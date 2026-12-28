// The first start after 0.9.3: a clicked entry whose link was gone left a dead mark of the whole Release, so a copy on
// another indexer was in no list. As the app starts, each such mark becomes its indexer's alone (`linkOnly`), as the app
// writes it now. Every other mark, and the ready Sources, stay as they were saved. The app's own search, list, play route
// and hunt run over the saved files; the indexers, the title services and the Yamata Reactor are stand-ins.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/gone-link-marks-upgrade.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';
import { standInReactor } from './stand-in-reactor.ts';

const E01 = 'S01[. _-]?E01(?!\\d)';
const url = (id: string) => `https://indexer.example/getnzb/${id}.nzb`;
type Saved = { title?: string; linkOnly?: boolean; backend?: string; error: { message: string }; createdAt: number };
/** A mark as 0.9.3 saved it. */
const mark = (message: string, more: Record<string, unknown> = {}) => ({
  title: 'Saved.Film.2024', indexerName: 'x', size: 5000,
  error: { message, isBadSource: true, isTimeout: false, isEpisodeSpecific: false }, createdAt: 1, expiresAt: 0, backend: 'kaiju', ...more,
});

const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener): Promise<string> => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const GONE = 'Marble.Orchard.2021.2160p.WEB-DL.H.265-GONE', BLOCKED = 'Marble.Orchard.2021.2160p.WEB-DL.H.265-BLCK';
/** An indexer that has both releases. `grabbed`: the NZBs it was asked for. */
async function makeIndexer(name: string) {
  const grabbed: string[] = [];
  const base = await listen((req, res) => {
    const at = new URL(req.url ?? '/', 'http://indexer');
    if (at.pathname.startsWith('/nzb/')) {
      const title = at.pathname.slice('/nzb/'.length, -'.nzb'.length);
      grabbed.push(title);
      res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${name}-${title}@x</segment></segments></file></nzb>`);
      return;
    }
    const items = [GONE, BLOCKED].map(t => `<item><title>${t}</title><guid>${name}-${t}</guid><link>${base}/nzb/${t}.nzb</link><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="20000000000"/></item>`).join('');
    res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
    res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="2"/>${items}</channel></rss>`);
  });
  return { name, grabbed, nzb: (title: string) => `${base}/nzb/${title}.nzb`, entry: { name, url: `${base}/api`, apiKey: 'k', enabled: true, caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } } };
}
const first = await makeIndexer('First'), second = await makeIndexer('Second');

const WRONG: Record<string, unknown> = {
  [url('gone404')]: mark('Failed to download NZB from Some Indexer: 404 Not Found'),
  [url('gone410')]: mark('Failed to download NZB from x: 410 Gone'),
  [url('gone300')]: mark('Indexer says the NZB is gone (code 300): No such item'),
  [`${url('pack')}::${E01}`]: mark('Failed to download NZB from x: 404 Not Found', { error: { message: 'Failed to download NZB from x: 404 Not Found', isBadSource: true, isTimeout: false, isEpisodeSpecific: true } }),
  [first.nzb(GONE)]: mark('Failed to download NZB from First: 404 Not Found', { title: GONE, indexerName: 'First' }),
};
const RIGHT: Record<string, unknown> = {
  [url('link-only')]: mark('Failed to download NZB from x: 404 Not Found', { linkOnly: true }),
  [url('hole')]: mark('Play-time check: a hole in its NZB', { linkOnly: true }),
  [url('invalid')]: mark('Invalid NZB content received (120 bytes)'),
  [url('large')]: mark('NZB from x is larger than the limit (100 bytes), skipped'),
  [url('check')]: mark('Play-time check: its archive is compressed'),
  [url('not-its-start')]: mark('Play-time check: Indexer says the NZB is gone (code 300): No such item'),
  [url('no-status')]: mark('Failed to download NZB from x: no answer'),
  [`${url('no-episode')}::${E01}`]: mark('Play-time check: no file of it is the asked episode', { error: { message: 'Play-time check: no file of it is the asked episode', isBadSource: true, isTimeout: false, isEpisodeSpecific: true } }),
  [first.nzb(BLOCKED)]: mark('Play-time check: missing articles', { title: BLOCKED, indexerName: 'First' }),
};
const READY = { [`${url('ready')}::Ready.Film.2024`]: { data: { nzoId: 'job', videoPath: 'fid', videoSize: 2048 }, indexerName: 'x', createdAt: 1, expiresAt: 0, backend: 'kaiju' } };

const redirected = redirectConfigDir('ck-gone-link-marks-');
const deadFile = path.join(redirected.tmpDir, 'dead-nzbs.json'), readyFile = path.join(redirected.tmpDir, 'healthy-nzbs.json');
const save = (file: string, what: unknown) => redirected.real.writeFileSync(file, typeof what === 'string' ? what : JSON.stringify(what));
const read = (file: string): Record<string, Saved> => JSON.parse(redirected.real.readFileSync(file, 'utf8') as string);
save(deadFile, { ...WRONG, ...RIGHT });
save(readyFile, READY);

// The app's start: its modules load the saved files.
let addon!: typeof import('../../src/addon/index.ts');
const startLog = await captureLogs(async () => { addon = await import('../../src/addon/index.ts'); });
const afterStart = read(deadFile), readyAfterStart = read(readyFile);

const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { config, configData } = await import('../../src/config/index.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { handleStream } = await import('../../src/play/streamHandler.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { decodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');

const reactor = await standInReactor(() => ({}));
setKaijuBackendForTests(createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] }));
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const at = new URL(cfg.url ?? '');
  if (at.hostname === '127.0.0.1') return cfg;
  cfg.adapter = async () => {
    if (at.host !== 'v3-cinemeta.strem.io') throw new AxiosError(`no stand-in for ${cfg.url}`, 'ECONNREFUSED', cfg);
    return { data: { meta: { id: 'tt9300001', imdb_id: 'tt9300001', type: 'movie', name: 'Marble Orchard', year: '2021', releaseInfo: '2021' } }, status: 200, statusText: 'OK', headers: {}, config: cfg };
  };
  return cfg;
});
const app = express();
app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ config, handleStream }));
const base = await listen(app);
after(() => {
  axios.interceptors.request.eject(interceptor);
  setKaijuBackendForTests(null);
  reactor.close();
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  redirected.restore();
});

/** What a start must leave alone; when a mark was made is set anew at every start. */
const kept = (marks: Record<string, unknown>) => Object.fromEntries(Object.entries(marks).map(([key, m]) => [key, { ...m as Saved, createdAt: 0 }]));
/** Starts the Source memory again over the files as they are now. */
let starts = 0;
const startAgain = async (): Promise<typeof import('../../src/play/sourceMemory.ts')> => {
  let memory!: typeof import('../../src/play/sourceMemory.ts');
  await captureLogs(async () => { memory = await import(`../../src/play/sourceMemory.ts?start=${++starts}`); });
  return memory;
};

test('a mark of the whole Release for a link that is gone becomes that indexer\'s alone, and nothing else of it changes', () => {
  const got = Object.fromEntries(Object.keys(WRONG).map(key => [key, afterStart[key]]));
  assert.deepEqual(kept(got), kept(Object.fromEntries(Object.entries(WRONG).map(([key, m]) => [key, { ...m as Saved, linkOnly: true }]))));
  assert.match(startLog, new RegExp(`${Object.keys(WRONG).length} dead mark\\(s\\) for a link one indexer took down`));
});

test('every other mark and the ready Sources stay as they were saved', () => {
  assert.deepEqual(kept(Object.fromEntries(Object.keys(RIGHT).map(key => [key, afterStart[key]]))), kept(RIGHT));
  assert.equal(Object.keys(afterStart).length, Object.keys(WRONG).length + Object.keys(RIGHT).length);
  assert.deepEqual(Object.entries(readyAfterStart).map(([key, r]) => [key, (r as unknown as { data: unknown }).data]), Object.entries(READY).map(([key, r]) => [key, r.data]));
});

test('through the app: the Release is listed and plays from the other indexer, its gone link is not asked for, and a blocked Release stays out', async () => {
  configData.indexers = [first.entry, second.entry] as never;
  configData.play = { ...config.play!, whenToResolve: 'on-tile-selection' }; // no Ambush: the hunt begins with the press
  const { streams } = await requestContext.run({ baseUrl: base, pathPrefix: '/stremio', manifestKey: 'laptop' }, () => addon.streamsFor('movie', 'tt9300001'));
  const entries = (streams as { url: string }[]).slice(1);
  assert.deepEqual(entries.map(e => decodeTileEnvelope(new URL(e.url).searchParams.get('t')!)!.title), [GONE]);
  const res = await fetch(entries[0].url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  await res.body?.cancel();
  assert.match(res.headers.get('location') ?? '', /\/play\/v\?/);
  assert.deepEqual([first.grabbed, second.grabbed], [[], [GONE]]);
});

test('a second start changes nothing more', async () => {
  save(deadFile, afterStart);
  await startAgain();
  assert.deepEqual(kept(read(deadFile)), kept(afterStart));
});

test('no file, an empty one, half a file and marks that are none: the app starts', async () => {
  redirected.real.rmSync(deadFile, { force: true });
  assert.equal((await startAgain()).memoryStats().failed, 0);
  for (const damaged of ['', '{}', '[]', 'null', JSON.stringify(WRONG).slice(0, 200), { [url('none')]: null }, { [url('no-error')]: { title: 'x' } }, { [url('no-words')]: { title: 'x', error: {} } }]) {
    save(deadFile, damaged);
    const memory = await startAgain();
    const source = { nzbUrl: url('new'), title: 'New.Film.2024', indexerName: 'x' };
    memory.remember({ source, dead: new Error('Play-time check: missing articles'), everyEpisode: true });
    assert.ok(memory.recall(source).dead, JSON.stringify(damaged));
  }
});

test('thousands of marks are each corrected', async () => {
  save(deadFile, Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [url(`many-${i}`), mark(i % 2 ? 'Failed to download NZB from x: 404 Not Found' : 'Play-time check: missing articles')])));
  await startAgain();
  const marks = Object.entries(read(deadFile));
  assert.equal(marks.length, 5000);
  assert.ok(marks.every(([, m]) => (m.linkOnly === true) === m.error.message.startsWith('Failed')));
});
