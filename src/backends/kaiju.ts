/**
 * Yamata Reactor Backend (`kaiju`): communicates with the Rust Yamata Reactor binary
 * (`kaiju-distributor`) over a private Unix domain socket (`control.sock`).
 *
 * Implements the Backend slot (`src/backends/types.ts`) strictly against
 * its CONTRACT.md (`distributor/`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { KAIJU_CAPABILITIES } from './capabilities.js';
import { passwordOf } from './nzbPassword.js';
import { grabSourceNzb } from './sourceNzb.js';
import { dropCachedNzb } from '../health/nzbContentCache.js';
import {
  GoesLastError,
  PrepareCancelledError,
  ReactorBusyError,
  seasonEpisodeOf,
  sourceFailure,
  type Backend,
  type BackendHealth,
  type BackendSource,
  type BackendStatus,
  type CacheClearResult,
  type CacheClearScope,
  type CheckedSource,
  type MediaRequest,
  type NzbHole,
  type PrepareOptions,
  type PreparedVideo,
  type ProbeOptions,
  type WhoWaits,
} from './types.js';
import { appProvider, config, configData, CONFIG_FILE } from '../config/index.js';
import { CALL_TIMEOUT_MS, errorOf, jsonObject, openSocketStream, socketCall, worked, type OpenStream, type SocketReply } from '../distributor/ipc.js';
import { createProgram, filteredChildEnv, READY_LIMIT_MS } from '../distributor/program.js';
import type { DistributorNotice, LoginTestResult } from '../distributor/types.js';
import { requestContext } from '../requestContext.js';
import type { UsenetProvider } from '../types.js';
import { cleanFilePath } from '../utils/cleanFilePath.js';
import { logStep, timeStep } from '../utils/stepTiming.js';
import { evictReadyByVideoPath, readySourceOf } from '../play/sourceMemory.js';

/** The plan's connections when the provider names none (the Usenet form shows the same 20). */
export const DEFAULT_PLAN_CONNECTIONS = 20;
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** A showing is over when no player asked for its video for this long: a seek or a pause closes the stream too. */
export const SHOWING_OVER_MS = 10 * 60_000;

const NOT_RUNNING = 'the Yamata Reactor is not running';
const LOGIN_TEST_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 10_000;
const CANCEL_TIMEOUT_MS = 5_000;
/** A press on a job the Reactor does not know yet, for it still reads the request: it is raised again after this. */
const RAISE_AGAIN_MS = 50;
const CLEAR_TIMEOUT_MS = 30_000;
/** The Reactor's disk cache in its `-cache` folder (`FOLDER` in distributor/crates/reactor/src/stream.rs). */
const REACTOR_CACHE_FOLDER = /^articles-\d+$/;
const DEFAULT_PREPARE_TIMEOUT_MS = 300_000;
const CONFIG_RETRY_MS = { first: 1_000, most: 30_000 };
const NOTICES_RETRY_MS = { first: 250, most: 10_000 };

export interface ReactorProviderSpec {
  id: string;
  host: string;
  port: number;
  tls: boolean;
  verifyTls: boolean;
  username: string;
  password: string;
  connections: number;
  priority?: number;
  backbone?: string;
  accountType: 'unlimited' | 'block';
}

export interface ReactorCacheCaps {
  memoryBytes?: number;
  diskBytes?: number;
}

export interface ReactorLimits {
  maxPrepares?: number | null;
  maxStreams?: number | null;
  maxStreamsPerBiome?: number | null;
}

export interface ReactorPoolHealth {
  plan: number;
  playback: number;
  open: number;
  busy: number;
  login_error?: string;
}

export interface ReactorProviderHealth {
  id: string;
  plan: number;
  open: number;
  busy: number;
  priority: number;
  login_error: string;
}

export interface ReactorHealth {
  configured: boolean;
  pool: ReactorPoolHealth;
  providers: ReactorProviderHealth[];
  playing: boolean;
  copies: number;
}

export interface ReactorLiveCopy {
  id: string;
  backend: string;
  playing: boolean;
  total: number;
  checked: number;
  ahead: number;
  read: number;
  missing: number;
  play_bucket: number;
  ahead_bucket: number;
  buckets: string;
}

export interface ReactorLiveNow {
  plan: number;
  open: number;
  busy: number;
  by_copy: Record<string, number>;
  other: number;
  copies: ReactorLiveCopy[];
}

export interface ReactorTimings {
  parseMs: number;
  gateMs: number;
  archiveMs: number;
  durationMs: number;
  totalMs: number;
}

/** What the Reactor found a video in, in its CONTRACT.md's words, which the step lines carry to the check tools. */
export type ArchiveKind = 'plain' | 'rar4' | 'scrambled-rar4' | 'rar5' | 'scrambled-rar5' | '7z' | '.001' | 'encrypted';

/** The kinds that are archives: `.001` is a video cut into plain pieces. */
const ARCHIVES: ReadonlySet<ArchiveKind> = new Set<ArchiveKind>(['rar4', 'scrambled-rar4', 'rar5', 'scrambled-rar5', '7z', 'encrypted']);

/** How many videos' lengths are remembered. */
const LENGTHS_KEPT = 500;

export interface ReactorPrepared {
  fileId: string;
  key: string;
  name: string;
  size: number;
  mime: string;
  durationSec: number | null;
  archiveKind: ArchiveKind;
  libraryHit: boolean;
  timings: ReactorTimings;
}

interface ReactorApiError {
  error: string;
  isBadSource: boolean;
  sourceOnly: boolean;
  episodeOnly: boolean;
  reason: string;
  hole?: NzbHole;
}

