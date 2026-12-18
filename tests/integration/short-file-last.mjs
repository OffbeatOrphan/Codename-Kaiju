// Short file last suite: a Source clearly too short goes last in the hunt, through a Player's list and a press
// of the Play entry, in the play-time world (parity/play-time-world.mjs). The title's length is TMDB's (the fake TMDB's
// captured replies for the proof films), the Sources' lengths their video's first bytes on the fake news server
// (parity/fake-video.mjs), read by the Health check before it samples. The hunt's own rules (walk.ts) are tested in
// tests/unit/walk-short-last.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { assertBytes } from './parity/bytes.mjs';
import { mkvHead } from './parity/fake-video.mjs';
import { rar5VideoFirstArticle, scrambledRarSet } from './parity/fake-nntp.mjs';
import { MARIO, offerMario, tryItIn } from './parity/try-it-title.mjs';
import { withIndexers, parity } from './parity/backups.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-SHORT-FILE-LAST-001', backend: 'altmount', boundaries: PLAY_TIME_BOUNDARIES };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

const GB = 1024 ** 3;
const mediaFor = tag => Buffer.from(`Codename: Kaiju short-file bytes for ${tag}: 0123456789abcdefghijklmnopqrstuvwxyz`);

/** Run `fn` with the TMDB key set, as a usual setup has it. */
async function withTmdb(w, fn) {
  const saved = w.configData.searchConfig;
  w.configData.searchConfig = { ...saved, tmdbApiKey: w.tmdb.key };
  try { return await fn(); } finally { w.configData.searchConfig = saved; }
}

/** Run fn(lines) and collect what Codename: Kaiju logs meanwhile. */
async function withLogs(fn) {
  const lines = [];
  const saved = console.log;
  console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  try { return { result: await fn(lines), lines }; } finally { console.log = saved; }
}

