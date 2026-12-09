// The Results settings: one set of three, which resolutions to show, what to prefer in order, and how
// many entries per resolution. Movie and TV overrides, regex rules and SEL scoring, and the other filter settings are
// gone; remake detection, multi-episode files, packs and editions are fixed at today's behaviour.
// An old config keeps its main settings and loses the rest (foldResultsSettings, run at startup and on every save);
// the stream list follows the three (applyUserFilters, the code the addon calls). The real server path (config on
// disk, /api/config, an old page's save, the stream list through the addon) is INT-RESULTS-OLD-CONFIG-001.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldResultsSettings, PREFER_DEFAULT, validateResultsSettings } from '../../src/config/resultsSettings.ts';
import { configData } from '../../src/config/index.ts';
import { applyUserFilters } from '../../src/addon/resultProcessor.ts';

/** The settings an old page wrote: every filter setting, rules, and a movie and a TV override. */
const OLD_FILTERS = {
  sortOrder: ['regexScore', 'size', 'quality', 'videoTag', 'seScore', 'encode', 'visualTag', 'audioTag', 'language', 'edition'],
  enabledSorts: { regexScore: true, quality: true, videoTag: true, size: true, encode: true, visualTag: false, audioTag: true, language: false, edition: false, seScore: true },
  sortDirections: { size: 'asc' },
  enabledPriorities: { resolution: { '720p': false, '4k': true }, video: { CAM: false }, encode: {}, visualTag: { '3D': false }, audioTag: {}, language: {}, edition: {} },
  minFileSize: 1, maxFileSize: 2e10, minSeasonPackSize: 1, maxSeasonPackSize: 1e11, minSeasonPackEpisodeSize: 1, maxSeasonPackEpisodeSize: 1e10,
  maxStreams: 30, maxStreamsPerResolution: 3, maxStreamsPerQuality: 4, maxSeasonPacks: 2,
  resolutionPriority: ['1080p', '4k', '1440p', '720p', 'Unknown', '576p', '540p', '480p', '360p', '240p', '144p'],
  videoPriority: ['WEB-DL'], encodePriority: ['hevc'], visualTagPriority: ['HDR'], audioTagPriority: ['DD+'], languagePriority: ['English'], editionPriority: ['IMAX'],
  preferNonStandardEdition: true, preferSeasonPacks: true, enableRemakeFiltering: false, allowMultiEpisodeFiles: false,
  rules: {
    rankedRegexPatterns: [{ id: 'r1', name: 'No HEVC', pattern: 'x265', score: 0, mode: 'drop' }],
    rankedStreamExpressions: [{ id: 's1', name: 'Big', expression: 'size > 1', score: 100 }],
    remoteRankedRegexUrls: ['https://rules.example/regex.json'], remoteRankedStreamExpressionUrls: [],
  },
};

test('an old config with movie and TV overrides and regex and SEL rules keeps its main settings and loses the rest', () => {
  const c: Record<string, unknown> = {
    cacheTTL: 9000,
    filters: structuredClone(OLD_FILTERS),
    movieFilters: { ...structuredClone(OLD_FILTERS), maxStreamsPerResolution: 1 },
    tvFilters: { ...structuredClone(OLD_FILTERS), enabledPriorities: { resolution: { '1080p': false } } },
  };
  assert.equal(foldResultsSettings(c), true);
  assert.deepEqual(c, {
    cacheTTL: 9000,
    filters: {
      // The order kept for the five that remain, the switched-off one (HDR) after the ones that were on.
      sortOrder: ['size', 'quality', 'videoTag', 'audioTag', 'visualTag'],
      enabledPriorities: { resolution: { '720p': false } },
      maxStreamsPerResolution: 3,
    },
  });
  assert.equal(foldResultsSettings(c), false, 'a second startup finds nothing to change');
});

test('a config that never set Results is left as it is; an old one with no order gets the default order', () => {
  const none: Record<string, unknown> = { cacheTTL: 9000 };
  assert.equal(foldResultsSettings(none), false);
  assert.deepEqual(none, { cacheTTL: 9000 });

  const bare: Record<string, unknown> = { filters: { sortOrder: [] } };
  assert.equal(foldResultsSettings(bare), true);
  assert.deepEqual(bare, { filters: { sortOrder: PREFER_DEFAULT, enabledPriorities: { resolution: {} } } });
});

/** A save as updateSettings handles it: folded first, then checked (settingsUpdater.ts). */
const save = (filters: Record<string, unknown>) => {
  const c: Record<string, unknown> = { filters };
  foldResultsSettings(c);
  validateResultsSettings(c.filters as Record<string, unknown>);
  return c.filters;
};

