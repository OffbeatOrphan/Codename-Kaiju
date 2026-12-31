// The shared grab step (src/backends/sourceNzb.ts), through the Backend that calls it: the Yamata Reactor gets the NZB as the
// indexer sent it, a Scrambled RAR set's too, and the season and episode the pattern asks for.
import './own-config.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createKaijuBackend } from '../../src/backends/index.ts';
import { grabSourceNzb } from '../../src/backends/sourceNzb.ts';
import { seasonEpisodeOf } from '../../src/backends/types.ts';
import { cacheNzbContent, hasCachedNzb } from '../../src/health/nzbContentCache.ts';
import { buildDateEpisodePattern, buildEpisodePattern } from '../../src/play/utils.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';
import { captureLogs } from './capture-logs.ts';
import { badSource, standInReactor, type PrepareAnswer, type PrepareAsked } from './stand-in-reactor.ts';

const asked: (PrepareAsked & { nzb?: string })[] = [];
let answer: PrepareAnswer = {};
const reactor = await standInReactor(a => { asked.push(a); return answer; });
const backend = createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] });
after(async () => { await backend.stop(); reactor.close(); });

// Every part of a Scrambled RAR set has a random name.
const NZB = `<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${['9f3a', '07bc', 'e41d'].map(name =>
  `<file poster="p" date="1" subject="&quot;${name}.rar&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${name}@x</segment></segments></file>`).join('')}</nzb>`;

let n = 0;
/** A Source whose NZB is already kept (no indexer call). */
function source() {
  const nzbUrl = `http://indexer.invalid/nzb/${++n}`;
  cacheNzbContent(nzbUrl, NZB);
  return { nzbUrl, title: `Step Test ${n}`, indexerName: 'Parity' };
}
const steps = (logs: string) => logs.split('\n').map(parseStepLine).filter(r => r !== null).map(r => [r!.step, r!.source]);

test('a prepare hands the NZB over as it is, and logs its grab once', async () => {
  const s = source();
  const logs = await captureLogs(() => backend.prepare(s, { lane: 'blocking', timeoutMs: 60_000 }));
  assert.equal(Buffer.from(asked.at(-1)!.nzb!, 'base64').toString('utf8'), NZB);
  assert.deepEqual(steps(logs), [['nzb_fetch', 'Parity'], ['import_wait', 'Parity']]);
});

test('the Play-time check grabs the same NZB, and leaves the timing to its own step line', async () => {
  const s = source();
  const logs = await captureLogs(() => backend.check!(s, { lane: 'blocking' }));
  assert.equal(Buffer.from(asked.at(-1)!.nzb!, 'base64').toString('utf8'), NZB);
  assert.deepEqual(steps(logs), []);
});

test('an NZB the Reactor finds bad is not kept; one that lacks only this episode, or that it could not judge, is', async () => {
  const busy: PrepareAnswer = { status: 503, body: { error: 'busy', isBadSource: false, sourceOnly: false, episodeOnly: false, reason: 'busy' } };
  for (const [said, stays] of [[badSource('missing_articles'), false], [badSource('nzb_hole', { sourceOnly: true }), false],
    [badSource('no_video', { episodeOnly: true }), true], [busy, true]] as const) {
    for (const ask of ['check', 'prepare'] as const) {
      const s = source();
      answer = said;
      try {
        await captureLogs(() => assert.rejects(ask === 'check' ? backend.check!(s, { lane: 'blocking' }) : backend.prepare(s, { lane: 'blocking', timeoutMs: 60_000 })));
      } finally { answer = {}; }
      assert.equal(hasCachedNzb(s.nzbUrl), stays, `${ask}: ${JSON.stringify(said)}`);
    }
  }
});

test('a stop before the grab ends it: nothing is asked of the indexer or the Backend', async () => {
  const before = asked.length;
  const stopped = { nzbUrl: 'http://indexer.invalid/never', title: 'Stopped', indexerName: 'Parity' };
  await captureLogs(async () => {
    await assert.rejects(grabSourceNzb(stopped, { stop: AbortSignal.abort() }), /stopped/);
    await assert.rejects(backend.check!(stopped, { lane: 'blocking', stop: AbortSignal.abort() }), { name: 'PrepareCancelledError' });
  });
  assert.equal(asked.length, before);
});

test('season and episode are read back from the episode pattern', () => {
  assert.deepEqual(seasonEpisodeOf(buildEpisodePattern(2, 5)), { season: 2, episode: 5 });
  assert.deepEqual(seasonEpisodeOf(buildEpisodePattern(12, 103)), { season: 12, episode: 103 });
  const dated = `(?:${buildEpisodePattern(1, 3)}|${buildDateEpisodePattern('2026-01-02')})`;
  assert.deepEqual(seasonEpisodeOf(dated), { season: 1, episode: 3 });
  assert.equal(seasonEpisodeOf(undefined), null);
  assert.equal(seasonEpisodeOf(buildDateEpisodePattern('2026-01-02')), null);
});
