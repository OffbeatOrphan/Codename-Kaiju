/**
 * The kept NZBs: each NZB downloaded from an indexer stays on disk for 7 days (`config/nzb-cache/`), so that a title
 * played again, by an Ambush, a press or a Prepare, after a restart too, costs no download. Past
 * `limits.nzbCacheBytes` in all, the least recently used go first.
 *
 * What is kept is known in memory, read from the folder once at the start, so "is it here?" is answered at once
 * (`hasCachedNzb`); the NZB itself is read, written and removed without holding up the app, one change at a time.
 *
 * A file is named by a hash of its link, which may hold a key, and only the app's user can read it. Its first line
 * holds a checksum of the rest: a damaged, half-written or foreign file counts as not there and is removed. Its
 * modified time is when it was downloaded, its accessed time when it was last used, both set by this module.
 *
 * An NZB not written yet is held in memory. On a disk that is full or read-only it stays there for 10 minutes, so that
 * the check and the prepare of one showing still share one download; the log says so once.
 */

import crypto from 'node:crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { limits } from '../limits.js';
import { keepOwner, replaceFileAsync } from '../utils/replaceFile.js';
import { readBoundedAsync } from '../utils/readBounded.js';

const FOLDER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'nzb-cache');
const KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const HELD_MS = 10 * 60 * 1000;
const SWEEP_MS = 10 * 60 * 1000;
const FILE_NAME = /^[0-9a-f]{64}\.nzb$/;
const HEADER = /^kaiju-nzb 1 ([0-9a-f]{64})\n$/;
const HEADER_BYTES = 'kaiju-nzb 1 '.length + 64 + 1;

interface Entry {
  /** The file's size, its first line included. */
  bytes: number;
  storedAt: number;
  expiresAt: number;
  /** The NZB, while it is not on disk. */
  held?: string;
}

const kept = new Map<string, Entry>(); // by file name, the least recently used first
let totalBytes = 0;
let saidWhy = false;

const nameOf = (url: string): string => `${crypto.createHash('sha256').update(url).digest('hex')}.nzb`;
const fileOf = (name: string): string => path.join(FOLDER, name);
const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? (err as Error).name;
/** The checksum, worked out beside the app's own thread: an NZB can be over 100 MB. */
const checksumOf = async (body: Buffer): Promise<string> =>
  Buffer.from(await crypto.webcrypto.subtle.digest('SHA-256', body as Uint8Array<ArrayBuffer>)).toString('hex');

/** The changes on disk, one after the other: a removal and a new write of one NZB never cross. */
let changes: Promise<unknown> = Promise.resolve();
function queue<T>(change: () => Promise<T>): Promise<T> {
  const done = changes.then(change);
  changes = done.catch(() => { /* its own caller's to handle */ });
  return done;
}

/** Resolves once every change asked for so far is on disk (used by tests). */
export const nzbCacheSettled = async (): Promise<void> => { await changes; };

function sayOnce(what: string, err: unknown): void {
  if (saidWhy) return;
  saidWhy = true;
  console.warn(`⚠️ ${what} the folder for downloaded NZBs, config/nzb-cache (${codeOf(err)}): plays go on, but NZBs may be downloaded again`);
}

function forget(name: string): void {
  const entry = kept.get(name);
  if (!entry) return;
  totalBytes -= entry.bytes;
  kept.delete(name);
}

/** Forget an NZB and remove its file. */
function drop(name: string): void {
  forget(name);
  void queue(() => fs.promises.unlink(fileOf(name))).catch(err => {
    if (codeOf(err) !== 'ENOENT') sayOnce('Could not remove a file from', err);
  });
}

/** The entry of an NZB that is here and not past its time. */
function live(name: string): Entry | undefined {
  const entry = kept.get(name);
  if (entry && Date.now() >= entry.expiresAt) { drop(name); return undefined; }
  return entry;
}

function dropExpired(): void {
  for (const name of [...kept.keys()]) live(name);
}

/** Drop the least recently used until all fit, and the oldest held in memory until those do. `newest` stays. */
function makeRoom(newest?: string): void {
  let heldBytes = 0;
  for (const entry of kept.values()) if (entry.held !== undefined) heldBytes += entry.bytes;
  for (const [name, entry] of [...kept]) {
    if (name === newest) continue;
    const heldTooMuch = entry.held !== undefined && heldBytes > limits.nzbHeldBytes;
    if (totalBytes <= limits.nzbCacheBytes && !heldTooMuch) continue;
    if (entry.held !== undefined) heldBytes -= entry.bytes;
    drop(name);
  }
}

/** Makes the folder, for the app's user alone. One that is a link is not used: what is in it may be someone's own. */
async function readyFolder(): Promise<void> {
  try {
    await fs.promises.mkdir(FOLDER, { mode: 0o700 });
    keepOwner(FOLDER, await fs.promises.stat(path.dirname(FOLDER)), FOLDER);
  } catch (err) {
    if (codeOf(err) !== 'EEXIST') throw err;
  }
  const found = await fs.promises.lstat(FOLDER);
  if (!found.isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });
  if (found.mode & 0o077) await fs.promises.chmod(FOLDER, 0o700);
}

