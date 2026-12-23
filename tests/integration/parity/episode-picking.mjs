// Safeguard 1 episode picking & extras filtering parity suite against the real compiled Rust
// Yamata Reactor binary (`kaiju-distributor`) over Unix `control.sock` + loopback fake NNTP.
// Covers:
//  - Standard SxxEyy (loose files, multi-volume RAR5 pack, multi-volume 7z pack)
//  - NxNN format (e.g. 2x05 / 02x05)
//  - No-E episode formats (S0407 -> S04E07, S01071 -> S01E71)
//  - Multi-episode ranges (S01E01-E02 double episode matches E01 & E02 vs S01E01-E10 compilation rejected for E03)
//  - episodeOnly pack miss (422 no_episode with isBadSource=true & episodeOnly=true; other episodes still play)
//  - Extras folder rejection (Extras/, Bonus/, Featurettes/, Trailers/, Deleted Scenes/)
//  - Anime creditless rejection (NCOP, NCED, Creditless)
//  - Unlabeled obfuscated single-episode passing (loose & inside archive)
// Run: timeout 120 node --import tsx --test --test-force-exit tests/integration/parity/episode-picking.mjs
import { after, before, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { isolateConfigDir, createKaijuReactorWorld } from './kaiju-reactor-world.mjs';
import {
  buildMultiFileRar5,
  buildSevenZip,
  fixtureBytes,
  makeFilm,
  postNzb,
} from './archive-builder.mjs';
import { IVY_PARTS } from './archive-releases.mjs';
import { assertBytes } from './bytes.mjs';

const configIsolation = isolateConfigDir('ck-parity-episodes-');

const { isSourceFailure } = await import('../../../src/backends/types.ts');
const { buildEpisodePattern } = await import('../../../src/play/utils.ts');

const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);

let world;

before(async () => {
  world = await createKaijuReactorWorld();
});

after(async () => {
  await world?.close();
  configIsolation.restore();
});

test('standard SxxEyy picking across loose pack, real multi-volume RAR5 pack, and real multi-volume 7z pack', async () => {
  // 1. Loose season pack: asks for S01E03, gets E03's exact bytes
  const e1 = makeFilm(701, 4500, 2700);
  const e2 = makeFilm(702, 4600, 2700);
  const e3 = makeFilm(703, 4700, 2700);
  const title = 'Parity.Show.S01.1080p.WEB-DL.H264';
  const looseNzb = world.addNzb('ep-sxxeyy-loose', postNzb({
    news: world.news,
    tag: 'ep-sxxeyy-loose',
    files: [
      { name: 'Parity.Show.S01E01.1080p.mkv', data: e1 },
      { name: 'Parity.Show.S01E02.1080p.mkv', data: e2 },
      { name: 'Parity.Show.S01E03.1080p.mkv', data: e3 },
    ],
    partSize: 1000,
  }));
  const rLoose = await world.play(world.seriesUrl(looseNzb, title, 1, 3, { pack: true, epcount: 3 }));
  assert.equal(rLoose.status, 200);
  assertBytes(rLoose.body, e3, 'loose pack should deliver S01E03');

  // 2. Real multi-volume RAR5 pack fixture (show-s01-pack.part1..7.rar -> S01E01 spans part1..part2)
  const rarPackFiles = [1, 2, 3, 4, 5, 6, 7].map(n => ({
    name: `show-s01-pack.part${n}.rar`,
    data: fixtureBytes(`show-s01-pack.part${n}.rar`),
  }));
  const rarPackNzb = world.addNzb('ep-sxxeyy-rar5', postNzb({ news: world.news, tag: 'ep-sxxeyy-rar5', files: rarPackFiles, partSize: 800 }));
  const rarE1 = await world.reactor.prepare({
    nzbUrl: rarPackNzb,
    title: 'Show.S01.2160p.WEB.H265-GRP',
    episodePattern: buildEpisodePattern(1, 1),
    isSeasonPack: true,
    episodesInSeason: 4,
  });
  assert.match(rarE1.offered[0], /S01E01/i, 'RAR5 pack should pick S01E01');
  assert.equal(rarE1.videoSize, 3000);

  // 3. Multi-file RAR5 pack with realistic >128 KiB trailing bytes: picks S01E02 cleanly and streams exact bytes
  const rEp1 = makeFilm(704, 10_000, 2700);
  const rEp2 = makeFilm(705, 140_000, 2700);
  const bigRarPack = buildMultiFileRar5('parity-season-pack.rar', [
    { name: 'Parity.RarPack.S01E01.1080p.mkv', data: rEp1 },
    { name: 'Parity.RarPack.S01E02.1080p.mkv', data: rEp2 },
  ]);
  const bigRarNzb = world.addNzb('ep-sxxeyy-rar5-e2', postNzb({ news: world.news, tag: 'ep-sxxeyy-rar5-e2', files: bigRarPack, partSize: 16_000 }));
  const rRarE2 = await world.play(world.seriesUrl(bigRarNzb, 'Parity.RarPack.S01.1080p', 1, 2, { pack: true, epcount: 2 }));
  assert.equal(rRarE2.status, 200);
  assertBytes(rRarE2.body, rEp2, 'multi-file RAR5 pack should deliver S01E02');

  // 4. Real multi-volume 7z pack fixture (soul-mate-bloom.7z.001..003 -> 8 episodes, 300 bytes each)
  const szPackFiles = [1, 2, 3].map(n => ({
    name: `soul-mate-bloom.7z.00${n}`,
    data: fixtureBytes(`soul-mate-bloom.7z.00${n}`),
  }));
  const szPackNzb = world.addNzb('ep-sxxeyy-7z', postNzb({ news: world.news, tag: 'ep-sxxeyy-7z', files: szPackFiles, partSize: 600 }));
  const szE7 = await world.reactor.prepare({
    nzbUrl: szPackNzb,
    title: 'Soul.Mate.S01.720p.NF.WEB-DL-BLOOM',
    episodePattern: buildEpisodePattern(1, 7),
    isSeasonPack: true,
    episodesInSeason: 8,
  });
  assert.match(szE7.offered[0], /S01E07/i, '7z pack should pick S01E07');
  assert.equal(szE7.videoSize, 300);
});

