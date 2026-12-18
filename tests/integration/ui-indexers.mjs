// The Indexers page through a real browser, plus its server calls over HTTP. The
// real Codename: Kaiju server serves the built UI with the world's fakes on loopback, plus two indexers of this suite's own:
// one that reports its daily limits in every search reply (Newznab's <newznab:apilimits>), and one that refuses every
// key but one, as an indexer does after its key was reset. Headless Chromium, signed in, finds the failing indexer
// first with its reason and fixes its key; switches an indexer off (Saved); makes one a backup, which survives a
// restart; removes one and undoes it; adds one from
// the rail's preset list as setup does; reads the title lookups; and sets the indexer proxy under Advanced.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY, INDEXER_KEY, TVDB_SUBSCRIBER } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-INDEXERS-001',
  boundaries: [
    ...UI_WORLD_BOUNDARIES,
    'A fake Newznab indexer that reports its daily limits in each search reply',
    'A fake Newznab indexer that answers "Incorrect user credentials" to every key but one',
  ],
  results: [],
};

const NZBGEEK = 'https://api.nzbgeek.info';
const FIXED_KEY = 'synthetic-refusing-fixed-key';
const CAPS = '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
  + '<movie-search available="yes" supportedParams="q,imdbid,tmdbid"/><tv-search available="yes" supportedParams="q,tvdbid,season,ep"/></searching></caps>';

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

const servers = [];
async function serve(handler) {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return `http://127.0.0.1:${s.address().port}/api`;
}

/** Reports 16 of 100 searches and 3 of 25 downloads used today in every search reply, as nZEDb-based indexers do. */
const limitsIndexer = () => serve((req, res) => {
  const t = new URL(req.url, 'http://x').searchParams.get('t');
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  res.end(t === 'caps' ? CAPS
    : '<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>'
      + '<newznab:apilimits apiCurrent="16" apiMax="100" grabCurrent="3" grabMax="25"/><newznab:response total="0" offset="0"/></channel></rss>');
});

/** Refuses every key but FIXED_KEY with Newznab's error 100 (HTTP 200), as a real indexer does. */
const refusingIndexer = () => serve((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  if (u.searchParams.get('apikey') !== FIXED_KEY) return res.end('<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Incorrect user credentials"/>');
  res.end(u.searchParams.get('t') === 'caps' ? CAPS : '<rss><channel><newznab:response total="0" offset="0"/></channel></rss>');
});

