// The login through a real browser: a sign-in is optional, changing the login keeps the viewer in, and a locked-out
// viewer gets back in from the sign-in page. The real Codename: Kaiju server serves the built UI with its fakes on
// loopback (ui-world/world.mjs); headless Chromium is the viewer. Checked: setup's "No sign-in" opens every settings
// page and API without a session while the addon routes still need their manifest key; Account turns sign-in on (a
// login and its recovery key) and off (the current password confirms); "Forgot your login?" takes the recovery key, a
// Usenet provider's password or the one-time code Codename: Kaiju writes to config/reset-code.txt, says a wrong answer
// in words (no limit on tries), and leaves the settings untouched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-LOGIN-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

// A fresh install, but holding a block provider that is switched off: its password still proves the owner.
const BLOCK_PASSWORD = 'synthetic-block-provider-password';
const FRESH = {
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
  world = await createUiWorld({ root, config: FRESH });
  const { base } = world;
  browser = await chromium.launch();
  const open = async (path, { width = 1440, token } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, reducedMotion: 'reduce' });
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

  await check('setup\'s "No sign-in" goes on to Connect with no login; every settings page and API then opens without a session, and the addon routes still need their key', async () => {
    const { ctx, page } = await open('/setup/login');
    await page.getByText('anyone on your network can then open these settings', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'No sign-in' }).click();
    await page.locator('main h1').filter({ hasText: 'Connect' }).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('auth_token')), null, 'no session was needed');
    const state = await call('/api/setup/state');
    assert.equal(state.status, 200, 'the setup state answers with no session');
    assert.equal(state.body.passed.login, true, 'the login step counts as done');
    assert.equal((await call('/api/config')).status, 200, 'the settings API answers with no session');
    assert.equal((await call('/api/auth/status')).body.signIn, false);
    for (const [path, title] of SETTINGS_PAGES) {
      await page.goto(base + path);
      await page.locator('main h1').filter({ hasText: title }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Sign in' }).count(), 0, `${path} asks no sign-in`);
    }
    await page.goto(base + '/account');
    await page.getByText('Sign-in is off', { exact: true }).waitFor();
    await ctx.close();
    // The addon routes are unchanged: the manifest answers at its key only.
    const users = JSON.parse(fs.readFileSync(root + '/config/users.json', 'utf8'));
    const key = users.users[0].manifests[0].id;
    assert.equal((await fetch(`${base}/stremio/${key}/manifest.json`)).status, 200, 'the manifest at its key');
    assert.equal((await fetch(`${base}/stremio/00000000-0000-4000-8000-000000000000/manifest.json`)).status, 404, 'a wrong key is still refused');
  });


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

  await check('Account turns sign-in on: a login with its recovery key shown once (Copy, Download), the page stays signed in, and the API then needs a session', async () => {
    const { ctx, page } = await open('/account');
    await page.getByLabel('Username').fill(me.username);
    await page.getByLabel('Password', { exact: true }).fill(me.password);
    await page.getByLabel('Password again', { exact: true }).fill(me.password);
    await page.getByRole('button', { name: 'Turn sign-in on' }).click();
    firstKey = await keptKey(page, 'I kept it');
    await page.getByText(`Signed in as ${me.username}`).waitFor();
    token = await page.evaluate(() => localStorage.getItem('auth_token'));
    assert.ok(token, 'the page keeps its new session');
    assert.equal((await call('/api/config')).status, 401, 'the API needs a session again');
    assert.equal((await call('/api/config', { token })).status, 200);
    assert.equal((await call('/api/auth/status')).body.signIn, true);
    await page.reload();
    await page.getByText(`Signed in as ${me.username}`).waitFor();
    await ctx.close();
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

  await check('"Forgot your login?" with a Usenet provider\'s password (a block provider, switched off): a wrong one is said in words, the right one can turn sign-in off', async () => {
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
    await box.getByRole('radio', { name: 'Turn sign-in off' }).check();
    await box.getByRole('button', { name: 'Turn sign-in off' }).click();
    await box.waitFor({ state: 'detached' });
    await page.locator('main').getByText('Connections').first().waitFor();
    assert.equal((await call('/api/config')).status, 200, 'everything opens without a session');
    assert.equal((await call('/api/auth/status')).body.signIn, false);
    assert.equal(settingsFile(), settings, 'config.json is untouched by the reset');
    await ctx.close();
  });

  await check('Account turns sign-in off only with the current password, said in words when wrong', async () => {
    // On again first (the API, as the page did above).
    const on = await call('/api/account/sign-in', { method: 'POST', body: { on: true, username: me.username, password: me.password } });
    assert.equal(on.status, 200);
    key = on.body.recoveryKey;
    const { ctx, page } = await open('/account', { token: on.body.token });
    await page.getByText(`Signed in as ${me.username}`).waitFor();
    await page.getByRole('button', { name: 'Turn sign-in off' }).click();
    await page.getByText('anyone on your network can open these settings', { exact: false }).first().waitFor();
    const confirm = page.locator('[data-search-target="sign-in"]');
    await confirm.getByLabel('Current password', { exact: true }).fill('not-the-password');
    await confirm.getByRole('button', { name: 'Turn sign-in off' }).click();
    await confirm.getByText('The current password is wrong.').waitFor();
    assert.equal((await call('/api/config')).status, 401, 'still on');
    await confirm.getByLabel('Current password', { exact: true }).fill(me.password);
    await confirm.getByRole('button', { name: 'Turn sign-in off' }).click();
    await page.getByText('Sign-in is off', { exact: true }).waitFor();
    assert.equal((await call('/api/config')).status, 200, 'off: the API opens without a session');
    await ctx.close();
    const again = await call('/api/account/sign-in', { method: 'POST', body: { on: true, username: me.username, password: me.password } });
    assert.equal(again.status, 200);
    key = again.body.recoveryKey;
  });

  await check('"Lost both?" writes a one-time code to config/reset-code.txt and the log; a wrong code is said in words; the right one sets a new login once; the settings are untouched', async () => {
    const settings = settingsFile();
    const { ctx, page } = await open('/indexers');
    await page.getByRole('button', { name: 'Forgot your login?' }).click();
    const box = page.getByRole('dialog', { name: 'Forgot your login?' });
    await box.getByRole('button', { name: 'Lost both?' }).click();
    await box.getByText('Codename: Kaiju wrote a one-time code', { exact: false }).waitFor();
    const file = fs.readFileSync(root + '/config/reset-code.txt', 'utf8');
    const code = file.match(/reset code: ([A-Z0-9]{4}-[A-Z0-9]{4})/)[1];
    assert.match(world.log(), new RegExp(`Login reset code: ${code}`), 'the code is in the log too');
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
    const reused = await call('/api/auth/recovery', { method: 'POST', body: { proof: { kind: 'code', value: code }, signInOff: true } });
    assert.equal(reused.status, 403, 'a code works once');
    assert.match(reused.body.error, /No code is waiting/);
    assert.equal(settingsFile(), settings, 'config.json is untouched by the reset');
    await ctx.close();
  });

  await check('wrong answers have no limit: after a 6th wrong code the right one works, after a 6th wrong key the right key works; each wrong one is said in words', async () => {
    const recover = (proof) => call('/api/auth/recovery', { method: 'POST', body: { proof } });
    assert.equal((await call('/api/auth/recovery/code', { method: 'POST' })).status, 200);
    const code = fs.readFileSync(root + '/config/reset-code.txt', 'utf8').match(/reset code: (\S+)/)[1];
    let r;
    for (let i = 0; i < 6; i++) r = await recover({ kind: 'code', value: 'WRONG-CODE' });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, "That isn't the code in config/reset-code.txt.", 'said in words, with no tries counted');
    r = await recover({ kind: 'code', value: code });
    assert.equal(r.status, 200, 'the right code still works');
    assert.equal(r.body.ok, true);
    for (let i = 0; i < 6; i++) r = await recover({ kind: 'recovery-key', value: 'WRONG-KEY' });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, "That isn't the recovery key.");
    r = await recover({ kind: 'recovery-key', value: key });
    assert.equal(r.status, 200, 'the right key still works');
    assert.equal(r.body.ok, true);
    for (let i = 0; i < 6; i++) r = await recover({ kind: 'provider-password', value: 'not-a-provider-password' });
    assert.equal(r.body.error, "That isn't the password of any Usenet provider Codename: Kaiju holds.");
    r = await recover({ kind: 'provider-password', value: BLOCK_PASSWORD });
    assert.equal(r.status, 200, 'the right password still works');
    assert.equal(r.body.ok, true);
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
