// Setup's Poke the Beast waits the Slow showing's 60 s, in the play-time world
// through setup's own route: past 60 s it answers that it is still waiting for the video, and a video that then
// arrives passes, named slow. Its own suite: it waits out the 60 s in real time (each suite process has 120 s).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { offerMario, tryItIn } from './parity/try-it-title.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-TRY-IT-SLOW-001', backend: 'altmount', boundaries: [...PLAY_TIME_BOUNDARIES, 'Setup\'s Poke the Beast route, mounted as server.ts mounts it'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

/** How long fake AltMount takes to import the one Source: past the Slow showing's 60 s. */
const IMPORT_MS = 65_000;

const results = [];
try {
  const w = tryItIn(await createPlayTimeWorld({ root, listen }));
  // AltMount is given time for the slow import (env only; tuning numbers, so with the dev switch on): the
  // movies' wait (0: no limit of Codename: Kaiju's; else 30 s) and AltMount's own prepare timeout (the fake's setup sets 20 s).
  w.configData.devDiagnostics = true;
  process.env.PLAY_MOVIES_TIMEOUT = '0';
  process.env.ALTMOUNT_PREPARE_TIMEOUT = '120';
  const started = Date.now();
  try {
    const [slow] = offerMario(w, [{ kind: 'healthy' }]);
    w.backend.slowImports(slow.tag, IMPORT_MS);
    const first = await w.tryIt('POST');
    const waited = Date.now() - started;
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.waiting, true, JSON.stringify(first.json));
    assert.equal(first.json.ok, false, JSON.stringify(first.json));
    assert.ok(waited >= 59_000 && waited < IMPORT_MS, `answered at the Slow showing's 60 s, not ${waited} ms`);
    assert.equal(first.json.message, 'Still waiting for the video of The Super Mario Bros. Movie (2023) after 60 s. If it arrives, Poke the Beast passes, as a slow showing.');
    results.push({ id: 'past 60 s Poke the Beast says it is still waiting for the video', status: 'pass', ms: waited });
    const then = await w.tryIt('GET');
    assert.equal(then.status, 200, JSON.stringify(then.json));
    assert.equal(then.json.ok, true, JSON.stringify(then.json));
    assert.equal(then.json.slow, true, JSON.stringify(then.json));
    assert.equal(then.json.played?.title, slow.title, JSON.stringify(then.json));
    assert.match(then.json.message, /^Codename: Kaiju played The Super Mario Bros\. Movie \(2023\): video in 6\d s, a slow showing, from the 1st Source\.$/, then.json.message);
    results.push({ id: 'a video that then arrives passes, named slow', status: 'pass', ms: Date.now() - started });
  } catch (e) {
    results.push({ id: 'past 60 s Poke the Beast says it is still waiting; a video that then arrives passes, named slow', status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
  Object.assign(report, { status: results.length === 2 && results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
