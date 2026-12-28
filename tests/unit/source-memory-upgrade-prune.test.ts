// The first start of 0.9.0 on an older config: a Source marked dead only because AltMount, or a check made for it, could
// not play it gets another try with the Yamata Reactor. A link the indexer says is gone, a bad NZB, and every mark the
// Reactor wrote stay. New marks say which Backend wrote them, and the Play entry's say why the check blocked.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/source-memory-upgrade-prune.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';
import { badSource, standInReactor, type PrepareAnswer } from './stand-in-reactor.ts';

const E01 = 'S01[. _-]?E01(?!\\d)';
const url = (id: string) => `https://indexer.example/getnzb/${id}.nzb`;
const mark = (message: string, more: Record<string, unknown> = {}) =>
  ({ title: 'Saved.Film.2024', indexerName: 'x', error: { message, isBadSource: true, isTimeout: false, isEpisodeSpecific: false }, createdAt: 1, expiresAt: 0, ...more });

const RETIRED: Record<string, unknown> = {
  [url('blocked')]: mark('Health check: blocked'),
  [url('rar4')]: mark('Play-time check: RAR4 archive'),
  [url('encrypted')]: mark('Play-time check: Encrypted archive (password only in the NZB URL)'),
  [url('pieces')]: mark('Play-time check: Video cut into plain pieces: AltMount refuses them'),
  [`${url('pack')}::${E01}`]: mark('AltMount returned no ready file for this Source'),
  [url('unscramble')]: mark("Unscramble found a part's first article missing (missing-article): not uploaded"),
  [url('refused')]: mark('AltMount could not process the Source: {"error":{"message":"status 404"}}'),
  [url('unservable')]: mark('Video file not servable (404): /mnt/altmount/film.mkv'),
  [url('evicted')]: mark('Video file no longer available (404)'),
  [url('gate')]: mark('Gate: 3 of 750 pieces missing'),
  // The oldest layout: the release name in the key, none in the entry.
  [`${url('oldest')}::Old.Film.2020`]: mark('Health check: blocked', { title: undefined }),
};
const KEPT: Record<string, unknown> = {
  [url('gone404')]: mark('Failed to download NZB from NZBgeek: 404 Not Found', { linkOnly: true }),
  [url('gone300')]: mark('Indexer says the NZB is gone (code 300): No such item'),
  [url('invalid')]: mark('Invalid NZB content received (120 bytes)'),
  [url('gone-at-check')]: mark('Play-time check: Indexer says the NZB is gone (code 300): No such item'),
  [`${url('no-episode')}::${E01}`]: mark('Episode not in the pack'),
  [url('kaiju-check')]: mark('Play-time check: its archive is compressed', { backend: 'kaiju' }),
  [url('kaiju-blocked')]: mark('Health check: blocked', { backend: 'kaiju' }),
  [url('kaiju-hole')]: mark('Gate: a big hole at 50 of 100', { backend: 'kaiju' }),
  [url('kaiju-served')]: mark('Video file not servable (404 missing_articles): gone', { backend: 'kaiju' }),
};

const { tmpDir, real } = redirectConfigDir('ck-upgrade-prune-');
const deadFile = path.join(tmpDir, 'dead-nzbs.json');
const saved = (): Record<string, { title: string; backend?: string; linkOnly?: boolean; error: { message: string } }> => JSON.parse(real.readFileSync(deadFile, 'utf8') as string);
real.writeFileSync(deadFile, JSON.stringify({ ...RETIRED, ...KEPT }));

let memory!: typeof import('../../src/play/sourceMemory.ts');
const startLog = await captureLogs(async () => { memory = await import('../../src/play/sourceMemory.ts'); });
const { recall, remember } = memory;
const afterStart = saved();

const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { sourceFailure } = await import('../../src/backends/types.ts');
const { config, configData } = await import('../../src/config/index.ts');
const { getSessionPromise, playEntryFromCandidates } = await import('../../src/play/playEntry.ts');
const { makePlayContext } = await import('../../src/play/playContext.ts');
const { savedAsLocal } = await import('./local-indexers.ts');
savedAsLocal('I'); // the stand-in indexer here is on loopback: an indexer added at a local address

