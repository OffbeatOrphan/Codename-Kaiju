// The Cooldown (src/indexers/cooldown.ts) behind the door: what each refusal of a stand-in indexer leads to, with a clock
// the test moves. While it rests, the stand-in gets no request.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-cooldown.test.ts
import { test, after, before, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { indexerSearch } from '../../src/addon/searchOrchestrator.ts';
import { grabNzb } from '../../src/backends/nzbGrab.ts';
import { addIndexer, configData, deleteIndexer, updateIndexer } from '../../src/config/index.ts';
import { STREAM_LINK_TTL_SECONDS } from '../../src/config/fixedValues.ts';
import { cooldown } from '../../src/indexers/cooldown.ts';
import { fetchThroughDoor } from '../../src/indexers/door.ts';
import { removeIndexer, restoreIndexer } from '../../src/indexers/indexerTable.ts';
import { line } from '../../src/indexers/line.ts';
import { forgetIndexerState, indexerStateFile, rereadIndexerState } from '../../src/indexers/state.ts';
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { checkIndexer } from '../../src/status/connections.ts';
import { getIndexerStats, resetAllStats } from '../../src/statsTracker.ts';
import { captureLogs } from './capture-logs.ts';
import { listRuleOf } from './list-rule-of.ts';
import { ownStateFile } from './own-state-file.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const NZB = '<?xml version="1.0"?><nzb><file subject="x"><segments><segment bytes="1" number="1">a@b</segment></segments></file></nzb>';
const RSS = '<?xml version="1.0"?><rss><channel></channel></rss>';
const CAPS = '<caps><searching><search available="yes"/></searching></caps>';
const KEY = 'cooldown-key-123';
type Answer = { status?: number; headers?: Record<string, string>; body?: string };
/** What the stand-in refuses with, by kind of request; it answers the others well. */
let refuses: Partial<Record<'search' | 'grab' | 'caps', Answer>> = {};
let asked: string[] = [];
/** Holds each answer back until it is let go. */
let held: (() => void)[] | null = null;
const server = http.createServer((req, res) => {
  const url = req.url ?? '';
  const kind = url.includes('getnzb') ? 'grab' : /[?&]t=caps/.test(url) ? 'caps' : 'search';
  asked.push(kind);
  const answer = refuses[kind] ?? { body: { search: RSS, grab: NZB, caps: CAPS }[kind] };
  const send = () => { res.writeHead(answer.status ?? 200, answer.headers); res.end(answer.body); };
  if (held) held.push(send); else send();
});
let base = '', n = 0;
const kept = { ...line };
before(async () => {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { mock.timers.reset(); server.closeAllConnections(); server.close(); });
beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-31T12:00:00Z') });
  ownStateFile();
  Object.assign(line, kept);
  configData.indexers = [{ name: 'Rests', url: `${base}/api`, apiKey: KEY, enabled: true, local: true }];
  refuses = {}; asked = []; held = null;
  resetAllStats();
});
const pass = (ms: number) => mock.timers.tick(ms);

/** One request of each kind, each search another, as the same one is asked once; true when it was answered well. */
const ask = {
  search: async () => { const s = new UsenetSearcher(configData.indexers[0]); await s.search(`Quokkazilla ${++n}`); return s.answeredAny(); },
  grab: (link = `${base}/getnzb/${++n}`) => grabNzb(link, 'Quokkazilla', { indexerName: 'Rests' }).then(() => true, (e: any) => { assert.ok(!e.isBadSource, e.message); return false; }),
  caps: () => fetchIndexerCaps(`${base}/api`, KEY, true, { indexer: 'Rests' }).then(() => true, () => false),
  tryNow: () => runTestSearch(fetchThroughDoor, `${base}/api`, KEY, 'ua', { local: true, indexer: 'Rests' }).then(r => r.ok),
};
const quietly = async (fn: () => Promise<unknown>) => { await captureLogs(async () => { await fn(); }); };
/** What the stand-in was asked while `fn` ran. */
const askedIn = async (fn: () => Promise<unknown>) => { asked = []; await quietly(fn); return asked; };
const everything = async () => { await ask.search(); await ask.grab(); await ask.caps(); };
/** For how long the kinds are left alone, by the page's words. */
const restMs = () => { const s = cooldown.standing('Rests'); return s.is === 'resting' && s.until ? s.until - Date.now() : undefined; };

