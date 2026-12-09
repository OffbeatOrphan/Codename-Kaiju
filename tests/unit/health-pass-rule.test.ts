// Codename: Kaiju's health check passes only what AltMount streams:
// plain video, stored RAR5 (in volume order, hash-named, or Scrambled, which
// Unscramble puts in order), a stored RAR4 set whose parts are properly named
// (`.partNN.rar`, or `.rar` + `.rNN`, or one `.rar`) and stored 7z. It
// blocks the rest before sampling a segment. Goes through the health-check pipeline the Play-time check calls
// (the only health check), on real archives
// (tests/fixtures/archives/make.sh); the Parity suite covers it end to end.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performHealthCheck } from '../../src/health/index.ts';
import { archiveFixture, nzbWithNews, type F } from './health-nzb.ts';

type Opts = { served?: boolean; password?: string; missing?: string[]; archiveInspection?: boolean };

/** Health-check one NZB. */
async function check(files: F[], { archiveInspection = true, ...opts }: Opts = {}) {
  const { url, provider, state } = await nzbWithNews([...files, ...side()], opts);
  const result = await performHealthCheck(url, [provider], 'test-agent', { archiveInspection, sampleCount: 3 });
  return { result, reads: state.reads, stats: state.stats };
}

const side = (): F[] => [{ name: 'Movie.nfo' }, { name: 'Movie.par2' }, { name: 'Movie.vol000+01.par2' }];
/** A fixture posted under `name`, cut into three articles. */
const fx = (fixture: string, name = fixture): F => ({ name, segs: 3, data: archiveFixture(fixture) });
const rar5Parts = [1, 2, 3, 4].map(i => `rar5-stored.part${i}.rar`);
const rar4Parts = ['rar4-stored.rar', 'rar4-stored.r00', 'rar4-stored.r01', 'rar4-stored.r02'];
/** The RAR4 set posted under `name(i)` for its volumes in order. */
const rar4As = (name: (i: number) => string): F[] => rar4Parts.map((p, i) => fx(p, name(i)));
/** Plain bytes of a video (a Matroska start, then filler): no archive. */
const plainVideo = Buffer.concat([Buffer.from('1a45dfa3a34286810142f7810142f2810442f381084282886d6174726f736b61', 'hex'), Buffer.alloc(3000, 0x42)]);
/** A video cut into plain pieces, `Movie.<ext>.001` ... `.003`, as HorribleSubs posts them. */
const plainPieces = (ext: string): F[] => [0, 1, 2].map(i => ({ name: `Movie.${ext}.00${i + 1}`, segs: 1, data: plainVideo.subarray(i * 1000, (i + 1) * 1000) }));
/** Number-named parts in an order that is not the volume order (a Scrambled set). */
const scrambled = (parts: string[]): F[] => [2, 0, 3, 1].map((v, i) => fx(parts[v], `Movie.${10 + i}`));

const verified: Array<[string, F[]]> = [
  ['a stored RAR5 set in volume order', rar5Parts.map(p => fx(p))],
  ['a hash-named stored RAR5 set', rar5Parts.map((p, i) => fx(p, `a1b2c3d4e5f60718aa${i}`))],
  ['a Scrambled stored RAR5 set', scrambled(rar5Parts)],
  ['a stored 7z', [fx('stored.7z')]],
  ['a stored 7z with a packed header', [fx('stored-packed-header.7z')]],
  ['a stored 7z split in volumes', [1, 2, 3, 4].map(i => fx(`stored-split.7z.00${i}`))],
  // AltMount v0.4.0 streamed a stored RAR4 set named either way (tried on a real one).
  ['a stored RAR4 set named old style (.rar, .r00 ...)', rar4Parts.map(p => fx(p))],
  ['a stored RAR4 set named .partNN.rar', rar4As(i => `Movie.part0${i + 1}.rar`)],
  ['a stored RAR4 set named .partN.rar', rar4As(i => `Movie.part${i + 1}.rar`)],
  ['a hash-named stored RAR4 set named .partNNN.rar', rar4As(i => `1696c6a0b9e3f2d4c5.part00${i + 1}.rar`)],
  ['a stored RAR4 archive in one .rar', [fx('rar4-stored-single.rar', 'Movie.rar')]],
  ['a stored RAR4 set named old style in capitals', rar4As(i => (i ? `MOVIE.R0${i - 1}` : 'MOVIE.RAR'))],
];

for (const [what, files] of verified) {
  test(`${what} is verified as a stored archive`, async () => {
    const { result, stats } = await check(files);
    assert.equal(result.status, 'verified_stored', result.message);
    assert.equal(result.playable, true);
    assert.equal(result.containerType, 'MKV');
    assert.ok(stats.length > 0, 'segments are sampled');
  });
}

test('a plain MKV is verified', async () => {
  const { result, stats } = await check([{ name: 'Movie.2160p.mkv', segs: 4, bytes: 700000 }]);
  assert.equal(result.status, 'verified');
  assert.equal(result.containerType, 'MKV');
  assert.equal(stats.length, 3, 'three segments are sampled');
});

