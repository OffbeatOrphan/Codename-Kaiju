import test from 'node:test';
import assert from 'node:assert/strict';
import { readyMediaOf } from '../../src/backends/altmount.js';

const BASE = 'http://altmount:8080';
const url = (path: string) => `${BASE}/api/files/stream?path=${encodeURIComponent(path)}&download_key=abc`;
// Real v0.4.0 reply (StremioStreamsResponse): queue fields next to `streams`, entries are url/title/name only.
const reply = (extra: Record<string, unknown>, path = '/complete/codename-kaiju/Movie/Movie.mkv') =>
  JSON.stringify({ streams: [{ url: url(path), title: 'Movie.mkv', name: 'AltMount' }], ...extra });

test('a reused completed item is ready (queue fields at the top of the reply)', () => {
  assert.deepEqual(readyMediaOf(reply({ _queue_item_id: 4, _queue_status: 'completed', _cached: true }), BASE),
    { queueId: '4', videoPath: '/complete/codename-kaiju/Movie/Movie.mkv', cached: true, status: 'completed' });
});

test('a streamable item is ready', () => {
  assert.equal(readyMediaOf(reply({ _queue_item_id: 6, _queue_status: 'streamable', _cached: false }), BASE)?.videoPath,
    '/complete/codename-kaiju/Movie/Movie.mkv');
});

test('not ready, no streams, or not JSON means no media', () => {
  assert.equal(readyMediaOf(reply({ _queue_item_id: 6, _queue_status: 'processing', _cached: false }), BASE), null);
  assert.equal(readyMediaOf(JSON.stringify({ streams: [], _queue_item_id: 6, _queue_status: 'completed', _cached: true }), BASE), null);
  assert.equal(readyMediaOf('oops', BASE), null);
});

test('queue fields inside a stream entry are not the contract', () => {
  const old = JSON.stringify({ streams: [{ url: url('/m.mkv'), _queue_status: 'completed', _cached: true }] });
  assert.equal(readyMediaOf(old, BASE), null);
});

// AltMount lists a release's videos by name and keeps a sample over 200 MiB, so a sample can come first.
const offering = (folder: string, ...names: string[]) => JSON.stringify({
  streams: names.map(n => ({ url: url(`/complete/codename-kaiju/${folder}/${n}`), title: n, name: 'AltMount' })),
  _queue_item_id: 7, _queue_status: 'streamable', _cached: false,
});
const picked = (release: string, ...names: string[]) =>
  readyMediaOf(offering(release, ...names), BASE, release)?.videoPath.split('/').pop();

test('a film is picked over the sample listed before it', () => {
  assert.equal(picked('Unabomber.2026.2160p.MULTI.WEB-DL.SDR.H265-AOC', 'Sample.mkv', 'Unabomber.2026.2160p.MULTI.WEB-DL.SDR.H265-AOC.mkv'),
    'Unabomber.2026.2160p.MULTI.WEB-DL.SDR.H265-AOC.mkv');
});

test('an episode is picked over the sample listed before it', () => {
  assert.equal(picked('show.s01e02', 'show.s01e02-sample.mkv', 'show.s01e02.mkv'), 'show.s01e02.mkv');
});

test('a sample is picked when nothing else is offered', () => {
  assert.equal(picked('Movie.2026.1080p', 'Sample.mkv'), 'Sample.mkv');
  assert.equal(picked('Movie.2026.1080p', 'a-sample.mkv', 'b-sample.mkv'), 'a-sample.mkv');
});

test('a release with "Sample" in its own name is picked from as before', () => {
  assert.equal(picked('The.Sample.2026.1080p', 'The.Sample.2026.1080p.mkv', 'Trailer.mkv'), 'The.Sample.2026.1080p.mkv');
});

test('a release with "Sample" in its own name is not played from its own sample', () => {
  const film = 'The.Sample.2026.1080p-GRP';
  assert.equal(picked(film, `${film}-sample.mkv`, `${film}.mkv`), `${film}.mkv`);
  assert.equal(picked(film, 'grp-sample.mkv', `${film}.mkv`), `${film}.mkv`);
  assert.equal(picked(film, 'The.Sample-sample.mkv', 'The.Sample.mkv'), 'The.Sample.mkv');
});

test('only the whole word is a sample, and only in the file\'s own name', () => {
  assert.equal(picked('Movie.2026.1080p', 'Free.Samples.mkv', 'Other.mkv'), 'Free.Samples.mkv');
  assert.equal(picked('Movie.2026.1080p', 'movie_SAMPLE_clip.mkv', 'movie_full.mkv'), 'movie_full.mkv');
  assert.equal(readyMediaOf(offering('sample', 'a.mkv', 'b.mkv'), BASE, 'Movie.2026.1080p')?.videoPath, '/complete/codename-kaiju/sample/a.mkv');
});
