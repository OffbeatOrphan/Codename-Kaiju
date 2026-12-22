// Search error caching: an empty search result where an indexer failed or timed out must not be
// saved in the search cache, so the next request after recovery searches again immediately.
// Honest empty results (every indexer answered cleanly) and non-empty partial results (one indexer
// failed while another found a release) stay cached.
// Run: node --import tsx --test --test-force-exit tests/unit/search-error-cache.test.ts
import { test, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { configData } from '../../src/config/index.ts';
import { clearSearchCache, streamsFor } from '../../src/addon/index.ts';
import { kaijuSearch, type SearchContext } from '../../src/addon/searchOrchestrator.ts';
import { requestContext } from '../../src/requestContext.ts';
import { listRuleOf } from './list-rule-of.ts';
import { captureLogs } from './capture-logs.ts';
import { quiet } from './fake-indexers.ts';

type Mode =
  | 'finds'
  | 'nothing'
  | 'http-500'
  | 'http-429'
  | 'newznab-error'
  | 'timeout'
  | 'no-connection'
  | 'held-500'
  | 'held-finds';

interface FakeRelease {
  title: string;
  link: string;
  size: number;
}

interface HeldRequest {
  res: http.ServerResponse;
  respond: () => void;
}

const WAIT_TIMEOUT_MS = 5000;

const CAPS =
  '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
  + '<movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,imdbid,season,ep"/></searching></caps>';

const rss = (items: FakeRelease[]) =>
  `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>`
  + `<newznab:response offset="0" total="${items.length}"/>`
  + items.map(i =>
    `<item><title>${i.title}</title><guid>${i.title}</guid><link>${i.link}</link>`
    + `<pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate><newznab:attr name="size" value="${i.size}"/></item>`,
  ).join('')
  + `</channel></rss>`;

const servers: http.Server[] = [];

async function makeFakeIndexer(name: string) {
  let mode: Mode = 'finds';
  let searches = 0;
  let release: FakeRelease | undefined;
  const held: HeldRequest[] = [];
  const hung: http.ServerResponse[] = [];
  const heldWaiters: { count: number; resolve: () => void }[] = [];

  const hold = (res: http.ServerResponse, respond: () => void) => {
    held.push({ res, respond });
    for (let i = heldWaiters.length - 1; i >= 0; i--) {
      if (held.length >= heldWaiters[i].count) {
        const [{ resolve }] = heldWaiters.splice(i, 1);
        resolve();
      }
    }
  };

  const waitForHeld = (count: number, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> => {
    if (held.length >= count) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        count,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        const idx = heldWaiters.indexOf(waiter);
        if (idx >= 0) heldWaiters.splice(idx, 1);
        reject(new Error(`${name}: timed out waiting for ${count} held request(s) (got ${held.length})`));
      }, timeoutMs);
      heldWaiters.push(waiter);
    });
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '', 'http://127.0.0.1');
    if (u.searchParams.get('t') === 'caps') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(CAPS);
      return;
    }
    searches++;
    switch (mode) {
      case 'finds':
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(rss(release ? [release] : []));
        return;
      case 'nothing':
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end(rss([]));
        return;
      case 'http-500':
        res.writeHead(500);
        res.end('broken');
        return;
      case 'http-429':
        res.writeHead(429, { 'Retry-After': '60' });
        res.end('Too Many Requests');
        return;
      case 'newznab-error':
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        res.end('<?xml version="1.0" encoding="UTF-8"?><error code="500" description="Request limit reached"/>');
        return;
      case 'timeout':
        hung.push(res);
        return;
      case 'no-connection':
        res.socket?.destroy();
        return;
      case 'held-500':
        hold(res, () => {
          res.writeHead(500);
          res.end('broken');
        });
        return;
      case 'held-finds':
        hold(res, () => {
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(rss(release ? [release] : []));
        });
        return;
    }
  });

  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  return {
    name,
    baseUrl,
    get searches() { return searches; },
    setMode(m: Mode) { mode = m; },
    setRelease(r: FakeRelease) { release = r; },
    waitForHeld,
    async releaseHeld(expectedCount?: number): Promise<void> {
      if (expectedCount !== undefined) await waitForHeld(expectedCount);
      if (mode === 'held-500') mode = 'http-500';
      if (mode === 'held-finds') mode = 'finds';
      const batch = held.splice(0);
      if (batch.length === 0) return;
      await new Promise<void>((resolve, reject) => {
        let remaining = batch.length;
        const timer = setTimeout(() => {
          reject(new Error(`${name}: timed out waiting for ${remaining}/${batch.length} released response(s) to finish`));
        }, WAIT_TIMEOUT_MS);
        for (const entry of batch) {
          let settled = false;
          const onDone = () => {
            if (settled) return;
            settled = true;
            if (--remaining === 0) {
              clearTimeout(timer);
              resolve();
            }
          };
          entry.res.once('finish', onDone);
          entry.res.once('close', onDone);
          entry.respond();
        }
      });
    },
    dropHung() {
      for (const r of hung.splice(0)) r.socket?.destroy();
    },
    entry(backup = false) {
      return {
        name,
        url: `${baseUrl}/api`,
        apiKey: `key-${name.toLowerCase()}`,
        enabled: true,
        ...(backup ? { backup: true } : {}),
        caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'season', 'ep'] },
      };
    },
  };
}

