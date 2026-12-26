// The order of a Biome: made-up releases and a person's answers in, the list out, and what never plays left out.
// Each test names the releases by what sets them apart; everything else about them is the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inOrder, noWorse, type ListedRelease, type TitleToOrder } from '../../src/biome/order.ts';
import type { BiomePicks, ReleaseFacts } from '../../src/biome/picks.ts';

const GB = 1e9;
const NEVER = { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false };
/** An English speaker who takes anything, but no dub and no last resort. */
const ANYTHING: BiomePicks = {
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [], source: [], service: [], color: [], extras: [],
  maxGbPerHour: null, lastResort: NEVER, holdOn: 'sharpness',
};
const picks = (over: Partial<BiomePicks> = {}): BiomePicks => ({ ...ANYTHING, ...over });

const PLAIN: ReleaseFacts = {
  languages: [], severalLanguages: false, dubbed: false, subtitles: [], sharpness: '1080p', source: 'web', color: 'sdr',
  hybrid: false, imax: false, longer: false, atmos: false, trusted: false,
  cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false,
};
const release = (name: string, facts: Partial<ReleaseFacts> = {}, gb = 10): ListedRelease =>
  ({ name, size: gb * GB, facts: { ...PLAIN, ...facts } });

const ENGLISH: TitleToOrder = { originalLanguage: 'en', minutes: 120 };
const JAPANESE: TitleToOrder = { originalLanguage: 'ja', minutes: 120 };

/** The list's names. Every list is asked for twice, the second time with the releases the other way round: the order
 *  may not depend on how they came in. */
function list(releases: ListedRelease[], answers: BiomePicks, title = ENGLISH): string[] {
  const names = inOrder(releases, answers, title).map((r) => r.name);
  assert.deepEqual(inOrder([...releases].reverse(), answers, title).map((r) => r.name), names, 'the same list whichever way the releases came in');
  return names;
}

// ── The ten steps, each by itself ────────────────────────────────────

/** Two releases that differ in one thing only; the worse one's name comes first, so a tie would put it first. */
const STEPS: [step: string, better: Partial<ReleaseFacts>, worse: Partial<ReleaseFacts>, answers: Partial<BiomePicks>, gb?: [better: number, worse: number]][] = [
  ['1, language', { languages: ['ja'] }, { languages: ['en'] }, { dubs: true }],
  ['2, Dolby Vision without HDR', { color: 'sdr' }, { color: 'dv' }, {}],
  ['3, a switched-on last resort', {}, { cinema: true }, { lastResort: { ...NEVER, cinema: true } }],
  ['4, the size limit', {}, {}, { maxGbPerHour: 8 }, [10, 40]],
  ['5, sharpness', { sharpness: '1080p' }, { sharpness: '4k' }, { sharpness: [['1080p']] }],
  ['5, source', { source: 'web' }, { source: 'remux' }, { source: [['web']] }],
  ['5, color', { color: 'sdr' }, { color: 'hdr' }, { color: [['sdr']] }],
  ['6, service', { service: 'nf' }, { service: 'amzn' }, { source: [['web']], service: [['nf']] }],
  ['7, extras', { imax: true }, {}, { extras: [['imax']] }],
  ['8, subtitles', { subtitles: ['en'] }, { subtitles: ['fr'] }, {}],
  ['9, the sharper when none was picked', { sharpness: '1080p' }, { sharpness: '720p' }, {}],
  ['9, the better source when none was picked', { source: 'bluray' }, { source: 'web' }, {}],
  ['10, the bigger file', {}, {}, {}, [12, 10]],
];
for (const [step, better, worse, answers, [gb, worseGb] = [10, 10]] of STEPS) {
  test(`step ${step}, decides when all else is the same`, () => {
    assert.deepEqual(list([release('a, worse', worse, worseGb), release('b, better', better, gb)], picks(answers), JAPANESE), ['b, better', 'a, worse']);
  });
}

// ── Language ─────────────────────────────────────────────────────────

