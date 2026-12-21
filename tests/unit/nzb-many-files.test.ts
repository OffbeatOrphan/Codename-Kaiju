// An NZB is read as the stream list opens, before anyone picks a Source: one that lists tens of thousands of files, or whose
// tags do not end, is read once and holds nothing up. What its files are taken for is pinned beside it.
// Goes through the functions the Health check, the cleanup and the prepare call.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameEpisodeFiles } from '../../src/archive/episodeRename.ts';
import { unscrambleNzb } from '../../src/archive/unscramble.ts';
import { cleanNzb } from '../../src/backends/nzbCleanup.ts';
import { archiveSets } from '../../src/health/archiveGrouper.ts';
import { videoFilesOf } from '../../src/health/fileClassifier.ts';
import { holeInArchive, holeInVideo } from '../../src/health/nzbHoles.ts';

const MANY = 20_000;
/** Of the processor's own time, so a busy machine fails nothing. */
const LIMIT_MS = 1500;

/** A file whose articles are numbered 1 to `count`. */
const file = (name: string, bytes = 100, count = 1) =>
  ({ subject: `"${name}" yEnc (1/${count})`, segments: Array.from({ length: count }, (_, i) => ({ messageId: `${name}-${i + 1}`, bytes, number: i + 1 })) });
const many = (name: (i: number) => string, count = MANY) => Array.from({ length: count }, (_, i) => file(name(i)));
const tag = (name: string, i: number | string = 1) => `<file subject="&quot;${name}&quot;"><segments><segment bytes="100" number="1">a${i}@x</segment></segments></file>\n`;
const nzbOf = (files: string) => `<nzb>\n${files}</nzb>`;

const READS: [what: string, read: () => unknown][] = [
  ['an archive set for each file', () => archiveSets(many(i => `set${i}.part1.rar`))],
  ['one archive set of them all', () => archiveSets(many(i => `set.part${i}.rar`, 3 * MANY))],
  ['random names', () => archiveSets(many(i => `${String(i).padStart(20, 'a')}`))],
  ['half of the videos named as samples', () => videoFilesOf(many(i => `${i}${i % 2 ? '.sample' : ''}.mkv`, 5 * MANY), 'Sample')],
  ['videos, for a hole', () => holeInVideo(many(i => `Film${i}.mkv`), many(i => `Film${i}.mkv`).map((_, i) => `Film${i}.mkv`), many(i => `Film${i}.mkv`))],
  ['archive sets with a volume left out, for a hole', () => {
    const files = Array.from({ length: MANY }, (_, i) => file(`set${Math.floor(i / 2)}.part${i % 2 ? 3 : 1}.rar`));
    return holeInArchive(files, files);
  }],
  ['a long run of marks after an episode', () => holeInVideo([file('a.mkv'), file('b.mkv')], [`S01E01${'-'.repeat(100_000)}.mkv`, 'S01E02.mkv'], [], 'S01E02')],
  ['file tags that never end', () => renameEpisodeFiles(`<nzb>${'<file-'.repeat(MANY * 3)}`, 4, 7, 'Show')],
  ['file tags that never end, a subject in each', () => renameEpisodeFiles(`<nzb>${'<file subject='.repeat(MANY * 3)}`, 4, 7, 'Show')],
  ['episodes to rename', () => renameEpisodeFiles(nzbOf(Array.from({ length: MANY }, (_, i) => tag(`Show.S0407.${i}.mkv`, i)).join('')), 4, 7, 'Show')],
  ['samples in files that never close', () => renameEpisodeFiles(`<nzb>${'<file subject="a.sample.mkv"><segment bytes="1" number="1">x</segment>'.repeat(MANY)}`, 4, 7, 'Sample')],
  ['article tags that never end', () => unscrambleNzb(nzbOf(`<file subject="a.10">${'<segment '.repeat(MANY * 3)}></file>`), [], 1000)],
  ['files that never close, for Unscramble', () => unscrambleNzb(`<nzb>${'<file subject="a.10">'.repeat(MANY * 3)}`, [], 1000)],
  ['one Scrambled RAR set of them all', () => unscrambleNzb(nzbOf(Array.from({ length: 3 * MANY }, (_, i) => tag(`a.${10 + (i % 900)}`, i)).join('')), [], 1000)],
  ['an archive set for each file, in the cleanup', () => cleanNzb(nzbOf(Array.from({ length: MANY }, (_, i) => tag(`set${i}.part1.rar`, i)).join('')), { title: 'Film' })],
];
for (const [what, read] of READS) {
  test(`an NZB of thousands of files or tags is read at once: ${what}`, async () => {
    const start = process.cpuUsage();
    await read();
    const ms = process.cpuUsage(start).user / 1000;
    assert.ok(ms < LIMIT_MS, `it took ${Math.round(ms)} ms, over ${LIMIT_MS}`);
  });
}

test('more files than a call can be given are still told from their samples', () => {
  const files = [...many(i => `${i}.nfo`, 200_000), file('Film.mkv', 1000), file('Film.sample.mkv', 10)];
  assert.deepEqual(videoFilesOf(files, 'The.Sample.Film').map(f => f.subject), ['"Film.mkv" yEnc (1/1)']);
});

test('a volume left out of one set is no hole when another set has it at about its size', () => {
  const set = (name: string, parts: number[], bytes: number) => parts.map(n => file(`${name}.part${n}.rar`, bytes));
  const hole = (other: ReturnType<typeof set>) => holeInArchive([...set('a', [1, 2, 4], 100), ...other], [...set('a', [1, 2, 4], 100), ...other])?.file;
  const lacking = set('a', [1, 2, 4], 100);
  assert.equal(holeInArchive(lacking, lacking)?.file, 'a.part3.rar');
  assert.equal(hole(set('b', [1, 2, 3, 4], 100)), undefined, 'the other set is whole');
  for (const [bytes, found] of [[49, 'a.part3.rar'], [50, undefined], [200, undefined], [201, 'a.part3.rar']] as const) {
    const other = set('b', [1, 3, 4], bytes);
    const files = [...lacking, ...other];
    assert.equal(holeInArchive(files, files)?.file, found, `the other's volume has ${bytes} bytes`);
  }
});

test('a pack named with no E is renamed in its subjects alone', () => {
  const nzb = `<nzb><!-- kept -->\n${tag('Show.S0406.mkv')}<file poster="a&gt;b" subject='x'></file>\n${tag('Show.S0407.A&amp;B.mkv', 2)}${tag('notes.nfo', 3)}</nzb>`;
  const out = renameEpisodeFiles(nzb, 4, 7, 'Show');
  assert.equal(out.renamed, 2);
  assert.equal(out.nzb, nzb.replace('S0406', 'S04E06').replace('S0407', 'S04E07'));
});
