// An indexer's Rate limits through the real server: saved without its key and without asking the indexer, refused in
// plain words when a number can't be used, and still there after a change of key and address, Remove and Undo, and a
// start from a copy of the settings folder's file, which is what a backup and its restore are.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/rate-limits-saved.test.ts
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { maxInSixtySeconds, rateLimitsOf } from '../../src/indexers/rateLimits.ts';
import { startReactorServer } from './reactor-server.ts';

const CAPS = '<?xml version="1.0"?><caps><searching><search available="yes" supportedParams="q"/></searching></caps>';
const NONE_FOUND = '<rss><channel><newznab:response total="0" offset="0"/></channel></rss>';
const asked: string[] = [];
/** What a search gets in place of a good answer. */
let refusal: { status: number; body: string; headers?: Record<string, string> } | undefined;
const indexer = http.createServer((req, res) => {
  asked.push(req.url ?? '');
  if (refusal) { res.writeHead(refusal.status, refusal.headers); return res.end(refusal.body); }
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  res.end(new URL(req.url ?? '/', 'http://x').searchParams.get('t') === 'caps' ? CAPS : NONE_FOUND);
});
let url = '';
before(async () => {
  await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;
});
after(() => { indexer.closeAllConnections(); indexer.close(); });

const ALL = { burst: 5, perMinute: 25, maxConcurrent: 2, cooldownMinutes: 30, searchesPerDay: 1000, grabsPerDay: 100, ambushGrabs: 0 };
const LIMITS = '/api/indexers/Mine/limits';
const settings = (more = {}) => ({ indexers: [{ name: 'Mine', url: `${url}/api`, apiKey: 'synthetic-key', enabled: true, local: true, ...more }], healthChecks: { providers: [] } });
const start = async (signal: AbortSignal, config: Record<string, unknown>) => {
  const server = await startReactorServer(signal, { ok: true }, { config });
  await server.says(/Codename: Kaiju is running!/);
  await server.signUp();
  return server;
};

test('the limits are saved without a key or a request, and outlive a new key and address, Remove and Undo, and a restore', { timeout: 90_000 }, async (t) => {
  let backup: Record<string, any>;
  const first = await start(t.signal, settings());
  try {
    const kept = () => first.saved().indexers[0].rateLimits;
    const shown = async () => (await first.api('GET', '/api/indexers/table')).indexers[0].rateLimits;
    assert.deepEqual(await shown(), {}, 'none set');

    const before = asked.length;
    assert.deepEqual(await first.api('POST', LIMITS, { rateLimits: ALL }), { ok: true, message: 'Saved' });
    assert.equal(asked.length, before, 'the indexer is not asked');
    assert.deepEqual([kept(), await shown()], [ALL, ALL]);
    assert.equal(first.saved().indexers[0].apiKey, 'synthetic-key');

    await first.api('POST', '/api/indexers/Mine/update', { url: `${url}/other/api`, apiKey: 'synthetic-new-key' });
    assert.deepEqual([first.saved().indexers[0].url, first.saved().indexers[0].apiKey, kept()], [`${url}/other/api`, 'synthetic-new-key', ALL]);

    const { undo } = await first.api('POST', '/api/indexers/Mine/remove');
    assert.deepEqual(first.saved().indexers, []);
    await first.api('POST', '/api/indexers/restore', { undo });
    assert.deepEqual(kept(), ALL);
    backup = first.saved();
  } finally { await first.stop(); }

  const restored = await start(t.signal, backup);
  try {
    assert.deepEqual((await restored.api('GET', '/api/indexers/table')).indexers[0].rateLimits, ALL);
    // A save is the whole section: what is left blank is no limit any more, and 3 before a press is what it is unset.
    await restored.api('POST', LIMITS, { rateLimits: { searchesPerDay: 40, burst: null, ambushGrabs: 3 } });
    assert.deepEqual(restored.saved().indexers[0].rateLimits, { searchesPerDay: 40 });
    await restored.api('POST', LIMITS, { rateLimits: {} });
    assert.equal('rateLimits' in restored.saved().indexers[0], false, 'an entry without limits is as it was before there were any');
  } finally { await restored.stop(); }
});

