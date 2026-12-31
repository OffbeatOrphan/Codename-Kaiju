// Yamata Reactor ('kaiju') real-binary Parity Suite:
// Drives the real compiled Rust `kaiju-distributor` binary over Unix `control.sock`, backed by a
// loopback fake NNTP provider and Codename: Kaiju's real Express play routes (/play/stream -> 302 -> /play/v).
// Covers plain video, .001 splits, RAR4 multi-volume, RAR5 & scrambled RAR5 (obfuscated filenames),
// 7z & multi-volume .7z.001, AES-128/AES-256 encrypted RAR4/RAR5/7z (data + encrypted headers),
// restart catalog persistence, and what a player gets when a Source is dead or its indexer is down.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/integration/parity/kaiju-archives.mjs
import { after, before, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { isolateConfigDir, createKaijuReactorWorld } from './kaiju-reactor-world.mjs';
import {
  buildRar4Volumes,
  buildRar5Volumes,
  buildSevenZip,
  buildSplitParts,
  fixtureBytes,
  makeFilm,
  postNzb,
} from './archive-builder.mjs';
import { assertBytes } from './bytes.mjs';
import { mkvHead } from './fake-video.mjs';

const configIsolation = isolateConfigDir('ck-parity-archives-');

const { isSourceFailure } = await import('../../../src/backends/types.ts');

const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);

const EXPECTED_FILM_LENGTH_MKV = mkvHead(7290);
const EXPECTED_PARITY_ENC_MKV = mkvHead(5400);

let world;

before(async () => {
  world = await createKaijuReactorWorld();
});

after(async () => {
  await world?.close();
  configIsolation.restore();
});

/** Verify full GET (200), multiple Range 206 slices, bad Range fallback (200), and HEAD against `expected`. */
async function assertStreamParity(url, expected, label, ranges) {
  const full = await world.play(url);
  assert.equal(full.status, 200, `${label}: full GET should return 200`);
  assertBytes(full.body, expected, `${label}: full GET bytes`);

  for (const [start, end] of ranges) {
    const r = await world.play(url, { range: `bytes=${start}-${end}` });
    assert.equal(r.status, 206, `${label}: range ${start}-${end} should return 206`);
    assert.equal(r.headers.get('content-range'), `bytes ${start}-${end}/${expected.length}`, `${label}: Content-Range`);
    assertBytes(r.body, expected.subarray(start, end + 1), `${label}: range ${start}-${end} bytes`);
  }

  const badRange = await world.play(url, { range: `bytes=${expected.length + 500}-` });
  assert.equal(badRange.status, 200, `${label}: out-of-bounds range must fall back to 200 full file, never 416`);
  assertBytes(badRange.body, expected, `${label}: out-of-bounds range fallback bytes`);

  const head = await world.play(url, { method: 'HEAD' });
  assert.equal(head.status, 200, `${label}: HEAD should return 200`);
  assert.equal(head.headers.get('content-length'), String(expected.length), `${label}: HEAD Content-Length`);
  assert.equal(head.body.length, 0, `${label}: HEAD body must be empty`);
}

