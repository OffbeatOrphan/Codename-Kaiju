// An NZB is read as soon as a stream list opens, before anyone picks a Source, so no text in one may hold the app up: the
// time to read it grows with its length, never with its square. What an ordinary NZB gives is pinned beside it.
// Goes through the callers: the file classifier, the Health check's NZB reader and the cleanup before AltMount.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanNzb } from '../../src/backends/nzbCleanup.ts';
import { extractFilename, isCompressedArchive, isVideoFile } from '../../src/health/fileClassifier.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { downloadAndParseNzb } from '../../src/health/nzbParser.ts';
import { captureLogs } from './capture-logs.ts';

/** Long enough that text read again from each of its characters takes seconds; read once, it takes a few ms. */
const LONG = 60_000;
/** Of the processor's own time, so a busy machine fails nothing. */
const LIMIT_MS = 400;
const long = (piece: string) => piece.repeat(Math.ceil(LONG / piece.length));

async function quickly(what: string, run: () => unknown): Promise<void> {
  const start = process.cpuUsage();
  await run();
  const ms = process.cpuUsage(start).user / 1000;
  assert.ok(ms < LIMIT_MS, `${what} took ${Math.round(ms)} ms, over ${LIMIT_MS}`);
}

// --- The file classifier ---

test('an ordinary subject gives its file name, from quotes, brackets or the words themselves', () => {
  const names: [subject: string, name: string][] = [
    ['[1/50] - "Movie.2024.mkv" yEnc (1/245)', 'Movie.2024.mkv'],
    ['Movie.2024.mkv.part001.rar (1/96)', 'Movie.2024.mkv.part001.rar'],
    ['[01/47] - Movie.2024.part01.rar yEnc (1/96)', 'Movie.2024.part01.rar'],
    ['Movie.2024.part01.rar   yEnc  (1/96)', 'Movie.2024.part01.rar'],
    ['Movie 2024 yEnc (1/2) yEnc (1/96)', 'Movie 2024 yEnc'],
    ['Movie  2024   (1/96)', 'Movie  2024'],
    ['[Group]-[Filename.mkv]-[1/15] - "" yEnc (1/9)', 'Filename.mkv'],
    ['[Group]-[[Tag] Film.MKV]-[1/15] - ""', '[Group]-[[Tag] Film.MKV]-[1/15] - ""'],
    ['[Group [Tag Film.r100]-[1/15] - ""', 'Group [Tag Film.r100'],
    ['[.mkv] [a.mkv]', 'a.mkv'],
    ['[Show.S01]-[name.s00]-[6/13] - "" yEnc (1/5)', 'name.s00'],
    ['[Show.S01] Show.S01E01 (1/5)', '[Show.S01] Show.S01E01'],
    ['"" "  " plain name', '"" "  " plain name'],
    ['', ''],
  ];
  for (const [subject, name] of names) assert.equal(extractFilename(subject), name, subject);
  assert.equal(isVideoFile('[Group]-[Filename.mkv]-[1/15] - ""'), true);
  assert.equal(isVideoFile('[Group]-[Filename-sample.mkv]-[1/15] - ""'), false);
  assert.equal(isCompressedArchive('[Show.S01]-[name.s00]-[6/13] - ""'), true);
  assert.equal(isCompressedArchive('[01/47] - Movie.part01.rar yEnc (1/96)'), true);
});

/** Subjects made to be read again and again: each is one short piece repeated, with what comes before and after it. */
const HOSTILE_SUBJECTS: [what: string, subject: string][] = [
  ['brackets that never close', long('[')],
  ['brackets that never close, each before a video ending', long('[a.mkv')],
  ['brackets that close on no known ending', `${long('[')}a.xyz]`],
  ['brackets before an old RAR part with no count', `${long('[')}a.s00]`],
  ['closed brackets', long('[a]')],
  ['closed brackets with counts', long('[a]-[1/2]')],
  ['nested brackets', long('[a[b]')],
  ['spaces inside a name', `a${' '.repeat(LONG)}b`],
  ['spaces before a count cut off', `a${' '.repeat(LONG)}(1/`],
  ['spaces after yEnc', `a yEnc${' '.repeat(LONG)}b`],
  ['spaces after a bracketed name, then two lines', `[a]-[1/2]-${' '.repeat(LONG)}b\nc`],
  ['the word yEnc again and again', long('yEnc ')],
  ['the word yEnc again and again before a bracket with no count', `${long('yEnc ')}(x)`],
  ['counts cut off', long('(1/')],
  ['counts', long('(1/2)')],
  ['digits', `(${'1'.repeat(LONG)}`],
  ['quotes', long('"')],
  ['quotes around spaces', long('" ')],
  ['dots and digits', long('.1')],
  ['RAR endings', long('.r11')],
];