const SPOKEN = [
  release('says french', { languages: ['fr'] }),
  release('says german', { languages: ['de'] }),
  release('says english', { languages: ['en'] }),
  release('says japanese', { languages: ['ja'] }),
];

test('original wanted: the original language first, then the person\'s languages by level, then the others', () => {
  assert.deepEqual(list(SPOKEN, picks({ dubs: true, languages: [['en'], ['de']] }), JAPANESE),
    ['says japanese', 'says english', 'says german', 'says french']);
});

test('dubbed wanted: the person\'s languages by level, then the original, then the others', () => {
  assert.deepEqual(list(SPOKEN, picks({ foreign: 'dubbed', languages: [['en'], ['de']] }), JAPANESE),
    ['says english', 'says german', 'says japanese', 'says french']);
});

test('two languages on one level are equally good: the bigger file goes first', () => {
  const both = [release('english', { languages: ['en'] }, 10), release('german', { languages: ['de'] }, 20)];
  assert.deepEqual(list(both, picks({ foreign: 'dubbed', languages: [['en', 'de']] }), JAPANESE), ['german', 'english']);
  assert.deepEqual(list(both, picks({ foreign: 'dubbed', languages: [['en'], ['de']] }), JAPANESE), ['english', 'german']);
});

test('a dub is left out when the original is wanted and dubs are off', () => {
  assert.deepEqual(list(SPOKEN, picks(), JAPANESE), ['says japanese']);
  assert.deepEqual(list([release('dubbed, no language said', { dubbed: true }), release('says nothing')], picks(), JAPANESE), ['says nothing']);
  assert.deepEqual(list([release('dubbed, with the original', { dubbed: true, languages: ['ja', 'en'] })], picks(), JAPANESE), ['dubbed, with the original']);
});

test('a dub that says no language comes after every one that does, when dubs may play', () => {
  const found = [release('dubbed, no language said', { dubbed: true }, 30), release('says english', { languages: ['en'] }), release('says nothing')];
  assert.deepEqual(list(found, picks({ dubs: true }), JAPANESE), ['says nothing', 'says english', 'dubbed, no language said']);
  assert.deepEqual(list(found, picks({ foreign: 'dubbed' }), JAPANESE), ['says english', 'says nothing', 'dubbed, no language said']);
});

test('a name that says no language counts as the original', () => {
  const found = [release('says nothing', {}, 20), release('says japanese', { languages: ['ja'] }, 10), release('says english', { languages: ['en'] }, 30)];
  assert.deepEqual(list(found, picks({ dubs: true }), JAPANESE), ['says nothing', 'says japanese', 'says english']);
  assert.deepEqual(list(found, picks({ foreign: 'dubbed' }), JAPANESE), ['says english', 'says nothing', 'says japanese']);
});

test('several languages without names has the original; with dubbed wanted it comes just after the first language', () => {
  const found = [release('several', { severalLanguages: true }, 20), release('says japanese', { languages: ['ja'] }, 10),
    release('says english', { languages: ['en'] }, 5), release('says german', { languages: ['de'] }, 30)];
  assert.deepEqual(list(found, picks(), JAPANESE), ['several', 'says japanese']);
  assert.deepEqual(list(found, picks({ foreign: 'dubbed', languages: [['en'], ['de']] }), JAPANESE),
    ['says english', 'several', 'says german', 'says japanese']);
});

test('several languages is as good as the first when the title is in the person\'s own language', () => {
  const found = [release('several', { severalLanguages: true }, 20), release('says english', { languages: ['en'] }, 10)];
  assert.deepEqual(list(found, picks({ foreign: 'dubbed' }), ENGLISH), ['several', 'says english']);
});

test('several languages with only another one named still holds the original', () => {
  const found = [release('german and more', { languages: ['de'], severalLanguages: true }), release('says german', { languages: ['de'] })];
  assert.deepEqual(list(found, picks(), ENGLISH), ['german and more']);
});

