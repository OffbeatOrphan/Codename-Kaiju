// AltMount v0.4.0's Stremio episode matcher reads `S0407` as season 40,
// so a season pack that names the asked episode only as SSEE / SSEEE (no E)
// never serves it (kipsilabs/altmount#1096).
// Codename: Kaiju renames such a pack's episode files to SxxEyy before upload,
// so the Play-time check passes it, judged on the names AltMount will get and
// sampled on the asked episode's file. Built from The Wire's capture
// (tests/fixtures/altmount-log/): the file
// names AltMount listed for the CtrlHD pack. Goes through the Play-time check's
// call (checkSource) and the fake news server.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { configData } from '../../src/config/index.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { nzbWithNews } from './health-nzb.ts';
import { altMountReadsEpisode } from '../../src/health/altmountPassRule.ts';

const savedHealthChecks = configData.healthChecks;
after(() => { configData.healthChecks = savedHealthChecks; });

// The CtrlHD pack's video files, as AltMount listed them when it found none for S4E7.
const altmountLog = readFileSync(new URL(
  '../fixtures/altmount-log/the-wire-s04e07-no-episode-matched.txt', import.meta.url), 'utf8');
const CTRLHD = /available_files="\[([^\]]+)\]"/.exec(altmountLog)![1].split(' ');

/** The Play-time check of an NZB of these video files, every article on the fake news server. */
// Multi-episode files are listed, fixed: there is no switch to run these under both ways.
async function check(names: string[], season: number, episode: number, missing: string[] = []) {
  const { url, provider } = await nzbWithNews(names.map(name => ({ name, segs: 3 })), { missing });
  configData.healthChecks = { ...savedHealthChecks, providers: [provider] } as typeof savedHealthChecks;
  return checkSource({ nzbUrl: url, title: 'The.Wire.S04.1080p.BluRay.DD5.1.x264-CtrlHD', indexerName: 'Parity',
    episodePattern: buildEpisodePattern(season, episode) });
}

test('the capture holds the CtrlHD pack, S0407 among its files', () => {
  assert.ok(CTRLHD.includes('The.Wire.S0407.1080p.BluRay.DD5.1.x264-CtrlHD.mkv'), CTRLHD.join(' '));
  assert.ok(CTRLHD.length > 1);
});

test('the CtrlHD pack, naming S04E07 only as S0407, passes for S04E07, checked on the file AltMount will get', async () => {
  const result = await check(CTRLHD, 4, 7);
  assert.equal(result.status, 'verified', result.message);
  assert.equal(result.videoName, 'The.Wire.S04E07.1080p.BluRay.DD5.1.x264-CtrlHD.mkv', 'the name it goes up with');
});

test('the CtrlHD pack whose S0407 file is gone is blocked for that episode only, though S0401 is complete', async () => {
  const result = await check(CTRLHD, 4, 7, ['The.Wire.S0407.1080p.BluRay.DD5.1.x264-CtrlHD.mkv']);
  assert.equal(result.status, 'blocked', result.message);
  assert.equal(result.episodeOnly, true);
});

test('the same pack naming its files S04E07 passes', async () => {
  const result = await check(CTRLHD.map(n => n.replace(/\.S04(\d\d)\./, '.S04E$1.')), 4, 7);
  assert.equal(result.status, 'verified', result.message);
  assert.equal(result.videoName, 'The.Wire.S04E07.1080p.BluRay.DD5.1.x264-CtrlHD.mkv');
});

test('a pack that also names the episode in a form AltMount reads passes', async () => {
  for (const also of ['The.Wire.S04E07.1080p.BluRay.DD5.1.x264-CtrlHD.mkv', 'The.Wire.4x07.1080p.BluRay.DD5.1.x264-CtrlHD.mkv']) {
    const result = await check([...CTRLHD.filter(n => !n.includes('S0407')), also, 'The.Wire.S0407.1080p.BluRay.DD5.1.x264-CtrlHD.mkv'], 4, 7);
    assert.equal(result.status, 'verified', `${also}: ${result.message}`);
  }
});

test('a single-episode release is untouched, even named S0407', async () => {
  const result = await check(['The.Wire.S0407.1080p.BluRay.DD5.1.x264-CtrlHD.mkv'], 4, 7);
  assert.equal(result.status, 'verified', result.message);
});

test('a three-digit episode named SSEEE only passes, checked on its own file', async () => {
  const names = [70, 71, 72].map(e => `Soul.Mate.S01${String(e).padStart(3, '0')}.720p.WEB-DL.mkv`);
  const result = await check(names, 1, 71);
  assert.equal(result.status, 'verified', result.message);
  assert.equal(result.videoName, 'Soul.Mate.S01E71.720p.WEB-DL.mkv');
  assert.equal((await check(names, 1, 71, ['Soul.Mate.S01071.720p.WEB-DL.mkv'])).status, 'blocked');
});

test('a pack that does not name the asked episode at all is checked as before', async () => {
  const result = await check(CTRLHD.filter(n => !n.includes('S0407')), 4, 7);
  assert.equal(result.status, 'verified', result.message);
});

// The port of AltMount v0.4.0's matcher: answers worked out by hand from its matches() at v0.4.0 (the first two also
// run with Python's re on its regexes).
test('AltMount v0.4.0 reads SxxEyy, NxNN and season plus episode tokens, not SSEE', () => {
  for (const [name, season, episode, reads] of [
    ['The.Wire.S0407.1080p.BluRay.DD5.1.x264-CtrlHD.mkv', 4, 7, false],
    ['The.Wire.S04E07.mp4', 4, 7, true],
    ['The.Wire.S04E06E07.mkv', 4, 7, true],
    ['The.Wire.4x07.mkv', 4, 7, true],
    ['Season 04/The Wire E07.mkv', 4, 7, true],
    ['The.Wire.S03E07.mkv', 4, 7, false],
    ['The.Wire.S03E07.Season.4.Episode.7.mkv', 4, 7, false],
  ] as const) assert.equal(altMountReadsEpisode(name, season, episode), reads, name);
});
