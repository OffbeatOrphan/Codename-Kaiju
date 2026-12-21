import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { cleanNzb, stripDuplicateSegments } from '../../src/backends/nzbCleanup.js';
import { altmountUploadName } from '../../src/backends/altmount.js';

interface SpecFile {
  subject: string;
  segments: Array<{ id: string; bytes?: number; number?: number }>;
  quote?: '"' | "'";
  poster?: string;
}

function buildNzb(files: SpecFile[], opts: { oneLine?: boolean; extraHead?: string } = {}): string {
  const nl = opts.oneLine ? '' : '\n';
  const ind = opts.oneLine ? '' : '  ';
  const segInd = opts.oneLine ? '' : '      ';
  const blocks = files.map(f => {
    const q = f.quote ?? '"';
    const poster = f.poster ?? 'poster@example.invalid';
    const segs = f.segments.map((s, i) =>
      `${segInd}<segment bytes="${s.bytes ?? 700000}" number="${s.number ?? i + 1}">${s.id}</segment>`
    ).join(nl);
    return (
      `${ind}<file poster="${poster}" date="1700000000" subject=${q}${f.subject}${q}>${nl}` +
      `${opts.oneLine ? '' : '    '}<groups><group>alt.binaries.example</group></groups>${nl}` +
      `${opts.oneLine ? '' : '    '}<segments>${nl}${segs}${nl}${opts.oneLine ? '' : '    '}</segments>${nl}` +
      `${ind}</file>`
    );
  }).join(nl);
  const head = opts.extraHead ? `${opts.extraHead}${nl}` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>${nl}<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${nl}${head}${blocks}${nl}</nzb>${nl}`;
}

function makeSegs(prefix: string, count: number, bytes = 700000): Array<{ id: string; bytes: number; number: number }> {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-p${i + 1}@example.invalid`,
    bytes,
    number: i + 1,
  }));
}

test('ordinary plain-video NZB comes back byte-for-byte unchanged', () => {
  const nzb = buildNzb([
    { subject: '&quot;Ordinary.Film.2026.1080p.mkv&quot; yEnc (1/5)', segments: makeSegs('film', 5) },
  ]);
  const out = cleanNzb(nzb, { title: 'Ordinary.Film.2026.1080p' });
  assert.equal(out.nzb, nzb);
  assert.equal(out.episodeOnly, false);
  assert.deepEqual(out.extras, []);
  assert.equal(out.dead, undefined);
  assert.match(out.nameTag, /^kj-[0-9a-f]{8}$/);
  assert.deepEqual(out.pieces, [
    'film-p1@example.invalid',
    'film-p2@example.invalid',
    'film-p3@example.invalid',
    'film-p4@example.invalid',
    'film-p5@example.invalid',
  ]);
  assert.deepEqual(out.firstPieces, [
    'film-p1@example.invalid',
    'film-p2@example.invalid',
    'film-p5@example.invalid',
  ]);
});

test('ordinary multi-part RAR NZB comes back unchanged and lists RAR firstPieces', () => {
  const nzb = buildNzb([
    { subject: '[1/3] &quot;Alpha.2026.part01.rar&quot; yEnc (1/4)', segments: makeSegs('r1', 4) },
    { subject: '[2/3] &quot;Alpha.2026.part02.rar&quot; yEnc (1/4)', segments: makeSegs('r2', 4) },
    { subject: '[3/3] &quot;Alpha.2026.part03.rar&quot; yEnc (1/4)', segments: makeSegs('r3', 4) },
  ]);
  const out = cleanNzb(nzb, { title: 'Alpha.2026' });
  assert.equal(out.nzb, nzb);
  assert.equal(out.episodeOnly, false);
  assert.equal(out.pieces.length, 12);
  // Every part's first, plus part 1's second, plus last part's last (NOT part 2's last).
  assert.deepEqual(out.firstPieces, [
    'r1-p1@example.invalid',
    'r1-p2@example.invalid',
    'r2-p1@example.invalid',
    'r3-p1@example.invalid',
    'r3-p4@example.invalid',
  ]);
});

test('firstPieces for 7z sets includes part 1 second and every other part last, and single .7z includes last', () => {
  const split7z = buildNzb([
    { subject: '&quot;Beta.2026.7z.002&quot; yEnc (1/4)', segments: makeSegs('z2', 4) },
    { subject: '&quot;Beta.2026.7z.003&quot; yEnc (1/4)', segments: makeSegs('z3', 4) },
    { subject: '&quot;Beta.2026.7z.001&quot; yEnc (1/4)', segments: makeSegs('z1', 4) },
  ]);
  const out = cleanNzb(split7z, { title: 'Beta.2026' });
  assert.equal(out.nzb, split7z);
  assert.equal(out.pieces[0], 'z1-p1@example.invalid');
  assert.equal(out.pieces[out.pieces.length - 1], 'z3-p4@example.invalid');
  assert.deepEqual(out.firstPieces, [
    'z1-p1@example.invalid',
    'z1-p2@example.invalid',
    'z2-p1@example.invalid',
    'z2-p4@example.invalid',
    'z3-p1@example.invalid',
    'z3-p4@example.invalid',
  ]);

  const single7z = buildNzb([
    { subject: '&quot;Gamma.2026.7z&quot; yEnc (1/5)', segments: makeSegs('sz', 5) },
  ]);
  const singleOut = cleanNzb(single7z, { title: 'Gamma.2026' });
  assert.deepEqual(singleOut.firstPieces, [
    'sz-p1@example.invalid',
    'sz-p2@example.invalid',
    'sz-p5@example.invalid',
  ]);
});

test('old-style RAR parts listed out of order sort .rar before .r00/.r01/.s00 for pieces and firstPieces', () => {
  const nzb = buildNzb([
    { subject: '&quot;Delta.r00&quot; yEnc (1/3)', segments: makeSegs('d1', 3) },
    { subject: '&quot;Delta.r99&quot; yEnc (1/3)', segments: makeSegs('d2', 3) },
    { subject: '&quot;Delta.s00&quot; yEnc (1/3)', segments: makeSegs('d3', 3) },
    { subject: '&quot;Delta.rar&quot; yEnc (1/3)', segments: makeSegs('d0', 3) },
  ]);
  const out = cleanNzb(nzb, { title: 'Delta' });
  assert.equal(out.nzb, nzb);
  assert.deepEqual(out.pieces.map(p => p.slice(0, 2)), [
    'd0', 'd0', 'd0',
    'd1', 'd1', 'd1',
    'd2', 'd2', 'd2',
    'd3', 'd3', 'd3',
  ]);
  assert.deepEqual(out.firstPieces, [
    'd0-p1@example.invalid',
    'd0-p2@example.invalid',
    'd1-p1@example.invalid',
    'd2-p1@example.invalid',
    'd3-p1@example.invalid',
    'd3-p3@example.invalid',
  ]);
});

