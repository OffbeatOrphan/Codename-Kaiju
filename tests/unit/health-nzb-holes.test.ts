// The Health check fails a Source whose NZB leaves out an article of a file the video needs (its RAR or 7z volumes, or
// the plain video file), before it asks Usenet anything: a number missing between 1 and the highest one the NZB
// lists for that file. What it cannot judge passes: the mark is for good. Goes through the Play-time check's call
// (checkSource) and the fake news server, on two real NZBs (tests/fixtures/nzbs) and made-up ones.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { capturedNzbWithNews, nzbWithNews, type F } from './health-nzb.ts';
import { captureLogs } from './capture-logs.ts';

const savedHealthChecks = configData.healthChecks;
after(() => { configData.healthChecks = savedHealthChecks; });

/** The Health check of an NZB: its answer, and how many articles it asked Usenet for. */
async function checked({ url, provider, state }: Awaited<ReturnType<typeof capturedNzbWithNews>>, title: string, episode?: [number, number]) {
  configData.healthChecks = { ...savedHealthChecks, providers: [provider] } as typeof savedHealthChecks;
  let result!: Awaited<ReturnType<typeof checkSource>>;
  await captureLogs(async () => {
    result = await checkSource({ nzbUrl: url, title, indexerName: 'Parity', episodePattern: episode && buildEpisodePattern(...episode) });
  });
  return { result, asked: state.stats.length + state.reads.length };
}

test("The Walking Dead S05E13's NOGRP post, its part24.rar listed from article 2, fails without a question to Usenet", async () => {
  const { result, asked } = await checked(await capturedNzbWithNews('volume-start-unlisted-nogrp.nzb.gz'), 'The.Walking.Dead.S05E13.Forget.1080p.BluRay.REMUX.AVC.TrueHD.7.1-NOGRP', [5, 13]);
  assert.equal(result.status, 'blocked', result.message);
  assert.equal(result.message, 'The NZB leaves out article 1 of 2198a6ba41f3ef3f27ecdd873ca27899.part24.rar');
  assert.equal(result.sourceOnly, true, "the gap is in this indexer's NZB");
  assert.notEqual(result.episodeOnly, true);
  assert.equal(asked, 0);
});

test("the Flights post of Pan's Labyrinth, its subjects counting more articles than its volumes have, passes", async () => {
  const { result } = await checked(await capturedNzbWithNews('wrong-totals-flights.nzb.gz'), 'Pans.Labyrinth.2006.HYBRID.2160p.BluRay.REMUX.HEVC.DV.DTS-HD.MA.7.1-Flights');
  assert.equal(result.status, 'verified_stored', result.message);
});

/** A RAR volume or a video file of 4 articles as the NZB lists it: the whole of it, or these numbers. */
const file = (name: string, numbers?: F['numbers'], bytes = 750000): F => ({ name, segs: 4, bytes, ...(numbers ? { numbers } : {}) });
const HOLE = [1, 2, 4], NO_START = [2, 3, 4];
const FILM = 'Film.2026.1080p.WEB-DL-GRP';
const PACK = 'Show.S01.1080p.WEB-DL-GRP';

