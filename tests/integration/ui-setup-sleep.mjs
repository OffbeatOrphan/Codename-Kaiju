// The sleep line in first-time setup, through a real browser and the setup state over HTTP. On an installed
// computer the install's check writes into the helper's file (config/helper.json) whether the user's desktop sleeps by
// itself when plugged in; when it does, setup's Install step says in one plain line how to turn that off. The real
// Codename: Kaiju server is started as on a real computer, with no helper's file, then the file written by the test while
// Codename: Kaiju runs, as the Installer writes it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-SETUP-SLEEP-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's file (config/helper.json) written by the test, as the Installer writes it"],
  results: [],
};

let failed = false;
const check = async (id, fn) => {
  const started = Date.now();
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const helperFile = root + '/config/helper.json';
const writeHelperFile = (facts) => fs.writeFileSync(helperFile, JSON.stringify(facts, null, 2) + '\n');
const SLEEP_LINE = 'This computer goes to sleep by itself when plugged in, and the TV loses Codename: Kaiju while it sleeps. '
  + 'To turn it off: Settings → Power → Automatic Suspend, and turn off "When Plugged In".';

let world, browser;
try {
  fs.rmSync(helperFile, { force: true });
  // Mid-setup with the provider, an indexer and a TMDB key passed and the Biome set up: setup's last step, Poke the Beast and install, is open.
  world = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  const user = await world.setupUser();
  const { token } = user;
  await world.setUpBiome(user);
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const state = async () => (await fetch(world.base + '/api/setup/state', { headers: { Authorization: `Bearer ${token}` } })).json();
  /** Setup's Install step, opened afresh; whether it shows the sleep line. */
  const installStepSaysSleep = async () => {
    await page.goto(world.base + '/setup/try');
    const step = page.getByRole('region', { name: 'Install', exact: true });
    await step.getByRole('button', { name: 'Finish setup' }).waitFor();
    return (await step.getByText(SLEEP_LINE, { exact: true }).count()) === 1;
  };

  await check('mid-setup, setup\'s Install step is open', async () => {
    const s = await state();
    assert.equal(s.installUnlocked, true, JSON.stringify(s));
    assert.equal(s.finished, false, JSON.stringify(s));
  });

  await check('without the helper\'s file (development, test runs) the Install step has no sleep line', async () => {
    assert.equal(await installStepSaysSleep(), false);
    assert.equal((await state()).desktopSleepsWhenPluggedIn, false);
  });

  await check('with the install\'s fact that the desktop sleeps when plugged in, the Install step says how to turn it off', async () => {
    writeHelperFile({ desktopSleepsWhenPluggedIn: true, address: '192.168.1.20', port: 1337 });
    assert.equal((await state()).desktopSleepsWhenPluggedIn, true);
    assert.equal(await installStepSaysSleep(), true);
  });

  await check('with the fact that it does not sleep, or a fact not of its form, there is no line', async () => {
    for (const facts of [{ desktopSleepsWhenPluggedIn: false }, { desktopSleepsWhenPluggedIn: 'yes' }, [true]]) {
      writeHelperFile(facts);
      assert.equal((await state()).desktopSleepsWhenPluggedIn, false, JSON.stringify(facts));
      assert.equal(await installStepSaysSleep(), false, JSON.stringify(facts));
    }
  });

  await ctx.close();
  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
  fs.rmSync(helperFile, { force: true });
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
