// The search box at the top of the content through a real browser: the real
// Codename: Kaiju server serves the built UI with its fakes on loopback (ui-world/world.mjs), and headless Chromium, as the
// viewer, opens the box with `/`, Ctrl+K or a click, types, and goes to a result with Enter or a click. Results are
// grouped (Pages, Indexers, Settings, Actions); a setting's result lands on that setting; a page that isn't built yet
// is still found as a page; Escape closes the results, then gives focus back. No key hints show anywhere.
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
const report = { id: 'INT-UI-SEARCH-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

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
  browser = await chromium.launch();
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    return { ctx, page: await ctx.newPage() };
  };
  const heading = (page) => page.locator('main h1');
  const box = (page) => page.getByRole('combobox', { name: /Search pages, indexers/ });
  const results = (page) => page.getByRole('listbox', { name: 'Search results' });
  const focused = (page) => page.evaluate(() => {
    const e = document.activeElement;
    return { tag: e?.tagName ?? null, id: e?.id ?? null, target: e?.closest('[data-search-target]')?.getAttribute('data-search-target') ?? null,
      text: (e?.textContent ?? '').trim().slice(0, 80) };
  });
  const groups = (page) => results(page).getByRole('group').evaluateAll((gs) => gs.map((g) => [g.getAttribute('aria-label'),
    [...g.querySelectorAll('[role=option]')].map((o) => o.querySelector('[data-label]')?.textContent)]));

  await check('/ focuses the search; "subscriber" and Enter land on the TVDB key setting', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await heading(page).filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    assert.equal(await box(page).evaluate((e) => e === document.activeElement), true, '/ focuses the search box');
    assert.equal(await box(page).inputValue(), '', 'the / is not typed into the box');
    await page.keyboard.type('subscriber');
    await results(page).waitFor();
    assert.deepEqual(await groups(page), [['Settings', ['TVDB key and PIN']]]);
    await page.keyboard.press('Enter');
    await heading(page).filter({ hasText: 'Indexers' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/indexers');
    await page.waitForFunction(() => document.activeElement?.closest('[data-search-target="tvdb-key"]'));
    assert.equal((await focused(page)).target, 'tvdb-key', 'focus is on the TVDB key setting');
    assert.equal(await results(page).count(), 0, 'the results closed');
    assert.equal(await box(page).inputValue(), '', 'the box is empty again');
    await ctx.close();
  });

  await check('Ctrl+K focuses the search; a click on the box opens the results and a click on a result goes there', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/install');
    await heading(page).filter({ hasText: 'Install' }).waitFor();
    await page.keyboard.press('Control+k');
    assert.equal(await box(page).evaluate((e) => e === document.activeElement), true, 'Ctrl+K focuses the search box');
    await box(page).evaluate((e) => e.blur());
    await box(page).click();
    await results(page).waitFor();
    const shown = await groups(page);
    assert.deepEqual(shown.map(([g]) => g), ['Pages', 'Actions'], 'an empty box lists the pages and the actions');
    assert.deepEqual(shown[0][1].slice(0, 7), ['Status', 'Indexers', 'Usenet', 'Biomes', 'Playback', 'Install', 'Account']);
    // Every action, not only those that fit beside the eleven pages ("Check connections again" too).
    assert.deepEqual([...shown[1][1]].sort(), ['Add a Biome', 'Add indexer', 'Check connections again', 'Clear NZB file cache', 'Clear Search cache', 'Clear Source memory', 'Clear Video cache', 'Clear all caches', 'Clear history']);
    await results(page).getByRole('option', { name: /Usenet/ }).click();
    await heading(page).filter({ hasText: 'Usenet' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/usenet');
    assert.equal((await focused(page)).tag, 'H1', 'a page result puts focus on the page\'s title');
    await ctx.close();
  });

  await check('pages not built yet are found as pages, and setup steps too', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await heading(page).waitFor();
    for (const [typed, label, path, title] of [['biomes', 'Biomes', '/biomes', 'Biomes'], ['playb', 'Playback', '/playback', 'Playback'],
      ['account', 'Account', '/account', 'Account'], ['create login', 'Setup: Create login', '/setup/login', 'Create login']]) {
      await page.keyboard.press('/');
      await page.keyboard.type(typed);
      await results(page).waitFor();
      const shown = await groups(page);
      assert.equal(shown[0][0], 'Pages', `"${typed}" finds a page first: ${JSON.stringify(shown)}`);
      assert.equal(shown[0][1][0], label, `"${typed}"`);
      await page.keyboard.press('Enter');
      await heading(page).filter({ hasText: title }).waitFor();
      assert.equal(new URL(page.url()).pathname, path);
      assert.equal((await focused(page)).tag, 'H1', `${path}: focus on the title`);
    }
    await ctx.close();
  });

  await check('results are grouped Pages, Indexers, Settings, Actions in that order; arrows move; nothing matches says so', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await heading(page).waitFor();
    await box(page).click();
    await page.keyboard.type('index');
    await results(page).waitFor();
    // The Indexers page has entries of its own; their detail ("Indexers, Title lookups") counts as words.
    assert.deepEqual(await groups(page), [['Pages', ['Indexers']], ['Settings', ['TMDB key', 'TVDB key and PIN', 'Survey']], ['Actions', ['Add indexer']]]);
    const selected = () => results(page).locator('[role=option][aria-selected=true] [data-label]').textContent();
    assert.equal(await selected(), 'Indexers', 'the first result is chosen');
    await page.keyboard.press('ArrowDown');
    assert.equal(await selected(), 'TMDB key');
    assert.equal(await box(page).getAttribute('aria-activedescendant'),
      await results(page).locator('[role=option][aria-selected=true]').getAttribute('id'), 'the box names the chosen result');
    await page.keyboard.press('ArrowUp');
    assert.equal(await selected(), 'Indexers');
    await box(page).fill('zzzz nothing');
    await page.getByRole('status').filter({ hasText: 'Nothing matches “zzzz nothing”. Try a page or a setting’s name, such as Indexers or TMDB.' }).waitFor();
    assert.equal(await results(page).count(), 0, 'no empty list');
    await page.keyboard.press('Enter');
    assert.equal(new URL(page.url()).pathname, '/status', 'Enter with nothing found stays put');
    await ctx.close();
  });

  await check('Escape closes the results and keeps focus in the box; a second Escape gives focus back', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await heading(page).waitFor();
    const old = page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: 'Usenet' });
    await old.focus();
    await page.keyboard.press('/');
    await page.keyboard.type('use');
    await results(page).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await results(page).count(), 0, 'the results closed');
    assert.equal(await box(page).evaluate((e) => e === document.activeElement), true, 'focus stays in the box');
    assert.equal(await box(page).getAttribute('aria-expanded'), 'false');
    await page.keyboard.press('Escape');
    assert.equal(await old.evaluate((e) => e === document.activeElement), true, 'focus back on what had it before /');
    assert.equal(await box(page).inputValue(), '', 'the box is cleared');
    assert.equal(new URL(page.url()).pathname, '/status');
    await ctx.close();
  });

  await check('/ typed in a text field stays in that field; Tab out of the search closes its results', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await heading(page).waitFor();
    await box(page).click();
    await page.keyboard.type('a/b');
    assert.equal(await box(page).inputValue(), 'a/b', '/ inside the box is typed');
    await page.keyboard.press('Tab');
    assert.equal(await results(page).count(), 0, 'Tab closed the results');
    await ctx.close();
  });

  await check('no key hints anywhere: the search shows no "/", "Ctrl" or "⌘" hint', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await heading(page).waitFor();
    await box(page).click();
    await results(page).waitFor();
    const text = await page.evaluate(() => document.body.innerText);
    assert.doesNotMatch(text, /Ctrl|⌘|\bCmd\b|Press \//);
    assert.equal(await box(page).getAttribute('placeholder'), 'Search pages, indexers, settings…');
    await ctx.close();
  });

  await check('zero axe violations with the results open and with nothing found, light and dark, desktop and phone; the results fit the phone', async () => {
    const found = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open(width, scheme);
      await page.goto(base + '/status');
      await heading(page).waitFor();
      await box(page).click();
      await page.keyboard.type('in');
      await results(page).waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${scheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth,
        right: document.querySelector('[role=listbox]').getBoundingClientRect().right }));
      assert.ok(m.scroll <= m.client && m.right <= m.client, `${width}: results fit (${JSON.stringify(m)})`);
      await box(page).fill('zzz');
      await page.getByRole('status').filter({ hasText: 'Nothing matches' }).waitFor();
      const none = await new AxeBuilder({ page }).analyze();
      for (const v of none.violations) found.push(`${width} ${scheme} nothing matches: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      await ctx.close();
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
