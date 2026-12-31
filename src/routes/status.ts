/**
 * Status routes — /api/status/*
 *
 *   GET  /api/status               — the verdict, each connection, recent plays (each with its Device profile's current
 *                                    name, null for a deleted one, never its install key), today, the version
 *                                    (`?fresh=1` checks the connections now instead of using the last minute's check)
 *   GET  /api/status/caches        — what is in each cache (src/status/caches.ts)
 *   POST /api/status/clear-cache   — clear the one cache named in the body (`{cache}`), or all of them without a name; answers
 *                                    with what went, in words too, and what is in each now. Settings stay.
 *   POST /api/status/clear-history — empty the saved plays (Recent plays and Today), nothing else.
 */
import { Router } from 'express';
import type { CacheName, Caches, CachesHeld } from '../status/caches.js';
import { getConnections } from '../status/connections.js';
import { verdictOf } from '../status/verdict.js';
import { clearPlays, recentPlays, todayOf } from '../status/plays.js';
import { formatBytes } from '../parsers/metadataParsers.js';

export interface StatusDeps {
  version: string;
  caches: Caches;
  /** The current name of the Device profile with this install key; none for a deleted one. */
  profileNameOf: (key: string) => string | undefined;
}

/** What a clearing took, in words. */
function clearedWords({ video, search, nzb, sources }: Partial<CachesHeld>, all: boolean): string {
  const some = (n: number, one: string, many = `${one}s`) => (n ? [`${n} ${n === 1 ? one : many}`] : []);
  const kinds = sources ? [...(sources.healthy ? [`${sources.healthy} healthy`] : []), ...(sources.dead ? [`${sources.dead} dead`] : [])] : [];
  const parts = [
    ...(video?.bytes ? [`${formatBytes(video.bytes)} of video`] : []),
    ...some(search?.titles ?? 0, 'title'),
    ...some(search?.searches ?? 0, 'search', 'searches'),
    ...some(nzb?.files ?? 0, 'NZB file'),
    ...(kinds.length ? [`${kinds.join(' and ')} ${sources!.healthy + sources!.dead === 1 ? 'Source' : 'Sources'}`] : []),
  ];
  // "a and b", but "a, b, and c": the last part can hold an "and" of its own.
  const list = parts.length < 3 ? parts.join(' and ') : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
  if (all) return `${list ? `Cleared ${list}` : 'Everything was already empty'}. Settings stay.`;
  return list ? `Cleared ${list}.` : 'It was already empty.';
}

export function createStatusRoutes(deps: StatusDeps): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    try {
      const connections = await getConnections({ fresh: req.query.fresh === '1' });
      const plays = recentPlays().map(({ profileKey, ...p }) =>
        profileKey ? { ...p, profile: deps.profileNameOf(profileKey) ?? null } : p);
      res.json({ verdict: verdictOf(connections), connections, plays, today: todayOf(), version: deps.version });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  // Asked for by itself, so that counting the video on disk never holds up the page.
  router.get('/caches', async (_req, res) => {
    try {
      res.json(await deps.caches.held());
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  router.post('/clear-cache', async (req, res) => {
    const asked: { cache?: unknown } = req.body ?? {};
    const all = asked.cache === undefined;
    if (!all && !deps.caches.has(asked.cache)) return void res.status(400).json({ error: 'there is no such cache' });
    try {
      const cleared = await deps.caches.clear(all ? undefined : asked.cache as CacheName);
      res.json({ cleared, message: clearedWords(cleared, all), caches: await deps.caches.held() });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  router.post('/clear-history', (_req, res) => {
    try {
      res.json({ plays: clearPlays(), message: 'History cleared.' });
    } catch {
      res.status(500).json({ error: "the plays could not be written to Codename: Kaiju's settings folder, so they were kept" });
    }
  });

  return router;
}
