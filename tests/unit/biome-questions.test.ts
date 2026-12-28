// The questions of a Biome's set-up without the page: when one counts as answered, where a kept draft goes on, the line a
// folded one shows, and the file size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notSetUp, picksProblem, type BiomeDraft } from '../../src/biome/picks.ts';
import {
  answer, colorChoicesFor, firstLimit, limitTooSmallForRemux, passed, QUESTIONS, resumeAt, ruledOutBy, sameDraft, sharpnessChoicesFor,
} from '../../ui/src/app/biome/questions.ts';

const full: BiomeDraft = {
  ...notSetUp(), screenSharpness: '4k', screenColor: 'dv',
  languages: [['en'], ['fr', 'de']], foreign: 'original', sharpness: [['4k', '1080p'], ['720p']], source: [['remux'], ['web']],
  service: [['nf']], color: [], extras: [['imax', 'trusted'], ['longer']], maxGbPerHour: 20, holdOn: 'best',
};
const said = (d: BiomeDraft) => QUESTIONS.map((q) => q.said(d));

test('nothing is answered at the start, and a kept draft goes on at the first question that is not', () => {
  assert.equal(resumeAt(notSetUp()), 0);
  assert.equal(resumeAt({ ...notSetUp(), screenSharpness: '1080p' }), 0, 'sharpness alone is half an answer');
  assert.equal(resumeAt({ ...notSetUp(), screenSharpness: '1080p', screenColor: 'hdr', languages: [['en']] }), 1, 'a language alone is half an answer');
  const { holdOn: _, ...eight } = full;
  assert.equal(QUESTIONS[resumeAt(eight)].id, 'lastResort', 'the last resorts are seen, not skipped');
  assert.equal(resumeAt(full), 9);
  assert.equal(picksProblem(full), null);
});

test('a question that lost its answer holds up the ones after it', () => {
  assert.equal(passed(full, 9), 9);
  assert.equal(passed(answer(full, { sharpness: undefined }), 9), 2);
});

test('the streaming service comes and goes with streaming, defaulting to any/best available', () => {
  assert.deepEqual(answer(full, { source: [['remux']] }).service, []);
  assert.deepEqual(answer(full, { source: [['web'], ['remux']] }).service, [['nf']], 'another order keeps it');
  const noStreaming = answer(full, { source: [] });
  assert.equal(passed(noStreaming, 9), 9);
  const backToStreaming = answer(noStreaming, { source: [['web']] });
  assert.deepEqual(backToStreaming.service, [], 'streaming picked again defaults to any/best available');
  assert.equal(passed(backToStreaming, 9), 9, 'Next is enabled right away when streaming is picked');
  assert.equal(answer(full, { source: undefined }).service, undefined, 'clearing source clears service');
});

test('Sharpness and Color stop offering what the screen cannot play, and lowering the screen takes out ruled-out picks', () => {
  assert.deepEqual(sharpnessChoicesFor({ screenSharpness: '4k' }).map((c) => c.value), ['4k', '1080p', '720p']);
  assert.deepEqual(sharpnessChoicesFor({ screenSharpness: 'notSure' }).map((c) => c.value), ['4k', '1080p', '720p']);
  assert.deepEqual(sharpnessChoicesFor({ screenSharpness: '1080p' }).map((c) => c.value), ['1080p', '720p']);
  assert.deepEqual(sharpnessChoicesFor({ screenSharpness: '720p' }).map((c) => c.value), ['720p']);
  assert.deepEqual(colorChoicesFor({ screenColor: 'dv' }).map((c) => c.value), ['dvHdr', 'dv', 'hdr', 'sdr']);
  assert.deepEqual(colorChoicesFor({ screenColor: 'notSure' }).map((c) => c.value), ['dvHdr', 'dv', 'hdr', 'sdr']);
  assert.deepEqual(colorChoicesFor({ screenColor: 'hdr' }).map((c) => c.value), ['dvHdr', 'hdr', 'sdr']);
  assert.deepEqual(colorChoicesFor({ screenColor: 'sdr' }).map((c) => c.value), ['sdr']);

  assert.deepEqual(ruledOutBy(full, { screenSharpness: '1080p' }), { sharpness: ['4k'], color: [] });
  const lowered = answer(full, { screenSharpness: '1080p' });
  assert.deepEqual(lowered.sharpness, [['1080p'], ['720p']]);
  assert.equal(picksProblem(lowered), null);

  const colored: BiomeDraft = { ...full, sharpness: [['4k']], color: [['dvHdr'], ['hdr']] };
  assert.deepEqual(ruledOutBy(colored, { screenSharpness: '720p', screenColor: 'sdr' }), { sharpness: ['4k'], color: ['dvHdr', 'hdr'] });
  const stripped = answer(colored, { screenSharpness: '720p', screenColor: 'sdr' });
  assert.deepEqual(stripped.sharpness, []);
  assert.deepEqual(stripped.color, []);
  assert.equal(picksProblem(stripped), null);
});

test('folded, each question says its answer', () => {
  assert.deepEqual(said(full), [
    'Up to 4K, Dolby Vision',
    'English, or else French or German. Foreign ones in the original language, never a dub',
    '4K or 1080p, then 720p', 'Remux, then streaming. Netflix', 'Any', 'IMAX and trusted group, then longer cut',
    'Films up to about 40 GB, episodes up to about 15 GB',
    'Never: Cinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies', 'Let Codename: Kaiju find the best pick',
  ]);
  const other = said({ ...full, foreign: 'dubbed', extras: [], maxGbPerHour: null, lastResort: { cinema: true, threeD: true, burnedIn: true, aiUpscale: true, badlyMade: true } });
  assert.deepEqual([other[1], other[5], other[6], other[7]], ['English, or else French or German. Foreign ones dubbed', 'Nothing else', 'No limit', 'Never: nothing']);
});

test('the size starts where the picks fit, and warns when a Remux no longer does', () => {
  for (const sharpness of [[['4k']], [['1080p']], []] as BiomeDraft['sharpness'][]) {
    const d = { ...full, sharpness };
    assert.equal(limitTooSmallForRemux({ ...d, maxGbPerHour: firstLimit(d) }), false);
  }
  assert.equal(limitTooSmallForRemux({ ...full, maxGbPerHour: 20 }), true);
  assert.equal(limitTooSmallForRemux({ ...full, sharpness: [['1080p']], maxGbPerHour: 16 }), false);
  assert.equal(limitTooSmallForRemux({ ...full, sharpness: [['1080p']], maxGbPerHour: 12 }), true);
  assert.equal(limitTooSmallForRemux({ ...full, source: [['bluray']], maxGbPerHour: 1 }), false);
  assert.equal(limitTooSmallForRemux({ ...full, maxGbPerHour: null }), false);
  assert.equal(firstLimit({ source: [['web']] }), 12);
});

test('sameDraft ignores key order when a pick is cleared and restored', () => {
  const reselected = answer(answer(full, { sharpness: undefined }), { sharpness: full.sharpness });
  assert.notEqual(JSON.stringify(reselected), JSON.stringify(full), 'key order changed');
  assert.equal(sameDraft(reselected, full), true);
  assert.equal(sameDraft(answer(full, { sharpness: [['1080p']] }), full), false);
  assert.equal(sameDraft({ ...full, lastResort: { badlyMade: false, aiUpscale: false, burnedIn: false, threeD: false, cinema: false } }, full), true);
});