test('plain multi-segment video: full GET, cross-segment Range 206, bad Range fallback, duration, and catalog restart persistence', async () => {
  const film = makeFilm(101, 14_500, 5400);
  const title = 'Parity.Plain.Film.2026.2160p.WEB-DL.H265';
  const xml = postNzb({
    news: world.news,
    tag: 'plain-film',
    files: [{ name: `${title}.mkv`, data: film }],
    partSize: 1000,
  });
  const nzbUrl = world.addNzb('plain-film', xml);
  const url = world.movieUrl(nzbUrl, title);

  await assertStreamParity(url, film, 'plain-mkv', [
    [0, 0],
    [950, 2250],
    [film.length - 1500, film.length - 1],
  ]);

  // Verify catalog lookup and duration from Reactor directly
  const checked = await world.reactor.check({ nzbUrl, title });
  assert.equal(checked.inArchive, false);
  assert.equal(checked.name, `${title}.mkv`);
  assert.ok(checked.durationSec && Math.abs(checked.durationSec - 5400) < 2, `expected ~5400s, got ${checked.durationSec}`);

  // Restart the real Rust binary over the same -data/-cache dirs: catalog survives and streams without re-preparing
  await world.restartReactor();
  world.clearMemory();
  const hit = await world.reactor.findPrepared({ nzbUrl, title });
  assert.ok(hit, 'catalog entry should survive Reactor restart');
  assert.equal(hit.videoSize, film.length);
  const afterRestart = await world.play(url, { range: 'bytes=1024-3071' });
  assert.equal(afterRestart.status, 206);
  assertBytes(afterRestart.body, film.subarray(1024, 3072), 'post-restart Range 206 bytes');
});

test('.001 split video files: full GET and cross-part Range 206', async () => {
  const film = makeFilm(202, 13_200, 4800);
  const title = 'Parity.Split.ZeroZeroOne.2026.1080p.WEB-DL';
  const parts = buildSplitParts(`${title}.mkv`, film, 3500);
  assert.equal(parts.length, 4);
  const xml = postNzb({ news: world.news, tag: 'split-001', files: parts, partSize: 1000 });
  const nzbUrl = world.addNzb('split-001', xml);
  const url = world.movieUrl(nzbUrl, title);

  await assertStreamParity(url, film, 'split-001', [
    [0, 127],
    [3400, 7100], // crosses .001 -> .002 -> .003
    [10_400, film.length - 1],
  ]);
});

test('RAR4 stored multi-volume: synthetic volumes and real RAR 6.24 fixture', async () => {
  // 1. Synthetic multi-volume stored RAR4 with known MKV payload
  const film = makeFilm(303, 12_800, 5100);
  const title = 'Parity.Rar4.Stored.2026.1080p.BluRay';
  const vols = buildRar4Volumes({ baseName: 'parity-rar4', name: `${title}.mkv`, data: film, volumeSize: 3200 });
  assert.equal(vols.length, 4);
  const xml = postNzb({ news: world.news, tag: 'rar4-synth', files: vols, partSize: 1000 });
  const nzbUrl = world.addNzb('rar4-synth', xml);
  await assertStreamParity(world.movieUrl(nzbUrl, title), film, 'rar4-synth', [
    [0, 63],
    [3100, 6500], // spans .rar -> .r00 -> .r01
    [9500, film.length - 1],
  ]);

  // 2. Real RAR 6.24 multi-volume fixture (rar4-stored.rar + .r00 + .r01 + .r02)
  const realTitle = 'Parity.Rar4.RealFixture.2026.1080p';
  const realFiles = ['rar4-stored.rar', 'rar4-stored.r00', 'rar4-stored.r01', 'rar4-stored.r02'].map(name => ({
    name,
    data: fixtureBytes(name),
  }));
  const realXml = postNzb({ news: world.news, tag: 'rar4-real', files: realFiles, partSize: 600 });
  const realUrl = world.movieUrl(world.addNzb('rar4-real', realXml), realTitle);
  const full = await world.play(realUrl);
  assert.equal(full.status, 200);
  assert.equal(full.body.length, 3000, 'real RAR4 fixture Movie.mkv is 3000 bytes');
  const slice = await world.play(realUrl, { range: 'bytes=900-2100' });
  assert.equal(slice.status, 206);
  assertBytes(slice.body, full.body.subarray(900, 2101), 'real RAR4 fixture cross-volume range');
});