export interface KaijuBackendOptions {
  /** Override the reactor binary path (tests). */
  binPath?: string;
  /** Connect directly to an already-listening control.sock without spawning a child (tests). */
  socketPath?: string;
  /** Persistent catalog folder passed via `-data`. */
  dataDir?: string;
  /** Persistent disk cache folder passed via `-cache`. */
  cacheDir?: string;
  /** Optional provider list reader (defaults to saved config). */
  getProviders?: () => UsenetProvider[];
  /** Optional TLS verification toggle reader (defaults to saved config). */
  getVerifyTls?: () => boolean;
  /** Optional tuning settings reader (defaults to saved config). */
  getSettings?: () => Record<string, unknown>;
  /** Optional cache caps. */
  cache?: ReactorCacheCaps;
  /** Optional concurrency limits. */
  limits?: ReactorLimits;
}

export interface KaijuBackend extends Backend {
  readonly id: 'kaiju';
  start(): void;
  stop(): Promise<void>;
  configure(): Promise<string>;
  health(): Promise<ReactorHealth | null>;
  reactorHealth(): Promise<BackendHealth | null>;
  live(): Promise<ReactorLiveNow | null>;
  loginTest(p: {
    host: string;
    port: number;
    useTLS: boolean;
    username: string;
    password: string;
    verifyTlsCertificates?: boolean;
  }): Promise<LoginTestResult>;
  clearCache(scope: CacheClearScope): Promise<CacheClearResult>;
  cacheBytes(): Promise<number>;
  onNotice(listener: (n: DistributorNotice) => void): () => void;
  /** A player's stream of this video opened: keeps its showing alive until all streams close. Returns an idempotent end callback. */
  streamOpened(videoPath: string): () => void;
  /** Whether this video was marked dead for a big hole: once its showing ended, or at once when nobody watched it. */
  hasBigHole(videoPath: string): boolean;
  /** Clear a prior big-hole mark once the video is prepared again and its first byte served. */
  preparedAgain(videoPath: string): void;
  /** The video's length in seconds, when the Reactor read it since the app started. */
  lengthOf(videoPath: string): number | undefined;
  /** Current control.sock path when ready, else null. */
  socketPath(): string | null;
}

const env = (name: string): string => process.env[name]?.trim() ?? '';

/** Where the program can be, best first: the image (`/app/kaiju-distributor`), then a build of this checkout
 *  (`distributor/target/`), keeping earlier `yamata-reactor/` and `distributor/rust/target/` fallback locations. */
export function reactorBinCandidates(appDir = '/app', repoRoot = REPO_ROOT): string[] {
  const name = 'kaiju-distributor';
  return [
    path.join(appDir, name),
    path.join(appDir, 'yamata-reactor', name),
    ...['distributor/target', 'distributor/rust/target'].flatMap(target =>
      ['release', 'debug'].map(profile => path.join(repoRoot, target, profile, name))),
  ];
}

/** The Yamata Reactor's program: the one asked for, else the environment's, else the first candidate that is there. With
 *  none there it is the first, so the failed start names where the image has it. */
export function resolveReactorBin(explicit?: string, candidates = reactorBinCandidates()): string {
  if (explicit?.trim()) return explicit.trim();
  const fromEnv = env('KAIJU_REACTOR_BIN') || env('KAIJU_DISTRIBUTOR_BIN');
  if (fromEnv) return fromEnv;
  return candidates.find(bin => fs.statSync(bin, { throwIfNoEntry: false })?.isFile()) ?? candidates[0];
}

/** Deterministic, URL-safe, secret-free catalog key for a Source and optional episode. */
export function preparedKey(source: Pick<BackendSource, 'nzbUrl' | 'title' | 'episodePattern'>): string {
  const normalizedUrl = source.nzbUrl.replace(/\.nzb&/, '.nzb?');
  const se = seasonEpisodeOf(source.episodePattern);
  const ep = se ? `S${String(se.season).padStart(2, '0')}E${String(se.episode).padStart(2, '0')}` : (source.episodePattern ?? '');
  return crypto.createHash('sha256').update(`${normalizedUrl}\0${source.title}\0${ep}`).digest('hex');
}

function isNotice(n: Record<string, unknown> | null): boolean {
  return !!n && (n.type === 'hole' || n.type === 'big_hole') && typeof n.copy === 'string'
    && [n.missing, n.at, n.of].every(v => typeof v === 'number');
}

function parseApiError(reply: SocketReply): ReactorApiError {
  const obj = jsonObject(reply.body);
  const rawHole = obj?.hole && typeof obj.hole === 'object' ? obj.hole as Record<string, unknown> : undefined;
  const hole: NzbHole | undefined = rawHole && typeof rawHole.file === 'string'
    ? { file: rawHole.file, ...(typeof rawHole.article === 'number' ? { article: rawHole.article } : {}) }
    : undefined;
  return {
    error: errorOf(reply),
    isBadSource: obj?.isBadSource === true,
    sourceOnly: obj?.sourceOnly === true,
    episodeOnly: obj?.episodeOnly === true,
    reason: typeof obj?.reason === 'string' ? obj.reason : '',
    ...(hole ? { hole } : {}),
  };
}

function parsePrepared(body: string): ReactorPrepared | null {
  const obj = jsonObject(body);
  if (!obj || typeof obj.fileId !== 'string' || typeof obj.name !== 'string' || typeof obj.size !== 'number') {
    return null;
  }
  return obj as unknown as ReactorPrepared;
}

/** What the Reactor answered of a prepare, for its prepare step line (the program writes gate step lines of its own,
 *  not this one). A library hit's numbers are all 0, so they are left out. */
