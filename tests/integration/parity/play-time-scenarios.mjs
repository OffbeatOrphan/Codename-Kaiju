// Play-time check scenarios (Play entry, Unchecked Source).
// Each scenario asks for a title's stream list through the fake indexer, then plays an entry of it,
// and asserts only on what the player receives, what the fake news server was asked and what
// reached the fake AltMount; one scenario asserts on the log lines a log reader reads.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assertBytes } from './bytes.mjs';
import { scrambledRarSet, capturedScrambledSet, isWaiting } from './fake-nntp.mjs';
import { IVY_PARTS } from './archive-releases.mjs';

/** A lower cap on the health checks' Usenet connections for one scenario (Codename: Kaiju's own is fixed, no setting);
 *  the function it gives puts the own one back. */
async function capConnections(w, cap) {
  const { bindHealthCheckConnectionCap, DEFAULT_HEALTH_CHECK_CONNECTION_CAP } = await w.load('health/nntpConnection');
  bindHealthCheckConnectionCap(() => cap);
  return () => bindHealthCheckConnectionCap(() => DEFAULT_HEALTH_CHECK_CONNECTION_CAP);
}

const mediaFor = tag => Buffer.from(`Codename: Kaiju play-time bytes for ${tag}: 0123456789abcdefghijklmnopqrstuvwxyz`);
const GB = 1024 ** 3;
/** The i-th size of a list from `gb` GB down, each too small to be the Gemini of the one above, so a ready Source
 *  waits for the ones above it and the first healthy in list order plays. */
const sizeDown = (gb, i) => Math.round(gb * 0.7 ** i * GB);
let nextImdb = 1000001;

/**
 * Offer movie Sources for a new title, in list order (same quality, sizes going down, so Codename: Kaiju's sort keeps
 * this order). Each spec: { tag, release? (its name after the year), gb? (its size), file? (its video file's name, a healthy one's), kind: 'healthy' | 'dead' | 'gone' | 'rejected' | 'never-ready' | 'first-byte-400' | 'mid-stream-drops' | 'scrambled-rar4' | 'disc-image' }
 * ('gone': the indexer answers 404 to every grab of it; 'first-byte-400': AltMount answers 400 to its first byte;
 * 'mid-stream-drops': its stream breaks halfway through its first read, then before any byte on its next `drops - 1`).
 * Returns { id, sources: [{ tag, title, media }] }.
 */
export function offerMovie({ backend, indexer }, specs) {
  const id = `tt${nextImdb++}`;
  const items = specs.map((spec, i) => {
    const title = `Codename.Kaiju.PlayTime.${spec.tag}.2026.${spec.release ?? '2160p.WEB-DL.H265-GRP'}`;
    const media = mediaFor(spec.tag);
    const kind = spec.kind ?? 'healthy';
    const link = kind === 'healthy' ? backend.addMovie(spec.tag, title, media, spec.file ? { file: spec.file } : {})
      : kind === 'dead' ? backend.addMovie(spec.tag, title, media, { dead: true })
      : kind === 'gone' ? backend.addGone(spec.tag)
      : kind === 'rejected' ? backend.addRejected(spec.tag, title)
      : kind === 'never-ready' ? backend.addNeverReady(spec.tag, title)
      : kind === 'first-byte-400' ? backend.addFirstByteFault(spec.tag, title, media, 'bad-request')
      : kind === 'mid-stream-drops' ? backend.addMidStreamDrops(spec.tag, title, media, spec.drops)
      : backend.addRefused(spec.tag, title, kind);
    return { tag: spec.tag, title, media, link, size: spec.gb ? Math.round(spec.gb * GB) : sizeDown(20, i) };
  });
  indexer.offer(id, items);
  return { id, sources: items };
}

/** Offer single-episode Sources of S01E02 for a new show, in list order. Each spec: { tag, dead? }. */
function offerEpisode({ backend, indexer }, specs) {
  const show = `tt${nextImdb++}`;
  const items = specs.map((spec, i) => {
    const title = `Codename.Kaiju.PlayTime.Show.S01E02.2160p.WEB-DL.H265-${spec.tag}`;
    const media = mediaFor(spec.tag);
    const link = backend.addSeries(spec.tag, title, [{ season: 1, episode: 2, media }], { dead: spec.dead });
    return { tag: spec.tag, title, media, link, size: sizeDown(8, i) };
  });
  indexer.offer(show, items);
  return { id: `${show}:1:2`, sources: items };
}

/**
 * Offer, for S01E02 of a new show, a season pack of loose videos (S01E01 to S01E03, one file per episode, the
 * layout of a real edge2020 pack) on top, then a single-episode Source. `deadEpisodes`: the pack episodes whose
 * articles are missing. Returns { id, pack, single }.
 */
function offerPackThenEpisode({ backend, indexer }, tag, deadEpisodes) {
  const show = `tt${nextImdb++}`;
  const packTitle = `Codename.Kaiju.PlayTime.Pack.S01.2160p.WEB-DL.H265-${tag}`;
  const episodes = [1, 2, 3].map(episode => ({ season: 1, episode, media: mediaFor(`${tag}-e${episode}`) }));
  const pack = { tag: `${tag}-pack`, title: packTitle, media: episodes[1].media, size: 30 * GB };
  pack.link = backend.addSeries(pack.tag, packTitle, episodes, { deadEpisodes });
  const single = { tag: `${tag}-single`, title: `Codename.Kaiju.PlayTime.Pack.S01E02.2160p.WEB-DL.H265-${tag}`, media: mediaFor(`${tag}-single`), size: 8 * GB };
  single.link = backend.addSeries(single.tag, single.title, [{ season: 1, episode: 2, media: single.media }]);
  indexer.offer(show, [pack, single]);
  return { id: `${show}:1:2`, pack, single };
}

/**
 * Offer, for S01E02 of a new daily show (TVDB: aired 2026-11-03), a season pack whose files are named by aired date,
 * not SxxExx (S01E01 to S01E03), on top, then a single-episode Source of S01E02. S01E02's file in the pack is gone
 * (its articles missing), the others are complete. Returns { id, pack, single }.
 */
function offerDailyPackThenEpisode({ backend, indexer, tvdb }, tag) {
  const show = `tt${nextImdb++}`;
  const aired = ['2026-11-02', '2026-11-03', '2026-11-04'];
  tvdb.addShow(show, `Codename Kaiju Daily ${tag}`, aired.map((a, i) => ({ season: 1, episode: i + 1, aired: a })));
  const packTitle = `Codename.Kaiju.PlayTime.Daily.S01.1080p.WEB-DL.H264-${tag}`;
  const episodes = aired.map((a, i) => ({ season: 1, episode: i + 1, media: mediaFor(`${tag}-e${i + 1}`), name: `Codename.Kaiju.PlayTime.Daily.${a.replace(/-/g, '.')}.1080p.WEB-DL.H264-${tag}` }));
  const pack = { tag: `${tag}-pack`, title: packTitle, media: episodes[1].media, size: 30 * GB };
  pack.link = backend.addSeries(pack.tag, packTitle, episodes, { deadEpisodes: [2] });
  const single = { tag: `${tag}-single`, title: `Codename.Kaiju.PlayTime.Daily.S01E02.1080p.WEB-DL.H264-${tag}`, media: mediaFor(`${tag}-single`), size: 2 * GB };
  single.link = backend.addSeries(single.tag, single.title, [{ season: 1, episode: 2, media: single.media }]);
  indexer.offer(show, [pack, single]);
  return { id: `${show}:1:2`, pack, single };
}

/**
 * Offer, for S04E07 of a new show, The Wire's CtrlHD layout: a season pack of loose videos naming its files
 * `S0406`, `S0407`, `S0408` (season and episode with no E) on top, then a pack naming them `S04E06` ... Fake AltMount
 * picks each pack's episode as real AltMount v0.4.0 does, by the names in the NZB it is sent (`matchNames`).
 * Returns { id, ssee, named }.
 */
function offerSseePackThenNamedPack({ backend, indexer }, tag) {
  const show = `tt${nextImdb++}`;
  const pack = (name, size, group) => {
    // The tag in the group keeps each scenario's titles and file names (fake AltMount's paths) its own.
    group = `${group}${tag}`;
    const title = `Codename.Kaiju.PlayTime.Wire.S04.1080p.BluRay.DD5.1.x264-${group}`;
    const episodes = [6, 7, 8].map(episode => ({ season: 4, episode, media: mediaFor(`${tag}-${group}-e${episode}`),
      name: `Codename.Kaiju.PlayTime.Wire.${name(episode)}.1080p.BluRay.DD5.1.x264-${group}` }));
    const p = { tag: `${tag}-${group}`, title, media: episodes[1].media, size };
    p.link = backend.addSeries(p.tag, title, episodes, { matchNames: true });
    return p;
  };
  const ssee = pack(e => `S04${String(e).padStart(2, '0')}`, 80 * GB, 'CtrlHD');
  const named = pack(e => `S04E${String(e).padStart(2, '0')}`, 40 * GB, 'XILEF');
  indexer.offer(show, [ssee, named]);
  return { id: `${show}:4:7`, ssee, named };
}

/**
 * Releases in which AltMount v0.4.0's matcher finds no file for `episode`: `what` they hold, and `parts(tag)`,
 * the archive fixtures as posted [{ fixture, name }]. The archives hold the real files' names
 * (tests/fixtures/archives/make.sh).
 */
const RELEASES_WITH_NO_EPISODE_FILE = {
  // iVy's Star Wars Clone Wars S01 RAR5 set, for S01E04.
  ivy: { what: 'one file AltMount reads as other episodes (S01E01-E10)', episode: 4,
    parts: tag => IVY_PARTS.map((fixture, i) => ({ fixture, name: `Codename.Kaiju.PlayTime.CloneWars.S01-${tag}.part0${i + 1}.rar` })) },
  // TrashEnthusiast's Rent-a-Girlfriend S01 7z, only an NCED and an NCOP under Extras, for S01E41.
  extras: { what: 'only extras (an NCED and an NCOP)', episode: 41,
    parts: tag => [{ fixture: 'rent-a-girlfriend-extras.7z', name: `Codename.Kaiju.PlayTime.Rental.S01-${tag}.7z` }] },
};

/**
 * Offer, for an episode of a new show, a release of RELEASES_WITH_NO_EPISODE_FILE on top, then a single-episode Source
 * of that episode. Fake AltMount imports the release and answers no stream, as real AltMount did. Returns
 * { id, pack, single }.
 */
function offerReleaseWithNoEpisodeFile({ backend, indexer }, tag, { episode, parts }) {
  const show = `tt${nextImdb++}`;
  const pack = { tag: `${tag}-pack`, title: `Codename.Kaiju.PlayTime.NoEpisodeFile.S01.2160p.WEB-DL.H265-${tag}`, media: mediaFor(`${tag}-pack`), size: 30 * GB };
  pack.link = backend.addArchive(pack.tag, pack.title, pack.media, parts(tag), { noEpisodeFile: true });
  const e = String(episode).padStart(2, '0');
  const single = { tag: `${tag}-single`, title: `Codename.Kaiju.PlayTime.NoEpisodeFile.S01E${e}.2160p.WEB-DL.H265-${tag}`, media: mediaFor(`${tag}-single`), size: 8 * GB };
  single.link = backend.addSeries(single.tag, single.title, [{ season: 1, episode, media: single.media }]);
  indexer.offer(show, [pack, single]);
  return { id: `${show}:1:${episode}`, pack, single };
}

/** Run fn with the fake TVDB's key in the settings, so titles get their episodes (and aired dates) from it. */
async function withTvdb(w, fn) {
  const saved = w.configData.searchConfig;
  w.configData.searchConfig = { ...saved, tvdbApiKey: w.tvdb.key };
  try { return await fn(); } finally { w.configData.searchConfig = saved; }
}

/**
 * A press of the Play entry on a daily show's date-named pack (offerDailyPackThenEpisode) checks the pack on S01E02's file,
 * found by its aired date, so the pack whose S01E02 is gone never reaches AltMount and the Play entry plays S01E02 from the
 * next Source. The same whether the press walks on its own (On Click) or joins its Ambush (On Search).
 */
async function assertPlayEntryPlaysTheAiredEpisode(w, { id, pack, single }, headStart) {
  await withLogs(async lines => {
    const streams = await w.list('series', id);
    assert.equal(entryTitle(streams[1]), pack.title, 'the pack is the top Source');
    if (headStart) await playEntryDone(lines, id.split(':')[0]);
    const r = await play(streams[0].url);
    assert.equal(r.status, 200);
    assertBytes(r.body, single.media, 'The Play entry plays S01E02 from the next Source');
  });
  assert.equal(w.backend.submitsFor(pack.tag), 0, 'the pack whose aired-date file is gone never reaches AltMount');
}

/**
 * A pack blocked on its wanted episode (S01E02, `id`) is remembered dead for that episode only: S01E02's list no
 * longer offers it, S01E03's still does.
 */
async function assertDeadForThisEpisodeOnly(w, id, pack) {
  const titles = async episodeId => (await w.list('series', episodeId)).filter(s => !isPlayEntry(s)).map(entryTitle);
  assert.ok(!(await titles(id)).includes(pack.title), 'the pack is dead for the episode its check blocked');
  assert.ok((await titles(id.replace(/:2$/, ':3'))).includes(pack.title), 'another episode\'s list still offers the pack');
}

export async function play(url, range, timeoutMs = 30000) {
  const res = await fetch(url, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

/** Run fn(lines) and collect what Codename: Kaiju logs meanwhile (its console.log lines). */
export async function withLogs(fn) {
  const lines = [];
  const saved = console.log;
  console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  try { return { result: await fn(lines), lines }; } finally { console.log = saved; }
}

/** Wait until test passes (a log line, or the fakes' state), or fail after 20 s naming what. */
export async function until(test, what) {
  const deadline = Date.now() + 20000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`${what} not within 20 s`);
    await new Promise(r => setTimeout(r, 25));
  }
}

/** Wait until the Play entry's run has ended (its summary line "N checked · N healthy"), so every import it makes has been made.
 *  With a title id, only that title's run counts. */
async function playEntryDone(lines, id = '') {
  const done = new RegExp(`Play entry \\[[^\\]]*${id}[^\\]]*\\]\\s+\\d+ checked · \\d+ healthy`);
  await until(() => lines.some(l => done.test(l)), `The Play entry's run${id ? ` for ${id}` : ''}`);
}

/**
 * A Walk ends when another title's list is asked for: every check of the Sources tagged
 * `prefix` that was under way had its connection closed, unanswered, before that title's search reached the indexer.
 */
function assertStoppedBeforeSearch(w, prefix, nextId) {
  const search = w.indexer.searches.find(s => `tt${s.imdbid}` === nextId);
  assert.ok(search, `${nextId} was searched`);
  const asks = w.news.state.asks.filter(a => a.id.startsWith(prefix));
  assert.ok(asks.length > 0, `${prefix} was being checked`);
  for (const a of asks) {
    assert.ok(a.closed !== undefined, `${a.id}: its check was stopped, not answered`);
    assert.ok(a.closed <= search.at, `${a.id}: stopped ${a.closed - search.at} ms after ${nextId}'s search began, not before it`);
  }
}

/** How many of a Source's articles the fake news server was asked about (it was checked). */
const checked = (w, tag) => w.news.state.stats.filter(x => x.startsWith(`${tag}-s`)).length;

/** The failure video is a long video/mp4, much bigger than the synthetic media. */
function assertFailureVideo(r) {
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'video/mp4', 'player should get the failure video');
  assert.ok(r.body.length > 10_000, 'failure video is not Backend media');
}

/** A tuning number, env only: a setting's env name. */
const TUNING_ENV = { candidateCount: 'PLAY_CANDIDATE_COUNT', priorityMoviesTimeoutSeconds: 'PLAY_MOVIES_TIMEOUT' };

/** Run fn with these env vars set (undefined: unset), then put the old values back. */
async function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  const set = vs => { for (const [k, v] of Object.entries(vs)) { if (v === undefined) delete process.env[k]; else process.env[k] = String(v); } };
  set(vars);
  try { return await fn(); } finally { set(saved); }
}

/** Run fn with these tuning numbers set through their env and the dev switch on, as development has it (they work only
 *  with it on), then put the suite's back. */
async function withTuning(w, vars, fn) {
  if (Object.keys(vars).length === 0) return fn();
  const savedDev = w.configData.devDiagnostics;
  w.configData.devDiagnostics = true;
  try { return await withEnv(vars, fn); } finally { w.configData.devDiagnostics = savedDev; }
}

/** Run fn with these play settings on top of the suite's (the tuning numbers through their env, with the dev switch on),
 *  then put the suite's back. */
export async function withSettings(w, patch, fn) {
  const env = {}, saved = w.configData.play, rest = {};
  for (const [k, v] of Object.entries(patch)) { if (TUNING_ENV[k]) env[TUNING_ENV[k]] = v; else rest[k] = v; }
  w.configData.play = { ...saved, ...rest };
  try { return await withTuning(w, env, fn); } finally { w.configData.play = saved; }
}

/** Per Source tag, when the fake news server was first asked for one of its articles and when it last answered. */
function checkTimes(news, tags) {
  return tags.map(tag => {
    const mine = news.state.asks.filter(a => a.id.startsWith(`${tag}-`));
    return { tag, from: Math.min(...mine.map(a => a.asked)), to: Math.max(...mine.map(a => a.answered ?? Infinity)) };
  });
}