// Track late search completion deterministically via the stream handler's post-cacheList log line,
// without any fixed sleeps. Installed once around captureLogs so no microtask gap exists.
const lateDone = new Set<string>();
const lateWaiters = new Map<string, (() => void)[]>();
const pendingSettles: (() => Promise<void>)[] = [];

function observeLateLine(line: string): void {
  const match = /Late answer for (?:movie|series) (tt\d+):/.exec(line);
  if (!match) return;
  const imdbId = match[1];
  lateDone.add(imdbId);
  const waiters = lateWaiters.get(imdbId);
  if (waiters) {
    lateWaiters.delete(imdbId);
    for (const resolve of waiters) resolve();
  }
}

function waitForLateDone(imdbId: string, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
  if (lateDone.has(imdbId)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onDone = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const list = lateWaiters.get(imdbId);
      if (list) {
        const idx = list.indexOf(onDone);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) lateWaiters.delete(imdbId);
      }
      reject(new Error(`timed out waiting for late answer to settle for ${imdbId}`));
    }, timeoutMs);
    const list = lateWaiters.get(imdbId) ?? [];
    list.push(onDone);
    lateWaiters.set(imdbId, list);
  });
}

const origConsoleLog = console.log;
const origConsoleError = console.error;
const origConsoleWarn = console.warn;
let suppressLateNoise = false;
console.log = (...args: unknown[]) => {
  const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  observeLateLine(line);
  if (!suppressLateNoise) origConsoleLog(...args);
};
console.error = (...args: unknown[]) => {
  if (!suppressLateNoise) origConsoleError(...args);
};
console.warn = (...args: unknown[]) => {
  if (!suppressLateNoise) origConsoleWarn(...args);
};

// Serve synthetic Cinemeta metadata and refuse any other external host; allow loopback indexers through.
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return cfg;
  if (url.host === 'v3-cinemeta.strem.io') {
    const match = /^\/meta\/(movie|series)\/(tt\d+)\.json$/.exec(url.pathname);
    cfg.adapter = async () => {
      if (!match) return { data: {}, status: 404, statusText: 'Not Found', headers: {}, config: cfg };
      const [, type, id] = match;
      const num = id.slice(-3);
      return {
        data: {
          meta: {
            id,
            imdb_id: id,
            type,
            name: `Synthetic Title ${num}`,
            year: '2020',
            releaseInfo: '2020',
            country: 'United States',
            ...(type === 'series' ? {
              videos: [1, 2, 3].map(e => ({
                id: `${id}:1:${e}`,
                season: 1,
                episode: e,
                number: e,
                name: `Part ${e}`,
                released: `2020-01-0${e}T00:00:00.000Z`,
              })),
            } : {}),
          },
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: cfg,
      };
    };
    return cfg;
  }
  cfg.adapter = async () => {
    throw new AxiosError(`refused external host ${url.host}`, 'ECONNREFUSED', cfg);
  };
  return cfg;
});

const saved = {
  indexers: configData.indexers,
  searchConfig: configData.searchConfig,
  devDiagnostics: configData.devDiagnostics,
  play: configData.play,
};
const savedSearchTimeout = process.env.SEARCH_TIMEOUT;

