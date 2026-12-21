// The Distributor's gate in a play (src/play/gate.ts), reached as a play reaches it: the Play entry's hunt
// (playEntryFromCandidates), a clicked list entry (getOrCreateStream) and the player's stream (videoSending), with a
// fake Distributor, AltMount and news server. Only the waits (2 s after ready, a silent check, a showing's end) are
// tested on gate.ts itself, on fake time.
// Run: node --import tsx --test tests/unit/gate.test.ts
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAltmountBackend } from '../../src/backends/altmount.ts';
import { cleanNzb } from '../../src/backends/nzbCleanup.ts';
import { distributor } from '../../src/distributor/index.ts';
import { config, configData } from '../../src/config/index.ts';
import { checkWithGate, hasBigHole, letGo, prepareWithGate, streamOpened, GATE_WAIT_MS, MAX_READY, SEND_LIMIT_MS, SHOWING_OVER_MS } from '../../src/play/gate.ts';
import { enabledHealthCheckProviders } from '../../src/play/playTimeCheck.ts';
import { playEntryFromCandidates, getSessionPromise, listAsked } from '../../src/play/playEntry.ts';
import { getOrCreateStream } from '../../src/play/streamCache.ts';
import '../../src/play/streamHandler.ts'; // gives the stream cache its prepare
import { makePlayContext } from '../../src/play/playContext.ts';
import { recall, remember } from '../../src/play/sourceMemory.ts';
import { videoSending } from '../../src/play/playingFile.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { isSourceFailure, sourceFailure, type PreparedVideo } from '../../src/backends/types.ts';
import type { HealthCheckResult } from '../../src/health/types.ts';
import { bindDetailedLog, cleanLog } from '../../src/utils/appLog.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';
import { createFakeAltmount, LOGIN } from '../integration/parity/fake-altmount.mjs';
import { createFakeDistributor } from '../integration/parity/fake-gate-distributor.mjs';
import { useFakeNews } from '../integration/parity/fake-nntp.mjs';
import { captureLogs } from './capture-logs.ts';

const servers: http.Server[] = [];
const listen = async (handler: http.RequestListener) => {
  const s = http.createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r()));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const altmount = await createFakeAltmount(listen);
altmount.configure(configData);
configData.altmountBuiltIn = { ...LOGIN };
const news = await useFakeNews(configData, config);
altmount.useNews(news);
after(async () => { for (const s of servers) { s.closeAllConnections(); s.close(); } await news.close(); });

/** The Source's tag, from a piece fake AltMount's NZBs name: `<tag>-s1@fake`, `<tag>-e2-s1@fake`. */
const tagOf = (copy: { pieces: string[] }) => copy.pieces[0].replace(/(-e\d+)?-s\d+@fake$/, '');
let fake: ReturnType<typeof createFakeDistributor>;
type Check = ReturnType<typeof fake.checksOf>[0];
/** A new fake Distributor in the app's place; a copy it refuses, AltMount gives up, as it does on 430s. */
function useDistributor() {
  fake = createFakeDistributor({ onRefuse: copy => altmount.refusePieces(tagOf(copy)), onForget: copy => altmount.refusePieces(tagOf(copy), false) });
  fake.install(distributor);
  return fake;
}
afterEach(() => { fake?.remove(); });

const media = Buffer.from('synthetic video bytes');
let n = 0;
const run = Math.random().toString(36).slice(2, 8); // the Source memory outlives a test run
/** Movie Sources for a new title, in list order, each in its size too small to be the Gemini of the one above. */
function movies(...names: string[]) {
  const title = `${run}${++n}`;
  const candidates = names.map((name, i) => {
    const tag = `${title}-${name}`;
    const release = `Made_Up.Film.${tag}.2026.1080p.WEB-DL-GRP.mkv`;
    return { tag, nzbUrl: altmount.addMovie(tag, release, media, { file: `Made.Up.Film.${tag}.mkv` }), title: release, indexerName: 'Parity', size: Math.round(20e9 * 0.7 ** i) };
  });
  return { play: makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: `tt${title}` }), candidates };
}
/** A season pack of loose videos, S01E01 to S01E03. */
function pack(name: string) {
  const tag = `${run}${++n}-${name}`;
  const title = `Made.Up.Show.S01.1080p.WEB-DL-${tag}`;
  const nzbUrl = altmount.addSeries(tag, title, [1, 2, 3].map(episode => ({ season: 1, episode, media })));
  const play = (episode: number) => makePlayContext({ manifestKey: 'test', type: 'series', imdbId: `tt${tag}`, season: 1, episode, episodesInSeason: 3 });
  return { source: { tag, nzbUrl, title, indexerName: 'Parity', isSeasonPack: true }, play };
}
type Title = ReturnType<typeof movies>;

/** The Play entry's hunt, as a press waits on it. */
async function hunt({ play, candidates }: Title) {
  const settings = { ...config.play!, healthCheckIndexers: undefined } as unknown as Parameters<typeof playEntryFromCandidates>[2];
  const ended = playEntryFromCandidates(play, candidates, settings);
  const video = await getSessionPromise(play.sessionKey)!;
  return { video, ended };
}
const click = ({ play, candidates }: Title, i = 0) => getOrCreateStream(candidates[i], play, { verbose: false });

/** Wait for what another event of the play brings. */
async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!done()) { assert.ok(Date.now() < end, `never happened: ${what}`); await new Promise(r => setImmediate(r)); }
}
/** What the Distributor was asked for this copy; a copy of an earlier test may still be forgotten. */
const callsFor = (id: string) => fake.calls.filter((c: string) => c.includes(id) || c.startsWith('cancel')).map((c: string) => c.replace(` ${id}`, ''));
const idOf = (tag: string) => fake.checksOf(tag)[0].copy.id;
const steps = (logs: string, step: string) => logs.split('\n').map(parseStepLine).filter(r => r?.step === step).map(r => r as Record<string, unknown>);
const queueCalls = () => altmount.requests.filter((r: { path: string }) => r.path.startsWith('/api/queue') || r.path.startsWith('/api/auth'));
const onlyRegistered = (...tags: string[]) => until(() => [...fake.copies.values()].map(c => tagOf(c.copy)).sort().join() === [...tags].sort().join(),
  `registered are only ${tags.join(', ') || 'none'}`);

// ── Not in use ────────────────────────────────────────────────────────

