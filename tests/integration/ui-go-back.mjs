// Go back to the Version before, through a real browser and the settings folder. The Account
// page offers it while the Kaiju Version Helper names one (`before` in config/helper.json). The click leaves "go back"; the
// helper puts the settings of before that update back, and tells how it goes with `from` the Version left and `to` the one
// gone back to. The real Codename: Kaiju server is started as on a real computer, without the helper's files first.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
  id: 'INT-UI-GO-BACK-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's files written by the test, as the Kaiju Version Helper writes them", "Codename: Kaiju's 5-second look at the update comes every 50 ms, and its clock jumps ahead"],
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
  const env = { CODENAME_KAIJU_VERSION: '0.1.2', ...helper.env };
  world = await createUiWorld({ root, env, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  const { token } = await world.setupUser();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const line = page.getByRole('region', { name: 'New Version' }), going = page.getByRole('region', { name: 'Update', exact: true });
  const part = page.getByRole('region', { name: 'Version', exact: true });
  const goBack = (body, headers = { Authorization: `Bearer ${token}` }) => fetch(world.base + '/api/version/go-back', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const says = (words) => going.getByText(words, { exact: true }).waitFor();
  const button = part.getByRole('button', { name: 'Go back to 0.1.1', exact: true });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const WORKING = 'Going back to 0.1.1: Codename: Kaiju will be back in about a minute.';
  const visit = async () => {
    const said = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/version');
    await page.goto(world.base + '/account');
    await (await said).finished();
    await part.getByText(/^Codename: Kaiju runs 0/).waitFor();
    await wait(100);
  };

  await check('with no Version to go back to, or a wrong one in the file, there is no button and no request', async () => {
    await visit();
    assert.equal(await page.getByRole('button', { name: /Go back/ }).count(), 0);
    for (const before of [null, '', 'v0.1.1', '0.1.2', '0.1.3', 1, '0.1.1\n']) {
      helper.put('helper.json', { address: '192.168.1.20', port: 1337, before });
      await visit();
      assert.equal(await page.getByRole('button', { name: /Go back/ }).count(), 0, String(before));
      assert.equal((await goBack({ version: before })).status, 400, String(before));
    }
    assert.equal(helper.request(), null);
  });

  await check('the Account page offers the Version before, and says that settings changed since are lost and that install links go back too; not without a login', async () => {
    helper.put('helper.json', { address: '192.168.1.20', port: 1337, before: '0.1.1' });
    await visit();
    await button.waitFor();
    assert.equal(await button.evaluate((b) => document.getElementById(b.getAttribute('aria-describedby')).textContent),
      'Going back to 0.1.1 brings back the settings from before the update to 0.1.2. Settings changed since then are lost. Install links go back too: one replaced since then works again, and its new link stops. Versions before 0.5.0 did not require a login: going back can reopen your settings with no sign-in.');
    assert.equal((await goBack({ version: '0.1.1' }, {})).status, 401);
    assert.equal((await goBack({ version: '0.1.0' })).status, 400);
    assert.equal(helper.request(), null);
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
  });

  await check('while a video plays it asks first', async () => {
    helper.renew('playing');
    await button.click();
    const asks = page.getByRole('dialog', { name: 'Go back to Codename: Kaiju 0.1.1' });
    await asks.getByText('A video is playing; it will stop for about a minute. Settings changed since the update to 0.1.2 are lost. Install links go back too: one replaced since then works again, and its new link stops. Versions before 0.5.0 did not require a login: going back can reopen your settings with no sign-in. Go back anyway?', { exact: true }).waitFor();
    assert.equal(helper.request(), null);
    await asks.getByRole('button', { name: 'Go back anyway' }).click();
    await says(WORKING);
    assert.equal(helper.request(), 'go back\n');
    helper.remove('playing');
  });

  await check('a going back that did not work says why and is never tried again by itself', async () => {
    const taken = helper.take();
    helper.tell(taken, 'going back', '0.1.2', '0.1.1');
    await visit();
    await says(WORKING);
    assert.equal(await page.getByRole('button', { name: /Go back|Update now/ }).count(), 0);
    helper.tell(taken, 'nothing changed', '0.1.2', '0.1.1', 'Codename: Kaiju 0.1.1 did not start.');
    await says("Going back to 0.1.1 didn't work. Codename: Kaiju still runs 0.1.2, with your settings.");
    await going.getByText('What failed: Codename: Kaiju 0.1.1 did not start.', { exact: true }).waitFor();
    await going.getByText('You can try again on the Account page.', { exact: true }).waitFor();
    await button.waitFor(); // as that says
    helper.ahead(130);
    await wait(700);
    assert.deepEqual([helper.request(), helper.has('new-helper')], [null, false]);
    await going.getByRole('button', { name: 'Close' }).click();
    await button.waitFor();
  });

  await check('one no helper takes is waited for, then taken back after 10 minutes, with the line to paste', async () => {
    await button.click();
    await says(WORKING);
    helper.ahead(580);
    await wait(500);
    assert.equal(helper.request(), 'go back\n');
    helper.ahead(30);
    await says("Going back to 0.1.1 didn't work. Codename: Kaiju still runs 0.1.2, with your settings.");
    await page.getByLabel('Repair line').waitFor();
    await part.getByText('To go back to 0.1.1, repair updates first', { exact: true }).waitFor();
    assert.equal(await part.getByText(/are lost/).count(), 0, 'the repair loses no settings');
    assert.equal(await going.getByText(/try again/).count(), 0, 'the repair comes first');
    assert.match(await page.getByLabel('Repair line').inputValue(), / repair v0\.1\.2$/);
    assert.deepEqual([helper.request(), helper.has('new-helper')], [null, false]);
    helper.renew('helper-alive');
    await visit();
    await button.waitFor();
  });

  await check('clicked on a page that was open for over 15 minutes, it does not say that Codename: Kaiju is not back', async () => {
    const open = await ctx.newPage();
    await open.clock.install();
    await open.goto(world.base + '/account');
    const late = open.getByRole('button', { name: 'Go back to 0.1.1', exact: true });
    await late.waitFor();
    for (let i = 0; i < 20; i++) await open.clock.fastForward(60_000);
    await late.click();
    const state = open.getByRole('region', { name: 'Update', exact: true });
    await state.getByText(WORKING, { exact: true }).waitFor();
    const taken = helper.take();
    helper.tell(taken, 'going back', '0.1.2', '0.1.1');
    await world.kill();
    for (let i = 0; i < 3; i++) { await open.clock.fastForward(4000); await wait(100); }
    assert.deepEqual([await state.count(), await open.getByRole('region', { name: 'Codename: Kaiju is not back' }).count()], [1, 0]);
    helper.tell(taken, 'nothing changed', '0.1.2', '0.1.1', 'Codename: Kaiju 0.1.1 did not start.');
    await world.restart();
    await wait(2100); // a result of the same 2 seconds would count for the next click
    await open.close();
    await visit();
    await going.getByRole('button', { name: 'Close' }).click();
    await button.waitFor();
  });

  await check('it worked: the page is the old Version\'s and says so; the old click and the old Not now in its settings start and offer nothing', async () => {
    await page.evaluate(() => { window.before = true; });
    await button.click();
    await says(WORKING);
    const taken = helper.take();
    helper.tell(taken, 'going back', '0.1.2', '0.1.1');
    await world.kill();
    // 0.1.1's settings as copied during the update to 0.1.2, half an hour ago: its click was still open.
    const old = Date.parse(taken.clickedAt) - 1_800_000, data = JSON.parse(fs.readFileSync(helper.config + '/config.json', 'utf8'));
    helper.put('config.json', { ...data, notNowVersion: '0.1.0' });
    const click = JSON.parse(fs.readFileSync(helper.config + '/update-click.json', 'utf8')).click;
    helper.put('update-click.json', { click: { to: '0.1.2', from: '0.1.1', open: true, again: false, at: click.at - 1_800_000, askedAt: click.askedAt - 1_800_000, asked: old, first: old } });
    helper.put('helper.json', { address: '192.168.1.20', port: 1337 });
    helper.found('0.1.2');
    env.CODENAME_KAIJU_VERSION = '0.1.1';
    await world.restart();
    await wait(700);
    assert.deepEqual([helper.request(), helper.has('new-helper')], [null, false], 'an old click starts nothing');
    await says(WORKING);
    helper.tell(taken, 'went back', '0.1.2', '0.1.1');
    await says('Codename: Kaiju went back to 0.1.1, with the settings from before the update to 0.1.2.');
    assert.equal(await page.evaluate(() => window.before), undefined, 'loaded again');
    await wait(700);
    assert.deepEqual([helper.request(), helper.has('new-helper')], [null, false], 'nothing is tried again');
    await part.getByText('Codename: Kaiju runs 0.1.1', { exact: true }).waitFor();
    await part.getByText(/^Last update, .*: Codename: Kaiju went back to 0\.1\.1/).waitFor();
  });

  await check('the line does not offer the Version gone back from, also after a restart; the Account page does, and Update now to it works', async () => {
    await going.getByRole('button', { name: 'Close' }).click();
    await going.waitFor({ state: 'detached' });
    await world.restart();
    await visit();
    assert.deepEqual([await line.count(), await page.getByRole('button', { name: /Go back/ }).count()], [0, 0]);
    await part.getByRole('button', { name: 'Update now' }).click();
    await says('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.');
    assert.equal(helper.request(), 'update to 0.1.2\n');
    const taken = helper.take();
    helper.tell(taken, 'updating', '0.1.1', '0.1.2');
    helper.tell(taken, 'updated', '0.1.1', '0.1.2');
    await says('Codename: Kaiju was updated to 0.1.2. Your settings are kept.');
  });
  await check('another website open in the browser can start neither; Codename: Kaiju\'s own page can, by another name and behind a proxy', async () => {
    await going.getByRole('button', { name: 'Close' }).click();
    await going.waitFor({ state: 'detached' });
    env.CODENAME_KAIJU_VERSION = '0.1.2';
    helper.put('helper.json', { address: '192.168.1.20', port: 1337, before: '0.1.1' });
    helper.found('0.1.3');
    await world.restart();
    const { port } = new URL(world.base);
    // A proxy that hands on nothing of the address the browser used.
    const proxy = http.createServer((req, res) => {
      req.pipe(http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${port}` } }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      }));
    });
    const website = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>Another website</p>'));
    try {
      for (const s of [proxy, website]) await new Promise((r) => s.listen(0, '127.0.0.1', r));
      const visitor = await browser.newContext();
      await visitor.addInitScript((t) => localStorage.setItem('auth_token', t), token);
      const other = await visitor.newPage();
      await other.goto(`http://127.0.0.1:${website.address().port}/`);
      const tried = await other.evaluate(async (base) => {
        const say = (path, init) => fetch(base + path, init).then((r) => r.type + r.status, () => 'refused');
        const all = [await say('/health'), await say('/api/version')];
        for (const [what, version] of [['go-back', '0.1.1'], ['update', '0.1.3']]) {
          const body = JSON.stringify({ version, anyway: true });
          for (const path of [`/api/version/${what}`, `/API/Version/${what}/`]) all.push(await say(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('auth_token')}` }, body }));
          await say(`/api/version/${what}`, { method: 'POST', mode: 'no-cors', body });
        }
        return all;
      }, world.base);
      assert.deepEqual(tried, ['refused', 'refused', 'refused', 'refused', 'refused', 'refused']);
      assert.equal(helper.request(), null);
      for (const address of [`http://localhost:${port}`, `http://localhost:${proxy.address().port}`]) {
        await wait(2100);
        await other.goto(address + '/account');
        await other.getByRole('button', { name: 'Go back to 0.1.1', exact: true }).click();
        await other.getByText(WORKING, { exact: true }).waitFor();
        assert.equal(helper.request(), 'go back\n');
        helper.tell(helper.take(), 'nothing changed', '0.1.2', '0.1.1', 'made up');
        await other.getByRole('region', { name: 'Update', exact: true }).getByRole('button', { name: 'Close' }).click();
        await other.getByRole('region', { name: 'Update', exact: true }).waitFor({ state: 'detached' });
      }
      await visitor.close();
    } finally {
      for (const s of [proxy, website]) { s.closeAllConnections(); s.close(); }
    }
  });

  await check('going back to 0.5.0 or newer does not show the pre-0.5.0 no-login warning', async () => {
    env.CODENAME_KAIJU_VERSION = '0.5.1';
    helper.put('helper.json', { address: '192.168.1.20', port: 1337, before: '0.5.0' });
    helper.renew('playing');
    await world.restart();
    await visit();
    await part.getByText('Codename: Kaiju runs 0.5.1', { exact: true }).waitFor();
    const goBack050 = part.getByRole('button', { name: 'Go back to 0.5.0', exact: true });
    await goBack050.waitFor();
    assert.equal(
      await goBack050.evaluate((b) => document.getElementById(b.getAttribute('aria-describedby')).textContent),
      'Going back to 0.5.0 brings back the settings from before the update to 0.5.1. Settings changed since then are lost. Install links go back too: one replaced since then works again, and its new link stops.',
    );
    await goBack050.click();
    const asks = page.getByRole('dialog', { name: 'Go back to Codename: Kaiju 0.5.0' });
    await asks.getByText(
      'A video is playing; it will stop for about a minute. Settings changed since the update to 0.5.1 are lost. Install links go back too: one replaced since then works again, and its new link stops. Go back anyway?',
      { exact: true },
    ).waitFor();
    await asks.getByRole('button', { name: 'Cancel' }).click();
    helper.remove('playing');
    assert.equal(helper.request(), null);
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
