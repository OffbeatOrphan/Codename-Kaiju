// Update now, through a real browser and the settings folder. The click leaves one line in
// config/update-request; the Kaiju Version Helper does the rest and tells how it goes in config/update-result.json. The
// real Codename: Kaiju server is started as on a real computer, without
// the helper's files, as in development and the tests' copies; then the test writes them as the helper does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';
import { helperFiles, until } from './ui-world/helper-files.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-UPDATE-NOW-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's files written by the test, as the Kaiju Version Helper writes them", "Codename: Kaiju's 5-second look at the update comes every 50 ms"],
  results: [],
};
let failed = false;
const check = async (id, fn) => {
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

let world, browser;
try {
  const helper = helperFiles(root);
  const env = { CODENAME_KAIJU_VERSION: '0.1.1', ...helper.env };
  world = await createUiWorld({ root, env, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  const { token } = await world.setupUser();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const line = page.getByRole('region', { name: 'New Version' }), going = page.getByRole('region', { name: 'Update', exact: true });
  const part = page.getByRole('region', { name: 'Version', exact: true });
  const update = (body, headers = { Authorization: `Bearer ${token}` }) => fetch(world.base + '/api/version/update', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const says = (words) => going.getByText(words, { exact: true }).waitFor();
  const clean = async () => {
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width}`);
    }
  };

  await check('without the helper\'s files there is nothing to update to, and no request is left', async () => {
    assert.equal((await update({ version: '0.1.2' })).status, 400);
    assert.deepEqual([helper.request(), helper.has('update-click.json')], [null, false]);
  });

  await check('without a login, and for another number than the one that is out, Update now is refused', async () => {
    helper.found('0.1.2');
    assert.equal((await update({ version: '0.1.2' }, {})).status, 401);
    for (const version of ['0.1.3', '0.1.1', 'go back', null]) assert.equal((await update({ version })).status, 400, String(version));
    assert.equal(helper.request(), null);
  });

  await check('a request that cannot be written says so, and the line stays', async () => {
    await page.goto(world.base + '/status');
    fs.chmodSync(helper.config, 0o555);
    try {
      await line.getByRole('button', { name: 'Update now' }).click();
      await line.getByRole('alert').filter({ hasText: "Not started: Codename: Kaiju couldn't write in its settings folder. Check that the computer's disk is not full, then try again." }).waitFor();
    } finally {
      fs.chmodSync(helper.config, 0o755);
    }
    assert.equal(helper.request(), null);
  });

  await check('while a video plays Update now asks first, and writes the request only on Update anyway', async () => {
    helper.renew('playing');
    for (const where of [line, part]) {
      await page.goto(world.base + '/account');
      await where.getByRole('button', { name: 'Update now' }).click();
      const asks = page.getByRole('dialog', { name: 'Update to Codename: Kaiju 0.1.2' });
      await asks.getByText('A video is playing; it will stop for about a minute. Update anyway?', { exact: true }).waitFor();
      assert.equal(helper.request(), null);
      await asks.getByRole('button', { name: 'Cancel' }).click();
      await asks.waitFor({ state: 'detached' });
      assert.equal(helper.request(), null);
    }
    await line.getByRole('button', { name: 'Update now' }).click();
    await page.getByRole('button', { name: 'Update anyway' }).click();
    await until('the request', () => helper.request() !== null);
    assert.equal(helper.request(), 'update to 0.1.2\n');
    await says('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.');
    helper.remove('update-click.json', 'update-request', 'playing'); // as before the click
    await world.restart();
  });

  let taken;
  await check('with no video playing, or a playing file left over from a crash, it writes the request at once and nothing else', async () => {
    helper.renew('playing', 130);
    await page.goto(world.base + '/status');
    await line.getByRole('button', { name: 'Update now' }).click();
    await says('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.');
    assert.equal(helper.request(), 'update to 0.1.2\n');
    assert.deepEqual([await line.count(), await page.getByRole('dialog').count()], [0, 0]);
    await clean();
    assert.equal((await update({ version: '0.1.2' })).status, 200, 'a second click changes nothing');
  });

  await check('the page waits while Codename: Kaiju still answers, on every page, and no button starts another', async () => {
    taken = helper.take();
    helper.tell(taken, 'updating', '0.1.1', '0.1.2');
    await page.goto(world.base + '/account');
    await says('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.');
    assert.equal(await page.getByRole('button', { name: 'Update now' }).count(), 0);
    await page.waitForTimeout(3500);
    await says('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.');
    assert.equal(helper.request(), null);
  });

  await check('the new Version answers: the page waits for the helper\'s word, then loads the new one\'s pages and says "updated"', async () => {
    env.CODENAME_KAIJU_VERSION = '0.1.2';
    await page.evaluate(() => { window.before = true; });
    await world.restart();
    await page.waitForTimeout(3500);
    await says('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.');
    assert.equal(await page.evaluate(() => window.before), true);
    helper.tell(taken, 'updated', '0.1.1', '0.1.2');
    await says('Codename: Kaiju was updated to 0.1.2. Your settings are kept.');
    assert.equal(await page.evaluate(() => window.before), undefined, 'loaded again');
    await part.getByText('Codename: Kaiju runs 0.1.2', { exact: true }).waitFor();
    await part.getByText(/^Last update, .*: Codename: Kaiju was updated to 0\.1\.2\./).waitFor();
    await clean();
  });

  await check('Close puts the result away for good; the Account page keeps it', async () => {
    await going.getByRole('button', { name: 'Close' }).click();
    await going.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'main');
    await world.restart();
    await page.goto(world.base + '/account');
    await part.getByText(/^Last update, /).waitFor();
    assert.equal(await going.count(), 0);
  });

  await check('a result of another form, or a link, counts as none', async () => {
    for (const text of ['', '[]', '{"state":"updated"}', JSON.stringify({ state: 'exploded', from: '0.1.1', to: '0.1.2', failed: '', again: false, ...taken }),
      JSON.stringify({ state: 'updated', from: '0.1.1', to: '<b>', failed: '', again: false, ...taken })]) {
      helper.put('update-result.json', text);
      const r = await (await fetch(world.base + '/api/version', { headers: { Authorization: `Bearer ${token}` } })).json();
      assert.deepEqual([r.update, r.last], [null, null], text);
    }
    fs.writeFileSync(root + '/elsewhere.json', JSON.stringify({ state: 'updated', from: '0.1.1', to: '0.1.2', failed: '', ...taken }));
    helper.remove('update-result.json');
    fs.symlinkSync(root + '/elsewhere.json', helper.config + '/update-result.json');
    assert.equal((await (await fetch(world.base + '/api/version', { headers: { Authorization: `Bearer ${token}` } })).json()).last, null, 'a link');
  });
  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close();
  if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
  await world?.stop();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