test('RAR5 stored multi-volume and scrambled RAR5 (obfuscated filenames, shuffled volumes)', async () => {
  // 1. Real RAR 7.23 multi-volume fixture (film-length.part1..2.rar) with exact mkvHead(7290)
  const realTitle = 'Film.2026.1080p.BluRay.H264-GRP';
  const filmLenFiles = ['film-length.part1.rar', 'film-length.part2.rar'].map(name => ({
    name,
    data: fixtureBytes(name),
  }));
  const filmLenNzb = world.addNzb('rar5-filmlen', postNzb({ news: world.news, tag: 'rar5-filmlen', files: filmLenFiles, partSize: 800 }));
  await assertStreamParity(world.movieUrl(filmLenNzb, realTitle), EXPECTED_FILM_LENGTH_MKV, 'rar5-real-filmlen', [
    [0, 31],
    [1500, EXPECTED_FILM_LENGTH_MKV.length - 1],
  ]);
  const info = await world.reactor.check({ nzbUrl: filmLenNzb, title: realTitle });
  assert.equal(info.inArchive, true);
  assert.ok(info.durationSec && Math.abs(info.durationSec - 7290) < 2, `expected ~7290s, got ${info.durationSec}`);

  // 2. Scrambled 5-volume RAR5 with obfuscated hex filenames (.10..14) in shuffled volume order + .nfo/.par2
  const scrambledFilm = makeFilm(404, 15_000, 6000);
  const scrambledTitle = 'Parity.Scrambled.Rar5.2026.2160p.WEB-DL';
  const scrambledVols = buildRar5Volumes({
    baseName: '9f3c1a7e5b2d4c6e8a0b',
    name: `${scrambledTitle}.mkv`,
    data: scrambledFilm,
    volumeSize: 3100,
    scramble: true,
    seed: 17,
  });
  const scrambledFiles = [
    { name: '9f3c1a7e5b2d4c6e8a0b.nfo', data: Buffer.from('parity release nfo') },
    ...scrambledVols,
    { name: '9f3c1a7e5b2d4c6e8a0b.par2', data: Buffer.alloc(128, 0x50) },
  ];
  const scrambledNzb = world.addNzb('rar5-scrambled', postNzb({ news: world.news, tag: 'rar5-scrambled', files: scrambledFiles, partSize: 1000 }));
  await assertStreamParity(world.movieUrl(scrambledNzb, scrambledTitle), scrambledFilm, 'rar5-scrambled', [
    [0, 63],
    [3000, 6300], // spans shuffled volumes
    [12_000, scrambledFilm.length - 1],
  ]);

  // 3. Real RAR 7.23 multi-volume fixture (rar5-stored.part1..4.rar) obfuscated & shuffled as .20..23
  const obfOrder = [2, 0, 3, 1];
  const obfFiles = obfOrder.map((v, i) => ({
    name: `a1b2c3d4e5f60718.${20 + i}`,
    data: fixtureBytes(`rar5-stored.part${v + 1}.rar`),
  }));
  const obfNzb = world.addNzb('rar5-real-scrambled', postNzb({ news: world.news, tag: 'rar5-real-scrambled', files: obfFiles, partSize: 600 }));
  const obfFull = await world.play(world.movieUrl(obfNzb, 'Parity.Real.Scrambled.Rar5.2026'));
  assert.equal(obfFull.status, 200);
  assert.equal(obfFull.body.length, 3000);
  const obfRange = await world.play(world.movieUrl(obfNzb, 'Parity.Real.Scrambled.Rar5.2026'), { range: 'bytes=800-2200' });
  assert.equal(obfRange.status, 206);
  assertBytes(obfRange.body, obfFull.body.subarray(800, 2201), 'real scrambled RAR5 cross-volume range');
});

