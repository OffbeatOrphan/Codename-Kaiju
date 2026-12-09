// The Results page through a real browser: the real Codename: Kaiju server serves the built UI
// with its fakes on loopback (ui-world/world.mjs), and headless Chromium, as a logged-in viewer, edits the three
// Results settings as a draft. Changing two shows "Unsaved changes"; Save applies both (the settings API has them, and
// a reload shows them); leaving without saving, or Discard, keeps the saved ones. The prefer order moves by keyboard
// alone and by dragging. A refused save says why in words and keeps the draft. On the page, with the bar open: zero
// axe violations in light and dark, every control reached by Tab with a focus ring, no horizontal overflow.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-RESULTS-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const DEFAULT_ORDER = ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'];
const NAMES = { quality: 'Resolution', videoTag: 'Source', size: 'Size', visualTag: 'HDR', audioTag: 'Audio' };

const check = async (id, fn) => {
  const started = Date.now();
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

let world, browser;
try {
  world = await createUiWorld({ root });
  const { base } = world;
  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    return { status: r.status, body: await r.json() };
  };
  const savedFilters = async () => (await api('/api/config')).body.filters;
  const reset = () => api('/api/settings', { method: 'PUT', body: JSON.stringify({ filters: { sortOrder: DEFAULT_ORDER, enabledPriorities: { resolution: {} } } }) });
  browser = await chromium.launch();
  /** A signed-in viewer: the token from the API, kept where the app reads it (lib/api.ts). */
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), user.token);
    const page = await ctx.newPage();
    await page.goto(base + '/results');
    await page.getByRole('list', { name: 'What to prefer, in order' }).waitFor();
    return { ctx, page };
  };
  const bar = (page) => page.getByRole('status').filter({ hasText: /Unsaved changes|Saving|Saved|Not saved/ });
  const order = (page) => page.getByRole('list', { name: 'What to prefer, in order' }).getByRole('listitem')
    .evaluateAll((lis) => lis.map((li) => li.querySelector('.font-semibold').textContent));
  const perResolution = (page) => page.getByLabel('Show at most');

  await check('changing two settings shows Unsaved changes; Save applies both; a reload shows them', async () => {
    await reset();
    const { ctx, page } = await open();
    assert.equal(await page.getByText('Unsaved changes').count(), 0, 'no bar before a change');
    await page.getByRole('checkbox', { name: '720p' }).uncheck();
    await page.getByText('Unsaved changes').waitFor();
    await perResolution(page).selectOption({ label: '3 per resolution' });
    assert.deepEqual(await savedFilters(), { sortOrder: DEFAULT_ORDER, enabledPriorities: { resolution: {} } }, 'nothing is saved before Save');
    await page.getByRole('button', { name: 'Save' }).click();
    await bar(page).filter({ hasText: 'Saved' }).waitFor();
    assert.deepEqual(await savedFilters(), { sortOrder: DEFAULT_ORDER, enabledPriorities: { resolution: { '720p': false } }, maxStreamsPerResolution: 3 });
    assert.equal(await page.getByRole('button', { name: 'Save' }).count(), 0, 'the bar closes once saved');
    // Closed, it leaves nothing sticky over the page (an invisible strip would catch taps meant for the rows under it).
    assert.equal(await bar(page).evaluate((e) => getComputedStyle(e.parentElement).position), 'static', 'the closed bar does not stick');
    await page.reload();
    await page.getByRole('list', { name: 'What to prefer, in order' }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: '720p' }).isChecked(), false);
    assert.equal(await page.getByRole('checkbox', { name: '1080p' }).isChecked(), true);
    assert.equal(await perResolution(page).inputValue(), '3');
    await ctx.close();
  });

  await check('a change undone by hand is no change: with two resolutions hidden, reticking and unticking the first shows no bar', async () => {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ filters: { sortOrder: DEFAULT_ORDER, enabledPriorities: { resolution: { '720p': false, '480p': false } } } }) });
    try {
      const { ctx, page } = await open();
      await page.getByRole('checkbox', { name: '720p' }).check();
      await bar(page).filter({ hasText: 'Unsaved changes' }).waitFor();
      await page.getByRole('checkbox', { name: '720p' }).uncheck();
      await bar(page).filter({ hasText: 'Unsaved changes' }).waitFor({ state: 'detached' });
      await ctx.close();
    } finally {
      await reset();
    }
  });

  await check('leaving without saving keeps the saved settings; Discard puts them back', async () => {
    await reset();
    const { ctx, page } = await open();
    await page.getByRole('checkbox', { name: '480p' }).uncheck();
    await page.getByRole('button', { name: 'Move Size up' }).click();
    await page.getByText('Unsaved changes').waitFor();
    await page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: 'Status' }).click();
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: 'Results' }).click();
    await page.getByRole('list', { name: 'What to prefer, in order' }).waitFor();
    assert.deepEqual(await order(page), DEFAULT_ORDER.map((k) => NAMES[k]), 'the saved order');
    assert.equal(await page.getByRole('checkbox', { name: '480p' }).isChecked(), true, '480p still shown');
    assert.equal(await page.getByText('Unsaved changes').count(), 0);
    assert.deepEqual(await savedFilters(), { sortOrder: DEFAULT_ORDER, enabledPriorities: { resolution: {} } }, 'the server kept the saved ones');

    await page.getByRole('checkbox', { name: '4K' }).uncheck();
    await page.getByRole('button', { name: 'Discard changes' }).click();
    assert.equal(await page.getByRole('checkbox', { name: '4K' }).isChecked(), true, 'Discard puts the saved one back');
    assert.equal(await page.getByText('Unsaved changes').count(), 0);
    await ctx.close();
  });

  await check('the prefer order changes by keyboard alone, focus stays on the moved item, and Save by keyboard applies it', async () => {
    await reset();
    const { ctx, page } = await open();
    await page.evaluate(() => document.activeElement?.blur());
    // Tab to "Move Size up" from the top of the page, as a keyboard user would.
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab');
      if (await page.evaluate(() => document.activeElement?.getAttribute('aria-label')) === 'Move Size up') break;
    }
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Move Size up', 'Tab reaches the arrow');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    assert.deepEqual(await order(page), ['Size', 'Resolution', 'Source', 'HDR', 'Audio']);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Move Size down', 'at the top, focus moves to the other arrow');
    await page.getByText('Size moved to 1 of 5.').waitFor({ state: 'attached' });
    await page.keyboard.press('Enter');
    assert.deepEqual(await order(page), ['Resolution', 'Size', 'Source', 'HDR', 'Audio']);
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab');
      if (await page.evaluate(() => document.activeElement?.textContent) === 'Save') break;
    }
    await page.keyboard.press('Enter');
    await bar(page).filter({ hasText: 'Saved' }).waitFor();
    assert.deepEqual((await savedFilters()).sortOrder, ['quality', 'size', 'videoTag', 'visualTag', 'audioTag']);
    await ctx.close();
  });

  await check('the prefer order also changes by dragging', async () => {
    await reset();
    const { ctx, page } = await open();
    const items = page.getByRole('list', { name: 'What to prefer, in order' }).getByRole('listitem');
    await items.filter({ hasText: 'Audio' }).dragTo(items.filter({ hasText: 'Resolution' }));
    assert.deepEqual(await order(page), ['Audio', 'Resolution', 'Source', 'Size', 'HDR']);
    await page.getByText('Unsaved changes').waitFor();
    await ctx.close();
  });

  await check('a refused save says why in words and keeps the draft', async () => {
    await reset();
    const { ctx, page } = await open();
    await page.route('**/api/settings', (route) => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Show at least one resolution.' }) }));
    await page.getByRole('checkbox', { name: '1080p' }).uncheck();
    await page.getByRole('button', { name: 'Save' }).click();
    await bar(page).filter({ hasText: 'Not saved: Show at least one resolution.' }).waitFor();
    assert.equal(await page.getByRole('checkbox', { name: '1080p' }).isChecked(), false, 'the draft is kept');
    assert.equal(await page.getByRole('button', { name: 'Save' }).isVisible(), true, 'Save is still there to try again');
    await ctx.close();
  });

  await check('the last ticked resolution stays ticked, and says why', async () => {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ filters: { sortOrder: DEFAULT_ORDER,
      enabledPriorities: { resolution: Object.fromEntries(['4k', '1440p', '720p', 'Unknown', '576p', '540p', '480p', '360p', '240p', '144p'].map((r) => [r, false])) } } }) });
    const { ctx, page } = await open();
    await page.getByRole('checkbox', { name: '1080p' }).click({ force: true }); // aria-disabled: Playwright would wait for it to be enabled
    assert.equal(await page.getByRole('checkbox', { name: '1080p' }).isChecked(), true);
    await page.getByText('At least one resolution stays ticked.').waitFor();
    assert.equal(await page.getByText('Unsaved changes').count(), 0);
    await ctx.close();
  });

  await check('with the bar open: zero axe violations, light and dark, desktop and phone; no horizontal overflow', async () => {
    await reset();
    const found = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [1280, 'light'], [1366, 'light'], [1920, 'dark']]) {
      const { ctx, page } = await open(width, scheme);
      await page.getByRole('checkbox', { name: '720p' }).uncheck();
      await page.getByText('Unsaved changes').waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${scheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(m.scroll <= m.client, `at ${width}: page is ${m.scroll}px wide in ${m.client}px`);
      await ctx.close();
    }
    assert.deepEqual(found, []);
  });

  await check('with the bar open, every control is reached by Tab with a visible focus ring', async () => {
    for (const width of [1440, 390]) {
      const { ctx, page } = await open(width);
      await page.getByRole('checkbox', { name: '720p' }).uncheck();
      await page.getByText('Unsaved changes').waitFor();
      const controls = await page.evaluate(() => {
        const sel = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
        // A radio group is one Tab stop, its picked radio (the entry style); the arrows move between the others.
        return [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden')
          .filter((e) => !(e.type === 'radio' && !e.checked))
          .map((e, i) => { e.dataset.kbControl = String(i); return `${i} ${e.tagName} ${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30)}`; });
      });
      await page.evaluate(() => document.activeElement?.blur());
      const reached = new Set();
      const rings = [];
      for (let i = 0; i < 120; i++) {
        await page.keyboard.press('Tab');
        const f = await page.evaluate(() => {
          const e = document.activeElement;
          if (!e || e === document.body) return null;
          const s = getComputedStyle(e);
          return { id: e.dataset.kbControl ?? null, ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2, what: `${e.tagName.toLowerCase()} "${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30)}"` };
        });
        // Focus starts after the ticked box, so the walk wraps past the page's end (body) back to the top.
        if (!f) continue;
        if (f.id !== null && reached.has(f.id)) break;
        if (f.id !== null) reached.add(f.id);
        if (!f.ring) rings.push(f.what);
      }
      const missed = controls.filter((c) => !reached.has(c.split(' ')[0]));
      assert.deepEqual(missed, [], `at ${width}: controls Tab never reached`);
      assert.deepEqual(rings, [], `at ${width}: focused with no visible ring`);
      await ctx.close();
    }
  });

  await check('the search box finds each Results setting and lands on its control', async () => {
    const { ctx, page } = await open();
    const box = page.getByRole('combobox', { name: /Search pages, indexers/ });
    for (const [typed, label, focused] of [['per resolution', 'Entries per resolution', 'select#per-resolution'],
      ['resolutions to show', 'Resolutions to show', 'input[type=checkbox]'], ['prefer', 'What to prefer', 'button']]) {
      await page.goto(base + '/status');
      await box.click();
      await page.keyboard.type(typed);
      await page.getByRole('option', { name: new RegExp(label) }).waitFor();
      while (!(await page.getByRole('option', { name: new RegExp(label), selected: true }).count())) await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.waitForFunction((sel) => document.activeElement?.matches(sel) && location.pathname === '/results', focused);
    }
    await ctx.close();
  });

  await check('a viewer not signed in is asked to sign in on the page (the app sign-in), then sees the settings', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(base + '/results');
    await page.getByRole('heading', { name: 'Sign in first' }).waitFor();
    await page.getByLabel('Username').fill(user.username);
    await page.getByLabel('Password').fill(user.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('list', { name: 'What to prefer, in order' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/results', 'still on Results');
    await ctx.close();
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
