/**
 * The Indexers page's calls, mounted at /api/indexers ahead of the older indexer routes, behind the login:
 * - GET  /table[?fresh=1]   the table (`getIndexerTable`), failing first, and the indexer proxy
 * - GET  /failing           how many are failing, for the sidebar (the kept checks; no new requests within a minute)
 * - POST /:name/switch {on} switch one on or off, saved at once
 * - POST /:name/backup {on} make one a backup or not, saved at once
 * - POST /:name/remove      remove one; the reply's `undo` token puts it back
 * - POST /restore {undo}    Undo
 * - POST /:name/update {url?, apiKey?}  a new key, or a new address with its key, saved only after a passing test search
 * - POST /proxy {address, through}      the indexer proxy's address (empty: off; a new one with its login) and the indexers that use it
 * Each reply says the result in words: { ok, message }.
 */
import { Router, type Response } from 'express';
import { configData, getIndexers, updateSettings } from '../config/index.js';
import { hasLogin, sameAddress } from '../config/savedSecrets.js';
import { fetchIndexerCaps } from '../parsers/newznabClient.js';
import { runTestSearch, type FetchLike } from '../parsers/indexerTestSearch.js';
import { userAgent } from '../userAgent.js';
import { trackQuery } from '../statsTracker.js';
import { normalizeNewznabUrl } from './indexers.js';
import { getIndexerTable, proxyView, removeIndexer, restoreIndexer, saveTestedIndexer, switchIndexer, markBackup, type Reply } from '../indexers/indexerTable.js';

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function send(res: Response, r: Reply & { undo?: string }) {
  if (r.ok) return res.json(r);
  const { status, ...body } = r;
  return res.status(status).json(body);
}

export function createIndexerTableRoutes(deps: { proxyFetch: FetchLike }): Router {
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

  router.post('/proxy', (req, res) => {
    if (proxyView().fromEnv) return res.status(409).json({ ok: false, message: 'The proxy is set on this machine (PROXY_URL), so it can’t be changed here.' });
    let address = text(req.body?.address);
    const through: unknown = req.body?.through;
    if (address) {
      try {
        const u = new URL(address);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http');
      } catch {
        return res.status(400).json({ ok: false, message: 'Enter the proxy as a full web address, like http://10.0.0.2:8888.' });
      }
    }
    // The page is shown the address without its login: sent back so, it is the saved one, login and all.
    const saved = configData.proxyUrl ?? '';
    if (address && saved && sameAddress(address, saved)) address = saved;
    else if (address && proxyView().hasLogin && !hasLogin(address)) {
      return res.status(400).json({ ok: false, message: 'Type the new proxy address with its own username and password, like http://name:password@10.0.0.2:8888. If it has none, turn the proxy off first.' });
    }
    const names = getIndexers().map((i) => i.name);
    const use = new Set(Array.isArray(through) ? through.filter((n): n is string => typeof n === 'string') : names);
    updateSettings({
      proxyMode: address ? 'http' : 'disabled',
      proxyUrl: address,
      proxyIndexers: Object.fromEntries(names.map((n) => [n, use.has(n)])),
    });
    const count = address ? names.filter((n) => use.has(n)).length : 0;
    res.json({
      ok: true,
      message: !address ? 'Saved. The proxy is off.' : `Saved. Searches to ${count === 1 ? '1 indexer go' : `${count} indexers go`} through the proxy.`,
    });
  });

  router.post('/:name/switch', (req, res) => {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ ok: false, message: 'Say on or off.' });
    send(res, switchIndexer(req.params.name, req.body.on));
  });

  router.post('/:name/backup', (req, res) => {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ ok: false, message: 'Say on or off.' });
    send(res, markBackup(req.params.name, req.body.on));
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
        const u = new URL(typed);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http');
        url = normalizeNewznabUrl(u.href);
      } catch {
        return res.status(400).json({ ok: false, message: 'Enter the API address as a full web address, like https://indexer.example/api.' });
      }
    }
    if (sameAddress(url, ix.url)) url = ix.url;
    // The saved key goes only to the address it was saved for.
    if (!text(req.body?.apiKey)) {
      return res.status(400).json({ ok: false, message: url === ix.url ? 'Paste the new API key from the indexer.' : 'Paste the API key too: a new address needs its key again.' });
    }
    const started = Date.now();
    const tested = await runTestSearch(deps.proxyFetch, url, apiKey, ix.name, userAgent());
    if (!tested.ok) return res.status(422).json({ ok: false, message: tested.message });
    const caps = url !== ix.url || !ix.caps ? await fetchIndexerCaps(url, apiKey, ix.name).catch(() => undefined) : undefined;
    const saved = saveTestedIndexer(ix.name, { url, apiKey, caps });
    if (!saved.ok) return send(res, saved);
    // The passing test search is the indexer's last search, so the row and Status answer now, not after the next search.
    trackQuery(ix.name, true, Date.now() - started, tested.results ?? 0);
    res.json({ ok: true, message: `Saved. ${tested.message}` });
  });

  return router;
}
