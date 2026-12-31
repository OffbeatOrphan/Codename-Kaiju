// The door (src/indexers/door.ts): every request to an indexer goes through it, an answer that is no success leaves one
// log line with what the indexer said and nothing secret, and a request waits for its turn before its time limit starts.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/indexer-door.test.ts
import './own-config.ts';
import { test, after, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { grabNzb } from '../../src/backends/nzbGrab.ts';
import { configData } from '../../src/config/index.ts';
import { clearNzbCache } from '../../src/health/nzbContentCache.ts';
import { cooldown } from '../../src/indexers/cooldown.ts';
import { dayCounts } from '../../src/indexers/dayCounts.ts';
import { askThroughDoor, fetchThroughDoor } from '../../src/indexers/door.ts';
import { line, type TurnAsked } from '../../src/indexers/line.ts';
import { forgetIndexerState } from '../../src/indexers/state.ts';
import { clearKeptSearches } from '../../src/indexers/searchCache.ts';
import { cleanIndexerWords, type IndexerReply } from '../../src/indexers/reply.ts';
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { checkIndexer } from '../../src/status/connections.ts';
import { bindDetailedLog, cleanLog } from '../../src/utils/appLog.ts';
import { captureLogs } from './capture-logs.ts';
import { savedAsLocal } from './local-indexers.ts';

const SRC = path.resolve('src');
const sourceFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? sourceFiles(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);

const NZB = '<?xml version="1.0"?><nzb><file subject="x"><segments><segment bytes="1" number="1">a@b</segment></segments></file></nzb>';
const RSS = '<?xml version="1.0"?><rss><channel><item><title>An &lt;error code="1"/&gt; <![CDATA[<error code="2" description="no"/>]]></title></item></channel></rss>';
const KEY = 'unsaved-key-123';
type Answer = { status?: number; headers?: Record<string, string>; body?: string; never?: boolean; trickle?: { everyMs: number; forMs: number; endBody: string }; hold?: () => void; route?: (url: string) => Answer };
let answer: Answer = {};
let asked: string[] = [];
let sawClosed = () => {};
let releaseHeld: (() => void)[] = [];
const indexer = http.createServer((req, res) => {
  const reqUrl = req.url ?? '';
  asked.push(reqUrl);
  res.once('close', () => sawClosed());
  const current = answer.route ? answer.route(reqUrl) : answer;
  const reply = () => {
    res.writeHead(current.status ?? 200, current.headers);
    if (current.trickle) {
      const { everyMs, forMs, endBody } = current.trickle;
      const started = Date.now();
      res.write(' ');
      const iv = setInterval(() => {
        if (res.destroyed || res.writableEnded) { clearInterval(iv); return; }
        if (Date.now() - started >= forMs) { clearInterval(iv); res.end(endBody); return; }
        res.write(' ');
      }, everyMs);
      res.once('close', () => clearInterval(iv));
    } else if (current.never) res.write(current.body ?? ' ');
    else res.end(current.body);
  };
  if (current.hold) { releaseHeld.push(reply); current.hold(); } else reply();
});
let base = '';
before(async () => {
  await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(indexer.address() as { port: number }).port}`;
  savedAsLocal('Door');
});
after(() => { indexer.closeAllConnections(); indexer.close(); });
const kept = { cooldown: { ...cooldown }, line: { ...line } };
afterEach(() => clearNzbCache()); // each step's download is asked for, not found on disk
afterEach(() => {
  Object.assign(cooldown, kept.cooldown); Object.assign(line, kept.line);
  forgetIndexerState('Door');
  bindDetailedLog(() => true);
  answer = {}; asked = []; releaseHeld = [];
  clearKeptSearches(); // the tests ask the same search again
});

const searcher = () => new UsenetSearcher({ name: 'Door', url: `${base}/api`, apiKey: KEY, enabled: true, local: true });
/** Each kind of request, made by the code that makes it. */
const KINDS: Record<string, () => Promise<unknown>> = {
  search: () => searcher().search('Quokkazilla Returns'),
  grab: () => grabNzb(`${base}/getnzb/0123456789abcdef0123&uid=one&r=${KEY}`, 'Quokkazilla Returns', { indexerName: 'Door' }).catch(() => {}),
  caps: () => fetchIndexerCaps(`${base}/api`, KEY, true, { indexer: 'Door' }).catch(() => {}),
  test: () => runTestSearch(fetchThroughDoor, `${base}/api`, KEY, 'ua', { local: true, indexer: 'Door' }),
};
const refusalLines = async (fn: () => Promise<unknown>) => (await captureLogs(fn)).split('\n').filter(l => l.startsWith('🚧'));

test('only the door sends a request to an indexer', () => {
  // Each of these asks a place that is no indexer (the title services, the Yamata Reactor's socket, the app itself). A
  // new file that sends requests joins them only when it never asks an indexer.
  const others = ['addon/titleResolver.ts', 'anime/animeDatabase.ts', 'anime/anilist.ts', 'backends/kaiju.ts', 'distributor/ipc.ts', 'idResolver.ts',
    'lookups/keyTests.ts', 'lookups/nameLookup.ts', 'routes/install.ts', 'routes/play.ts', 'setup/helperRepair.ts', 'status/connections.ts'];
  const sends = /\baxios(?:\.\w+)?(?:<[^>]*>)?\((?!\))|(?<![.\w])fetch\(|\bhttps?\.(?:get|request)\(/;
  const wrong: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    const code = fs.readFileSync(file, 'utf8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n').replace(/\baxios\.isAxiosError\(/g, '');
    if (rel === 'indexers/door.ts' || rel === 'indexerFetch.ts') continue;
    if (/\bindexerAxiosOptions\b|import[^;]*\bfetchFromIndexer\b/.test(code)) wrong.push(`${rel}: sends by itself with src/indexerFetch.ts`);
    if (sends.test(code) && !others.includes(rel)) wrong.push(`${rel}: sends a request`);
  }
  assert.deepEqual(wrong, [], 'ask an indexer through src/indexers/door.ts');
});

for (const [kind, ask] of Object.entries(KINDS)) {
  test(`a refused ${kind} leaves one line: status, Retry-After, cf-ray and the error's words`, async () => {
    answer = { status: 429, headers: { 'Retry-After': '60', 'CF-Ray': '8f1-AMS' }, body: '<error code="500" description="Request limit reached (1000/1000)"/>' };
    assert.deepEqual(await refusalLines(ask), [
      `🚧 Door answered a ${kind} request with status 429, Retry-After 60, cf-ray 8f1-AMS, error 500, "Request limit reached (1000/1000)"`]);
  });

  test(`a Newznab error sent with status 200 to a ${kind} leaves the line too, cut to 200 characters`, async () => {
    answer = { body: `<?xml version="1.0"?><error code="910" description="${'a'.repeat(300)}"/>` };
    assert.deepEqual(await refusalLines(ask), [`🚧 Door answered a ${kind} request with status 200, error 910, "${'a'.repeat(200)}"`]);
  });

  test(`the line of a ${kind} repeats no key, and no title with Detailed log off`, async () => {
    bindDetailedLog(() => false);
    // The key stands across the 200th character: half of one is not shown either.
    answer = { status: 403, headers: { 'Retry-After': KEY }, body: `<error code="100" description="${KEY} 0123456789abcdef0123 Quokkazilla Returns ${'b'.repeat(140)} ${KEY}"/>` };
    const [said, ...more] = await refusalLines(ask);
    assert.equal(more.length, 0);
    assert.match(said, /error 100/);
    assert.doesNotMatch(said, /unsaved|key-123/);
    if (kind === 'grab') assert.doesNotMatch(said, /0123456789abcdef0123/);
    if (kind === 'search') assert.doesNotMatch(said, /quokkazilla/i);
  });
}

