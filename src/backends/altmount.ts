/**
 * AltMount Backend: settings and reachability check.
 * Movie Sources: the selected NZB goes to AltMount's stream route
 * (POST /api/nzb/streams, as an uploaded file); its answer names the media's virtual path,
 * which is the media identity (`videoPath`) everywhere in Codename: Kaiju. Media is
 * fetched from AltMount's file route with the download key kept server side.
 * TV: season and episode go to AltMount as form fields, so a season pack
 * plays the requested episode.
 * Cancel stops a queue entry and deletes it (`POST /api/queue/{id}/cancel`, then `DELETE /api/queue/{id}`).
 */

import { config as globalConfig } from '../config/index.js';
import { DEFAULT_ALTMOUNT_CATEGORY } from '../types.js';
import { createHash } from 'node:crypto';
import { ALTMOUNT_CAPABILITIES } from './capabilities.js';
import { kindOfStatus, kindOfFetchError, firstByteKeptError, logFirstByteFailure, type FirstByteKind } from './firstByte.js';
import { stripDuplicateSegments } from './nzbCleanup.js';
import { grabSourceNzb } from './sourceNzb.js';
import { loginAltmountJwt } from './altmountSetup.js';
import { renameEpisodeFiles } from '../archive/episodeRename.js';
import { webAddressOf } from '../webAddress.js';
import { cleanFilePath } from '../utils/cleanFilePath.js';
import { timeStep } from '../utils/stepTiming.js';
import { videoOverSample, VIDEO_EXTENSIONS } from '../health/fileClassifier.js';
import { PrepareCancelledError, isSourceFailure, seasonEpisodeOf, sourceFailure, type Backend, type BackendStatus, type MediaRequest, type PreparedVideo } from './types.js';

export { seasonEpisodeOf } from './types.js';

const TEST_CONNECTION_TIMEOUT_MS = 15_000;
const CANCEL_TIMEOUT_MS = 10_000;
const DELETE_RETRY_DELAY_MS = 200;
const DELETE_MAX_ATTEMPTS = 10;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_RETRY_DELAY_MS = 2_000;
const PROBE_MAX_ATTEMPTS = 2;
/** Extra time past AltMount's own wait before Codename: Kaiju gives up on the HTTP call. */
const SUBMIT_GRACE_MS = 30_000;
const UPLOAD_RACE_RETRY_DELAY_MS = 100;

export interface AltmountSettings {
  url?: string;
  apiKey?: string;
  category?: string;
  prepareTimeoutSec?: number;
}

/** Saved AltMount settings. */
export function buildAltmountSettings(): AltmountSettings {
  return {
    url: globalConfig.altmountUrl,
    apiKey: globalConfig.altmountApiKey,
    category: globalConfig.altmountCategory,
    prepareTimeoutSec: globalConfig.altmountPrepareTimeout,
  };
}

const fail = (httpStatus: number, message: string): BackendStatus => ({ ok: false, httpStatus, message });

/**
 * Reachability and setup check. Calls AltMount's stream route with the API key
 * and no NZB: a configured AltMount answers with a request error (400/422)
 * after it has accepted the key, so nothing is queued.
 */
async function testAltmountConnection(settings: AltmountSettings): Promise<BackendStatus> {
  const { url, apiKey, category } = settings;
  if (!url) return fail(400, 'AltMount URL is required');
  if (!apiKey) return fail(400, 'AltMount API key is required');
  let target: string;
  try {
    const base = new URL(url);
    if (!webAddressOf(url)) return fail(400, 'AltMount URL must be a web address starting with http or https');
    target = new URL('/api/nzb/streams', base).toString();
  } catch {
    return fail(400, 'AltMount URL is not a valid URL');
  }
  try {
    const form = new FormData();
    form.append('category', category || DEFAULT_ALTMOUNT_CATEGORY);
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'X-Api-Key': apiKey },
      body: form,
      signal: AbortSignal.timeout(TEST_CONNECTION_TIMEOUT_MS),
    });
    // Handler order (AltMount v0.4.0): integration off -> 404, config not loaded -> 503,
    // bad key -> 401, no NZB in the request -> 400 (key accepted, nothing queued).
    if (res.status === 401 || res.status === 403) {
      return fail(502, 'AltMount rejected the API key - check the key');
    }
    if (res.status === 503) {
      return fail(502, 'AltMount not ready (configuration not loaded) - try again in a moment');
    }
    const text = (await res.text().catch(() => '')).slice(0, 300);
    if (res.status === 404 && /stremio integration is disabled/i.test(text)) {
      return fail(502, 'AltMount Stremio integration is turned off - enable it in AltMount settings');
    }
    if (res.status === 400 || res.status === 422 || res.ok) {
      return { ok: true, httpStatus: 200, message: 'Connection successful!' };
    }
    return fail(502, `AltMount returned status ${res.status}`);
  } catch (error) {
    return fail(500, `Connection failed: AltMount is not reachable (${(error as Error).message})`);
  }
}

