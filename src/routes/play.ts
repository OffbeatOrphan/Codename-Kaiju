/**
 * Backend and play routes;
 * the Backend is AltMount.
 *
 * POST   /api/play/test   — Test the AltMount connection (saved or unsaved settings)
 *
 * Also mounts the key-protected stream and video proxy:
 *   GET /:manifestKey/play/stream — stream handler (mounted separately in server.ts)
 *   GET /:manifestKey/play/v      — video proxy (adds the Backend's auth server-side for ExoPlayer compat)
 */

import { Router } from 'express';
import http from 'http';
import https from 'https';
import path from 'path';
import { PassThrough } from 'stream';
import type { Config } from '../types.js';
import { encodeWebdavPath, WebDav404Error } from '../play/utils.js';
import { sameAddress } from '../config/savedSecrets.js';
import { getActiveBackend } from '../backends/index.js';
import { evictReadyByVideoPath, markVideoPathBroken } from '../play/streamCache.js';
import { incrementRedirectCounterOnUrl } from '../play/redirectHelpers.js';
import { resolveBaseUrl } from '../utils/urlHelpers.js';
import { userAgent } from '../userAgent.js';
import { tuningInt } from '../config/tuning.js';
import { videoSending } from '../play/playingFile.js';
import { logStep } from '../utils/stepTiming.js';
import { named } from '../utils/appLog.js';
import { cleanFilePath } from '../utils/cleanFilePath.js';

interface PlayDeps {
  config: Config;
  handleStream: (req: any, res: any) => Promise<void>;
  isStreamCached: (nzbUrl: string, title: string) => boolean;
  /** The video proxy's sizes and times, for tests only: a test plays a long film in seconds with them scaled down. */
  videoProxy?: { upstreamQuietMs?: number; bufferBytes?: number };
}

export function createPlayApiRoutes(deps: PlayDeps): Router {
  const router = Router();

  // Backend test connection endpoint (dashboard status + settings "test connection").
  // Fields missing from the body come from the saved settings; the saved key goes only to the saved address.
  router.post('/test', async (req, res) => {
    const { altmountUrl, altmountApiKey } = req.body ?? {};
    if (altmountUrl && altmountApiKey == null && !sameAddress(String(altmountUrl), deps.config.altmountUrl ?? '')) {
      return res.status(400).json({ message: 'Enter its API key too: the saved key is only for the saved AltMount address.' });
    }
    const status = await getActiveBackend().status(req.body ?? {});
    const reply: { message: string; testPath?: string } = { message: status.message };
    if (status.testPath !== undefined) reply.testPath = status.testPath;
    res.status(status.httpStatus).json(reply);
  });

  return router;
}

