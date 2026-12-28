/**
 * Whether an indexer is local: one the owner added at an address on this computer or the home network (a Prowlarr or
 * NZBHydra beside the app, the tests' stand-in). It is settled from the address as the owner adds or edits it and
 * saved with the indexer (`local`), never from what a later request finds: a local indexer goes wherever it says, and
 * one on the internet is never followed to a local address (src/indexerFetch.ts).
 *
 * An entry that does not say (saved before this, or written into config.json by hand) is settled once, the same way,
 * from its own address: at the start, when it is saved too (settleSavedIndexers), or else at its first request, kept
 * until the app stops and saved at the next start.
 */

import { getIndexers, updateIndexer } from '../config/index.js';
import { addressIsLocal } from '../localAddress.js';

type Saved = { name: string; url: string; local?: boolean };

const keyOf = (i: Saved) => `${i.name}\n${i.url}`;
/** What was settled for an entry that does not say, by name and address. */
const settled = new Map<string, boolean>();
const settling = new Map<string, Promise<boolean>>();

async function settle(indexer: Saved): Promise<boolean> {
  try {
    const local = await addressIsLocal(indexer.url);
    settled.set(keyOf(indexer), local);
    return local;
  } catch {
    return false; // its name has no address now: this request finds that out itself, and the next one asks again
  }
}

/** Whether the indexer is local: as its entry says, else as settled once from its address. */
export async function indexerIsLocal(indexer: Saved): Promise<boolean> {
  if (typeof indexer.local === 'boolean') return indexer.local;
  const saved = getIndexers().find(i => i.name === indexer.name && i.url === indexer.url);
  if (typeof saved?.local === 'boolean') return saved.local;
  const key = keyOf(indexer);
  const known = settled.get(key);
  if (known !== undefined) return known;
  let run = settling.get(key);
  if (!run) {
    run = settle(indexer).finally(() => settling.delete(key));
    settling.set(key, run);
  }
  return run;
}

/** The same for the saved indexer of this name, as an NZB grab knows it. One that is not saved (removed since) is not local. */
export async function namedIndexerIsLocal(name: string | undefined): Promise<boolean> {
  const saved = name === undefined ? undefined : getIndexers().find(i => i.name === name);
  return saved ? indexerIsLocal(saved) : false;
}

/** At the start: every saved indexer whose entry does not say is settled and saved, once. */
export async function settleSavedIndexers(): Promise<void> {
  for (const indexer of getIndexers()) {
    if (typeof indexer.local === 'boolean') continue;
    await indexerIsLocal(indexer);
    const local = settled.get(keyOf(indexer));
    const now = getIndexers().find(i => i.name === indexer.name);
    if (local === undefined || !now || now.url !== indexer.url || typeof now.local === 'boolean') continue;
    try {
      updateIndexer(indexer.name, { local });
    } catch (error) {
      console.error(`⚠️  Whether ${indexer.name} is a local indexer could not be saved (kept until restart): ${(error as Error).message}`);
    }
  }
}
