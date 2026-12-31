/**
 * What the app knows of each indexer over a restart, `indexer-state.json` in the settings folder: one object with a part
 * for each user, and in a part one entry for each indexer, by its name in the settings. `cooldowns` is cooldown.ts's, `days`
 * dayCounts.ts's. No key goes in it.
 *
 * It is read once, at the start, and only for the indexers the settings have then. A file that is missing or damaged, or
 * an entry its part can't read, counts as nothing known; a save that fails leaves the old file and what is in memory. An
 * indexer that is renamed takes its entries along, one that is removed loses them (src/config/indexerCrud.ts); Undo puts
 * them back (indexerTable.ts).
 */
import path from 'node:path';
import { CONFIG_FILE, configData } from '../config/schema.js';
import { replaceFile } from '../utils/replaceFile.js';
import { readBoundedSync } from '../utils/readBounded.js';
import { wholeJson } from '../utils/wholeJson.js';

/** In an object, so that a test can keep a file of its own. */
export const indexerStateFile = { path: path.join(path.dirname(CONFIG_FILE), 'indexer-state.json') };

type PartName = 'cooldowns' | 'days';
type MemoryPartName = 'oldKeys';
type AnyPartName = PartName | MemoryPartName;
const PART_NAMES: readonly PartName[] = ['cooldowns', 'days'];
const MAX_STATE_BYTES = 4 * 1024 * 1024;

