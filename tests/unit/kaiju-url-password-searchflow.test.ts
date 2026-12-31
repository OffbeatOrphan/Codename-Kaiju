// The password an encrypted archive needs, from the NZB, the release's name or the NZB's address, on its way to the Yamata
// Reactor and never into the log; what the Reactor read inside an archive (the video's name and length) on its way to
// Search Flow's extra proof and the hunt's "clearly too short"; and the archives nothing in the app may refuse by itself.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/kaiju-url-password-searchflow.test.ts
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { captureLogs } from './capture-logs.ts';
import { redirectConfigDir } from './redirect-config.ts';
import { badSource, standInReactor, type PrepareAnswer, type PrepareAsked } from './stand-in-reactor.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('I'); // the stand-in indexers here are on loopback: indexers added at a local address

const redirected = redirectConfigDir('ck-url-password-');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { config } = await import('../../src/config/index.ts');
const { flowTitleOf, markSources } = await import('../../src/parsers/searchFlow.ts');
const { makePlayContext } = await import('../../src/play/playContext.ts');
const { getSessionPromise, playEntryFromCandidates } = await import('../../src/play/playEntry.ts');
const { prepareStream } = await import('../../src/play/streamHandler.ts');
const { recall } = await import('../../src/play/sourceMemory.ts');
const { onStepLine } = await import('../../src/utils/stepTiming.ts');
const { bindDetailedLog, cleanLog } = await import('../../src/utils/appLog.ts');

type Asked = PrepareAsked & { password?: string; nzb: string };
type Candidates = Parameters<typeof playEntryFromCandidates>[1];

/** The NZB each address path answers; its files' names, and what its head says. */
const nzbs = new Map<string, string>();
const nzbOf = (files: string[], head = '') => `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${head}${files.map((f, i) =>
  `<file poster="p" date="1" subject="&quot;${f}&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${i}@x</segment></segments></file>`).join('')}</nzb>`;
const meta = (...words: string[]) => `<head>${words.map(w => `<meta type="password">${w}</meta>`).join('')}</head>`;
/** NZBs the indexer sends only once another Source's check is over: [this one's path, that one's title]. */
const waits = new Map<string, string>();
const held = new Map<string, () => void>();
onStepLine(line => { if (line.step === 'play_check') held.get(line.title as string)?.(); });
const indexer = http.createServer(async (req, res) => {
  const path = (req.url ?? '').split(/[?&]/)[0];
  const after = waits.get(path.slice(1));
  if (after) await new Promise<void>(go => held.set(after, go));
  if (path.startsWith('/moved/')) { res.writeHead(302, { Location: (req.url ?? '').replace('/moved/', '/') }); res.end(); return; }
  res.end(nzbs.get(path.split('/')[1]) ?? nzbOf(['a.mkv']));
});
await new Promise<void>(done => indexer.listen(0, '127.0.0.1', done));
const site = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;

const answers = new Map<string, PrepareAnswer>();
const reactor = await standInReactor(asked => answers.get(asked.release.title) ?? {});
const backend = createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] });
setKaijuBackendForTests(backend);
after(() => { reactor.close(); indexer.close(); });
afterEach(() => bindDetailedLog(() => false));

const asks = () => reactor.prepares as unknown as Asked[];
let n = 0;
/** Check and prepare a Source as a play does; the password the Reactor was sent, and the log. */
async function sent({ head, tail = '', title }: { head?: string; tail?: string; title?: string }) {
  const id = `n${++n}`;
  nzbs.set(id, nzbOf(['f3a9.r00'], head));
  const source = { nzbUrl: `${site}/${id}${tail}`, title: title ?? `Film.${n}.2024`, indexerName: 'I' };
  const from = asks().length;
  const logs = await captureLogs(async () => { await backend.check!(source, { lane: 'blocking' }); await backend.prepare(source, { lane: 'blocking' }); });
  const [check, prepare] = asks().slice(from);
  assert.equal(check.password, prepare.password, 'the check and the hand-off send the same');
  return { password: check.password, logs };
}