const alpha = await makeFakeIndexer('Alpha');
const beta = await makeFakeIndexer('Beta');
const gamma = await makeFakeIndexer('Gamma');

after(() => {
  if (savedSearchTimeout === undefined) delete process.env.SEARCH_TIMEOUT;
  else process.env.SEARCH_TIMEOUT = savedSearchTimeout;
  console.log = origConsoleLog;
  console.error = origConsoleError;
  console.warn = origConsoleWarn;
  axios.interceptors.request.eject(interceptor);
  alpha.dropHung();
  beta.dropHung();
  gamma.dropHung();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  clearSearchCache();
  Object.assign(configData, saved);
});

beforeEach(() => {
  process.env.SEARCH_TIMEOUT = '1';
  lateDone.clear();
  clearSearchCache();
  configData.searchConfig = {};
  configData.devDiagnostics = false;
  configData.play = { ...saved.play, whenToResolve: 'on-tile-selection' };
  configData.indexers = [alpha.entry(false), beta.entry(false)];
});

afterEach(async () => {
  for (const settle of pendingSettles.splice(0)) await settle();
});

let seq = 100;
function nextTitle(type: 'movie' | 'series' = 'movie') {
  const n = ++seq;
  const imdb = `tt9920${n}`;
  const id = type === 'movie' ? imdb : `${imdb}:1:1`;
  const stem = `Synthetic.Title.${n}.${type === 'movie' ? '2020' : 'S01E01'}.1080p.WEB.H264`;
  alpha.setRelease({ title: `${stem}-ALPHA`, link: `${alpha.baseUrl}/${n}.nzb`, size: 8_000_000_000 });
  beta.setRelease({ title: `${stem}-BETA`, link: `${beta.baseUrl}/${n}.nzb`, size: 5_000_000_000 });
  gamma.setRelease({ title: `${stem}-GAMMA`, link: `${gamma.baseUrl}/${n}.nzb`, size: 4_000_000_000 });
  return { type, id };
}

const hasIndexer = (streams: any[], name: string) => JSON.stringify(streams).includes(`🗂️ ${name}`);

async function askStreams(type: 'movie' | 'series', id: string) {
  const imdbId = id.split(':')[0];
  lateDone.delete(imdbId);
  const before: [number, number] = [alpha.searches, beta.searches];
  let out!: { streams: any[] };
  const logs = await captureLogs(async () => {
    out = await requestContext.run(
      { baseUrl: 'http://127.0.0.1:7000', pathPrefix: '', manifestKey: 'unit-test-manifest' },
      () => streamsFor(type, id),
    );
  });
  for (const line of logs.split('\n')) observeLateLine(line);
  const hasLate = logs.includes(`The list for ${type} ${imdbId} goes out while a search is still out`);
  let settled = !hasLate;
  const settle = async () => {
    if (settled) return;
    suppressLateNoise = true;
    try {
      await waitForLateDone(imdbId);
      settled = true;
    } finally {
      suppressLateNoise = false;
    }
  };
  if (hasLate) pendingSettles.push(settle);
  return {
    streams: out.streams,
    searches: [alpha.searches - before[0], beta.searches - before[1]] as [number, number],
    settle,
  };
}

const ERROR_MODES: Mode[] = ['http-500', 'timeout', 'http-429', 'newznab-error', 'no-connection'];

for (const mode of ERROR_MODES) {
  test(`every indexer errors (${mode}): empty result is not cached and recovers on the next ask`, async () => {
    const { type, id } = nextTitle('movie');
    alpha.setMode(mode);
    beta.setMode(mode);

    const first = await askStreams(type, id);
    assert.equal(first.streams.length, 0, 'first ask returns empty when all indexers error');
    assert.ok(first.searches[0] > 0 && first.searches[1] > 0, 'both indexers were searched');

    alpha.setMode('finds');
    beta.setMode('nothing');
    const second = await askStreams(type, id);
    await second.settle();
    assert.ok(second.searches[0] > 0, `expected second ask to search Alpha again after ${mode}`);
    assert.ok(second.streams.length > 0, 'recovered release is listed');
    assert.ok(hasIndexer(second.streams, 'Alpha'), 'recovered Alpha release is present');
  });

  test(`one indexer errors (${mode}) and one is honestly empty: empty result is not cached and recovers on the next ask`, async () => {
    const { type, id } = nextTitle('movie');
    alpha.setMode(mode);
    beta.setMode('nothing');

    const first = await askStreams(type, id);
    assert.equal(first.streams.length, 0, 'first ask returns empty');

    alpha.setMode('finds');
    beta.setMode('nothing');
    const second = await askStreams(type, id);
    await second.settle();
    assert.ok(second.searches[0] > 0, `expected second ask to search Alpha again when Alpha had ${mode}`);
    assert.ok(second.streams.length > 0, 'recovered release is listed');
    assert.ok(hasIndexer(second.streams, 'Alpha'), 'recovered Alpha release is present');
  });
}

