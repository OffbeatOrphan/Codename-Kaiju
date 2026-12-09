// The tuning numbers follow the dev switch: Codename: Kaiju started as on a real computer
// (parity/dev-switch-child.mjs: config.json first, the env set before it loads), in the play-time world with the fake
// indexer and the fake news server. With the switch off a tuning number gives its default and one startup line names
// those set and ignored; with it on, it works as before.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createPlayTimeWorld, PLAY_TIME_BOUNDARIES } from './parity/play-time-world.mjs';
import { runPlayTimeParity, tuningScenarios } from './parity/play-time-scenarios.mjs';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-DEV-SWITCH-TUNING-001', backend: 'altmount', boundaries: PLAY_TIME_BOUNDARIES };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };

/** Every tuning number (the env-only values), each set to a value other than its default. */
const EVERY_TUNING_NUMBER = {
  PLAY_MOVIES_TIMEOUT: '7', PLAY_TV_TIMEOUT: '7', PLAY_SEASON_PACK_TIMEOUT: '7',
  PLAY_CANDIDATE_COUNT: '1', PLAY_WHEN_TO_RESOLVE: 'on-tile-selection',
  ALTMOUNT_PREPARE_TIMEOUT: '40', PLAY_FIRST_SOURCE_SWITCH_MS: '9000',
  PLAY_STREAM_MAX_RECONNECTS: '4', STREAM_MAX_RECONNECTS: '4', PLAY_MAX_SELF_REDIRECTS: '9',
};

/** Codename: Kaiju started with this dev switch and env: { atOnce (Sources its Play entry checked at once), ignored (its
 *  startup lines naming tuning numbers set and ignored) }. */
async function started(devSwitch, env) {
  const child = spawn(process.execPath, [root + '/parity/dev-switch-child.mjs'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DEV_SWITCH: devSwitch, ...env } });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const code = await new Promise(r => child.on('close', r));
  const lines = (out + '\n' + err).split('\n');
  const result = lines.find(l => l.startsWith('DEV SWITCH CHILD RESULT '));
  assert.ok(code === 0 && result, `Codename: Kaiju started and played (exit ${code}): ${err.slice(-2000)}`);
  return { ...JSON.parse(result.slice('DEV SWITCH CHILD RESULT '.length)), ignored: lines.filter(l => /tuning numbers? set but ignored/i.test(l)) };
}

/** The names one ignored-line lists, sorted. */
const namesIn = line => line.slice(line.lastIndexOf(':') + 1).split('.')[0].split(',').map(n => n.trim()).sort();

const scenarios = [
  {
    // A Version (switch off) with the Sources checked at once set to 1 by env still checks 3.
    id: 'switch-off-the-sources-checked-at-once-stay-3-and-the-startup-line-names-the-ignored-one',
    async run() {
      const r = await started('off', { PLAY_CANDIDATE_COUNT: '1' });
      assert.equal(r.atOnce, 3, 'the Play-time check checks 3 at once, its default');
      assert.equal(r.ignored.length, 1, `one startup line names the ignored tuning numbers (${JSON.stringify(r.ignored)})`);
      assert.deepEqual(namesIn(r.ignored[0]), ['PLAY_CANDIDATE_COUNT']);
    },
  },
  {
    // Development (switch on) keeps the tuning numbers.
    id: 'switch-on-the-sources-checked-at-once-follow-the-env',
    async run() {
      const r = await started('on', { PLAY_CANDIDATE_COUNT: '1' });
      assert.equal(r.atOnce, 1, 'the Play-time check checks 1 at once, as the env says');
      assert.deepEqual(r.ignored, [], 'nothing is ignored with the dev switch on');
    },
  },
  {
    // Every tuning number set, and a user setting env may set (the indexers' search timeout): the one line names every
    // tuning number and not the user setting; the play still checks 3 at once.
    id: 'switch-off-the-startup-line-names-every-tuning-number-set-and-no-user-setting',
    async run() {
      const r = await started('off', { ...EVERY_TUNING_NUMBER, SEARCH_TIMEOUT: '20' });
      assert.equal(r.atOnce, 3, 'the Play-time check checks 3 at once, its default');
      assert.equal(r.ignored.length, 1, `one startup line (${JSON.stringify(r.ignored)})`);
      assert.deepEqual(namesIn(r.ignored[0]), Object.keys(EVERY_TUNING_NUMBER).sort());
    },
  },
  {
    id: 'switch-off-and-no-tuning-number-set-no-startup-line',
    async run() {
      const r = await started('off', {});
      assert.deepEqual(r.ignored, [], 'no line when no tuning number is set');
    },
  },
];

const results = [];
for (const s of scenarios) {
  try { await s.run(); results.push({ id: s.id, status: 'pass' }); }
  catch (e) { results.push({ id: s.id, status: 'fail', error: String(e?.stack || e) }); }
}
// Then each other tuning number through the code that uses it (parity/play-time-scenarios.mjs, tuningScenarios), in a
// world of this process with the dev switch off, as in a Version, over a config folder the starts above leave empty.
try {
  for (const f of fs.readdirSync(`${root}/config`)) fs.rmSync(`${root}/config/${f}`, { recursive: true, force: true });
  const w = await createPlayTimeWorld({ root, listen });
  assert.equal(w.config.devDiagnostics, false, 'the world starts with the dev switch off');
  results.push(...await runPlayTimeParity(w, tuningScenarios));
} catch (e) { results.push({ id: 'tuning-world', status: 'fail', error: String(e?.stack || e) }); }
Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
