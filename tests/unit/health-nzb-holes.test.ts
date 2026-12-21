// The Health check fails a Source whose NZB leaves out an article of a file the video needs (its RAR or 7z volumes, or
// the plain video file), before it asks Usenet anything: a number missing between 1 and the highest one the NZB
// lists for that file. So does one that leaves out whole volumes of the RAR set: a volume missing, by the names,
// below the highest one listed. What it cannot judge passes: the mark is for good. Goes through the Play-time check's call
// (checkSource) and the fake news server, on three real NZBs (tests/fixtures/nzbs) and made-up ones.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { buildEpisodePattern } from '../../src/play/utils.ts';
import { rar5VideoFirstArticle, startFakeNntp } from '../integration/parity/fake-nntp.mjs';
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

// The Cat in the Hat (tt2321555), DrunkenSlug's NZB: 23 of the set's 35 volumes, .rar and .r00 to .r33.
const CAT = 'The.Cat.in.The.Hat.DVDRiP.HeB.DubbeD-DDL-IL.ReUp';
const CAT_NZB = 'missing-volumes-ddl-il.nzb';
const CAT_LACKS = ['r02', 'r03', 'r06', 'r09', 'r15', 'r17', 'r18', 'r20', 'r22', 'r23', 'r26', 'r29'];
/** The capture with the volumes it lacks listed too, each a copy of its .r01 under its own name and message-ids. */
const filledIn = (xml: string) => {
  const r01 = xml.match(/<file [^>]*\.r01&quot;[\s\S]*?<\/file>/)![0];
  const added = CAT_LACKS.map(r => r01.replace('.r01&quot;', `.${r}&quot;`).replace(/@fixture/g, `-${r}@fixture`));
  return xml.replace('</nzb>', `${added.join('')}</nzb>`);
};

test("The Cat in the Hat's NZB, 12 of its 35 RAR volumes not listed, fails without a question to Usenet", async () => {
  const { result, asked } = await checked(await capturedNzbWithNews(CAT_NZB), CAT);
  assert.equal(result.status, 'blocked', result.message);
  assert.equal(result.message, `The NZB leaves out whole volumes of its RAR set, the lowest ${CAT}.r02`);
  assert.equal(result.sourceOnly, true, "the gap is in this indexer's NZB");
  assert.notEqual(result.episodeOnly, true);
  assert.equal(asked, 0);
});

test("The Cat in the Hat's NZB with the 12 volumes listed passes", async () => {
  const { result } = await checked(await capturedNzbWithNews(CAT_NZB, { edit: filledIn }), CAT);
  assert.equal(result.status, 'verified_stored', result.message);
});

/** A RAR volume or a video file of 4 articles as the NZB lists it: the whole of it, or these numbers. */
const file = (name: string, numbers?: F['numbers'], bytes = 750000): F => ({ name, segs: 4, bytes, ...(numbers ? { numbers } : {}) });
const HOLE = [1, 2, 4], NO_START = [2, 3, 4];
const FILM = 'Film.2026.1080p.WEB-DL-GRP';
const PACK = 'Show.S01.1080p.WEB-DL-GRP';

