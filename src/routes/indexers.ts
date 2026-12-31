/**
 * Indexer routes — /api/indexers/*
 *
 *   GET  /api/indexers     — the indexers as saved, with `hasKey` for the key
 *   POST /api/indexers     — save one as given, untested, when it has an entry's form (the browser suites and ui:shots
 *                            seed a failing one this way)
 *   POST /api/indexers/add — add one after a passing test search
 * The Indexers page's own calls (table, switch, remove, update) are routes/indexerTable.ts.
 */

import { Router } from 'express';
import type { IndexerCaps, UsenetIndexer } from '../types.js';
import { userAgent } from '../userAgent.js';
import { runTestSearch, type FetchLike } from '../parsers/indexerTestSearch.js';
import { trackQuery } from '../statsTracker.js';
import { shownAddress } from '../config/savedSecrets.js';
import { requireWebAddress, webAddressOf } from '../webAddress.js';
import { addressIsLocal } from '../localAddress.js';

/**
 * Ensure a Newznab URL ends with /api (the standard endpoint).
 * Users often paste just the base URL (e.g. https://indexer.example.com)
 * when they mean https://indexer.example.com/api.
 */
export function normalizeNewznabUrl(raw: string): string {
  if (!raw) return raw;
  const trimmed = raw.replace(/\/+$/, '');
  // Already ends with /api — nothing to do
  if (/\/api$/i.test(trimmed)) return trimmed;
  // Has a deeper path (e.g. /torznab/foo, /custom/v1) — leave it alone
  try {
    const { pathname } = new URL(trimmed);
    if (pathname !== '/' && pathname !== '') return trimmed;
  } catch {
    return trimmed;
  }
  return `${trimmed}/api`;
}

/** An indexer as a page may see it: never its key, only whether it has one. */
const view = (i: UsenetIndexer) => ({
  name: i.name, url: shownAddress(i.url), hasKey: !!i.apiKey, enabled: i.enabled, backup: i.backup, backupLevel: i.backupLevel, caps: i.caps,
  pagination: i.pagination, maxPages: i.maxPages,
});

/** Most extra pages an indexer may be set to (src/types.ts, maxPages). */
const MOST_PAGES = 10;

const listOfText = (v: unknown): v is string[] => Array.isArray(v) && v.every(p => typeof p === 'string');

/** The caps in a POST /api/indexers body, of the saved form and nothing more; null when they are of another form. */
function capsOf(v: unknown): IndexerCaps | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const { version, movieSearchParams, tvSearchParams } = v as Record<string, unknown>;
  if (version !== undefined && !(typeof version === 'number' && Number.isFinite(version))) return null;
  if (movieSearchParams !== undefined && !listOfText(movieSearchParams)) return null;
  if (tvSearchParams !== undefined && !listOfText(tvSearchParams)) return null;
  return {
    ...(version !== undefined ? { version } : {}),
    ...(movieSearchParams ? { movieSearchParams } : {}),
    ...(tvSearchParams ? { tvSearchParams } : {}),
  };
}

const textOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Validate an optional website field: omitted/empty is fine, otherwise it must be an http/https web address. */
function optionalWebsiteOf(value: unknown): { website?: string; error?: string } {
  if (value == null || value === '') return {};
  const trimmed = textOf(value);
  if (!webAddressOf(trimmed)) return { error: 'The website must be a web address starting with http or https.' };
  return { website: trimmed };
}

/**
 * The indexer a POST /api/indexers body asks to save, or why it is refused, in words. Name, address and key are text;
 * the website is a web address; paging is a yes/no and a whole number of pages from 1 to MOST_PAGES; the caps have
 * the saved form. A field left out (or null) is left out of the entry, and a field the entry does not have is passed
 * over. The address may be a local one, and nothing is tested: the suites seed a failing indexer this way.
 */