test('nameTag comes from the pieces alone, differs across uploads, and stays stable under title or order changes', () => {
  const nzbA = buildNzb([
    { subject: '&quot;Some_Title.2026.1080p.mkv&quot; yEnc (1/3)', segments: makeSegs('alpha', 3) },
  ]);
  const nzbAReordered = buildNzb([
    {
      subject: '&quot;Other.Name.2026.mkv&quot; yEnc (1/3)',
      segments: makeSegs('alpha', 3).reverse(),
    },
  ]);
  const nzbB = buildNzb([
    { subject: '&quot;Title.2026.1080p.mkv&quot; yEnc (1/3)', segments: makeSegs('beta', 3) },
  ]);

  const a = cleanNzb(nzbA, { title: 'Some_Title.2026.1080p.mkv' });
  const a2 = cleanNzb(nzbAReordered, { title: 'Other.Name.2026' });
  const b = cleanNzb(nzbB, { title: 'Title.2026.1080p' });

  assert.equal(a.nameTag, a2.nameTag);
  assert.notEqual(a.nameTag, b.nameTag);
  const uploadA = altmountUploadName('Some_Title.2026.1080p.mkv', a.nameTag);
  const uploadB = altmountUploadName('Title.2026.1080p', b.nameTag);
  assert.equal(uploadA.includes(uploadB), false);

  // An excluded small side archive (Subs.rar) must not change nameTag.
  const nzbAWithSubs = buildNzb([
    { subject: '&quot;Some_Title.2026.1080p.mkv&quot; yEnc (1/3)', segments: makeSegs('alpha', 3) },
    { subject: '&quot;Subs.rar&quot; yEnc (1/1)', segments: makeSegs('subs', 1, 10000) },
  ]);
  const aSubs = cleanNzb(nzbAWithSubs, { title: 'Some_Title.2026.1080p.mkv' });
  assert.equal(aSubs.nameTag, a.nameTag);
});

test('noise files (par2, nfo, pictures, text, real samples) are stripped while film and comments stay intact', () => {
  const nzb = buildNzb([
    { subject: '&quot;Epsilon.2026.nfo&quot; yEnc (1/1)', segments: makeSegs('nfo', 1, 1000) },
    { subject: '&quot;Epsilon.2026.par2&quot; yEnc (1/1)', segments: makeSegs('p2', 1, 2000) },
    { subject: '&quot;Epsilon.2026.vol00+01.par2&quot; yEnc (1/2)', segments: makeSegs('pv', 2, 50000) },
    { subject: '&quot;cover.jpg&quot; yEnc (1/1)', segments: makeSegs('img', 1, 40000) },
    { subject: '&quot;readme.txt&quot; yEnc (1/1)', segments: makeSegs('txt', 1, 500) },
    { subject: '&quot;Epsilon.2026-sample.mkv&quot; yEnc (1/2)', segments: makeSegs('smp', 2, 700000) },
    { subject: '&quot;Epsilon.2026.1080p.mkv&quot; yEnc (1/20)', segments: makeSegs('vid', 20, 700000) },
  ], { extraHead: '  <!-- note about <file> order -->' });

  const out = cleanNzb(nzb, { title: 'Epsilon.2026.1080p' });
  assert.ok(out.nzb.includes('<!-- note about <file> order -->'));
  assert.ok(out.nzb.includes('Epsilon.2026.1080p.mkv'));
  for (const dropped of ['.nfo', '.par2', 'cover.jpg', 'readme.txt', '-sample.mkv']) {
    assert.equal(out.nzb.includes(dropped), false, `expected ${dropped} to be stripped`);
  }
  assert.equal(out.pieces.length, 20);
  assert.ok(out.pieces.every(id => id.startsWith('vid-')));
});

test('a film or episode with Sample in its own title is kept, and hidden-name films beside Subs.rar are kept', () => {
  const sampleFilm = buildNzb([
    { subject: '&quot;Free.Sample.2026.1080p.mkv&quot; yEnc (1/20)', segments: makeSegs('fs', 20) },
    { subject: '&quot;Subs.rar&quot; yEnc (1/1)', segments: makeSegs('sub', 1, 10000) },
    { subject: '&quot;Free.Sample.2026.par2&quot; yEnc (1/1)', segments: makeSegs('par', 1, 5000) },
  ]);
  const outFilm = cleanNzb(sampleFilm, { title: 'Free.Sample.2026.1080p' });
  assert.ok(outFilm.nzb.includes('Free.Sample.2026.1080p.mkv'));
  assert.equal(outFilm.nzb.includes('.par2'), false);
  assert.equal(outFilm.pieces.length, 20);
  assert.ok(outFilm.pieces.every(id => id.startsWith('fs-')));

  const hiddenFilm = buildNzb([
    { subject: '&quot;9f3ab77c01de&quot; yEnc (1/20)', segments: makeSegs('hid', 20) },
    { subject: '&quot;Subs.rar&quot; yEnc (1/1)', segments: makeSegs('sub', 1, 10000) },
    { subject: '&quot;info.nfo&quot; yEnc (1/1)', segments: makeSegs('nfo', 1, 500) },
  ]);
  const outHidden = cleanNzb(hiddenFilm, { title: 'Hidden.Film.2026' });
  assert.ok(outHidden.nzb.includes('9f3ab77c01de'));
  assert.ok(outHidden.nzb.includes('Subs.rar'));
  assert.equal(outHidden.nzb.includes('info.nfo'), false);
  assert.equal(outHidden.pieces.length, 20);
  assert.ok(outHidden.pieces.every(id => id.startsWith('hid-')));
});

