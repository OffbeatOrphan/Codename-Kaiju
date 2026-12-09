// The Health check blocks, for the asked episode only, a
// release in which AltMount v0.4.0's matcher finds no file for it:
// - one video file whose name gives other episodes of the season (the pack test without a
//   "a single file is not a pack" exemption): iVy's Star Wars Clone Wars S01, a RAR5 set holding one file named S01E01-E10, which AltMount
//   reads as E01 and E10, offered for S01E04;
// - only extras: TrashEnthusiast's Rent-a-Girlfriend S01, a 7z holding only Extras/... NCED and NCOP, offered for
//   S01E41.
// The fixtures hold those files' real names (as the Health check and AltMount list them) over
// made-up bytes (tests/fixtures/archives/make.sh). Goes through the Health
// check's call (checkSource), the archive inspection and the fake news server.
// The marks of an extra: NCOP / NCED (NC OP, NCED2 ...), Creditless, or a folder named Extras, Extra, Bonus,
// Featurettes, Trailers, Deleted Scenes or Behind the Scenes; a file whose name gives an episode AltMount reads is
// never one.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { archiveFixture, nzbWithNews, type F } from './health-nzb.ts';
import { IVY_PARTS } from '../integration/parity/archive-releases.mjs';

const savedHealthChecks = configData.healthChecks;
after(() => { configData.healthChecks = savedHealthChecks; });

const IVY = 'Star Wars Clone Wars (2003) S01 1080p WEBRip 10bit EAC3 2 0 x265-iVy';
const RENT_A_GIRLFRIEND = '[TrashEnthusiast] Rent-a-Girlfriend S01 (BD 1080p HEVC Opus) [Dual-Audio]';
/** iVy's RAR5 set as posted (`.part01.rar` ...), one file inside: Star.Wars.Clone.Wars.S01E01-E10.Chapter.I.-Chapter.X... */
const ivyRar = (): F[] => IVY_PARTS.map((part, i) => ({ name: `${IVY}.part0${i + 1}.rar`, segs: 2, data: archiveFixture(part) }));
/** TrashEnthusiast's one 7z as posted, holding only Extras/... NCED and NCOP. */
const rentAGirlfriendSevenZip = (): F[] => [{ name: `${RENT_A_GIRLFRIEND}.7z`, segs: 3, data: archiveFixture('rent-a-girlfriend-extras.7z') }];
/** Loose video files, one article each. */
const loose = (names: string[]): F[] => names.map(name => ({ name, segs: 3 }));

/** The Health check of an NZB of these files (and a par2), for SxxEyy or, with no episode, as a film. */
async function check(title: string, files: F[], season?: number, episode?: number) {
  const { url, provider } = await nzbWithNews([...files, { name: `${title}.par2` }]);
  configData.healthChecks = { ...savedHealthChecks, providers: [provider] } as typeof savedHealthChecks;
  return checkSource({ nzbUrl: url, title, indexerName: 'Parity',
    episodePattern: season === undefined ? undefined : buildEpisodePattern(season, episode!) });
}

test("iVy's set, one file named S01E01-E10, is blocked for S01E04, for that episode only", async () => {
  const result = await check(IVY, ivyRar(), 1, 4);
  assert.equal(result.status, 'blocked', result.message);
  assert.equal(result.message, 'No file of the pack is S01E04: its file names S01E01 to S01E10');
  assert.equal(result.episodeOnly, true);
});

test("iVy's set passes for S01E10 and S01E01, the episodes AltMount reads in its name", async () => {
  assert.equal((await check(IVY, ivyRar(), 1, 10)).status, 'verified_stored');
  assert.equal((await check(IVY, ivyRar(), 1, 1)).status, 'verified_stored');
});

test("TrashEnthusiast's 7z, only an NCED and an NCOP under Extras, is blocked for S01E41, for that episode only", async () => {
  const result = await check(RENT_A_GIRLFRIEND, rentAGirlfriendSevenZip(), 1, 41);
  assert.equal(result.status, 'blocked', result.message);
  assert.match(result.message, /^No file of the pack is S01E41: its 2 videos are all extras/);
  assert.equal(result.episodeOnly, true);
});

test('both archives pass as films: no episode is asked', async () => {
  assert.equal((await check(IVY, ivyRar())).status, 'verified_stored');
  assert.equal((await check(RENT_A_GIRLFRIEND, rentAGirlfriendSevenZip())).status, 'verified_stored');
});