/** The most Sources whose checks were under way at one time. */
function mostAtOnce(times) {
  const edges = times.flatMap(t => [[t.from, 1], [t.to, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let now = 0, most = 0;
  for (const [, d] of edges) { now += d; most = Math.max(most, now); }
  return most;
}

/**
 * A run's visit as a log reader reads it: the list request, a Browse pause long enough for the Ambush, then a
 * press of the Play entry. Returns Codename: Kaiju's lines, each after its time as `docker logs --timestamps` writes it, and the play.
 */
async function capturedVisit(w, id) {
  const visit = { id, t_start: new Date().toISOString() };
  const { lines, r } = await timedLines(async lines => {
    const streams = await w.list('movie', id);
    await playEntryDone(lines, id);
    return play(streams[0].url);
  });
  return { lines, visit, r };
}

/** Run fn(lines) and collect Codename: Kaiju's lines meanwhile, each after its time as `docker logs --timestamps` writes it. */
async function timedLines(fn) {
  const lines = [];
  const saved = console.log;
  console.log = (...a) => { lines.push(`${new Date().toISOString()} ${a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`); };
  try { return { r: await fn(lines), lines }; } finally { console.log = saved; }
}

/** The step lines among Codename: Kaiju's lines, parsed. */
const stepsOf = lines => lines.filter(l => l.includes('[KAIJU-STEP] ')).map(l => JSON.parse(l.split('[KAIJU-STEP] ')[1]));

/**
 * What a log reader reads of one visit's play from Codename: Kaiju's lines: the real reader, steplines.read_play
 * (steplines.py beside this file). visit: { id, t_start }.
 */
function readPlay(lines, visit) {
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); import steplines; a = json.load(sys.stdin); '
    + 'print(json.dumps(steplines.read_play(a["text"], a["visit"])))';
  const r = spawnSync('python3', ['-I', '-c', code, fileURLToPath(new URL('.', import.meta.url))],
    { input: JSON.stringify({ text: lines.join('\n') + '\n', visit }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

/** Why a Source whose first byte AltMount answers 400 failed, in Codename: Kaiju's words without the file path. */
const FIRST_BYTE_400 = 'First byte failed (status 400); the Source is kept';

// Found by its address, not its name.
export const isPlayEntry = s => String(s.url).includes('/play/stream/play-entry');
/** The Play entry's name in a player. */
const PLAY_ENTRY_NAME = 'Pulse Hunt';
/** The release name a list entry plays (from its tile envelope). */
export const entryTitle = s => JSON.parse(Buffer.from(new URL(s.url).searchParams.get('t'), 'base64url').toString()).title;

/** How long the slow indexer takes to answer a search in the list deadline's scenarios. */
const SLOW_INDEXER_MS = 1500;
// Unscramble's pause runs on Node's monotonic timer clock while the fake news server stamps its asks with Date.now()
// in whole milliseconds, so a 1000 ms pause can measure 999 ms between two stamps (seen on CI). The pause asserts
// allow this much.
const CLOCK_SLACK_MS = 2;

/** The searches an indexer was asked since `from` (its `searches.length` before), and whether any was answered: the
 *  order of the list and the slow indexer's answer, not their times. */
function answeredSince(indexer, from) {
  const asked = indexer.searches.slice(from);
  assert.ok(asked.length > 0, 'the slow indexer was asked');
  return asked.some(s => s.answered !== undefined);
}

/** Hold `indexer`'s searches until the test lets them go, or for 20 s at most (the file's `until`): a list that waits
 *  for it then fails its assert instead of hanging the suite. Returns what lets them go. */
function hold(indexer) {
  indexer.slow(Infinity);
  const backstop = setTimeout(() => indexer.slow(0), 20000);
  return () => { clearTimeout(backstop); indexer.slow(0); };
}

/** Let a slow (or held) indexer answer, and wait until Codename: Kaiju has taken its late answer for title `id` (its "Late
 *  answer" line), which the list's Regeneration group holds from then on: an event, not a wait past its time. */
async function lateAnswerTaken(slow, id) {
  await withLogs(async lines => {
    slow.slow(0);
    await until(() => lines.some(l => l.includes(`Late answer for movie ${id}:`)), `Codename: Kaiju's late answer for ${id}`);
  });
}

/**
 * Offer movie Sources for a new title named `Codename Kaiju PlayTime <name>` (2026) on the suite's indexer (fast) and on the
 * second one, which answers SLOW_INDEXER_MS late. Each spec: { tag, kind?: 'healthy' | 'dead', file? (the NZB's
 * video file name) }. A tag that
 * ends in `-CE` makes a maybe (`CE` between the name and the year), any other a sure Source. Sizes go down in the
 * order given, fast ones first. Returns { id, fast: [...], slow: [...] }, each { tag, title, media, link, size }.
 */
function offerFastAndSlow(w, name, fastSpecs, slowSpecs) {
  const id = `tt${nextImdb++}`;
  w.cinemeta.add(id, { name: `Codename Kaiju PlayTime ${name}`, year: '2026' });
  let i = 0;
  const make = spec => {
    const group = spec.tag.endsWith('-CE') ? `${name}-CE` : name;
    const title = `Codename.Kaiju.PlayTime.${group}.2026.${spec.resolution ?? '2160p'}.WEB-DL.H265-${spec.tag.replace(/-/g, '')}`;
    const media = mediaFor(spec.tag);
    const link = w.backend.addMovie(spec.tag, title, media, spec.kind === 'dead' ? { dead: true } : spec.file ? { file: spec.file } : {});
    return { tag: spec.tag, title, media, link, size: sizeDown(20, i++) };
  };
  const fast = fastSpecs.map(make), slow = slowSpecs.map(make);
  w.indexer.offer(id, fast);
  w.second.offer(id, slow);
  w.second.slow(SLOW_INDEXER_MS);
  return { id, fast, slow };
}

/**
 * A title whose Release the fast indexer (the second one here) lists with a copy it refuses (429), under a dead Source
 * whose check is held past the slow indexer's answer; the suite's indexer, slowed by SLOW_INDEXER_MS, has the same
 * upload. Returns { id, dead, rel }. `endLateCopy` puts the indexer and the news server back.
 */
function offerLateCopy(w, name) {
  w.stats.resetAllStats();
  const id = `tt${nextImdb++}`;
  w.cinemeta.add(id, { name: `Codename Kaiju PlayTime ${name}`, year: '2026' });
  const title = group => `Codename.Kaiju.PlayTime.${name}.2026.2160p.WEB-DL.H265-${group}`;
  const dead = { tag: `${name}-dead`, title: title('DEAD'), size: 20 * GB };
  dead.link = w.second.copy(`${dead.tag}-second`, w.backend.addMovie(dead.tag, dead.title, mediaFor(dead.tag), { dead: true }));
  const rel = { tag: `${name}-rel`, title: title('REL'), size: 19 * GB, media: mediaFor(`${name}-rel`) };
  const upload = w.backend.addMovie(rel.tag, rel.title, rel.media);
  w.second.offer(id, [dead, { title: rel.title, size: rel.size, link: w.second.copy(`${rel.tag}-second`, upload, { refuse: { status: 429 } }) }]);
  w.indexer.offer(id, [{ title: rel.title, size: rel.size, link: upload }]);
  w.indexer.slow(SLOW_INDEXER_MS);
  w.news.slow(`${dead.tag}-`, SLOW_INDEXER_MS + 1000);
  return { id, dead, rel };
}
function endLateCopy(w, name) {
  w.indexer.slow(0);
  w.news.slow(`${name}-dead-`, 0);
}

/**
 * Offer movie Releases for a new title on the suite's indexer and on the second one, in list order (same
 * quality, sizes going down). Each spec: { tag, on: 'both' | 'one' | 'second' (the second indexer only), apart? (the
 * second indexer's size, off by this fraction), dead? (its articles are missing: the check blocks it), refused? (the
 * second indexer refuses its grabs so, e.g. { status: 429 }), hole? (a RAR set, the suite's indexer's NZB of it leaving
 * this article out of its volume 2; the second indexer's is whole) }. The second indexer's copy has its own link
 * (`<tag>-second`) and serves the same NZB. Returns { id, releases: [{ tag, title, size, media, link, copy }] }.
 */
function offerReleases({ backend, indexer, second }, specs) {
  const id = `tt${nextImdb++}`;
  const first = [], other = [];
  const releases = specs.map((spec, i) => {
    const title = `Codename.Kaiju.PlayTime.${spec.tag}.2026.2160p.WEB-DL.H265-GRP`;
    const size = sizeDown(20, i);
    const media = mediaFor(spec.tag);
    const link = spec.hole ? backend.addArchive(spec.tag, title, media, IVY_PARTS.map((fixture, p) => ({ fixture, name: `${title}.part0${p + 1}.rar` })))
      : backend.addMovie(spec.tag, title, media, spec.dead ? { dead: true } : {});
    if (spec.hole) backend.leaveOut(spec.tag, '.part02.rar', spec.hole);
    const copy = second.copy(`${spec.tag}-second`, link, { refuse: spec.refused });
    if (spec.on !== 'second') first.push({ title, size, link });
    if (spec.on === 'both' || spec.on === 'second') other.push({ title, size: Math.round(size * (1 + (spec.apart ?? 0.004))), link: copy });
    return { tag: spec.tag, title, size, media, link, copy };
  });
  indexer.offer(id, first);
  second.offer(id, other);
  return { id, releases };
}

/** Which indexers a Release's NZB was fetched from, as counts: the suite's ('Parity') and the second one ('Second'). */
const fetchedFrom = (w, tag) => ({
  Parity: w.backend.grabs.filter(g => g.tag === tag).length,
  Second: w.second.grabbedTags.filter(t => t === `${tag}-second`).length,
});

/** The Play-time checks of a release name (its `play_check` step lines). */
const checksOf = (lines, title) => stepsOf(lines).filter(s => s.step === 'play_check' && s.title === title).length;

/** List a title, press the Play entry and check it plays this Release's video. Returns Codename: Kaiju's lines meanwhile. */
async function playEntryPlays(w, id, release) {
  const { result: r, lines } = await withLogs(async () => play((await w.list('movie', id))[0].url));
  assert.equal(r.status, 200, `The Play entry plays ${release.tag}`);
  assertBytes(r.body, release.media, `The Play entry plays ${release.tag}'s video`);
  return lines;
}

/** List a title and click the entry of this Release (the Ambush off: the entry walks on alone). */
async function entryPlays(w, id, clicked, release = clicked) {
  return withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
    const { result: r, lines } = await withLogs(async () => {
      const entry = (await w.list('movie', id)).find(s => !isPlayEntry(s) && entryTitle(s) === clicked.title);
      assert.ok(entry, `${clicked.tag} is listed`);
      return play(entry.url);
    });
    assert.equal(r.status, 200, `the list entry of ${clicked.tag} plays`);
    assertBytes(r.body, release.media, `the list entry plays ${release.tag}'s video`);
    return lines;
  });
}

/** Whether a title's list offers this Release. */
export const offered = async (w, id, release) => (await w.list('movie', id)).some(s => !isPlayEntry(s) && entryTitle(s) === release.title);

export const playTimeScenarios = [
  {
    // A player keeps a list for hours, and its Regeneration group lives as long as the search cache (2.5 h). A press
    // of the Play entry after both expired searches the title again and plays, not the failure video (every press
    // of a list kept 2.5 h played the failure video).
    id: 'a-play-entry-pressed-after-its-list-expired-searches-again-and-plays',
    async run(w) {
      const { id, releases: [rel] } = offerReleases(w, [{ tag: 'expired-rel', on: 'one' }]);
      const streams = await w.list('movie', id);
      assert.ok(isPlayEntry(streams[0]), 'the list starts with the Play entry');
      const first = await play(streams[0].url); // watched once: the title's Walk has ended
      assert.equal(first.status, 200, 'The Play entry plays the first time');
      const { clearSearchCache } = await w.load('addon/index');
      clearSearchCache(); // hours later: the list's search, its Regeneration group and its session expired
      const { result: r, lines } = await withLogs(() => play(streams[0].url));
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, rel.media, 'The Play entry plays the Release\'s video');
      assert.ok(lines.some(l => l.includes('Play entry pressed after its list expired')), 'it searched the title again');
      assert.ok(!lines.some(l => l.includes('serving failure video')), 'no failure video');
    },
  },
  {
    // A Release on two indexers is one entry of the Walk: The Play entry grabs its NZB from one
    // indexer, checks it once and hands it to AltMount once; its other Source is never fetched.
    id: 'a-release-on-two-indexers-is-grabbed-and-checked-once',
    run: w => withIndexer(w, w.second.entry, async () => {
      const { id, releases: [rel] } = offerReleases(w, [{ tag: 'once-rel', on: 'both' }]);
      const lines = await playEntryPlays(w, id, rel);
      const from = fetchedFrom(w, rel.tag);
      assert.equal(from.Parity + from.Second, 1, `one grab of the Release (${JSON.stringify(from)})`);
      assert.equal(checksOf(lines, rel.title), 1, 'one Play-time check');
      assert.equal(w.backend.submitsFor(rel.tag), 1, 'handed to AltMount once');
    }),
  },
  {
    // A Release's NZB is fetched from the indexer whose recent NZB downloads were fastest, a tie going to the
    // indexer listed first. When that indexer refuses (429, as at its download limit), the Walk takes the Release's
    // Source on the other indexer: the Release still plays, is checked once, and stays alive.
    id: 'a-releases-nzb-comes-from-the-fastest-indexer-and-from-the-other-when-it-refuses',
    run: w => withIndexer(w, w.second.entry, async () => {
      w.stats.resetAllStats();
      try {
        const { id: tieId, releases: [tie] } = offerReleases(w, [{ tag: 'fastest-tie', on: 'both' }]);
        await playEntryPlays(w, tieId, tie);
        assert.deepEqual(fetchedFrom(w, tie.tag), { Parity: 1, Second: 0 }, 'no NZB downloads yet: the indexer listed first');
        // The suite's indexer downloads an NZB slowly, the second one quickly.
        w.backend.slowGrabs('fastest-slow', 600);
        const { id: slowId, releases: [slow] } = offerReleases(w, [{ tag: 'fastest-slow', on: 'one' }]);
        await playEntryPlays(w, slowId, slow);
        const { id: quickId, releases: [quick] } = offerReleases(w, [{ tag: 'fastest-quick', on: 'second' }]);
        await playEntryPlays(w, quickId, quick);
        assert.deepEqual(fetchedFrom(w, quick.tag), { Parity: 0, Second: 1 });

        const { id, releases: [both] } = offerReleases(w, [{ tag: 'fastest-both', on: 'both' }]);
        await playEntryPlays(w, id, both);
        assert.deepEqual(fetchedFrom(w, both.tag), { Parity: 0, Second: 1 }, 'the fastest indexer\'s NZB');

        const { id: refusedId, releases: [refused] } = offerReleases(w, [{ tag: 'fastest-refused', on: 'both', refused: { status: 429 } }]);
        const lines = await playEntryPlays(w, refusedId, refused);
        assert.deepEqual(fetchedFrom(w, refused.tag), { Parity: 1, Second: 1 }, 'the fastest refused, then the other indexer\'s Source');
        assert.equal(checksOf(lines, refused.title), 1, 'checked once');
        assert.ok(await offered(w, refusedId, refused), 'a refusal leaves the Release alive');
      } finally {
        w.backend.slowGrabs('fastest-slow', 0);
      }
    }),
  },
  {
    // A link the first indexer says is gone (404) is that indexer's: the Release plays from its Source on the
    // other indexer and stays in the list.
    id: 'a-releases-link-gone-on-one-indexer-plays-from-the-other',
    run: w => withIndexer(w, w.second.entry, async () => {
      w.stats.resetAllStats();
      const { id, releases: [rel] } = offerReleases(w, [{ tag: 'gone-one', on: 'both', refused: { status: 404 } }]);
      // Both unmeasured: the suite's indexer is asked first. Make the second the faster, so its 404 comes first.
      const { id: quickId, releases: [quick] } = offerReleases(w, [{ tag: 'gone-one-quick', on: 'second' }]);
      w.backend.slowGrabs('gone-one-slow', 600);
      try {
        const { id: slowId, releases: [slow] } = offerReleases(w, [{ tag: 'gone-one-slow', on: 'one' }]);
        await playEntryPlays(w, quickId, quick);
        await playEntryPlays(w, slowId, slow);
      } finally {
        w.backend.slowGrabs('gone-one-slow', 0);
      }
      await playEntryPlays(w, id, rel);
      assert.deepEqual(fetchedFrom(w, rel.tag), { Parity: 1, Second: 1 }, 'the second\'s link was gone, the suite\'s played');
      assert.ok(await offered(w, id, rel), 'the Release stays in the list');
    }),
  },
  {
    // A Release the check blocks is dead on every indexer. The Play entry walks past it to
    // the Release below; then a list holding only its other indexer's Source does not offer it and nothing grabs it.
    id: 'a-dead-mark-on-a-release-covers-its-source-on-every-indexer',
    run: w => withIndexer(w, w.second.entry, async () => {
      const { id, releases: [dead, ok] } = offerReleases(w, [{ tag: 'deadrel-a', on: 'both', dead: true }, { tag: 'deadrel-ok', on: 'one' }]);
      const lines = await playEntryPlays(w, id, ok);
      assert.equal(checksOf(lines, dead.title), 1, 'the dead Release was checked once');
      assert.ok(!(await offered(w, id, dead)), 'the dead Release is out of the list');
      const grabbed = fetchedFrom(w, dead.tag);
      // The same upload, later found on the second indexer alone.
      const other = `tt${nextImdb++}`;
      w.second.offer(other, [{ title: dead.title, size: dead.size, link: dead.copy }]);
      w.indexer.offer(other, [{ title: ok.title, size: ok.size, link: ok.link }]);
      assert.ok(!(await offered(w, other, dead)), 'its Source on the other indexer is dead too');
      await playEntryPlays(w, other, ok);
      assert.deepEqual(fetchedFrom(w, dead.tag), grabbed, 'never grabbed again, from either indexer');
    }),
  },
  // A Source whose NZB leaves out an article of a RAR volume (the volume's start, as in The Walking Dead S05E13's
  // NOGRP post, or one in its middle) fails its check before Usenet is asked, is never handed to AltMount and is
  // dead for good, whatever title it is found for; the next Source plays.
  ...[['start', 1], ['middle', 2]].map(([where, article]) => ({
    id: `a-source-whose-nzb-leaves-out-a-rar-volumes-${where}-is-dead`,
    async run(w) {
      const { id, releases: [cut, ok] } = offerReleases(w, [{ tag: `cut-${where}`, on: 'one', hole: article }, { tag: `cut-${where}-ok`, on: 'one' }]);
      const lines = await playEntryPlays(w, id, ok);
      assert.equal(checksOf(lines, cut.title), 1, 'checked once');
      assert.ok(lines.some(l => l.includes(`The NZB leaves out article ${article} of ${cut.title}.part02.rar`)), 'the log names the file and the missing number');
      assert.deepEqual([...w.news.state.stats, ...w.news.state.reads].filter(a => a.startsWith(`${cut.tag}-p`)), [], 'Usenet was not asked');
      assert.equal(w.backend.submitsFor(cut.tag), 0, 'never handed to AltMount');
      assert.ok(!(await offered(w, id, cut)), 'gone from the next list');
      const other = `tt${nextImdb++}`;
      w.indexer.offer(other, [cut, ok].map(({ title, size, link }) => ({ title, size, link })));
      assert.ok(!(await offered(w, other, cut)), 'dead for another title too');
      assert.equal(fetchedFrom(w, cut.tag).Parity, 1, 'grabbed once');
    },
  })),
  // The gap is in one indexer's NZB: the Release plays from the other indexer's whole NZB in the same play, by the Play
  // entry and by a clicked list entry, and only the first indexer's Source is dead.
  ...[['play-entry', playEntryPlays], ['list-entry', entryPlays]].map(([how, plays]) => ({
    id: `a-release-whose-nzb-has-a-hole-on-one-indexer-plays-from-the-other-${how}`,
    run: w => withIndexer(w, w.second.entry, async () => {
      w.stats.resetAllStats(); // a tie: the suite's indexer is asked first
      const { id, releases: [rel, below] } = offerReleases(w, [{ tag: `cutone-${how}`, on: 'both', hole: 1 }, { tag: `cutone-${how}-below`, on: 'one' }]);
      const lines = await plays(w, id, rel);
      assert.deepEqual(fetchedFrom(w, rel.tag), { Parity: 1, Second: 1 }, 'the suite\'s NZB has the hole, the second\'s plays');
      assert.equal(checksOf(lines, rel.title), 2, 'each NZB checked once');
      assert.equal(w.backend.submitsFor(rel.tag), 1, 'handed to AltMount once');
      assert.ok(await offered(w, id, rel), 'the Release stays in the list');
      const only = async (indexer, link) => {
        const other = `tt${nextImdb++}`;
        w.indexer.offer(other, [{ title: below.title, size: below.size, link: below.link }]);
        indexer.offer(other, [{ title: rel.title, size: rel.size, link }, ...(indexer === w.indexer ? [{ title: below.title, size: below.size, link: below.link }] : [])]);
        return offered(w, other, rel);
      };
      assert.equal(await only(w.indexer, rel.link), false, 'the Source with the hole is dead');
      assert.equal(await only(w.second, rel.copy), true, 'the other indexer\'s is not');
    }),
  })),
  {
    // The other indexer refused a grab earlier in the same walk: it is not asked again for the Release, which stays alive.
    id: 'a-hole-on-one-indexer-does-not-ask-one-that-refused-earlier-in-the-walk',
    run: w => withIndexer(w, w.second.entry, async () => {
      w.stats.resetAllStats(); // a tie: the suite's indexer is asked first
      const { id, releases: [refused, cut, ok] } = offerReleases(w, [{ tag: 'cutref-refused', on: 'second', refused: { status: 429 } }, { tag: 'cutref', on: 'both', hole: 1 }, { tag: 'cutref-ok', on: 'one' }]);
      await entryPlays(w, id, refused, ok);
      assert.deepEqual(fetchedFrom(w, cut.tag), { Parity: 1, Second: 0 }, 'the indexer that refused is not asked');
      assert.ok(await offered(w, id, cut), 'the other indexer\'s Source is alive');
    }),
  },
  // A Release known only on the indexer with the hole: the play goes on to the one below, and the same upload found on
  // the other indexer later is listed and plays.
  ...[['play-entry', (w, id, cut, ok) => playEntryPlays(w, id, ok)], ['list-entry', entryPlays]].map(([how, plays]) => ({
    id: `a-hole-on-one-indexer-leaves-a-copy-found-later-on-another-alive-${how}`,
    run: w => withIndexer(w, w.second.entry, async () => {
      const { id, releases: [cut, ok] } = offerReleases(w, [{ tag: `cutlater-${how}`, on: 'one', hole: 2 }, { tag: `cutlater-${how}-ok`, on: 'one' }]);
      await plays(w, id, cut, ok);
      assert.equal(w.backend.submitsFor(cut.tag), 0, 'never handed to AltMount');
      assert.ok(!(await offered(w, id, cut)), 'gone from the next list');
      const later = `tt${nextImdb++}`;
      w.indexer.offer(later, [cut, ok].map(({ title, size, link }) => ({ title, size, link })));
      w.second.offer(later, [{ title: cut.title, size: cut.size, link: cut.copy }]);
      await playEntryPlays(w, later, cut);
      assert.deepEqual(fetchedFrom(w, cut.tag), { Parity: 1, Second: 1 }, 'the NZB with the hole is not grabbed again');
    }),
  })),
  {
    // In a pack of loose videos only the asked episode's file has the hole: the pack is dead for that episode alone.
    id: 'a-hole-in-one-episode-of-a-loose-pack-is-that-episodes',
    async run(w) {
      const { id, pack, single } = offerPackThenEpisode(w, 'cutpack', []);
      w.backend.leaveOut(pack.tag, 'S01E02.mkv', 2);
      const lists = async episode => (await w.list('series', id.replace(/2$/, episode))).some(s => !isPlayEntry(s) && entryTitle(s) === pack.title);
      const r = await play((await w.list('series', id))[0].url);
      assertBytes(r.body, single.media, 'S01E02 plays from the single episode');
      assert.equal(w.backend.submitsFor(pack.tag), 0, 'the pack never reaches AltMount for it');
      assert.equal(await lists(2), false, 'the pack is gone from that episode\'s list');
      assert.equal(await lists(3), true, 'and still in another\'s');
    },
  },
  {
    // A dead mark written on one indexer's Source, before the upload was found on the other indexer too, covers
    // the Release: its first Source (the suite's indexer's, never marked) is not grabbed, and a clicked list entry's
    // walk-on passes the Release by and plays the one below.
    id: 'a-list-entry-walk-on-passes-by-a-release-dead-on-one-indexer',
    run: w => withIndexer(w, w.second.entry, async () => {
      const { id, releases: [dead, ok] } = offerReleases(w, [{ tag: 'entrydead-a', on: 'second', dead: true }, { tag: 'entrydead-ok', on: 'one' }]);
      await entryPlays(w, id, dead, ok);
      assert.deepEqual(fetchedFrom(w, dead.tag), { Parity: 0, Second: 1 }, 'the second indexer\'s Source was grabbed and checked');
      const later = `tt${nextImdb++}`;
      w.indexer.offer(later, [{ title: dead.title, size: dead.size, link: dead.link }, { title: ok.title, size: ok.size, link: ok.link }]);
      w.second.offer(later, [{ title: dead.title, size: dead.size, link: dead.copy }]);
      assert.ok(!(await offered(w, later, dead)), 'the Release found on both is dead');
      await withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
        const r = await play((await w.list('movie', later))[1].url);
        assert.equal(r.status, 200);
        assertBytes(r.body, ok.media, 'the top entry plays the Release below the dead one');
      });
      assert.deepEqual(fetchedFrom(w, dead.tag), { Parity: 0, Second: 1 }, 'neither indexer\'s Source is grabbed again');
    }),
  },
  {
    // A clicked list entry's walk-on takes a Release's NZB the same way: the first indexer refuses (429),
    // the Release's Source on the other indexer plays, checked once, and the Release stays alive.
    id: 'a-list-entry-plays-a-release-from-the-other-indexer-when-the-first-refuses',
    run: w => withIndexer(w, w.second.entry, async () => {
      w.stats.resetAllStats(); // a tie: the suite's indexer is asked first
      const { id, releases: [rel] } = offerReleases(w, [{ tag: 'entryref-a', on: 'both' }]);
      w.backend.setIndexerDown(429);
      let lines;
      try {
        lines = await entryPlays(w, id, rel);
      } finally {
        w.backend.setIndexerDown(0);
      }
      assert.deepEqual(fetchedFrom(w, rel.tag), { Parity: 1, Second: 1 }, 'refused by the suite\'s indexer, fetched from the second');
      assert.equal(checksOf(lines, rel.title), 1, 'checked once');
      assert.ok(await offered(w, id, rel), 'a refusal leaves the Release alive');
    }),
  },
  {
    // Releases: an upload the second indexer has too (its own link, a size 0.4 % off) is
    // listed once; one whose second copy is 2 % off in size is two uploads, listed twice.
    id: 'an-upload-on-two-indexers-is-listed-once',
    async run(w) {
      await withIndexer(w, w.second.entry, async () => {
        const { id, releases: [same, apart, alone] } = offerReleases(w, [{ tag: 'rel-same', on: 'both' }, { tag: 'rel-apart', on: 'both', apart: 0.02 }, { tag: 'rel-alone', on: 'one' }]);
        const streams = await w.list('movie', id);
        assert.ok(isPlayEntry(streams[0]), 'The Play entry on top');
        assert.deepEqual(streams.slice(1).map(entryTitle).sort(), [same.title, apart.title, apart.title, alone.title].sort(),
          'the same upload once; the same name 2 % apart in size twice');
      });
    },
  },
  {
    // The list goes out with the fast indexer's 1080p Source; the slow one's 2160p Source, which the sort puts first,
    // comes while the first one's check is under way. It joins the hunt, which is not started again: the Play entry
    // plays the Source it had.
    id: 'a-better-late-source-does-not-start-the-hunt-again',
    async run(w) {
      const { id, fast: [first] } = offerFastAndSlow(w, 'better', [{ tag: 'better-fast', resolution: '1080p' }], [{ tag: 'better-slow' }]);
      const letGo = hold(w.second); // held until the list is out
      w.news.slow('better-fast-', 3000);
      try {
        await withIndexer(w, w.second.entry, async () => {
          await withLogs(async lines => {
            const streams = await w.list('movie', id);
            letGo();
            await until(() => lines.some(l => l.includes('late Source(s) from a slower indexer joined the Walk')), 'the better one joins');
            const r = await play(streams[0].url);
            assert.equal(r.status, 200, 'The Play entry plays');
            assertBytes(r.body, first.media, 'The Play entry plays the Source the hunt had');
          });
        });
      } finally { letGo(); w.news.slow('better-fast-', 0); }
    },
  },
  {
    // The entries-per-resolution limit counts Releases: with a limit of 2 and the top two Releases on both
    // indexers, the list holds those two Releases, not one Release twice. (The per-quality and total limits went with
    // the other filter settings.)
    id: 'the-stream-limits-count-releases',
    async run(w) {
      const saved = w.configData.filters;
      try {
        await withIndexer(w, w.second.entry, async () => {
          w.configData.filters = { ...w.config.filters, maxStreamsPerResolution: 2 };
          const { id, releases: [a, b] } = offerReleases(w, [{ tag: 'lim-a', on: 'both' }, { tag: 'lim-b', on: 'both' }, { tag: 'lim-c', on: 'one' }]);
          const streams = await w.list('movie', id);
          assert.deepEqual(streams.filter(s => !isPlayEntry(s)).map(entryTitle), [a.title, b.title], 'two per resolution: the top two Releases');
        });
      } finally {
        w.configData.filters = saved;
      }
    },
  },
  {
    // The list deadline: the fast indexer's answer holds a sure Source, so the list goes out at its time, not
    // the slow one's. That Source is dead; the slow indexer's healthy Source arrives after the list and joins the
    // Ambush's Walk, which waits for it instead of ending, and the Play entry plays it. The next list request shows it.
    id: 'a-late-source-joins-a-walk-whose-fast-sources-failed',
    async run(w) {
      const { id, fast: [dead], slow: [late] } = offerFastAndSlow(w, 'late', [{ tag: 'late-fast', kind: 'dead' }], [{ tag: 'late-slow' }]);
      const letGo = hold(w.second); // held until the list is out
      try {
        await withIndexer(w, w.second.entry, async () => {
          const from = w.second.searches.length;
          const { result: streams, lines } = await withLogs(async () => {
            const out = await w.list('movie', id);
            await new Promise(r => setImmediate(r)); // the list's own step line is written one turn after the answer
            return out;
          });
          assert.equal(answeredSince(w.second, from), false, 'the list went out at the fast indexer\'s time: the slow one had not answered');
          letGo(); // its answer goes out now, after the list
          assert.deepEqual(stepsOf(lines).filter(x => x.step === 'list' && x.ref === id).map(x => x.not_waited_for), [['Second']], 'its list line names the indexer it did not wait for');
          assert.deepEqual(streams.filter(s => !isPlayEntry(s)).map(entryTitle), [dead.title], 'the fast indexer\'s Source alone');
          const r = await play(streams[0].url);
          assert.equal(r.status, 200, 'The Play entry plays');
          assertBytes(r.body, late.media, 'The Play entry plays the slow indexer\'s Source');
          assert.ok((await w.list('movie', id)).filter(s => !isPlayEntry(s)).map(entryTitle).includes(late.title), 'the next list shows the late Source');
        });
      } finally {
        letGo();
      }
    },
  },
  {
    // The list deadline with the list cache on: a second list request while the
    // slow indexer is still out is served from the cache, which holds the fast indexer's answer alone. Its Regeneration
    // group takes the late Sources too: its entry (On Click) is dead, and the walk-on plays the slow indexer's Source.
    id: 'a-list-served-from-the-cache-while-a-slow-indexer-is-out-takes-its-late-sources',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const { id, fast: [dead], slow: [late] } = offerFastAndSlow(w, 'latecache', [{ tag: 'latecache-fast', kind: 'dead' }], [{ tag: 'latecache-slow' }]);
      const letGo = hold(w.second); // held until both lists are out
      try {
        await withIndexer(w, w.second.entry, async () => {
          const from = w.second.searches.length;
          await w.list('movie', id);
          const { result: streams, lines } = await withLogs(() => w.list('movie', id));
          assert.equal(answeredSince(w.second, from), false, 'both lists went out before the slow indexer answered');
          assert.ok(lines.some(l => l.includes('Cache hit')), 'the second list came from the cache');
          const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === dead.title);
          assert.deepEqual(streams.filter(s => !isPlayEntry(s)).map(entryTitle), [dead.title], 'the fast indexer\'s Source alone');
          await lateAnswerTaken(w.second, id);
          const r = await play(entry.url);
          assert.equal(r.status, 200, 'the list entry plays');
          assertBytes(r.body, late.media, 'the cached list\'s entry walks on to the slow indexer\'s Source');
        });
      } finally {
        letGo();
      }
    }),
  },
  {
    // One rule for what the list keeps: for one title, the fresh list, the list served again from the cache, the
    // early list (it goes out without the slow indexer: the fast one's answer holds a sure Source the list keeps) and
    // the late Sources keep the same Sources. A Source Codename: Kaiju knows is dead is out of every one, on either indexer.
    id: 'one-title-keeps-the-same-sources-on-every-list-path',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const { id, fast: [fastDead, fastSure, fastMaybe], slow: [slowDead, slowSure] } = offerFastAndSlow(w, 'same',
        [{ tag: 'same-fast-dead' }, { tag: 'same-fast' }, { tag: 'same-fast-CE' }], [{ tag: 'same-slow-dead' }, { tag: 'same-slow' }]);
      const { remember } = await w.load('play/sourceMemory');
      for (const s of [fastDead, slowDead]) {
        remember({ source: { nzbUrl: s.link, title: s.title, indexerName: 'Parity' }, dead: Object.assign(new Error('Health check: blocked'), { isBadSource: true }) });
      }
      const titles = streams => streams.filter(s => !isPlayEntry(s)).map(entryTitle);
      const groupOf = streams => JSON.parse(Buffer.from(new URL(streams.find(s => !isPlayEntry(s)).url).searchParams.get('t'), 'base64url').toString()).fbg;
      const { getRegenerationGroup } = await w.load('play/regeneration');
      const candidates = fbg => getRegenerationGroup(fbg).candidates.map(c => c.title);
      const letGo = hold(w.second); // held until both lists are out
      try {
        await withIndexer(w, w.second.entry, async () => {
          const from = w.second.searches.length;
          const fresh = await w.list('movie', id);
          const { result: hit, lines } = await withLogs(() => w.list('movie', id));
          assert.equal(answeredSince(w.second, from), false, 'the early list went out before the slow indexer answered');
          assert.ok(lines.some(l => l.includes('Cache hit')), 'the second list came from the cache');
          const early = [fastSure.title, fastMaybe.title];
          assert.deepEqual(titles(fresh), early, 'the fresh list keeps the fast indexer\'s live Sources');
          assert.deepEqual(titles(hit), early, 'the cache hit keeps the same');
          assert.deepEqual(candidates(groupOf(fresh)), early, 'the fresh list\'s hunt holds the same');
          await lateAnswerTaken(w.second, id);
          const whole = [fastSure.title, fastMaybe.title, slowSure.title];
          assert.deepEqual(candidates(groupOf(fresh)), whole, 'the late Sources: the slow indexer\'s live Source joins, its dead one does not');
          assert.deepEqual(candidates(groupOf(hit)), whole, 'the cache hit\'s hunt takes the same late Sources');
          const next = await w.list('movie', id);
          assert.deepEqual([...titles(next)].sort(), [...whole].sort(), 'the next list, served from the whole answer, keeps the same');
        });
      } finally {
        letGo();
      }
    }),
  },
  {
    // The list deadline: the fast indexer's answer holds only a maybe, so the list waits for the slow one and
    // holds both indexers' Sources; The Play entry plays the slow indexer's sure Source, not the fast one's healthy maybe.
    id: 'the-list-waits-for-the-slow-indexer-when-the-fast-one-has-nothing-sure',
    async run(w) {
      const { id, fast: [maybe], slow: [sure] } = offerFastAndSlow(w, 'wait', [{ tag: 'wait-CE' }], [{ tag: 'wait-sure' }]);
      try {
        await withIndexer(w, w.second.entry, async () => {
          const from = w.second.searches.length;
          const { result: streams, lines } = await withLogs(async () => {
            const out = await w.list('movie', id);
            await new Promise(r => setImmediate(r)); // the list's own step line is written one turn after the answer
            return out;
          });
          assert.ok(answeredSince(w.second, from), 'the list waited for the slow indexer: it had answered when the list went out');
          assert.deepEqual(stepsOf(lines).filter(x => x.step === 'list' && x.ref === id).map(x => 'not_waited_for' in x), [false], 'its list line names no indexer it did not wait for');
          assert.deepEqual(streams.filter(s => !isPlayEntry(s)).map(entryTitle).sort(), [maybe.title, sure.title].sort(), 'both indexers\' Sources');
          const r = await play(streams[0].url);
          assert.equal(r.status, 200, 'The Play entry plays');
          assertBytes(r.body, sure.media, 'The Play entry plays the sure Source');
        });
      } finally {
        w.second.slow(0);
      }
    },
  },
  {
    // The list deadline decides on the Sources the list holds: the fast indexer's only
    // sure Source is in a resolution the user hides (the size cap this used went with the other filters), so the
    // list holds none of its sure ones, waits for the slow indexer and lists its sure Source.
    id: 'the-list-waits-for-the-slow-indexer-when-the-users-filters-drop-the-fast-ones-sure-source',
    async run(w) {
      const { id, slow: [sure] } = offerFastAndSlow(w, 'capped', [{ tag: 'capped-big', resolution: '720p' }], [{ tag: 'capped-sure' }]);
      const saved = w.configData.filters;
      try {
        w.configData.filters = { ...w.config.filters, enabledPriorities: { resolution: { '720p': false } } };
        await withIndexer(w, w.second.entry, async () => {
          const from = w.second.searches.length;
          const { result: streams, lines } = await withLogs(async () => {
            const out = await w.list('movie', id);
            await new Promise(r => setImmediate(r)); // the list's own step line is written one turn after the answer
            return out;
          });
          assert.ok(answeredSince(w.second, from), 'the list waited for the slow indexer: it had answered when the list went out');
          assert.deepEqual(stepsOf(lines).filter(x => x.step === 'list' && x.ref === id).map(x => 'not_waited_for' in x), [false], 'its list line names no indexer it did not wait for');
          assert.deepEqual(streams.filter(s => !isPlayEntry(s)).map(entryTitle), [sure.title], 'the slow indexer\'s sure Source; the hidden one is filtered out');
        });
      } finally {
        w.configData.filters = saved;
        w.second.slow(0);
      }
    },
  },
  {
    // The list deadline asks the list's one rule: the fast indexer's only sure Source carries a dead mark
    // Codename: Kaiju saved, so the list would keep no sure Source of its answer. It waits for the slow indexer and lists its
    // sure Source beside the fast one's maybe; Search Flow's marks alone would have sent it out with the dead one.
    id: 'the-list-waits-for-the-slow-indexer-when-the-fast-ones-only-sure-source-is-dead',
    async run(w) {
      const { id, fast: [dead, maybe], slow: [sure] } = offerFastAndSlow(w, 'deadwait',
        [{ tag: 'deadwait-dead' }, { tag: 'deadwait-CE' }], [{ tag: 'deadwait-sure' }]);
      const { remember } = await w.load('play/sourceMemory');
      remember({ source: { nzbUrl: dead.link, title: dead.title, indexerName: 'Parity' }, dead: Object.assign(new Error('Health check: blocked'), { isBadSource: true }) });
      try {
        await withIndexer(w, w.second.entry, async () => {
          const from = w.second.searches.length;
          const { result: streams, lines } = await withLogs(async () => {
            const out = await w.list('movie', id);
            await new Promise(r => setImmediate(r)); // the list's own step line is written one turn after the answer
            return out;
          });
          assert.ok(answeredSince(w.second, from), 'the list waited for the slow indexer: it had answered when the list went out');
          assert.deepEqual(stepsOf(lines).filter(x => x.step === 'list' && x.ref === id).map(x => 'not_waited_for' in x), [false], 'its list line names no indexer it did not wait for');
          assert.deepEqual(streams.filter(s => !isPlayEntry(s)).map(entryTitle).sort(), [maybe.title, sure.title].sort(), 'the slow indexer\'s sure Source and the fast one\'s maybe; the dead one is out');
        });
      } finally {
        w.second.slow(0);
      }
    },
  },
  {
    // Search Flow's extra proof while the list is still growing: the fast
    // indexer's sure Source is dead and its maybe's NZB video file fits the title, so the check makes the maybe sure.
    // The Walk hands it over at once, in its place: The Play entry plays it, not the slow indexer's sure Source that comes later.
    id: 'a-maybe-proven-sure-while-the-list-grows-plays-before-a-late-sure-source',
    run: w => withSettings(w, { candidateCount: 2 }, async () => {
      const file = 'Codename.Kaiju.PlayTime.growproof.2026.2160p.WEB-DL.H265-GRP.mkv';
      const { id, fast: [, maybe], slow: [late] } = offerFastAndSlow(w, 'growproof',
        [{ tag: 'growproof-dead', kind: 'dead' }, { tag: 'growproof-CE', file }], [{ tag: 'growproof-late' }]);
      try {
        await withIndexer(w, w.second.entry, async () => {
          const streams = await w.list('movie', id);
          assert.deepEqual(streams.filter(s => !isPlayEntry(s)).map(entryTitle).length, 2, 'the list went out with the fast indexer\'s two Sources');
          const r = await play(streams[0].url);
          assert.equal(r.status, 200, 'The Play entry plays');
          assertBytes(r.body, maybe.media, `The Play entry plays the maybe proven sure, not ${late.tag}`);
        });
      } finally {
        w.second.slow(0);
      }
    }),
  },
  {
    // A late copy of a Release joins its Sources. The fast indexer (here the second one) lists the
    // Release with a copy it refuses to hand out (429), under a dead Source whose slow check holds the Walk; the slow
    // indexer's copy of the same upload arrives meanwhile, so the Play entry fetches the Release's NZB from it and plays it.
    // Without the late copy the Release's only indexer refused, and the Play entry would find nothing to play.
    id: 'a-late-copy-of-a-release-joins-its-sources-in-the-walk',
    // One Source at a time, so the Walk reaches the Release only once the dead one's check is done.
    run: w => withSettings(w, { candidateCount: 1 }, () => withIndexer(w, w.second.entry, async () => {
      const { id, rel } = offerLateCopy(w, 'latecopy');
      try {
        const streams = await w.list('movie', id);
        const r = await play(streams[0].url);
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, rel.media, 'The Play entry plays the Release, from the slow indexer\'s late copy');
        assert.deepEqual(fetchedFrom(w, rel.tag), { Parity: 1, Second: 1 }, 'the fast indexer refused, the late copy served');
      } finally {
        endLateCopy(w, 'latecopy');
      }
    })),
  },
  {
    // The fast indexer (here the second one) lists a Release whose link
    // it has taken down (404), so the Play entry's first grab of it fails; the slow indexer's copy of the same upload joins the
    // Release later, and the Walk grabs it again from that copy and plays it. The gone link is that indexer's alone:
    // the next list still offers the Release.
    id: 'a-release-whose-link-was-gone-plays-from-a-late-copy',
    run: w => withIndexer(w, w.second.entry, async () => {
      w.stats.resetAllStats();
      const id = `tt${nextImdb++}`;
      w.cinemeta.add(id, { name: 'Codename Kaiju PlayTime lategone', year: '2026' });
      const rel = { tag: 'lategone-rel', title: 'Codename.Kaiju.PlayTime.lategone.2026.2160p.WEB-DL.H265-REL', size: 19 * GB, media: mediaFor('lategone-rel') };
      const upload = w.backend.addMovie(rel.tag, rel.title, rel.media);
      w.second.offer(id, [{ title: rel.title, size: rel.size, link: w.second.copy(`${rel.tag}-second`, upload, { refuse: { status: 404 } }) }]);
      w.indexer.offer(id, [{ title: rel.title, size: rel.size, link: upload }]);
      w.indexer.slow(SLOW_INDEXER_MS);
      try {
        const streams = await w.list('movie', id);
        const r = await play(streams[0].url);
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, rel.media, 'The Play entry plays the Release, from the slow indexer\'s late copy');
        assert.deepEqual(fetchedFrom(w, rel.tag), { Parity: 1, Second: 1 }, 'the fast indexer\'s link was gone, the late copy served');
      } finally {
        w.indexer.slow(0);
      }
      assert.ok(await offered(w, id, rel), 'the Release stays in the list');
    }),
  },
  {
    // The late copy joins the Release in the list's Regeneration group too, so a clicked list entry with no
    // Ambush (On Click) fetches its NZB from the slow indexer once the fast one refuses.
    id: 'a-late-copy-of-a-release-joins-its-sources-for-a-clicked-entry',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, () => withIndexer(w, w.second.entry, async () => {
      const { id, rel } = offerLateCopy(w, 'latecopyclick');
      try {
        const streams = await w.list('movie', id);
        const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === rel.title);
        assert.ok(entry, 'the Release is listed');
        await lateAnswerTaken(w.indexer, id);
        const r = await play(entry.url);
        assert.equal(r.status, 200, 'the list entry plays');
        assertBytes(r.body, rel.media, 'the list entry plays the Release, from the slow indexer\'s late copy');
        assert.equal(fetchedFrom(w, rel.tag).Parity, 1, 'the late copy served');
      } finally {
        endLateCopy(w, 'latecopyclick');
      }
    })),
  },
  {
    // The list goes out at once, sorted and unchecked, with the Play entry on top and the full list below: it waits
    // for no check (the Ambush's checks answer after it).
    id: 'list-at-once-unchecked-play-entry-on-top',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'list-a' }, { tag: 'list-b' }, { tag: 'list-c', kind: 'dead' }]);
      w.news.slow('list-', 500);
      try {
        const streams = await w.list('movie', id);
        const listed = Date.now();
        assert.equal(streams.length, 4, 'The Play entry plus every Source');
        assert.ok(isPlayEntry(streams[0]), `The Play entry is on top (got ${streams[0].name})`);
        assert.equal(streams.slice(1).map(entryTitle).join(' | '), sources.map(s => s.title).join(' | '), 'the full list below, in sort order');
        const answered = w.news.state.asks.filter(a => a.id.startsWith('list-') && a.answered !== null && a.answered <= listed);
        assert.equal(answered.length, 0, 'no check had answered when the list went out');
        assert.ok(!streams.some(s => /✅|❌|🚫/.test(s.title)), 'no Source shows a health verdict');
      } finally {
        w.news.slow('list-', 0);
      }
    },
  },
  {
    // The Play entry: the stream list's first entry reads "Pulse Hunt", with the line saying
    // what a press does.
    id: 'the-play-entry-is-first-and-reads-pulse-hunt',
    async run(w) {
      const { id } = offerMovie(w, [{ tag: 'pe-a' }, { tag: 'pe-b' }]);
      const streams = await withLogs(async lines => { const out = await w.list('movie', id); await playEntryDone(lines, id); return out; }).then(r => r.result);
      assert.equal(streams[0].name, PLAY_ENTRY_NAME);
      assert.equal(streams[0].title, 'Codename: Kaiju plays the first Source with a pulse');
      assert.equal(streams.filter(isPlayEntry).length, 1, 'one Play entry');
    },
  },
  {
    // The Ambush switched off (Playback page): a list request grabs no NZB and checks nothing before a
    // press, and a press of the Play entry still plays (it walks on its own).
    id: 'head-start-off-a-list-grabs-nothing-before-a-press-and-the-press-plays',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const { id, sources } = offerMovie(w, [{ tag: 'hsoff-dead', kind: 'dead' }, { tag: 'hsoff-ok' }, { tag: 'hsoff-other' }]);
      const tags = sources.map(s => s.tag);
      const grabsOf = () => w.backend.grabs.filter(g => tags.includes(g.tag)).length;
      const before = w.backend.submitted.length;
      const { result: streams, lines } = await withLogs(async lines => {
        const out = await w.list('movie', id);
        await until(() => stepsOf(lines).some(s => s.step === 'list' && s.ref === id), 'the list line');
        await new Promise(r => setTimeout(r, 750)); // a Ambush grabs within milliseconds of the list
        return out;
      });
      assert.equal(grabsOf(), 0, 'no NZB grabbed before a press');
      for (const s of sources) assert.equal(checked(w, s.tag), 0, `${s.tag} not checked before a press`);
      assert.equal(w.backend.submitted.length, before, 'nothing handed to AltMount before a press');
      assert.equal(stepsOf(lines).filter(s => s.step === 'head_start' && s.ref === id).length, 0, 'no Ambush line');
      assert.equal(streams[0].name, PLAY_ENTRY_NAME);
      const r = await play(streams[0].url);
      assert.equal(r.status, 200, 'the Play entry plays');
      assertBytes(r.body, sources[1].media, 'the press plays the first healthy Source');
      assert.ok(grabsOf() > 0, 'the press grabbed');
    }),
  },
  {
    // Ambush: a list request alone starts the Play entry's check and one AltMount import, the first healthy
    // Source; a press of the Play entry then plays it with no new import.
    id: 'head-start-checks-and-prepares-play-entry-before-a-play',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'hs-dead', kind: 'dead' }, { tag: 'hs-ok' }, { tag: 'hs-other' }]);
      const before = w.backend.submitted.length;
      const { result: streams } = await withLogs(async lines => {
        const out = await w.list('movie', id);
        await playEntryDone(lines, id);
        return out;
      });
      for (const s of sources) assert.ok(checked(w, s.tag) > 0, `${s.tag} was checked before any play`);
      assert.ok(w.backend.grabs.some(g => g.tag.startsWith('hs-')), 'its NZBs grabbed before any play: the Walk started');
      assert.deepEqual(w.backend.submitted.slice(before), ['hs-ok'], 'one AltMount import before any play, the first healthy Source');
      const r = await play(streams[0].url);
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[1].media, 'The Play entry plays the Source its Ambush prepared');
      assert.deepEqual(w.backend.submitted.slice(before), ['hs-ok'], 'the press makes no new import');
    },
  },
  {
    // The list's step lines: each list request writes its parts (filters, sort, build, Regeneration group,
    // Ambush) and one `list` line for the whole request with a trace of the process meanwhile; the first list of
    // a title searched, the second came from the search cache. A log reader reads a warm list's time from them.
    id: 'a-list-writes-its-step-lines-and-process-trace',
    async run(w) {
      const { id } = offerMovie(w, [{ tag: 'ls-a' }, { tag: 'ls-b' }]);
      const { lines } = await withLogs(async lines => {
        await w.list('movie', id);
        await playEntryDone(lines, id);
        await w.list('movie', id);
        await until(() => stepsOf(lines).filter(s => s.step === 'list').length === 2, 'two list lines');
      });
      const steps = stepsOf(lines).filter(s => s.ref === id);
      const lists = steps.filter(s => s.step === 'list');
      assert.deepEqual(lists.map(s => [s.cache, s.streams]), [['miss', 3], ['hit', 3]], 'one list line per request: The Play entry and two Sources');
      for (const s of lists) {
        for (const f of ['ms', 'cpu_ms', 'gc_ms', 'gc_n', 'loop_max_ms', 'loop_p99_ms', 'heap_mb']) assert.ok(Number.isInteger(s[f]) && s[f] >= 0, `list ${s.cache}: ${f} ${s[f]}`);
        assert.ok(s.elu >= 0 && s.elu <= 1, `list ${s.cache}: elu ${s.elu}`);
      }
      const parts = ['list_filter', 'list_sort', 'regeneration_group', 'list_build', 'head_start'];
      for (const name of parts) assert.equal(steps.filter(s => s.step === name).length, 2, `one ${name} line per list`);
      const filter = steps.find(s => s.step === 'list_filter');
      assert.deepEqual([filter.results, filter.kept], [2, 2], 'the filters saw both Sources and kept both');
      const group = steps.find(s => s.step === 'regeneration_group');
      assert.equal(group.candidates, 2);
      assert.ok(group.groups >= 1, 'the group write says how many groups it saved');
    },
  },
  {
    // Ambush, one title at a time: a list request for another title stops the unfinished check of the
    // one before as it arrives, before its own search, so none of its Sources reaches AltMount; a press of
    // its Play entry later still plays, checked then.
    id: 'a-newer-list-request-stops-the-head-start-before-it',
    async run(w) {
      const a = offerMovie(w, [{ tag: 'stop-a1' }, { tag: 'stop-a2' }]);
      const b = offerMovie(w, [{ tag: 'stop-b1' }]);
      const before = w.backend.submitted.length;
      const aTags = ['stop-a1', 'stop-a2'];
      w.news.slow('stop-a', 1500);
      let streamsA;
      try {
        await withLogs(async lines => {
          streamsA = await w.list('movie', a.id);
          await until(() => w.news.state.asks.some(x => x.id.startsWith('stop-a')), 'the first title\'s check');
          await w.list('movie', b.id);
          await playEntryDone(lines, a.id);
          const answered = w.news.state.asks.filter(x => x.id.startsWith('stop-a') && x.answered !== null);
          assert.equal(answered.length, 0, 'the first title\'s run ended mid-check, stopped');
          assertStoppedBeforeSearch(w, 'stop-a', b.id);
          await playEntryDone(lines, b.id);
        });
        await new Promise(r => setTimeout(r, 1700)); // the first title's checks would have answered by now
        for (const tag of aTags) assert.equal(w.backend.submitsFor(tag), 0, `${tag} never reaches AltMount`);
        assert.deepEqual(w.backend.submitted.slice(before), ['stop-b1'], 'only the newest title\'s Ambush imports');
      } finally {
        w.news.slow('stop-a', 0);
      }
      const r = await play(streamsA[0].url);
      assert.equal(r.status, 200, 'a press of the stopped title\'s Play entry still plays');
      assertBytes(r.body, a.sources[0].media, 'its Play entry checks and prepares on the press');
      assert.equal(w.backend.submitsFor('stop-a1'), 1);
    },
  },
  {
    // Ambush, one title at a time, stopped mid-import: a list request for another title while the first
    // title's import is under way stops its run. AltMount ends an import it has begun on its own (Codename: Kaiju cannot
    // stop it), but Codename: Kaiju hands it nothing more for the first title: that import fails and no next Source follows.
    id: 'a-newer-list-request-stops-the-head-start-mid-import',
    async run(w) {
      const a = offerMovie(w, [{ tag: 'stopimp-a1', kind: 'never-ready' }, { tag: 'stopimp-a2' }]);
      const b = offerMovie(w, [{ tag: 'stopimp-b1' }]);
      const before = w.backend.submitted.length;
      const { result: streamsA, lines } = await withLogs(async lines => {
        const out = await w.list('movie', a.id);
        await until(() => w.backend.submitsFor('stopimp-a1') === 1, 'the first title\'s import');
        await w.list('movie', b.id);
        await playEntryDone(lines, a.id);
        await playEntryDone(lines, b.id);
        return out;
      });
      assert.ok(lines.some(l => /\b0 dead\b/.test(l)), 'the stopped Walk reports 0 dead Sources');
      await new Promise(r => setTimeout(r, 600)); // the first title's import has failed by now (AltMount answers 408 after 300 ms)
      assert.equal(w.backend.submitsFor('stopimp-a2'), 0, 'the first title\'s next Source never reaches AltMount');
      assert.deepEqual(w.backend.submitted.slice(before), ['stopimp-a1', 'stopimp-b1'], 'the import under way, then only the newest title\'s');
      const r = await play(streamsA[0].url);
      assert.equal(r.status, 200, 'a press of the stopped title\'s Play entry still plays');
      assertBytes(r.body, a.sources[1].media, 'checked and prepared on the press');
    },
  },
  {
    // A player that asks for the list only when it plays (no Browse pause): the press joins the Ambush just
    // begun and plays, with one import.
    id: 'a-player-that-asks-only-at-play-still-plays',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'atplay-a' }, { tag: 'atplay-b' }]);
      const before = w.backend.submitted.length;
      const { result: r } = await withLogs(async lines => {
        const streams = await w.list('movie', id);
        const out = await play(streams[0].url);
        await playEntryDone(lines, id);
        return out;
      });
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[0].media, 'The Play entry plays the top Source');
      assert.deepEqual(w.backend.submitted.slice(before), ['atplay-a'], 'one import');
    },
  },
  {
    // A press of the Play entry makes its title's run a play: a list request for another title that comes while the press
    // still waits for its video does not stop its Walk (Stremio asks for the next episode's list during a play).
    id: 'a-newer-list-request-does-not-stop-a-pressed-play-entry',
    async run(w) {
      const a = offerMovie(w, [{ tag: 'claim-a' }]);
      const b = offerMovie(w, [{ tag: 'claim-b' }]);
      w.news.slow('claim-a', 800);
      try {
        const { result: r } = await withLogs(async lines => {
          const streams = await w.list('movie', a.id);
          const pressed = play(streams[0].url);
          await until(() => lines.some(l => l.includes(a.id) && l.includes('] pressed: a play now')), 'the press');
          await w.list('movie', b.id);
          const out = await pressed;
          await playEntryDone(lines, b.id);
          return out;
        });
        assert.equal(r.status, 200, 'the pressed Play entry plays');
        assertBytes(r.body, a.sources[0].media, 'its Source, though another title\'s list came meanwhile');
        const stopped = w.news.state.asks.filter(x => x.id.startsWith('claim-a') && x.closed !== undefined);
        assert.equal(stopped.length, 0, 'the waiting press\'s checks ran on, none stopped');
        assert.equal(w.backend.submitsFor('claim-a'), 1);
        assert.equal(w.backend.submitsFor('claim-b'), 1, 'the newer title has its Ambush too');
      } finally {
        w.news.slow('claim-a', 0);
      }
    },
  },
  {
    // A Walk ends when another title's list is asked for: once a press's video has arrived, its Walk's
    // leftover checks (here of a lower Source) are stopped as the next title's list request arrives, before its
    // search starts, so they don't compete with it for connections. The video
    // already playing goes on being served.
    id: 'a-newer-list-request-stops-a-played-walks-leftover-checks',
    async run(w) {
      const a = offerMovie(w, [{ tag: 'left-a1' }, { tag: 'left-a2' }]);
      const b = offerMovie(w, [{ tag: 'left-b1' }]);
      w.news.slow('left-a2', 4000);
      try {
        await withLogs(async lines => {
          const streams = await w.list('movie', a.id);
          const r = await play(streams[0].url);
          assert.equal(r.status, 200, 'The Play entry plays');
          assertBytes(r.body, a.sources[0].media, 'The Play entry plays the top Source');
          assert.ok(w.news.state.asks.some(x => x.id.startsWith('left-a2') && x.answered === null), 'the lower Source\'s check is still under way');
          await w.list('movie', b.id);
          assertStoppedBeforeSearch(w, 'left-a2', b.id);
          const seek = await play(streams[0].url, 'bytes=10-29');
          assert.equal(seek.status, 206, 'the video goes on being served after the next title\'s list request');
          assertBytes(seek.body, a.sources[0].media.subarray(10, 30), 'the same video');
          await playEntryDone(lines, b.id);
          // A stopped check answered nothing: no play_check line, so the checks don't count it in the next visit's wait.
          const steps = stepsOf(lines);
          assert.equal(steps.filter(s => s.step === 'play_check' && s.title === a.sources[1].title).length, 0, 'no play_check line for the stopped check');
        });
        assert.equal(w.backend.submitsFor('left-a2'), 0, 'the lower Source never reaches AltMount');
      } finally {
        w.news.slow('left-a2', 0);
      }
    },
  },
  {
    // The same for a grab: a played Walk's grab of a lower Source still waiting for the indexer
    // is cut off as the next title's list request arrives, before its search starts. The stop is not a failed grab:
    // no "Grab failed" line, and the Source is not dead (A's list still offers it).
    id: 'a-newer-list-request-cuts-off-a-played-walks-leftover-grab',
    async run(w) {
      const a = offerMovie(w, [{ tag: 'leftgrab-a1' }, { tag: 'leftgrab-a2' }]);
      const b = offerMovie(w, [{ tag: 'leftgrab-b1' }]);
      w.backend.slowGrabs('leftgrab-a2', 4000);
      try {
        await withLogs(async lines => {
          const streams = await w.list('movie', a.id);
          const r = await play(streams[0].url);
          assert.equal(r.status, 200, 'The Play entry plays');
          assertBytes(r.body, a.sources[0].media, 'The Play entry plays the top Source');
          const grab = () => w.backend.grabs.find(g => g.tag === 'leftgrab-a2');
          assert.ok(grab() && grab().answered === null, 'the lower Source\'s grab is still waiting for the indexer');
          await w.list('movie', b.id);
          const search = w.indexer.searches.find(s => `tt${s.imdbid}` === b.id);
          assert.ok(search, `${b.id} was searched`);
          assert.ok(grab().closed !== undefined, 'the grab was cut off, not answered');
          assert.ok(grab().closed <= search.at, `the grab was cut off ${grab().closed - search.at} ms after the next title's search began, not before it`);
          await playEntryDone(lines, b.id);
          assert.ok(!lines.some(l => l.includes('Grab failed') && l.includes(a.sources[1].title)), 'a stopped grab is not a failed grab');
        });
        const titles = (await w.list('movie', a.id)).filter(s => !isPlayEntry(s)).map(entryTitle);
        assert.ok(titles.includes(a.sources[1].title), 'the cut-off Source is not dead');
      } finally {
        w.backend.slowGrabs('leftgrab-a2', 0);
      }
    },
  },
  {
    // The same for a connect under way: with one health-check connection allowed, a Ambush's check
    // stuck in a stalled news server's greeting holds the only one, and its other check waits for it. The next title's
    // list request stops the Walk: that connect is closed before its search and the waiting one never opens, so the
    // next title's check gets the connection at once, not after the stuck connect's 10 s timeout.
    id: 'a-newer-list-request-closes-the-stopped-walks-connects',
    async run(w) {
      const a = offerMovie(w, [{ tag: 'conn-a1' }, { tag: 'conn-a2' }]);
      const b = offerMovie(w, [{ tag: 'conn-b1' }]);
      const uncap = await capConnections(w, 1);
      const from = w.news.state.connections.length;
      const mine = () => w.news.state.connections.slice(from);
      w.news.hold(1);
      try {
        await withLogs(async lines => {
          await w.list('movie', a.id);
          await until(() => mine().some(c => c.held), 'the first title\'s connect, its greeting held');
          await w.list('movie', b.id);
          await playEntryDone(lines, b.id);
        });
        const search = w.indexer.searches.find(s => `tt${s.imdbid}` === b.id);
        assert.ok(search, `${b.id} was searched`);
        const held = mine().find(c => c.held);
        assert.ok(held.closed !== undefined && held.closed <= search.at, 'the stuck connect was closed before the next title\'s search');
        const ask = w.news.state.asks.find(x => x.id.startsWith('conn-b1'));
        assert.ok(ask, 'the next title was checked');
        assert.ok(ask.asked - search.at < 3000, `the next title's check got the connection ${ask.asked - search.at} ms after its search began`);
        assert.equal(mine().filter(c => !c.held && c.asked === 0).length, 0, 'the stopped Walk opened no connection after its stop');
      } finally {
        w.news.hold(0);
        uncap();
      }
    },
  },
  {
    // A log reader reads a visit from Codename: Kaiju's step lines only, from its list request
    // on: one play_check line per Source the Play entry checked, the dead one too, and one `played` line when the press serves the
    // Source's video; the other healthy Source it checked is never prepared. The real reader
    // (steplines.read_play) reads them. The scenario's lines go out in its result (`capture`).
    id: 'play-entry-press-log-lines-a-log-reader-reads',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'log-dead', kind: 'dead' }, { tag: 'log-ok' }, { tag: 'log-backup' }]);
      const before = w.backend.submitted.length;
      const { lines, visit, r } = await capturedVisit(w, id);
      assertBytes(r.body, sources[1].media, 'The Play entry plays the first healthy Source');
      const steps = stepsOf(lines);
      const check = tag => steps.filter(s => s.step === 'play_check' && s.title === sources.find(x => x.tag === tag).title);
      assert.deepEqual(check('log-dead').map(s => [s.ok, s.status]), [[false, 'blocked']], 'the dead Source\'s check is one line');
      assert.deepEqual(check('log-ok').map(s => [s.ok, s.status]), [[true, 'verified']], 'the played Source\'s check is one line');
      assert.deepEqual(steps.filter(s => s.step === 'played').map(s => [s.title, s.source]), [[sources[1].title, 'Parity']], 'the press writes one played line');
      assert.deepEqual(readPlay(lines, visit), { played_source: sources[1].title, cause: '' });
      assert.deepEqual(w.backend.submitted.slice(before), ['log-ok'], 'only the played Source is prepared: not the dead one, not the other healthy one');
      return { capture: lines };
    },
  },
  {
    // One `played` line per press, not per request: the player's range probe and seek of the same entry within
    // 15 s write no second line, for a press of the Play entry and for a list entry. The checks count one play per line.
    id: 'a-range-probe-or-seek-of-the-same-entry-writes-no-second-played-line',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'once-a' }, { tag: 'once-b' }]);
      const { lines } = await withLogs(async () => {
        const streams = await w.list('movie', id);
        const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[1].title);
        for (const url of [streams[0].url, entry.url]) {
          assert.equal((await play(url)).status, 200);
          assert.equal((await play(url, 'bytes=10-')).status, 206, 'a range probe');
          assert.equal((await play(url, 'bytes=20-30')).status, 206, 'a seek');
        }
      });
      const played = stepsOf(lines).filter(s => s.step === 'played').map(s => s.title);
      assert.deepEqual(played, [sources[0].title, sources[1].title], 'one played line for the Play entry\'s press, one for the list entry');
    },
  },
  {
    // A player that left while its list entry was preparing gets nothing, so nothing was played: no `played` line
    // (a log reader reads a visit's played Source from it). No Ambush, so only the list entry prepares.
    id: 'a-player-that-left-writes-no-played-line',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const { id, sources } = offerMovie(w, [{ tag: 'left-a' }]);
      w.backend.slowImports('left-a', 3000);
      try {
        const { lines } = await withLogs(async lines => {
          const streams = await w.list('movie', id);
          const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
          await assert.rejects(play(entry.url, undefined, 1000), 'the player gives up after 1 s');
          await until(() => lines.some(l => l.includes('Stream ready') && l.includes(sources[0].title)), 'the prepare ending');
          await new Promise(r => setTimeout(r, 500));
        });
        const played = stepsOf(lines).filter(s => s.step === 'played' && s.title === sources[0].title);
        assert.equal(played.length, 0, 'no played line for a player that left');
      } finally {
        w.backend.slowImports('left-a', 0);
      }
    }),
  },
  {
    // A list request writes its Regeneration group, with its play context, to disk once (config/regeneration-groups.json).
    id: 'a-list-request-writes-its-regeneration-group-once',
    async run(w) {
      const { id } = offerMovie(w, [{ tag: 'fbgonce-a' }, { tag: 'fbgonce-b' }]);
      const writes = await groupFileWrites(() => w.list('movie', id));
      assert.equal(writes, 1, 'one write of the Regeneration groups file');
    },
  },
  {
    // A refusal during a Ambush: AltMount refuses the first healthy Source before the press, so the
    // Ambush prepares the next one, and the press plays it with no new import. The Ambush writes a play_failed
    // line for the refused Source, so a log reader names it the top pick and counts a Regeneration, as for a press-started
    // Play entry.
    id: 'head-start-refusal-log-lines-a-log-reader-reads',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'hsr-refused', kind: 'rejected' }, { tag: 'hsr-ok' }, { tag: 'hsr-other' }]);
      const before = w.backend.submitted.length;
      const { lines, visit, r } = await capturedVisit(w, id);
      assertBytes(r.body, sources[1].media, 'The Play entry plays the next Source after the refusal');
      assert.equal(w.backend.submitsFor('hsr-refused'), 1, 'the refused Source was imported once, before the press');
      assert.deepEqual(w.backend.submitted.slice(before).filter(t => t !== 'hsr-refused'), ['hsr-ok'], 'the refusal makes one more import, the next Source');
      const hit = lines.findIndex(l => l.includes('/stream hit'));
      const failed = lines.findIndex(l => l.includes('"step":"play_failed"'));
      assert.ok(failed >= 0 && failed < hit, 'the Ambush wrote the refusal before the press');
      const read = readPlay(lines, visit);
      assert.equal(read.played_source, sources[0].title, 'the top pick is the refused Source');
      assert.ok(read.cause, 'the refusal in Codename: Kaiju\'s words');
      assert.deepEqual(stepsOf(lines).filter(s => s.step === 'played').map(s => s.title), [sources[1].title], 'the press names the Source it played');
      return { capture: lines };
    },
  },
  {
    // A failed press of the Play entry: its one Source is checked healthy, but AltMount answers 400 at the first byte, so the
    // press shows the failure video. A log reader reads the top pick and why it failed from the play_failed line,
    // in Codename: Kaiju's words without the file path.
    id: 'failed-play-entry-press-log-lines-a-log-reader-reads',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'fbf-400', kind: 'first-byte-400' }]);
      const { lines, visit, r } = await capturedVisit(w, id);
      assertFailureVideo(r);
      assert.equal(stepsOf(lines).filter(s => s.step === 'played').length, 0, 'no played line for a failure video');
      assert.deepEqual(readPlay(lines, visit), { played_source: sources[0].title, cause: FIRST_BYTE_400 });
      assert.ok(!lines.filter(l => l.includes('[KAIJU-STEP] ')).some(l => /\/\S+\.mkv|https?:/.test(l)), 'step lines carry no path or address');
      return { capture: lines };
    },
  },
  {
    // A clicked list entry (the Ambush off): the entry fails at the first byte and the next Source plays, so the
    // checks name the clicked entry the top pick, with its cause. A click of the same entry in a later list reuses
    // the delivery (the Stremio dedup cache) and still names what it plays. A clicked entry that is the only Source
    // shows the failure video, read the same way.
    id: 'list-entry-log-lines-a-log-reader-reads',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const click = async id => {
        const t_start = new Date().toISOString();
        const { lines, r } = await timedLines(async () => play((await w.list('movie', id))[1].url));
        return { r, read: readPlay(lines, { id, t_start }) };
      };
      const { id, sources } = offerMovie(w, [{ tag: 'lel-400', kind: 'first-byte-400' }, { tag: 'lel-ok' }]);
      const first = await click(id);
      assertBytes(first.r.body, sources[1].media, 'the next Source plays');
      assert.deepEqual(first.read, { played_source: sources[0].title, cause: FIRST_BYTE_400 });
      const again = await click(id);
      assertBytes(again.r.body, sources[1].media, 'the same delivery');
      assert.equal(w.backend.submitsFor('lel-ok'), 1, 'reused, not prepared again');
      assert.deepEqual(again.read, { played_source: sources[1].title, cause: '' });

      const only = offerMovie(w, [{ tag: 'lel-only', kind: 'first-byte-400' }]);
      const failed = await click(only.id);
      assertFailureVideo(failed.r);
      assert.deepEqual(failed.read, { played_source: only.sources[0].title, cause: FIRST_BYTE_400 });
    }),
  },
];

