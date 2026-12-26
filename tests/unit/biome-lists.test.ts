// A Biome's answers where its lists and hunts are made: the list's rule (every list asks it), the hunt's candidates and
// the Gemini. What a viewer sees through the whole app is tests/integration/biome-order.mjs; the order's own cases are
// biome-order.test.ts. The release names are made up.
// Run: npm run test:unit
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { redirectConfigDir } from './redirect-config.ts';
import type { BiomePicks } from '../../src/biome/picks.ts';

const redirected = redirectConfigDir('biome-lists-');
after(() => redirected.restore());
const { configData } = await import('../../src/config/index.ts');
const { listRuleForTitle, titleFactsOf } = await import('../../src/addon/listRule.ts');
const { biomeOf, inHuntOrder } = await import('../../src/play/biomeHunt.ts');
const { isGemini } = await import('../../src/play/gemini.ts');
const { neverPlaysEntry } = await import('../../src/addon/streamBuilder.ts');

const GB = 1e9;
const NAME = 'Quiet.Harbor.2021';
const DV_HDR = `${NAME}.2160p.WEB-DL.DV.HDR10.H.265-AAAA`;
const HDR = `${NAME}.2160p.WEB-DL.HDR10.H.265-BBBB`;
const DV = `${NAME}.2160p.WEB-DL.DV.H.265-CCCC`;
const FHD = `${NAME}.1080p.WEB-DL.H.264-DDDD`;
const CAM = `${NAME}.1080p.CAM.x264-EEEE`;
const DUB = `${NAME}.FRENCH.1080p.WEB-DL.H.264-FFFF`;

const PICKS: BiomePicks = {
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['4k']], source: [], service: [],
  color: [['dvHdr'], ['hdr']], extras: [], maxGbPerHour: null, holdOn: 'sharpness',
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
};
const OLD_THREE = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} } };
const answered = (changed: Partial<BiomePicks> = {}) => { configData.filters = { ...OLD_THREE, picks: { ...PICKS, ...changed } } as never; };
beforeEach(() => { configData.filters = structuredClone(OLD_THREE) as never; });

const found = (title: string, size = 10 * GB, more = {}) => ({ title, size, link: `http://indexer.invalid/${title}/${size}`, indexerName: 'One', pubDate: '', ...more });
const ruleOf = (info = {}) => listRuleForTitle({ manifestKey: 'a-test', type: 'movie', imdbId: 'tt0000001' },
  titleFactsOf({ year: '2021', originalLanguage: 'en', runtime: 7200, ...info } as never, { type: 'movie', imdbId: 'tt0000001', title: 'Quiet Harbor', year: '2021', otherNames: { names: [] } } as never));
const names = (list: { title: string }[]) => list.map((r) => r.title);

test('the list follows the answers, and what never plays is in neither the list nor the hunt', () => {
  const all = [CAM, DV, FHD, DUB, HDR, DV_HDR].map((t) => found(t));
  answered();
  const { rule } = ruleOf();
  assert.deepEqual(names(rule.keeps(all)), [DV_HDR, HDR, FHD, DV]);
  assert.deepEqual(names(rule.candidates(all)), [DV_HDR, HDR, FHD, DV]);
});

test('once the questions are answered, a hidden resolution and the entries per resolution no longer count', () => {
  configData.filters = { ...OLD_THREE, enabledPriorities: { resolution: { '4k': false } }, maxStreamsPerResolution: 1 } as never;
  const all = [found(DV_HDR), found(HDR), found(FHD, 4 * GB), found(FHD, 3 * GB)];
  assert.deepEqual(names(ruleOf().rule.keeps(all)), [FHD], 'the three old settings, as before the answers');
  configData.filters = { ...(configData.filters as object), picks: PICKS } as never;
  assert.deepEqual(names(ruleOf().rule.keeps(all)), [DV_HDR, HDR, FHD, FHD]);
});

test('3D is a last resort the person can switch on; a disc image never plays, whatever the answers', () => {
  const threeD = `${NAME}.1080p.3D.HSBS.BluRay.x264-GGGG`, disc = `${NAME}.COMPLETE.UHD.BLURAY-HHHH`;
  answered({ lastResort: { ...PICKS.lastResort, threeD: true } });
  assert.deepEqual(names(ruleOf().rule.keeps([found(threeD), found(disc), found(FHD)])), [FHD, threeD]);
});

test('a list of only what never plays holds no sure Source, so the backup indexers are asked, and it says how many were left out', () => {
  answered();
  const { rule } = ruleOf();
  assert.equal(rule.holdsSure([found(CAM), found(DUB)]), false);
  assert.equal(rule.leftOut([found(CAM), found(DUB)]), 2);
  assert.equal(rule.holdsSure([found(CAM), found(FHD)]), true);
  assert.equal(rule.leftOut([]), 0);
  configData.filters = structuredClone(OLD_THREE) as never;
  assert.equal(ruleOf().rule.leftOut([found(CAM)]), 0, 'a Biome without answers leaves nothing out');
});