test('settings saved with the old switch "Limit searches only" load with their numbers, and any next save drops it', { timeout: 60_000 }, async (t) => {
  const server = await start(t.signal, settings({ rateLimits: { perMinute: 7, maxConcurrent: 2, searchesOnly: true } }));
  try {
    const shown = async () => (await server.api('GET', '/api/indexers/table')).indexers[0].rateLimits;
    assert.deepEqual(await shown(), { perMinute: 7, maxConcurrent: 2 });
    // Any unrelated save (not just saving that indexer's Rate limits) drops legacy searchesOnly.
    await server.api('PUT', '/api/settings', { survey: false });
    assert.deepEqual(server.saved().indexers[0].rateLimits, { perMinute: 7, maxConcurrent: 2 });
    // A page opened before the update still sends it.
    await server.api('POST', LIMITS, { rateLimits: { perMinute: 8, maxConcurrent: 2, searchesOnly: true } });
    assert.deepEqual([server.saved().indexers[0].rateLimits, await shown()], [{ perMinute: 8, maxConcurrent: 2 }, { perMinute: 8, maxConcurrent: 2 }]);
  } finally { await server.stop(); }

  // When searchesOnly was the only key in rateLimits, saving removes rateLimits altogether.
  const only = await start(t.signal, settings({ rateLimits: { searchesOnly: true } }));
  try {
    await only.api('PUT', '/api/settings', { survey: false });
    assert.equal('rateLimits' in only.saved().indexers[0], false);
  } finally { await only.stop(); }
});

test('a number that can\'t be used is refused in words, and nothing is saved', { timeout: 60_000 }, async (t) => {
  const server = await start(t.signal, settings({ rateLimits: { perMinute: 7 } }));
  const WHOLE = 'Type a whole number of 1 or more, or leave it blank for no limit.';
  try {
    for (const [given, message] of [
      [{ burst: 5 }, 'Burst: It needs Requests per minute too. Fill that in, or clear this.'],
      [{ perMinute: 1.5 }, `Requests per minute: ${WHOLE}`],
      [{ perMinute: 0 }, `Requests per minute: ${WHOLE}`],
      [{ maxConcurrent: -1 }, `Most at once: ${WHOLE}`],
      [{ searchesPerDay: '40' }, `Searches per day: ${WHOLE}`],
      [{ grabsPerDay: 'many' }, `Downloads per day: ${WHOLE}`],
      [{ grabsPerDay: 1e300 }, `Downloads per day: ${WHOLE}`],
      [{ cooldownMinutes: 'soon' }, 'Cooldown (minutes): Type a whole number of 1 or more, or leave it blank.'],
      [{ ambushGrabs: -1 }, 'Downloads before a press: Type a whole number, or 0 for no limit.'],
    ] as const) {
      const r = await server.call('POST', LIMITS, { rateLimits: given });
      assert.deepEqual([r.status, r.said], [400, { ok: false, message }], JSON.stringify(given));
    }
    for (const sent of [{}, { rateLimits: null }, { rateLimits: [5] }, { rateLimits: 'none' }]) {
      const r = await server.call('POST', LIMITS, sent);
      assert.deepEqual([r.status, r.said.message], [400, 'Send the rate limits to save.'], JSON.stringify(sent));
    }
    assert.equal((await server.call('POST', '/api/indexers/Nobody/limits', { rateLimits: {} })).status, 404);
    assert.deepEqual(server.saved().indexers[0].rateLimits, { perMinute: 7 });
  } finally { await server.stop(); }
});

test('the user\'s own limit for the day: Resting without Try now until the number is raised', { timeout: 90_000 }, async (t) => {
  const row = async (server: Awaited<ReturnType<typeof start>>) => (await server.api('GET', '/api/indexers/table')).indexers[0];
  const server = await start(t.signal, settings({ rateLimits: { searchesPerDay: 1 } }));
  try {
    // A new key's test search counts as a search of the day.
    await server.api('POST', '/api/indexers/Mine/update', { url: `${url}/api`, apiKey: 'synthetic-new-key' });
    const { state } = await row(server);
    assert.deepEqual([state.tone, state.message, state.resting.only, state.resting.own], ['warn', 'Your own limit of 1 search per day is reached', 'search', true]);
    const before = asked.length;
    assert.equal((await server.call('POST', '/api/indexers/Mine/try')).status, 409);
    assert.equal(asked.length, before, 'Try now asks nothing');
    await server.api('POST', LIMITS, { rateLimits: { searchesPerDay: 2 } });
    assert.equal((await row(server)).state.tone, 'ok');
  } finally { await server.stop(); }
});

