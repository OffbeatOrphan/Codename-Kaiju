// The Status page through a real browser: the real Codename: Kaiju server serves the built UI
// with its fakes on loopback (ui-world/world.mjs), plus one more indexer of this suite's own that refuses every request
// as a wrong API key does. Headless Chromium, signed in, reads the verdict and its one action, the connections, real
// plays made through the play route (one that plays, one that does not), Today, and Clear cache.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-STATUS-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A second fake Newznab indexer that answers every request "Incorrect user credentials"'],
  results: [],
};

const check = async (id, fn) => {
  const started = Date.now();
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

/** A Newznab indexer whose every answer is the error a wrong API key gets. */
async function createRefusingIndexer() {
  const s = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end('<?xml version="1.0" encoding="UTF-8"?>\n<error code="100" description="Incorrect user credentials"/>');
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}/api`, close: () => s.close() };
}

let world, browser, refusing;
try {
  refusing = await createRefusingIndexer();
  world = await createUiWorld({
    root,
    config: {
      searchConfig: { tmdbApiKey: 'synthetic-tmdb-key' },
    },
  });
  const { base } = world;
  const user = await world.setupUser();
  // The second indexer joins through the settings API, as a viewer adds one.
  const api = (path, init = {}) => fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}`, ...init.headers } });
  const added = await api('/api/indexers', { method: 'POST', body: JSON.stringify({ name: 'Refusing indexer', url: refusing.url, apiKey: 'wrong-key', enabled: true }) });
  assert.ok(added.ok, `indexer added: ${added.status} ${await added.text()}`);
  browser = await chromium.launch();
  /** A signed-in viewer (the token the old settings app's sign-in keeps). */
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    await ctx.addInitScript((token) => localStorage.setItem('auth_token', token), user.token);
    return { ctx, page: await ctx.newPage() };
  };
  const verdict = (page) => page.getByRole('region', { name: 'Verdict' });

  await check('with one failing indexer the verdict says so, and its one action goes to the Indexers page', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const v = verdict(page);
    await v.getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    await v.getByText(/Refusing indexer: .*Incorrect user credentials/).waitFor();
    const fix = v.getByRole('link', { name: 'Fix Refusing indexer' });
    await fix.click();
    await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/indexers');
    await ctx.close();
  });

  await check('with AltMount down the verdict says nothing can play; when it is back, Check again says so', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await verdict(page).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    world.backend.setDown(true);
    try {
      await page.getByRole('button', { name: 'Check again' }).click();
      const v = verdict(page);
      await v.getByText('Nothing can play: AltMount is not answering.').waitFor({ timeout: 30_000 });
      const connections = page.getByRole('region', { name: 'Connections' });
      await connections.getByText('Not answering').waitFor();
    } finally {
      world.backend.setDown(false);
    }
    await verdict(page).getByRole('button', { name: 'Check again' }).click();
    await verdict(page).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    await ctx.close();
  });

  // Two real presses of a list entry through the play route: one whose Source is healthy plays, one whose articles are
  // missing does not (the Play-time check blocks it, and the press ends on the failure video).
  world.backend.useNews(world.news);
  const press = async (tag, title, opts) => {
    const link = world.backend.addMovie(tag, title, Buffer.alloc(64 * 1024, 7), opts);
    const t = Buffer.from(JSON.stringify({ url: link, title, indexer: 'Fake indexer' })).toString('base64url');
    const ac = new AbortController();
    const r = await fetch(`${base}/${user.manifestKey}/play/stream/${encodeURIComponent(title)}?t=${t}`, { signal: ac.signal });
    assert.equal(r.status, 200, `${tag} answers with a video`);
    ac.abort();
  };
  const GOOD = 'Codename.Kaiju.Status.Good.2026.1080p.WEB-DL.H264-GRP';
  const DEAD = 'Codename.Kaiju.Status.Dead.2026.1080p.WEB-DL.H264-GRP';

  await check('recent plays show a play that played in N s and a failed play with its reason; Today counts them', async () => {
    await press('status-good', GOOD);
    await press('status-dead', DEAD, { dead: true });
    const { plays } = await (await api('/api/status')).json();
    const failed = plays.find((p) => p.title === DEAD);
    assert.ok(failed?.reason && failed.result === 'failed', `the failed play has a reason: ${JSON.stringify(plays)}`);
    assert.notEqual(failed.reason, 'No Source in the list could play', 'the reason is the play step line\'s, not the fallback words');
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const recent = page.getByRole('region', { name: 'Recent plays' });
    const deadRow = recent.getByRole('listitem').filter({ hasText: DEAD });
    await deadRow.getByText('Did not play').waitFor({ timeout: 30_000 });
    await deadRow.getByText(failed.reason).waitFor();
    const goodRow = recent.getByRole('listitem').filter({ hasText: GOOD });
    await goodRow.getByText(/^Played in \d+\.\d s$/).waitFor();
    const today = page.getByRole('region', { name: 'Today' });
    assert.match(await today.innerText(), /Plays[\s\S]*\b2\b[\s\S]*Did not play[\s\S]*\b1\b[\s\S]*Title to video[\s\S]*\d\.\d s/);
    await ctx.close();
  });

  await check('Clear cache says what it cleared, and a second press finds it empty', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const rail = page.getByRole('region', { name: 'Codename: Kaiju' });
    await rail.getByRole('button', { name: 'Clear cache' }).click();
    // The play above left its Source remembered ready.
    await rail.getByText(/^Cleared \d+ saved search(es)? and [1-9]\d* Sources? from Source memory\. Settings stay\.$/).waitFor();
    await rail.getByRole('button', { name: 'Clear cache' }).click();
    await rail.getByText('The cache was already empty. Settings stay.').waitFor();
    await ctx.close();
  });

  await check('with data, the page has no axe violations and no sideways scroll, light and dark, desktop and phone', async () => {
    const found = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [1280, 'light'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open(width, scheme);
      await page.goto(base + '/status');
      await page.getByRole('region', { name: 'Recent plays' }).getByText('Did not play', { exact: true }).waitFor({ timeout: 30_000 });
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${scheme}: ${v.id} ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      if (m.scroll > m.client) found.push(`${width}: ${m.scroll}px wide in ${m.client}px`);
      if (width === 390) {
        // One column on a phone: every block starts at the same x.
        const xs = await page.evaluate(() => [...document.querySelectorAll('main section[aria-labelledby]')].map((e) => Math.round(e.getBoundingClientRect().x)));
        if (new Set(xs).size !== 1) found.push(`390: blocks at x ${xs}`);
      }
      await ctx.close();
    }
    assert.deepEqual(found, []);
  });

  await check('the search box finds Clear cache under Actions and Enter puts focus on the Clear cache button', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/indexers');
    await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('clear cache');
    await page.getByRole('option', { name: /Clear cache/ }).waitFor();
    await page.keyboard.press('Enter');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-search-target') === 'clear-cache');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Clear cache');
    await ctx.close();
  });

  await check('signed out, Status says so and signs in in place; then it shows the verdict', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    await page.goto(base + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await verdict(page).getByText('Sign in to see Status.').waitFor();
    await page.getByLabel('Username').fill(user.username);
    await page.getByLabel('Password').fill(user.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await verdict(page).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    await ctx.close();
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
  refusing?.close();
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
