/**
 * Graceful process shutdown: stops background refreshes, flushes disk caches, any queued users.json updates and the day's counts,
 * then stops the Distributor (waiting at most 3 s).
 */
import { flushPendingUsersSave } from './auth/auth.js';
import { stopDailyRefresh } from './anime/animeDatabase.js';
import { flushIndexerState } from './indexers/state.js';
import { saveCacheToDisk } from './play/index.js';

const STOP_WAIT_MS = 3_000;

export function installShutdownHandlers(stopDistributor: () => Promise<void>): void {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received, saving caches...`);
    stopDailyRefresh();
    saveCacheToDisk();
    flushPendingUsersSave();
    flushIndexerState();
    setTimeout(() => process.exit(0), STOP_WAIT_MS).unref();
    void stopDistributor().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