/**
 * The Health check's other scenarios, in a suite of their own (parity-play-time-failures.mjs), since each suite process has
 * 120 s: which Source plays when one is dead, refused, gone or lacks the episode, and what a walk on asks.
 */
export const playTimeFailureScenarios = [
  {
    // The Play entry checks the top Sources and hands AltMount the first healthy one in list order; the dead top pick
    // (articles missing) never reaches AltMount. A second press plays the same Source without a new import.
    id: 'play-entry-plays-first-healthy-when-first-is-dead',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'first-dead', kind: 'dead' }, { tag: 'second-ok' }, { tag: 'third-ok' }]);
      const streams = await w.list('movie', id);
      const r = await play(streams[0].url);
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[1].media, 'The Play entry plays the first healthy Source in list order');
      assert.equal(w.backend.submitsFor('first-dead'), 0, 'the dead Source never reaches AltMount');
      assert.equal(w.backend.submitsFor('second-ok'), 1);
      const again = await play(streams[0].url);
      assertBytes(again.body, sources[1].media, 'a second press plays the same Source');
      assert.equal(w.backend.submitsFor('second-ok'), 1, 'without a new import');
    },
  },
  {
    // Prepare only the Source being played: The Play entry checks the top 3, all healthy, and AltMount gets one
    // import, the one played; the other two healthy Sources are checked but never imported.
    id: 'one-play-makes-one-altmount-import',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'one-a' }, { tag: 'one-b' }, { tag: 'one-c' }]);
      const before = w.backend.submitted.length;
      const { result: r } = await withLogs(async lines => {
        const streams = await w.list('movie', id);
        const out = await play(streams[0].url);
        await playEntryDone(lines, id);
        return out;
      });
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[0].media, 'The Play entry plays the top Source');
      for (const s of sources) assert.ok(checked(w, s.tag) > 0, `${s.tag} was checked`);
      assert.deepEqual(w.backend.submitted.slice(before), ['one-a'], 'one play makes one AltMount import');
    },
  },
  {
    // A failure makes the next import: AltMount refuses the top Source, so the next healthy one is
    // imported and played; the third, also healthy, is not imported.
    id: 'a-failure-makes-the-next-altmount-import',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'next-refused', kind: 'rejected' }, { tag: 'next-b' }, { tag: 'next-c' }]);
      const before = w.backend.submitted.length;
      const { result: r } = await withLogs(async lines => {
        const streams = await w.list('movie', id);
        const out = await play(streams[0].url);
        await playEntryDone(lines, id);
        return out;
      });
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[1].media, 'The Play entry plays the next Source after the refusal');
      assert.ok(checked(w, 'next-c') > 0, 'the third Source was checked');
      assert.equal(w.backend.submitsFor('next-refused'), 1, 'the refused Source was imported once');
      assert.deepEqual(w.backend.submitted.slice(before).filter(t => t !== 'next-refused'), ['next-b'], 'the failure makes one more import, the next Source');
    },
  },
  {
    // A real run's only fail: the first Sources are all dead. The Play entry keeps checking, 3 at a time from the top down, with
    // no fixed cap, and plays the 8th; no Source it did not find healthy reaches AltMount.
    id: 'play-entry-plays-the-8th-when-the-first-7-are-dead',
    async run(w) {
      const specs = [...Array(7).keys()].map(i => ({ tag: `deep-dead-${i + 1}`, kind: 'dead' })).concat([{ tag: 'deep-ok-8' }, { tag: 'deep-ok-9' }]);
      const { id, sources } = offerMovie(w, specs);
      const before = w.backend.submitted.length;
      const streams = await w.list('movie', id);
      const r = await play(streams[0].url);
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[7].media, 'The Play entry plays the 8th Source');
      const handed = w.backend.submitted.slice(before);
      assert.equal(handed[0], 'deep-ok-8', 'the 8th is the first Source AltMount gets');
      assert.ok(handed.every(tag => tag.startsWith('deep-ok-')), `only healthy Sources reach AltMount (got ${handed.join(', ')})`);
    },
  },
  {
    // The Play entry hands AltMount the first healthy Source in list order, whatever the preference mode says: a later
    // Source whose check finishes first waits for the earlier one, unless it is its Gemini.
    id: 'play-entry-plays-the-earlier-healthy-source-when-a-later-check-finishes-first',
    async run(w) {
      await withSettings(w, { preferenceMode: 'speed' }, async () => {
        const { id, sources } = offerMovie(w, [{ tag: 'order-slow' }, { tag: 'order-fast' }]);
        w.news.slow('order-slow-', 800);
        try {
          const before = w.backend.submitted.length;
          const streams = await w.list('movie', id);
          const r = await play(streams[0].url);
          assert.equal(r.status, 200, 'The Play entry plays');
          const [slow, fast] = checkTimes(w.news, ['order-slow', 'order-fast']);
          assert.ok(fast.to < slow.to, 'the later Source\'s check finished first');
          assertBytes(r.body, sources[0].media, 'The Play entry plays the earlier healthy Source');
          assert.equal(w.backend.submitted[before], 'order-slow', 'the earlier Source is the first AltMount gets');
        } finally {
          w.news.slow('order-slow-', 0);
        }
      });
    },
  },
  {
    // Search Flow: The Play entry tries the sure Sources (the strict name rule passes them) before the maybe ones. The
    // maybe stays in the list, above the sure one where the sort puts it (`CE` between the name and the year is no
    // tag the strict rule allows; the indexer found it by ID, which no name rule drops); The Play entry plays the sure one.
    id: 'play-entry-tries-a-sure-source-before-a-maybe-above-it',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'flow-sure-CE' }, { tag: 'flow-sure' }]);
      w.cinemeta.add(id, { name: 'Codename Kaiju PlayTime flow-sure', year: '2026' });
      const before = w.backend.submitted.length;
      const streams = await w.list('movie', id);
      assert.equal(streams.slice(1).map(entryTitle).join(' | '), sources.map(s => s.title).join(' | '), 'both Sources listed, the maybe on top');
      const r = await play(streams[0].url);
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[1].media, 'The Play entry plays the sure Source');
      assert.equal(w.backend.submitted[before], 'flow-sure', 'the sure Source is the first AltMount gets');
    },
  },
  {
    // Search Flow's extra proof: the video file name inside a maybe's NZB, read when the Play-time check fetches
    // it, makes the maybe sure. The maybe (`CE` between the name and the year; found by ID) holds a video file whose
    // name fits the title; with the dev switch on, the played line says it was made sure by it and names the file.
    id: 'a-maybe-whose-nzb-video-file-fits-is-sure',
    async run(w) {
      const file = 'Codename.Kaiju.PlayTime.flow-proof.2026.2160p.WEB-DL.H265-GRP.mkv';
      const { id, sources } = offerMovie(w, [{ tag: 'flow-proof-CE', file }]);
      w.cinemeta.add(id, { name: 'Codename Kaiju PlayTime flow-proof', year: '2026' });
      const saved = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true;
      try {
        const { result: r, lines } = await withLogs(async lines => {
          const streams = await w.list('movie', id);
          await playEntryDone(lines, id);
          return play(streams[0].url);
        });
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, sources[0].media, 'The Play entry plays the maybe');
        const steps = stepsOf(lines);
        assert.deepEqual(steps.filter(s => s.step === 'play_check' && s.title === sources[0].title).map(s => s.video), [file], 'the check names the NZB\'s video file');
        assert.deepEqual(steps.filter(s => s.step === 'played').map(s => [s.title, s.flow, s.proof, s.video]),
          [[sources[0].title, 'sure', 'nzb video', file]], 'played: sure by the NZB\'s video file');
      } finally {
        w.configData.devDiagnostics = saved;
      }
    },
  },
  {
    // Connection peaks: with the dev switch on, each play_check line carries `conns`, the most
    // health-check connections Codename: Kaiju held at once while that check ran (every check counted, the limiter's count), and
    // `conns_cap`, the limiter's cap; the checks keep the largest per play. With 2 allowed and 3 slow Sources checked
    // at a time, the peak is 2, as many as the fake news server saw open at once. With the switch off, the line is a release's.
    id: 'play-check-lines-carry-the-checks-connection-peak',
    async run(w) {
      const saved = { dev: w.configData.devDiagnostics }, uncap = await capConnections(w, 2);
      w.news.slow('peak-', 300);
      try {
        w.configData.devDiagnostics = true;
        const { id, sources } = offerMovie(w, [{ tag: 'peak-a' }, { tag: 'peak-b' }, { tag: 'peak-c' }]);
        w.news.state.peak = w.news.state.open;
        const { lines, r } = await capturedVisit(w, id);
        assertBytes(r.body, sources[0].media, 'The Play entry plays the first Source');
        const checks = stepsOf(lines).filter(s => s.step === 'play_check' && sources.some(x => x.title === s.title));
        assert.ok(checks.length >= 2, 'the Sources were checked');
        for (const c of checks) {
          assert.ok(Number.isInteger(c.conns) && c.conns >= 1 && c.conns <= 2, `${c.title}: conns ${c.conns}`);
          assert.equal(c.conns_cap, 2, `${c.title}: the cap`);
        }
        assert.equal(Math.max(...checks.map(c => c.conns)), w.news.state.peak, 'the peak is what the news server saw open at once');
        assert.equal(w.news.state.peak, 2, 'the checks used all 2 connections');
        w.configData.devDiagnostics = false;
        const off = offerMovie(w, [{ tag: 'peak-off' }]);
        const { lines: offLines } = await capturedVisit(w, off.id);
        const offChecks = stepsOf(offLines).filter(s => s.step === 'play_check' && s.title === off.sources[0].title);
        assert.equal(offChecks.length, 1, 'the Source was checked');
        assert.ok(!('conns' in offChecks[0]) && !('conns_cap' in offChecks[0]), 'with the dev switch off, no peak on the line');
      } finally {
        w.news.slow('peak-', 0);
        uncap();
        w.configData.devDiagnostics = saved.dev;
      }
    },
  },
  {
    // Found-by names the exact way: with the dev switch on, a show's search lines name each way that found a
    // Source. One found by its IMDb id and by the show's main name (TVDB's) in its season is listed on both lines; a
    // show only its Cinemeta name finds (the other name, asked when the main name found nothing) is named by it.
    id: 'found-by-names-each-way-exactly',
    async run(w) {
      const both = `tt${nextImdb++}`, other = `tt${nextImdb++}`;
      const release = (tag, name) => {
        const title = `${name.replaceAll(' ', '.')}.S01E02.2160p.WEB-DL.H265-${tag}`;
        return { title, link: w.backend.addSeries(tag, title, [{ season: 1, episode: 2, media: mediaFor(tag) }]), size: 8 * GB };
      };
      w.tvdb.addShow(both, 'Codename Kaiju Ways Main', [{ season: 1, episode: 2, aired: '2026-11-02' }]);
      w.cinemeta.addShow(both, { name: 'Codename Kaiju Ways Main', year: '2026', episodes: [{ season: 1, episode: 2 }] });
      const twice = release('ways-twice', 'Codename Kaiju Ways Main');
      w.indexer.offer(both, [twice]);
      w.indexer.offerByName('Codename Kaiju Ways Main S01E02', [twice]);
      w.tvdb.addShow(other, 'Codename Kaiju Ways Telly', [{ season: 1, episode: 2, aired: '2026-11-02' }]);
      w.cinemeta.addShow(other, { name: 'Codename Kaiju Ways Show', year: '2026', episodes: [{ season: 1, episode: 2 }] });
      const byOther = release('ways-other', 'Codename Kaiju Ways Show');
      w.indexer.offerByName('Codename Kaiju Ways Show S01E02', [byOther]);
      const saved = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true;
      try {
        await withTvdb(w, async () => {
          const ways = async (id, name) => {
            // The lines are written once every search is in, which can be after the list went out.
            const { result: streams, lines } = await withLogs(async seen => {
              const out = await w.list('series', `${id}:1:2`);
              await until(() => stepsOf(seen).some(s => s.step === 'search' && s.source === 'Parity' && s.title === name), 'the search lines');
              return out;
            });
            const found = stepsOf(lines).filter(s => s.step === 'search' && s.source === 'Parity' && s.title === name)
              .map(s => [s.way, s.results.filter(r => r.flow !== 'dropped').map(r => r.release)]);
            return { streams, found };
          };
          const first = await ways(both, 'Codename Kaiju Ways Main');
          assert.ok(first.streams.slice(1).some(s => entryTitle(s) === twice.title), 'the Source is listed');
          assert.deepEqual(first.found, [['id:imdb', [twice.title]], ['name:main:season', [twice.title]]],
            'one line per way, the Source on both: by its IMDb id and by the main name in its season');
          const second = await ways(other, 'Codename Kaiju Ways Telly');
          assert.ok(second.streams.slice(1).some(s => entryTitle(s) === byOther.title), 'the Source the other name found is listed');
          assert.deepEqual(second.found, [['id:imdb', []], ['name:cinemeta:season "Codename Kaiju Ways Show"', [byOther.title]]],
            'found only by the Cinemeta name, in its season');
        });
      } finally {
        w.configData.devDiagnostics = saved;
      }
    },
  },
  {
    // The Play entry checks 3 Sources at a time, from the top down, until one is healthy or the list runs out (no
    // attempts cap: only the Walk's 30 grabs bound it); 3 is
    // candidateCount's default.
    id: 'play-entry-checks-3-at-a-time-with-no-cap',
    async run(w) {
      const tags = [...Array(7).keys()].map(i => `cap-dead-${i + 1}`).concat(['cap-ok-8']);
      const { id, sources } = offerMovie(w, tags.map(tag => ({ tag, kind: tag === 'cap-ok-8' ? 'healthy' : 'dead' })));
      w.news.slow('cap-', 150);
      try {
        const streams = await w.list('movie', id);
        const r = await play(streams[0].url);
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, sources[7].media, 'The Play entry plays the 8th Source: no cap');
        const times = checkTimes(w.news, tags);
        assert.equal(mostAtOnce(times), 3, `3 Sources are checked at a time (${JSON.stringify(times)})`);
        const [a, b, c] = times;
        assert.ok(Math.max(a.from, b.from, c.from) < Math.min(a.to, b.to, c.to), 'the first 3 are checked together');
        assert.ok(times.slice(3).every(t => t.from >= Math.min(a.to, b.to, c.to)), 'the 4th starts once one of the first 3 is done');
      } finally {
        w.news.slow('cap-', 0);
      }
    },
  },
  {
    // A list entry is checked when it is clicked: a healthy one plays after its articles are checked; a dead one
    // never reaches AltMount and the play falls back to the next Source of the list. With the Ambush off, so
    // nothing is checked before the click.
    id: 'list-entry-is-checked-on-click',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const { id, sources } = offerMovie(w, [{ tag: 'pick-dead', kind: 'dead' }, { tag: 'pick-next' }, { tag: 'pick-ok' }]);
      const streams = await w.list('movie', id);
      const checked = tag => w.news.state.stats.filter(x => x.startsWith(`${tag}-s`)).length;
      assert.equal(checked('pick-ok'), 0, 'not checked before the click');
      const ok = await play(streams[3].url);
      assert.equal(ok.status, 200);
      assertBytes(ok.body, sources[2].media, 'the clicked healthy entry plays');
      assert.ok(checked('pick-ok') > 0, 'its articles were checked on click');
      const r = await play(streams[1].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[1].media, 'a dead entry falls back to the next Source');
      assert.ok(checked('pick-dead') > 0, 'the dead entry was checked on click');
      assert.equal(w.backend.submitsFor('pick-dead'), 0, 'and never reached AltMount');
    }),
  },
  {
    // At play time, an archive the pass rule blocks (a Scrambled RAR4 set, which AltMount refused in a real run,
    // and a bare disc image) is skipped; The Play entry plays the next Source and AltMount never sees the blocked ones.
    id: 'pass-rule-blocks-at-play-time',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'rule-rar4', kind: 'scrambled-rar4' }, { tag: 'rule-iso', kind: 'disc-image' }, { tag: 'rule-ok' }]);
      const streams = await w.list('movie', id);
      const r = await play(streams[0].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[2].media, 'The Play entry plays the Source the pass rule lets through');
      const asked = tag => w.news.state.reads.concat(w.news.state.stats).filter(x => x.startsWith(`${tag}-`)).length;
      assert.ok(asked('rule-rar4') > 0, 'the RAR4 set was checked at play time');
      assert.equal(w.backend.submitsFor('rule-rar4'), 0, 'the Scrambled RAR4 set never reaches AltMount');
      assert.equal(w.backend.submitsFor('rule-iso'), 0, 'the disc image never reaches AltMount');
      const pick = await play(streams[1].url);
      assertBytes(pick.body, sources[2].media, 'a click on the blocked archive falls back to the next playable Source');
      assert.equal(w.backend.submitsFor('rule-rar4'), 0, 'still never reaches AltMount');
    },
  },
  {
    // An AltMount refusal of a checked Source marks it dead and moves on to the next Source that passes the
    // check, from the Play entry and from a list entry (Regeneration on AltMount).
    id: 'altmount-refusal-marks-dead-and-moves-on',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'refuse-top', kind: 'rejected' }, { tag: 'refuse-dead', kind: 'dead' }, { tag: 'refuse-ok' }]);
      const streams = await w.list('movie', id);
      const r = await play(streams[0].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[2].media, 'The Play entry moves on to the next healthy Source');
      assert.equal(w.backend.submitsFor('refuse-top'), 1, 'the refused Source was handed over once');
      assert.equal(w.backend.submitsFor('refuse-dead'), 0, 'the dead one is skipped');
      const pick = await play(streams[1].url);
      assertBytes(pick.body, sources[2].media, 'a click on the refused entry falls back to the next Source');
      assert.equal(w.backend.submitsFor('refuse-top'), 1, 'the refused Source is dead: not handed over again');
      const relisted = await w.list('movie', id);
      assert.ok(!relisted.some(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title), 'a dead Source is not offered again');
    },
  },
  {
    // A list entry AltMount refuses falls back to the next Source (fresh title, nothing remembered: the Ambush
    // off, so no run of the Play entry has met the refusal first).
    id: 'list-entry-refused-falls-back-to-next',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const { id, sources } = offerMovie(w, [{ tag: 'entry-refused', kind: 'rejected' }, { tag: 'entry-next' }]);
      const streams = await w.list('movie', id);
      const r = await play(streams[1].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[1].media, 'the next Source plays');
      assert.equal(w.backend.submitsFor('entry-refused'), 1);
      assert.equal(w.backend.submitsFor('entry-next'), 1);
    }),
  },
  {
    // A failed list entry falls back to the next Source even when an older config still says "failure video"
    // for a failed entry (the old default): with the Play-time check a failure falls back.
    id: 'list-entry-falls-back-whatever-an-old-config-says',
    async run(w) {
      const saved = w.configData.play;
      w.configData.play = { ...saved, userPickFallback: 'failure-video' };
      try {
        const { id, sources } = offerMovie(w, [{ tag: 'old-dead', kind: 'dead' }, { tag: 'old-next' }]);
        const streams = await w.list('movie', id);
        const r = await play(streams[1].url);
        assert.equal(r.status, 200);
        assertBytes(r.body, sources[1].media, 'the next Source plays');
      } finally {
        w.configData.play = saved;
      }
    },
  },
  {
    // An episode: The Play entry checks the episode's Sources and AltMount is told which episode to play.
    id: 'play-entry-plays-an-episode',
    async run(w) {
      const { id, sources } = offerEpisode(w, [{ tag: 'epdead', dead: true }, { tag: 'epok' }]);
      const streams = await w.list('series', id);
      assert.ok(isPlayEntry(streams[0]), 'The Play entry is on top of an episode list too');
      const r = await play(streams[0].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[1].media, 'The Play entry plays the healthy episode Source');
      assert.equal(w.backend.submitsFor('epdead'), 0);
      const f = w.backend.submitFields.at(-1);
      assert.equal(`${f.season}x${f.episode}`, '1x2', 'AltMount is told the episode');
    },
  },
  {
    // In a season pack of loose videos the check samples the wanted episode's file, not the first one.
    // Its first episode is complete but S01E02 is gone: The Play entry does not hand the pack to AltMount. The pack is
    // remembered dead for S01E02 only: S01E03's list still offers it.
    id: 'play-entry-checks-the-wanted-episode-of-a-pack',
    async run(w) {
      const { id, pack, single } = offerPackThenEpisode(w, 'packbest', [2]);
      const streams = await w.list('series', id);
      assert.equal(entryTitle(streams[1]), pack.title, 'the pack is the top Source');
      const r = await play(streams[0].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, single.media, 'The Play entry plays the next Source');
      assert.equal(w.backend.submitsFor(pack.tag), 0, 'the pack whose wanted episode is gone never reaches AltMount');
      await assertDeadForThisEpisodeOnly(w, id, pack);
    },
  },
  {
    // The reverse: the pack's first episode is gone but S01E02 is complete, so the pack passes the check
    // and is the first Source the Play entry hands AltMount, told the episode.
    id: 'play-entry-passes-a-pack-whose-wanted-episode-is-complete',
    async run(w) {
      const { id, pack } = offerPackThenEpisode(w, 'packok', [1]);
      const before = w.backend.submitted.length;
      const streams = await w.list('series', id);
      await play(streams[0].url);
      assert.equal(w.backend.submitted[before], pack.tag, 'the pack is the first Source AltMount gets');
      const f = w.backend.submitFields[before];
      assert.equal(`${f.season}x${f.episode}`, '1x2', 'AltMount is told the episode the check sampled');
    },
  },
  {
    // From a list entry: a click on the pack checks the wanted episode's file and falls back to the next Source;
    // the pack is remembered dead for that episode only.
    id: 'list-entry-checks-the-wanted-episode-of-a-pack',
    async run(w) {
      const { id, pack, single } = offerPackThenEpisode(w, 'packpick', [2]);
      const streams = await w.list('series', id);
      const r = await play(streams[1].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, single.media, 'the click falls back to the next Source');
      assert.equal(w.backend.submitsFor(pack.tag), 0, 'the pack whose wanted episode is gone never reaches AltMount');
      await assertDeadForThisEpisodeOnly(w, id, pack);
    },
  },
  {
    // A pack naming the asked episode only as S0407 (no E), which AltMount v0.4.0's matcher reads as season 40,
    // passes the check and goes up with its loose video files renamed S04E06 ... in their subjects, the rest of the
    // NZB byte for byte. AltMount then finds S04E07 in it: The Play entry plays the pack, with no Regeneration.
    id: 'play-entry-plays-a-pack-naming-its-episodes-without-e-renamed',
    async run(w) {
      const { id, ssee } = offerSseePackThenNamedPack(w, 'ssee');
      const original = await (await fetch(ssee.link, { headers: { 'x-fake-copy': '1' } })).text();
      const before = w.backend.submitted.length;
      const streams = await w.list('series', id);
      assert.equal(entryTitle(streams[1]), ssee.title, 'the S0407 pack is the top Source');
      const r = await play(streams[0].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, ssee.media, 'The Play entry plays S04E07 from the S0407 pack');
      assert.deepEqual(w.backend.submitted.slice(before), [ssee.tag], 'the pack is the one Source AltMount gets');
      const renamed = original
        .replace('.Wire.S0406.', '.Wire.S04E06.').replace('.Wire.S0407.', '.Wire.S04E07.').replace('.Wire.S0408.', '.Wire.S04E08.');
      assert.notEqual(renamed, original);
      assert.equal(w.backend.uploadedNzbs(ssee.tag)[0], renamed, 'only the episode names in the subjects change');
    },
  },
  ...Object.entries(RELEASES_WITH_NO_EPISODE_FILE).map(([key, release]) => ({
    // A release in which AltMount v0.4.0's matcher finds no file for the asked episode, here one holding
    // {release.what}, is blocked by the check for that episode: it never reaches AltMount, and Pulse Hunt plays the
    // next Source.
    id: `play-entry-skips-a-release-with-no-file-for-the-episode-${key}`,
    async run(w) {
      const { id, pack, single } = offerReleaseWithNoEpisodeFile(w, `noep${key}`, release);
      const { result: r, lines } = await withLogs(async lines => {
        const streams = await w.list('series', id);
        assert.equal(entryTitle(streams[1]), pack.title, `the release holding ${release.what} is the top Source`);
        return play(streams[0].url);
      });
      assert.equal(r.status, 200);
      assertBytes(r.body, single.media, 'Pulse Hunt plays the episode from the next Source');
      const checks = stepsOf(lines).filter(s => s.step === 'play_check' && s.title === pack.title).map(s => s.status);
      assert.ok(checks.length > 0 && checks.every(s => s === 'blocked'), `the check blocks it: ${checks}`);
      assert.equal(w.backend.submitsFor(pack.tag), 0, 'it never reaches AltMount');
    },
  })),
  {
    // From a list entry: a click on the S0407 pack plays it the same way.
    id: 'list-entry-plays-a-pack-naming-its-episodes-without-e-renamed',
    async run(w) {
      const { id, ssee } = offerSseePackThenNamedPack(w, 'sseepick');
      const before = w.backend.submitted.length;
      const streams = await w.list('series', id);
      const r = await play(streams[1].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, ssee.media, 'the click plays S04E07 from the S0407 pack');
      // The list's Ambush may upload the pack too: every upload is the pack's, none the next Source's.
      const sent = w.backend.submitted.slice(before);
      assert.ok(sent.length > 0 && sent.every(t => t === ssee.tag), `only the pack reaches AltMount, no Regeneration: ${sent}`);
    },
  },
  {
    // A press of the Play entry that walks on its own (On Click, no Ambush) reads the play context the list made, so
    // it looks for a daily show's episode file by its aired date as the Ambush does.
    id: 'on-click-play-entry-finds-a-daily-episode-by-its-aired-date',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, () =>
      withTvdb(w, () => assertPlayEntryPlaysTheAiredEpisode(w, offerDailyPackThenEpisode(w, 'dailyclick'), false))),
  },
  {
    // The same layout under On Search: the Ambush finds the same file.
    id: 'head-start-finds-a-daily-episode-by-its-aired-date',
    run: w => withTvdb(w, () => assertPlayEntryPlaysTheAiredEpisode(w, offerDailyPackThenEpisode(w, 'dailysearch'), true)),
  },
  {
    // AltMount unreachable while the Play entry is pressed: the failure video, but the checked Source is not dead, so
    // it plays once AltMount is back.
    id: 'play-entry-with-altmount-unreachable-not-dead',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'down-ok' }]);
      w.backend.setDown(true); // before the list: its Ambush meets AltMount down too
      try {
        const streams = await w.list('movie', id);
        assertFailureVideo(await play(streams[0].url));
      } finally {
        w.backend.setDown(false);
      }
      const again = await w.list('movie', id);
      assert.ok(again.some(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title), 'the Source is still offered');
      const r = await play(again[0].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[0].media, 'it plays once AltMount is back');
    },
  },
  {
    // A clicked list entry whose check cannot answer (the indexer does not hand out the NZB): the failure video,
    // nothing reaches AltMount, and the Source is not dead, so it plays once the indexer answers.
    id: 'list-entry-check-that-cannot-answer-is-not-dead',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'unanswered-a' }, { tag: 'unanswered-b' }]);
      const before = w.backend.submitted.length;
      w.backend.setIndexerDown(503); // before the list: its Ambush cannot get the NZBs either
      try {
        const streams = await w.list('movie', id);
        assertFailureVideo(await play(streams[1].url));
      } finally {
        w.backend.setIndexerDown(0);
      }
      assert.equal(w.backend.submitted.length, before, 'nothing reaches AltMount');
      const again = await w.list('movie', id);
      const entry = again.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
      assert.ok(entry, 'the Source is still offered');
      const r = await play(entry.url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[0].media, 'it plays once the indexer answers');
    },
  },
  {
    // No enabled health-check provider: nothing can be checked, so nothing is handed to AltMount, from the Play entry or
    // from a list entry, and no Source is dead: once a provider is back, the Play entry plays the first.
    id: 'no-health-check-provider-nothing-is-handed-over',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'noprov-a' }, { tag: 'noprov-b' }]);
      const before = w.backend.submitted.length;
      const saved = w.configData.healthChecks;
      let lines;
      // Before the list: its Ambush has no provider either.
      w.configData.healthChecks = { ...saved, providers: saved.providers.map(p => ({ ...p, enabled: false })) };
      try {
        const { result: streams, lines: captured } = await withLogs(async () => {
          const streams = await w.list('movie', id);
          assertFailureVideo(await play(streams[0].url));
          assertFailureVideo(await play(streams[1].url));
          return streams;
        });
        lines = captured;
      } finally {
        w.configData.healthChecks = saved;
      }
      assert.ok(lines.some(l => /\b2 dead\b/.test(l)), 'the Walk reports 2 dead Sources when no provider can check them');
      assert.equal(w.backend.submitted.length, before, 'nothing reaches AltMount');
      const again = await w.list('movie', id);
      const r = await play(again[0].url);
      assert.equal(r.status, 200);
      assertBytes(r.body, sources[0].media, 'The Play entry plays the first Source once a provider is back');
    },
  },
  {
    // No Healthy Source left: the play shows the failure video and nothing reaches AltMount.
    id: 'play-entry-shows-the-failure-video-when-no-source-is-healthy',
    async run(w) {
      const { id } = offerMovie(w, [{ tag: 'none-1', kind: 'dead' }, { tag: 'none-2', kind: 'dead' }, { tag: 'none-3', kind: 'dead' }, { tag: 'none-4', kind: 'dead' }]);
      const before = w.backend.submitted.length;
      const streams = await w.list('movie', id);
      assertFailureVideo(await play(streams[0].url));
      assert.equal(w.backend.submitted.length, before, 'nothing reaches AltMount');
    },
  },
  {
    // A stored 7z set, its parts named `<name>.7z.001` ..., holds no RAR names, so
    // Unscramble skips it from the names alone, before reading any article, and it goes up as it is; the check
    // passes it (stored 7z) and it plays.
    id: 'a-stored-7z-set-is-skipped-by-unscramble-and-plays',
    async run(w) {
      const id = `tt${nextImdb++}`;
      const title = 'Codename.Kaiju.PlayTime.SevenZip.2026.2160p.WEB-DL.H265-GRP';
      const media = mediaFor('sevenzip');
      const link = w.backend.addSevenZip('sevenzip', title, media);
      w.indexer.offer(id, [{ tag: 'sevenzip', title, media, link, size: 20 * GB }]);
      const original = await (await fetch(link)).text();
      const { result: r, lines } = await withLogs(async lines => {
        const streams = await w.list('movie', id);
        await playEntryDone(lines, id);
        return play(streams[0].url);
      });
      const steps = stepsOf(lines);
      assert.deepEqual(steps.filter(s => s.step === 'play_check' && s.title === title).map(s => s.status), ['verified_stored'], 'the check passes it');
      // no RAR-named or number-named parts: Unscramble ends before reading anything (its reads: unscramble-step.test.ts)
      assert.deepEqual(steps.filter(s => s.step === 'unscramble' && s.title === title).map(s => [s.result, s.parts]), [['not-scrambled', 0]],
        'Unscramble decides from its names alone');
      assert.deepEqual(w.backend.uploadedNzbs('sevenzip'), [original], 'it goes up as it is');
      assert.equal(r.status, 200, 'the 7z set plays');
      assertBytes(r.body, media, 'its video');
    },
  },
  {
    // A run of the Play entry that ends before checking anything settles its session: here the Ambush found every
    // Source dead, so the press's own run finds them all remembered dead and ends at once. The press goes on to the
    // failure video at once, not after the lobby's wait for a session that never answers.
    id: 'a-press-whose-play-entry-run-ends-early-goes-on-at-once',
    async run(w) {
      const { id } = offerMovie(w, [{ tag: 'gone-1', kind: 'dead' }, { tag: 'gone-2', kind: 'dead' }]);
      const { result: streams } = await withLogs(async lines => {
        const out = await w.list('movie', id);
        await playEntryDone(lines, id);
        return out;
      });
      const pressed = Date.now();
      assertFailureVideo(await play(streams[0].url));
      assert.ok(Date.now() - pressed < 10000, `the press ends at once (took ${Date.now() - pressed} ms)`);
    },
  },
  {
    // 40 Sources the indexer says are gone, every grab answering 404. A failed grab is replaced
    // once, so no more grabs are under way than the Play entry checks at a time (3); the Walk stops after 30 grabs, says so
    // once, and the press ends as when the list runs out: the failure video, no Source grabbed twice. With the Head
    // start off, so the press walks on its own.
    id: 'a-walk-of-gone-sources-stops-at-30-grabs',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const tags = [...Array(40).keys()].map(i => `walkgone-${i + 1}`);
      const { id } = offerMovie(w, tags.map(tag => ({ tag, kind: 'gone' })));
      w.backend.slowGrabs('walkgone-', 40);
      try {
        const { result: r, lines } = await withLogs(async () => {
          const streams = await w.list('movie', id);
          return play(streams[0].url);
        });
        assertFailureVideo(r);
        assertWalkStoppedAt30(w, lines, 'walkgone-', tags);
      } finally {
        w.backend.slowGrabs('walkgone-', 0);
      }
    }),
  },
  {
    // The 30 grabs are one Walk's: a press that joins its title's Ambush continues that Walk and
    // its count, so the Ambush and the press together grab 30 of the 40 gone Sources, not 30 each.
    id: 'a-press-that-joins-a-head-start-continues-its-walk',
    async run(w) {
      const tags = [...Array(40).keys()].map(i => `joingone-${i + 1}`);
      const { id } = offerMovie(w, tags.map(tag => ({ tag, kind: 'gone' })));
      w.backend.slowGrabs('joingone-', 60);
      try {
        const { result: r, lines } = await withLogs(async () => {
          const streams = await w.list('movie', id);
          await until(() => w.backend.grabs.some(g => g.tag.startsWith('joingone-')), 'the Ambush\'s first grab');
          return play(streams[0].url);
        });
        assertFailureVideo(r);
        assertWalkStoppedAt30(w, lines, 'joingone-', tags);
      } finally {
        w.backend.slowGrabs('joingone-', 0);
      }
    },
  },
  {
    // The Walk's limits cost no play: a Healthy Source below a few gone Sources plays, each
    // gone Source grabbed once and only the played Source handed to AltMount.
    id: 'play-entry-plays-a-healthy-source-below-failed-grabs',
    async run(w) {
      const specs = [1, 2, 3, 4, 5].map(i => ({ tag: `below-gone-${i}`, kind: 'gone' })).concat([{ tag: 'below-ok-6' }, { tag: 'below-ok-7' }]);
      const { id, sources } = offerMovie(w, specs);
      const before = w.backend.submitted.length;
      const streams = await w.list('movie', id);
      const { result: r, lines } = await withLogs(() => play(streams[0].url));
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, sources[5].media, 'The Play entry plays the first Healthy Source, below the gone ones');
      assert.deepEqual(w.backend.submitted.slice(before), ['below-ok-6'], 'only the played Source reaches AltMount');
      const gone = w.backend.grabs.filter(g => g.tag.startsWith('below-gone-')).map(g => g.tag);
      assert.deepEqual([...gone].sort(), specs.slice(0, 5).map(s => s.tag).sort(), 'each gone Source grabbed once');
      assert.ok(lines.some(l => /\b5 dead\b/.test(l)), 'the Walk reports the five failed grabs');
    },
  },
  {
    // The news server drops one of Unscramble's connections, a read-error. It is
    // retried once and the retry Unscrambles the set, so the Scrambled RAR set plays; AltMount gets only the renamed
    // NZB. The Walk's checks and Unscramble stay under the one connection cap (the default, 8) all along.
    id: 'an-unscramble-read-error-is-retried-and-the-source-plays',
    async run(w) {
      const top = offerScrambled(w, 'retryok');
      const { id } = top;
      w.indexer.offer(id, [top.item, healthyBelow(w, 'retryok-next', 10)]);
      w.news.drop(top.dropAt, 1);
      w.news.state.peak = w.news.state.open;
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, top.item.media, 'the Scrambled RAR set plays');
        assert.deepEqual(unscrambleResults(lines, top.item.title), ['read-error', 'unscrambled'], 'one read-error, then the retry Unscrambles it');
        const uploaded = w.backend.uploadedNzbs(top.tag);
        assert.equal(uploaded.length, 1, 'one upload');
        assert.equal(w.backend.rarVolumeCheck(uploaded[0]), null, 'AltMount gets the parts renamed in real order');
        assert.equal(w.news.state.drops.filter(d => d.id.startsWith(top.dropAt)).length, 1, 'one of Unscramble\'s connections was dropped');
        assert.ok(w.news.state.peak <= 8, `the checks and Unscramble together held ${w.news.state.peak} connections, cap 8`);
      } finally {
        w.news.drop(top.dropAt, 0);
      }
    },
  },
  {
    // A Walk ends when another title's list is asked for, its Unscramble under way too: a Head
    // start's Scrambled RAR set is checked and handed over, and its Unscramble is reading (one part's first article,
    // which the check doesn't read, held 5 s) when another title's list is asked for. The read is cut off before that
    // title's search, so the search has the connections to itself, and the set never reaches AltMount.
    id: 'a-newer-list-request-cuts-off-a-head-start-s-unscramble',
    async run(w) {
      const top = offerScrambled(w, 'stopuns');
      w.indexer.offer(top.id, [top.item]);
      const b = offerMovie(w, [{ tag: 'stopuns-b' }]);
      w.news.slow(top.dropAt, 5000);
      try {
        await withLogs(async lines => {
          await w.list('movie', top.id);
          await until(() => w.news.state.asks.some(a => a.id.startsWith(top.dropAt)), 'the Ambush\'s Unscramble read');
          await w.list('movie', b.id);
          await playEntryDone(lines, top.id);
        });
        assertStoppedBeforeSearch(w, top.dropAt, b.id);
        await new Promise(r => setTimeout(r, 500)); // a prepare that went on would upload now
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'the stopped Ambush uploads nothing');
      } finally {
        w.news.slow(top.dropAt, 0);
      }
    },
  },
  {
    // The retry gets a read-error too. Nothing is uploaded for the Scrambled RAR set (AltMount always rejects
    // the original) and the Walk moves on: the next Healthy Source plays. The set is not dead, so its
    // title's next list still offers it. The retry runs with the Walk's other checks stopped: the next Source's check,
    // held unanswered so it is under way, asks nothing while the retry reads and is run again after it, not grabbed again.
    // Its answers are held until the retry has failed, not slowed 1500 ms, which a loaded machine outran.
    id: 'an-unscramble-that-fails-its-retry-is-not-uploaded-and-the-next-source-plays',
    async run(w) {
      const top = offerScrambled(w, 'retrybad');
      const { id } = top;
      const next = healthyBelow(w, 'retrybad-next', 10);
      w.indexer.offer(id, [top.item, next]);
      w.news.drop(top.dropAt);
      w.news.slow('retrybad-next-', Infinity);
      const dropsOf = () => w.news.state.drops.filter(d => d.id.startsWith(top.dropAt));
      try {
        const { result: r, lines } = await withLogs(async () => {
          const pressed = play((await w.list('movie', id))[0].url);
          pressed.catch(() => {}); // awaited below
          await until(() => dropsOf().length >= 2, 'the retry\'s read-error');
          w.news.slow('retrybad-next-', 0); // the check's held answers, and its run after the retry, go out now
          return pressed;
        });
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        assert.deepEqual(unscrambleResults(lines, top.item.title), ['read-error', 'read-error'], 'a read-error, retried once');
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
        const drops = dropsOf();
        assert.equal(drops.length, 2, 'the first read and the retry each lost a connection');
        // The order of events, as the news server saw them: the stop closed the check's connection under its held
        // asks, the retry read until its own drop, and only then did the check ask again.
        const to = drops[1].at;
        const nextAsks = w.news.state.asks.filter(a => a.id.startsWith('retrybad-next-'));
        const order = `(news server, ms after the first drop: ${JSON.stringify({ retryDrop: to - drops[0].at, asks: nextAsks.map(a => [a.kind, a.asked - drops[0].at, a.closed === undefined ? 'answered' : `cut ${a.closed - drops[0].at}`]) })})`;
        const cut = nextAsks.filter(a => a.closed !== undefined);
        assert.ok(cut.length > 0, `the next Source's check was under way when the retry began: the stop closed its connection under its asks ${order}`);
        // By the news server's own order of events (`seq`), not its clock: the retry's drop and the check's next asks can
        // fall in the same millisecond.
        const stopped = Math.min(...cut.map(a => a.closedSeq));
        const retryDropped = drops[1].seq;
        assert.ok(stopped < retryDropped, `the checks stopped before the retry read ${order}`);
        assert.deepEqual(nextAsks.filter(a => a.seq > stopped && a.seq < retryDropped).map(a => a.id), [], `its check asks nothing while the retry reads ${order}`);
        assert.ok(nextAsks.some(a => a.seq > retryDropped), 'its check runs again after the retry');
        assert.equal(w.backend.grabs.filter(g => g.tag === 'retrybad-next').length, 1, 'its check runs again, the Source is not grabbed again');
        // A log reader reads Codename: Kaiju only through step lines: the stopped check writes no verdict, only its run
        // after the retry does.
        const checks = stepsOf(lines)
          .filter(s => s.step === 'play_check' && s.title === next.title).map(s => s.status);
        assert.deepEqual(checks, ['verified'], 'one play_check line for the next Source: the stopped check says nothing');
        w.news.drop(top.dropAt, 0);
        const again = (await w.list('movie', id)).filter(s => !isPlayEntry(s)).map(entryTitle);
        assert.ok(again.includes(top.item.title), 'the set is not dead: its title\'s next list still offers it');
      } finally {
        w.news.drop(top.dropAt, 0);
        w.news.slow('retrybad-next-', 0);
      }
    },
  },
  {
    // An indexer that refuses a grab (429, its download limit) says nothing about
    // its Sources. The Walk asks it once, passes its other Sources by for the rest of the Walk, says so once, and
    // plays a Healthy Source from another indexer; no refused Source is dead. The Play entry walks one Source at a time here,
    // so "once" is exact (at 3 at a time, the grabs already under way reach it too).
    id: 'a-refusing-indexer-is-asked-once-and-skipped',
    run: w => assertRefusingIndexerSkipped(w, w.refusing, 'refused'),
  },
  {
    // The Source memory through the real routes, for a dated episode: The Witcher S01E01, aired
    // 2019-12-20 (TVDB), so its play context carries the aired date and the file pattern AltMount is sent names it.
    // A press of the Play entry walks and remembers the ready Source; a click on the same Source's list entry then recalls it.
    // AltMount gets the Source once: the second play's video came from the memory, not from a new upload that
    // AltMount answered from its own library.
    id: 'a-dated-episode-ready-from-play-entry-is-recalled-by-the-next-play',
    run: w => withTvdb(w, async () => {
      const show = `tt${nextImdb++}`;
      w.tvdb.addShow(show, 'The Witcher', [1, 2, 3].map(episode => ({ season: 1, episode, aired: '2019-12-20' }))); // all out that day
      const s = { tag: 'witcher-e01', title: 'The.Witcher.S01E01.2160p.NF.WEB-DL.H265-GRP', media: mediaFor('witcher-e01'), size: 8 * GB };
      s.link = w.backend.addSeries(s.tag, s.title, [{ season: 1, episode: 1, media: s.media }]);
      w.indexer.offer(show, [s]);
      const { lines } = await withLogs(async () => {
        const streams = await w.list('series', `${show}:1:1`);
        assert.equal(entryTitle(streams[1]), s.title);
        const best = await play(streams[0].url);
        assert.equal(best.status, 200);
        assertBytes(best.body, s.media, 'The Play entry plays S01E01');
        assert.equal(w.backend.submitsFor(s.tag), 1, 'the Play entry\'s Walk handed the Source to AltMount');
        const entry = await play(streams[1].url);
        assert.equal(entry.status, 200);
        assertBytes(entry.body, s.media, 'the list entry plays S01E01');
      });
      assert.ok(lines.some(l => /TVDB episode count: .*\[aired 2019-12-20\]/.test(l)), 'the play context has S01E01\'s aired date');
      assert.ok(lines.some(l => l.includes(`Stream ready (AltMount, reused): ${s.title}`)), 'the list entry\'s prepare recalled the ready Source');
      assert.equal(w.backend.submitsFor(s.tag), 1, 'AltMount got the Source once: the second play came from the Source memory');
    }),
  },
  {
    // An indexer that answers a grab with 200 and a Newznab error payload is sorted by
    // the payload's code, as an HTTP answer is by its status. Code 500 (its request limit) is a refusal, as a 429 is:
    // asked once at a time, skipped for the rest of the Walk, none of its Sources dead.
    id: 'an-indexer-answering-an-error-payload-is-asked-once-and-skipped',
    run: w => assertRefusingIndexerSkipped(w, w.limited, 'limited'),
  },
  {
    // A refusal does not cancel the other grabs already in flight: with 3 Sources at a time, the indexer is asked
    // 3 times, then skipped for the rest of this Walk.
    id: 'a-refusing-indexer-at-3-at-a-time-is-asked-3-times-and-skipped',
    run: w => assertRefusingIndexerSkipped(w, w.refusing, 'refused-three', 3),
  },
  {
    // A clicked list entry's walk-on is a Walk too. Its Sources are walked one at a time, so
    // an indexer refusing every grab (429) is asked once, then its other Sources are passed by for the rest of the
    // walk-on, said once; a Healthy Source from another indexer below still plays, and no refused Source is dead.
    id: 'a-list-entry-walk-on-asks-a-refusing-indexer-once-and-skips-it',
    run: w => assertRefusingIndexerSkipped(w, w.refusing, 'entry-refused', 1, { listEntry: true }),
  },
  {
    // A 200 with a Newznab error payload (code 500, its request limit) is a refusal too, as for the Play entry's Walk.
    id: 'a-list-entry-walk-on-asks-an-indexer-answering-an-error-payload-once-and-skips-it',
    run: w => assertRefusingIndexerSkipped(w, w.limited, 'entry-limited', 1, { listEntry: true }),
  },
  {
    // 40 Sources the indexer says are gone (404) from a clicked list entry down. The walk-on marks each one it
    // grabs dead, stops after 30 grabs, says so once, and the play ends as when the list runs out: the failure video.
    // The 10 below the 30th are not grabbed, so they stay in the list.
    id: 'a-list-entry-walk-on-of-gone-sources-stops-at-30-grabs-and-marks-them-dead',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const tags = [...Array(40).keys()].map(i => `entrygone-${i + 1}`);
      const { id, sources } = offerMovie(w, tags.map(tag => ({ tag, kind: 'gone' })));
      const { result: r, lines } = await withLogs(async () => {
        const streams = await w.list('movie', id);
        assert.equal(entryTitle(streams[1]), sources[0].title, 'the top Source is the first list entry');
        return play(streams[1].url, undefined, 60000);
      });
      assertFailureVideo(r);
      assertWalkStoppedAt30(w, lines, 'entrygone-', tags);
      const again = (await w.list('movie', id)).filter(e => !isPlayEntry(e)).map(entryTitle);
      for (const s of sources.slice(0, 30)) assert.ok(!again.includes(s.title), `${s.tag} is dead: the list no longer offers it`);
      for (const s of sources.slice(30)) assert.ok(again.includes(s.title), `${s.tag} was not grabbed: still offered`);
    }),
  },
  {
    // The limits cost no play: a Healthy Source below a few gone Sources plays from a clicked list entry, each
    // gone Source grabbed once and marked dead, and only the played Source handed to AltMount.
    id: 'a-list-entry-plays-a-healthy-source-below-gone-sources',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const specs = [1, 2, 3, 4, 5].map(i => ({ tag: `entrybelow-gone-${i}`, kind: 'gone' })).concat([{ tag: 'entrybelow-ok-6' }, { tag: 'entrybelow-ok-7' }]);
      const { id, sources } = offerMovie(w, specs);
      const before = w.backend.submitted.length;
      const streams = await w.list('movie', id);
      const r = await play(streams[1].url);
      assert.equal(r.status, 200, 'the list entry plays');
      assertBytes(r.body, sources[5].media, 'the first Healthy Source below the gone ones plays');
      assert.deepEqual(w.backend.submitted.slice(before), ['entrybelow-ok-6'], 'only the played Source reaches AltMount');
      const gone = w.backend.grabs.filter(g => g.tag.startsWith('entrybelow-gone-')).map(g => g.tag);
      assert.deepEqual([...gone].sort(), specs.slice(0, 5).map(s => s.tag).sort(), 'each gone Source grabbed once');
      const again = (await w.list('movie', id)).filter(e => !isPlayEntry(e)).map(entryTitle);
      for (const s of sources.slice(0, 5)) assert.ok(!again.includes(s.title), `${s.tag} is dead: the list no longer offers it`);
      assert.ok(again.includes(sources[5].title), 'the played Source is still offered');
    }),
  },
  {
    // A link the indexer says is gone (404) is a Source failure. The Walk marks
    // each gone Source dead and walks on, so the next play's Walk does not grab them again. AltMount is down for the
    // first play, so that Walk ends without a play (its Healthy Source stays alive) and the next press walks again.
    id: 'gone-sources-are-dead-and-not-grabbed-again',
    async run(w) {
      const goneTags = ['g404-a', 'g404-b', 'g404-c'];
      const { id, sources } = offerMovie(w, [...goneTags.map(tag => ({ tag, kind: 'gone' })), { tag: 'g404ok' }]);
      const goneGrabs = () => w.backend.grabs.filter(g => goneTags.includes(g.tag)).map(g => g.tag).sort();
      w.backend.setDown(true); // before the list: its Ambush meets AltMount down too
      try {
        const streams = await w.list('movie', id);
        assertFailureVideo(await play(streams[0].url));
      } finally {
        w.backend.setDown(false);
      }
      assert.deepEqual(goneGrabs(), goneTags, 'each gone Source grabbed once');
      const again = await w.list('movie', id);
      for (const s of sources.slice(0, 3)) assert.ok(!again.some(e => !isPlayEntry(e) && entryTitle(e) === s.title), `${s.tag} is dead: the list no longer offers it`);
      const r = await play(again[0].url);
      assert.equal(r.status, 200, 'The Play entry plays once AltMount is back');
      assertBytes(r.body, sources[3].media, 'the Healthy Source');
      assert.deepEqual(goneGrabs(), goneTags, 'the next play\'s Walk grabs none of them again');
    },
  },
  {
    // Keep-alive: a request that comes after a self-redirect answers within the ExoPlayer budget (8 s; more
    // and ExoPlayer on Android gives up). A list entry still preparing answers with another self-redirect, and the
    // player that follows it gets the video once it is ready.
    id: 'a-list-entry-after-a-self-redirect-answers-within-the-exoplayer-budget',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'exo-entry' }]);
      w.backend.slowImports('exo-entry', 12000);
      try {
        const streams = await w.list('movie', id);
        const url = afterRedirects(streams.find(s => !isPlayEntry(s)).url, 1);
        const r = await askOnce(url);
        assertSelfRedirect(r, url, 2, 'a list entry still preparing');
        assertWithinExoPlayerBudget(r);
        const played = await play(r.location);
        assert.equal(played.status, 200);
        assertBytes(played.body, sources[0].media, 'the player following the redirects gets the video');
      } finally {
        w.backend.slowImports('exo-entry', 0);
      }
    },
  },
  {
    // Keep-alive, one rule whatever the entry: a press of the Play entry after a self-redirect answers within the
    // ExoPlayer budget too, while its Walk's Source is still preparing.
    id: 'a-press-of-play-entry-after-a-self-redirect-answers-within-the-exoplayer-budget',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'exo-best' }]);
      w.backend.slowImports('exo-best', 12000);
      try {
        const streams = await w.list('movie', id);
        const url = afterRedirects(streams[0].url, 1);
        const r = await askOnce(url);
        assertSelfRedirect(r, url, 2, 'a press of the Play entry still waiting');
        assertWithinExoPlayerBudget(r);
        const played = await play(r.location);
        assert.equal(played.status, 200);
        assertBytes(played.body, sources[0].media, 'the player following the redirects gets the Play entry\'s video');
      } finally {
        w.backend.slowImports('exo-best', 0);
      }
    },
  },
  {
    // The first-Source switch: a list entry still loading after 25 s gets the next Source
    // prepared beside it, and the one ready first plays. The first is not dead: it keeps preparing.
    id: 'a-list-entry-still-loading-after-25-s-plays-the-next-source',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'switch-a' }, { tag: 'switch-b' }]);
      w.backend.slowImports('switch-a', 40000);
      try {
        await withPrepareTimeout(w, 60, async () => {
          const streams = await w.list('movie', id);
          const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
          const asked = Date.now();
          const r = await play(entry.url, undefined, 45000);
          const took = Date.now() - asked;
          assert.equal(r.status, 200);
          assertBytes(r.body, sources[1].media, 'the next Source plays');
          assert.ok(took >= 24500 && took < 32000, `the next Source played after ${took} ms, from 25 s on`);
          const again = await w.list('movie', id);
          assert.ok(again.some(e => !isPlayEntry(e) && entryTitle(e) === sources[0].title), 'the first Source is not dead');
        });
      } finally {
        w.backend.slowImports('switch-a', 0);
      }
    },
  },
];