const error = (code: string, description: string): Answer => ({ body: `<?xml version="1.0"?><error code="${code}" description="${description}"/>` });
const WHOLE: [string, Answer, number][] = [
  ['429 with Retry-After in seconds', { status: 429, headers: { 'Retry-After': '90' } }, 90 * SECOND],
  ['503 with Retry-After as a date', { status: 503, headers: { 'Retry-After': 'Thu, 31 Dec 2026 12:07:00 GMT' } }, 7 * MINUTE],
  ['"Retry in 30 minutes" in the error\'s text', error('500', 'Request limit reached. Retry in 30 minutes'), 30 * MINUTE],
  ['"Try again in 2 hours" in a plain 429', { status: 429, body: 'Slow down, try again in 2 hours.' }, 2 * HOUR],
  ['the protection\'s page with 403', { status: 403, body: '<html><head><title>Just a moment...</title></head></html>' }, 10 * SECOND],
  ['the protection\'s page with 429', { status: 429, body: '<html><head><title>Just a moment...</title></head></html>' }, 10 * SECOND],
  ['the protection\'s page with 503', { status: 503, body: '<html><head><title>Just a moment...</title></head></html>' }, 10 * SECOND],
  ['any other 429', { status: 429, body: 'Too many requests' }, MINUTE],
  ['any other 503', { status: 503, body: 'Busy' }, MINUTE],
  ['a Retry-After of 0', { status: 429, headers: { 'Retry-After': '0' } }, MINUTE],
  ['a time beyond reason', { status: 429, headers: { 'Retry-After': '99999999999999' } }, 2 * 24 * HOUR],
  ['"retry in" beyond reason', error('500', 'Request limit reached. Retry in 999999 hours'), 2 * 24 * HOUR],
];
for (const [name, answer, ms] of WHOLE) {
  test(`${name}: nothing is asked for that long, then everything`, async () => {
    refuses = { search: answer };
    assert.deepEqual(await askedIn(ask.search), ['search']);
    assert.equal(restMs(), ms);
    refuses = {};
    pass(ms - 1);
    assert.deepEqual(await askedIn(everything), []);
    pass(1);
    assert.deepEqual(await askedIn(everything), ['search', 'grab', 'caps']);
    assert.equal(cooldown.standing('Rests').is, 'open');
  });
}

const DAILY: [string, Answer][] = [
  ['code 500', error('500', 'Request limit reached')],
  ['code 501', error('501', 'Download limit reached')],
  ['(1000/1000) with 429', { status: 429, body: 'Limit used (1000/1000)' }],
  ['"daily limit" with 429', { status: 429, body: 'You have reached your daily API limit' }],
];
for (const [name, answer] of DAILY) for (const kind of ['search', 'grab'] as const) {
  const other = kind === 'search' ? 'grab' : 'search';
  test(`a daily limit said by ${name} to a ${kind}: only that kind rests, and one real request ends it`, async () => {
    refuses = { [kind]: answer };
    await quietly(ask[kind]);
    assert.equal(restMs(), HOUR);
    assert.deepEqual(await askedIn(async () => { await ask[kind](); assert.equal(await ask[other](), true); }), [other]);

    // An hour later: nothing by itself, nor by the capabilities; several at once are one request. Refused: another hour.
    pass(HOUR);
    assert.deepEqual(await askedIn(ask.caps), []);
    assert.deepEqual(await askedIn(() => Promise.all([ask[kind](), ask[kind](), ask[kind]()])), [kind]);
    assert.equal(restMs(), HOUR);
    assert.equal(cooldown.standing('Rests').lastReset, undefined);

    // Answered: open, and the time is kept.
    pass(HOUR + 5 * MINUTE);
    refuses = {};
    assert.deepEqual(await askedIn(() => Promise.all([ask[kind](), ask[kind]()])), [kind]);
    assert.deepEqual(cooldown.standing('Rests'), { is: 'open', lastReset: Date.now() });
    assert.deepEqual(await askedIn(() => Promise.all([ask[kind](), ask[kind]()])), [kind, kind]);
    rereadIndexerState();
    assert.equal(cooldown.standing('Rests').lastReset, Date.now());
  });
}

