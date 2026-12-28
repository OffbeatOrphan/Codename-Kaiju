// Codename: Kaiju repairs the Kaiju Version Helper, through a real browser and the settings folder.
// The helper renews config/helper-alive every minute. When it stays old for 10 minutes while Codename: Kaiju runs, Codename: Kaiju
// fetches the newest Version's helper and leaves it in config/new-helper/ for the rescue program, at most once a day.
// When that does not help, every settings page shows one line to paste in a terminal. The real Codename: Kaiju server is
// started as on a real computer: first without helper-alive, as in
// development and the tests' copies. GitHub's Releases list is a stand-in on loopback, and Codename: Kaiju's one-minute timers
// run every 50 ms, so 10 minutes are half a second.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-HELPER-REPAIR-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "config/helper-alive written by the test, as the Kaiju Version Helper renews it",
    "A stand-in for GitHub's Releases list and downloads", 'One-minute timers in Codename: Kaiju run every 50 ms'],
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, ok, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(25)) if (await ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};

const FILES = ['codename_kaiju.py', 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig'];
let releases = [], listUp = true, listAsked = 0;
const github = http.createServer((req, res) => {
  if (req.url.endsWith('/releases')) {
    listAsked++;
    res.writeHead(listUp ? 200 : 503).end(listUp ? JSON.stringify(releases) : '');
  } else res.end(req.url.slice(1)); // a file's text says which Release's it is
});
await new Promise((r) => github.listen(0, '127.0.0.1', r));
const gh = `http://127.0.0.1:${github.address().port}`;
const release = (tag, { files = FILES, ...more } = {}) => ({ tag_name: tag, draft: false, prerelease: false,
  assets: files.map((name) => ({ name, browser_download_url: `${gh}/${tag}/${name}` })), ...more });

const config = root + '/config', alive = config + '/helper-alive', left = config + '/new-helper', state = config + '/helper-repair.json';
let minute = 0;
const renew = () => { fs.writeFileSync(alive, ''); fs.utimesSync(alive, 1_800_000_000, 1_800_000_000 + 60 * ++minute); };
const leftFrom = () => fs.readdirSync(left).sort().map((f) => fs.readFileSync(`${left}/${f}`, 'utf8'));
/** The rescue program empties the folder; the day's one try is free again (or `tried` is kept), and Codename: Kaiju starts with `version`. */
const env = { CODENAME_KAIJU_VERSION: '0.1.1',
  NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent('const s=globalThis.setInterval;globalThis.setInterval=(f,ms,...a)=>s(f,ms===60000?50:ms,...a);') };
const again = async (version, tried) => {
  env.CODENAME_KAIJU_VERSION = version;
  for (const f of [left, state]) fs.rmSync(f, { recursive: true, force: true });
  if (tried) fs.writeFileSync(state, JSON.stringify(tried));
  await world.restart();
};

let world, browser;
try {
  world = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } }, redirects: { 'https://api.github.com': gh }, env });
  const { token } = await world.setupUser();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const line = async () => (await (await fetch(world.base + '/api/helper', { headers: { Authorization: `Bearer ${token}` } })).json()).line;
  releases = [release('v0.1.2'), release('v0.1.3'), release('v0.1.0'), release('v0.1.4', { files: FILES.slice(0, 2) }),
    release('v0.1.5', { prerelease: true }), release('v0.1.6-test.1'), release('v0.1.7', { draft: true }), release('../v9.9.9')];

  await check('without helper-alive (development, test runs) nothing is fetched or shown', async () => {
    await wait(1500);
    assert.deepEqual([listAsked, fs.existsSync(left), await line()], [0, false, null]);
  });

  await check('while the helper renews the file nothing is fetched', async () => {
    for (let i = 0; i < 20; i++) { renew(); await wait(100); }
    assert.equal(listAsked, 0);
  });

  await check('a helper silent for 10 minutes: the newest signed, published Version\'s is left whole, once a day', async () => {
    await until('new-helper', () => fs.existsSync(left));
    assert.deepEqual(leftFrom(), FILES.slice().sort().map((f) => `v0.1.3/${f}`));
    await wait(1500);
    assert.equal(listAsked, 1);
    assert.deepEqual(fs.readdirSync(config).filter((f) => f.endsWith('.part')), []);
  });

  await check('when that did not help, a page shows the one line to paste, for the newest Version', async () => {
    const want = `python3 -I -c "import urllib.request; urllib.request.urlretrieve('https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download/v0.1.3/codename_kaiju.py', 'codename_kaiju.py')" && sudo python3 -I codename_kaiju.py repair v0.1.3`;
    await until('the line', async () => (await line()) !== null);
    // A newer Version is out too.
    fs.writeFileSync(config + '/newest-version.json', JSON.stringify({ version: '0.1.3', notes: 'Made-up notes.', lookedAt: '2026-12-06T10:00:00Z',
      place: 'https://api.github.com/repos/OffbeatOrphan/Codename-Kaiju/releases' }));
    for (const at of ['/status', '/account']) {
      await page.goto(world.base + at);
      await page.getByRole('heading', { name: 'Updates need a repair' }).waitFor();
      assert.equal(await page.getByLabel('Repair line').inputValue(), want);
      const panel = page.getByRole('region', { name: 'Updates need a repair' });
      for (const words of ['Films still play, but the computer can fall asleep during one.',
        'type the computer\'s password when asked. Your settings are kept. This box goes away a few minutes later.']) await panel.getByText(words).waitFor({ timeout: 5000 });
      const newer = page.getByRole('region', { name: 'New Version' });
      await newer.waitFor();
      const [a, b, c] = await Promise.all([newer, panel, page.getByRole('search')].map((x) => x.boundingBox()));
      assert.ok(a.y < b.y && b.y < c.y && a.width === b.width, `the newer Version, the repair, the search box: ${JSON.stringify([a, b, c])}`);
      assert.equal(await page.getByRole('button', { name: 'Update now' }).count(), 0, 'an update cannot work before the repair');
      assert.equal(await page.getByText('Repair updates first', { exact: true }).count(), at === '/account' ? 2 : 1);
      assert.deepEqual(await newer.getByRole('button').allTextContents(), ['What changed', 'Not now']);
    }
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width}`);
    }
    assert.equal((await fetch(world.base + '/api/helper')).status, 401, 'behind the login');
  });

  await check('Copy line says what happened; only a copy that worked has the tick', async () => {
    const said = page.getByRole('region', { name: 'Updates need a repair' }).getByRole('status');
    for (const [works, words, ticks] of [[false, 'Selected: press Ctrl+C to copy it.', 0], [true, 'Copied.', 1]]) {
      await page.evaluate((ok) => Object.defineProperty(navigator, 'clipboard', { configurable: true,
        value: { writeText: () => (ok ? Promise.resolve() : Promise.reject(new Error('no clipboard'))) } }), works);
      await page.getByRole('button', { name: 'Copy line' }).click();
      await said.getByText(words, { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await said.locator('svg').count(), ticks, words);
    }
  });

  await check('Codename: Kaiju restarted the same day fetches nothing again and still shows the line', async () => {
    await world.restart();
    await until('the line', async () => (await line()) !== null);
    assert.equal(listAsked, 1);
  });

  await check('the helper is back: the line goes, and Update now comes back by itself on a page left open', async () => {
    const open = await ctx.newPage();
    await open.clock.install();
    await open.goto(world.base + '/status');
    await open.getByText('Repair updates first', { exact: true }).waitFor({ timeout: 5000 });
    renew();
    await until('no line', async () => { renew(); return (await line()) === null; });
    await open.clock.fastForward(61_000); // the page asks once a minute
    await open.getByRole('button', { name: 'Update now' }).waitFor({ timeout: 5000 });
    assert.equal(await open.getByLabel('Repair line').count(), 0);
    await open.close();
    await page.goto(world.base + '/account');
    await page.getByRole('heading', { name: 'Account', exact: true }).waitFor();
    assert.equal(await page.getByLabel('Repair line').count(), 0);
  });

  await check('a Test Version takes the highest of any kind', async () => {
    await again('0.1.1-test.1');
    await until('new-helper', () => fs.existsSync(left));
    assert.equal(leftFrom()[0].split('/')[0], 'v0.1.6-test.1');
  });

  await check('a Version older than the one that runs is never left, and the line names the one that runs', async () => {
    await again('0.2.0');
    await until('the line', async () => (await line()) !== null);
    assert.equal(fs.existsSync(left), false);
    assert.match(await line(), / repair v0\.2\.0$/);
  });

  await check('the line never names an older Version that was fetched before an update', async () => {
    listUp = false;
    await again('0.2.0', { at: 0, left: true, tag: 'v0.1.3' });
    await until('the line', async () => (await line()) !== null);
    assert.match(await line(), / repair v0\.2\.0$/);
    await again('0.1.2', { at: 0, left: true, tag: 'v0.1.3' });
    await until('the line', async () => (await line()) !== null);
    assert.match(await line(), / repair v0\.1\.3$/);
  });

  await check('GitHub not answering leaves nothing, is not asked again within the hour, and the line is shown', async () => {
    listUp = false;
    await again('0.1.1');
    const before = listAsked;
    await until('the line', async () => (await line()) !== null);
    assert.deepEqual([listAsked - before, fs.existsSync(left)], [1, false]);
  });

  await check('the list is read where the helper last said it is, and nothing but the Version\'s number goes from the settings folder into the line', async () => {
    listUp = true;
    fs.writeFileSync(config + '/newest-version.json', JSON.stringify({ version: null, place: `${gh}/moved';reboot;'/releases` }));
    releases = [release('v0.1.8')];
    await again('0.1.1');
    await until('the line', async () => (await line()) !== null);
    assert.equal(leftFrom()[0].split('/')[0], 'v0.1.8');
    assert.ok(!(await line()).includes('reboot'));
    // A place of GitHub's form with another repo's name: the line keeps the address written in the code.
    fs.writeFileSync(config + '/newest-version.json', JSON.stringify({ version: null, place: 'https://api.github.com/repos/Someone-Else/Other-Repo/releases' }));
    assert.equal(await line(), `python3 -I -c "import urllib.request; urllib.request.urlretrieve('https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download/v0.1.8/codename_kaiju.py', 'codename_kaiju.py')" && sudo python3 -I codename_kaiju.py repair v0.1.8`);
  });
  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close();
  if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
  await world?.stop();
  github.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