test('loose season pack picks only the wanted episode pieces, renames SSEE packs, and keeps one pack nameTag', () => {
  const pack = buildNzb([
    { subject: '&quot;Signal.S0406.1080p.mkv&quot; yEnc (1/4)', segments: makeSegs('e6', 4) },
    { subject: '&quot;Signal.S0407.1080p.mkv&quot; yEnc (1/4)', segments: makeSegs('e7', 4) },
    { subject: '&quot;Signal.S0408.1080p.mkv&quot; yEnc (1/4)', segments: makeSegs('e8', 4) },
    { subject: '&quot;Signal.S04.par2&quot; yEnc (1/1)', segments: makeSegs('p', 1, 1000) },
  ]);

  const ep7 = cleanNzb(pack, { title: 'Signal.S04.1080p', season: 4, episode: 7 });
  assert.ok(ep7.nzb.includes('Signal.S04E07.1080p.mkv'));
  assert.ok(ep7.nzb.includes('Signal.S04E06.1080p.mkv'));
  assert.equal(ep7.nzb.includes('.par2'), false);
  assert.deepEqual(ep7.pieces, [
    'e7-p1@example.invalid',
    'e7-p2@example.invalid',
    'e7-p3@example.invalid',
    'e7-p4@example.invalid',
  ]);
  assert.deepEqual(ep7.firstPieces, [
    'e7-p1@example.invalid',
    'e7-p2@example.invalid',
    'e7-p4@example.invalid',
  ]);
  assert.equal(ep7.episodeOnly, true);

  const ep8 = cleanNzb(pack, { title: 'Signal.S04.1080p', season: 4, episode: 8 });
  assert.equal(ep8.pieces[0], 'e8-p1@example.invalid');
  assert.equal(ep8.episodeOnly, true);
  assert.equal(ep7.nameTag, ep8.nameTag);
});

test('whole-season archive keeps all volumes in pieces even when season and episode are asked', () => {
  const pack = buildNzb([
    { subject: '&quot;Signal.S01.part01.rar&quot; yEnc (1/3)', segments: makeSegs('v1', 3) },
    { subject: '&quot;Signal.S01.part02.rar&quot; yEnc (1/3)', segments: makeSegs('v2', 3) },
  ]);
  const out = cleanNzb(pack, { title: 'Signal.S01', season: 1, episode: 2 });
  assert.equal(out.nzb, pack);
  assert.equal(out.pieces.length, 6);
  assert.equal(out.episodeOnly, false);
});

test('obfuscated single-video AsRequested subject is rewritten (even beside Subs.rar), while multi-video releases stay untouched', () => {
  const single = buildNzb([
    { subject: 'Beacon.2026-AsRequested [1/1] &quot;6WMC.mkv&quot; yEnc (1/4)', segments: makeSegs('b', 4) },
  ]);
  const out = cleanNzb(single, { title: 'Beacon.2026-AsRequested' });
  assert.ok(out.nzb.includes('&quot;Beacon.2026-AsRequested.mkv&quot;'));
  assert.equal(out.nzb.includes('6WMC.mkv'), false);

  // S10: a small side archive (Subs.rar) must not block rewriting the single obfuscated video.
  const singleWithSubs = buildNzb([
    { subject: 'Beacon.2026-AsRequested [1/1] &quot;6WMC.mkv&quot; yEnc (1/4)', segments: makeSegs('b', 4) },
    { subject: '&quot;Subs.rar&quot; yEnc (1/1)', segments: makeSegs('sub', 1, 10000) },
  ]);
  const outWithSubs = cleanNzb(singleWithSubs, { title: 'Beacon.2026-AsRequested' });
  assert.ok(outWithSubs.nzb.includes('&quot;Beacon.2026-AsRequested.mkv&quot;'));
  assert.equal(outWithSubs.nzb.includes('6WMC.mkv'), false);
  assert.equal(outWithSubs.nameTag, out.nameTag);

  const multi = buildNzb([
    { subject: 'Beacon.2026-AsRequested [1/2] &quot;Beacon.2026-AsRequested.mkv&quot; yEnc (1/20)', segments: makeSegs('m1', 20) },
    { subject: 'Beacon.2026-AsRequested [2/2] &quot;trailer.mkv&quot; yEnc (1/2)', segments: makeSegs('m2', 2) },
  ]);
  const outMulti = cleanNzb(multi, { title: 'Beacon.2026-AsRequested' });
  assert.equal(outMulti.nzb, multi);
});

test('past-end extras after a short end chunk or yEnc (1/N) stay in extras and out of pieces/firstPieces', () => {
  // Odd-sized volume: 3 full chunks, 1 short end chunk, 1 extra listed after it.
  const nzbShortEnd = buildNzb([
    {
      subject: '(1/12) &quot;Harbor.2026.part01.rar&quot; yEnc (1/5)',
      segments: [
        { id: 'h1@example.invalid', bytes: 700000, number: 1 },
        { id: 'h2@example.invalid', bytes: 700000, number: 2 },
        { id: 'h3@example.invalid', bytes: 700000, number: 3 },
        { id: 'h4@example.invalid', bytes: 120000, number: 4 },
        { id: 'h5-extra@example.invalid', bytes: 700000, number: 5 },
      ],
    },
  ]);

  const outShort = cleanNzb(nzbShortEnd, { title: 'Harbor.2026' });
  assert.equal(outShort.nzb, nzbShortEnd);
  assert.deepEqual(outShort.extras, ['h5-extra@example.invalid']);
  assert.deepEqual(outShort.pieces, ['h1@example.invalid', 'h2@example.invalid', 'h3@example.invalid', 'h4@example.invalid']);
  assert.deepEqual(outShort.firstPieces, ['h1@example.invalid', 'h2@example.invalid', 'h4@example.invalid']);

  // Past explicit yEnc (1/N) count: extra segment moves to extras while NZB stays intact.
  const pastCount = buildNzb([
    {
      subject: '&quot;Pier.2026.mkv&quot; yEnc (1/3)',
      segments: [
        { id: 'p1@example.invalid', bytes: 700000, number: 1 },
        { id: 'p2@example.invalid', bytes: 700000, number: 2 },
        { id: 'p3@example.invalid', bytes: 700000, number: 3 },
        { id: 'p4-extra@example.invalid', bytes: 700000, number: 4 },
      ],
    },
  ]);
  const outCount = cleanNzb(pastCount, { title: 'Pier.2026' });
  assert.equal(outCount.nzb, pastCount);
  assert.deepEqual(outCount.extras, ['p4-extra@example.invalid']);
  assert.deepEqual(outCount.pieces, ['p1@example.invalid', 'p2@example.invalid', 'p3@example.invalid']);
  assert.deepEqual(outCount.firstPieces, ['p1@example.invalid', 'p2@example.invalid', 'p3@example.invalid']);

  // Genuine trailing extras up to cap (5 extras after 45 segments) still classify into extras.
  const trailingFiveSegs = makeSegs('t5', 50);
  trailingFiveSegs[44].bytes = 120000;
  const trailingFive = buildNzb([
    { subject: '&quot;Pier.Large.2026.mkv&quot; yEnc (1/50)', segments: trailingFiveSegs },
  ]);
  const outFive = cleanNzb(trailingFive, { title: 'Pier.Large.2026' });
  assert.equal(outFive.pieces.length, 45);
  assert.equal(outFive.extras.length, 5);
  assert.equal(outFive.extras[0], 't5-p46@example.invalid');

  // Bogus yEnc (1/1) on 4 segments: must NOT treat segments 2..4 as extras.
  const bogusOne = buildNzb([
    { subject: '&quot;Bogus.2026.mkv&quot; yEnc (1/1)', segments: makeSegs('bg', 4) },
  ]);
  const outBogus = cleanNzb(bogusOne, { title: 'Bogus.2026' });
  assert.deepEqual(outBogus.extras, []);
  assert.equal(outBogus.pieces.length, 4);

  // Wrong-high subject total (1/10) on 4 segments: untouched.
  const highTotal = buildNzb([
    { subject: '&quot;High.2026.mkv&quot; yEnc (1/10)', segments: makeSegs('hi', 4) },
  ]);
  const outHigh = cleanNzb(highTotal, { title: 'High.2026' });
  assert.deepEqual(outHigh.extras, []);
  assert.equal(outHigh.pieces.length, 4);
});

