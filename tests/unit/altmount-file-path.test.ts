// The file path handed to AltMount is cleaned first: the same file under any spelling, and no way up out of its folder.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAltmountBackend } from '../../src/backends/altmount.ts';

const backend = createAltmountBackend({ url: 'http://127.0.0.1:9', apiKey: 'k' });
const sent = (p: string) => backend.mediaRequest(p).url.searchParams.get('path');

test('an honest path goes on as it is', () => {
  assert.equal(sent('movies/Some.Release/film.mkv'), 'movies/Some.Release/film.mkv');
  assert.equal(sent('/movies/A [2020] (x)/ünï.mkv'), '/movies/A [2020] (x)/ünï.mkv');
});

test('doubled, dotted and backslash spellings are made plain', () => {
  assert.equal(sent('movies//Some.Release/./film.mkv'), 'movies/Some.Release/film.mkv');
  assert.equal(sent('movies\\Some.Release\\film.mkv'), 'movies/Some.Release/film.mkv');
});

test('a path that climbs out of its folder, or holds a control character, is refused', () => {
  for (const bad of ['../../etc/passwd', 'movies/../../x.mkv', 'movies\\..\\..\\x', '..', '/movies/../x', 'movies/a\0.mkv', 'movies/a\n.mkv', '']) {
    assert.throws(() => backend.mediaRequest(bad), /file path/i, JSON.stringify(bad));
  }
});
