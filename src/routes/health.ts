/**
 * Public /health endpoint handler (used by Docker HEALTHCHECK and the Updater).
 */
import type express from 'express';
import type { AnimeDatabaseStatus } from '../anime/types.js';

export interface HealthRouteDeps {
  unreadableStatus: () => string | undefined;
  indexerCount: () => number;
  getDatabaseStatus: () => AnimeDatabaseStatus;
  version: string;
}

export function createHealthHandler(deps: HealthRouteDeps): express.RequestHandler {
  return (_req, res) => {
    const animeDb = deps.getDatabaseStatus();
    res.json({
      status: deps.unreadableStatus() ?? 'ok',
      indexers: deps.indexerCount(),
      animeDbLoaded: animeDb.loaded,
      animeDbLastRefresh: animeDb.lastRefresh,
      animeDbMappings: animeDb.totalMappings,
      version: deps.version,
    });
  };
}
