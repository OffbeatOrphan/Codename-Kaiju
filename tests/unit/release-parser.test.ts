// Release-name metadata parsing: input-length cap (4-point numeric boundaries + hostile 50,000-char
// performance check through parser entry points and callers) and custom metadata detections.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/release-parser.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_RELEASE_NAME_LENGTH,
  parseMetadata,
  parseYear,
  parseSeasonPack,
  parseQuality,
  parseCodec,
  parseSource,
  parseVisualTag,
  parseAudioTag,
  parseLanguage,
  parseEdition,
  parseReleaseGroup,
} from '../../src/parsers/metadataParsers.ts';
import { sortResults } from '../../src/addon/sort.ts';
import { applyQualityFilters, applyRemakeFilter } from '../../src/addon/filters.ts';
import { isGemini } from '../../src/play/gemini.ts';
import { nameKeeps } from '../../src/parsers/searchFlow.ts';
import { captureLogs } from './capture-logs.ts';

/** Build a release name of exact character length ending with `suffix`. */
function releaseOfLength(totalLength: number, suffix: string): string {
  const prefixLen = totalLength - suffix.length;
  assert.ok(prefixLen >= 1, `suffix (${suffix.length}) must fit inside ${totalLength}`);
  return 'A'.repeat(prefixLen) + suffix;
}

// ── 4-point plain-English numeric boundary tests for the 512-character release-name cap ──

test('release-name cap is 512 characters', () => {
  assert.equal(MAX_RELEASE_NAME_LENGTH, 512);
});

test('empty release name (0 characters) returns safe defaults without throwing', () => {
  const meta = parseMetadata('');
  assert.equal(meta.resolution, 'Unknown');
  assert.equal(meta.codec, 'Unknown');
  assert.equal(meta.source, 'Unknown');
  assert.equal(meta.visualTag, 'Unknown');
  assert.equal(meta.audioTag, 'Unknown');
  assert.equal(meta.language, 'English');
  assert.deepEqual(meta.languages, []);
  assert.equal(meta.edition, 'Standard');
  assert.equal(meta.releaseGroup, 'Unknown');
  assert.equal(parseYear(''), undefined);
  assert.equal(parseSeasonPack(''), false);
});

test('release name one character below the limit (511 characters) is parsed in full', () => {
  const withTags = releaseOfLength(511, '.2024.1080p.BluRay.HEVC-MYGRP');
  assert.equal(withTags.length, 511);
  const meta = parseMetadata(withTags);
  assert.equal(meta.resolution, '1080p');
  assert.equal(meta.source, 'BluRay');
  assert.equal(meta.codec, 'hevc');
  assert.equal(meta.releaseGroup, 'MYGRP');

  const withYearAtEnd = releaseOfLength(511, '.2024');
  assert.equal(withYearAtEnd.length, 511);
  assert.equal(parseYear(withYearAtEnd), '2024');

  const withSeasonAtEnd = releaseOfLength(511, '.Season.1');
  assert.equal(withSeasonAtEnd.length, 511);
  assert.equal(parseSeasonPack(withSeasonAtEnd), true);
});

test('release name exactly at the limit (512 characters) is parsed in full', () => {
  const withTags = releaseOfLength(512, '.2024.1080p.BluRay.HEVC-MYGRP');
  assert.equal(withTags.length, 512);
  const meta = parseMetadata(withTags);
  assert.equal(meta.resolution, '1080p');
  assert.equal(meta.source, 'BluRay');
  assert.equal(meta.codec, 'hevc');
  assert.equal(meta.releaseGroup, 'MYGRP');

  const withYearAtEnd = releaseOfLength(512, '.2024');
  assert.equal(withYearAtEnd.length, 512);
  assert.equal(parseYear(withYearAtEnd), '2024');

  const withSeasonAtEnd = releaseOfLength(512, '.Season.1');
  assert.equal(withSeasonAtEnd.length, 512);
  assert.equal(parseSeasonPack(withSeasonAtEnd), true);
});

test('release name one character past the limit (513 characters) is capped at 512 characters', () => {
  const withTags = releaseOfLength(513, '.2024.1080p.BluRay.HEVC-MYGRP');
  assert.equal(withTags.length, 513);
  const meta = parseMetadata(withTags);
  // Everything within the first 512 chars still parses, while the 513th character ('P') is dropped.
  assert.equal(meta.resolution, '1080p');
  assert.equal(meta.source, 'BluRay');
  assert.equal(meta.codec, 'hevc');
  assert.equal(meta.releaseGroup, 'MYGR');

  // A 4-digit year ending at character 513 is truncated to 3 digits ('202') and ignored.
  const withYearAtEnd = releaseOfLength(513, '.2024');
  assert.equal(withYearAtEnd.length, 513);
  assert.equal(parseYear(withYearAtEnd), undefined);

  // A season tag ending at character 513 ('.Season.1') loses its '1' and is no longer a season pack.
  const withSeasonAtEnd = releaseOfLength(513, '.Season.1');
  assert.equal(withSeasonAtEnd.length, 513);
  assert.equal(parseSeasonPack(withSeasonAtEnd), false);
});