test('a good answer leaves no line, though a title in it reads as an error', async () => {
  answer = { body: RSS };
  assert.deepEqual(await refusalLines(KINDS.search), []);
  answer = { body: NZB };
  assert.deepEqual(await refusalLines(KINDS.grab), []);
});

test('a page of the indexer\'s protection is said by its title, on one line', async () => {
  answer = { status: 503, body: '<!DOCTYPE html><html><head><title>Just a\n moment...</title></head><body>Your IP: 192.0.2.7</body></html>' };
  assert.deepEqual(await refusalLines(KINDS.search), ['🚧 Door answered a search request with status 503, "Just a moment..."']);
});

test('a non-protection HTML error page logs its visible error text without script or style markup', async () => {
  answer = { status: 429, body: '<html><head><title>429 Too Many Requests</title><script>secret()</script></head><body><p>Daily limit reached (1000/1000). Retry in 15 minutes.</p></body></html>' };
  assert.deepEqual(await refusalLines(KINDS.search), ['🚧 Door answered a search request with status 429, "429 Too Many Requests Daily limit reached (1000/1000). Retry in 15 minutes."']);
});

test('a refused download that never ends is let go of, its words kept', { timeout: 10_000 }, async () => {
  const closed = new Promise<void>(r => { sawClosed = r; });
  answer = { status: 429, never: true, body: '<error code="501" description="Download limit reached"/>' };
  let err: Error | undefined;
  const logs = await captureLogs(async () => { await grabNzb(`${base}/1.nzb`, 'Never', { indexerName: 'Door' }).catch(e => { err = e; }); });
  await closed;
  assert.match(err?.message ?? '', /429.*Source kept/);
  assert.match(logs, /🚧 Door .*error 501, "Download limit reached"/);
});