test('7z stored single-volume and multi-volume .7z.001', async () => {
  // 1. Real 7-Zip single-volume fixture (film-length.7z) with exact mkvHead(7290)
  const real7zNzb = world.addNzb('7z-filmlen', postNzb({
    news: world.news,
    tag: '7z-filmlen',
    files: [{ name: 'film-length.7z', data: fixtureBytes('film-length.7z') }],
    partSize: 900,
  }));
  await assertStreamParity(world.movieUrl(real7zNzb, 'Film.2026.7z.1080p'), EXPECTED_FILM_LENGTH_MKV, '7z-real-filmlen', [
    [0, 63],
    [1000, EXPECTED_FILM_LENGTH_MKV.length - 1],
  ]);

  // 2. Real 7-Zip multi-volume .7z.001..004 fixture (stored-split.7z.001..004)
  const splitFixtureFiles = [1, 2, 3, 4].map(n => ({
    name: `stored-split.7z.00${n}`,
    data: fixtureBytes(`stored-split.7z.00${n}`),
  }));
  const splitFixtureUrl = world.movieUrl(
    world.addNzb('7z-real-split', postNzb({ news: world.news, tag: '7z-real-split', files: splitFixtureFiles, partSize: 500 })),
    'Parity.7z.RealSplit.2026',
  );
  const splitFull = await world.play(splitFixtureUrl);
  assert.equal(splitFull.status, 200);
  assert.equal(splitFull.body.length, 3000);
  const splitRange = await world.play(splitFixtureUrl, { range: 'bytes=900-2150' });
  assert.equal(splitRange.status, 206);
  assertBytes(splitRange.body, splitFull.body.subarray(900, 2151), 'real split 7z range');

  // 3. Synthetic multi-volume .7z.001..004 with large MKV spanning 4 volumes
  const film = makeFilm(505, 13_500, 5400);
  const title = 'Parity.7z.Split.Synth.2026.1080p';
  const parts = buildSevenZip({
    baseName: 'parity-synth',
    entries: [{ name: `${title}.mkv`, data: film }],
    volumeSize: 3600,
  });
  assert.equal(parts.length, 4);
  const synthNzb = world.addNzb('7z-synth-split', postNzb({ news: world.news, tag: '7z-synth-split', files: parts, partSize: 1000 }));
  await assertStreamParity(world.movieUrl(synthNzb, title), film, '7z-synth-split', [
    [0, 31],
    [3500, 7400], // crosses .7z.001 -> .7z.002 -> .7z.003
    [10_800, film.length - 1],
  ]);
});

test('AES-128 encrypted RAR4 (single & multi-volume, meta password & {{title}} password, wrong password rejected)', async () => {
  // 1. Single-volume AES-128 RAR4 with NZB <meta type="password">
  const singleXml = postNzb({
    news: world.news,
    tag: 'rar4-enc-single',
    files: [{ name: 'parity-rar4-aes128.rar', data: fixtureBytes('parity-rar4-aes128.rar') }],
    partSize: 900,
    password: 'secret',
  });
  const singleNzb = world.addNzb('rar4-enc-single', singleXml);
  await assertStreamParity(world.movieUrl(singleNzb, 'Parity.Rar4.Aes128.2026'), EXPECTED_PARITY_ENC_MKV, 'rar4-aes128-single', [
    [0, 15],
    [17, 1234], // non-16-byte-aligned AES-CBC range!
    [1800, EXPECTED_PARITY_ENC_MKV.length - 1],
  ]);

  // 2. Multi-volume AES-128 RAR4 with {{secret}} in release title (no NZB meta password)
  const splitFiles = ['parity-rar4-aes128-split.rar', 'parity-rar4-aes128-split.r00', 'parity-rar4-aes128-split.r01'].map(name => ({
    name,
    data: fixtureBytes(name),
  }));
  const splitNzb = world.addNzb('rar4-enc-split', postNzb({ news: world.news, tag: 'rar4-enc-split', files: splitFiles, partSize: 600 }));
  await assertStreamParity(
    world.movieUrl(splitNzb, 'Parity.Rar4.Aes128.Split.2026.{{secret}}'),
    EXPECTED_PARITY_ENC_MKV,
    'rar4-aes128-split',
    [[0, 31], [900, 1950]],
  );

  // 3. Wrong password is refused with 422 wrong_password (isBadSource=true)
  const wrongNzb = world.addNzb('rar4-enc-wrong', postNzb({
    news: world.news,
    tag: 'rar4-enc-wrong',
    files: [{ name: 'parity-rar4-aes128.rar', data: fixtureBytes('parity-rar4-aes128.rar') }],
    partSize: 900,
    password: 'wrong-password',
  }));
  await assert.rejects(
    () => world.reactor.prepare({ nzbUrl: wrongNzb, title: 'Parity.Rar4.WrongPass.2026' }),
    err => isSourceFailure(err) && err.reason === 'wrong_password',
  );
});

