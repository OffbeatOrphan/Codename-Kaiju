// A play with the Yamata Reactor as the Backend, from a press to its video: the Reactor's own prepare is the
// Play-time check, and a Source nothing checked is never handed over.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/kaiju-play.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';
import { badSource, standInReactor, until, type PrepareAnswer } from './stand-in-reactor.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('I', 'Other'); // the stand-in indexers here are on loopback: indexers added at a local address

redirectConfigDir('ck-kaiju-play-');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { SHOWING_OVER_MS } = await import('../../src/backends/kaiju.ts');
const { config, configData } = await import('../../src/config/index.ts');
const { prepareStream } = await import('../../src/play/streamHandler.ts');
const { claimSession, getSessionPromise, headStart, playEntryFromCandidates } = await import('../../src/play/playEntry.ts');
const { makePlayContext } = await import('../../src/play/playContext.ts');
const { recall, forgetDeadSources } = await import('../../src/play/sourceMemory.ts');
const { getOrCreateStream, setPrepareFn } = await import('../../src/play/streamCache.ts');
const { testProviderLogin } = await import('../../src/setup/providerLogin.ts');
const { hasBigHole, videoSending } = await import('../../src/play/playingFile.ts');
const { parseStepLine } = await import('../../src/utils/stepTiming.ts');

configData.healthChecks = { providers: [{ id: 'p', name: 'P', host: '127.0.0.1', port: 9, useTLS: false, username: 'u', password: 'p', enabled: true, type: 'pool', connections: 10 }] } as typeof configData.healthChecks;

const indexer = http.createServer((req, res) => {
  res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${req.url?.slice(1)}@x</segment></segments></file></nzb>`);
});
await new Promise<void>(done => indexer.listen(0, '127.0.0.1', done));
const nzbUrl = (id: string) => `http://127.0.0.1:${(indexer.address() as AddressInfo).port}/${id}.nzb`;

const answers = new Map<string, PrepareAnswer>();
/** Answers that come only once the test gives them. */
const held = new Map<string, Promise<PrepareAnswer>>();
const reactor = await standInReactor(asked => held.get(asked.release.title) ?? answers.get(asked.release.title) ?? {});
const backend = createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] });
setKaijuBackendForTests(backend);
/** The videos a notice came for, heard as the app hears them. */
const holesSeen = new Set<string>();
backend.onNotice(n => { holesSeen.add(n.copy); });
after(() => { reactor.close(); indexer.close(); });

const film = (title: string, answer: PrepareAnswer = {}) => { answers.set(title, answer); return { nzbUrl: nzbUrl(title), title, indexerName: 'I' }; };
const preparesOf = (title: string) => reactor.prepares.filter(p => p.release.title === title);
const steps = (logs: string, step: string) => logs.split('\n').map(parseStepLine).filter(r => r?.step === step).map(r => r as Record<string, unknown>);

test('a Backend with no check of its own is never handed a Source, clicked or by the Play entry, and none is marked dead', async () => {
  const clicked = film('Unchecked.Click.2024');
  const entry = film('Unchecked.Entry.2024');
  const play = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: 'tt9000009' });
  setKaijuBackendForTests({ ...backend, check: undefined } as unknown as typeof backend);
  try {
    await captureLogs(async () => {
      await assert.rejects(prepareStream(clicked), /could not check the Source: the Backend makes no Play-time check/);
      const ended = playEntryFromCandidates(play, [{ ...entry, size: 1000 }] as Parameters<typeof playEntryFromCandidates>[1], config.play as unknown as Parameters<typeof playEntryFromCandidates>[2]);
      await assert.rejects(getSessionPromise(play.sessionKey)!, /All candidates exhausted/);
      await ended;
    });
  } finally {
    setKaijuBackendForTests(backend);
  }
  assert.deepEqual([...preparesOf(clicked.title), ...preparesOf(entry.title)], []);
  assert.deepEqual([recall(clicked).dead, recall(entry, play).dead], [undefined, undefined]);
});

