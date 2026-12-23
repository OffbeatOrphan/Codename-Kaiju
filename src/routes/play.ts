/**
 * Play routes, key-protected:
 *   GET /:manifestKey/play/stream — stream handler (mounted separately in server.ts)
 *   GET /:manifestKey/play/v      — the video, from the Yamata Reactor's control.sock
 */

import { Router } from 'express';
import http from 'http';
import type { Config } from '../types.js';
import { getActiveBackend, type MediaRequest } from '../backends/index.js';
import { jsonObject } from '../distributor/ipc.js';
import { evictReadyByVideoPath, markVideoPathBroken } from '../play/streamCache.js';
import { incrementRedirectCounterOnUrl } from '../play/redirectHelpers.js';
import { resolveBaseUrl } from '../utils/urlHelpers.js';
import { reactorNow, videoLength, videoSending } from '../play/playingFile.js';
import { StreamMeter, type StreamEnd } from '../play/streamMeter.js';
import { named } from '../utils/appLog.js';
import { cleanFilePath } from '../utils/cleanFilePath.js';
import { PLAY_PATHS } from '../addon/playerPaths.js';

interface PlayDeps {
  config: Config;
  handleStream: (req: any, res: any) => Promise<void>;
}

class ReactorStreamError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    readonly isBadSource: boolean,
    message: string,
  ) {
    super(message);
    this.name = 'ReactorStreamError';
  }
}

/**
 * Creates the key-protected stream and video router.
 * Mounted at /:manifestKey/play and /stremio/:manifestKey/play in server.ts.
 */
