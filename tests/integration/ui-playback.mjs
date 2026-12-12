// The Playback page through a real browser: the real Codename: Kaiju server serves the built UI
// with its fakes on loopback (ui-world/world.mjs), and headless Chromium, as a signed-in viewer, switches the Head
// start off and on. Checked: the switch's cost line names the NZBs a Head start grabs (the server's Sources checked at
// once, set here to 4 by its env with the dev switch on), each change saves at once and says Saved, reaches Codename: Kaiju's config and survives a
// reload; a save that doesn't reach Codename: Kaiju says so in words and the switch goes back; the page shows the Play entry
// as a player lists it; signed out it asks to sign in, in place; the search box finds the switch. Plus axe, keyboard and overflow on this page, signed in.
// The name check switch: on by default, saves at once, reaches the config (play.oddNamesLookedUp), refuses a value
// Codename: Kaiju doesn't have, and the search finds it. What each setting does to a list and a play: odd-names.mjs.
// What a list request does with the switch off or on is tested in parity/play-time-scenarios.mjs.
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
const report = { id: 'INT-UI-PLAYBACK-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const check = async (id, fn) => {
  const started = Date.now();
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const COST = 'Start checking when a title is opened: about 4 indexer downloads each time';
const diskWhen = () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).play?.whenToResolve;
// The name check: when odd names are looked up, before the list (the switch on, the default) or at play.
const NAME_CHECK = 'Check Source names before showing the list';
const NAME_COST = "The list can take up to 2 seconds longer when a title is first opened each day, or while TMDB or TVDB doesn't answer";
const diskNames = () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).play?.oddNamesLookedUp;

