// Search Flow: the loose rule (the inherited isTextSearchMatch) decides what
// stays in a title's list, the strict rule only sorts: a Source that
// passes strict is sure, one the loose rule keeps alone is maybe. The strict rule is tested on a shared table of real
// release names, tests/fixtures/release-names/.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { strictMatch, looseMatch, searchFlow, markSources, sureFirst, flowTitleOf, videoProof, withFlowTitle, nameKeeps, type FlowTitle } from '../../src/parsers/searchFlow.ts';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { deduplicateAndPreFilter, applyUserFilters } from '../../src/addon/resultProcessor.ts';

interface Row { release: string; type: string; label: string; date: string; other: string; right: string; strict: string; loose: string }

/** The shared release-name table, one row per real release name and the title it was matched against. */
function table(): Row[] {
  const [head, ...lines] = fs.readFileSync(new URL('../fixtures/release-names/table.tsv', import.meta.url), 'utf8').trimEnd().split('\n');
  const cols = head.split('\t');
  return lines.map(line => Object.fromEntries(line.split('\t').map((v, i) => [cols[i], v])) as unknown as Row);
}

/** A row's title as Codename: Kaiju knows it: a film's name and year, an episode's show, season, episode and air date. */
function titleOf(row: Row): FlowTitle {
  const otherNames = row.other ? row.other.split('|') : [];
  if (row.type === 'movie') return { type: 'movie', name: row.label, otherNames, year: row.date.slice(0, 4) };
  const m = /^(.*) S(\d+)E(\d+)$/.exec(row.label);
  return m
    ? { type: 'series', name: m[1], otherNames, season: Number(m[2]), episode: Number(m[3]), aired: row.date }
    : { type: 'series', name: row.label, otherNames, aired: row.date };
}

test('the strict rule gives every row of the shared table its answer', () => {
  const rows = table();
  assert.ok(rows.length >= 60, 'the table holds the real release names');
  for (const row of rows) {
    const { ok, why } = strictMatch(row.release, titleOf(row));
    assert.equal(ok ? 'pass' : why, row.strict, `${row.release} as ${row.label}`);
  }
});

test('the loose rule gives every row of the shared table its answer', () => {
  for (const row of table()) assert.equal(looseMatch(row.release, titleOf(row)) ? 'keep' : 'drop', row.loose, `${row.release} as ${row.label}`);
});

test('the strict rule passes a release whose name was mis-decoded and its accents then dropped', () => {
  // As seen in a real search: Kuruluş's UTF-8 read as Windows-1252 (KuruluÅŸ), then made plain
  const title: FlowTitle = { type: 'series', name: 'Kuruluş Osman', season: 6, episode: 30, aired: '2025-06-04' };
  assert.deepEqual(strictMatch('KuruluAY.Osman.S06E30.1080p.ATR.WEB-DL.AAC2.0.H.264-AJ', title),
    { ok: true, why: '', fits: 'the name and episode fit' });
});

test('a chain of episodes names only its own; a range names every one between its ends', () => {
  // Invented names, the same as the quick check's copy is tested on (test_episode_markers_no_recording_holds)
  const title: FlowTitle = { type: 'series', name: 'Some Show', season: 3, episode: 7 };
  for (const [release, right] of [['Some.Show.S03E06-E08.1080p.WEB', true], ['Some.Show.S03E06E07.1080p', true],
    ['Some.Show.S03E06E08.1080p', false], ['Some.Show.S03E05E06-E08.1080p', true]] as const) {
    assert.equal(strictMatch(release, title).ok, right, release);
  }
});

