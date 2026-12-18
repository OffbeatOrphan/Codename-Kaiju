/**
 * Delivery: the one serve step of the play route. Codename: Kaiju serves the video itself, through its
 * buffer, by a 302 to its `/v` video route. There is no other way.
 */

import type { Request, Response as ExpressResponse } from 'express';
import { formatBytes } from '../parsers/metadataParsers.js';
import { resolveBaseUrl } from '../utils/urlHelpers.js';
import { getDeliveryLog } from './utils.js';
import { named } from '../utils/appLog.js';

/**
 * Serve a prepared video on this request. The log line goes out once per video, so the player's range probes and
 * seeks do not repeat it.
 */
export async function serveVideo(
  req: Request,
  res: ExpressResponse,
  video: { videoPath: string; videoSize?: number },
): Promise<void> {
  const lastDeliveryLog = getDeliveryLog();
  const log = !lastDeliveryLog.has(video.videoPath);
  if (log) lastDeliveryLog.set(video.videoPath, { at: Date.now() });
  const size = video.videoSize ? ` (${formatBytes(video.videoSize)})` : '';

  if (log) console.log(`  📡 Dual-Stage Proxy 302 streaming: ${named(video.videoPath)}${size}`);
  // The /v route adds auth, buffering and transparent reconnect; `_fb` brings a broken video back to this request.
  const proxyUrl = new URL(`${resolveBaseUrl(req)}${req.baseUrl}/v`);
  proxyUrl.searchParams.set('path', video.videoPath);
  proxyUrl.searchParams.set('_fb', req.originalUrl);
  if (req.query._norange === '1') proxyUrl.searchParams.set('_norange', '1');
  res.redirect(302, proxyUrl.href);
}