/**
 * Creates the key-protected stream and video proxy router.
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
  router.get('/stream/:filename?', async (req, res) => {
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

  // WebDAV video proxy — pipes video with server-side auth + transparent reconnect.
  // Android ExoPlayer doesn't support credentials in redirect URLs (user:pass@host),
  // so the stream handler redirects here and we add the Authorization header ourselves.
  // Uses native http/https.request() for zero-overhead Node-to-Node streaming.
  // On mid-stream upstream drops, transparently reconnects from the last byte sent
  // using Range requests — the player never sees the interruption.
  const MAX_PROXY_RETRIES = 3;
  // The reconnect limit (30): a tuning number (STREAM_MAX_RECONNECTS works too), set with the dev switch on.
  const upstreamMaxReconnects = (): number =>
    tuningInt('PLAY_STREAM_MAX_RECONNECTS', tuningInt('STREAM_MAX_RECONNECTS', 30, 1), 1);
  const RECONNECT_BASE_DELAY_MS = 50;
  const RECONNECT_MAX_DELAY_MS = 8000;
  const MAX_CONCURRENT_PER_FILE = 6;
  const TCP_KEEPALIVE_DELAY_MS = 10_000; // Initial delay before first TCP keepalive probe on idle WebDAV sockets — detects dead connections (NAT timeout, TLS half-open) so they get culled from the pool.

  // Per-file request tracker — aborts superseded/excess connections.
  interface TrackedReq { id: number; rangeStart: number; isFullRequest: boolean; abort: () => void; }
  const activeRequests = new Map<string, TrackedReq[]>();
  let reqIdCounter = 0;

  function trackRequest(filePath: string, rangeStart: number, isFullRequest: boolean, abort: () => void): number {
    const id = ++reqIdCounter;
    if (!activeRequests.has(filePath)) activeRequests.set(filePath, []);
    const tracked = activeRequests.get(filePath)!;

    // Kill full (non-Range) requests when a Range request arrives — the player
    // has switched to range-based streaming and the old full download wastes
    // bandwidth AND its pre-fetched buffer sits idle until TCP teardown.
    // Its 128 MB buffer adds real memory pressure per ghost stream.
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

    remaining.push({ id, rangeStart, isFullRequest, abort });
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

  const agentOpts = {
    keepAlive: true,
    maxSockets: 32,
    keepAliveMsecs: 15_000,
    scheduling: 'fifo' as const, // Rotate sockets across long-running sessions so a degraded socket doesn't stay pinned at the top of the pool.
  };
  const webdavHttpAgent = new http.Agent(agentOpts);
  const webdavHttpsAgent = new https.Agent(agentOpts);

  // TCP-level SO_KEEPALIVE on every new socket — pairs with scheduling: 'fifo'
  // above. FIFO rotates sockets across requests; keepalive culls the dead ones.
  // Together they keep multi-hour streaming pools healthy without restart.
  for (const agent of [webdavHttpAgent, webdavHttpsAgent]) {
    const base = agent.createConnection.bind(agent);
    (agent as any).createConnection = (options: any, callback: any) => {
      const socket = base(options, callback) as { setKeepAlive?: (enable: boolean, delay: number) => void } | undefined;
      if (socket && typeof socket.setKeepAlive === 'function') {
        socket.setKeepAlive(true, TCP_KEEPALIVE_DELAY_MS);
      }
      return socket;
    };
  }

  /** The buffer of the one delivery (fixed, no setting): 128 MB, half of it each stage's. */
  const STREAM_BUFFER_BYTES = deps.videoProxy?.bufferBytes ?? 128 * 1024 * 1024;
  /** How long an upstream request may go without data before it is given up as quiet. */
  const UPSTREAM_QUIET_MS = deps.videoProxy?.upstreamQuietMs ?? 30_000;

  /** Parse a Content-Range header (e.g. "bytes 0-999/1000"). */
  function parseContentRange(header: string | undefined): { start: number; end: number; total: number | null } | null {
    if (!header) return null;
    const m = header.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)/);
    if (!m) return null;
    return { start: parseInt(m[1], 10), end: parseInt(m[2], 10), total: m[3] === '*' ? null : parseInt(m[3], 10) };
  }

  /** Parse a client Range header (e.g. "bytes=0-999" or "bytes=0-"). */
  function parseClientRange(header: string | undefined): { start: number; end: number | null } | null {
    if (!header) return null;
    const m = header.match(/^bytes=(\d+)-(\d*)/);
    if (!m) return null;
    return { start: parseInt(m[1], 10), end: m[2] ? parseInt(m[2], 10) : null };
  }

  /** The code of an upstream request given up as quiet before it answered. */
  const QUIET_CODE = 'UPSTREAM_QUIET';
  /** Upstream answers given up as quiet (no data for UPSTREAM_QUIET_MS): their stream failed because the link was quiet. */
  const quietUpstreams = new WeakSet<http.IncomingMessage>();

  /** Make an upstream WebDAV GET request. Resolves with the response stream. */
  function fetchUpstream(
    url: URL,
    headers: Record<string, string>,
    useHttps: boolean,
  ): Promise<http.IncomingMessage> {
    const transport = useHttps ? https : http;
    const agent = useHttps ? webdavHttpsAgent : webdavHttpAgent;
    return new Promise((resolve, reject) => {
      let answer: http.IncomingMessage | undefined;
      const r = transport.request(url, { method: 'GET', headers, timeout: UPSTREAM_QUIET_MS, agent }, (upstream) => {
        answer = upstream;
        upstream.socket?.setNoDelay(true);
        resolve(upstream);
      });
      r.on('timeout', () => {
        if (answer) quietUpstreams.add(answer);
        r.destroy(Object.assign(new Error(`no data for ${UPSTREAM_QUIET_MS} ms`), { code: QUIET_CODE }));
      });
      r.on('error', reject);
      r.end();
    });
  }

  /**
   * Buffered proxy: upstream → PassThrough (pre-fetch) → res (delivery).
   *
   * The PassThrough pre-fetches data ahead of playback so that when upstream
   * momentarily stalls (e.g. WebDAV hiccups at specific byte offsets), there's
   * already data waiting.
   *
   * Stage 1 (upstream → buffer) uses manual data/end/drain listeners, for fine
   * control over upstream pause/resume. Stage 2 (buffer → res) is manual too:
   * soft backpressure pauses the buffer when res has a large pending backlog.
   */
  function consumeUpstream(
    upstream: http.IncomingMessage,
    res: http.ServerResponse,
    req: http.IncomingMessage,
    onChunk: (byteLength: number) => void,
    skipBytes = 0,
  ): Promise<void> {
    const stageBytes = Math.floor(STREAM_BUFFER_BYTES / 2);
    const buffer = new PassThrough({ highWaterMark: stageBytes });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let skipped = 0;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        upstream.removeListener('data', onUpstreamData);
        upstream.removeListener('end', onUpstreamEnd);
        upstream.removeListener('error', onUpstreamError);
        buffer.removeAllListeners();
        res.removeListener('drain', onResDrain);
        req.removeListener('close', onClientGone);
        if (err) reject(err); else resolve();
      };

      // --- Stage 1: upstream → buffer (pre-fetch) ---
      // The quiet clock runs only while the viewer waits for film: when the viewer stops reading, the buffer
      // fills and Codename: Kaiju stops reading AltMount, and the clock stops with it; it starts again when reading
      // resumes.
      const onUpstreamData = (chunk: Buffer) => {
        if (!buffer.write(chunk)) {
          upstream.pause();
          upstream.socket?.setTimeout(0);
        }
      };
      const onBufferDrain = () => {
        if (settled) return;
        upstream.socket?.setTimeout(UPSTREAM_QUIET_MS);
        upstream.resume();
      };
      const onUpstreamEnd = () => { buffer.end(); };
      const onUpstreamError = (err: Error) => {
        // Force-resume so queued data drains instantly to res (in-process memory
        // copy) even if the buffer was paused due to res backpressure. Without
        // this, we'd wait for res to drain below 16KB before buffer un-pauses,
        // delaying the reconnect by up to ~34s while pre-fetched data sits idle.
        buffer.resume();
        buffer.end();
        // Override the normal 'end' handler to reject (triggers reconnect loop)
        // instead of resolving (which would signal "stream complete").
        buffer.removeListener('end', onBufferEnd);
        buffer.on('end', () => finish(err));
      };

      // --- Stage 2: buffer → res (delivery) ---
      const onBufferData = (chunk: Buffer) => {
        // Skip leading bytes on reconnect (overlap from upstream)
        if (skipBytes > 0 && skipped < skipBytes) {
          const remaining = skipBytes - skipped;
          if (chunk.length <= remaining) { skipped += chunk.length; return; }
          chunk = chunk.subarray(remaining);
          skipped = skipBytes;
        }
        onChunk(chunk.length);
        res.write(chunk);
        // Soft backpressure: pause buffer when res has a large pending backlog
        if (res.writableLength > stageBytes) buffer.pause();
      };
      const onResDrain = () => { if (!settled) buffer.resume(); };
      const onBufferEnd = () => finish();
      const onBufferError = (err: Error) => { upstream.destroy(); finish(err); };

      const onClientGone = () => {
        if (res.writableFinished) return;
        upstream.destroy();
        buffer.destroy();
        const err = new Error('Client disconnected') as NodeJS.ErrnoException;
        err.code = 'ERR_STREAM_PREMATURE_CLOSE';
        finish(err);
      };

      // Wire up stage 1
      upstream.on('data', onUpstreamData);
      upstream.on('end', onUpstreamEnd);
      upstream.on('error', onUpstreamError);
      buffer.on('drain', onBufferDrain);

      // Wire up stage 2
      buffer.on('data', onBufferData);
      buffer.on('end', onBufferEnd);
      buffer.on('error', onBufferError);
      res.on('drain', onResDrain);
      req.on('close', onClientGone);
    });
  }

  /** Why a stream reconnected or ended (its step lines): `quiet`, AltMount sent no data for the
   *  quiet timeout; `altmount_error`, AltMount's connection broke or it refused; `viewer_left`, the player closed it;
   *  `replaced`, Codename: Kaiju closed it for the player's newer request of the same file; `done`, the film was all
   *  sent. */
  type StreamWhy = 'quiet' | 'altmount_error' | 'viewer_left' | 'replaced' | 'done';

  /** Why an upstream failed: quiet when it was given up for want of data, else an error from AltMount. */
  function failureWhy(upstream: http.IncomingMessage | undefined, err: unknown): StreamWhy {
    if (upstream && quietUpstreams.has(upstream)) return 'quiet';
    return (err as NodeJS.ErrnoException | undefined)?.code === QUIET_CODE ? 'quiet' : 'altmount_error';
  }

  /** Proxy video bytes from WebDAV with auth, buffering, and transparent reconnect. */
  async function proxyVideoStream(req: any, res: any, videoPath: string): Promise<void> {
    const safePath = encodeWebdavPath(videoPath);
    const media = getActiveBackend().mediaRequest(videoPath);
    const targetUrl = media.url;
    const useHttps = targetUrl.protocol === 'https:';

    const baseHeaders: Record<string, string> = {
      'User-Agent': userAgent(),
      ...media.headers,
    };

    const clientRange = parseClientRange(req.headers.range as string);
    const isFullRequest = !req.headers.range;
    const rangeStart = clientRange?.start ?? 0;

    // Track this request and get an abort handle
    let currentUpstream: http.IncomingMessage | undefined;
    let aborted = false;
    const reqId = trackRequest(safePath, rangeStart, isFullRequest, () => {
      aborted = true;
      currentUpstream?.destroy();
      if (!res.writableFinished) res.destroy();
    });
    // The "playing" file is there while any video is being sent: the computer stays awake meanwhile.
    const sent = videoSending(videoPath);
    // The stream's own record, for its step lines: its reconnects, the bytes sent, and why it ended.
    const startedAt = Date.now();
    const limit = upstreamMaxReconnects();
    let bytesSent = 0, used = 0, reconnects = 0;
    let ended: { why: StreamWhy; status?: number; detail?: string } | undefined;
    const video = path.posix.basename(videoPath);

    try {
      // Phase 1: Establish upstream connection (pre-header retries)
      let upstream: http.IncomingMessage | undefined;
      for (let attempt = 1; attempt <= MAX_PROXY_RETRIES; attempt++) {
        if (aborted) return;
        const headers = { ...baseHeaders };
        if (req.headers.range) headers['Range'] = req.headers.range as string;
        try {
          upstream = await fetchUpstream(targetUrl, headers, useHttps);
          currentUpstream = upstream;
          break;
        } catch (err: any) {
          if (aborted) return;
          if (attempt >= MAX_PROXY_RETRIES) {
            console.error(`\u274C WebDAV proxy error: ${err.message}`);
            if (!res.headersSent) res.status(502).send('WebDAV proxy error');
            return;
          }
          console.warn(`\u26A0\uFE0F WebDAV proxy retry ${attempt}/${MAX_PROXY_RETRIES}: ${err.message}`);
          await new Promise(r => setTimeout(r, 100));
        }
      }
      if (!upstream || aborted) { upstream?.destroy(); return; }

      // Follow one upstream redirect server-side (keeps credentials out of Location header)
      const upstreamStatus = upstream.statusCode ?? 200;
      if ((upstreamStatus === 301 || upstreamStatus === 302 || upstreamStatus === 307 || upstreamStatus === 308) && upstream.headers.location) {
        upstream.destroy();
        const redirectTarget = new URL(upstream.headers.location, targetUrl);
        const redirectHeaders = { ...baseHeaders };
        // Strip credentials if redirecting to a different origin (prevents leaking to CDNs etc.)
        if (redirectTarget.origin !== targetUrl.origin) {
          delete redirectHeaders['Authorization'];
        }
        if (req.headers.range) redirectHeaders['Range'] = req.headers.range as string;
        try {
          upstream = await fetchUpstream(redirectTarget, redirectHeaders, redirectTarget.protocol === 'https:');
          currentUpstream = upstream;
          if (aborted) { upstream.destroy(); return; }
        } catch (err: any) {
          console.error(`\u274C WebDAV proxy redirect failed: ${err.message}`);
          if (!res.headersSent) res.status(502).send('WebDAV proxy error');
          return;
        }
      }

      // Forward safe response headers
      const fwdHeaders: Record<string, string | string[]> = {};
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control', 'content-disposition']) {
        const val = upstream.headers[name];
        if (val) fwdHeaders[name] = val;
      }

      let status = upstream.statusCode ?? 200;
      if (status === 404 || status === 410) {
        ended = { why: 'altmount_error', status };
        upstream.destroy();
        throw new WebDav404Error(videoPath, status);
      }
      // 416 means the client's Range exceeds the upstream's reported file size.
      // Common when the player carried a byte position from a different file
      // across a Regeneration redirect — recoverable by re-fetching with no Range.
      // Player will re-buffer from byte 0 instead of burning a candidate.
      if (status === 416 && req.headers.range) {
        upstream.destroy();
        console.warn(`\u26A0\uFE0F WebDAV 416 for ${named(safePath)} — retrying without Range`);
        let retryUpstream: http.IncomingMessage | undefined;
        for (let attempt = 1; attempt <= MAX_PROXY_RETRIES; attempt++) {
          if (aborted) return;
          try {
            retryUpstream = await fetchUpstream(targetUrl, baseHeaders, useHttps);
            currentUpstream = retryUpstream;
            break;
          } catch {
            if (attempt >= MAX_PROXY_RETRIES) {
              if (!res.headersSent) res.status(502).send('WebDAV proxy error');
              return;
            }
            await new Promise(r => setTimeout(r, 100));
          }
        }
        if (!retryUpstream || aborted) { retryUpstream?.destroy(); return; }
        upstream = retryUpstream;
        // Refresh forwarded headers + status from the retry response
        for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control', 'content-disposition']) {
          delete fwdHeaders[name];
          const val = upstream.headers[name];
          if (val) fwdHeaders[name] = val;
        }
        status = upstream.statusCode ?? 200;
        // Empty success body means upstream is lying about a real file — treat
        // as upstream error so Regeneration advances to the next candidate.
        const cl = parseInt((upstream.headers['content-length'] as string) ?? '', 10);
        if (status === 200 && Number.isFinite(cl) && cl === 0) {
          upstream.destroy();
          throw new Error(`WebDAV returned empty body on no-Range retry for ${safePath}`);
        }
      }
      if (status !== 200 && status !== 206) {
        ended = { why: 'altmount_error', status };
        upstream.destroy();
        console.warn(`\u26A0\uFE0F WebDAV upstream returned ${status} for ${named(safePath)} — triggering Regeneration`);
        throw new Error(`WebDAV upstream returned ${status}`);
      }
      // Parse range info for reconnect
      const cr = parseContentRange(upstream.headers['content-range'] as string);
      const streamRangeStart = cr?.start ?? (status === 206 ? (clientRange?.start ?? 0) : 0);
      const rangeEnd = cr?.end ?? (fwdHeaders['content-length']
        ? streamRangeStart + parseInt(fwdHeaders['content-length'] as string, 10) - 1
        : null);
      const totalSize = cr?.total ?? null;

      // Accept-Ranges: always advertise — the reconnect loop below resumes via
      // byte-range requests against the Backend, so the /v contract is range-capable.
      fwdHeaders['accept-ranges'] = 'bytes';

      // Upgrade 200→206 only when the client actually asked for a range AND
      // Content-Range parsed. Without a client Range, a 200 + Content-Range
      // from upstream usually means "whole file, here's a cosmetic range
      // header" — forcing 206 would make us advertise a partial offset while
      // the body is actually the full file, and strict demuxers (Infuse's
      // FFmpeg) fail on the mismatch.
      if (status === 200 && cr && clientRange) status = 206;

      // Send headers to client
      res.socket?.setNoDelay(true);
      res.writeHead(status, fwdHeaders);

      // Phase 2: Stream with transparent mid-stream reconnect
      const gone = () => aborted || req.destroyed || res.writableFinished || res.destroyed;

      // Initial consume attempt
      let why: StreamWhy;
      try {
        await consumeUpstream(upstream, res, req, (n) => { bytesSent += n; }, 0);
        if (!res.writableFinished) res.end();
        ended = { why: 'done' };
        return;
      } catch (err) {
        if (gone()) return;
        why = failureWhy(upstream, err);
      }

      // Upstream failed while client is still alive — reconnect loop. A reconnect counts toward the limit only when
      // no film came through since the one before it: an upstream that goes quiet while the viewer reads from
      // the buffer, or breaks after sending film, starts the count again; one that sends nothing any more ends the
      // stream once the limit is used up.
      let sentAtLast = 0;
      for (;;) {
        const failedAt = Date.now();
        const counted = bytesSent === sentAtLast;
        used = counted ? used + 1 : 0;
        sentAtLast = bytesSent;
        if (used > limit) {
          used = limit;
          ended = { why };
          console.error(`  \u26D4 Exhausted ${limit} reconnect attempts with no film between them for ${named(safePath)}`);
          if (!res.writableFinished) res.end();
          return;
        }
        reconnects++;
        const resumeByte = streamRangeStart + bytesSent;
        const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** Math.min(Math.max(used, 1) - 1, 3), RECONNECT_MAX_DELAY_MS);
        /** The reconnect's step line, once its request is answered or failed. */
        const reconnected = (ok: boolean, extra: { status?: number; detail?: string } = {}) => logStep({
          step: 'stream_reconnect', ms: Date.now() - failedAt, ok, why, counted, used, limit,
          ran_ms: failedAt - startedAt, bytes: bytesSent, video, ...extra,
        });

        await new Promise(r => setTimeout(r, delay));
        if (gone()) return;

        // Reconnect with updated Range
        const rangeStr = rangeEnd != null ? `bytes=${resumeByte}-${rangeEnd}` : `bytes=${resumeByte}-`;
        let newUpstream: http.IncomingMessage;
        try {
          newUpstream = await fetchUpstream(targetUrl, { ...baseHeaders, Range: rangeStr }, useHttps);
          currentUpstream = newUpstream;
          if (aborted) { newUpstream.destroy(); return; }
        } catch (err) {
          reconnected(false);
          if (gone()) return;
          why = failureWhy(undefined, err);
          continue;
        }

        // Non-2xx on reconnect — stop trying
        if (newUpstream.statusCode && newUpstream.statusCode >= 400) {
          reconnected(false, { status: newUpstream.statusCode });
          ended = { why: 'altmount_error', status: newUpstream.statusCode };
          // 404/410: video gone — evict stale cache so player's next retry regenerates
          if (newUpstream.statusCode === 404 || newUpstream.statusCode === 410) {
            const evicted = evictReadyByVideoPath(videoPath);
            if (evicted) console.warn(`  🗑️ Evicted stale stream (reconnect ${newUpstream.statusCode}): ${named(evicted)}`);
            markVideoPathBroken(videoPath);
            if (evicted) console.log(`  🔄 Player retry will use the next Regeneration candidate`);
          } else if (newUpstream.statusCode >= 500) {
            // 5xx: mark broken so library check skips this path on retry
            markVideoPathBroken(videoPath);
          }
          console.warn(`  \u26A0\uFE0F Reconnect returned ${newUpstream.statusCode}. Ending stream.`);
          newUpstream.destroy();
          if (!res.writableFinished) res.end();
          return;
        }

        // Validate Content-Range — detect file replacement
        const newCR = parseContentRange(newUpstream.headers['content-range'] as string);
        if (newCR && totalSize != null && newCR.total != null && newCR.total !== totalSize) {
          reconnected(false, { detail: 'size changed' });
          ended = { why: 'altmount_error', detail: 'size changed' };
          console.warn(`  \u26A0\uFE0F File size changed on reconnect: ${totalSize} \u2192 ${newCR.total}. Ending stream.`);
          newUpstream.destroy();
          if (!res.writableFinished) res.end();
          return;
        }

        // Handle byte overlap or gap
        let skipBytes = 0;
        if (newCR) {
          if (newCR.start < resumeByte) {
            skipBytes = resumeByte - newCR.start;
          } else if (newCR.start > resumeByte) {
            reconnected(false, { detail: 'gap' });
            ended = { why: 'altmount_error', detail: 'gap' };
            console.warn(`  \u26A0\uFE0F Gap in stream: expected byte ${resumeByte}, got ${newCR.start}. Ending stream.`);
            newUpstream.destroy();
            if (!res.writableFinished) res.end();
            return;
          }
        }
        reconnected(true);

        try {
          await consumeUpstream(newUpstream, res, req, (n) => { bytesSent += n; }, skipBytes);
          if (!res.writableFinished) res.end();
          ended = { why: 'done' };
          return;
        } catch (err) {
          if (gone()) return;
          why = failureWhy(newUpstream, err);
        }
      }
    } catch (err: any) {
      if (err instanceof WebDav404Error) throw err;
      if (aborted) return;
      if (!res.headersSent) throw err;
      console.error(`\u274C WebDAV proxy error: ${(err as Error).message}`);
    } finally {
      untrackRequest(safePath, reqId);
      sent();
      // The stream's end: why, its reconnects, how long it ran and the bytes sent.
      const end = ended ?? { why: aborted ? 'replaced' : req.destroyed || res.destroyed ? 'viewer_left' : 'altmount_error' };
      logStep({
        step: 'stream_end', ms: Date.now() - startedAt, ok: end.why === 'done' || end.why === 'viewer_left' || end.why === 'replaced',
        ...end, used, limit, reconnects, bytes: bytesSent, video,
      });
    }
  }

  router.get('/v', async (req, res) => {
    const asked = req.query.path;
    if (!asked || typeof asked !== 'string') {
      res.status(400).send('Missing path parameter');
      return;
    }
    // The path is made plain before it goes anywhere: AltMount, the logs, the ready cache's keys.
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
      await proxyVideoStream(req, res, videoPath);
    } catch (err) {
      if (!res.headersSent) {
        // Evict ready cache so Regeneration advances to the next candidate, and
        // mark the videoPath broken so library/lobby checks skip it on retry
        // (a Backend's file listing can lie after content eviction — the marker
        // bridges that gap with a short TTL; see streamCache.ts).
        if (err instanceof WebDav404Error) {
          const evicted = evictReadyByVideoPath(videoPath);
          if (evicted) console.warn(`🗑️ Evicted stale stream (upstream ${err.statusCode}): ${named(evicted)}`);
          markVideoPathBroken(videoPath);
        } else {
          const evicted = evictReadyByVideoPath(videoPath, false);
          if (evicted) console.warn(`🗑️ Evicted stream for retry (upstream error): ${named(evicted)}`);
          markVideoPathBroken(videoPath);
        }

        // Redirect to Regeneration for ANY upstream error when _fb available.
        // _fb contains the relative path — reconstruct as same-origin URL.
        const fb = req.query._fb;
        if (typeof fb === 'string' && fb.startsWith('/') && !fb.startsWith('//')) {
          const regenerationUrl = new URL(`${resolveBaseUrl(req)}${fb}`);
          // Site 6 of 6 redirect sites. Operates on the reconstructed
          // `regenerationUrl` (built from `_fb`) rather than the original request
          // URL, so it uses `incrementRedirectCounterOnUrl` instead of the
          // request-based variant. For non-404 errors (file exists on disk
          // but server can't serve it), advance ci so /stream doesn't
          // re-resolve to the same broken video via library check. 404
          // doesn't need ci++ because the file is genuinely gone; library
          // check on the next request returns null.
          incrementRedirectCounterOnUrl(regenerationUrl, !(err instanceof WebDav404Error));
          // Any error here means the candidate file is being abandoned: the
          // next /v hop will serve a different file, so the player's Range
          // is invalid. Signal _norange=1 unconditionally; the next /v drops it.
          regenerationUrl.searchParams.set('_norange', '1');
          const label = err instanceof WebDav404Error ? `${err.statusCode}` : 'error';
          console.log(`🔄 Upstream ${label} → Regeneration redirect to /stream`);
          res.redirect(302, regenerationUrl.href);
        } else if (err instanceof WebDav404Error) {
          res.status(404).send('Video file not found');
        } else {
          console.error(`❌ WebDAV proxy error: ${(err as Error).message}`);
          res.status(502).send('WebDAV proxy error');
        }
      }
    }
  });

  return router;
}
