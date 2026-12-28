/**
 * Status routes — /api/status/*
 *
 *   GET  /api/status               — the verdict, each connection, recent plays (each with its Device profile's current
 *                                    name, null for a deleted one, never its install key), today, the version
 *                                    (`?fresh=1` checks the connections now instead of using the last minute's check)
 *   POST /api/status/clear-cache   — forget saved searches, remembered Sources and the Backend's cached video; settings stay.
 *   POST /api/status/clear-history — empty the saved plays (Recent plays and Today), nothing else.
 */
import { Router } from 'express';
import { getActiveBackend } from '../backends/index.js';
import type { ClearCacheOutcome } from '../status/clearCache.js';
import { getConnections } from '../status/connections.js';
import { verdictOf } from '../status/verdict.js';
import { clearPlays, recentPlays, todayOf } from '../status/plays.js';
import { formatBytes } from '../parsers/metadataParsers.js';

export interface StatusDeps {
  version: string;
  /** Forget saved searches, remembered Sources and the Backend's cached video (src/status/clearCache.ts). */
  clearCache: () => ClearCacheOutcome | Promise<ClearCacheOutcome>;
  /** The current name of the Device profile with this install key; none for a deleted one. */
  profileNameOf: (key: string) => string | undefined;
}

export function createStatusRoutes(deps: StatusDeps): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    try {
      const connections = await getConnections({ fresh: req.query.fresh === '1' });
      const plays = recentPlays().map(({ profileKey, ...p }) =>
        profileKey ? { ...p, profile: deps.profileNameOf(profileKey) ?? null } : p);
      res.json({ verdict: verdictOf(connections), connections, plays, today: todayOf(), version: deps.version, cachesVideo: getActiveBackend().clearCache !== undefined });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  router.post('/clear-cache', async (_req, res) => {
    try {
      const { searches, sources, freedBytes } = await deps.clearCache();
      const s = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
      const freed = typeof freedBytes === 'number' && freedBytes > 0 ? formatBytes(freedBytes) : '';
      let message: string;
      if (searches + sources === 0 && !freed) {
        message = 'The cache was already empty. Settings stay.';
      } else if (freed && searches + sources === 0) {
        message = `Cleared ${freed} of cached video. Settings stay.`;
      } else if (freed) {
        message = `Cleared ${s(searches, 'saved search', 'saved searches')}, what it remembered of ${s(sources, 'Source', 'Sources')}, and ${freed} of cached video. Settings stay.`;
      } else {
        message = `Cleared ${s(searches, 'saved search', 'saved searches')} and what it remembered of ${s(sources, 'Source', 'Sources')}. Settings stay.`;
      }
      res.json({
        searches,
        sources,
        ...(freedBytes !== undefined ? { freedBytes } : {}),
        message,
      });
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
