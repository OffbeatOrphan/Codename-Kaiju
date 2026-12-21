/**
 * Status routes — /api/status/*
 *
 *   GET  /api/status              — the verdict, each connection, recent plays (each with its Device profile's current
 *                                   name, never its install key), today, the version
 *                                   (`?fresh=1` checks the connections now instead of using the last minute's check)
 *   POST /api/status/clear-cache  — forget saved searches and remembered Sources; settings stay. Says what it cleared.
 *   POST /api/status/clear-history — empty the saved plays (Recent plays and Today); nothing else. Says how many went.
 */
import { Router } from 'express';
import { getConnections } from '../status/connections.js';
import { verdictOf } from '../status/verdict.js';
import { clearPlays, recentPlays, todayOf } from '../status/plays.js';

export interface StatusDeps {
  version: string;
  /** Forget saved searches and remembered Sources; returns how many of each. */
  clearCache: () => { searches: number; sources: number };
  /** The current name of the Device profile with this install key; none for a deleted one. */
  profileNameOf: (key: string) => string | undefined;
}

export function createStatusRoutes(deps: StatusDeps): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    try {
      const connections = await getConnections({ fresh: req.query.fresh === '1' });
      const plays = recentPlays().map(({ profileKey, ...p }) =>
        profileKey ? { ...p, profile: deps.profileNameOf(profileKey) ?? 'A deleted profile' } : p);
      res.json({ verdict: verdictOf(connections), connections, plays, today: todayOf(), version: deps.version });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  router.post('/clear-cache', (_req, res) => {
    try {
      const { searches, sources } = deps.clearCache();
      const s = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
      res.json({
        searches, sources,
        message: searches + sources === 0
          ? 'The cache was already empty. Settings stay.'
          : `Cleared ${s(searches, 'saved search', 'saved searches')} and what it remembered of ${s(sources, 'Source', 'Sources')}. Settings stay.`,
      });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  router.post('/clear-history', (_req, res) => {
    try {
      const plays = clearPlays();
      res.json({ plays, message: 'History cleared.' });
    } catch {
      res.status(500).json({ error: "the plays could not be written to Codename: Kaiju's settings folder, so they were kept" });
    }
  });

  return router;
}