const blocked: Array<[string, F[], string, Opts?]> = [
  ['a compressed 7z', [fx('compressed.7z')], 'Compressed archive'],
  ['a compressed RAR5', [fx('rar5-compressed.rar')], 'Compressed archive'],
  ['an encrypted 7z', [fx('encrypted.7z')], 'Encrypted archive (no password)'],
  ['an encrypted 7z with its password in the NZB', [fx('encrypted.7z')], 'Encrypted archive (password in NZB)', { password: 'secret' }],
  ['a 7z with encrypted names', [fx('encrypted-names.7z')], 'Encrypted archive (no password)'],
  ['an encrypted RAR5', [fx('rar5-encrypted.rar')], 'Encrypted archive (no password)'],
  ['an encrypted RAR5 with its password in the NZB', [fx('rar5-encrypted.rar')], 'Encrypted archive (password in NZB)', { password: 'secret' }],
  ['a RAR5 with encrypted names', [fx('rar5-encrypted-names.rar')], 'Encrypted archive (no password)'],
  ['a 7z holding an archive', [fx('nested.7z')], 'Nested archive'],
  ['a RAR5 holding an archive', [fx('rar5-nested.rar')], 'Nested archive'],
  ['a ZIP', [fx('stored.zip')], 'ZIP archive'],
  // A RAR4 set not properly named was not seen to play (AltMount refused a Scrambled one).
  ['a Scrambled RAR4 set', scrambled(rar4Parts), 'RAR4 archive'],
  ['a number-named RAR4 set in volume order', rar4As(i => `fe9ea9c0d1b2a3f4e5.${10 + i}`), 'RAR4 archive'],
  ['a hash-named RAR4 set with no .rar', rar4As(i => `a1b2c3d4e5f60718aa${i}`), 'RAR4 archive'],
  ['a RAR4 set whose first part is .rar and the others number-named', rar4As(i => (i ? `Movie.0${i}` : 'Movie.rar')), 'RAR4 archive'],
  ['RAR4 parts named .partNN.rar under two names', rar4As(i => `${i % 2 ? 'Other' : 'Movie'}.part0${i + 1}.rar`), 'RAR4 archive'],
  // A set past `.r99` goes on as `.s00`, `.s01` ...: no probe saw one play, so it is unproven and blocked.
  ['a RAR4 set named old style past .r99 (.s00)', rar4As(i => ['Movie.rar', 'Movie.r98', 'Movie.r99', 'Movie.s00'][i]), 'RAR4 archive'],
  ['RAR4 parts named .rar + .rNN under two names', rar4As(i => (i ? `Other.r0${i - 1}` : 'Movie.rar')), 'RAR4 archive'],
  ['an encrypted RAR4', [fx('rar4-encrypted.rar', 'Movie.rar')], 'Encrypted archive (no password)'],
  ['an encrypted RAR4 with its password in the NZB', [fx('rar4-encrypted.rar', 'Movie.rar')], 'Encrypted archive (password in NZB)', { password: 'secret' }],
  ['a compressed RAR4', [fx('rar4-compressed.rar', 'Movie.rar')], 'Compressed archive'],
  ['a video cut into plain .mkv pieces', plainPieces('mkv'), 'Video cut into plain pieces: AltMount refuses them'],
  ['a video cut into plain .mp4 pieces', plainPieces('mp4'), 'Video cut into plain pieces: AltMount refuses them'],
  ['a 7z set whose first part holds no archive', [1, 2].map(i => ({ name: `Movie.7z.00${i}`, segs: 1, data: plainVideo.subarray(0, 1000) })), 'Archive header unreadable'],
  ['a video cut into plain pieces whose first piece is missing', plainPieces('mkv'), 'Archive header unreadable', { missing: ['Movie.mkv.001'] }],
  ['an archive whose first part is missing', rar5Parts.map(p => fx(p)), 'Archive header unreadable', { missing: [rar5Parts[0]] }],
  ['an archive with no header it can read', [{ name: 'Movie.part1.rar', segs: 3, data: Buffer.alloc(3000, 0x41) }], 'Archive header unreadable'],
  ['a compressed 7z with archive inspection off', [fx('compressed.7z')], 'Compressed archive', { archiveInspection: false }],
];

for (const [what, files, message, opts] of blocked) {
  test(`${what} is blocked before sampling: ${message}`, async () => {
    const { result, stats } = await check(files, opts);
    assert.equal(result.status, 'blocked');
    assert.equal(result.message, message);
    assert.equal(result.playable, false);
    assert.deepEqual(stats, [], 'no segment is sampled');
  });
}

const byName: Array<[string, F[], string]> = [
  ['files with no video or archive name', [{ name: 'Movie.2160p.bin', segs: 4, bytes: 700000 }], 'No video or archive file named'],
  ['a bare disc image', [{ name: 'Movie.iso', segs: 4, bytes: 700000 }], 'Disc image'],
];

for (const [what, files, message] of byName) {
  test(`${what} is blocked on the names alone: ${message}`, async () => {
    const { result, reads, stats } = await check(files);
    assert.equal(result.status, 'blocked');
    assert.equal(result.message, message);
    assert.deepEqual(reads, [], 'no article body is read');
    assert.deepEqual(stats, [], 'no segment is sampled');
  });
}

test('a stored RAR5 set with a later part missing is still blocked by sampling', async () => {
  const { result } = await check(rar5Parts.map(p => fx(p)), { missing: [rar5Parts[2]] });
  assert.equal(result.status, 'blocked');
  assert.match(result.message, /^Missing \d+ of \d+ segments/);
});

test('a stored RAR5 set whose segments are listed out of order is verified (the header is read by segment number)', async () => {
  const { result } = await check(rar5Parts.map(p => ({ ...fx(p), reversed: true })));
  assert.equal(result.status, 'verified_stored', result.message);
});
