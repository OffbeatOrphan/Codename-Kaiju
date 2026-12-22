// The backups asked when every sure Source fails: a title whose backup indexers Kaiju Search did not need, because the others found a sure Source, asks them
// once all the same when every sure Source of its hunt has failed, and their sure Sources are hunted before the list's
// maybes. Tested through the stream list for a title in the play-time world (parity/play-time-world.mjs), a press of
// Pulse Hunt on it and a clicked list entry; the fake indexers record what they were asked, and the fake news server
// holds no article of a `dead` Source, so its Health check blocks it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { assertBytes } from './parity/bytes.mjs';
import { filmOffers, withIndexers, parity, caught, listed, plays, playEntryPlays, isPlayEntry, entryTitle } from './parity/backups.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
// The first-Source switch at 2 s instead of 25 s, so a clicked Source still warming fits the suite's time. A
// tuning number: it works with the dev switch on, which `caught` turns on for each play.
const SWITCH_MS = 2000;
process.env.PLAY_FIRST_SOURCE_SWITCH_MS = String(SWITCH_MS);
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-BACKUP-ON-FAILURE-001', backend: 'altmount', boundaries: PLAY_TIME_BOUNDARIES };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

const offerFilm = filmOffers(5370001);
const WHY = 'every sure Source failed';

/** The second indexer switched to a backup, with the suite's indexer first. */
const asBackup = (w, fn) => withIndexers(w, [{ entry: parity(w) }, { entry: w.second.entry, backup: true }], fn);

/** The `search` step lines that say whether the backups were asked, as [backup, backup_why, backups]. */
const backupSaid = steps => steps.filter(s => s.step === 'search' && 'backup' in s).map(s => [s.backup, s.backup_why, s.backups]);

/** How many times the second indexer was asked for this film by its IMDb id: once per ask of it. */
const askedFor = (w, id) => w.second.searches.filter(s => s.imdbid === id.replace(/^tt/, '')).length;

/** Ask for a film's list and press Pulse Hunt on it, with the dev switch on: it plays this Source. `meanwhile` runs
 *  between the list and the press. Returns { streams, steps (the step lines of both), list (its `list` line) }. */
async function listAndPress(w, id, source, meanwhile = async () => {}) {
  const { result: streams, steps, lines } = await caught(w, async () => {
    const streams = await w.list('movie', id);
    await meanwhile();
    await playEntryPlays(streams, source, assertBytes);
    return streams;
  });
  return { streams, steps, lines, list: steps.find(s => s.step === 'list' && s.ref === id) };
}

/** Run fn with Pulse Hunt's settings patched, then put the suite's back. */
async function withPlay(w, patch, fn) {
  const saved = w.configData.play;
  w.configData.play = { ...saved, ...patch };
  try { return await fn(); } finally { w.configData.play = saved; }
}

/** Two sure Sources on the first indexer whose Health check fails (articles missing) and a healthy maybe after them. */
const failingFirst = name => [{ tag: `${name}-1`, dead: true }, { tag: `${name}-2`, dead: true }, { tag: `${name}-CE` }];

/** The search lines when Kaiju Search did not need the backup for the list and the hunt asked it later. */
const askedLate = [['not needed', undefined, ['Second']], ['asked', WHY, ['Second']]];

/** Caps as the play-time world's indexers have them saved (IMDb and name), as the backup's stand-in answers them. */
const CAPS = '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q,imdbid"/>'
  + '<tv-search available="yes" supportedParams="q,imdbid"/><movie-search available="yes" supportedParams="q,imdbid"/></searching></caps>';

