// The login through a real browser: the settings always need one, changing the login keeps the viewer in, and a locked-out
// viewer gets back in from the sign-in page. The real Codename: Kaiju server serves the built UI with its fakes on
// loopback (ui-world/world.mjs); headless Chromium is the viewer. Checked: a copy that an
// older Version ran with no sign-in asks for a login on every page, keeps its settings and install link with it, and its
// players go on meanwhile (over HTTP: login-needed.mjs); "Forgot your login?" takes the recovery key, a
// Usenet provider's password or the one-time code Codename: Kaiju writes to config/reset-code.txt, says a wrong answer
// in words, and leaves the settings untouched; after five wrong ones the page counts down the wait (over HTTP: sign-in.mjs).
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
const report = { id: 'INT-UI-LOGIN-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

// A copy with no sign-in, as an older Version leaves it, holding a block provider that is switched off: its password still proves the owner.
const BLOCK_PASSWORD = 'synthetic-block-provider-password';
const LINK = '11111111-1111-4111-8111-111111111111';
const OLD_USERS = { jwtSecret: 'synthetic-jwt-secret', signIn: false, deviceProfiles: true, users: [{ id: 'synthetic-user', username: '', passwordHash: '',
  createdAt: '2026-11-01T00:00:00.000Z', manifests: [{ id: LINK, name: 'King of the Kaiju', createdAt: '2026-11-01T00:00:00.000Z' }] }] };
const OLD_CONFIG = {
  healthChecks: { providers: [{ id: 'block-1', name: 'Block', host: '127.0.0.1', port: 9, useTLS: false, username: 'synthetic-block',
    password: BLOCK_PASSWORD, enabled: false, type: 'backup' }] },
  indexers: [],
};
const SETTINGS_PAGES = [['/status', 'Status'], ['/indexers', 'Indexers'], ['/usenet', 'Usenet'], ['/results', 'Results'], ['/playback', 'Playback'], ['/install', 'Install'], ['/account', 'Account']];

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
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/users.json', JSON.stringify(OLD_USERS));
  world = await createUiWorld({ root, config: OLD_CONFIG });
  const { base } = world;
  browser = await chromium.launch();
  const open = async (path, { width = 1440, token, colorScheme } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, reducedMotion: 'reduce', colorScheme });
    if (token) await ctx.addInitScript((t) => { if (!sessionStorage.getItem('ck-test-seeded')) { localStorage.setItem('auth_token', t); sessionStorage.setItem('ck-test-seeded', '1'); } }, token);
    const page = await ctx.newPage();
    await page.goto(base + path);
    await page.locator('main h1').waitFor();
    return { ctx, page };
  };
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const headers = { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  const login = (username, password) => call('/api/auth/login', { method: 'POST', body: { username, password } });
  const settingsFile = () => fs.readFileSync(root + '/config/config.json', 'utf8');
  /** The recovery key the page shows once, after checking it has Copy and Download (and that Download saves it). */
  const keptKey = async (page, done) => {
    const key = (await page.getByLabel('Recovery key', { exact: true }).textContent()).trim();
    assert.match(key, /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/);
    await page.getByRole('button', { name: 'Copy' }).waitFor();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download' }).click()]);
    assert.match(fs.readFileSync(await download.path(), 'utf8'), new RegExp(key));
    await page.getByRole('button', { name: done }).click();
    return key;
  };
  let me = { username: 'owner', password: 'synthetic-login-1' }, token, firstKey, key;

  await check('a copy an older Version ran with no sign-in: every settings page asks for a login in plain words, for it alone, and players go on', async () => {
    for (const [path] of [['/'], ...SETTINGS_PAGES, ['/setup/login'], ['/setup/connect']]) {
      const { ctx, page } = await open(path);
      await page.locator('main h1').filter({ hasText: 'Create a login' }).waitFor();
      await page.getByText('this copy has none yet', { exact: false }).waitFor();
      await page.getByText('Your players keep playing', { exact: false }).waitFor();
      assert.deepEqual(await page.locator('main').getByRole('button').allTextContents(), ['Show', 'Show', 'Create login'], path);
      assert.equal(await page.getByRole('region', { name: 'New Version' }).count(), 0);
      await ctx.close();
    }
    assert.equal((await call('/api/config')).status, 401);
    assert.equal((await fetch(`${base}/stremio/${LINK}/manifest.json`)).status, 200, 'the manifest at its key');
    assert.equal((await fetch(`${base}/stremio/00000000-0000-4000-8000-000000000000/manifest.json`)).status, 404, 'a wrong key is still refused');
  });

  await check('the page that asks for a login holds at every width, light and dark: no sideways scrolling, no axe violations, every control reached by Tab', async () => {
    for (const colorScheme of ['light', 'dark']) for (const width of [1440, 390]) {
      const { ctx, page } = await open('/account', { width, colorScheme });
      await page.getByRole('button', { name: 'Create login' }).click(); // its errors shown too
      await page.getByText('Choose a username.', { exact: true }).waitFor();
      await page.getByText('Use at least 10 characters.', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, `${width}`);
      assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), [], `${width} ${colorScheme}`);
      await page.getByLabel('Username').focus();
      const reached = [];
      for (let i = 0; i < 5; i++) {
        await page.keyboard.press('Tab');
        reached.push(await page.evaluate(() => document.activeElement.getAttribute('aria-label') ?? document.activeElement.labels?.[0]?.textContent ?? document.activeElement.textContent));
      }
      assert.deepEqual(reached.map((r) => r.replace(/At least.*$/, '').trim()), ['Password', 'Show password', 'Password again', 'Show password again', 'Create login']);
      await ctx.close();
    }
  });

  await check('a page open since before the update, still waiting for it to end, loads itself again and asks for the login', async () => {
    const { ctx, page } = await open('/account');
    // What an older Version said while it ran: no login needed, and an update under way.
    await page.route('**/api/auth/status', (r) => r.fulfill({ json: { status: 'authenticated', manifests: [] } }));
    await page.route('**/api/version', (r) => r.fulfill({ json: { newest: null, before: null, last: null, running: '0.0.1',
      update: { phase: 'working', words: 'Updating: Codename: Kaiju will be back in about a minute.' } } }));
    await page.reload();
    await page.getByText('will be back in about a minute', { exact: false }).waitFor();
    await page.unrouteAll();
    await page.locator('main h1').filter({ hasText: 'Create a login' }).waitFor({ timeout: 15_000 });
    await ctx.close();
  });

  await check('the login is made there, its recovery key shown once (Copy, Download), and the page asked for opens; the settings and install link are the same', async () => {
    const settings = settingsFile();
    const { ctx, page } = await open('/account');
    await page.getByLabel('Username').fill(me.username);
    await page.getByLabel('Password', { exact: true }).fill(me.password);
    await page.getByLabel('Password again', { exact: true }).fill('something-else');
    await page.getByRole('button', { name: 'Create login' }).click();
    await page.getByText("The two passwords don't match.").waitFor();
    await page.getByLabel('Password again', { exact: true }).fill(me.password);
    await page.getByRole('button', { name: 'Create login' }).click();
    firstKey = await keptKey(page, 'I kept it, open my settings');
    await page.getByText(`Signed in as ${me.username}`).waitFor();
    assert.equal(await page.getByRole('button', { name: /sign-in/i }).count(), 0, 'nothing turns sign-in on or off');
    token = await page.evaluate(() => localStorage.getItem('auth_token'));
    assert.equal((await call('/api/config')).status, 401, 'the API needs the session');
    assert.equal((await call('/api/config', { token })).status, 200);
    const links = (await call('/api/profiles', { token })).body.map((p) => p.key);
    assert.deepEqual(links, [LINK]);
    assert.equal(settingsFile(), settings, 'config.json is untouched');
    await page.reload();
    await page.getByText(`Signed in as ${me.username}`).waitFor();
    await ctx.close();
    const other = await open('/indexers');
    await other.page.getByRole('button', { name: 'Sign in' }).waitFor();
    await other.ctx.close();
  });

  await check('Account changes the username and the password in one form: the current password confirms, errors show by their field, the page stays signed in and a new recovery key replaces the old', async () => {
    const { ctx, page } = await open('/account', { token });
    await page.getByText(`Signed in as ${me.username}`).waitFor();
    const form = page.locator('form[data-search-target="password"]');
    assert.equal(await form.getByLabel('Username').inputValue(), me.username, 'the username is there to change');
    await form.getByLabel('Username').fill('owner-renamed');
    await form.getByLabel('New password', { exact: true }).fill('synthetic-login-2');
    await form.getByLabel('New password again', { exact: true }).fill('synthetic-login-2');
    // Show and hide: the typed password can be read before saving.
    await form.getByRole('button', { name: 'Show new password', exact: true }).click();
    assert.equal(await form.getByLabel('New password', { exact: true }).getAttribute('type'), 'text');
    await form.getByLabel('Current password', { exact: true }).fill('not-the-password');
    await form.getByRole('button', { name: 'Save login' }).click();
    await form.getByText('The current password is wrong.').waitFor();
    assert.equal(await form.getByLabel('Username').inputValue(), 'owner-renamed', 'what was typed stays');
    assert.equal((await login(me.username, me.password)).status, 200, 'nothing changed');
    await form.getByLabel('Current password', { exact: true }).fill(me.password);
    await form.getByRole('button', { name: 'Save login' }).click();
    key = await keptKey(page, 'I kept it');
    await page.getByText('Signed in as owner-renamed').waitFor();
    assert.equal((await login(me.username, me.password)).status, 401, 'the old login no longer signs in');
    assert.equal((await login(me.username, 'synthetic-login-2')).status, 401, 'nor the old name with the new password');
    me = { username: 'owner-renamed', password: 'synthetic-login-2' };
    assert.equal((await login(me.username, me.password)).status, 200, 'the new login signs in');
    assert.equal((await call('/api/config', { token })).status, 401, 'a session from before the change is signed out');
    await page.reload();
    await page.getByText(`Signed in as ${me.username}`).waitFor();
    token = await page.evaluate(() => localStorage.getItem('auth_token'));
    assert.notEqual(key, firstKey);
    await ctx.close();
  });

  await check('"Forgot your login?" with the recovery key: the box says it keeps the settings, an old key is refused in words, the current one sets a new login and signs in; the settings are untouched', async () => {
    const settings = settingsFile();
    const { ctx, page } = await open('/account');
    await page.getByRole('button', { name: 'Forgot your login?' }).click();
    const box = page.getByRole('dialog', { name: 'Forgot your login?' });
    await box.getByText('Your settings stay as they are', { exact: false }).first().waitFor();
    await box.getByLabel('Recovery key', { exact: true }).fill(firstKey);
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByText(/^That isn't the recovery key\.$/).waitFor();
    await box.getByLabel('Recovery key', { exact: true }).fill(key.toLowerCase().replaceAll('-', ' '));
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByLabel('New username').fill('owner-again');
    await box.getByLabel('New password', { exact: true }).fill('synthetic-login-3');
    await box.getByLabel('New password again', { exact: true }).fill('synthetic-login-3');
    await box.getByRole('button', { name: 'Set login and sign in' }).click();
    const newKey = await keptKey(page, 'I kept it, sign me in');
    await page.getByText('Signed in as owner-again').waitFor();
    me = { username: 'owner-again', password: 'synthetic-login-3' };
    assert.equal((await login(me.username, me.password)).status, 200);
    assert.equal((await call('/api/auth/recovery', { method: 'POST', body: { proof: { kind: 'recovery-key', value: key } } })).status, 403, 'the used key is replaced');
    key = newKey;
    assert.equal(settingsFile(), settings, 'config.json is untouched by the reset');
    await ctx.close();
  });

  await check('"Forgot your login?" with a Usenet provider\'s password (a block provider, switched off): a wrong one is said in words, the right one sets a new login', async () => {
    const settings = settingsFile();
    const { ctx, page } = await open('/status');
    await page.getByRole('button', { name: 'Forgot your login?' }).click();
    const box = page.getByRole('dialog', { name: 'Forgot your login?' });
    await box.getByRole('radio', { name: /Usenet provider's password/ }).check();
    await box.getByLabel('Usenet provider password', { exact: true }).fill('not-a-provider-password');
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByText(/^That isn't the password of any Usenet provider Codename: Kaiju holds\.$/).waitFor();
    await box.getByLabel('Usenet provider password', { exact: true }).fill(BLOCK_PASSWORD);
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByLabel('New username').waitFor();
    assert.equal(await box.getByRole('radio').count(), 0, 'a new login is the one way on');
    me = { username: 'owner-by-provider', password: 'synthetic-login-5' };
    await box.getByLabel('New username').fill(me.username);
    await box.getByLabel('New password', { exact: true }).fill(me.password);
    await box.getByLabel('New password again', { exact: true }).fill(me.password);
    await box.getByRole('button', { name: 'Set login and sign in' }).click();
    key = await keptKey(page, 'I kept it, sign me in');
    await page.locator('main').getByText('Connections').first().waitFor();
    assert.equal((await login(me.username, me.password)).status, 200);
    assert.equal(settingsFile(), settings, 'config.json is untouched by the reset');
    await ctx.close();
  });

  await check('"Lost both?" writes a one-time code to config/reset-code.txt, not to the log; a wrong code is said in words; the right one sets a new login once; the settings are untouched', async () => {
    const settings = settingsFile();
    const { ctx, page } = await open('/indexers');
    await page.getByRole('button', { name: 'Forgot your login?' }).click();
    const box = page.getByRole('dialog', { name: 'Forgot your login?' });
    await box.getByRole('button', { name: 'Lost both?' }).click();
    await box.getByText('Codename: Kaiju wrote a one-time code', { exact: false }).waitFor();
    const file = fs.readFileSync(root + '/config/reset-code.txt', 'utf8');
    const code = file.match(/reset code: ([A-Z0-9]{4}-[A-Z0-9]{4})/)[1];
    assert.ok(!world.log().includes(code), 'the code is in its file alone');
    await box.getByLabel('Code from config/reset-code.txt').fill('AAAA-AAAA');
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByText(/^That isn't the code in config\/reset-code\.txt\.$/).waitFor();
    await box.getByLabel('Code from config/reset-code.txt').fill(code);
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByLabel('New username').fill('owner-coded');
    await box.getByLabel('New password', { exact: true }).fill('synthetic-login-4');
    await box.getByLabel('New password again', { exact: true }).fill('synthetic-login-4');
    await box.getByRole('button', { name: 'Set login and sign in' }).click();
    key = await keptKey(page, 'I kept it, sign me in');
    await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
    me = { username: 'owner-coded', password: 'synthetic-login-4' };
    assert.equal((await login(me.username, me.password)).status, 200);
    assert.ok(!fs.existsSync(root + '/config/reset-code.txt'), 'the used code is gone');
    const reused = await call('/api/auth/recovery', { method: 'POST', body: { proof: { kind: 'code', value: code }, login: me } });
    assert.equal(reused.status, 403, 'a code works once');
    assert.match(reused.body.error, /No code is waiting/);
    assert.equal(settingsFile(), settings, 'config.json is untouched by the reset');
    await ctx.close();
  });

  await check('after five wrong tries the sign-in and "Forgot your login?" say how many seconds are left and count them down; nobody is locked out', async () => {
    const { ctx, page } = await open('/account');
    const signIn = async (password) => {
      const answered = page.waitForResponse('**/api/auth/login');
      await page.getByLabel('Username').fill(me.username);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in' }).click();
      return (await answered).status();
    };
    for (let i = 0; i < 4; i++) assert.equal(await signIn('wrong'), 401);
    await page.getByText('Wrong username or password. Check both and try again.', { exact: true }).waitFor();
    for (const wait of [1, 2]) {
      assert.equal(await signIn('wrong'), 401);
      await page.getByText(`Check both. Try again in ${wait} second`, { exact: false }).waitFor();
      await page.getByText('You can try again now.', { exact: false }).first().waitFor();
    }
    assert.equal(await signIn('wrong'), 401);
    const shown = page.getByRole('status').filter({ hasText: 'Try again in' });
    for (const left of [4, 3]) await shown.locator('[aria-hidden]').filter({ hasText: `Try again in ${left} seconds.` }).waitFor();
    assert.equal(await shown.locator('.sr-only').textContent(), 'Try again in 4 seconds.', 'read out once, not each second');
    assert.equal(await signIn(me.password), 429, 'the right password waits too');
    await page.getByText(/^Too many wrong tries\. Try again in/).waitFor();
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    await page.getByRole('button', { name: 'Forgot your login?' }).click();
    const box = page.getByRole('dialog', { name: 'Forgot your login?' });
    await box.getByLabel('Recovery key', { exact: true }).fill(key);
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByText(/^Too many wrong tries\. Try again in/).waitFor();
    await box.getByText('You can try again now.', { exact: false }).first().waitFor();
    await box.getByRole('button', { name: 'Check' }).click();
    await box.getByLabel('New username').waitFor();
    await ctx.close();
    assert.equal((await login(me.username, me.password)).status, 200);
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close();
  await world?.stop();
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
