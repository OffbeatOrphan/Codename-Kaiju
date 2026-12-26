// Languages through saved search, late indexer merges, and restart persistence:
// verifies that indexer audio/subtitle languages and title originalLanguage survive
// streamsFor saved-search cache hits (with zero extra requests), late-source merges,
// and a fresh reload of config/regeneration-groups.json, and that pre-change v3 groups
// without these fields still open cleanly.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/languages-restart.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';

let regenWrites = 0;
let onRegenWrite: (() => void) | undefined;
const redirected = redirectConfigDir('ck-lang-restart-', {
  onRename: (_from, to) => {
    if (to.endsWith('regeneration-groups.json')) {
      regenWrites++;
      onRegenWrite?.();
    }
  },
});
const { tmpDir, real } = redirected;

function waitForRegenWrites(target: number): Promise<void> {
  if (regenWrites >= target) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${target} regeneration-groups.json write(s) (got ${regenWrites})`)), 5000);
    onRegenWrite = () => {
      if (regenWrites >= target) {
        onRegenWrite = undefined;
        clearTimeout(timer);
        resolve();
      }
    };
  });
}

// Import app modules AFTER redirectConfigDir so all config/ reads & writes hit tmpDir.
const { configData } = await import('../../src/config/index.ts');
const { streamsFor, clearSearchCache } = await import('../../src/addon/index.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { getRegenerationGroup, addToRegenerationGroup } = await import('../../src/play/regeneration.ts');
const { decodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');

const GB = 1_000_000_000;
const servers: http.Server[] = [];

async function makeIndexer(name: string, itemsXml: string, holdUntilRelease = false) {
  let requests = 0;
  let released = !holdUntilRelease;
  const held: (() => void)[] = [];
  const server = http.createServer((req, res) => {
    requests++;
    const base = `http://${req.headers.host}`;
    const send = () => {
      res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
      res.end(
        `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">`
        + `<channel><newznab:response offset="0" total="1"/>${itemsXml.replaceAll('@@STANDIN@@', base)}</channel></rss>`,
      );
    };
    if (!released) held.push(send);
    else send();
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    get requests() { return requests; },
    release() { released = true; held.splice(0).forEach(go => go()); },
    entry: {
      name,
      url: `http://127.0.0.1:${port}/api`,
      apiKey: 'k',
      enabled: true,
      caps: { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] },
    },
  };
}

const askedTitleUrls: string[] = [];
const interceptor = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return cfg;
  askedTitleUrls.push(`${url.host}${url.pathname}`);
  const respond = (data: unknown) => {
    cfg.adapter = async () => ({ data, status: 200, statusText: 'OK', headers: {}, config: cfg });
    return cfg;
  };
  if (url.host === 'v3-cinemeta.strem.io' && url.pathname === '/meta/movie/tt9954020.json') {
    return respond({ meta: { id: 'tt9954020', imdb_id: 'tt9954020', type: 'movie', name: 'Amber Crossing', year: '2024', releaseInfo: '2024', country: 'Japan' } });
  }
  if (url.host === 'api.themoviedb.org' && url.pathname === '/3/find/tt9954020') {
    return respond({
      movie_results: [{ id: 954020, title: 'Amber Crossing', original_title: 'Amber Crossing', original_language: 'ja', release_date: '2024-06-01', genre_ids: [18] }],
      tv_results: [],
    });
  }
  if (url.host === 'api.themoviedb.org' && url.pathname === '/3/movie/954020') {
    return respond({ id: 954020, title: 'Amber Crossing', release_date: '2024-06-01', runtime: 118, release_dates: { results: [] }, alternative_titles: { titles: [] } });
  }
  cfg.adapter = async () => { throw new AxiosError(`refused unexpected URL: ${cfg.url}`, 'ECONNREFUSED', cfg); };
  return cfg;
});

const savedConfig = {
  indexers: configData.indexers,
  searchConfig: configData.searchConfig,
  play: configData.play,
  devDiagnostics: configData.devDiagnostics,
};

after(() => {
  axios.interceptors.request.eject(interceptor);
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  clearSearchCache();
  Object.assign(configData, savedConfig);
  redirected.restore();
});

function groupIdFromStreams(streams: { url?: string }[]): string {
  for (const s of streams) {
    if (!s.url) continue;
    const t = new URL(s.url).searchParams.get('t');
    if (!t) continue;
    const env = decodeTileEnvelope(t);
    if (typeof env?.fbg === 'string') return env.fbg;
  }
  throw new Error('no regeneration group id (fbg) found in streams');
}