test('one loose video naming another episode of the season is blocked; naming the asked one, it passes', async () => {
  const blocked = await check('Show.S01E05', loose(['Show.S01E05.1080p.WEB.H264-GRP.mkv']), 1, 4);
  assert.equal(blocked.status, 'blocked', blocked.message);
  assert.equal(blocked.message, 'No file of the pack is S01E04: its file names S01E05');
  assert.equal((await check('Show.S01E04', loose(['Show.S01E04.1080p.WEB.H264-GRP.mkv']), 1, 4)).status, 'verified');
});

test('loose extras only (NCOP, NCED, Creditless) are blocked for an episode', async () => {
  for (const names of [
    ['[Grp] Show - NCOP1 [1080p].mkv', '[Grp] Show - NC ED [1080p].mkv'],
    ['Show.Creditless.Opening.1080p.mkv'],
  ]) {
    const result = await check('Show.S01', loose(names), 1, 4);
    assert.equal(result.status, 'blocked', `${names}: ${result.message}`);
    assert.equal(result.episodeOnly, true);
  }
});

test('an extra beside an episode file is no reason to block: the pack passes for the episode it holds', async () => {
  const result = await check('Show.S01', loose(['Show.S01E04.1080p.WEB.mkv', '[Grp] Show - NCOP [1080p].mkv']), 1, 4);
  assert.equal(result.status, 'verified', result.message);
});

test('what names no episode and is not marked an extra passes as before', async () => {
  const cases: Array<[string, string[]]> = [
    ['an obfuscated single file', ['a8Fk2LqP9zXw3RtY7mNb.mkv']],
    ['an obfuscated pack', ['a8Fk2LqP9zXw3RtY7mNb.mkv', 'Qw7Er9Ty2Ui4Op6As8Df.mkv', 'Zx1Cv3Bn5Mm7Kk9Jj0Hh.mkv']],
    ['a single file with no episode marker', ['Show.Part.Four.1080p.WEB.mkv']],
    ['a single file naming only another season', ['Show.S02E04.1080p.WEB.mkv']],
    ['a show whose name has an extra word in it', ['Trailer.Park.Show.104.1080p.mkv']],
  ];
  for (const [what, names] of cases) {
    const result = await check('Show.S01', loose(names), 1, 4);
    assert.equal(result.status, 'verified', `${what}: ${result.message}`);
  }
});

// One archive's list is never the whole release's when the NZB holds several archive sets (only on clear evidence;
// one set is not always enough either, health-archive-sets.test.ts): a season pack posted as one archive per episode,
// or with an Extras archive first, is checked on the first archive only, so it passes.
/** A season pack of one RAR5 set or one 7z per episode, E01 first; each holds Show.S01E01...mkv (make.sh). */
const perEpisode = (kind: 'rar5' | '7z'): F[] => [1, 2, 3, 4, 5].flatMap(e => {
  const base = `Show.S01E0${e}.1080p.WEB.H264-GRP`;
  return kind === '7z'
    ? [{ name: `${base}.7z`, segs: 2, data: archiveFixture('show-s01e01.7z') }]
    : [1, 2].map(p => ({ name: `${base}.part${p}.rar`, segs: 2, data: archiveFixture(`show-s01e01.part${p}.rar`) }));
});

test('a season pack of one RAR5 set per episode, E01 first, passes for S01E04', async () => {
  const result = await check('Show.S01.1080p.WEB.H264-GRP', perEpisode('rar5'), 1, 4);
  assert.equal(result.status, 'verified_stored', result.message);
});

test('a season pack of one 7z per episode, E01 first, passes for S01E04', async () => {
  const result = await check('Show.S01.1080p.WEB.H264-GRP', perEpisode('7z'), 1, 4);
  assert.equal(result.status, 'verified_stored', result.message);
});

test('a season pack of 7z files with an Extras.7z listed first passes for S01E04', async () => {
  const extras: F = { name: 'Show.S01.Extras.7z', segs: 3, data: archiveFixture('rent-a-girlfriend-extras.7z') };
  const result = await check('Show.S01.1080p.WEB.H264-GRP', [extras, ...perEpisode('7z')], 1, 4);
  assert.equal(result.status, 'verified_stored', result.message);
});