/** AltMount's file route wants SHA-256 of the API key. It is a bearer credential: never log it or send it to a player. */
const downloadKey = (apiKey: string) => createHash('sha256').update(apiKey).digest('hex');

const configError = (what: string) => new Error(`AltMount ${what} is not set - check AltMount settings`);

/** AltMount 500 answers that say AltMount had a problem, not that the Source failed. */
const BACKEND_SIDE_500 = /failed to check queue status|queue item not found|failed to list output media files|failed to fetch completed item|progress broadcaster closed unexpectedly|failed to open uploaded file|failed to read uploaded file|failed to process nzb/i;

/**
 * AltMount v0.4.0 queue-race signature: AddToQueue inserts a pending row before moving the
 * uploaded NZB out of /tmp/altmount-uploads, so a polling worker can claim it and fail with
 * ENOENT, answering HTTP 500 with error.message === "NZB processing failed". Genuine import
 * failures (such as truncated RAR archives or validation errors) carry their own error.message.
 */
function isUploadRace500(status: number, raw: string): boolean {
  if (status !== 500) return false;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } };
    return typeof parsed?.error === 'object' && parsed.error !== null && parsed.error.message === 'NZB processing failed';
  } catch {
    return false;
  }
}

const QUEUE_ID = /^\d+$/;

/** The queue item an AltMount answer names: `_queue_item_id`, or a 408's `details` (words in other answers). */
function queueIdFromReply(raw: string): string | undefined {
  try {
    const { _queue_item_id, details } = JSON.parse(raw) as { _queue_item_id?: unknown; details?: unknown };
    return [_queue_item_id, details].map(String).find(id => QUEUE_ID.test(id));
  } catch {
    return undefined;
  }
}

/**
 * Reply of `POST /api/nzb/streams` (pinned v0.4.0 StremioStreamsResponse).
 * `_queue_item_id`, `_queue_status` and `_cached` sit next to `streams`, not
 * inside each entry.
 */
interface StreamsReply { streams?: { url?: string }[]; _queue_item_id?: string | number; _queue_status?: string; _cached?: boolean }

/** An entry of AltMount's queue (GET /api/queue). */
interface QueueItem { id: string | number; nzb_path?: string }

/** Virtual path of the media, taken from the `path` of the URL AltMount returned. */
function virtualPathOf(entryUrl: string, base: string): string | null {
  try {
    const p = new URL(entryUrl, base).searchParams.get('path');
    return p ? (p.startsWith('/') ? p : '/' + p) : null;
  } catch {
    return null;
  }
}

/**
 * The media AltMount says is ready, from the raw reply body. Ready means the
 * reply is streamable or completed, or a reused completed item; the file is
 * the first entry whose URL carries a virtual path. AltMount lists the videos
 * by name and keeps a sample over 200 MiB, so a file named as a sample is
 * passed over while another is offered (`videoOverSample`).
 */
export function readyMediaOf(raw: string, base: string, releaseName = ''): { queueId: string; videoPath: string; cached: boolean; status: string } | null {
  let reply: StreamsReply;
  try { reply = JSON.parse(raw) as StreamsReply; } catch { return null; }
  const ready = reply._cached === true || reply._queue_status === 'streamable' || reply._queue_status === 'completed';
  if (!ready) return null;
  const videoPath = videoOverSample(offeredPathsOf(raw, base), releaseName);
  if (!videoPath) return null;
  return { queueId: String(reply._queue_item_id ?? ''), videoPath, cached: reply._cached === true, status: reply._queue_status ?? '' };
}

/** Paths of every file AltMount offered in its reply, in its order: the pick above and the first-byte log line. */
export function offeredPathsOf(raw: string, base: string): string[] {
  try {
    const reply = JSON.parse(raw) as StreamsReply;
    return (reply.streams ?? []).map(s => (s.url ? virtualPathOf(s.url, base) : null)).filter((p): p is string => !!p);
  } catch {
    return [];
  }
}