/**
 * Keep-alive scenarios that wait out a player's 60 s window, in their own suite (parity-keep-alive.mjs):
 * each suite process has 120 s.
 */
export const keepAliveScenarios = [
  {
    // The first-Source switch left the first Source preparing, and the next one fails (AltMount rejects it):
    // the play goes back to the first and waits for it in the player's window, instead of the failure video. No Head
    // start, so only the list entry prepares.
    id: 'after-the-25-s-switch-a-failed-next-source-goes-back-to-the-first',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'back-a' }, { tag: 'back-b', kind: 'rejected' }]);
      w.backend.slowImports('back-a', 32000);
      try {
        await withSettings(w, { whenToResolve: 'on-tile-selection' }, () => withPrepareTimeout(w, 60, async () => {
          const streams = await w.list('movie', id);
          const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
          const asked = Date.now();
          const r = await play(entry.url, undefined, 50000);
          const took = Date.now() - asked;
          assert.equal(r.status, 200);
          assertBytes(r.body, sources[0].media, 'the first Source plays, not the failure video');
          // Its import takes 32 s; a self-redirect would have come only at 55 s.
          assert.ok(took >= 31000 && took < 50000, `it played once the first Source was ready (${took} ms), in the first request`);
          assert.equal(w.backend.submitsFor('back-b'), 1, 'the next Source was tried');
          assert.equal(w.backend.submitsFor('back-a'), 1, 'the first Source was prepared once: waited for, not handed over again');
        }));
      } finally {
        w.backend.slowImports('back-a', 0);
      }
    },
  },
  {
    // Keep-alive: one rule for the time left. A request still waiting near the end of the player's 60 s
    // window (at 55 s, 5 s to spare) answers with a self-redirect, whatever enpoke the beast plays: here a list entry whose
    // one Source is still preparing, which held the request until its video came. No Ambush: its Walk gives
    // AltMount 30 s for a movie and marks a Source that takes longer dead, which is the Walk's rule, not the player's.
    id: 'a-list-entry-still-preparing-at-55-s-redirects-to-itself',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'window' }]);
      w.backend.slowImports('window', 59000);
      try {
        await withSettings(w, { whenToResolve: 'on-tile-selection', priorityMoviesTimeoutSeconds: 90 }, () => withPrepareTimeout(w, 90, async () => {
          const streams = await w.list('movie', id);
          const url = streams.find(s => !isPlayEntry(s)).url;
          const r = await askOnce(url, 70000);
          assertSelfRedirect(r, url, 1, 'a list entry still preparing at 55 s');
          assert.ok(r.at >= 54000 && r.at < 57500, `it answered after ${r.at} ms, 5 s before the player's 60 s`);
          const played = await play(r.location);
          assert.equal(played.status, 200);
          assertBytes(played.body, sources[0].media, 'the player following the redirect gets the video');
        }));
      } finally {
        w.backend.slowImports('window', 0);
      }
    },
  },
];