test('S1: bare file counter (1/10), wrong-low yEnc (1/2), and early short segment on a large file all stay in pieces', () => {
  // Bare (1/10) without yEnc on a 50-segment file must never be treated as a segment count.
  const bareCounter = buildNzb([
    { subject: '&quot;Movie.2026.mkv&quot; (1/10)', segments: makeSegs('bare', 50) },
  ]);
  const outBare = cleanNzb(bareCounter, { title: 'Movie.2026' });
  assert.deepEqual(outBare.extras, []);
  assert.equal(outBare.pieces.length, 50);
  assert.equal(outBare.firstPieces[2], 'bare-p50@example.invalid');

  // Wrong-low yEnc (1/2) on a 50-segment file exceeds the extras cap and stays in pieces.
  const wrongLow = buildNzb([
    { subject: '&quot;Movie.2026.mkv&quot; yEnc (1/2)', segments: makeSegs('low', 50) },
  ]);
  const outLow = cleanNzb(wrongLow, { title: 'Movie.2026' });
  assert.deepEqual(outLow.extras, []);
  assert.equal(outLow.pieces.length, 50);

  // Early short segment (index 3 on a 50-segment file) exceeds the extras cap and stays in pieces.
  const earlyShortSegs = makeSegs('early', 50);
  earlyShortSegs[3].bytes = 120000;
  const earlyShort = buildNzb([
    { subject: '&quot;Movie.2026.mkv&quot; yEnc (1/50)', segments: earlyShortSegs },
  ]);
  const outEarly = cleanNzb(earlyShort, { title: 'Movie.2026' });
  assert.deepEqual(outEarly.extras, []);
  assert.equal(outEarly.pieces.length, 50);
});

test('S3 & S7: loose pack sets episodeOnly with angle-bracket posters, single quotes, and daily-show date patterns', () => {
  // S3: poster with email angle brackets + single-quoted subject + multi-quote tokens.
  const oddPack = buildNzb([
    {
      poster: 'User <u@example.invalid>',
      quote: "'",
      subject: '"Release" [1/2] - "Signal.S02E01.1080p.mkv" yEnc (1/4)',
      segments: makeSegs('s2e1', 4),
    },
    {
      poster: 'User <u@example.invalid>',
      quote: "'",
      subject: '"Release" [2/2] - "Signal.S02E02.1080p.mkv" yEnc (1/4)',
      segments: makeSegs('s2e2', 4),
    },
  ]);
  const outOdd = cleanNzb(oddPack, { title: 'Signal.S02', season: 2, episode: 2 });
  assert.equal(outOdd.episodeOnly, true);
  assert.deepEqual(outOdd.pieces, makeSegs('s2e2', 4).map(s => s.id));

  // S7: daily-show date-named loose pack narrows via episodePattern and sets episodeOnly: true.
  const dailyPack = buildNzb([
    { subject: '&quot;Daily.Show.2026.12.01.1080p.mkv&quot; yEnc (1/4)', segments: makeSegs('d1', 4) },
    { subject: '&quot;Daily.Show.2026.12.02.1080p.mkv&quot; yEnc (1/4)', segments: makeSegs('d2', 4) },
    { subject: '&quot;Daily.Show.2026.12.03.1080p.mkv&quot; yEnc (1/4)', segments: makeSegs('d3', 4) },
  ]);
  const outDaily = cleanNzb(dailyPack, {
    title: 'Daily.Show.2026',
    season: 31,
    episode: 140,
    episodePattern: '(?:S31E140|2026[._ -]12[._ -]02)',
  });
  assert.equal(outDaily.episodeOnly, true);
  assert.deepEqual(outDaily.pieces, makeSegs('d2', 4).map(s => s.id));
  assert.deepEqual(outDaily.firstPieces, [
    'd2-p1@example.invalid',
    'd2-p2@example.invalid',
    'd2-p4@example.invalid',
  ]);

  // Date-only episodePattern without season/episode also works.
  const outDailyNoSe = cleanNzb(dailyPack, {
    title: 'Daily.Show.2026',
    episodePattern: '2026[._ -]12[._ -]03',
  });
  assert.equal(outDailyNoSe.episodeOnly, true);
  assert.deepEqual(outDailyNoSe.pieces, makeSegs('d3', 4).map(s => s.id));

  // Malformed regex in episodePattern does not throw and falls back safely.
  const outBadRegex = cleanNzb(dailyPack, {
    title: 'Daily.Show.2026',
    episodePattern: '[unclosed',
  });
  assert.equal(outBadRegex.episodeOnly, false);
  assert.equal(outBadRegex.pieces.length, 12);
});

test('S5: unrelated small .1/.2 side files beside a valid movie or archive do not mark the NZB dead', () => {
  const movieWithSide = buildNzb([
    { subject: '&quot;Dominant.Film.2026.1080p.mkv&quot; yEnc (1/20)', segments: makeSegs('film', 20, 700000) },
    { subject: '&quot;info.1&quot; yEnc (1/1)', segments: makeSegs('i1', 1, 1000) },
    { subject: '&quot;info.2&quot; yEnc (1/1)', segments: makeSegs('i2', 1, 1000) },
  ]);
  const out = cleanNzb(movieWithSide, { title: 'Dominant.Film.2026' });
  assert.equal(out.dead, undefined);
  assert.equal(out.pieces.length, 20);
  assert.ok(out.pieces.every(id => id.startsWith('film-')));

  const rarWithSide = buildNzb([
    { subject: '&quot;Dominant.2026.part01.rar&quot; yEnc (1/10)', segments: makeSegs('r1', 10, 700000) },
    { subject: '&quot;Dominant.2026.part02.rar&quot; yEnc (1/10)', segments: makeSegs('r2', 10, 700000) },
    { subject: '&quot;backup.1&quot; yEnc (1/1)', segments: makeSegs('b1', 1, 2000) },
    { subject: '&quot;backup.2&quot; yEnc (1/1)', segments: makeSegs('b2', 1, 2000) },
  ]);
  const outRar = cleanNzb(rarWithSide, { title: 'Dominant.2026' });
  assert.equal(outRar.dead, undefined);
  assert.equal(outRar.pieces.length, 20);
});