test('series episode where every indexer returns HTTP 500 is not cached and recovers on the next ask', async () => {
  const { type, id } = nextTitle('series');
  alpha.setMode('http-500');
  beta.setMode('http-500');

  const first = await askStreams(type, id);
  assert.equal(first.streams.length, 0);

  alpha.setMode('finds');
  beta.setMode('nothing');
  const second = await askStreams(type, id);
  await second.settle();
  assert.ok(second.searches[0] > 0, 'series search retries after recovery');
  assert.ok(hasIndexer(second.streams, 'Alpha'));
});

test('backup indexer failure combos are not cached and recover on the next ask', async () => {
  configData.indexers = [alpha.entry(false), beta.entry(true)];

  for (const [primaryMode, backupMode, recoverPrimary, recoverBackup, expectedIndexer] of [
    ['http-500', 'http-500', 'finds', 'nothing', 'Alpha'],
    ['http-500', 'nothing', 'finds', 'nothing', 'Alpha'],
    ['nothing', 'http-429', 'nothing', 'finds', 'Beta'],
  ] as [Mode, Mode, Mode, Mode, string][]) {
    const { type, id } = nextTitle('movie');
    alpha.setMode(primaryMode);
    beta.setMode(backupMode);

    const first = await askStreams(type, id);
    assert.equal(first.streams.length, 0, `first ask empty for ${primaryMode}/${backupMode}`);
    assert.ok(first.searches[0] > 0 && first.searches[1] > 0, `both primary and backup asked for ${primaryMode}/${backupMode}`);

    alpha.setMode(recoverPrimary);
    beta.setMode(recoverBackup);
    const second = await askStreams(type, id);
    await second.settle();
    assert.ok(second.searches[0] > 0, `expected retry after ${primaryMode}/${backupMode}`);
    if (expectedIndexer === 'Beta') {
      assert.ok(second.searches[1] > 0, `expected backup retry after ${primaryMode}/${backupMode}`);
    }
    assert.ok(hasIndexer(second.streams, expectedIndexer), `expected recovered ${expectedIndexer} release for ${primaryMode}/${backupMode}`);
  }
});

test('control: both indexers honestly empty stays cached (0 searches on second ask)', async () => {
  const { type, id } = nextTitle('movie');
  alpha.setMode('nothing');
  beta.setMode('nothing');

  const first = await askStreams(type, id);
  assert.equal(first.streams.length, 0);
  assert.ok(first.searches[0] > 0 && first.searches[1] > 0);

  alpha.setMode('finds');
  beta.setMode('finds');
  const second = await askStreams(type, id);
  assert.deepEqual(second.searches, [0, 0], 'honest empty result must stay cached');
  assert.equal(second.streams.length, 0);
});

test('control: one indexer errors while another finds a release stays cached (0 searches on second ask)', async () => {
  const { type, id } = nextTitle('movie');
  alpha.setMode('http-500');
  beta.setMode('finds');

  const first = await askStreams(type, id);
  assert.ok(first.streams.length > 0);
  assert.ok(hasIndexer(first.streams, 'Beta'));
  await first.settle();

  alpha.setMode('finds');
  beta.setMode('finds');
  const second = await askStreams(type, id);
  assert.deepEqual(second.searches, [0, 0], 'non-empty partial result must stay cached');
  assert.ok(hasIndexer(second.streams, 'Beta'));
});