test('AES-256 encrypted RAR5 (multi-volume data-encrypted & encrypted headers, wrong password rejected)', async () => {
  // 1. Multi-volume AES-256 RAR5 (-psecret)
  const splitFiles = [1, 2, 3, 4].map(n => ({
    name: `parity-rar5-aes256.part${n}.rar`,
    data: fixtureBytes(`parity-rar5-aes256.part${n}.rar`),
  }));
  const splitNzb = world.addNzb('rar5-enc-split', postNzb({
    news: world.news,
    tag: 'rar5-enc-split',
    files: splitFiles,
    partSize: 600,
    password: 'secret',
  }));
  await assertStreamParity(world.movieUrl(splitNzb, 'Parity.Rar5.Aes256.Split.2026'), EXPECTED_PARITY_ENC_MKV, 'rar5-aes256-split', [
    [0, 19],
    [777, 1888], // non-block-aligned across RAR5 volumes
    [2000, EXPECTED_PARITY_ENC_MKV.length - 1],
  ]);

  // 2. Encrypted-header AES-256 RAR5 (-hpsecret)
  const hdrNzb = world.addNzb('rar5-enc-headers', postNzb({
    news: world.news,
    tag: 'rar5-enc-headers',
    files: [{ name: 'parity-rar5-aes256-headers.rar', data: fixtureBytes('parity-rar5-aes256-headers.rar') }],
    partSize: 900,
    password: 'secret',
  }));
  await assertStreamParity(world.movieUrl(hdrNzb, 'Parity.Rar5.Aes256.Headers.2026'), EXPECTED_PARITY_ENC_MKV, 'rar5-aes256-headers', [
    [0, 31],
    [513, 1777],
  ]);

  // 3. Wrong password rejected with wrong_password
  const wrongNzb = world.addNzb('rar5-enc-wrong', postNzb({
    news: world.news,
    tag: 'rar5-enc-wrong',
    files: [{ name: 'parity-rar5-aes256-headers.rar', data: fixtureBytes('parity-rar5-aes256-headers.rar') }],
    partSize: 900,
    password: 'nope',
  }));
  await assert.rejects(
    () => world.reactor.prepare({ nzbUrl: wrongNzb, title: 'Parity.Rar5.WrongPass.2026' }),
    err => isSourceFailure(err) && err.reason === 'wrong_password',
  );
});

