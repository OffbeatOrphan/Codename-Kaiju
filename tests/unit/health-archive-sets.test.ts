// An archive's file list refuses a release only when the NZB holds one archive set. Counted by file name alone, one
// set whose files have random names, or a subs.rar beside the main set, would count as several, so a pack without the
// asked episode would pass and AltMount refuse it. The header read of a RAR
// part also names only the episode that part holds, never the whole set, so a RAR list counts only when its files fill
// the set. Goes through the Health check's call (checkSource), the archive inspection and the fake news server.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { archiveFixture, nzbWithNews, upToR97, type F } from './health-nzb.ts';
import { IVY_PARTS } from '../integration/parity/archive-releases.mjs';

const savedHealthChecks = configData.healthChecks;
after(() => { configData.healthChecks = savedHealthChecks; });

/** The Health check of an NZB of these files for SxxEyy. */
async function check(files: F[], season: number, episode: number) {
  const { url, provider } = await nzbWithNews(files);
  configData.healthChecks = { ...savedHealthChecks, providers: [provider] } as typeof savedHealthChecks;
  return checkSource({ nzbUrl: url, title: 'Show.S01', indexerName: 'Parity', episodePattern: buildEpisodePattern(season, episode) });
}
async function blocked(files: F[], season: number, episode: number, reason: RegExp) {
  const result = await check(files, season, episode);
  assert.equal(result.status, 'blocked', result.message);
  assert.match(result.message, reason);
  assert.equal(result.episodeOnly, true);
}
async function passes(files: F[], season: number, episode: number) {
  const result = await check(files, season, episode);
  assert.equal(result.status, 'verified_stored', result.message);
}

/** Random names as posters write them (Parasite's 96 parts, Amélie's and Pan's Labyrinth's files). */
const RANDOM = ['5baed1d96e67c3022da58e2ebe084361', '659589efe8ef46a95633340a18f1bdd7', '59caa24a1d92b61066d381ab708def85',
  '91184adf22a3ad9a505812cbc90f2302', 'ce7d92dab63419789b2354a6dfe79cbe', 'vHLSwwhjqTEOTYO4G9xkNI9UDS', 'k9sfEHA27CQ1VIvAG77ty2M6WH6NVC'];
const bloom = [1, 2, 3].map(i => archiveFixture(`soul-mate-bloom.7z.00${i}`));
/** The BLOOM pack, S01E01 to S01E08 in a 7z cut in three. */
const bloom7z = (): F[] => bloom.map((data, i) => ({ name: `9jqZww61pQz9tbPciYW6fuWuMtgtzlXY.7z.00${i + 1}`, segs: 2, data }));
/** iVy's RAR5 set, one file inside named S01E01-E10, its parts named by `name`. */
const ivy = (name: (i: number) => string): F[] => IVY_PARTS.map((part, i) => ({ name: name(i), segs: 2, data: archiveFixture(part) }));
/** S01E01 to S01E04 in one RAR5 set, its parts named by `name`. */
const rarPack = (name: (i: number) => string): F[] => [1, 2, 3, 4, 5, 6, 7].map((p, i) => ({ name: name(i), segs: 2, data: archiveFixture(`show-s01-pack.part${p}.rar`) }));
const NOT_E71 = /^No file of the pack is S01E71: its files name S01E01 to S01E08$/;
const NOT_E04 = /^No file of the pack is S01E04: its file names S01E01 to S01E10$/;

test('a pack of other episodes is blocked with a subtitle, proof or sample archive beside it', async () => {
  for (const side of ['soul.mate.s01.720p-bloom.subs.rar', 'bloom-soul.mate.s01-subs.rar', 'soul.mate.s01.720p-bloom.proof.rar', 'soul.mate.s01-sample.rar', 'soul.mate.s01.vobsubs.7z']) {
    await blocked([...bloom7z(), { name: side, bytes: 50 }], 1, 71, NOT_E71);
  }
});

test('the same pack passes for an episode it holds', async () => {
  await passes([...bloom7z(), { name: 'soul.mate.s01.720p-bloom.subs.rar', bytes: 50 }], 1, 3);
});

test('a pack of other episodes in one random-named 7z, its par2 files random-named too, is blocked', async () => {
  await blocked([{ name: RANDOM[5], segs: 3, data: Buffer.concat(bloom) }, { name: RANDOM[6], bytes: 40 }, { name: RANDOM[0], bytes: 80 }], 1, 71, NOT_E71);
});

test("iVy's set with a random name per part is blocked for S01E04", async () => {
  await blocked(ivy(i => RANDOM[i]), 1, 4, NOT_E04);
});

test("iVy's set named .rar, .r00 to .r99, then .s00 on, is one set: blocked for S01E04", async () => {
  await blocked([...ivy(i => `ivy.${['rar', 'r98', 'r99', 's00', 's01', 's02'][i]}`), ...upToR97('ivy')], 1, 4, NOT_E04);
});

test("iVy's set named old style with a stem ending in part1 is one set: blocked for S01E04", async () => {
  await blocked(ivy(i => `ivy.part1.${i ? `r0${i - 1}` : 'rar'}`), 1, 4, NOT_E04);
});

test('a season pack of one random-named archive per episode passes for S01E04: one archive is not the release', async () => {
  await passes([0, 1, 2, 3, 4].map(i => ({ name: RANDOM[i], segs: 2, data: archiveFixture('show-s01e01.7z') })), 1, 4);
});