/**
 * The go-back after the first-Source switch across a self-redirect, the first Source still preparing: in a
 * suite of its own (parity-go-back-preparing.mjs), since it waits out a player's 60 s window.
 */
export const goBackPreparingScenarios = [
  {
    // The switch leaves the first Source preparing (59 s import); the next one is still preparing when the request's
    // 55 s are up, so the request self-redirects to it. It fails in the next request (first byte 400 at about 57 s).
    // The first is still preparing: the play goes back to it, as it does when the next Source fails within the
    // first request, and plays it once it is ready, instead of the failure video.
    id: 'after-the-25-s-switch-a-next-source-failing-after-a-self-redirect-goes-back-to-the-first',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'backrd-a' }, { tag: 'backrd-b', kind: 'first-byte-400' }]);
      w.backend.slowImports('backrd-a', 59000);
      w.backend.slowImports('backrd-b', 30000);
      try {
        await withSettings(w, { whenToResolve: 'on-tile-selection' }, () => withPrepareTimeout(w, 90, async () => {
          const streams = await w.list('movie', id);
          const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
          const asked = Date.now();
          const { result: r, lines } = await withLogs(() => play(entry.url, undefined, 100000));
          const took = Date.now() - asked;
          assert.ok(lines.some(l => l.includes('Self-redirect') && l.includes('resuming at candidate 2')),
            'the first request ran out of time while the next Source was preparing, and resumed at it');
          assert.equal(w.backend.submitsFor('backrd-b'), 1, 'the next Source was tried');
          assert.equal(r.status, 200);
          assertBytes(r.body, sources[0].media, `the first Source plays once it is ready, not the failure video (answered after ${took} ms); ${lines.filter(l => /User-pick attempt|Decoded rc=|Sending Source to AltMount|Self-redirect|Every later Source|Stream failed|All \\d+ candidate/.test(l)).join(' | ')}`);
          assert.ok(took >= 58000, `it played once the first Source was ready (${took} ms)`);
          assert.equal(w.backend.submitsFor('backrd-a'), 1, 'the first Source was prepared once: waited for, not handed over again');
        }));
      } finally {
        w.backend.slowImports('backrd-a', 0);
        w.backend.slowImports('backrd-b', 0);
      }
    },
  },
];

