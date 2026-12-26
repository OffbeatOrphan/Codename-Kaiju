// The Account page through a real browser: the real Codename: Kaiju server serves the built UI
// with its fakes on loopback (ui-world/world.mjs), and headless Chromium, as the viewer, changes the password on
// /account (a short one from an older Version at first, which the pages remind of) and then signs in through the API with the old and the new one (the username change, an
// older copy's first login and the resets are ui-login.mjs). Also: a wrong current password or two new passwords that differ say so by the form and
// keep what was typed; a change Codename: Kaiju can't save changes nothing; a session signed in before the change, even in
// the same second, is signed out; signed in, no overflow at five widths; signed out, the page asks to sign in (the app's sign-in) and then offers the change; the credits TMDB's and TVDB's terms require show once, on Account only; and the
// signed-in page has zero axe violations and every control reached by Tab.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import bcrypt from 'bcryptjs';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-ACCOUNT-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

// TMDB's API terms of use §3 (2023-10-20), with Codename: Kaiju named; TheTVDB's API page asks for "attribution with a
// direct link to TheTVDB.com".
const TMDB_NOTICE = 'Codename: Kaiju uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.';
const OTHER_PAGES = ['/status', '/indexers', '/usenet', '/biomes', '/playback', '/install', '/setup/login', '/setup/connect', '/setup/biome', '/setup/try'];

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
  let user = { username: 'viewer', password: 'four' };
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/users.json', JSON.stringify({ jwtSecret: 'synthetic-jwt-secret', signIn: true, deviceProfiles: true, users: [{ id: 'synthetic-user',
    username: user.username, passwordHash: bcrypt.hashSync(user.password, 10), createdAt: '2026-11-01T00:00:00.000Z',
    manifests: [{ id: '11111111-1111-4111-8111-111111111111', name: 'King of the Kaiju', createdAt: '2026-11-01T00:00:00.000Z' }] }] }));
  world = await createUiWorld({ root });
  const { base } = world;
  browser = await chromium.launch();
  const login = (username, password) => fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  });
  /** A browser signed in the way the settings app keeps a sign-in (the old settings app's `auth_token`, same origin). */
  const open = async ({ width = 1440, colorScheme = 'light', token } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    if (token) await ctx.addInitScript((t) => { if (!sessionStorage.getItem('ck-test-seeded')) { localStorage.setItem('auth_token', t); sessionStorage.setItem('ck-test-seeded', '1'); } }, token);
    const page = await ctx.newPage();
    await page.goto(base + '/account');
    await page.locator('main h1').filter({ hasText: 'Account' }).waitFor();
    return { ctx, page };
  };
  const form = (page) => ({
    username: page.locator('form[data-search-target="password"]').getByLabel('Username', { exact: true }),
    current: page.locator('form[data-search-target="password"]').getByLabel('Current password', { exact: true }),
    next: page.getByLabel('New password', { exact: true }),
    again: page.getByLabel('New password again', { exact: true }),
    save: page.getByRole('button', { name: 'Save login' }),
    status: page.getByRole('status').filter({ hasText: /\S/ }),
  });

  await check('a password shorter than a new one may be signs in, with a reminder on the page until Not now, and on Account until a longer one is set', async () => {
    for (const [width, colorScheme] of [[1440, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open({ width, colorScheme });
      await page.goto(base + '/playback');
      await page.getByLabel('Username').fill(user.username);
      await page.getByLabel('Password', { exact: true }).fill(user.password);
      await page.getByRole('button', { name: 'Sign in' }).click();
      const line = page.getByRole('region', { name: 'Your password' });
      await line.getByText('Your password has fewer than 10 characters.', { exact: false }).waitFor();
      assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), [], `${width} ${colorScheme}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, `${width}`);
      if (width === 1440) {
        await line.getByRole('button', { name: 'Not now' }).click();
        await page.goto(base + '/account');
      } else await line.getByRole('link', { name: 'Choose a longer one' }).click();
      await page.getByText('It still works, but a longer one is harder to guess', { exact: false }).waitFor();
      assert.equal(await line.count(), 0, 'said once there');
      assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), [], `Account, ${width} ${colorScheme}`);
      if (width === 390) {
        const f = form(page);
        await f.current.fill(user.password);
        await f.next.fill('synthetic-password');
        await f.again.fill('synthetic-password');
        await f.save.click();
        await page.getByRole('button', { name: 'I kept it' }).click();
        assert.equal(await page.getByText('fewer than 10 characters', { exact: false }).count(), 0);
        await page.reload();
        await page.getByText(`Signed in as ${user.username}`).waitFor();
        assert.equal(await page.getByText('fewer than 10 characters', { exact: false }).count(), 0, 'nor after a reload');
        user = { ...user, password: 'synthetic-password', token: await page.evaluate(() => localStorage.getItem('auth_token')) };
      }
      await ctx.close();
    }
  });

  await check('opening the settings renews the sign-in: the browser keeps the new one', async () => {
    const { ctx, page } = await open();
    const kept = () => page.evaluate(() => localStorage.getItem('auth_token'));
    await new Promise((r) => setTimeout(r, 1100)); // a sign-in is dated in whole seconds
    await page.evaluate((t) => localStorage.setItem('auth_token', t), user.token);
    await page.reload();
    await page.getByText(`Signed in as ${user.username}`).waitFor();
    const until = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url')).exp;
    assert.ok(until(await kept()) > until(user.token), 'it lasts longer than the one it was opened with');
    await ctx.close();
  });

  await check('changing the password works: the page says so, the old password stops working, the new one signs in', async () => {
    const { ctx, page } = await open({ token: user.token });
    await page.getByText(`Signed in as ${user.username}`).waitFor();
    const f = form(page);
    await f.current.fill(user.password);
    await f.next.fill('synthetic-password-2');
    await f.again.fill('synthetic-password-2');
    await f.save.click();
    await f.status.filter({ hasText: 'Login changed.' }).waitFor();
    await page.getByRole('button', { name: 'I kept it' }).click(); // the new recovery key (ui-login.mjs checks it)
    assert.equal(await f.current.inputValue(), '', 'the passwords empty after a change');
    assert.equal(await f.username.inputValue(), user.username, 'the username stays');
    assert.equal((await login(user.username, user.password)).status, 401, 'the old password no longer signs in');
    assert.equal((await login(user.username, 'synthetic-password-2')).status, 200, 'the new password signs in');
    await page.reload();
    await page.getByText(`Signed in as ${user.username}`).waitFor();
    await ctx.close();
    const j = await (await login(user.username, 'synthetic-password-2')).json();
    user = { ...user, token: j.token, password: 'synthetic-password-2' };
  });

  await check('a session signed in before the change is signed out by it; the one that changed it stays in', async () => {
    const other = await open({ token: user.token });
    await other.page.getByText(`Signed in as ${user.username}`).waitFor();
    // No wait: a session signed in earlier in the same second as the change is signed out too (a JWT's
    // `iat` is whole seconds, so the token carries the login's version).
    const mine = await open({ token: user.token });
    const f = form(mine.page);
    await f.current.fill(user.password);
    await f.next.fill('synthetic-password-3');
    await f.again.fill('synthetic-password-3');
    await f.save.click();
    await f.status.filter({ hasText: 'Login changed.' }).waitFor();
    const status = await (await fetch(base + '/api/auth/status', { headers: { Authorization: `Bearer ${user.token}` } })).json();
    assert.equal(status.status, 'login_required', 'the token from before the change no longer works');
    await other.page.reload();
    await other.page.getByRole('button', { name: 'Sign in' }).waitFor();
    await mine.page.reload();
    await mine.page.getByText(`Signed in as ${user.username}`).waitFor();
    await other.ctx.close();
    await mine.ctx.close();
    const j = await (await login(user.username, 'synthetic-password-3')).json();
    user = { ...user, token: j.token, password: 'synthetic-password-3' };
  });

  await check('a wrong current password says so by the form, keeps what was typed and changes nothing', async () => {
    const { ctx, page } = await open({ token: user.token });
    const f = form(page);
    await f.current.fill('not-the-password');
    await f.next.fill('synthetic-password-4');
    await f.again.fill('synthetic-password-4');
    await f.save.click();
    await page.getByText('The current password is wrong.').waitFor();
    await f.status.filter({ hasText: 'Not changed' }).waitFor();
    assert.equal(await f.current.inputValue(), 'not-the-password');
    assert.equal(await f.next.inputValue(), 'synthetic-password-4');
    assert.equal((await login(user.username, user.password)).status, 200, 'the password is unchanged');
    await ctx.close();
  });

  await check('after five wrong tries the current password waits: the field counts the seconds down, then the right one works', async () => {
    const { ctx, page } = await open({ token: user.token });
    const f = form(page);
    await f.current.fill('not-the-password');
    for (let i = 0; i < 5; i++) {
      const answered = page.waitForResponse('**/api/account/login');
      await f.save.click();
      assert.equal((await answered).status(), 403);
    }
    await page.getByText('The current password is wrong. Try again in 1 second.', { exact: false }).waitFor();
    await page.getByText('You can try again now.', { exact: false }).first().waitFor();
    await f.current.fill(user.password);
    await f.next.fill('synthetic-password-after');
    await f.again.fill('synthetic-password-after');
    await f.save.click();
    await page.getByRole('button', { name: 'I kept it' }).click();
    user = { ...user, password: 'synthetic-password-after', token: await page.evaluate(() => localStorage.getItem('auth_token')) };
    await ctx.close();
  });

  await check('a change Codename: Kaiju cannot save says "Not changed" and changes nothing: the old password still signs in and the session stays', async () => {
    // The change never goes live in memory before the write succeeds, so "Not changed" never signs the viewer out.
    const { ctx, page } = await open({ token: user.token });
    const f = form(page);
    await f.current.fill(user.password);
    await f.next.fill('synthetic-password-unsaved');
    await f.again.fill('synthetic-password-unsaved');
    const folder = root + '/config';
    fs.chmodSync(folder, 0o555); // a read-only config folder, as on a wrong volume owner
    try {
      await f.save.click();
      await f.status.filter({ hasText: 'Not changed: Codename: Kaiju could not save the login.' }).waitFor();
    } finally {
      fs.chmodSync(folder, 0o755);
    }
    assert.equal((await login(user.username, user.password)).status, 200, 'the old password still signs in');
    assert.equal((await login(user.username, 'synthetic-password-unsaved')).status, 401, 'the unsaved one does not');
    const status = await (await fetch(base + '/api/auth/status', { headers: { Authorization: `Bearer ${user.token}` } })).json();
    assert.equal(status.status, 'authenticated', 'the session that asked is still signed in');
    await ctx.close();
  });

  await check('signed in, no horizontal overflow and the page on the search box\'s left edge at 1280, 1366, 1440, 1920 and 390', async () => {
    for (const width of [1280, 1366, 1440, 1920, 390]) {
      const { ctx, page } = await open({ width, token: user.token });
      await page.getByText(`Signed in as ${user.username}`).waitFor();
      const m = await page.evaluate(() => {
        const w = document.documentElement.clientWidth;
        const over = [...document.querySelectorAll('body *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.right > w + 0.5; })
          .slice(0, 5).map((e) => `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 60)}`);
        return { scroll: document.documentElement.scrollWidth, client: w, over, main: document.querySelector('main').getBoundingClientRect().x, search: document.querySelector('[role=search]').getBoundingClientRect().x };
      });
      assert.ok(m.scroll <= m.client, `${width}: page is ${m.scroll}px wide in ${m.client}px`);
      assert.deepEqual(m.over, [], `${width}: elements past the right edge`);
      assert.equal(m.main, m.search, `${width}: the page and the search box share one left edge`);
      await ctx.close();
    }
  });

  await check('two new passwords that differ, or one too short, say so and send nothing', async () => {
    // Each case in a form of its own: after a failed Save, react-hook-form focuses the wrong field once more from
    // a timer. Run late, between `fill`'s focus and its typing, it put the next password in the other field.
    for (const { next, again, says } of [
      { next: 'synthetic-password-5', again: 'synthetic-password-6', says: 'The two new passwords differ.' },
      { next: '123456789', again: '123456789', says: 'Use at least 10 characters, or leave it empty to keep the password.' },
    ]) {
      const { ctx, page } = await open({ token: user.token });
      const sent = [];
      page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/account/')) sent.push(r.url()); });
      const f = form(page);
      await f.current.fill(user.password);
      await f.next.fill(next);
      await f.again.fill(again);
      await f.save.click();
      await page.getByText(says).waitFor();
      assert.deepEqual(sent, [], `"${says}" sends nothing`);
      assert.equal(await f.next.inputValue(), next, 'what was typed stays');
      await ctx.close();
    }
  });

  await check('signed out, the page asks to sign in there, then offers the change; the credits show either way', async () => {
    const { ctx, page } = await open();
    await page.getByRole('button', { name: 'Sign in' }).waitFor();
    assert.equal(await page.getByLabel('Current password', { exact: true }).count(), 0);
    await page.getByText(TMDB_NOTICE).waitFor();
    await page.getByLabel('Username').fill(user.username);
    await page.getByLabel('Password', { exact: true }).fill(user.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByText(`Signed in as ${user.username}`).waitFor();
    await page.getByLabel('Current password', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/account', 'still on Account');
    await ctx.close();
  });

  await check('the Version part warns that a copy or backup of the folder holds all the logins', async () => {
    const { ctx, page } = await open({ token: user.token });
    const part = page.getByRole('region', { name: 'Version' });
    await part.getByText(/A copy or backup of Codename: Kaiju's folder.*holds all the logins/).waitFor();
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    await ctx.close();
  });

  await check('the credits match the terms\' wording and show once, on Account only', async () => {
    const { ctx, page } = await open({ token: user.token });
    assert.equal(await page.getByText(TMDB_NOTICE, { exact: true }).count(), 1, 'TMDB\'s notice, once');
    const logo = page.getByRole('img', { name: 'TMDB' });
    assert.equal(await logo.count(), 1, 'TMDB\'s logo, once');
    assert.ok(await logo.evaluate((img) => img.complete && img.naturalWidth > 0), 'the logo loads (bundled, not fetched from TMDB)');
    assert.match(await logo.getAttribute('src'), /^(\/assets\/|data:image\/svg)/, 'bundled, not fetched from TMDB');
    assert.equal(await page.locator('a[href="https://www.themoviedb.org"]').count(), 1, 'a link to TMDB');
    const tvdb = page.locator('a[href="https://thetvdb.com"]');
    assert.equal(await tvdb.count(), 1, 'a direct link to TheTVDB.com, once');
    assert.equal((await tvdb.textContent()).trim(), 'TheTVDB.com');
    assert.match(await tvdb.evaluate((a) => a.closest('p').textContent), /^Metadata provided by TheTVDB\.com\.?$/);
    // The logo must be less prominent than Codename: Kaiju's own mark (terms §3).
    const h = await logo.evaluate((img) => img.getBoundingClientRect().height);
    const mark = await page.locator('aside a span[aria-hidden]').first().evaluate((w) => w.getBoundingClientRect().height);
    assert.ok(h > 0 && h < mark, `TMDB's logo (${h}px) smaller than Codename: Kaiju's wordmark (${mark}px)`);
    for (const p of OTHER_PAGES) {
      await page.goto(base + p);
      await page.locator('main h1').waitFor();
      assert.equal(await page.getByText(/uses TMDB/).count(), 0, `no credits on ${p}`);
    }
    await ctx.close();
  });

  await check('the search box finds the password and the credits, and choosing each lands on it (the search box\'s entries)', async () => {
    const { ctx, page } = await open({ token: user.token });
    await page.goto(base + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    const box = page.getByRole('combobox', { name: /Search pages, indexers/ });
    const results = page.getByRole('listbox', { name: 'Search results' });
    for (const [typed, label, target] of [['password', 'Change login', 'password'], ['tmdb', 'Credits', 'credits']]) {
      await box.click(); // after the first landing focus is in a field, where / is typed, not a shortcut
      await page.keyboard.type(typed);
      await results.waitFor();
      const shown = await results.locator('[role=option] [data-label]').allTextContents();
      assert.ok(shown.includes(label), `"${typed}" finds ${label}: ${JSON.stringify(shown)}`);
      await results.locator('[role=option]').filter({ has: page.locator('[data-label]', { hasText: label }) }).first().click();
      await page.locator('main h1').filter({ hasText: 'Account' }).waitFor();
      await page.waitForFunction((t) => document.activeElement?.closest(`[data-search-target="${t}"]`), target);
      if (target === 'password') assert.equal(await page.evaluate(() => document.activeElement?.labels?.[0]?.textContent), 'Username');
      assert.equal(await box.inputValue(), '');
    }
    await ctx.close();
  });

  await check('signed in, the Account page has zero axe violations and Tab reaches every control with a ring', async () => {
    const found = [];
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open({ width, colorScheme, token: user.token });
      await page.getByText(`Signed in as ${user.username}`).waitFor();
      // A failed change shows the error state too.
      await form(page).save.click();
      await page.getByText('Enter your current password to confirm.').waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${colorScheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      if (colorScheme === 'light') {
        const controls = await page.evaluate(() => {
          const sel = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';
          return [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length > 0).map((e, i) => { e.dataset.kbControl = String(i); return String(i); });
        });
        await page.evaluate(() => { document.activeElement?.blur(); window.getSelection()?.removeAllRanges(); });
        const reached = new Set(), rings = [];
        for (let i = 0; i < 80; i++) {
          await page.keyboard.press('Tab');
          const f = await page.evaluate(() => {
            const e = document.activeElement;
            if (!e || e === document.body) return null;
            const s = getComputedStyle(e);
            return { id: e.dataset.kbControl ?? null, ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2, what: e.tagName + ' ' + (e.getAttribute('aria-label') || e.textContent || '').trim().slice(0, 30) };
          });
          if (!f) continue; // past the last control, through the page, back to the first
          if (f.id !== null && reached.has(f.id)) break;
          if (f.id !== null) reached.add(f.id);
          if (!f.ring) rings.push(f.what);
        }
        assert.deepEqual(controls.filter((c) => !reached.has(c)), [], `${width}: controls Tab never reached`);
        assert.deepEqual(rings, [], `${width}: focused with no visible ring`);
      }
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