// ── Hostile 50,000-character performance tests (through parser entry points and callers) ──

const HOSTILE_LENGTH = 50_000;
const MAX_CPU_MS = 250;

const HOSTILE_RELEASE_NAMES: [what: string, title: string][] = [
  ['repeated digits and dots', '1.'.repeat(HOSTILE_LENGTH / 2)],
  ['repeated letters and dashes', 'a-'.repeat(HOSTILE_LENGTH / 2)],
  // Whole brackets (`'[a]'.repeat(16667)`, ending on `]`): stalls ~3s uncapped in @aiostreams/release-parser.
  ['repeated brackets', '[a]'.repeat(Math.ceil(HOSTILE_LENGTH / 3))],
  ['repeated season markers', 'S01E01.'.repeat(Math.ceil(HOSTILE_LENGTH / 7)).slice(0, HOSTILE_LENGTH)],
  ['trailing spaces and dashes', 'Movie.2024.1080p.BluRay.x264-GRP' + ' -'.repeat(HOSTILE_LENGTH / 2)],
];

function assertQuickly(what: string, run: () => void): void {
  const start = process.cpuUsage();
  run();
  const cpuMs = process.cpuUsage(start).user / 1000;
  assert.ok(cpuMs < MAX_CPU_MS, `${what} took ${cpuMs.toFixed(1)} ms CPU (limit ${MAX_CPU_MS} ms)`);
}

for (const [what, hostile] of HOSTILE_RELEASE_NAMES) {
  test(`hostile 50,000-char release name completes in milliseconds (${what})`, () => {
    assert.ok(hostile.length >= HOSTILE_LENGTH);
    assertQuickly(`parseMetadata/parseYear/parseSeasonPack (${what})`, () => {
      parseMetadata(hostile);
      parseYear(hostile);
      parseSeasonPack(hostile);
    });
  });
}

test('callers (applyQualityFilters, sortResults, isGemini, applyRemakeFilter) handle fresh hostile 50,000-char titles in milliseconds', async () => {
  // Fresh, previously unseen whole-bracket strings so every caller parses cold (no keptByName hits)
  // and would stall ~3s each if the cap were removed from parseMetadata, parseSeasonPack, or parseYear.
  const hostileA = '[b]'.repeat(Math.ceil(HOSTILE_LENGTH / 3));
  const hostileB = '[c]'.repeat(Math.ceil(HOSTILE_LENGTH / 3));
  const hostileForYear = '[d]'.repeat(Math.ceil(HOSTILE_LENGTH / 3));
  const items = [
    { title: hostileA, size: 1_000_000_000 },
    { title: hostileB, size: 2_000_000_000 },
  ];
  await captureLogs(async () => {
    assertQuickly('applyQualityFilters + sortResults + isGemini + applyRemakeFilter', () => {
      const filtered = applyQualityFilters(items);
      const sorted = sortResults(filtered);
      assert.equal(sorted.length, 2);
      isGemini(
        { title: hostileA, size: 1_000_000_000 } as any,
        { title: hostileB, size: 1_000_000_000 } as any,
      );
      applyRemakeFilter([{ title: hostileForYear, isSeasonPack: true }], true, 'Pilot', '2024');
    });
  });
});

// ── Custom metadata detections preserved across parser swaps ──