test('NxNN episode naming (2x05 / 02x05) picks the requested episode', async () => {
  const e4 = makeFilm(711, 4200, 2600);
  const e5 = makeFilm(712, 4300, 2600);
  const title = 'Parity.Drama.S02.720p.HDTV';
  const nzb = world.addNzb('ep-nxnn', postNzb({
    news: world.news,
    tag: 'ep-nxnn',
    files: [
      { name: 'Parity.Drama.2x04.720p.mkv', data: e4 },
      { name: 'Parity.Drama.2x05.720p.mkv', data: e5 },
    ],
    partSize: 1000,
  }));
  const r = await world.play(world.seriesUrl(nzb, title, 2, 5, { pack: true, epcount: 2 }));
  assert.equal(r.status, 200);
  assertBytes(r.body, e5, 'NxNN pack should deliver 2x05');
});

test('no-E episode naming (S0407 -> S04E07 and S01071 -> S01E71) picks the requested episode', async () => {
  // S0407 must be read as Season 4, Episode 7 (not season 40!)
  const s0406 = makeFilm(721, 4000, 2500);
  const s0407 = makeFilm(722, 4100, 2500);
  const nzb4 = world.addNzb('ep-noe-s0407', postNzb({
    news: world.news,
    tag: 'ep-noe-s0407',
    files: [
      { name: 'Parity.Series.S0406.1080p.mkv', data: s0406 },
      { name: 'Parity.Series.S0407.1080p.mkv', data: s0407 },
    ],
    partSize: 1000,
  }));
  const r4 = await world.play(world.seriesUrl(nzb4, 'Parity.Series.S04.1080p', 4, 7, { pack: true, epcount: 2 }));
  assert.equal(r4.status, 200);
  assertBytes(r4.body, s0407, 'S0407 should deliver season 4 episode 7');

  // S01071 must be read as Season 1, Episode 71 (3-digit anime/long-season episode)
  const s01070 = makeFilm(723, 4000, 1440);
  const s01071 = makeFilm(724, 4150, 1440);
  const nzb71 = world.addNzb('ep-noe-s01071', postNzb({
    news: world.news,
    tag: 'ep-noe-s01071',
    files: [
      { name: 'Parity.Anime.S01070.1080p.mkv', data: s01070 },
      { name: 'Parity.Anime.S01071.1080p.mkv', data: s01071 },
    ],
    partSize: 1000,
  }));
  const r71 = await world.play(world.seriesUrl(nzb71, 'Parity.Anime.S01.1080p', 1, 71, { pack: true, epcount: 2 }));
  assert.equal(r71.status, 200);
  assertBytes(r71.body, s01071, 'S01071 should deliver season 1 episode 71');
});