const DAILY = { status: 200, body: '<error code="500" description="Request limit reached"/>' };
const WRONG_KEY = { status: 200, body: '<error code="100" description="Account suspended"/>' };
const LEAVE_ALONE = { status: 429, body: 'Too many requests', headers: { 'Retry-After': '1500' } };

test('Undo brings back the day\'s counts, the Cooldown, Key refused and the last reset; without it they are forgotten, in the file too', { timeout: 90_000 }, async (t) => {
  const server = await start(t.signal, settings({ rateLimits: { searchesPerDay: 4 } }));
  const tryNow = async (answer?: typeof refusal) => {
    refusal = answer;
    try { return (await server.call('POST', '/api/indexers/Mine/try')).status; } finally { refusal = undefined; }
  };
  const row = async () => {
    const { state: { checkedAt: _, ...state }, lastReset } = (await server.api('GET', '/api/indexers/table')).indexers[0];
    return { state, lastReset };
  };
  const remove = async () => (await server.api('POST', '/api/indexers/Mine/remove')).undo as string;
  const NOTHING = { cooldowns: {}, days: {} };
  const { indexers: [mine] } = settings();
  try {
    // Its daily limit, open again, the key refused, and a time to be left alone: four searches, the user's own limit too.
    assert.deepEqual([await tryNow(DAILY), await tryNow(), await tryNow(WRONG_KEY), await tryNow(LEAVE_ALONE)], [422, 200, 422, 422]);
    const [before, kept] = [await row(), server.indexerState()];
    assert.deepEqual([before.state.keyRefused, before.state.message], [true, 'It refused the API key: Account suspended']);
    assert.ok(before.lastReset);
    for (const k of ['all', 'keyRefused', 'lastReset', 'own']) assert.ok(kept.cooldowns.Mine[k], k);

    const undo = await remove();
    assert.deepEqual(server.indexerState(), NOTHING);

    // Another indexer that took the name keeps its own state, and has none of the removed one's.
    await server.api('POST', '/api/indexers/add', { name: 'Mine', url: mine.url, apiKey: 'synthetic-other-key' });
    assert.deepEqual([(await row()).state.tone, server.indexerState()], ['ok', NOTHING]);
    assert.equal(await tryNow(LEAVE_ALONE), 422);
    const other = [await row(), server.indexerState().cooldowns];
    assert.equal((await server.call('POST', '/api/indexers/restore', { undo })).status, 409);
    assert.deepEqual([await row(), server.indexerState().cooldowns], other);
    await remove();

    await server.api('POST', '/api/indexers/restore', { undo });
    assert.deepEqual([await row(), server.indexerState()], [before, kept]);
    assert.equal(await tryNow(), 200, 'Retry, and the key is taken again');
    assert.equal((await row()).state.message, 'Your own limit of 4 searches per day is reached', 'the day is as full as it was');

    // A removal nobody undoes: the same name added again begins anew.
    await remove();
    assert.deepEqual(server.indexerState(), NOTHING);
    await server.api('POST', '/api/indexers/add', { name: 'Mine', url: mine.url, apiKey: 'synthetic-key' });
    const anew = await row();
    assert.deepEqual([anew.state.tone, anew.lastReset], ['ok', undefined]);
  } finally { await server.stop(); }
});

test('limits written by hand that can\'t be used count as not there', () => {
  assert.deepEqual(rateLimitsOf({ burst: 5, maxConcurrent: 'two', searchesPerDay: 40, somethingElse: 1 }), { searchesPerDay: 40 });
  for (const odd of [undefined, null, 'none', [1], 5]) assert.deepEqual(rateLimitsOf(odd), {});
});

test('Max in 60 s is burst plus requests per minute; alone, requests per minute counts a burst of 1', () => {
  assert.equal(maxInSixtySeconds({ burst: 5, perMinute: 25 }), 30);
  assert.equal(maxInSixtySeconds({ perMinute: 25 }), 26);
  assert.equal(maxInSixtySeconds({}), null);
});