test('custom metadata detections (VVC/H.266, VC-1, DCP, bare resolution, HDR10+, DTS variants, editions, languages)', () => {
  // VVC / H.266
  assert.equal(parseCodec('Film.2024.2160p.WEB-DL.H.266-GRP'), 'vvc');
  assert.equal(parseCodec('Film.2024.1080p.BluRay.x266-GRP'), 'vvc');
  assert.equal(parseCodec('Film.2024.1080p.BluRay.VVC-GRP'), 'vvc');
  // VC-1
  assert.equal(parseCodec('Film.2008.1080p.BluRay.VC-1-GRP'), 'vc1');
  assert.equal(parseCodec('Film.2008.1080p.BluRay.VC1-GRP'), 'vc1');
  // DCP
  assert.equal(parseSource('Film.2024.2160p.DCP.HEVC-GRP'), 'DCP');
  // Bare resolution & UHD fallback
  assert.equal(parseQuality('Show.2160.WEB-DL-GRP'), '4k');
  assert.equal(parseQuality('Show.1080.WEB-DL-GRP'), '1080p');
  assert.equal(parseQuality('Film.2024.UHD.BluRay-GRP'), '4k');
  // HDR10+ aliases & DV+HDR10+
  assert.equal(parseVisualTag('Film.2024.2160p.WEB-DL.HDR10P.HEVC-GRP'), 'HDR10+');
  assert.equal(parseVisualTag('Film.2024.2160p.WEB-DL.DV.HDR10plus.HEVC-GRP'), 'DV, HDR10+');
  // DTS variants & Atmos
  assert.equal(parseAudioTag('Film.2024.1080p.BluRay.DTS-HD.MA.5.1-GRP'), 'DTS-HD MA');
  assert.equal(parseAudioTag('Film.2024.2160p.BluRay.DTS.X.7.1-GRP'), 'DTS:X');
  assert.equal(parseAudioTag('Film.2024.1080p.BluRay.DTS-HD.HRA.5.1-GRP'), 'DTS-HD');
  assert.equal(parseAudioTag('Film.2024.1080p.BluRay.DTS-ES.6.1-GRP'), 'DTS-ES');
  assert.equal(parseAudioTag('Film.2024.2160p.WEB-DL.DDP5.1.Atmos-GRP'), 'Atmos (DD+)');
  assert.equal(parseAudioTag('Film.2024.2160p.BluRay.REMUX.TrueHD.7.1.Atmos-GRP'), 'Atmos (TrueHD)');
  // Editions (library `editions[]` array + boolean flags + custom fallbacks)
  assert.equal(parseEdition('Film.2024.1080p.Extended.BluRay-GRP'), 'Extended Edition');
  assert.equal(parseEdition('Film.2024.1080p.Remastered.BluRay-GRP'), 'Remastered');
  assert.equal(parseEdition('Film.2024.1080p.IMAX.BluRay-GRP'), 'IMAX');
  assert.equal(parseEdition('Film.2024.1080p.Unrated.BluRay-GRP'), 'Unrated');
  assert.equal(parseEdition('Film.2024.1080p.Uncensored.BluRay-GRP'), 'Uncensored');
  assert.equal(parseEdition('Film.2024.1080p.Superfan.WEB-DL-GRP'), 'Superfan');
  assert.equal(parseEdition('Film.2024.1080p.DC.BluRay-GRP'), "Director's Cut");
  assert.equal(parseEdition('Film.2024.1080p.Special.Edition.BluRay-GRP'), 'Special Edition');
  // Language & release group
  assert.equal(parseLanguage('Film.2024.German.1080p.BluRay-GRP'), 'German');
  assert.equal(parseReleaseGroup('Film.2024.1080p.BluRay.x264-SCENEGRP   --'), 'SCENEGRP');
  // Quality token `REMUX` is recognized as source, not misread as a release group; real group after REMUX still parses.
  assert.equal(parseSource('Kelp.Town.S01E01.1080p.BluRay.REMUX.H264-RMXGRP'), 'BluRay REMUX');
  assert.equal(parseReleaseGroup('Kelp.Town.S01E01.1080p.BluRay.REMUX.H264-RMXGRP'), 'RMXGRP');
  assert.equal(parseReleaseGroup('Film.2024.1080p.BluRay.x264-REMUX'), 'Unknown');
});

test('wide numeric ranges in release names parse in bounded time while real packs keep working', () => {
  // Huge ranges through every parser entry point and through nameKeeps (called on every search item).
  const wideNames = [
    'Other.S01-50000000.1080p',
    'Other.S01-50000000.2024.1080p',
    'Other.Ep.1.-.50000000.1080p',
    'Other.1.-.50000000TV',
    'Other.1ª a 50000000ª temporadas.1080p',
    'Some.Show.S01.0001-9999.1080p',
    'Some.Show.S01.Ep.1.-.5000.1080p',
  ];
  assertQuickly('wide numeric ranges across parser entry points and nameKeeps', () => {
    for (const title of wideNames) {
      assert.equal(nameKeeps('Some Show', title), title.startsWith('Some.Show'));
      const meta = parseMetadata(title);
      assert.ok(meta.cleanTitle.length < 200, `${title}: cleanTitle length ${meta.cleanTitle.length}`);
      parseSeasonPack(title);
    }
  });
  assert.equal(parseYear('Other.S01-50000000.2024.1080p'), '2024');
  assert.equal(parseMetadata('Other.S01-50000000.2024.1080p').cleanTitle, 'Other S01');

  // Real multi-season packs, multi-episode titles, and long-running packs (0001-1100) keep parsing as before.
  assert.equal(parseSeasonPack('Breaking.Bad.S01-S05.1080p.BluRay.x264-GRP'), true);
  assert.equal(parseMetadata('Breaking.Bad.S01-S05.1080p.BluRay.x264-GRP').cleanTitle, 'Breaking Bad S01');
  assert.equal(parseMetadata('Some.Show.S01E01-E03.1080p.WEB-DL-GRP').cleanTitle, 'Some Show S01E01E02E03');
  const onePiece = parseMetadata('One.Piece.S01E0001-E1100.1080p.WEB-DL.x264-GRP');
  assert.equal(onePiece.resolution, '1080p');
  assert.equal(onePiece.source, 'WEB-DL');
  assert.equal(parseSeasonPack('One.Piece.S01E0001-E1100.1080p.WEB-DL.x264-GRP'), false);
  const onePieceRange = parseMetadata('One.Piece.0001-1100.1080p.WEB-DL.x264-GRP');
  assert.equal(onePieceRange.resolution, '1080p');
  assert.equal(onePieceRange.source, 'WEB-DL');
  const epPack = parseMetadata('Some.Show.Season 1 0001-1100.1080p.WEB-DL-GRP');
  assert.equal(epPack.cleanTitle, 'Some Show S01E01-E1100');
  assert.equal(parseSeasonPack('Some.Show.Season 1 0001-1100.1080p.WEB-DL-GRP'), false);
});
