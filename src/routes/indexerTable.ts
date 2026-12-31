/**
 * The Indexers page's calls, mounted at /api/indexers ahead of the older indexer routes, behind the login:
 * - GET  /table[?fresh=1]   the table (`getIndexerTable`), failing first
 * - GET  /failing           how many are failing, for the sidebar (the kept checks; no new requests within a minute)
 * - POST /:name/switch {on} switch one on or off, saved at once
 * - POST /:name/backup {place}  Main (0), Backup 1, Backup 2 and so on, saved at once
 * - POST /:name/limits {rateLimits}  its Rate limits, all together, saved without its key or a test search
 * - POST /:name/try         Try now and Retry: one small test search of one that rests or refused its key
 * - POST /:name/remove      remove one; the reply's `undo` token puts it back
 * - POST /restore {undo}    Undo
 * - POST /:name/update {url?, apiKey?}  a new key, or a new address with its key, saved only after a passing test search
 * Each reply says the result in words: { ok, message }.
 */
import { Router, type Response } from 'express';
import { getIndexers } from '../config/index.js';
import { sameAddress } from '../config/savedSecrets.js';
import { cooldown } from '../indexers/cooldown.js';
import { indexerIsLocal } from '../indexers/indexerPlace.js';
import { fetchIndexerCaps } from '../parsers/newznabClient.js';
import { runTestSearch, type FetchLike } from '../parsers/indexerTestSearch.js';
import { userAgent } from '../userAgent.js';
import { trackQuery } from '../statsTracker.js';
import { requireWebAddress } from '../webAddress.js';
import { addressIsLocal } from '../localAddress.js';
import { normalizeNewznabUrl } from './indexers.js';
import { getIndexerTable, removeIndexer, restoreIndexer, saveTestedIndexer, switchIndexer, saveBackupPlace, saveRateLimits, triedIndexer, type Reply } from '../indexers/indexerTable.js';

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function send(res: Response, r: Reply & { undo?: string }) {
  if (r.ok) return res.json(r);
  const { status, ...body } = r;
  return res.status(status).json(body);
}

export function createIndexerTableRoutes(deps: { fetchFromIndexer: FetchLike }): Router {
  const router = Router();

  router.get('/table', async (req, res) => {
    res.json(await getIndexerTable({ fresh: req.query.fresh === '1' }));
  });

  router.get('/failing', async (_req, res) => {
    res.json({ count: (await getIndexerTable({ withLookups: false })).failing });
  });

  router.post('/restore', (req, res) => {
    send(res, restoreIndexer(text(req.body?.undo)));
  });

  router.post('/:name/switch', (req, res) => {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ ok: false, message: 'Say on or off.' });
    send(res, switchIndexer(req.params.name, req.body.on));
  });

  router.post('/:name/backup', (req, res) => {
    send(res, saveBackupPlace(req.params.name, req.body?.place));
  });

  router.post('/:name/limits', (req, res) => {
    send(res, saveRateLimits(req.params.name, req.body?.rateLimits));
  });

  router.post('/:name/try', async (req, res) => {
    const ix = getIndexers().find((i) => i.name === req.params.name);
    if (!ix) return res.status(404).json({ ok: false, message: `There is no indexer called ${req.params.name}. Reload the page to see your indexers.` });
    const standing = cooldown.standing(ix.name);
    // Its own daily limit is the user's number, which no answer of the indexer's changes.
    if (standing.is === 'resting' && standing.own) return res.status(409).json({ ok: false, message: `${ix.name} rests by the daily limit you set. Change it in Edit, under Rate limits.` });
    const started = Date.now();
    const tested = await runTestSearch(deps.fetchFromIndexer, ix.url, ix.apiKey, userAgent(), { local: await indexerIsLocal(ix).catch(() => false), indexer: ix.name });
    if (!tested.ok) return res.status(422).json({ ok: false, message: tested.message });
    trackQuery(ix.name, true, Date.now() - started, tested.results ?? 0); // as for a new key, below
    res.json({ ok: true, message: triedIndexer(ix) });
  });

  router.post('/:name/remove', (req, res) => {
    send(res, removeIndexer(req.params.name));
  });

  router.post('/:name/update', async (req, res) => {
    const ix = getIndexers().find((i) => i.name === req.params.name);
    if (!ix) return res.status(404).json({ ok: false, message: `There is no indexer called ${req.params.name}. Reload the page to see your indexers.` });
    const apiKey = text(req.body?.apiKey);
    let url = ix.url;
    const typed = text(req.body?.url);
    if (typed && !sameAddress(typed, ix.url)) {
      try {
        url = normalizeNewznabUrl(requireWebAddress(typed).href);
      } catch {
        return res.status(400).json({ ok: false, message: 'Enter the API address as a full web address, like https://indexer.example/api.' });
      }
    }
    if (sameAddress(url, ix.url)) url = ix.url;
    // The saved key goes only to the address it was saved for.
    if (!text(req.body?.apiKey)) {
      return res.status(400).json({ ok: false, message: url === ix.url ? 'Paste the new API key from the indexer.' : 'Paste the API key too: a new address needs its key again.' });
    }
    const notAsSaved = url !== ix.url || apiKey !== ix.apiKey;
    const started = Date.now();
    // Settled again from the address as it is saved now (routes/indexers.ts, /add).
    const local = await addressIsLocal(url).catch(() => false);
    const tested = await runTestSearch(deps.fetchFromIndexer, url, apiKey, userAgent(), { local, indexer: ix.name, notAsSaved });
    if (!tested.ok) return res.status(422).json({ ok: false, message: tested.message });
    const caps = url !== ix.url || !ix.caps ? await fetchIndexerCaps(url, apiKey, local, { indexer: ix.name, notAsSaved }).catch(() => undefined) : undefined;
    const saved = saveTestedIndexer(ix.name, { url, apiKey, caps, local });
    if (!saved.ok) return send(res, saved);
    // The passing test search is the indexer's last search, so the row and Status answer now, not after the next search.
    trackQuery(ix.name, true, Date.now() - started, tested.results ?? 0);
    res.json({ ok: true, message: `Saved. ${tested.message}` });
  });

  return router;
}