// The Play entry's side: an indexer that hands out any NZB, and a stand-in Yamata Reactor.
const indexer = http.createServer((req, res) => {
  res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${req.url?.slice(1)}@x</segment></segments></file></nzb>`);
});
await new Promise<void>(done => indexer.listen(0, '127.0.0.1', done));
const answers = new Map<string, PrepareAnswer>();
const reactor = await standInReactor(asked => answers.get(asked.release.title) ?? {});
configData.healthChecks = { providers: [{ id: 'p', name: 'P', host: '127.0.0.1', port: 9, useTLS: false, username: 'u', password: 'p', enabled: true, type: 'pool', connections: 10 }] } as typeof configData.healthChecks;
setKaijuBackendForTests(createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] }));
after(() => { reactor.close(); indexer.close(); });

test('the marks AltMount and the checks made for it left are dropped, on disk too; the others stay', () => {
  assert.deepEqual(Object.keys(afterStart).sort(), Object.keys(KEPT).sort());
  assert.match(startLog, new RegExp(`Dropped ${Object.keys(RETIRED).length} dead mark\\(s\\) from before 0\\.9\\.0`));
  for (const id of ['blocked', 'rar4', 'encrypted', 'pieces', 'unscramble', 'refused', 'oldest']) {
    assert.equal(recall({ nzbUrl: url(id), title: 'Saved.Film.2024' }).dead, undefined, id);
  }
  for (const id of ['gone404', 'gone300', 'invalid', 'gone-at-check', 'kaiju-check', 'kaiju-blocked']) {
    assert.ok(recall({ nzbUrl: url(id), title: 'Saved.Film.2024' }).dead, id);
  }
});

test('a kept mark keeps what it was: its Backend when it has one, none made up when not', () => {
  assert.equal(afterStart[url('kaiju-check')].backend, 'kaiju');
  assert.equal(afterStart[url('gone404')].backend, undefined);
  assert.equal(afterStart[url('gone404')].linkOnly, true);
});

test('a new dead mark says the Yamata Reactor was the Backend', () => {
  const source = { nzbUrl: url('new'), title: 'New.Film.2024', indexerName: 'x' };
  remember({ source, dead: sourceFailure('Play-time check: its archive is compressed'), everyEpisode: true });
  assert.equal(saved()[source.nzbUrl].backend, 'kaiju');
});

type Play = ReturnType<typeof makePlayContext>;
/** Plays one Source the Reactor refuses, and gives the Source back. */
async function refused(play: Play, title: string, answer: PrepareAnswer) {
  answers.set(title, answer);
  const source = { nzbUrl: `http://127.0.0.1:${(indexer.address() as AddressInfo).port}/${title}.nzb`, title, indexerName: 'I', size: 1000 };
  await captureLogs(async () => {
    const ended = playEntryFromCandidates(play, [source] as Parameters<typeof playEntryFromCandidates>[1], config.play as unknown as Parameters<typeof playEntryFromCandidates>[2]);
    await assert.rejects(getSessionPromise(play.sessionKey)!, /All candidates exhausted/);
    await ended;
  });
  return source;
}

test('a Source the Play entry\'s check blocked is remembered with the Reactor\'s own reason', async () => {
  const play = makePlayContext({ manifestKey: 'test', type: 'movie', imdbId: 'tt9100001' });
  const source = await refused(play, 'Compressed.Film.2024', badSource('unsupported_archive', { error: 'its archive is compressed' }));
  assert.equal(recall(source).dead?.message, 'Play-time check: its archive is compressed');
  assert.equal(saved()[source.nzbUrl].backend, 'kaiju');
});

test('a pack without the asked episode keeps the reason too, for that episode alone', async () => {
  const episode = (n: number) => makePlayContext({ manifestKey: 'test', type: 'series', imdbId: 'tt9100002', season: 1, episode: n, episodesInSeason: 8 });
  const source = await refused(episode(4), 'Some.Show.S01', badSource('no_episode', { error: 'no file of it is the asked episode', episodeOnly: true }));
  assert.equal(recall(source, episode(4)).dead?.message, 'Play-time check: no file of it is the asked episode');
  assert.equal(recall(source, episode(5)).dead, undefined);
});

test('healthy-nzbs.json and dead-nzbs.json never store {{password}}, URL userinfo, ?password=, or indexer ?apikey= / ?r= in plaintext', () => {
  const readyFile = path.join(tmpDir, 'healthy-nzbs.json');
  const { getCacheEntries } = memory;

  const readySource = {
    nzbUrl: 'https://idxuser:secret-url-login@indexer.example/getnzb/item-ready/Film%7B%7Bsecret-ready-path%7D%7D.nzb?t=get&id=ready-42&apikey=secret-ready-apikey&r=secret-ready-rss&password=secret-ready-qpw',
    title: 'Ready.Film.2026{{secret-ready-title}}',
    indexerName: 'Idx',
  };
  const deadSource = {
    nzbUrl: 'https://indexer.example/getnzb/item-dead/Film{{secret-dead-path}}.nzb&i=synthetic-account-id&r=secret-dead-rss&apikey=secret-dead-apikey&password=secret-dead-qpw',
    title: 'Dead.Film.2026{{secret-dead-title}}',
    indexerName: 'Idx',
  };

  remember({ source: readySource, ready: { nzoId: 'job-r', videoPath: 'fid-r', videoSize: 2048 } });
  remember({ source: deadSource, dead: sourceFailure('Play-time check: broken archive'), everyEpisode: true });

  // Recall works with original URLs AND after rotating the indexer API key.
  assert.equal(recall(readySource).ready?.videoPath, 'fid-r');
  assert.equal(
    recall({ ...readySource, nzbUrl: readySource.nzbUrl.replace('secret-ready-apikey', 'rotated-apikey') }).ready?.videoPath,
    'fid-r',
  );
  assert.match(recall(deadSource).dead?.message ?? '', /broken archive/);

  const readyRaw = real.readFileSync(readyFile, 'utf8') as string;
  const deadRaw = real.readFileSync(deadFile, 'utf8') as string;
  const entriesRaw = JSON.stringify(getCacheEntries());
  const forbidden = /secret-url-login|secret-ready-path|secret-ready-apikey|secret-ready-rss|secret-ready-qpw|secret-ready-title|secret-dead-path|secret-dead-rss|secret-dead-apikey|secret-dead-qpw|secret-dead-title|synthetic-account-id/;

  assert.doesNotMatch(readyRaw, forbidden, 'healthy-nzbs.json holds no plaintext secret');
  assert.doesNotMatch(deadRaw, forbidden, 'dead-nzbs.json holds no plaintext secret');
  assert.doesNotMatch(entriesRaw, forbidden, 'getCacheEntries() exposes no plaintext secret');
});
