// A release's name and what its indexer says about it become the facts a Biome's order goes by. Every name here is made
// up. Each table row says only the facts it is about; the traps are names that hold a word without meaning it.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/release-facts.test.ts
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { BiomePicks, ReleaseFacts } from '../../src/biome/picks.ts';
import { inOrder } from '../../src/biome/order.ts';
import { BADLY_MADE_GROUPS, TRUSTED_GROUPS } from '../../src/biome/releaseGroups.ts';
import { factsOf } from '../../src/biome/releaseFacts.ts';

type Row = [title: string, facts: Partial<ReleaseFacts>];

/** Only the facts a row is about are compared, and one failure shows every row that is wrong. One test for a table:
 *  with a test for each row the runner's forced exit loses the last of them. */
function check(name: string, rows: Row[]): void {
  test(name, () => {
    const facts = rows.map(([title, want]): Row => {
      const all = factsOf({ title });
      return [title, Object.fromEntries(Object.keys(want).map((k) => [k, all[k as keyof ReleaseFacts]]))];
    });
    assert.deepEqual(facts, rows);
  });
}

test('a plain name gives every fact, and nothing it does not say', () => {
  assert.deepEqual(factsOf({ title: 'Paper.Lantern.2019.1080p.BluRay.x264-NOBODY' }), {
    languages: [], severalLanguages: false, dubbed: false, subtitles: [],
    sharpness: '1080p', source: 'bluray', service: undefined, color: 'sdr',
    hybrid: false, imax: false, longer: false, atmos: false, trusted: false,
    cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false,
  });
  assert.equal(factsOf({ title: '' }).sharpness, 'Unknown');
});

check('sharpness', [
  ['Paper.Lantern.2019.2160p.WEB-DL-NOBODY', { sharpness: '4k' }],
  ['Paper.Lantern.2019.1440p.WEB-DL-NOBODY', { sharpness: '1440p' }],
  ['Paper.Lantern.2019.810p.WEB-DL-NOBODY', { sharpness: '720p' }],
  ['Paper.Lantern.2019.480p.WEB-DL-NOBODY', { sharpness: 'lower' }],
  ['Paper.Lantern.2019.WEB-DL-NOBODY', { sharpness: 'Unknown' }],
]);