test('Latin American Spanish is the original of a title listed as Spanish; as a pick it stays apart', () => {
  const SPANISH: TitleToOrder = { originalLanguage: 'es', minutes: 120 };
  const found = [release('says latin american', { languages: ['es-419'] }, 10), release('says spanish', { languages: ['es'] }, 20), release('says english', { languages: ['en'] }, 30)];
  assert.deepEqual(list(found, picks(), SPANISH), ['says spanish', 'says latin american']);
  assert.deepEqual(list(found, picks({ dubs: true }), SPANISH), ['says spanish', 'says latin american', 'says english']);
  assert.deepEqual(list(found, picks({ foreign: 'dubbed', languages: [['es-419'], ['en']] }), SPANISH), ['says latin american', 'says english', 'says spanish']);
  assert.deepEqual(list(found, picks({ languages: [['es-419']] }), JAPANESE), [], 'a dub of any other title');
});

test('a title in Spanish is not foreign to someone who speaks Latin American Spanish: its subtitles decide nothing', () => {
  const found = [release('subtitled', { subtitles: ['es-419'] }, 10), release('bigger', {}, 20)];
  assert.deepEqual(list(found, picks({ languages: [['es-419']] }), { originalLanguage: 'es', minutes: 120 }), ['bigger', 'subtitled']);
  assert.deepEqual(list(found, picks({ languages: [['es-419']] }), JAPANESE), ['subtitled', 'bigger']);
});

test('several languages with only the dub named by the indexer plays as the original', () => {
  const found = [release('several, english named', { languages: ['en'], severalLanguages: true }), release('says english', { languages: ['en'] })];
  assert.deepEqual(list(found, picks(), JAPANESE), ['several, english named']);
});

test('a title nobody knows the language of: only a name that says it is a dub is one', () => {
  const found = [release('says nothing', {}, 20), release('says english', { languages: ['en'] }, 10),
    release('says korean', { languages: ['ko'] }, 30), release('dubbed', { dubbed: true, languages: ['en'] }, 40)];
  assert.deepEqual(list(found, picks(), { minutes: 120 }), ['says nothing', 'says english', 'says korean']);
  assert.deepEqual(list(found, picks({ foreign: 'dubbed' }), { minutes: 120 }), ['dubbed', 'says english', 'says nothing', 'says korean']);
});

// ── What never plays, and the last resorts that may ──────────────────

const LAST_RESORT = { cinema: 'cinema recording', threeD: '3D', burnedIn: 'burned-in subtitles', aiUpscale: 'AI upscale', badlyMade: 'badly made copy' } as const;
for (const key of Object.keys(LAST_RESORT) as (keyof typeof LAST_RESORT)[]) {
  test(`${LAST_RESORT[key]}: left out on Never; switched on, behind everything else`, () => {
    const found = [release('last resort', { [key]: true, sharpness: '4k', source: 'remux' }, 60), release('soft and small', { sharpness: 'lower' }, 1)];
    assert.deepEqual(list(found, picks()), ['soft and small']);
    assert.deepEqual(list(found, picks({ lastResort: { ...NEVER, [key]: true } })), ['soft and small', 'last resort']);
    const others = Object.fromEntries(Object.keys(NEVER).map((k) => [k, k !== key])) as BiomePicks['lastResort'];
    assert.deepEqual(list(found, picks({ lastResort: others })), ['soft and small'], 'the other switches don\'t let it in');
  });
}

test('a release that is two last resorts goes behind one that is one', () => {
  const found = [release('both', { threeD: true, burnedIn: true }, 30), release('one', { threeD: true }, 10)];
  assert.deepEqual(list(found, picks({ lastResort: { ...NEVER, threeD: true, burnedIn: true } })), ['one', 'both']);
});

test('Dolby Vision without HDR goes behind the rest, a switched-on last resort too, unless it was picked', () => {
  const found = [release('dv only', { color: 'dv', sharpness: '4k' }, 40), release('normal', { sharpness: '720p' }, 2), release('3D', { threeD: true }, 1)];
  const may = { lastResort: { ...NEVER, threeD: true } };
  assert.deepEqual(list(found, picks(may)), ['normal', '3D', 'dv only']);
  assert.deepEqual(list(found, picks({ ...may, color: [['dvHdr'], ['hdr']] })), ['normal', '3D', 'dv only']);
  assert.deepEqual(list(found, picks({ ...may, color: [['dvHdr'], ['dv']] })), ['dv only', 'normal', '3D']);
});

