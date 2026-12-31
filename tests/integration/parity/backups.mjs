// The backup indexers' suites (backup-indexers.mjs; backup-on-failure.mjs): films offered on the play-time
// world's two indexers, the first one the suite's and the second one (`Second`) switched to a backup or not.
import assert from 'node:assert/strict';

const GB = 1024 ** 3;
export const mediaFor = tag => Buffer.from(`Codename: Kaiju backup indexer bytes for ${tag}: 0123456789abcdefghijklmnopqrstuvwxyz`);
export const isPlayEntry = s => String(s.url).includes('/play/stream/play-entry');
export const entryTitle = s => JSON.parse(Buffer.from(new URL(s.url).searchParams.get('t'), 'base64url').toString()).title;

/** The list's entries' release names, sorted. */
export const listed = streams => streams.filter(s => !isPlayEntry(s)).map(entryTitle).sort();

/**
 * Films numbered from `firstImdb` on. offerFilm(w, name, firstSpecs, backupSpecs): a new film `Codename Kaiju Backup <name>`
 * (2026), its Sources on the suite's indexer (`first`) and on the second one (`backup`). Each spec: { tag, dead? }; a
 * tag ending in `-CE` makes a maybe (`CE` between the name and the year), any other a sure Source; `dead`: its articles
 * are missing, so its Health check blocks it. Sizes go down in the order given, the first indexer's
 * first, each too small to be the Gemini of the one above. Returns
 * { id, first: [...], backup: [...] }, each { tag, title, media, link, size }.
 */
export function filmOffers(firstImdb) {
  let nextImdb = firstImdb;
  return function offerFilm(w, name, firstSpecs, backupSpecs) {
    const id = `tt${nextImdb++}`;
    w.cinemeta.add(id, { name: `Codename Kaiju Backup ${name}`, year: '2026' });
    let i = 0;
    const make = spec => {
      const group = spec.tag.endsWith('-CE') ? `${name}-CE` : name;
      const title = `Codename.Kaiju.Backup.${group}.2026.2160p.WEB-DL.H265-${spec.tag.replace(/-/g, '')}`;
      const media = mediaFor(spec.tag);
      return { tag: spec.tag, title, media, link: w.backend.addMovie(spec.tag, title, media, { dead: spec.dead === true }), size: Math.round(20 * 0.7 ** i++ * GB) };
    };
    const first = firstSpecs.map(make), backup = backupSpecs.map(make);
    w.indexer.offer(id, first);
    w.second.offer(id, backup);
    return { id, first, backup };
  };
}

/** Run fn with these indexers in the settings in place of the suite's ('Parity' first, the second one after it), then
 *  put the suite's back. Each: { entry, backup? }. */
export async function withIndexers(w, list, fn) {
  const saved = w.configData.indexers;
  w.configData.indexers = list.map(({ entry, backup }) => (backup === undefined ? entry : { ...entry, backup }));
  await w.noneRests(); // one that refused in the scenario before
  try { return await fn(); } finally { w.configData.indexers = saved; }
}

/** The suite's own indexer's entry. */
export const parity = w => w.configData.indexers[0];

/** Run fn with the dev switch on and Codename: Kaiju's lines caught. Returns { result, steps (the step lines), lines }. */
export async function caught(w, fn) {
  const lines = [], saved = { log: console.log, dev: w.configData.devDiagnostics };
  console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  w.configData.devDiagnostics = true;
  let result;
  try {
    result = await fn();
    await new Promise(r => setImmediate(r)); // the list's own step line is written one turn after the answer
    await new Promise(r => setImmediate(r));
  } finally { console.log = saved.log; w.configData.devDiagnostics = saved.dev; }
  const steps = lines.filter(l => l.includes('[KAIJU-STEP] ')).map(l => JSON.parse(l.split('[KAIJU-STEP] ')[1]));
  return { result, steps, lines };
}

/** Ask for a film's list with the dev switch on, Codename: Kaiju's lines caught. Returns { streams, steps, list (its `list`
 *  step line), searched (the second indexer's searches meanwhile) }. */
export async function listFilm(w, id) {
  const from = w.second.searches.length;
  const { result: streams, steps } = await caught(w, () => w.list('movie', id));
  const list = steps.filter(s => s.step === 'list' && s.ref === id);
  assert.equal(list.length, 1, `one list line for ${id}`);
  return { streams, steps, list: list[0], searched: w.second.searches.length - from };
}

/** Fetch a showing's link (a press of Pulse Hunt, or a list entry), following its self-redirects, and check it plays
 *  this Source's video. */
export async function plays(url, source, assertBytes, who = 'Pulse Hunt') {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(res.status, 200, `${who} plays ${source.tag}`);
  assertBytes(body, source.media, `${who} plays ${source.tag}'s video`);
}

/** Press Pulse Hunt (the list's top entry) and check it plays this Source's video. */
export async function playEntryPlays(streams, source, assertBytes) {
  assert.ok(isPlayEntry(streams[0]), 'Pulse Hunt on top');
  await plays(streams[0].url, source, assertBytes);
}
