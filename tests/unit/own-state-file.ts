// The unit tests share one settings folder and run side by side, so a test of what indexer-state.json keeps has a file of
// its own, in a new folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { indexerStateFile, rereadIndexerState } from '../../src/indexers/state.ts';

/** A new, empty place for the file, with nothing known of any indexer. */
export function ownStateFile(): void {
  indexerStateFile.path = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-state-')), 'indexer-state.json');
  rereadIndexerState();
}