test('S8: 20-part hash-named RAR5 release promotes parts to volumes and requests 22 firstPieces (not 60)', () => {
  const hashFiles: SpecFile[] = Array.from({ length: 20 }, (_, i) => {
    const hash = `a1b2c3d4e5f67890${String(i + 1).padStart(4, '0')}`;
    return {
      subject: `&quot;${hash}&quot; yEnc (1/5)`,
      segments: makeSegs(`h${i + 1}`, 5),
    };
  });
  const nzb = buildNzb(hashFiles);
  const out = cleanNzb(nzb, { title: 'Hashed.Release.2026' });
  assert.equal(out.dead, undefined);
  assert.equal(out.episodeOnly, false);
  assert.equal(out.pieces.length, 100);
  // 20 part-firsts + part 1's 2nd + part 20's last = 22 (NOT 20 * 3 = 60).
  assert.equal(out.firstPieces.length, 22);
  assert.equal(out.firstPieces[0], 'h1-p1@example.invalid');
  assert.equal(out.firstPieces[1], 'h1-p2@example.invalid');
  assert.equal(out.firstPieces[out.firstPieces.length - 1], 'h20-p5@example.invalid');
});

test('S9: multi-set season pack keeps each archive set contiguous and mixed numbered/unnumbered volumes sort stably', () => {
  const multiSet = buildNzb([
    { subject: '&quot;Show.S01E01.part02.rar&quot; yEnc (1/2)', segments: makeSegs('e1p2', 2) },
    { subject: '&quot;Show.S01E02.part02.rar&quot; yEnc (1/2)', segments: makeSegs('e2p2', 2) },
    { subject: '&quot;Show.S01E01.part01.rar&quot; yEnc (1/2)', segments: makeSegs('e1p1', 2) },
    { subject: '&quot;Show.S01E02.part01.rar&quot; yEnc (1/2)', segments: makeSegs('e2p1', 2) },
  ]);
  const outMulti = cleanNzb(multiSet, { title: 'Show.S01' });
  assert.deepEqual(
    outMulti.pieces.map(id => id.slice(0, 4)),
    ['e1p1', 'e1p1', 'e1p2', 'e1p2', 'e2p1', 'e2p1', 'e2p2', 'e2p2'],
  );

  // Mixed numbered and unnumbered volumes: previously cyclic comparator on [order=2, order=null, order=1].
  const mixed = buildNzb([
    { subject: '&quot;Bundle.part02.rar&quot; yEnc (1/2)', segments: makeSegs('bp2', 2) },
    { subject: '&quot;Single.7z&quot; yEnc (1/2)', segments: makeSegs('s7z', 2) },
    { subject: '&quot;Bundle.part01.rar&quot; yEnc (1/2)', segments: makeSegs('bp1', 2) },
  ]);
  const outMixed = cleanNzb(mixed, { title: 'Bundle' });
  assert.deepEqual(
    outMixed.pieces.map(id => id.slice(0, 3)),
    ['bp1', 'bp1', 'bp2', 'bp2', 's7z', 's7z'],
  );
});

test('unpadded scrambled parts (.1 to .9) are flagged dead; padded, lone, and .7z splits are not', () => {
  for (const names of [
    ['83c1.1', '83c1.2', '83c1.3'],
    ['83c1.9', '83c1.10', '83c1.11'],
  ]) {
    const nzb = buildNzb(names.map((n, i) => ({ subject: `&quot;${n}&quot; yEnc (1/3)`, segments: makeSegs(`u${i}`, 3) })));
    const out = cleanNzb(nzb, { title: 'Unpadded.2026' });
    assert.ok(out.dead, `expected dead for ${names.join(', ')}`);
    assert.deepEqual(out.pieces, []);
    assert.deepEqual(out.firstPieces, []);
  }

  for (const names of [
    ['Film.2026.DD5.1.mkv'],
    ['Film.DD5.1', 'Film.par2'],
    ['83c1.01', '83c1.02', '83c1.03'],
    ['archive.7z.1', 'archive.7z.2'],
  ]) {
    const nzb = buildNzb(names.map((n, i) => ({ subject: `&quot;${n}&quot; yEnc (1/3)`, segments: makeSegs(`ok${i}`, 3) })));
    const out = cleanNzb(nzb, { title: 'Allowed.2026' });
    assert.equal(out.dead, undefined, `unexpected dead for ${names.join(', ')}`);
  }
});

test('entities, angle brackets, odd quotes, nested brackets, and one-line NZBs all work', () => {
  const oddNzb = buildNzb([
    {
      subject: '[TAG]-[newz[NZB].nfo]-[1/3] - &quot;&quot; yEnc 13 (1/1)',
      segments: [{ id: '&lt;nfo&amp;1@example.invalid&gt;', bytes: 100, number: 1 }],
      poster: 'User <u@example.invalid>',
    },
    {
      subject: '&#34;Release Title&#34; [2/3] - &#34;It&#39;s.A&amp;B.2026.mkv&#34; yEnc (1/3)',
      segments: [
        { id: '&lt;seg&amp;1@example.invalid&gt;', bytes: 700000, number: 1 },
        { id: '  &lt;seg&#39;2@example.invalid&gt;  ', bytes: 700000, number: 2 },
        { id: 'seg3@example.invalid', bytes: 300000, number: 3 },
      ],
      poster: 'User <u@example.invalid>',
    },
  ], { oneLine: true });

  const out = cleanNzb(oddNzb, { title: "It's.A&B.2026" });
  assert.equal(out.nzb.includes('newz[NZB].nfo'), false);
  assert.ok(out.nzb.includes('It&#39;s.A&amp;B.2026.mkv'));
  assert.ok(out.nzb.startsWith('<?xml version="1.0" encoding="UTF-8"?><nzb'));
  assert.deepEqual(out.pieces, [
    'seg&1@example.invalid',
    "seg'2@example.invalid",
    'seg3@example.invalid',
  ]);

  // Single-quoted subject attribute with raw double quotes inside (extensionless rewrite + noise strip on one line).
  const singleQuoted = buildNzb([
    { subject: 'One.Line-AsRequested [1/2] "6WMC.mkv" yEnc (1/3)', quote: "'", segments: makeSegs('sq', 3) },
    { subject: '"One.Line.par2" yEnc (1/1)', quote: "'", segments: makeSegs('sp', 1, 1000) },
  ], { oneLine: true });
  const outSq = cleanNzb(singleQuoted, { title: 'One.Line-AsRequested' });
  assert.ok(outSq.nzb.includes(`subject='One.Line-AsRequested [1/2] "One.Line-AsRequested.mkv" yEnc (1/3)'`), outSq.nzb);
  assert.equal(outSq.nzb.includes('One.Line.par2'), false);
});