test('a daily limit that names its time rests that kind for so long, and needs no trial after', async () => {
  refuses = { grab: error('501', 'Download limit reached (100/100). Retry in 5 hours') };
  await quietly(() => ask.grab());
  assert.equal(restMs(), 5 * HOUR);
  assert.deepEqual(await askedIn(everything), ['search']);
  pass(5 * HOUR);
  refuses = {};
  assert.deepEqual(await askedIn(() => Promise.all([ask.grab(), ask.grab()])), ['grab', 'grab']);
});

test('the one real request that gets no answer lets the next one try', async () => {
  refuses = { search: DAILY[0][1] };
  await quietly(ask.search);
  pass(HOUR);
  refuses = {};
  const stop = new AbortController();
  held = [];
  const cut = fetchThroughDoor(`${base}/api?t=search`, { indexer: 'Rests', kind: 'search', for: { what: 'page' }, local: true, timeoutMs: 60_000, stop: stop.signal });
  while (held.length === 0) await new Promise(r => setImmediate(r));
  assert.deepEqual(await askedIn(ask.search), [], 'one is under way');
  stop.abort(new Error('nobody waits'));
  await assert.rejects(cut);
  held = null;
  assert.deepEqual(await askedIn(ask.search), ['search']);
});

test('after a 60-minute daily rest, the single probe slot is claimed on turn grant so a newer list or press waiting in line is not rejected', async () => {
  refuses = { search: DAILY[0][1] };
  await quietly(ask.search);
  pass(HOUR + MINUTE);
  refuses = {};
  configData.indexers[0].rateLimits = { maxConcurrent: 1 };
  held = [];
  // Occupy the single concurrent slot with a grab (searches are open to probe).
  const blocker = grabNzb(`${base}/getnzb/block`, 'Block', { indexerName: 'Rests' });
  while (held.length === 0) await new Promise(r => setImmediate(r));
  const stopOld = new AbortController();
  const older = fetchThroughDoor(`${base}/api?t=search&q=old`, {
    indexer: 'Rests', kind: 'search', for: { what: 'list', list: 10 }, local: true, timeoutMs: 15_000, stop: stopOld.signal,
  });
  const newer = fetchThroughDoor(`${base}/api?t=search&q=new`, {
    indexer: 'Rests', kind: 'search', for: { what: 'list', list: 11 }, local: true, timeoutMs: 15_000,
  });
  while (line.waitingFor('Rests') < 2) await new Promise(r => setImmediate(r));
  stopOld.abort(new Error('superseded'));
  await assert.rejects(older, /superseded/);
  held.shift()!(); // finish blocker
  await blocker;
  while (held.length === 0) await new Promise(r => setImmediate(r));
  held.shift()!(); // answer newer's probe
  const body = await (await newer).text();
  assert.equal(body, RSS);
  assert.equal(cooldown.standing('Rests').is, 'open');
  held = null;
});

test('refusals that name no time: 1, 5, 15, 30, 30 minutes, and 1 again after a good answer', async () => {
  refuses = { search: { status: 429 } };
  for (const minutes of [1, 5, 15, 30, 30]) {
    await quietly(ask.search);
    assert.equal(restMs(), minutes * MINUTE);
    pass(minutes * MINUTE);
  }
  refuses = {};
  await quietly(ask.search);
  refuses = { search: { status: 429 } };
  pass(1);
  await quietly(ask.search);
  assert.equal(restMs(), MINUTE);
});

test('the indexer\'s own cooldown minutes take the place of the steps, however large', async () => {
  refuses = { search: { status: 503 } };
  for (const [minutes, ms] of [[7, 7 * MINUTE], [Number.MAX_SAFE_INTEGER, 31 * 24 * HOUR]]) {
    configData.indexers[0].rateLimits = { cooldownMinutes: minutes };
    await quietly(ask.search);
    assert.equal(restMs(), ms);
    pass(ms);
  }
});

