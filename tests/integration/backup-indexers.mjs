// Backup indexers: an indexer with its Backup switch on is asked
// for a title only when the other indexers found no sure Source the list keeps (only maybes, nothing, an error or
// "limit reached"). Tested through the one seam, the stream list for a title in the play-time world
// (parity/play-time-world.mjs), and the Play entry pressed on it; the fake indexers record what they were asked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { assertBytes } from './parity/bytes.mjs';
import { filmOffers, withIndexers, parity, listFilm, listed, playEntryPlays as pressPlays } from './parity/backups.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-BACKUP-INDEXERS-001', backend: 'altmount', boundaries: PLAY_TIME_BOUNDARIES };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

const offerFilm = filmOffers(4480001);

/** A search refused as an indexer at its daily limit refuses it: a Newznab error reply (code 500, "Request limit
 *  reached"), as a real indexer's are. */
const LIMIT_REACHED = { status: 200, body: '<?xml version="1.0" encoding="UTF-8"?>\n<error code="500" description="Request limit reached"/>' };

/** The backup's sure Source is asked for, listed and played when the first indexer finds no sure one. `firstSpecs`:
 *  what the first indexer offers; `refusal`: how it answers every search instead. Returns what the list said. */
async function backupAskedAndPlays(w, name, firstSpecs, { refusal, why }) {
  const { id, first, backup: [sure] } = offerFilm(w, name, firstSpecs, [{ tag: `${name}-sure` }]);
  return withIndexers(w, [{ entry: parity(w) }, { entry: w.second.entry, backup: true }], async () => {
    if (refusal) w.indexer.refuseSearches(refusal);
    let seen;
    try { seen = await listFilm(w, id); } finally { w.indexer.refuseSearches(undefined); }
    assert.ok(seen.searched > 0, 'the backup was asked');
    assert.deepEqual(listed(seen.streams), [...first.map(s => s.title), sure.title].sort(), 'the backup\'s sure Source is listed');
    assert.deepEqual([seen.list.backup, seen.list.backup_why], ['asked', why], `the list line says the backup was asked and why: ${JSON.stringify(seen.list)}`);
    const said = seen.steps.filter(s => s.step === 'search' && 'backup' in s);
    assert.deepEqual(said.map(s => [s.backup, s.backup_why, s.backups]), [['asked', why, ['Second']]], 'one search line says it too, naming the backups');
    await pressPlays(seen.streams, sure, assertBytes);
    return { list: seen.list };
  });
}