const scenarios = [
  {
    // A real start's order: Codename: Kaiju is up, its startup's caps fetch
    // done, before the backup's stand-in answers. Then the list keeps the first indexer's two sure Sources, so the
    // backup is not needed; both fail their Health check in the Ambush's hunt, and the backup is asked once, for
    // the sure Source a press of Pulse Hunt plays rather than the first indexer's maybe.
    name: 'every sure Source fails its Health check: the backup is asked once, and its sure Source plays, not the maybe',
    run: async w => {
      const { prefetchIndexerCaps } = await import(root + '/dist/addon/searchOrchestrator.js');
      const { id, first, backup: [sure] } = offerFilm(w, 'failed', failingFirst('failed'), [{ tag: 'failed-backup' }]);
      return withIndexers(w, [{ entry: parity(w) }, { entry: { ...w.second.entry, caps: undefined }, backup: true }], async () => {
        w.second.answerCaps(CAPS);
        w.second.down(true);
        try { await prefetchIndexerCaps(); } finally { w.second.down(false); }

        const seen = await listAndPress(w, id, sure);
        assert.equal(seen.list.backup, 'not needed', `the list line says the backup was not needed: ${JSON.stringify(seen.list)}`);
        assert.deepEqual(listed(seen.streams), first.map(s => s.title).sort(), "the list holds the first indexer's Sources");
        assert.deepEqual(backupSaid(seen.steps), askedLate, 'a search line says the backup was asked when every sure Source failed');
        assert.equal(askedFor(w, id), 1, 'the backup was asked once');

        const again = await listAndPress(w, id, sure);
        assert.deepEqual(backupSaid(again.steps), [], 'a second list and press ask nothing');
        assert.equal(askedFor(w, id), 1, 'still asked once');
        assert.ok(listed(again.streams).includes(sure.title), "the next list holds the backup's Source");
        return { list: seen.list, said: backupSaid(seen.steps) };
      });
    },
  },
  {
    name: 'a sure Source plays: the backup is never asked',
    run: w => {
      const { id, first: [sure] } = offerFilm(w, 'plays', [{ tag: 'plays-1' }, { tag: 'plays-CE' }], [{ tag: 'plays-backup' }]);
      return asBackup(w, async () => {
        const seen = await listAndPress(w, id, sure);
        assert.deepEqual(backupSaid(seen.steps), [['not needed', undefined, ['Second']]], 'only the list\'s search line says the backup');
        assert.equal(askedFor(w, id), 0, 'the backup was never asked');
      });
    },
  },
  {
    // Kaiju Search asked the backup for the list (only a maybe on the first indexer); the backup's sure Source fails its
    // Health check at the press. The backups are not asked a second time: the maybe plays.
    name: 'the backups already asked by Kaiju Search are not asked again',
    run: w => {
      const { id, first: [maybe] } = offerFilm(w, 'twice', [{ tag: 'twice-CE' }], [{ tag: 'twice-backup', dead: true }]);
      return asBackup(w, async () => {
        const seen = await listAndPress(w, id, maybe);
        assert.deepEqual(backupSaid(seen.steps), [['asked', 'no sure Source', ['Second']]], 'Kaiju Search asked the backup, and nothing after');
        assert.equal(askedFor(w, id), 1, 'the backup was asked once');
      });
    },
  },
  {
    // No indexer a backup, or every one: both are asked at once for the list, and nothing new at the press.
    name: 'no backup, or every indexer a backup: nothing new is asked, the maybe plays',
    run: async w => {
      for (const backup of [false, true]) {
        const name = `nobackup${backup ? 'all' : 'none'}`;
        const { id, first: [, , maybe] } = offerFilm(w, name, failingFirst(name), [{ tag: `${name}-other`, dead: true }]);
        await withIndexers(w, [{ entry: parity(w), backup: backup || undefined }, { entry: w.second.entry, backup: backup || undefined }], async () => {
          const seen = await listAndPress(w, id, maybe);
          assert.deepEqual(backupSaid(seen.steps), [], 'no search line says the backups');
          assert.equal(askedFor(w, id), 1, 'the second indexer was asked for the list only');
        });
      }
    },
  },
  {
    name: 'the backup finds nothing: the maybe plays',
    run: w => {
      const { id, first: [, , maybe] } = offerFilm(w, 'empty', failingFirst('empty'), []);
      return asBackup(w, async () => {
        const seen = await listAndPress(w, id, maybe);
        assert.deepEqual(backupSaid(seen.steps), askedLate, 'the backup was asked');
        assert.equal(askedFor(w, id), 1, 'once');
      });
    },
  },
  {
    // The Ambush's hunt asks the backup; a press of Pulse Hunt comes while its answer is out and joins the hunt. The
    // backup's answer is held until the press has come, so the press meets the ask under way: one ask between them.
    name: 'the Ambush and a press ask the backup once between them',
    run: w => {
      const { id, backup: [sure] } = offerFilm(w, 'joined', failingFirst('joined'), [{ tag: 'joined-backup' }]);
      return asBackup(w, async () => {
        w.second.slow(Infinity);
        const backstop = setTimeout(() => w.second.slow(0), 20000);
        let seen;
        try {
          seen = await listAndPress(w, id, sure, async () => {
            const deadline = Date.now() + 20000;
            while (askedFor(w, id) === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
            assert.equal(askedFor(w, id), 1, "the Ambush's hunt asked the backup before the press");
            setTimeout(() => w.second.slow(0), 300); // its answer comes once the press has joined the hunt
          });
        } finally { clearTimeout(backstop); w.second.slow(0); }
        assert.deepEqual(backupSaid(seen.steps), askedLate, 'one search line says the backup was asked');
        assert.equal(seen.lines.filter(l => l.includes('No sure Source left: asking the backup indexers')).length, 1, 'by one hunt');
        assert.equal(askedFor(w, id), 1, 'the backup was asked once');
      });
    },
  },
  {
    // A clicked list entry hunts on alone (Pulse Hunt's Ambush off): down the list from the entry, its two sure
    // Sources fail, and before the maybe the backup is asked; its sure Source plays.
    name: "a clicked entry's hunt asks the backup when every sure Source failed, and plays its sure Source",
    run: w => {
      const { id, first: [clicked], backup: [sure] } = offerFilm(w, 'clicked', failingFirst('clicked'), [{ tag: 'clicked-backup' }]);
      return asBackup(w, () => withPlay(w, { whenToResolve: 'on-tile-selection' }, async () => {
        const { steps, lines } = await caught(w, async () => {
          const entry = (await w.list('movie', id)).find(s => !isPlayEntry(s) && entryTitle(s) === clicked.title);
          assert.ok(entry, `${clicked.tag} is listed`);
          await plays(entry.url, sure, assertBytes, 'the clicked entry');
        });
        assert.deepEqual(backupSaid(steps), askedLate, 'the backup was asked');
        assert.ok(lines.some(l => l.includes('No sure Source left [3/3]: asking the backup indexers before the maybes')), 'by the clicked entry\'s hunt, before the maybe');
        assert.equal(askedFor(w, id), 1, 'once');
      }));
    },
  },
  {
    // The backup fails (an error answer) or times out (no answer within the search timeout, 2 s here): the hunt
    // goes on to the maybe, which plays.
    name: 'the backup fails, or times out: the maybe plays',
    run: async w => {
      for (const how of ['fails', 'timesout']) {
        const { id, first: [, , maybe] } = offerFilm(w, how, failingFirst(how), [{ tag: `${how}-backup` }]);
        const savedTimeout = process.env.SEARCH_TIMEOUT;
        await withIndexers(w, [{ entry: parity(w) }, { entry: w.second.entry, backup: true }], async () => {
          if (how === 'fails') w.second.refuseSearches({ status: 500 });
          else { process.env.SEARCH_TIMEOUT = '2'; w.second.slow(Infinity); }
          try {
            const seen = await listAndPress(w, id, maybe);
            assert.deepEqual(backupSaid(seen.steps), askedLate, `${how}: the backup was asked`);
            assert.equal(askedFor(w, id), 1, `${how}: once`);
          } finally {
            if (savedTimeout === undefined) delete process.env.SEARCH_TIMEOUT; else process.env.SEARCH_TIMEOUT = savedTimeout;
            w.second.refuseSearches(undefined); w.second.slow(0);
          }
        });
      }
    },
  },
  {
    // The backup is asked the same ingredients Kaiju Search asked the others for the list (the IMDb id and the
    // name), not only by IMDb id.
    name: 'the backup is asked the same ingredients the first indexer was asked',
    run: w => {
      const { id, backup: [sure] } = offerFilm(w, 'ingredients', failingFirst('ingredients'), [{ tag: 'ingredients-backup' }]);
      return asBackup(w, async () => {
        const from = { ids: w.indexer.searches.length, names: w.indexer.names.length };
        const fromBackup = { ids: w.second.searches.length, names: w.second.names.length };
        const seen = await listAndPress(w, id, sure);
        assert.deepEqual(backupSaid(seen.steps), askedLate, 'the backup was asked late');
        const asks = (ix, at) => ({
          ids: ix.searches.slice(at.ids).map(s => s.imdbid).filter(Boolean).sort(),
          names: ix.names.slice(at.names).map(n => `${n.t} ${n.q}`).sort(),
        });
        const first = asks(w.indexer, from), backup = asks(w.second, fromBackup);
        assert.ok(first.ids.length > 0 && first.names.length > 0, `the first indexer was asked by id and by name: ${JSON.stringify(first)}`);
        assert.deepEqual(backup, first, 'the backup was asked what the first indexer was');
        return { first, backup };
      });
    },
  },
  {
    // The backup answers with its own copy of a Release the list already holds (on the first indexer), whose
    // Health check failed, and with a new sure Source. The copy joins the Release and is not hunted again; the new one
    // plays. Through a press of Pulse Hunt (the Walk) and a clicked entry (its walk-on).
    name: "a backup's copy of a Release the list holds is not hunted twice",
    run: async w => {
      for (const clicked of [false, true]) {
        const name = clicked ? 'dupclicked' : 'duppress';
        const { id, first, backup: [sure] } = offerFilm(w, name, failingFirst(name), [{ tag: `${name}-backup` }]);
        const copyTag = `${name}-1-second`;
        w.second.offer(id, [{ title: first[0].title, size: first[0].size, link: w.second.copy(copyTag, first[0].link) }, sure]);
        await asBackup(w, async () => {
          const grabs = w.second.grabbedTags.length;
          if (clicked) {
            await withPlay(w, { whenToResolve: 'on-tile-selection' }, async () => {
              const entry = (await w.list('movie', id)).find(s => !isPlayEntry(s) && entryTitle(s) === first[0].title);
              await plays(entry.url, sure, assertBytes, 'the clicked entry');
            });
          } else await listAndPress(w, id, sure);
          assert.equal(askedFor(w, id), 1, `${name}: the backup was asked`);
          assert.deepEqual(w.second.grabbedTags.slice(grabs).filter(t => t === copyTag), [], `${name}: the backup's copy of the failed Release was not grabbed`);
        });
      }
    },
  },
  {
    // A clicked entry's hunt whose clicked sure Source is still warming (the first-Source switch left it
    // preparing) when the hunt reaches its last sure Source: no sure Source has failed it yet, so the backup waits. The
    // warming one then fails its Health check: now every sure Source has failed, and the backup is asked before the
    // maybe; its sure Source plays.
    name: "a clicked entry's hunt asks the backup when its warming sure Source then fails, and plays the backup's sure Source",
    run: w => {
      const { id, first: [clicked], backup: [sure] } = offerFilm(w, 'warming', failingFirst('warming'), [{ tag: 'warming-backup' }]);
      return asBackup(w, () => withPlay(w, { whenToResolve: 'on-tile-selection' }, async () => {
        w.news.slow(`${clicked.tag}-`, SWITCH_MS + 3000);
        try {
          const { result: failed, steps, lines } = await caught(w, async () => {
            const entry = (await w.list('movie', id)).find(s => !isPlayEntry(s) && entryTitle(s) === clicked.title);
            assert.ok(entry, `${clicked.tag} is listed`);
            return plays(entry.url, sure, assertBytes, 'the clicked entry').catch(e => e);
          });
          const hunt = lines.filter(l => /warming|🛟|↩️|Trying backup|candidate/.test(l));
          if (failed) throw new Error(`${failed.message}; the hunt: ${JSON.stringify(hunt)}`);
          assert.ok(lines.some(l => l.includes('kept warming')), 'the clicked Source was left warming');
          assert.deepEqual(backupSaid(steps), askedLate, 'the backup was asked');
          assert.equal(askedFor(w, id), 1, 'once');
        } finally { w.news.slow(`${clicked.tag}-`, 0); }
      }));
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
