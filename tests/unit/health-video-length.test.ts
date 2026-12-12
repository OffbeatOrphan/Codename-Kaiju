// The length read before the health check: the Health check reads a Source's video length from the file's
// first bytes before it samples segments, and names it (`videoLength`, seconds), or leaves it unknown. A plain
// video costs one article read; a stored RAR or 7z none beyond the archive header the check reads anyway. Goes
// through the Health check's call (checkSource), the health check pipeline and the fake news server.
// Run: node --import tsx --test tests/unit/health-video-length.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { archiveFixture, nzbWithNews, type F } from './health-nzb.ts';
import { mkvHead, mp4Head } from '../integration/parity/fake-video.mjs';
import { captureLogs } from './capture-logs.ts';

const saved = configData.healthChecks;
after(() => { configData.healthChecks = saved; });

/** The Health check of an NZB of these files, and the bodies the news server sent meanwhile. `bodyDelayMs`: every
 *  BODY answered this late. */
async function check(files: F[], episodePattern?: string, bodyDelayMs?: number) {
  const { url, provider, state } = await nzbWithNews(files, { bodyDelayMs });
  configData.healthChecks = { ...saved, providers: [provider] } as typeof saved;
  let result: Awaited<ReturnType<typeof checkSource>> | undefined;
  await captureLogs(async () => { result = await checkSource({ nzbUrl: url, title: 'Film.2026.1080p.BluRay.H264-GRP', indexerName: 'Parity', episodePattern }); });
  return { result: result!, reads: [...state.reads] as string[] };
}

/** A plain video file: its head in the first article, filler in the other two. */
const plain = (name: string, head: Buffer): F => ({ name, segs: 3, data: Buffer.concat([head, Buffer.alloc(2 * head.length, 0x5a)]) });

test('a plain mkv gives its length, for one article read beyond the samples', async () => {
  const { result, reads } = await check([plain('Film.2026.1080p.BluRay.H264-GRP.mkv', mkvHead(7290))]);
  assert.equal(result.status, 'verified', result.message);
  assert.equal(result.videoLength, 7290);
  assert.equal(reads.length, 1, `one body read: ${reads.join(', ')}`);
});

test('a Duration written as a 4-byte float is read too', async () => {
  const { result } = await check([plain('Film.mkv', mkvHead(7926, { float: true }))]);
  assert.equal(result.videoLength, 7926);
});

test('a stored RAR5 set gives its length from the header the check reads anyway', async () => {
  const parts = [1, 2].map(p => ({ name: `Film.2026.1080p.BluRay.H264-GRP.part${p}.rar`, segs: 2, data: archiveFixture(`film-length.part${p}.rar`) }));
  const { result, reads } = await check(parts);
  assert.equal(result.status, 'verified_stored', result.message);
  assert.equal(result.videoLength, 7290);
  assert.ok(reads.every(id => id.includes('part1.rar')), `only the first part's header was read: ${reads.join(', ')}`);
});

test('a stored 7z whose video comes first gives its length', async () => {
  const { result } = await check([{ name: 'Film.2026.1080p.BluRay.H264-GRP.7z', segs: 2, data: archiveFixture('film-length.7z') }]);
  assert.equal(result.status, 'verified_stored', result.message);
  assert.equal(result.videoLength, 7290);
});

test('an mp4 gives its length when its moov comes first, none when it comes last', async () => {
  assert.equal((await check([plain('Film.mp4', mp4Head(7926))])).result.videoLength, 7926);
  const last = await check([plain('Film.mp4', mp4Head(7926, { moovFirst: false }))]);
  assert.equal(last.result.status, 'verified', last.result.message);
  assert.equal(last.result.videoLength, undefined);
});

test('a length that cannot be read is unknown, and the Source still passes', async () => {
  for (const head of [mkvHead(7290, { noDuration: true }), Buffer.alloc(3000, 0x41)]) {
    const { result } = await check([plain('Film.mkv', head)]);
    assert.equal(result.status, 'verified', result.message);
    assert.equal(result.videoLength, undefined);
  }
});

test("a pack of loose episodes gives the asked episode's length", async () => {
  const { result } = await check([
    plain('Show.S01E01.1080p.WEB.H264-GRP.mkv', mkvHead(3300)),
    plain('Show.S01E02.1080p.WEB.H264-GRP.mkv', mkvHead(2700)),
  ], buildEpisodePattern(1, 2));
  assert.equal(result.videoLength, 2700);
});

test('a length read with no answer in 3 s is given up: the check answers without it', async () => {
  const at = Date.now();
  const { result } = await check([plain('Film.mkv', mkvHead(7290))], undefined, 60_000);
  const ms = Date.now() - at;
  assert.equal(result.status, 'verified', result.message);
  assert.equal(result.videoLength, undefined);
  assert.ok(ms >= 2900 && ms < 6000, `the check took ${ms} ms: the read is given 3 s`);
});

test("an archive whose first file is not the asked episode's gives no length", async () => {
  const parts = [1, 2].map(p => ({ name: `Show.S01.1080p.WEB.H264-GRP.part${p}.rar`, segs: 2, data: archiveFixture(`film-length.part${p}.rar`) }));
  const { result } = await check(parts, buildEpisodePattern(1, 2));
  assert.equal(result.status, 'verified_stored', result.message);
  assert.equal(result.videoLength, undefined, 'its first file is a film, not S01E02');
});