// Each made NZB: what it is, the files, and what the check says of it: the hole's message ('' when it passes).
const RAR = (n: number) => `${FILM}.part0${n}.rar`;
/** The whole of each of these files, listed. */
const whole = (...names: string[]) => names.map(name => file(name));
/** What the check says of missing volumes: the lowest one's name. */
const volumes = (lowest: string) => `whole volumes of its RAR set, the lowest ${lowest}`;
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
  { what: 'repeated zero numbers stay unjudgeable', files: [file(RAR(1), [0, 0, 1, 3]), file(RAR(2))], says: '' },
  { what: 'repeated negative numbers stay unjudgeable', files: [file(RAR(1), [-1, -1, 1, 3]), file(RAR(2))], says: '' },
  { what: 'repeated missing numbers stay unjudgeable', files: [file(RAR(1), [1, '', '', 4]), file(RAR(2))], says: '' },
  { what: 'the same number twice', files: [file(RAR(1), [1, 2, 2, 4]), file(RAR(2))], says: '' },
  { what: 'non-interleaved duplicate postings with a gap stay unjudgeable', files: [file(RAR(1), [1, 2, 4, 1, 2, 4]), file(RAR(2))], says: '' },
  { what: 'interleaved duplicate postings with no hole', files: [file(RAR(1), [1, 1, 2, 2, 3, 3, 4, 4]), file(RAR(2))], says: '' },
  { what: 'non-interleaved duplicate postings with no hole', files: [file(RAR(1), [1, 2, 3, 4, 1, 2, 3, 4]), file(RAR(2))], says: '' },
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

  // Whole volumes the NZB leaves out of a RAR set.
  { what: 'a .partNN.rar set without its part03', files: whole(RAR(1), RAR(2), RAR(4), RAR(5)), says: volumes(RAR(3)) },
  { what: 'a .partNN.rar set without a gap', files: whole(RAR(1), RAR(2), RAR(3), RAR(4)), says: '' },
  { what: 'a .partNN.rar set without its first volume', files: whole(RAR(2), RAR(3)), says: volumes(RAR(1)) },
  { what: 'a .partNNN.rar set without its part010', files: whole(...Array.from({ length: 12 }, (_, i) => `${FILM}.part0${String(i + 1).padStart(2, '0')}.rar`).filter(n => !n.includes('part010'))), says: volumes(`${FILM}.part010.rar`) },
  { what: 'a .partNN.rar set numbered from 0', files: whole(RAR(0), RAR(1), RAR(2)), says: '' },
  { what: 'an old-style set without its .rar', files: whole(`${FILM}.r00`, `${FILM}.r01`), says: volumes(`${FILM}.rar`) },
  { what: 'an old-style set without its .r00 and .r01', files: whole(`${FILM}.rar`, `${FILM}.r02`), says: volumes(`${FILM}.r00`) },
  { what: 'an old-style set numbered .rar, .r01, without its .r03', files: whole(`${FILM}.rar`, `${FILM}.r01`, `${FILM}.r02`, `${FILM}.r04`), says: volumes(`${FILM}.r03`) },
  { what: 'a set without a volume, another volume with a hole', files: [file(RAR(1), NO_START), file(RAR(3))], says: volumes(RAR(2)) },
  { what: "an old-style set named Part1, without its .r01", files: whole('Movie.Part1.rar', 'Movie.Part1.r00', 'Movie.Part1.r02'), says: volumes('Movie.Part1.r01') },
  { what: 'two old-style sets, named Part1 and Part3, each without its .r01', files: whole('Movie.Part1.rar', 'Movie.Part1.r00', 'Movie.Part1.r02', 'Movie.Part3.rar', 'Movie.Part3.r00', 'Movie.Part3.r02'), says: volumes('Movie.Part1.r01') },
  { what: 'a hole in the .r00 of an old-style set named Part1', files: [file('Movie.Part1.rar'), file('Movie.Part1.r00', HOLE)], says: 'article 3 of Movie.Part1.r00' },
  { what: "the asked episode's set of a pack without a volume", episode: [1, 2], files: whole('Show.S01E01.rar', 'Show.S01E01.r00', 'Show.S01E02.rar', 'Show.S01E02.r00', 'Show.S01E02.r02'), says: volumes('Show.S01E02.r01'), episodeOnly: true },
  { what: "the asked episode's set of a pack without a volume that another episode's whole set has", episode: [1, 2], files: whole('Show.S01E01.rar', 'Show.S01E01.r00', 'Show.S01E01.r01', 'Show.S01E02.rar', 'Show.S01E02.r00', 'Show.S01E02.r02'), says: volumes('Show.S01E02.r01'), episodeOnly: true },
  { what: "the asked episode's set of a pack without a volume, another episode's set with only that one and another", episode: [1, 2], files: whole('Show.S01E01.part02.rar', 'Show.S01E01.part04.rar', 'Show.S01E02.part01.rar', 'Show.S01E02.part03.rar'), says: volumes('Show.S01E02.part02.rar'), episodeOnly: true },
  { what: 'a set without a volume, a far smaller set with a volume of that number', files: [...whole('Film.part01.rar', 'Film.part03.rar'), file('Extras.part02.rar', undefined, 1000), file('Extras.part04.rar', undefined, 1000)], says: volumes('Film.part02.rar') },
  { what: 'one set without a volume, the other with a hole', files: [...whole('Film.rar', 'Film.r00', 'Film.r02'), file('Extras.rar', HOLE)], says: volumes('Film.r01') },

  // Whole sets, and sets whose names prove no gap.
  { what: 'an old-style set named Part1', files: whole('Movie.Part1.rar', 'Movie.Part1.r00', 'Movie.Part1.r01'), says: '' },
  { what: 'old-style sets named Part1 and Part2', files: whole('Movie.Part1.rar', 'Movie.Part1.r00', 'Movie.Part2.rar', 'Movie.Part2.r00'), says: '' },
  { what: 'old-style sets named Part1 and Part3, which are no .partN.rar set without its part2', files: whole('Movie.Part1.rar', 'Movie.Part1.r00', 'Movie.Part1.r01', 'Movie.Part3.rar', 'Movie.Part3.r00', 'Movie.Part3.r01'), says: '' },
  { what: 'an old-style set named part01', files: whole('x.part01.rar', 'x.part01.r00', 'x.part01.r01', 'x.part01.r02'), says: '' },
  { what: 'an old-style set named part02', files: whole('x.part02.rar', 'x.part02.r00'), says: '' },
  { what: 'old-style names that differ in case', files: whole('Movie.rar', 'movie.r00', 'MOVIE.r01'), says: '' },
  { what: 'a lone Part3.rar', files: whole('Harry.Potter.Part3.rar'), says: '' },
  { what: 'an old-style set that goes from .rar to .r01: its poster can have numbered it so', files: whole('x.rar', 'x.r01', 'x.r02'), says: '' },
  { what: 'a lone .r05', files: whole('Film.r05'), says: '' },
  { what: 'volumes with a random name each', files: whole('a1.rar', 'b2.r00', 'c3.r01', 'd4.r02'), says: '' },
  { what: 'a set whose missing volume can be the file a cut-off subject does not name', files: [...whole('x.rar', 'x.r00', 'x.r02'), { ...file('x.r01', undefined, 1000), subject: '[3/4] - x.r01"' }], says: '' },
  { what: 'a set whose missing volume can be the file with an empty name', files: [...whole('x.rar', 'x.r00', 'x.r02'), { ...file('x.r01', undefined, 1000), subject: '[3/4] - ""' }], says: '' },
  { what: 'a set whose missing volume can be the file with no quotes round its name', files: [...whole('x.rar', 'x.r00', 'x.r03'), { ...file('x.r01', undefined, 1000), subject: '[3/4] - x.r01' }], says: '' },
  { what: 'a set whose missing volume can be a file as big, its extension lost', files: whole('Movie.2020.r00', 'Movie.2020.r01', 'Movie.2020.r02', 'Movie.2020'), says: '' },
  { what: 'a set whose missing volume can be a file as big, named .r01.bin', files: whole('x.rar', 'x.r00', 'x.r02', 'x.r01.bin'), says: '' },
  { what: 'a set whose missing volume can be a file as big, its subject quoting a title', files: [...whole('x.rar', 'x.r00', 'x.r02'), { ...file('x.r01'), subject: '"Some Title" - x.r01' }], says: '' },
  { what: 'a set without a volume, beside an nfo, a par2 and a sample', files: [...whole('x.rar', 'x.r00', 'x.r02', 'x.vol00+01.par2', 'x-sample.mkv'), file('x.nfo', undefined, 1000)], says: volumes('x.r01') },
  { what: 'a .partNN.rar set with its volumes under two names by turns', files: whole('Movie.part01.rar', 'Other.part02.rar', 'Movie.part03.rar', 'Other.part04.rar'), says: '' },
  { what: 'a .partNN.rar set under two names, one volume under both', files: whole('Movie.part01.rar', 'Movie.part02.rar', 'Movie.part04.rar', 'Other.part02.rar', 'Other.part03.rar'), says: '' },
  { what: 'an old-style set with its volumes under three names', files: whole('Movie.rar', 'Other.r00', 'Third.r01', 'Movie.r02', 'Other.r03', 'Third.r04'), says: '' },
  { what: 'a volume listed with no segments', files: [file('x.rar'), file('x.r00'), file('x.r01', []), file('x.r02')], says: '' },
  { what: 'volumes missing after the highest one listed, the subjects counting more', files: [1, 2, 3].map(i => ({ ...file(RAR(i)), subject: `[${i}/9] - "${RAR(i)}"` })), says: '' },
  { what: 'one of two sets without a volume, either of which can hold the film', files: whole('Film.rar', 'Film.r00', 'Extras.rar', 'Extras.r00', 'Extras.r02'), says: '' },
  { what: "another episode's set of a pack without a volume", episode: [1, 1], files: whole('Show.S01E01.rar', 'Show.S01E01.r00', 'Show.S01E02.rar', 'Show.S01E02.r00', 'Show.S01E02.r02'), says: '' },
  { what: 'a small subtitle set without a volume', files: [...whole(RAR(1), RAR(2)), file(`${FILM}.subs.rar`, undefined, 1000), file(`${FILM}.subs.r00`, undefined, 1000), file(`${FILM}.subs.r02`, undefined, 1000)], says: '' },
  { what: 'a small RAR set without a volume beside a big file with no telling name', files: [file('Extras.rar', undefined, 1000), file('Extras.r00', undefined, 1000), file('Extras.r02', undefined, 1000), file('abc123')], says: '' },
  { what: 'a film.rar beside the film.part01.rar and part03.rar of its name', files: whole(`${FILM}.rar`, RAR(1), RAR(3)), says: '' },
  { what: 'a volume listed twice in a set without another', files: whole(RAR(1), RAR(1), RAR(3)), says: '' },
  { what: 'a file named by its season alone beside an old-style set of its name', files: whole('Show.rar', 'Show.r00', 'Show.S01'), says: '' },
  { what: 'a 7z set without a volume', files: whole(`${FILM}.7z.001`, `${FILM}.7z.003`), says: '' },
  { what: 'number-named files without a number', files: whole('3f9a1c7e5b2d4f60.001', '3f9a1c7e5b2d4f60.003'), says: '' },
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