test('AES-256 encrypted 7z (multi-volume .7z.001 & encrypted headers -mhe=on, wrong password rejected)', async () => {
  // 1. Multi-volume AES-256 7z (.7z.001..003)
  const splitFiles = [1, 2, 3].map(n => ({
    name: `parity-7z-aes256.7z.00${n}`,
    data: fixtureBytes(`parity-7z-aes256.7z.00${n}`),
  }));
  const splitNzb = world.addNzb('7z-enc-split', postNzb({
    news: world.news,
    tag: '7z-enc-split',
    files: splitFiles,
    partSize: 600,
    password: 'secret',
  }));
  await assertStreamParity(world.movieUrl(splitNzb, 'Parity.7z.Aes256.Split.2026'), EXPECTED_PARITY_ENC_MKV, '7z-aes256-split', [
    [0, 15],
    [777, 1999],
    [2000, EXPECTED_PARITY_ENC_MKV.length - 1],
  ]);

  // 2. Encrypted-header AES-256 7z (-mhe=on -psecret)
  const hdrNzb = world.addNzb('7z-enc-headers', postNzb({
    news: world.news,
    tag: '7z-enc-headers',
    files: [{ name: 'parity-7z-aes256-headers.7z', data: fixtureBytes('parity-7z-aes256-headers.7z') }],
    partSize: 900,
    password: 'secret',
  }));
  await assertStreamParity(world.movieUrl(hdrNzb, 'Parity.7z.Aes256.Headers.2026'), EXPECTED_PARITY_ENC_MKV, '7z-aes256-headers', [
    [0, 31],
    [333, 1777],
  ]);

  // 3. Wrong password rejected with wrong_password
  const wrongNzb = world.addNzb('7z-enc-wrong', postNzb({
    news: world.news,
    tag: '7z-enc-wrong',
    files: [{ name: 'parity-7z-aes256-headers.7z', data: fixtureBytes('parity-7z-aes256-headers.7z') }],
    partSize: 900,
    password: 'wrong',
  }));
  await assert.rejects(
    () => world.reactor.prepare({ nzbUrl: wrongNzb, title: 'Parity.7z.WrongPass.2026' }),
    err => isSourceFailure(err) && err.reason === 'wrong_password',
  );
});

test('a release named .mkv, a film beside a sample, a dead Source and an indexer that is down: the player gets the film or the failure video', async () => {
  const film = makeFilm(606, 6_000, 3600);
  const post = (tag, files, more = {}) => world.addNzb(tag, postNzb({ news: world.news, tag, files, partSize: 1000, ...more }));
  const assertFailureVideo = (r, label) => {
    assert.equal(r.status, 200, label);
    assert.equal(r.headers.get('content-type'), 'video/mp4', `${label}: the failure video`);
    assert.ok(r.body.length > film.length, `${label}: not the film`);
  };

  // 1. A release name that ends in a video extension plays, with Range and a Range past the end.
  const titleMkv = 'Codename.Kaiju.Parity.MkvName.2026.2160p.WEB-DL.H265-GRP.mkv';
  const good = post('parity-good', [{ name: titleMkv, data: film }]);
  await assertStreamParity(world.movieUrl(good, titleMkv), film, 'mkv-name', [[100, 499], [990, 1010]]);

  // 2. A sample listed before the film is never the film. (A film with "Sample" in its own name is told from one by its
  // size, which no synthetic film has: the program's own tests hold that rule.)
  const titled = 'Codename.Kaiju.Parity.Unabomber.2026.2160p.WEB-DL.H265';
  const beside = post('parity-sample', [{ name: 'A.Sample.mkv', data: makeFilm(607, 5_000, 60) }, { name: `${titled}.mkv`, data: film }]);
  const played = await world.play(world.movieUrl(beside, titled));
  assert.equal(played.status, 200, titled);
  assertBytes(played.body, film, 'the film, not its sample');

  // 3. A Source with none of its articles: the failure video.
  const dead = post('parity-dead', [{ name: 'Dead.Film.2026.mkv', data: film }], { omitArticles: new Set(['0:1', '0:2', '0:3', '0:4', '0:5', '0:6']) });
  assertFailureVideo(await world.play(world.movieUrl(dead, 'Dead.Film.2026')), 'dead Source');

  // 4. Indexer down (429, 503): the failure video, the Source not dead, and it plays once the indexer's rest is over and it answers again.
  const recoverUrl = world.movieUrl(post('parity-recover', [{ name: 'Recover.Film.2026.mkv', data: film }]), 'Recover.Film.2026');
  for (const status of [429, 503]) {
    world.setIndexerDown(status);
    try {
      assertFailureVideo(await world.play(recoverUrl), `indexer ${status}`);
    } finally {
      world.setIndexerDown(0);
    }
    await world.playsEnded();
    await world.noneRests(); // it rests after a refusal
  }
  const recovered = await world.play(recoverUrl);
  assert.equal(recovered.status, 200);
  assertBytes(recovered.body, film, 'plays after the indexer recovers');
});
