// "What Codename: Kaiju will do" and the line a folded question shows: a Biome's answers in, whole sentences out. The
// steps are those of the list's own order: extras are given up first, then the service, then color, source and
// sharpness, the one to hold on to last.
import test from 'node:test';
import assert from 'node:assert/strict';
import { notSetUp, type BiomeDraft, type BiomePicks } from '../../src/biome/picks.ts';
import { stepsAway, withClosest } from '../../src/biome/closest.ts';
import { foldedAnswer, planOf, sizeWords } from '../../ui/src/app/biome/words.ts';

const NEVER = notSetUp().lastResort!;
const ANY: BiomePicks = {
  screenSharpness: '4k', screenColor: 'dv',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [], source: [], service: [], color: [], extras: [],
  maxGbPerHour: null, lastResort: NEVER, holdOn: 'sharpness',
};
/** The whole panel as it reads, a line each. */
const read = (answers: BiomeDraft) => {
  const plan = planOf(answers);
  return [plan.intro, ...(plan.language ? [plan.language] : []), ...plan.steps.map((s) => `${s.when} ${s.parts.map((p) => p.text).join('')}`)];
};
const steps = (answers: Partial<BiomePicks>) => read({ ...ANY, ...answers }).slice(2, -1);
const INTRO = 'Your choices first. Codename: Kaiju finds the backups by itself.';
const ORIGINAL = 'In the original language, with subtitles in English.';
const NEVER_LINE = 'Never Cinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies, dubs';

test('nothing picked: the panel says it fills in', () => {
  assert.deepEqual(read(notSetUp()), ['This fills in as you go.']);
  assert.deepEqual(read({ ...notSetUp(), languages: [['en']], foreign: 'original' }), ['This fills in as you go.']);
  assert.deepEqual(read({ ...notSetUp(), screenSharpness: '1080p', screenColor: 'hdr' }), [
    'This fills in as you go.',
    'Never 1440p, 4K, Dolby Vision without HDR',
  ]);
});

test('"any" to everything is an answer, not nothing', () => {
  assert.deepEqual(read(ANY), [INTRO, ORIGINAL, 'First Any copy', 'Still nothing? Anything else that plays', NEVER_LINE]);
});

test('one pick: it first, then the closest to it', () => {
  assert.deepEqual(read({ ...ANY, sharpness: [['4k']] }), [
    INTRO, ORIGINAL, 'First 4K', 'Not there? Then 1080p', 'Not there? Then 720p', 'Still nothing? Anything else that plays', NEVER_LINE,
  ]);
  assert.deepEqual(steps({ source: [['web']] }), [
    'First Streaming', 'Not there? Then Smaller Blu-ray', 'Not there? Then Remux', 'Still nothing? Anything else that plays',
  ]);
});

test('screen limits keep blocked sharpness and color out of the positive steps and name them under Never', () => {
  assert.deepEqual(read({ ...ANY, screenSharpness: '1080p', screenColor: 'hdr', sharpness: [['1080p']], color: [['hdr']] }), [
    INTRO,
    ORIGINAL,
    'First 1080p, HDR without Dolby Vision',
    'Not there? Then 1080p, Dolby Vision with HDR',
    'Not there? Then 1080p, normal color',
    'Not there? Then 720p, HDR without Dolby Vision',
    'And so on, down to 720p, normal color',
    'Still nothing? Anything else that plays',
    'Never 1440p, 4K, Dolby Vision without HDR, Cinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies, dubs',
  ]);
  assert.deepEqual(read({ ...ANY, screenSharpness: '720p', screenColor: 'sdr', sharpness: [['720p']], color: [['sdr']] }), [
    INTRO,
    ORIGINAL,
    'First 720p, normal color',
    'Still nothing? Anything else that plays',
    'Never 1080p, 1440p, 4K, Dolby Vision, HDR, Cinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies, dubs',
  ]);
  assert.deepEqual(read({ ...ANY, screenSharpness: 'notSure', screenColor: 'notSure', sharpness: [['1080p']] }), [
    INTRO,
    ORIGINAL,
    'First 1080p',
    'Not there? Then 4K',
    'Not there? Then 720p',
    'Still nothing? Anything else that plays',
    NEVER_LINE,
  ]);
});

test('equal picks are one step', () => {
  assert.deepEqual(steps({ sharpness: [['4k', '1080p']], source: [['bluray', 'web']] }), [
    'First 4K or 1080p, smaller Blu-ray or streaming',
    'Not there? Then 4K or 1080p, Remux',
    'Not there? Then 720p, smaller Blu-ray or streaming',
    'Not there? Then 720p, Remux',
    'Still nothing? Anything else that plays',
  ]);
});

test('levels come in their order, before what was not picked', () => {
  assert.deepEqual(steps({ color: [['hdr'], ['sdr']] }), [
    'First HDR without Dolby Vision', 'Not there? Then Normal color', 'Not there? Then Dolby Vision with HDR', 'Still nothing? Anything else that plays',
  ]);
});