test('multi-episode range: double episode S01E01-E02 matches E01 & E02, while S01E01-E10 compilation is rejected for E03', async () => {
  // 1. Double episode S01E01-E02 inside a pack should match both E01 and E02
  const ep12 = makeFilm(731, 4800, 5200);
  const ep3 = makeFilm(732, 4400, 2600);
  const doubleNzb = world.addNzb('ep-range-double', postNzb({
    news: world.news,
    tag: 'ep-range-double',
    files: [
      { name: 'Parity.Premiere.S01E01-E02.1080p.mkv', data: ep12 },
      { name: 'Parity.Premiere.S01E03.1080p.mkv', data: ep3 },
    ],
    partSize: 1000,
  }));
  const rE1 = await world.play(world.seriesUrl(doubleNzb, 'Parity.Premiere.S01.1080p', 1, 1, { pack: true, epcount: 3 }));
  assert.equal(rE1.status, 200);
  assertBytes(rE1.body, ep12, 'S01E01-E02 should match E01');

  const rE2 = await world.play(world.seriesUrl(doubleNzb, 'Parity.Premiere.S01.1080p', 1, 2, { pack: true, epcount: 3 }));
  assert.equal(rE2.status, 200);
  assertBytes(rE2.body, ep12, 'S01E01-E02 should match E02');

  // 2. Real iVy Star Wars Clone Wars RAR5 fixture: one compiled file named S01E01-E10.
  // Asking for E03 must be rejected with no_episode (wide range compilation is not an individual episode file).
  const ivyFiles = IVY_PARTS.map(name => ({ name, data: fixtureBytes(name) }));
  const ivyNzb = world.addNzb('ep-range-ivy', postNzb({ news: world.news, tag: 'ep-range-ivy', files: ivyFiles, partSize: 1000 }));
  await assert.rejects(
    () => world.reactor.prepare({
      nzbUrl: ivyNzb,
      title: 'Star.Wars.Clone.Wars.2003.S01.1080p.WEBRip-iVy',
      episodePattern: buildEpisodePattern(1, 3),
      isSeasonPack: true,
      episodesInSeason: 10,
    }),
    err => isSourceFailure(err) && err.reason === 'no_episode',
    'S01E01-E10 compilation file must not match single episode E03',
  );
});

test('episodeOnly pack miss: missing episode returns 422 no_episode with episodeOnly=true while present episodes still play', async () => {
  const e1 = makeFilm(741, 4200, 2600);
  const e2 = makeFilm(742, 4300, 2600);
  const title = 'Parity.PartialPack.S01.1080p';
  const nzb = world.addNzb('ep-pack-miss', postNzb({
    news: world.news,
    tag: 'ep-pack-miss',
    files: [
      { name: 'Parity.PartialPack.S01E01.1080p.mkv', data: e1 },
      { name: 'Parity.PartialPack.S01E02.1080p.mkv', data: e2 },
    ],
    partSize: 1000,
  }));

  // Asking for S01E09 (missing from pack) -> 422 no_episode, isBadSource=true, episodeOnly=true
  await assert.rejects(
    () => world.reactor.prepare({
      nzbUrl: nzb,
      title,
      episodePattern: buildEpisodePattern(1, 9),
      isSeasonPack: true,
      episodesInSeason: 10,
    }),
    err => {
      assert.equal(isSourceFailure(err), true, 'pack miss must be a SourceFailure');
      assert.equal(err.isEpisodeSpecific, true, 'pack miss must set episodeOnly=true');
      assert.equal(err.reason, 'no_episode', 'pack miss reason must be no_episode');
      return true;
    },
  );

  // Playing through Express for missing E09 serves failure video, but E02 from the same pack STILL plays!
  const missRes = await world.play(world.seriesUrl(nzb, title, 1, 9, { pack: true, epcount: 10 }));
  assert.equal(missRes.status, 200);
  assert.equal(missRes.headers.get('content-type'), 'video/mp4', 'missing episode serves failure video');
  assert.ok(missRes.body.length > e2.length);

  const hitRes = await world.play(world.seriesUrl(nzb, title, 1, 2, { pack: true, epcount: 10 }));
  assert.equal(hitRes.status, 200);
  assertBytes(hitRes.body, e2, 'present episode E02 must still play after E09 episodeOnly miss');
});