test('while the Distributor is not in use a hunt goes as before: no tag, no gate line, no call to it or to AltMount\'s queue', async () => {
  const title = movies('dead', 'ok');
  for (const id of [...news.articles.keys()]) if (id.startsWith(title.candidates[0].tag)) news.articles.delete(id);
  const f = createFakeDistributor();
  f.install(distributor);
  fake = f;
  distributor.inUse = () => false;
  const before = queueCalls().length;
  const logs = await captureLogs(async () => { await (await hunt(title)).ended; });
  assert.ok(recall(title.candidates[0], title.play).dead);
  assert.equal(altmount.submitsFor(title.candidates[1].tag), 1);
  assert.deepEqual(f.calls, []);
  assert.equal(queueCalls().length, before);
  assert.deepEqual([...steps(logs, 'gate_send'), ...steps(logs, 'gate_open')], []);
});

// ── The check: today's and the gate's ─────────────────────────────────

test('a good copy plays, goes up cleaned under its tagged name, and stays registered; the copies it beat are forgotten, one still checked too', async () => {
  useDistributor();
  const title = movies('best', 'second', 'third');
  const [best, second, third] = title.candidates;
  fake.plan(third.tag, () => {});
  const uploaded = altmount.uploadNames.length;
  let video!: PreparedVideo;
  const logs = await captureLogs(async () => { const h = await hunt(title); video = h.video; await h.ended; });
  const asked = altmount.uploadNames.slice(uploaded);
  assert.equal(video.videoPath, `/movies/${best.title}/Made.Up.Film.${best.tag}.mkv`);
  assert.equal(asked.length, 1, 'one copy went up');
  assert.match(asked[0], new RegExp(`^Made\\.Up\\.Film\\.${best.tag}\\.2026\\.1080p\\.WEB-DL-GRP\\.kj-[0-9a-f]{8}$`), 'no underscore, no .mkv, the tag last');
  await onlyRegistered(best.tag);
  assert.ok(!fake.calls.some(c => c.startsWith('refuse')), 'what never went to AltMount needs no refusal');
  for (const c of [second, third]) assert.equal(recall(c, title.play).dead, undefined);
  assert.equal(altmount.queued(best.tag), 'completed', 'AltMount keeps it');
  const line = steps(logs, 'gate_send').find(l => l.title === best.title)!;
  assert.deepEqual([line.ms, line.yes, line.ok, line.ended, line.source], [10, 3, true, 'send', 'Parity']);
  assert.equal(steps(logs, 'gate_send').find(l => l.title === third.title)!.ended, 'stopped', 'its check ended with the hunt');
  const open = steps(logs, 'gate_open').find(l => l.title === best.title)!;
  assert.deepEqual([open.ms, open.yes, open.ok, open.ended], [20, 3, true, 'open']);
});

test('nothing goes to AltMount before the gate says send, however healthy today\'s check found it', async () => {
  useDistributor();
  const title = movies('waits');
  const { tag } = title.candidates[0];
  fake.plan(tag, () => {});
  const played = captureLogs(async () => { await hunt(title); });
  await until(() => news.state.asks.some((a: { id: string; answered: number | null }) => a.id.startsWith(tag) && a.answered !== null), 'today\'s check asked');
  await new Promise(r => setImmediate(r));
  assert.equal(altmount.submitsFor(tag), 0);
  fake.checksOf(tag)[0].open();
  await played;
  assert.equal(altmount.submitsFor(tag), 1);
});

test('a copy the gate finds bad is dead and never goes up; the next plays', async () => {
  useDistributor();
  const title = movies('bad', 'ok');
  const [bad, ok] = title.candidates;
  fake.plan(bad.tag, (c: Check) => c.bad());
  const logs = await captureLogs(async () => { await (await hunt(title)).ended; });
  assert.equal(altmount.submitsFor(bad.tag), 0);
  assert.equal(altmount.submitsFor(ok.tag), 1);
  assert.ok(recall(bad, title.play).dead);
  await onlyRegistered(ok.tag);
  const line = steps(logs, 'gate_send').find(l => l.title === bad.title)!;
  assert.deepEqual([line.ok, line.ended, line.reason], [false, 'bad', 'missing_430']);
  assert.equal(steps(logs, 'gate_open').some(l => l.title === bad.title), false, 'short of send it has no gate');
});

for (const why of ['slow', 'incomplete'] as const) {
  test(`a ${why} copy gives way to the next and is not marked dead`, async () => {
    useDistributor();
    const title = movies(why, 'ok');
    const [first, ok] = title.candidates;
    fake.plan(first.tag, (c: Check) => c[why]());
    await captureLogs(async () => { await (await hunt(title)).ended; });
    assert.equal(altmount.submitsFor(first.tag), 0);
    assert.equal(altmount.submitsFor(ok.tag), 1);
    assert.equal(recall(first, title.play).dead, undefined);
    await onlyRegistered(ok.tag);
  });
}

test('a copy today\'s check blocks is let go at once, without waiting for the gate', async () => {
  useDistributor();
  const title = movies('blocked');
  const { tag } = title.candidates[0];
  for (const id of [...news.articles.keys()]) if (id.startsWith(tag)) news.articles.delete(id);
  fake.plan(tag, () => {});
  await captureLogs(() => assert.rejects(click(title), isSourceFailure));
  await onlyRegistered();
});

test('a pack of loose files with a missing piece is dead for the wanted episode only, and only its pieces are asked', async () => {
  useDistributor();
  const { source, play } = pack('loose');
  fake.plan(source.tag, (c: Check) => c.bad());
  await captureLogs(() => assert.rejects(getOrCreateStream(source, play(2)), isSourceFailure));
  const { pieces, episodes } = fake.checksOf(source.tag)[0].copy;
  assert.deepEqual(pieces, [1, 2, 3].map(s => `${source.tag}-e2-s${s}@fake`));
  assert.equal(episodes, undefined, 'loose episode pack checks one episode only, not whole-season threshold');
  assert.ok(recall(source, play(2)).dead);
  assert.equal(recall(source, play(3)).dead, undefined);
});

test('an archive season pack still passes episodes to scale the gate threshold across the season', async () => {
  useDistributor();
  const tag = `${run}${++n}-archpack`;
  const title = `Made.Up.Show.S01.1080p.WEB-DL-${tag}`;
  const nzbUrl = `http://127.0.0.1/synthetic/${tag}.nzb`;
  const nzb = `<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">`
    + [1, 2, 3].map(p =>
      `<file poster="poster@fake" date="1700000000" subject="[${p}/3] - &quot;Show.S01.part0${p}.rar&quot; yEnc (1/2)">`
      + `<groups><group>alt.binaries.synthetic</group></groups><segments>`
      + `<segment bytes="750000" number="1">${tag}-p${p}-s1@fake</segment>`
      + `<segment bytes="750000" number="2">${tag}-p${p}-s2@fake</segment>`
      + `</segments></file>`,
    ).join('') + `</nzb>`;
  cacheNzbContent(nzbUrl, nzb);
  let gate: Awaited<ReturnType<typeof checkWithGate>>['gate'];
  await captureLogs(async () => {
    ({ gate } = await checkWithGate(
      { nzbUrl, title, indexerName: 'Parity', isSeasonPack: true, episodesInSeason: 3, episodePattern: 'S01E02' },
      async () => HEALTHY,
    ));
  });
  assert.ok(gate);
  assert.equal(fake.checksOf(tag)[0].copy.episodes, 3);
  await letGo(gate!, 'done');
});

