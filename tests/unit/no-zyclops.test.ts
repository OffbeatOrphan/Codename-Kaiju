// Zyclops is deleted entirely: no code, route, setting or mark is left in Codename: Kaiju's server, its
// settings app or the env example. It may still be named by the drop list, which removes its settings from an old
// config (src/config/deletedSettingsMigration.ts), and by a line that notes its deletion. How a search works
// without it: search-old-config.mjs.
// The search switches went with it: none is read from the config any more (src/config/searchSwitches.ts holds them).
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.(ts|tsx|js|mjs|css|html|json)$/.test(p) ? [p] : [];
  });
}

const DROP_LIST = path.join('src', 'config', 'deletedSettingsMigration.ts');

test('no Zyclops code, route, setting or mark is left in the server, the settings app or the env example', () => {
  const found: string[] = [];
  for (const file of [...files('src'), ...files(path.join('ui', 'src')), '.env.example']) {
    if (file === DROP_LIST) continue;
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/zyclops/i.test(line) && !/\b(deleted|removed|dropped)\b/i.test(line)) found.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});

test('the Zyclops mark (🤖, a result Zyclops called healthy) is gone from the stream list', () => {
  assert.doesNotMatch(fs.readFileSync(path.join('src', 'addon', 'streamBuilder.ts'), 'utf8'), /🤖/u);
});

test('no search switch is read from the config: the search code reads the fixed ones', () => {
  const SWITCHES = ['includeSeasonPacks', 'seasonPackPagination', 'seasonPackAdditionalPages', 'skipAnimeTitleResolve', 'urlDedup',
    'junkFilter', 'cacheEmptyResults', 'absoluteEpisodeFallback', 'parallelAlternateTitleSearch', 'tvdbPreferEnglishTitle',
    'aliasTitleFallback', 'includeMultiSeasonPacks', 'seriesPackKeywords', 'seriesPackPagination', 'seriesPackAdditionalPages'];
  const found: string[] = [];
  for (const file of files('src')) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      for (const s of SWITCHES) if (new RegExp(`(searchConfig|config|configData)\\??\\.${s}\\b`).test(line)) found.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});