test('over the size limit: behind the rest, the closest to the picks first and the smaller of two that are alike', () => {
  const found = [release('huge', { sharpness: '4k' }, 60), release('big', { sharpness: '4k' }, 30), release('big and soft', { sharpness: '720p' }, 20),
    release('at the limit', { sharpness: 'lower' }, 16), release('small', { sharpness: 'lower' }, 1)];
  assert.deepEqual(list(found, picks({ sharpness: [['4k']], maxGbPerHour: 8 })), ['at the limit', 'small', 'big', 'huge', 'big and soft']);
  assert.deepEqual(list(found, picks({ sharpness: [['4k']] })), ['huge', 'big', 'big and soft', 'at the limit', 'small']);
  assert.deepEqual(list(found, picks({ sharpness: [['4k']], maxGbPerHour: 8 }), { originalLanguage: 'en' }),
    ['huge', 'big', 'big and soft', 'at the limit', 'small'], 'a title nobody knows the length of has no limit');
});

// ── Sharpness, source and color ──────────────────────────────────────

test('two equal and one below: the equal ones by size, the lower one after both, what was not picked last', () => {
  const found = [release('web', { source: 'web' }, 90), release('bluray', { source: 'bluray' }, 20), release('remux', { source: 'remux' }, 10), release('television', { source: 'other' }, 99)];
  assert.deepEqual(list(found, picks({ source: [['remux', 'bluray'], ['web']] })), ['bluray', 'remux', 'web', 'television']);
});

const named = <K extends 'sharpness' | 'source' | 'color'>(key: K, values: string[]) => values.map((v) => release(v, { [key]: v }));
const CLOSEST: ['sharpness' | 'source' | 'color', string, string[]][] = [
  ['sharpness', '4k', ['4k', '1440p', '1080p', '720p', 'lower', 'Unknown']],
  ['sharpness', '1080p', ['1080p', '1440p', '4k', '720p', 'lower', 'Unknown']],
  ['sharpness', '720p', ['720p', '1080p', 'lower', '1440p', '4k', 'Unknown']],
  ['source', 'remux', ['remux', 'bluray', 'web', 'other']],
  ['source', 'bluray', ['bluray', 'remux', 'web', 'other']],
  ['source', 'web', ['web', 'bluray', 'remux', 'other']],
  ['color', 'dvHdr', ['dvHdr', 'hdr', 'sdr', 'dv']],
  ['color', 'dv', ['dv', 'dvHdr', 'hdr', 'sdr']],
  ['color', 'hdr', ['hdr', 'dvHdr', 'sdr', 'dv']],
  ['color', 'sdr', ['sdr', 'hdr', 'dvHdr', 'dv']],
];
for (const [key, first, order] of CLOSEST) {
  test(`only ${first} picked: then the closest to it first`, () => {
    assert.deepEqual(list(named(key, order), picks({ [key]: [[first]] })), order);
  });
}

test('what was not picked is measured from the first pick, after every level', () => {
  const found = named('color', ['sdr', 'dvHdr', 'hdr']);
  assert.deepEqual(list(found, picks({ color: [['hdr'], ['sdr']] })), ['hdr', 'sdr', 'dvHdr']);
});

test('what to hold on to goes before the other two, which keep their order: sharpness, source, color', () => {
  const found = [
    release('sharp only', { sharpness: '4k', source: 'web', color: 'sdr' }),
    release('disc only', { sharpness: '1080p', source: 'remux', color: 'sdr' }),
    release('color only', { sharpness: '1080p', source: 'web', color: 'dvHdr' }),
  ];
  const wanted = { sharpness: [['4k']], source: [['remux']], color: [['dvHdr']] } satisfies Partial<BiomePicks>;
  assert.deepEqual(list(found, picks({ ...wanted, holdOn: 'sharpness' })), ['sharp only', 'disc only', 'color only']);
  assert.deepEqual(list(found, picks({ ...wanted, holdOn: 'source' })), ['disc only', 'sharp only', 'color only']);
  assert.deepEqual(list(found, picks({ ...wanted, holdOn: 'color' })), ['color only', 'sharp only', 'disc only']);
});