/**
 * The go-back after the first-Source switch across a self-redirect, the first Source ready meanwhile: in a
 * suite of its own (parity-go-back-ready.mjs), since it takes about 60 s and each suite process has 120 s.
 */
export const goBackReadyScenarios = [
  {
    // The switch leaves the first Source preparing (ready at 30 s); the next one is still preparing when the first
    // request's time is up (55 s, a self-redirect resumes at it) and fails at 60 s (AltMount's prepare timeout, 35 s).
    // Every later Source has failed and the first is ready: the play goes back to it, across the self-redirect too.
    id: 'after-the-switch-and-a-self-redirect-a-failed-next-source-goes-back-to-the-first',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'backok-a' }, { tag: 'backok-b' }]);
      w.backend.slowImports('backok-a', 30000);
      w.backend.slowImports('backok-b', 200000);
      try {
        await withSettings(w, { whenToResolve: 'on-tile-selection' }, () => withPrepareTimeout(w, 35, async () => {
          const streams = await w.list('movie', id);
          const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
          const asked = Date.now();
          const { result: r, lines } = await withLogs(() => play(entry.url, undefined, 100000));
          const took = Date.now() - asked;
          assert.ok(lines.some(l => l.includes('Self-redirect') && l.includes('resuming at candidate 2')),
            'the first request ran out of time while the next Source was preparing, and resumed at it');
          assert.equal(r.status, 200);
          assertBytes(r.body, sources[0].media, `the first Source plays, not the failure video (answered after ${took} ms); ${lines.filter(l => /User-pick attempt|Decoded rc=|Self-redirect|Every later Source|Stream failed|All \\d+ candidate/.test(l)).join(' | ')}`);
          assert.ok(took >= 59000, `it played once the next Source had failed (${took} ms)`);
          assert.equal(w.backend.submitsFor('backok-a'), 1, 'the first Source was prepared once: recalled, not handed over again');
        }));
      } finally {
        w.backend.slowImports('backok-a', 0);
        w.backend.slowImports('backok-b', 0);
      }
    },
  },
];

/**
 * A Scrambled RAR set's first articles: one missing, what the Play-time check
 * reads of them and how Unscramble reads them, played through the Play entry on the set captured
 * there (tests/fixtures/nzbs/scrambled-set-framestor.nzb: 139 parts `.10` to `.148`). They run in a suite of their own
 * (parity-scrambled-set.mjs), since the Play-time check's suite is near its 120 s.
 */