test('a password comes from the NZB, the release\'s name, or the NZB\'s address', async () => {
  for (const [what, from, password] of [
    ['none anywhere', {}, undefined],
    ['the NZB\'s own', { head: meta(' in&amp;side ') }, 'in&side'],
    ['the NZB\'s own as CDATA', { head: meta('<![CDATA[a<b]]>') }, 'a<b'],
    ['the release\'s name', { title: 'Film.A.2024{{in name}}' }, 'in name'],
    ['the address\'s path', { tail: '/Film.2024{{path-word}}.nzb?apikey=k' }, 'path-word'],
    ['the address\'s path, encoded', { tail: '/Film%7b%7Bp%C3%A4th%20w%2Brd%7D%7d.nzb' }, 'päth w+rd'],
    ['a file name in the query', { tail: '/get?apikey=k&file=Film%7B%7Bmy+word%7D%7D.nzb' }, 'my word'],
    ['the query', { tail: '/get?apikey=k&password=q%26w%23r+d%2B' }, 'q&w#r d+'],
    ['a query that begins with &', { tail: '/get.nzb&n=1&password=amp%21' }, 'amp!'],
    ['a query that can\'t be decoded', { tail: '/get?password=100%zz' }, '100%zz'],
    ['an empty one', { tail: '/get?password=' }, undefined],
    ['braces that never close', { tail: '/Film{{word.nzb' }, undefined],
  ] as [string, Parameters<typeof sent>[0], string | undefined][]) {
    assert.equal((await sent(from)).password, password, what);
  }
});

test('the NZB\'s own password goes first, then the name\'s, the path\'s and the query\'s', async () => {
  const tail = '/Film{{path-word}}.nzb?password=query-word';
  const title = 'Film.B.2024{{name-word}}';
  assert.equal((await sent({ head: meta('nzb-word'), title, tail })).password, 'nzb-word');
  assert.equal((await sent({ head: meta(''), title, tail })).password, 'name-word', 'an empty one is none');
  assert.equal((await sent({ head: meta('one', 'two'), title, tail })).password, 'name-word', 'two that differ: not known which');
  assert.equal((await sent({ head: meta('same', 'same'), title, tail })).password, 'same');
  assert.equal((await sent({ tail })).password, 'path-word');
  assert.equal((await sent({ title: 'Film.C.2024{{}}', tail: '/x.nzb?password=query-word' })).password, 'query-word');
});

test('no line or error has the address\'s password, in any form it is written in', async () => {
  const forms = /s3cret|w0rd/;
  for (const tail of ['/Film{{s3cret%20w0rd}}.nzb', '/Film%7B%7Bs3cret%20w0rd%7D%7D.nzb', '/get?password=s3cret%20w0rd&n=1', '/get.nzb&password=s3cret+w0rd']) {
    const { password, logs } = await sent({ tail });
    assert.equal(password, 's3cret w0rd');
    assert.match(logs, /Downloading NZB from indexer: http/);
    assert.doesNotMatch(logs, forms, tail);
  }
  // A refusal that repeats it: the error is logged, shown and kept with the dead mark.
  const title = 'Film.Refused.2024';
  answers.set(title, { status: 422, body: { error: 'cannot open with s3cret w0rd', isBadSource: true, sourceOnly: false, episodeOnly: false, reason: 'wrong_password' } });
  const source = { nzbUrl: `${site}/refused?password=s3cret%20w0rd`, title, indexerName: 'I' };
  await captureLogs(() => assert.rejects(backend.prepare(source, { lane: 'blocking' }), (e: Error & { reason?: string }) => {
    assert.doesNotMatch(e.message, forms);
    assert.equal(e.reason, 'wrong_password');
    return true;
  }));
});