test('a clicked Source plays: the Reactor\'s prepare is its check, and the hand-off finds it made', async () => {
  const source = film('Clicked.Film.2024', { archiveKind: 'rar5' });
  let video: Awaited<ReturnType<typeof prepareStream>> | undefined;
  const logs = await captureLogs(async () => { video = await prepareStream(source); });
  assert.match(video!.videoPath, /^f-/);
  assert.deepEqual(preparesOf(source.title).map(p => p.libraryHit), [false, true]);
  const checks = steps(logs, 'play_check');
  assert.equal(checks.length, 1);
  assert.deepEqual([checks[0].ok, checks[0].status, checks[0].archive_kind, checks[0].gate_ms], [true, 'verified_stored', 'rar5', 20], 'the check\'s line has the numbers of the real work');
  const waits = steps(logs, 'import_wait');
  assert.equal(waits.length, 1, 'one import_wait line a play');
  assert.deepEqual([waits[0].archive_kind, waits[0].library_hit, waits[0].gate_ms], ['rar5', true, undefined]);
});

test('a Source the Reactor calls bad is dead, how far is the Reactor\'s word, and one it could not judge is not', async () => {
  const failure = (source: ReturnType<typeof film>) => prepareStream(source).then(() => assert.fail('it played'), (e: Error & { isBadSource?: boolean; isEpisodeSpecific?: boolean }) => e);
  const dead = await failure(film('Dead.Film.2024', badSource('missing_articles')));
  assert.deepEqual([dead.isBadSource, dead.isEpisodeSpecific], [true, false]);
  const episode = await failure(film('Pack.S01', badSource('no_episode', { episodeOnly: true })));
  assert.deepEqual([episode.isBadSource, episode.isEpisodeSpecific], [true, true]);
  const alone = await failure(film('Holed.Film.2024', badSource('nzb_hole', { sourceOnly: true, hole: { file: 'a.r03' } })));
  assert.equal(alone.name, 'SourceOnlyError', 'one indexer\'s NZB alone');
  const busy = await failure(film('Busy.Film.2024', { status: 503, body: { error: 'busy', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'busy' } }));
  assert.notEqual(busy.isBadSource, true);
});

test('a press of the Play entry plays, and the checks it no longer needs stop in the Reactor', async () => {
  const dead = film('Entry.Dead.2024', badSource('missing_articles'));
  const good = film('Entry.Good.2024', { durationSec: 6000 });
  const slow = film('Entry.Slow.2024', 'never');
  const play = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: 'tt9000001' });
  const logs = await captureLogs(async () => {
    const settings = { ...(config.play as unknown as Parameters<typeof playEntryFromCandidates>[2]), candidateCount: 3 };
    const ended = playEntryFromCandidates(play, [dead, good, slow].map(s => ({ ...s, size: 1000 })) as Parameters<typeof playEntryFromCandidates>[1], settings);
    const video = await getSessionPromise(play.sessionKey)!;
    await ended;
    assert.equal(video.offered?.[0], 'Entry.Good.2024.mkv');
    await until(() => reactor.cancelled.length > 0, 'the check still under way is stopped');
  });
  assert.deepEqual(reactor.cancelled, preparesOf(slow.title).map(p => p.jobId));
  assert.equal(steps(logs, 'play_check').some(s => s.title === slow.title), false, 'a check that was stopped answered nothing: no line');
  assert.ok(recall(dead, play).dead);
  assert.equal(recall(slow, play).dead, undefined);
});

const lanesOf = (title: string) => preparesOf(title).map(p => p.lane);
const oneAtATime = { ...(config.play as unknown as Parameters<typeof playEntryFromCandidates>[2]), candidateCount: 1 };
type Candidates = Parameters<typeof playEntryFromCandidates>[1];

test('a Head start says that nobody waits, for its check and its hand-off; a clicked Source and a hunt a press began say that a viewer does', async () => {
  const early = film('Lane.Early.2024', { durationSec: 6000 });
  const clicked = film('Lane.Clicked.2024');
  const pressed = film('Lane.Pressed.2024', { durationSec: 6000 });
  const listed = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: 'tt9000021' });
  const onPress = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: 'tt9000022' });
  await captureLogs(async () => {
    headStart(listed, [{ ...early, size: 1000 }] as Candidates, oneAtATime);
    await getSessionPromise(listed.sessionKey)!;
    await prepareStream(clicked);
    const ended = playEntryFromCandidates(onPress, [{ ...pressed, size: 1000 }] as Candidates, oneAtATime);
    claimSession(onPress.sessionKey);
    await getSessionPromise(onPress.sessionKey)!;
    await ended;
  });
  assert.deepEqual(lanesOf(early.title), ['background', 'background']);
  assert.deepEqual(lanesOf(clicked.title), ['blocking', 'blocking']);
  assert.deepEqual(lanesOf(pressed.title), ['blocking', 'blocking']);
  assert.deepEqual(reactor.raised, [], 'nothing was under way at a press');
});