test('20 MB NZB cleans accurately and scales linearly with size', () => {
  const makeBigNzb = (volumes: number) => {
    const segLine = (v: number, s: number) =>
      `      <segment bytes="739600" number="${s}">v${v}s${s}.abcdef0123456789abcdef0123456789@example.invalid</segment>\n`;
    const chunks: string[] = [
      '<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n',
      '  <file poster="p@example.invalid" date="1700000000" subject="&quot;Big.2026.par2&quot; yEnc (1/1)"><groups><group>a.b.x</group></groups><segments>\n' +
      '      <segment bytes="50000" number="1">par2.0001@example.invalid</segment>\n' +
      '  </segments></file>\n',
    ];
    for (let v = 1; v <= volumes; v++) {
      const num = String(v).padStart(3, '0');
      chunks.push(`  <file poster="p@example.invalid" date="1700000000" subject="&quot;Big.2026.part${num}.rar&quot; yEnc (1/1000)"><groups><group>a.b.x</group></groups><segments>\n`);
      for (let s = 1; s <= 1000; s++) chunks.push(segLine(v, s));
      chunks.push('  </segments></file>\n');
    }
    chunks.push('</nzb>\n');
    return chunks.join('');
  };

  const smallNzb = makeBigNzb(50);  // ~5 MB
  const bigNzb = makeBigNzb(200);   // ~21 MB (4x size)
  assert.ok(bigNzb.length >= 20 * 1024 * 1024, `expected >= 20 MB, got ${(bigNzb.length / 1024 / 1024).toFixed(2)} MB`);

  // Warm up V8 JIT on a small NZB first.
  cleanNzb(buildNzb([{ subject: '&quot;Warm.mkv&quot; yEnc (1/2)', segments: makeSegs('w', 2) }]), { title: 'Warm' });

  const tSmall0 = performance.now();
  const outSmall = cleanNzb(smallNzb, { title: 'Big.2026' });
  const smallMs = performance.now() - tSmall0;

  const tBig0 = performance.now();
  const outBig = cleanNzb(bigNzb, { title: 'Big.2026' });
  const bigMs = performance.now() - tBig0;

  assert.equal(outSmall.pieces.length, 50_000);
  assert.equal(outBig.pieces.length, 200_000);
  assert.equal(outBig.firstPieces.length, 202); // 200 volume firsts + part 1's 2nd + part 200's last
  assert.equal(outBig.nzb.includes('Big.2026.par2'), false);
  // 4x size must stay far below quadratic (16x) and well within a generous CI ceiling.
  assert.ok(bigMs < 5000, `20 MB NZB took ${bigMs.toFixed(1)} ms (5 MB took ${smallMs.toFixed(1)} ms)`);
  assert.ok(bigMs < Math.max(smallMs * 10, 500), `non-linear scaling: 5 MB=${smallMs.toFixed(1)} ms, 20 MB=${bigMs.toFixed(1)} ms`);
});

// --- Tags that never end, or end far away ---

const MANY = 20_000;
/** Of the processor's own time, so a busy machine fails nothing: read once, each takes well under half a second. */
const LIMIT_MS = 1500;
const BROKEN_TAGS: [what: string, nzb: string][] = [
  ['files that never close', '<file subject="a.mkv">'.repeat(MANY)],
  ['files that never close, a comment in each', '<file subject="a.mkv"><!-- c -->'.repeat(MANY)],
  ['files and articles closed in upper case', '<file subject="a.mkv"><segment number="1">x</SEGMENT></FILE>'.repeat(MANY)],
  ['one file, its articles closed in upper case', `<file subject="a.mkv">${'<segment number="1">x</SEGMENT>'.repeat(MANY)}</file>`],
  ['files with no article', '<file subject="a.mkv"><groups></groups></file>'.repeat(MANY)],
  ['files whose article never closes', '<file subject="a.mkv"><segment number="1">x</file>'.repeat(MANY)],
  ['files whose article tag never ends', '<file subject="a.mkv"><segment number="1</file>'.repeat(MANY)],
  ['files with CDATA that never ends, behind a comment opened in a quote', '<file subject="a.mkv"><segment a="<!--">x</segment><![CDATA[ --></file>'.repeat(3 * MANY)],
  ['small numbered sets beside a film', `<file subject="&quot;film.mkv&quot;"><segment bytes="9999999" number="1">f</segment></file>${
    Array.from({ length: MANY }, (_, i) => `<file subject="&quot;s${i >> 1}.${(i % 2) + 1}&quot;"><segment bytes="1" number="1">s${i}</segment></file>`).join('')}`],
];
// The NZB is cleaned as the stream list opens, so its tags are read once, however they are written.
for (const [what, files] of BROKEN_TAGS) {
  test(`the cleanup reads an NZB of thousands of tags at once: ${what}`, () => {
    const start = process.cpuUsage();
    cleanNzb(`<nzb>${files}</nzb>`, { title: 'Film' });
    const ms = process.cpuUsage(start).user / 1000;
    assert.ok(ms < LIMIT_MS, `it took ${Math.round(ms)} ms, over ${LIMIT_MS}`);
  });
}

test('tags in upper case, with no article or cut off are read as before', () => {
  const pieces = (files: string) => cleanNzb(`<nzb>${files}</nzb>`, { title: 'Film' }).pieces;
  const good = '<file subject="b.mkv"><segment bytes="9" number="1">b1</segment></file>';
  assert.deepEqual(pieces(`<FILE subject="a.mkv"><SEGMENT number="2">a2</SEGMENT><segment number="1">a1</segment ></FILE>`), ['a1', 'a2']);
  assert.deepEqual(pieces(`<file subject="a.mkv"></file>${good}`), ['b1']);
  assert.deepEqual(pieces(`<file subject="a.mkv"><segment number="1">a1</file>${good}`), ['b1']);
  assert.deepEqual(pieces(`<file subject="a.mkv"><!-- </file> --><segment number="1">a1</segment></file>${good}`), ['a1', 'b1']);
  assert.deepEqual(pieces(`${good}<file subject="a.mkv"><segment number="1">a1</segment>`), ['b1'], 'a file that never closes is none');
});

