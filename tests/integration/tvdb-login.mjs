// TVDB's login by the real server process (src/server.ts): with a TVDB key set, its token is fetched in the background at
// each start, so the first title asks for none; a key or PIN changed in the settings drops the old token and fetches
// a new one at once, and only then; with no key nothing is asked. Started again with its config kept, as a check's
// reset does. The renewals by the clock (20 h, an hour after a failed one) are in tests/unit/tvdb-token.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES, TVDB_KEY, TVDB_SUBSCRIBER } from './ui-world/world.mjs';
import { TVDB_TOKENS } from './parity/fake-tvdb.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-TVDB-LOGIN-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const PIN = '7315';
const KEY_LOGIN = { apikey: TVDB_KEY }, PIN_LOGIN = { apikey: TVDB_KEY, pin: PIN }, SUBSCRIBER_LOGIN = { apikey: TVDB_SUBSCRIBER.key, pin: TVDB_SUBSCRIBER.pin };
const SHOW = 991010;

let world;
try {
  world = await createUiWorld({ root, config: { searchConfig: { tvdbApiKey: TVDB_KEY } } });
  const { tvdb } = world;
  tvdb.addShowById(SHOW, 'Codename Kaiju Login Harbor', Array.from({ length: 9 }, (_, i) => ({ season: 1, episode: i + 1, aired: `2026-03-0${i + 1}` })));
  const user = await world.setupUser();

  /** The logins TVDB got since its login number `from`, once there are `count` and no more follow. */
  const loginsSince = async (from, count) => {
    for (const end = Date.now() + 10_000; tvdb.logins.length < from + count && Date.now() < end;) await new Promise(r => setTimeout(r, 25));
    await new Promise(r => setTimeout(r, 500));
    return tvdb.logins.slice(from);
  };
  /** One stream list of a show only TVDB knows: the tokens its requests to TVDB came with. */
  const listed = async episode => {
    const from = tvdb.tokens.length;
    const r = await fetch(`${world.base}/stremio/${user.manifestKey}/stream/series/tvdb:${SHOW}:1:${episode}.json`, { signal: AbortSignal.timeout(30_000) });
    assert.equal(r.status, 200);
    const used = tvdb.tokens.slice(from);
    assert.ok(used.length > 0, 'the title asked TVDB');
    return [...new Set(used)];
  };
  const saveTvdb = async body => {
    const r = await fetch(`${world.base}/api/lookups/tvdb`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    assert.deepEqual([r.status, await r.json()], [200, { ok: true, message: 'Key works' }]);
  };
  const check = async (id, fn) => {
    try { report.results.push({ id, status: 'pass', seen: await fn() }); } catch (e) { report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 4000) }); }
  };

  await check('with a key set, the login is asked at startup, and the first title asks for none', async () => {
    assert.deepEqual(await loginsSince(0, 1), [KEY_LOGIN], 'one login before any title');
    assert.deepEqual(await listed(1), [TVDB_TOKENS[TVDB_KEY]]);
    assert.equal(tvdb.logins.length, 1, 'the first title logged in no more');
  });

  await check('started again with its config kept, it logs in again before the first title', async () => {
    const from = tvdb.logins.length;
    await world.restart();
    assert.deepEqual(await loginsSince(from, 1), [KEY_LOGIN]);
    await listed(2);
    assert.equal(tvdb.logins.length, from + 1);
  });

  // Each save tests the key with a login of its own first.
  await check('a changed PIN, then a changed key, each lead to one new login at once, and the old key\'s token is not used again', async () => {
    let from = tvdb.logins.length;
    await saveTvdb({ key: TVDB_KEY, pin: PIN });
    assert.deepEqual(await loginsSince(from, 2), [PIN_LOGIN, PIN_LOGIN], 'the PIN: the test of it and one new login');
    from = tvdb.logins.length;
    await saveTvdb({ key: TVDB_KEY, pin: PIN });
    assert.deepEqual(await loginsSince(from, 1), [PIN_LOGIN], 'the same key and PIN saved again: the test alone');
    from = tvdb.logins.length;
    await saveTvdb(TVDB_SUBSCRIBER);
    assert.deepEqual(await loginsSince(from, 2), [SUBSCRIBER_LOGIN, SUBSCRIBER_LOGIN], 'the key: the test of it and one new login');
    assert.deepEqual(await listed(3), [TVDB_TOKENS[TVDB_SUBSCRIBER.key]], 'the next title uses the new key\'s token alone');
    assert.equal(tvdb.logins.length, from + 2);
  });

  await check('with no key, no login is asked', async () => {
    const from = tvdb.logins.length, file = root + '/config/config.json';
    await world.kill();
    const { searchConfig: _gone, ...config } = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(config));
    await world.restart();
    assert.deepEqual(await loginsSince(from, 0), []);
  });

  await check('no log line holds a token, a key or the PIN', async () => {
    const log = world.log();
    assert.match(log, /TVDB token obtained/, 'the logins are in the log');
    for (const secret of [...Object.values(TVDB_TOKENS), TVDB_KEY, TVDB_SUBSCRIBER.key]) assert.ok(!log.includes(secret), `the log holds ${secret}`);
    assert.doesNotMatch(log, new RegExp(`\\b(${PIN}|${TVDB_SUBSCRIBER.pin})\\b`));
  });

  report.status = report.results.every(r => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
}
if (report.status === 'fail' && world) report.server_output = world.log().slice(-4000);
await world?.stop();
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