test('today\'s check asks through the Distributor\'s own door while it is in use', () => {
  const direct = enabledHealthCheckProviders();
  useDistributor();
  distributor.ownDoor = real => ({ ...real, host: '127.0.0.1', port: 1191 });
  assert.deepEqual(enabledHealthCheckProviders(), direct.map(p => ({ ...p, host: '127.0.0.1', port: 1191 })));
});

// ── The prepare ───────────────────────────────────────────────────────

test('a copy that turns bad while AltMount prepares it is refused first, then cancelled, deleted and forgotten; it is dead and the next plays', async () => {
  useDistributor();
  const title = movies('turns', 'ok');
  const [turns, ok] = title.candidates;
  fake.plan(turns.tag, (c: Check) => c.send());
  altmount.slowImports(turns.tag, 60_000);
  // Today's refusal is the Distributor's own; AltMount's import is held past it, so the hunt cannot be waiting for it.
  altmount.refusePieces = () => {};
  try {
    const before = altmount.requests.length;
    const logs = await captureLogs(async () => {
      const playing = hunt(title);
      await until(() => altmount.queued(turns.tag) === 'processing', 'AltMount prepares it');
      fake.checksOf(turns.tag)[0].bad();
      await playing;
    });
    assert.equal(altmount.queued(turns.tag), 'processing', 'the next played while AltMount still had the bad one');
    assert.ok(recall(turns, title.play).dead);
    assert.equal(altmount.submitsFor(ok.tag), 1);
    const open = steps(logs, 'gate_open').find(l => l.title === turns.title)!;
    assert.deepEqual([open.ok, open.ended, open.reason], [false, 'bad', 'missing_430']);
    altmount.giveUp(turns.tag);
    await onlyRegistered(ok.tag);
    assert.equal(altmount.queued(turns.tag), undefined, 'its queue entry is gone');
    const id = idOf(turns.tag);
    assert.deepEqual(callsFor(id), ['check', 'refuse', 'forget']);
    const queue = altmount.requests.slice(before).filter((r: { path: string }) => r.path.startsWith('/api/queue')).map((r: { method: string; path: string }) => `${r.method} ${r.path.replace(/\d+/, 'N')}`);
    assert.deepEqual(queue, ['GET /api/queue', 'POST /api/queue/N/cancel', 'DELETE /api/queue/N'], 'the failed answer named no job: found by its tag');
  } finally {
    altmount.refusePieces = refusePieces;
    altmount.slowImports(turns.tag, 0);
  }
});
const refusePieces = altmount.refusePieces;

test('AltMount\'s own refusal of a copy marks it dead as before, and its queue entry goes', async () => {
  useDistributor();
  const title = movies('ok');
  const bad = { ...title.candidates[0], tag: `${title.candidates[0].tag}-rej`, title: `Rejected.${title.candidates[0].title}`, size: 40e9 };
  bad.nzbUrl = altmount.addRejected(bad.tag, bad.title);
  title.candidates.unshift(bad);
  await captureLogs(async () => { await (await hunt(title)).ended; });
  assert.ok(recall(bad, title.play).dead);
  await onlyRegistered(title.candidates[1].tag);
  assert.equal(altmount.queued(bad.tag), undefined);
});

test('a copy AltMount does not finish in time is stopped there: its job is cancelled, and deleted once its worker stopped', async () => {
  useDistributor();
  const title = movies('ok');
  const late = { ...title.candidates[0], tag: `${title.candidates[0].tag}-late`, title: `Late.${title.candidates[0].title}`, size: 40e9 };
  late.nzbUrl = altmount.addNeverReady(late.tag, late.title);
  title.candidates.unshift(late);
  await captureLogs(async () => { await (await hunt(title)).ended; });
  assert.ok(recall(late, title.play).dead);
  await onlyRegistered(title.candidates[1].tag);
  assert.equal(altmount.queued(late.tag), undefined);
});

test('an answer of AltMount\'s that says inconclusive is never the copy\'s fault', async () => {
  useDistributor();
  const title = movies('ok');
  const unsure = { ...title.candidates[0], tag: `${title.candidates[0].tag}-inc`, title: `Unsure.${title.candidates[0].title}`, size: 40e9 };
  unsure.nzbUrl = altmount.addScripted(unsure.tag, unsure.title, 500, { error: 'segment validation inconclusive' });
  title.candidates.unshift(unsure);
  await captureLogs(async () => { await (await hunt(title)).ended; });
  assert.equal(altmount.submitsFor(unsure.tag), 1);
  assert.equal(recall(unsure, title.play).dead, undefined);
  await onlyRegistered(title.candidates[1].tag);
});

test('a hunt stopped while AltMount prepares lets its copies go: refused, the job deleted, all forgotten, none dead', async () => {
  useDistributor();
  const title = movies('first', 'second');
  const [first, second] = title.candidates;
  altmount.slowImports(first.tag, 60_000);
  await captureLogs(async () => {
    const stopped = assert.rejects(hunt(title));
    await until(() => altmount.queued(first.tag) === 'processing' && fake.checksOf(second.tag).length === 1, 'AltMount prepares the first');
    listAsked('test', 'another title');
    await stopped;
    await onlyRegistered();
  });
  altmount.slowImports(first.tag, 0);
  assert.equal(altmount.queued(first.tag), undefined);
  assert.ok(fake.calls.includes(`refuse ${idOf(first.tag)}`));
  for (const c of [first, second]) assert.equal(recall(c, title.play).dead, undefined);
});

const HEALTHY: HealthCheckResult = { status: 'verified', message: 'ok', playable: true };
/** A healthy copy for the tests on fake time, its NZB cached, and its job recorded. */
async function healthyCopy(name: string) {
  const [source] = movies(name).candidates;
  cacheNzbContent(source.nzbUrl, await (await fetch(source.nzbUrl)).text());
  const { gate } = await checkWithGate(source, async () => HEALTHY);
  const backend = { async cancel(job: string) { fake.calls.push(`cancel ${job}`); } };
  const video: PreparedVideo = { nzoId: '7', videoPath: `/movies/${source.tag}.mkv`, videoSize: 1 };
  const prepare = (prepared: Promise<PreparedVideo> = Promise.resolve(video), probe = async () => {}) => prepareWithGate(gate!, backend, { source }, {
    prepare: (_stop, onJob, gateUpload) => { assert.ok(gateUpload('<nzb></nzb>', { title: source.title })); onJob('7'); return prepared; }, probe,
  });
  return { source, gate: gate!, video, prepare };
}
/** Let the promises under way go on (fake time holds no timer of theirs). */
const turns = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

