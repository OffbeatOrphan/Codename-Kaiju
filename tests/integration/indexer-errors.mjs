// An indexer's error answer to a search, over HTTP: UsenetSearcher must
// not swallow indexer errors. Newznab answers a wrong or reset key with an error sent with HTTP 200, and
// indexers answer a caps request without checking the key, so only a search shows a reset key. After a player asks for a list, Status and the Indexers page must
// say such an indexer is failing, and why; once its key is fixed on the Indexers page, it answers again at once. One that
// says it gets too many requests rests, is asked nothing, also after a restart, and is asked again by Try now.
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
  const searches = [], asked = [];
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const t = u.searchParams.get('t');
    asked.push(t);
    if (t !== 'caps') searches.push(t);
    answer(t, u.searchParams.get('apikey'), res);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return { url: `http://127.0.0.1:${s.address().port}/api`, searches, asked };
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
/** The indexer that says "too many requests" answers again. */
let opened = false;
try {
  const resetKey = await indexer((t, key, res) => xml(res, t === 'caps' ? CAPS
    : key === RIGHT_KEY ? EMPTY : '<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Incorrect user credentials"/>'));
  const limited = await indexer((t, _key, res) => (t === 'caps' ? xml(res, CAPS) : opened ? xml(res, EMPTY) : (res.setHeader('Retry-After', '90'), res.setHeader('cf-ray', 'synthetic-ray'), xml(res, '<error code="500" description="Request limit reached"/>', 429))));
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

  await check('the indexer whose searches got Newznab\'s error for the key says Key refused with its reason, on Status and the Indexers page', async () => {
    const said = { tone: 'danger', message: 'It refused the API key: Incorrect user credentials' };
    assert.deepEqual(pick(await statusRow('Reset key indexer')), said);
    const { state } = await tableRow('Reset key indexer');
    assert.deepEqual([pick(state), state.keyRefused], [said, true]);
  });

  const resting = async () => {
    const said = { tone: 'warn', message: 'It asked to be left alone for a while' };
    assert.deepEqual(pick(await statusRow('Limited indexer')), said);
    const { state } = await tableRow('Limited indexer');
    assert.deepEqual(pick(state), said);
    const left = Date.parse(state.resting.until) - Date.now();
    assert.ok(left > 0 && left <= 90_000, `${left} ms left of the 90 s it asked for`);
  };
  await check('the indexer that asked to be left alone for 90 s says Resting, why and until when', resting);

  const list = (id) => fetch(`${base}/${user.manifestKey}/stream/movie/${id}.json`, { signal: AbortSignal.timeout(60_000) }).then((r) => r.json());
  await check('neither the one that rests nor the one that refused its key gets a request, by a list or a page, also after a restart', async () => {
    const before = [limited.asked.length, resetKey.asked.length];
    await list('tt0133093');
    await resting();
    await world.restart();
    await list('tt0133093');
    await resting();
    assert.deepEqual([limited.asked.length, resetKey.asked.length], before);
    const kept = fs.readFileSync(root + '/config/indexer-state.json', 'utf8');
    assert.ok(!/synthetic-(old|limited)-key/.test(kept), kept);
  });

  await check('the log has what each refusal said, and nothing of the one that answered', async () => {
    const lines = world.log().split('\n').filter((l) => l.includes('🚧'));
    assert.ok(lines.some((l) => l.endsWith('Limited indexer answered a search request with status 429, Retry-After 90, cf-ray synthetic-ray, error 500, "Request limit reached"')), lines.join('\n'));
    assert.ok(lines.some((l) => l.endsWith('Reset key indexer answered a search request with status 200, error 100, "Incorrect user credentials"')), lines.join('\n'));
    assert.ok(!lines.some((l) => l.includes('Working indexer')), lines.join('\n'));
  });

  await check('the indexer that answered stays Answering, and the sidebar counts the refused key, not the one that rests', async () => {
    assert.deepEqual(pick(await statusRow('Working indexer')), { tone: 'ok', message: 'Answering' });
    assert.equal((await api('/api/status')).json.connections.indexers.state, '1 answering, 1 resting, 1 failing');
    assert.equal((await api('/api/indexers/failing')).json.count, 1);
  });

  await check('Update API key with the right key: the test search passes, and the row and Status answer at once', async () => {
    const r = await api(`/api/indexers/${encodeURIComponent('Reset key indexer')}/update`, { method: 'POST', body: JSON.stringify({ apiKey: RIGHT_KEY }) });
    assert.deepEqual(r, { status: 200, json: { ok: true, message: 'Saved. The test search worked.' } });
    assert.deepEqual(pick((await tableRow('Reset key indexer')).state), { tone: 'ok', message: 'Answering' });
    assert.deepEqual(pick(await statusRow('Reset key indexer')), { tone: 'ok', message: 'Answering' });
  });

  await check('Try now: refused, it says so and rests on; answered, it is asked again', async () => {
    const tryNow = () => api(`/api/indexers/${encodeURIComponent('Limited indexer')}/try`, { method: 'POST' });
    const refused = await tryNow();
    assert.deepEqual([refused.status, refused.json], [422, { ok: false, message: 'Test search failed: the indexer answered “Request limit reached”.' }]);
    await resting();
    opened = true;
    const before = limited.asked.length;
    assert.deepEqual(await tryNow(), { status: 200, json: { ok: true, message: 'The test search worked: Limited indexer is asked again.' } });
    assert.equal(limited.asked.length, before + 1, 'one small test search');
    assert.deepEqual(pick((await tableRow('Limited indexer')).state), { tone: 'ok', message: 'Answering' });
    assert.equal((await api('/api/status')).json.connections.indexers.state, '3 answering');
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
