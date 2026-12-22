// Search memory: per show, the other name and the numbering that found the Source that played, kept on disk. The show's
// next episode always asks that way (one of the 3 name slots) and tries what it finds first; one miss forgets it.
// Tested through the one seam, the stream list for a title in the play-time world (parity/play-time-world.mjs), and the
// Play entry pressed on it; every outside service faked on loopback. The last scenario restarts Codename: Kaiju with its
// stores kept, in a real start's order: this file runs again as a new process (SEARCH_MEMORY_STAGE=restarted) on the
// same config folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { assertBytes } from './parity/bytes.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const stage = process.env.SEARCH_MEMORY_STAGE ?? 'first';
const report = { id: 'INT-SEARCH-MEMORY-001', backend: 'altmount', stage, boundaries: PLAY_TIME_BOUNDARIES };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

/** Run `fn` with the TMDB and TVDB keys set, as a usual setup has them: Frieren's other names come from both. With
 *  `{ tmdb: false }`, TVDB's key alone, a setup without TMDB: a foreign show is not known to be one there, so its other
 *  names are not asked at once, and a remembered name is asked beside them, its finds sure by Search memory. */
async function withKeys(w, fn, { tmdb = true } = {}) {
  const saved = w.configData.searchConfig;
  w.configData.searchConfig = { ...saved, tmdbApiKey: tmdb ? w.tmdb.key : '', tvdbApiKey: w.tvdb.key };
  try { return await fn(); } finally { w.configData.searchConfig = saved; }
}

/** Frieren (tt22248376): asked by its main name and its top 3 other names; "Soso no Furiren" (TMDB's
 *  "Sōsō no Furīren", Manami's too) ranks fifth, so it is never asked by unless Search memory holds it (no name asked
 *  is part of it: a release named by it is found by ID only). */
const FRIEREN = 'tt22248376';
const MAIN = 'Sousou no Frieren', TOP3 = ['Frieren Beyond Journeys End', 'Frieren of the Funeral', 'Frieren'];
const FOURTH = 'Soso no Furiren', FOURTH_FROM = 'tmdb';

const mediaFor = tag => Buffer.from(`Codename: Kaiju search memory bytes for ${tag}: 0123456789abcdefghijklmnopqrstuvwxyz`);
const GB = 1024 ** 3;
const pad = n => String(n).padStart(2, '0');

/** A playable Source of Frieren's episode named by `name` (the fake AltMount holds it, `dead`: its articles missing).
 *  Its size in GB sets its place in the list (the bigger first); `sound` is its name's audio tag. */
function episodeSource(w, name, episode, tag, gb, { dead = false, sound = '' } = {}) {
  const title = `${name.replaceAll(' ', '.')}.S01E${pad(episode)}.1080p.WEB.${sound}H264-${tag}`;
  const media = mediaFor(tag);
  const link = w.backend.addSeries(tag, title, [{ season: 1, episode, media }], { dead });
  return { tag, title, media, link, size: gb * GB };
}

/** The names an episode's name queries asked by: each query without its SxxEyy or its number counted straight through. */
const namesAsked = queries => [...new Set(queries.map(q => q.replace(/ (S\d\dE\d\d|S\d\d|E\d\d|\d{2,4})$/, '')))];

/** Wait until `done()` says so, 10 s at most. */
async function until(done, what) {
  for (const end = Date.now() + 10_000; !done(); await new Promise(r => setTimeout(r, 10))) assert.ok(Date.now() < end, `waited 10 s for ${what}`);
}

/** Run fn with the dev switch on, its console lines caught: { result, lines, steps }. */
async function withSteps(w, fn) {
  const lines = [], saved = { log: console.log, dev: w.configData.devDiagnostics };
  console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  w.configData.devDiagnostics = true;
  try {
    const result = await fn(lines);
    await new Promise(r => setImmediate(r));
    return { result, lines, steps: lines.filter(l => l.includes('[KAIJU-STEP] ')).map(l => JSON.parse(l.split('[KAIJU-STEP] ')[1])) };
  } finally { console.log = saved.log; w.configData.devDiagnostics = saved.dev; }
}