const scenarios = [
  {
    name: 'a sure Source from the first indexer: the backup is never asked',
    run: w => {
      const { id, first: [sure] } = offerFilm(w, 'kept', [{ tag: 'kept-sure' }], [{ tag: 'kept-backup' }]);
      return withIndexers(w, [{ entry: parity(w) }, { entry: w.second.entry, backup: true }], async () => {
        const seen = await listFilm(w, id);
        assert.equal(seen.searched, 0, 'the backup was never asked');
        assert.deepEqual(listed(seen.streams), [sure.title], 'only the first indexer\'s Source is listed');
        assert.equal(seen.list.backup, 'not needed', `the list line says the backup was not needed: ${JSON.stringify(seen.list)}`);
        assert.ok(!('backup_why' in seen.list), 'no reason when it was not asked');
        const said = seen.steps.filter(s => s.step === 'search' && 'backup' in s);
        assert.deepEqual(said.map(s => s.backup), ['not needed'], 'one search line says it too');
        await pressPlays(seen.streams, sure, assertBytes);
        return { list: seen.list };
      });
    },
  },
  {
    name: 'only a maybe from the first indexer: the backup is asked, and its sure Source is listed and plays',
    run: w => backupAskedAndPlays(w, 'maybe', [{ tag: 'maybe-CE' }], { why: 'no sure Source' }),
  },
  {
    name: 'nothing from the first indexer: the backup is asked, and its sure Source is listed and plays',
    run: w => backupAskedAndPlays(w, 'nothing', [], { why: 'nothing found' }),
  },
  {
    name: 'the first indexer answers an error: the backup is asked, and its sure Source is listed and plays',
    run: w => backupAskedAndPlays(w, 'error', [], { refusal: { status: 500 }, why: 'no answer' }),
  },
  {
    name: 'the first indexer answers "limit reached": the backup is asked, and its sure Source is listed and plays',
    run: w => backupAskedAndPlays(w, 'limit', [], { refusal: LIMIT_REACHED, why: 'no answer' }),
  },
  {
    // A real start's order: Codename: Kaiju starts while nothing answers
    // on the backup's address, so its caps fetch at startup fails; then the backup comes up. The first title is found
    // sure by the first indexer, so the backup is not asked; its caps are fetched and kept all the same, as every
    // switched-on indexer's are, and the next title that asks the backup asks it the ways its caps list. Its caps list
    // a name search only, so an ask by IMDb (the way an indexer whose caps are unknown is asked) shows they were unknown.
    name: "a real start's order: the backup's caps are fetched by the first search, not first by a title that asks it",
    run: async w => {
      const CAPS = '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
        + '<tv-search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q"/></searching></caps>';
      const { prefetchIndexerCaps } = await import(root + '/dist/addon/searchOrchestrator.js');
      const unknown = { ...w.second.entry, caps: undefined, backup: true };
      const capsOf = () => w.configData.indexers.find(i => i.name === 'Second')?.caps;
      return withIndexers(w, [{ entry: parity(w) }, { entry: unknown }], async () => {
        w.second.answerCaps(CAPS);
        w.second.down(true);
        const warned = [], saved = console.warn;
        console.warn = (...a) => { warned.push(a.join(' ')); };
        try { await prefetchIndexerCaps(); } finally { console.warn = saved; w.second.down(false); }
        assert.ok(warned.some(l => /Caps of Second could not be fetched.*tried again by the next search/.test(l)), `the startup fetch got no answer: ${warned.join(' | ')}`);
        assert.equal(capsOf(), undefined, 'no caps kept at startup');

        const a = offerFilm(w, 'capsfirst', [{ tag: 'capsfirst-sure' }], [{ tag: 'capsfirst-backup' }]);
        const seenA = await listFilm(w, a.id);
        assert.equal(seenA.searched, 0, 'the first title did not ask the backup');
        for (const end = Date.now() + 5000; !capsOf()?.movieSearchParams && Date.now() < end;) await new Promise(r => setTimeout(r, 25));
        assert.deepEqual(capsOf()?.movieSearchParams, ['q'], "the first search fetched and kept the backup's caps");

        const b = offerFilm(w, 'capsnext', [{ tag: 'capsnext-CE' }], []);
        const fromSearch = w.second.searches.length, fromName = w.second.names.length;
        const seenB = await listFilm(w, b.id);
        assert.deepEqual([seenB.list.backup, seenB.list.backup_why], ['asked', 'no sure Source'], 'the next title asked the backup');
        const searches = w.second.searches.slice(fromSearch);
        assert.deepEqual(searches.filter(s => s.imdbid).map(s => s.imdbid), [], 'the backup was not asked by IMDb (its caps list none)');
        assert.ok(w.second.names.length > fromName, 'the backup was asked by name');
        return { list: seenB.list, caps: capsOf() };
      });
    },
  },
  {
    // No indexer a backup (the default) or every one: both are asked at once. The first indexer's answer is held
    // until the second one has been asked; the list line says nothing of backups.
    name: 'no indexer a backup, or every one: both are asked at once, as before',
    run: async w => {
      const seen = [];
      for (const backup of [false, true]) {
        const { id } = offerFilm(w, `atonce${backup ? 'all' : 'none'}`, [{ tag: `atonce-${backup}-a` }], [{ tag: `atonce-${backup}-b` }]);
        await withIndexers(w, [{ entry: parity(w), backup: backup || undefined }, { entry: w.second.entry, backup: backup || undefined }], async () => {
          const from = w.second.searches.length;
          w.indexer.slow(Infinity);
          const backstop = setTimeout(() => w.indexer.slow(0), 20000);
          let listing;
          try {
            listing = listFilm(w, id);
            const deadline = Date.now() + 20000;
            while (w.second.searches.length === from && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
            assert.ok(w.second.searches.length > from, 'the second indexer was asked while the first had not answered');
          } finally { clearTimeout(backstop); w.indexer.slow(0); }
          const out = await listing;
          assert.ok(!('backup' in out.list), `the list line says nothing of backups: ${JSON.stringify(out.list)}`);
          assert.ok(!out.steps.some(s => s.step === 'search' && 'backup' in s), 'nor does a search line');
          seen.push(out.list);
        });
      }
      return seen;
    },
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