test('a gate still shut 2 s after AltMount had the copy ready gives way, not dead: refused, cancelled, forgotten, never probed', async t => {
  useDistributor();
  fake.plan(run, (c: Check) => c.send());
  const { source, prepare } = await healthyCopy('shut');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let error: unknown;
  const logs = await captureLogs(async () => {
    const done = prepare(undefined, async () => { throw new Error('probed'); }).catch(err => { error = err; });
    await turns();
    t.mock.timers.tick(GATE_WAIT_MS - 1);
    await turns();
    assert.equal(error, undefined, 'it waits the whole 2 s');
    t.mock.timers.tick(1);
    await done;
    await turns();
  });
  assert.match((error as Error).message, /not open 2 s after/);
  assert.equal(isSourceFailure(error), false);
  assert.deepEqual(callsFor(idOf(source.tag)), ['check', 'refuse', 'cancel 7', 'forget']);
  const open = steps(logs, 'gate_open');
  assert.deepEqual(open.map(l => [l.ok, l.ended, l.yes]), [[false, 'timeout', 3]]);
});

test('a gate opening on the same turn as the timeout throws timeout immediately and never probes', async t => {
  useDistributor();
  fake.plan(run, (c: Check) => c.send());
  const { source, prepare } = await healthyCopy('timeout-race');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let probed = false;
  let error: unknown;
  await captureLogs(async () => {
    const done = prepare(undefined, async () => { probed = true; throw sourceFailure('probe 404'); }).catch(err => { error = err; });
    await turns();
    // Timer expires and gate resolves { ok: true } before the next microtask runs.
    t.mock.timers.tick(GATE_WAIT_MS);
    fake.checksOf(source.tag)[0].open();
    await done;
    await turns();
  });
  assert.equal(probed, false, 'must never probe a copy after timeout refused/cancelled it');
  assert.match((error as Error).message, /not open 2 s after/);
  assert.equal(isSourceFailure(error), false);
  assert.deepEqual(callsFor(idOf(source.tag)), ['check', 'refuse', 'cancel 7', 'forget']);
});

test('AltMount fails a copy whose gate is not open yet: the gate says whether it was the copy, within its 2 s', async t => {
  const failed = () => sourceFailure('AltMount could not prepare the Source (500): NZB file contains no valid files');
  const cases: [string, (c: Check) => void, { dead: boolean; says: RegExp }][] = [
    ['opens', c => c.open(), { dead: true, says: /no valid files/ }],
    ['finds a piece missing', c => c.bad(), { dead: true, says: /Gate: missing_430/ }],
    ['ends incomplete', c => c.incomplete(), { dead: false, says: /before its pieces were proved there/ }],
    ['says nothing', () => t.mock.timers.tick(GATE_WAIT_MS), { dead: false, says: /before its pieces were proved there/ }],
  ];
  for (const [name, then, { dead, says }] of cases) {
    useDistributor();
    fake.plan(run, (c: Check) => c.send());
    const { source, prepare } = await healthyCopy('failed');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let error: unknown;
    await captureLogs(async () => {
      const done = prepare(Promise.reject(failed())).catch(err => { error = err; });
      await turns();
      assert.equal(error, undefined, `${name}: the gate is asked first`);
      then(fake.checksOf(source.tag)[0]);
      await done;
      await turns();
    });
    t.mock.timers.reset();
    assert.equal(isSourceFailure(error), dead, name);
    assert.match((error as Error).message, says);
    assert.deepEqual(callsFor(idOf(source.tag)), ['check', 'refuse', 'cancel 7', 'forget'], name);
    fake.remove();
  }
});

for (const [what, answers, dead] of [
  ['was told to try again later', { unanswered: true }, false],
  ['got an answer too late', { late: true }, false],
  ['was told to try again later, but the provider lacks another piece', { unanswered: true, missing: true }, true],
  ['got an answer for every piece', {}, true],
] as const) {
  test(`AltMount fails a copy whose gate is open and ${what}: ${dead ? 'dead' : 'it gives way'}`, async () => {
    useDistributor();
    const title = movies('ok');
    const bad = { ...title.candidates[0], tag: `${title.candidates[0].tag}-rej`, title: `Rejected.${title.candidates[0].title}`, size: 40e9 };
    bad.nzbUrl = altmount.addRejected(bad.tag, bad.title);
    title.candidates.unshift(bad);
    fake.answered(bad.tag, answers);
    await captureLogs(async () => { await (await hunt(title)).ended; });
    assert.equal(recall(bad, title.play).dead !== undefined, dead);
    await onlyRegistered(title.candidates[1].tag);
    assert.equal(altmount.queued(bad.tag), undefined);
  });
}

test('a copy AltMount has ready though it was left without an answer does not play: its job goes, it is not dead, the next plays', async () => {
  useDistributor();
  const title = movies('wrongsizes', 'ok');
  const [wrong, ok] = title.candidates;
  fake.answered(wrong.tag, { unanswered: true });
  let video!: PreparedVideo;
  await captureLogs(async () => { const h = await hunt(title); video = h.video; await h.ended; });
  assert.match(video.videoPath, new RegExp(ok.tag));
  assert.equal(recall(wrong, title.play).dead, undefined);
  await onlyRegistered(ok.tag);
  assert.equal(altmount.queued(wrong.tag), undefined, 'AltMount would give it again as it is');
});

test('a copy prepared for two showings at once plays for neither when AltMount was left without an answer', async () => {
  useDistributor();
  const title = movies('shared');
  const [{ tag }] = title.candidates;
  altmount.slowImports(tag, 300);
  fake.answered(tag, { unanswered: true });
  const [source] = title.candidates;
  cacheNzbContent(source.nzbUrl, await (await fetch(source.nzbUrl)).text());
  await captureLogs(async () => {
    const other = makePlayContext({ manifestKey: 'other', type: 'movie', imdbId: `tt${tag}other` });
    const both = await Promise.allSettled([click(title), getOrCreateStream({ ...source, title: `${source.title}.too` }, other, { verbose: false })]);
    for (const r of both) assert.ok(r.status === 'rejected' && !isSourceFailure(r.reason) && /without an answer/.test(r.reason.message), String((r as any).reason));
  });
  assert.equal(fake.checksOf(tag).length, 1, 'one registration');
  altmount.slowImports(tag, 0);
  await onlyRegistered();
});

