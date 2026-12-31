/**
 * Regeneration
 * Keeps each list's Regeneration group: its ordered Sources, so a play whose import
 * fails comes back on the next one. Groups expire after a TTL to avoid unbounded growth.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { RegenerationCandidate, RegenerationGroup } from './types.js';
import type { PlayContext } from './playContext.js';
import { SEARCH_CACHE_TTL_SECONDS } from '../config/fixedValues.js';
import { mergeLate } from './lateSources.js';
import { mergeSaidLanguages } from '../utils/languageCodes.js';
import { replaceFile } from '../utils/replaceFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const regenerationGroups = new Map<string, RegenerationGroup>();

// Regeneration groups live as long as the search cache (a fixed time).
export function getRegenerationGroupTTLMs(): number {
  return SEARCH_CACHE_TTL_SECONDS * 1000;
}

// Disk persistence so the _fb redirect chain survives an addon restart;
// otherwise a post-restart /v 404 redirects to /stream?t=<envelope> with
// the original fbg inside, finds no in-memory group, and breaks the
// Regeneration. Mirrors streamCache.ts.
const REGENERATION_GROUPS_FILE = path.join(__dirname, '..', '..', 'config', 'regeneration-groups.json');
// v3: a group holds its play context in place of type, season, episode and episodes in season.
const REGENERATION_GROUPS_SCHEMA_VERSION = 3;

interface SerializedRegenerationGroup {
  version: number;
  id: string;
  candidates: RegenerationCandidate[];
  context: PlayContext;
  createdAt: number;
  forSurvey?: true;
}

function boundedCandidate(candidate: RegenerationCandidate): RegenerationCandidate {
  const { indexerLanguages: _l, indexerSubtitles: _s, ...rest } = candidate;
  void _l;
  void _s;
  return { ...rest, ...mergeSaidLanguages(candidate) };
}

function loadRegenerationGroupsFromDisk(): void {
  const ttl = getRegenerationGroupTTLMs();
  const now = Date.now();
  try {
    const raw = JSON.parse(fs.readFileSync(REGENERATION_GROUPS_FILE, 'utf-8')) as SerializedRegenerationGroup[];
    for (const entry of raw) {
      if (entry.version !== REGENERATION_GROUPS_SCHEMA_VERSION) {
        console.warn(`⚠️  Discarding Regeneration group (schema v${entry.version} != v${REGENERATION_GROUPS_SCHEMA_VERSION})`);
        continue;
      }
      if (now - entry.createdAt > ttl) continue;
      const { version: _v, id, ...group } = entry;
      void _v;
      if (!Array.isArray(group.candidates)) continue;
      regenerationGroups.set(id, { ...group, candidates: group.candidates.map(boundedCandidate) });
    }
    if (regenerationGroups.size) console.log(`💾 Loaded ${regenerationGroups.size} Regeneration group(s) from disk`);
  } catch {}
}

function saveRegenerationGroupsToDisk(): void {
  const ttl = getRegenerationGroupTTLMs();
  const now = Date.now();
  const data: SerializedRegenerationGroup[] = [];
  for (const [id, group] of regenerationGroups) {
    if (now - group.createdAt <= ttl) {
      data.push({ version: REGENERATION_GROUPS_SCHEMA_VERSION, id, ...group });
    }
  }
  try {
    fs.mkdirSync(path.dirname(REGENERATION_GROUPS_FILE), { recursive: true });
    replaceFile(REGENERATION_GROUPS_FILE, JSON.stringify(data, null, 2), 0o600);
  } catch {}
}

loadRegenerationGroupsFromDisk();

/** Store a list's Regeneration group with its play context: one disk write. */
export function createRegenerationGroup(id: string, candidates: RegenerationCandidate[], context: PlayContext, forSurvey = false): void {
  // Clean up expired groups opportunistically
  const now = Date.now();
  for (const [key, group] of regenerationGroups.entries()) {
    if (now - group.createdAt > getRegenerationGroupTTLMs()) {
      regenerationGroups.delete(key);
    }
  }

  regenerationGroups.set(id, { candidates, context, createdAt: now, ...(forSurvey ? { forSurvey: true as const } : {}) });
  saveRegenerationGroupsToDisk();
}

/**
 * Late candidates: the ones a list's group does not hold yet (same NZB link and release name) are put at its
 * end, so the list's entries keep their places; one it holds takes the late one's fields but its Search Flow mark,
 * so a late copy of a Release joins its Sources (`sources`). The hunts of the group hear of them
 * (`watchRegenerationGroup`), but not of the backups' (`backups`), which the hunt that asked takes itself. One disk
 * write. Nothing when the group is gone.
 */
export function addToRegenerationGroup(id: string, candidates: RegenerationCandidate[], { backups = false } = {}): void {
  const group = getRegenerationGroup(id);
  if (!group) return;
  group.candidates.push(...mergeLate(group.candidates, candidates));
  saveRegenerationGroupsToDisk();
  if (!backups) for (const heard of watchers.get(id) ?? []) heard(candidates);
}

const watchers = new Map<string, Set<(candidates: RegenerationCandidate[]) => void>>();

/** Tell a hunt under way of the late candidates its list's group takes, until the returned function is called. */
export function watchRegenerationGroup(id: string, heard: (candidates: RegenerationCandidate[]) => void): () => void {
  const of = watchers.get(id) ?? new Set();
  watchers.set(id, of.add(heard));
  return () => { of.delete(heard); if (of.size === 0) watchers.delete(id); };
}

/** How many Regeneration groups are held now (the step line of a group write). */
export function regenerationGroupCount(): number {
  return regenerationGroups.size;
}

export function clearRegenerationGroups(): void {
  regenerationGroups.clear();
  saveRegenerationGroupsToDisk();
}

export function getRegenerationGroup(id: string): RegenerationGroup | undefined {
  const group = regenerationGroups.get(id);
  if (group && Date.now() - group.createdAt > getRegenerationGroupTTLMs()) {
    regenerationGroups.delete(id);
    saveRegenerationGroupsToDisk();
    return undefined;
  }
  return group;
}
