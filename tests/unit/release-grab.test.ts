// The Walk's grab of a Release (grabRelease) on a fake indexer: which failure is whose. A bad NZB is the upload's fault: the whole Release is bad, and no other indexer is asked for it.
// A link the indexer took down (a 404, or an error payload with code 300) is that indexer's Source alone: the
// Release's Source on the next indexer is fetched. A refusal (429) names the indexer, and the Source stays alive.
// Run: npm run test:unit
import './own-config.ts';
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import type dns from 'node:dns';
import http from 'node:http';
import { configData } from '../../src/config/index.ts';
import { line, NoTurnError, type TurnAsked } from '../../src/indexers/line.ts';
import { lineTimes } from '../../src/indexers/lineDown.ts';
import { indexerDns } from '../../src/localAddress.ts';
import { grabIsFree, grabRelease, heldBack, leftAfter, ReleaseGrabError } from '../../src/play/releaseGrab.ts';
import { WalkLimits } from '../../src/play/walk.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { recall } from '../../src/play/sourceMemory.ts';
import { isSourceFailure } from '../../src/backends/types.ts';
import { captureLogs } from './capture-logs.ts';
import { savedAsLocal } from './local-indexers.ts';

const VALID_NZB = `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file subject="&quot;a.mkv&quot;"><segments><segment bytes="1" number="1">a@fake</segment></segments></file></nzb>`;

// Fake indexer: the path picks the reply; every request is noted.
const asked: string[] = [];
const indexer = http.createServer((req, res) => {
  const path = req.url ?? '';
  asked.push(path);
  if (path.startsWith('/ok')) { res.writeHead(200, { 'Content-Type': 'application/x-nzb' }); res.end(VALID_NZB); return; }
  if (path.startsWith('/bad')) { res.writeHead(200, { 'Content-Type': 'application/x-nzb' }); res.end('<html>not an nzb</html>'); return; }
  if (path.startsWith('/429')) { res.writeHead(429); res.end('Too Many Requests'); return; }
  if (path.startsWith('/300')) { res.writeHead(200, { 'Content-Type': 'application/xml' }); res.end('<?xml version="1.0"?><error code="300" description="No such item"/>'); return; }
  res.writeHead(404); res.end();
});
await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(indexer.address() as { port: number }).port}`;
after(() => indexer.close());

let n = 0;
const run = Math.random().toString(36).slice(2, 8); // Codename: Kaiju's stats and dead marks outlive a test run
/** A Release on two indexers, A's Source answering `first` and B's `second` (paths of the fake). Each Release's
 *  indexers are new to Codename: Kaiju's stats (A1, B1, then A2, B2, ..., named for this run too), with no NZB download
 *  measured yet, so A's NZB is fetched first. */
function release(first: string, second: string) {
  const title = `Release.Grab.Test.${++n}.2026.1080p.WEB-DL-GRP`;
  savedAsLocal(`A${run}-${n}`, `B${run}-${n}`); // the stand-in is on loopback: indexers added at a local address
  const sources = [
    { nzbUrl: `${base}${first}?n=${n}&i=a`, title, indexerName: `A${run}-${n}`, size: 1000 },
    { nzbUrl: `${base}${second}?n=${n}&i=b`, title, indexerName: `B${run}-${n}`, size: 1000 },
  ];
  return { ...sources[0], sources };
}

async function grab(rel: ReturnType<typeof release>, beforePress?: WalkLimits) {
  let out: Awaited<ReturnType<typeof grabRelease>> | undefined, err: unknown;
  await captureLogs(async () => { try { out = await grabRelease(rel, { beforePress }); } catch (e) { err = e; } });
  return { out, err };
}

test('a bad NZB is the Release\'s: no other indexer is asked, and the grab fails as a bad Release', async () => {
  const rel = release('/bad', '/ok');
  const { out, err } = await grab(rel);
  assert.equal(out, undefined);
  assert.ok(err instanceof ReleaseGrabError, String(err));
  assert.equal(isSourceFailure(err), true, 'a bad Release: its caller marks it dead on every indexer');
  assert.deepEqual(err.refused, []);
  assert.equal(asked.filter(p => p.includes(`n=${n}&i=b`)).length, 0, 'B is never asked for the bad upload');
});

for (const gone of ['/404', '/300']) {
  test(`a link the first indexer took down (${gone.slice(1)}) is that Source's alone: the other indexer's plays`, async () => {
    const rel = release(gone, '/ok');
    const { out, err } = await grab(rel);
    assert.equal(err, undefined, String(err));
    assert.equal(out?.source.indexerName, `B${run}-${n}`);
    assert.deepEqual(out?.refused, []);
    assert.ok(recall(rel.sources[0]).dead, 'A\'s Source is marked dead');
    assert.equal(recall(rel.sources[1]).dead, undefined, 'B\'s Source is not');
    assert.equal(recall(rel).dead, undefined, 'the Release is alive');
  });
}

test('a refusal names the indexer and leaves the Source alive; refused everywhere, the grab fails as no bad Release', async () => {
  const one = release('/429', '/ok');
  const { out } = await grab(one);
  assert.equal(out?.source.indexerName, `B${run}-${n}`);
  assert.deepEqual(out?.refused, [`A${run}-${n}`]);
  assert.equal(recall(one.sources[0]).dead, undefined);

  const both = release('/429', '/429');
  const { err } = await grab(both);
  assert.ok(err instanceof ReleaseGrabError, String(err));
  assert.deepEqual(err.refused, [`A${run}-${n}`, `B${run}-${n}`]);
  assert.equal(isSourceFailure(err), false);
});

test('the internet line stays down: a Release\'s Sources there are waited for once, and its Source at home is fetched', async () => {
  const usual = { ...lineTimes };
  Object.assign(lineTimes, { longestMs: 60, nextLookMs: 20 });
  const looked: string[] = [];
  const names = mock.method(indexerDns, 'lookup', ((name: string, _options: unknown, done: (e: Error) => void) => {
    looked.push(name);
    done(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }));
  }) as typeof dns.lookup);
  const net = ['Net1', 'Net2'].map(name => `${name}-${run}`);
  for (const name of net) configData.indexers.push({ name, url: `http://${name.toLowerCase()}.test/api`, apiKey: 'k', enabled: true, local: false });
  try {
    const home = release('/ok', '/ok').sources[0];
    const sources = [...net.map((indexerName, i) => ({ ...home, indexerName, nzbUrl: `http://nzbs${i + 1}.test/${n}.nzb` })), home];
    const { out, err } = await grab({ ...sources[0], sources });
    assert.equal(err, undefined, String(err));
    assert.equal(out?.source.indexerName, home.indexerName);
    assert.deepEqual(out?.refused, net, 'none on the line that is down is asked again');
    assert.ok(looked.includes('nzbs1.test') && !looked.includes('nzbs2.test'), looked.join(', '));
  } finally {
    names.mock.restore();
    configData.indexers = configData.indexers.filter(i => !net.includes(i.name));
    Object.assign(lineTimes, usual);
  }
});