let world, browser;
try {
  const limitsUrl = await limitsIndexer();
  const refusingUrl = await refusingIndexer();
  world = await createUiWorld({
    root,
    presetHosts: [NZBGEEK],
    config: {
      searchConfig: { tmdbApiKey: TMDB_KEY },
      indexers: [
        { name: 'Limits indexer', url: limitsUrl, apiKey: 'synthetic-limits-key', enabled: true },
        { name: 'Refusing indexer', url: refusingUrl, apiKey: 'synthetic-old-key', enabled: true },
      ],
    },
  });
  const { base } = world;
  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null };
  };
  /** The indexers as Codename: Kaiju keeps them: no answer says a key. */
  const savedConfig = () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8'));
  const savedIndexers = () => savedConfig().indexers;
  const savedIndexer = (name) => savedIndexers().find((i) => i.name === name);
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), user.token);
  const page = await ctx.newPage();
  const table = () => page.getByRole('list', { name: 'Your indexers' });
  const row = (name) => table().getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });

  await check('the failing indexer is listed first, with its reason and Update API key', async () => {
    await page.goto(base + '/indexers');
    await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
    await row('Refusing indexer').getByText('Incorrect user credentials').waitFor({ timeout: 30_000 });
    const names = await table().getByRole('heading').allTextContents();
    assert.deepEqual(names, ['Refusing indexer', 'Limits indexer']);
    await row('Refusing indexer').getByText('Failing').first().waitFor();
    await row('Refusing indexer').getByRole('button', { name: 'Update API key' }).waitFor();
    assert.equal(await row('Limits indexer').getByRole('button', { name: 'Update API key' }).count(), 0);
    await row('Limits indexer').getByText('Answering').waitFor();
    await row('Limits indexer').getByText('Asked by IMDb, TMDB, TVDB, and by name').waitFor();
    // Status keeps its check for a minute; the fix below must not leave it saying the indexer fails.
    assert.match((await api('/api/status')).json.connections.indexers.state, /1 failing/);
  });

  const nav = () => page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: /Indexers/ });

  await check('the sidebar counts the failing indexer beside Indexers', async () => {
    await page.waitForFunction(() => [...document.querySelectorAll('nav a')].some((a) => /Indexers\s*1 failing/.test(a.textContent)));
  });

  await check('the page with a failing indexer has zero axe violations and no sideways scroll, light and dark, 1440, 1280 and 390', async () => {
    const found = [];
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [1280, 'light'], [390, 'light'], [390, 'dark']]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.reload();
      await row('Refusing indexer').getByText('Incorrect user credentials').waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${colorScheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      assert.ok(m[0] <= m[1], `${width}: page is ${m[0]}px wide in ${m[1]}px`);
    }
    assert.deepEqual(found, []);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.reload();
    await row('Refusing indexer').getByText('Incorrect user credentials').waitFor();
  });

  // axe does not measure borders.
  await check('a switched-off switch in a failing indexer\'s row has an edge of at least 3:1 on the row, light and dark', async () => {
    const edge = (name) => row(name).getByRole('switch', { name: `${name} as a backup` }).evaluate((sw) => {
      const rgb = (c) => c.match(/^rgb\((\d+), (\d+), (\d+)\)$/).slice(1).map(Number);
      const light = (c) => rgb(c).map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const colour = getComputedStyle(sw).borderTopColor, on = getComputedStyle(sw.closest('li')).backgroundColor;
      if (sw.getAttribute('aria-checked') !== 'false') throw new Error('the switch is on');
      return { colour, on, ratio: on === 'rgba(0, 0, 0, 0)' ? null : (Math.max(light(colour), light(on)) + 0.05) / (Math.min(light(colour), light(on)) + 0.05) };
    });
    const faint = [];
    for (const [colorScheme, rowColour, usualEdge] of [['light', 'rgb(253, 235, 239)', 'rgb(139, 141, 152)'], ['dark', 'rgb(41, 33, 37)', 'rgb(107, 113, 123)']]) {
      await page.emulateMedia({ colorScheme });
      await page.reload(); // the colours at rest, not on their way from the other theme
      await row('Refusing indexer').getByText('Incorrect user credentials').waitFor();
      const failing = await edge('Refusing indexer');
      assert.equal(failing.on, rowColour, `${colorScheme}: the failing row's own colour`);
      if (failing.ratio < 3) faint.push(`${colorScheme}: ${failing.colour} on ${failing.on} is ${failing.ratio.toFixed(2)}:1`);
      if (colorScheme === 'dark') assert.equal(failing.colour, usualEdge, 'dark: the failing row keeps the usual edge');
      assert.equal((await edge('Limits indexer')).colour, usualEdge, `${colorScheme}: another row keeps the usual edge`);
    }
    await page.emulateMedia({ colorScheme: 'light' });
    assert.deepEqual(faint, []);
  });

  await check('used today: what the indexer reports in a search reply shows as searches and downloads of its limits', async () => {
    await row('Limits indexer').getByText('Not reported').waitFor();
    const r = await fetch(`${base}/${user.manifestKey}/stream/movie/tt0133093.json`, { signal: AbortSignal.timeout(60_000) });
    assert.equal(r.status, 200, 'the stream list answered');
    await page.reload();
    await row('Refusing indexer').getByText('Incorrect user credentials').waitFor();
    const used = row('Limits indexer');
    await used.getByRole('meter', { name: 'Searches' }).waitFor();
    assert.equal(await used.getByRole('meter', { name: 'Searches' }).getAttribute('aria-valuetext'), '16 of 100');
    assert.equal(await used.getByRole('meter', { name: 'Downloads' }).getAttribute('aria-valuetext'), '3 of 25');
  });

  await check('Update API key: a wrong key is refused in words and kept; the right one is saved after a test search, and the row answers', async () => {
    await row('Refusing indexer').getByRole('button', { name: 'Update API key' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit Refusing indexer' });
    await dialog.waitFor();
    assert.equal(await dialog.getByLabel('API address').inputValue(), new URL(refusingUrl).href);
    await dialog.getByLabel('API key').fill('still-wrong');
    await dialog.getByRole('button', { name: 'Save and run a test search' }).click();
    await dialog.getByRole('status').getByText('Test search failed: the indexer answered “Incorrect user credentials”.').waitFor();
    assert.equal(await dialog.getByLabel('API key').inputValue(), 'still-wrong');
    assert.equal(savedIndexer('Refusing indexer').apiKey, 'synthetic-old-key');
    await dialog.getByLabel('API key').fill(FIXED_KEY);
    await dialog.getByRole('button', { name: 'Save and run a test search' }).click();
    await dialog.getByRole('status').getByText('Saved. The test search worked.').waitFor();
    assert.equal(savedIndexer('Refusing indexer').apiKey, FIXED_KEY);
    // A new address without its key: the form says so, and nothing is saved.
    await dialog.getByLabel('API key').fill('');
    await dialog.getByLabel('API address').fill('http://127.0.0.1:9/api');
    await dialog.getByRole('button', { name: 'Save and run a test search' }).click();
    await dialog.getByText('Paste the API key too: a new address needs its key again.').waitFor();
    assert.deepEqual([savedIndexer('Refusing indexer').apiKey, savedIndexer('Refusing indexer').url.startsWith(refusingUrl.replace(/\/$/, ''))], [FIXED_KEY, true]);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await row('Refusing indexer').getByText('Answering').waitFor();
    assert.equal(await row('Refusing indexer').getByRole('button', { name: 'Update API key' }).count(), 0);
    await page.waitForFunction(() => [...document.querySelectorAll('nav a')].some((a) => /^Indexers$/.test(a.textContent.trim())));
    assert.equal((await api('/api/status')).json.connections.indexers.state, '2 answering', 'Status checks again after the fix');
  });

  await check('switching an indexer off saves at once and says Saved; on again, the same', async () => {
    const sw = row('Limits indexer').getByRole('switch', { name: 'Use Limits indexer' });
    await sw.click();
    await row('Limits indexer').getByRole('status').getByText('Saved').waitFor();
    assert.equal((await api('/api/indexers')).json.find((i) => i.name === 'Limits indexer').enabled, false);
    await row('Limits indexer').getByText('Search skips it').waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    await page.reload();
    await row('Limits indexer').getByText('Search skips it').waitFor();
    await row('Limits indexer').getByRole('switch', { name: 'Use Limits indexer' }).click();
    await row('Limits indexer').getByRole('status').getByText('Saved').waitFor();
    assert.equal((await api('/api/indexers')).json.find((i) => i.name === 'Limits indexer').enabled, true);
    await row('Limits indexer').getByText('Answering').waitFor();
  });

  await check('the Backup switch: off by default; on, it saves at once, says Saved and survives a restart', async () => {
    await page.reload(); // the On switch's Saved above is gone
    const backup = () => row('Limits indexer').getByRole('switch', { name: 'Limits indexer as a backup' });
    assert.equal(await backup().getAttribute('aria-checked'), 'false', 'off by default');
    assert.equal((await api('/api/indexers')).json.find((i) => i.name === 'Limits indexer').backup ?? false, false);
    await backup().click();
    await row('Limits indexer').getByRole('status').getByText('Saved').waitFor();
    assert.equal(await backup().getAttribute('aria-checked'), 'true');
    assert.equal(JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).indexers.find((i) => i.name === 'Limits indexer').backup, true, 'saved in the indexer\'s config');
    await row('Limits indexer').getByText('Asked only when your other indexers find nothing sure').waitFor();
    await world.restart();
    await page.reload();
    await backup().waitFor();
    assert.equal(await backup().getAttribute('aria-checked'), 'true', 'still a backup after a restart');
    assert.equal((await api('/api/indexers')).json.find((i) => i.name === 'Limits indexer').backup, true);
    assert.equal(await row('Refusing indexer').getByRole('switch', { name: 'Refusing indexer as a backup' }).getAttribute('aria-checked'), 'false', 'the other stays asked first');
    await backup().click();
    await row('Limits indexer').getByRole('status').getByText('Saved').waitFor();
    assert.equal((await api('/api/indexers')).json.find((i) => i.name === 'Limits indexer').backup, false);
  });

  await check('Remove offers "Removed. Undo", never a confirm box; Undo puts the indexer back where it was, as it was', async () => {
    const before = savedIndexers();
    let dialogs = 0;
    page.on('dialog', (d) => { dialogs++; void d.dismiss(); });
    await row('Limits indexer').getByRole('button', { name: 'Remove Limits indexer' }).click();
    await table().getByText('Removed Limits indexer.').waitFor();
    assert.deepEqual((await api('/api/indexers')).json.map((i) => i.name), before.filter((i) => i.name !== 'Limits indexer').map((i) => i.name));
    await page.waitForFunction(() => document.activeElement?.textContent?.startsWith('Undo'));
    await table().getByRole('button', { name: /^Undo/ }).click();
    await row('Limits indexer').waitFor();
    assert.equal(await table().getByText('Removed Limits indexer.').count(), 0);
    assert.deepEqual(savedIndexers(), before, 'its key too');
    assert.equal(dialogs, 0, 'no alert or confirm');
  });

  await check('Remove of an indexer already removed elsewhere says why in words, and the table shows it gone', async () => {
    const gone = await api('/api/indexers/' + encodeURIComponent('Limits indexer') + '/remove', { method: 'POST', body: '{}' });
    assert.equal(gone.status, 200, JSON.stringify(gone.json));
    try {
      await row('Limits indexer').getByRole('button', { name: 'Remove Limits indexer' }).click();
      await page.getByRole('alert').getByText(/Not removed: .*Limits indexer/).waitFor();
      await row('Limits indexer').waitFor({ state: 'detached' });
    } finally {
      await api('/api/indexers/restore', { method: 'POST', body: JSON.stringify({ undo: gone.json.undo }) });
      await page.reload();
      await row('Limits indexer').waitFor();
    }
  });

  await check('adding from the rail works as in setup: pick a preset, paste the key, a test search, then it is in the table', async () => {
    const rail = page.getByRole('region', { name: 'Add indexer' });
    await rail.getByLabel('Search indexers').fill('geek');
    await rail.getByRole('button', { name: /NZBGeek/ }).click();
    await rail.getByLabel('API key').fill('not-the-indexer-key');
    await rail.getByRole('button', { name: 'Add and run a test search' }).click();
    await rail.getByRole('status').getByText('Test search failed: the indexer answered “Incorrect user credentials”.').waitFor();
    assert.equal((await api('/api/indexers')).json.some((i) => i.name === 'NZBGeek'), false);
    await rail.getByLabel('API key').fill(INDEXER_KEY);
    await rail.getByRole('button', { name: 'Add and run a test search' }).click();
    await rail.getByRole('status').getByText('NZBGeek is added. The test search worked.').waitFor();
    await row('NZBGeek').getByText('api.nzbgeek.info').waitFor();
    const kept = savedIndexer('NZBGeek');
    assert.deepEqual([kept.url, kept.apiKey, kept.enabled], [NZBGEEK + '/api', INDEXER_KEY, true]);
    await page.waitForFunction(() => document.activeElement?.getAttribute('placeholder') === 'Search indexers');
  });

  await check('title lookups: TMDB says its key works; TVDB is set up with a subscriber key and PIN and then says it works', async () => {
    const lookups = page.getByRole('region', { name: 'Finding titles' });
    await lookups.getByRole('listitem').filter({ hasText: 'TMDB' }).getByText('Key works').waitFor();
    await lookups.getByRole('listitem').filter({ hasText: 'TVDB' }).getByText('Not set').waitFor();
    await lookups.getByRole('button', { name: 'Set up TVDB' }).click();
    const dialog = page.getByRole('dialog', { name: 'TVDB key (optional)' });
    await dialog.getByLabel('TVDB key').fill(TVDB_SUBSCRIBER.key);
    await dialog.getByLabel(/PIN/).fill(TVDB_SUBSCRIBER.pin);
    await dialog.getByRole('button', { name: 'Save and test' }).click();
    await dialog.getByRole('status').getByText('Key works').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement?.textContent?.startsWith('Set up TVDB') || document.activeElement?.textContent?.startsWith('Change key'));
    await lookups.getByRole('listitem').filter({ hasText: 'TVDB' }).getByText('Key works').waitFor();
  });

  await check('Advanced is closed by default; the indexer proxy saves its address and the indexers that use it', async () => {
    const trigger = page.getByRole('button', { name: /Indexer proxy/ });
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.getByLabel('Proxy address').count(), 0);
    await trigger.click();
    await page.getByLabel('Proxy address').fill('socks5://10.0.0.2:1080');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Enter the proxy as a full web address, like http://10.0.0.2:8888.').waitFor();
    await page.getByLabel('Proxy address').fill('http://127.0.0.1:9');
    for (const n of ['Limits indexer', 'NZBGeek']) await page.getByRole('checkbox', { name: n }).uncheck();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Saved. Searches to 1 indexer go through the proxy.').waitFor();
    await row('Refusing indexer').getByText('through the proxy', { exact: false }).waitFor();
    assert.equal(await row('Limits indexer').getByText('through the proxy', { exact: false }).count(), 0);
    await trigger.click();
    await trigger.getByText('On for Refusing indexer').waitFor();
    await trigger.click();
    await page.getByLabel('Proxy address').fill('');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Saved. The proxy is off.').waitFor();
  });

  await check('a proxy with a login: the page says it is saved, never shows it, and a save of another choice keeps it', async () => {
    const PROXY = 'http://name:synthetic-proxy-password@127.0.0.1:9';
    const address = page.getByLabel('Proxy address');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await address.fill(PROXY);
    await save.click();
    await page.getByText(/^Saved\. Searches to \d indexers? go through the proxy\.$/).waitFor();
    await page.reload();
    await row('Limits indexer').waitFor();
    await page.getByRole('button', { name: /Indexer proxy/ }).click();
    await page.getByText('Its username and password are saved.', { exact: false }).waitFor();
    assert.equal(await address.inputValue(), 'http://127.0.0.1:9');
    assert.ok(!(await page.content()).includes('synthetic-proxy-password'));
    const box = page.getByRole('checkbox', { name: 'Limits indexer' });
    const was = await box.isChecked();
    await box.setChecked(!was);
    await save.click();
    await page.getByText(/^Saved\. Searches to \d indexers? go through the proxy\.$/).waitFor();
    assert.deepEqual([savedConfig().proxyUrl, savedConfig().proxyIndexers['Limits indexer']], [PROXY, !was]);
    await address.fill('http://127.0.0.2:9');
    await save.click();
    await page.getByText('Type the new proxy address with its own username and password', { exact: false }).waitFor();
    assert.equal(savedConfig().proxyUrl, PROXY);
    await address.fill('');
    await save.click();
    await page.getByText('Saved. The proxy is off.').waitFor();
  });

  await check('the search box finds an indexer and the indexer proxy, and lands on each', async () => {
    const box = page.getByRole('combobox', { name: /Search/ });
    await box.click();
    await box.fill('limits');
    await page.getByRole('option', { name: /Limits indexer/ }).click();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Limits indexer');
    await box.click();
    await box.fill('proxy');
    await page.getByRole('option', { name: /Indexer proxy/ }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-search-target') === 'indexer-proxy');
  });

  await check('Undo of an unknown removal, and a switch of an unknown indexer, say why in words', async () => {
    const post = (path, json) => api(path, { method: 'POST', body: JSON.stringify(json) });
    const undo = await post('/api/indexers/restore', { undo: 'nothing' });
    assert.deepEqual(undo, { status: 410, json: { ok: false, message: 'This removal can no longer be undone. Add the indexer again.' } });
    const flip = await post('/api/indexers/Nobody/switch', { on: false });
    assert.deepEqual(flip, { status: 404, json: { ok: false, message: 'There is no indexer called Nobody. Reload the page to see your indexers.' } });
    const backup = await post('/api/indexers/Nobody/backup', { on: true });
    assert.deepEqual(backup, { status: 404, json: { ok: false, message: 'There is no indexer called Nobody. Reload the page to see your indexers.' } });
    assert.deepEqual(await post('/api/indexers/Limits%20indexer/backup', { on: 'yes' }), { status: 400, json: { ok: false, message: 'Say on or off.' } });
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