function seedOf(body: unknown): Omit<UsenetIndexer, 'enabled'> | string {
  const given = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const name = textOf(given.name), rawUrl = textOf(given.url), apiKey = textOf(given.apiKey);
  if (!name || !rawUrl || !apiKey) return 'Name, URL, and API key are required';
  if (!webAddressOf(rawUrl)) return 'The URL must be a web address starting with http or https';
  const { website, pagination, maxPages, caps } = given;
  const seed: Omit<UsenetIndexer, 'enabled'> = { name, url: normalizeNewznabUrl(rawUrl), apiKey };
  const site = optionalWebsiteOf(website);
  if (site.error) return site.error;
  if (site.website) seed.website = site.website;
  if (pagination != null) {
    if (typeof pagination !== 'boolean') return 'pagination must be true or false';
    seed.pagination = pagination;
  }
  if (maxPages != null) {
    if (typeof maxPages !== 'number' || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > MOST_PAGES) {
      return `maxPages must be a whole number from 1 to ${MOST_PAGES}`;
    }
    seed.maxPages = maxPages;
  }
  if (caps != null) {
    const read = capsOf(caps);
    if (!read) return 'caps must list the search parameters of each kind of search as text';
    seed.caps = read;
  }
  return seed;
}

interface IndexerDeps {
  getIndexers: () => UsenetIndexer[];
  addIndexer: (indexer: Omit<UsenetIndexer, 'enabled'>) => UsenetIndexer;
  fetchIndexerCaps: (url: string, apiKey: string, local?: boolean) => Promise<any>;
  fetchFromIndexer: FetchLike;
}

export function createIndexerRoutes(deps: IndexerDeps): Router {
  const router = Router();
  const { getIndexers, addIndexer, fetchIndexerCaps, fetchFromIndexer } = deps;

  router.get('/', (_req, res) => {
    res.json(getIndexers().map(view));
  });

  router.post('/', (req, res) => {
    try {
      const seed = seedOf(req.body);
      if (typeof seed === 'string') return res.status(400).json({ error: seed });
      const indexer = addIndexer(seed);
      res.status(201).json(view(indexer));
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Add and run a test search, the settings app's way to add an indexer: { name, url, apiKey, website? }.
  // A test search with the key runs first; only an indexer that passes it is saved. The result is said in words.
  router.post('/add', async (req, res) => {
    const body = req.body ?? {};
    const name = textOf(body.name), apiKey = textOf(body.apiKey);
    const refuse = (status: number, message: string) => res.status(status).json({ ok: false, message });
    if (!name) return refuse(400, 'Give the indexer a name.');
    let url: string;
    try {
      url = normalizeNewznabUrl(requireWebAddress(textOf(body.url)).href);
    } catch {
      return refuse(400, 'Enter the API address as a full web address, like https://indexer.example/api.');
    }
    if (!apiKey) return refuse(400, 'Paste your API key from the indexer.');
    const site = optionalWebsiteOf(body.website);
    if (site.error) return refuse(400, site.error);
    const website = site.website;
    // A saved entry whose name is no text (written by hand) is no indexer of that name.
    if (getIndexers().some(i => typeof i.name === 'string' && i.name.toLowerCase() === name.toLowerCase())) {
      return refuse(409, `You already have an indexer called ${name}.`);
    }

    const started = Date.now();
    // Whether the address typed is a local one is settled here, and saved with the indexer. A name with no address
    // counts as one on the internet: the test search then says it cannot be reached.
    const local = await addressIsLocal(url).catch(() => false);
    const tested = await runTestSearch(fetchFromIndexer, url, apiKey, userAgent(), { local });
    if (!tested.ok) return res.status(422).json({ ok: false, message: tested.message });

    // What the indexer can search by; when its caps don't answer now, the search fetches them later.
    const caps = await fetchIndexerCaps(url, apiKey, local).catch(() => undefined);
    try {
      const added = addIndexer({ name, url, apiKey, website, local, ...(caps ? { caps } : {}) });
      // Its passing test search is its last search: a removed indexer of the same name may have left failed ones.
      trackQuery(added.name, true, Date.now() - started, tested.results ?? 0);
      res.json({ ok: true, message: `${added.name} is added. ${tested.message}`, indexer: { name: added.name, url: shownAddress(added.url) } });
    } catch (error) {
      refuse(400, (error as Error).message);
    }
  });

  return router;
}