for (const [what, subject] of HOSTILE_SUBJECTS) {
  test(`the file classifier reads a very long subject at once: ${what}`, async () => {
    await quickly('the file name', () => extractFilename(subject));
    await quickly('whether it is a video or an archive', () => [isVideoFile(subject), isCompressedArchive(subject)]);
  });
}

// --- The cleanup before AltMount ---

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
/** An NZB of one file a subject, each with `segments` articles. */
const nzbOf = (subjects: string[], segments = 8, head = '') => `<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
${head}${subjects.map((subject, f) => `<file poster="p" date="1" subject="${attr(subject)}"><groups><group>a.b</group></groups><segments>
${Array.from({ length: segments }, (_, i) => `<segment bytes="700000" number="${i + 1}">f${f}s${i + 1}@x</segment>`).join('\n')}
</segments></file>`).join('\n')}
</nzb>
`;

test('the cleanup keeps the film and drops the rest by the names in ordinary subjects', () => {
  const kept = (subjects: string[]) => cleanNzb(nzbOf(subjects), { title: 'Film' }).pieces.filter((id) => id.endsWith('s1@x'));
  // Unquoted names, a bracketed name with empty quotes, and one after its release's tag: the film stays, the rest goes.
  assert.deepEqual(kept(['[1/2] - Film.2026.mkv   yEnc 123 (1/8)', '[2/2] - Film.2026.nfo yEnc 123 (1/8)']), ['f0s1@x']);
  assert.deepEqual(kept(['[rel[NZB].nfo]-[1/2] - "" yEnc (1/8)', '[Film.mkv]-[2/2] - "" yEnc (1/8)']), ['f1s1@x']);
  assert.deepEqual(kept(['[tag] - [1/2] -   Film.part1.rar yEnc (1/8)', '[tag] - [2/2] - Film.par2 yEnc (1/8)']), ['f0s1@x']);
});

test('the articles past the count a subject gives after yEnc are set aside', () => {
  const extras = (subject: string) => cleanNzb(nzbOf([subject]), { title: 'Film' }).extras;
  assert.deepEqual(extras('"Film.mkv" yEnc (1/7)'), ['f0s8@x']);
  assert.deepEqual(extras('"Film.mkv" YENC 123456 (1/7)'), ['f0s8@x']);
  assert.deepEqual(extras('"Film.mkv" yEnc yEnc (1/7) yEnc (1/8)'), ['f0s8@x'], 'the first count after the word');
  assert.deepEqual(extras('(1/7) "Film.mkv" yEnc (1/8)'), [], 'a count before the word is another');
  assert.deepEqual(extras('"Film.mkv" yEnc (x) (1/7)'), [], 'nor one behind other brackets');
  assert.deepEqual(extras('"Film.mkv" yEnc (x) yEnc (1/7)'), ['f0s8@x']);
  assert.deepEqual(extras('"Film.mkv" notyEnc (1/7)'), []);
  assert.deepEqual(extras('"Film.mkv" (1/7)'), []);
});

for (const [what, subject] of HOSTILE_SUBJECTS) {
  test(`the cleanup reads a very long subject at once: ${what}`, async () => {
    const nzb = nzbOf([subject]);
    await quickly('the cleanup', () => cleanNzb(nzb, { title: 'Film' }));
  });
}

// --- The Health check's NZB reader ---