test('a save is folded before it is checked: a partial order is completed, an unknown resolution and an old limit above 50 are mended, and only hiding every resolution is refused', () => {
  // These two were asserted as refusals on the check alone, which no save reaches; the fold mends them first.
  assert.deepEqual((save({ sortOrder: ['size'] }) as { sortOrder: string[] }).sortOrder, ['size', ...PREFER_DEFAULT.filter((k) => k !== 'size')]);
  assert.deepEqual(save({ sortOrder: PREFER_DEFAULT, enabledPriorities: { resolution: { '8k': false, '720p': 'no' } } }),
    { sortOrder: PREFER_DEFAULT, enabledPriorities: { resolution: {} } });
  assert.equal((save({ sortOrder: PREFER_DEFAULT, maxStreamsPerResolution: 100 }) as { maxStreamsPerResolution: number }).maxStreamsPerResolution, 50);
  assert.equal('maxStreamsPerResolution' in (save({ sortOrder: PREFER_DEFAULT, maxStreamsPerResolution: 0 }) as object), false, '0 is no limit');
  const all = Object.fromEntries(['4k', '1440p', '1080p', '720p', 'Unknown', '576p', '540p', '480p', '360p', '240p', '144p'].map((r) => [r, false]));
  assert.throws(() => save({ sortOrder: PREFER_DEFAULT, enabledPriorities: { resolution: all } }), /Show at least one resolution/);
  assert.doesNotThrow(() => save({ sortOrder: [...PREFER_DEFAULT].reverse(), enabledPriorities: { resolution: { '720p': false } }, maxStreamsPerResolution: 2 }));
});

// What the indexers found, as the list pipeline gets them.
const GB = 1e9;
const rel = (title: string, size: number) => ({ title, size, link: `http://127.0.0.1:1/${title}.nzb`, pubDate: 'Sat, 07 Nov 2026 00:00:00 GMT' });
const FOUND = [
  rel('Show.S01E01.1080p.WEB-DL.H264-SMALL', 2 * GB),
  rel('Show.S01E01.1080p.BluRay.REMUX.H264-REMUX', 20 * GB),
  rel('Show.S01E01.1080p.WEB-DL.H264-BIG', 6 * GB),
  rel('Show.S01E01.2160p.WEB-DL.HDR.H265-UHD', 15 * GB),
  rel('Show.S01E01.720p.WEB-DL.H264-HD', 1 * GB),
  rel('Show.S01E01.1080p.3D.BluRay.H264-THREED', 9 * GB),
  rel('Show.S01E01E02.1080p.WEB-DL.H264-DOUBLE', 3 * GB),
  rel('Show.S01E01.1080p.WEB-DL.x265-HEVC', 4 * GB),
  // Disc images: always dropped, a fixed filter like 3D.
  rel('Show.S01E01.COMPLETE.UHD.BLURAY-DISCA', 60 * GB),
  rel('Show.S01E01.2160p.BDMV.HEVC-DISCB', 50 * GB),
  rel('Show.S01E01.1080p.BD50.AVC-DISCC', 45 * GB),
  rel('Show.S01E01.1080p.BluRay.ISO-DISCD', 40 * GB),
];

test('the stream list follows the three settings; overrides, rules and the other filters no longer act', () => {
  const saved = { filters: configData.filters, movieFilters: (configData as any).movieFilters, tvFilters: (configData as any).tvFilters };
  try {
    const c = { filters: structuredClone(OLD_FILTERS), tvFilters: { sortOrder: ['quality'], enabledPriorities: { resolution: { '1080p': false } } } } as Record<string, unknown>;
    // The caller reads whatever is in the config: even an old config not yet folded lists by its main settings only.
    Object.assign(configData, c);
    const titles = () => applyUserFilters(structuredClone(FOUND), [], { quiet: true }).map((r) => r.title.split('-').pop());
    // Size first (biggest first), then resolution; 720p hidden; 3D and disc images always hidden; at most 3 per resolution;
    // the multi-episode file stays (fixed: allowed); the x265 the regex rule dropped stays; the TV override's hidden 1080p is not hidden.
    const expected = ['REMUX', 'UHD', 'BIG', 'HEVC'];
    assert.deepEqual(titles(), expected);

    configData.filters = { sortOrder: PREFER_DEFAULT, enabledPriorities: { resolution: {} } } as any;
    // Default: resolution, then source, then size; nothing hidden but 3D; no limit.
    assert.deepEqual(titles(), ['UHD', 'REMUX', 'BIG', 'HEVC', 'DOUBLE', 'SMALL', 'HD']);
  } finally {
    Object.assign(configData, saved);
  }
});
