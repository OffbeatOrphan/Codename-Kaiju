/**
 * An indexer's caps fetched by Codename: Kaiju itself: a Newznab indexer with no caps saved, or caps saved as unknown,
 * is asked `t=caps` once and its caps are kept in the config, so Kaiju Search asks it by every ID they list
 * (`idWaysOf`). A search never waits on the fetch: it asks the indexer by IMDb until the caps are kept. A failed fetch
 * keeps nothing (the indexer stays asked by IMDb). One the indexer answered (an HTTP error, an error reply, caps that
 * could not be read) is tried again only after CAPS_RETRY_MS; one that got no answer (refused, no address, a network
 * error, a timeout) by the next search, as the indexer may just not be up yet (Codename: Kaiju may start before
 * it). So is one that was not sent, as the indexer rests or no turn came in its line. Fetches of the same indexer share one request.
 */
import axios from 'axios';
import type { IndexerCaps, UsenetIndexer } from '../types.js';
import { asRead } from '../config/capsMigration.js';
import { configData, updateIndexer } from '../config/index.js';
import { fetchIndexerCaps } from '../parsers/newznabClient.js';
import { IndexerNotAskedError } from '../indexers/door.js';
import { indexerIsLocal } from '../indexers/indexerPlace.js';
import { NoTurnError } from '../indexers/line.js';

/** How long after a fetch the indexer answered an indexer whose caps are still unknown is not asked for them again. */
export const CAPS_RETRY_MS = 60 * 60 * 1000;

export interface CapsKeeperDeps {
  fetchCaps: (indexer: UsenetIndexer) => Promise<IndexerCaps>;
  /** Keeps an indexer's fetched caps, false when it did not; without it they are saved in the config file (keepInConfig). */
  keep?: (name: string, caps: IndexerCaps) => boolean;
  now: () => number;
}

/** True when the caps say nothing about either kind of search: never fetched, or saved as unknown. */
export function capsUnknown(caps: IndexerCaps | undefined): boolean {
  const read = asRead(caps);
  return read?.movieSearchParams === undefined && read?.tvSearchParams === undefined;
}

/** The default keep: the caps go to the indexer as it is now, unless its address or key changed while they were fetched. */
function keepInConfig(asked: UsenetIndexer) {
  return (name: string, caps: IndexerCaps) => {
    const now = configData.indexers.find(i => i.name === name);
    if (!now || now.url !== asked.url || now.apiKey !== asked.apiKey) return false;
    try {
      updateIndexer(name, { caps });
    } catch (error) {
      console.error(`⚠️  Caps of ${name} could not be saved (kept until restart): ${(error as Error).message}`);
    }
    return true;
  };
}

const defaults: CapsKeeperDeps = {
  fetchCaps: async i => fetchIndexerCaps(i.url, i.apiKey, await indexerIsLocal(i), { indexer: i.name }),
  now: () => Date.now(),
};

/** True when the fetch got no answer from the indexer at all: no connection, or none before the timeout. */
function noAnswer(error: unknown): boolean {
  return (axios.isAxiosError(error) && !error.response) || (error as Error | undefined)?.name === 'TimeoutError';
}

function createCapsKeeper(deps: Partial<CapsKeeperDeps>) {
  const d = { ...defaults, ...deps };
  const keep = (i: UsenetIndexer) => d.keep ?? keepInConfig(i);
  const tried = new Map<string, number>(); // indexer (name, address, key) -> when its last answered fetch ended
  const inFlight = new Map<string, Promise<void>>();

  const fetchOne = (i: UsenetIndexer, key: string) => {
    const running = (async () => {
      try {
        // Called after inFlight holds this fetch, so one that throws at once still leaves inFlight when it ends.
        const caps = await Promise.resolve().then(() => d.fetchCaps(i));
        if (keep(i)(i.name, caps)) console.log(`🔍 Caps of ${i.name} fetched and kept`);
        else console.log(`🔍 Caps of ${i.name} fetched but not kept: its address or key changed meanwhile`);
        tried.set(key, d.now());
      } catch (error) {
        if (error instanceof IndexerNotAskedError || error instanceof NoTurnError) return; // never sent
        const again = noAnswer(error) ? 'tried again by the next search' : 'tried again in an hour';
        console.warn(`⚠️  Caps of ${i.name} could not be fetched, asked by IMDb for now (${again}): ${(error as Error).message}`);
        if (!noAnswer(error)) tried.set(key, d.now());
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, running);
    return running;
  };

  return (indexers: UsenetIndexer[]): Promise<void> => Promise.all(indexers.map(i => {
    const key = `${i.name}\n${i.url}\n${i.apiKey}`;
    const running = inFlight.get(key);
    if (running) return running;
    if (!capsUnknown(i.caps)) return undefined;
    const at = tried.get(key);
    if (at !== undefined && d.now() - at < CAPS_RETRY_MS) return undefined;
    return fetchOne(i, key);
  })).then(() => undefined);
}

let keeper = createCapsKeeper({});

/** Fetches and keeps the caps of each of these indexers whose caps are unknown; resolves when all are done. */
export function keepIndexerCaps(indexers: UsenetIndexer[]): Promise<void> {
  return keeper(indexers);
}

/** For tests: a new keeper (nothing tried yet) with these deps in place of the defaults. */
export function setCapsKeeper(deps: Partial<CapsKeeperDeps>): void {
  keeper = createCapsKeeper(deps);
}