test('wide episode and season ranges pass through UsenetSearcher and markSources without expanding a list', async () => {
  const onePiece = 'One.Piece.S01E0001-E1100.1080p';
  const overlap = 'Some.Show.S01E01-E03.S01E02-E05.1080p';
  const many = 'Some.Show.' + Array.from({ length: 30 }, (_, k) => `S${String(k + 1).padStart(2, '0')}E0001-E9999`).join('.');
  const wideSeason = 'Some.Show.S001-S999.1080p';
  const indexer = await fakeIndexer([onePiece, overlap, many, wideSeason], []);
  try {
    const searcher = new UsenetSearcher({ name: 'FakeIdx', url: indexer.url, apiKey: 'k', enabled: true, local: true });
    const animeTitle: FlowTitle = { type: 'series', name: 'One Piece', season: 1, episode: 500 };
    const showTitle: FlowTitle = { type: 'series', name: 'Some Show', season: 1, episode: 4 };
    const started = performance.now();

    const animeFound = await withFlowTitle(animeTitle, () => searcher.searchTVShowPacks('One Piece', 1, 500, 1100, undefined, undefined, undefined, undefined));
    const animeHit = animeFound.find(r => r.title === onePiece);
    assert.ok(animeHit, 'One Piece S01E0001-E1100 kept by UsenetSearcher');
    assert.equal(animeHit.estimatedEpisodeSize, Math.round(animeHit.size / 1100));
    const pastEnd = await withFlowTitle({ ...animeTitle, episode: 1101 }, () => searcher.searchTVShowPacks('One Piece', 1, 1101, 1100, undefined, undefined, undefined, undefined));
    assert.equal(pastEnd.find(r => r.title === onePiece), undefined);

    const showFound = await withFlowTitle(showTitle, () => searcher.searchTVShowPacks('Some Show', 1, 4, 10, undefined, undefined, undefined, undefined));
    const overlapHit = showFound.find(r => r.title === overlap);
    assert.ok(overlapHit, 'overlapping spans kept by UsenetSearcher');
    assert.equal(overlapHit.estimatedEpisodeSize, Math.round(overlapHit.size / 5));
    const manyHit = showFound.find(r => r.title === many);
    assert.ok(manyHit, 'wide 40-span release kept by UsenetSearcher');
    assert.equal(manyHit.estimatedEpisodeSize, Math.round(manyHit.size / 9999));

    const [markedAnime] = markSources([{ title: onePiece }], animeTitle);
    assert.equal(markedAnime.flow, 'sure');
    const [markedMany] = markSources([{ title: many }], { type: 'series', name: 'Some Show', season: 1, episode: 500 });
    assert.equal(markedMany.flow, 'sure');
    const [markedSeason] = markSources([{ title: wideSeason }], { type: 'series', name: 'Some Show', season: 500, episode: 1 });
    assert.equal(markedSeason.flow, 'sure');

    assert.ok(performance.now() - started < 500);
  } finally {
    indexer.close();
  }
});

test('an episode written with no E is read: S0407 is S04E07 and S01071 is S01E71', () => {
  // Invented names but The Wire's, the same as the quick check's copy is tested on (test_an_episode_written_with_no_e)
  const wire = (season: number, episode: number): FlowTitle => ({ type: 'series', name: 'The Wire', season, episode });
  for (const [release, season, episode, why] of [
    ['The.Wire.S0407.1080p.BluRay.DD5.1.x264-CtrlHD', 4, 7, ''],
    ['The.Wire.S0407.mkv', 4, 7, ''],
    ['the wire s01071 720p', 1, 71, ''],
    ['The.Wire.S0407.mkv', 4, 8, 'it is S04E07, not S04E08'],
    ['The.Wire.S01071.mkv', 10, 71, 'it is S01E71, not S10E71'],
    // Only where no episode is written plainly
    ['The.Wire.S04E08.S0407.mkv', 4, 7, 'it is S04E08, not S04E07'],
    ['The.Wire.4x08.S0407.mkv', 4, 7, 'it is S04E08, not S04E07'],
    // A year is no episode, nor is a longer number, a resolution or the end of another word
    ['The.Wire.S2024.1080p.mkv', 20, 24, 'the name "The Wire" is not followed by a season or episode'],
    ['The.Wire.S1987.1080p.mkv', 19, 87, 'the name "The Wire" is not followed by a season or episode'],
    ['The.Wire.S040712.mkv', 4, 7, 'the name "The Wire" is not followed by a season or episode'],
    ['The.Wire.S1080p.mkv', 10, 80, 'the name "The Wire" is not followed by a season or episode'],
    ['The.Wire.XS0407.mkv', 4, 7, 'the name "The Wire" is not followed by a season or episode'],
    ['The.Wire.S04.1080p-S1234', 4, 7, ''], // a season pack stays one
  ] as const) assert.equal(strictMatch(release, wire(season, episode)).why, why, `${release} as S${season}E${episode}`);
});