test('a copy kept as ready is shared by a later showing, whatever AltMount was not answered since', async () => {
  useDistributor();
  const title = movies('kept');
  await captureLogs(async () => { await (await hunt(title)).ended; });
  fake.answered(title.candidates[0].tag, { unanswered: true });
  const [source] = title.candidates;
  const other = makePlayContext({ manifestKey: 'other', type: 'movie', imdbId: `tt${source.tag}other` });
  await captureLogs(async () => { await getOrCreateStream({ ...source, title: `${source.title}.too` }, other, { verbose: false }); });
});

test('a program that stopped while AltMount had the copy leaves it unproven, ready or not', async () => {
  useDistributor();
  const { prepare } = await healthyCopy('restarted');
  let ready!: (v: PreparedVideo) => void;
  const done = prepare(new Promise(r => { ready = r; })).then(() => undefined, (e: Error) => e);
  await turns();
  fake.crash();
  ready({ nzoId: '7', videoPath: '/movies/restarted.mkv', videoSize: 1 });
  const err = await done;
  assert.match(err!.message, /Distributor stopped/);
  assert.equal(isSourceFailure(err), false);
});

test('gate_wait_sec setting changes the gate wait duration and timeout message', async t => {
  useDistributor();
  fake.plan(run, (c: Check) => c.send());
  const prevSettings = configData.distributor?.settings;
  configData.distributor = { ...configData.distributor, settings: { ...prevSettings, gate_wait_sec: 5 } };
  try {
    const { source, prepare } = await healthyCopy('custom-wait');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let error: unknown;
    await captureLogs(async () => {
      const done = prepare(undefined, async () => { throw new Error('probed'); }).catch(err => { error = err; });
      await turns();
      t.mock.timers.tick(GATE_WAIT_MS);
      await turns();
      assert.equal(error, undefined, 'still waiting past default 2 s');
      t.mock.timers.tick(5_000 - GATE_WAIT_MS - 1);
      await turns();
      assert.equal(error, undefined, 'waits the full 5 s');
      t.mock.timers.tick(1);
      await done;
      await turns();
    });
    assert.match((error as Error).message, /not open 5 s after/);
    assert.equal(isSourceFailure(error), false);
    assert.deepEqual(callsFor(idOf(source.tag)), ['check', 'refuse', 'cancel 7', 'forget']);
  } finally {
    if (configData.distributor) configData.distributor.settings = prevSettings;
  }
});

test('a gate that opens within the 2 s plays the copy, its first byte read only then', async t => {
  useDistributor();
  fake.plan(run, (c: Check) => c.send());
  const { source, video, prepare } = await healthyCopy('late');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let probed = false;
  const played = prepare(undefined, async () => { probed = true; });
  await turns();
  t.mock.timers.tick(GATE_WAIT_MS - 1);
  await turns();
  assert.equal(probed, false);
  await captureLogs(async () => { fake.checksOf(source.tag)[0].open(); assert.equal(await played, video); });
  assert.equal(probed, true);
  assert.deepEqual(callsFor(idOf(source.tag)), ['check']);
});

test('a copy whose gate shut while it waited its turn never goes up', async () => {
  useDistributor();
  fake.plan(run, (c: Check) => c.send());
  const { source, prepare } = await healthyCopy('waited');
  await captureLogs(async () => {
    fake.checksOf(source.tag)[0].bad();
    await turns();
    let asked = false;
    await assert.rejects(prepare(new Promise(() => { asked = true; })), isSourceFailure);
    assert.equal(asked, true); // the promise above is made before the call
    await turns();
  });
  assert.equal(fake.calls.some(c => c.startsWith('cancel') || c.startsWith('refuse')), false, 'nothing went to AltMount');
  assert.equal(fake.copies.size, 0);
});

