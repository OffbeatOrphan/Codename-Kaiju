// A Biome's answers: the check says in words what is wrong with a set of them, and a Biome that is not set
// up has nothing answered but the switches, which start on Never. The pages reach the same module through
// ui/src/app/biome.ts; that the image's settings app is built with it is in container-build.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  notSetUp, picksProblem, screenPlaysColor, screenPlaysSharpness,
  type BiomePicks, type Color, type ReleaseFacts, type ScreenColor, type ScreenSharpness,
} from '../../src/biome/picks.ts';
import * as pages from '../../ui/src/app/biome.ts';

const RIGHT: BiomePicks = {
  screenSharpness: '4k',
  screenColor: 'dv',
  languages: [['en'], ['es-419', 'es']],
  foreign: 'original',
  dubs: false,
  sharpness: [['4k'], ['1080p']],
  source: [['remux', 'bluray'], ['web']],
  service: [['hmax', 'atvp'], ['nf']],
  color: [['dvHdr'], ['hdr'], ['sdr']],
  extras: [['hybrid', 'atmos'], ['imax']],
  maxGbPerHour: 30,
  lastResort: { cinema: false, threeD: false, burnedIn: true, aiUpscale: false, badlyMade: false },
  holdOn: 'best',
};

test('a full, right set of answers has no problem, and neither has one that takes anything', () => {
  assert.equal(picksProblem(RIGHT), null);
  assert.equal(picksProblem({ ...RIGHT, screenSharpness: 'notSure', screenColor: 'notSure', languages: [['ja']], foreign: 'dubbed', sharpness: [], source: [], service: [], color: [], extras: [], maxGbPerHour: null }), null);
  assert.equal(picksProblem({ ...RIGHT, service: [] }), null, 'streaming from any service');
});

test('screen sharpness and color allow exactly what the table says', () => {
  const sharpTable: Record<ScreenSharpness, ReleaseFacts['sharpness'][]> = {
    '4k': ['4k', '1440p', '1080p', '720p', 'lower', 'Unknown'],
    notSure: ['4k', '1440p', '1080p', '720p', 'lower', 'Unknown'],
    '1080p': ['1080p', '720p', 'lower', 'Unknown'],
    '720p': ['720p', 'lower', 'Unknown'],
  };
  const allSharp: ReleaseFacts['sharpness'][] = ['4k', '1440p', '1080p', '720p', 'lower', 'Unknown'];
  for (const [limit, allowed] of Object.entries(sharpTable) as [ScreenSharpness, ReleaseFacts['sharpness'][]][]) {
    assert.deepEqual(allSharp.filter((s) => screenPlaysSharpness(limit, s)), allowed, `sharpness ${limit}`);
  }
  const colorTable: Record<ScreenColor, Color[]> = {
    dv: ['dvHdr', 'dv', 'hdr', 'sdr'],
    notSure: ['dvHdr', 'dv', 'hdr', 'sdr'],
    hdr: ['dvHdr', 'hdr', 'sdr'],
    sdr: ['sdr'],
  };
  const allColor: Color[] = ['dvHdr', 'dv', 'hdr', 'sdr'];
  for (const [limit, allowed] of Object.entries(colorTable) as [ScreenColor, Color[]][]) {
    assert.deepEqual(allColor.filter((c) => screenPlaysColor(limit, c)), allowed, `color ${limit}`);
  }
});