test('the indexer\'s languages count: a copy it says is French is a dub', () => {
  answered();
  assert.deepEqual(names(ruleOf().rule.keeps([found(FHD, 4 * GB, { indexerLanguages: ['French'] }), found(HDR)])), [HDR]);
});

test('the size limit goes by the title\'s length, from TMDB or another service; the hunt knows it too', () => {
  answered({ maxGbPerHour: 8 });
  const { rule, play } = ruleOf(); // two hours: 16 GB
  const all = [found(DV_HDR, 30 * GB), found(FHD, 10 * GB)];
  assert.deepEqual(names(rule.keeps(all)), [FHD, DV_HDR]);
  assert.equal(biomeOf(play)?.title.minutes, 120);
  play.length = 5 * 3600; // TMDB's own length counts first: 40 GB
  assert.deepEqual(names(rule.keeps(all)), [DV_HDR, FHD]);
});

test('a remade show\'s pack without a year stays last, and no pack is judged by its whole size', () => {
  answered({ maxGbPerHour: 8 });
  const show = (tags: string) => `Quiet.Harbor.${tags}`;
  const asked = { type: 'series', imdbId: 'tt0000002', title: 'Quiet Harbor', year: '2021', season: 1, episode: 2, otherNames: { names: [] } };
  const { rule } = listRuleForTitle({ manifestKey: 'a-test', type: 'series', imdbId: 'tt0000002', season: 1, episode: 2 },
    titleFactsOf({ year: '2021', originalLanguage: 'en', runtime: 3600, hasRemake: true } as never, asked as never));
  const yearless = show('S01.2160p.WEB-DL.DV.HDR10.H.265-AAAA'), pack = show('2021.S01.2160p.WEB-DL.HDR10.H.265-BBBB'), one = show('2021.S01E02.1080p.WEB-DL.H.264-DDDD');
  const list = [found(yearless, 60 * GB, { isSeasonPack: true, estimatedEpisodeSize: 6 * GB }), found(one, 3 * GB), found(pack, 50 * GB, { isSeasonPack: true, estimatedEpisodeSize: 5 * GB })];
  assert.deepEqual(names(rule.keeps(list)), [pack, one, yearless]);
});

test('a hunt puts a list\'s candidates in the order of the answers as they are now', () => {
  const { rule, play } = ruleOf();
  const listed = rule.candidates([CAM, DV, HDR, DV_HDR].map((t) => found(t)));
  assert.equal(inHuntOrder(play, listed), listed, 'a Biome without answers: the list as it is');
  answered();
  assert.deepEqual(names(inHuntOrder(play, listed)), [DV_HDR, HDR, DV]);
});

const candidate = (title: string, size = 10 * GB, more = {}) => ({ nzbUrl: `u:${title}`, title, indexerName: 'One', size, ...more });
test('a Gemini is never on a lower level, nor one that never plays, and keeps its size, cut and no-dub checks', () => {
  answered();
  const biome = biomeOf(ruleOf().play);
  const as = (ready: string, above: string, size = 10 * GB) => isGemini(candidate(ready, size), candidate(above), biome);
  const other = HDR.replace('BBBB', 'IIII');
  assert.equal(as(other, HDR), true);
  assert.equal(as(DV_HDR, HDR), true, 'a better one');
  assert.equal(as(HDR, DV_HDR), false, 'a lower level of color');
  assert.equal(as(DV, HDR), false);
  assert.equal(as(FHD, HDR), false);
  assert.equal(as(CAM, CAM), false, 'never plays');
  assert.equal(as(other, HDR, 7 * GB), false, 'under three quarters of the size');
  assert.equal(as(other.replace('2160p', 'EXTENDED.2160p'), HDR), false, 'another cut');
});

test('two colors the person called equally good are each other\'s Gemini; without answers the old rule stays', () => {
  answered({ color: [['dvHdr', 'hdr']] });
  assert.equal(isGemini(candidate(HDR), candidate(DV_HDR), biomeOf(ruleOf().play)), true);
  assert.equal(isGemini(candidate(HDR), candidate(DV_HDR)), false);
});

test('neverPlaysEntry says Source / Sources in GLOSSARY words', () => {
  assert.equal(
    neverPlaysEntry(1, 'Cabin').title,
    '1 Source found, but your answers for Cabin say never to play it. You can change them under Biomes in Codename: Kaiju.',
  );
  assert.equal(
    neverPlaysEntry(2, undefined).title,
    '2 Sources found, but your answers say never to play any of them. You can change them under Biomes in Codename: Kaiju.',
  );
});
