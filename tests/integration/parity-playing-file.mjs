// The "playing" file in the play-time world (parity/play-time-world.mjs): Codename: Kaiju keeps
// config/playing while any play's video is being sent, renewed about every half minute, and removes it when the last
// play ends; the Installer's helper keeps the computer awake while it is fresh (installer/codename_kaiju.py). Its first
// scenario waits out a renewal, so it runs in a process of its own (each suite has 120 s). Application modules are real;
// indexer, news server and Backend are fake.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { runPlayTimeParity, playingFileScenarios } from './parity/play-time-scenarios.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-PARITY-PLAYING-FILE-001', backend: 'altmount', boundaries: [...PLAY_TIME_BOUNDARIES, 'Fake AltMount holds a video open until the scenario lets it go, as a player reading a film as it plays'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

try {
  fs.rmSync(root + '/config/playing', { force: true });
  const w = await createPlayTimeWorld({ root, listen });
  const results = await runPlayTimeParity(w, playingFileScenarios);
  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