/** An Ambush's limits: at most `most` downloads from each indexer, those named `full` at it already. */
const ambush = (most: number, ...full: string[]) => {
  const limits = new WalkLimits();
  limits.hold(() => most);
  for (const indexer of full) for (let i = 0; i < most; i++) limits.downloads(indexer);
  return limits;
};
const noneRefused = () => false;

test('before a press: an indexer at its number is passed by, the next one\'s NZB is fetched and counted, a failed one too', async () => {
  const rel = release('/404', '/ok');
  const limits = ambush(1);
  const { out } = await grab(rel, limits);
  assert.equal(out?.source.indexerName, `B${run}-${n}`);
  assert.deepEqual([limits.isFull(`A${run}-${n}`), limits.isFull(`B${run}-${n}`)], [true, true]);

  const other = release('/ok', '/ok');
  const { out: taken } = await grab(other, ambush(1, `A${run}-${n}`));
  assert.equal(taken?.source.indexerName, `B${run}-${n}`);
  assert.deepEqual(taken?.refused, [], 'an indexer at its number has not refused');
});

test('before a press: every indexer at its number, none is asked, and the Release is held, not bad', async () => {
  const rel = release('/ok', '/ok');
  const limits = ambush(1, `A${run}-${n}`, `B${run}-${n}`);
  assert.equal(heldBack(rel, undefined, noneRefused, limits), true);
  const { err } = await grab(rel, limits);
  assert.ok(err instanceof ReleaseGrabError, String(err));
  assert.deepEqual([err.held, isSourceFailure(err), err.refused], [true, false, []]);
  assert.equal(asked.some(p => p.includes(`n=${n}&`)), false);
  limits.lift();
  assert.equal(heldBack(rel, undefined, noneRefused, limits), false);
  assert.equal((await grab(rel, limits)).err, undefined);
});