test('the app\'s log keeps out a password in braces wherever the name or address is repeated, Field Notes on or off', async () => {
  const { logs } = await sent({ tail: '/Film{{redirected-word}}.nzb', title: 'Film.D.2024{{titled-word}}' });
  const id = `n${++n}`;
  const moved = await captureLogs(() => backend.check!({ nzbUrl: `${site}/moved/${id}/Film%7B%7Bmoved%20word%7D%7D.nzb`, title: 'Film.E.2024', indexerName: 'I' }, { lane: 'blocking' }));
  assert.match(moved, /Redirect 302/);
  for (const on of [false, true]) {
    bindDetailedLog(() => on);
    assert.doesNotMatch(cleanLog(`${logs}\n${moved}`), /titled-word|redirected-word|moved(?: |%20)word/);
  }
  // Only as written in braces: a password is often the release's own name, which the check tools read lines by.
  bindDetailedLog(() => true);
  assert.equal(cleanLog('it plays titled-word'), 'it plays titled-word');
});

const MOANA = flowTitleOf({ type: 'movie', title: 'Moana', year: '2016' });
const LENGTH = 107 * 60;
let shows = 0;
/** A press of the Play entry over these Sources, marked by Search Flow: the video that plays. */
async function press(sources: { title: string; answer: PrepareAnswer }[], length?: number) {
  const list = markSources(sources.map(s => {
    answers.set(s.title, s.answer);
    return { nzbUrl: `${site}/${s.title}?password=word-${s.title}`, title: s.title, indexerName: 'I', size: 1000, foundBy: ['id:imdb'] };
  }), MOANA);
  for (const c of list) delete c.nameCheck; // no name lookup: nothing outside the test is asked
  const before = list.map(c => c.flow);
  const play = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: `tt800000${++shows}`, flow: MOANA, ...(length ? { length } : {}) });
  let video: { offered?: string[] } | undefined;
  const logs = await captureLogs(async () => {
    const settings = { ...(config.play as unknown as Parameters<typeof playEntryFromCandidates>[2]), candidateCount: 3 };
    const ended = playEntryFromCandidates(play, list as unknown as Candidates, settings);
    video = await getSessionPromise(play.sessionKey)!;
    await ended;
  });
  const dead = list.map(c => recall(c as unknown as Parameters<typeof recall>[0], play).dead !== undefined);
  return { plays: video!.offered?.[0], before, list, dead, logs };
}

for (const archiveKind of ['encrypted', 'scrambled-rar4', 'rar4', '7z', '.001']) {
  test(`the video the Reactor names in a hidden release (${archiveKind}) makes a maybe sure: it waits for no maybe above it`, async () => {
    const tag = archiveKind.replace(/\W/, '');
    const { plays, before, list } = await press([
      { title: `0a1b2c3d-${tag}`, answer: 'never' }, // a maybe below it that stayed one would wait for ever
      { title: `4e5f6a7b-${tag}`, answer: { name: 'Moana.2016.1080p.BluRay.x264-GRP.mkv', archiveKind } },
    ]);
    assert.deepEqual(before, ['maybe', 'maybe']);
    assert.equal(plays, 'Moana.2016.1080p.BluRay.x264-GRP.mkv');
    assert.deepEqual(list.map(c => [c.flow, c.proof]), [['maybe', undefined], ['sure', 'nzb video']]);
    assert.match(list[1].flowWhy, /Moana\.2016\.1080p\.BluRay/);
  });
}

test('a hidden release whose video has another title\'s name, or none that says anything, stays a maybe', async () => {
  const { list, plays } = await press([
    { title: '7c8d9e-other', answer: { name: 'Frozen.2013.1080p.mkv', archiveKind: 'encrypted' } },
    { title: '7c8d9e-hash', answer: { name: '9f8e7d.mkv', archiveKind: 'encrypted' } },
  ]);
  assert.deepEqual(list.map(c => c.flow), ['maybe', 'maybe']);
  assert.ok(plays, 'and plays when nothing sure does');
});