/** Used now, downloaded then. Never throws: a disk that refuses it only loses the order after a restart. */
const setTimes = (name: string, entry: Entry): Promise<void> =>
  fs.promises.lutimes(fileOf(name), new Date(), new Date(entry.storedAt)).catch(() => {});

async function write(name: string, entry: Entry): Promise<void> {
  if (kept.get(name) !== entry || entry.held === undefined) return; // dropped or stored again meanwhile
  try {
    await readyFolder();
    const body = Buffer.from(entry.held, 'utf8');
    await replaceFileAsync(fileOf(name), Buffer.concat([Buffer.from(`kaiju-nzb 1 ${await checksumOf(body)}\n`), body]));
    entry.held = undefined;
    await setTimes(name, entry);
  } catch (err) {
    if (entry.bytes > limits.nzbHeldBytes) {
      if (kept.get(name) === entry) forget(name);
    } else {
      entry.expiresAt = Date.now() + HELD_MS;
      makeRoom();
    }
    sayOnce('Could not write to', err);
  }
}

/** Keep an NZB, by its link. It is here at once; the write goes on by itself. */
export function cacheNzbContent(url: string, content: string): void {
  const name = nameOf(url);
  const bytes = HEADER_BYTES + Buffer.byteLength(content, 'utf8');
  if (bytes > limits.nzbCacheBytes) { if (kept.has(name)) drop(name); return; }
  forget(name);
  const storedAt = Date.now();
  const entry: Entry = { bytes, storedAt, expiresAt: storedAt + KEPT_MS, held: content };
  kept.set(name, entry);
  totalBytes += bytes;
  makeRoom(name);
  void queue(() => write(name, entry));
}

/** Whether the NZB of a link is here, answered at once. */
export const hasCachedNzb = (url: string): boolean => live(nameOf(url)) !== undefined;

/** The kept NZB of a link, or undefined when it is not here, past its time or damaged. */
export async function getCachedNzbContent(url: string): Promise<string | undefined> {
  const name = nameOf(url);
  const entry = live(name);
  if (!entry) return undefined;
  kept.delete(name);
  kept.set(name, entry); // the most recently used
  if (entry.held !== undefined) return entry.held;
  let body: Buffer | undefined;
  try {
    const file = await readBoundedAsync(fileOf(name), Math.min(limits.nzbBytes + HEADER_BYTES, limits.nzbCacheBytes));
    const sum = HEADER.exec(file.subarray(0, HEADER_BYTES).toString('latin1'))?.[1];
    const rest = file.subarray(HEADER_BYTES);
    if (sum && sum === await checksumOf(rest)) body = rest;
  } catch { /* not readable: as not there */ }
  if (!body) {
    if (kept.get(name) === entry) drop(name);
    return undefined;
  }
  void queue(async () => { if (kept.get(name) === entry) await setTimes(name, entry); });
  return body.toString('utf8');
}

/** An NZB found to be bad is not kept. */
export function dropCachedNzb(url: string): void {
  const name = nameOf(url);
  if (kept.has(name)) drop(name);
}

/** How many NZBs are kept, and their bytes. */
export function nzbCacheStats(): { files: number; bytes: number } {
  dropExpired();
  return { files: kept.size, bytes: totalBytes };
}

/** Remove every kept NZB, and say how many files and bytes went. Throws when a file could not be removed: it is still kept. */
export async function clearNzbCache(): Promise<{ files: number; bytes: number }> {
  return queue(async () => {
    const gone = { files: 0, bytes: 0 };
    let failed: unknown;
    for (const [name, entry] of [...kept]) {
      try {
        await fs.promises.unlink(fileOf(name));
      } catch (err) {
        // Held in memory alone: no file, or none that can be there on this disk.
        if (codeOf(err) !== 'ENOENT' && entry.held === undefined) { failed ??= err; continue; }
      }
      gone.files++;
      gone.bytes += entry.bytes;
      if (kept.get(name) === entry) forget(name);
    }
    if (failed) throw new Error(`the downloaded NZBs could not all be removed (${codeOf(failed)})`);
    return gone;
  });
}

/** What the folder holds at the start. What is past its time, half-written or not ours is removed. */
function load(): void {
  let names: string[];
  try {
    if (!fs.lstatSync(FOLDER).isDirectory()) return;
    names = fs.readdirSync(FOLDER);
  } catch { return; } // none yet
  const now = Date.now();
  const found: { name: string; entry: Entry; usedAt: number }[] = [];
  for (const name of names) {
    try {
      const file = fs.lstatSync(fileOf(name));
      if (file.isDirectory()) continue;
      const storedAt = Math.min(file.mtimeMs, now); // a time to come: written while the clock was wrong
      if (!FILE_NAME.test(name) || !file.isFile() || now >= storedAt + KEPT_MS) { drop(name); continue; }
      found.push({ name, usedAt: file.atimeMs, entry: { bytes: file.size, storedAt, expiresAt: storedAt + KEPT_MS } });
    } catch { /* gone meanwhile */ }
  }
  for (const { name, entry } of found.sort((a, b) => a.usedAt - b.usedAt)) {
    kept.set(name, entry);
    totalBytes += entry.bytes;
  }
  makeRoom();
}

load();
setInterval(dropExpired, SWEEP_MS).unref();
