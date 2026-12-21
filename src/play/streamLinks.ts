/**
 * The Sources the stream lists' links name. A link carries a reference (`ref`), never the Source's own address: what a
 * play fetches is looked up here, so only a Source a search found can be played. The same Source keeps its reference
 * from list to list.
 *
 * Kept in `config/stream-links.jsonl`, one line per Source, so links live through a restart and long after their
 * list's Regeneration group: a Player goes on with a link days later. A list adds only the lines of its new Sources; the
 * file is written whole again only when it holds lines no longer needed, or after a write that failed.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { STREAM_LINK_TTL_SECONDS, STREAM_LINKS_MAX } from '../config/fixedValues.js';
import { replaceFile } from '../utils/replaceFile.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STREAM_LINKS_FILE = path.join(__dirname, '..', '..', 'config', 'stream-links.jsonl');

/** A Source as a link's play needs it once the list's Regeneration group is gone. */
export interface LinkedSource {
  nzbUrl: string;
  title: string;
  indexerName: string;
  /** Proxy exit IP captured at search time (RegenerationCandidate.searchExitIp). */
  searchExitIp?: string;
}

interface Kept { source: LinkedSource; at: number }
/** A line of the file: a Source with its reference, or (no `nzbUrl`) the time a known one was last listed or played. */
type Line = { ref: string; at: number } & Partial<LinkedSource>;

const TTL_MS = STREAM_LINK_TTL_SECONDS * 1000;
/** How old a Source's time may get before a list or a play writes it anew: a seek writes nothing. */
const RENEW_MS = 24 * 3_600_000;

/** By reference, the one longest unused first. */
const kept = new Map<string, Kept>();
const refs = new Map<string, string>();
let lines = 0;
let writeWhole = false;

const identity = (s: LinkedSource): string => JSON.stringify([s.nzbUrl, s.title, s.indexerName, s.searchExitIp ?? '']);

function keep(ref: string, source: LinkedSource, at: number): void {
  kept.delete(ref);
  kept.set(ref, { source, at });
  refs.set(identity(source), ref);
}

function forget(ref: string): void {
  const entry = kept.get(ref);
  if (!entry) return;
  kept.delete(ref);
  refs.delete(identity(entry.source));
}

function dropOld(now: number): void {
  for (const [ref, { at }] of kept) {
    if (now - at <= TTL_MS && kept.size <= STREAM_LINKS_MAX) break;
    forget(ref);
  }
}

const lineOf = (ref: string, { source, at }: Kept): string => JSON.stringify({ ref, at, ...source } satisfies Line) + '\n';

function save(added: string[]): void {
  if (!added.length && !writeWhole) return;
  try {
    fs.mkdirSync(path.dirname(STREAM_LINKS_FILE), { recursive: true });
    if (writeWhole || lines + added.length > 2 * STREAM_LINKS_MAX) {
      replaceFile(STREAM_LINKS_FILE, [...kept].map(([ref, entry]) => lineOf(ref, entry)).join(''), 0o600);
      lines = kept.size;
      writeWhole = false;
    } else {
      fs.appendFileSync(STREAM_LINKS_FILE, added.join(''), { mode: 0o600 });
      fs.chmodSync(STREAM_LINKS_FILE, 0o600);
      lines += added.length;
    }
  } catch (err) {
    // A line may be half written: the next save writes the file whole.
    if (!writeWhole) console.warn(`⚠️  The links' Sources were not saved (${(err as NodeJS.ErrnoException).code ?? 'error'}): until they are, a restart forgets them`);
    writeWhole = true;
  }
}

function load(): void {
  let raw: string;
  try { raw = fs.readFileSync(STREAM_LINKS_FILE, 'utf8'); } catch { return; }
  const now = Date.now();
  for (const text of raw.split('\n')) {
    if (!text) continue;
    lines++;
    try {
      const { ref, at, nzbUrl, title, indexerName, searchExitIp } = JSON.parse(text) as Line;
      if (typeof ref !== 'string' || typeof at !== 'number') continue;
      if (typeof nzbUrl === 'string' && typeof title === 'string') {
        keep(ref, { nzbUrl, title, indexerName: indexerName ?? '', ...(searchExitIp ? { searchExitIp } : {}) }, at);
      } else {
        const entry = kept.get(ref);
        if (entry) keep(ref, entry.source, at);
      }
    } catch { /* a line cut off by a stop mid-write: that Source's links are no longer known */ }
  }
  dropOld(now);
  // Lines no longer needed, or a last line cut off, which the next one would run into.
  writeWhole = lines !== kept.size || (raw !== '' && !raw.endsWith('\n'));
  save([]);
  if (kept.size) console.log(`💾 Loaded ${kept.size} Source(s) the stream lists' links name`);
}

/** The references of a list's Sources, in their order: one write for the list. */
export function linkRefsOf(sources: readonly LinkedSource[]): string[] {
  const now = Date.now();
  const added: string[] = [];
  const out = sources.map(({ nzbUrl, title, indexerName, searchExitIp }) => {
    const source: LinkedSource = { nzbUrl, title, indexerName: indexerName ?? '', ...(searchExitIp ? { searchExitIp } : {}) };
    const known = refs.get(identity(source));
    if (known) {
      renew(known, now, added);
      return known;
    }
    const ref = crypto.randomBytes(16).toString('base64url');
    keep(ref, source, now);
    added.push(lineOf(ref, { source, at: now }));
    return ref;
  });
  dropOld(now);
  save(added);
  return out;
}

/** A known Source listed or played now. Its time is written once a day. */
function renew(ref: string, now: number, added: string[]): void {
  const { source, at } = kept.get(ref)!;
  const old = now - at >= RENEW_MS;
  keep(ref, source, old ? now : at); // the last to be dropped
  if (old) added.push(JSON.stringify({ ref, at: now } satisfies Line) + '\n');
}

/** The Source a played link names; undefined when it is not (or no longer) known. Playing it keeps it. */
export function linkedSource(ref: string | undefined): LinkedSource | undefined {
  const entry = ref === undefined ? undefined : kept.get(ref);
  if (!ref || !entry) return undefined;
  const now = Date.now();
  if (now - entry.at > TTL_MS) {
    forget(ref);
    return undefined;
  }
  const added: string[] = [];
  renew(ref, now, added);
  save(added);
  return entry.source;
}

load();