test('refusals of requests sent before the rest began count once, and one never shortens it', async () => {
  held = [];
  refuses = { search: { status: 429 } };
  await quietly(async () => {
    const three = [ask.search(), ask.search(), ask.search()];
    while (held!.length < 3) await new Promise(r => setImmediate(r));
    held!.shift()!();
    await Promise.race(three);
    pass(SECOND);
    for (const send of held!) send();
    await Promise.all(three);
  });
  held = null;
  assert.equal(restMs(), 59 * SECOND);
  pass(MINUTE);
  await quietly(ask.search);
  assert.equal(restMs(), 5 * MINUTE, 'the second step, not the fourth');
  // Try now, refused with a shorter time.
  refuses = { search: { status: 429, headers: { 'Retry-After': '5' } } };
  await quietly(ask.tryNow);
  assert.equal(restMs(), 5 * MINUTE);
});

test('a refused key: nothing is asked, also after a restart, until a new key is saved; capabilities end nothing', async () => {
  for (const answer of [{ status: 401 }, { status: 403, body: 'no' }, error('100', 'Incorrect user credentials'), error('101', 'Account suspended')] as Answer[]) {
    updateIndexer('Rests', { apiKey: KEY });
    pass(1);
    refuses = { search: answer };
    await quietly(ask.search);
    pass(48 * HOUR);
    rereadIndexerState();
    refuses = {};
    assert.deepEqual(await askedIn(everything), []);
    assert.equal(cooldown.standing('Rests').is, 'key refused');
    // The capabilities as the update of a key asks them: they prove nothing of the saved key.
    await quietly(() => fetchIndexerCaps(`${base}/api`, 'other', true, { indexer: 'Rests', notAsSaved: true }));
    assert.equal(cooldown.standing('Rests').is, 'key refused');
    updateIndexer('Rests', { apiKey: 'second-key' });
    assert.deepEqual(await askedIn(ask.search), ['search']);
  }
});

test('a refusal of the old key, by a request on its way or a link in an older list, says nothing of the new one', async () => {
  refuses = { grab: { status: 401 } };
  updateIndexer('Rests', { apiKey: 'third-key-456' });
  pass(SECOND);
  await quietly(() => ask.grab(`${base}/getnzb/9?apikey=${KEY}`));
  assert.equal(cooldown.standing('Rests').is, 'open');
  await quietly(() => ask.grab(`${base}/getnzb/9?apikey=third-key-456`));
  assert.equal(cooldown.standing('Rests').is, 'key refused');
});

test('old keys follow a rename, survive Remove + Undo, drop on removal without Undo, and expire after link lifetime', async () => {
  refuses = { grab: { status: 401 } };
  // Rename keeps old keys under the new name.
  updateIndexer('Rests', { apiKey: 'renamed-new-key' });
  updateIndexer('Rests', { name: 'Renamed' });
  pass(SECOND);
  await quietly(() => grabNzb(`${base}/getnzb/ren-1?apikey=${KEY}`, 'Q', { indexerName: 'Renamed' }).catch(() => {}));
  assert.equal(cooldown.standing('Renamed').is, 'open', 'old key refusal still ignored after rename');
  await quietly(() => grabNzb(`${base}/getnzb/ren-2?apikey=renamed-new-key`, 'Q', { indexerName: 'Renamed' }).catch(() => {}));
  assert.equal(cooldown.standing('Renamed').is, 'key refused');

  // Remove + Undo keeps old keys.
  updateIndexer('Renamed', { name: 'Rests', apiKey: 'undo-new-key' });
  const { undo } = removeIndexer('Rests');
  assert.equal(restoreIndexer(undo!).ok, true);
  pass(SECOND);
  await quietly(() => ask.grab(`${base}/getnzb/u1?apikey=renamed-new-key`));
  assert.equal(cooldown.standing('Rests').is, 'open', 'old key refusal still ignored after Undo');

  // Removal without Undo drops old keys.
  deleteIndexer('Rests');
  addIndexer({ name: 'Rests', url: `${base}/api`, apiKey: 'fresh-new-key', local: true });
  pass(SECOND);
  await quietly(() => ask.grab(`${base}/getnzb/d1?apikey=renamed-new-key`));
  assert.equal(cooldown.standing('Rests').is, 'key refused', 'old key was dropped on removal without Undo');

  // Expiry once no list or link made with the old key can still be used.
  updateIndexer('Rests', { apiKey: 'final-key-999' });
  pass(STREAM_LINK_TTL_SECONDS * SECOND + SECOND);
  await quietly(() => ask.grab(`${base}/getnzb/e1?apikey=fresh-new-key`));
  assert.equal(cooldown.standing('Rests').is, 'key refused', 'expired old key is no longer kept');
});