test('Dolby Vision without HDR is a step only when it was picked', () => {
  assert.ok(!read({ ...ANY, color: [['dvHdr']] }).join().includes('without HDR'));
  assert.deepEqual(steps({ color: [['dv']] }), [
    'First Dolby Vision without HDR', 'Not there? Then Dolby Vision with HDR', 'Not there? Then HDR without Dolby Vision', 'Not there? Then Normal color', 'Still nothing? Anything else that plays',
  ]);
});

const ALL: Partial<BiomePicks> = { sharpness: [['4k']], source: [['remux']], color: [['dvHdr']] };
const END = ['And so on, down to 720p, streaming, normal color', 'Still nothing? Anything else that plays'];

test('what to hold on to is given up last', () => {
  assert.deepEqual(steps({ ...ALL, holdOn: 'sharpness' }), [
    'First 4K, Remux, Dolby Vision with HDR',
    'Not there? Then 4K, Remux, HDR without Dolby Vision',
    'Not there? Then 4K, Remux, normal color',
    'Not there? Then 4K, smaller Blu-ray, Dolby Vision with HDR',
    ...END,
  ]);
  assert.deepEqual(steps({ ...ALL, holdOn: 'color' }), [
    'First 4K, Remux, Dolby Vision with HDR',
    'Not there? Then 4K, smaller Blu-ray, Dolby Vision with HDR',
    'Not there? Then 4K, streaming, Dolby Vision with HDR',
    'Not there? Then 1080p, Remux, Dolby Vision with HDR',
    ...END,
  ]);
  assert.deepEqual(steps({ sharpness: [['4k']], source: [['remux']], holdOn: 'source' }), [
    'First 4K, Remux', 'Not there? Then 1080p, Remux', 'Not there? Then 720p, Remux', 'Not there? Then 4K, smaller Blu-ray',
    'And so on, down to 720p, streaming', 'Still nothing? Anything else that plays',
  ]);
});

test('the best pick: one step away in anything comes before two', () => {
  assert.deepEqual(steps({ ...ALL, holdOn: 'best' }), [
    'First 4K, Remux, Dolby Vision with HDR',
    'Not there? Then 4K, Remux, HDR without Dolby Vision',
    'Not there? Then 4K, smaller Blu-ray, Dolby Vision with HDR',
    'Not there? Then 1080p, Remux, Dolby Vision with HDR',
    ...END,
  ]);
});

test('the steps away count 1440p as half, and the ones below 720p too, which the words leave out', () => {
  const from = (first: '4k' | '1080p' | '720p') => {
    const levels = withClosest('sharpness', [[first]]);
    return levels.map((l, i) => `${l[0]} ${stepsAway(levels, i)}`);
  };
  assert.deepEqual(from('4k'), ['4k 0', '1440p 0.5', '1080p 1', '720p 2', 'lower 3']);
  assert.deepEqual(from('1080p'), ['1080p 0', '1440p 0.5', '4k 1', '720p 2', 'lower 3']);
  assert.deepEqual(from('720p'), ['720p 0', '1080p 1', 'lower 2', '1440p 2.5', '4k 3']);
  // The picks come first, in their order; the rest goes by the first one.
  assert.deepEqual(withClosest('source', [['web'], ['remux']]), [['web'], ['remux'], ['bluray']]);
  assert.deepEqual(withClosest('color', []), []);
});

test('extras on two levels: the lower level is given up first', () => {
  assert.deepEqual(steps({ sharpness: [['4k']], extras: [['hybrid', 'atmos'], ['longer', 'trusted']] }), [
    'First 4K, Hybrid and Atmos sound, and longer cut and trusted group if possible',
    'Not there? Then The same, without longer cut or trusted group',
    'Not there? Then The same, without Hybrid or Atmos sound',
    'Not there? Then 1080p',
    'Not there? Then 720p',
    'Still nothing? Anything else that plays',
  ]);
});

test('a service: the next one, then another, before anything else changes', () => {
  assert.deepEqual(steps({ source: [['web']], service: [['hmax', 'nf'], ['atvp']], extras: [['imax']] }), [
    'First Streaming, from HBO Max or Netflix, IMAX',
    'Not there? Then The same, without IMAX',
    'Not there? Then The same, from Apple TV+',
    'Not there? Then The same, from another service',
    'Not there? Then Smaller Blu-ray',
    'Not there? Then Remux',
    'Still nothing? Anything else that plays',
  ]);
});

test('every level of services is named before "another service"', () => {
  assert.deepEqual(steps({ source: [['web']], service: [['hmax'], ['nf'], ['atvp']] }).slice(1, 4), [
    'Not there? Then The same, from Netflix', 'Not there? Then The same, from Apple TV+', 'Not there? Then The same, from another service',
  ]);
});

test('a service is said where streaming comes, not of a disc', () => {
  assert.deepEqual(steps({ source: [['remux'], ['web']], service: [['hmax']] }), [
    'First Remux', 'Not there? Then Streaming, from HBO Max', 'Not there? Then Smaller Blu-ray', 'Still nothing? Anything else that plays',
  ]);
});