test('the Cooldown is asked before each request and told each answer; one it holds back is never sent', async () => {
  const told: [string, string, IndexerReply][] = [];
  cooldown.answered = (name, kind, reply) => { told.push([name, kind, reply]); };
  answer = { status: 429, headers: { 'Retry-After': '5' }, body: 'Slow down' };
  await captureLogs(async () => { for (const ask of Object.values(KINDS)) await ask(); });
  assert.deepEqual(told.map(([name, kind]) => [name, kind]), Object.keys(KINDS).map(kind => ['Door', kind]));
  for (const [, , reply] of told) {
    assert.deepEqual([reply.status, reply.headers.get('retry-after')], [429, '5']);
    assert.equal(reply.body, 'Slow down');
  }

  asked = [];
  cooldown.mayAsk = () => ({ go: false, why: 'Door rests' });
  await captureLogs(async () => {
    for (const ask of Object.values(KINDS)) await ask();
    await assert.rejects(grabNzb(`${base}/1.nzb`, 'Held', { indexerName: 'Door' }), (e: any) => /Door rests/.test(e.message) && !e.isBadSource);
    const s = searcher();
    await s.search('Held');
    assert.deepEqual([s.notAsked(), s.failure()], [true, undefined], 'no failed search');
  });
  assert.deepEqual(asked, []);
});

test('an indexer not saved yet goes straight through: no Cooldown, no line, its refusal logged', async () => {
  cooldown.mayAsk = () => ({ go: false, why: 'never asked' });
  line.waitForTurn = async () => { throw new Error('never asked'); };
  answer = { status: 401, body: 'no' };
  const lines = await refusalLines(async () => { await runTestSearch(fetchThroughDoor, `${base}/api`, KEY, 'ua', { local: true }); });
  assert.deepEqual(lines, ['🚧 An indexer not saved yet answered a test request with status 401, "no"']);
});

test('the time limit starts when the request is sent, and its turn is given back once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const turns: TurnAsked[] = [];
  let given = 0;
  // Far longer in the line than each may take once sent.
  line.waitForTurn = async (a) => { turns.push(a); t.mock.timers.tick(10 * 60_000); return () => { given++; }; };
  answer = { body: NZB };
  await captureLogs(async () => { assert.equal(await grabNzb(`${base}/1.nzb`, 'Waited', { indexerName: 'Door', asker: { what: 'ambush' } }), NZB); });
  answer = { body: '<caps><searching><search available="yes"/></searching></caps>' };
  let state: Awaited<ReturnType<typeof checkIndexer>> | undefined;
  await captureLogs(async () => { state = await checkIndexer({ name: 'Door', url: `${base}/api`, apiKey: KEY }); });
  assert.equal(state?.message, 'Answering');
  assert.deepEqual(turns.map(a => [a.indexer, a.kind, a.for.what]), [['Door', 'grab', 'ambush'], ['Door', 'caps', 'page']]);
  assert.equal(given, 2);
});

test('a caller\'s stop ends a request that is waiting in the line or was sent', async () => {
  const waiting = new AbortController();
  let given = 0;
  line.waitForTurn = async () => { waiting.abort(new Error('nobody waits')); return () => { given++; }; };
  const options = { indexer: 'Door', kind: 'grab', for: { what: 'press' }, local: true, timeoutMs: 60_000 } as const;
  await assert.rejects(fetchThroughDoor(`${base}/1.nzb`, { ...options, stop: waiting.signal }), /nobody waits/);
  assert.deepEqual([asked.length, given], [0, 1]);

  line.waitForTurn = async () => () => { given++; };
  const sent = new AbortController();
  answer = { never: true };
  const reply = await fetchThroughDoor(`${base}/2.nzb`, { ...options, stop: sent.signal });
  const body = assert.rejects(reply.text(), /changed/);
  sent.abort(new Error('changed'));
  await body;
  assert.equal(given, 2);
});