test('why it refused the key is kept in its own words, over a restart, without the key they repeat', async () => {
  pass(1000 * HOUR); // past the key changes of the tests before
  refuses = { search: error('101', `Account of ${KEY} suspended &amp; closed`) };
  await quietly(ask.search);
  assert.doesNotMatch(fs.readFileSync(indexerStateFile.path, 'utf8'), /cooldown-key/);
  rereadIndexerState();
  const state = await checkIndexer(configData.indexers[0]);
  assert.deepEqual([state.tone, state.message], ['danger', 'It refused the API key: Account of ••• suspended & closed']);
});

test('a refused key keeps no link tokens, braced passwords, URL logins, path keys, or case/entity-encoded keys on disk or in status', async () => {
  pass(1000 * HOUR);
  const mixedKey = 'AbCdEf1234567890';
  const port = (server.address() as { port: number }).port;
  configData.indexers = [{
    name: 'Rests',
    url: `http://myurluser:myurlpass@127.0.0.1:${port}/SecretPathKey123456/api`,
    apiKey: mixedKey,
    enabled: true,
    local: true,
  }];
  refuses = {
    grab: error(
      '100',
      'Denied https://ix.example/get?r=nzbToken987654321 Show{{SuperSecretPass}} user=myurluser path=SecretPathKey123456 key=abcdef1234567890 enc=&#x41;bCdEf1234567890',
    ),
  };
  await quietly(() => ask.grab(`http://127.0.0.1:${port}/getnzb/SecretPathKey123456?r=nzbToken987654321`));
  const onDisk = fs.readFileSync(indexerStateFile.path, 'utf8');
  const state = await checkIndexer(configData.indexers[0]);
  for (const text of [onDisk, state.message]) {
    assert.doesNotMatch(text, /nzbToken987654321|SuperSecretPass|myurluser|myurlpass|SecretPathKey123456|abcdef1234567890|AbCdEf1234567890/i);
  }
});

test('a test search with another key neither asks nor tells the Cooldown', async () => {
  refuses = { search: { status: 401 } };
  await quietly(() => runTestSearch(fetchThroughDoor, `${base}/api`, 'wrong', 'ua', { local: true, indexer: 'Rests', notAsSaved: true }));
  assert.equal(cooldown.standing('Rests').is, 'open');
});

test('Try now and Retry: the test search goes out, and a good answer ends the rest or the refused key', async () => {
  for (const answer of [{ status: 429 }, { status: 401 }] as Answer[]) {
    refuses = { search: answer };
    await quietly(ask.search);
    refuses = {};
    pass(SECOND);
    assert.deepEqual(await askedIn(ask.tryNow), ['search']);
    assert.deepEqual(await askedIn(everything), ['search', 'grab', 'caps']);
  }
  // It says nothing of downloads: after their daily limit the next one shows it.
  refuses = { grab: DAILY[1][1] };
  await quietly(() => ask.grab());
  pass(SECOND);
  await quietly(ask.tryNow);
  assert.deepEqual(cooldown.standing('Rests'), { is: 'resting', only: 'grab', why: 'Its daily limit for downloads is reached' });
  refuses = {};
  assert.deepEqual(await askedIn(() => Promise.all([ask.grab(), ask.grab()])), ['grab']);
  assert.equal(cooldown.standing('Rests').lastReset, Date.now());
});

test('Try now keeps a time-named download-only refusal in single-probe mode rather than clearing it, without recording lastReset', async () => {
  refuses = { grab: error('501', 'Download limit reached (100/100). Retry in 5 hours') };
  await quietly(() => ask.grab());
  pass(SECOND);
  await quietly(ask.tryNow);
  assert.deepEqual(cooldown.standing('Rests'), { is: 'resting', only: 'grab', why: 'It asked to be left alone for a while' });
  refuses = {};
  assert.deepEqual(await askedIn(() => Promise.all([ask.grab(), ask.grab()])), ['grab']);
  assert.equal(cooldown.standing('Rests').is, 'open');
  assert.equal(cooldown.standing('Rests').lastReset, undefined);
});