test('a check that never answers holds a play up for 30 s at most, and the copy is not dead', async t => {
  useDistributor();
  const [source] = movies('silent').candidates;
  cacheNzbContent(source.nzbUrl, await (await fetch(source.nzbUrl)).text());
  fake.plan(source.tag, () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await captureLogs(async () => {
    const answer = checkWithGate(source, async () => HEALTHY);
    await turns();
    t.mock.timers.tick(SEND_LIMIT_MS);
    assert.equal((await answer).result.status, 'error');
    await turns();
  });
  assert.equal(fake.copies.size, 0);
});

// ── The program restarts ──────────────────────────────────────────────

test('a check the program\'s restart stopped is asked again, once: the copy plays', async () => {
  useDistributor();
  const title = movies('again');
  const { tag } = title.candidates[0];
  fake.plan(tag, (c: Check) => { if (c.asked === 1) c.end('stopped', 'distributor_stopped'); else c.open(); });
  await captureLogs(async () => { await (await hunt(title)).ended; });
  assert.deepEqual(fake.checksOf(tag).map(c => c.copy.id), [idOf(tag), idOf(tag)], 'the same copy');
  assert.equal(altmount.submitsFor(tag), 1);
  await onlyRegistered(tag);
});

test('today\'s check, which the restart broke too, is run again when the program is back', async () => {
  useDistributor();
  const title = movies('both');
  const { tag } = title.candidates[0];
  fake.down = true;
  distributor.ownDoor = real => (fake.down ? { ...real, id: `${real.id}-down`, port: 1 } : real);
  distributor.configure = async () => { fake.down = false; return ''; };
  const logs = await captureLogs(() => click(title));
  assert.deepEqual(steps(logs, 'play_check').map(l => l.status), ['error', 'verified']);
  assert.equal(altmount.submitsFor(tag), 1);
});

test('stopped a second time it gives way, not dead', async () => {
  useDistributor();
  const title = movies('twice', 'ok');
  const [twice, ok] = title.candidates;
  fake.plan(twice.tag, (c: Check) => c.end('stopped', 'distributor_stopped'));
  await captureLogs(async () => { await (await hunt(title)).ended; });
  assert.equal(fake.checksOf(twice.tag).length, 2);
  assert.equal(recall(twice, title.play).dead, undefined);
  await onlyRegistered(ok.tag);
});

for (const when of ['under its check', 'after its gate opened'] as const) {
  test(`what AltMount fails because the program stopped ${when} is not the copy's fault`, async () => {
    useDistributor();
    const title = movies('down', 'ok');
    const [down, ok] = title.candidates;
    if (when === 'under its check') fake.plan(down.tag, (c: Check) => c.send());
    altmount.slowImports(down.tag, 60_000);
    altmount.slowImports(ok.tag, 300);
    await captureLogs(async () => {
      const playing = hunt(title);
      await until(() => altmount.queued(down.tag) === 'processing' && fake.checksOf(ok.tag).length === 1, 'AltMount prepares the first');
      await turns();
      fake.down = true;
      if (when === 'under its check') { fake.down = false; fake.checksOf(down.tag)[0].end('stopped', 'distributor_stopped'); await turns(); }
      altmount.giveUp(down.tag);
      await until(() => altmount.queued(down.tag) !== 'processing', 'AltMount fails it');
      await until(() => altmount.queued(ok.tag) === 'processing', 'AltMount prepares the next');
      fake.down = false;
      await playing;
    });
    altmount.slowImports(down.tag, 0);
    assert.equal(recall(down, title.play).dead, undefined);
    assert.equal(altmount.submitsFor(ok.tag), 1, 'the next plays');
  });
}

test('a fast crash and restart after the gate opened does not mark a good copy dead when AltMount or probe fails', async () => {
  useDistributor();
  const title = movies('fastrestart', 'ok');
  const [down, ok] = title.candidates;
  altmount.slowImports(down.tag, 60_000);
  await captureLogs(async () => {
    const playing = hunt(title);
    await until(() => altmount.queued(down.tag) === 'processing' && fake.checksOf(ok.tag).length === 1, 'AltMount prepares the first');
    await turns();
    // Gate already resolved { ok: true }; child crashed and restarted immediately (down stays false).
    fake.crash();
    assert.equal(fake.down, false);
    altmount.giveUp(down.tag);
    await until(() => altmount.queued(down.tag) !== 'processing', 'AltMount fails it');
    await playing;
  });
  altmount.slowImports(down.tag, 0);
  assert.equal(recall(down, title.play).dead, undefined);
  assert.equal(altmount.submitsFor(ok.tag), 1, 'the next plays');

  const { prepare } = await healthyCopy('fastrestart-probe');
  fake.crash();
  let err: unknown;
  await captureLogs(async () => {
    err = await prepare(undefined, async () => { throw sourceFailure('probe 500'); }).catch(e => e);
  });
  assert.equal(isSourceFailure(err), false, 'probe sourceFailure after fast restart does not mark good copy dead');
  assert.match((err as Error).message, /Distributor stopped/);
});

// ── One copy in two plays ─────────────────────────────────────────────

test('a click on the copy the Ambush prepares shares it: the Ambush\'s end neither refuses nor deletes it', async () => {
  useDistributor();
  const title = movies('shared');
  const { tag } = title.candidates[0];
  altmount.slowImports(tag, 60_000);
  let video!: PreparedVideo;
  await captureLogs(async () => {
    const head = assert.rejects(hunt(title));
    await until(() => altmount.queued(tag) === 'processing', 'the Ambush prepares it');
    const clicked = click(title);
    await until(() => altmount.submitsFor(tag) === 2, 'the click uploads it too');
    listAsked('test', 'another title');
    await head;
    await turns();
    assert.equal(altmount.queued(tag), 'processing', 'AltMount goes on with it');
    altmount.finishImport(tag);
    video = await clicked;
  });
  altmount.slowImports(tag, 0);
  assert.ok(video.videoPath.includes(tag));
  assert.deepEqual(callsFor(idOf(tag)), ['check'], 'one check for both, no refusal');
  await onlyRegistered(tag);
});

test('a copy let go and wanted again goes up only once AltMount gave the first upload up', async () => {
  useDistributor();
  const title = movies('back');
  const { tag } = title.candidates[0];
  altmount.slowImports(tag, 60_000);
  altmount.refusePieces = () => {}; // AltMount takes its time
  try {
    await captureLogs(async () => {
      const head = assert.rejects(hunt(title));
      await until(() => altmount.queued(tag) === 'processing', 'AltMount prepares it');
      listAsked('test', 'another title');
      await head;
      const clicked = click(title);
      for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
      assert.equal(fake.checksOf(tag).length, 1, 'registered anew it would no longer be refused');
      altmount.slowImports(tag, 0);
      altmount.giveUp(tag);
      await clicked;
    });
  } finally {
    altmount.refusePieces = refusePieces;
  }
  assert.equal(recall(title.candidates[0], title.play).dead, undefined);
  const [first, second] = fake.checksOf(tag).map(c => c.copy.id);
  assert.ok(fake.calls.indexOf(`forget ${first}`) < fake.calls.indexOf(`check ${second}`));
  assert.equal(altmount.queued(tag), 'completed');
});

// ── A Ambush per Device profile ───────────────────────────────────

/** The title asked through a Device profile's own link (its manifest key). */
const onProfile = (title: Title, manifestKey: string): Title =>
  ({ ...title, play: makePlayContext({ manifestKey, type: 'movie', imdbId: title.play.imdbId }) });

for (const which of ['another title', 'the same title'] as const) {
  test(`a list on another Device profile, for ${which}, leaves a Ambush running to its video`, async () => {
    useDistributor();
    const laptop = onProfile(movies('laptop'), 'laptop');
    const { tag } = laptop.candidates[0];
    const tv = onProfile(which === 'the same title' ? laptop : movies('tv'), 'tv');
    altmount.slowImports(tag, 60_000);
    let video!: PreparedVideo;
    await captureLogs(async () => {
      const head = hunt(laptop);
      await until(() => altmount.queued(tag) === 'processing', 'the laptop\'s Ambush prepares it');
      listAsked('tv', tv.play.sessionKey);
      await turns();
      altmount.finishImport(tag);
      const h = await head;
      video = h.video;
      await h.ended;
    });
    altmount.slowImports(tag, 0);
    assert.ok(video.videoPath.includes(tag), 'the laptop\'s video arrived');
    assert.ok(!fake.calls.includes(`refuse ${idOf(tag)}`), 'its copy was never let go');
  });
}

test('a new list on the same Device profile still stops its earlier unfinished Ambush, while another profile\'s goes on', async () => {
  useDistributor();
  const laptop = onProfile(movies('laptop-first'), 'laptop');
  const tv = onProfile(movies('tv-own'), 'tv');
  const [a, b] = [laptop.candidates[0].tag, tv.candidates[0].tag];
  for (const tag of [a, b]) altmount.slowImports(tag, 60_000);
  let video!: PreparedVideo;
  await captureLogs(async () => {
    const stopped = assert.rejects(hunt(laptop));
    const going = hunt(tv);
    await until(() => altmount.queued(a) === 'processing' && altmount.queued(b) === 'processing', 'both Ambushs prepare');
    listAsked('laptop', onProfile(movies('laptop-next'), 'laptop').play.sessionKey);
    await stopped;
    altmount.finishImport(b);
    const h = await going;
    video = h.video;
    await h.ended;
  });
  for (const tag of [a, b]) altmount.slowImports(tag, 0);
  assert.ok(fake.calls.includes(`refuse ${idOf(a)}`), 'the laptop\'s earlier copy was let go');
  assert.ok(video.videoPath.includes(b), 'the TV\'s video arrived');
});

// ── A ready copy ──────────────────────────────────────────────────────

test('a copy remembered as ready plays at once with no new check, registered or not', async () => {
  useDistributor();
  const title = movies('replay');
  const { tag } = title.candidates[0];
  await captureLogs(async () => {
    const first = await click(title);
    assert.deepEqual(await click(title), first);
    fake.remove();
    useDistributor(); // Codename: Kaiju started again: nothing is registered
    assert.deepEqual(await click(title), first);
    videoSending('/movies/unknown.mkv')();
  });
  assert.equal(altmount.submitsFor(tag), 1);
  assert.deepEqual(fake.checks, []);
});

test('only the last ready copies stay registered, one that plays always', async () => {
  useDistributor();
  const titles = Array.from({ length: MAX_READY + 2 }, (_, i) => movies(`kept${i}`));
  let end!: () => void;
  await captureLogs(async () => {
    for (const [i, title] of titles.entries()) {
      const { videoPath } = await click(title);
      if (i === 0) end = videoSending(videoPath);
    }
  });
  const tags = titles.map(t => t.candidates[0].tag);
  await onlyRegistered(tags[0], ...tags.slice(-(MAX_READY - 1)));
  end();
});

test('a clicked bad pack that is one archive is dead for every episode, also after an episode of it played', async () => {
  useDistributor();
  const [source] = movies('rarpack').candidates.map(c => ({ ...c, isSeasonPack: true }));
  const play = (episode: number) => makePlayContext({ manifestKey: 'test', type: 'series', imdbId: `tt${source.tag}`, season: 1, episode, episodesInSeason: 3 });
  remember({ source, play: play(1), ready: { nzoId: '1', videoPath: '/gone.mkv', videoSize: 1 } });
  fake.plan(source.tag, (c: Check) => c.bad());
  await captureLogs(() => assert.rejects(getOrCreateStream(source, play(2)), isSourceFailure));
  assert.ok(recall(source, play(3)).dead);
});

// ── Playing ───────────────────────────────────────────────────────────

test('a copy is playing while any of its streams is open', async () => {
  useDistributor();
  const title = movies('plays');
  const { tag } = title.candidates[0];
  await captureLogs(async () => {
    const { videoPath } = await click(title);
    const ends = [videoSending(videoPath), videoSending(videoPath)];
    await turns();
    assert.equal(fake.copies.get(idOf(tag))!.playing, true);
    ends[0]();
    ends[0]();
    await turns();
    assert.equal(fake.copies.get(idOf(tag))!.playing, true);
    ends[1]();
    await turns();
  });
  assert.deepEqual(callsFor(idOf(tag)), ['check', 'playing true', 'playing false']);
});

test('a big hole marks the copy dead once its showing is over, not at a seek or a pause', async t => {
  useDistributor();
  const { source, video, prepare } = await healthyCopy('hole');
  await captureLogs(async () => {
    await prepare();
    remember({ source, ready: video });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const id = idOf(source.tag);
    const end = streamOpened(video.videoPath);
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 5, of: 100 });
    fake.notice({ type: 'big_hole', copy: 'another', missing: 9, at: 5, of: 100 });
    fake.notice({ type: 'big_hole', copy: id, missing: 9, at: 50, of: 100 });
    end();
    t.mock.timers.tick(SHOWING_OVER_MS - 1);
    const resumed = streamOpened(video.videoPath);
    t.mock.timers.tick(SHOWING_OVER_MS);
    assert.equal(recall(source).dead, undefined, 'it plays');
    // Another play does not begin with it meanwhile, and does not mark it either.
    const other = await checkWithGate(source, async () => HEALTHY);
    assert.deepEqual([other.result.status, other.gate], ['error', undefined]);
    resumed();
    t.mock.timers.tick(SHOWING_OVER_MS - 1);
    assert.equal(recall(source).dead, undefined);
    assert.equal(hasBigHole(video.videoPath), false);
    t.mock.timers.tick(1);
    assert.ok(recall(source).dead);
    assert.equal(recall(source).ready, undefined);
    assert.equal(hasBigHole(video.videoPath), true, 'a session that remembers the video plays it no more');
    await turns();
  });
  assert.equal(fake.copies.size, 0);
  assert.equal(fake.listeners.size, 0);
});