test('duplicate-segment RAR NZB checks only first-occurrence posting articles and ignores missing second-posting duplicates', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <file subject="&quot;${RAR(1)}&quot; yEnc (1/4)"><segments>
    <segment bytes="700000" number="1">dup-p1-1a@fake</segment>
    <segment bytes="700000" number="1">dup-p1-1b@fake</segment>
    <segment bytes="700000" number="2">dup-p1-2a@fake</segment>
    <segment bytes="700000" number="2">dup-p1-2b@fake</segment>
    <segment bytes="700000" number="3">dup-p1-3a@fake</segment>
    <segment bytes="700000" number="3">dup-p1-3b@fake</segment>
    <segment bytes="700000" number="4">dup-p1-4a@fake</segment>
    <segment bytes="700000" number="4">dup-p1-4b@fake</segment>
  </segments></file>
  <file subject="&quot;${RAR(2)}&quot; yEnc (1/4)"><segments>
    <segment bytes="700000" number="1">dup-p2-1a@fake</segment>
    <segment bytes="700000" number="2">dup-p2-2a@fake</segment>
    <segment bytes="700000" number="3">dup-p2-3a@fake</segment>
    <segment bytes="700000" number="4">dup-p2-4a@fake</segment>
    <segment bytes="700000" number="1">dup-p2-1b@fake</segment>
    <segment bytes="700000" number="2">dup-p2-2b@fake</segment>
    <segment bytes="700000" number="3">dup-p2-3b@fake</segment>
    <segment bytes="700000" number="4">dup-p2-4b@fake</segment>
  </segments></file>
</nzb>`;
  // Only posting-1 (*a) articles exist on Usenet; posting-2 (*b) articles are missing (430).
  const articles = new Map<string, Buffer>([
    ['dup-p1-1a@fake', rar5VideoFirstArticle(0)],
    ['dup-p1-2a@fake', Buffer.alloc(100, 0x41)],
    ['dup-p1-3a@fake', Buffer.alloc(100, 0x41)],
    ['dup-p1-4a@fake', Buffer.alloc(100, 0x41)],
    ['dup-p2-1a@fake', Buffer.alloc(100, 0x41)],
    ['dup-p2-2a@fake', Buffer.alloc(100, 0x41)],
    ['dup-p2-3a@fake', Buffer.alloc(100, 0x41)],
    ['dup-p2-4a@fake', Buffer.alloc(100, 0x41)],
  ]);
  const news = await startFakeNntp({ articles });
  try {
    const url = 'http://indexer.invalid/dup-rar-posting1-only.nzb';
    cacheNzbContent(url, xml);
    const { result, asked } = await checked({ url, provider: news.provider(), state: news.state }, FILM);
    assert.equal(result.status, 'verified_stored', result.message);
    assert.ok(asked > 0);
    const touched: string[] = [...news.state.reads, ...news.state.stats];
    assert.ok(touched.every(id => !id.endsWith('b@fake')), `unexpected second-posting article requested: ${touched.join(', ')}`);
  } finally {
    await news.close();
  }
});

test('a file with repeated positive numbers and a gap passes the hole check (duplicate-number pass rule) while header reads still use deduplicated segments', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <file subject="&quot;${RAR(1)}&quot; yEnc (1/4)"><segments>
    <segment bytes="700000" number="1">gap-p1-1a@fake</segment>
    <segment bytes="700000" number="1">gap-p1-1b@fake</segment>
    <segment bytes="700000" number="2">gap-p1-2a@fake</segment>
    <segment bytes="700000" number="2">gap-p1-2b@fake</segment>
    <segment bytes="700000" number="4">gap-p1-4a@fake</segment>
    <segment bytes="700000" number="4">gap-p1-4b@fake</segment>
  </segments></file>
  <file subject="&quot;${RAR(2)}&quot; yEnc (1/4)"><segments>
    <segment bytes="700000" number="1">gap-p2-1a@fake</segment>
    <segment bytes="700000" number="2">gap-p2-2a@fake</segment>
    <segment bytes="700000" number="3">gap-p2-3a@fake</segment>
    <segment bytes="700000" number="4">gap-p2-4a@fake</segment>
  </segments></file>
</nzb>`;
  // Only first-occurrence (*a) articles exist on Usenet; duplicate (*b) articles are missing (430).
  const articles = new Map<string, Buffer>([
    ['gap-p1-1a@fake', rar5VideoFirstArticle(0)],
    ['gap-p1-2a@fake', Buffer.alloc(100, 0x41)],
    ['gap-p1-4a@fake', Buffer.alloc(100, 0x41)],
    ['gap-p2-1a@fake', Buffer.alloc(100, 0x41)],
    ['gap-p2-2a@fake', Buffer.alloc(100, 0x41)],
    ['gap-p2-3a@fake', Buffer.alloc(100, 0x41)],
    ['gap-p2-4a@fake', Buffer.alloc(100, 0x41)],
  ]);
  const news = await startFakeNntp({ articles });
  try {
    const url = 'http://indexer.invalid/dup-rar-dup-gap.nzb';
    cacheNzbContent(url, xml);
    const { result, asked } = await checked({ url, provider: news.provider(), state: news.state }, FILM);
    assert.doesNotMatch(result.message, /leaves out/);
    assert.notEqual(result.sourceOnly, true);
    assert.equal(result.status, 'verified_stored', result.message);
    assert.ok(asked > 0, 'the check goes on to read headers and sample Usenet');
    const touched: string[] = [...news.state.reads, ...news.state.stats];
    assert.ok(touched.includes('gap-p1-1a@fake'), 'first-occurrence header article is read');
    assert.ok(touched.every(id => !id.endsWith('b@fake')), `unexpected second-posting article requested: ${touched.join(', ')}`);
  } finally {
    await news.close();
  }
});