test('when both downloads and searches rest, standing omits only and own (when any is an indexer refusal) and searchRestUntil returns the search rest end', async () => {
  cooldown.rest('Rests', { kind: 'grab', until: Date.now() + 20 * HOUR, why: 'Your limit of 100 downloads a day is reached' });
  refuses = { search: DAILY[0][1] };
  await quietly(ask.search);
  const s = cooldown.standing('Rests');
  assert.equal(s.is, 'resting');
  if (s.is === 'resting') {
    assert.equal(s.only, undefined, 'both kinds rest, so not labeled Downloads only');
    assert.equal(s.own, undefined, 'Try now stays available for the search refusal');
    assert.equal(s.until, Date.now() + HOUR, 'the time until searches are back, not until downloads are');
    assert.equal(s.why, 'Its daily limit for searches is reached');
  }
  assert.equal(cooldown.searchRestUntil('Rests'), Date.now() + HOUR);
  pass(HOUR + SECOND);
  const later = cooldown.standing('Rests');
  assert.equal(later.is === 'resting' && later.only, 'grab', 'searches are let through again: only the downloads rest');
  assert.equal(later.is === 'resting' && later.until, Date.now() + 19 * HOUR - SECOND);
});

test('non-Newznab HTML and XML error bodies expose visible body text for Retry in N and daily-limit detection', async () => {
  refuses = {
    search: {
      status: 429,
      body: '<html><head><title>429 Too Many Requests</title><style>.x{color:red}</style><script>var a=1;</script></head><body><p>Daily limit reached (1000/1000). Retry in 15 minutes.</p></body></html>',
    },
  };
  await quietly(ask.search);
  assert.equal(restMs(), 15 * MINUTE);
  assert.equal(cooldown.standing('Rests').is, 'resting');
  if (cooldown.standing('Rests').is === 'resting') {
    assert.equal((cooldown.standing('Rests') as { only?: string }).only, 'search', 'daily limit detected from HTML body makes rest search-only');
  }
  assert.deepEqual(await askedIn(() => ask.grab()), ['grab']);

  forgetIndexerState('Rests');
  refuses = { search: { status: 429, body: '<div>Rate limit reached. Retry in 7 minutes.</div>' } };
  await quietly(ask.search);
  assert.equal(restMs(), 7 * MINUTE);
});

test('the user\'s own daily limit rests that kind alone, no answer ends it, and it does by itself or when it is raised', async () => {
  cooldown.rest('Rests', { kind: 'grab', until: Date.now() + 3 * HOUR, why: 'Your limit of 100 downloads a day is reached' });
  assert.deepEqual(await askedIn(everything), ['search']);
  await quietly(ask.tryNow);
  rereadIndexerState();
  assert.deepEqual(cooldown.standing('Rests'), { is: 'resting', only: 'grab', own: true, why: 'Your limit of 100 downloads a day is reached', until: Date.now() + 3 * HOUR });
  cooldown.endRest('Rests', 'grab');
  assert.equal(cooldown.standing('Rests').is, 'open');
  cooldown.rest('Rests', { kind: 'search', until: Date.now() + HOUR, why: 'x' });
  pass(HOUR);
  assert.deepEqual(await askedIn(ask.search), ['search']);
  // Given its turn, a request was counted by then: that rest does not hold it back.
  line.waitForTurn = async a => { cooldown.rest('Rests', { kind: a.kind as 'grab', until: Date.now() + HOUR, why: 'the last of the day' }); return () => {}; };
  assert.deepEqual(await askedIn(async () => { assert.equal(await ask.grab(), true); assert.equal(await ask.grab(), false); }), ['grab']);
});

test('a request that waits for its turn is dropped when the indexer refuses another', async () => {
  let given = 0;
  line.waitForTurn = a => (a.kind === 'search' ? Promise.resolve(() => { given++; })
    : new Promise((_, reject) => a.stop!.addEventListener('abort', () => reject(a.stop!.reason), { once: true })));
  refuses = { search: { status: 429 } };
  let why = '';
  const got = await askedIn(async () => {
    const waits = grabNzb(`${base}/getnzb/waits`, 'Waits', { indexerName: 'Rests' }).catch(e => { why = e.message; });
    await new Promise(r => setImmediate(r));
    await ask.search();
    await waits;
  });
  assert.deepEqual([got, given], [['search'], 1]);
  assert.match(why, /Rests was not asked: it says it gets too many requests/);
});

