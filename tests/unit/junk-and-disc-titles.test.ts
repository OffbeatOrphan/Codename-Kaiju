// What an indexer's result titles are dropped for before a list is made: a stray archive part (the junk filter) and a
// disc image. The junk filter reads titles only, never the file subjects inside an NZB.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/junk-and-disc-titles.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBareArchivePart, matchedJunkKind } from '../../src/addon/junkFilter.ts';
import { applyQualityFilters } from '../../src/addon/filters.ts';

test('a title that is one archive part, an NZB or a parity file is junk', () => {
  for (const [title, kind] of [
    ['a1b2c3d4e5.001', 'vol'], ['"a1b2c3d4e5.014"', 'vol'], ['Film.2024.7z.002', 'vol'],
    ['Film.2024.part01.rar', 'rar'], ['Film.2024.r07', 'rar'], ['Film.2024.vol03+4.par2', 'par2'], ['Film.2024.nzb', 'nzb'],
  ]) {
    assert.equal(isBareArchivePart(title), true, title);
    assert.equal(matchedJunkKind(title), kind, title);
  }
});

test('a title that ends in a number of its own is no archive part', () => {
  for (const title of ['300', 'Room 237', '[Erai-raws] One Piece - 101', 'InuYasha - 001', 'Show.S01E12.Episode.264', 'Film.2024.1080p.WEB.H264-GRP']) {
    assert.equal(isBareArchivePart(title), false, title);
    assert.equal(matchedJunkKind(title), null, title);
  }
});

test('disc images are never listed; a release made from a disc is', () => {
  const kept = (title: string) => applyQualityFilters([{ title }]).length === 1;
  for (const title of ['Film.2024.iso', 'Film.2024.IMG', 'Film.2024.BDMV-GRP', 'Film.2024.COMPLETE.BLURAY-GRP', 'Film.2024.COMPLETE.UHD.BLURAY-GRP', 'Film.2024.BD50-GRP']) {
    assert.equal(kept(title), false, title);
  }
  for (const title of ['Film.2024.1080p.BluRay.x264-GRP', 'Isolation.2005.1080p.BluRay.x264-GRP', 'Imagine.2004.1080p.WEB.H264-GRP']) assert.equal(kept(title), true, title);
});