export function createPlayStreamRoutes(deps: PlayDeps): Router {
  const router = Router({ mergeParams: true });
  const { config, handleStream } = deps;

  // Throttle the /stream entry log to the first hit per entry (its address and `t` payload) per 15 s:
  // Range probes and seek bursts otherwise spam the log during active playback. The payload is part of
  // the key because every press of the Play entry goes to /stream/play-entry, and each list's Play entry has its
  // own payload, so each press has its own line.
  const loggedStreamHits = new Set<string>();
  const STREAM_HIT_LOG_TTL_MS = 15_000;

  // Stream endpoint (key-protected)
  // :filename? is cosmetic — external video players display the URL path as the stream name
  router.get(PLAY_PATHS.stream, async (req, res) => {
    // One-liner for finding an external player's regressions. Throttled so Range
    // probes from an active player don't flood the log.
    const kind = req.params.filename === 'play-entry' ? 'play_entry'
      : req.query.t ? 'user_pick'
      : 'other';
    const hitKey = `${kind}::${req.params.filename ?? '-'}::${typeof req.query.t === 'string' ? req.query.t : ''}`;
    if (!loggedStreamHits.has(hitKey)) {
      loggedStreamHits.add(hitKey);
      setTimeout(() => loggedStreamHits.delete(hitKey), STREAM_HIT_LOG_TTL_MS);
      const qKeys = Object.keys(req.query).sort().join(',') || '(none)';
      console.log(`\u{1F39F}\uFE0F /stream hit: kind=${kind} filename=${named(req.params.filename ?? '-')} q=[${qKeys}] ua=${(req.headers['user-agent'] ?? '').slice(0, 80)}`);
    }

    // Grab tracking occurs inside `grabNzb` (called by the shared step in
    // src/backends/sourceNzb.ts) when the NZB is fetched from the indexer.
    // Cache hits short-circuit before the fetch, providing natural dedup; no
    // route-level wrapper needed.

    // Delegate to the stream handler (caching, Backend prepare, streaming, Regeneration)
    try {
      await handleStream(req, res);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Stream handler failed' });
      }
    }
  });

  // Per-file request tracker — aborts superseded/excess connections. Every video goes through it.
  const MAX_CONCURRENT_PER_FILE = 6;
  interface TrackedReq { id: number; isFullRequest: boolean; abort: () => void; }
  const activeRequests = new Map<string, TrackedReq[]>();
  let reqIdCounter = 0;

  function trackRequest(filePath: string, isFullRequest: boolean, abort: () => void): number {
    const id = ++reqIdCounter;
    if (!activeRequests.has(filePath)) activeRequests.set(filePath, []);
    const tracked = activeRequests.get(filePath)!;

    // Kill full (non-Range) requests when a Range request arrives — the player
    // has switched to range-based streaming and the old full download wastes
    // bandwidth until TCP teardown.
    // Don't kill range-vs-range — players legitimately maintain parallel streams
    // at different offsets (moov reads + read-ahead probes).
    const toAbort: TrackedReq[] = [];
    if (!isFullRequest) {
      for (const t of tracked) {
        if (t.isFullRequest) toAbort.push(t);
      }
    }
    for (const t of toAbort) {
      t.abort();
    }

    // Evict oldest if over the concurrency cap (after supersession cleanup)
    const remaining = tracked.filter(t => !toAbort.includes(t));
    while (remaining.length >= MAX_CONCURRENT_PER_FILE) {
      const oldest = remaining.shift()!;
      oldest.abort();
    }

    remaining.push({ id, isFullRequest, abort });
    activeRequests.set(filePath, remaining);
    return id;
  }

  function untrackRequest(filePath: string, id: number): void {
    const tracked = activeRequests.get(filePath);
    if (!tracked) return;
    const filtered = tracked.filter(t => t.id !== id);
    if (filtered.length === 0) activeRequests.delete(filePath);
    else activeRequests.set(filePath, filtered);
  }

  const SAFE_FWD_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control', 'content-disposition'] as const;

  function parseRegenerationTarget(req: any, fb: unknown): URL | null {
    if (typeof fb !== 'string' || !fb.startsWith('/') || fb.startsWith('//')) return null;
    if (/[\\\x00-\x1f\x7f]/.test(fb)) return null;
    const base = resolveBaseUrl(req);
    const streamPrefix = `${req.baseUrl}/stream`;
    try {
      const baseOrigin = new URL(base).origin;
      const target = new URL(fb, base);
      if (target.origin !== baseOrigin) return null;
      if (/%2f|%5c/i.test(target.pathname)) return null;
      if (target.pathname !== streamPrefix && !target.pathname.startsWith(`${streamPrefix}/`)) return null;
      return target;
    } catch {
      return null;
    }
  }

  /** Slim :1337 doorway for the Yamata Reactor (mountPlayerLinks checked the Biome): playingFile keep-awake, GET/HEAD + Range/_norange=1 over control.sock,
   *  and the per-file request tracker for each GET. */
  async function proxyReactorStream(req: any, res: any, videoPath: string, media: MediaRequest): Promise<void> {
    // The player left before its request got here: there is nobody to send to, and no `close` will come any more.
    if (res.destroyed || req.socket.destroyed) return;
    const biome = typeof req.params?.manifestKey === 'string' && req.params.manifestKey ? req.params.manifestKey : undefined;
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const target = new URL(media.url.href);
    if (biome) target.searchParams.set('biome', biome);
    if (req.query._norange === '1') target.searchParams.set('_norange', '1');
    const headers: Record<string, string> = { ...media.headers };
    if (req.headers.range && req.query._norange !== '1') headers.Range = String(req.headers.range);

    // Why the stream ended: the first cause wins, as each one closes the rest.
    let why: StreamEnd | undefined;
    let meter: StreamMeter | undefined;
    const askedAt = performance.now();
    // A HEAD sends no video: it ends no stream and counts as none. An ended stream closes as if its player had left.
    const reqId = method === 'HEAD' ? undefined : trackRequest(videoPath, !headers.Range, () => { why ??= 'replaced'; res.destroy(); });
    const sent = method === 'HEAD' ? undefined : videoSending(videoPath);
    try {
      await new Promise<void>((resolve, reject) => {
        let upReq: http.ClientRequest | undefined;
        const ask = (): void => {
          upReq = http.request({ socketPath: media.socketPath, method, path: `${target.pathname}${target.search}`, headers, agent: false }, answered);
          upReq.on('error', reject);
          upReq.end();
        };
        const answered = (upstream: http.IncomingMessage): void => {
          let status = upstream.statusCode ?? 502;
          // The Range starts past this file's end: the player kept its place in another file. It starts over from byte 0.
          if (status === 416 && headers.Range) {
            upstream.resume();
            delete headers.Range;
            console.warn(`\u26A0\uFE0F Yamata Reactor 416 for ${named(videoPath)} — asking again without Range`);
            ask();
            return;
          }
          if (status !== 200 && status !== 206) {
            const chunks: Buffer[] = [];
            upstream.on('data', (c: Buffer) => chunks.push(c));
            upstream.on('end', () => {
              const parsed = jsonObject(Buffer.concat(chunks).toString('utf8'));
              const reason = typeof parsed?.reason === 'string' ? parsed.reason : '';
              const msg = typeof parsed?.error === 'string' && parsed.error ? parsed.error : `Yamata Reactor returned ${status}`;
              if (status === 503 && reason === 'busy') { res.status(503).send(msg); resolve(); return; }
              reject(new ReactorStreamError(status, reason, parsed?.isBadSource === true, msg));
            });
            upstream.on('error', reject);
            return;
          }
          const fwd: Record<string, string | string[]> = {};
          for (const h of SAFE_FWD_HEADERS) { const v = upstream.headers[h]; if (v) fwd[h] = v; }
          fwd['accept-ranges'] = 'bytes';
          // Infuse's FFmpeg fails on a 206 or a Content-Range it did not ask for.
          if (!headers.Range) { status = 200; delete fwd['content-range']; }
          res.socket?.setNoDelay(true);
          res.writeHead(status, fwd);
          if (method === 'HEAD') { upstream.resume(); res.end(); resolve(); return; }
          const sending = meter = new StreamMeter({
            stream: reqId ?? 0, video: videoPath, firstByteMs: performance.now() - askedAt,
            size: Number(/\/(\d+)$/.exec(upstream.headers['content-range'] ?? '')?.[1] ?? upstream.headers['content-length']) || undefined,
            lengthSec: videoLength(videoPath), reactorNow: () => reactorNow(videoPath),
          });
          upstream.on('error', () => { why ??= 'reactor_error'; if (!res.writableFinished) res.destroy(); resolve(); });
          upstream.pipe(res);
          // After pipe's own listener, so the piece is written and the connection says whether it is full.
          upstream.on('data', (c: Buffer) => sending.sent(c.length, res.writableNeedDrain));
          upstream.once('end', () => sending.allSent());
          res.on('drain', () => sending.drained());
          res.once('finish', () => { why ??= 'done'; resolve(); });
        };
        // The player left or its stream was ended, before or after the first bytes: the Reactor stops reading for it, and nothing failed.
        res.once('close', () => { why ??= 'viewer_left'; resolve(); upReq?.destroy(); });
        ask();
      });
    } finally {
      if (reqId !== undefined) untrackRequest(videoPath, reqId);
      sent?.();
      meter?.end(why ?? 'reactor_error');
    }
  }

  router.get(PLAY_PATHS.video, async (req, res) => {
    const asked = req.query.path;
    if (!asked || typeof asked !== 'string') {
      res.status(400).send('Missing path parameter');
      return;
    }
    // The path is made plain before it goes anywhere: the Backend, the logs, the ready cache's keys.
    const videoPath = cleanFilePath(asked);
    if (videoPath === null) {
      res.status(400).send('Bad path parameter');
      return;
    }
    // _norange=1: the previous /v hop just switched candidate files; the
    // player's Range was for the broken file and is invalid here. Drop it so
    // the new backup serves from byte 0. Set in the eviction-redirect builder
    // when _ci advances; same-file _rc++ retries (lobby self-redirects,
    // transient blips) preserve Range so manual seek positions survive.
    if (req.query._norange === '1') {
      delete (req.headers as Record<string, unknown>).range;
    }
    try {
      await proxyReactorStream(req, res, videoPath, getActiveBackend().mediaRequest(videoPath));
    } catch (err) {
      if (!res.headersSent) {
        // Evict ready cache so Regeneration advances to the next candidate, and
        // mark the videoPath broken so library/lobby checks skip it on retry
        // (a Backend's file listing can lie after content eviction — the marker
        // bridges that gap with a short TTL; see streamCache.ts).
        const reactorErr = err instanceof ReactorStreamError ? err : undefined;
        const markDead = reactorErr !== undefined
          && (reactorErr.isBadSource || (reactorErr.status === 404 && reactorErr.reason === 'missing_articles'));
        const advanceCi = reactorErr?.status !== 404;
        const evicted = evictReadyByVideoPath(videoPath, markDead);
        if (evicted) console.warn(`🗑️ Evicted stale stream (${markDead ? 'upstream 404' : 'upstream error'}): ${named(evicted)}`);
        markVideoPathBroken(videoPath);

        // Redirect to Regeneration for ANY upstream error when _fb available.
        // _fb contains the relative path — reconstruct as same-origin URL restricted to this Biome's /stream route.
        const regenerationUrl = parseRegenerationTarget(req, req.query._fb);
        if (regenerationUrl) {
          // Site 6 of 6 redirect sites. Operates on the reconstructed
          // `regenerationUrl` (built from `_fb`) rather than the original request
          // URL, so it uses `incrementRedirectCounterOnUrl` instead of the
          // request-based variant. For non-404 errors (file exists on disk
          // but server can't serve it), advance ci so /stream doesn't
          // re-resolve to the same broken video via library check. 404
          // doesn't need ci++ because the file is genuinely gone; library
          // check on the next request returns null.
          incrementRedirectCounterOnUrl(regenerationUrl, advanceCi);
          // Any error here means the candidate file is being abandoned: the
          // next /v hop will serve a different file, so the player's Range
          // is invalid. Signal _norange=1 unconditionally; the next /v drops it.
          regenerationUrl.searchParams.set('_norange', '1');
          const label = reactorErr ? `${reactorErr.status} ${reactorErr.reason || 'error'}` : 'error';
          console.log(`🔄 Video ${label} → Regeneration redirect to /stream`);
          res.redirect(302, regenerationUrl.href);
        } else if (reactorErr) {
          res.status(reactorErr.status === 404 ? 404 : reactorErr.status === 503 ? 503 : 502).send(reactorErr.message);
        } else {
          console.error(`❌ Yamata Reactor stream error: ${(err as Error).message}`);
          res.status(502).send('Yamata Reactor stream error');
        }
      }
    }
  });

  return router;
}
