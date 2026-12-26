// The settings app's foundation through a real browser: the real Codename: Kaiju server serves
// the built UI with its fakes on loopback (ui-world/world.mjs), and headless Chromium, as the viewer, loads every page
// address directly, follows links and Back, and on every page checks: zero axe violations in light and dark, every
// control reached by Tab with a visible focus ring, no horizontal overflow and one content x per width at 1280, 1366,
// 1440, 1920 and 390 wide. Also: light and dark follow the system with the token values, the manifest and play routes
// answer as before, and the old settings app's address /old/ answers the settings app's "No page here".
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
const report = { id: 'INT-UI-SHELL-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const PAGES = [
  ['/status', 'Status'], ['/indexers', 'Indexers'], ['/usenet', 'Usenet'], ['/biomes', 'Biomes'],
  ['/playback', 'Playback'], ['/install', 'Install'], ['/account', 'Account'],
];
const SETUP = [['/setup/login', 'Create login'], ['/setup/connect', 'Connect'], ['/setup/biome', 'Set up your Biome'], ['/setup/try', 'Poke the Beast and install']];
const EVERY = [...PAGES, ...SETUP];
const WIDTHS = [1280, 1366, 1440, 1920, 390];
// The tokens' cyan values.
const TOKENS = {
  light: { '--bg': '#f9f9fb', '--surface': '#fcfcfd', '--raised': '#f0f0f3', '--sunken': '#e8e8ec', '--text': '#1c2024',
    '--text-muted': '#60646c', '--border': '#d9d9e0', '--border-strong': '#8b8d98', '--accent': '#00a2c7', '--accent-soft': '#def7f9',
    '--accent-text': '#0d7490', '--on-accent': '#1c2024', '--ok': '#1f7a3a', '--ok-soft': '#e8f5ec', '--warn': '#7c6500',
    '--warn-soft': '#fbf5d6', '--danger': '#c4234d', '--danger-soft': '#fdebef', '--focus': '#0d7490',
    '--radius': '10px', '--radius-sm': '6px' },
  dark: { '--bg': '#0c0e11', '--surface': '#141619', '--raised': '#1d2024', '--sunken': '#24272b', '--text': '#edeef0',
    '--text-muted': '#b0b4ba', '--border': '#2a2e33', '--border-strong': '#6b717b', '--accent': '#00a2c7', '--accent-soft': '#082c36',
    '--accent-text': '#4ccce6', '--on-accent': '#0c0e11', '--ok': '#6fd38a', '--ok-soft': '#1c2723', '--warn': '#f2dd5c',
    '--warn-soft': '#28281f', '--danger': '#ff8fa3', '--danger-soft': '#292125', '--focus': '#4ccce6' },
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

let world, browser;
try {
  world = await createUiWorld({ root });
  const { base } = world;
  const user = await world.setupUser();
  browser = await chromium.launch();
  const pendingCalls = new WeakMap(); // page → its API calls not yet answered
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    const calls = new Set();
    pendingCalls.set(page, calls);
    page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/')) calls.add(r); });
    for (const done of ['requestfinished', 'requestfailed']) page.on(done, (r) => calls.delete(r));
    return { ctx, page };
  };
  const heading = (page) => page.locator('main h1');
  /** The page's content, not only its h1: every API call answered and no loading line left in the page. */
  const settled = async (page) => {
    await heading(page).waitFor();
    const loading = () => page.evaluate(() => /\b(Loading|Checking)\b[^.…]*…/.test(document.querySelector('main')?.innerText ?? ''));
    for (let quiet = 0, t = Date.now(); quiet < 2; await page.waitForTimeout(60)) {
      if (Date.now() - t > 10_000) throw new Error(`${page.url()} never settled`);
      quiet = pendingCalls.get(page).size === 0 && !(await loading()) ? quiet + 1 : 0;
    }
  };

  await check('every page address answers with the app on a direct request', async () => {
    for (const [path] of [...EVERY, ['/setup', ''], ['/', '']]) {
      const r = await fetch(base + path);
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get('content-type') ?? '', /text\/html/, path);
      const html = await r.text();
      assert.match(html, /<div id="root"><\/div>/, path);
      assert.match(html, /src="\/assets\/index-[^"]+\.js"/, `${path} is the settings app`);
    }
  });

  await check('every page address loads its page on a direct load and on reload; / asks a signed-out viewer to sign in; /setup goes to its first step', async () => {
    const { ctx, page } = await open();
    for (const [path, title] of EVERY) {
      await page.goto(base + path);
      await assert.doesNotReject(heading(page).filter({ hasText: title }).waitFor(), `${path} shows ${title}`);
      await page.reload();
      assert.equal(await heading(page).textContent(), title, `${path} after reload`);
      assert.equal(new URL(page.url()).pathname, path);
    }
    // `/` resumes setup or opens Status once it knows who is looking (ui-setup.mjs); signed out, it asks first.
    await page.goto(base + '/');
    await heading(page).filter({ hasText: 'Sign in' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/');
    await page.goto(base + '/setup');
    await heading(page).filter({ hasText: 'Create login' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/setup/login');
    await ctx.close();
  });

  await check('the sidebar lists the seven pages by address; a link and Back move between them; the version shows', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const nav = page.getByRole('navigation', { name: 'Pages' });
    const links = await nav.getByRole('link').evaluateAll((as) => as.map((a) => [a.getAttribute('href'), a.textContent]));
    assert.deepEqual(links.map(([href]) => href), PAGES.map(([p]) => p));
    assert.equal(await nav.getByRole('link', { name: 'Status' }).getAttribute('aria-current'), 'page');
    await nav.getByRole('link', { name: 'Indexers' }).click();
    await heading(page).filter({ hasText: 'Indexers' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/indexers');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1', 'the opened page\'s title takes focus');
    await page.goBack();
    await heading(page).filter({ hasText: 'Status' }).waitFor();
    const version = (await (await fetch(base + '/health')).json()).version;
    await page.getByText(`Version ${version}`).waitFor();
    await page.goto(base + '/setup/connect');
    assert.match(await nav.getByRole('link').first().textContent(), /^Setup\s*2 of 4$/);
    await ctx.close();
  });

  await check('light and dark follow the system, with the token values', async () => {
    for (const scheme of ['light', 'dark']) {
      const { ctx, page } = await open(1440, scheme);
      await page.goto(base + '/status');
      await heading(page).waitFor();
      const got = await page.evaluate((names) => {
        const s = getComputedStyle(document.documentElement);
        return Object.fromEntries(names.map((n) => [n, s.getPropertyValue(n).trim().toLowerCase()]));
      }, Object.keys(TOKENS[scheme]));
      assert.deepEqual(got, TOKENS[scheme], scheme);
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      const hex = TOKENS[scheme]['--bg'];
      assert.equal(bg, `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`, `${scheme} page background`);
      await ctx.close();
    }
  });

  await check('no horizontal overflow and one content x per width on every page', async () => {
    for (const width of WIDTHS) {
      const { ctx, page } = await open(width);
      const xs = new Map();
      for (const [path] of EVERY) {
        await page.goto(base + path);
        await settled(page);
        const m = await page.evaluate(() => {
          const w = document.documentElement.clientWidth;
          const over = [...document.querySelectorAll('body *')]
            .filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.right > w + 0.5; })
            .slice(0, 5).map((e) => `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 60)}`);
          return { scroll: document.documentElement.scrollWidth, client: w, over,
            main: document.querySelector('main').getBoundingClientRect().x, search: document.querySelector('[role=search]').getBoundingClientRect().x };
        });
        assert.ok(m.scroll <= m.client, `${path} at ${width}: page is ${m.scroll}px wide in ${m.client}px`);
        assert.deepEqual(m.over, [], `${path} at ${width}: elements past the right edge`);
        assert.equal(m.main, m.search, `${path} at ${width}: the page and the search box share one left edge`);
        xs.set(path, m.main);
      }
      assert.equal(new Set(xs.values()).size, 1, `content x at ${width}: ${JSON.stringify(Object.fromEntries(xs))}`);
      await ctx.close();
    }
  });

  await check('zero axe violations on every page, light and dark, desktop and phone', async () => {
    const found = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open(width, scheme);
      for (const [path] of EVERY) {
        await page.goto(base + path);
        await settled(page);
        const r = await new AxeBuilder({ page }).analyze();
        for (const v of r.violations) found.push(`${path} ${width} ${scheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      }
      await ctx.close();
    }
    assert.deepEqual(found, []);
  });

  await check('every control on every page is reached by Tab, each with a visible focus ring', async () => {
    for (const width of [1440, 390]) {
      const { ctx, page } = await open(width);
      // CI's runner answers slower than a desk: /indexers and /status render their controls after their API call, so a
      // walk that starts at the h1 lists controls that are then replaced (a failure seen on CI). Every API answer
      // here comes 250 ms late, as on a slow runner, and the walk waits for the page's content (settled), not the h1.
      await page.route('**/api/**', async (r) => { await new Promise((ok) => setTimeout(ok, 250)); await r.continue(); });
      for (const [path] of EVERY) {
        await page.goto(base + path);
        await settled(page);
        const controls = await page.evaluate(() => {
          const sel = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
          return [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden')
            .map((e, i) => { e.dataset.kbControl = String(i); return `${i} ${e.tagName.toLowerCase()} "${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30)}"`; });
        });
        await page.evaluate(() => { document.activeElement?.blur(); window.getSelection()?.removeAllRanges(); });
        await page.waitForTimeout(300); // and the walk starts after the API would have answered, as on CI
        const reached = new Set();
        const rings = [];
        for (let i = 0; i < 80; i++) {
          await page.keyboard.press('Tab');
          const f = await page.evaluate(() => {
            const e = document.activeElement;
            if (!e || e === document.body) return null;
            const s = getComputedStyle(e);
            return { id: e.dataset.kbControl ?? null, ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2, what: `${e.tagName.toLowerCase()} "${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30)}"` };
          });
          if (!f || (f.id !== null && reached.has(f.id))) break;
          if (f.id !== null) reached.add(f.id);
          if (!f.ring) rings.push(f.what);
        }
        const missed = controls.filter((c) => !reached.has(c.split(' ')[0]));
        assert.deepEqual(missed, [], `${path} at ${width}: controls Tab never reached`);
        assert.deepEqual(rings, [], `${path} at ${width}: focused with no visible ring`);
      }
      await ctx.close();
    }
  });

  await check('on a phone the Pages menu opens from the keyboard, goes to a page, and Escape closes it', async () => {
    const { ctx, page } = await open(390);
    await page.goto(base + '/status');
    const trigger = page.getByRole('button', { name: /Pages/ });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('menu', { name: 'Pages' });
    await menu.waitFor();
    assert.deepEqual(await menu.getByRole('menuitem').evaluateAll((as) => as.map((a) => a.getAttribute('href'))), PAGES.map(([p]) => p));
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate((e) => e === document.activeElement), true, 'focus back on the menu button');
    await page.keyboard.press('Enter');
    await menu.getByRole('menuitem', { name: /Usenet/ }).click();
    await heading(page).filter({ hasText: 'Usenet' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/usenet');
    await ctx.close();
  });

  await check('the manifest and play routes answer as before', async () => {
    const m = await fetch(`${base}/${user.manifestKey}/manifest.json`);
    assert.equal(m.status, 200);
    assert.ok((await m.json()).id, 'a manifest');
    const s = await fetch(`${base}/stremio/${user.manifestKey}/manifest.json`);
    assert.equal(s.status, 200);
    assert.ok((await s.json()).id);
    for (const path of ['/00000000-0000-4000-8000-000000000000/manifest.json', '/not-a-key/manifest.json', '/00000000-0000-4000-8000-000000000000/play/x',
      '/stremio/00000000-0000-4000-8000-000000000000/manifest.json']) {
      const r = await fetch(base + path);
      assert.equal(r.status, 404, path);
      assert.deepEqual(await r.json(), { error: 'Not found' }, path);
    }
  });

  await check('the old settings app is gone: its address /old/ answers the settings app, which says there is no page there', async () => {
    for (const path of ['/old', '/old/', '/old/index.html']) {
      const r = await fetch(base + path);
      assert.equal(r.status, 200, path);
      const html = await r.text();
      assert.match(html, /src="\/assets\/index-[^"]+\.js"/, `${path} is the settings app`);
    }
    const { ctx, page } = await open();
    await page.goto(base + '/old/');
    await heading(page).filter({ hasText: 'No page here' }).waitFor();
    await page.getByRole('link', { name: 'Go to Status' }).click();
    await heading(page).filter({ hasText: 'Status' }).waitFor();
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