test('a press on a Head start raises the check under way, once, and what comes after it is asked for as a viewer\'s', async () => {
  let answer!: (a: PrepareAnswer) => void;
  const first = film('Raised.First.2024');
  const next = film('Raised.Next.2024', { durationSec: 6000 });
  held.set(first.title, new Promise<PrepareAnswer>(done => { answer = done; }));
  const play = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: 'tt9000023' });
  await captureLogs(async () => {
    headStart(play, [first, next].map(s => ({ ...s, size: 1000 })) as Candidates, oneAtATime);
    await until(() => preparesOf(first.title).length > 0, 'the Head start checks its first Source');
    claimSession(play.sessionKey);
    claimSession(play.sessionKey);
    await until(() => reactor.raised.length > 0, 'the check is raised');
    answer(badSource('missing_articles'));
    await getSessionPromise(play.sessionKey)!;
  });
  assert.deepEqual(reactor.raised, preparesOf(first.title).map(p => p.jobId));
  assert.deepEqual(lanesOf(first.title), ['background'], 'it is not begun again');
  assert.deepEqual(lanesOf(next.title), ['blocking', 'blocking']);
});

test('after a blocked check, the Play entry tries a different release before a same-name .mkv re-upload', async () => {
  const dead = film('Repeat.Film.2024.2160p-GRP', badSource('missing_articles'));
  const reup = film('Repeat.Film.2024.2160p-GRP.mkv', { durationSec: 6000 });
  const other = film('Repeat.Film.2024.2160p-OTHER', { durationSec: 6000 });
  const play = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: 'tt9000010' });
  const logs = await captureLogs(async () => {
    const settings = { ...(config.play as unknown as Parameters<typeof playEntryFromCandidates>[2]), candidateCount: 1 };
    const ended = playEntryFromCandidates(play, [dead, reup, other].map(s => ({ ...s, size: 1000 })) as Parameters<typeof playEntryFromCandidates>[1], settings);
    const video = await getSessionPromise(play.sessionKey)!;
    await ended;
    assert.equal(video.sourceTitle, other.title);
  });
  assert.deepEqual(steps(logs, 'play_check').map(s => s.title), [dead.title, other.title]);
  assert.equal(preparesOf(reup.title).length, 0);
});

test('a big hole the Reactor finds marks the Source dead once its showing is over; each hole is logged once', async t => {
  const source = film('Big.Hole.2024');
  let path = '';
  const logs = await captureLogs(async () => {
    path = (await getOrCreateStream(source, undefined, { verbose: false })).videoPath;
    assert.ok(recall(source).ready);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const end = videoSending(path);
    await until(reactor.heard, 'the app listens to the Reactor');
    reactor.notice({ type: 'hole', copy: path, missing: 1, at: 5, of: 100 });
    reactor.notice({ type: 'hole', copy: path, missing: 1, at: 5, of: 100 });
    reactor.notice({ type: 'big_hole', copy: path, missing: 5, at: 50, of: 100 });
    reactor.notice({ type: 'big_hole', copy: path, missing: 5, at: 50, of: 100 });
    reactor.notice({ type: 'hole', copy: 'last', missing: 1, at: 1, of: 100 });
    await until(() => holesSeen.has('last'), 'the notices came');
    end();
    t.mock.timers.tick(SHOWING_OVER_MS - 1);
    const seek = videoSending(path);
    t.mock.timers.tick(SHOWING_OVER_MS);
    assert.equal(recall(source).dead, undefined, 'it plays');
    seek();
    t.mock.timers.tick(SHOWING_OVER_MS - 1);
    assert.equal(hasBigHole(path), false);
    t.mock.timers.tick(1);
  });
  t.mock.timers.reset();
  const holes = steps(logs, 'check_ahead_hole').filter(s => s.at !== 1);
  assert.deepEqual(holes.map(({ result, at, missing, of, ok, title, source: from }) => ({ result, at, missing, of, ok, title, from })), [
    { result: 'hole', at: 5, missing: 1, of: 100, ok: true, title: source.title, from: 'I' },
    { result: 'big_hole', at: 50, missing: 5, of: 100, ok: false, title: source.title, from: 'I' },
  ]);
  assert.match(recall(source).dead?.message ?? '', /big hole at 50 of 100/);
  assert.equal(recall(source).ready, undefined);
  assert.equal(hasBigHole(path), true, 'a session that remembers the video plays it no more');

  // Forgotten by Clear cache and prepared again, it may play: its video has the same id.
  forgetDeadSources();
  await backend.clearCache('all');
  await captureLogs(async () => { await prepareStream(source); });
  assert.equal(hasBigHole(path), false);
});