/** Ask for Frieren's (or `show`'s, in `season`) episode's list and press the Play entry on it. Returns what was asked by
 *  name, each search line's way with its kept results ([release, flow, proof]), the `played` and `play_failed` lines'
 *  releases, and the player's answer. */
async function listAndPlay(w, episode, show = FRIEREN, season = 1) {
  const names = w.indexer.names.length;
  const { result, steps } = await withSteps(w, async lines => {
    const streams = await w.list('series', `${show}:${season}:${episode}`);
    // The list goes out on the first sure Source of any search: what the others found is in with the late answer.
    if (lines.some(l => l.includes('goes out while a search is still out'))) await until(() => lines.some(l => l.includes('Late answer for series')), 'the rest of the searches');
    if (!streams.length) return { status: 0, body: Buffer.alloc(0) }; // nothing listed: the caller's asserts say why
    const res = await fetch(streams[0].url, { signal: AbortSignal.timeout(30000) });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  });
  const ways = {};
  for (const s of steps.filter(s => s.step === 'search' && s.source === 'Parity')) {
    ways[s.way] = s.results.filter(r => r.flow !== 'dropped').map(r => [r.release, r.flow, r.proof ?? null]);
  }
  const queries = w.indexer.names.slice(names).map(n => n.q);
  return {
    queries, names: namesAsked(queries), ways, answer: result, playedLine: steps.find(s => s.step === 'played'),
    played: steps.filter(s => s.step === 'played').map(s => s.title), failed: steps.filter(s => s.step === 'play_failed').map(s => s.title),
  };
}

/** What one stream list asked by name (no play), of Frieren's episode or `show`'s. */
async function listOnly(w, episode, show = FRIEREN) {
  const names = w.indexer.names.length;
  await w.list('series', `${show}:1:${episode}`);
  const queries = w.indexer.names.slice(names).map(n => n.q);
  return { queries, names: namesAsked(queries) };
}

/** Money Heist (tt6468322, with TVDB): a playable Source named by TVDB's alias "Papírový dům" as releases write it
 *  ("Papirovy.dum.S01E05..."), its file the episode `file` (its named episode unless given). */
const HEIST = 'tt6468322', HEIST_ALIAS = 'Papírový dům', HEIST_QUERY = 'Papirovy dum';
function heistSource(w, episode, tag, gb, file = episode) {
  const title = `Papirovy.dum.S01E${pad(episode)}.1080p.WEB.H264-${tag}`, media = mediaFor(tag);
  return { tag, title, media, link: w.backend.addSeries(tag, title, [{ season: 1, episode: file, media }]), size: gb * GB };
}

/** Episode `episode` plays from the fourth-ranked name: its only Source is named by it, found by Frieren's IMDb id. */
async function playsFromFourth(w, episode, tag) {
  const fourth = episodeSource(w, FOURTH, episode, tag, 3);
  w.indexer.offer(FRIEREN, [fourth]);
  const seen = await listAndPlay(w, episode);
  assert.equal(seen.answer.status, 200, JSON.stringify(seen.played));
  assertBytes(seen.answer.body, fourth.media, `episode ${episode} plays its Source named "${FOURTH}"`);
  assert.ok(!seen.names.includes(FOURTH), `episode ${episode} is not asked by the fourth name yet: ${JSON.stringify(seen.names)}`);
  return seen;
}