test('extras folders rejected: Extras/, Bonus/, Featurettes/, Trailers/, Deleted Scenes/ never picked as the episode or movie', async () => {
  // 1. Real rent-a-girlfriend-extras.7z fixture (only Extras/...NCED... and ...NCOP...): must be rejected!
  const ragNzb = world.addNzb('ep-rag-extras', postNzb({
    news: world.news,
    tag: 'ep-rag-extras',
    files: [{ name: 'rent-a-girlfriend-extras.7z', data: fixtureBytes('rent-a-girlfriend-extras.7z') }],
    partSize: 500,
  }));
  await assert.rejects(
    () => world.reactor.prepare({
      nzbUrl: ragNzb,
      title: 'Rent-a-Girlfriend.S01.1080p.BluRay',
      episodePattern: buildEpisodePattern(1, 1),
      isSeasonPack: true,
      episodesInSeason: 12,
    }),
    err => isSourceFailure(err) && (err.reason === 'no_video' || err.reason === 'no_episode'),
    'extras-only 7z must be rejected',
  );

  // 2. Each extras folder rejected when it is the ONLY video in a 7z archive (even without episode hint or with a single-episode request)
  for (const folder of ['Extras', 'Bonus', 'Featurettes', 'Trailers', 'Deleted Scenes']) {
    const tag = `extras-only-${folder.toLowerCase().replace(/\s+/g, '-')}`;
    const clip = makeFilm(750 + folder.length, 4500, 300);
    const sz = buildSevenZip({
      baseName: tag,
      entries: [{ name: `${folder}/Behind.The.Scenes.mkv`, data: clip }],
    });
    const nzb = world.addNzb(tag, postNzb({ news: world.news, tag, files: sz, partSize: 1000 }));
    await assert.rejects(
      () => world.reactor.prepare({
        nzbUrl: nzb,
        title: `Parity.${folder.replace(/\s+/g, '.')}.Only.S01E01.1080p`,
        episodePattern: buildEpisodePattern(1, 1),
      }),
      err => isSourceFailure(err) && (err.reason === 'no_video' || err.reason === 'no_episode'),
      `${folder}/ must be rejected when no real episode exists`,
    );
  }

  // 3. When a larger Bonus/ or Deleted Scenes/ video sits beside a real movie in an archive, the real movie wins
  const mainFilm = makeFilm(760, 4000, 5400);
  const hugeExtra = makeFilm(761, 9000, 1800);
  const mixed7z = buildSevenZip({
    baseName: 'parity-mixed-extras',
    entries: [
      { name: 'Bonus/Making.Of.Documentary.mkv', data: hugeExtra },
      { name: 'Deleted Scenes/Alternate.Ending.mkv', data: hugeExtra },
      { name: 'Parity.Feature.Film.2026.1080p.mkv', data: mainFilm },
    ],
  });
  const mixedNzb = world.addNzb('extras-beside-film', postNzb({ news: world.news, tag: 'extras-beside-film', files: mixed7z, partSize: 1000 }));
  const r = await world.play(world.movieUrl(mixedNzb, 'Parity.Feature.Film.2026.1080p'));
  assert.equal(r.status, 200);
  assertBytes(r.body, mainFilm, 'real feature film must beat larger Bonus/ and Deleted Scenes/ files');
});

test('anime creditless extras rejected: NCOP, NCED, and Creditless filenames never picked', async () => {
  for (const [label, fileName] of [
    ['ncop', '[Group] Parity Anime - NCOP01 (1080p).mkv'],
    ['nced', '[Group] Parity Anime - NCED01 (1080p).mkv'],
    ['creditless', 'Parity.Anime.S01.Creditless.Opening.1080p.mkv'],
  ]) {
    const clip = makeFilm(770 + label.length, 4200, 90);
    const sz = buildSevenZip({
      baseName: `anime-${label}`,
      entries: [{ name: fileName, data: clip }],
    });
    const nzb = world.addNzb(`anime-${label}`, postNzb({ news: world.news, tag: `anime-${label}`, files: sz, partSize: 1000 }));
    await assert.rejects(
      () => world.reactor.prepare({
        nzbUrl: nzb,
        title: `Parity.Anime.S01E01.1080p.${label}`,
        episodePattern: buildEpisodePattern(1, 1),
      }),
      err => isSourceFailure(err) && (err.reason === 'no_video' || err.reason === 'no_episode'),
      `${label} (${fileName}) must be rejected as an extra`,
    );
  }
});

test('unlabeled obfuscated single-episode passes and streams exact bytes (loose & inside RAR5 archive)', async () => {
  // 1. Loose obfuscated single video file with no SxxEyy label
  const looseEp = makeFilm(781, 5200, 2650);
  const looseNzb = world.addNzb('ep-obf-loose', postNzb({
    news: world.news,
    tag: 'ep-obf-loose',
    files: [{ name: 'a8f3d9c2e1b47056.mkv', data: looseEp }],
    partSize: 1000,
  }));
  const rLoose = await world.play(world.seriesUrl(looseNzb, 'Parity.Obfuscated.Show.S01E04.1080p', 1, 4));
  assert.equal(rLoose.status, 200);
  assertBytes(rLoose.body, looseEp, 'unlabeled loose single episode should play');

  // 2. Obfuscated single video file inside a RAR5 archive with no SxxEyy label
  const rarEp = makeFilm(782, 5400, 2650);
  const rarFiles = buildMultiFileRar5('f0e1d2c3b4a59687.rar', [
    { name: '9c7a5e3b1d0f8246.mkv', data: rarEp },
  ]);
  const rarNzb = world.addNzb('ep-obf-rar', postNzb({ news: world.news, tag: 'ep-obf-rar', files: rarFiles, partSize: 1000 }));
  const rRar = await world.play(world.seriesUrl(rarNzb, 'Parity.Obfuscated.Archive.S01E04.1080p', 1, 4));
  assert.equal(rRar.status, 200);
  assertBytes(rRar.body, rarEp, 'unlabeled archived single episode should play');
});