test('a release whose video, inside its archive, runs more than 5% short goes last', async () => {
  for (const [archiveKind, seconds, first] of [
    ['encrypted', LENGTH * 0.9, 'full'], ['scrambled-rar4', LENGTH * 0.94, 'full'], ['.001', LENGTH * 0.9, 'full'],
    ['encrypted', LENGTH * 0.96, 'short'], ['encrypted', null, 'short'],
  ] as [string, number | null, string][]) {
    const id = `${++n}`;
    const short = `Moana.2016.Short-${id}`, full = `Moana.2016.Full-${id}`;
    waits.set(short, full); // the full one's length is known when the short one's comes
    const { plays, dead, logs } = await press([
      { title: short, answer: { name: 'short.mkv', archiveKind, durationSec: seconds } },
      { title: full, answer: { name: 'full.mkv', archiveKind: 'rar5', durationSec: LENGTH } },
    ], LENGTH);
    assert.equal(plays, `${first}.mkv`, `${archiveKind}, ${seconds} s of ${LENGTH}`);
    assert.deepEqual(dead, [false, false], 'never marked dead for it');
    assert.doesNotMatch(logs, /word-Moana/, 'nor is its address\'s password in a line');
  }
});

test('the hand-off gives a short one back by the same length', async () => {
  const title = 'Moana.2016.Handed';
  answers.set(title, { name: 'Moana.2016.mkv', archiveKind: 'encrypted', durationSec: 5000 });
  const asked: number[] = [];
  await captureLogs(() => assert.rejects(
    backend.prepare({ nzbUrl: `${site}/x?password=w`, title, indexerName: 'I' }, { lane: 'blocking', goesLast: s => { asked.push(s); return true; } }), { name: 'GoesLastError' }));
  assert.deepEqual(asked, [5000]);
});

test('nothing in the app refuses an archive by its names: each goes to the Reactor as posted, and plays', async () => {
  for (const [what, files, tail, episode] of [
    ['.s00 volumes', ['film.rar', 'film.r99', 'film.s00'], ''],
    ['RAR4 named by hashes', ['9f3a07bce41d', '07bce41d9f3a'], ''],
    ['RAR4 .partNN', ['film.part01.rar', 'film.part02.rar'], ''],
    ['RAR5 opened by the address\'s password', ['film.part1.rar'], '?password=word'],
    ['7z opened by the address\'s password', ['film.7z.001', 'film.7z.002'], '?password=word'],
    ['a video in plain pieces', ['film.mkv.001', 'film.mkv.002'], ''],
    ['a pack named S0407', ['The.Wire.S0406.mkv', 'The.Wire.S0407.mkv'], '', { season: 4, episode: 7 }],
    ['a pack named S01071', ['Soul.Mate.S01071.mkv'], '', { season: 1, episode: 71 }],
  ] as [string, string[], string, { season: number; episode: number }?][]) {
    const id = `n${++n}`;
    nzbs.set(id, nzbOf(files));
    const from = asks().length;
    const title = `Posted.${n}`;
    const play = episode && makePlayContext({ manifestKey: 'test', type: 'series', imdbId: `tt81${n}`, ...episode });
    await captureLogs(() => prepareStream({ nzbUrl: `${site}/${id}${tail}`, title, indexerName: 'I', isSeasonPack: !!episode }, play));
    const got = asks().slice(from) as (Asked & { episode?: { season: number; episode: number } })[];
    assert.equal(got.length, 2, `${what}: checked and handed over`);
    assert.equal(Buffer.from(got[0].nzb, 'base64').toString(), nzbOf(files), what);
    assert.equal(got[0].password, tail ? 'word' : undefined, what);
    if (episode) assert.deepEqual([got[0].episode?.season, got[0].episode?.episode], [episode.season, episode.episode], what);
  }
});

test('a wrong password is the Reactor\'s word: the Source is bad for its own reason', async () => {
  const title = 'Film.Wrong.2024';
  answers.set(title, badSource('wrong_password'));
  await captureLogs(() => assert.rejects(backend.check!({ nzbUrl: `${site}/w?password=no`, title, indexerName: 'I' }, { lane: 'blocking' }), { isBadSource: true, reason: 'wrong_password' } as object));
});

