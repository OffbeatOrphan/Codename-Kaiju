/**
 * The title lookups' keys — /api/lookups/*, behind the login. Setup's Connect step uses them, and the Indexers
 * page's Title lookups can.
 *   GET  /api/lookups      — which keys are saved (never the keys or the PIN)
 *   POST /api/lookups/tmdb — Save and test the TMDB key: { key }
 *   POST /api/lookups/tvdb — Save and test the TVDB key: { key, pin? }; the PIN is for a subscriber key
 * Each tests the key first and saves it only when the test passes; the result is said in words. A failed test leaves
 * the saved key as it was.
 */

import { Router } from 'express';
import type { SearchConfig } from '../types.js';
import type { KeyTest } from '../lookups/keyTests.js';

interface TitleLookupDeps {
  getSearchConfig: () => SearchConfig;
  /** Saves these keys over the saved ones. */
  saveSearchConfig: (keys: Partial<SearchConfig>) => void;
  testTmdb: (key: string) => Promise<KeyTest>;
  testTvdb: (key: string, pin?: string) => Promise<KeyTest>;
}

export function createTitleLookupRoutes(deps: TitleLookupDeps): Router {
  const router = Router();
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

  router.get('/', (_req, res) => {
    const c = deps.getSearchConfig();
    res.json({ tmdb: { saved: !!c.tmdbApiKey }, tvdb: { saved: !!c.tvdbApiKey, hasPin: !!c.tvdbPin } });
  });

  router.post('/tmdb', async (req, res) => {
    const key = text(req.body?.key);
    if (!key) return res.status(400).json({ ok: false, message: 'Paste your TMDB key first.' });
    const tested = await deps.testTmdb(key);
    if (!tested.ok) return res.status(422).json(tested);
    deps.saveSearchConfig({ tmdbApiKey: key });
    res.json(tested);
  });

  router.post('/tvdb', async (req, res) => {
    const key = text(req.body?.key);
    const pin = text(req.body?.pin);
    if (!key) return res.status(400).json({ ok: false, message: 'Paste your TVDB key first.' });
    const tested = await deps.testTvdb(key, pin || undefined);
    if (!tested.ok) return res.status(422).json(tested);
    deps.saveSearchConfig({ tvdbApiKey: key, tvdbPin: pin || undefined });
    res.json(tested);
  });

  return router;
}
