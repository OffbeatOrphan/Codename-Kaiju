/**
 * Indexer routes — /api/indexers/*
 *
 *   GET  /api/indexers     — the indexers as saved, with `hasKey` for the key
 *   POST /api/indexers     — save one as given, untested (the browser suites and ui:shots seed a failing one this way)
 *   POST /api/indexers/add — add one after a passing test search
 * The Indexers page's own calls (table, switch, remove, update, proxy) are routes/indexerTable.ts.
 */

import { Router } from 'express';
import type { UsenetIndexer } from '../types.js';
import { userAgent } from '../userAgent.js';
import { runTestSearch } from '../parsers/indexerTestSearch.js';
import { trackQuery } from '../statsTracker.js';
import { shownAddress } from '../config/savedSecrets.js';
import { requireWebAddress, webAddressOf } from '../webAddress.js';

/**
 * Validate timeoutEnabled/timeout fields on an indexer payload.
 * Returns an error message string, or null when valid. Used by POST.
 */
function validateIndexerTimeoutFields(body: { timeout?: unknown; timeoutEnabled?: unknown }): string | null {
  if (body.timeout !== undefined) {
    if (typeof body.timeout !== 'number' || !Number.isFinite(body.timeout) || body.timeout < 1 || body.timeout > 45) {
      return 'Timeout must be a number between 1 and 45 seconds';
    }
  }
  if (body.timeoutEnabled !== undefined && typeof body.timeoutEnabled !== 'boolean') {
    return 'timeoutEnabled must be a boolean';
  }
  return null;
}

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
  name: i.name, url: shownAddress(i.url), hasKey: !!i.apiKey, enabled: i.enabled, backup: i.backup, caps: i.caps,
  pagination: i.pagination, maxPages: i.maxPages, timeoutEnabled: i.timeoutEnabled, timeout: i.timeout,
});

interface IndexerDeps {
  getIndexers: () => UsenetIndexer[];
  addIndexer: (indexer: Omit<UsenetIndexer, 'enabled'>) => UsenetIndexer;
  fetchIndexerCaps: (url: string, apiKey: string, indexerName?: string) => Promise<any>;
  proxyFetch: (url: string, options?: { headers?: Record<string, string>; method?: string; signal?: AbortSignal; body?: any }, indexerName?: string) => Promise<{ ok: boolean; status: number; statusText: string; text: () => Promise<string>; json: () => Promise<any>; headers: Map<string, string> }>;
}

export function createIndexerRoutes(deps: IndexerDeps): Router {
  const router = Router();
  const { getIndexers, addIndexer, fetchIndexerCaps, proxyFetch } = deps;

  router.get('/', (req, res) => {
    res.json(getIndexers().map(view));
  });

  router.post('/', (req, res) => {
    try {
      const { name, url: rawUrl, apiKey, website, caps, pagination, maxPages, timeoutEnabled, timeout } = req.body;

      if (!name || !rawUrl || !apiKey) {
        return res.status(400).json({ error: 'Name, URL, and API key are required' });
      }

      const timeoutErr = validateIndexerTimeoutFields({ timeout, timeoutEnabled });
      if (timeoutErr) {
        return res.status(400).json({ error: timeoutErr });
      }

      if (!webAddressOf(rawUrl)) {
        return res.status(400).json({ error: 'The URL must be a web address starting with http or https' });
      }
      const url = normalizeNewznabUrl(rawUrl);

      const indexer = addIndexer({ name, url, apiKey, website, caps, pagination, maxPages, timeoutEnabled, timeout });
      res.status(201).json(view(indexer));
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Add and run a test search, the settings app's way to add an indexer: { name, url, apiKey, website? }.
  // A test search with the key runs first; only an indexer that passes it is saved. The result is said in words.
  router.post('/add', async (req, res) => {
    const body = req.body ?? {};
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const name = text(body.name), apiKey = text(body.apiKey), website = text(body.website) || undefined;
    const refuse = (status: number, message: string) => res.status(status).json({ ok: false, message });
    if (!name) return refuse(400, 'Give the indexer a name.');
    let url: string;
    try {
      url = normalizeNewznabUrl(requireWebAddress(text(body.url)).href);
    } catch {
      return refuse(400, 'Enter the API address as a full web address, like https://indexer.example/api.');
    }
    if (!apiKey) return refuse(400, 'Paste your API key from the indexer.');
    if (getIndexers().some(i => i.name.toLowerCase() === name.toLowerCase())) {
      return refuse(409, `You already have an indexer called ${name}.`);
    }

    const started = Date.now();
    const tested = await runTestSearch(proxyFetch, url, apiKey, name, userAgent());
    if (!tested.ok) return res.status(422).json({ ok: false, message: tested.message });

    // What the indexer can search by; when its caps don't answer now, the search fetches them later.
    const caps = await fetchIndexerCaps(url, apiKey, name).catch(() => undefined);
    try {
      const added = addIndexer({ name, url, apiKey, website, ...(caps ? { caps } : {}) });
      // Its passing test search is its last search: a removed indexer of the same name may have left failed ones.
      trackQuery(added.name, true, Date.now() - started, tested.results ?? 0);
      res.json({ ok: true, message: `${added.name} is added. ${tested.message}`, indexer: { name: added.name, url: shownAddress(added.url) } });
    } catch (error) {
      refuse(400, (error as Error).message);
    }
  });

  return router;
}