let world, browser;
try {
  // The server's Sources checked at once (env only): not the default 3, so the cost line is seen to come from it.
  // A tuning number: it works with the dev switch on, as in development.
  process.env.PLAY_CANDIDATE_COUNT = '4';
  world = await createUiWorld({ root, config: { devDiagnostics: true } });
  const { base } = world;
  const user = await world.setupUser();
  const apiConfig = async () => (await fetch(base + '/api/config', { headers: { Authorization: `Bearer ${user.token}` } })).json();
  browser = await chromium.launch();
  const open = async ({ width = 1440, colorScheme = 'light', signedIn = true } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    if (signedIn) await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), user.token);
    const page = await ctx.newPage();
    await page.goto(base + '/playback');
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    return { ctx, page };
  };
  const headStart = (page) => page.getByRole('switch', { name: 'Head start' });
  const nameCheck = (page) => page.getByRole('switch', { name: NAME_CHECK });

  await check('the name check switch is on by default, below the Head start, and says what it costs and does', async () => {
    const { ctx, page } = await open();
    const sw = nameCheck(page);
    await sw.waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'true');
    const described = await sw.evaluate((e) => e.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id)?.textContent));
    assert.equal(described[0], NAME_COST, 'described by its cost');
    assert.match(described[1], /left out\. Sources whose name can't be confirmed are marked “CAUTION: Possible Imposter Title” and tried last\./, 'and by what it does, the mark quoted');
    const [head, names] = [await headStart(page).boundingBox(), await sw.boundingBox()];
    assert.ok(names.y > head.y, 'below the Head start');
    await ctx.close();
  });

  await check('switching the name check off and on saves at once, says Saved, reaches Codename: Kaiju and leaves the Head start', async () => {
    const { ctx, page } = await open();
    const headStartBefore = diskWhen();
    const sw = nameCheck(page);
    await sw.click();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    assert.equal(diskNames(), 'at-play', 'looked up at play, on disk');
    assert.equal((await apiConfig()).play.oddNamesLookedUp, 'at-play', 'in the settings API');
    assert.equal(diskWhen(), headStartBefore, 'the Head start is as it was');
    await page.getByText("The list shows at once, and every Source whose name doesn't fit the title shows “CAUTION: Possible Imposter Title”.", { exact: false }).waitFor();
    await page.reload();
    await sw.waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'false', 'still off after a reload');
    await sw.click();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(diskNames(), 'before-list', 'before the list again, on disk');
    await ctx.close();
  });

  await check('on a desktop neither switch moves when its result appears, and the line beside it does not wrap again', async () => {
    for (const width of [1440, 1280]) {
      const { ctx, page } = await open({ width });
      for (const sw of [headStart(page), nameCheck(page)]) {
        await sw.waitFor();
        const costOf = () => sw.evaluate((e) => document.getElementById(e.getAttribute('aria-describedby').split(' ')[0]).getBoundingClientRect().height);
        const box = sw.locator('xpath=ancestor::div[.//*[@role="status"]][1]'); // this switch's own SavingSwitch
        const was = await sw.getAttribute('aria-checked');
        const [before, costBefore] = [await sw.boundingBox(), await costOf()];
        await sw.click();
        await box.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
        const [after, costAfter] = [await sw.boundingBox(), await costOf()];
        assert.deepEqual([after.x, after.y], [before.x, before.y], `${width}: the switch stayed put (${before.x} -> ${after.x})`);
        assert.equal(costAfter, costBefore, `${width}: the line beside it kept its lines`);
        await sw.click(); // back as it was
        await page.waitForFunction(([el, v]) => el.getAttribute('aria-checked') === v && !el.hasAttribute('data-disabled'), [await sw.elementHandle(), was]);
        await box.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
      }
      await ctx.close();
    }
  });

  await check('a name check value Codename: Kaiju does not have is refused in words, and nothing changes', async () => {
    const r = await fetch(base + '/api/settings', { method: 'PUT', headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ play: { oddNamesLookedUp: 'sometimes' } }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /before the list \(before-list\) or at play \(at-play\)/);
    assert.equal(diskNames(), 'before-list');
  });

  await check('the search box finds the name check, and Enter puts focus on its switch', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('imposter');
    const option = page.getByRole('listbox', { name: 'Search results' }).getByRole('option', { name: /Check Source names/ });
    await option.waitFor();
    await page.keyboard.press('Enter');
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'switch');
    assert.equal(await nameCheck(page).evaluate((e) => e === document.activeElement), true, 'focus on the name check switch');
    await ctx.close();
  });

  await check('the Head start switch is on by default and says what it costs', async () => {
    const { ctx, page } = await open();
    const sw = headStart(page);
    await sw.waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'true');
    assert.equal((await page.getByText(COST, { exact: true }).count()), 1, 'the cost line');
    assert.equal(await sw.evaluate((e) => document.getElementById(e.getAttribute('aria-describedby').split(' ')[0])?.textContent), COST, 'the switch is described by its cost');
    await ctx.close();
  });

  await check('switching the Head start off and on saves at once, says Saved, and reaches Codename: Kaiju', async () => {
    const { ctx, page } = await open();
    const sw = headStart(page);
    await sw.click();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    assert.equal(diskWhen(), 'on-tile-selection', 'off on disk');
    assert.equal((await apiConfig()).play.whenToResolve, 'on-tile-selection', 'off in the settings API');
    await page.reload();
    await sw.waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'false', 'still off after a reload');
    assert.equal(await page.getByRole('status').filter({ hasText: 'Saved' }).count(), 0, 'no stale Saved after a reload');
    // From the keyboard this time.
    await sw.focus();
    await page.keyboard.press('Space');
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'true');
    assert.equal(diskWhen(), 'on-results', 'on again on disk');
    await ctx.close();
  });

  await check('on a phone the switch stays put when Saved appears; a click on its name switches it too', async () => {
    const { ctx, page } = await open({ width: 390 });
    const sw = headStart(page);
    await sw.waitFor();
    const before = await sw.boundingBox();
    await sw.click();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    const after = await sw.boundingBox();
    assert.deepEqual([after.x, after.y], [before.x, before.y], 'the switch did not move');
    assert.equal(diskWhen(), 'on-tile-selection');
    await page.getByText('Head start', { exact: true }).last().click();
    await page.waitForFunction(() => document.querySelector('[role=switch]')?.getAttribute('aria-checked') === 'true');
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(diskWhen(), 'on-results', 'the click on the name saved');
    await ctx.close();
  });

  await check('a save that does not reach Codename: Kaiju says so in words and the switch goes back', async () => {
    const { ctx, page } = await open();
    await page.route('**/api/settings', (r) => r.abort('connectionrefused'));
    const sw = headStart(page);
    await sw.click();
    const said = page.getByRole('status').filter({ hasText: 'Not saved' });
    await said.waitFor();
    assert.match(await said.textContent(), /didn't answer/);
    assert.equal(await sw.getAttribute('aria-checked'), 'true', 'the switch shows what is saved');
    assert.equal(diskWhen(), 'on-results', 'nothing changed on disk');
    await ctx.close();
  });

  await check('the page shows the Play entry as a player lists it', async () => {
    const { ctx, page } = await open();
    await page.getByText('Pulse Hunt', { exact: true }).waitFor();
    await page.getByText('Codename: Kaiju plays the first Source with a pulse', { exact: true }).waitFor();
    await ctx.close();
  });

  await check('signed out, the page asks to sign in and shows no switch; signing in there shows it', async () => {
    const { ctx, page } = await open({ signedIn: false });
    await page.getByText('Sign in to change this.').waitFor();
    assert.equal(await headStart(page).count(), 0);
    await page.getByLabel('Username').fill(user.username);
    await page.getByLabel('Password').fill(user.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await headStart(page).waitFor();
    assert.equal(new URL(page.url()).pathname, '/playback', 'still on Playback');
    await ctx.close();
  });

  await check('the search box finds the Head start, and Enter puts focus on its switch', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('head start');
    const option = page.getByRole('listbox', { name: 'Search results' }).getByRole('option', { name: /Head start/ });
    await option.waitFor();
    await page.keyboard.press('Enter');
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'switch');
    assert.equal(await headStart(page).evaluate((e) => e === document.activeElement), true, 'focus on the Head start switch');
    await ctx.close();
  });

  await check('signed in: zero axe violations, light and dark, desktop and phone, with Saved showing', async () => {
    const found = [];
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open({ width, colorScheme });
      await headStart(page).waitFor();
      for (const v of (await new AxeBuilder({ page }).analyze()).violations) found.push(`${width} ${colorScheme}: ${v.id} ${v.nodes[0]?.target}`);
      await headStart(page).click();
      await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
      for (const v of (await new AxeBuilder({ page }).analyze()).violations) found.push(`${width} ${colorScheme} saved: ${v.id} ${v.nodes[0]?.target}`);
      await headStart(page).click();
      await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
      await ctx.close();
    }
    assert.deepEqual(found, []);
  });

  await check('signed in: Tab reaches the switch with a visible focus ring; no overflow at any width', async () => {
    for (const width of [1280, 1366, 1440, 1920, 390]) {
      const { ctx, page } = await open({ width });
      await headStart(page).waitFor();
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(m.scroll <= m.client, `${width}: page is ${m.scroll}px wide in ${m.client}px`);
      await page.evaluate(() => document.activeElement?.blur());
      let ring = null;
      for (let i = 0; i < 40 && ring === null; i++) {
        await page.keyboard.press('Tab');
        ring = await page.evaluate(() => {
          const e = document.activeElement;
          if (e?.getAttribute('role') !== 'switch') return null;
          const s = getComputedStyle(e);
          return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2;
        });
      }
      assert.equal(ring, true, `${width}: Tab reached the switch, with a ring`);
      await ctx.close();
    }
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