test('a small hole leaves the copy alive after its showing', async t => {
  useDistributor();
  const { source, video, prepare } = await healthyCopy('small');
  await captureLogs(async () => {
    await prepare();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const end = streamOpened(video.videoPath);
    fake.notice({ type: 'hole', copy: idOf(source.tag), missing: 1, at: 5, of: 100 });
    end();
    t.mock.timers.tick(SHOWING_OVER_MS);
  });
  assert.equal(recall(source).dead, undefined);
  assert.equal(fake.copies.size, 1);
});

// ── The holes check ahead finds, in the log ───────────────────────────

/** A ready copy that plays, and the log of what `during` does: its id, its Source, and the end of its stream. */
async function holesOf(name: string, during: (copy: { id: string; end: () => void }) => void | Promise<void>) {
  const { source, video, prepare } = await healthyCopy(name);
  const id = idOf(source.tag);
  const logs = await captureLogs(async () => {
    await prepare();
    await during({ id, end: streamOpened(video.videoPath) });
  });
  return { source, video, logs, holes: steps(logs, 'check_ahead_hole') };
}
/** A hole's line without its time. */
const holeLine = ({ t: _t, ...line }: Record<string, unknown>) => line;

test('a small hole is logged with its counts, and its Source is not marked dead once the showing ends', async t => {
  useDistributor();
  const { source, video, logs, holes } = await holesOf('smalllog', ({ id, end }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 5, of: 100 });
    end();
    t.mock.timers.tick(SHOWING_OVER_MS);
  });
  assert.deepEqual(holes.map(holeLine), [{
    step: 'check_ahead_hole', source: 'Parity', ms: 0, ok: true, title: source.title, result: 'hole', missing: 1, at: 5, of: 100,
  }]);
  const line = logs.split('\n').find(l => l.includes('check_ahead_hole'))!;
  assert.ok(line.startsWith('[KAIJU-STEP] '));
  assert.doesNotMatch(line, /:\/\/|@fake/, 'no address and no piece of the copy');
  assert.equal(line.includes(idOf(source.tag)), false, 'nor its id');
  assert.equal(recall(source).dead, undefined);
  assert.equal(hasBigHole(video.videoPath), false);
  assert.equal(fake.copies.size, 1, 'it stays registered');
});