const REFUSED: [string, object, string][] = [
  ['a screen sharpness that is not a choice', { screenSharpness: '1440p' }, 'Sharpest it can play: "1440p" is not one of the choices.'],
  ['a screen color that is not a choice', { screenColor: 'dvHdr' }, 'Best color it can show: "dvHdr" is not one of the choices.'],
  ['a sharpness pick ruled out by a 1080p screen', { screenSharpness: '1080p', sharpness: [['4k']] }, 'Sharpness: "4k" can’t play on this screen.'],
  ['a sharpness pick ruled out by a 720p screen', { screenSharpness: '720p', sharpness: [['1080p']] }, 'Sharpness: "1080p" can’t play on this screen.'],
  ['Dolby Vision without HDR ruled out by an HDR screen', { screenColor: 'hdr', color: [['dv']] }, 'Color: "dv" can’t show on this screen.'],
  ['HDR ruled out by a normal color screen', { screenColor: 'sdr', color: [['hdr']] }, 'Color: "hdr" can’t show on this screen.'],
  ['Dolby Vision with HDR ruled out by a normal color screen', { screenColor: 'sdr', color: [['dvHdr']] }, 'Color: "dvHdr" can’t show on this screen.'],
  ['a sharpness that is not a choice', { sharpness: [['4k'], ['8k']] }, 'Sharpness: "8k" is not one of the choices.'],
  ['a source that is not a choice', { source: [['dvd']] }, 'Where it’s from: "dvd" is not one of the choices.'],
  ['a service that is not a choice', { service: [['max']] }, 'Streaming service: "max" is not one of the choices.'],
  ['a color that is not a choice', { color: [['dv', 'hlg']] }, 'Color: "hlg" is not one of the choices.'],
  ['an extra that is not a choice', { extras: [[7]] }, 'Extras: 7 is not one of the choices.'],
  ['a foreign answer that is not a choice', { foreign: 'both' }, 'Movies and shows from another country: "both" is not one of the choices.'],
  ['a thing to hold on to that is not a choice', { holdOn: 'size' }, 'What matters most: "size" is not one of the choices.'],
  ['a size limit between two steps', { maxGbPerHour: 7 }, 'File size: 7 is not one of the choices.'],
  ['a size limit in words', { maxGbPerHour: '8' }, 'File size: "8" is not one of the choices.'],
  ['a dub switch that is neither on nor off', { dubs: 'no' }, 'Dubs: must be on or off.'],
  ['a last resort that is neither on nor off', { lastResort: { ...RIGHT.lastResort, threeD: 1 } }, 'Last resorts: "threeD" must be on or off.'],
  ['a last resort that is missing', { lastResort: { cinema: false } }, 'Last resorts: "threeD" must be on or off.'],
  ['a last resort nobody asks about', { lastResort: { ...RIGHT.lastResort, dubbed: true } }, 'Last resorts: "dubbed" is not one of the choices.'],
  ['an unknown language', { languages: [['en'], ['xx']] }, 'Language: "xx" is not a language Codename: Kaiju knows.'],
  ['a language by its name', { languages: [['English']] }, 'Language: "English" is not a language Codename: Kaiju knows.'],
  ['no language', { languages: [] }, 'Language: pick at least one.'],
  ['a value on two levels', { sharpness: [['4k'], ['1080p', '4k']] }, 'Sharpness: "4k" is picked twice.'],
  ['a value twice on one level', { color: [['sdr', 'sdr']] }, 'Color: "sdr" is picked twice.'],
  ['a language on two levels', { languages: [['en'], ['en']] }, 'Language: "en" is picked twice.'],
  ['an empty level', { extras: [['imax'], []] }, 'Extras: a level has nothing on it.'],
  ['an empty language level', { languages: [[]] }, 'Language: a level has nothing on it.'],
  ['picks that are not on levels', { source: ['web'] }, 'Where it’s from: the picks must be a list of levels.'],
  ['a service without streaming', { source: [['remux']], service: [['nf']] }, 'Streaming service: only with Streaming picked under Where it’s from.'],
  ['a service with any source', { source: [], service: [['nf']] }, 'Streaming service: only with Streaming picked under Where it’s from.'],
  ['a question nobody asks', { codec: [['hevc']] }, '"codec" is not one of the questions.'],
];
for (const [what, wrong, words] of REFUSED) {
  test(`refused in words: ${what}`, () => assert.equal(picksProblem({ ...RIGHT, ...wrong }), words));
}

test('refused in words: something that is no set of answers, and each question left out', () => {
  for (const none of [undefined, null, 'web', [RIGHT]]) assert.equal(picksProblem(none), 'The answers are missing.');
  for (const key of Object.keys(RIGHT)) {
    const { [key as keyof BiomePicks]: _, ...rest } = RIGHT;
    assert.match(picksProblem(rest) ?? '', /: not answered yet\.$/, key);
  }
});

test('a Biome that is not set up has only its switches, all on Never, and is not a full set of answers', () => {
  assert.deepEqual(notSetUp(), { dubs: false, lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false } });
  assert.equal(picksProblem(notSetUp()), 'Sharpest it can play: not answered yet.');
  const one = notSetUp();
  one.lastResort!.cinema = true;
  assert.equal(notSetUp().lastResort!.cinema, false, 'each Biome gets answers of its own');
});

test('the pages get the very same check', () => assert.equal(pages.picksProblem, picksProblem));

test('huge invalid strings, objects, and unknown keys produce bounded error messages', () => {
  const hugeString = 'x'.repeat(100_000);
  const hugeObject = { payload: hugeString, nested: [hugeString] };
  const cases: unknown[] = [
    { ...RIGHT, screenSharpness: hugeString },
    { ...RIGHT, screenColor: hugeObject },
    { ...RIGHT, holdOn: hugeString },
    { ...RIGHT, holdOn: hugeObject },
    { ...RIGHT, languages: [[hugeString]] },
    { ...RIGHT, languages: [[hugeObject]] },
    { ...RIGHT, lastResort: { ...RIGHT.lastResort, [hugeString]: true } },
    { ...RIGHT, [hugeString]: true },
  ];
  for (const bad of cases) {
    const problem = picksProblem(bad);
    assert.ok(typeof problem === 'string' && problem.length > 0 && problem.length < 200, `expected < 200 chars, got ${problem?.length}`);
  }
});