async function play(url, timeoutMs = 30000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

const isPlayEntry = s => String(s.url).includes('/play/stream/play-entry');
const entryTitle = s => JSON.parse(Buffer.from(new URL(s.url).searchParams.get('t'), 'base64url').toString()).title;

/**
 * Offer these Sources of a proof film (`imdbId`, `name`, `year`) on the indexer, the first the biggest so the list
 * keeps their order, each under 75% of the size of the one above so none is another's Gemini (which would play as soon
 * as it is healthy, whatever is checked above it). Each spec { tag, group, seconds (its video's length; none: a head with no Duration), refused (AltMount fails its
 * import) }. Its first article is the video's head, so the Health check reads its length.
 */
function offerFilm(w, { imdbId, name, year }, specs) {
  const sources = specs.map((spec, i) => {
    const title = `${name.replace(/ /g, '.')}.${year}.1080p.BluRay.H264-${spec.group}`;
    const media = mediaFor(spec.tag);
    const link = spec.refused ? w.backend.addRejected(spec.tag, title) : w.backend.addMovie(spec.tag, title, media);
    w.news.articles.set(`${spec.tag}-s1@fake`, spec.seconds ? mkvHead(spec.seconds) : mkvHead(1, { noDuration: true }));
    return { ...spec, title, media, link, size: Math.round(40 * 0.6 ** i * GB) };
  });
  w.indexer.offer(imdbId, sources.map(({ title, link, size }) => ({ title, link, size })));
  return sources;
}

/** Run fn with every article of the Sources tagged `tags` answered `ms` late: their checks end after the others', whose
 *  lengths are then known. The hunt never waits for a length: a test orders the checks so. */
async function checkedLate(w, tags, fn, ms = 300) {
  for (const tag of tags) w.news.slow(tag, ms);
  try { return await fn(); } finally { for (const tag of tags) w.news.slow(tag, 0); }
}

/** The list for the film, the Play entry pressed: what played and the log meanwhile. */
async function press(w, imdbId) {
  const streams = await w.list('movie', imdbId);
  const { result, lines } = await withLogs(() => play(streams.find(isPlayEntry).url));
  return { streams, r: result, lines };
}

let nextShow = 745201;
/**
 * A new show TMDB knows (as a captured show's layout, its own id and name), with episode S01E02, and these Sources of
 * that episode on the indexer, in list order as offerFilm's. `runtime`: TMDB's minutes for that very episode; none: TMDB
 * has no such episode. Returns { id, sources }.
 */
function offerEpisode(w, name, runtime, specs) {
  const show = `tt0${nextShow++}`, tmdbId = 990000 + nextShow;
  w.cinemeta.addShow(show, { name, year: '2026', episodes: [1, 2].map(e => ({ season: 1, episode: e, aired: `2026-03-0${e}` })) });
  w.tmdb.addShow(show, { like: 'tt10919420', id: tmdbId, name, original: name, firstAired: '2026-03-01' });
  if (runtime !== undefined) w.tmdb.addEpisode(tmdbId, 1, 2, { runtime });
  const sources = specs.map((spec, i) => {
    const title = `${name.replace(/ /g, '.')}.S01E02.1080p.WEB.H264-${spec.group}`;
    const media = mediaFor(spec.tag);
    const link = w.backend.addSeries(spec.tag, title, [{ season: 1, episode: 2, media }]);
    w.news.articles.set(`${spec.tag}-s1@fake`, mkvHead(spec.seconds));
    return { ...spec, title, media, link, size: Math.round(4 * 0.6 ** i * GB) };
  });
  w.indexer.offer(show, sources.map(({ title, link, size }) => ({ title, link, size })));
  return { id: `${show}:1:2`, sources };
}

/**
 * A new film TMDB knows as running `minutes` (Cinemeta names it too), its first Source a Scrambled RAR set whose video
 * runs `setSeconds` (its volume 0 holds the video's head, the other volumes' first articles a file header and filler),
 * its second a plain video of `fullSeconds`. Returns { id, set, full }.
 */
function offerScrambledFilm(w, { imdbId, tmdbId, name, minutes, setSeconds, fullSeconds }) {
  w.cinemeta.add(imdbId, { name, year: '2026' });
  w.tmdb.addFilm(imdbId, { like: 'tt6751668', id: tmdbId, title: name, released: '2026-05-01', runtime: minutes });
  const release = `${name.replace(/ /g, '.')}.2026.1080p.BluRay.H264`;
  // Seed 7 names the parts in volume order 1, 2, 3, 0: the part the Health check reads first is not volume 0, so the
  // set's length is first read by Unscramble.
  const firstArticle = v => (v === 0
    ? Buffer.concat([rar5VideoFirstArticle(0, `${release}-SCRAMBLED.mkv`).subarray(0, -300), mkvHead(setSeconds)])
    : rar5VideoFirstArticle(v, `${release}-SCRAMBLED.mkv`));
  const tag = `${imdbId}set`;
  const set = { tag, title: `${release}-SCRAMBLED`, media: mediaFor(tag) };
  const built = scrambledRarSet({ base: 'q8Zr4Lm1Xw7Kp2Vn9Tb5Hc3Yd', parts: 4, tag, seed: 7, firstArticle });
  for (const [id, bytes] of built.articles) w.news.articles.set(id, bytes);
  set.link = w.backend.addScrambled(tag, set.title, set.media, built);
  const full = { tag: `${imdbId}full`, title: `${release}-FULL`, media: mediaFor(`${imdbId}full`) };
  full.link = w.backend.addMovie(full.tag, full.title, full.media);
  w.news.articles.set(`${full.tag}-s1@fake`, mkvHead(fullSeconds));
  w.indexer.offer(imdbId, [{ title: set.title, link: set.link, size: 40 * GB }, { title: full.title, link: full.link, size: 24 * GB }]);
  return { id: imdbId, set, full };
}

const goesLast = (lines, title) => lines.some(l => l.includes('goes last') && l.includes(title));

const scenarios = [
  {
    // A short file's case, on Parasite (133 min on TMDB): the first Source runs 121.5 min,
    // two other releases 133.1.
    name: 'a Source over 5% under TMDB, with a longer one checked beside it, goes last: the next one plays',
    run: w => withTmdb(w, async () => {
      const [short, full] = offerFilm(w, { imdbId: 'tt6751668', name: 'Parasite', year: 2019 }, [
        { tag: 'parasiteshort', group: 'SHORT', seconds: 7290 },
        { tag: 'parasitefull', group: 'FULL', seconds: 7986 },
        { tag: 'parasitefull2', group: 'FULLTOO', seconds: 7986 },
      ]);
      const { streams, r, lines } = await checkedLate(w, [short.tag], () => press(w, 'tt6751668'));
      assert.equal(entryTitle(streams.find(s => !isPlayEntry(s))), short.title, 'the short Source is on top of the list');
      assert.equal(r.status, 200);
      assertBytes(r.body, full.media, 'the next Source plays');
      assert.equal(w.backend.submitsFor(short.tag), 0, 'the short one was never handed to AltMount');
      assert.ok(goesLast(lines, short.title), `the hunt says it goes last: ${lines.filter(l => l.includes('SHORT')).join('\n')}`);
      const again = await w.list('movie', 'tt6751668');
      assert.ok(again.some(s => !isPlayEntry(s) && entryTitle(s) === short.title), 'not marked dead: still listed');
    }),
  },
  {
    // Pan's Labyrinth (118 min): the longer Source fails at AltMount, so the short one is all that is left.
    name: 'a short Source plays when nothing else does',
    run: w => withTmdb(w, async () => {
      const [short, full] = offerFilm(w, { imdbId: 'tt0457430', name: "Pan's Labyrinth", year: 2006 }, [
        { tag: 'panshort', group: 'SHORT', seconds: 6400 },
        { tag: 'panfull', group: 'FULL', seconds: 7080, refused: true },
      ]);
      const { r, lines } = await checkedLate(w, [short.tag], () => press(w, 'tt0457430'));
      assert.equal(r.status, 200);
      assertBytes(r.body, short.media, 'the short Source plays last');
      assert.ok(w.backend.submitsFor(full.tag) > 0, 'the longer one was tried first');
      assert.ok(goesLast(lines, short.title), 'it went last');
    }),
  },
  {
    // Amélie (122 min on TMDB): three copies of 111 to 113 min, the same cut (or TMDB's number is another cut's).
    name: 'three Sources within 5% of each other, all over 5% under TMDB, play in their normal order',
    run: w => withTmdb(w, async () => {
      const [first] = offerFilm(w, { imdbId: 'tt0211915', name: 'Amelie', year: 2001 }, [
        { tag: 'ameliea', group: 'CUTA', seconds: 6700 },
        { tag: 'amelieb', group: 'CUTB', seconds: 6780 },
        { tag: 'ameliec', group: 'CUTC', seconds: 6650 },
      ]);
      const { r, lines } = await press(w, 'tt0211915');
      assertBytes(r.body, first.media, 'the first plays');
      assert.ok(!lines.some(l => l.includes('goes last')), 'none goes last');
    }),
  },
  {
    // Your Name (106 min): no TMDB key, so no TMDB number (Cinemeta's is not the database the rule was measured on).
    name: 'with no TMDB number there is no length check',
    run: async w => {
      const [short] = offerFilm(w, { imdbId: 'tt5311514', name: 'Your Name', year: 2016 }, [
        { tag: 'yournameshort', group: 'SHORT', seconds: 5700 },
        { tag: 'yournamefull', group: 'FULL', seconds: 6360 },
      ]);
      const { r } = await press(w, 'tt5311514');
      assertBytes(r.body, short.media, 'the first plays');
    },
  },
  {
    // An episode is compared with TMDB's number for that very episode (50 min), asked for while the search runs.
    name: "an episode over 5% under TMDB's number for it, with a longer one beside it, goes last",
    run: w => withTmdb(w, async () => {
      const { id, sources: [short, full] } = offerEpisode(w, 'Codename Kaiju Lengths', 50, [
        { tag: 'lengthsshort', group: 'SHORT', seconds: 2700 },
        { tag: 'lengthsfull', group: 'FULL', seconds: 3000 },
        { tag: 'lengthsfull2', group: 'FULLTOO', seconds: 3000 },
      ]);
      const streams = await w.list('series', id);
      const { result: r, lines } = await checkedLate(w, [short.tag], () => withLogs(() => play(streams.find(isPlayEntry).url)));
      assertBytes(r.body, full.media, 'the next Source plays');
      assert.ok(goesLast(lines, short.title), 'the short one went last');
      assert.ok(w.tmdb.asked.some(a => a.includes('/season/1/episode/2')), `TMDB was asked for the episode: ${w.tmdb.asked.slice(-5).join(', ')}`);
    }),
  },
  {
    name: 'an episode TMDB has no number for gets no length check',
    run: w => withTmdb(w, async () => {
      const { id, sources: [short] } = offerEpisode(w, 'Codename Kaiju Unmeasured', undefined, [
        { tag: 'unmeasuredshort', group: 'SHORT', seconds: 2700 },
        { tag: 'unmeasuredfull', group: 'FULL', seconds: 3000 },
      ]);
      const streams = await w.list('series', id);
      const { result: r } = await withLogs(() => play(streams.find(isPlayEntry).url));
      assertBytes(r.body, short.media, 'the first plays');
    }),
  },
  {
    // The set's Health check reads a part that is not volume 0, so its length is unknown until Unscramble has put the
    // parts in order; its check is slowed so the plain Source's length is in by then.
    name: "a Scrambled RAR set's length is read after Unscramble, and the set goes last when it is short",
    run: w => withTmdb(w, async () => {
      const { id, set, full } = offerScrambledFilm(w, { imdbId: 'tt0745001', tmdbId: 990745, name: 'Codename Kaiju Scrambled', minutes: 132, setSeconds: 7290, fullSeconds: 7926 });
      w.news.slow(set.tag, 300);
      try {
        const { r, lines } = await press(w, id);
        assertBytes(r.body, full.media, 'the plain Source plays');
        assert.ok(lines.some(l => l.includes('Unscrambled') && l.includes('121.5 min')), `Unscramble read its length: ${lines.filter(l => l.includes('Unscrambl')).join('\n')}`);
        assert.ok(goesLast(lines, set.title), 'the set went last');
        assert.equal(w.backend.uploadedNzbs(set.tag).length, 0, 'the set was never uploaded');
        const again = await w.list('movie', id);
        assert.ok(again.some(s => !isPlayEntry(s) && entryTitle(s) === set.title), 'not marked dead: still listed');
      } finally { w.news.slow(set.tag, 0); }
    }),
  },
  {
    name: 'a short Scrambled RAR set with nothing longer beside it plays',
    run: w => withTmdb(w, async () => {
      const { id, set } = offerScrambledFilm(w, { imdbId: 'tt0745002', tmdbId: 990746, name: 'Codename Kaiju Unscrambled', minutes: 132, setSeconds: 7290, fullSeconds: 7290 });
      const { r } = await press(w, id);
      assertBytes(r.body, set.media, 'the set plays');
    }),
  },
  {
    // The length cannot be read (its Info has no Duration): it never counts against the Source, which plays in its place
    // though a Source checked beside it runs as long as TMDB says.
    name: 'a Source whose length cannot be read plays in its place',
    run: w => withTmdb(w, async () => {
      w.cinemeta.add('tt0745003', { name: 'Codename Kaiju Unread', year: '2026' });
      w.tmdb.addFilm('tt0745003', { like: 'tt6751668', id: 990747, title: 'Codename Kaiju Unread', released: '2026-05-01', runtime: 132 });
      const [unread] = offerFilm(w, { imdbId: 'tt0745003', name: 'Codename Kaiju Unread', year: 2026 }, [
        { tag: 'unreadfirst', group: 'NODURATION' },
        { tag: 'unreadfull', group: 'FULL', seconds: 7926 },
      ]);
      const { r, lines } = await press(w, 'tt0745003');
      assertBytes(r.body, unread.media, 'the Source of unknown length plays first');
      assert.ok(!lines.some(l => l.includes('goes last')), 'none goes last');
    }),
  },
  {
    // Poke the Beast says how many Sources the hunt skipped above the one it played: one put last as clearly too short is one.
    name: 'Poke the Beast counts a Source put last among those skipped',
    run: w => withTmdb(w, async () => {
      tryItIn(w);
      w.tmdb.addFilm(MARIO.imdbId, { like: 'tt6751668', id: 990748, title: MARIO.name, released: '2023-04-05', runtime: 92 });
      const [short, full] = offerMario(w, [{ kind: 'healthy' }, { kind: 'healthy' }]);
      w.news.articles.set(`${short.tag}-s1@fake`, mkvHead(4900));
      w.news.articles.set(`${full.tag}-s1@fake`, mkvHead(5520));
      const { result: r, lines } = await checkedLate(w, [short.tag], () => withLogs(() => w.tryIt()));
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      assert.equal(r.json.played?.title, full.title, JSON.stringify(r.json));
      assert.equal(r.json.skipped, 1, JSON.stringify(r.json));
      assert.ok(goesLast(lines, short.title), 'the short one went last');
    }),
  },
  {
    // No extra wait. The short-looking first Source's check ends first, the others' lengths not yet known:
    // it is judged on what is known then, and plays at once.
    name: 'a Source under TMDB whose check ends before the others know their lengths plays at once',
    run: w => withTmdb(w, async () => {
      w.cinemeta.add('tt0745004', { name: 'Codename Kaiju Early', year: '2026' });
      w.tmdb.addFilm('tt0745004', { like: 'tt6751668', id: 990749, title: 'Codename Kaiju Early', released: '2026-05-01', runtime: 132 });
      const [short, full, full2] = offerFilm(w, { imdbId: 'tt0745004', name: 'Codename Kaiju Early', year: 2026 }, [
        { tag: 'earlyshort', group: 'SHORT', seconds: 7290 },
        { tag: 'earlyfull', group: 'FULL', seconds: 7926 },
        { tag: 'earlyfulltoo', group: 'FULLTOO', seconds: 7926 },
      ]);
      const { r, lines } = await checkedLate(w, [full.tag, full2.tag], () => press(w, 'tt0745004'), 1500);
      assertBytes(r.body, short.media, 'the first Source plays, not waiting for the lengths beside it');
      assert.ok(!goesLast(lines, short.title), 'it did not go last');
    }),
  },
  {
    // If nothing else plays, it plays. The longer Source fails at AltMount: the short one plays at once,
    // the backup indexers not asked first.
    name: 'a short Source left alone plays without asking the backup indexers first',
    run: w => withTmdb(w, () => withIndexers(w, [{ entry: parity(w) }, { entry: w.second.entry, backup: true }], async () => {
      const id = 'tt0745005', name = 'Codename Kaiju Alone';
      w.cinemeta.add(id, { name, year: '2026' });
      w.tmdb.addFilm(id, { like: 'tt6751668', id: 990750, title: name, released: '2026-05-01', runtime: 132 });
      const [short] = offerFilm(w, { imdbId: id, name, year: 2026 }, [
        { tag: 'aloneshort', group: 'SHORT', seconds: 7290 },
        { tag: 'alonefull', group: 'FULL', seconds: 7926, refused: true },
      ]);
      const backup = { tag: 'alonebackup', title: `${name.replace(/ /g, '.')}.2026.1080p.BluRay.H264-BACKUP`, media: mediaFor('alonebackup') };
      backup.link = w.backend.addMovie(backup.tag, backup.title, backup.media);
      w.news.articles.set(`${backup.tag}-s1@fake`, mkvHead(7926));
      w.second.offer(id, [{ title: backup.title, link: backup.link, size: 10 * GB }]);
      const streams = await w.list('movie', id);
      const searched = w.second.searches.length;
      const { result: r, lines } = await checkedLate(w, [short.tag], () => withLogs(() => play(streams.find(isPlayEntry).url)));
      assertBytes(r.body, short.media, 'the short Source plays');
      assert.ok(goesLast(lines, short.title), 'it went last, after the longer one');
      assert.equal(w.second.searches.length, searched, 'the backup indexers were not asked');
      assert.ok(!lines.some(l => l.includes('asking the backup indexers')), 'no backups asked');
    })),
  },
];

try {
  const w = await createPlayTimeWorld({ root, listen });
  const results = [];
  for (const s of scenarios) {
    try { results.push({ name: s.name, status: 'pass', seen: await s.run(w) }); } catch (e) { results.push({ name: s.name, status: 'fail', error: String(e?.stack || e) }); }
  }
  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
