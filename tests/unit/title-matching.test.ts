// Title matching on release names an indexer sends: accents come off Latin letters only, edition words are dropped,
// and a hostile name (tens of thousands of combining marks, dashes or spaces, or hundreds of CJK or Cyrillic letters)
// is read in a few milliseconds, never seconds: the matcher runs on the one thread that also serves every play. A name
// is cut to 512 characters where the Newznab answer is read, so every reader after it gets a short one.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/title-matching.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { parseYear, parseMetadata, MAX_RELEASE_NAME_LENGTH } from '../../src/parsers/metadataParsers.ts';
import { redirectConfigDir } from './redirect-config.ts';
import {
  stripDiacritics,
  normalizeTitle,
  extractTitleFromRelease,
  isTextSearchMatch,
  isRemakeFiltered,
  titleContainsSeasonPack,
} from '../../src/parsers/titleMatching.ts';

const redirected = redirectConfigDir('ck-title-matching-');
const { parseNewznabXmlWithMeta } = await import('../../src/parsers/newznabClient.ts');
const { strictMatch, nameKeeps, withFlowTitle, flowTitleOf } = await import('../../src/parsers/searchFlow.ts');
after(() => redirected.restore());

const HOSTILE = 50_000;
const LIMIT_MS = 100;

function timed(fn: () => unknown): number {
  // Warm up first (the release parser builds its patterns on its first name), so only the hostile name is timed.
  isTextSearchMatch('Movie', 'Movie.2001.1080p', '2001');
  isRemakeFiltered('Movie.2001.1080p', 'Pilot', '2001');
  titleContainsSeasonPack('Show.S01.1080p', 1);
  const start = performance.now();
  fn();
  return performance.now() - start;
}

test('accents come off Latin letters only, byte for byte as before', () => {
  const cases: Array<[string, string, string]> = [
    ['Pokémon', 'Pokemon', 'pokemon'],
    ['Amélie', 'Amelie', 'amelie'],
    ['Mój ёжик й', 'Moj ёжик й', 'moj'],
    ['Άλφα Ομάδα', 'Άλφα Ομάδα', ''],
    ['주간 합창', '주간 합창', ''],
    ['葬送のフリーレン', '葬送のフリーレン', ''],
    ['Frieren 葬送', 'Frieren 葬送', 'frieren'],
    ['e\u0301\u0323\u0308x', 'ex', 'ex'],
    ['Ñandú', 'Nandu', 'nandu'],
    ['Café Мой ё é', 'Cafe Мой ё e', 'cafee'],
    ['ǅemal Ṣạ', 'ǅemal Sa', 'emalsa'],
    ['a\u0951\u0301', 'a\u0951', 'a'],
    ['Ки\u0301но', 'Ки\u0301но', ''],
    ["L'Été d'Ẫ", 'LEte dA', 'leteda'],
  ];
  for (const [input, stripped, normalized] of cases) {
    assert.equal(stripDiacritics(input), stripped, `stripDiacritics(${JSON.stringify(input)})`);
    assert.equal(normalizeTitle(input), normalized, `normalizeTitle(${JSON.stringify(input)})`);
  }
});

test('normal releases still match: accents, edition words, a long but real name', () => {
  assert.equal(isTextSearchMatch('Amélie', 'Amelie.2001.1080p.BluRay.x264-GRP', '2001'), true);
  assert.equal(isTextSearchMatch('Pokémon Detective Pikachu', 'Pokemon.Detective.Pikachu.2019.1080p.WEB-DL', '2019'), true);
  for (const release of [
    'The.Last.of.the.Mohicans.Directors.Cut.1992.1080p.BluRay',
    'The.Last.of.the.Mohicans-Directors.Cut.1992.1080p',
    'The.Last.of.the.Mohicans.DC.1992.1080p',
    'The.Last.of.the.Mohicans.Dir.Cut.1992.1080p',
    'The.Last.of.the.Mohicans.DirCut.1992.1080p',
  ]) {
    assert.equal(isTextSearchMatch('The Last of the Mohicans', release, '1992'), true, release);
  }
  assert.equal(isTextSearchMatch('The Last of the Mohicans', 'The.Last.of.Us.S01E01.1080p', '1992'), false);
  // A name past the release parser's 512 characters is still judged on its start.
  const long = `Amelie.2001.1080p.BluRay.${'x'.repeat(600)}`;
  assert.equal(isTextSearchMatch('Amélie', long, '2001'), true);
  assert.equal(extractTitleFromRelease(long), 'Amelie');
});

