// Real-binary Yamata Reactor parity world: runs the compiled Rust `kaiju-distributor` binary
// over a real Unix domain `control.sock`, backed by a loopback fake NNTP server and local NZB HTTP server,
// wired through Codename: Kaiju's real Express play routes (`src/routes/play.ts`, `src/play/streamHandler.ts`,
// `src/backends/kaiju.ts`). Zero mocks on the Reactor or streaming pipeline.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeNntp } from './fake-nntp.mjs';
import { findReactorBinary } from './reactor-binary.mjs';
import { saveLocalIndexer } from './local-indexer.mjs';
import { noneRests } from './no-rests.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const REAL_CONFIG_DIR = path.join(REPO_ROOT, 'config');

/**
 * Redirect reads/writes under `<repo>/config` to a disposable temp dir so tests never touch workspace `config/`.
 * Must be called BEFORE importing `src/config/index.ts`.
 */
export function isolateConfigDir(prefix = 'ck-parity-kaiju-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const mapPath = p => {
    const s = String(p);
    if (s === REAL_CONFIG_DIR) return tmpDir;
    if (s.startsWith(REAL_CONFIG_DIR + path.sep)) return path.join(tmpDir, s.slice(REAL_CONFIG_DIR.length + 1));
    return p;
  };
  const orig = {};
  for (const fn of ['existsSync', 'statSync', 'lstatSync', 'mkdirSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'chmodSync', 'rmSync', 'unlinkSync']) {
    orig[fn] = fs[fn];
    fs[fn] = (p, ...rest) => orig[fn](mapPath(p), ...rest);
  }
  orig.renameSync = fs.renameSync;
  fs.renameSync = (from, to) => orig.renameSync(mapPath(from), mapPath(to));
  return {
    tmpDir,
    restore() {
      for (const [k, fn] of Object.entries(orig)) fs[k] = fn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

/** Load an application module from `A4_APP_ROOT/dist/` (namespace CI) or `src/` (direct tsx run). */
async function loadApp(relPath) {
  const a4 = process.env.A4_APP_ROOT;
  if (a4) return import(path.join(a4, 'dist', `${relPath}.js`));
  return import(path.join(REPO_ROOT, 'src', `${relPath}.ts`));
}

/**
 * Boot a complete real-binary Yamata Reactor world:
 *  - loopback fake NNTP provider (with multi-part yEnc)
 *  - local HTTP NZB indexer server (supports status overrides for indexer-down tests)
 *  - real compiled `kaiju-distributor` child process on Unix `control.sock` with `-data` & `-cache`
 *  - real Express app serving `/stremio/:manifestKey/play/stream/*` and `/stremio/:manifestKey/play/v`
 */
export async function createKaijuReactorWorld(opts = {}) {
  const binPath = opts.binPath ?? findReactorBinary();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reactor-parity-'));
  const dataDir = path.join(workDir, 'reactor-catalog');
  const cacheDir = path.join(workDir, 'reactor-cache');
  const savedBackendId = process.env.BACKEND_ID;
  const savedReactorBin = process.env.KAIJU_REACTOR_BIN;

  process.env.BACKEND_ID = 'kaiju';
  process.env.KAIJU_REACTOR_BIN = binPath;

  const news = await startFakeNntp();
  const provider = { ...news.provider('Parity News'), connections: 8 };

  // Local HTTP NZB server
  const nzbs = new Map();
  let indexerStatus = 0;
  const nzbRequests = [];
  const servers = [];
  const listen = async handler => {
    const s = http.createServer(handler);
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    servers.push(s);
    return `http://127.0.0.1:${s.address().port}`;
  };

  const indexerBase = await listen((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const tag = u.pathname.replace(/^\/|\.nzb$/g, '');
    nzbRequests.push(tag);
    if (indexerStatus) {
      res.writeHead(indexerStatus, { 'Retry-After': '60' });
      res.end('indexer unavailable');
      return;
    }
    const xml = nzbs.get(tag);
    if (!xml) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/x-nzb' });
    res.end(xml);
  });

  const { config, configData } = await loadApp('config/index');
  configData.healthChecks = { ...config.healthChecks, enabled: true, providers: [provider] };
  saveLocalIndexer(configData); // the Sources' NZBs are on loopback
  /** A Source a suite hands the Reactor without an indexer's name is that local indexer's, as a played one is. */
  const named = (backend) => {
    for (const ask of ['prepare', 'check']) {
      if (typeof backend[ask] !== 'function') continue;
      const real = backend[ask].bind(backend);
      // The world's own asks wait for the answer; the app's say who waits.
      backend[ask] = (source, opts) => real({ indexerName: 'Parity', ...source }, { lane: 'blocking', ...opts });
    }
    return backend;
  };

  const { createKaijuBackend, setKaijuBackendForTests } = await loadApp('backends/index');
  const { linkRefsOf } = await loadApp('play/streamLinks');
  const { handleStream } = await loadApp('play/streamHandler');
  const { createPlayStreamRoutes } = await loadApp('routes/play');
  const { clearReadyCache, forgetDeadSources } = await loadApp('play/sourceMemory');
  const { default: express } = await import('express');

  const settings = {
    check_ahead: false,
    ...(opts.settings ?? {}),
  };

  let reactor = named(createKaijuBackend({
    binPath,
    dataDir,
    cacheDir,
    getProviders: () => [provider],
    getVerifyTls: () => false,
    getSettings: () => settings,
  }));

  const startAndConfigure = async () => {
    reactor.start();
    const err = await reactor.configure();
    assert.equal(err, '', `Yamata Reactor configure failed: ${err}`);
    const h = await reactor.health();
    assert.ok(h?.configured, 'Yamata Reactor should report configured=true');
    setKaijuBackendForTests(reactor);
  };
  await startAndConfigure();

  const app = express();
  let openPlays = 0;
  let wakePlays = () => {};
  app.use((_req, res, next) => {
    openPlays++;
    res.once('close', () => { openPlays--; wakePlays(); });
    next();
  });
  app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ config, handleStream }));
  const kaijuBase = await listen(app);

  const linkToken = ({ nzbUrl, title, indexerName = 'Parity' }, rest = {}) => {
    const [ref] = linkRefsOf([{ nzbUrl, title, indexerName }]);
    return Buffer.from(JSON.stringify({ ref, title, ...rest })).toString('base64url');
  };

  return {
    binPath,
    dataDir,
    cacheDir,
    news,
    provider,
    kaijuBase,
    indexerBase,
    nzbRequests,
    get reactor() { return reactor; },
    addNzb(tag, xml) {
      nzbs.set(tag, xml);
      return `${indexerBase}/${encodeURIComponent(tag)}.nzb`;
    },
    setIndexerDown(status) { indexerStatus = status; },
    movieUrl(nzbUrl, title, extra = {}) {
      const t = linkToken({ nzbUrl, title }, { ty: 'movie', ...extra });
      return `${kaijuBase}/stremio/parity-biome/play/stream/movie.mkv?t=${t}`;
    },
    seriesUrl(nzbUrl, title, season, episode, { pack = false, epcount = 3 } = {}) {
      const t = linkToken({ nzbUrl, title }, {
        ty: 'series',
        season,
        episode,
        ...(pack ? { seasonpack: 1, epcount } : {}),
      });
      return `${kaijuBase}/stremio/parity-biome/play/stream/series.mkv?t=${t}`;
    },
    async play(url, { range, method = 'GET', redirect = 'follow' } = {}) {
      const res = await fetch(url, {
        method,
        headers: range ? { Range: range } : {},
        redirect,
        signal: AbortSignal.timeout(30_000),
      });
      return {
        status: res.status,
        headers: res.headers,
        body: Buffer.from(await res.arrayBuffer()),
      };
    },
    async playsEnded() {
      while (openPlays > 0) await new Promise(r => { wakePlays = r; });
    },
    noneRests: () => noneRests(loadApp),
    clearMemory() {
      clearReadyCache();
      forgetDeadSources();
    },
    /** Stop the Rust child process and boot a fresh one over the same `-data` and `-cache` folders. */
    async restartReactor() {
      await reactor.stop();
      reactor = named(createKaijuBackend({
        binPath,
        dataDir,
        cacheDir,
        getProviders: () => [provider],
        getVerifyTls: () => false,
        getSettings: () => settings,
      }));
      await startAndConfigure();
    },
    async close() {
      setKaijuBackendForTests(null);
      await reactor.stop();
      for (const s of servers) {
        s.closeAllConnections();
        await new Promise(r => s.close(() => r()));
      }
      await news.close();
      if (savedBackendId === undefined) delete process.env.BACKEND_ID;
      else process.env.BACKEND_ID = savedBackendId;
      if (savedReactorBin === undefined) delete process.env.KAIJU_REACTOR_BIN;
      else process.env.KAIJU_REACTOR_BIN = savedReactorBin;
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}