test('control: fast release from one indexer with late HTTP 500 from another stays cached', async () => {
  const { type, id } = nextTitle('movie');
  alpha.setMode('held-500');
  beta.setMode('finds');

  const first = await askStreams(type, id);
  assert.ok(first.streams.length > 0);
  assert.ok(hasIndexer(first.streams, 'Beta'));

  // Wait for both of Alpha's movie queries (imdb + text) to be held, release all, then wait for late cache write.
  await alpha.releaseHeld(2);
  await first.settle();

  alpha.setMode('finds');
  beta.setMode('finds');
  const second = await askStreams(type, id);
  assert.deepEqual(second.searches, [0, 0], 'non-empty result after late error must stay cached');
  assert.ok(hasIndexer(second.streams, 'Beta'));
});

test('kaijuSearch reports allAnswered accurately across main, late, and deferred askBackups answers', async () => {
  const movieCtx = (n: number): SearchContext => ({
    type: 'movie',
    imdbId: `tt9930${n}`,
    title: `Synthetic Title ${n}`,
    year: '2020',
    isAnime: false,
  });

  // Main answer: honest empty vs one indexer erroring.
  const ctx1 = movieCtx(101);
  alpha.setMode('nothing');
  beta.setMode('nothing');
  let answer = await quiet(() => kaijuSearch(ctx1, listRuleOf(ctx1)));
  assert.equal(answer.indexer.length, 0);
  assert.equal(answer.allAnswered, true);

  alpha.setMode('http-500');
  beta.setMode('nothing');
  answer = await quiet(() => kaijuSearch(ctx1, listRuleOf(ctx1)));
  assert.equal(answer.indexer.length, 0);
  assert.equal(answer.allAnswered, false);

  // Late answer: early answer has allAnswered === false; late reflects whether the slow indexer answered.
  const { id } = nextTitle('movie');
  const num = Number(id.slice(-3));
  const ctx2 = movieCtx(num);
  alpha.setMode('held-finds');
  beta.setMode('finds');
  answer = await quiet(() => kaijuSearch(ctx2, listRuleOf(ctx2)));
  assert.ok(answer.late, 'expected early answer with pending late promise');
  assert.equal(answer.allAnswered, false, 'early answer is incomplete while slow indexer is still out');
  await alpha.releaseHeld(2);
  let late = await quiet(() => answer.late!);
  assert.equal(late.allAnswered, true, 'late answer is complete once slow indexer succeeds');
  assert.ok(late.indexer.length > 0);

  alpha.setMode('held-500');
  beta.setMode('finds');
  answer = await quiet(() => kaijuSearch(ctx2, listRuleOf(ctx2)));
  assert.ok(answer.late);
  await alpha.releaseHeld(2);
  late = await quiet(() => answer.late!);
  assert.equal(late.allAnswered, false, 'late answer reports false when slow indexer fails');

  // Deferred askBackups: reports true when primary and backup answered, false when backup errors.
  configData.indexers = [alpha.entry(false), beta.entry(true)];
  alpha.setMode('finds');
  beta.setMode('nothing');
  answer = await quiet(() => kaijuSearch(ctx2, listRuleOf(ctx2)));
  assert.equal(answer.backup?.backup, 'not needed');
  assert.ok(answer.askBackups, 'askBackups is offered when primary found a sure release');
  let deferred = await quiet(() => answer.askBackups!());
  assert.equal(deferred.allAnswered, true, 'deferred backup answer reports true when primary and backup answered');

  beta.setMode('http-500');
  deferred = await quiet(() => answer.askBackups!());
  assert.equal(deferred.allAnswered, false, 'deferred backup answer reports false when backup errored');

  // Multi-primary deferred askBackups: one primary finds sure, another primary errors (firstAnswered === false),
  // backup answers cleanly -> deferred askBackups still reports allAnswered === false.
  configData.indexers = [alpha.entry(false), beta.entry(false), gamma.entry(true)];
  alpha.setMode('finds');
  beta.setMode('http-500');
  gamma.setMode('nothing');
  answer = await quiet(() => kaijuSearch(ctx2, listRuleOf(ctx2)));
  assert.equal(answer.backup?.backup, 'not needed');
  assert.ok(answer.askBackups, 'askBackups is offered when one primary found a sure release');
  deferred = await quiet(() => answer.askBackups!());
  assert.equal(deferred.allAnswered, false, 'deferred backup answer keeps firstAnswered === false even when backup succeeds');
});