test('languages survive streamsFor saved search (0 extra requests), late merge, and restart; pre-change groups still open', async () => {
  const release = 'Amber.Crossing.2024.2160p.REMUX.HEVC-SYNTH';
  const idx1 = await makeIndexer(
    'AlphaIdx',
    `<item><title>${release}</title><guid>a1</guid><link>@@STANDIN@@/nzb/a1.nzb</link>`
    + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>`
    + `<newznab:attr name="size" value="${40 * GB}"/><newznab:attr name="language" value="Japanese"/></item>`,
  );
  const idx2 = await makeIndexer(
    'BetaIdx',
    `<item><title>${release}</title><guid>b1</guid><link>@@STANDIN@@/nzb/b1.nzb</link>`
    + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>`
    + `<newznab:attr name="size" value="${40 * GB}"/>`
    + `<newznab:attr name="language" value="English"/><newznab:attr name="subs" value="English"/><newznab:attr name="subs" value="French"/></item>`,
    true,
  );

  clearSearchCache();
  configData.indexers = [idx1.entry, idx2.entry];
  configData.searchConfig = { tmdbApiKey: 'test-tmdb-key' };
  configData.play = { ...savedConfig.play, whenToResolve: 'on-tile-selection' };
  configData.devDiagnostics = false;

  const ask = async () => {
    let out!: { streams: any[] };
    const logs = await captureLogs(async () => {
      out = await requestContext.run(
        { baseUrl: 'http://127.0.0.1:7000', pathPrefix: '', manifestKey: 'unit-lang-manifest' },
        () => streamsFor('movie', 'tt9954020'),
      );
    });
    return { streams: out.streams, logs };
  };

  // Observe late search completion deterministically via the stream handler's post-cacheList log line.
  const origLog = console.log;
  let lateDone = false;
  let resolveLate: (() => void) | undefined;
  const lateSettled = new Promise<void>(resolve => { resolveLate = resolve; });
  console.log = (...args: unknown[]) => {
    const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    if (line.includes('Late answer for movie tt9954020:')) {
      lateDone = true;
      resolveLate?.();
    }
    origLog(...args);
  };

  let firstStreams: any[];
  let cachedStreams: any[];
  try {
    // First ask: AlphaIdx answers first (early list), then BetaIdx is released as a late indexer.
    const writesBefore = regenWrites;
    const first = await ask();
    firstStreams = first.streams;
    idx2.release();
    if (first.logs.includes('The list for movie tt9954020 goes out while a search is still out')) {
      if (!lateDone) {
        await Promise.race([
          lateSettled,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for late answer')), 5000)),
        ]);
      }
      // Wait for addToRegenerationGroup to persist the merged late candidate to regeneration-groups.json.
      await waitForRegenWrites(writesBefore + 2);
    }
    const firstGroupId = groupIdFromStreams(firstStreams);
    const firstGroup = getRegenerationGroup(firstGroupId);
    assert.ok(firstGroup, 'regeneration group created');
    assert.equal(firstGroup.context.originalLanguage, 'ja');
    assert.deepEqual(firstGroup.candidates[0].indexerLanguages, ['Japanese', 'English'], 'late indexer languages merged into first group');
    assert.deepEqual(firstGroup.candidates[0].indexerSubtitles, ['English', 'French'], 'late indexer subtitles merged into first group');

    // Second ask: hits saved search with ZERO indexer or title service requests.
    const reqsBefore = [idx1.requests, idx2.requests, askedTitleUrls.length];
    cachedStreams = (await ask()).streams;
    assert.deepEqual([idx1.requests, idx2.requests, askedTitleUrls.length], reqsBefore, 'saved search hit makes zero indexer or title service requests');
  } finally {
    console.log = origLog;
  }

  const cachedGroupId = groupIdFromStreams(cachedStreams);
  const cachedGroup = getRegenerationGroup(cachedGroupId);
  assert.ok(cachedGroup, 'regeneration group created from saved search');
  assert.equal(cachedGroup.context.originalLanguage, 'ja');
  assert.equal(cachedGroup.candidates.length, 1);
  assert.deepEqual(cachedGroup.candidates[0].indexerLanguages, ['Japanese', 'English']);
  assert.deepEqual(cachedGroup.candidates[0].indexerSubtitles, ['English', 'French']);

  // Late candidate update merges additional languages onto the held candidate without losing existing ones.
  addToRegenerationGroup(cachedGroupId, [{
    ...cachedGroup.candidates[0],
    indexerLanguages: ['German'],
    indexerSubtitles: ['Spanish (Latin America)'],
  }]);
  const updatedGroup = getRegenerationGroup(cachedGroupId);
  assert.deepEqual(updatedGroup?.candidates[0].indexerLanguages, ['Japanese', 'English', 'German']);
  assert.deepEqual(updatedGroup?.candidates[0].indexerSubtitles, ['English', 'French', 'Spanish (Latin America)']);

  // Restart: fresh module load of regeneration.ts reads regeneration-groups.json from disk.
  const reloadRegen = (tag: string): Promise<typeof import('../../src/play/regeneration.ts')> =>
    import(`../../src/play/regeneration.ts?${tag}`);
  const reloaded = await reloadRegen('restart=1');
  const afterRestart = reloaded.getRegenerationGroup(cachedGroupId);
  assert.ok(afterRestart, 'regeneration group survives restart');
  assert.equal(afterRestart.context.originalLanguage, 'ja');
  assert.deepEqual(afterRestart.candidates[0].indexerLanguages, ['Japanese', 'English', 'German']);
  assert.deepEqual(afterRestart.candidates[0].indexerSubtitles, ['English', 'French', 'Spanish (Latin America)']);

  // Pre-change regeneration-groups.json (schema v3, without language fields) still opens cleanly.
  const regenFile = path.join(tmpDir, 'regeneration-groups.json');
  const preChange = [{
    version: 3,
    id: 'pre-change-group',
    candidates: [{
      nzbUrl: 'http://127.0.0.1/old.nzb',
      title: 'Amber.Crossing.2024.1080p.WEB-DL.H264-OLD',
      indexerName: 'AlphaIdx',
      size: 4 * GB,
      isSeasonPack: false,
      flow: 'sure',
    }],
    context: {
      sessionKey: 'unit-lang-manifest:movie:tt9954020::',
      type: 'movie',
      imdbId: 'tt9954020',
    },
    createdAt: Date.now(),
  }];
  real.writeFileSync(regenFile, JSON.stringify(preChange), { mode: 0o600 });

  const reloadedOld = await reloadRegen('restart=2');
  const openedOld = reloadedOld.getRegenerationGroup('pre-change-group');
  assert.ok(openedOld, 'pre-change v3 regeneration group still opens cleanly');
  assert.equal(openedOld.context.originalLanguage, undefined);
  assert.equal(openedOld.candidates[0].indexerLanguages, undefined);
  assert.equal(openedOld.candidates[0].indexerSubtitles, undefined);

  // Oversized or excessive language lists in regeneration-groups.json are bounded on load.
  const overLimit = 'x'.repeat(65);
  const atLimit = 'y'.repeat(64);
  const bloated = [{
    version: 3,
    id: 'bloated-lang-group',
    candidates: [
      {
        nzbUrl: 'http://127.0.0.1/bloated-1.nzb',
        title: 'Amber.Crossing.2024.1080p.WEB-DL.H264-BLOAT1',
        indexerName: 'AlphaIdx',
        size: 4 * GB,
        isSeasonPack: false,
        flow: 'sure',
        indexerLanguages: [overLimit, atLimit, ...Array.from({ length: 50 }, (_, i) => `audio-${i}`)],
        indexerSubtitles: [overLimit, ...Array.from({ length: 50 }, (_, i) => `sub-${i}`)],
      },
      {
        nzbUrl: 'http://127.0.0.1/bloated-2.nzb',
        title: 'Amber.Crossing.2024.1080p.WEB-DL.H264-BLOAT2',
        indexerName: 'AlphaIdx',
        size: 4 * GB,
        isSeasonPack: false,
        flow: 'sure',
        indexerLanguages: [overLimit],
        indexerSubtitles: ['   '],
      },
    ],
    context: {
      sessionKey: 'unit-lang-manifest:movie:tt9954020::',
      type: 'movie',
      imdbId: 'tt9954020',
    },
    createdAt: Date.now(),
  }];
  real.writeFileSync(regenFile, JSON.stringify(bloated), { mode: 0o600 });

  const reloadedBloated = await reloadRegen('restart=3');
  const openedBloated = reloadedBloated.getRegenerationGroup('bloated-lang-group');
  assert.ok(openedBloated, 'bloated regeneration group loads cleanly');
  assert.deepEqual(
    openedBloated.candidates[0].indexerLanguages,
    [atLimit, ...Array.from({ length: 31 }, (_, i) => `audio-${i}`)],
  );
  assert.deepEqual(
    openedBloated.candidates[0].indexerSubtitles,
    Array.from({ length: 32 }, (_, i) => `sub-${i}`),
  );
  assert.equal(openedBloated.candidates[1].indexerLanguages, undefined);
  assert.equal(openedBloated.candidates[1].indexerSubtitles, undefined);
});
