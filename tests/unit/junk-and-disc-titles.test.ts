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
  for (const title of [
    'Film.2024.iso',
    'Film.2024.IMG',
    'Film.2024.BDMV-GRP',
    'Film.2024.COMPLETE.BLURAY-GRP',
    'Film.2024.COMPLETE.UHD.BLURAY-GRP',
    'Film.2024.BD50-GRP',
    // Full DVD disc uploads
    'Sample Film 1998 DVD5 NTSC-GRP',
    'Sample.Film.1998.DVD9.PAL-GRP',
    'Sample.Film.1998.DVD-5.NTSC-GRP',
    'Sample.Film.1998.DVD-9-GRP',
    'Sample.Film.1998.2xDVD9.PAL-GRP',
    'Sample.Film.1998.NTSC.DVDR-GRP',
    'Sample.Film.1998.PAL.DVD-R-GRP',
    'Sample.Film.1998.VIDEO_TS-GRP',
    'Sample.Film.1998.VIDEO.TS-GRP',
    // Untouched raw Blu-ray disc uploads (raw disc stream codec, no REMUX or re-encode tag)
    'Example Movie 2013 1080p GER Blu-ray AVC DTS-HD MA 5.1-GRP',
    'Sample.Film.1997.1080p.AUS.Blu-ray.AVC.DTS-HD.MA.5.1-GRP',
    'Sample.Film.1997.1080p.GER.Blu.ray.AVC.DTS-HD.MA.5.1-GRP',
    'Sample Film 1997 1080p GER Blu ray AVC DTS-HD MA 5.1-GRP',
    'Sample.Film.2007.1080p.Blu-ray.VC-1.TrueHD.5.1-GRP',
    'Sample.Film.2006.1080p.BluRay.MPEG-2.LPCM.5.1-GRP',
    'Sample.Film.2006.1080p.Blu-ray.MPEG2.DTS-GRP',
    'Sample.Film.2008.1080p.BluRay.VC1.DTS-HD.MA.5.1-GRP',
  ]) {
    assert.equal(kept(title), false, title);
  }
  for (const title of [
    'Film.2024.1080p.BluRay.x264-GRP',
    'Isolation.2005.1080p.BluRay.x264-GRP',
    'Imagine.2004.1080p.WEB.H264-GRP',
    // Playable DVD rips and remuxes (including disc-size source tags)
    'Sample.Film.1998.DVDRip.x264-GRP',
    'Sample.Film.1998.DVD-Rip.XviD-GRP',
    'Sample.Film.1998.DVDRemux.MPEG-2-GRP',
    'Sample.Film.1998.DVD.REMUX.MPEG-2-GRP',
    'Sample.Film.1998.PAL.DVD9.REMUX.MPEG-2.DD.5.1-GRP',
    'Sample.Film.1998.NTSC.DVD5.Remux.MPEG-2.AC3-GRP',
    'Sample.Film.1998.DVD9.x264.AC3-GRP',
    // Legitimate Blu-ray remuxes and encodes (including AVC encodes, anime, single episodes, and 4K HEVC)
    'Example.Movie.2013.1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1-GRP',
    'Example.Movie.2013.1080p.Blu-ray.AVC.REMUX-GRP',
    'Example.Movie.2013.1080p.Blu-ray.BDRemux.AVC-GRP',
    'Example.Movie.2020.2160p.UHD.Blu-ray.Remux.HDR.HEVC-GRP',
    'Sample.Film.2020.2160p.UHD.Blu-ray.HEVC.TrueHD.7.1.Atmos-GRP',
    'Example.Movie.2020.1080p.BluRay.H264-GRP',
    'Example.Movie.2020.1080p.BluRay.H.264-GRP',
    'Sample Film 2013 1080p BluRay H 264 AVC DTS-GRP',
    'Example.Movie.2020.1080p.BluRay.x264-GRP',
    'Example.Movie.2020.1080p.BluRay.x265-GRP',
    'Example.Movie.2020.1080p.BluRay.H265-GRP',
    'Example.Movie.2020.1080p.BluRay.H.265-GRP',
    'Example.Movie.2020.1080p.BluRay.HEVC-GRP',
    'Example.Movie.2020.1080p.BluRay.AV1-GRP',
    'Example.Movie.2020.1080p.BluRay.XviD-GRP',
    'Example.Movie.2008.1080p.BluRay.VC-1.REMUX-GRP',
    'Example.Movie.2006.1080p.Blu-ray.MPEG-2.REMUX-GRP',
    'Example.Movie.2020.1080p.BluRay.AVC.x264-GRP',
    'Example.Movie.2020.1080p.WEB-DL.AVC.DD5.1-GRP',
    'Sample.Film.2010.720p.BluRay.AVC.AAC-GRP',
    '[Group] Sample Show - 01 (BluRay 1080p AVC FLAC) [ABCD1234]',
    'Sample.Film.2013.1080p.BluRay.10bit.AVC.AAC-GRP',
    'Sample.Show.S01E01.1080p.BluRay.AVC.DD5.1-GRP',
    'Sample.Film.2013.BDRip.1080p.BluRay.AVC.DTS-GRP',
  ]) {
    assert.equal(kept(title), true, title);
  }
});

test('disc image filter stays linear-time on hostile 50,000-char titles', () => {
  const hostile = 'Blu-ray.AVC.'.repeat(4_167);
  const start = process.cpuUsage();
  assert.equal(applyQualityFilters([{ title: hostile }]).length, 0);
  const cpuMs = process.cpuUsage(start).user / 1000;
  assert.ok(cpuMs < 250, `disc filter took ${cpuMs.toFixed(1)} ms CPU`);
});
