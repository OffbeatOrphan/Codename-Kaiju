// The address the settings are opened at, through a real browser: at this computer's own name they just open; at an
// address Codename: Kaiju doesn't know, a page says how to approve it, and following that page's own steps opens them
// there. The Account page lists the approved addresses, and Remove has an Undo. Another website open in the same browser
// gets no answer. Every route and every kind of address is settings-address.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-ADDRESS-001', boundaries: [...UI_WORLD_BOUNDARIES, 'The browser finds every name on loopback, as a home network or a proxy would lead it here'], results: [] };
const check = async (id, fn) => {
  const started = Date.now();
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const CUSTOM = 'kaiju.example.net';
let world, browser;
try {
  world = await createUiWorld({ root });
  const user = await world.setupUser();
  const { port } = new URL(world.base);
  const at = (name) => `http://${name}:${port}`;
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * 127.0.0.1'] });
  const open = async (url, options = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', ...options });
    ctx.setDefaultTimeout(8000);
    const page = await ctx.newPage();
    const answer = await page.goto(url);
    return { ctx, page, answer };
  };
  const signIn = async (page) => {
    await page.getByLabel('Username', { exact: true }).fill(user.username);
    await page.getByLabel('Password', { exact: true }).fill(user.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByText(`Signed in as ${user.username}`).waitFor();
  };
  const clean = async (page) => {
    const { violations } = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`), []);
  };

  await check("at this computer's own name the settings open and sign in, with nothing to approve", async () => {
    for (const name of ['laptop', 'laptop.local', '127.0.0.1']) {
      const { ctx, page } = await open(at(name) + '/account');
      await signIn(page);
      await ctx.close();
    }
  });

  await check('at an address Codename: Kaiju does not know, the page says how to approve it, light and dark, with no sideways movement', async () => {
    for (const colorScheme of ['light', 'dark']) {
      for (const width of [1440, 390]) {
        const { ctx, page, answer } = await open(at(CUSTOM) + '/results', { colorScheme, viewport: { width, height: 844 } });
        assert.equal(answer.status(), 403);
        await page.getByRole('heading', { level: 1, name: "This address isn't approved yet" }).waitFor();
        await page.getByText(`Codename: Kaiju doesn't know ${CUSTOM}:${port}, so its settings stay closed here. Your players keep playing.`).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false);
        assert.match(await page.evaluate(() => getComputedStyle(document.body).fontFamily), /Public Sans/, "the settings app's own look");
        await clean(page);
        await ctx.close();
      }
    }
  });

  await check("on an installed computer that page names the computer's address", async () => {
    const helperFile = root + '/config/helper.json';
    fs.writeFileSync(helperFile, JSON.stringify({ address: '192.168.1.20', port: 1338 }));
    const { ctx, page } = await open(at(CUSTOM));
    assert.equal(await page.getByRole('link').getAttribute('href'), 'http://192.168.1.20:1338/account');
    fs.rmSync(helperFile);
    await ctx.close();
  });

  await check('following its steps opens the settings there', async () => {
    const { ctx, page } = await open(at(CUSTOM));
    await page.getByRole('link').click();
    await signIn(page);
    assert.equal(new URL(page.url()).host, `localhost:${port}`);
    const block = page.getByRole('region', { name: 'Web addresses' });
    await block.getByRole('button', { name: 'Approve' }).click();
    await block.getByText('Type the address, such as https://kaiju.example.org.').waitFor();
    await block.getByLabel('Address to approve').fill(`${CUSTOM}`);
    await block.getByRole('button', { name: 'Approve' }).click();
    await block.getByText(`Approved: these settings open at ${CUSTOM} too.`).waitFor();
    assert.equal(await block.getByLabel('Address to approve').inputValue(), '');
    await clean(page);
    await page.goto(at(CUSTOM) + '/account');
    await signIn(page);
    // The one this page is open at stays: removing it would close the page under the viewer.
    await block.getByRole('button', { name: `Remove ${CUSTOM}` }).click();
    await block.getByText(`You are using ${CUSTOM} now.`, { exact: false }).waitFor();
    await ctx.close();
  });

  await check('Remove takes an address away and Undo brings it back', async () => {
    const { ctx, page } = await open(at('localhost') + '/account');
    await signIn(page);
    const status = () => fetch(world.base + '/health').then(() => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).approvedAddresses);
    const block = page.getByRole('region', { name: 'Web addresses' });
    await block.getByRole('button', { name: `Remove ${CUSTOM}` }).click();
    await block.getByText(`Removed ${CUSTOM}.`).waitFor();
    assert.deepEqual(await status(), []);
    await block.getByRole('button', { name: `Undo removing ${CUSTOM}` }).click();
    await block.getByRole('button', { name: `Remove ${CUSTOM}` }).waitFor();
    assert.deepEqual(await status(), [CUSTOM]);
    await ctx.close();
  });

  await check('the search box finds the approved addresses', async () => {
    const { ctx, page } = await open(at('localhost') + '/account');
    await signIn(page);
    await page.getByRole('combobox').first().fill('custom address');
    await page.getByRole('option', { name: /Web addresses/ }).click();
    await page.waitForFunction(() => document.activeElement?.closest('[data-search-target="web-addresses"]'));
    await ctx.close();
  });

  await check('another website open in the same browser gets no answer, whatever name it uses', async () => {
    const website = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>Another website</p>'));
    await new Promise((r) => website.listen(0, '127.0.0.1', r));
    try {
      for (const name of ['website.example', 'localhost', 'laptop']) {
        const { ctx, page } = await open(`http://${name}:${website.address().port}/`);
        for (const base of [world.base, at('laptop')]) {
          const tried = await page.evaluate(async ([base, body]) => Promise.all([
            fetch(base + '/api/auth/status').then((r) => r.status, () => 'refused'),
            fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then((r) => r.status, () => 'refused'),
          ]), [base, JSON.stringify({ username: user.username, password: user.password })]);
          assert.deepEqual(tried, ['refused', 'refused'], `${name} to ${base}`);
        }
        await ctx.close();
      }
    } finally { website.closeAllConnections(); website.close(); }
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