let asked = 0;
/** The NZB read as the Health check reads it, its download already kept. */
async function parsed(nzb: string, query = '') {
  const url = `http://indexer.invalid/${++asked}${query}`;
  cacheNzbContent(url, nzb);
  let result!: Awaited<ReturnType<typeof downloadAndParseNzb>>;
  await captureLogs(async () => { result = await downloadAndParseNzb(url, 'test'); });
  return result;
}
const withHead = (head: string, declared = '<?xml version="1.0" encoding="UTF-8"?>') =>
  nzbOf(['"Film.mkv" yEnc (1/2)'], 2, `<head>${head}</head>\n`).replace(/^<\?xml[^>]*>/, declared);
const password = async (nzb: string, query?: string) => (await parsed(nzb, query)).password?.value;

test('an ordinary NZB gives its files, articles and password', async () => {
  const { files, password: found } = await parsed(withHead('<meta type="title">Film</meta><meta type="password">pass word</meta>'));
  assert.deepEqual(found, { value: 'pass word', from: 'nzb' });
  assert.deepEqual(files.map((file) => file.subject), ['"Film.mkv" yEnc (1/2)']);
  const articles = files[0].segments.map((s) => [s.messageId, s.bytes, s.number]);
  assert.deepEqual(articles, [['f0s1@x', 700000, 1], ['f0s2@x', 700000, 2]]);
  assert.equal(await password(withHead('')), undefined);
});

test('the spaces around a password are cut off and those inside it stay', async () => {
  assert.equal(await password(withHead('<meta type="password"> \n\u00a0 a  b \u2003\n</meta>')), 'a  b');
  assert.equal(await password(withHead('<meta type="password">   </meta>')), undefined);
});

test('password metadata AltMount would read otherwise is not counted', async () => {
  assert.equal(await password(withHead('<meta type="password">a&amp;b</meta>')), undefined);
  assert.equal(await password(withHead('<meta type="password"><![CDATA[ab]]></meta>')), undefined);
  assert.equal(await password(withHead(`<META note='a > b' other=">" type="password">a&amp;b</META>`)), undefined, 'a quoted > does not end the tag');
  assert.equal(await password(withHead('<meta type="title">a&amp;b</meta><meta type="password">ab</meta>')), 'ab', 'another meta may');
  assert.equal(await password(withHead('<meta type="password"/><meta type="pwd">ab</meta>')), 'ab');
  assert.equal(await password(withHead('<metadata type="password">a&amp;b</metadata><meta type="password">ab</meta>')), 'ab');
  // A tag cut off in a comment, a quote open in it: the meta after it is still seen.
  assert.equal(await password(withHead('<!-- <meta " > <meta \' --><meta type="password">a&amp;b</meta>')), undefined);
});

test('a password outside ASCII counts only when the NZB names no other encoding than UTF-8', async () => {
  const meta = '<meta type="password">pä</meta>';
  assert.equal(await password(withHead(meta)), 'pä');
  assert.equal(await password(withHead(meta, '<?xml version="1.0"?>')), 'pä');
  assert.equal(await password(withHead(meta, '<?xml version="1.0" encoding = \'ISO-8859-1\'?>')), undefined);
});

test('a password in the address of the NZB is found', async () => {
  assert.equal(await password(withHead(''), '/Film{{word}}.nzb'), 'word');
  assert.equal(await password(withHead(''), '/Film{{{word}}}.nzb'), '{word');
  assert.equal(await password(withHead(''), '/Film{{}}a}}.nzb'), '}}a');
  assert.equal(await password(withHead(''), '/Film{{}}.nzb?password=other'), 'other');
});

const HOSTILE_HEADS: [what: string, head: string][] = [
  ['spaces inside a password', `<meta type="password">a${' '.repeat(LONG)}b</meta>`],
  // The one ' at the end is never closed, so none of the tags before it ends: each is read to the end of the NZB.
  ['meta tags that never end, in a comment', `<!-- ${long('<meta ')}' -->`],
  ['meta tags that never end, a > quoted in each', `<!-- ${long('<meta " >" ')}' -->`],
  ['meta tags that never end, a quote open at every other one', `<!-- ${long('<meta " ')}' -->`],
  ['meta tags', long('<meta type="title">a</meta>')],
  ['empty password metas', long('<meta type="password"/>')],
  ['XML declarations that never name an encoding', `<meta type="password">pä</meta><?x ${long('<?xml ').repeat(3)}?>`],
  ['XML declarations with the encoding cut off', `<meta type="password">pä</meta><?x ${long('<?xml encoding ').repeat(3)}?>`],
];