function stepNumbers(p: ReactorPrepared | null): Record<string, unknown> {
  if (!p) return { ok: false };
  const t = p.libraryHit ? undefined : p.timings;
  return {
    archive_kind: p.archiveKind, ...(p.libraryHit ? { library_hit: true } : {}),
    ...(t ? { parse_ms: t.parseMs, gate_ms: t.gateMs, archive_ms: t.archiveMs, duration_ms: t.durationMs } : {}),
  };
}

function toPreparedVideo(prepared: ReactorPrepared, jobId: string): PreparedVideo {
  return {
    nzoId: jobId,
    videoPath: prepared.fileId,
    videoSize: prepared.size,
    offered: [prepared.name],
  };
}

/** A dropped connection in the Reactor's name: the player's route takes a raw one (ECONNRESET, "aborted") for the player
 *  leaving, and answers nobody. */
const connectionFailed = (err: NodeJS.ErrnoException): Error =>
  new Error(`the Yamata Reactor's connection failed (${err.code === 'ECONNRESET' ? 'it was dropped' : err.code ?? err.message})`, { cause: err });

/** Unix-socket request with AbortSignal + optional timeout and response header access. */
function socketRequest(
  socketPath: string,
  method: string,
  urlPath: string,
  opts: {
    body?: unknown;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    discardBody?: boolean;
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new PrepareCancelledError());
      return;
    }
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string | number> = {
      ...(opts.headers ?? {}),
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
    };

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const req = http.request({ socketPath, method, path: urlPath, headers, agent: false }, res => {
      const status = res.statusCode ?? 0;
      const resHeaders = res.headers;
      if (opts.discardBody && status >= 200 && status < 300) {
        res.resume();
        res.destroy();
        finish(() => resolve({ status, headers: resHeaders, body: '' }));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => finish(() => resolve({ status, headers: resHeaders, body: Buffer.concat(chunks).toString('utf8') })));
      res.on('error', err => finish(() => reject(connectionFailed(err))));
      res.on('close', () => finish(() => reject(new Error('the Yamata Reactor closed the connection early'))));
    });

    const onAbort = (): void => {
      req.destroy();
      finish(() => reject(new PrepareCancelledError()));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = opts.timeoutMs && opts.timeoutMs > 0
      ? setTimeout(() => {
        req.destroy();
        finish(() => reject(new Error('the Yamata Reactor did not answer in time')));
      }, opts.timeoutMs)
      : undefined;
    timer?.unref?.();

    req.on('error', err => finish(() => reject(connectionFailed(err))));
    req.end(payload);
  });
}

/** A control socket that may not be ready yet, with waiters notified when it is or stops. */
function awaitedSocket(initial: string | null = null) {
  let current: string | null = initial;
  const waiting = new Set<{ resolve: (p: string) => void; reject: (err: Error) => void }>();
  const release = (settle: (w: { resolve: (p: string) => void; reject: (err: Error) => void }) => void): void => {
    const all = [...waiting];
    waiting.clear();
    all.forEach(settle);
  };
  return {
    get path() { return current; },
    set(socketPath: string): void {
      current = socketPath;
      release(w => w.resolve(socketPath));
    },
    clear(why: string): void {
      current = null;
      release(w => w.reject(new Error(why)));
    },
    wait(ms: number): Promise<string> {
      if (current) return Promise.resolve(current);
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve: (p: string) => { clearTimeout(timer); resolve(p); },
          reject: (err: Error) => { clearTimeout(timer); reject(err); },
        };
        const timer = setTimeout(() => {
          waiting.delete(waiter);
          reject(new Error('the Yamata Reactor did not start in time'));
        }, ms);
        timer.unref?.();
        waiting.add(waiter);
      });
    },
  };
}