export const scrambledSetScenarios = [
  {
    // A part's first article is on no provider, so the set can never be put in order and AltMount refuses it
    // (its names `.10` up leave volumes 1-9 missing). Nothing is uploaded for it: the Walk moves on and the next Healthy
    // Source plays. A missing article is a fact about the post, so the set is dead: its title's next list
    // no longer offers it.
    id: 'a-scrambled-set-missing-a-first-article-is-not-uploaded-and-the-next-source-plays',
    async run(w) {
      const top = offerCaptured(w, 'pans-a');
      const next = healthyBelow(w, 'pans-a-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      w.news.articles.delete(top.firstIdOf('.19'));
      const { result: r } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, next.media, 'the next Healthy Source plays');
      assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
      const again = (await w.list('movie', top.id)).filter(s => !isPlayEntry(s)).map(entryTitle);
      assert.ok(!again.includes(top.item.title), 'the set is dead: its title\'s next list no longer offers it');
      assert.ok(again.includes(next.title), 'the next Source is still offered');
    },
  },
  {
    // Only a 430 says an article is missing (RFC 3977). A news server that answers a part's first article with
    // another error ('403 internal fault') failed the read: a read-error, retried once with the Walk's other checks
    // stopped, then nothing is uploaded and the set is not dead, so its title's next list still
    // offers it. Each unscramble step line names the read that failed and the server's answer.
    id: 'a-first-article-answered-with-another-error-is-a-read-error-not-a-missing-article',
    async run(w) {
      const top = offerCaptured(w, 'pans-b');
      const next = healthyBelow(w, 'pans-b-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const failing = top.firstIdOf('.19');
      w.news.body(failing, '403 internal fault');
      const savedDev = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true; // `why` is a diagnostic field: written with the dev switch on, as in development
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
        const unscrambles = stepsOf(lines).filter(s => s.step === 'unscramble' && s.title === top.item.title);
        assert.deepEqual(unscrambles.map(s => s.result), ['read-error', 'read-error'], 'a read-error, retried once');
        for (const s of unscrambles) assert.match(String(s.why), /\.19: Fake News: 403 internal fault$/, 'the step line names the failed read');
        const again = (await w.list('movie', top.id)).filter(s => !isPlayEntry(s)).map(entryTitle);
        assert.ok(again.includes(top.item.title), 'the set is not dead: its title\'s next list still offers it');
      } finally {
        w.news.body(failing, undefined);
        w.configData.devDiagnostics = savedDev;
      }
    },
  },
  {
    // The failed read named: a news server's other answers, here '502 service unavailable', fail the read as
    // '403 internal fault' does, and each unscramble step line names the part, the provider and the answer.
    id: 'a-first-article-answered-502-is-a-read-error-named-on-the-step-line',
    async run(w) {
      const top = offerCaptured(w, 'pans-502');
      const next = healthyBelow(w, 'pans-502-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const failing = top.firstIdOf('.19');
      w.news.body(failing, '502 service unavailable');
      const savedDev = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true; // `why` is a diagnostic field: written with the dev switch on, as in development
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        const unscrambles = stepsOf(lines).filter(s => s.step === 'unscramble' && s.title === top.item.title);
        assert.deepEqual(unscrambles.map(s => s.result), ['read-error', 'read-error'], 'a read-error, retried once');
        for (const s of unscrambles) assert.match(String(s.why), /\.19: Fake News: 502 service unavailable$/, 'the step line names the failed read');
      } finally {
        w.news.body(failing, undefined);
        w.configData.devDiagnostics = savedDev;
      }
    },
  },
  {
    // The failed read named: part .19's first article is asked and no answer ever comes. Unscramble's time limit
    // (15 s) ends it, and its step line, with the dev switch on, names the read still under way: the part, the provider,
    // and how long it had waited for the answer, so a reader can tell a
    // provider that stopped answering from a Codename: Kaiju-side stall.
    id: 'a-first-article-read-that-times-out-is-named-on-the-step-line',
    async run(w) {
      const top = offerCaptured(w, 'pans-hang');
      const next = healthyBelow(w, 'pans-hang-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const hanging = top.firstIdOf('.19');
      w.news.body(hanging, 'no answer');
      const savedDev = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true; // `why` is a diagnostic field: written with the dev switch on, as in development
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        const unscrambles = stepsOf(lines).filter(s => s.step === 'unscramble' && s.title === top.item.title);
        assert.deepEqual(unscrambles.map(s => s.result), ['timeout'], 'Unscramble runs out of time');
        const waited = /\.19: Fake News: no answer in (\d+) ms$/.exec(String(unscrambles[0].why));
        assert.ok(waited, `the step line names the read under way (${unscrambles[0].why})`);
        assert.ok(Number(waited[1]) > 10000, `it waited most of the time limit for that answer (${waited[1]} ms)`);
      } finally {
        w.news.body(hanging, undefined);
        w.configData.devDiagnostics = savedDev;
      }
    },
  },
  {
    // Part .19's first article answers a STAT (223) but not a BODY (430), as on a real
    // provider, where AltMount said "first article is missing" and the live STAT of every article found all. The
    // check reads no part's first article (reading them all cost every Scrambled RAR set's check up to its 15 s),
    // so it passes the set on its samples; Unscramble, which reads every part's first article to put the set in order,
    // finds .19's missing, asked twice and once more after a pause on another connection: nothing is uploaded,
    // the set is dead, and the next Healthy Source plays. With the dev switch on, the unscramble line names the read, as
    // the real play's did.
    id: 'unscramble-refuses-a-scrambled-set-whose-first-article-answers-stat-but-not-body',
    async run(w) {
      const { MISSING_ASK_AGAIN_PAUSE_MS: pause } = await w.load('archive/unscramble');
      const top = offerCaptured(w, 'pans-d');
      const next = healthyBelow(w, 'pans-d-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const failing = top.firstIdOf('.19');
      w.news.body(failing, '430 no such article');
      const savedDev = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true; // `why` is a diagnostic field: written with the dev switch on, as in development
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        const mine = stepsOf(lines).filter(s => s.title === top.item.title);
        assert.deepEqual(mine.filter(s => s.step === 'play_check').map(s => s.status), ['verified_stored'], 'the check passes it');
        const unscrambles = mine.filter(s => s.step === 'unscramble');
        assert.deepEqual(unscrambles.map(s => s.result), ['missing-article'], 'Unscramble finds the first article missing');
        assert.match(String(unscrambles[0].why), /\.19: Fake News: 430 no such article$/, 'the step line names the read');
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
        // Before calling it missing, Unscramble asked once more after its pause (MISSING_ASK_AGAIN_PAUSE_MS) on another
        // connection; that is all the time a really missing article adds: the pause, then one ask. The bound
        // leaves room for a loaded machine (four suites at once) and stays well under the 15 s time limit.
        const asks = w.news.state.asks.filter(a => a.kind === 'BODY' && a.id === failing);
        assert.equal(asks.length, 3, `asked twice back to back, then once more (${asks.length} asks)`);
        assert.equal(asks[1].conn, asks[0].conn, 'the second ask is on the same connection, back to back');
        assert.notEqual(asks[2].conn, asks[1].conn, 'the last ask is on another connection');
        const paused = asks[2].asked - asks[1].answered;
        assert.ok(paused >= pause - CLOCK_SLACK_MS, `the last ask comes after the pause (${paused} ms)`);
        const added = Date.parse(unscrambles[0].t) - asks[1].answered;
        assert.ok(added < pause + 4000, `the extra ask added ${added} ms: the pause and one ask`);
        const again = (await w.list('movie', top.id)).filter(s => !isPlayEntry(s)).map(entryTitle);
        assert.ok(!again.includes(top.item.title), 'the set is dead: its title\'s next list no longer offers it');
      } finally {
        w.news.body(failing, undefined);
        w.configData.devDiagnostics = savedDev;
      }
    },
  },
  {
    // A 430 that lasts a moment (a real case): part .133's
    // first article answered 430 twice back to back on one connection, Unscramble called it missing and dropped the
    // Source, and 45 minutes later it read intact. Here part .19's first article answers 430 on its first two asks and is
    // served after. Before calling it missing, Unscramble asks once more after a short pause
    // (MISSING_ASK_AGAIN_PAUSE_MS) on another connection: the set is put in order and plays, with no Regeneration.
    id: 'a-first-article-that-is-430-for-a-moment-is-asked-again-and-the-set-plays',
    async run(w) {
      const { MISSING_ASK_AGAIN_PAUSE_MS: pause } = await w.load('archive/unscramble');
      const top = offerCaptured(w, 'pans-moment');
      const next = healthyBelow(w, 'pans-moment-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const comesBack = top.firstIdOf('.19');
      w.news.body(comesBack, '430 no such article', 2);
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, top.item.media, 'the Scrambled RAR set plays, not the next Source');
        const mine = stepsOf(lines).filter(s => s.title === top.item.title);
        assert.deepEqual(mine.filter(s => s.step === 'unscramble').map(s => s.result), ['unscrambled'], 'Unscramble puts the set in order');
        assert.deepEqual(mine.filter(s => s.step === 'play_failed'), [], 'no Regeneration: the Source did not fail');
        assert.equal(w.backend.uploadedNzbs(next.tag).length, 0, 'the next Source is not prepared');
        const asks = w.news.state.asks.filter(a => a.kind === 'BODY' && a.id === comesBack);
        assert.equal(asks.length, 3, `asked three times (${asks.length})`);
        assert.equal(asks[1].conn, asks[0].conn, 'the second ask is on the same connection, back to back');
        assert.notEqual(asks[2].conn, asks[1].conn, 'the third ask is on another connection');
        assert.ok(asks[2].asked - asks[1].answered >= pause - CLOCK_SLACK_MS, `the third ask comes after the pause (${asks[2].asked - asks[1].answered} ms)`);
      } finally {
        w.news.body(comesBack, undefined);
      }
    },
  },
  {
    // The extra ask keeps the reader's slot (the prepare of the Source being played goes first).
    // Five Sources are walked at once and the cap is 3: the four below are grabbed late (3 s), so their checks ask for
    // connections while Unscramble reads, and their STATs are held, so a check that gets a slot keeps it. Part .19's
    // first article answers 430 on its first two asks, and its reads are held until two checks of the Sources below hold
    // their slots and the cap is full (an event, not a margin of seconds), so checks wait at the cap when the
    // reader asks it once more on another connection. The reader closes its own connection and opens the new one in the
    // same slot: no waiting check takes it, and the reader does not wait behind one.
    id: 'the-extra-ask-keeps-the-reader-s-slot-while-the-walk-s-checks-wait-at-the-cap',
    async run(w) {
      const { MISSING_ASK_AGAIN_PAUSE_MS: pause } = await w.load('archive/unscramble');
      const top = offerCaptured(w, 'pans-slot');
      const below = [10, 9, 8, 7].map((gb, i) => healthyBelow(w, `pans-slot-below${i + 1}`, gb));
      w.indexer.offer(top.id, [top.item, ...below]);
      const comesBack = top.firstIdOf('.19');
      w.news.body(comesBack, '430 no such article', 2);
      w.news.slow(comesBack, Infinity);
      w.backend.slowGrabs('pans-slot-below', 3000);
      w.news.slow('pans-slot-below', Infinity);
      const backstop = setTimeout(() => w.news.slow('pans-slot-below', 0), 40000);
      const uncap = await capConnections(w, 3);
      // The cap is full: the reader's ask of .19 waits on its connection, and two checks of the Sources below wait on
      // theirs, each holding its slot. Only then is .19 answered.
      const waitingOn = test => new Set(w.news.state.asks
        .filter(a => isWaiting(a) && test(a)).map(a => a.conn));
      const capFull = () => waitingOn(a => a.kind === 'BODY' && a.id === comesBack).size >= 1
        && waitingOn(a => a.id.startsWith('pans-slot-below')).size >= 2 && w.news.state.open >= 3;
      try {
        const { result: r, lines } = await withTuning(w, { PLAY_CANDIDATE_COUNT: 5 }, () => withLogs(async lines => {
          const playing = play((await w.list('movie', top.id))[0].url);
          playing.catch(() => {}); // awaited below; a wait that fails first leaves it unawaited
          await until(capFull, 'The cap full with .19 asked and two checks of the Sources below holding their slots');
          w.news.slow(comesBack, 0);
          const played = await playing;
          w.news.slow('pans-slot-below', 0);
          await playEntryDone(lines, top.id);
          return played;
        }));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, top.item.media, 'the Scrambled RAR set plays');
        assert.deepEqual(unscrambleResults(lines, top.item.title), ['unscrambled']);
        const asks = w.news.state.asks.filter(a => a.kind === 'BODY' && a.id === comesBack);
        assert.equal(asks.length, 3, `asked three times (${asks.length})`);
        assert.notEqual(asks[2].conn, asks[1].conn, 'the third ask is on another connection');
        // Counted in the order the news server saw its events, not by their times: the reader closes its connection
        // within a millisecond of that answer, and a tie left it out of the count.
        const at = asks[1].answeredSeq;
        const open = w.news.state.connections.filter(c => c.openedSeq < at && (c.closedSeq === undefined || c.closedSeq > at)).length;
        assert.ok(open >= 3, `the cap was reached when .19 answered 430 the second time (${open} of 3 open)`);
        const checks = w.news.state.asks.filter(a => a.id.startsWith('pans-slot-below'));
        assert.ok(checks.some(a => a.seq > at), 'a check of the Sources below waited for a slot past that answer');
        const waited = asks[2].asked - asks[1].answered;
        assert.ok(waited >= pause - CLOCK_SLACK_MS && waited < pause + 4000, `the third ask came after the pause and one connection's opening, not behind a check (${waited} ms)`);
      } finally {
        clearTimeout(backstop);
        w.news.slow('pans-slot-below', 0);
        w.news.slow(comesBack, 0);
        w.backend.slowGrabs('pans-slot-below', 0);
        w.news.body(comesBack, undefined);
        uncap();
      }
    },
  },
  ...['502 service unavailable', 'cut'].map(third => ({
    // The extra ask fails another way: part .19's first article answers 430
    // twice, then the third ask is answered 502, or its connection is cut, and 430 again after. The part ends as it did before the extra ask: missing,
    // with the two 430s' reason, so the set is dead at once and the next Healthy Source plays.
    id: `a-first-article-430-twice-then-${third.split(' ')[0]}-on-the-extra-ask-is-still-missing`,
    async run(w) {
      const tag = `pans-third-${third.split(' ')[0]}`;
      const top = offerCaptured(w, tag);
      const next = healthyBelow(w, `${tag}-next`, 10);
      w.indexer.offer(top.id, [top.item, next]);
      const failing = top.firstIdOf('.19');
      w.news.body(failing, ['430 no such article', '430 no such article', third, '430 no such article']);
      const savedDev = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true; // `why` is a diagnostic field: written with the dev switch on, as in development
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        const unscrambles = stepsOf(lines).filter(s => s.step === 'unscramble' && s.title === top.item.title);
        assert.deepEqual(unscrambles.map(s => s.result), ['missing-article'], 'missing, as after the two 430s, with no retry');
        assert.match(String(unscrambles[0].why), /\.19: Fake News: 430 no such article$/, 'the two 430s\' reason');
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
        const again = (await w.list('movie', top.id)).filter(s => !isPlayEntry(s)).map(entryTitle);
        assert.ok(!again.includes(top.item.title), 'the set is dead: its title\'s next list no longer offers it');
      } finally {
        w.news.body(failing, undefined);
        w.configData.devDiagnostics = savedDev;
      }
    },
  })),
  {
    // The other case: part .19's first article comes back with no data (222 and an empty body; AltMount's
    // "First segment has no data"). It cannot give its volume's header, so Unscramble counts it missing, as a 430: the
    // check passes the set, nothing is uploaded, and the next Healthy Source plays.
    id: 'unscramble-refuses-a-scrambled-set-whose-first-article-has-no-data',
    async run(w) {
      const top = offerCaptured(w, 'pans-e');
      const next = healthyBelow(w, 'pans-e-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const empty = top.firstIdOf('.19');
      w.news.body(empty, 'no data');
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        const mine = stepsOf(lines).filter(s => s.title === top.item.title);
        assert.deepEqual(mine.filter(s => s.step === 'play_check').map(s => s.status), ['verified_stored'], 'the check passes it');
        assert.deepEqual(mine.filter(s => s.step === 'unscramble').map(s => s.result), ['missing-article'], 'Unscramble counts it missing');
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
      } finally {
        w.news.body(empty, undefined);
      }
    },
  },
  {
    // A healthy Scrambled RAR set checks fast: the Play-time check reads no part's first
    // article but the one its header read takes (part .10's), and passes the set on its STAT samples. Unscramble, in
    // the prepare, reads each other part's first article once (the check's is remembered), puts the parts in real order,
    // and the set plays. When the check read them all itself, a check could run
    // into the reads' 15 s with fewer than half read.
    id: 'a-healthy-scrambled-set-is-checked-without-reading-its-first-articles-and-plays',
    async run(w) {
      const top = offerCaptured(w, 'pans-ok');
      w.indexer.offer(top.id, [top.item]);
      const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
      assert.equal(r.status, 200, 'The Play entry plays');
      assertBytes(r.body, top.item.media, 'the Scrambled RAR set plays');
      const uploaded = w.backend.uploadedNzbs(top.tag);
      assert.equal(uploaded.length, 1, 'one upload');
      assert.equal(w.backend.rarVolumeCheck(uploaded[0]), null, 'AltMount gets the parts renamed in real order');
      const check = stepsOf(lines).find(s => s.step === 'play_check' && s.title === top.item.title);
      assert.equal(check?.status, 'verified_stored', 'the check passes it');
      const checkedAt = Date.parse(check.t);
      const nameOf = new Map(top.set.parts.map(p => [p.firstId, p.name]));
      const bodies = w.news.state.asks.filter(a => a.kind === 'BODY' && nameOf.has(a.id));
      const byCheck = bodies.filter(a => a.asked <= checkedAt).map(a => nameOf.get(a.id));
      assert.deepEqual(byCheck, [nameOf.get(top.firstIdOf('.10'))], `the check reads one first article, the one its header read takes (${byCheck.length} read)`);
      const times = new Map();
      for (const a of bodies) times.set(a.id, (times.get(a.id) ?? 0) + 1);
      assert.equal(times.size, top.set.parts.length, `every part's first article is read (${times.size} of ${top.set.parts.length})`);
      assert.deepEqual([...new Set(times.values())], [1], 'each first article is read (BODY) once in all');
      assert.deepEqual(stepsOf(lines).filter(s => s.step === 'unscramble' && s.title === top.item.title).map(s => s.result), ['unscrambled']);
    },
  },
  {
    // A first article on no provider, after a failed read: Unscramble's read of part .19's first article loses its connection (a read-error, which
    // says nothing about the Source, retried once with the Walk's other checks stopped), and the retry finds the
    // article gone. Unscramble says missing-article: nothing is uploaded, the set is dead, the next Healthy Source plays.
    id: 'a-first-article-whose-read-fails-and-then-is-missing-is-not-uploaded',
    async run(w) {
      const top = offerCaptured(w, 'pans-f');
      const next = healthyBelow(w, 'pans-f-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const gone = top.firstIdOf('.19');
      w.news.articles.delete(gone);
      w.news.drop(gone, 1);
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        assert.equal(w.news.state.drops.filter(d => d.id === gone).length, 1, 'the first read of it lost its connection');
        const mine = stepsOf(lines).filter(s => s.title === top.item.title);
        assert.deepEqual(mine.filter(s => s.step === 'play_check').map(s => s.status), ['verified_stored'], 'the check passes it');
        assert.deepEqual(mine.filter(s => s.step === 'unscramble').map(s => s.result), ['read-error', 'missing-article'], 'a read-error, then the retry finds the article missing');
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
        const again = (await w.list('movie', top.id)).filter(s => !isPlayEntry(s)).map(entryTitle);
        assert.ok(!again.includes(top.item.title), 'the set is dead: its title\'s next list no longer offers it');
      } finally {
        w.news.drop(gone, 0);
      }
    },
  },
  {
    // A missing first article ends Unscramble's read at once: the reads still under way beside it are cut off,
    // not waited for. Waiting cost the time those reads took, and when they ran past Unscramble's time limit (15 s, or
    // the prepare's budget) the limit answered as if nothing had been found, as the check's read had answered.
    // Here part .19's first article is missing (430, after 300 ms) and the reads of the 12 parts
    // after it, taken while .19's is asked, hang for 4 s.
    id: 'a-missing-first-article-ends-unscramble-s-read-at-once',
    async run(w) {
      const top = offerCaptured(w, 'pans-g');
      const next = healthyBelow(w, 'pans-g-next', 10);
      w.indexer.offer(top.id, [top.item, next]);
      const at = top.set.parts.findIndex(p => p.name.endsWith('.19'));
      const failing = top.set.parts[at].firstId;
      const hanging = new Set(top.set.parts.slice(at + 1, at + 13).map(p => p.firstId));
      w.news.body(failing, '430 no such article');
      w.news.slow(failing, 300);
      for (const id of hanging) w.news.slow(id, 4000);
      try {
        const { result: r, lines } = await withLogs(async () => play((await w.list('movie', top.id))[0].url));
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, next.media, 'the next Healthy Source plays');
        const unscrambles = stepsOf(lines).filter(s => s.step === 'unscramble' && s.title === top.item.title);
        assert.deepEqual(unscrambles.map(s => s.result), ['missing-article'], 'Unscramble finds the first article missing');
        assert.deepEqual(w.backend.uploadedNzbs(top.tag), [], 'nothing is uploaded for the set');
        const under = w.news.state.asks.filter(a => a.kind === 'BODY' && hanging.has(a.id));
        assert.ok(under.length > 0, 'reads of the parts after .19 were under way');
        const answeredAt = Date.parse(unscrambles[0].t);
        const waited = under.filter(a => a.asked + 4000 <= answeredAt).length;
        assert.equal(waited, 0, `Unscramble answered without waiting for the ${under.length} reads under way (${waited} waited for)`);
      } finally {
        w.news.body(failing, undefined);
        w.news.slow(failing, 0);
        for (const id of hanging) w.news.slow(id, 0);
      }
    },
  },
  {
    // Unscramble keeps each of its connections from part to part. While the Walk's checks of the two Sources
    // below hold connections (their STATs hang 3 s), Unscramble's readers outnumber the slots left under the cap, and a
    // connection given back while anyone waits for one is closed (nntpConnection.ts): each part's read had opened a new
    // connection and logged in again. That made a first article over a second a read,
    // while the 7z check's tail, read on one connection kept from read to read, took a tenth of that an article. Now each
    // reader opens one connection for the whole set.
    id: 'unscramble-keeps-its-connections-from-part-to-part-while-checks-hold-slots',
    async run(w) {
      const top = offerCaptured(w, 'pans-h');
      const below = [healthyBelow(w, 'pans-h-below1', 10), healthyBelow(w, 'pans-h-below2', 9)];
      w.indexer.offer(top.id, [top.item, ...below]);
      w.news.slow('pans-h-below', 3000);
      try {
        const { result: r, lines } = await withLogs(async lines => {
          const played = await play((await w.list('movie', top.id))[0].url);
          await playEntryDone(lines, top.id);
          return played;
        });
        assert.equal(r.status, 200, 'The Play entry plays');
        assertBytes(r.body, top.item.media, 'the Scrambled RAR set plays');
        assert.deepEqual(unscrambleResults(lines, top.item.title), ['unscrambled']);
        const ofUnscramble = new Set(top.set.parts.filter(p => !p.name.endsWith('.10')).map(p => p.firstId)); // .10's: the check's header read
        const reads = w.news.state.asks.filter(a => a.kind === 'BODY' && ofUnscramble.has(a.id));
        const checks = w.news.state.asks.filter(a => a.id.startsWith('pans-h-below'));
        const whileHeld = reads.filter(a => checks.some(c => c.asked <= a.asked && (c.answered ?? Infinity) >= a.asked)).length;
        assert.ok(whileHeld >= reads.length / 2, `most of Unscramble's reads were made while a check below held its connection (${whileHeld} of ${reads.length})`);
        const cap = (await w.load('health/nntpConnection')).healthCheckConnectionCap();
        const connections = new Set(reads.map(a => a.conn)).size;
        assert.ok(connections <= cap, `Unscramble read the set's ${reads.length} first articles on ${connections} connections, at most one per reader (${cap})`);
      } finally {
        w.news.slow('pans-h-below', 0);
      }
    },
  },
  {
    // The check's samples spread over the whole set, its two-digit parts (.10 to .99, 90 of 139) too, not
    // only the three-digit names (.100 to .148).
    id: 'the-check-samples-a-scrambled-set-across-its-two-digit-parts-too',
    async run(w) {
      const top = offerCaptured(w, 'pans-c');
      w.indexer.offer(top.id, [top.item]);
      const nameOf = new Map(top.set.parts.map(p => [p.firstId, p.name]));
      // The list request's Ambush checks the set (and prepares it): its run ends before the next scenario.
      await withLogs(async lines => { await w.list('movie', top.id); await playEntryDone(lines, top.id); });
      const sampled = w.news.state.stats.filter(id => nameOf.has(id)).map(id => nameOf.get(id));
      assert.equal(sampled.length, 3, `three samples, each a part's first article (${sampled.join(', ')})`);
      assert.ok(sampled.some(name => /\.\d{2}$/.test(name)), `a two-digit part is sampled (${sampled.join(', ')})`);
    },
  },
];

/** The tile envelope a play URL carries (its `t`). */
const envelopeOf = url => JSON.parse(Buffer.from(new URL(url).searchParams.get('t'), 'base64url').toString());

/** The play URL as the player sends it after `rc` self-redirects. */
function afterRedirects(url, rc) {
  const u = new URL(url);
  u.searchParams.set('t', Buffer.from(JSON.stringify({ ...envelopeOf(url), rc })).toString('base64url'));
  return u.href;
}

/** A self-redirect: back to the same play route, its redirect count now `rc`. */
function assertSelfRedirect(r, url, rc, what) {
  assert.equal(r.status, 302, `${what}: a redirect`);
  assert.equal(new URL(r.location).pathname, new URL(url).pathname, `${what}: back to the same play route (${r.location})`);
  assert.equal(envelopeOf(r.location).rc, rc, `${what}: redirect ${rc}`);
}

/** A request after a self-redirect answers within the ExoPlayer budget (8 s), not before it. */
function assertWithinExoPlayerBudget(r) {
  assert.ok(r.at >= 7000 && r.at < 10500, `it answered after ${r.at} ms, within the 8 s ExoPlayer budget`);
}

/** Run fn with AltMount's prepare timeout (seconds) set through its env (a tuning number), then put the
 *  suite's back. */
async function withPrepareTimeout(w, sec, fn) {
  return withTuning(w, { ALTMOUNT_PREPARE_TIMEOUT: sec }, fn);
}

/** One request of a play, its redirect not followed: { status, location, at } (at: ms it took). */
async function askOnce(url, timeoutMs = 30000) {
  const asked = Date.now();
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  await res.arrayBuffer().catch(() => {});
  return { status: res.status, location: res.headers.get('location'), at: Date.now() - asked };
}

/**
 * A press of the Play entry on a title whose top four Sources come from an indexer that refuses every grab (`refuser`, one of
 * the play-time world's), then a Healthy Source of the suite's indexer. The Play entry walks one Source at a time by default.
 * With a larger candidateCount, already in-flight grabs still reach the refuser, so the bound is one request per slot.
 * The skip is logged once, the Play entry plays Healthy, and no refused Source is dead.
 */
function assertRefusingIndexerSkipped(w, refuser, prefix, candidateCount = 1, { listEntry = false } = {}) {
  // A clicked list entry walks on alone: the Ambush off, so no run of the Play entry meets the refusal first.
  const settings = listEntry ? { candidateCount, whenToResolve: 'on-tile-selection' } : { candidateCount };
  return withSettings(w, settings, () => withIndexer(w, refuser.entry, async () => {
    const id = `tt${nextImdb++}`;
    const refused = [1, 2, 3, 4].map(i => ({ tag: `${prefix}-${i}`, title: `Codename.Kaiju.PlayTime.${prefix}-${i}.2026.2160p.WEB-DL.H265-GRP`, size: (30 - i) * GB }));
    for (const s of refused) s.link = refuser.nzbLink(s.tag);
    refuser.offer(id, refused);
    const ok = { tag: `${prefix}-other-ok`, title: `Codename.Kaiju.PlayTime.${prefix}-other-ok.2026.2160p.WEB-DL.H265-GRP`, media: mediaFor(`${prefix}-other-ok`), size: 10 * GB };
    ok.link = w.backend.addMovie(ok.tag, ok.title, ok.media);
    w.indexer.offer(id, [ok]);
    const before = refuser.grabbedTags.length;
    const { result: r, lines } = await withLogs(async () => {
      const streams = await w.list('movie', id);
      assert.equal(streams.slice(1).map(entryTitle).join(' | '), [...refused, ok].map(s => s.title).join(' | '), 'the refusing indexer\'s Sources are on top');
      return play(streams[listEntry ? 1 : 0].url);
    });
    const who = listEntry ? 'the clicked list entry' : 'The Play entry';
    assert.equal(r.status, 200, `${who} plays`);
    assertBytes(r.body, ok.media, `${who} plays the Healthy Source of the other indexer`);
    assert.deepEqual(refuser.grabbedTags.slice(before), refused.slice(0, candidateCount).map(s => s.tag),
      `the refusing indexer is asked at most ${candidateCount} time${candidateCount === 1 ? '' : 's'}, once per in-flight slot`);
    const skip = new RegExp(`${refuser.entry.name}.*skipped for the rest of the Walk`);
    assert.equal(lines.filter(l => skip.test(l)).length, 1, 'the skip is logged once');
    const again = await w.list('movie', id);
    for (const s of refused) assert.ok(again.some(e => !isPlayEntry(e) && entryTitle(e) === s.title), `${s.tag} is not dead: the list still offers it`);
  }));
}

/**
 * How many times Codename: Kaiju writes its Regeneration groups file (config/regeneration-groups.json) while fn runs:
 * counts both direct fs.writeFileSync and atomic fs.renameSync (replaceFile) to that path, synced into Codename: Kaiju's
 * `import * as fs` with syncBuiltinESMExports, then puts them back.
 */
async function groupFileWrites(fn) {
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  let writes = 0;
  fs.writeFileSync = (file, ...rest) => {
    if (String(file).endsWith('/config/regeneration-groups.json')) writes++;
    return realWrite(file, ...rest);
  };
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('/config/regeneration-groups.json')) writes++;
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  try { await fn(); } finally { fs.writeFileSync = realWrite; fs.renameSync = realRename; syncBuiltinESMExports(); }
  return writes;
}

/** Run fn with this indexer added to the suite's, then put the suite's back. */
async function withIndexer(w, entry, fn) {
  const saved = w.configData.indexers;
  w.configData.indexers = [...saved, entry];
  try { return await fn(); } finally { w.configData.indexers = saved; }
}

/**
 * A Scrambled RAR set of 12 parts for a new movie title, its first articles on the news server; to offer on top of
 * the list. `dropAt` names one part's first article (one the Play-time check doesn't read) for `news.drop`.
 */
function offerScrambled(w, tag) {
  const id = `tt${nextImdb++}`;
  const title = `Codename.Kaiju.PlayTime.${tag}.2026.2160p.WEB-DL.H265-GRP`;
  const media = mediaFor(tag);
  const set = scrambledRarSet({ base: `${tag}0a1b2c3d4e5f`, parts: 12, startAt: 10, tag });
  for (const [articleId, bytes] of set.articles) w.news.articles.set(articleId, bytes);
  const link = w.backend.addScrambled(tag, title, media, set);
  return { id, tag, dropAt: `${tag}-v7-s1@`, item: { tag, title, media, link, size: 20 * GB } };
}

/**
 * The Scrambled RAR set captured from a real one (139 parts `.10` to `.148`, the
 * header read from `.10`), for a new movie title, every article on the news server; to offer on top of the list.
 * `firstIdOf(suffix)`: the first article of the part whose name ends so (`.19`).
 */
function offerCaptured(w, tag) {
  const id = `tt${nextImdb++}`;
  const title = `Codename.Kaiju.PlayTime.${tag}.2026.2160p.WEB-DL.H265-GRP`;
  const media = mediaFor(tag);
  const set = capturedScrambledSet(w.nzbFixture('scrambled-set-framestor.nzb'), { tag });
  for (const [articleId, bytes] of set.articles) w.news.articles.set(articleId, bytes);
  const link = w.backend.addScrambled(tag, title, media, set);
  const firstIdOf = suffix => set.parts.find(p => p.name.endsWith(suffix)).firstId;
  return { id, tag, set, firstIdOf, item: { tag, title, media, link, size: 20 * GB } };
}

/** A Healthy Source to offer below, `sizeGb` big. */
function healthyBelow(w, tag, sizeGb) {
  const title = `Codename.Kaiju.PlayTime.${tag}.2026.2160p.WEB-DL.H265-GRP`;
  const media = mediaFor(tag);
  return { tag, title, media, link: w.backend.addMovie(tag, title, media), size: sizeGb * GB };
}

/** The `unscramble` step lines' results for a Source, in order. */
function unscrambleResults(lines, title) {
  return stepsOf(lines)
    .filter(s => s.step === 'unscramble' && s.title === title).map(s => s.result);
}

/**
 * One Walk over gone Sources: 30 grabs reached the indexer, the top 30 of the list, none twice, never more than
 * 3 under way at once (a failed grab replaced once), and one log line saying the Walk stopped at 30.
 */
function assertWalkStoppedAt30(w, lines, prefix, tags) {
  const grabs = w.backend.grabs.filter(g => g.tag.startsWith(prefix));
  const grabbed = grabs.map(g => g.tag);
  assert.equal(new Set(grabbed).size, grabbed.length, `no Source grabbed twice (${grabbed.length} grabs of ${new Set(grabbed).size} Sources)`);
  const most = mostAtOnce(grabs.map(g => ({ from: g.asked, to: g.answered ?? Infinity })));
  assert.ok(most <= 3, `at most 3 grabs under way at once, a failed grab replaced once (${most} at once)`);
  assert.equal(grabbed.length, 30, 'the Walk stops after 30 grabs');
  assert.deepEqual([...grabbed].sort(), tags.slice(0, 30).sort(), 'the top 30 of the list');
  const said = lines.filter(l => /Walk stopped: 30 grabs/.test(l));
  assert.equal(said.length, 1, `one log line says the Walk stopped (${said.length})`);
}

const REMUX = 'UHD.BluRay.2160p.REMUX.DV.HDR.TrueHD.7.1.Atmos-GRP';
const ENCODE = 'UHD.BluRay.2160p.DV.HDR.TrueHD.7.1.Atmos.x265-GRP';

/** Gemini's six things: pairs alike but for one thing (a size apart by 1 GB, where the sort needs it to put
 *  `top` first, is within Gemini's three quarters). HDR and sound are one of the six, with a pair each. */
const noGeminiPairs = [
  { what: 'in-a-lower-resolution', top: { release: '2160p.WEB-DL.H265-GRP', gb: 20 }, below: { release: '1080p.WEB-DL.H265-GRP', gb: 20 } },
  { what: 'from-a-lesser-source', top: { release: REMUX, gb: 20 }, below: { release: ENCODE, gb: 20 } },
  { what: 'with-lesser-hdr', top: { release: '2160p.WEB-DL.DV.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.HDR.H265-GRP', gb: 20 } },
  { what: 'with-lesser-sound', top: { release: '2160p.WEB-DL.DDP5.1.Atmos.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.DDP5.1.H265-GRP', gb: 20 } },
  { what: 'of-another-cut', top: { release: 'EXTENDED.2160p.WEB-DL.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.H265-GRP', gb: 19 } },
  { what: 'in-a-foreign-dub', top: { release: '2160p.WEB-DL.H265-GRP', gb: 20 }, below: { release: 'GERMAN.DL.2160p.WEB-DL.H265-GRP', gb: 19 } },
  { what: 'under-three-quarters-the-size', top: { release: '2160p.WEB-DL.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.H265-GRP', gb: 14.9 } },
  // What the name does not say is never the same; a cut beside `REMASTERED`, or one the parser does not know, counts.
  { what: 'with-no-resolution-named', top: { release: 'WEB-DL.H265-GRP', gb: 20 }, below: { release: 'WEB-DL.H265-GRP', gb: 19 } },
  { what: 'with-no-source-named', top: { release: '2160p.H265-GRP', gb: 20 }, below: { release: '2160p.H265-GRP', gb: 19 } },
  { what: 'with-dolby-vision-but-no-hdr', top: { release: '2160p.WEB-DL.DV.HDR.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.DV.H265-GRP', gb: 19 } },
  { what: 'with-dolby-vision-alone-below-plain-hdr', top: { release: '2160p.WEB-DL.HDR.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.DV.H265-GRP', gb: 19 } },
  { what: 'with-dolby-vision-alone-below-no-hdr', top: { release: '2160p.WEB-DL.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.DV.H265-GRP', gb: 19 } },
  { what: 'upscaled-by-ai', top: { release: '2160p.BluRay.x265-GRP', gb: 20 }, below: { release: 'AI.UPSCALE.2160p.BluRay.x265-GRP', gb: 19 } },
  { what: 'of-another-remastered-cut', top: { release: 'EXTENDED.REMASTERED.1080p.BluRay.x264-GRP', gb: 20 }, below: { release: 'REMASTERED.1080p.BluRay.x264-GRP', gb: 19 } },
  { what: 'of-no-dc', top: { release: 'REMASTERED.DC.1080p.BluRay.x264-GRP', gb: 20 }, below: { release: 'REMASTERED.1080p.BluRay.x264-GRP', gb: 19 } },
  { what: 'of-no-final-cut', top: { release: 'Final.Cut.1080p.BluRay.x264-GRP', gb: 20 }, below: { release: '1080p.BluRay.x264-GRP', gb: 19 } },
  { what: 'in-two-other-languages', top: { release: 'iTA.ENG.1080p.WEB-DL.H264-GRP', gb: 20 }, below: { release: 'FRENCH.GERMAN.1080p.WEB-DL.H264-GRP', gb: 19 } },
  { what: 'in-languages-not-named', top: { release: 'MULTi.1080p.WEB-DL.H264-GRP', gb: 20 }, below: { release: 'MULTi.1080p.WEB-DL.H264-GRP', gb: 19 } },
  { what: 'in-the-dub-without-the-original', top: { release: 'GERMAN.DL.1080p.WEB-DL.H264-GRP', gb: 20 }, below: { release: 'GERMAN.1080p.WEB-DL.H264-GRP', gb: 19 } },
];

