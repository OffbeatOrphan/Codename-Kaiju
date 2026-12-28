// A release's name and what its indexer says about it become the facts a Biome's order goes by. Every name here is made
// up. Each table row says only the facts it is about; the traps are names that hold a word without meaning it.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/release-facts.test.ts
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { BiomePicks, ReleaseFacts } from '../../src/biome/picks.ts';
import { inOrder } from '../../src/biome/order.ts';
import { BADLY_MADE_GROUPS, TRUSTED_GROUPS } from '../../src/biome/releaseGroups.ts';
import { factsOf } from '../../src/biome/releaseFacts.ts';

type Row = [title: string, facts: Partial<ReleaseFacts>];

/** Only the facts a row is about are compared, and one failure shows every row that is wrong. One test for a table:
 *  with a test for each row the runner's forced exit loses the last of them. */
function check(name: string, rows: Row[]): void {
  test(name, () => {
    const facts = rows.map(([title, want]): Row => {
      const all = factsOf({ title });
      return [title, Object.fromEntries(Object.keys(want).map((k) => [k, all[k as keyof ReleaseFacts]]))];
    });
    assert.deepEqual(facts, rows);
  });
}

test('a plain name gives every fact, and nothing it does not say', () => {
  assert.deepEqual(factsOf({ title: 'Paper.Lantern.2019.1080p.BluRay.x264-NOBODY' }), {
    languages: [], severalLanguages: false, dubbed: false, subtitles: [],
    sharpness: '1080p', source: 'bluray', service: undefined, color: 'sdr',
    hybrid: false, imax: false, longer: false, atmos: false, trusted: false,
    cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false,
  });
  assert.equal(factsOf({ title: '' }).sharpness, 'Unknown');
});

check('sharpness', [
  ['Paper.Lantern.2019.2160p.WEB-DL-NOBODY', { sharpness: '4k' }],
  ['Paper.Lantern.2019.1440p.WEB-DL-NOBODY', { sharpness: '1440p' }],
  ['Paper.Lantern.2019.810p.WEB-DL-NOBODY', { sharpness: '720p' }],
  ['Paper.Lantern.2019.480p.WEB-DL-NOBODY', { sharpness: 'lower' }],
  ['Paper.Lantern.2019.WEB-DL-NOBODY', { sharpness: 'Unknown' }],
]);