test('a hidden release whose video file is named S0407 goes from maybe to sure, and another episode\'s does not', () => {
  const title: FlowTitle = { type: 'series', name: 'The Wire', season: 4, episode: 7 };
  const [maybe] = markSources([{ title: '9f3a07bce41d' }], title);
  assert.equal(maybe.flow, 'maybe');
  assert.deepEqual([videoProof(maybe, 'The.Wire.S0407.mkv', title)?.flow, videoProof(maybe, 'The.Wire.S0407.mkv', title)?.proof], ['sure', 'nzb video']);
  assert.equal(videoProof(maybe, 'The.Wire.S0408.mkv', title), undefined);
});

test('a release named S0407 is kept by the name filter and marked sure; extra proof never makes another episode\'s sure', () => {
  const title: FlowTitle = { type: 'series', name: 'The Wire', season: 4, episode: 7 };
  const right = 'The.Wire.S0407.1080p.BluRay.DD5.1.x264-CtrlHD', other = 'The.Wire.S0408.1080p.BluRay.DD5.1.x264-CtrlHD';
  assert.equal(withFlowTitle(title, () => nameKeeps('The Wire', right)), true);
  assert.deepEqual(markSources([{ title: right }, { title: other, foundBy: ['id:tvdb'] }], title).map(s => s.flow), ['sure', 'maybe']);
});

/** The first row of the table for this release and label. */
function row(release: string, label: string): Row {
  const found = table().find(r => r.release === release && r.label === label);
  assert.ok(found, `${release} as ${label} is in the table`);
  return found;
}

test('an obscure real release the strict rule fails stays as a maybe, with the strict rule\'s why', () => {
  const joker = row('Joker 1080p WEB-DL DD5.1 H264 (2019) NL Subs', 'Joker');
  assert.deepEqual(searchFlow(joker.release, titleOf(joker)), { flow: 'maybe', why: 'the name "Joker" is not followed by a year (2019 wanted)' });
  const matrix = row('The Matrix 1 (1999).English.1080p-NoGroup', 'The Matrix');
  assert.equal(searchFlow(matrix.release, titleOf(matrix)).flow, 'maybe');
});

test('a release the strict rule passes is sure, even one the loose rule would drop', () => {
  const reacher = row('REACHER.TV.S01E01.Welcome.to.Margrave.1080p.AMZN.WEB-DL.DDP5.1.H.265-NINJACENTRAL', 'Reacher S01E01');
  assert.equal(reacher.loose, 'drop');
  assert.deepEqual(searchFlow(reacher.release, titleOf(reacher)), { flow: 'sure', why: 'the name and episode fit' });
  const avatar = row('Avatar.2009.{edition-Extended}.1080p.BluRay.DDP.5.1.10bit.H.265-iVy.part01.rar', 'Avatar');
  assert.deepEqual(searchFlow(avatar.release, titleOf(avatar)), { flow: 'sure', why: 'the name and year fit' });
  const pack = row('a.b.mm efnet - req 96401 - Pushing.Daisies.S01.DVDRip - 037 315 - pd.103.dvdrip-rwd.r00', 'Pushing Daisies S01E03');
  assert.deepEqual(searchFlow(pack.release, titleOf(pack)), { flow: 'sure', why: 'the name and season fit (a season pack)' });
});

test('a release neither rule fits is dropped, with why', () => {
  const wick = row('John Wick Chapter 4 2023 1080p AMZN WEB-DL DDP5 1 H 265-ViSTA', 'John Wick');
  assert.deepEqual(searchFlow(wick.release, titleOf(wick)), { flow: 'dropped', why: 'the name "John Wick" is not followed by a year (2014 wanted)' });
});

test('over the whole table no release the strict rule passes is dropped, and every right release the loose rule keeps stays', () => {
  for (const r of table()) {
    const { flow } = searchFlow(r.release, titleOf(r));
    if (r.strict === 'pass') assert.equal(flow, 'sure', r.release);
    if (r.right === 'yes' && r.loose === 'keep') assert.notEqual(flow, 'dropped', r.release);
  }
});