check('source', [
  ['Paper.Lantern.2019.2160p.UHD.BluRay.REMUX.HEVC-NOBODY', { source: 'remux' }],
  ['Paper.Lantern.2019.2160p.Hybrid.UHD.BluRay.REMUX.HEVC-NOBODY', { source: 'remux', hybrid: true }],
  ['Paper.Lantern.2019.1080p.BDRip.x265-NOBODY', { source: 'bluray' }],
  ['Paper.Lantern.2019.1080p.WEBRip.x265-NOBODY', { source: 'web' }],
  ['Paper.Lantern.2019.1080p.WEB.h264-NOBODY', { source: 'web' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.H.265.REMUX-NOBODY', { source: 'web' }],
  ['The.Paper.Web.2019.1080p.BluRay.REMUX.AVC-NOBODY', { source: 'remux' }],
  ['Paper.Lantern.2019.1080p.HDTV.x264-NOBODY', { source: 'other' }],
  ['Paper.Lantern.2019.1080p.x264-NOBODY', { source: 'other' }],
]);

check('service', [
  ['Paper.Lantern.2019.1080p.HMAX.WEB-DL.DDP5.1-NOBODY', { service: 'hmax' }],
  ['Paper.Lantern.2019.1080p.MAX.WEB-DL.DDP5.1-NOBODY', { service: 'hmax' }],
  ['Paper.Lantern.2019.1080p.NF.WEB-DL.DDP5.1-NOBODY', { service: 'nf' }],
  ['Paper.Lantern.S01E02.1080p.ATVP.WEB-DL-NOBODY', { service: 'atvp' }],
  ['Paper.Lantern.S01E02.1080p.ATVp.WEB-DL-NOBODY', { service: 'atvp' }],
  ['Paper Lantern 2019 1080p AMZN WEBRip x264-NOBODY', { service: 'amzn' }],
  ['Paper.Lantern.2019.AMZN.1080p.WEBRip.x264-NOBODY', { service: 'amzn' }],
  ['Paper.Lantern.2019.1080p.DSNP.WEB-DL-NOBODY', { service: 'dsnp' }],
  ['Paper.Lantern.2019.1080p.HULU.WEB-DL-NOBODY', { service: 'hulu' }],
  ['Paper.Lantern.2019.1080p.PCOK.WEB-DL-NOBODY', { service: 'pcok' }],
  ['Paper.Lantern.2019.1080p.PMTP.WEB-DL-NOBODY', { service: 'pmtp' }],
  ['paper.lantern.s01e02.1080p.nf.web-dl.h264-nobody', { service: 'nf' }],
  // A service nobody can pick is none, and a word of the title is not one
  ['Paper.Lantern.2019.1080p.CR.WEB-DL-NOBODY', { service: undefined }],
  ['Paper.MAX.2019.1080p.WEB-DL-NOBODY', { service: undefined }],
  ['PAPER.LANTERN.S01E02.MAX.RETURNS.1080p.WEB-DL-NOBODY', { service: undefined }],
]);

check('color', [
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.HDR.H.265-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.HDR10Plus.H.265-NOBODY', { color: 'dvHdr' }],
  // Dolby Vision alone: a disc always has HDR under it, a service does not
  ['Paper.Lantern.2019.2160p.UHD.BluRay.REMUX.DV.HEVC-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.BluRay.DoVi.x265-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.NF.WEB-DL.DV.H.265-NOBODY', { color: 'dv' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.H.265.REMUX-NOBODY', { color: 'dv' }],
  ['Paper.Lantern.2019.2160p.DV.H.265-NOBODY', { color: 'dv' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.HDR10.H.265-NOBODY', { color: 'hdr' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.HDR10+.H.265-NOBODY', { color: 'hdr' }],
  ['Paper.Lantern.2019.2160p.HLG.HDTV.H.265-NOBODY', { color: 'hdr' }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DV.HLG.H.265-NOBODY', { color: 'dvHdr' }],
  ['Paper.Lantern.2019.2160p.SDR.WEB-DL.H.265-NOBODY', { color: 'sdr' }],
  ['Paper.Lantern.2019.1080p.WEB-DL.10bit.H.265-NOBODY', { color: 'sdr' }],
]);

check('extras', [
  ['Paper.Lantern.2019.HYBRiD.2160p.WEB-DL-NOBODY', { hybrid: true }],
  ['Paper_Lantern_2019_Hybrid_1080p_BluRay_x264-NOBODY', { hybrid: true }],
  ['The.Hybrid.2019.1080p.BluRay-NOBODY', { hybrid: false }],
  ['Paper.Lantern.2019.IMAX.2160p.WEB-DL-NOBODY', { imax: true }],
  ['Paper.Lantern.IMAX.2019.2160p.WEB-DL-NOBODY', { imax: true }],
  ['IMAX.Lanterns.2019.2160p.WEB-DL-NOBODY', { imax: false }],
  ['Paper.Lantern.2019.EXTENDED.1080p.BluRay-NOBODY', { longer: true }],
  ['Paper.Lantern.Extended.2019.1080p.BluRay-NOBODY', { longer: true }],
  ['Paper.Lantern.2019.Directors.Cut.1080p.BluRay-NOBODY', { longer: true }],
  ["Paper Lantern 2019 Director's Cut 1080p BluRay-NOBODY", { longer: true }],
  ['Paper.Lantern.2019.DC.1080p.BluRay-NOBODY', { longer: true }],
  ['Paper.Lantern.2019.Theatrical.Cut.1080p.BluRay-NOBODY', { longer: false }],
  ['Paper.Lantern.2019.Remastered.1080p.BluRay-NOBODY', { longer: false }],
  ['The.Extended.Lantern.S01E02.1080p.WEB-DL-NOBODY', { longer: false }],
  ['DC.Lanterns.2019.1080p.WEB-DL-NOBODY', { longer: false }],
  ['Paper.Lantern.2019.2160p.WEB-DL.DDP5.1.Atmos-NOBODY', { atmos: true }],
  ['Paper.Lantern.2019.2160p.BluRay.TrueHD.7.1.Atmos-NOBODY', { atmos: true }],
  ['Paper.Lantern.2019.2160p.BluRay.TrueHD.7.1-NOBODY', { atmos: false }],
]);

check('last resorts', [
  ['Paper.Lantern.2019.HDCAM.x264-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.1080p.TELESYNC.x264-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.1080p.HD-CAM.x264-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.HD.CAM.x264-NOBODY', { cinema: true }],
  ['Paper Lantern (2019) 720p HD CAM x264-NOBODY', { cinema: true }],
  ['paper.lantern.2019.hd-camrip.x264-nobody', { cinema: true }],
  ['Cam.2019.1080p.NF.WEB-DL-NOBODY', { cinema: false }],
  ['HD.Cam.2019.1080p.WEB-DL-NOBODY', { cinema: false }],
  ['The.HD.Cam.Club.2019.1080p.WEB-DL-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.1080p.HDTV.x264-CAMERA', { cinema: false }],
  ['Paper.Lantern.S01E02.HD.Camera.1080p.HDTV.x264-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.3D.1080p.BluRay.HSBS-NOBODY', { threeD: true }],
  ['Paper.Lantern.3D.2019.1080p.BluRay.x264-NOBODY', { threeD: false }],
  ['Paper.Lantern.2019.HC.1080p.WEBRip-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.2019.KORSUB.1080p.WEBRip-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.2019.1080p.WEBRip.Hardsubbed-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.2019.1080p.WEB-DL.ESub-NOBODY', { burnedIn: false }],
  ['HC.Lanterns.2019.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['Paper.Lantern.2019.1080p.WEBRip.HARDCODED.x264-NOBODY', { burnedIn: true }],
  ['paper.lantern.2019.hardcoded.1080p.webrip.x264-nobody', { burnedIn: true }],
  ['Paper.Lantern.2019.1080p.WEBRip.Hardcoded.Subs.x264-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.2019.1080p.WEB-DL.H264.Hardcoded Danish SUBS[NOBODY]', { burnedIn: true }],
  ['Paper Lantern 2019 1080p WEB-DL ENG HARDCODED SUBS H265-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.S01E02.1080p.WEBRip.HARDCODED.x264-NOBODY', { burnedIn: true }],
  ['Paper.Lantern.S01E02.Hardcoded.Subs.1080p.WEBRip.x264-NOBODY', { burnedIn: true }],
  // The title, an episode's own name or the group
  ['Hardcoded.2019.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['The.Hardcoded.Lantern.2019.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['Paper.Lantern.S01E02.Hardcoded.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['Paper.Lantern.2019.S01E02.Hardcoded.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['Paper.Lantern.2019.05.12.Hardcoded.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-HARDCODED', { burnedIn: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-HARDCODED-Obfuscated', { burnedIn: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-HARDCODED.mkv', { burnedIn: false }],
  ['Paper.Lantern.2019.1x02.Hardcoded.1080p.WEB-DL-NOBODY', { burnedIn: false }],
  ['Paper.Lantern.2019.2160p.UPSCALED.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.2019.2160p.Ai-Enhanced.x265-NOBODY', { aiUpscale: true }],
  ['The.Upscale.2019.1080p.WEB-DL-NOBODY', { aiUpscale: false }],
]);

check('DCP, the file made for cinema projectors, is a cinema recording unless the name also says Blu-ray', [
  ['Paper.Lantern.2019.1080p.DCP.x264-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.DCP.1080p.x264-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.1080p.DCP.WEBRip.x264-NOBODY', { cinema: true }],
  ['Paper Lantern 2019 1080p DCP WEB-DL x265 KINGDOM', { cinema: true }],
  ['Paper.Lantern.2019.2160p.WEB-DL.REMUX.DCP.x265-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.2160p.DCP-NOBODY', { cinema: true }],
  ['Paper.Lantern.2019.2160p.DCP', { cinema: true }],
  ['Paper Lantern-2019-DCP Webrip XviD AC3 5.1-NOBODY', { cinema: true }],
  ['paper_lantern_2019_1080p_dcp_x264-nobody', { cinema: true }],
  ['Paper Lantern (2019) [DCP][2160p][x265]', { cinema: true }],
  ['Paper.Lantern.S01E02.1080p.DCP.x264-NOBODY', { cinema: true }],
  // Blu-ray too
  ['Paper.Lantern.2019.1080p.DCP.BluRay.x264-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.1080p.Blu-Ray.DCP.x264-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.1080p.DCP.BDRip.x264-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.1080p.DCP.BRRip.x264-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.2160p.DCP.REMUX.HEVC-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.2160p.DCP.BDRemux.HEVC-NOBODY', { cinema: false }],
  ['nobody-Paper Lantern.2019-1080p-Dual-Audio-DCP + BD-x265-FLAC', { cinema: false }],
  // The title, an episode's own name or the group
  ['DCP.2019.1080p.WEB-DL.x264-NOBODY', { cinema: false }],
  ['The.DCP.Lantern.2019.1080p.WEB-DL.x264-NOBODY', { cinema: false }],
  ['Paper.Lantern.S01E02.DCP.1080p.WEB-DL.x264-NOBODY', { cinema: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-DCP', { cinema: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-DCP-Obfuscated', { cinema: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-DCP.mkv', { cinema: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-DCP-Raws', { cinema: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264 [DCP]', { cinema: false }],
  ['[DCP] Paper Lantern - 05 [1080p][x265]', { cinema: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x264-DCPX', { cinema: false }],
]);

check('a lone AI or UPS is a tag behind another tag, or between the year and the sharpness', [
  ['Paper.Lantern.1999.2160p.UPSCALING.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p.UpsUHD.DV.HDR.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.1080p.upsFHD.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p.AI.x265-NOBODY', { aiUpscale: true }],
  ['Paper Lantern (1999) 2160p AI x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p.UPS.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.AI.2160p.BluRay.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.UPS.2160p.BluRay.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.BluRay.2160p.Ai.DTS-HD.MA.5.1.H265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p.DTS-HD.MA.5.1.AI.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p.BluRay.x265.AI-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p-AI-x265-NOBODY', { aiUpscale: true }],
  ['[NOBODY] Paper Lantern (1999) [2160p][AI][x265]', { aiUpscale: true }],
  ['Paper.Lantern.S01E02.1080p.DVD.AI.x264-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.S01E02.1080p.DVDRip.UPS.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.4K.Ai.mkv', { aiUpscale: true }],
  ['Paper.Lantern.1999.4K-Ai', { aiUpscale: true }],
  // Remastered or regraded by AI counts as well; without AI it does not
  ['Paper.Lantern.S01E02.1080p.AI.Regraded.Rip.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.S01E02.1080p.DVD.AI.REGRADED.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.S01E02.1080p.DVD.AI.Reg.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.1080p.AI.Remaster.x265-NOBODY', { aiUpscale: true }],
  ['Paper Lantern (1999) AI-Remastered 2160p x265-NOBODY', { aiUpscale: true }],
  // Also with the AI behind the word
  ['Paper.Lantern.1999.2160p.Remastered.AI.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.1080p.BluRay.REGRADED.AI.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p.Remastered.by.AI.x265-NOBODY', { aiUpscale: true }],
  ['Paper Lantern (1999) Regraded by AI 2160p x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.S01E02.1080p.DVD.Remastered.AI-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.REMASTERED.1080p.BluRay.x264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.1999.1080p.BluRay.x264.REMASTERED-AI', { aiUpscale: false }],
  ['Paper.Lantern.1999.1080p.BluRay.Remastered-AI-Raws', { aiUpscale: false }],
  ['Paper.Lantern.1999.1080p.BluRay.Remastered.AI.English.Subs.x264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.S01E02.Remastered.by.AI.1080p.WEB-DL.H.264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.1999.Regraded.1080p.BluRay.x264-NOBODY', { aiUpscale: false }],
  ['AI.Remastered.2019.1080p.WEB-DL.x264-NOBODY', { aiUpscale: false }],
  // In the title, an episode's own name or the group; and what else AI did
  ['AI.2019.1080p.WEB-DL.x264-NOBODY', { aiUpscale: false }],
  ['A.I.Artificial.Intelligence.2001.2160p.BluRay.x265-NOBODY', { aiUpscale: false }],
  ['A.I.2001.1080p.BluRay.x265-NOBODY', { aiUpscale: false }],
  ['AI.Artificial.Intelligence.2001.1080p.BluRay.x264-NOBODY', { aiUpscale: false }],
  ['The.AI.Lantern.2019.1080p.WEB-DL-NOBODY', { aiUpscale: false }],
  ['Lanterns.and.AI.S01E02.1080p.WEB-DL.H.264-NOBODY', { aiUpscale: false }],
  ['Lanterns.and.AI.S01.720p.WEB-DL.H.264-NOBODY/Lanterns.and.AI.S01E02.720p.WEB-DL.H.264-NOBODY.mkv', { aiUpscale: false }],
  ['Ups.and.Downs.2019.1080p.WEB-DL.x264-NOBODY', { aiUpscale: false }],
  ['Ups & Downs (2019) 1080p WEB-DL x264-NOBODY', { aiUpscale: false }],
  ['[NOBODY] Ai no Lantern - 05 [1080p][x265]', { aiUpscale: false }],
  ['Paper.Lantern.S01E02.AI.1080p.WEB-DL.H.264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.S01E02.AI.1080p.WEB-DL.H.264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.05.12.AI.1080p.WEB-DL.H.264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.S01E02.Kor-Ai.1080p.BluRay.x264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.S01E02.Mix-Ups.1080p.WEB-DL.H.264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.S01E02.Trip.Ups.and.Mess.Ups.1080p.WEB-DL-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.2160p.WEB-DL.x265-AI', { aiUpscale: false }],
  ['Paper.Lantern.2019.2160p.WEB-DL.x265-AI-Obfuscated', { aiUpscale: false }],
  ['Paper.Lantern.2019.2160p.WEB-DL.x265-AI.mkv', { aiUpscale: false }],
  ['Paper.Lantern.2019.2160p.WEB-DL.x265-UPS', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x265 [AI]', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x265-AI-Raws', { aiUpscale: false }],
  ['[AI-Raws] Paper Lantern - 05 [1080p][x265]', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.H.264-NOBODY.AI.NL', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.AI.Subs.H.264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.H264.AI.English.Subs-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.AAC2.0.H.264.AI.Generated.Subs-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.DDP5.1.AI.Translated.English.Subtitles.H264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL.H.264.AI.Hindi.Dubbed-NOBODY', { aiUpscale: false }],
  ['Paper Lantern (2019) 1080p WEB-DL AI English Voice Over x264-NOBODY', { aiUpscale: false }],
  ['Paper.Lantern.2019.1080p.BluRay.AI.Interpolation.60Hz.x264-NOBODY', { aiUpscale: false }],
  // Another tag between: the subtitles or the sound are not AI's
  ['Paper.Lantern.1999.2160p.AI.BluRay.German.Subbed.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.1999.2160p.AI.Dual.Audio.x265-NOBODY', { aiUpscale: true }],
  ['Paper.Lantern.2019.1080p.WEB-DL.Enhanced.x264-NOBODY', { aiUpscale: false }],
]);

check('languages in the name', [
  ['Paper.Lantern.2019.German.1080p.BluRay-NOBODY', { languages: ['de'], severalLanguages: false }],
  ['Paper.Lantern.2019.ITA.ENG.1080p.BluRay-NOBODY', { languages: ['en', 'it'], severalLanguages: false }],
  ['Paper.Lantern.2019.1080p.WEB-DL-NOBODY', { languages: [], severalLanguages: false }],
  // German and the original: DL is Dual Language there, and Download in WEB-DL
  ['Paper.Lantern.2019.German.DL.1080p.BluRay-NOBODY', { languages: ['de'], severalLanguages: true }],
  ['Paper.Lantern.2019.German.DL.1080p.WEB-DL-NOBODY', { languages: ['de'], severalLanguages: true }],
  ['Paper.Lantern.2019.German.1080p.WEB-DL-NOBODY', { languages: ['de'], severalLanguages: false }],
  ['Paper.Lantern.2019.German.1080p.WEB.DL-NOBODY', { languages: ['de'], severalLanguages: false }],
  ['Paper.Lantern.2019.MULTi.1080p.BluRay-NOBODY', { languages: [], severalLanguages: true }],
  ['Paper.Lantern.2019.Dual.Audio.1080p.BluRay-NOBODY', { languages: [], severalLanguages: true }],
  ['Paper.Lantern.2019.MULTi.FRENCH.1080p.BluRay-NOBODY', { languages: ['fr'], severalLanguages: true }],
  ['Paper.Lantern.2019.Multi.Subs.1080p.BluRay-NOBODY', { languages: [], severalLanguages: false }],
  // A language of the title is not one of the copy
  ['The.Danish.Lantern.2019.1080p.BluRay-NOBODY', { languages: [] }],
  ['The.Danish.Lantern.2019.Danish.1080p.BluRay-NOBODY', { languages: ['da'] }],
  ['The.Danish.Lantern.2019.German.1080p.BluRay-NOBODY', { languages: ['de'] }],
]);

check('subtitles in the name are no voices', [
  ['Paper.Lantern.2019.1080p.WEB-DL.ESub-NOBODY', { languages: [], subtitles: ['en'] }],
  ['Paper.Lantern.2019.NL.Subs.1080p.WEB-DL-NOBODY', { languages: [], subtitles: ['nl'] }],
  ['Paper.Lantern.2019.VOSTFR.1080p.WEB-DL-NOBODY', { languages: [], subtitles: ['fr'] }],
  ['Paper.Lantern.2019.KORSUB.1080p.WEBRip-NOBODY', { languages: [], subtitles: ['ko'] }],
  ['Paper.Lantern.2019.German.Subbed.1080p.WEB-DL-NOBODY', { languages: [], subtitles: ['de'] }],
  ['Paper.Lantern.2019.Japanese.ENSUB.1080p.BluRay-NOBODY', { languages: ['ja'], subtitles: ['en'] }],
  // Spoken too, so it is both
  ['Paper.Lantern.2019.ITA.ENG.1080p.WEB-DL.EngSub-NOBODY', { languages: ['en', 'it'], subtitles: ['en'] }],
  ['Paper.Lantern.2019.ENG.JAP.Sub.ITA.1080p.BluRay-NOBODY', { languages: ['en', 'ja', 'it'] }],
]);

check('dubs', [
  ['Paper.Lantern.2019.DUBBED.1080p.BluRay-NOBODY', { dubbed: true, languages: [] }],
  ['Paper.Lantern.2019.English.Dub.1080p.BluRay-NOBODY', { dubbed: true, languages: ['en'] }],
  ['Paper.Lantern.2019.MULTi.1080p.BluRay-NOBODY', { dubbed: false }],
  ['Rub.a.Dub.2019.1080p.BluRay-NOBODY', { dubbed: false }],
]);

test('what the indexer says of the languages counts when the name says none', () => {
  const said = { indexerLanguages: ['English', 'French'], indexerSubtitles: ['Dutch', 'English'] };
  const voices = (title: string) => {
    const { languages, severalLanguages, subtitles } = factsOf({ title, ...said });
    return { languages, severalLanguages, subtitles };
  };
  assert.deepEqual(voices('Paper.Lantern.2019.1080p.WEB-DL-NOBODY'), { languages: ['en', 'fr'], severalLanguages: false, subtitles: ['nl', 'en'] });
  for (const several of ['MULTi', 'Dual.Audio']) {
    assert.deepEqual(voices(`Paper.Lantern.2019.${several}.1080p.WEB-DL-NOBODY`), { languages: ['en', 'fr'], severalLanguages: true, subtitles: ['nl', 'en'] }, 'the name still says there are several: the indexer may name the dub alone');
  }
  assert.deepEqual(voices('Paper.Lantern.2019.German.1080p.WEB-DL-NOBODY'), { languages: ['de'], severalLanguages: false, subtitles: ['nl', 'en'] }, 'the name goes first');
});

test('an indexer\'s words for a language become its code', () => {
  const codes = (...said: string[]) => factsOf({ title: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY', indexerSubtitles: said }).subtitles;
  assert.deepEqual(codes('English', 'english (US)', 'en', 'eng', 'en-GB'), ['en'], 'once each');
  assert.deepEqual(codes('Spanish (ES)', 'Spanish'), ['es']);
  assert.deepEqual(codes('Spanish (Latin America)'), ['es-419']);
  assert.deepEqual(codes('es-MX'), ['es-419']);
  assert.deepEqual(codes('Portuguese (BR)'), ['pt']);
  assert.deepEqual(codes('Norwegian Bokmal'), ['no']);
  assert.deepEqual(codes('nb'), ['no']);
  assert.deepEqual(codes('Chinese (Simplified)', 'Mandarin', 'Cantonese', 'TW'), ['zh']);
  assert.deepEqual(codes('Unknown (he)'), ['he']);
  assert.deepEqual(codes('Filipino', 'Tagalog', 'tl', 'fil', 'tgl'), ['fil']);
  assert.deepEqual(codes('Unknown', '', 'Klingonish', 'Hans'), [], 'nothing that is no language');
  assert.deepEqual(codes('und', 'Unknown (und)', 'mul', 'zxx', 'mis', 'en_12', 'ab-c1'), [], 'nor a code for none, for several, or a broken one');
  assert.deepEqual(codes('constructor', '__proto__', 'toString', 'hasOwnProperty'), [], 'object property names are not languages');
});

test('object property names from an indexer do not turn an original-language copy into an unwanted dub', () => {
  const picks: BiomePicks = {
    screenSharpness: '4k', screenColor: 'dv',
    languages: [['en']], foreign: 'original', dubs: false, sharpness: [], source: [], service: [], color: [], extras: [],
    maxGbPerHour: null, holdOn: 'sharpness',
    lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
  };
  const facts = factsOf({
    title: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY',
    indexerLanguages: ['constructor', '__proto__'],
    indexerSubtitles: ['constructor', '__proto__'],
  });
  assert.deepEqual(facts.languages, []);
  assert.deepEqual(facts.subtitles, []);
  const kept = inOrder([{ name: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY', size: 4_000_000_000, facts }], picks, { originalLanguage: 'ja' });
  assert.equal(kept.length, 1);
});

check('release groups', [
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON', { trusted: true, badlyMade: false }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-don', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-D-Z0N3', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-YIFY', { trusted: false, badlyMade: true }],
  ['Paper Lantern 2019 1080p WEBRip x265-YTS.MX', { badlyMade: true }],
  ['Paper.Lantern.2019.1080p.WEB-DL.x265-Pahe.in', { badlyMade: true }],
  ['Paper.Lantern.2019.1080p.BluRay.DTS-WiKi', { badlyMade: true }],
  // Posted again by someone else, who puts a word of their own behind the name
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON-Obfuscated', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON-Scrambled-Obfuscated', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-DON.mkv-ABC', { trusted: true }],
  ['Paper.Lantern.2019.1080p.BluRay.x264-YIFY-AsRequested', { badlyMade: true }],
  // Only the group's place counts
  ['Don.2019.1080p.BluRay.x264-NOBODY', { trusted: false }],
  ['Paper.Lantern.2019.Scene.1080p.BluRay.x264-NOBODY', { badlyMade: false }],
  ['Paper-Don-2019-1080p-BluRay-x264-NOBODY', { trusted: false }],
  ['Paper.Lantern.2019.1080p.BluRay.x264', { trusted: false, badlyMade: false }],
]);

test('no group is on both lists, and none is on one twice', () => {
  const trusted = TRUSTED_GROUPS.map((g) => g.toLowerCase()), badlyMade = BADLY_MADE_GROUPS.map((g) => g.toLowerCase());
  assert.deepEqual(trusted.filter((g) => badlyMade.includes(g)), []);
  assert.equal(new Set(trusted).size, trusted.length);
  assert.equal(new Set(badlyMade).size, badlyMade.length);
  assert.ok(trusted.length > 100 && badlyMade.length > 100);
});

test('a hostile name of 50,000 letters is read in no time', () => {
  for (const part of ['1.', 'a-', '[a]', 'S01E01.', 'sub ', 'DL.', '-DON-1', 'extended_', '漢', '4k.', '4k ai ', 'dts.5.1.', 'x265-ai-', 'hardcoded ']) {
    const title = part.repeat(Math.ceil(50_000 / part.length));
    const before = process.cpuUsage();
    factsOf({ title, indexerLanguages: [title], indexerSubtitles: [title, `(${title}`] });
    const { user, system } = process.cpuUsage(before);
    assert.ok((user + system) / 1000 < 250, `${JSON.stringify(part)}: ${(user + system) / 1000} ms`);
  }
});

test('hostile interior whitespace and an unclosed parenthesis in indexer languages resolve in single-digit ms', () => {
  const padded = `English${' '.repeat(15_000)}(`;
  const nearCap = `English${' '.repeat(50)}(`;
  const start = performance.now();
  const facts = factsOf({
    title: 'Paper.Lantern.2019.1080p.WEB-DL-NOBODY',
    indexerLanguages: [padded, nearCap],
    indexerSubtitles: [padded, nearCap],
  });
  const elapsedMs = performance.now() - start;
  assert.deepEqual(facts.languages, []);
  assert.deepEqual(facts.subtitles, []);
  assert.ok(elapsedMs < 10, `expected < 10 ms, took ${elapsedMs.toFixed(2)} ms`);
});