test('a slash or a > in odd places of a file tag is passed over, and its subject still read', () => {
  for (const tag of ['<file / subject="b.mkv">', '<file poster=a/b subject="b.mkv">', '<file a">" subject="b.mkv">', '<file //a=/ subject="b.mkv">']) {
    const { pieces, firstPieces } = cleanNzb(`<nzb>${tag}<segment bytes="9" number="1">b1</segment></file></nzb>`, { title: 'Film' });
    assert.deepEqual([pieces, firstPieces], [['b1'], ['b1']], tag);
  }
});

// --- Duplicate <segment number="..."> deduplication ---

test('scrubbed X-Men fixture: cleanNzb and stripDuplicateSegments drop repeated positive segment numbers', () => {
  const xmen = readFileSync(
    new URL('../fixtures/nzbs/segments-listed-twice-framestor.nzb', import.meta.url),
    'utf8',
  );
  const singlePosting = xmen
    .split('\n')
    .filter(line => !line.includes('.2@fixture'))
    .join('\n');

  const out = cleanNzb(xmen, { title: 'X-Men.Days.of.Future.Past.2014.UHD.BluRay.2160p.DTS-HD.MA.7.1.HEVC.REMUX-FraMeSToR' });
  const singleOut = cleanNzb(singlePosting, { title: 'X-Men.Days.of.Future.Past.2014.UHD.BluRay.2160p.DTS-HD.MA.7.1.HEVC.REMUX-FraMeSToR' });

  // Both .par2 files (including file 1, which also had duplicate segments) are stripped cleanly.
  assert.equal(out.nzb.includes('.par2'), false);
  // No second-posting duplicate segments remain in the cleaned XML, and no blank lines were introduced.
  assert.equal(out.nzb.includes('.2@fixture'), false);
  assert.equal(out.nzb.includes('\n\n  <segment'), false);
  assert.ok(out.nzb.includes('<!-- generated by newznab 0.2.3p -->'));
  assert.equal(out.nzb, singleOut.nzb);

  // Pieces, firstPieces, extras, and nameTag all match the single-posting copy.
  assert.equal(out.pieces.length, 15);
  assert.ok(out.pieces.every(id => !id.includes('.2@fixture')));
  assert.deepEqual(out.pieces, singleOut.pieces);
  assert.deepEqual(out.firstPieces, [
    'f2-1@fixture',
    'f2-2@fixture',
    'f3-1@fixture',
    'f4-1@fixture',
    'f4-261@fixture',
  ]);
  assert.deepEqual(out.extras, []);
  assert.equal(out.nameTag, singleOut.nameTag);

  // Pure helper removes all 11 duplicate segments (1 in .par2 + 5 in part001 + 5 in part002) while leaving .par2 files intact.
  const deduped = stripDuplicateSegments(xmen);
  assert.equal(deduped.removed, 11);
  assert.equal(deduped.nzb, singlePosting);
  assert.ok(deduped.nzb.includes('.par2'));
});

test('deduplication handles interleaved, non-interleaved, out-of-order, one-line, and stripped noise files with duplicates', () => {
  // Interleaved (1a, 1b, 2a, 2b) + stripped noise (.par2, .nfo, sample) that also contain duplicate segments.
  const interleaved = buildNzb([
    {
      subject: '&quot;Noise.par2&quot; yEnc (1/2)',
      segments: [
        { id: 'par-1a@x', bytes: 1000, number: 1 },
        { id: 'par-1b@x', bytes: 1000, number: 1 },
      ],
    },
    {
      subject: '&quot;Noise.nfo&quot; yEnc (1/1)',
      segments: [
        { id: 'nfo-1a@x', bytes: 500, number: 1 },
        { id: 'nfo-1b@x', bytes: 500, number: 1 },
      ],
    },
    {
      // Repeated segment 1 many times must not inflate sample totalBytes to look like the main film.
      subject: '&quot;Movie-sample.mkv&quot; yEnc (1/1)',
      segments: Array.from({ length: 10 }, (_, i) => ({ id: `smp-1-${i}@x`, bytes: 700000, number: 1 })),
    },
    {
      subject: '&quot;Movie.2026.mkv&quot; yEnc (1/3)',
      segments: [
        { id: 'm-1a@x', bytes: 700000, number: 1 },
        { id: 'm-1b@x', bytes: 700001, number: 1 },
        { id: 'm-2a@x', bytes: 700000, number: 2 },
        { id: 'm-2b@x', bytes: 700001, number: 2 },
        { id: 'm-3a@x', bytes: 300000, number: 3 },
        { id: 'm-3b@x', bytes: 300001, number: 3 },
      ],
    },
  ]);

  const outInter = cleanNzb(interleaved, { title: 'Movie.2026' });
  assert.equal(outInter.nzb.includes('Noise.par2'), false);
  assert.equal(outInter.nzb.includes('Noise.nfo'), false);
  assert.equal(outInter.nzb.includes('Movie-sample.mkv'), false);
  assert.equal(outInter.nzb.includes('m-1b@x'), false);
  assert.equal(outInter.nzb.includes('m-2b@x'), false);
  assert.equal(outInter.nzb.includes('m-3b@x'), false);
  assert.deepEqual(outInter.pieces, ['m-1a@x', 'm-2a@x', 'm-3a@x']);
  assert.deepEqual(outInter.firstPieces, ['m-1a@x', 'm-2a@x', 'm-3a@x']);
  assert.deepEqual(outInter.extras, []);

  // Non-interleaved (1a, 2a, 3a, 1b, 2b, 3b) on a single line.
  const nonInterleaved = buildNzb([
    {
      subject: '&quot;Movie.2026.mkv&quot; yEnc (1/3)',
      segments: [
        { id: 'm-1a@x', bytes: 700000, number: 1 },
        { id: 'm-2a@x', bytes: 700000, number: 2 },
        { id: 'm-3a@x', bytes: 300000, number: 3 },
        { id: 'm-1b@x', bytes: 700001, number: 1 },
        { id: 'm-2b@x', bytes: 700001, number: 2 },
        { id: 'm-3b@x', bytes: 300001, number: 3 },
      ],
    },
  ], { oneLine: true });

  const outNonInter = cleanNzb(nonInterleaved, { title: 'Movie.2026' });
  assert.deepEqual(outNonInter.pieces, ['m-1a@x', 'm-2a@x', 'm-3a@x']);
  assert.equal(outNonInter.nzb.includes('m-1b@x'), false);
  assert.equal(outNonInter.nzb.includes('m-2b@x'), false);
  assert.equal(outNonInter.nzb.includes('m-3b@x'), false);
  assert.ok(outNonInter.nzb.includes('<segment bytes="300000" number="3">m-3a@x</segment></segments>'));

  // Out-of-order XML with run 1 missing segment 2, filled by run 2: keeps first occurrence per number in document order.
  const partialRun1 = buildNzb([
    {
      subject: '&quot;Movie.2026.mkv&quot; yEnc (1/3)',
      segments: [
        { id: 'm-3a@x', bytes: 300000, number: 3 },
        { id: 'm-1a@x', bytes: 700000, number: 1 },
        { id: 'm-3b@x', bytes: 300001, number: 3 },
        { id: 'm-2b@x', bytes: 700001, number: 2 },
        { id: 'm-1b@x', bytes: 700001, number: 1 },
      ],
    },
  ]);

  const outPartial = cleanNzb(partialRun1, { title: 'Movie.2026' });
  assert.deepEqual(outPartial.pieces, ['m-1a@x', 'm-2b@x', 'm-3a@x']);
  assert.equal(outPartial.nzb.includes('m-1b@x'), false);
  assert.equal(outPartial.nzb.includes('m-3b@x'), false);
  assert.ok(outPartial.nzb.includes('m-2b@x'));
});