/**
 * Name AltMount gets for the upload (its file name, without ".nzb"). AltMount
 * files a release under a folder named like the upload, and when that name ends
 * in a video extension its reply offers only the folder (answers 400 "Cannot
 * stream directory"). So a release name ending in .mkv, .mp4
 * and the like goes up without that extension. The NZB itself is unchanged.
 * A copy under the Distributor's gate ends in its tag (`nameTag`), its underscores made dots: AltMount v0.4.0 reuses
 * an earlier upload whose name holds the new one, so two copies of a film never share a name.
 */
export function altmountUploadName(releaseName: string, nameTag?: string): string {
  const lower = releaseName.toLowerCase();
  const ext = VIDEO_EXTENSIONS.find(e => lower.endsWith(e));
  const stem = (ext ? releaseName.slice(0, -ext.length) : releaseName) || releaseName;
  if (!nameTag) return stem;
  return `${stem.replace(/_/g, '.')}.${nameTag}`;
}

export function createAltmountBackend(settings: AltmountSettings): Backend {
  const baseUrl = () => {
    if (!settings.url) throw configError('URL');
    return settings.url;
  };

  // AltMount's queue routes take the JWT of its login, which Codename: Kaiju keeps only for an AltMount of its own.
  let jwt: string | undefined;
  const queueRequest = async (method: string, path: string): Promise<{ status: number; body: string }> => {
    jwt ??= await loginAltmountJwt(baseUrl(), CANCEL_TIMEOUT_MS);
    const res = await fetch(new URL(path, baseUrl()), { method, headers: jwt ? { Cookie: `JWT=${jwt}` } : {}, signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS) });
    return { status: res.status, body: await res.text() };
  };
  /** The queue items uploaded under a name holding this tag: an answer that fails names none. */
  const queueIdsOf = async (nameTag: string): Promise<string[]> => {
    const { status, body } = await queueRequest('GET', '/api/queue?limit=100');
    if (status < 200 || status >= 300) return [];
    try {
      const { data } = JSON.parse(body) as { data?: QueueItem[] | { items?: QueueItem[] } };
      return (Array.isArray(data) ? data : data?.items ?? []).filter(i => i.nzb_path?.includes(nameTag)).map(i => String(i.id));
    } catch {
      return [];
    }
  };

  const mediaRequest = (rawPath: string): MediaRequest => {
    if (!settings.apiKey) throw configError('API key');
    const mediaPath = cleanFilePath(rawPath);
    if (mediaPath === null) throw new Error('AltMount file path is not a plain path inside its folder');
    const url = new URL('/api/files/stream', baseUrl());
    url.searchParams.set('path', mediaPath);
    url.searchParams.set('download_key', downloadKey(settings.apiKey));
    return { url, headers: {} };
  };

  // GET the first byte; the retries are part of the step.
  // 404/410: bad Source. 400 or a refused/dropped connection: Source kept.
  const probeFirstByte = async (video: PreparedVideo, logPrefix: string): Promise<void> => {
    const { url, headers } = mediaRequest(video.videoPath);
    const offered = () => video.offered ?? [];
    let attempt = 0;
    let kind: FirstByteKind = 'other';
    let what = '';
    while (attempt < PROBE_MAX_ATTEMPTS) {
      try {
        const resp = await fetch(url, { headers: { ...headers, Range: 'bytes=0-0' }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        await resp.body?.cancel().catch(() => {});
        if (resp.status === 206 || resp.status === 200) {
          const total = /^bytes 0-0\/(\d+)$/.exec(resp.headers.get('content-range') ?? '')?.[1];
          if (total && !video.videoSize) video.videoSize = parseInt(total, 10);
          return;
        }
        kind = kindOfStatus(resp.status);
        what = `status ${resp.status}`;
        if (kind === 'gone') {
          await logFirstByteFailure(logPrefix, what, video.videoPath, offered);
          throw sourceFailure(`Video file not servable (${resp.status}): ${video.videoPath}`, false, true);
        }
        console.warn(`${logPrefix}  ⚠️ AltMount probe returned ${resp.status}`);
      } catch (err) {
        if (isSourceFailure(err)) throw err;
        kind = kindOfFetchError(err);
        what = kind === 'keep-source' ? 'connection refused or dropped' : 'timed out';
        console.warn(`${logPrefix}  ⚠️ AltMount probe attempt ${attempt + 1}/${PROBE_MAX_ATTEMPTS} failed: ${(err as Error).message}`);
      }
      attempt++;
      if (attempt < PROBE_MAX_ATTEMPTS) await new Promise(r => setTimeout(r, PROBE_RETRY_DELAY_MS));
    }
    await logFirstByteFailure(logPrefix, what, video.videoPath, offered);
    if (kind === 'keep-source') throw firstByteKeptError(video.videoPath, what);
    throw sourceFailure(`Video file not servable (probe failed after ${attempt} attempts): ${video.videoPath}`, false, true);
  };

  return {
    id: 'altmount',
    label: 'AltMount',
    capabilities: ALTMOUNT_CAPABILITIES,

    // AltMount keeps no library Codename: Kaiju can look up: always prepare.
    findPrepared: async () => null,

    async stillPrepared(mediaPath) {
      try {
        const { url, headers } = mediaRequest(mediaPath);
        const res = await fetch(url, { headers: { ...headers, Range: 'bytes=0-0' }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        await res.body?.cancel().catch(() => {});
        return res.status === 200 || res.status === 206;
      } catch {
        return false;
      }
    },

    async prepare(source, opts = {}) {
      const { logPrefix = '', timeoutMs = 0, onJob, stopChecks, stop, goesLast, gateUpload } = opts;
      const isCancelled = () => opts.isCancelled?.() === true || stop?.aborted === true;
      if (!settings.apiKey) throw configError('API key');
      const apiKey = settings.apiKey;
      // Codename: Kaiju grabs the NZB itself (size and redirect limits, validation,
      // grab tracking) through the shared step, and uploads it.
      let grabbed: Awaited<ReturnType<typeof grabSourceNzb>>;
      try {
        grabbed = await grabSourceNzb(source, { budgetMs: timeoutMs, logPrefix, stopChecks, stop, goesLast });
      } catch (err) {
        if (isCancelled()) throw new PrepareCancelledError();
        throw err;
      }
      if (isCancelled()) throw new PrepareCancelledError();
      const { remainingMs } = grabbed;
      const se = seasonEpisodeOf(source.episodePattern);
      // Under the Distributor's gate the copy goes up cleaned (which already renames SSEE episode files), its tag in the upload's name.
      const gated = gateUpload?.(grabbed.nzb, {
        title: source.title,
        ...(se ?? {}),
        ...(source.episodePattern ? { episodePattern: source.episodePattern } : {}),
      });
      let nzb: string;
      if (gated) {
        nzb = gated.nzb;
      } else {
        // Deduplicate repeated positive segment numbers per <file> (matching cleanNzb) so external AltMount does not
        // double-count volume bytes when an indexer merges two posting runs into one <file>.
        const deduped = stripDuplicateSegments(grabbed.nzb);
        if (deduped.removed > 0) console.log(`${logPrefix}  \u2702\uFE0F Removed ${deduped.removed} duplicate segment(s) from NZB before AltMount upload`);
        // A pack naming the episode only as S0407 goes up with its files named S04E07, which AltMount v0.4.0's matcher
        // reads (kipsilabs/altmount#1096); the health check passed it on those names.
        const renamed = se ? renameEpisodeFiles(deduped.nzb, se.season, se.episode, source.title) : { nzb: deduped.nzb, renamed: 0 };
        if (renamed.renamed > 0) console.log(`${logPrefix}  \u270F\uFE0F Renamed ${renamed.renamed} episode file(s) SxxEyy for AltMount v0.4.0 (named with no E)`);
        nzb = renamed.nzb;
      }
      // The setting is the ceiling; a shorter attempt budget from the caller wins.
      const settingSec = Math.max(1, settings.prepareTimeoutSec ?? 300);
      const waitSec = remainingMs > 0 ? Math.min(settingSec, Math.max(1, Math.ceil(remainingMs / 1000))) : settingSec;
      const buildForm = () => {
        const form = new FormData();
        form.append('file', new Blob([nzb], { type: 'application/x-nzb' }), `${altmountUploadName(source.title, gated?.nameTag)}.nzb`);
        form.append('category', settings.category || DEFAULT_ALTMOUNT_CATEGORY);
        form.append('timeout', String(waitSec));
        if (se) {
          form.append('season', String(se.season));
          form.append('episode', String(se.episode));
        }
        return form;
      };
      console.log(`${logPrefix}  \u{1F4E4} Sending Source to AltMount (waits up to ${waitSec}s)`);
      // One request uploads the NZB and waits for AltMount's import, so one step covers both.
      const media = await timeStep({ step: 'import_wait', source: source.indexerName, title: source.title, includes_upload: true }, async () => {
        const submitOnce = async (): Promise<{ res: Response; raw: string }> => {
          let res: Response;
          try {
            res = await fetch(new URL('/api/nzb/streams', baseUrl()), {
              method: 'POST',
              headers: { 'X-Api-Key': apiKey },
              body: buildForm(),
              signal: AbortSignal.timeout(waitSec * 1000 + SUBMIT_GRACE_MS),
            });
          } catch (err) {
            // Unreachable AltMount: not the Source's fault, so not a Source failure.
            throw new Error(`AltMount is not reachable (${(err as Error).message})`);
          }
          return { res, raw: await res.text().catch(() => '') };
        };
        let { res, raw } = await submitOnce();
        if (!isCancelled() && isUploadRace500(res.status, raw)) {
          console.warn(`${logPrefix}  \u26A0\uFE0F AltMount returned HTTP 500 "NZB processing failed" — retrying upload once`);
          await new Promise(r => setTimeout(r, UPLOAD_RACE_RETRY_DELAY_MS));
          if (isCancelled()) throw new PrepareCancelledError();
          ({ res, raw } = await submitOnce());
        }
        // The job AltMount names, also for an answer that fails or comes after a stop: a copy let go is cancelled by it.
        const job = queueIdFromReply(raw);
        if (job) onJob?.(job);
        if (isCancelled()) throw new PrepareCancelledError();
        const text = raw.slice(0, 300);
        // AltMount says inconclusive when the provider kept silent: never the copy's fault. Without the Distributor
        // the answer counts as it always has.
        if (gated && !res.ok && /inconclusive/i.test(raw)) {
          throw new Error(`AltMount could not tell (${res.status}): ${text}`);
        }
        if (res.status === 408) {
          // AltMount keeps working on it; Codename: Kaiju just stopped waiting.
          throw sourceFailure(`AltMount did not finish preparing within ${waitSec}s`, true, false);
        }
        if (res.status === 400 || res.status === 422) {
          throw sourceFailure(`AltMount rejected the Source (${res.status}): ${text}`, false, true);
        }
        // A failed queue item ("NZB processing failed", or its error message) is the
        // Source's fault. AltMount-side 500s (queue lookup, output listing, upload
        // handling, progress stream) are not.
        if (res.status === 500 && !BACKEND_SIDE_500.test(raw)) {
          throw sourceFailure(`AltMount could not process the Source: ${text}`, false, true);
        }
        if (!res.ok) {
          throw new Error(`AltMount returned status ${res.status}: ${text}`);
        }
        const ready = readyMediaOf(raw, baseUrl(), source.title);
        if (!ready) throw sourceFailure('AltMount returned no ready file for this Source', false, true);
        return { ...ready, offered: offeredPathsOf(raw, baseUrl()) };
      }, ready => ({ job: ready.queueId }));
      console.log(`${logPrefix}  \u2705 AltMount prepared the Source (${media.cached ? 'reused' : media.status || 'ready'})`);
      return { nzoId: media.queueId, videoPath: media.videoPath, videoSize: 0, offered: media.offered };
    },

    // GET the first byte (HEAD isn't proof the file is readable). A cached
    // entry skipped AltMount's own byte probe, so this always runs.
    probe: (video, opts = {}) => timeStep(
      { step: 'first_byte', source: opts.source, title: opts.title, job: video.nzoId },
      () => probeFirstByte(video, opts.logPrefix ?? ''),
    ),

    // Stops the job's import and deletes its queue entry. v0.4.0 cancels only a job it is processing and deletes only one
    // it is not, so the delete is asked again until the cancelled worker has stopped. Best effort.
    async cancel(jobId) {
      for (const id of QUEUE_ID.test(jobId) ? [jobId] : await queueIdsOf(jobId)) {
        const item = `/api/queue/${id}`;
        const { status: cancelStatus } = await queueRequest('POST', `${item}/cancel`);
        if (cancelStatus === 401 || cancelStatus === 403) return;
        for (let attempt = 1; attempt <= DELETE_MAX_ATTEMPTS; attempt++) {
          const { status } = await queueRequest('DELETE', item);
          if (status === 401 || status === 403) return;
          if (status < 300 || status === 404) break;
          await new Promise(r => setTimeout(r, DELETE_RETRY_DELAY_MS));
        }
      }
    },

    mediaRequest,

    status: async form => testAltmountConnection({
      url: (form?.altmountUrl as string | undefined) ?? settings.url,
      apiKey: (form?.altmountApiKey as string | undefined) ?? settings.apiKey,
      category: (form?.altmountCategory as string | undefined) ?? settings.category,
    }),
  };
}