test('a rest that began while a request waited holds it back, though its turn came', async () => {
  line.waitForTurn = async () => { cooldown.answered('Rests', 'search', { status: 429, headers: new Map(), body: '' }, Date.now()); return () => {}; };
  assert.deepEqual(await askedIn(ask.grab), []);
});

test('a restart keeps a rest and its step, and the file holds no key and no word of the indexer\'s', async () => {
  refuses = { search: { status: 429, body: `Too many requests by ${KEY}` } };
  await quietly(ask.search);
  pass(MINUTE);
  await quietly(ask.search);
  const file = fs.readFileSync(indexerStateFile.path, 'utf8');
  assert.doesNotMatch(file, /cooldown-key|Too many/);
  rereadIndexerState();
  assert.equal(restMs(), 5 * MINUTE);
  assert.deepEqual(await askedIn(everything), []);
  pass(5 * MINUTE);
  await quietly(ask.search);
  assert.equal(restMs(), 15 * MINUTE);
});

test('a clock set back a little keeps a rest going, and one set back far caps it to its own length from now', async () => {
  // Small backward step on a whole-indexer rest: does not end it.
  refuses = { search: { status: 429, headers: { 'Retry-After': '1800' } } };
  await quietly(ask.search);
  pass(SECOND);
  mock.timers.setTime(Date.now() - 2 * SECOND);
  assert.equal(cooldown.standing('Rests').is, 'resting');
  assert.equal(restMs(), 30 * MINUTE);
  assert.deepEqual(await askedIn(everything), []);
  refuses = {};
  pass(30 * MINUTE);
  assert.deepEqual(await askedIn(ask.search), ['search']);

  // Small backward step on a daily limit: does not let a probe go early.
  refuses = { search: DAILY[0][1] };
  await quietly(ask.search);
  pass(SECOND);
  mock.timers.setTime(Date.now() - 2 * SECOND);
  assert.equal(restMs(), HOUR);
  assert.deepEqual(await askedIn(ask.search), []);
  refuses = {};
  pass(HOUR);
  assert.deepEqual(await askedIn(ask.search), ['search']);

  // Large backward step on a 1-minute rest: lasts at most 1 minute from now, not years.
  pass(1000 * 24 * HOUR);
  refuses = { search: { status: 429 } };
  await quietly(ask.search);
  mock.timers.setTime(Date.parse('2026-12-31T12:00:00Z'));
  assert.equal(cooldown.standing('Rests').is, 'resting');
  assert.equal(restMs(), MINUTE);
  assert.deepEqual(await askedIn(ask.search), []);
  pass(MINUTE);
  assert.deepEqual(await askedIn(ask.search), ['search']);
  assert.equal(restMs(), 5 * MINUTE);
  refuses = {};
  pass(5 * MINUTE);
  assert.deepEqual(await askedIn(ask.search), ['search']);

  // Large backward step on the user's own rest: lasts at most its own length from now, not years.
  pass(1000 * 24 * HOUR);
  cooldown.rest('Rests', { kind: 'grab', until: Date.now() + 3 * HOUR, why: 'Your limit of 10 downloads a day is reached' });
  mock.timers.setTime(Date.parse('2026-12-31T12:00:00Z'));
  assert.equal(cooldown.standing('Rests').is, 'resting');
  assert.equal(restMs(), 3 * HOUR);
  assert.deepEqual(await askedIn(ask.grab), []);
  pass(3 * HOUR);
  assert.deepEqual(await askedIn(ask.grab), ['grab']);
});