test('50,000 combining marks are read in under 100 ms', () => {
  const marks = `e${'\u0301'.repeat(HOSTILE)}`;
  const ms = timed(() => {
    assert.equal(stripDiacritics(marks), 'e');
    normalizeTitle(marks);
    isTextSearchMatch('Movie', `Movie ${marks} 1080p`, '2001');
    isRemakeFiltered(`Movie ${marks}`, 'Pilot', '2001');
  });
  assert.ok(ms < LIMIT_MS, `took ${ms.toFixed(1)} ms`);
});

test('50,000 dashes and spaces are read in under 100 ms', () => {
  for (const filler of [' - '.repeat(HOSTILE / 3), ' '.repeat(HOSTILE), '-'.repeat(HOSTILE), '. '.repeat(HOSTILE / 2)]) {
    const release = `Movie ${filler}1080p`;
    const ms = timed(() => {
      isTextSearchMatch('Movie', release, '2001', undefined, ['Movie DC']);
      isRemakeFiltered(release, 'Pilot', '2001');
      extractTitleFromRelease(release);
      titleContainsSeasonPack(`Show S01${filler}`, 1);
    });
    assert.ok(ms < LIMIT_MS, `took ${ms.toFixed(1)} ms on ${JSON.stringify(filler.slice(0, 6))}…`);
  }
});

test('a 512-character CJK or Cyrillic name is read under the timing limit, and a real one keeps its year', () => {
  parseYear('Movie.2001.1080p');
  for (const [script, name] of [
    ['CJK', '葬'.repeat(MAX_RELEASE_NAME_LENGTH)],
    ['Cyrillic', 'Ж'.repeat(MAX_RELEASE_NAME_LENGTH)],
    ['CJK and spaces', '葬 '.repeat(MAX_RELEASE_NAME_LENGTH / 2)],
    ['Cyrillic words', 'Мастер и Маргарита '.repeat(30).slice(0, MAX_RELEASE_NAME_LENGTH)],
  ]) {
    const ms = timed(() => { parseYear(name); parseMetadata(`${name.slice(1)}x`); });
    assert.ok(ms < LIMIT_MS, `${script}: took ${ms.toFixed(1)} ms`);
  }
  assert.equal(parseYear('Мастер и Маргарита / Master i Margarita (2024) WEB-DL 1080p'), '2024');
  assert.equal(parseYear('[Group] 葬送のフリーレン - Sousou no Frieren 2023 1080p'), '2023');
  assert.equal(parseMetadata('Мастер.и.Маргарита.2024.WEB-DL.1080p.x264-GRP').resolution, '1080p');
});

test('an episode name ending in 50,000 spaces is read under the timing limit', () => {
  const ms = timed(() => isRemakeFiltered('Show.S01E01.1080p', `Pilot${' '.repeat(HOSTILE)}`, '2001'));
  assert.ok(ms < LIMIT_MS, `took ${ms.toFixed(1)} ms`);
  assert.equal(isRemakeFiltered('Show.S01E01.Pilot.1080p', 'Pilot (2)   ', '2001'), false, 'the (2) still goes');
  assert.equal(isRemakeFiltered('Show.S01E01.Other.1080p', 'Pilot (2)', '2001'), true);
});

test('a Newznab answer\'s names are cut to 512 characters, so Search Flow reads them in milliseconds', async () => {
  const long = `Movie.2001.1080p.${'e\u0301'.repeat(400_000)}`;
  const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
    <item><title>${long}</title><link>http://127.0.0.1/a.nzb</link><size>1</size></item>
    <item><title>Movie.2001.1080p.WEB-DL.x264-GRP</title><link>http://127.0.0.1/b.nzb</link><size>1</size></item></channel></rss>`;
  const { results } = await parseNewznabXmlWithMeta(xml);
  assert.equal(results[0].title.length, MAX_RELEASE_NAME_LENGTH);
  assert.equal(results[0].title, long.slice(0, MAX_RELEASE_NAME_LENGTH));
  assert.equal(results[1].title, 'Movie.2001.1080p.WEB-DL.x264-GRP');
  const title = flowTitleOf({ type: 'movie', title: 'Movie', year: '2001' });
  for (const { title: release } of results) {
    const ms = timed(() => {
      strictMatch(release, title);
      withFlowTitle(title, () => nameKeeps('Movie', release, '2001'));
    });
    assert.ok(ms < 100, `took ${ms.toFixed(1)} ms`);
  }
});
