// The Playback page through a real browser: the real Codename: Kaiju server serves the built UI
// with its fakes on loopback (ui-world/world.mjs), and headless Chromium, as a signed-in viewer, switches the Head
// start off and on. Checked: the switch's cost line names the NZBs a Ambush grabs (the server's Sources checked at
// once, set here to 4 by its env with the dev switch on), each change saves at once and says Saved, reaches Codename: Kaiju's config and survives a
// reload; a save that doesn't reach Codename: Kaiju says so in words and the switch goes back; the page shows the Play entry
// as a player lists it; signed out it asks to sign in, in place; the search box finds the switch. Plus axe, keyboard and overflow on this page, signed in.
// The name check switch: on by default, saves at once, reaches the config (play.oddNamesLookedUp), refuses a value
// Codename: Kaiju doesn't have, and the search finds it. What each setting does to a list and a play: odd-names.mjs.
// A clicked entry that fails or is slow: its choice and its seconds (play.clickedFails, play.slowClickSeconds).
// Yamata Reactor: loads defaults from the server, saves changed numbers and its switch, shows refused values
// without overwriting config, resets to defaults with Undo, and is found by the settings search.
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
const diskDistributor = () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).distributor?.settings;

let world, browser;
try {
  // The server's Sources checked at once (env only): not the default 3, so the cost line is seen to come from it.
  // A tuning number: it works with the dev switch on, as in development.
  process.env.PLAY_CANDIDATE_COUNT = '4';
  world = await createUiWorld({ root, config: { devDiagnostics: true } });
  const { base } = world;
  const user = await world.setupUser();
  const apiConfig = async () => (await fetch(base + '/api/config', { headers: { Authorization: `Bearer ${user.token}` } })).json();
  const apiDistributor = async () => (await fetch(base + '/api/distributor-settings', { headers: { Authorization: `Bearer ${user.token}` } })).json();
  browser = await chromium.launch();
  const open = async ({ width = 1440, colorScheme = 'light', signedIn = true } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    if (signedIn) await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), user.token);
    const page = await ctx.newPage();
    await page.goto(base + '/playback');
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    return { ctx, page };
  };
  const headStart = (page) => page.getByRole('switch', { name: 'Ambush' });
  const nameCheck = (page) => page.getByRole('switch', { name: NAME_CHECK });
  const tuningForm = (page) => page.locator('[data-search-target="distributor-tuning"]');

  await check('the name check switch is on by default, below the Ambush, and says what it costs and does', async () => {
    const { ctx, page } = await open();
    const sw = nameCheck(page);
    await sw.waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'true');
    const described = await sw.evaluate((e) => e.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id)?.textContent));
    assert.equal(described[0], NAME_COST, 'described by its cost');
    assert.match(described[1], /left out\. Sources whose name can't be confirmed are marked “CAUTION: Possible Imposter Title” and tried last\./, 'and by what it does, the mark quoted');
    const [head, names] = [await headStart(page).boundingBox(), await sw.boundingBox()];
    assert.ok(names.y > head.y, 'below the Ambush');
    await ctx.close();
  });

  await check('switching the name check off and on saves at once, says Saved, reaches Codename: Kaiju and leaves the Ambush', async () => {
    const { ctx, page } = await open();
    const headStartBefore = diskWhen();
    const sw = nameCheck(page);
    await sw.click();
    await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    assert.equal(diskNames(), 'at-play', 'looked up at play, on disk');
    assert.equal((await apiConfig()).play.oddNamesLookedUp, 'at-play', 'in the settings API');
    assert.equal(diskWhen(), headStartBefore, 'the Ambush is as it was');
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

  await check('a clicked entry that fails: Pulse Hunt takes over after 5 s by default; both settings reach Codename: Kaiju\'s config, and the seconds show only while it takes over', async () => {
    const { ctx, page } = await open();
    const diskPlay = () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).play ?? {};
    const clicking = page.getByRole('region', { name: 'Clicking a list entry' });
    const takesOver = clicking.getByRole('radio', { name: /^Pulse Hunt takes over/ }), stop = clicking.getByRole('radio', { name: /^Stop/ });
    const seconds = clicking.getByRole('spinbutton', { name: 'Seconds to wait for a slow Source' });
    await takesOver.waitFor();
    assert.deepEqual([await takesOver.isChecked(), await seconds.inputValue()], [true, '5']);
    await seconds.fill('9');
    await clicking.getByRole('button', { name: 'Save' }).click();
    await clicking.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(diskPlay().slowClickSeconds, 9);
    await stop.click();
    // Nothing is prepared beside it, so there is no time to set. The seconds' own "Saved" still stands until then, so the
    // field's going says that the choice is saved.
    await seconds.waitFor({ state: 'detached' });
    assert.equal(diskPlay().clickedFails, 'stop');
    await page.reload();
    await stop.waitFor();
    assert.equal(await stop.isChecked(), true, 'still Stop after a reload');
    await takesOver.click();
    await seconds.waitFor();
    assert.deepEqual([await seconds.inputValue(), diskPlay().clickedFails], ['9', 'pulse-hunt']);
    await ctx.close();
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

  await check('the Ambush switch is on by default and says what it costs', async () => {
    const { ctx, page } = await open();
    const sw = headStart(page);
    await sw.waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'true');
    assert.equal((await page.getByText(COST, { exact: true }).count()), 1, 'the cost line');
    assert.equal(await sw.evaluate((e) => document.getElementById(e.getAttribute('aria-describedby').split(' ')[0])?.textContent), COST, 'the switch is described by its cost');
    await ctx.close();
  });

  await check('switching the Ambush off and on saves at once, says Saved, and reaches Codename: Kaiju', async () => {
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
    await page.getByText('Ambush', { exact: true }).last().click();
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

  await check('the search box finds the Ambush, and Enter puts focus on its switch', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('ambush');
    const option = page.getByRole('listbox', { name: 'Search results' }).getByRole('option', { name: /Ambush/ });
    await option.waitFor();
    await page.keyboard.press('Enter');
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'switch');
    assert.equal(await headStart(page).evaluate((e) => e === document.activeElement), true, 'focus on the Ambush switch');
    await ctx.close();
  });

  await check('Yamata Reactor loads defaults, saves changed values, and survives a reload', async () => {
    const { ctx, page } = await open();
    const form = tuningForm(page);
    await form.waitFor();
    await page.getByRole('heading', { name: 'Yamata Reactor', exact: true }).waitFor();
    const pieces = form.getByLabel('Piece downloads per connection');
    const bigHole = form.getByLabel('Big hole threshold (pieces)');
    const checkAhead = form.getByRole('switch', { name: 'Forewatch' });
    assert.equal(await pieces.inputValue(), '4');
    assert.equal(await form.getByLabel('Pieces to check before letting it out').inputValue(), '300');
    await page.getByRole('heading', { name: 'Egress', exact: true }).waitFor();
    assert.equal(await bigHole.inputValue(), '5');
    assert.equal(await checkAhead.getAttribute('aria-checked'), 'true');
    // Only the numbers the Yamata Reactor uses: one field each, and the switch.
    assert.equal(await form.getByRole('spinbutton').count(), 7);
    const checks = form.getByLabel('Piece checks per connection');
    assert.equal(await checks.inputValue(), '10');
    assert.doesNotMatch(await page.locator('body').innerText(), /AltMount|Distributor/i, 'the page names only the Yamata Reactor');
    await pieces.fill('8');
    await checks.fill('20');
    await bigHole.fill('9');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await form.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    await checkAhead.click();
    assert.equal(await checkAhead.getAttribute('aria-checked'), 'false');
    await form.getByRole('status').filter({ hasText: 'Saved' }).waitFor({ state: 'detached' });
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await form.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    const saved = { piece_inflight: 8, stat_inflight: 20, check_ahead: false, big_hole_pieces: 9 }; // only what differs from the defaults
    assert.deepEqual(diskDistributor(), saved);
    assert.deepEqual(world.backend.configs.at(-1).settings, saved, 'the Yamata Reactor got them');
    const apiState = await apiDistributor();
    assert.equal(apiState.settings.piece_inflight, 8);
    assert.equal(apiState.settings.big_hole_pieces, 9);
    assert.equal(apiState.settings.check_ahead, false);
    await page.reload();
    await form.waitFor();
    assert.equal(await pieces.inputValue(), '8');
    assert.equal(await checks.inputValue(), '20');
    assert.equal(await checkAhead.getAttribute('aria-checked'), 'false');
    assert.equal(await form.getByRole('spinbutton').count(), 5, "off, Forewatch's two numbers are gone");
    await checkAhead.click();
    assert.equal(await bigHole.inputValue(), '9', 'on again, the saved number is back');
    await ctx.close();
  });

  /** The form in a page of its own, with this plan's connections, Forewatch on, as saved (a reset first). */
  const openForewatch = async (width, reactor) => {
    await fetch(base + '/api/distributor-settings', { method: 'DELETE', headers: { Authorization: `Bearer ${user.token}` } });
    const { ctx, page } = await open({ width });
    if (reactor) {
      await page.route('**/api/usenet/reactor', async (route) => {
        const json = await (await route.fetch()).json();
        return route.fulfill({ json: { ...json, reactor: { ...json.reactor, ...reactor } } });
      });
      await page.reload();
    }
    const form = tuningForm(page);
    await form.waitFor();
    const button = (name) => form.getByRole('button', { name, exact: true });
    const at = {
      ctx, page, form, button,
      onOff: form.getByRole('switch', { name: 'Forewatch' }),
      atOnce: form.getByLabel('Pieces to check at once before you press play'),
      checks: form.getByLabel('Piece checks per connection'),
      bigHole: form.getByLabel('Big hole threshold (pieces)'),
      save: button('Save'),
      says: (text) => form.locator(':not(.sr-only)').getByText(text, { exact: true }).waitFor(),
      /** Real keys, as a person types: the field emptied, then a key at a time. */
      type: async (field, text) => {
        await field.press('Control+a');
        await field.press('Delete');
        await field.pressSequentially(text, { delay: 40 });
      },
      numbers: async () => [await at.atOnce.inputValue(), await at.checks.inputValue()],
      /** Where the two fields are on the screen, and how far the page is scrolled. */
      places: async () => {
        const [a, c] = [await at.atOnce.boundingBox(), await at.checks.boundingBox()];
        return [a.x, a.y, c.x, c.y, await page.evaluate(() => window.scrollY)];
      },
    };
    return at;
  };
  const PLAN_100 = { plan: 100, playback: 50 };

  await check('Forewatch: the piece checks are beside its number (under it on a phone), and stay when it is off', async () => {
    for (const width of [1440, 390]) {
      const { ctx, page, form, onOff, atOnce, checks, bigHole, says } = await openForewatch(width);
      const [a, c, b] = [await atOnce.boundingBox(), await checks.boundingBox(), await bigHole.boundingBox()];
      if (width === 1440) assert.ok(c.y === a.y && c.x > a.x, 'beside it');
      else assert.ok(c.x === a.x && c.y > a.y, 'right below it');
      assert.ok(b.y > c.y, 'the big hole in a row under them');
      // The number the Yamata Reactor itself says for this provider's plan of 20 connections.
      await says('Up to 120 at once: 12 of your connections × 10 checks each.');
      // The line changes and goes, and what is below stays where it is.
      const below = () => bigHole.evaluate((e) => e.getBoundingClientRect().y + window.scrollY); // on the page: a field typed in may scroll
      const still = await below();
      await atOnce.fill('90');
      await says('Up to 90 at once: 12 of your connections × 10 checks each.');
      assert.equal(await below(), still);
      await atOnce.fill('');
      await form.getByText('at once:', { exact: false }).waitFor({ state: 'detached' });
      assert.equal(await below(), still, `${width}: no line moves nothing`);
      // Off: its own two are gone, the piece checks stay. On: as typed, though nothing was saved.
      await atOnce.fill('90');
      await bigHole.fill('12');
      await onOff.click();
      await atOnce.waitFor({ state: 'detached' });
      assert.equal(await bigHole.count(), 0);
      assert.equal(await checks.inputValue(), '10');
      await form.getByText('The Egress check uses it too.', { exact: false }).waitFor();
      assert.equal(await form.getByText('at once:', { exact: false }).count(), 0);
      await onOff.click();
      assert.deepEqual([await atOnce.inputValue(), await bigHole.inputValue()], ['90', '12']);
      await ctx.close();
    }
  });

  await check('Forewatch: a number above what is reached raises the piece checks as it is typed, moves nothing, and Save waits', async () => {
    for (const width of [1440, 390]) {
      const { ctx, page, form, button, atOnce, checks, save, says, type, numbers, places } = await openForewatch(width, PLAN_100);
      await says('Up to 500 at once: 50 of your connections × 10 checks each.');
      const spoken = form.locator('p.sr-only');
      await spoken.evaluate((el) => {
        window.spoken = [];
        new MutationObserver(() => el.textContent && window.spoken.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
      });
      await atOnce.scrollIntoViewIfNeeded();
      await atOnce.click();
      const still = await places();
      await type(atOnce, '1000');
      assert.deepEqual(await numbers(), ['1000', '20']);
      await says('1,000 at once needs Piece checks per connection at 20. It was 10.');
      assert.deepEqual(await places(), still, `${width}: neither field moved, and the page did not scroll`);
      assert.equal(await atOnce.evaluate((e) => e === document.activeElement), true, 'typing goes on');
      for (const name of ['Keep 20', 'Go back']) {
        const box = await button(name).boundingBox();
        assert.ok(box.height >= 44, `${width}: ${name} is ${box.height}px high`);
      }
      assert.equal(await save.isDisabled(), true);
      await form.getByText('Choose Keep 20 or Go back before you save.', { exact: true }).waitFor();
      await atOnce.press('Enter');
      assert.deepEqual(diskDistributor(), {}, 'Enter saves nothing either');
      // Said once, when the typing stands still.
      await page.waitForFunction(() => window.spoken.length > 0);
      await page.waitForTimeout(1200);
      assert.deepEqual(await page.evaluate(() => window.spoken), [
        '1,000 at once needs Piece checks per connection at 20. It was 10. Choose Keep 20 or Go back before you save.',
      ]);

      // It follows each key, and is gone when the first piece checks do.
      await atOnce.press('Backspace');
      assert.deepEqual(await numbers(), ['100', '10']);
      await says('Up to 100 at once: 50 of your connections × 10 checks each.');
      assert.equal(await save.isDisabled(), false);

      // Go back, by keyboard: both as before the typing, and focus where it says what holds now.
      await type(atOnce, '1000');
      await button('Go back').press('Enter');
      assert.deepEqual(await numbers(), ['500', '10']);
      assert.equal(await page.evaluate(() => document.activeElement.innerText.trim()), 'Up to 500 at once: 50 of your connections × 10 checks each.');

      // Keep: both are settled in the form, and saved with Save.
      await type(atOnce, '1000');
      await button('Keep 20').click();
      assert.deepEqual(await numbers(), ['1000', '20']);
      assert.equal(await page.evaluate(() => document.activeElement.innerText.trim()), 'Up to 1,000 at once: 50 of your connections × 20 checks each.');
      assert.deepEqual(diskDistributor(), {}, 'Keep alone saves nothing');
      await save.click();
      await form.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
      assert.deepEqual(diskDistributor(), { stat_inflight: 20, check_ahead_inflight: 1000 });
      // Fewer piece checks alone raise nothing.
      await type(checks, '5');
      await says('Up to 250 at once: 50 of your connections × 5 checks each.');
      assert.equal(await save.isDisabled(), false);
      await ctx.close();
    }
  });

  await check('Forewatch: piece checks typed while it waits count, a reset or the switch ends the waiting, and an unusable number raises nothing', async () => {
    const { ctx, form, button, onOff, atOnce, checks, save, says, type, numbers } = await openForewatch(1440, PLAN_100);
    await type(atOnce, '1000');
    await type(checks, '15');
    assert.deepEqual(await numbers(), ['1000', '15'], 'nothing is put into the field that is typed in');
    await says('1,000 at once needs Piece checks per connection at 20. You typed 15.');
    await button('Use 20').click();
    assert.deepEqual(await numbers(), ['1000', '20']);
    await type(atOnce, '1001');
    assert.deepEqual(await numbers(), ['1001', '20']);
    assert.equal(await button('Go back').count(), 0);
    await save.click();
    await form.getByText('Must be between 4 and 1000.', { exact: true }).waitFor();

    await button('Reset to defaults').click();
    await form.getByRole('status').filter({ hasText: 'Reset to defaults' }).waitFor();
    await type(atOnce, '1000');
    await button('Go back').waitFor();
    await button('Reset to defaults').click();
    await button('Go back').waitFor({ state: 'detached' });
    assert.deepEqual(await numbers(), ['500', '10']);
    assert.equal(await save.isDisabled(), false);

    await type(atOnce, '1000');
    await onOff.click();
    assert.equal(await checks.inputValue(), '10', 'off: the piece checks are as they were');
    assert.equal(await save.isDisabled(), false);
    await onOff.click();
    await button('Keep 20').waitFor();
    await ctx.close();
  });

  await check('Forewatch: a plan too small for the number offers the most, and without the connections nothing is raised', async () => {
    const small = await openForewatch(1440, { plan: 2, playback: 2 });
    await small.type(small.atOnce, '500');
    assert.deepEqual(await small.numbers(), ['500', '100']);
    await small.says('Your plan reaches 200 at once at most, with Piece checks per connection at 100. It was 10.');
    await small.button('Use 200').click();
    assert.deepEqual(await small.numbers(), ['200', '100']);
    await small.says('Up to 200 at once: 2 of your connections × 100 checks each.');
    await small.ctx.close();

    const older = await openForewatch(1440, { playback: undefined }); // an older Reactor, or none running
    await older.type(older.atOnce, '1000');
    assert.deepEqual(await older.numbers(), ['1000', '10']);
    assert.equal(await older.button('Go back').count(), 0);
    assert.equal(await older.form.getByText('of your connections', { exact: false }).count(), 0);
    await older.ctx.close();
  });

  await check('Forewatch: the notice has no axe finding and moves nothing sideways, light and dark, desktop and phone', async () => {
    const found = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page, atOnce, button, type } = await openForewatch(width, PLAN_100);
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await type(atOnce, '1000');
      await button('Keep 20').waitFor();
      await page.waitForFunction(() => document.getAnimations().length === 0);
      const { violations } = await new AxeBuilder({ page }).analyze();
      found.push(...violations.map((v) => `${width} ${scheme}: ${v.id} ${v.nodes[0]?.target}`));
      if (await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)) found.push(`${width}: sideways`);
      await ctx.close();
    }
    assert.deepEqual(found, []);
    // The checks after this one go on from the numbers saved before Forewatch's.
    await fetch(base + '/api/distributor-settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ piece_inflight: 8, stat_inflight: 20, check_ahead: false, big_hole_pieces: 9 }),
    });
  });

  await check('Yamata Reactor shows a refused number and keeps the saved values', async () => {
    const { ctx, page } = await open();
    const form = tuningForm(page);
    await form.waitFor();
    const pieces = form.getByLabel('Piece downloads per connection');
    await pieces.fill('99');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await form.getByText('Must be between 1 and 20.', { exact: true }).waitFor();
    await form.getByRole('status').filter({ hasText: 'Fix the highlighted values before saving.' }).waitFor();
    assert.equal(diskDistributor().piece_inflight, 8, 'invalid form value did not overwrite config');
    // Server refusal also shows in the form status and leaves config untouched.
    await page.route('**/api/distributor-settings', async (route) => {
      if (route.request().method() === 'PUT') {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Piece downloads per connection refused by server.' }),
        });
      }
      return route.continue();
    });
    await pieces.fill('12');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await form.getByRole('status').filter({ hasText: 'Piece downloads per connection refused by server.' }).waitFor();
    assert.equal(diskDistributor().piece_inflight, 8, 'server refusal did not overwrite config');
    await page.unroute('**/api/distributor-settings');
    // Direct API refusal for an out-of-range value.
    const r = await fetch(base + '/api/distributor-settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ piece_inflight: 99 }),
    });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /between 1 and 20/);
    assert.equal(diskDistributor().piece_inflight, 8);
    await ctx.close();
  });

  await check('Yamata Reactor resets to defaults, offers Undo, and persists the reset', async () => {
    const { ctx, page } = await open();
    const form = tuningForm(page);
    await form.waitFor();
    const pieces = form.getByLabel('Piece downloads per connection');
    const bigHole = form.getByLabel('Big hole threshold (pieces)');
    const checkAhead = form.getByRole('switch', { name: 'Forewatch' });
    await form.getByRole('button', { name: 'Reset to defaults', exact: true }).click();
    await form.getByRole('status').filter({ hasText: 'Reset to defaults' }).waitFor();
    assert.equal(await pieces.inputValue(), '4');
    assert.equal(await bigHole.inputValue(), '5');
    assert.equal(await checkAhead.getAttribute('aria-checked'), 'true');
    assert.deepEqual(diskDistributor(), {});
    // Undo brings back the saved numbers before the reset.
    const undo = form.getByRole('button', { name: /Undo/ });
    await undo.waitFor();
    await undo.click();
    await form.getByRole('status').filter({ hasText: 'Restored previous settings' }).waitFor();
    assert.equal(await pieces.inputValue(), '8');
    assert.equal(await checkAhead.getAttribute('aria-checked'), 'false');
    assert.equal(diskDistributor().big_hole_pieces, 9, 'the number out of sight came back too');
    assert.equal(diskDistributor().piece_inflight, 8);
    // Reset again and confirm defaults survive a reload.
    await form.getByRole('button', { name: 'Reset to defaults', exact: true }).click();
    await form.getByRole('status').filter({ hasText: 'Reset to defaults' }).waitFor();
    await page.reload();
    await form.waitFor();
    assert.equal(await pieces.inputValue(), '4');
    assert.equal(await bigHole.inputValue(), '5');
    assert.equal(await checkAhead.getAttribute('aria-checked'), 'true');
    assert.deepEqual(diskDistributor(), {});
    await ctx.close();
  });

  await check('the search box finds Yamata Reactor, and Enter puts focus in its section', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('distributor');
    const option = page.getByRole('listbox', { name: 'Search results' }).getByRole('option', { name: /Yamata Reactor/ });
    await option.waitFor();
    await page.keyboard.press('Enter');
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    await tuningForm(page).waitFor();
    await page.waitForFunction(() => Boolean(document.activeElement?.closest('[data-search-target="distributor-tuning"]')));
    assert.equal(
      await tuningForm(page).getByLabel('Piece downloads per connection').evaluate((e) => e === document.activeElement),
      true,
      'focus on the first control in Yamata Reactor',
    );
    await ctx.close();
  });

  await check('the search box finds Forewatch by its name and by what it does, and Enter puts focus on its switch', async () => {
    const { ctx, page } = await open();
    for (const typed of ['forewatch', 'missing pieces']) {
      await page.goto(base + '/status');
      await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
      await page.keyboard.press('/');
      await page.keyboard.type(typed);
      await page.getByRole('listbox', { name: 'Search results' }).getByRole('option', { name: /Forewatch/ }).waitFor();
      await page.keyboard.press('Enter');
      await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
      const onOff = tuningForm(page).getByRole('switch', { name: 'Forewatch' });
      await onOff.waitFor();
      await page.waitForFunction((el) => el === document.activeElement, await onOff.elementHandle());
    }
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
