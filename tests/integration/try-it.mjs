// Setup's Poke the Beast is a showing with no Player, as a press of Pulse Hunt would be: in the play-time world
// (parity/play-time-world.mjs), through setup's own route (`POST /api/setup/try`, mounted as server.ts mounts it), Poke the Beast
// searches The Super Mario Bros. Movie (2023) on the fake indexer, hunts down the list the Player would get as a press of
// Pulse Hunt does, hands the first healthy Source to fake AltMount and waits for its video. Each scenario offers its own
// Sources for the title and asserts on Poke the Beast's answer, what reached fake AltMount and the Status page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { assertBytes } from './parity/bytes.mjs';
import { MARIO, offerMario, sentence, tryItIn } from './parity/try-it-title.mjs';
import { withIndexers, parity } from './parity/backups.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-TRY-IT-001', backend: 'altmount', boundaries: [...PLAY_TIME_BOUNDARIES, 'Setup\'s Poke the Beast route, mounted as server.ts mounts it'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

const scenarios = [
  {
    id: 'the top Source fails its check and the second plays: Poke the Beast says played, names the second Source and says one was skipped',
    async run(w) {
      const [top, second] = offerMario(w, [{ kind: 'dead' }, { kind: 'healthy' }]);
      const r = await w.tryIt();
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      assert.equal(r.json.played?.title, second.title, JSON.stringify(r.json));
      assert.equal(r.json.played?.place, 2, JSON.stringify(r.json));
      assert.equal(r.json.skipped, 1, JSON.stringify(r.json));
      assert.match(r.json.message, /^Codename: Kaiju played The Super Mario Bros\. Movie \(2023\): video in \d+ s, from the 2nd Source; 1 was skipped\.$/, r.json.message);
      // A real video: the second Source was handed to AltMount; the top one never was.
      assert.ok(w.backend.submitsFor(second.tag) >= 1, 'the second Source was handed to AltMount');
      assert.equal(w.backend.submitsFor(top.tag), 0, 'the top Source failed its check: never handed to AltMount');
    },
  },
  {
    id: 'two uploads of one release name, the first dead and the second played: Poke the Beast names the 2nd Source, the one that played',
    async run(w) {
      const title = 'The.Super.Mario.Bros.Movie.2023.2160p.WEB-DL.H265-TWICE';
      const [dead, second] = offerMario(w, [{ kind: 'dead', title }, { kind: 'healthy', title }]);
      const r = await w.tryIt();
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      assert.equal(r.json.found, 2, 'two uploads are two Sources: ' + JSON.stringify(r.json));
      assert.equal(w.backend.submitsFor(dead.tag), 0);
      assert.ok(w.backend.submitsFor(second.tag) >= 1, 'the second upload was handed to AltMount');
      assert.equal(r.json.played?.place, 2, JSON.stringify(r.json));
      assert.match(r.json.message, /, from the 2nd Source; 1 was skipped\.$/, r.json.message);
    },
  },
  {
    id: 'AltMount refuses the first healthy Source and the next plays: Poke the Beast says played',
    async run(w) {
      const [refused, next] = offerMario(w, [{ kind: 'rejected' }, { kind: 'healthy' }]);
      const r = await w.tryIt();
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      assert.equal(r.json.played?.title, next.title, JSON.stringify(r.json));
      assert.match(r.json.message, /^Codename: Kaiju played The Super Mario Bros\. Movie \(2023\): video in \d+ s, from the 2nd Source; 1 was skipped\.$/, r.json.message);
      assert.ok(w.backend.submitsFor(refused.tag) >= 1, 'the first healthy Source was handed to AltMount, which refused it');
      assert.ok(w.backend.submitsFor(next.tag) >= 1, 'the next Source was handed to AltMount');
    },
  },
  {
    id: 'every Source failing fails, with Pulse Hunt\'s words: the reason a Player\'s press of Pulse Hunt records for the same list',
    async run(w) {
      const [dead, refused] = offerMario(w, [{ kind: 'dead' }, { kind: 'rejected' }]);
      const r = await w.tryIt();
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.ok, false, JSON.stringify(r.json));
      assert.equal(r.json.played, undefined, JSON.stringify(r.json));
      assert.equal(w.backend.submitsFor(dead.tag), 0, 'the Source that failed its check was never handed to AltMount');
      assert.ok(w.backend.submitsFor(refused.tag) >= 1, 'the healthy one was handed to AltMount, which refused it');
      // A Player presses Pulse Hunt on the same title, its list the same Sources (new uploads of each: Poke the Beast's dead
      // marks would keep the first ones out): it gets the failure video, and the reason its showing records is the one
      // Poke the Beast gave.
      offerMario(w, [{ kind: 'dead' }, { kind: 'rejected' }]);
      const streams = await w.list('movie', MARIO.imdbId);
      const res = await fetch(streams[0].url, { signal: AbortSignal.timeout(60_000) });
      await res.arrayBuffer();
      const players = (await w.load('status/plays')).recentPlays()[0];
      assert.equal(players.by, undefined, 'the Player\'s showing: ' + JSON.stringify(players));
      assert.equal(players.result, 'failed', JSON.stringify(players));
      assert.ok(players.reason, JSON.stringify(players));
      assert.equal(r.json.message, `Found 2 Sources, but Codename: Kaiju could not play The Super Mario Bros. Movie (2023): ${sentence(players.reason)}`);
      (await w.load('addon/index')).clearSearchCache(); // the next scenarios' lists search again
    },
  },
  {
    id: 'the Status page shows Poke the Beast\'s showing, its step lines are a showing\'s marked as Poke the Beast\'s, and its marks are kept: a Player\'s showing of the title afterwards starts at once',
    async run(w) {
      const [dead, healthy] = offerMario(w, [{ kind: 'dead' }, { kind: 'healthy' }]);
      const lines = [];
      (await w.load('utils/stepTiming')).onStepLine(rec => lines.push(rec));
      const r = await w.tryIt();
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      // The Status page's showing: Poke the Beast's, played, from the healthy Source, title to video in seconds.
      const showing = (await w.load('status/plays')).recentPlays()[0];
      assert.equal(showing.title, 'The Super Mario Bros. Movie (2023)', JSON.stringify(showing));
      assert.equal(showing.result, 'played', JSON.stringify(showing));
      assert.equal(showing.release, healthy.title, JSON.stringify(showing));
      assert.equal(showing.indexer, 'Parity', JSON.stringify(showing));
      assert.equal(showing.by, 'try-it', JSON.stringify(showing));
      assert.equal(typeof showing.seconds, 'number', JSON.stringify(showing));
      // A showing's step lines (the Health checks, the video's first byte, played), each marked as Poke the Beast's.
      const of = (step, title) => lines.filter(l => l.step === step && l.title === title);
      assert.ok(of('play_check', dead.title).some(l => l.ok === false && l.by === 'try-it'), JSON.stringify(lines.filter(l => l.step === 'play_check')));
      assert.ok(of('played', healthy.title).some(l => l.by === 'try-it'), JSON.stringify(lines.filter(l => l.step === 'played')));
      assert.ok(lines.filter(l => ['play_check', 'nzb_fetch', 'first_byte', 'played'].includes(l.step)).every(l => l.by === 'try-it'),
        'every showing line of Poke the Beast is marked: ' + JSON.stringify(lines));
      // Its marks are any showing's: the Source that failed its check is dead to a Player's list, and the one it played
      // is ready, so the Player's showing of it starts at once (nothing handed to AltMount again).
      const saved = w.configData.play;
      w.configData.play = { ...saved, whenToResolve: 'on-tile-selection' }; // no Ambush: the click alone plays
      try {
        const streams = await w.list('movie', MARIO.imdbId);
        const titles = streams.map(entryTitleOf).filter(Boolean);
        assert.ok(!titles.includes(dead.title), 'the dead Source is not listed: ' + JSON.stringify(titles));
        const entry = streams.find(s => entryTitleOf(s) === healthy.title);
        assert.ok(entry, 'the Source Poke the Beast played is listed');
        const submits = w.backend.submitsFor(healthy.tag);
        const res = await fetch(entry.url, { signal: AbortSignal.timeout(30_000) });
        assert.equal(res.status, 200);
        assertBytes(Buffer.from(await res.arrayBuffer()), healthy.media, 'the Player gets the video Poke the Beast played');
        assert.equal(w.backend.submitsFor(healthy.tag), submits, 'ready: not handed to AltMount again');
        assert.ok(lines.some(l => l.step === 'played' && l.title === healthy.title && l.by === undefined), 'the Player\'s showing is not marked as Poke the Beast\'s');
      } finally { w.configData.play = saved; }
    },
  },
  {
    id: 'the backups were not needed and the sure Source fails its check: Poke the Beast asks them, as Pulse Hunt does, and plays their Source',
    async run(w) {
      const [failing] = offerMario(w, [{ kind: 'dead' }]);
      const [backups] = offerMario({ backend: w.backend, indexer: w.second }, [{ kind: 'healthy' }]);
      const asked = w.second.searches.length;
      await withIndexers(w, [{ entry: parity(w) }, { entry: w.second.entry, backup: true }], async () => {
        const r = await w.tryIt();
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.ok(w.second.searches.length > asked, 'the backup indexer was asked');
        assert.equal(r.json.found, 1, 'the list had the first indexer\'s sure Source only: ' + JSON.stringify(r.json));
        assert.equal(r.json.ok, true, JSON.stringify(r.json));
        assert.equal(r.json.played?.title, backups.title, JSON.stringify(r.json));
        assert.equal(r.json.skipped, 1, JSON.stringify(r.json));
        // The Player's list does not hold the backups' Source: no place in it.
        assert.equal(r.json.played?.place, undefined, JSON.stringify(r.json));
        assert.match(r.json.message, /, from a backup indexer's Source; 1 was skipped\.$/, r.json.message);
        assert.equal(r.json.played?.indexer, 'Second', JSON.stringify(r.json));
        assert.equal(w.backend.submitsFor(failing.tag), 0);
      });
    },
  },
  {
    id: 'a maybe above the Source it played: Poke the Beast names its place in the Player\'s list (the 2nd) and skipped none',
    async run(w) {
      const [maybe, sure] = offerMario(w, [{ kind: 'healthy', maybe: true }, { kind: 'healthy' }]);
      const r = await w.tryIt();
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      assert.equal(r.json.played?.title, sure.title, 'the sure Source plays first: ' + JSON.stringify(r.json));
      assert.equal(r.json.played?.place, 2, `the maybe ${maybe.title} is the top of the list: ` + JSON.stringify(r.json));
      assert.equal(r.json.skipped, 0, JSON.stringify(r.json));
      assert.match(r.json.message, /, from the 2nd Source\.$/, r.json.message);
    },
  },
  {
    id: 'a Health check opt-out above the Source it played: Poke the Beast names its place in the Player\'s list (the 2nd)',
    async run(w) {
      const [optedOut] = offerMario({ backend: w.backend, indexer: w.second }, [{ kind: 'healthy' }], { top: 41 });
      const [played] = offerMario(w, [{ kind: 'healthy' }]);
      const saved = w.configData.play;
      w.configData.play = { ...saved, healthCheckIndexers: { Second: false } };
      try {
        await withIndexers(w, [{ entry: parity(w) }, { entry: w.second.entry }], async () => {
          const r = await w.tryIt();
          assert.equal(r.json.ok, true, JSON.stringify(r.json));
          assert.equal(r.json.found, 2, JSON.stringify(r.json));
          assert.equal(r.json.played?.title, played.title, JSON.stringify(r.json));
          assert.equal(r.json.played?.place, 2, `the opted-out ${optedOut.title} is the top of the list: ` + JSON.stringify(r.json));
          assert.equal(r.json.skipped, 0, JSON.stringify(r.json));
        });
      } finally { w.configData.play = saved; }
    },
  },
  {
    id: 'a refusing indexer\'s two Sources above the Source it played, one passed by after the refusal: both count as skipped',
    async run(w) {
      const refused = offerMario({ backend: w.backend, indexer: w.refusing }, [{ kind: 'refused' }, { kind: 'refused' }], { top: 60 });
      const [played] = offerMario(w, [{ kind: 'healthy' }]);
      const before = w.refusing.grabbedTags.length;
      // One Source at a time, a tuning number (env, with the dev switch on): the second refused one is passed by.
      const dev = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true;
      process.env.PLAY_CANDIDATE_COUNT = '1';
      try {
        await withIndexers(w, [{ entry: w.refusing.entry }, { entry: parity(w) }], async () => {
          const r = await w.tryIt();
          assert.equal(r.json.ok, true, JSON.stringify(r.json));
          assert.deepEqual(w.refusing.grabbedTags.slice(before), [refused[0].tag], 'the refusing indexer is asked once');
          assert.equal(r.json.played?.title, played.title, JSON.stringify(r.json));
          assert.equal(r.json.played?.place, 3, JSON.stringify(r.json));
          assert.equal(r.json.skipped, 2, JSON.stringify(r.json));
          assert.match(r.json.message, /, from the 3rd Source; 2 were skipped\.$/, r.json.message);
        });
      } finally { delete process.env.PLAY_CANDIDATE_COUNT; w.configData.devDiagnostics = dev; }
    },
  },
  {
    id: 'a hunt that ends in an error, not with nothing to play (stopped under way): Poke the Beast says the error, not Pulse Hunt\'s words',
    async run(w) {
      const [slow] = offerMario(w, [{ kind: 'healthy' }]);
      w.backend.slowImports(slow.tag, 10_000);
      try {
        const answer = w.tryIt();
        for (const until = Date.now() + 10_000; w.backend.submitsFor(slow.tag) === 0 && Date.now() < until;) await new Promise(r => setTimeout(r, 50));
        assert.ok(w.backend.submitsFor(slow.tag) >= 1, 'the Source was handed to AltMount');
        // A proxy change cancels every hunt under way (settingsUpdater): the hunt ends in "Play entry cancelled".
        (await w.load('play/playEntry')).cancelAllPlayEntryWalks();
        const r = await answer;
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.ok, false, JSON.stringify(r.json));
        assert.equal(r.json.message, 'Poke the Beast ended with an error: Play entry cancelled. Try again.');
      } finally { w.backend.slowImports(slow.tag, 0); }
    },
  },
  {
    id: 'a Player asked the title\'s list just before: Poke the Beast\'s time is its own, press to video, never the Player\'s list\'s',
    async run(w) {
      offerMario(w, [{ kind: 'healthy' }]);
      const saved = w.configData.play;
      w.configData.play = { ...saved, whenToResolve: 'on-tile-selection' }; // the Player only asks the list
      const { clearSearchCache } = await w.load('addon/index');
      clearSearchCache(); // the Player's list searches: an earlier scenario's is cached
      w.indexer.slow(4_000);
      const asked = Date.now();
      try {
        await w.list('movie', MARIO.imdbId); // the Player's list: 4 s, its indexer slow
      } finally { w.indexer.slow(0); w.configData.play = saved; }
      assert.ok(Date.now() - asked >= 3_500, `the Player's list took its 4 s, not ${Date.now() - asked} ms`);
      clearSearchCache();
      const r = await w.tryIt();
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      assert.ok(r.json.seconds < 2, 'Poke the Beast\'s own time: ' + JSON.stringify(r.json));
      assert.match(r.json.message, /: video in [01] s, /, r.json.message);
      const showing = (await w.load('status/plays')).recentPlays()[0];
      assert.equal(showing.by, 'try-it', JSON.stringify(showing));
      assert.equal(showing.seconds, r.json.seconds, 'the Status page gives Poke the Beast\'s showing the same time: ' + JSON.stringify(showing));
    },
  },
  {
    id: 'a maybe plays: Poke the Beast\'s played line is a Player\'s, from the same maker, naming the Source\'s flow',
    async run(w) {
      const [maybe] = offerMario(w, [{ kind: 'healthy', maybe: true }]);
      const lines = [];
      (await w.load('utils/stepTiming')).onStepLine(rec => lines.push(rec));
      const dev = w.configData.devDiagnostics;
      w.configData.devDiagnostics = true; // the dev switch: a played line names the Source's flow and its video
      let r;
      try { r = await w.tryIt(); } finally { w.configData.devDiagnostics = dev; }
      assert.equal(r.json.played?.title, maybe.title, JSON.stringify(r.json));
      const played = lines.filter(l => l.step === 'played' && l.title === maybe.title);
      assert.equal(played.length, 1, JSON.stringify(played));
      assert.equal(played[0].by, 'try-it', JSON.stringify(played[0]));
      assert.equal(played[0].flow, 'maybe', 'the played line names the Source\'s flow: ' + JSON.stringify(played[0]));
      assert.match(String(played[0].video), /\.\w+$/, JSON.stringify(played[0]));
    },
  },
];

/** The release name a list entry plays (from its tile envelope); none for Pulse Hunt's entry. */
function entryTitleOf(s) {
  const t = new URL(s.url).searchParams.get('t');
  try { return t ? JSON.parse(Buffer.from(t, 'base64url').toString()).title : undefined; } catch { return undefined; }
}

try {
  const w = await tryItIn(await createPlayTimeWorld({ root, listen }));
  const results = [];
  for (const s of scenarios) {
    const started = Date.now();
    try {
      await s.run(w);
      results.push({ id: s.id, status: 'pass', ms: Date.now() - started });
    } catch (e) {
      results.push({ id: s.id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
    }
  }
  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
