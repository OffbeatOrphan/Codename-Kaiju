// Saved Regeneration groups from an older Version (schema v3, without postedAt) load cleanly
// and place undated candidates in the oldest age group behind fresh ones; new groups persist postedAt.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/regeneration-age.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { redirectConfigDir, REAL_CONFIG_DIR } from './redirect-config.ts';
import type { BiomePicks } from '../../src/biome/picks.ts';

const redirected = redirectConfigDir('ck-regen-age-');
after(() => redirected.restore());

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const OLD_GROUP_ID = 'legacy-v3';
const FILE = path.join(redirected.tmpDir, 'regeneration-groups.json');
const NAME = 'Quiet.Harbor.2021';
const LEGACY_TITLE = `${NAME}.2160p.WEB-DL.HDR10.H.265-OLDG`;
const FRESH_TITLE = `${NAME}.2160p.WEB-DL.HDR10.H.265-FRSH`;

// Write an older v3 group with no postedAt field before importing regeneration.ts.
redirected.real.writeFileSync(
  FILE,
  JSON.stringify([
    {
      version: 3,
      id: OLD_GROUP_ID,
      createdAt: NOW,
      context: { sessionKey: 'a-test:movie:tt0000009::', type: 'movie', imdbId: 'tt0000009', originalLanguage: 'en', runtime: 7200 },
      candidates: [
        {
          nzbUrl: 'http://indexer.invalid/old.nzb',
          title: LEGACY_TITLE,
          indexerName: 'One',
          size: 20e9,
          isSeasonPack: false,
          flow: 'sure',
        },
      ],
    },
  ]),
);

const { configData } = await import('../../src/config/index.ts');
const { getRegenerationGroup, createRegenerationGroup } = await import('../../src/play/regeneration.ts');
const { inHuntOrder } = await import('../../src/play/biomeHunt.ts');

const PICKS: BiomePicks = {
  screenSharpness: '4k', screenColor: 'dv',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['4k']], source: [], service: [],
  color: [['hdr']], extras: [], maxGbPerHour: null, holdOn: 'sharpness',
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
};

test('a v3 Regeneration group saved without upload dates loads cleanly and orders behind fresh copies', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  configData.filters = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: {} }, picks: PICKS } as never;

  const group = getRegenerationGroup(OLD_GROUP_ID);
  assert.ok(group, 'older v3 group without postedAt still loads');
  assert.equal(group.candidates.length, 1);
  assert.equal(group.candidates[0].postedAt, undefined);

  const ordered = inHuntOrder(group.context, [
    ...group.candidates,
    { nzbUrl: 'http://indexer.invalid/fresh.nzb', title: FRESH_TITLE, indexerName: 'One', size: 10e9, isSeasonPack: false, flow: 'sure', postedAt: NOW - 10 * DAY_MS },
  ]);
  assert.deepEqual(ordered.map(c => c.title), [FRESH_TITLE, LEGACY_TITLE]);
});

test('creating a Regeneration group persists candidate postedAt to disk', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const freshPostedAt = NOW - 14 * DAY_MS;
  createRegenerationGroup('with-age', [
    { nzbUrl: 'http://indexer.invalid/fresh.nzb', title: FRESH_TITLE, indexerName: 'One', size: 10e9, postedAt: freshPostedAt },
  ], { sessionKey: 'a-test:movie:tt0000010::', type: 'movie', imdbId: 'tt0000010' });

  const disk = JSON.parse(fs.readFileSync(path.join(REAL_CONFIG_DIR, 'regeneration-groups.json'), 'utf8')) as { id: string; candidates: { postedAt?: number }[] }[];
  const saved = disk.find(g => g.id === 'with-age');
  assert.equal(saved?.candidates[0].postedAt, freshPostedAt);
});