export function createKaijuBackend(options: KaijuBackendOptions = {}): KaijuBackend {
  const secrets = new Set<string>();
  const noticeListeners = new Set<(n: DistributorNotice) => void>();
  const directSocket = options.socketPath ?? null;
  const ready = awaitedSocket(directSocket);

  /** Active/recent showings keyed by videoPath (fileId): tracks open streams and any big hole found ahead. */
  interface Showing {
    open: number;
    over?: NodeJS.Timeout;
    bigHole?: DistributorNotice;
  }
  const showings = new Map<string, Showing>();
  /** Logged check-ahead holes per videoPath (`${type}/${at}`), cleared only on `preparedAgain`. */
  const loggedHoles = new Map<string, Set<string>>();
  /** Videos marked dead for a big hole. */
  const holed = new Set<string>();
  /** The videos whose every piece is checked, and for how many Device profiles each: two can have the same one. */
  const piecesChecked = new Map<string, number>();
  /** A check's begin and end reach the program in the order they were asked for. */
  let checkCalls: Promise<unknown> = Promise.resolve();
  /** Each video's length, for the log's playing times: the newest ones. */
  const lengths = new Map<string, number>();
  function noteLength(p: ReactorPrepared | null): void {
    if (typeof p?.durationSec !== 'number' || !(p.durationSec > 0)) return;
    lengths.delete(p.fileId);
    lengths.set(p.fileId, p.durationSec);
    if (lengths.size > LENGTHS_KEPT) lengths.delete(lengths.keys().next().value!);
  }

  let configChain: Promise<string> = Promise.resolve('');
  let taken = '';
  let configRetry: NodeJS.Timeout | undefined;
  let configWait = CONFIG_RETRY_MS.first;
  let lastConfigError = '';
  let notices: OpenStream | undefined;
  let noticesRetry: NodeJS.Timeout | undefined;

  const bigHoleWords = (n: DistributorNotice): string => `${n.missing} pieces missing, a big hole at ${n.at} of ${n.of}`;

  function showingOf(videoPath: string): Showing {
    let showing = showings.get(videoPath);
    if (!showing) {
      showing = { open: 0 };
      showings.set(videoPath, showing);
    }
    return showing;
  }

  function logHole(n: DistributorNotice): void {
    if (n.of <= 0) return;
    let logged = loggedHoles.get(n.copy);
    if (!logged) {
      logged = new Set();
      loggedHoles.set(n.copy, logged);
    }
    const holeKey = `${n.type}/${n.at}`;
    if (logged.has(holeKey)) return;
    logged.add(holeKey);
    const source = readySourceOf(n.copy);
    logStep({
      step: 'check_ahead_hole',
      source: source?.indexerName,
      title: source?.title,
      ms: 0,
      ok: n.type !== 'big_hole',
      result: n.type,
      missing: n.missing,
      at: n.at,
      of: n.of,
    });
  }

  function showingOver(videoPath: string, showing: Showing): void {
    showings.delete(videoPath);
    if (!showing.bigHole || holed.has(videoPath)) return;
    evictReadyByVideoPath(videoPath, true, `Gate: ${bigHoleWords(showing.bigHole)}`);
    holed.add(videoPath);
  }

  function endLater(videoPath: string, showing: Showing): void {
    clearTimeout(showing.over);
    showing.over = setTimeout(() => showingOver(videoPath, showing), SHOWING_OVER_MS);
    showing.over.unref();
  }

  function handleNotice(n: DistributorNotice): void {
    if (n.type === 'big_hole' && holed.has(n.copy)) return;
    logHole(n);
    // A small hole changes no showing, and makes none: one made here would never end.
    if (n.type !== 'big_hole') return;
    const showing = showingOf(n.copy);
    showing.bigHole ??= n;
    // Nor is the copy that would play changed under way: a press plays it, and the hole counts once its check ends.
    if (showing.open > 0 || showing.over || piecesChecked.has(n.copy)) return;
    // Nobody watches it: it is dead at once. A video not yet remembered as ready is still being prepared, and there is
    // nothing to mark: the hole is kept for the end of its showing.
    if (readySourceOf(n.copy)) showingOver(n.copy, showing);
    else endLater(n.copy, showing);
  }

  function keepSecret(...values: (string | undefined)[]): void {
    for (const v of values) if (v && v.length >= 3) secrets.add(v);
  }

  /** `password`: the release's own, taken out of what is said of it alone. Kept for every line, one that is the release's
   *  name would take that name out of the program's step lines. */
  function redact(text: string, password = ''): string {
    let out = text;
    for (const secret of [...secrets, ...(password.length >= 3 ? [password] : [])].sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, '[redacted]');
    return out;
  }

  // Exact prefix preserved for container readiness monitoring (`🧭 Distributor: ready`).
  const log = (message: string): void => console.log(`🧭 Distributor: ${redact(message)}`);

  const dataDir = (): string =>
    options.dataDir || env('KAIJU_REACTOR_DATA_DIR') || path.join(path.dirname(CONFIG_FILE), 'reactor-catalog');
  const cacheDir = (): string =>
    options.cacheDir || env('KAIJU_REACTOR_CACHE_DIR') || path.join(path.dirname(CONFIG_FILE), 'reactor-cache');

  const getProviders = (): UsenetProvider[] => options.getProviders?.() ?? config.healthChecks?.providers ?? [];
  const getVerifyTls = (): boolean => options.getVerifyTls?.() ?? (config.healthChecks?.verifyTlsCertificates !== false);
  const getSettings = (): Record<string, unknown> =>
    options.getSettings?.() ?? ((configData.distributor?.settings ?? {}) as Record<string, unknown>);

  /** The provider the Usenet page shows (appProvider), as the list the wire takes: a backup saved long ago would be used
   *  unseen, with no way to switch it off. */
  function wireProviders(): ReactorProviderSpec[] {
    const p = appProvider(getProviders());
    if (!p) return [];
    keepSecret(p.host, p.username, p.password);
    const tls = p.useTLS !== false;
    return [{
      id: p.id || 'provider-0',
      host: p.host,
      port: p.port || (tls ? 563 : 119),
      tls,
      verifyTls: getVerifyTls(),
      username: p.username ?? '',
      password: p.password ?? '',
      connections: p.connections && p.connections > 0 ? p.connections : DEFAULT_PLAN_CONNECTIONS,
      accountType: 'unlimited',
    }];
  }

  function openNotices(socketPath: string, wait = NOTICES_RETRY_MS.first): void {
    const askedAt = Date.now();
    notices = openSocketStream(socketPath, 'GET', '/v1/notices', undefined, {
      onLine(line) {
        const raw = jsonObject(line);
        if (!isNotice(raw)) return;
        const notice = raw as unknown as DistributorNotice;
        handleNotice(notice);
        for (const listener of [...noticeListeners]) {
          try {
            listener(notice);
          } catch (err) {
            log(`a notice's listener failed: ${(err as Error).message}`);
          }
        }
      },
      onEnd(refusal) {
        if (ready.path !== socketPath) return;
        if (Date.now() - askedAt > NOTICES_RETRY_MS.most) wait = NOTICES_RETRY_MS.first;
        if (wait === NOTICES_RETRY_MS.first) log(`the notices ended${refusal ? `: ${errorOf(refusal)}` : ''}, asking for them again`);
        noticesRetry = setTimeout(() => openNotices(socketPath, Math.min(NOTICES_RETRY_MS.most, wait * 2)), wait).unref();
      },
    });
  }

  function childGone(): void {
    if (!directSocket) ready.clear('the Yamata Reactor stopped');
    taken = '';
    configWait = CONFIG_RETRY_MS.first;
    clearTimeout(configRetry);
    clearTimeout(noticesRetry);
    notices?.close();
    notices = undefined;
  }

  const program = createProgram({
    command: socketPath => {
      const data = dataDir();
      const cache = cacheDir();
      fs.mkdirSync(data, { recursive: true, mode: 0o700 });
      fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
      return [resolveReactorBin(options.binPath), ['-socket', socketPath, '-data', data, '-cache', cache]];
    },
    env: () => filteredChildEnv(),
    log,
    onReady(socketPath) {
      ready.set(socketPath);
      void configure();
      openNotices(socketPath);
    },
    onGone: childGone,
  });

  const isRunning = (): boolean => directSocket !== null || program.running;

  async function requireSocket(timeoutMs = CALL_TIMEOUT_MS): Promise<string> {
    if (ready.path) return ready.path;
    if (!isRunning()) throw new Error(NOT_RUNNING);
    return ready.wait(timeoutMs);
  }

  async function sendConfig(): Promise<string> {
    if (!isRunning()) return NOT_RUNNING;
    const body: Record<string, unknown> = {
      providers: wireProviders(),
      settings: getSettings(),
      ...(options.cache ? { cache: options.cache } : {}),
      ...(options.limits ? { limits: options.limits } : {}),
    };
    const text = JSON.stringify(body);
    if (ready.path && taken === text) return '';

    let refused = false;
    try {
      const deadline = Date.now() + CALL_TIMEOUT_MS;
      const sock = await requireSocket(READY_LIMIT_MS);
      const reply = await socketCall(sock, 'POST', '/v1/config', body, Math.max(1, deadline - Date.now()));
      refused = reply.status >= 400 && reply.status < 500;
      if (!worked(reply)) throw new Error(errorOf(reply));
      const answer = jsonObject(reply.body);
      if (!answer || typeof answer.providers !== 'number' || typeof answer.connections !== 'number') {
        throw new Error('the Yamata Reactor returned an invalid config reply');
      }
      lastConfigError = '';
      configWait = CONFIG_RETRY_MS.first;
      clearTimeout(configRetry);
      if (ready.path === sock) taken = text;
      return '';
    } catch (err) {
      const message = redact((err as Error).message);
      if (message !== lastConfigError) log(`config failed: ${message}`);
      lastConfigError = message;
      if (!refused && ready.path) {
        clearTimeout(configRetry);
        configRetry = setTimeout(() => void configure(), configWait).unref();
        configWait = Math.min(CONFIG_RETRY_MS.most, configWait * 2);
      }
      return message;
    }
  }

  function configure(): Promise<string> {
    const sent = configChain.then(sendConfig);
    configChain = sent;
    return sent;
  }

  async function getJson(urlPath: string, timeoutMs = CALL_TIMEOUT_MS): Promise<Record<string, unknown> | null> {
    if (!ready.path) return null;
    const reply = await socketCall(ready.path, 'GET', urlPath, undefined, timeoutMs).catch(() => null);
    return reply && worked(reply) ? jsonObject(reply.body) : null;
  }

  async function health(): Promise<ReactorHealth | null> {
    const raw = await getJson('/v1/health');
    if (!raw || typeof raw.configured !== 'boolean') return null;
    const pool = (raw.pool ?? {}) as Record<string, unknown>;
    const rawProviders = Array.isArray(raw.providers) ? raw.providers : [];
    return {
      configured: raw.configured,
      pool: {
        plan: typeof pool.plan === 'number' ? pool.plan : 0,
        playback: typeof pool.playback === 'number' ? pool.playback : 0,
        open: typeof pool.open === 'number' ? pool.open : 0,
        busy: typeof pool.busy === 'number' ? pool.busy : 0,
        ...(typeof pool.login_error === 'string' && pool.login_error ? { login_error: redact(pool.login_error) } : {}),
      },
      providers: rawProviders.map(entry => {
        const p = (entry ?? {}) as Record<string, unknown>;
        return {
          id: typeof p.id === 'string' ? p.id : '',
          plan: typeof p.plan === 'number' ? p.plan : 0,
          open: typeof p.open === 'number' ? p.open : 0,
          busy: typeof p.busy === 'number' ? p.busy : 0,
          priority: typeof p.priority === 'number' ? p.priority : 0,
          login_error: typeof p.login_error === 'string' ? redact(p.login_error) : '',
        };
      }),
      playing: raw.playing === true,
      copies: typeof raw.copies === 'number' ? raw.copies : 0,
    };
  }

  async function reactorHealth(): Promise<BackendHealth | null> {
    const h = await health();
    if (!h) return null;
    const playing = h.playing ? (await live())?.copies?.filter(c => c.playing).length || 1 : 0;
    return {
      configured: h.configured,
      open: h.pool.open,
      busy: h.pool.busy,
      plan: h.pool.plan,
      playback: h.pool.playback,
      playing,
      loginError: h.pool.login_error ?? '',
    };
  }

  async function live(): Promise<ReactorLiveNow | null> {
    const raw = await getJson('/v1/live');
    if (!raw || typeof raw.plan !== 'number') return null;
    return raw as unknown as ReactorLiveNow;
  }

  async function loginTest(p: {
    host: string;
    port: number;
    useTLS: boolean;
    username: string;
    password: string;
    verifyTlsCertificates?: boolean;
  }): Promise<LoginTestResult> {
    keepSecret(p.host, p.username, p.password);
    const tls = p.useTLS !== false;
    const body = {
      host: p.host,
      port: p.port || (tls ? 563 : 119),
      tls,
      verifyTls: p.verifyTlsCertificates ?? getVerifyTls(),
      username: p.username ?? '',
      password: p.password ?? '',
    };
    try {
      const sock = await requireSocket(CALL_TIMEOUT_MS);
      const reply = await socketCall(sock, 'POST', '/v1/login-test', body, LOGIN_TEST_TIMEOUT_MS);
      const answer = jsonObject(reply.body);
      if (!worked(reply) || !answer) throw new Error(errorOf(reply));
      const message = typeof answer.message === 'string' ? redact(answer.message) : '';
      return {
        ok: answer.ok === true,
        message,
        ...(typeof answer.code === 'number' ? { code: answer.code } : {}),
      };
    } catch (err) {
      return { ok: false, message: redact((err as Error).message) };
    }
  }

  async function clearCache(scope: CacheClearScope): Promise<CacheClearResult> {
    const sock = await requireSocket(CALL_TIMEOUT_MS);
    const reply = await socketCall(sock, 'POST', '/v1/cache/clear', { scope }, CLEAR_TIMEOUT_MS);
    if (!worked(reply)) throw new Error(redact(errorOf(reply)));
    const answer = jsonObject(reply.body);
    if (!answer || typeof answer.freedBytes !== 'number') {
      throw new Error('the Yamata Reactor returned an invalid cache clear reply');
    }
    return {
      scope: answer.scope === 'all' ? 'all' : 'cache',
      freedBytes: answer.freedBytes,
    };
  }

  /**
   * The video on disk, counted here in the Reactor's cache folder: it does not say its size itself. One file after the
   * other, so that a full cache (thousands of small files) never holds up the app's other reads. What the Reactor has in
   * memory alone is not in it, so a clearing can free more.
   */
  async function cacheBytes(): Promise<number> {
    const sizeOf = async (dir: string): Promise<number> => {
      let bytes = 0;
      for (const entry of await fs.promises.readdir(dir, { withFileTypes: true }).catch(gone)) {
        const at = path.join(dir, entry.name);
        if (entry.isDirectory()) bytes += await sizeOf(at);
        else if (entry.isFile()) bytes += (await fs.promises.lstat(at).catch(() => null))?.size ?? 0;
      }
      return bytes;
    };
    /** A folder not made yet, or deleted by the Reactor meanwhile, holds nothing. */
    const gone = (err: NodeJS.ErrnoException): fs.Dirent[] => {
      if (err.code === 'ENOENT') return [];
      throw err;
    };
    let bytes = 0;
    for (const entry of await fs.promises.readdir(cacheDir(), { withFileTypes: true }).catch(gone)) {
      if (entry.isDirectory() && REACTOR_CACHE_FOLDER.test(entry.name)) bytes += await sizeOf(path.join(cacheDir(), entry.name));
    }
    return bytes;
  }

  async function cancel(jobId: string): Promise<void> {
    if (!ready.path || !jobId) return;
    await socketCall(ready.path, 'DELETE', `/v1/jobs/${encodeURIComponent(jobId)}`, undefined, CANCEL_TIMEOUT_MS).catch(() => {});
  }

  /** Tells the Reactor that a viewer waits for job `jobId` now, while `isOut` says that it is still asked for. */
  async function raise(socketPath: string, jobId: string, isOut: () => boolean): Promise<void> {
    while (isOut()) {
      const reply = await socketCall(socketPath, 'POST', `/v1/jobs/${encodeURIComponent(jobId)}/raise`, undefined, CANCEL_TIMEOUT_MS).catch(() => null);
      if (reply && (worked(reply) || jsonObject(reply.body)?.reason !== 'unknown_job')) return;
      await delay(RAISE_AGAIN_MS);
    }
  }

  function askCheck(method: 'POST' | 'DELETE', videoPath: string, body?: unknown): void {
    // Without it nothing is worse than before: a playing film is checked by the program itself.
    checkCalls = checkCalls.then(async () => {
      if (ready.path) await socketCall(ready.path, method, `/v1/check/${encodeURIComponent(videoPath)}`, body, CANCEL_TIMEOUT_MS);
    }).catch(() => {});
  }

  function checkEveryPiece(videoPath: string, release: { title: string; indexer?: string }): () => void {
    const before = piecesChecked.get(videoPath) ?? 0;
    piecesChecked.set(videoPath, before + 1);
    if (before === 0) askCheck('POST', videoPath, { release });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = piecesChecked.get(videoPath)! - 1;
      if (left > 0) {
        piecesChecked.set(videoPath, left);
        return;
      }
      piecesChecked.delete(videoPath);
      const showing = showings.get(videoPath);
      if (showing && showing.open === 0 && !showing.over) showingOver(videoPath, showing);
      askCheck('DELETE', videoPath);
    };
  }

  async function findPrepared(source: BackendSource): Promise<PreparedVideo | null> {
    if (!ready.path) return null;
    const key = preparedKey(source);
    const reply = await socketCall(ready.path, 'GET', `/v1/prepared?key=${encodeURIComponent(key)}`, undefined, CALL_TIMEOUT_MS).catch(() => null);
    if (!reply || !worked(reply)) return null;
    const prepared = parsePrepared(reply.body);
    noteLength(prepared);
    return prepared ? toPreparedVideo(prepared, prepared.fileId) : null;
  }

  async function stillPrepared(mediaPath: string): Promise<boolean> {
    if (!ready.path) return false;
    const fileId = cleanFilePath(mediaPath);
    if (!fileId) return false;
    try {
      const reply = await socketRequest(ready.path, 'HEAD', `/v1/stream/${encodeURIComponent(fileId)}`, {
        timeoutMs: PROBE_TIMEOUT_MS,
        discardBody: true,
      });
      return reply.status === 200 || reply.status === 206;
    } catch {
      return false;
    }
  }

  /** Throws why a prepare the Reactor refused failed, never with the `password` it was sent. */
  function throwRefusal(reply: SocketReply, password?: string): never {
    const refusal = parseApiError(reply);
    if (reply.status === 409 && refusal.reason === 'cancelled') {
      throw new PrepareCancelledError();
    }
    if (reply.status === 503 && refusal.reason === 'busy') {
      throw new ReactorBusyError(redact(refusal.error, password));
    }
    if (refusal.isBadSource) {
      const holeNote = refusal.hole
        ? (refusal.hole.article !== undefined
          ? ` (article ${refusal.hole.article} of ${refusal.hole.file})`
          : ` (missing volume ${refusal.hole.file})`)
        : '';
      throw sourceFailure(
        redact(`${refusal.error}${holeNote}`, password),
        false,
        refusal.episodeOnly,
        {
          sourceOnly: refusal.sourceOnly,
          reason: refusal.reason || undefined,
          hole: refusal.hole,
        },
      );
    }

    const err = new Error(redact(refusal.error, password)) as Error & { reason?: string; status?: number };
    if (refusal.reason) err.reason = refusal.reason;
    err.status = reply.status;
    throw err;
  }

  /** Asks the Reactor to prepare `nzb` as job `jobId`. `timed` puts the wait on its step line. */
  async function askPrepare(
    source: BackendSource,
    nzb: string,
    jobId: string,
    opts: PrepareOptions,
    timed: (ask: () => Promise<SocketReply>) => Promise<SocketReply> = ask => ask(),
  ): Promise<ReactorPrepared> {
    const { stop, timeoutMs = 0 } = opts;
    const isCancelled = () => opts.isCancelled?.() === true || stop?.aborted === true;
    const sock = await requireSocket(READY_LIMIT_MS);
    if (isCancelled()) throw new PrepareCancelledError();

    opts.onJob?.(jobId);

    const se = seasonEpisodeOf(source.episodePattern);
    const holes = opts.nzbHoles ?? source.nzbHoles;
    const password = opts.password || source.password || passwordOf(source, nzb);
    const biome = opts.biome ?? requestContext.getStore()?.manifestKey;
    const episodes = source.isSeasonPack && source.episodesInSeason && source.episodesInSeason >= 1
      ? Math.floor(source.episodesInSeason)
      : undefined;

    const body: Record<string, unknown> = {
      jobId,
      key: preparedKey(source),
      nzb: Buffer.from(nzb, 'utf8').toString('base64'),
      release: {
        title: source.title,
        ...(typeof source.indexerName === 'string' && source.indexerName ? { indexer: source.indexerName } : {}),
        ...(source.guid ? { guid: source.guid } : {}),
        ...(source.sizeBytes !== undefined ? { sizeBytes: source.sizeBytes } : {}),
      },
      ...(password ? { password } : {}),
      ...(se ? { episode: { season: se.season, episode: se.episode, ...(source.episodePattern ? { pattern: source.episodePattern } : {}) } } : {}),
      ...(episodes !== undefined ? { episodes } : {}),
      ...(holes && holes.length > 0 ? { nzbHoles: holes } : {}),
      lane: opts.pressed?.aborted ? 'blocking' : opts.lane,
      ...(biome ? { biome } : {}),
    };

    const onAbort = () => { void cancel(jobId); };
    stop?.addEventListener('abort', onAbort, { once: true });
    let isOut = true;
    const onPress = () => { void raise(sock, jobId, () => isOut && !isCancelled()); };
    if (body.lane !== 'blocking') opts.pressed?.addEventListener('abort', onPress, { once: true });

    let reply: SocketReply;
    try {
      reply = await timed(() => socketRequest(sock, 'POST', '/v1/prepare', {
        body,
        timeoutMs: timeoutMs > 0 ? timeoutMs : DEFAULT_PREPARE_TIMEOUT_MS,
        signal: stop,
      }));
    } catch (err) {
      if (err instanceof PrepareCancelledError || isCancelled()) throw new PrepareCancelledError();
      throw new Error(redact((err as Error).message, password));
    } finally {
      isOut = false;
      stop?.removeEventListener('abort', onAbort);
      opts.pressed?.removeEventListener('abort', onPress);
    }

    if (isCancelled()) {
      void cancel(jobId);
      throw new PrepareCancelledError();
    }
    if (!worked(reply)) {
      const refusal = parseApiError(reply);
      // A bad NZB is not kept; one that lacks only this episode still serves the others.
      if (refusal.isBadSource && !refusal.episodeOnly) dropCachedNzb(source.nzbUrl);
      throwRefusal(reply, password);
    }
    const prepared = parsePrepared(reply.body);
    if (!prepared) throw new Error('the Yamata Reactor returned an invalid prepare reply');
    noteLength(prepared);
    return prepared;
  }

  /** The Play-time check: the Reactor's whole prepare, kept in its catalog, so the hand-off after it is a library hit. */
  async function check(source: BackendSource, opts: WhoWaits & { stop?: AbortSignal; logPrefix?: string }): Promise<CheckedSource> {
    const { stop, logPrefix, lane, pressed } = opts;
    let nzb: string;
    try {
      nzb = await grabSourceNzb(source, { logPrefix, stop, untimed: true, who: opts });
    } catch (err) {
      if (stop?.aborted) throw new PrepareCancelledError();
      throw err;
    }
    const prepared = await askPrepare(source, nzb, crypto.randomUUID(), { stop, lane, pressed });
    return {
      name: prepared.name,
      ...(typeof prepared.durationSec === 'number' ? { durationSec: prepared.durationSec } : {}),
      inArchive: ARCHIVES.has(prepared.archiveKind),
      numbers: stepNumbers(prepared),
    };
  }

  async function prepare(source: BackendSource, opts: PrepareOptions): Promise<PreparedVideo> {
    const { logPrefix = '', stop, goesLast } = opts;
    const isCancelled = () => opts.isCancelled?.() === true || stop?.aborted === true;
    if (isCancelled()) throw new PrepareCancelledError();

    let nzb: string;
    try {
      nzb = await grabSourceNzb(source, { logPrefix, stop, who: opts });
    } catch (err) {
      if (isCancelled()) throw new PrepareCancelledError();
      throw err;
    }
    if (isCancelled()) throw new PrepareCancelledError();

    const jobId = crypto.randomUUID();
    const prepared = await askPrepare(source, nzb, jobId, opts, ask => timeStep(
      { step: 'import_wait', source: source.indexerName, title: source.title, includes_upload: true },
      ask,
      reply => ({ job: jobId, ...(worked(reply) ? stepNumbers(parsePrepared(reply.body)) : { ok: false }) }),
    ));
    if (typeof prepared.durationSec === 'number' && goesLast?.(prepared.durationSec)) {
      throw new GoesLastError(prepared.durationSec);
    }
    return toPreparedVideo(prepared, jobId);
  }

  async function probe(video: PreparedVideo, opts: ProbeOptions = {}): Promise<void> {
    await timeStep(
      { step: 'first_byte', source: opts.source, title: opts.title, job: video.nzoId },
      async () => {
        const sock = await requireSocket(CALL_TIMEOUT_MS);
        const fileId = cleanFilePath(video.videoPath);
        if (!fileId) throw new Error('Yamata Reactor file id is not valid');
        const reply = await socketRequest(sock, 'GET', `/v1/stream/${encodeURIComponent(fileId)}`, {
          headers: { Range: 'bytes=0-0' },
          timeoutMs: PROBE_TIMEOUT_MS,
          discardBody: true,
        });
        if (reply.status === 200 || reply.status === 206) {
          if (!video.videoSize) {
            const cr = typeof reply.headers['content-range'] === 'string' ? reply.headers['content-range'] : '';
            const total = /^bytes 0-0\/(\d+)$/.exec(cr)?.[1];
            const cl = typeof reply.headers['content-length'] === 'string' ? reply.headers['content-length'] : '';
            const parsed = total ? parseInt(total, 10) : reply.status === 200 && cl ? parseInt(cl, 10) : 0;
            if (Number.isFinite(parsed) && parsed > 0) video.videoSize = parsed;
          }
          return;
        }
        const refusal = parseApiError(reply);
        if (refusal.isBadSource || (reply.status === 404 && refusal.reason === 'missing_articles')) {
          throw sourceFailure(
            redact(`Video file not servable (${reply.status} ${refusal.reason || 'error'}): ${refusal.error}`),
            false,
            refusal.episodeOnly,
            { sourceOnly: refusal.sourceOnly, reason: refusal.reason || undefined, hole: refusal.hole },
          );
        }
        if (reply.status === 503 && refusal.reason === 'busy') {
          throw new ReactorBusyError(redact(refusal.error));
        }
        const err = new Error(redact(`Video file not servable (${reply.status}): ${refusal.error}`)) as Error & { reason?: string; status?: number };
        if (refusal.reason) err.reason = refusal.reason;
        err.status = reply.status;
        throw err;
      },
    );
  }

  function mediaRequest(rawPath: string): MediaRequest {
    const fileId = cleanFilePath(rawPath);
    if (fileId === null) throw new Error('Yamata Reactor file id is not valid');
    const sock = ready.path;
    if (!sock) throw new Error(NOT_RUNNING);
    return {
      url: new URL(`http://localhost/v1/stream/${encodeURIComponent(fileId)}`),
      headers: {},
      socketPath: sock,
    };
  }

  async function status(): Promise<BackendStatus> {
    const h = await health();
    if (!h) {
      return { ok: false, httpStatus: 503, message: 'Yamata Reactor is not answering' };
    }
    return {
      ok: true,
      httpStatus: 200,
      message: h.configured ? 'Yamata Reactor is ready' : 'Yamata Reactor is running',
    };
  }

  function start(): void {
    if (directSocket) {
      if (!notices) openNotices(directSocket);
      return;
    }
    program.start();
  }

  async function stop(): Promise<void> {
    clearTimeout(configRetry);
    clearTimeout(noticesRetry);
    for (const showing of showings.values()) clearTimeout(showing.over);
    showings.clear();
    notices?.close();
    notices = undefined;
    if (directSocket) return;
    const stopped = program.stop();
    childGone();
    await stopped;
  }

  function onNotice(listener: (n: DistributorNotice) => void): () => void {
    noticeListeners.add(listener);
    if (directSocket && !notices) openNotices(directSocket);
    return () => { noticeListeners.delete(listener); };
  }

  function streamOpened(videoPath: string): () => void {
    if (directSocket && !notices) openNotices(directSocket);
    const showing = showingOf(videoPath);
    clearTimeout(showing.over);
    showing.over = undefined;
    showing.open++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--showing.open === 0) endLater(videoPath, showing);
    };
  }

  function hasBigHole(videoPath: string): boolean {
    return holed.has(videoPath);
  }

  function preparedAgain(videoPath: string): void {
    holed.delete(videoPath);
    loggedHoles.delete(videoPath);
  }

  return {
    id: 'kaiju',
    label: 'Yamata Reactor',
    capabilities: KAIJU_CAPABILITIES,
    findPrepared,
    stillPrepared,
    check,
    prepare,
    probe,
    cancel,
    checkEveryPiece,
    mediaRequest,
    status,
    start,
    stop,
    configure,
    health,
    reactorHealth,
    live,
    loginTest,
    clearCache,
    cacheBytes,
    onNotice,
    streamOpened,
    hasBigHole,
    preparedAgain,
    lengthOf: (videoPath) => lengths.get(videoPath),
    socketPath: () => ready.path,
  };
}
