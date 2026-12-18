// The Results page's Device profiles through a real browser: the real Codename: Kaiju server serves the built UI with
// its fakes on loopback (ui-world/world.mjs), and headless Chromium, as a signed-in viewer, works the profiles:
//  - the default, "King of the Kaiju", is first, in its own wider box with a Default tag, and has no Delete;
//  - Add fills in a kaiju name; kept, or typed over, it makes a profile under the default that starts from
//    Codename: Kaiju's own settings;
//  - the three Results settings are set and saved for the picked profile only; Entry style stays shared;
//  - Rename works on every profile, the default too, which keeps its tag; a refused name says why and keeps the dialog;
//  - the details (hover, or the info button) say when a profile was made and its link last used, with its note, which
//    is kept;
//  - Delete asks first, saying what a player using the link will see and when the link was last used;
//  - with profiles and a dialog open: zero axe violations in light and dark, no horizontal overflow, every control
//    reached by Tab with a focus ring;
//  - on a desktop browser with ordinary scrollbars, a dialog's dimming reaches the window's right edge.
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
const report = { id: 'INT-UI-RESULTS-PROFILES-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const DEFAULT_ORDER = ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'];
const DEFAULTS = { sortOrder: DEFAULT_ORDER, enabledPriorities: { resolution: {} } };
const KAIJU_NAMES = ['Shimagon', 'Funagon', 'Kirigon', 'Buchira', 'Hoshira', 'Inkora', 'Kemora', 'Yamirax', 'Kurerax',
  'Sunarax', 'Terulon', 'Nemulon', 'Utalon', 'Sawagar', 'Numagar', 'Tokagar', 'Akadax', 'Hebidax', 'Mizudax', 'Gorotor',
  'Mushitor', 'Hanetor', 'Kazemos', 'Otomos', 'Soramos'];

