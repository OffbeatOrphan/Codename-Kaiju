// The Play-time check blocks a pack for the asked episode when its files name
// episodes of that season in a form AltMount reads (SxxEyy, NxNN) and none is the asked one, for that episode only.
// AltMount imports such a pack and finds no file for the episode: a 7z of S01E01
// to S01E08, offered for S01E71 of another show of the same name. The fixture
// holds the pack's 8 file names in its folder, as AltMount lists them
// (tests/fixtures/archives/make.sh). Goes through the
// Play-time check's call (checkSource), the archive inspection and the fake news server.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { archiveFixture, nzbWithNews, type F } from './health-nzb.ts';

const savedHealthChecks = configData.healthChecks;
after(() => { configData.healthChecks = savedHealthChecks; });

const BLOOM = 'Soul.Mate.S01.720p.NF.WEB-DL.DDP5.1.H.264-BLOOM';
/** The BLOOM 7z's volumes, posted under a hash name as the real pack was (9jqZww61pQz9tbPciYW6fuWuMtgtzlXY.7z.001...). */
const bloom7z = (): F[] => [1, 2, 3].map(i => ({ name: `9jqZww61pQz9tbPciYW6fuWuMtgtzlXY.7z.00${i}`, segs: 2, data: archiveFixture(`soul-mate-bloom.7z.00${i}`) }));
const side = (): F[] => [{ name: `${BLOOM}.nfo` }, { name: `${BLOOM}.par2` }];
/** Loose video files, one article each. */
const loose = (names: string[]): F[] => names.map(name => ({ name, segs: 3 }));
const episodes = (form: (e: string) => string) => ['01', '02', '03', '04', '05', '06', '07', '08'].map(e => form(e));

/** The Play-time check of an NZB of these files for SxxEyy, every article on the fake news server. */
// Multi-episode files are listed, fixed: there is no switch to run these under both ways.
async function check(files: F[], season: number, episode: number) {
  const { url, provider } = await nzbWithNews([...files, ...side()]);
  configData.healthChecks = { ...savedHealthChecks, providers: [provider] } as typeof savedHealthChecks;
  return checkSource({ nzbUrl: url, title: BLOOM, indexerName: 'Parity', episodePattern: buildEpisodePattern(season, episode) });
}

test("the BLOOM 7z, holding S01E01 to S01E08, is blocked for S01E71, for that episode only", async () => {
  const result = await check(bloom7z(), 1, 71);
  assert.equal(result.status, 'blocked', result.message);
  assert.match(result.message, /S01E71/);
  assert.equal(result.episodeOnly, true);
});

test('the same BLOOM 7z passes for S01E03, an episode it holds', async () => {
  const result = await check(bloom7z(), 1, 3);
  assert.equal(result.status, 'verified_stored', result.message);
});

test('a pack of loose videos naming S01E01 to S01E08 is blocked for S01E71 and passes for S01E03', async () => {
  const names = episodes(e => `Soul.Mate.S01E${e}.720p.NF.WEB-DL.DDP5.1.H.264-BLOOM.mkv`);
  const blocked = await check(loose(names), 1, 71);
  assert.equal(blocked.status, 'blocked', blocked.message);
  assert.equal(blocked.episodeOnly, true);
  assert.equal((await check(loose(names), 1, 3)).status, 'verified', 'E03 is in it');
});

test('NxNN names are read as AltMount reads them', async () => {
  const names = episodes(e => `Soul.Mate.1x${e}.720p.WEB.mkv`);
  assert.equal((await check(loose(names), 1, 71)).status, 'blocked');
  assert.equal((await check(loose(names), 1, 3)).status, 'verified');
});

test('files with no episode markers pass as today', async () => {
  const names = episodes(e => `Soul.Mate.Part.${e}.720p.WEB.mkv`);
  const result = await check(loose(names), 1, 71);
  assert.equal(result.status, 'verified', result.message);
});

test("files naming another season's episodes only are not this season's evidence: they pass as today", async () => {
  const names = episodes(e => `Soul.Mate.S02E${e}.720p.WEB.mkv`);
  const result = await check(loose(names), 1, 71);
  assert.equal(result.status, 'verified', result.message);
});