test('a big hole is logged as not ok at once, and its Source is marked dead only once the showing ends', async t => {
  useDistributor();
  const { source, video, holes } = await holesOf('biglog', async ({ id, end }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 50, of: 100 });
    fake.notice({ type: 'big_hole', copy: id, missing: 5, at: 50, of: 100 });
    end();
    t.mock.timers.tick(SHOWING_OVER_MS - 1);
    assert.equal(hasBigHole(`/movies/${tagOf(fake.copies.get(id)!.copy)}.mkv`), false, 'not before its showing is over');
    t.mock.timers.tick(1);
    await turns();
  });
  assert.deepEqual(holes.map(l => [l.result, l.ok, l.missing, l.at, l.of]), [['hole', true, 1, 50, 100], ['big_hole', false, 5, 50, 100]]);
  assert.ok(recall(source).dead);
  assert.equal(hasBigHole(video.videoPath), true);
});

test('with Field Notes off a hole\'s line keeps its indexer, its result and its counts, and loses its title', async () => {
  useDistributor();
  const { source, logs } = await holesOf('fieldnotes', ({ id, end }) => {
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 5, of: 100 });
    fake.notice({ type: 'big_hole', copy: id, missing: 9, at: 40, of: 100 });
    end();
  });
  bindDetailedLog(() => false);
  try {
    const written = cleanLog(logs);
    const kept = steps(written, 'check_ahead_hole').map(holeLine);
    assert.deepEqual(kept, [
      { step: 'check_ahead_hole', source: 'Parity', ms: 0, ok: true, result: 'hole', missing: 1, at: 5, of: 100 },
      { step: 'check_ahead_hole', source: 'Parity', ms: 0, ok: false, result: 'big_hole', missing: 9, at: 40, of: 100 },
    ]);
    assert.equal(written.split('\n').some(l => l.includes('check_ahead_hole') && l.includes(source.title)), false);
  } finally {
    bindDetailedLog(() => true);
  }
});

test('a hole told again is logged once, another hole of the copy is logged too, and another copy\'s is not', async () => {
  useDistributor();
  const { holes } = await holesOf('again', ({ id, end }) => {
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 20, of: 100 });
    const big = { type: 'big_hole', copy: id, missing: 5, at: 20, of: 100 };
    fake.notice(big);
    fake.notice({ ...big }); // the notices were asked for again: the last big hole comes first
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 20, of: 100 }); // a resumed showing looks from the start again
    fake.notice({ type: 'hole', copy: 'another', missing: 1, at: 30, of: 100 });
    fake.notice({ type: 'big_hole', copy: 'another', missing: 9, at: 30, of: 100 });
    fake.notice({ type: 'hole', copy: id, missing: 6, at: 60, of: 100 });
    end();
  });
  assert.deepEqual(holes.map(l => [l.result, l.at]), [['hole', 20], ['big_hole', 20], ['hole', 60]]);
});

test('a hole at the first piece, of one piece, or at the last piece is logged as it is, and one of a copy with no pieces is not', async () => {
  useDistributor();
  const { holes } = await holesOf('edges', ({ id, end }) => {
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 0, of: 100 });
    fake.notice({ type: 'hole', copy: id, missing: 2, at: 99, of: 100 });
    fake.notice({ type: 'hole', copy: id, missing: 0, at: 0, of: 0 });
    fake.notice({ type: 'hole', copy: id, missing: 1, at: 1, of: 0 });
    end();
  });
  assert.deepEqual(holes.map(l => [l.missing, l.at, l.of]), [[1, 0, 100], [2, 99, 100]]);
});

test('letting a copy go twice, or once it is ready, does nothing more', async () => {
  useDistributor();
  const { source, gate, prepare } = await healthyCopy('once');
  await captureLogs(async () => {
    await prepare();
    await letGo(gate, 'late');
  });
  assert.deepEqual(callsFor(idOf(source.tag)), ['check']);
});

test('a duplicate-segment NZB sends deduplicated pieces and firstPieces to the Distributor and a deduplicated NZB to AltMount via gateUpload', async () => {
  useDistributor();
  const xmen = readFileSync(
    new URL('../fixtures/nzbs/segments-listed-twice-framestor.nzb', import.meta.url),
    'utf8',
  );
  const singlePosting = xmen
    .split('\n')
    .filter(line => !line.includes('.2@fixture'))
    .join('\n');
  const title = 'X-Men.Days.of.Future.Past.2014.UHD.BluRay.2160p.DTS-HD.MA.7.1.HEVC.REMUX-FraMeSToR';
  const expectedCleaned = cleanNzb(singlePosting, { title });
  const tag = `${run}${++n}-dup`;
  const nzbUrl = `http://indexer.invalid/${tag}.nzb`;
  cacheNzbContent(nzbUrl, xmen);

  let uploadedNzb = '';
  const uploadUrl = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const m = /boundary=([^\s;]+)/i.exec(req.headers['content-type'] ?? '');
      assert.ok(m, 'expected multipart boundary');
      const filePart = Buffer.concat(chunks).toString('utf8').split(`--${m[1]}`).find(p => p.includes('name="file"'));
      assert.ok(filePart, 'expected multipart "file" field');
      uploadedNzb = filePart.slice(filePart.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        _queue_item_id: 77,
        _queue_status: 'completed',
        streams: [{ url: `/api/files/stream?path=/movies/${tag}.mkv` }],
      }));
    });
  });

  const source = { nzbUrl, title, indexerName: 'Parity' };
  const backend = createAltmountBackend({ url: uploadUrl, apiKey: 'test-key' });
  let reCleanedNzb = '';
  await captureLogs(async () => {
    const { gate } = await checkWithGate(source, async () => HEALTHY);
    assert.ok(gate);
    const registered = fake.checks.at(-1)!.copy;
    assert.equal(registered.pieces.length, 15);
    assert.ok(registered.pieces.every((id: string) => !id.includes('.2@fixture')));
    assert.deepEqual(registered.pieces, expectedCleaned.pieces);
    assert.deepEqual(registered.firstPieces, [
      'f2-1@fixture',
      'f2-2@fixture',
      'f3-1@fixture',
      'f4-1@fixture',
      'f4-261@fixture',
    ]);

    await prepareWithGate(gate, backend, { source }, {
      prepare: (stop, onJob, gateUpload) => {
        const reCleaned = gateUpload(xmen.replace('newznab 0.2.3p', 'unscrambled'), { title });
        assert.ok(reCleaned);
        reCleanedNzb = reCleaned.nzb;
        return backend.prepare(source, { stop, onJob, gateUpload });
      },
      probe: async () => {},
    });
  });

  assert.equal(uploadedNzb.includes('.2@fixture'), false);
  assert.equal(uploadedNzb.includes('.par2'), false);
  assert.equal(uploadedNzb, expectedCleaned.nzb);
  assert.equal(reCleanedNzb.includes('.2@fixture'), false);
  assert.equal(reCleanedNzb.includes('.par2'), false);
});