// The steps build on each other (the profiles one makes, the next uses), so the first failure skips the rest.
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
  world = await createUiWorld({ root });
  const { base } = world;
  const user = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` } });
    return { status: r.status, body: await r.json() };
  };
  const profiles = async () => (await api('/api/profiles')).body;
  const profileNamed = async (name) => (await profiles()).find((p) => p.name === name);
  browser = await chromium.launch();
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), user.token);
    const page = await ctx.newPage();
    await page.goto(base + '/results');
    await page.getByRole('list', { name: 'Biomes' }).waitFor();
    return { ctx, page };
  };
  /** A profile's box on the page, by its name. */
  const card = (page, name) => page.getByRole('list', { name: 'Biomes' }).getByRole('listitem').filter({ has: page.getByRole('button', { name, exact: true }) });
  const names = (page) => page.getByRole('list', { name: 'Biomes' }).getByRole('listitem')
    .evaluateAll((lis) => lis.map((li) => li.querySelector('[aria-pressed]').textContent.trim()));
  const bar = (page) => page.getByRole('status').filter({ hasText: /Unsaved changes|Saving|Saved|Not saved/ });
  const settingsFor = (page) => page.getByText(/^Settings for /).textContent();

  await check('the default, King of the Kaiju, is first in its own wider box with a Default tag, picked, with no Delete', async () => {
    const { ctx, page } = await open();
    assert.deepEqual(await names(page), ['King of the Kaiju']);
    const king = card(page, 'King of the Kaiju');
    await king.getByText('Default', { exact: true }).waitFor();
    assert.equal(await king.getByRole('button', { name: 'King of the Kaiju', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await king.getByRole('button', { name: /^Rename/ }).count(), 1);
    assert.equal(await king.getByRole('button', { name: /^Delete/ }).count(), 0, 'the default has no Delete');
    assert.equal(await settingsFor(page), 'Settings for King of the Kaiju');
    await ctx.close();
  });

  await check('Add fills in a kaiju name; kept, it makes a profile under the default, picked, with Codename: Kaiju\'s own settings; a typed name is used as typed', async () => {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ filters: { ...DEFAULTS, maxStreamsPerResolution: 2 } }) });
    const { ctx, page } = await open();
    await page.getByRole('button', { name: 'Add a profile' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a profile' });
    const box = dialog.getByLabel('Name');
    await page.waitForFunction(() => document.querySelector('[role=dialog] input')?.value);
    const offered = await box.inputValue();
    assert.ok(KAIJU_NAMES.includes(offered), `offered ${offered}`);
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(await names(page), ['King of the Kaiju', offered], 'under the default');
    assert.equal(await card(page, offered).getByRole('button', { name: offered, exact: true }).getAttribute('aria-pressed'), 'true', 'the new one is picked');
    assert.equal(await settingsFor(page), `Settings for ${offered}`);
    assert.equal(await page.getByLabel('Show at most').inputValue(), '', 'Codename: Kaiju\'s own: no limit, not the default\'s 2');
    assert.equal(await card(page, offered).getByText('Default', { exact: true }).count(), 0);

    await page.getByRole('button', { name: 'Add a profile' }).click();
    await page.waitForFunction(() => document.querySelector('[role=dialog] input')?.value);
    await dialog.getByLabel('Name').fill('Mom\'s TV');
    await dialog.getByLabel('Name').press('Enter');
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual(await names(page), ['King of the Kaiju', offered, 'Mom\'s TV']);
    assert.deepEqual((await profiles()).map((p) => p.name), ['King of the Kaiju', offered, 'Mom\'s TV']);
    await ctx.close();
  });

  await check('the three settings are saved for the picked profile only; Entry style stays shared', async () => {
    const { ctx, page } = await open();
    await page.getByRole('button', { name: 'Mom\'s TV', exact: true }).click();
    assert.equal(await settingsFor(page), 'Settings for Mom\'s TV');
    await page.getByRole('checkbox', { name: '4K' }).uncheck();
    await page.getByRole('radio', { name: /^Compact/ }).check();
    await bar(page).filter({ hasText: 'Unsaved changes' }).waitFor();
    await page.getByRole('button', { name: 'Save' }).click();
    await bar(page).filter({ hasText: 'Saved' }).waitFor();
    const tv = await profileNamed('Mom\'s TV');
    assert.deepEqual(tv.filters, { ...DEFAULTS, enabledPriorities: { resolution: { '4k': false } } });
    assert.deepEqual((await profiles())[0].filters, { ...DEFAULTS, maxStreamsPerResolution: 2 }, 'the default\'s are as they were');
    assert.equal((await api('/api/config')).body.entryStyle, 'compact', 'Entry style is the shared one');

    await page.getByRole('button', { name: 'King of the Kaiju', exact: true }).click();
    assert.equal(await page.getByRole('checkbox', { name: '4K' }).isChecked(), true, 'the default shows its own');
    assert.equal(await page.getByLabel('Show at most').inputValue(), '2');
    assert.equal(await page.getByRole('radio', { name: /^Compact/ }).isChecked(), true, 'and the shared Entry style');
    await page.reload();
    await page.getByRole('button', { name: 'Mom\'s TV', exact: true }).click();
    assert.equal(await page.getByRole('checkbox', { name: '4K' }).isChecked(), false, 'a reload shows the TV\'s own');

    // A change on one profile, then a switch to another: the change is kept until Save or Discard.
    await page.getByRole('checkbox', { name: '720p' }).uncheck();
    await page.getByRole('button', { name: 'King of the Kaiju', exact: true }).click();
    await card(page, 'Mom\'s TV').getByText('Changed, not saved').waitFor();
    await page.getByRole('button', { name: 'Mom\'s TV', exact: true }).click();
    assert.equal(await page.getByRole('checkbox', { name: '720p' }).isChecked(), false, 'the switch kept the draft');
    await page.getByRole('button', { name: 'Discard changes' }).click();
    assert.equal(await page.getByRole('checkbox', { name: '720p' }).isChecked(), true);
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({ entryStyle: 'detailed' }) });
    await ctx.close();
  });

  await check('Rename works on every profile, the default too, which keeps its tag; a refused name says why and keeps the dialog open', async () => {
    const { ctx, page } = await open();
    await card(page, 'King of the Kaiju').getByRole('button', { name: 'Rename King of the Kaiju' }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename King of the Kaiju' });
    assert.equal(await dialog.getByLabel('Name').inputValue(), 'King of the Kaiju');
    await dialog.getByLabel('Name').fill('mom\'s tv');
    await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await dialog.getByText('There is already a profile named "mom\'s tv".').waitFor();
    await dialog.getByLabel('Name').fill('Laptop');
    await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await card(page, 'Laptop').getByText('Default', { exact: true }).waitFor();
    assert.equal((await names(page))[0], 'Laptop');
    const p = (await profiles())[0];
    assert.deepEqual([p.name, p.default, p.key], ['Laptop', true, user.manifestKey]);
    await card(page, 'Mom\'s TV').getByRole('button', { name: 'Rename Mom\'s TV' }).click();
    await page.getByRole('dialog').getByLabel('Name').fill('Living room TV');
    await page.getByRole('dialog').getByRole('button', { name: 'Rename', exact: true }).click();
    await card(page, 'Living room TV').waitFor();
    await ctx.close();
  });

  await check('the details (hover, or the info button) say when a profile was made and its link last used; its note is kept', async () => {
    await fetch(`${base}/stremio/${user.manifestKey}/manifest.json`); // a Player reaches the default's link
    const { ctx, page } = await open();
    const hover = await card(page, 'Laptop').getAttribute('title');
    assert.match(hover, /^Created .+\nLink last used .+/, `the hover: ${hover}`);
    assert.match(await card(page, 'Living room TV').getAttribute('title'), /Link never used yet/);
    await card(page, 'Living room TV').getByRole('button', { name: 'Details of Living room TV' }).click();
    const dialog = page.getByRole('dialog', { name: 'Living room TV' });
    await dialog.getByText('Created').waitFor();
    await dialog.getByText('Never used yet').waitFor();
    await dialog.getByLabel('Note').fill('The 1080p TV; 4K left out');
    await dialog.getByRole('button', { name: 'Save note' }).click();
    await dialog.getByText('Note saved').waitFor();
    assert.equal((await profileNamed('Living room TV')).note, 'The 1080p TV; 4K left out');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.reload();
    await card(page, 'Living room TV').getByRole('button', { name: 'Details of Living room TV' }).click();
    assert.equal(await page.getByRole('dialog').getByLabel('Note').inputValue(), 'The 1080p TV; 4K left out');
    await ctx.close();
  });

  await check('Delete asks first, saying what a player on the link will see and when it was last used; Cancel keeps it, Delete removes it and its link', async () => {
    const tv = await profileNamed('Living room TV');
    await fetch(`${base}/stremio/${tv.key}/manifest.json`); // the TV's Player reaches its link
    const { ctx, page } = await open();
    await card(page, 'Living room TV').getByRole('button', { name: 'Delete Living room TV' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete Living room TV?' });
    await dialog.getByText(/Any player that uses this profile's link will show no list until you install another profile's link on it/).waitFor();
    await dialog.getByText(/Its link was last used /).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.ok(await profileNamed('Living room TV'), 'Cancel keeps it');
    await card(page, 'Living room TV').getByRole('button', { name: 'Delete Living room TV' }).click();
    await dialog.getByRole('button', { name: 'Delete Living room TV' }).click();
    await dialog.waitFor({ state: 'detached' });
    await card(page, 'Living room TV').waitFor({ state: 'detached' });
    assert.equal(await profileNamed('Living room TV'), undefined);
    assert.equal((await fetch(`${base}/stremio/${tv.key}/manifest.json`)).status, 404, 'its link stops working');
    assert.equal(await settingsFor(page), 'Settings for Laptop', 'the default is picked after');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Add a profile', 'focus goes to Add a profile, as the Delete button is gone');
    await ctx.close();
  });

  await check('with profiles, a draft and each dialog open: zero axe violations, light and dark, desktop and phone; no horizontal overflow', async () => {
    // The longest name a profile can have (40 characters), so a phone's narrow box has to wrap it.
    const long = await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: 'A long profile name for the phone screen' }) });
    assert.equal(long.status, 200, JSON.stringify(long.body));
    const found = [];
    const look = async (page, width, scheme, what) => {
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${scheme} ${what}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(m.scroll <= m.client, `at ${width} ${what}: page is ${m.scroll}px wide in ${m.client}px`);
    };
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open(width, scheme);
      await page.getByRole('checkbox', { name: '720p' }).uncheck();
      await page.getByText('Unsaved changes').first().waitFor();
      await look(page, width, scheme, 'page');
      for (const [button, dialog] of [['Add a profile', 'Add a profile'], ['Details of Laptop', 'Laptop'], ['Rename Laptop', 'Rename Laptop'], ['Delete A long profile name for the phone screen', 'Delete A long profile name for the phone screen?']]) {
        await page.getByRole('button', { name: button, exact: true }).click();
        await page.getByRole('dialog', { name: dialog }).waitFor();
        await page.waitForTimeout(50);
        await look(page, width, scheme, dialog);
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent), button, 'focus goes back to what opened it');
      }
      await ctx.close();
    }
    assert.deepEqual(found, []);
  });

  await check('every control of the profiles is reached by Tab with a visible focus ring', async () => {
    for (const width of [1440, 390]) {
      const { ctx, page } = await open(width);
      const controls = await page.evaluate(() => {
        const list = document.querySelector('[aria-label="Biomes"]').closest('section');
        return [...list.querySelectorAll('button:not([disabled])')].filter((e) => e.getClientRects().length > 0)
          .map((e, i) => { e.dataset.kbControl = String(i); return `${i} ${(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 40)}`; });
      });
      await page.evaluate(() => document.activeElement?.blur());
      const reached = new Set();
      const rings = [];
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press('Tab');
        const f = await page.evaluate(() => {
          const e = document.activeElement;
          if (!e || e === document.body) return null;
          const s = getComputedStyle(e);
          return { id: e.dataset.kbControl ?? null, ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2, what: (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 40) };
        });
        if (!f || f.id === null) continue;
        if (reached.has(f.id)) break;
        reached.add(f.id);
        if (!f.ring) rings.push(f.what);
      }
      assert.deepEqual(controls.filter((c) => !reached.has(c.split(' ')[0])), [], `at ${width}: controls Tab never reached`);
      assert.deepEqual(rings, [], `at ${width}: focused with no visible ring`);
      await ctx.close();
    }
  });

  await check('on a desktop browser with ordinary scrollbars, a dialog dims the page to the right edge, light and dark', async () => {
    // The default headless browser hides scrollbars; Chrome on Linux or Windows shows them, 15px wide. While a dialog is
    // open the scrollbar goes but its space stays, and the fixed backdrop can't paint there.
    const desktop = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
    const undimmed = [];
    try {
      for (const scheme of ['light', 'dark']) {
        const ctx = await desktop.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, reducedMotion: 'reduce' });
        await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), user.token);
        const page = await ctx.newPage();
        await page.goto(base + '/results');
        await page.getByRole('list', { name: 'Biomes' }).waitFor();
        await page.getByRole('button', { name: 'Rename Laptop', exact: true }).click();
        await page.getByRole('dialog', { name: 'Rename Laptop' }).waitFor();
        await page.waitForTimeout(400);
        // (The root's clientWidth still says the whole window here; the body's width is the page's.)
        const { inner, client } = await page.evaluate(() => ({ inner: window.innerWidth, client: Math.round(document.body.getBoundingClientRect().right) }));
        assert.ok(inner - client >= 10, `the scrollbar's space is kept: ${inner} wide, ${client} for the page`);
        const shot = (await page.screenshot()).toString('base64');
        // Each sampled row: the last 15px against the dimmed page just left of the scrollbar's space.
        const rows = await page.evaluate(async ({ shot, inner, client }) => {
          const img = new Image();
          img.src = 'data:image/png;base64,' + shot;
          await img.decode();
          const c = document.createElement('canvas');
          c.width = img.width; c.height = img.height;
          const g = c.getContext('2d');
          g.drawImage(img, 0, 0);
          const px = (x, y) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)];
          return [20, 450, 880].map((y) => ({ y, page: px(client - 2, y), edge: [...Array(15)].map((_, i) => px(inner - 15 + i, y)) }));
        }, { shot, inner, client });
        for (const { y, page: dim, edge } of rows) {
          const off = edge.filter((p) => p.some((v, i) => Math.abs(v - dim[i]) > 3));
          if (off.length) undimmed.push(`${scheme}, row ${y}: ${off.length} of the last 15px are ${off[0].join(',')}, the dimmed page ${dim.join(',')}`);
        }
        await ctx.close();
      }
    } finally {
      await desktop.close();
    }
    assert.deepEqual(undimmed, [], 'the right edge is dimmed like the page');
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