// Each made NZB: what it is, the files, and what the check says of it: the hole's message ('' when it passes).
const RAR = (n: number) => `${FILM}.part0${n}.rar`;
const cases: Array<{ what: string; files: F[]; says: string; episode?: [number, number]; episodeOnly?: boolean }> = [
  { what: 'a hole in the middle of a RAR volume', files: [file(RAR(1)), file(RAR(2), HOLE)], says: `article 3 of ${RAR(2)}` },
  { what: "an old-style set's .r00 without its start", files: [file(`${FILM}.rar`), file(`${FILM}.r00`, NO_START)], says: `article 1 of ${FILM}.r00` },
  { what: "a 7z set's volume without its start", files: [file(`${FILM}.7z.001`), file(`${FILM}.7z.002`, NO_START)], says: `article 1 of ${FILM}.7z.002` },
  { what: 'a hole in a lone 7z', files: [file(`${FILM}.7z`, HOLE)], says: `article 3 of ${FILM}.7z` },
  { what: 'a hole in a plain video file', files: [file(`${FILM}.mkv`, HOLE)], says: `article 3 of ${FILM}.mkv` },
  { what: 'a hole in the RAR set beside a small whole subtitle set', files: [file(RAR(1)), file(RAR(2), HOLE), file(`${FILM}.subs.rar`, undefined, 1000)], says: `article 3 of ${RAR(2)}` },
  { what: 'a hole in two files: the lowest number is named', files: [file(RAR(1), HOLE), file(RAR(2), NO_START)], says: `article 1 of ${RAR(2)}` },

  { what: 'wrong totals in the subjects', files: [{ ...file(RAR(1)), total: 7 }, { ...file(RAR(2)), total: 5 }], says: '' },
  { what: 'a hole in a par2, an nfo, an sfv and a sample', files: [file(RAR(1)), file(RAR(2)), file(`${FILM}.vol00+01.par2`, NO_START, 1000), file(`${FILM}.nfo`, HOLE, 1000), file(`${FILM}.sfv`, HOLE, 1000), file(`${FILM}-sample.mkv`, HOLE, 1000)], says: '' },
  { what: 'a hole in a small subtitle set', files: [file(RAR(1)), file(RAR(2)), file(`${FILM}.subs.rar`, HOLE, 1000)], says: '' },
  { what: 'numbers from 0', files: [file(RAR(1), [0, 1, 2, 3]), file(RAR(2), [0, 1, 3])], says: '' },
  { what: 'a segment without a number', files: [file(RAR(1), [1, '', 3, 4]), file(RAR(2))], says: '' },
  { what: 'the same number twice', files: [file(RAR(1), [1, 2, 2, 4]), file(RAR(2))], says: '' },
  { what: 'a file listed twice, one of them short', files: [file(RAR(1)), file(RAR(2)), file(RAR(2), HOLE)], says: '' },
  { what: 'a video listed as two halves of one name', files: [file(`${FILM}.mkv`, [1, 3]), file(`${FILM}.mkv`, [2, 4])], says: '' },
  { what: 'number-named files, which can hold a par2', files: [file('3f9a1c7e5b2d4f60.001'), file('3f9a1c7e5b2d4f60.002', HOLE)], says: '' },
  { what: 'a number-named file beside a RAR set of its name', files: [file(`${FILM}.rar`), file(`${FILM}.r00`), file(`${FILM}.001`, HOLE)], says: '' },
  { what: 'a file named by its season alone, which is no .s01 volume', files: [file('Show.S01', HOLE)], says: '' },
  { what: 'RAR files with a random name each, which can be several sets', files: [file('3f9a1c7e5b2d4f60aa.rar'), file('9b2d4f60aa3f9a1c7e.rar', HOLE)], says: '' },
  { what: 'RAR parts with a random name each, which can be several sets', files: [file('3f9a1c7e5b2d4f60aa.part01.rar'), file('9b2d4f60aa3f9a1c7e.part02.rar', HOLE)], says: '' },
  { what: 'one of two sets, either of which can hold the film', files: [file('Film.rar'), file('Extras.rar', HOLE)], says: '' },
  { what: 'both of two sets', files: [file('Film.rar', HOLE), file('Extras.rar', HOLE)], says: 'article 3 of Film.rar' },
  { what: 'one of two videos, either of which can be the film', files: [file('Film.mkv'), file('Making.Of.mkv', HOLE)], says: '' },
  { what: 'a small video beside the RAR set that holds the film', files: [file('Trailer.mkv', HOLE, 1000), file(RAR(1)), file(RAR(2))], says: '' },

  { what: "a hole in the asked episode's file of a loose pack", episode: [1, 2], files: [file('Show.S01E01.mkv'), file('Show.S01E02.mkv', HOLE)], says: 'article 3 of Show.S01E02.mkv', episodeOnly: true },
  { what: "a hole in another episode's file of a loose pack", episode: [1, 1], files: [file('Show.S01E01.mkv'), file('Show.S01E02.mkv', HOLE)], says: '' },
  { what: "a hole in the asked episode's set of a pack with a set an episode", episode: [1, 2], files: [file('Show.S01E01.rar'), file('Show.S01E02.rar', HOLE)], says: 'article 3 of Show.S01E02.rar', episodeOnly: true },
  { what: "a hole in another episode's set of a pack with a set an episode", episode: [1, 1], files: [file('Show.S01E01.rar'), file('Show.S01E02.rar', HOLE)], says: '' },
  // An extra named for the asked episode beside the whole file or set that holds it under another name.
  { what: "a hole in an extra set named for the asked episode, the main set whole under another name", episode: [5, 13], files: [file('twd.513.part01.rar'), file('twd.513.part02.rar'), file('The.Walking.Dead.S05E13.Extras.rar', HOLE, 1000)], says: '' },
  { what: "a hole in an extra set named for the asked episode, the main set named 5x13", episode: [5, 13], files: [file('TWD.5x13.part01.rar'), file('TWD.5x13.part02.rar'), file('The.Walking.Dead.S05E13.Extras.rar', HOLE, 1000)], says: '' },
  { what: "a hole in an extra set named for the asked episode, the main set named for episodes 12 to 14", episode: [5, 13], files: [file('Show.S05E12-E14.part01.rar'), file('Show.S05E12-E14.part02.rar'), file('Show.S05E13.Extras.rar', HOLE, 1000)], says: '' },
  { what: "a hole in an extra set named for the asked episode, the main set named S05E12 to S05E14", episode: [5, 13], files: [file('Show.S05E12-S05E14.part01.rar'), file('Show.S05E12-S05E14.part02.rar'), file('Show.S05E13.Extras.rar', HOLE, 1000)], says: '' },
  { what: "a hole in a loose extra named for the asked episode, the episode whole under another name", episode: [5, 13], files: [file('twd.513.mkv'), file('The.Walking.Dead.S05E13.Featurette.mkv', HOLE, 1000)], says: '' },
  { what: "a hole in both the asked episode's set and its extra set", episode: [1, 2], files: [file('Show.S01E01.rar'), file('Show.S01E02.rar', HOLE), file('Show.S01E02.Extras.rar', HOLE)], says: 'article 3 of Show.S01E02.rar', episodeOnly: true },
  // Archives of one stem that are not one set.
  { what: 'a hole in a film.rar beside the whole film.part01.rar and part02.rar', files: [file(RAR(1)), file(RAR(2)), file(`${FILM}.rar`, HOLE, 1000)], says: '' },
  { what: 'a hole in a film.r00 beside the whole film.part01.rar and part02.rar', files: [file(RAR(1)), file(RAR(2)), file(`${FILM}.r00`, HOLE, 1000)], says: '' },
  { what: 'a hole in a film.part1.rar beside the whole film.part01.rar and part02.rar', files: [file(RAR(1)), file(RAR(2)), file(`${FILM}.part1.rar`, HOLE)], says: '' },
  { what: 'a hole in a film.rar beside the whole film.7z.001 and 002', files: [file(`${FILM}.7z.001`), file(`${FILM}.7z.002`), file(`${FILM}.rar`, HOLE, 1000)], says: '' },
  // The video can be in a big file whose name says nothing.
  { what: 'a hole in a small video beside a big file with no telling name', files: [file('Trailer.mkv', HOLE, 1000), file('abc123')], says: '' },
  { what: 'a hole in a small RAR set beside a big file with no telling name', files: [file('Extras.rar', HOLE, 1000), file('abc123')], says: '' },
  { what: "a hole in a film beside its par2 files, however big", files: [file(`${FILM}.mkv`, HOLE), file(`${FILM}.vol00+01.par2`, undefined, 900000)], says: `article 3 of ${FILM}.mkv` },
  { what: "a hole in a pack's one set", episode: [1, 2], files: [file(`${PACK}.part01.rar`), file(`${PACK}.part02.rar`, HOLE)], says: `article 3 of ${PACK}.part02.rar` },
];
for (const { what, files, says, episode, episodeOnly } of cases) {
  test(`${what}: ${says ? 'fails' : 'passes'}`, async () => {
    const { result, asked } = await checked(await nzbWithNews(files), episode ? PACK : FILM, episode);
    if (says) {
      assert.equal(result.message, `The NZB leaves out ${says}`);
      assert.equal(result.status, 'blocked');
      assert.equal(result.sourceOnly, true);
      assert.equal(result.episodeOnly === true, episodeOnly === true);
      assert.equal(asked, 0, 'Usenet is not asked');
    } else {
      // Some of these are blocked or fail later for what they are made of; never for a hole.
      assert.doesNotMatch(result.message, /leaves out/);
      assert.notEqual(result.sourceOnly, true);
      assert.ok(asked > 0, 'the check goes on to ask Usenet');
    }
  });
}
