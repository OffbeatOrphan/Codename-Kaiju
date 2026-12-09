// An indexer's error answer to a search, over HTTP: UsenetSearcher must
// not swallow indexer errors. Newznab answers a wrong or reset key with an error sent with HTTP 200, and
// indexers answer a caps request without checking the key, so only a search shows a reset key. After a player asks for a list, Status and the Indexers page must
// say such an indexer is failing, and why; once its key is fixed on the Indexers page, it answers again at once.
// The real Codename: Kaiju server on the UI world, with three Newznab indexers of this suite's own.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-INDEXER-ERRORS-001',
  boundaries: [
    ...UI_WORLD_BOUNDARIES,
    'A fake Newznab indexer that answers caps to any key and every search with a wrong key with error 100 (HTTP 200)',
    'A fake Newznab indexer that answers caps and every search with HTTP 429',
    'A fake Newznab indexer that answers caps and searches',
  ],
  results: [],
};

const RIGHT_KEY = 'synthetic-right-key';
const CAPS = '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
  + '<movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,imdbid,season,ep"/></searching></caps>';
const EMPTY = '<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="0" offset="0"/></channel></rss>';

const servers = [];
async function indexer(answer) {
  const searches = [];
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const t = u.searchParams.get('t');
    if (t !== 'caps') searches.push(t);
    answer(t, u.searchParams.get('apikey'), res);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return { url: `http://127.0.0.1:${s.address().port}/api`, searches };
}
const xml = (res, body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/xml' }); res.end(body); };

// Each check reads what the list request left in the log; a failed one doesn't stop the next.
const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

let world;
try {
  const resetKey = await indexer((t, key, res) => xml(res, t === 'caps' ? CAPS
    : key === RIGHT_KEY ? EMPTY : '<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Incorrect user credentials"/>'));
  const limited = await indexer((t, _key, res) => (t === 'caps' ? xml(res, CAPS) : xml(res, 'Too Many Requests', 429)));
  const working = await indexer((t, _key, res) => xml(res, t === 'caps' ? CAPS : EMPTY));
  const caps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid', 'season', 'ep'] };
  world = await createUiWorld({
    root,
    config: {
      searchConfig: { tmdbApiKey: TMDB_KEY },
      indexers: [
        { name: 'Working indexer', url: working.url, apiKey: 'synthetic-working-key', enabled: true, caps },
        { name: 'Reset key indexer', url: resetKey.url, apiKey: 'synthetic-old-key', enabled: true, caps },
        { name: 'Limited indexer', url: limited.url, apiKey: 'synthetic-limited-key', enabled: true, caps },
      ],
    },
  });
  const { base } = world;
  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    return { status: r.status, json: await r.json() };
  };
  const statusRow = async (name) => (await api('/api/status?fresh=1')).json.connections.indexers.list.find((i) => i.name === name);
  const tableRow = async (name) => (await api('/api/indexers/table?fresh=1')).json.indexers.find((i) => i.name === name);

  await check('before any search the caps answer, so all three read Answering', async () => {
    for (const name of ['Working indexer', 'Reset key indexer', 'Limited indexer']) assert.equal((await statusRow(name)).message, 'Answering', name);
  });

  await check('a player asks for a list: every indexer is searched', async () => {
    const r = await fetch(`${base}/${user.manifestKey}/stream/movie/tt0133093.json`, { signal: AbortSignal.timeout(60_000) });
    assert.equal(r.status, 200);
    assert.ok(resetKey.searches.length > 0 && limited.searches.length > 0 && working.searches.length > 0, 'each was searched');
  });

  await check('the indexer whose searches got Newznab\'s error says Failing with its reason, on Status and the Indexers page', async () => {
    assert.deepEqual(pick(await statusRow('Reset key indexer')), { tone: 'danger', message: 'Incorrect user credentials' });
    assert.deepEqual(pick((await tableRow('Reset key indexer')).state), { tone: 'danger', message: 'Incorrect user credentials' });
  });

  await check('the indexer whose searches got an HTTP error says Failing with the answer', async () => {
    assert.deepEqual(pick(await statusRow('Limited indexer')), { tone: 'danger', message: 'the indexer answered 429 Too Many Requests' });
    assert.deepEqual(pick((await tableRow('Limited indexer')).state), { tone: 'danger', message: 'the indexer answered 429 Too Many Requests' });
  });

  await check('the indexer that answered stays Answering, and the sidebar counts two failing', async () => {
    assert.deepEqual(pick(await statusRow('Working indexer')), { tone: 'ok', message: 'Answering' });
    assert.equal((await api('/api/status')).json.connections.indexers.state, '1 answering, 2 failing');
    assert.equal((await api('/api/indexers/failing')).json.count, 2);
  });

  await check('Update API key with the right key: the test search passes, and the row and Status answer at once', async () => {
    const r = await api(`/api/indexers/${encodeURIComponent('Reset key indexer')}/update`, { method: 'POST', body: JSON.stringify({ apiKey: RIGHT_KEY }) });
    assert.deepEqual(r, { status: 200, json: { ok: true, message: 'Saved. The test search worked.' } });
    assert.deepEqual(pick((await tableRow('Reset key indexer')).state), { tone: 'ok', message: 'Answering' });
    assert.deepEqual(pick(await statusRow('Reset key indexer')), { tone: 'ok', message: 'Answering' });
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await world?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
function pick(s) { return { tone: s?.tone, message: s?.message }; }
if (report.status !== 'pass') report.server_output = world?.log().slice(-6000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
