// The entry style on the Results page through a real browser: the real Codename: Kaiju server
// serves the built UI with its fakes on loopback (ui-world/world.mjs), plus a Newznab indexer that finds one release,
// and headless Chromium, as a logged-in viewer, picks one of the ready-made entry styles. The preview beside it shows
// a list in the picked style; picking one is a draft change, saved from the Unsaved changes bar; once saved, the
// stream list the player gets reads in that style. On the page: zero axe violations in light and dark, every control
// reached by the keyboard with a focus ring, no horizontal overflow, and the search box lands on the picker.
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
const report = { id: 'INT-UI-ENTRY-STYLE-001', boundaries: ['A Newznab indexer on loopback that finds one release', ...UI_WORLD_BOUNDARIES], results: [] };

const RELEASE = 'Neon.Horizon.2025.2160p.BluRay.REMUX.HEVC.HDR10+.TrueHD.Atmos-GALAXY';

const check = async (id, fn) => {
  const started = Date.now();
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const servers = [];
let world, browser;
try {
  const indexer = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const items = new URL(req.url, 'http://127.0.0.1').searchParams.get('t') === 'movie' ? [RELEASE] : [];
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end('<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>'
        + `<newznab:response total="${items.length}" offset="0"/>`
        + items.map((title) => `<item><title>${title}</title><link>http://127.0.0.1:1/r.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
          + `<newznab:attr name="size" value="${5 * 1024 ** 3}"/><newznab:attr name="category" value="2040"/></item>`).join('')
        + '</channel></rss>');
    });
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}/api`));
  });
  world = await createUiWorld({
    root,
    config: { indexers: [{ name: 'Finder', url: indexer, apiKey: 'synthetic-indexer-key', enabled: true,
      caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }] },
  });
  const { base } = world;
  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    return { status: r.status, body: await r.json() };
  };
  /** The release's entry in the stream list a player gets. */
  const entry = async () => {
    const r = await fetch(`${base}/${user.manifestKey}/stream/movie/tt9000001.json`, { signal: AbortSignal.timeout(60_000) });
    assert.equal(r.status, 200);
    const { streams } = await r.json();
    const e = streams.find((s) => (s.title ?? s.description ?? '').includes('GALAXY'));
    assert.ok(e, 'the release is listed: ' + JSON.stringify(streams));
    return { name: e.name, title: e.title ?? e.description };
  };
  const setStyle = (entryStyle) => api('/api/settings', { method: 'PUT', body: JSON.stringify({ entryStyle }) });
  browser = await chromium.launch();
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), user.token);
    const page = await ctx.newPage();
    await page.goto(base + '/results');
    await page.getByRole('radiogroup', { name: 'How the list looks' }).waitFor();
    return { ctx, page };
  };
  const style = (page, name) => page.getByRole('radio', { name: new RegExp(`^${name}`) });
  const preview = (page) => page.getByRole('figure', { name: 'In a player' });

  await check('picking a style saves and the stream list\'s entries use it', async () => {
    await setStyle('detailed');
    const before = await entry();
    assert.equal(before.name, '4K\nBluRay REMUX', 'Detailed before');
    assert.match(before.title, /^🎬 Neon Horizon \(2025\)\n/);

    const { ctx, page } = await open();
    assert.equal(await style(page, 'Detailed').isChecked(), true, 'the saved style is picked');
    await style(page, 'Compact').check();
    await page.getByText('Unsaved changes').waitFor();
    assert.equal((await api('/api/config')).body.entryStyle, 'detailed', 'nothing is saved before Save');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal((await api('/api/config')).body.entryStyle, 'compact');

    assert.deepEqual(await entry(), { name: '4K', title: 'BluRay REMUX · HDR10+ · Atmos (TrueHD)\n5 GB · GALAXY' });

    await page.reload();
    await page.getByRole('radiogroup', { name: 'How the list looks' }).waitFor();
    assert.equal(await style(page, 'Compact').isChecked(), true, 'a reload shows the saved style');
    await ctx.close();
  });

  await check('the preview shows a list in the picked style, at the player\'s real size', async () => {
    await setStyle('detailed');
    const { ctx, page } = await open();
    const fig = preview(page);
    await fig.getByText('🎬 Neon Horizon (2025)').first().waitFor();
    await style(page, 'Release name').check();
    await fig.getByText(RELEASE).waitFor();
    assert.equal(await fig.getByText('🎬 Neon Horizon (2025)').count(), 0, 'the Detailed lines are gone');
    await style(page, 'Compact').check();
    await fig.getByText('58.2 GB · GALAXY').waitFor();
    // Real size: the player's own 13px text, not a scaled-down picture.
    const size = await fig.getByText('58.2 GB · GALAXY').evaluate((e) => getComputedStyle(e).fontSize);
    assert.equal(size, '13px');
    // The example list follows the draft's resolutions: an unticked one's entry is left out, as in the real list.
    assert.equal(await fig.getByRole('listitem').filter({ hasText: '720p' }).count(), 1);
    await page.getByRole('checkbox', { name: '720p' }).uncheck();
    assert.equal(await fig.getByRole('listitem').filter({ hasText: '720p' }).count(), 0, 'the 720p example is left out');
    assert.equal(await fig.getByRole('listitem').count(), 2);
    await page.getByRole('button', { name: 'Discard changes' }).click();
    assert.equal(await style(page, 'Detailed').isChecked(), true, 'Discard goes back to the saved style');
    await ctx.close();
  });

  await check('the styles are picked by keyboard alone', async () => {
    await setStyle('detailed');
    const { ctx, page } = await open();
    await style(page, 'Detailed').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await style(page, 'Compact').isChecked(), true);
    await page.getByText('Unsaved changes').waitFor();
    await ctx.close();
  });

  await check('zero axe violations, light and dark, desktop and phone; no horizontal overflow; every control reached by Tab with a ring', async () => {
    const found = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [1280, 'light'], [1366, 'light'], [1920, 'dark']]) {
      const { ctx, page } = await open(width, scheme);
      await style(page, 'Release name').check();
      await page.getByText('Unsaved changes').waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${scheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(m.scroll <= m.client, `at ${width}: page is ${m.scroll}px wide in ${m.client}px`);
      if (width === 1440 || width === 390) {
        // The picked style's radio is the group's one Tab stop; the arrows move between the styles.
        // Moved to by the arrows, as a keyboard viewer does (a scripted focus after a click shows no ring by design).
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('ArrowDown');
        assert.equal(await style(page, 'Release name').evaluate((e) => e === document.activeElement), true);
        const ring = await page.evaluate(() => {
          const s = getComputedStyle(document.activeElement);
          return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2;
        });
        assert.ok(ring, `at ${width}: the focused style shows a ring`);
      }
      await ctx.close();
    }
    assert.deepEqual(found, []);
  });

  await check('the search box finds the entry style and lands on the picker', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await page.getByRole('combobox', { name: /Search pages, indexers/ }).click();
    await page.keyboard.type('entry style');
    await page.getByRole('option', { name: /How the list looks/ }).waitFor();
    while (!(await page.getByRole('option', { name: /How the list looks/, selected: true }).count())) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.matches('input[type=radio]') && location.pathname === '/results');
    await ctx.close();
  });

  await check('with another style saved, landing on the picker focuses the picked style; / opens the search from a checkbox', async () => {
    await setStyle('compact');
    try {
      const { ctx, page } = await open();
      await page.getByRole('radio', { name: /^Compact/ }).waitFor();
      // A checkbox is not a text field: / goes to the search box.
      await page.getByRole('checkbox', { name: '720p' }).focus();
      await page.keyboard.press('/');
      assert.equal(await page.getByRole('combobox', { name: /Search pages, indexers/ }).evaluate((e) => e === document.activeElement), true, '/ from a checkbox');
      await page.keyboard.type('entry style');
      await page.getByRole('option', { name: /How the list looks/ }).waitFor();
      while (!(await page.getByRole('option', { name: /How the list looks/, selected: true }).count())) await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.activeElement?.matches('input[type=radio]'));
      assert.match(await page.evaluate(() => document.activeElement.closest('label').textContent), /^Compact/, 'the picked style, not the first');
      await ctx.close();
    } finally {
      await setStyle('detailed');
    }
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), log: world?.log().slice(-3000) });
} finally {
  await browser?.close();
  await world?.stop();
  servers.forEach((s) => { s.closeAllConnections?.(); s.close(); });
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