test('dubbed: in the person’s languages, and dubs are not among what never plays', () => {
  const lines = read({ ...ANY, languages: [['en'], ['es-419', 'es']], foreign: 'dubbed', sharpness: [['4k']] });
  assert.equal(lines[1], 'In English, or else Latin American Spanish or Spanish, dubbed when it’s from another country.');
  assert.equal(lines[lines.length - 1], 'Never Cinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies');
});

test('never a dub, or one only when there is nothing else', () => {
  const never = read({ ...ANY, sharpness: [['4k']] });
  assert.equal(never[1], 'In the original language, with subtitles in English.');
  assert.match(never[never.length - 1], /, dubs$/);
  const maybe = read({ ...ANY, sharpness: [['4k']], dubs: true });
  assert.equal(maybe[1], 'In the original language, with subtitles in English. A dub only when there’s nothing else.');
  assert.doesNotMatch(maybe[maybe.length - 1], /dubs/);
});

test('what is switched on is not under Never, and with all of it on there is no such line', () => {
  const on = { cinema: true, threeD: true, burnedIn: true, aiUpscale: true, badlyMade: true };
  assert.equal(read({ ...ANY, dubs: true, lastResort: { ...on, threeD: false, badlyMade: false } }).pop(), 'Never 3D, badly made copies');
  assert.equal(read({ ...ANY, dubs: true, lastResort: on }).pop(), 'Still nothing? Anything else that plays');
});

test('a step marks what changed from the one before it', () => {
  const second = planOf({ ...ANY, ...ALL }).steps[1];
  assert.deepEqual(second.parts.filter((p) => p.look === 'strong').map((p) => p.text), ['HDR without Dolby Vision']);
});

test('each folded question says its answer in one line', () => {
  const a: BiomePicks = {
    screenSharpness: '4k', screenColor: 'dv',
    languages: [['en'], ['es']], foreign: 'original', dubs: false, sharpness: [['4k', '1080p'], ['720p']], source: [['web'], ['bluray']],
    service: [['hmax'], ['nf', 'atvp']], color: [['dvHdr'], ['sdr']], extras: [['hybrid', 'atmos'], ['longer']], maxGbPerHour: 12,
    lastResort: { ...NEVER, cinema: true }, holdOn: 'best',
  };
  assert.equal(foldedAnswer('screenSharpness', a), 'Up to 4K, Dolby Vision');
  assert.equal(foldedAnswer('screenSharpness', { ...a, screenSharpness: '1080p', screenColor: 'sdr' }), 'Up to 1080p, normal color');
  assert.equal(foldedAnswer('screenSharpness', { ...a, screenSharpness: 'notSure', screenColor: 'hdr' }), 'Sharpness: not sure, HDR');
  assert.equal(foldedAnswer('screenSharpness', { ...a, screenSharpness: 'notSure', screenColor: 'notSure' }), 'Sharpness: not sure, color: not sure');
  assert.equal(foldedAnswer('languages', a), 'English, or else Spanish. Foreign ones in the original language, never a dub');
  assert.equal(foldedAnswer('languages', { ...a, dubs: true }), 'English, or else Spanish. Foreign ones in the original language, a dub if there’s nothing else');
  assert.equal(foldedAnswer('languages', { ...a, foreign: 'dubbed' }), 'English, or else Spanish. Foreign ones dubbed');
  assert.equal(foldedAnswer('sharpness', a), '4K or 1080p, then 720p');
  assert.equal(foldedAnswer('source', a), 'Streaming, then smaller Blu-ray. HBO Max, then Netflix or Apple TV+');
  assert.equal(foldedAnswer('color', a), 'Dolby Vision with HDR, then normal color');
  assert.equal(foldedAnswer('extras', a), 'Hybrid and Atmos sound, then longer cut');
  assert.equal(foldedAnswer('maxGbPerHour', a), 'Films up to about 24 GB, episodes up to about 9 GB');
  assert.equal(foldedAnswer('lastResort', a), 'Never: 3D, burned-in subtitles, upscaled by AI, badly made copies');
  assert.equal(foldedAnswer('holdOn', a), 'Let Codename: Kaiju find the best pick');
});

test('a folded "any", no limit and nothing on Never are answers; one not given is empty', () => {
  assert.deepEqual((['sharpness', 'source', 'color', 'extras', 'maxGbPerHour'] as const).map((q) => foldedAnswer(q, ANY)), ['Any', 'Any', 'Any', 'Nothing else', 'No limit']);
  assert.equal(foldedAnswer('lastResort', { lastResort: { cinema: true, threeD: true, burnedIn: true, aiUpscale: true, badlyMade: true } }), 'Never: nothing');
  assert.equal(foldedAnswer('lastResort', notSetUp()), 'Never: Cinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies');
  for (const q of ['screenSharpness', 'languages', 'sharpness', 'source', 'color', 'extras', 'maxGbPerHour', 'holdOn'] as const) assert.equal(foldedAnswer(q, notSetUp()), '', q);
  assert.equal(sizeWords(3), 'Films up to about 6 GB, episodes up to about 2.3 GB');
});