test('a search and a door request have one time limit for the whole answer, also when bytes trickle slowly', { timeout: 10_000 }, async () => {
  const prevTimeout = process.env.SEARCH_TIMEOUT;
  process.env.SEARCH_TIMEOUT = '1';
  let given = 0;
  line.waitForTurn = async () => () => { given++; };
  try {
    answer = { trickle: { everyMs: 100, forMs: 1_500, endBody: RSS } };
    const s = searcher();
    await captureLogs(() => s.search('Trickling Film'));
    assert.deepEqual([s.timedOut, s.failure(), given], [true, undefined, 1]);

    answer = { trickle: { everyMs: 30, forMs: 500, endBody: '<caps/>' } };
    await assert.rejects(
      askThroughDoor(`${base}/api`, { indexer: 'Door', kind: 'caps', for: { what: 'page' }, local: true, timeoutMs: 200, params: { t: 'caps' } }),
      (err: Error) => err.name === 'TimeoutError',
    );
    assert.equal(given, 2);
  } finally {
    if (prevTimeout === undefined) delete process.env.SEARCH_TIMEOUT;
    else process.env.SEARCH_TIMEOUT = prevTimeout;
  }
});

test('a stop that happens right as a request gets its turn or is sent cancels it before the request goes out', async () => {
  let given = 0;
  line.waitForTurn = async () => () => { given++; };
  answer = { body: NZB };
  const stopFetch = new AbortController();
  await assert.rejects(
    fetchThroughDoor(`${base}/1.nzb`, {
      indexer: 'Door', kind: 'grab', for: { what: 'press' }, local: true, timeoutMs: 10_000,
      stop: stopFetch.signal, onSent: () => stopFetch.abort(new Error('stopped on send')),
    }),
    /stopped on send/,
  );
  assert.deepEqual([asked.length, given], [0, 1]);

  const stopAsk = new AbortController();
  cooldown.mayAsk = (_ix, _kind, _req, hasTurn) => {
    if (hasTurn) stopAsk.abort(new Error('stopped after turn'));
    return { go: true };
  };
  await assert.rejects(
    askThroughDoor(`${base}/api`, { indexer: 'Door', kind: 'search', for: { what: 'page' }, local: true, timeoutMs: 10_000, stop: stopAsk.signal, params: { t: 'search' } }),
    /stopped after turn/,
  );
  assert.deepEqual([asked.length, given], [0, 2]);
});

test('a non-2xx refusal on a download reaches the Cooldown before its turn is given back, so a waiter is not counted', async () => {
  const prevIndexers = configData.indexers;
  configData.indexers = [{ name: 'Door', url: `${base}/api`, apiKey: KEY, enabled: true, local: true, rateLimits: { maxConcurrent: 1, searchesPerDay: 1 } }];
  try {
    let sawGrab = () => {};
    const grabArrived = new Promise<void>(r => { sawGrab = r; });
    answer = { status: 429, headers: { 'Retry-After': '60' }, body: 'Slow down', hold: sawGrab };
    await captureLogs(async () => {
      const grabbing = grabNzb(`${base}/held.nzb`, 'Held', { indexerName: 'Door' }).catch(() => {});
      await grabArrived;
      const s = new UsenetSearcher(configData.indexers[0]);
      const searching = s.search('Waits In Line');
      while (line.waitingFor('Door') === 0) await new Promise(r => setImmediate(r));
      releaseHeld.shift()!();
      await Promise.all([grabbing, searching]);
    });
    assert.equal(asked.length, 1, 'only the grab went out');
    assert.equal(dayCounts.full('Door', 'search'), undefined, 'the unsent search was not counted for the day');
  } finally {
    configData.indexers = prevIndexers;
  }
});

