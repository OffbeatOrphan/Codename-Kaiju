/**
 * Search memory: per show, the way that found the Source that played, the
 * name (the main one or another, with where it came from) and the episode's numbering (in its season, counted straight
 * through, or in an anime's own cour). The show's next episode asks that way (it takes one of the 3 name slots) and
 * tries what it finds first; one miss forgets it: the way found nothing, or a Source it found failed for a play.
 *
 * Every show, not only anime. Keyed by the show's IMDb id, or its TVDB id (`tvdb:<id>`). Kept on disk beside the
 * Source memory (`config/search-memory.json`), so it survives a restart.
 * Fixed: nothing here is a setting.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isMemoryWay, type RememberedWay, type NameFrom, type Numbering } from '../addon/kaijuSearch.js';
import { namedBy, type FlowTitle } from '../parsers/searchFlow.js';
import { named } from '../utils/appLog.js';
import { replaceFile } from '../utils/replaceFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SEARCH_MEMORY_FILE = path.join(__dirname, '..', '..', 'config', 'search-memory.json');

interface Entry { way: RememberedWay; at: number }
const ways = new Map<string, Entry>();

function load(): void {
  try {
    const saved = JSON.parse(fs.readFileSync(SEARCH_MEMORY_FILE, 'utf8')) as Record<string, Entry>;
    for (const [show, entry] of Object.entries(saved)) if (entry?.way?.name && entry.way.numbering) ways.set(show, entry);
  } catch { /* none saved, or unreadable: an empty memory */ }
}

function save(): void {
  try {
    fs.mkdirSync(path.dirname(SEARCH_MEMORY_FILE), { recursive: true });
    replaceFile(SEARCH_MEMORY_FILE, JSON.stringify(Object.fromEntries(ways), null, 2), 0o600);
  } catch (err) {
    console.warn(`⚠️  Search memory not saved: ${(err as Error).message}`);
  }
}

/** The show a title's search and play are for, as Search memory keys it: its IMDb id, else its TVDB id. */
export function showOf(imdbId: string | undefined, tvdbId: number | undefined): string | undefined {
  if (imdbId && /^tt\d+$/.test(imdbId)) return imdbId;
  return tvdbId !== undefined && Number.isFinite(tvdbId) && tvdbId > 0 ? `tvdb:${tvdbId}` : undefined;
}

/** The way Search memory holds for a show, if one. */
export function rememberedWay(show: string | undefined): RememberedWay | undefined {
  return show ? ways.get(show)?.way : undefined;
}

/** Forget a show's way (one miss: it found nothing, or a Source it found failed). */
export function forgetSearchWay(show: string, why: string): void {
  const entry = ways.get(show);
  if (!entry) return;
  ways.delete(show);
  save();
  console.log(`🧠 Search memory: forgot "${named(entry.way.name)}" (${entry.way.numbering}) for ${named(show)}: ${why}`);
}

const WAY = /^(?:name|memory):([a-z-]+):(season|absolute|own)(?: "(.*)")?$/;

/**
 * The way a played Source shows the next episode should ask: the first way that found it by a name other than the
 * main one in its season (an other name, or a number counted straight through), else the other name its release name
 * fits (found by ID or another name: an other name not asked, the fourth or later). None when the main name in its
 * season, or an ID, is all that found it: the normal order asks that way already. A title no source named in time has no
 * main name to remember: the way held stays.
 */
function wayOf(source: { title: string; foundBy?: readonly string[] }, flow: FlowTitle | undefined): RememberedWay | undefined {
  for (const found of source.foundBy ?? []) {
    const m = WAY.exec(found);
    if (!m) continue;
    const [, from, numbering, name] = m as unknown as [string, NameFrom, Numbering, string | undefined];
    if (name !== undefined) return { name, from, numbering };
    if (from === 'main' && numbering !== 'season' && flow?.name) return { name: flow.name, from, numbering };
  }
  const named = flow ? namedBy(source.title, flow) : undefined;
  return named ? { name: named.name, from: flow?.origins?.[named.name] ?? 'main', numbering: named.numbering } : undefined;
}

/** A play gave video: the show's next episode asks the way that found this Source. A Source the normal order
 *  finds leaves the memory as it is. */
export function playedFrom(play: { show?: string; type: string; flow?: FlowTitle } | undefined, source: { title: string; foundBy?: readonly string[] }): void {
  if (!play?.show || play.type !== 'series') return;
  const way = wayOf(source, play.flow);
  if (!way) return;
  const held = ways.get(play.show)?.way;
  if (held && held.name === way.name && held.numbering === way.numbering && held.from === way.from) return;
  ways.set(play.show, { way, at: Date.now() });
  save();
  console.log(`🧠 Search memory: ${named(play.show)}'s next episode asks by "${named(way.name)}" (${way.from}, ${way.numbering})`);
}

/** A Source failed for a play: when Search memory's way found it, the show's way is forgotten. */
export function failedFor(play: { show?: string } | undefined, source: { foundBy?: readonly string[] }): void {
  if (play?.show && (source.foundBy ?? []).some(isMemoryWay)) forgetSearchWay(play.show, 'a Source it found failed');
}

load();