test('S01E01 to S01E04 in one RAR set pass for S01E04, properly or randomly named: a part names only its own episode', async () => {
  await passes(rarPack(i => `Show.S01.2160p.WEB.H265-GRP.part${i + 1}.rar`), 1, 4);
  await passes(rarPack(i => RANDOM[i]), 1, 4);
});

/** The first bytes of a stored RAR4 archive holding one file of `size` bytes (its high half in HIGH_UNP_SIZE). */
function rar4Header(name: string, size: number): Buffer {
  const main = Buffer.from([0, 0, 0x73, 0, 0, 13, 0, 0, 0, 0, 0, 0, 0]);
  const file = Buffer.alloc(40 + name.length);
  file[2] = 0x74; file.writeUInt16LE(0x8100, 3); file.writeUInt16LE(file.length, 5);
  file.writeUInt32LE(size % 2 ** 32, 7); file.writeUInt32LE(size % 2 ** 32, 11);
  file[25] = 0x30; file.writeUInt16LE(name.length, 26);
  file.writeUInt32LE(Math.floor(size / 2 ** 32), 32); file.writeUInt32LE(Math.floor(size / 2 ** 32), 36);
  file.write(name, 40);
  return Buffer.concat([Buffer.from('Rar!\x1a\x07\x00', 'latin1'), main, file, Buffer.alloc(200)]);
}

test('a RAR4 file over 4 GB counts at its whole size: the one wrong episode in the set is blocked', async () => {
  const GB = 1024 ** 3;
  const data = rar4Header('Show.S01E05.2160p.WEB.H265-GRP.mkv', 9 * GB);
  await blocked([{ name: 'show.rar', data, bytes: 9.3 * GB }], 1, 4, /^No file of the pack is S01E04: its file names S01E05$/);
});

// Real NZBs that count as several sets by name alone and have a side archive, by
// their names over iVy's parts; those with random names (Parasite, Your Name, Amélie, Pan's Labyrinth) are above.
test("iVy's set named as the saved NZBs with a subs or proof archive is one set: blocked for S01E04", async () => {
  for (const [base, side] of [['the.wire.s04e07.1080p.bluray.x264-rovers', 'subs'], ['stars-spy.x.family.e14.1080p', 'subs'],
    ['die.ritter.der.kokosnuss.1975.german.dl.2160p.uhd.bluray.hevc-unthevc', 'proof']]) {
    await blocked([...ivy(i => `${base}.${['rar', 'r00', 'r01', 'r02', 'r03', 'r04'][i]}`), { name: `${base}.${side}.rar`, bytes: 100 }], 1, 4, NOT_E04);
  }
});

test('two split sets, each under its own random name, are two: they pass', async () => {
  await passes(['a', 'b'].flatMap(set => bloom.map((data, i) => ({ name: `${set}${RANDOM[0]}.7z.00${i + 1}`, segs: 2, data }))), 1, 71);
});

// A side set is told by its name and its size, and its own list is never the release's.
const extras = (): F => ({ name: 'Show.S01.Extras.7z', segs: 3, data: archiveFixture('rent-a-girlfriend-extras.7z') });
const episode7z = (name: string): F => ({ name, segs: 2, data: archiveFixture('show-s01e01.7z') });

test('a pack whose own name ends in Multi-Subs is no side set: it passes with an Extras.7z first', async () => {
  await passes([extras(), { name: 'Show.S01.1080p.Multi-Subs.7z', segs: 3, data: Buffer.concat(bloom) }], 1, 5);
});

test('one archive per episode, each named Eng.Subs, passes, with an Extras.7z first or last', async () => {
  const episodes = Array.from({ length: 30 }, (_, i) => episode7z(`Show.S01E${String(i + 1).padStart(2, '0')}.Eng.Subs.7z`));
  await passes(episodes.slice(0, 2), 1, 2);
  await passes([...episodes.slice(0, 2), extras()], 1, 2);
  // Each of the 30 is small beside the rest; together they are not.
  await passes([extras(), ...episodes], 1, 2);
});

test('a small sample 7z listed first passes: its list is not the release\'s', async () => {
  const pack: F = { name: 'soul.mate.s01.7z', segs: 3, bytes: 100_000, data: Buffer.concat(bloom) };
  await passes([episode7z('soul.mate.s01-sample.7z'), pack], 1, 4);
});

// A set past .r99 whose names stand only in brackets.
test('a RAR4 set going on as .sNN is blocked as unproven when its names stand only in brackets', async () => {
  const names = ['movie.rar', 'movie.r00', 'movie.r01', 'movie.s00'];
  const fixtures = ['rar4-stored.rar', 'rar4-stored.r00', 'rar4-stored.r01', 'rar4-stored.r02'];
  const result = await check(names.map((name, i) => ({ name, segs: 2, data: archiveFixture(fixtures[i]), subject: `[PRiVATE]-[WtFnZb]-[${name}]-[${i + 1}/4] - ""` })), 1, 4);
  assert.equal(result.status, 'blocked', result.message);
  assert.equal(result.message, 'RAR4 archive');
});

test('a season in brackets ([Show.S01]) is not taken for a .sNN part: the video beside it is checked', async () => {
  for (const subject of ['[PRiVATE]-[Show.S01]-[Show.S01E04.mkv]-[1/1] - ""', '[Show.S01]-[1/1] - Show.S01E04.mkv']) {
    const result = await check([{ name: 'Show.S01E04.mkv', segs: 3, subject }], 1, 4);
    assert.equal(result.status, 'verified', `${subject}: ${result.message}`);
  }
});