export interface StatePart<T> {
  get(indexer: string): T | undefined;
  /** Keeps the entry and saves the file; undefined forgets it. Nothing is kept for an indexer the settings don't have. */
  set(indexer: string, entry: T | undefined): void;
  /** The same for an entry that changes often: the file is saved within SOON_MS, so a crash loses no more than that. */
  setSoon(indexer: string, entry: T): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isSaved = (indexer: string) => configData.indexers.some(i => i.name === indexer);

/** The known parts of the file as they were read, each entry as it stands there. */
function readFile(): Partial<Record<PartName, unknown>> {
  let bytes: Buffer;
  try {
    bytes = readBoundedSync(indexerStateFile.path, MAX_STATE_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`⚠️  indexer-state.json can't be read, no Cooldown is known: ${(error as Error).message}`);
    return {};
  }
  const json = wholeJson(bytes);
  if ('value' in json && isObject(json.value)) {
    const known: Partial<Record<PartName, unknown>> = {};
    for (const name of PART_NAMES) if (Object.hasOwn(json.value, name)) known[name] = json.value[name];
    return known;
  }
  console.warn(`⚠️  indexer-state.json is damaged, no Cooldown is known: ${'wrong' in json ? json.wrong : 'it is no such file'}`);
  return {};
}

const parts = new Map<PartName, { entries: Map<string, unknown>; read: (entry: unknown) => unknown }>();
const memoryParts = new Map<MemoryPartName, Map<string, unknown>>();
const renameListeners: ((from: string, to: string) => void)[] = [];
let onDisk = readFile();
let saveFailed = false;
const SOON_MS = 1_000;
/** Runs while something in memory is not in the file yet. */
let soon: ReturnType<typeof setTimeout> | undefined;

function fill(part: PartName): void {
  const { entries, read } = parts.get(part)!;
  entries.clear();
  const saved = onDisk[part];
  if (!isObject(saved)) return;
  for (const [indexer, entry] of Object.entries(saved)) {
    const known = isSaved(indexer) ? read(entry) : undefined;
    if (known !== undefined) entries.set(indexer, known);
  }
}

function save(): void {
  clearTimeout(soon);
  soon = undefined;
  // A known part nobody has asked for yet stays as it was read; unknown keys are never written back.
  const whole: Partial<Record<PartName, unknown>> = {};
  for (const name of PART_NAMES) {
    const part = parts.get(name);
    if (part) whole[name] = Object.fromEntries(part.entries);
    else if (onDisk[name] !== undefined) whole[name] = onDisk[name];
  }
  try {
    replaceFile(indexerStateFile.path, JSON.stringify(whole));
    saveFailed = false;
  } catch (error) {
    if (!saveFailed) console.warn(`⚠️  indexer-state.json could not be saved, Cooldowns and day counts are kept until a restart: ${(error as Error).message}`);
    saveFailed = true;
  }
}

/** One user's part of the file. `read` turns an entry of the file into its own, undefined when it can't be used. */
export function statePart<T>(part: PartName, read: (entry: unknown) => T | undefined): StatePart<T> {
  parts.set(part, { entries: new Map(), read });
  fill(part);
  const { entries } = parts.get(part)!;
  return {
    get: indexer => entries.get(indexer) as T | undefined,
    set(indexer, entry) {
      if (entry === undefined ? !entries.delete(indexer) : !isSaved(indexer)) return;
      if (entry !== undefined) entries.set(indexer, entry);
      save();
    },
    setSoon(indexer, entry) {
      if (!isSaved(indexer)) return;
      entries.set(indexer, entry);
      soon ??= setTimeout(save, SOON_MS).unref();
    },
  };
}

/** Per-indexer state kept only in memory: follows renames, drops on removal, survives Undo, and is never saved to disk. */
export function memoryPart<T>(name: MemoryPartName): Map<string, T> {
  let entries = memoryParts.get(name) as Map<string, T> | undefined;
  if (!entries) {
    entries = new Map();
    memoryParts.set(name, entries as Map<string, unknown>);
  }
  return entries;
}

/** Called whenever a saved indexer is renamed. */
export function onIndexerRename(tell: (from: string, to: string) => void): void {
  renameListeners.push(tell);
}

/** Saves what still waits to be saved, as the app stops. */
export function flushIndexerState(): void {
  if (soon) save();
}

export function renameIndexerState(from: string, to: string): void {
  let changed = false;
  for (const { entries } of parts.values()) {
    changed = entries.delete(to) || changed;
    if (!entries.has(from)) continue;
    entries.set(to, entries.get(from));
    entries.delete(from);
    changed = true;
  }
  for (const entries of memoryParts.values()) {
    entries.delete(to);
    if (!entries.has(from)) continue;
    entries.set(to, entries.get(from));
    entries.delete(from);
  }
  for (const tell of renameListeners) tell(from, to);
  if (changed) save();
}

export function forgetIndexerState(indexer: string): void {
  let changed = false;
  for (const { entries } of parts.values()) changed = entries.delete(indexer) || changed;
  for (const entries of memoryParts.values()) entries.delete(indexer);
  if (changed) save();
}

/** An indexer's entry in each part that has one. */
export type IndexerEntries = ReadonlyMap<AnyPartName, unknown>;

/** All that is known of the indexer now, what still waits to be saved too, for Undo to put back after its removal. */
export function entriesOf(indexer: string): IndexerEntries {
  const all = new Map<AnyPartName, unknown>();
  for (const [name, { entries }] of parts) if (entries.has(indexer)) all.set(name, entries.get(indexer));
  for (const [name, entries] of memoryParts) if (entries.has(indexer)) all.set(name, entries.get(indexer));
  return all;
}

/** Puts them back as they were, once the settings have the indexer again. */
export function putBackEntries(indexer: string, kept: IndexerEntries): void {
  if (kept.size === 0 || !isSaved(indexer)) return;
  let diskChanged = false;
  for (const [name, entry] of kept) {
    const disk = parts.get(name as PartName);
    if (disk) { disk.entries.set(indexer, entry); diskChanged = true; }
    else memoryParts.get(name as MemoryPartName)?.set(indexer, entry);
  }
  if (diskChanged) save();
}

/** Reads the file again, as a restart after a crash does: what was not saved yet is lost. For tests. */
export function rereadIndexerState(): void {
  clearTimeout(soon);
  soon = undefined;
  for (const entries of memoryParts.values()) entries.clear();
  onDisk = readFile();
  for (const part of parts.keys()) fill(part);
}
