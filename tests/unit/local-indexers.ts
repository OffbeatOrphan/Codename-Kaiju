// The tests' stand-in indexers listen on loopback. A grab fetches an NZB link there only for an indexer the owner added
// at a local address (src/indexers/indexerPlace.ts), so a test whose Sources name an indexer says here that it is one.
import { configData } from '../../src/config/index.ts';
import { forgetIndexerState } from '../../src/indexers/state.ts';

/** Saves each name as an indexer added at a local address, switched off so that no search asks it. */
export function savedAsLocal(...names: string[]): void {
  for (const name of names) {
    if (configData.indexers.some(i => i.name === name)) continue;
    configData.indexers.push({ name, url: 'http://127.0.0.1/api', apiKey: 'k', enabled: false, local: true });
  }
}

/** No indexer rests or refused its key any more (src/indexers/cooldown.ts), for a test after one whose stand-in refused. */
export function noneRests(): void {
  for (const { name } of configData.indexers) forgetIndexerState(name);
}