/** Pairs that are not alike, or not in English, and still Geminis. */
const geminiPairs = [
  { what: 'with-better-hdr-and-sound', top: { release: '2160p.WEB-DL.HDR.DDP5.1.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H265-GRP', gb: 19 } },
  { what: 'with-dolby-vision-alone-as-the-one-above', top: { release: '2160p.WEB-DL.DV.H265-GRP', gb: 20 }, below: { release: '2160p.WEB-DL.DV.H265-GRP', gb: 19 } },
  { what: 'in-the-same-foreign-language', top: { release: 'KOREAN.1080p.WEB-DL.H264-GRP', gb: 20 }, below: { release: 'KOREAN.1080p.WEB-DL.H264-GRP', gb: 19 } },
  { what: 'in-the-same-two-languages', top: { release: 'iTA.ENG.1080p.WEB-DL.H264-GRP', gb: 20 }, below: { release: 'ENG.iTA.1080p.WEB-DL.H264-GRP', gb: 19 } },
  { what: 'of-the-same-cut-in-other-words', top: { release: 'EXTENDED.CUT.1080p.BluRay.x264-GRP', gb: 20 }, below: { release: 'EXTENDED.1080p.BluRay.x264-GRP', gb: 19 } },
];

/** A press with the top Source's NZB stuck and those below it ready: AltMount gets none of them, and the top one plays
 *  once its NZB comes. */
async function assertWaits(w, type, id, [top, ...below]) {
  const go = w.backend.stallGrabs(top.tag);
  try {
    await withLogs(async lines => {
      const streams = await w.list(type, id);
      // The list goes out on the first sure Source of any search: what the indexer's other searches find is on the next one.
      const all = [top, ...below].map(s => s.title);
      const titles = list => list.filter(s => !isPlayEntry(s)).map(entryTitle);
      let order = titles(streams);
      if (order.length < all.length) {
        await until(() => lines.some(l => l.includes(`Late answer for ${type} ${id.split(':')[0]}:`)), 'the rest of the searches');
        order = titles(await w.list(type, id));
      }
      assert.deepEqual(order, all, 'the stuck one is listed first');
      const pressed = play(streams[0].url);
      await until(() => below.every(b => stepsOf(lines).some(s => s.step === 'play_check' && s.title === b.title && s.ok)), 'the lower Sources found healthy');
      await new Promise(r => setTimeout(r, 500)); // a hand-over comes within milliseconds of the check
      assert.deepEqual(below.map(b => w.backend.submitsFor(b.tag)), below.map(() => 0), 'the ready ones wait');
      go();
      assertBytes((await pressed).body, top.media, 'the better one plays');
    });
  } finally {
    go();
  }
}

/** A press with the top Source's NZB stuck: the ready one below it plays at once. */
async function assertPlaysAtOnce(w, type, id, [top, below]) {
  const go = w.backend.stallGrabs(top.tag);
  try {
    const asked = Date.now();
    const r = await play((await w.list(type, id))[0].url, undefined, 10000);
    const took = Date.now() - asked;
    assertBytes(r.body, below.media, 'the Gemini plays');
    assert.ok(took < 5000, `at once (${took} ms)`);
  } finally {
    go();
  }
}

/** Offer, for S01E02 of a new show of 10 episodes, a single episode of 8 GB on top, then a season pack of `packGb`.
 *  `byId`: the indexer returns the pack to the ID search, so nothing worked out its size per episode. `remade`: TVDB
 *  (withTvdb) knows another show of its name, so the pack, which names no year, may be that one's and is listed last. */
function offerEpisodeThenPack(w, word, packGb, { byId = false, remade = false } = {}) {
  const show = `tt${nextImdb++}`, name = `Codename Kaiju Twin ${word}`;
  const numbers = [...Array(10).keys()].map(i => i + 1);
  w.cinemeta.addShow(show, { name, year: '2026', episodes: numbers.map(episode => ({ season: 1, episode })) });
  if (remade) {
    w.tvdb.addShow(show, name, numbers.map(episode => ({ season: 1, episode, aired: `2026-06-${String(episode).padStart(2, '0')}` })));
    w.tvdb.addNamesake(name, '1994');
  }
  const named = (s, tag) => ({ tag: `twin-${word}-${tag}`, title: `Codename.Kaiju.Twin.${word}.${s}.2160p.WEB-DL.H265-GRP` });
  const single = { ...named(remade ? '2026.S01E02' : 'S01E02', 'single'), size: 8 * GB, media: mediaFor(`twin-${word}-single`) };
  single.link = w.backend.addSeries(single.tag, single.title, [{ season: 1, episode: 2, media: single.media }]);
  const episodes = numbers.map(episode => ({ season: 1, episode, media: mediaFor(`twin-${word}-e${episode}`) }));
  const pack = { ...named('S01', 'pack'), size: packGb * GB, media: episodes[1].media };
  pack.link = w.backend.addSeries(pack.tag, pack.title, episodes);
  w.indexer.offer(show, byId ? [single, pack] : [single]);
  if (!byId) w.indexer.offerByName(`${name} S01`, [pack]);
  return { id: `${show}:1:2`, single, pack };
}

/**
 * An NZB that stops coming (Gemini), in their own suite (parity-stuck-nzb.mjs): they wait out the
 * Hunt's 15 s and the NZB's 30 s. Each stalls the top Source's NZB halfway through its body (`stallGrabs`).
 */
export const stuckNzbScenarios = [
  {
    // With nothing else ready an NZB has 30 s, its body too. Then its indexer has failed, not the Source: the
    // press shows the failure video, and the next one plays the Source.
    id: 'an-nzb-that-stops-halfway-is-given-up-at-30-s-and-its-source-kept',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'stuck-only' }]);
      const release = w.backend.stallGrabs('stuck-only');
      try {
        const asked = Date.now();
        assertFailureVideo(await play((await w.list('movie', id))[0].url, undefined, 50000));
        const took = Date.now() - asked;
        assert.ok(took >= 29500 && took < 36000, `the NZB was given up after ${took} ms, at 30 s`);
      } finally {
        release();
      }
      const again = await w.list('movie', id);
      assert.ok(again.some(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title), 'the Source is not marked dead');
      assertBytes((await play(again[0].url)).body, sources[0].media, 'the next press plays it');
    },
  },
  {
    // The Source below is the Gemini of the stuck one, at exactly three quarters of its size: it plays without waiting.
    id: 'a-ready-gemini-of-a-stuck-source-plays-at-once',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'gemini-stuck', release: REMUX, gb: 60 }, { tag: 'gemini-ready', release: REMUX, gb: 45 }]);
      await assertPlaysAtOnce(w, 'movie', id, sources);
    },
  },
  // Tags that say nothing: they are in the release names the rules read.
  ...geminiPairs.map(({ what, top, below }, i) => ({
    id: `a-ready-gemini-${what}-plays-at-once`,
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: `alike${i}a`, ...top }, { tag: `alike${i}b`, ...below }]);
      await assertPlaysAtOnce(w, 'movie', id, sources);
    },
  })),
  ...noGeminiPairs.map(({ what, top, below }, i) => ({
    id: `a-ready-source-${what}-is-no-gemini-and-waits`,
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: `apart${i}a`, ...top }, { tag: `apart${i}b`, ...below }]);
      await assertWaits(w, 'movie', id, sources);
    },
  })),
  {
    // A season pack by its size per episode: 40 GB for 10 episodes is 4 GB, half the 8 GB single episode above it.
    id: 'a-ready-season-pack-with-smaller-episodes-is-no-gemini-and-waits',
    async run(w) {
      const { id, single, pack } = offerEpisodeThenPack(w, 'Small', 40);
      await assertWaits(w, 'series', id, [single, pack]);
    },
  },
  {
    // ... and 80 GB for 10 episodes is 8 GB, the single episode's size: its Gemini.
    id: 'a-ready-season-pack-with-episodes-as-big-plays-at-once',
    async run(w) {
      const { id, single, pack } = offerEpisodeThenPack(w, 'Same', 80);
      await assertPlaysAtOnce(w, 'series', id, [single, pack]);
    },
  },
  {
    // A pack of 7 GB whose size per episode nobody worked out: 7 GB is no episode's size, so no Gemini of the 8 GB one.
    id: 'a-ready-season-pack-whose-size-per-episode-is-not-known-is-no-gemini-and-waits',
    async run(w) {
      const { id, single, pack } = offerEpisodeThenPack(w, 'Whole', 7, { byId: true });
      await assertWaits(w, 'series', id, [single, pack]);
    },
  },
  {
    // A remade show's pack with no year in its name may be the other version's (the remake filter lists it last): it
    // waits as a maybe does, though its episodes are as big.
    id: 'a-remade-shows-yearless-pack-is-no-gemini-and-waits',
    run: w => withTvdb(w, async () => {
      const { id, single, pack } = offerEpisodeThenPack(w, 'Remade', 80, { remade: true });
      await assertWaits(w, 'series', id, [single, pack]);
    }),
  },
  {
    // The third is the stuck one's Gemini, but not the ready second's (another cut): it does not pass the second.
    id: 'a-gemini-of-the-stuck-source-does-not-pass-a-ready-one-it-is-no-gemini-of',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'pass-top', gb: 20 }, { tag: 'pass-cut', release: 'EXTENDED.2160p.WEB-DL.H265-GRP', gb: 19 }, { tag: 'pass-third', gb: 18 }]);
      await assertWaits(w, 'movie', id, sources);
    },
  },
  {
    // Sure before maybe stays: a maybe (`CE` before the year, as in play-entry-tries-a-sure-source-before-a-maybe) like
    // the stuck sure Source in all else is not its Gemini.
    id: 'a-ready-maybe-is-no-sure-sources-gemini-and-waits',
    async run(w) {
      const id = `tt${nextImdb++}`;
      w.cinemeta.add(id, { name: 'Codename Kaiju PlayTime Twin', year: '2026' });
      const source = (tag, title, size) => ({ tag, title, media: mediaFor(tag), size, link: w.backend.addMovie(tag, title, mediaFor(tag), { file: `${tag}.mkv` }) });
      const sources = [
        source('twin-sure', 'Codename.Kaiju.PlayTime.Twin.2026.2160p.WEB-DL.H265-GRP', 20 * GB),
        source('twin-maybe', 'Codename.Kaiju.PlayTime.Twin.CE.2026.2160p.WEB-DL.H265-GRP', 19 * GB),
      ];
      w.indexer.offer(id, sources);
      await assertWaits(w, 'movie', id, sources);
    },
  },
  {
    // A worse one (a re-encode below a Remux) waits 15 s from when the better one's NZB was asked for, then plays.
    id: 'a-ready-worse-source-plays-once-the-stuck-nzb-above-it-is-15-s-old',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'worse15-top', release: REMUX, gb: 60 }, { tag: 'worse15-below', release: ENCODE, gb: 50 }]);
      const go = w.backend.stallGrabs('worse15-top');
      try {
        const streams = await w.list('movie', id);
        const r = await play(streams[0].url);
        const took = Date.now() - w.backend.grabs.find(g => g.tag === 'worse15-top').asked;
        assertBytes(r.body, sources[1].media, 'the worse Source plays');
        assert.ok(took >= 14900 && took < 18000, `${took} ms after the better one's NZB was asked for, from 15 s on`);
      } finally {
        go();
      }
    },
  },
  {
    // The better one's NZB comes in time: it plays.
    id: 'a-slow-nzb-that-arrives-at-12-s-plays-before-the-ready-worse-source',
    async run(w) {
      const { id, sources } = offerMovie(w, [{ tag: 'worse12-top', release: REMUX, gb: 60 }, { tag: 'worse12-below', release: ENCODE, gb: 50 }]);
      const go = w.backend.stallGrabs('worse12-top');
      const timer = setTimeout(go, 12000);
      try {
        const r = await play((await w.list('movie', id))[0].url);
        assertBytes(r.body, sources[0].media, 'the better Source plays');
        assert.equal(w.backend.submitsFor('worse12-below'), 0, 'AltMount never got the worse one');
      } finally {
        clearTimeout(timer);
        go();
      }
    },
  },
];

/** The prepare wait the Play entry last gave AltMount, in seconds as AltMount was sent it (its upload's `timeout`: the
 *  smaller of the prepare cap and the wait time left). */
const lastPrepareWait = w => w.backend.submitFields.at(-1)?.timeout;

/** Play a new film's Play entry (one healthy Source tagged `tag`) and return the prepare wait AltMount was sent. */
async function filmPrepareWait(w, tag) {
  const { id, sources } = offerMovie(w, [{ tag }]);
  const r = await play((await w.list('movie', id))[0].url);
  assertBytes(r.body, sources[0].media, 'The Play entry plays the film');
  return lastPrepareWait(w);
}

/** Play a new show's S01E02 through the Play entry (one single-episode Source) and return the prepare wait. */
async function episodePrepareWait(w, tag) {
  const { id, sources } = offerEpisode(w, [{ tag }]);
  const r = await play((await w.list('series', id))[0].url);
  assertBytes(r.body, sources[0].media, 'The Play entry plays the episode');
  return lastPrepareWait(w);
}

/** Play a new show's S01E02 through the Play entry from a season pack, found as a season pack (by the show's Cinemeta
 *  name and season: `<name> S01`), and return the prepare wait. `word` names the show. */
async function seasonPackPrepareWait(w, tag, word) {
  const show = `tt${nextImdb++}`, name = `Codename Kaiju Tune ${word}`;
  w.cinemeta.addShow(show, { name, year: '2026', episodes: [1, 2, 3].map(episode => ({ season: 1, episode })) });
  const episodes = [1, 2, 3].map(episode => ({ season: 1, episode, media: mediaFor(`${tag}-e${episode}`) }));
  const title = `Codename.Kaiju.Tune.${word}.S01.2160p.WEB-DL.H265-GRP`;
  w.indexer.offerByName(`${name} S01`, [{ title, link: w.backend.addSeries(tag, title, episodes), size: 30 * GB }]);
  const r = await play((await w.list('series', `${show}:1:2`))[0].url);
  assertBytes(r.body, episodes[1].media, 'The Play entry plays the episode from the season pack');
  return lastPrepareWait(w);
}

/**
 * The tuning numbers follow the dev switch, one scenario per number, each through
 * the code that uses it, in its own suite (dev-switch-tuning.mjs). The world's dev switch is off, as in a Version; with
 * it off a number set by env gives its default, and with it on (withTuning, as development has it) it works as before.
 * The Sources checked at once and the startup line are proved there too, on Codename: Kaiju started as on a real computer.
 */
export const tuningScenarios = [
  {
    id: 'the-film-prepare-wait-follows-the-dev-switch',
    async run(w) {
      const off = await withEnv({ PLAY_MOVIES_TIMEOUT: 7 }, () => filmPrepareWait(w, 'tune-film-off'));
      assert.equal(off, '30', 'switch off: the film wait is its default, 30 s');
      const on = await withTuning(w, { PLAY_MOVIES_TIMEOUT: 7 }, () => filmPrepareWait(w, 'tune-film-on'));
      assert.equal(on, '7', 'switch on: the film wait the env sets');
    },
  },
  {
    id: 'the-episode-prepare-wait-follows-the-dev-switch',
    async run(w) {
      const off = await withEnv({ PLAY_TV_TIMEOUT: 7 }, () => episodePrepareWait(w, 'tune-ep-off'));
      assert.equal(off, '15', 'switch off: the episode wait is its default, 15 s');
      const on = await withTuning(w, { PLAY_TV_TIMEOUT: 7 }, () => episodePrepareWait(w, 'tune-ep-on'));
      assert.equal(on, '7', 'switch on: the episode wait the env sets');
    },
  },
  {
    id: 'the-season-pack-prepare-wait-follows-the-dev-switch',
    async run(w) {
      const off = await withEnv({ PLAY_SEASON_PACK_TIMEOUT: 7 }, () => seasonPackPrepareWait(w, 'tune-pack-off', 'Off'));
      assert.equal(off, '30', 'switch off: the season pack wait is its default, 30 s');
      const on = await withTuning(w, { PLAY_SEASON_PACK_TIMEOUT: 7 }, () => seasonPackPrepareWait(w, 'tune-pack-on', 'On'));
      assert.equal(on, '7', 'switch on: the season pack wait the env sets');
    },
  },
  {
    // The cap is the ceiling of the film's 30 s wait: 5 s with the switch on, its default (300 s) with it off.
    id: 'the-altmount-prepare-cap-follows-the-dev-switch',
    async run(w) {
      const off = await withEnv({ ALTMOUNT_PREPARE_TIMEOUT: 5 }, () => filmPrepareWait(w, 'tune-cap-off'));
      assert.equal(off, '30', 'switch off: the cap is its default (300 s), so the film wait (30 s) applies');
      const on = await withTuning(w, { ALTMOUNT_PREPARE_TIMEOUT: 5 }, () => filmPrepareWait(w, 'tune-cap-on'));
      assert.equal(on, '5', 'switch on: the cap the env sets');
    },
  },
  {
    // The env override of when the Play entry begins: with the switch off the saved setting applies (the Ambush by
    // default: a list request checks the top Source before any press), whatever the env says.
    id: 'when-the-play-entry-begins-follows-the-dev-switch-and-the-saved-setting-applies',
    async run(w) {
      const headStart = async tag => {
        const { id } = offerMovie(w, [{ tag }]);
        await w.list('movie', id);
        await new Promise(r => setTimeout(r, 1500));
        return checked(w, tag) > 0;
      };
      assert.equal(await withEnv({ PLAY_WHEN_TO_RESOLVE: 'on-tile-selection' }, () => headStart('tune-begin-off')), true,
        'switch off: the env is ignored, the saved setting (the Ambush) checks the top Source at the list');
      assert.equal(await withTuning(w, { PLAY_WHEN_TO_RESOLVE: 'on-tile-selection' }, () => headStart('tune-begin-on')), false,
        'switch on: the env holds the Play entry back until a press');
      assert.equal(await withSettings(w, { whenToResolve: 'on-tile-selection' }, () =>
        withEnv({ PLAY_WHEN_TO_RESOLVE: 'on-results' }, () => headStart('tune-begin-saved'))), false,
      'switch off: the saved setting (no Ambush) applies, not the env');
    },
  },
  {
    // The switch to the next Source (25 s by default): a clicked list entry still loading after it gets the next Source
    // prepared beside it. Its first Source takes 4 s; the env sets the switch to 1 s. No Ambush, so only the list
    // entry prepares.
    id: 'the-switch-to-the-next-source-follows-the-dev-switch',
    run: w => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () => {
      const clicked = async (tag, env, wrap) => {
        const { id, sources } = offerMovie(w, [{ tag: `${tag}-a` }, { tag: `${tag}-b` }]);
        w.backend.slowImports(`${tag}-a`, 4000);
        try {
          return await wrap(env, async () => {
            const streams = await w.list('movie', id);
            const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
            const r = await play(entry.url, undefined, 20000);
            return sources.findIndex(src => r.body.equals(src.media));
          });
        } finally {
          w.backend.slowImports(`${tag}-a`, 0);
        }
      };
      const env = { PLAY_FIRST_SOURCE_SWITCH_MS: 1000 };
      assert.equal(await clicked('tune-switch-off', env, withEnv), 0, 'switch off: the 25 s switch, so the clicked Source plays after 4 s');
      assert.equal(await clicked('tune-switch-on', env, (e, fn) => withTuning(w, e, fn)), 1, 'switch on: after 1 s the next Source is prepared, and plays first');
    }),
  },
  {
    // The reconnect limit of a play (30 by default): the Source's stream breaks three times, the last two with no film
    // between them (only those count); the env sets the limit to 1.
    // STREAM_MAX_RECONNECTS, its older name, follows the switch the same way.
    id: 'the-reconnect-limit-follows-the-dev-switch',
    async run(w) {
      const played = async (tag, env, wrap) => {
        const { id, sources } = offerMovie(w, [{ tag, kind: 'mid-stream-drops', drops: 3 }]);
        return wrap(env, async () => {
          const r = await play((await w.list('movie', id))[0].url).catch(e => e);
          return r instanceof Error ? 'broken' : r.body.equals(sources[0].media) ? 'whole' : 'broken';
        });
      };
      const tuned = (e, fn) => withTuning(w, e, fn);
      for (const [i, name] of ['PLAY_STREAM_MAX_RECONNECTS', 'STREAM_MAX_RECONNECTS'].entries()) {
        const env = { [name]: 1 };
        assert.equal(await played(`tune-rc-off${i}`, env, withEnv), 'whole', `switch off: ${name} is ignored, Codename: Kaiju reconnects past three breaks`);
        assert.equal(await played(`tune-rc-on${i}`, env, tuned), 'broken', `switch on: ${name}=1, the play ends at the third break (the second with no film since the one before)`);
      }
    },
  },
];

/**
 * How many Sources the Play entry checks at once (its seam, dev-switch-tuning.mjs): a new film's list of seven dead
 * Sources and a healthy one, each check held 150 ms, played through the Play entry. Returns the most whose checks were
 * under way together, as the fake news server saw them.
 */
export async function sourcesCheckedAtOnce(w) {
  const tags = [...Array(7).keys()].map(i => `atonce-dead-${i + 1}`).concat(['atonce-ok-8']);
  const { id, sources } = offerMovie(w, tags.map(tag => ({ tag, kind: tag === 'atonce-ok-8' ? 'healthy' : 'dead' })));
  w.news.slow('atonce-', 150);
  try {
    const streams = await w.list('movie', id);
    const r = await play(streams[0].url);
    assert.equal(r.status, 200, 'The Play entry plays');
    assertBytes(r.body, sources[7].media, 'The Play entry plays the healthy Source');
    return mostAtOnce(checkTimes(w.news, tags));
  } finally {
    w.news.slow('atonce-', 0);
  }
}

/** Run these play-time scenarios (all of playTimeScenarios unless told). Returns per-scenario results. */
/**
 * The "playing" file: Codename: Kaiju keeps config/playing while any play's video is being sent, renewed
 * about every half minute, and removes it when the last play ends; the Installer's helper keeps the computer awake while
 * it is fresh. The video is held open by fake AltMount (holdStreams), as a player reading a film as it plays holds it.
 */
const playingFile = w => `${w.root}/config/playing`;
/** Start a play of a new title's list entry whose video fake AltMount holds open; returns { sources, response, release }. */
async function startHeldPlay(w, tag) {
  const { id, sources } = offerMovie(w, [{ tag }]);
  const release = w.backend.holdStreams(tag);
  const streams = await w.list('movie', id);
  const entry = streams.find(s => !isPlayEntry(s) && entryTitle(s) === sources[0].title);
  const response = await fetch(entry.url, { signal: AbortSignal.timeout(90_000) });
  assert.equal(response.status, 200, 'the video is being sent');
  return { sources, response, release };
}
/** Wait until test() holds, or fail after `ms` naming what. */
async function within(ms, test, what) {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`${what} not within ${ms} ms`);
    await new Promise(r => setTimeout(r, 25));
  }
}

export const playingFileScenarios = [
  {
    id: 'during-a-play-the-playing-file-is-there-and-renewed-about-every-half-minute-and-after-it-it-is-gone',
    async run(w) {
      assert.equal(fs.existsSync(playingFile(w)), false, 'no file before any play');
      const { sources, response, release } = await startHeldPlay(w, 'playing-a');
      try {
        await within(2000, () => fs.existsSync(playingFile(w)), 'the playing file while the video is sent');
        const first = fs.statSync(playingFile(w)).mtimeMs;
        assert.ok(Math.abs(Date.now() - first) < 5000, 'it is dated now');
        await within(40_000, () => fs.existsSync(playingFile(w)) && fs.statSync(playingFile(w)).mtimeMs >= first + 25_000,
          'the playing file renewed about half a minute later');
        const renewed = fs.statSync(playingFile(w)).mtimeMs;
        assert.ok(renewed - first < 35_000, `renewed ${renewed - first} ms after it was written`);
      } finally {
        release();
      }
      assertBytes(Buffer.from(await response.arrayBuffer()), sources[0].media, 'the whole video was sent');
      await within(2000, () => !fs.existsSync(playingFile(w)), 'the playing file gone after the play');
    },
  },
  {
    id: 'with-two-plays-open-the-playing-file-stays-until-the-last-one-ends',
    async run(w) {
      const one = await startHeldPlay(w, 'playing-b');
      const two = await startHeldPlay(w, 'playing-c');
      await within(2000, () => fs.existsSync(playingFile(w)), 'the playing file while two videos are sent');
      one.release();
      await one.response.arrayBuffer();
      await new Promise(r => setTimeout(r, 300));
      assert.ok(fs.existsSync(playingFile(w)), 'still there while the second video is sent');
      two.release();
      await two.response.arrayBuffer();
      await within(2000, () => !fs.existsSync(playingFile(w)), 'the playing file gone after the last play');
    },
  },
  {
    id: 'a-player-that-hangs-up-mid-video-ends-its-play',
    async run(w) {
      const { response, release } = await startHeldPlay(w, 'playing-d');
      try {
        await within(2000, () => fs.existsSync(playingFile(w)), 'the playing file while the video is sent');
        await response.body.cancel();
        await within(5000, () => !fs.existsSync(playingFile(w)), 'the playing file gone once the player hung up');
      } finally {
        release();
      }
    },
  },
];

export async function runPlayTimeParity(w, scenarios = playTimeScenarios) {
  const results = [];
  for (const s of scenarios) {
    const before = w.backend.requests.length;
    const start = Date.now();
    try {
      const out = await s.run(w);
      // A scenario's captured log lines (`capture`) ride in its result.
      results.push({ id: s.id, status: 'pass', ms: Date.now() - start, ...(out?.capture ? { capture: out.capture } : {}) });
    } catch (e) {
      results.push({ id: s.id, status: 'fail', ms: Date.now() - start, error: String(e?.stack || e), requests: w.backend.requests.slice(before).slice(-15) });
    }
  }
  return results;
}
