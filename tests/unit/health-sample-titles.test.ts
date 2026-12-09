// A film or episode with "Sample" in its own title passes the Health check, plain and in an archive, and a real
// sample is still skipped. AltMount v0.4.0 drops a file with the whole word in its name up to 200 MiB
// (internal/importer/utils/file_validation.go), so such a file passes only above that.
// Goes through the Health check's call (checkSource) and the fake news server.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { renameEpisodeFiles } from '../../src/archive/episodeRename.ts';
import { archiveFixture, nzbWithNews, type F } from './health-nzb.ts';
import { rar5VideoFirstArticle } from '../integration/parity/fake-nntp.mjs';

const savedHealthChecks = configData.healthChecks;
after(() => { configData.healthChecks = savedHealthChecks; });

const MIB = 1024 * 1024;
/** A loose file of `mib` MiB by the NZB's count, in three articles. */
const file = (name: string, mib: number): F => ({ name, segs: 3, bytes: Math.round(mib * MIB / 3) });
/** One RAR5 archive of `mib` MiB whose header names the video `inside`, of `insideMib`. */
const rar = (inside: string, insideMib: number, mib = insideMib): F =>
  ({ name: 'a.rar', segs: 1, bytes: Math.round(mib * MIB), data: rar5VideoFirstArticle(0, inside, insideMib * MIB) });

async function check(title: string, files: F[], episode?: [number, number]) {
  const { url, provider } = await nzbWithNews(files);
  configData.healthChecks = { ...savedHealthChecks, providers: [provider] } as typeof savedHealthChecks;
  return checkSource({ nzbUrl: url, title, indexerName: 'Parity', ...(episode ? { episodePattern: buildEpisodePattern(...episode) } : {}) });
}

const FILM = 'The.Sample.2026.1080p.WEB-DL-GRP';

for (const [what, title, files, picked] of [
  ['a film called The Sample', FILM, [file(`${FILM}.mkv`, 4000)], `${FILM}.mkv`],
  ['a small film called Free Samples, whose name AltMount does not drop', 'Free.Samples.2012.DVDRip', [file('Free.Samples.2012.DVDRip.mkv', 150)], 'Free.Samples.2012.DVDRip.mkv'],
  ['an episode called The Sample', 'Show.S01E05.The.Sample.1080p', [file('Show.S01E05.The.Sample.mkv', 900)], 'Show.S01E05.The.Sample.mkv'],
  ['The Sample with its own big sample listed first', FILM, [file(`${FILM}-sample.mkv`, 300), file(`${FILM}.mkv`, 4000)], `${FILM}.mkv`],
] as Array<[string, string, F[], string]>) {
  test(`${what} passes`, async () => {
    const result = await check(title, files);
    assert.equal(result.status, 'verified', result.message);
    assert.equal(result.videoName, picked);
    assert.equal(result.containerType, 'MKV');
  });
}

test('in a season pack not named so, the episode called The Sample is the one checked', async () => {
  const pack = [file('Show.S01E04.Other.mkv', 1100), file('Show.S01E05.The.Sample.mkv', 900), file('Show.S01E04-sample.mkv', 30)];
  const result = await check('Show.S01.1080p', pack, [1, 5]);
  assert.equal(result.status, 'verified', result.message);
  assert.equal(result.videoName, 'Show.S01E05.The.Sample.mkv');
});

test('a film called The Sample inside an archive passes', async () => {
  const inRar = await check(FILM, [rar(`${FILM}.mkv`, 4000)]);
  assert.equal(inRar.status, 'verified_stored', inRar.message);
  assert.equal(inRar.containerType, 'MKV');
});

for (const [what, title, files] of [
  ['a sample alone', 'Movie.2026.1080p', [file('movie-sample.mkv', 300)]],
  ['The Sample at a size AltMount drops', FILM, [file(`${FILM}.mkv`, 203)]],
  ['a sample alone in an archive', 'Movie.2026.1080p', [rar('movie-sample.mkv', 300)]],
  ['only the clip in The Sample\'s archive', FILM, [rar('the.sample-sample.mkv', 60, 4000)]],
] as Array<[string, string, F[]]>) {
  test(`${what} is blocked`, async () => {
    const result = await check(title, files);
    assert.equal(result.status, 'blocked', result.message);
  });
}

test('a big sample beside an archive is skipped: the archive is checked, whatever the release is called', async () => {
  for (const title of ['Movie.2026.2160p', FILM]) {
    const result = await check(title, [file('a-sample.mkv', 300), { name: 'a.7z', segs: 3, bytes: 5000 * MIB / 3, data: archiveFixture('stored.7z') }]);
    assert.equal(result.videoName, undefined, `${title}: ${result.message}`);
    assert.equal(result.status, 'verified_stored', result.message);
  }
});

// A release not named so is checked as before, on its film or episode, however big its sample.
for (const [what, title, files, real, episode] of [
  ['a film', 'Movie.2026.1080p', [file('movie-sample.mkv', 300), file('movie.mkv', 1100)], 'movie.mkv'],
  ['a film hardly bigger than its sample', 'Movie.2026.1080p', [file('movie-sample.mkv', 300), file('movie.mkv', 400)], 'movie.mkv'],
  ['an episode', 'Show.S01', [file('Show.S01E05-sample.mkv', 300), file('Show.S01E05.mkv', 400), file('Show.S01E06.mkv', 400)], 'Show.S01E05.mkv', [1, 5]],
  ['an episode with a random name', 'Show.S01E05', [file('abc.mkv', 900), file('Show.S01E04-sample.mkv', 250)], 'abc.mkv', [1, 5]],
] as Array<[string, string, F[], string, [number, number]?]>) {
  test(`${what} is checked, not its big sample`, async () => {
    const result = await check(title, files, episode);
    assert.equal(result.status, 'verified', result.message);
    assert.equal(result.videoName, real);
  });
}

test('the clip beside The Sample as a disc image does not pass for it', async () => {
  const result = await check(FILM, [file(`${FILM}.iso`, 40000), file('the.sample.mkv', 300)]);
  assert.equal(result.message, 'Disc image');
});

test('a pack of a show called The Sample goes up renamed too', () => {
  const nzb = ['S0104', 'S0105'].map(e => `<file subject="&quot;The.Sample.${e}.mkv&quot; yEnc (1/1)"><segments><segment bytes="${900 * MIB}" number="1">x@y</segment></segments></file>`).join('');
  assert.match(renameEpisodeFiles(nzb, 1, 5, 'The.Sample.S01.1080p').nzb, /The\.Sample\.S01E05\.mkv/);
});

test('the rename for AltMount takes the same files as the check: The Sample named S0105 goes up as S01E05, a clip stays', () => {
  const xml = (name: string, bytes: number) => `<file subject="&quot;${name}&quot; yEnc (1/1)"><segments><segment bytes="${bytes}" number="1">x@y</segment></segments></file>`;
  const nzb = `<nzb>${xml('Show.S0104.Other.mkv', 1100 * MIB)}${xml('Show.S0105.The.Sample.mkv', 900 * MIB)}${xml('Show.S0105-sample.mkv', 30 * MIB)}</nzb>`;
  const out = renameEpisodeFiles(nzb, 1, 5, 'Show.S01.1080p');
  assert.equal(out.renamed, 2);
  assert.match(out.nzb, /Show\.S01E05\.The\.Sample\.mkv/);
  assert.match(out.nzb, /Show\.S0105-sample\.mkv/);
});