test('before a press: one link gone and the other indexer at its number leaves the Release alive, still to be tried', async () => {
  const rel = release('/404', '/ok');
  const limits = ambush(1, `B${run}-${n}`);
  const { err } = await grab(rel, limits);
  assert.ok(err instanceof ReleaseGrabError, String(err));
  assert.deepEqual([err.held, isSourceFailure(err)], [false, false], 'a download was made, so it counts');
  assert.equal(recall(rel).dead, undefined);
  assert.equal(heldBack(rel, undefined, noneRefused, limits), true, 'the gone Source is out, the other waits');
  assert.equal(heldBack(rel, undefined, indexer => indexer === `B${run}-${n}`, limits), false, 'refused is not held');
});

test('before a press: an NZB that is here is taken though its indexer is at its number', async () => {
  const rel = release('/ok', '/ok');
  const limits = ambush(1, `A${run}-${n}`, `B${run}-${n}`);
  cacheNzbContent(rel.sources[1].nzbUrl, VALID_NZB);
  assert.equal(heldBack(rel, undefined, noneRefused, limits), false);
  assert.equal(grabIsFree(rel, undefined, noneRefused, limits), true);
  assert.equal((await grab(rel, limits)).out?.source.indexerName, `B${run}-${n}`);
  assert.equal(asked.some(p => p.includes(`n=${n}&`)), false);
});

/** The named indexer's line gives no turn in time; `wait`: it keeps its request waiting until that one is stopped. */
async function withFullLine(indexerName: string, fn: () => Promise<void>, wait = false) {
  const real = line.waitForTurn;
  line.waitForTurn = async (turn: TurnAsked) => {
    if (turn.indexer !== indexerName) return () => {};
    if (wait) await new Promise((_, reject) => turn.stop!.addEventListener('abort', () => reject(turn.stop!.reason), { once: true }));
    throw new NoTurnError('no turn in 30 s');
  };
  try { await fn(); } finally { line.waitForTurn = real; }
}

test('no turn in an indexer\'s line: the other indexer\'s NZB is fetched, and nobody refused', async () => {
  const rel = release('/ok', '/ok'), limits = ambush(3);
  await withFullLine(rel.sources[0].indexerName, async () => {
    const { out, err } = await grab(rel, limits);
    assert.equal(err, undefined, String(err));
    assert.equal(out?.source.indexerName, rel.sources[1].indexerName);
    assert.deepEqual(out?.refused, []);
  });
  assert.equal(asked.filter(p => p.includes(`n=${n}&i=a`)).length, 0);
});

test('no turn in the only line left: no bad Release, no dead mark, no refusal, and it is not counted before a press', async () => {
  const two = release('/ok', '/ok');
  const rel = { ...two, sources: [two.sources[0]] }, limits = ambush(1);
  await withFullLine(rel.indexerName, async () => {
    const { err } = await grab(rel, limits);
    assert.ok(err instanceof ReleaseGrabError, String(err));
    assert.equal(isSourceFailure(err), false);
    assert.deepEqual(err.refused, []);
    assert.deepEqual(leftAfter(err, rel, undefined), [], 'the hunt goes on with its next Source');
  });
  assert.equal(recall(rel).dead, undefined);
  assert.equal(limits.isFull(rel.indexerName), false);
});

test('an Ambush stopped while its download waits in line has not downloaded: it is not counted either', async () => {
  const rel = release('/ok', '/ok'), limits = ambush(1), stop = new AbortController();
  await withFullLine(rel.indexerName, async () => {
    const ended = assert.rejects(grabRelease(rel, { beforePress: limits, stop: stop.signal }), /stopped/);
    await new Promise(r => setImmediate(r));
    stop.abort();
    await ended;
  }, true);
  assert.equal(limits.isFull(rel.indexerName), false);
});