for (const [what, head] of HOSTILE_HEADS) {
  test(`the Health check reads a very long NZB head at once: ${what}`, async () => {
    // Broken XML is refused as before: only the time counts here.
    await quickly('the NZB', () => parsed(withHead(head)).catch(() => undefined));
  });
}

test('the Health check reads a very long NZB address at once', async () => {
  await quickly('the address', () => parsed(withHead(''), `/${long('{')}.nzb`));
});

test('the Health check deduplicates repeated positive segment numbers per file while keeping <= 0 untouched', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <file poster="p" date="1" subject="&quot;Interleaved.rar&quot; yEnc (1/3)"><segments>
    <segment bytes="700000" number="2">i-2a@x</segment>
    <segment bytes="700001" number="2">i-2b@x</segment>
    <segment bytes="700000" number="1">i-1a@x</segment>
    <segment bytes="700001" number="1">i-1b@x</segment>
    <segment bytes="700000" number="3">i-3a@x</segment>
    <segment bytes="700001" number="3">i-3b@x</segment>
  </segments></file>
  <file poster="p" date="1" subject="&quot;NonPositive.rar&quot; yEnc (1/4)"><segments>
    <segment bytes="700000" number="0">z1@x</segment>
    <segment bytes="700000" number="0">z2@x</segment>
    <segment bytes="700000">m1@x</segment>
    <segment bytes="700000" number="-1">n1@x</segment>
    <segment bytes="700000" number="-1">n2@x</segment>
    <segment bytes="700000" number="1">p1a@x</segment>
    <segment bytes="700000" number="1">p1b@x</segment>
  </segments></file>
</nzb>`;
  const { files } = await parsed(xml);
  const firstArticles = files[0].segments.map(s => [s.number, s.messageId, s.bytes]);
  assert.deepEqual(firstArticles, [[1, 'i-1a@x', 700000], [2, 'i-2a@x', 700000], [3, 'i-3a@x', 700000]]);
  assert.equal(files[0].hadDuplicateNumbers, true);
  assert.deepEqual(
    files[1].segments.map(s => [s.number, s.messageId]),
    [[-1, 'n1@x'], [-1, 'n2@x'], [0, 'z1@x'], [0, 'z2@x'], [0, 'm1@x'], [1, 'p1a@x']],
  );
  assert.equal(files[1].hadDuplicateNumbers, true);
});

test('the Health check ignores empty and self-closing segment tags when deduplicating positive numbers', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <file poster="p" date="1" subject="&quot;SingleValid.rar&quot; yEnc (1/2)"><segments>
    <segment bytes="700000" number="1"/>
    <segment bytes="700000" number="1">real-1@x</segment>
    <segment bytes="700000" number="2"></segment>
    <segment bytes="700000" number="2">real-2@x</segment>
  </segments></file>
  <file poster="p" date="1" subject="&quot;WithDup.rar&quot; yEnc (1/1)"><segments>
    <segment bytes="700000" number="1"></segment>
    <segment bytes="700000" number="1">first-1@x</segment>
    <segment bytes="700000" number="1">dup-1@x</segment>
  </segments></file>
</nzb>`;
  const { files } = await parsed(xml);
  const singleArticles = files[0].segments.map(s => [s.number, s.messageId]);
  assert.deepEqual(singleArticles, [[1, 'real-1@x'], [2, 'real-2@x']]);
  assert.equal(files[0].hadDuplicateNumbers, undefined);
  const dupArticles = files[1].segments.map(s => [s.number, s.messageId]);
  assert.deepEqual(dupArticles, [[1, 'first-1@x']]);
  assert.equal(files[1].hadDuplicateNumbers, true);
});