test('best adds the steps up, where holding on to sharpness looks at that alone first', () => {
  const found = [
    release('4K, far off in the rest', { sharpness: '4k', source: 'web', color: 'sdr' }, 20),
    release('1080p, right in the rest', { sharpness: '1080p', source: 'remux', color: 'dvHdr' }, 20),
  ];
  const wanted = { sharpness: [['4k']], source: [['remux']], color: [['dvHdr']] } satisfies Partial<BiomePicks>;
  assert.deepEqual(list(found, picks({ ...wanted, holdOn: 'sharpness' })), ['4K, far off in the rest', '1080p, right in the rest']);
  assert.deepEqual(list(found, picks({ ...wanted, holdOn: 'best' })), ['1080p, right in the rest', '4K, far off in the rest']);
});

test('best: 1440p is half a step, and as many steps away goes by sharpness, then source, then color', () => {
  const wanted = picks({ sharpness: [['4k']], source: [['remux']], color: [['dvHdr']], holdOn: 'best' });
  const right = { sharpness: '4k', source: 'remux', color: 'dvHdr' } as const;
  const found = [
    release('1080p', { ...right, sharpness: '1080p' }), release('smaller blu-ray', { ...right, source: 'bluray' }),
    release('hdr', { ...right, color: 'hdr' }), release('1440p', { ...right, sharpness: '1440p' }), release('right', right),
  ];
  assert.deepEqual(list(found, wanted), ['right', '1440p', 'hdr', 'smaller blu-ray', '1080p']);
});

// ── Service, extras, subtitles, and what nobody picked ───────────────

test('service by level, and only for what comes from streaming', () => {
  const found = [release('no service', {}, 30), release('nf', { service: 'nf' }, 10), release('hmax', { service: 'hmax' }, 5), release('other service', { service: 'crav' }, 40)];
  const wanted = picks({ source: [['web']], service: [['hmax'], ['nf']] });
  assert.deepEqual(list(found, wanted), ['hmax', 'nf', 'other service', 'no service']);
  const discs = [release('disc', { source: 'bluray' }, 10), release('nf', { service: 'nf' }, 20)];
  assert.deepEqual(list(discs, picks({ source: [['web', 'bluray']], service: [['hmax']] })), ['disc', 'nf']);
});

test('one extra against another on the same level: the bigger file wins, and one that has both beats either', () => {
  const found = [release('hybrid', { hybrid: true }, 10), release('trusted', { trusted: true }, 20), release('both', { hybrid: true, trusted: true }, 5), release('neither', {}, 40)];
  assert.deepEqual(list(found, picks({ extras: [['hybrid', 'trusted']] })), ['both', 'trusted', 'hybrid', 'neither']);
});

test('extras on two levels: a lower level counts only when the one above is the same', () => {
  const found = [release('imax', { imax: true }, 5), release('longer and atmos', { longer: true, atmos: true }, 20), release('imax and atmos', { imax: true, atmos: true }, 5)];
  assert.deepEqual(list(found, picks({ extras: [['imax'], ['longer', 'atmos']] })), ['imax and atmos', 'imax', 'longer and atmos']);
});

test('subtitles in the person\'s languages, by level, for a foreign title only', () => {
  const found = [release('none', {}, 40), release('german subtitles', { subtitles: ['de'] }, 20), release('english subtitles', { subtitles: ['en', 'fr'] }, 10)];
  const wanted = picks({ languages: [['en'], ['de']] });
  assert.deepEqual(list(found, wanted, JAPANESE), ['english subtitles', 'german subtitles', 'none']);
  assert.deepEqual(list(found, wanted, ENGLISH), ['none', 'german subtitles', 'english subtitles']);
});