test('a refusal line cleans titles, braced passwords, case-folded and entity-encoded keys, fragments, encoded paths and saved secrets before cutting', async () => {
  const prevIndexers = configData.indexers;
  const mixedKey = 'AbCdEf1234567890';
  const savedOtherKey = 'SavedOtherKey987654';
  configData.indexers = [
    { name: 'Door', url: `${base}/api`, apiKey: mixedKey, enabled: true, local: true },
    { name: 'Other', url: `${base}/other`, apiKey: savedOtherKey, enabled: true, local: true },
  ];
  try {
    bindDetailedLog(() => false);
    const longTitle = 'The Lord of the Rings The Fellowship of the Ring';
    answer = {
      status: 500,
      headers: { 'Retry-After': `${'x'.repeat(55)}${savedOtherKey}` },
      body: `${'A'.repeat(175)}${longTitle}`,
    };
    const [grabTitleLine] = await refusalLines(() =>
      grabNzb(`${base}/get?r=nzbToken987654321#frag`, longTitle, { indexerName: 'Door' }).catch(() => {}));
    assert.doesNotMatch(grabTitleLine, /Lord of the Rings|SavedOtherKey|987654/i);

    bindDetailedLog(() => true);
    answer = { status: 500, body: `${'B'.repeat(188)}{{SuperSecretPass}}` };
    const [bracedLine] = await refusalLines(() =>
      grabNzb(`${base}/get?id=1&name=Show{{SuperSecretPass}}`, 'Show{{SuperSecretPass}}', { indexerName: 'Door' }).catch(() => {}));
    assert.doesNotMatch(bracedLine, /SuperSecre/);

    answer = {
      status: 403,
      body: `<error code="100" description="bad abcdef1234567890 &#x41;bCdEf1234567890 &#65;bCdEf1234567890 nzbToken987654321 Secret+PathKey123456"/>`,
    };
    const [encodedLine] = await refusalLines(() =>
      grabNzb(`${base}/get/Secret%2BPathKey123456?apikey=${mixedKey}&r=nzbToken987654321#frag`, 'Film', { indexerName: 'Door' }).catch(() => {}));
    assert.doesNotMatch(encodedLine, /abcdef1234567890|AbCdEf1234567890|nzbToken987654321|Secret\+PathKey123456|&#x41;|&#65;/i);

    forgetIndexerState('Door');
    const rawSig = 'AbCdEf+GhIj/KlMn==';
    const rawSigUrl = `${base}/getnzb?id=1&sig=${rawSig}`;
    answer = { status: 403, body: `<error code="100" description="Bad signature ${rawSig}"/>` };
    const [rawSigLine] = await refusalLines(() =>
      grabNzb(rawSigUrl, 'Film', { indexerName: 'Door' }).catch(() => {}));
    assert.ok(rawSigLine, 'expected a refusal log line');
    assert.doesNotMatch(rawSigLine, /AbCdEf\+GhIj\/KlMn==/);
    assert.doesNotMatch(
      cleanIndexerWords(`Bad signature ${rawSig}`, { url: rawSigUrl, maxChars: 200 }),
      /AbCdEf\+GhIj\/KlMn==/,
    );

    forgetIndexerState('Door');
    bindDetailedLog(() => false);
    answer = { status: 200, body: '<error code="900" description="No match for The%20Matrix%201999 or The+Matrix+1999"/>' };
    const [searchLine] = await refusalLines(() =>
      new UsenetSearcher(configData.indexers[0]).search('The Matrix 1999'));
    assert.ok(searchLine, 'expected a refusal log line');
    assert.doesNotMatch(searchLine, /Matrix/i);
  } finally {
    configData.indexers = prevIndexers;
  }
});

test('error descriptions from search, grab and test search are single-line, bounded, entity-decoded and clean', async () => {
  bindDetailedLog(() => false);
  const longDesc = `Line one\nLine two ${'z'.repeat(400)}`;
  answer = { status: 200, body: `<?xml version="1.0"?><error code="500" description="${longDesc}"/>` };
  const s = searcher();
  await captureLogs(() => s.search('Bounded Search'));
  const failMsg = s.failure() ?? '';
  assert.ok(!failMsg.includes('\n'), `search failure must be one line: ${failMsg}`);
  assert.ok(failMsg.length <= 260, `search failure must be bounded: ${failMsg.length}`);

  const grabDesc = `Denied\nfor nzbToken555666777 Show{{GrabSecretPw}} &#x41;ccount&#39;s Quokkazilla Film ${'q'.repeat(400)}`;
  answer = { status: 200, body: `<?xml version="1.0"?><error code="900" description="${grabDesc}"/>` };
  let grabErr: Error | undefined;
  await captureLogs(async () => {
    await grabNzb(`${base}/get?r=nzbToken555666777`, 'Quokkazilla Film', { indexerName: 'Door' }).catch(e => { grabErr = e; });
  });
  assert.ok(grabErr, 'grab should reject');
  assert.ok(!grabErr!.message.includes('\n'), `grab error must be one line: ${grabErr!.message}`);
  assert.ok(grabErr!.message.length <= 320, `grab error must be bounded: ${grabErr!.message.length}`);
  assert.doesNotMatch(grabErr!.message, /nzbToken555666777|GrabSecretPw|Quokkazilla/);
  assert.match(grabErr!.message, /Account's/);

  answer = { status: 200, body: `<?xml version="1.0"?><error code="100" description="Account&#39;s\nlimit for unsavedQuerySecret ${'w'.repeat(400)}"/>` };
  let tested: Awaited<ReturnType<typeof runTestSearch>> | undefined;
  const testLines = await refusalLines(async () => {
    tested = await runTestSearch(fetchThroughDoor, `${base}/api?key=unsavedQuerySecret`, 'typedKey99887766', 'ua', { local: true });
  });
  assert.equal(tested?.ok, false);
  assert.match(tested?.message ?? '', /Account's limit/);
  assert.ok(!(tested?.message ?? '').includes('\n'));
  assert.ok((tested?.message ?? '').length <= 280);
  assert.doesNotMatch(tested?.message ?? '', /unsavedQuerySecret/);
  assert.doesNotMatch(testLines.join('\n'), /unsavedQuerySecret/);
});

test('Newznab error replies scrub request queries, short titles, bare IDs and unsaved keys', async () => {
  bindDetailedLog(() => false);

  answer = { status: 200, body: '<error code="900" description="No match for The%20Matrix%201999 or The+Matrix+1999"/>' };
  const s1 = searcher();
  const encodedLogs = cleanLog(await captureLogs(() => s1.search('The Matrix 1999')));
  assert.match(encodedLogs, /❌ Search error/);
  assert.doesNotMatch(encodedLogs, /Matrix/i);
  assert.doesNotMatch(s1.failure() ?? '', /Matrix/i);

  forgetIndexerState('Door');
  answer = { status: 200, body: '<error code="900" description="No match for Her"/>' };
  const s2 = searcher();
  const shortLogs = cleanLog(await captureLogs(() => s2.search('Her')));
  assert.match(shortLogs, /❌ Search error/);
  assert.doesNotMatch(shortLogs, /\bHer\b/i);
  assert.doesNotMatch(s2.failure() ?? '', /\bHer\b/i);

  forgetIndexerState('Door');
  answer = { status: 200, body: '<error code="900" description="No match for 0133093"/>' };
  const s3 = searcher();
  const idLogs = cleanLog(await captureLogs(() => s3.searchMovie('tt0133093', 'The Matrix')));
  assert.match(idLogs, /❌ Movie search error/);
  assert.doesNotMatch(idLogs, /0133093/);
  assert.doesNotMatch(s3.failure() ?? '', /0133093/);

  forgetIndexerState('Door');
  answer = { status: 200, body: '<error code="100" description="Bad key UnsavedCapsApiKey and UnsavedCapsUrlSecret"/>' };
  let capsErr: Error | undefined;
  await captureLogs(async () => {
    await fetchIndexerCaps(`${base}/api?sig=UnsavedCapsUrlSecret`, 'UnsavedCapsApiKey', true).catch(e => { capsErr = e; });
  });
  assert.ok(capsErr, 'caps should reject');
  assert.doesNotMatch(capsErr!.message, /UnsavedCapsApiKey|UnsavedCapsUrlSecret/);
});

test('redirected refusal words scrub final URL query tokens and long path keys', async () => {
  const redirectTarget = '/dl/RedirectPathKey12345678?sig=RedirectToken987654';
  answer = {
    route: (reqUrl) => reqUrl.startsWith('/start')
      ? { status: 302, headers: { Location: redirectTarget } }
      : { status: 403, body: '<error code="100" description="Denied RedirectToken987654 at RedirectPathKey12345678"/>' },
  };
  const [grabLine] = await refusalLines(() =>
    grabNzb(`${base}/start?id=1`, 'Film', { indexerName: 'Door' }).catch(() => {}));
  assert.ok(grabLine, 'expected a refusal log line');
  assert.doesNotMatch(grabLine, /RedirectToken987654|RedirectPathKey12345678/);
  const grabStanding = cooldown.standing('Door');
  assert.equal(grabStanding.is, 'key refused');
  assert.doesNotMatch(grabStanding.words ?? '', /RedirectToken987654|RedirectPathKey12345678/);

  forgetIndexerState('Door');
  answer = {
    route: (reqUrl) => reqUrl.startsWith('/start')
      ? { status: 302, headers: { Location: redirectTarget } }
      : { status: 200, body: '<error code="100" description="Denied RedirectToken987654 at RedirectPathKey12345678"/>' },
  };
  let grabErr: Error | undefined;
  await captureLogs(async () => {
    await grabNzb(`${base}/start?id=2`, 'Film', { indexerName: 'Door' }).catch(e => { grabErr = e; });
  });
  assert.ok(grabErr, 'grab should reject on HTTP 200 Newznab error');
  assert.doesNotMatch(grabErr!.message, /RedirectToken987654|RedirectPathKey12345678/);

  forgetIndexerState('Door');
  const searchTarget = '/dl/SearchPathKey12345678?sig=SearchToken987654';
  answer = {
    route: (reqUrl) => reqUrl.startsWith('/api')
      ? { status: 302, headers: { Location: searchTarget } }
      : { status: 403, body: '<error code="100" description="Denied SearchToken987654 at SearchPathKey12345678"/>' },
  };
  const search403Logs = cleanLog(await captureLogs(() => searcher().search('Redirected Search')));
  const searchLine = search403Logs.split('\n').find(l => l.startsWith('🚧'));
  assert.ok(searchLine, 'expected a refusal log line for redirected search');
  assert.match(search403Logs, /Data:/);
  assert.doesNotMatch(search403Logs, /SearchToken987654|SearchPathKey12345678/);
  const searchStanding = cooldown.standing('Door');
  assert.equal(searchStanding.is, 'key refused');
  assert.doesNotMatch(searchStanding.words ?? '', /SearchToken987654|SearchPathKey12345678/);

  forgetIndexerState('Door');
  const search200Target = '/dl/Search200PathKey12345678?sig=Search200Token987654';
  answer = {
    route: (reqUrl) => reqUrl.startsWith('/api')
      ? { status: 302, headers: { Location: search200Target } }
      : { status: 200, body: '<error code="100" description="Denied Search200Token987654 at Search200PathKey12345678"/>' },
  };
  const s200 = searcher();
  const search200Logs = cleanLog(await captureLogs(() => s200.search('Redirected Search 200')));
  assert.match(search200Logs, /❌ Search error/);
  assert.doesNotMatch(search200Logs, /Search200Token987654|Search200PathKey12345678/);
  assert.doesNotMatch(s200.failure() ?? '', /Search200Token987654|Search200PathKey12345678/);

  forgetIndexerState('Door');
  const caps200Target = '/dl/Caps200PathKey12345678?sig=Caps200Token987654';
  answer = {
    route: (reqUrl) => reqUrl.startsWith('/api')
      ? { status: 302, headers: { Location: caps200Target } }
      : { status: 200, body: '<error code="100" description="Denied Caps200Token987654 at Caps200PathKey12345678"/>' },
  };
  let capsErr: Error | undefined;
  await captureLogs(async () => {
    await fetchIndexerCaps(`${base}/api`, KEY, true, { indexer: 'Door' }).catch(e => { capsErr = e; });
  });
  assert.ok(capsErr, 'caps should reject on HTTP 200 Newznab error');
  assert.doesNotMatch(capsErr!.message, /Caps200Token987654|Caps200PathKey12345678/);

  forgetIndexerState('Door');
  const testTarget = '/dl/TestPathKey12345678?sig=TestToken987654';
  answer = {
    route: (reqUrl) => reqUrl.startsWith('/api')
      ? { status: 302, headers: { Location: testTarget } }
      : { status: 200, body: '<error code="100" description="Denied TestToken987654 at TestPathKey12345678"/>' },
  };
  let tested: Awaited<ReturnType<typeof runTestSearch>> | undefined;
  await captureLogs(async () => {
    tested = await runTestSearch(fetchThroughDoor, `${base}/api`, KEY, 'ua', { local: true });
  });
  assert.equal(tested?.ok, false);
  assert.doesNotMatch(tested?.message ?? '', /TestToken987654|TestPathKey12345678/);
});