test('segments with missing, 0, or negative number are left untouched, and clean single-posting NZBs stay byte-for-byte identical', () => {
  const nonPositiveOnly =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n' +
    '  <file poster="p@x" date="1" subject="&quot;Odd.mkv&quot; yEnc (1/6)">\n' +
    '    <groups><group>alt.binaries.example</group></groups>\n' +
    '    <segments>\n' +
    '      <segment bytes="700000" number="0">z1@x</segment>\n' +
    '      <segment bytes="700000" number="0">z2@x</segment>\n' +
    '      <segment bytes="700000">m1@x</segment>\n' +
    '      <segment bytes="700000">m2@x</segment>\n' +
    '      <segment bytes="700000" number="-1">n1@x</segment>\n' +
    '      <segment bytes="700000" number="-1">n2@x</segment>\n' +
    '    </segments>\n' +
    '  </file>\n' +
    '</nzb>\n';

  const outNonPos = cleanNzb(nonPositiveOnly, { title: 'Odd' });
  assert.equal(outNonPos.nzb, nonPositiveOnly);
  assert.deepEqual(outNonPos.pieces, ['n1@x', 'n2@x', 'z1@x', 'z2@x', 'm1@x', 'm2@x']);

  const dedupNonPos = stripDuplicateSegments(nonPositiveOnly);
  assert.equal(dedupNonPos.removed, 0);
  assert.equal(dedupNonPos.nzb, nonPositiveOnly);

  // Mix of <= 0 / missing numbers and repeated positive numbers: only repeated positive numbers are removed.
  const mixed =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n' +
    '  <file poster="p@x" date="1" subject="&quot;Mixed.mkv&quot; yEnc (1/4)">\n' +
    '    <groups><group>alt.binaries.example</group></groups>\n' +
    '    <segments>\n' +
    '      <segment bytes="700000" number="0">z1@x</segment>\n' +
    '      <segment bytes="700000" number="0">z2@x</segment>\n' +
    '      <segment bytes="700000">m1@x</segment>\n' +
    '      <segment bytes="700000" number="-2">n1@x</segment>\n' +
    '      <segment bytes="700000" number="-2">n2@x</segment>\n' +
    '      <segment bytes="700000" number="1">p1a@x</segment>\n' +
    '      <segment bytes="700000" number="1">p1b@x</segment>\n' +
    '    </segments>\n' +
    '  </file>\n' +
    '</nzb>\n';

  const outMixed = cleanNzb(mixed, { title: 'Mixed' });
  assert.ok(outMixed.nzb.includes('z1@x'));
  assert.ok(outMixed.nzb.includes('z2@x'));
  assert.ok(outMixed.nzb.includes('m1@x'));
  assert.ok(outMixed.nzb.includes('n1@x'));
  assert.ok(outMixed.nzb.includes('n2@x'));
  assert.ok(outMixed.nzb.includes('p1a@x'));
  assert.equal(outMixed.nzb.includes('p1b@x'), false);
  assert.deepEqual(outMixed.pieces, ['n1@x', 'n2@x', 'z1@x', 'z2@x', 'm1@x', 'p1a@x']);

  // Single-posting NZB stays byte-for-byte identical under stripDuplicateSegments.
  const cleanSingle = buildNzb([
    { subject: '&quot;Single.mkv&quot; yEnc (1/3)', segments: makeSegs('s', 3) },
  ]);
  const dedupSingle = stripDuplicateSegments(cleanSingle);
  assert.equal(dedupSingle.removed, 0);
  assert.equal(dedupSingle.nzb, cleanSingle);
});

test('malformed empty or self-closing segment tags do not shadow a following valid segment of the same number', () => {
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n' +
    '  <file poster="p@x" date="1" subject="&quot;Malformed.mkv&quot; yEnc (1/2)">\n' +
    '    <groups><group>alt.binaries.example</group></groups>\n' +
    '    <segments>\n' +
    '      <segment bytes="700000" number="1"/>\n' +
    '      <segment bytes="700000" number="1">real-1@x</segment>\n' +
    '      <segment bytes="700000" number="1">dup-1@x</segment>\n' +
    '      <segment bytes="700000" number="2"></segment>\n' +
    '      <segment bytes="700000" number="2">real-2@x</segment>\n' +
    '      <segment bytes="700000" number="2">dup-2@x</segment>\n' +
    '    </segments>\n' +
    '  </file>\n' +
    '</nzb>\n';

  const out = cleanNzb(xml, { title: 'Malformed' });
  assert.deepEqual(out.pieces, ['real-1@x', 'real-2@x']);
  assert.ok(out.nzb.includes('real-1@x'));
  assert.ok(out.nzb.includes('real-2@x'));
  assert.equal(out.nzb.includes('dup-1@x'), false);
  assert.equal(out.nzb.includes('dup-2@x'), false);

  const stripped = stripDuplicateSegments(xml);
  assert.equal(stripped.removed, 2);
  assert.ok(stripped.nzb.includes('real-1@x'));
  assert.ok(stripped.nzb.includes('real-2@x'));
  assert.equal(stripped.nzb.includes('dup-1@x'), false);
  assert.equal(stripped.nzb.includes('dup-2@x'), false);
});
