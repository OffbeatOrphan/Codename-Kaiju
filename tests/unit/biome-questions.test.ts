// The questions of a Biome's set-up without the page: when one counts as answered, where a kept draft goes on, the line a
// folded one shows, and the file size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notSetUp, picksProblem, type BiomeDraft } from '../../src/biome/picks.ts';
import { answer, firstLimit, limitTooSmallForRemux, passed, QUESTIONS, resumeAt, sameDraft } from '../../ui/src/app/biome/questions.ts';

const full: BiomeDraft = {
  ...notSetUp(), languages: [['en'], ['fr', 'de']], foreign: 'original', sharpness: [['4k', '1080p'], ['720p']], source: [['remux'], ['web']],
  service: [['nf']], color: [], extras: [['imax', 'trusted'], ['longer']], maxGbPerHour: 20, holdOn: 'best',
};
const said = (d: BiomeDraft) => QUESTIONS.map((q) => q.said(d));

test('nothing is answered at the start, and a kept draft goes on at the first question that is not', () => {
  assert.equal(resumeAt(notSetUp()), 0);
  assert.equal(resumeAt({ ...notSetUp(), languages: [['en']] }), 0, 'a language alone is half an answer');
  const { holdOn: _, ...seven } = full;
  assert.equal(QUESTIONS[resumeAt(seven)].id, 'lastResort', 'the last resorts are seen, not skipped');
  assert.equal(resumeAt(full), 8);
  assert.equal(picksProblem(full), null);
});

test('a question that lost its answer holds up the ones after it', () => {
  assert.equal(passed(full, 8), 8);
  assert.equal(passed(answer(full, { sharpness: undefined }), 8), 1);
});

test('the streaming service comes and goes with streaming', () => {
  assert.deepEqual(answer(full, { source: [['remux']] }).service, []);
  assert.deepEqual(answer(full, { source: [['web'], ['remux']] }).service, [['nf']], 'another order keeps it');
  const noStreaming = answer(full, { source: [] });
  assert.equal(passed(noStreaming, 8), 8);
  assert.equal(passed(answer(noStreaming, { source: [['web']] }), 8), 2, 'streaming picked again asks which');
});

test('folded, each question says its answer', () => {
  assert.deepEqual(said(full), [
    'English, or else French or German. Foreign ones in the original language, never a dub',
    '4K or 1080p, then 720p', 'Remux, then streaming. Netflix', 'Any', 'IMAX and trusted group, then longer cut',
    'Films up to about 40 GB, episodes up to about 15 GB',
    'Never: Cinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies', 'Let Codename: Kaiju find the best pick',
  ]);
  const other = said({ ...full, foreign: 'dubbed', extras: [], maxGbPerHour: null, lastResort: { cinema: true, threeD: true, burnedIn: true, aiUpscale: true, badlyMade: true } });
  assert.deepEqual([other[0], other[4], other[5], other[6]], ['English, or else French or German. Foreign ones dubbed', 'Nothing else', 'No limit', 'Never: nothing']);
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