check('source', [
  ['Paper.Lantern.2019.2160p.UHD.BluRay.REMUX.HEVC-NOBODY', { source: 'remux' }],
  ['Paper.Lantern.2019.2160p.Hybrid.UHD.BluRay.REMUX.HEVC-NOBODY', { source: 'remux', hybrid: true }],
  ['Paper.Lantern.2019.1080p.BDRip.x265-NOBODY', { source: 'bluray' }],
  ['Paper.Lantern.2019.1080p.WEBRip.x265-NOBODY', { source: 'web' }],
  ['Paper.Lantern.2019.1080p.WEB.h264-NOBODY', { source: 'web' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.H.265.REMUX-NOBODY', { source: 'web' }],
  ['The.Paper.Web.2019.1080p.BluRay.REMUX.AVC-NOBODY', { source: 'remux' }],
  ['Paper.Lantern.2019.1080p.HDTV.x264-NOBODY', { source: 'other' }],
  ['Paper.Lantern.2019.1080p.x264-NOBODY', { source: 'other' }],
]);

check('service', [
  ['Paper.Lantern.2019.1080p.HMAX.WEB-DL.DDP5.1-NOBODY', { service: 'hmax' }],
  ['Paper.Lantern.2019.1080p.MAX.WEB-DL.DDP5.1-NOBODY', { service: 'hmax' }],
  ['Paper.Lantern.2019.1080p.NF.WEB-DL.DDP5.1-NOBODY', { service: 'nf' }],
  ['Paper.Lantern.S01E02.1080p.ATVP.WEB-DL-NOBODY', { service: 'atvp' }],
  ['Paper.Lantern.S01E02.1080p.ATVp.WEB-DL-NOBODY', { service: 'atvp' }],
  ['Paper Lantern 2019 1080p AMZN WEBRip x264-NOBODY', { service: 'amzn' }],
  ['Paper.Lantern.2019.AMZN.1080p.WEBRip.x264-NOBODY', { service: 'amzn' }],
  ['Paper.Lantern.2019.1080p.DSNP.WEB-DL-NOBODY', { service: 'dsnp' }],
  ['Paper.Lantern.2019.1080p.HULU.WEB-DL-NOBODY', { service: 'hulu' }],
  ['Paper.Lantern.2019.1080p.PCOK.WEB-DL-NOBODY', { service: 'pcok' }],
  ['Paper.Lantern.2019.1080p.PMTP.WEB-DL-NOBODY', { service: 'pmtp' }],
  ['paper.lantern.s01e02.1080p.nf.web-dl.h264-nobody', { service: 'nf' }],
  // A service nobody can pick is none, and a word of the title is not one
  ['Paper.Lantern.2019.1080p.CR.WEB-DL-NOBODY', { service: undefined }],
  ['Paper.MAX.2019.1080p.WEB-DL-NOBODY', { service: undefined }],
  ['PAPER.LANTERN.S01E02.MAX.RETURNS.1080p.WEB-DL-NOBODY', { service: undefined }],
]);

check('color', [
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.HDR.H.265-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.HDR10Plus.H.265-NOBODY', { color: 'dvHdr' }],
  // Dolby Vision alone: a disc always has HDR under it, a service does not
  ['Paper.Lantern.2019.2160p.UHD.BluRay.REMUX.DV.HEVC-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.BluRay.DoVi.x265-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.NF.WEB-DL.DV.H.265-NOBODY', { color: 'dv' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.H.265.REMUX-NOBODY', { color: 'dv' }],
  ['Paper.Lantern.2019.2160p.DV.H.265-NOBODY', { color: 'dv' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.HDR10.H.265-NOBODY', { color: 'hdr' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.HDR10+.H.265-NOBODY', { color: 'hdr' }],
  ['Paper.Lantern.2019.2160p.HLG.HDTV.H.265-NOBODY', { color: 'hdr' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.HLG.H.265-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.SDR.WEB-DL.H.265-NOBODY', { color: 'sdr' }],
  ['Paper.Lantern.2019.1080p.WEB-DL.10bit.H.265-NOBODY', { color: 'sdr' }],
]);

check('extras', [
  ['Paper.Lantern.2019.HYBRiD.2160p.WEB-DL-NOBODY', { hybrid: true }],
  ['Paper_Lantern_2019_Hybrid_1080p_BluRay_x264-NOBODY', { hybrid: true }],
  ['The.Hybrid.2019.1080p.BluRay-NOBODY', { hybrid: false }],
  ['Paper.Lantern.2019.IMAX.2160p.WEB-DL-NOBODY', { imax: true }],
  ['Paper.Lantern.IMAX.2019.2160p.WEB-DL-NOBODY', { imax: true }],
  ['IMAX.Lanterns.2019.2160p.WEB-DL-NOBODY', { imax: false }],
  ['Paper.Lantern.2019.EXTENDED.1080p.BluRay-NOBODY', { longer: true }],
  ['Paper.Lantern.Extended.2019.1080p.BluRay-NOBODY', { longer: true }],
  ['Paper.Lantern.2019.Directors.Cut.1080p.BluRay-NOBODY', { longer: true }],
  ["Paper Lantern 2019 Director's Cut 1080p BluRay-NOBODY", { longer: true }],
  ['Paper.Lantern.2019.DC.1080p.BluRay-NOBODY', { longer: true }],
  ['Paper.Lantern.2019.Theatrical.Cut.1080p.BluRay-NOBODY', { longer: false }],
  ['Paper.Lantern.2019.Remastered.1080p.BluRay-NOBODY', { longer: false }],
  ['The.Extended.Lantern.S01E02.1080p.WEB-DL-NOBODY', { longer: false }],
  ['DC.Lanterns.2019.1080p.WEB-DL-NOBODY', { longer: false }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DDP5.1.Atmos-NOBODY', { atmos: true }],
  ['Paper.Lantern.2019.2160p.BluRay.TrueHD.7.1.Atmos-NOBODY', { atmos: true }],
  ['Paper.Lantern.2019.2160p.BluRay.TrueHD.7.1-NOBODY', { atmos: false }],
]);

check('last resorts', [
  ['Paper.Lantern.2019.HDCAM.x264-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.1080p.TELESYNC.x264-NOBODY', { cinema: true }],
  ['Cam.2019.1080p.NF.WEB-DL-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.3D.1080p.BluRay.HSBS-NOBODY', { threeD: true }],
  ['Paper.Lantern.3D.2019.1080p.BluRay.x264-NOBODY', { threeD: false }],
  ['Paper.Lantern.2019.HC.1080p.WEBRip-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.2019.KORSUB.1080p.WEBRip-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.2019.1080p.WEBRip.Hardsubbed-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.2019.1080p.WEB-DL.ESub-NOBODY', { burnedIn: false }],
  ['HC.Lanterns.2019.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['Paper.Lantern.2019.2160p.UPSCALED.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.2019.2160p.Ai-Enhanced.x265-NOBODY', { aiUpscale: true }],
  ['The.Upscale.2019.1080p.WEB-DL-NOBODY', { aiUpscale: false }],
]);

check('languages in the name', [
  ['Paper.Lantern.2019.German.1080p.BluRay-NOBODY', { languages: ['de'], severalLanguages: false }],
  ['Paper.Lantern.2019.ITA.ENG.1080p.BluRay-NOBODY', { languages: ['en', 'it'], severalLanguages: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL-NOBODY', { languages: [], severalLanguages: false }],
  // German and the original: DL is Dual Language there, and Download in WEB-DL
  ['Paper.Lantern.2019.German.DL.1080p.BluRay-NOBODY', { languages: ['de'], severalLanguages: true }],
  ['Paper.Lantern.2019.German.DL.1080p.WEB-DL-NOBODY', { languages: ['de'], severalLanguages: true }],
  ['Paper.Lantern.2019.German.1080p.WEB-DL-NOBODY', { languages: ['de'], severalLanguages: false }],
  ['Paper.Lantern.2019.German.1080p.WEB.DL-NOBODY', { languages: ['de'], severalLanguages: false }],
  ['Paper.Lantern.2019.MULTi.1080p.BluRay-NOBODY', { languages: [], severalLanguages: true }],
  ['Paper.Lantern.2019.Dual.Audio.1080p.BluRay-NOBODY', { languages: [], severalLanguages: true }],
  ['Paper.Lantern.2019.MULTi.FRENCH.1080p.BluRay-NOBODY', { languages: ['fr'], severalLanguages: true }],
  ['Paper.Lantern.2019.Multi.Subs.1080p.BluRay-NOBODY', { languages: [], severalLanguages: false }],
  // A language of the title is not one of the copy
  ['The.Danish.Lantern.2019.1080p.BluRay-NOBODY', { languages: [] }],
  ['The.Danish.Lantern.2019.Danish.1080p.BluRay-NOBODY', { languages: ['da'] }],
  ['The.Danish.Lantern.2019.German.1080p.BluRay-NOBODY', { languages: ['de'] }],
]);

check('subtitles in the name are no voices', [
  ['Paper.Lantern.2019.1080p.WEB-DL.ESub-NOBODY', { languages: [], subtitles: ['en'] }],
  ['Paper.Lantern.2019.NL.Subs.1080p.WEB-DL-NOBODY', { languages: [], subtitles: ['nl'] }],
  ['Paper.Lantern.2019.VOSTFR.1080p.WEB-DL-NOBODY', { languages: [], subtitles: ['fr'] }],
  ['Paper.Lantern.2019.KORSUB.1080p.WEBRip-NOBODY', { languages: [], subtitles: ['ko'] }],
  ['Paper.Lantern.2019.German.Subbed.1080p.WEB-DL-NOBODY', { languages: [], subtitles: ['de'] }],
  ['Paper.Lantern.2019.Japanese.ENSUB.1080p.BluRay-NOBODY', { languages: ['ja'], subtitles: ['en'] }],
  // Spoken too, so it is both
  ['Paper.Lantern.2019.ITA.ENG.1080p.WEB-DL.EngSub-NOBODY', { languages: ['en', 'it'], subtitles: ['en'] }],
  ['Paper.Lantern.2019.ENG.JAP.Sub.ITA.1080p.BluRay-NOBODY', { languages: ['en', 'ja', 'it'] }],
]);

check('dubs', [
  ['Paper.Lantern.2019.DUBBED.1080p.BluRay-NOBODY', { dubbed: true, languages: [] }],
  ['Paper.Lantern.2019.English.Dub.1080p.BluRay-NOBODY', { dubbed: true, languages: ['en'] }],
  ['Paper.Lantern.2019.MULTi.1080p.BluRay-NOBODY', { dubbed: false }],
  ['Rub.a.Dub.2019.1080p.BluRay-NOBODY', { dubbed: false }],
]);

test('what the indexer says of the languages counts when the name says none', () => {
  const said = { indexerLanguages: ['English', 'French'], indexerSubtitles: ['Dutch', 'English'] };
  const voices = (title: string) => {
    const { languages, severalLanguages, subtitles } = factsOf({ title, ...said });
    return { languages, severalLanguages, subtitles };
  };
  assert.deepEqual(voices('Paper.Lantern.2019.1080p.WEB-DL-NOBODY'), { languages: ['en', 'fr'], severalLanguages: false, subtitles: ['nl', 'en'] });
  for (const several of ['MULTi', 'Dual.Audio']) {
    assert.deepEqual(voices(`Paper.Lantern.2019.${several}.1080p.WEB-DL-NOBODY`), { languages: ['en', 'fr'], severalLanguages: true, subtitles: ['nl', 'en'] }, 'the name still says there are several: the indexer may name the dub alone');
  }
  assert.deepEqual(voices('Paper.Lantern.2019.German.1080p.WEB-DL-NOBODY'), { languages: ['de'], severalLanguages: false, subtitles: ['nl', 'en'] }, 'the name goes first');
});

test('an indexer\'s words for a language become its code', () => {
  const codes = (...said: string[]) => factsOf({ title: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY', indexerSubtitles: said }).subtitles;
  assert.deepEqual(codes('English', 'english (US)', 'en', 'eng', 'en-GB'), ['en'], 'once each');
  assert.deepEqual(codes('Spanish (ES)', 'Spanish'), ['es']);
  assert.deepEqual(codes('Spanish (Latin America)'), ['es-419']);
  assert.deepEqual(codes('es-MX'), ['es-419']);
  assert.deepEqual(codes('Portuguese (BR)'), ['pt']);
  assert.deepEqual(codes('Norwegian Bokmal'), ['no']);
  assert.deepEqual(codes('nb'), ['no']);
  assert.deepEqual(codes('Chinese (Simplified)', 'Mandarin', 'Cantonese', 'TW'), ['zh']);
  assert.deepEqual(codes('Unknown (he)'), ['he']);
  assert.deepEqual(codes('Filipino', 'Tagalog', 'tl', 'fil', 'tgl'), ['fil']);
  assert.deepEqual(codes('Unknown', '', 'Klingonish', 'Hans'), [], 'nothing that is no language');
  assert.deepEqual(codes('und', 'Unknown (und)', 'mul', 'zxx', 'mis', 'en_12', 'ab-c1'), [], 'nor a code for none, for several, or a broken one');
  assert.deepEqual(codes('constructor', '__proto__', 'toString', 'hasOwnProperty'), [], 'object property names are not languages');
});

test('object property names from an indexer do not turn an original-language copy into an unwanted dub', () => {
  const picks: BiomePicks = {
    screenSharpness: '4k', screenColor: 'dv',
    languages: [['en']], foreign: 'original', dubs: false, sharpness: [], source: [], service: [], color: [], extras: [],
    maxGbPerHour: null, holdOn: 'sharpness',
    lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
  };
  const facts = factsOf({
    title: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY',
    indexerLanguages: ['constructor', '__proto__'],
    indexerSubtitles: ['constructor', '__proto__'],
  });
  assert.deepEqual(facts.languages, []);
  assert.deepEqual(facts.subtitles, []);
  const kept = inOrder([{ name: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY', size: 4_000_000_000, facts }], picks, { originalLanguage: 'ja' });
  assert.equal(kept.length, 1);
});

check('release groups', [
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON', { trusted: true, badlyMade: false }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-don', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-D-Z0N3', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-YIFY', { trusted: false, badlyMade: true }],
  ['Paper Lantern 2019 1080p WEBRip x265-YTS.MX', { badlyMade: true }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x265-Pahe.in', { badlyMade: true }],
  ['Paper.Lantern.2019.1080p.BluRay.DTS-WiKi', { badlyMade: true }],
  // Posted again by someone else, who puts a word of their own behind the name
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON-Obfuscated', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON-Scrambled-Obfuscated', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON.mkv-ABC', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-YIFY-AsRequested', { badlyMade: true }],
  // Only the group's place counts
  ['Don.2019.1080p.BluRay.x264-NOBODY', { trusted: false }],
  ['Paper.Lantern.2019.Scene.1080p.BluRay.x264-NOBODY', { badlyMade: false }],
  ['Paper-Don-2019-1080p-BluRay-x264-NOBODY', { trusted: false }],
  ['Paper.Lantern.2019.1080p.BluRay.x264', { trusted: false, badlyMade: false }],
]);

test('no group is on both lists, and none is on one twice', () => {
  const trusted = TRUSTED_GROUPS.map((g) => g.toLowerCase()), badlyMade = BADLY_MADE_GROUPS.map((g) => g.toLowerCase());
  assert.deepEqual(trusted.filter((g) => badlyMade.includes(g)), []);
  assert.equal(new Set(trusted).size, trusted.length);
  assert.equal(new Set(badlyMade).size, badlyMade.length);
  assert.ok(trusted.length > 100 && badlyMade.length > 100);
});

test('a hostile name of 50,000 letters is read in no time', () => {
  for (const part of ['1.', 'a-', '[a]', 'S01E01.', 'sub ', 'DL.', '-DON-1', 'extended_', '漢']) {
    const title = part.repeat(Math.ceil(50_000 / part.length));
    const before = process.cpuUsage();
    factsOf({ title, indexerLanguages: [title], indexerSubtitles: [title, `(${title}`] });
    const { user, system } = process.cpuUsage(before);
    assert.ok((user + system) / 1000 < 250, `${JSON.stringify(part)}: ${(user + system) / 1000} ms`);
  }
});

test('hostile interior whitespace and an unclosed parenthesis in indexer languages resolve in single-digit ms', () => {
  const padded = `English${' '.repeat(15_000)}(`;
  const nearCap = `English${' '.repeat(50)}(`;
  const start = performance.now();
  const facts = factsOf({
    title: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY',
    indexerLanguages: [padded, nearCap],
    indexerSubtitles: [padded, nearCap],
  });
  const elapsedMs = performance.now() - start;
  assert.deepEqual(facts.languages, []);
  assert.deepEqual(facts.subtitles, []);
  assert.ok(elapsedMs < 10, `expected < 10 ms, took ${elapsedMs.toFixed(2)} ms`);
});