test('uppercase and mixed-case <HEAD> and <META TYPE="PASSWORD"> tags still extract the NZB\'s own password', async () => {
  const tail = '/Film{{fallback-pw}}.nzb?password=query-pw';
  const title = 'Film.Upper.2024{{title-pw}}';
  assert.equal(
    (await sent({ head: '<HEAD><meta type="password">upper-head-pw</meta></HEAD>', title, tail })).password,
    'upper-head-pw',
  );
  assert.equal(
    (await sent({ head: '<Head><META TYPE="PASSWORD">mixed-meta-pw</META></Head >', title, tail })).password,
    'mixed-meta-pw',
  );
});

test('an NZB <head> up to 64 KiB is parsed while an oversized <head> past 64 KiB is skipped without blocking', async () => {
  const cap = 64 * 1024;
  const headOfBytes = (totalBytes: number, pw: string) => {
    const shell = `<head><!--  --><meta type="password">${pw}</meta></head>`;
    const padLen = totalBytes - Buffer.byteLength(shell, 'utf8');
    assert.ok(padLen >= 0);
    const built = `<head><!-- ${'x'.repeat(padLen)} --><meta type="password">${pw}</meta></head>`;
    assert.equal(Buffer.byteLength(built, 'utf8'), totalBytes);
    return built;
  };
  const title = 'Film.Cap.2024{{fallback-from-title}}';

  assert.equal((await sent({ head: headOfBytes(cap - 1, 'at-65535'), title })).password, 'at-65535', 'cap - 1 parses');
  assert.equal((await sent({ head: headOfBytes(cap, 'at-65536'), title })).password, 'at-65536', 'cap parses');
  assert.equal((await sent({ head: headOfBytes(cap + 1, 'at-65537'), title })).password, 'fallback-from-title', 'cap + 1 skips');

  const hugeHead = `<head>${'<meta type="tag">junk</meta>'.repeat(100_000)}<meta type="password">huge-pw</meta></head>`;
  const t0 = performance.now();
  const huge = await sent({ head: hugeHead, title });
  const elapsedMs = performance.now() - t0;
  assert.equal(huge.password, 'fallback-from-title', 'multi-MiB <head> is skipped');
  assert.ok(elapsedMs < 1500, `multi-MiB <head> finished quickly (${Math.round(elapsedMs)} ms)`);
});

test('bracedPasswords is LRU-bounded at 256 entries while literal {{...}} stays redacted even after eviction', async () => {
  const { hideBracedPasswords } = await import('../../src/backends/nzbPassword.ts');
  const b64 = (i: number) => Buffer.from(`{{lru-braced-pw-${i}}}`).toString('base64');

  // Fill to 255 (cap - 1), then 256 (cap): entry 1 is still retained.
  for (let i = 1; i <= 255; i++) {
    hideBracedPasswords({ nzbUrl: 'http://idx.example/a.nzb', title: `Film.${i}{{lru-braced-pw-${i}}}` });
  }
  assert.equal(cleanLog(`token ${b64(1)}`), 'token ***', 'cap - 1 retains oldest');

  hideBracedPasswords({ nzbUrl: 'http://idx.example/a.nzb', title: 'Film.256{{lru-braced-pw-256}}' });
  assert.equal(cleanLog(`token ${b64(1)}`), 'token ***', 'exact cap (256) retains oldest');
  assert.equal(cleanLog(`token ${b64(256)}`), 'token ***', 'exact cap (256) retains newest');

  // Touch entry 1 to refresh its LRU position, then insert 257 (cap + 1): entry 2 must be evicted, entry 1 kept!
  hideBracedPasswords({ nzbUrl: 'http://idx.example/a.nzb', title: 'Film.1{{lru-braced-pw-1}}' });
  hideBracedPasswords({ nzbUrl: 'http://idx.example/a.nzb', title: 'Film.257{{lru-braced-pw-257}}' });
  assert.equal(cleanLog(`token ${b64(2)}`), `token ${b64(2)}`, 'cap + 1 evicts least-recently-used entry 2');
  assert.equal(cleanLog(`token ${b64(1)}`), 'token ***', 'refreshed entry 1 stays');
  assert.equal(cleanLog(`token ${b64(257)}`), 'token ***', 'newest entry 257 stays');

  // Literal {{...}} is still scrubbed statelessly even after LRU eviction.
  bindDetailedLog(() => true);
  assert.equal(cleanLog('playing Film.2{{lru-braced-pw-2}} now'), 'playing Film.2{{***}} now');
});