test('a small hole leaves the Source alive after its showing', async t => {
  const source = film('Small.Hole.2024');
  await captureLogs(async () => {
    const path = (await getOrCreateStream(source, undefined, { verbose: false })).videoPath;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const end = videoSending(path);
    reactor.notice({ type: 'hole', copy: path, missing: 1, at: 7, of: 100 });
    await until(() => holesSeen.has(path), 'the notice came');
    end();
    t.mock.timers.tick(SHOWING_OVER_MS);
  });
  t.mock.timers.reset();
  assert.ok(recall(source).ready);
  assert.equal(recall(source).dead, undefined);
});

test('a hole in one indexer\'s NZB marks that Source alone: the Release still plays from another indexer', async () => {
  const prepared = async (name: string, answer: PrepareAnswer) => {
    const source = film(name, answer);
    await assert.rejects(getOrCreateStream(source, undefined, { verbose: false }));
    await until(() => recall(source).dead !== undefined, 'the mark is kept');
    return { ...source, sources: [source, { ...source, nzbUrl: nzbUrl(`${name}-elsewhere`), indexerName: 'Other' }] };
  };
  const holed = await prepared('One.Hole.2024', badSource('nzb_hole', { sourceOnly: true, hole: { file: 'a.r03' } }));
  assert.equal(recall(holed).dead, undefined);
  const gone = await prepared('All.Gone.2024', badSource('missing_articles'));
  assert.ok(recall(gone).dead, 'missing articles are the Release\'s');

  // A play's check marks it first. Refused at the hand-off instead, the mark is getOrCreateStream's own, and as far.
  setPrepareFn(source => backend.prepare(source, { lane: 'blocking' }));
  const late = await prepared('Late.Hole.2024', badSource('nzb_hole', { sourceOnly: true, hole: { file: 'a.r03' } }));
  assert.equal(recall(late).dead, undefined);
  const lateGone = await prepared('Late.Gone.2024', badSource('missing_articles'));
  assert.ok(recall(lateGone).dead);
});

test('Save and test logs in through the Reactor, and says what its answer means', async () => {
  const form = { host: 'news.example', port: 563, useTLS: true, username: 'someone', password: 'typed-word', verifyTlsCertificates: false };
  const said = async (answer: Record<string, unknown>) => {
    reactor.login.answer = { ok: false, ...answer };
    const { ok, rejected, unclear, message } = await testProviderLogin(form);
    return [ok, rejected, unclear, message.replace(/[:(.].*/, '')];
  };
  assert.deepEqual(await said({ ok: true }), [true, undefined, undefined, 'Connected']);
  assert.deepEqual(reactor.login.asked[0], { host: 'news.example', port: 563, tls: true, verifyTls: false, username: 'someone', password: 'typed-word' });
  assert.deepEqual(await said({ code: 481, message: 'wrong password' }), [false, true, false, 'Login failed']);
  assert.deepEqual(await said({ code: 482, message: 'no' }), [false, true, true, 'Login failed']);
  assert.deepEqual(await said({ code: 480, message: 'login first' }), [false, true, undefined, 'This server needs a login']);
  assert.deepEqual(await said({ code: 481, message: 'too many connections' }), [false, undefined, undefined, 'Login failed']);
  assert.deepEqual(await said({ code: 0, message: 'no answer' }), [false, undefined, undefined, 'Couldn\'t log in to the server ']);
  assert.deepEqual(await said({ message: 'busy' }), [false, undefined, undefined, 'Codename']);
});