// --------------------------------------------------------------------------- a title's list

/** A Newznab indexer answering a name search (q) and an ID search (imdbid) with its own release names. */
async function fakeIndexer(byName: string[], byId: string[]) {
  const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const sizeOf = (t: string) => [...t].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 997, 7); // one size per release
  const item = (t: string) => `<item><title>${xml(t)}</title><link>http://idx.invalid/nzb/${encodeURIComponent(t)}</link>` +
    `<pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate><newznab:attr name="size" value="${4 * 1024 ** 3 + sizeOf(t) * 10 * 1024 ** 2}"/></item>`;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '', 'http://x');
    const items = u.searchParams.get('imdbid') ? byId : u.searchParams.get('q') ? byName : [];
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(`<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>` +
      `<newznab:response offset="0" total="${items.length}"/>${items.map(item).join('')}</channel></rss>`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/api`, close: () => server.close() };
}

test('a list from an indexer asked by name and by ID keeps every loose match, marks each sure or maybe with why, and the Play entry tries sure first', async () => {
  // Real release names of Joker (2019), and two of other films an answer may hold.
  const geneMige = 'Joker 2019 1080p BluRay x264-GeneMige';
  const nlSubs = 'Joker 1080p WEB-DL DD5.1 H264 (2019) NL Subs'; // the obscure one: the year after the video tags
  const cobolJob = 'Inception.The.Cobol.Job.2010.1080p.BDRip.x264.AC3-ViSiON';
  const amzn = 'Joker (2019) 1080p AMZN.WEB-DL DDP5.1 H264 NL Sub';
  const tigole = 'Joker (2019) (1080p BluRay x265 10bit Tigole)';
  const realStory = 'Oppenheimer The Real Story-2023-1080p WEBRip-LAMA';
  const indexer = await fakeIndexer([nlSubs, geneMige, cobolJob], [tigole, amzn, geneMige, realStory]);
  try {
    const searcher = new UsenetSearcher({ name: 'FakeIdx', url: indexer.url, apiKey: 'k', enabled: true });
    const ctx = { type: 'movie', title: 'Joker', year: '2019' };
    const found = [
      ...await searcher.searchMovie('tt7286456', ctx.title, ctx.year, undefined, undefined, 'text'),
      ...await searcher.searchMovie('tt7286456', ctx.title, ctx.year, undefined, undefined, 'imdb'),
    ];
    // The list path's steps: dedup, Search Flow's marks, the user's filters and sort.
    const pre = deduplicateAndPreFilter(found);
    const list = applyUserFilters(markSources(pre.results, flowTitleOf(ctx)), pre.deprioritizedPacks, { quiet: true });
    assert.deepEqual(new Map(list.map(s => [s.title, [s.flow, s.flowWhy]])), new Map([
      [nlSubs, ['maybe', 'the name "Joker" is not followed by a year (2019 wanted)']],
      [geneMige, ['sure', 'the name and year fit']],
      [tigole, ['sure', 'the name and year fit']], // found by ID
      [amzn, ['sure', 'the name and year fit']],
      [realStory, ['maybe', 'the name "Joker" is not in it; the loose rule does not fit it either']], // found by ID
    ]));
    assert.equal(list.length, 5, 'the Source found both ways is listed once; the other film of the name answer is dropped');
    const best = sureFirst(list).map(s => s.title);
    assert.deepEqual(best.slice(0, 3).sort(), [amzn, geneMige, tigole].sort());
    assert.deepEqual(best.slice(3), list.map(s => s.title).filter(t => t === nlSubs || t === realStory), 'then the maybes, in list order');
    assert.deepEqual(best.slice(0, 3), list.map(s => s.title).filter(t => best.slice(0, 3).includes(t)), 'the sure ones in list order');
  } finally {
    indexer.close();
  }
});

// --------------------------------------------------------------------------- extra proof

/** A row of the table as a Source of a title's list, with what Kaiju Search knows of it. */
function source(r: Row, more: Record<string, unknown> = {}) {
  return { title: r.release, indexerName: 'FakeIdx', size: 4 * 1024 ** 3, ...more };
}

test('a maybe the ID search returned too is sure; the same release found by name alone stays a maybe', () => {
  const joker = row('Joker 1080p WEB-DL DD5.1 H264 (2019) NL Subs', 'Joker');
  const [both] = markSources([source(joker, { foundBy: ['id:imdb', 'name:main'] })], titleOf(joker));
  assert.deepEqual([both.flow, both.proof, both.flowWhy],
    ['sure', 'id', 'the ID search returned it too; by its name alone: the name "Joker" is not followed by a year (2019 wanted)']);
  const [named] = markSources([source(joker, { foundBy: ['name:main'] })], titleOf(joker));
  assert.deepEqual([named.flow, named.proof], ['maybe', undefined]);
});

test('a maybe that fits another TMDB/TVDB name of the title is sure; without that name it stays a maybe', () => {
  const blowOut = row('Blow.Out.Der.Tod.loescht.alle.Spuren.1981.German.EAC3.DL.1080p.BluRay.x265-VECTOR', 'Blow Out');
  // TMDB's German title of Blow Out (1981).
  const [named] = markSources([source(blowOut)], { ...titleOf(blowOut), knownNames: ['Blow Out - Der Tod löscht alle Spuren'] });
  assert.deepEqual([named.flow, named.proof, named.flowWhy], ['sure', 'other name',
    'it fits another name of the title, "Blow Out - Der Tod löscht alle Spuren"; by its name alone: the name "Blow Out" is not followed by a year (1981 wanted); the loose rule does not fit it either']);
  const [unnamed] = markSources([source(blowOut)], titleOf(blowOut));
  assert.deepEqual([unnamed.flow, unnamed.proof], ['maybe', undefined]);
});

test('a maybe the size of a sure Source in the list (the same upload under another name) is sure; another size stays a maybe', () => {
  const joker = row('Joker 1080p WEB-DL DD5.1 H264 (2019) NL Subs', 'Joker');
  // A real release name, as another indexer lists it.
  const sure = { title: 'Joker 2019 1080p BluRay x264-GeneMige', indexerName: 'Other', size: 2_147_483_648 };
  const [, same] = markSources([sure, source(joker, { size: 2_147_483_648 })], titleOf(joker));
  assert.deepEqual([same.flow, same.proof, same.flowWhy], ['sure', 'size',
    'it is the size of a sure Source, Joker 2019 1080p BluRay x264-GeneMige; by its name alone: the name "Joker" is not followed by a year (2019 wanted)']);
  const [, other] = markSources([sure, source(joker, { size: 2_400_000_000 })], titleOf(joker));
  assert.equal(other.flow, 'maybe');
});

test('extra proof never makes sure a release whose name says another year, season or episode', () => {
  const ep9 = row('Pushing.Daisies.S01E09.Corpsicle.EAC3.5.1.1080p.Bluray.x265-iVy.part01.rar', 'Pushing Daisies S01E08');
  const [m] = markSources([source(ep9, { foundBy: ['id:imdb', 'name:main:season'] })], titleOf(ep9));
  assert.deepEqual([m.flow, m.flowWhy], ['maybe', 'it is S01E09, not S01E08']);
});

test('a maybe whose NZB holds a video file that fits the title is sure; a file that does not fit leaves it a maybe', () => {
  const joker = row('Joker 1080p WEB-DL DD5.1 H264 (2019) NL Subs', 'Joker');
  const [maybe] = markSources([source(joker)], titleOf(joker));
  const fits = videoProof(maybe, 'Joker.2019.1080p.WEB-DL.DD5.1.H264.mkv', titleOf(joker));
  assert.deepEqual(fits && [fits.flow, fits.proof, fits.flowWhy], ['sure', 'nzb video',
    'the video file inside its NZB fits, Joker.2019.1080p.WEB-DL.DD5.1.H264.mkv; by its name alone: the name "Joker" is not followed by a year (2019 wanted)']);
  assert.equal(videoProof(maybe, 'Joker.Folie.a.Deux.2024.1080p.mkv', titleOf(joker)), undefined);
  assert.equal(videoProof(maybe, undefined, titleOf(joker)), undefined, 'no video file named (an archive)');
  const sure = markSources([{ title: 'Joker 2019 1080p BluRay x264-GeneMige' }], titleOf(joker))[0];
  assert.equal(videoProof(sure, 'Joker.2019.1080p.WEB-DL.DD5.1.H264.mkv', titleOf(joker)), undefined, 'a sure Source needs no proof');
});

// --------------------------------------------------------------------------- a number after a subtitle name

/** Ah! My Goddess (the 2005 series) S01E18 as Kaiju Search's search context holds it: TVDB holds the sequel (2006) as
 *  the show's season 2, so it gives the sequel's names, "Ah! My Goddess: Flights of Fancy" and "Aa! Megami-sama!
 *  Sorezore no Tsubasa", as the show's own other names, tagged as the title lookup tags them. */
const goddess = {
  type: 'series', title: 'Ah! My Goddess', season: 1, episode: 18, absoluteEpisodeNumber: 18,
  otherNames: {
    list: [
      { name: 'Aa! Megami-sama!', from: 'manami' as const, ask: 'asked' as const },
      { name: 'Oh My Goddess!', from: 'tvdb' as const, ask: 'asked' as const },
      { name: 'Aa! Megami-sama! Sorezore no Tsubasa', from: 'tvdb' as const, ask: 'asked' as const },
      { name: 'Ah! My Goddess: Flights of Fancy', from: 'tvdb' as const, ask: 'proof' as const },
    ],
    atOnce: true,
  },
  animeNumbers: { absolute: 18 },
};
/** The second series' episode 18, a wrong-season release. */
const darkflix = 'Ah.My.Goddess.Flights.Of.Fancy.E18.iNTERNAL.DVDRip.x264-DARKFLiX';

test('a release whose number follows only a subtitle name of the title is kept, as a maybe whose why names that name', () => {
  const title = flowTitleOf(goddess);
  assert.ok(withFlowTitle(title, () => nameKeeps(goddess.title, darkflix)), 'the searchers keep what a subtitle name and the number find');
  const [m] = markSources([{ title: darkflix, size: 203_427_316, foundBy: ['name:tvdb:absolute "Aa! Megami-sama! Sorezore no Tsubasa"'] }], title);
  assert.deepEqual([m.flow, m.proof], ['maybe', undefined], m.flowWhy);
  assert.match(m.flowWhy, /"Ah! My Goddess: Flights of Fancy", a subtitle name/);
  const tsubasa = '[Group] Aa! Megami-sama! Sorezore no Tsubasa - 18 (DVD 480p)';
  const [t] = markSources([{ title: tsubasa }], title);
  assert.deepEqual([t.flow, t.proof], ['maybe', undefined], t.flowWhy);
  assert.match(t.flowWhy, /"Aa! Megami-sama! Sorezore no Tsubasa", a subtitle name/);
});

test('a number after a plain other name proves as before: a fansub name under it is sure', () => {
  const [plain] = markSources([{ title: '[Group] Aa! Megami-sama! - 18 (DVD 480p)' }], flowTitleOf(goddess));
  assert.deepEqual([plain.flow, plain.proof], ['sure', 'episode number'], plain.flowWhy);
  // A main name with a subtitle is no other name: the plain romaji under it proves, and so does the main name, though it
  // begins with another of the title's names.
  const frieren = {
    type: 'series', title: 'Frieren: Beyond Journey\'s End', season: 1, episode: 5, absoluteEpisodeNumber: 5,
    otherNames: { list: [
      { name: 'Sousou no Frieren', from: 'manami' as const, ask: 'asked' as const },
      { name: 'Frieren', from: 'tvdb' as const, ask: 'short' as const }, // the main name begins with it
    ], atOnce: true },
    animeNumbers: { absolute: 5 },
  };
  const [romaji, main] = markSources([
    { title: '[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv' },
    { title: '[SubsPlease] Frieren - Beyond Journey\'s End - 05 (1080p)' },
  ], flowTitleOf(frieren));
  assert.deepEqual([romaji.flow, romaji.proof], ['sure', 'episode number'], romaji.flowWhy);
  assert.deepEqual([main.flow, main.proof], ['sure', 'episode number'], main.flowWhy);
});

test('Search memory\'s number proof under a subtitle name proves nothing; under a plain name it proves', () => {
  const remembered = (name: string, from: 'tvdb' | 'manami') =>
    flowTitleOf({ ...goddess, remembered: { way: { name, from, numbering: 'absolute' as const } } });
  const bySubtitle = remembered('Ah! My Goddess: Flights of Fancy', 'tvdb');
  const [m] = markSources([{ title: darkflix, foundBy: ['memory:tvdb:absolute "Ah! My Goddess: Flights of Fancy"'] }], bySubtitle);
  assert.deepEqual([m.flow, m.proof], ['maybe', undefined], m.flowWhy);
  assert.match(m.flowWhy, /"Ah! My Goddess: Flights of Fancy", a subtitle name/);
  // A remembered name the title lookup no longer gives is still known for a subtitle name by the names it begins with.
  const unlisted = flowTitleOf({ ...goddess, otherNames: { ...goddess.otherNames, list: goddess.otherNames.list.filter(n => n.ask === 'asked') },
    remembered: { way: { name: 'Ah! My Goddess: Flights of Fancy', from: 'tvdb' as const, numbering: 'absolute' as const } } });
  const [u] = markSources([{ title: darkflix, foundBy: ['memory:tvdb:absolute "Ah! My Goddess: Flights of Fancy"'] }], unlisted);
  assert.deepEqual([u.flow, u.proof], ['maybe', undefined], u.flowWhy);
  assert.match(u.flowWhy, /"Ah! My Goddess: Flights of Fancy", a subtitle name/);
  const byPlain = remembered('Aa! Megami-sama!', 'manami');
  const [p] = markSources([{ title: '[Group] Aa! Megami-sama! - 18 (DVD 480p)', foundBy: ['memory:manami:absolute "Aa! Megami-sama!"'] }], byPlain);
  assert.deepEqual([p.flow, p.proof], ['sure', 'search memory'], p.flowWhy);
});

// --------------------------------------------------------------------------- mixed-script leftovers

test('a mixed-script known name does not make a leftover-only release sure, and puts it last as unsure', () => {
  const cars3: FlowTitle = { type: 'movie', name: 'Cars 3', year: '2017', knownNames: ['카3: 새로운 도전'] };
  const leftover = { title: '3.2017.HDRip.XviD.AC3-EVO', foundBy: ['id:imdb'] };
  const plain = { title: 'Cars.3.2017.1080p.BluRay.x264-SPARKS', foundBy: ['id:imdb'] };
  const full = { title: '카3.새로운.도전.2017.1080p.BluRay.x264-GRP', foundBy: ['id:imdb'] };
  const marked = markSources([leftover, plain, full], cars3);
  const byTitle = new Map(marked.map(s => [s.title, s]));
  assert.deepEqual([byTitle.get(leftover.title)?.flow, byTitle.get(leftover.title)?.proof, byTitle.get(leftover.title)?.nameCheck],
    ['maybe', undefined, 'unsure']);
  assert.deepEqual([byTitle.get(plain.title)?.flow, byTitle.get(plain.title)?.proof], ['sure', undefined]);
  assert.deepEqual([byTitle.get(full.title)?.flow, byTitle.get(full.title)?.proof], ['sure', 'other name']);
  assert.deepEqual(sureFirst(marked).map(s => s.title), [plain.title, full.title, leftover.title]);

  // Greek mixed-script title: "Aquaman" alone must not make an Aquaman 2 release sure, while the full Greek title does
  const aquaman2: FlowTitle = { type: 'movie', name: 'Aquaman and the Lost Kingdom', year: '2023', knownNames: ['Aquaman: Το Χαμένο Βασίλειο'] };
  const [aqLeftover, aqFull] = markSources([
    { title: 'Aquaman.2023.1080p.WEB-DL.H264-GRP', foundBy: ['id:imdb'] },
    { title: 'Aquaman.Το.Χαμένο.Βασίλειο.2023.1080p.WEB-DL.H264-GRP', foundBy: ['id:imdb'] },
  ], aquaman2);
  assert.deepEqual([aqLeftover.flow, aqLeftover.proof, aqLeftover.nameCheck], ['maybe', undefined, 'unsure']);
  assert.deepEqual([aqFull.flow, aqFull.proof], ['sure', 'other name']);
});

test('a mixed-script leftover never causes nameKeeps to drop a text-search release, and stays maybe', () => {
  const cars3: FlowTitle = { type: 'movie', name: 'Cars 3', year: '2017', knownNames: ['카3: 새로운 도전'] };
  const leftover = '3.2017.HDRip.XviD.AC3-EVO';
  assert.equal(withFlowTitle(cars3, () => nameKeeps(cars3.name, leftover, cars3.year)), true);
  const [m] = markSources([{ title: leftover, foundBy: ['name:main'] }], cars3);
  assert.deepEqual([m.flow, m.proof], ['maybe', undefined]);

  // Also covers nameKeeps's strictCheck(..., true) branch via s.title.otherNames when isTextSearchMatch returns false
  const zeroAD: FlowTitle = { type: 'movie', name: 'Zero A.D.: The Birth of Christ', year: '2026', otherNames: ['제로 A.D.: 새로운 시대'] };
  const adLeftover = 'A.D.2026.1080p.VOSTFR.CAM.x264-FS';
  assert.equal(withFlowTitle(zeroAD, () => nameKeeps(zeroAD.name, adLeftover, zeroAD.year)), true);
});

test('a mixed-script name in otherNames or title.name keeps an ID-found leftover unsure even with matching size', () => {
  const zeroAD: FlowTitle = { type: 'movie', name: 'Zero A.D.: The Birth of Christ', year: '2026', otherNames: ['제로 A.D.: 새로운 시대'] };
  const sure = { title: 'Zero.A.D.The.Birth.of.Christ.2026.1080p.WEB-DL.x264-GRP', size: 4_000_000_000, foundBy: ['id:imdb'] };
  const adLeftover = { title: 'A.D.2026.1080p.VOSTFR.CAM.x264-FS', size: 4_000_000_000, foundBy: ['id:imdb'] };
  const [, markedOther] = markSources([sure, adLeftover], zeroAD);
  assert.deepEqual([markedOther.flow, markedOther.proof, markedOther.nameCheck], ['maybe', undefined, 'unsure']);

  const nativeMain: FlowTitle = { type: 'movie', name: '제로 A.D.: 새로운 시대', year: '2026' };
  const [markedMain] = markSources([adLeftover], nativeMain);
  assert.deepEqual([markedMain.flow, markedMain.proof, markedMain.nameCheck], ['maybe', undefined, 'unsure']);
});

test('a mixed-script name does not prove an anime episode number or NZB video file by its Latin leftover alone', () => {
  const show: FlowTitle = {
    type: 'series', name: 'Pirate King', season: 1, episode: 5,
    numbers: [{ names: ['ONE PIECE ワンピース'], episode: 5, numbering: 'absolute' }],
  };
  const leftoverEp = '[Group] One Piece - 05 (1080p)';
  const fullEp = '[Group] ONE PIECE ワンピース - 05 (1080p)';
  assert.equal(withFlowTitle(show, () => nameKeeps(show.name, leftoverEp)), true, 'nameKeeps still keeps a leftover number match');
  const [l, f] = markSources([{ title: leftoverEp }, { title: fullEp }], show);
  assert.deepEqual([l.flow, l.proof], ['maybe', undefined]);
  assert.deepEqual([f.flow, f.proof], ['sure', 'episode number']);

  const zeroAD: FlowTitle = { type: 'movie', name: 'Zero A.D.: The Birth of Christ', year: '2026', otherNames: ['제로 A.D.: 새로운 시대'] };
  const [maybe] = markSources([{ title: 'A.D.2026.1080p.VOSTFR.CAM.x264-FS', foundBy: ['id:imdb'] }], zeroAD);
  assert.deepEqual([maybe.flow, maybe.proof, maybe.nameCheck], ['maybe', undefined, 'unsure']);
  assert.equal(videoProof(maybe, 'A.D.2026.1080p.mkv', zeroAD), undefined);
  const proved = videoProof(maybe, '제로.A.D.새로운.시대.2026.1080p.mkv', zeroAD);
  assert.deepEqual(proved && [proved.flow, proved.proof], ['sure', 'nzb video']);
});