test('nothing picked at all: the sharper, then the better source, then the bigger file', () => {
  const found = [
    release('480p', { sharpness: 'lower', source: 'remux' }, 90), release('not said', { sharpness: 'Unknown' }, 90), release('1440p', { sharpness: '1440p' }, 1),
    release('4k web', { sharpness: '4k' }, 30), release('4k bluray', { sharpness: '4k', source: 'bluray' }, 20), release('4k remux', { sharpness: '4k', source: 'remux' }, 10),
    release('4k television', { sharpness: '4k', source: 'other' }, 80), release('4k web, bigger', { sharpness: '4k' }, 40),
  ];
  assert.deepEqual(list(found, picks()), ['4k remux', '4k bluray', '4k web, bigger', '4k web', '4k television', '1440p', 'not said', '480p']);
});

test('any sharpness is fine, but something else was picked: that first, then the sharper, then the bigger file', () => {
  const found = [release('soft hdr', { sharpness: '720p', color: 'hdr' }, 30), release('sharp hdr, smaller disc', { sharpness: '1080p', color: 'hdr', source: 'remux' }, 10),
    release('sharp hdr, bigger web', { sharpness: '1080p', color: 'hdr' }, 20), release('4k', { sharpness: '4k' }, 40)];
  assert.deepEqual(list(found, picks({ color: [['hdr']] })), ['sharp hdr, bigger web', 'sharp hdr, smaller disc', 'soft hdr', '4k']);
});

// ── Size and ties ────────────────────────────────────────────────────

test('the bigger file goes first; sizes within 10% count as the same and the name settles it', () => {
  assert.deepEqual(list([release('a, smaller', {}, 8), release('b, bigger', {}, 12)], picks()), ['b, bigger', 'a, smaller']);
  assert.deepEqual(list([release('a, smaller', {}, 10), release('b, a little bigger', {}, 10.5)], picks()), ['a, smaller', 'b, a little bigger']);
});

test('a size nobody knows goes after every known one', () => {
  assert.deepEqual(list([release('not known', {}, 0), release('small', {}, 0.1)], picks()), ['small', 'not known']);
  assert.deepEqual(list([release('not known', {}, 0), release('over the limit', {}, 90)], picks({ maxGbPerHour: 1 })), ['not known', 'over the limit']);
});

test('a list is not changed by asking for its order, and each release comes back as it went in', () => {
  const found = [release('small', {}, 1), release('big', {}, 20)];
  const before = [...found];
  assert.equal(inOrder(found, picks(), ENGLISH)[0], before[1]);
  assert.deepEqual(found, before);
});

// ── A Gemini: a ready copy that may go before one above it ───────────

test('no worse: every step but the size is the same or better', () => {
  const wanted = picks({ sharpness: [['4k'], ['1080p']], color: [['dvHdr'], ['hdr']] });
  const above = release('above', { sharpness: '4k', color: 'hdr' }, 40);
  const may = (facts: Partial<ReleaseFacts>, gb = 40, answers = wanted) => noWorse(release('ready', facts, gb), above, answers, ENGLISH);
  assert.equal(may({ sharpness: '4k', color: 'hdr' }), true);
  assert.equal(may({ sharpness: '4k', color: 'hdr' }, 20), true, 'the size is the caller\'s to judge');
  assert.equal(may({ sharpness: '4k', color: 'dvHdr' }), true, 'a better one');
  assert.equal(may({ sharpness: '1080p', color: 'hdr' }), false, 'a lower level');
  assert.equal(may({ sharpness: '4k', color: 'dv' }), false, 'colors that may come out wrong');
  assert.equal(may({ sharpness: '4k', color: 'hdr', burnedIn: true }), false, 'never plays');
  assert.equal(may({ sharpness: '4k', color: 'dvHdr', languages: ['de'] }), false, 'a dub nobody wants');
  assert.equal(may({ sharpness: '4k', color: 'hdr' }, 90, { ...wanted, maxGbPerHour: 30 }), false, 'over the limit');
});