test('{{password}} and URL query secrets never leak before grabNzb, on library hits, in multiple braces, or into plays.json / /api/status', async () => {
  const path = await import('node:path');
  const express = (await import('express')).default;
  const { withoutPassword } = await import('../../src/backends/nzbPassword.ts');
  const { showingPlayed } = await import('../../src/play/streamHandler.ts');
  const { pressOf, clearPlays } = await import('../../src/status/plays.ts');
  const { createStatusRoutes } = await import('../../src/routes/status.ts');
  const { cachesOf } = await import('../../src/status/caches.ts');

  // 1. Multiple {{...}} and ?apikey= / ?password= in withoutPassword
  const scrubbedUrl = withoutPassword('https://user:url-login-pw@idx.example/Film{{pw-one}}and%7B%7Bpw-two%7D%7D.nzb?apikey=idx-secret-key&password=url-query-pw');
  assert.doesNotMatch(scrubbedUrl, /url-login-pw|pw-one|pw-two|idx-secret-key|url-query-pw/);

  // 2. Pre-grab & library-hit logs (where grabNzb never runs!) with Field Notes ON
  bindDetailedLog(() => true);
  const libTitle = 'Film.LibraryHit.2024{{never-grabbed-pw}}';
  const libSource = { nzbUrl: `${site}/never-fetched?apikey=lib-api-key&password=lib-url-pw`, title: libTitle, indexerName: 'I' };
  const libBackend = {
    ...backend,
    findPrepared: async () => ({ nzoId: 'lib-1', videoPath: 'fid-lib-1', videoSize: 1024, offered: ['Film.LibraryHit.2024.mkv'] }),
  };
  setKaijuBackendForTests(libBackend);
  clearPlays();
  try {
    const logs = await captureLogs(async () => {
      await prepareStream(libSource);
      const press = pressOf({ key: 'press-lib-1', title: `Movie {{press-title-pw}}`, releases: [libTitle], fresh: true });
      showingPlayed({ title: libTitle, indexerName: 'I' }, 'fid-lib-1', press, undefined);
    });
    assert.doesNotMatch(logs, /never-grabbed-pw|press-title-pw|lib-api-key|lib-url-pw/, 'raw console output before/without grabNzb hides {{password}}');
    assert.doesNotMatch(cleanLog(logs), /never-grabbed-pw|press-title-pw|lib-api-key|lib-url-pw/, 'cleanLog hides {{password}}');

    // 3. plays.json on disk and GET /api/status never expose {{password}}
    const playsDisk = redirected.real.readFileSync(path.join(redirected.tmpDir, 'plays.json'), 'utf8') as string;
    assert.doesNotMatch(playsDisk, /never-grabbed-pw|press-title-pw/, 'plays.json never persists {{password}}');

    const app = express();
    app.use('/api/status', createStatusRoutes({
      version: '0.9.0',
      caches: cachesOf({ count: () => ({ titles: 0, searches: 0 }), clear: () => {} }),
      profileNameOf: () => undefined,
    }));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => srv.once('listening', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/status`);
      const bodyText = await res.text();
      assert.equal(res.status, 200);
      assert.doesNotMatch(bodyText, /never-grabbed-pw|press-title-pw/, 'GET /api/status never returns {{password}}');
    } finally {
      srv.close();
    }
  } finally {
    setKaijuBackendForTests(backend);
    clearPlays();
  }
});