test('a rest loaded from disk is held to the bound of its cause, and an older own-rest entry without since still loads', async () => {
  const now = Date.now();
  for (const [cause, bound] of [['asked', 2 * 24 * HOUR], ['protection', 10 * SECOND], ['daily', HOUR], ['busy', 31 * 24 * HOUR]] as const) {
    fs.writeFileSync(indexerStateFile.path, JSON.stringify({
      cooldowns: {
        Rests: {
          all: { since: now, until: now + 500 * 24 * HOUR, cause },
        },
      },
    }));
    rereadIndexerState();
    assert.equal(restMs(), bound, `loaded ${cause} rest bound`);
  }

  // Older settings folder: own rest has only until + why (no since).
  fs.writeFileSync(indexerStateFile.path, JSON.stringify({
    cooldowns: {
      Rests: {
        own: { grab: { until: now + 2 * HOUR, why: 'Your own limit of 5 downloads per day is reached' } },
      },
    },
  }));
  rereadIndexerState();
  assert.deepEqual(cooldown.standing('Rests'), {
    is: 'resting', only: 'grab', own: true,
    why: 'Your own limit of 5 downloads per day is reached',
    until: now + 2 * HOUR,
  });

  // Own rest from disk far in the future is also held to 31 days.
  fs.writeFileSync(indexerStateFile.path, JSON.stringify({
    cooldowns: {
      Rests: {
        own: { grab: { until: now + 500 * 24 * HOUR, why: 'Your own limit of 5 downloads per day is reached' } },
      },
    },
  }));
  rereadIndexerState();
  assert.equal(restMs(), 31 * 24 * HOUR);
});

for (const [what, answers, ms] of [
  ['a download that was answered', () => ask.grab(), MINUTE + 5 * SECOND],
  ['Try now', () => ask.tryNow(), 5 * SECOND],
] as const) {
  test(`after a rest ended by ${what}, the refused search before it is no failure, and one that fails later is`, async () => {
    const film = (title: string) => ({ type: 'movie', imdbId: 'tt0133093', title, year: '1999', isAnime: false });
    const listed = (title: string) => quietly(() => indexerSearch(film(title), listRuleOf(film(title))));
    const stands = async () => { let is: unknown; await quietly(async () => { const s = await checkIndexer(configData.indexers[0]); is = [s.tone, s.is]; }); return is; };
    configData.indexers[0].caps = { version: 2, movieSearchParams: ['q'], tvSearchParams: ['q'] };
    refuses = { search: { status: 429 } };
    await listed(`Refused ${++n}`);
    assert.deepEqual(await stands(), ['warn', 'resting']);
    refuses = {};
    pass(ms);
    await quietly(answers);
    assert.deepEqual(await stands(), ['ok', 'open']);
    rereadIndexerState();
    assert.deepEqual(await stands(), ['ok', 'open'], 'after a restart too');
    pass(SECOND);
    refuses = { search: { status: 500 } };
    await listed(`Broken ${++n}`);
    assert.deepEqual(await stands(), ['danger', 'open']);
  });
}

test('no answer, a server\'s error or a link that is gone begins no rest', async () => {
  for (const answer of [{ status: 500 }, { status: 404 }, error('300', 'No such item'), error('910', 'API disabled')] as Answer[]) {
    refuses = { search: answer, grab: answer };
    await quietly(ask.search);
    await captureLogs(async () => { await grabNzb(`${base}/getnzb/x`, 'Gone', { indexerName: 'Rests' }).catch(() => {}); });
    assert.equal(cooldown.standing('Rests').is, 'open', JSON.stringify(answer));
  }
  configData.indexers[0].url = 'http://127.0.0.1:1/api';
  await quietly(ask.search);
  assert.equal(cooldown.standing('Rests').is, 'open');
});

test('a search that was not sent is no failed one, and the page asks nothing and calls it resting', async () => {
  refuses = { search: { status: 429 } };
  await quietly(ask.search);
  const s = new UsenetSearcher(configData.indexers[0]);
  await quietly(() => s.search('Held'));
  assert.deepEqual([s.notAsked(), s.allAnswered(), s.timedOut], [true, false, false]);
  const got = await askedIn(async () => {
    const state = await checkIndexer(configData.indexers[0]);
    assert.deepEqual([state.tone, state.is, state.message], ['warn', 'resting', 'It says it gets too many requests']);
  });
  assert.deepEqual(got, []);
  assert.equal(getIndexerStats('Rests')?.failedQueries ?? 0, 0);
  forgetIndexerState('Rests');
});
