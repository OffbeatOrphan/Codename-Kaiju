// Setup's Connect step, parts 2–4, through a real browser, plus the TVDB login over HTTP.
// The real Codename: Kaiju server serves the built UI on an install whose login and Usenet provider are made, with
// no TMDB key, no indexer and no TVDB key. TMDB and TVDB are fakes; NZBGeek's real address goes to a fake indexer that
// checks the key. Headless Chromium, as a first-time viewer, gets a bad TMDB key refused with the reason and a good one
// passed; searches the indexer presets, has a wrong indexer key refused with the indexer's reason, adds NZBGeek with
// the right one, and adds a second indexer by hand; sees the way to the Biome open with TVDB skipped; and saves a TVDB subscriber
// key with its PIN.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY, TVDB_KEY, TVDB_SUBSCRIBER, INDEXER_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-CONNECT-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const NZBGEEK = 'https://api.nzbgeek.info';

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

let world, browser;
try {
  // The provider stays as the world writes it (the fake news server), so only parts 2–4 are left.
  world = await createUiWorld({ root, config: { indexers: [] }, presetHosts: [NZBGEEK] });
  const { base, tvdb, keyedIndexer } = world;
  const { token } = await world.setupUser();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
    return { status: r.status, json: await r.json() };
  };
  const part = (name) => page.getByRole('region', { name });
  const tmdb = () => part(/TMDB key/);
  const ix = () => part(/First indexer/);
  const tv = () => part(/TVDB key/);
  const presets = () => ix().getByRole('list', { name: 'Indexers you can add' }).getByRole('button');

  await check('Connect walks through getting a TMDB key, with links that open TMDB', async () => {
    await page.goto(base + '/setup/connect');
    await page.locator('main h1').filter({ hasText: 'Connect' }).waitFor();
    const signup = tmdb().getByRole('link', { name: /themoviedb\.org/ }).first();
    assert.equal(await signup.getAttribute('href'), 'https://www.themoviedb.org/signup');
    assert.equal(await signup.getAttribute('target'), '_blank');
    await tmdb().getByText('API Read Access Token', { exact: false }).first().waitFor();
  });

  await check('a bad TMDB key shows the reason, keeps the key typed, and saves nothing', async () => {
    await tmdb().getByLabel('API Read Access Token').fill('eyJ-not-the-key');
    await tmdb().getByRole('button', { name: 'Save and test' }).click();
    await tmdb().getByRole('status').getByText('TMDB says this key is not valid').waitFor();
    assert.equal(await tmdb().getByLabel('API Read Access Token').inputValue(), 'eyJ-not-the-key');
    assert.deepEqual((await api('/api/lookups')).json.tmdb, { saved: false });
    assert.equal((await api('/api/setup/state')).json.passed.tmdb, false);
    await part(/TMDB key/).getByText('Test failed').first().waitFor();
  });

  await check('a good TMDB key shows Key works and passes the TMDB part', async () => {
    await tmdb().getByLabel('API Read Access Token').fill(TMDB_KEY);
    await tmdb().getByRole('button', { name: 'Save and test' }).click();
    await tmdb().getByRole('status').getByText('Key works').waitFor();
    assert.deepEqual((await api('/api/lookups')).json.tmdb, { saved: true });
    assert.equal((await api('/api/setup/state')).json.passed.tmdb, true);
    await tmdb().getByText('Passed').first().waitFor();
  });

  await check('typing in the preset search narrows the list', async () => {
    const all = await presets().count();
    assert.ok(all >= 10, `the full list shows ${all} presets`);
    await ix().getByLabel('Search indexers').fill('geek');
    await ix().getByRole('button', { name: /NZBGeek/ }).waitFor();
    assert.equal(await presets().count(), 1);
    await ix().getByLabel('Search indexers').fill('no such indexer');
    await ix().getByText('No indexer called', { exact: false }).waitFor();
    assert.equal(await presets().count(), 0);
    await ix().getByLabel('Search indexers').fill('GEEK');
    assert.equal(await presets().count(), 1);
  });

  await check('a refused key shows the indexer\'s reason, keeps the key, and adds nothing', async () => {
    await ix().getByRole('button', { name: /NZBGeek/ }).click();
    await ix().getByText('api.nzbgeek.info', { exact: false }).first().waitFor();
    await ix().getByLabel('API key').fill('not-the-indexer-key');
    await ix().getByRole('button', { name: 'Add and run a test search' }).click();
    await ix().getByRole('status').getByText('Test search failed: the indexer answered “Incorrect user credentials”.').waitFor();
    assert.equal(await ix().getByLabel('API key').inputValue(), 'not-the-indexer-key');
    assert.deepEqual((await api('/api/indexers')).json, []);
    assert.deepEqual(keyedIndexer.asked.map((a) => [a.t, a.apikey, a.path]), [['search', 'not-the-indexer-key', '/api']]);
    // "Choose another" gives focus back to the preset search, not the top of the page.
    await ix().getByRole('button', { name: 'Choose another' }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('placeholder') === 'Search indexers');
    await ix().getByRole('button', { name: /NZBGeek/ }).click();
  });

  await check('picking a preset and a good key adds the indexer after a passing test search', async () => {
    await ix().getByLabel('API key').fill(INDEXER_KEY);
    await ix().getByRole('button', { name: 'Add and run a test search' }).click();
    await ix().getByRole('status').getByText('NZBGeek is added. The test search worked.').waitFor();
    const kept = (await api('/api/indexers')).json;
    assert.deepEqual(kept.map((i) => [i.name, i.url, i.hasKey, i.enabled]), [['NZBGeek', NZBGEEK + '/api', true, true]]);
    assert.equal(JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).indexers[0].apiKey, INDEXER_KEY);
    assert.deepEqual(kept[0].caps?.tvSearchParams, ['q', 'tvdbid', 'season', 'ep'], 'its caps were read when it was added');
    assert.equal(keyedIndexer.asked.filter((a) => a.t === 'search' && a.apikey === INDEXER_KEY).length, 1, 'the test search ran before the save');
    assert.equal((await api('/api/setup/state')).json.passed.indexer, true);
    await page.waitForFunction(() => document.activeElement?.textContent === 'Add another indexer');
  });

  await check('with TVDB skipped, Connect is done and Next: Set up your Biome is open', async () => {
    const state = (await api('/api/setup/state')).json;
    assert.deepEqual([state.passed.tvdb, state.needed, state.installUnlocked], [false, ['biome'], false]);
    await tv().getByText('Optional').first().waitFor();
    const next = page.getByRole('button', { name: 'Next: Set up your Biome' });
    await page.getByText('Everything needed is connected.').waitFor();
    assert.equal(await next.isEnabled(), true);
  });

  await check('manual entry: an indexer not in the list is added by its Newznab address', async () => {
    await ix().getByRole('button', { name: 'Add another indexer' }).click();
    await ix().getByRole('button', { name: 'Cancel' }).click();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Add another indexer');
    await ix().getByRole('button', { name: 'Add another indexer' }).click();
    await ix().getByRole('button', { name: 'Not in the list? Enter it manually' }).click();
    await ix().getByLabel('Name').fill('My indexer');
    await ix().getByLabel('API address').fill(keyedIndexer.url + '/api');
    await ix().getByLabel('API key').fill(INDEXER_KEY);
    await ix().getByRole('button', { name: 'Add and run a test search' }).click();
    await ix().getByRole('status').getByText('My indexer is added. The test search worked.').waitFor();
    const kept = (await api('/api/indexers')).json;
    assert.deepEqual(kept.map((i) => [i.name, i.url]), [['NZBGeek', NZBGEEK + '/api'], ['My indexer', keyedIndexer.url + '/api']]);
  });

  await check('TVDB: a subscriber key without its PIN is refused with the reason; with the PIN it works and sends pin', async () => {
    await tv().getByText('free for personal use if TVDB approves it', { exact: false }).waitFor();
    await tv().getByLabel('TVDB key').fill(TVDB_SUBSCRIBER.key);
    await tv().getByRole('button', { name: 'Save and test' }).click();
    await tv().getByRole('status').getByText('TVDB says this key is not valid. If it is a subscriber key, add your PIN.').waitFor();
    assert.deepEqual(tvdb.logins.at(-1), { apikey: TVDB_SUBSCRIBER.key });
    assert.equal((await api('/api/setup/state')).json.passed.tvdb, false);
    assert.equal(await tv().getByText('Test failed').count(), 0, 'optional TVDB is not marked as a failed part; its footer says why');
    await tv().getByText('Optional').first().waitFor();
    await tv().getByLabel(/PIN/).fill(TVDB_SUBSCRIBER.pin);
    await tv().getByRole('button', { name: 'Save and test' }).click();
    await tv().getByRole('status').getByText('Key works').waitFor();
    assert.deepEqual(tvdb.logins.at(-1), { apikey: TVDB_SUBSCRIBER.key, pin: TVDB_SUBSCRIBER.pin });
    assert.deepEqual((await api('/api/lookups')).json.tvdb, { saved: true, hasPin: true });
  });

  await check('the TVDB Save and test sends pin when one is given and leaves it out when not', async () => {
    const before = tvdb.logins.length;
    assert.equal((await api('/api/lookups/tvdb', { method: 'POST', body: JSON.stringify({ key: TVDB_KEY }) })).status, 200);
    assert.equal((await api('/api/lookups/tvdb', { method: 'POST', body: JSON.stringify({ key: TVDB_KEY, pin: '  ' }) })).status, 200);
    const r = await api('/api/lookups/tvdb', { method: 'POST', body: JSON.stringify({ key: TVDB_SUBSCRIBER.key, pin: TVDB_SUBSCRIBER.pin }) });
    assert.deepEqual(r, { status: 200, json: { ok: true, message: 'Key works' } });
    // Each save's test and, after a changed key or PIN, Codename: Kaiju's own new login (tvdb-login.mjs counts them).
    const sent = [...new Set(tvdb.logins.slice(before).map((b) => JSON.stringify(b)))].sort();
    assert.deepEqual(sent, [{ apikey: TVDB_KEY }, { apikey: TVDB_SUBSCRIBER.key, pin: TVDB_SUBSCRIBER.pin }].map((b) => JSON.stringify(b)).sort());
    const bad = await api('/api/lookups/tvdb', { method: 'POST', body: JSON.stringify({ key: 'wrong', pin: '1' }) });
    assert.deepEqual(bad, { status: 422, json: { ok: false, message: 'TVDB refused this key and PIN. Check both; a PIN goes only with a subscriber key.' } });
    assert.deepEqual((await api('/api/lookups')).json.tvdb, { saved: true, hasPin: true }, 'a failed test keeps the saved key');
  });

  await check('a reload shows each saved part as passed, without sending a key back', async () => {
    await page.reload();
    await page.locator('main h1').filter({ hasText: 'Connect' }).waitFor();
    for (const p of [tmdb(), tv()]) {
      await p.getByRole('status').getByText('Saved after a passing test').waitFor();
      assert.equal(await p.locator('input[type=password]').first().inputValue(), '');
    }
    await ix().getByText('NZBGeek', { exact: false }).first().waitFor();
    await ix().getByText('My indexer', { exact: false }).first().waitFor();
  });

  await check('Connect with the preset list and a failed result has zero axe violations and no sideways scroll, light and dark, desktop and phone', async () => {
    const found = [];
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.reload();
      await page.locator('main h1').filter({ hasText: 'Connect' }).waitFor();
      await ix().getByRole('button', { name: 'Add another indexer' }).click();
      await presets().first().waitFor();
      await tmdb().getByLabel('API Read Access Token').fill('eyJ-not-the-key');
      await tmdb().getByRole('button', { name: 'Save and test' }).click();
      await tmdb().getByRole('status').getByText('TMDB says').waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${colorScheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      assert.ok(m[0] <= m[1], `${width}: page is ${m[0]}px wide in ${m[1]}px`);
    }
    assert.deepEqual(found, []);
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