const scenarios = [
  {
    // After an episode plays from a fourth-ranked name, the next episode asks by it (it takes one of the 3 slots) and
    // tries its find first, before a bigger Source by the main name listed above it, which has lesser sound: not its
    // Gemini, so it waits for it. Found-by names Search memory.
    name: 'after an episode plays from a fourth-ranked name, the next episode asks by it and tries its find first',
    run: async w => withKeys(w, async () => {
      const first = await playsFromFourth(w, 11, 'CKSM11');
      const main = episodeSource(w, MAIN, 12, 'CKSM12M', 9);
      const remembered = episodeSource(w, FOURTH, 12, 'CKSM12F', 2, { sound: 'AAC2.0.' });
      w.indexer.offer(FRIEREN, [main]);
      w.indexer.offerByName(`${FOURTH} S01E12`, [remembered]);
      // With no Ambush the hunt begins at the press, with every search in; one begun on the list's first Source goes
      // on with it, whatever comes after.
      const play = w.configData.play;
      w.configData.play = { ...play, whenToResolve: 'on-tile-selection' };
      let next;
      try { next = await listAndPlay(w, 12); } finally { w.configData.play = play; }
      assert.ok(next.queries.includes(`${FOURTH} S01E12`), `asked by the remembered name and numbering: ${JSON.stringify(next.queries)}`);
      assert.deepEqual([...next.names].sort(), [MAIN, ...TOP3.slice(0, 2), FOURTH].sort(),
        `the remembered name takes one of the 3 slots: ${JSON.stringify(next.names)}`);
      assert.deepEqual(next.ways[`memory:${FOURTH_FROM}:season "${FOURTH}"`]?.map(([r, f]) => [r, f]), [[remembered.title, 'sure']],
        `found-by names Search memory, and its find is sure: ${JSON.stringify(next.ways)}`);
      assert.equal(next.answer.status, 200);
      assertBytes(next.answer.body, remembered.media, 'the Play entry tries the remembered way\'s find first');
      return { first, next };
    }),
  },
  {
    // One miss forgets it: the remembered way finds nothing, so the episode after is back to the normal order. And
    // when its Source fails for a play, the same.
    name: 'a miss forgets it, and the next episode is back to the normal order',
    run: async w => withKeys(w, async () => {
      // Search memory holds the fourth name (episode 12 played from it, the scenario before): episode 13's remembered
      // way finds nothing, the main name's Source plays.
      const main13 = episodeSource(w, MAIN, 13, 'CKSM13M', 9);
      w.indexer.offer(FRIEREN, [main13]);
      const missed = await listAndPlay(w, 13);
      assert.ok(missed.queries.includes(`${FOURTH} S01E13`), `asked by the remembered way: ${JSON.stringify(missed.queries)}`);
      assertBytes(missed.answer.body, main13.media, 'the main name\'s Source plays');
      const after = await listOnly(w, 14);
      assert.deepEqual([...after.names].sort(), [MAIN, ...TOP3].sort(), `nothing found that way: forgotten: ${JSON.stringify(after.names)}`);

      // Remembered again (episode 15 plays from it), then the Source its way finds for episode 16 fails.
      await playsFromFourth(w, 15, 'CKSM15');
      const main = episodeSource(w, MAIN, 16, 'CKSM16M', 9);
      const failing = episodeSource(w, FOURTH, 16, 'CKSM16F', 2, { dead: true });
      w.indexer.offer(FRIEREN, [main]);
      w.indexer.offerByName(`${FOURTH} S01E16`, [failing]);
      const failed = await listAndPlay(w, 16);
      assert.ok(failed.queries.includes(`${FOURTH} S01E16`), `asked by the remembered way: ${JSON.stringify(failed.queries)}`);
      assertBytes(failed.answer.body, main.media, 'the remembered way\'s Source failed, the main name\'s played');
      const afterFail = await listOnly(w, 17);
      assert.deepEqual([...afterFail.names].sort(), [MAIN, ...TOP3].sort(), `its Source failed: forgotten: ${JSON.stringify(afterFail.names)}`);
      return { missed, after, failed, afterFail };
    }),
  },
  {
    // Every show, not only anime: Money Heist (tt6468322, with TVDB; no TMDB key, so its other names are not asked at
    // once) plays from a release named by a TVDB alias the search does not ask by; its next episode is asked by that
    // alias, and what it finds is sure by Search memory.
    name: 'a show that is not anime is asked the remembered way too, and what it finds is sure',
    run: async w => withKeys(w, async () => {
      // The searcher asks by a name without its accents ("Papirovy dum"); found-by names it as TVDB writes it.
      const show = HEIST, alias = HEIST_ALIAS, query = HEIST_QUERY;
      const source = (episode, tag, gb) => heistSource(w, episode, tag, gb);
      const first = source(3, 'CKSMH3', 3);
      w.indexer.offer(show, [first]);
      const names = w.indexer.names.length;
      const { result: played } = await withSteps(w, async () => {
        const streams = await w.list('series', `${show}:1:3`);
        const res = await fetch(streams[0].url, { signal: AbortSignal.timeout(30000) });
        return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
      });
      assertBytes(played.body, first.media, 'episode 3 plays its Source named by the alias');
      assert.ok(!w.indexer.names.slice(names).some(n => n.q.startsWith(query)), 'not asked by the alias before it played');
      const next = source(4, 'CKSMH4', 2);
      w.indexer.offer(show, []);
      w.indexer.offerByName(`${query} S01E04`, [next]);
      const seen = await listAndPlay(w, 4, show);
      assert.ok(seen.queries.includes(`${query} S01E04`), `asked by the remembered alias: ${JSON.stringify(seen.queries)}`);
      assert.deepEqual(seen.ways[`memory:tvdb:season "${alias}"`], [[next.title, 'sure', 'search memory']], JSON.stringify(seen.ways));
      assertBytes(seen.answer.body, next.media, 'its find plays');
      return seen;
    }, { tmdb: false }),
  },
  {
    // A find of the remembered way is sure only when its name says no other season or episode, the remembered name
    // one of the title's names. Money Heist's alias query for episode 5 also brings back episode 3 (the bigger, listed
    // first): a maybe, which the Walk does not try before episode 5's Source, so nothing fails and the memory stays.
    // (No TMDB key, as above.)
    name: 'what the remembered way finds is never sure when its name says another episode, and the Walk does not poke the beast first',
    run: async w => withKeys(w, async () => {
      const wrong = heistSource(w, 3, 'CKSMH5W', 5), right = heistSource(w, 5, 'CKSMH5', 2);
      w.indexer.offer(HEIST, []);
      w.indexer.offerByName(`${HEIST_QUERY} S01E05`, [wrong, right]);
      const seen = await listAndPlay(w, 5, HEIST);
      const found = seen.ways[`memory:tvdb:season "${HEIST_ALIAS}"`] ?? [];
      assert.deepEqual(found.find(([r]) => r === wrong.title), [wrong.title, 'maybe', null], `another episode is a maybe: ${JSON.stringify(seen.ways)}`);
      assert.deepEqual(found.find(([r]) => r === right.title), [right.title, 'sure', 'search memory'], JSON.stringify(seen.ways));
      assert.deepEqual(seen.failed, [], 'the Walk tried no Source of another episode');
      assertBytes(seen.answer.body, right.media, 'episode 5 plays its Source');
      return seen;
    }, { tmdb: false }),
  },
  {
    // An indexer that does not answer is no miss. With the one indexer refusing connections (episode 6), then
    // timing out (episode 7), Money Heist's remembered alias finds nothing because nothing answered; episode 8 is still
    // asked by it.
    name: 'an indexer that does not answer leaves Search memory as it is',
    run: async w => withKeys(w, async () => {
      const saved = w.configData.indexers;
      const savedTimeout = process.env.SEARCH_TIMEOUT;
      const refusing = await listen(req => req.socket.destroy());
      const asked = [];
      try {
        w.configData.indexers = [{ ...saved[0], url: refusing }];
        asked.push(await listOnly(w, 6, HEIST));
        w.configData.indexers = saved;
        process.env.SEARCH_TIMEOUT = '1';
        w.indexer.slow(3000);
        asked.push(await listOnly(w, 7, HEIST));
      } finally {
        w.configData.indexers = saved;
        if (savedTimeout === undefined) delete process.env.SEARCH_TIMEOUT; else process.env.SEARCH_TIMEOUT = savedTimeout;
        w.indexer.slow(0);
      }
      assert.ok(asked[1].queries.includes(`${HEIST_QUERY} S01E07`), `episode 7 asked the remembered way: ${JSON.stringify(asked[1].queries)}`);
      const after = await listOnly(w, 8, HEIST);
      assert.ok(after.queries.includes(`${HEIST_QUERY} S01E08`), `still asked by the remembered alias: ${JSON.stringify(after.queries)}`);
      return { asked, after };
    }),
  },
  {
    // A show that is not anime remembered by its number counted straight through ("Title E05", its
    // absolute fallback's way). The strict rule reads no E number, so a find numbered as another episode must not be sure
    // by Search memory; and a number counted from the seasons before (no TVDB) is no proof at all.
    name: 'a show remembered by its number counted straight through: a find numbered as another episode, or a counted number, is never sure',
    run: async w => withKeys(w, async () => {
      const show = 'tt0387201', name = 'Codename Kaiju Memory Dock';
      const episodes = [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3]];
      w.cinemeta.addShow(show, { name, year: '2026', episodes: episodes.map(([season, episode]) => ({ season, episode })) });
      w.tvdb.addShow(show, name, episodes.map(([season, episode], i) => ({ season, episode, aired: `2026-03-${pad(i + 1)}`, absolute: i + 1 })));
      // A release numbered `n` straight through, its file season 2's episode `file`.
      const dock = (n, file, tag, gb) => {
        const title = `Codename.Kaiju.Memory.Dock.E${pad(n)}.1080p.WEB.H264-${tag}`, media = mediaFor(tag);
        return { tag, title, media, link: w.backend.addSeries(tag, title, [{ season: 2, episode: file, media }]), size: gb * GB };
      };
      // S02E01 is found only by its number counted straight through, the absolute fallback once its name found nothing.
      const first = dock(4, 1, 'CKMD4', 3);
      w.indexer.offerByName(`${name} E04`, [first]);
      const played = await listAndPlay(w, 1, show, 2);
      assertBytes(played.answer.body, first.media, `S02E01 plays its Source numbered E04: ${JSON.stringify(played.queries)}`);
      // S02E02: Search memory asks E05 (TVDB's own number); the indexer answers E04 too (the bigger, listed first).
      const again = dock(4, 1, 'CKMD4B', 5), right = dock(5, 2, 'CKMD5', 2);
      w.indexer.offerByName(`${name} E05`, [again, right]);
      const seen = await listAndPlay(w, 2, show, 2);
      const found = seen.ways['memory:main:absolute'] ?? [];
      assert.deepEqual(found.find(([r]) => r === again.title), [again.title, 'maybe', null], `another number is a maybe: ${JSON.stringify(seen.ways)}`);
      assert.deepEqual(found.find(([r]) => r === right.title), [right.title, 'sure', 'search memory'], JSON.stringify(seen.ways));
      assert.deepEqual(seen.failed, [], 'the Walk tried no Source of another episode');
      assertBytes(seen.answer.body, right.media, 'S02E02 plays its Source');
      // S02E03 without the keys: the number is counted from Cinemeta's seasons (3 + 3), so its find is no sure Source.
      const counted = dock(6, 3, 'CKMD6', 2);
      w.indexer.offerByName(`${name} E06`, [counted]);
      const saved = w.configData.searchConfig;
      w.configData.searchConfig = { ...saved, tmdbApiKey: undefined, tvdbApiKey: undefined };
      let noKeys;
      try { noKeys = await listAndPlay(w, 3, show, 2); } finally { w.configData.searchConfig = saved; }
      assert.deepEqual(noKeys.ways['memory:main:absolute'], [[counted.title, 'maybe', null]], `a counted number is no proof: ${JSON.stringify(noKeys.ways)}`);
      return { played, seen, noKeys };
    }),
  },
  {
    // A show remembered by its main name counted straight through, whose next episode no source names in time: it plays
    // by the name held, and its play leaves that name in Search memory, never the title's empty one.
    name: 'a play of a title no source named in time keeps the name Search memory holds',
    run: async w => withKeys(w, async () => {
      const show = 'tt0387301', name = 'Codename Kaiju Memory Quay';
      const episodes = [1, 2, 3].map(episode => ({ season: 1, episode }));
      w.cinemeta.addShow(show, { name, year: '2026', episodes });
      w.tvdb.addShow(show, name, episodes.map((e, i) => ({ ...e, aired: `2026-04-${pad(i + 1)}` })));
      // As after a play of its first episode, found by "Codename Kaiju Memory Quay E01".
      (await w.load('play/searchMemory')).playedFrom({ show, type: 'series', flow: { name } }, { title: name, foundBy: ['name:main:absolute'] });
      const title = 'Codename.Kaiju.Memory.Quay.E02.1080p.WEB.H264-CKMQ2', media = mediaFor('CKMQ2');
      w.indexer.offerByName(`${name} E02`, [{ title, link: w.backend.addSeries('CKMQ2', title, [{ season: 1, episode: 2, media }]), size: 2 * GB }]);
      const sources = [w.cinemeta.source, w.tmdb.source, w.tvdb.source];
      for (const s of sources) s.hold(4000);
      let held;
      try { held = await listAndPlay(w, 2, show); } finally { for (const s of sources) s.hold(0); }
      assert.deepEqual(held.queries, [`${name} E02`], 'asked by the name held alone');
      assertBytes(held.answer.body, media, 'the episode plays');
      await Promise.all(sources.map(s => s.answered()));
      await new Promise(r => setTimeout(r, 500)); // TVDB's requests after its held ones
      const next = await listOnly(w, 3, show);
      assert.ok(next.queries.includes(`${name} E03`), `the next episode is asked by it: ${JSON.stringify(next.queries)}`);
      assert.deepEqual(next.queries.filter(q => !q.startsWith(name)), [], 'and by no empty name');
      return { held, next };
    }),
  },
  {
    // The played line lets a release named by the episode's number be judged (`right_number`): it is the
    // line that names the numbers Codename: Kaiju asked the episode by (dev switch on).
    // Frieren S01E20 plays "Sousou.no.Frieren.20...", TVDB's own number 20, found by the main name counted straight through.
    name: 'the played line names the episode\'s numbers, so the verdict can judge a release named by its number',
    run: async w => withKeys(w, async () => {
      const tag = 'CKSMN20', media = mediaFor(tag), title = 'Sousou.no.Frieren.20.1080p.WEB.H264-CKSMN20';
      const link = w.backend.addSeries(tag, title, [{ season: 1, episode: 20, media }]);
      w.indexer.offer(FRIEREN, []);
      w.indexer.offerByName(`${MAIN} 20`, [{ tag, title, media, link, size: 3 * GB }]);
      const seen = await listAndPlay(w, 20);
      assertBytes(seen.answer.body, media, 'episode 20 plays its Source named by its number');
      const absolute = (seen.playedLine?.numbers ?? []).find(n => n.numbering === 'absolute');
      assert.deepEqual(absolute && [absolute.episode, absolute.names.includes(MAIN), absolute.counted ?? false], [20, true, false],
        `the played line names the number counted straight through, TVDB's own: ${JSON.stringify(seen.playedLine)}`);
      return seen;
    }),
  },
  {
    // Search memory of an anime's own cour (Spy x Family S01E14 plays "Part 2 -
    // 02", found by the cour's Manami name in its own numbering). The next episode asks the cour's query again, and the
    // cour's name takes no other name's slot: it is not asked in the season or counted straight through, and a release
    // named by it and the episode's number counted straight through ("Part 2 - 15", the cour's 15th) is no proof of
    // S01E15 (absolute 15, TVDB's own), nor is the first cour's "Spy x Family - 03", which the cour's query also brings
    // back: the cour's number goes with the cour's name only. So the wrong episode never plays.
    name: 'a remembered own cour takes no name slot, and the cour\'s name with the absolute number proves nothing',
    run: async w => withKeys(w, async () => {
      const SPY = 'tt13706018', cour = 'Spy x Family Part 2';
      const release = (n, tag, episode, gb) => {
        const title = `[CKSubs] ${cour} - ${pad(n)} [1080p] [${tag}].mkv`, media = mediaFor(tag);
        return { tag, title, media, link: w.backend.addSeries(tag, title, [{ season: 1, episode, media }]), size: gb * GB };
      };
      w.indexer.offer(SPY, []);
      const first = release(2, 'CKSPY14', 14, 3);
      w.indexer.offerByName(`${cour} 02`, [first]);
      const played = await listAndPlay(w, 14, SPY);
      assertBytes(played.answer.body, first.media, `S01E14 plays its cour's Source: ${JSON.stringify(played.ways)}`);
      const wrong = release(15, 'CKSPY15W', 15, 9), right = release(3, 'CKSPY15', 15, 2);
      const firstCour = { ...release(3, 'CKSPY3', 15, 5), title: '[CKSubs] Spy x Family - 03 [1080p] [CKSPY3].mkv' };
      firstCour.link = w.backend.addSeries(firstCour.tag + 'B', firstCour.title, [{ season: 1, episode: 15, media: firstCour.media }]);
      w.indexer.offer(SPY, [wrong]);
      w.indexer.offerByName(`${cour} 15`, [wrong]);
      w.indexer.offerByName(`${cour} 03`, [firstCour, right]);
      const seen = await listAndPlay(w, 15, SPY);
      const inSeason = q => q.match(/^(.*) S01E(\d\d)$/);
      const seasonNames = qs => qs.filter(inSeason).map(q => inSeason(q)[1]);
      assert.ok(seen.queries.includes(`${cour} 03`), `the cour's query is asked: ${JSON.stringify(seen.queries)}`);
      assert.deepEqual(seasonNames(seen.queries), seasonNames(played.queries), `the cour's name takes no other name's slot: ${JSON.stringify(seen.queries)}`);
      assert.ok(!seen.queries.includes(`${cour} 15`), `the cour's name is not counted straight through: ${JSON.stringify(seen.queries)}`);
      for (const no of [wrong, firstCour]) {
        const marks = Object.values(seen.ways).flat().filter(([r]) => r === no.title);
        assert.ok(!marks.some(([, f]) => f === 'sure'), `"${no.title}" is no proof of S01E15: ${JSON.stringify(seen.ways)}`);
      }
      assertBytes(seen.answer.body, right.media, 'S01E15 plays the cour\'s own episode 3');
      return { played: played.queries, seen };
    }),
  },
  {
    // In a real start's order: an episode plays from the fourth-ranked name, Codename: Kaiju is restarted with its stores kept
    // (a new process on the same config folder), then the next episode still asks by it.
    name: 'restarted with its stores kept, Codename: Kaiju still asks the next episode the remembered way',
    run: async w => withKeys(w, async () => {
      await playsFromFourth(w, 18, 'CKSM18');
      const restarted = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
        env: { ...process.env, SEARCH_MEMORY_STAGE: 'restarted', INTEGRATION_RESULTS: `${output}.restarted` }, encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 ** 2,
      });
      const line = (restarted.stdout ?? '').split('\n').find(l => l.startsWith('INTEGRATION RESULT '));
      assert.ok(line, `the restarted Codename: Kaiju answered (exit ${restarted.status}): ${(restarted.stderr ?? '').slice(-2000)}`);
      const seen = JSON.parse(line.slice('INTEGRATION RESULT '.length));
      assert.equal(seen.status, 'pass', JSON.stringify(seen));
      return seen;
    }),
  },
];

/** The restarted process's one scenario: the episode after the one played before the restart. */
const restartedScenarios = [
  {
    name: 'the next episode, after the restart, asks by the remembered name',
    run: async w => withKeys(w, async () => {
      const after = await listOnly(w, 19);
      assert.ok(after.queries.includes(`${FOURTH} S01E19`), `asked by the remembered way after the restart: ${JSON.stringify(after.queries)}`);
      return after;
    }),
  },
];

try {
  const w = await createPlayTimeWorld({ root, listen });
  const results = [];
  for (const s of stage === 'restarted' ? restartedScenarios : scenarios) {
    try { results.push({ name: s.name, status: 'pass', seen: await s.run(w) }); } catch (e) { results.push({ name: s.name, status: 'fail', error: String(e?.stack || e) }); }
  }
  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
