// The Usenet page through a real browser, plus what it saves over HTTP.
// The real Codename: Kaiju server serves the built UI on a set-up install, runs as with the compose file's built-in AltMount
// against the stateful fake of AltMount's setup API, and has a fake Usenet provider that checks the login. The viewer
// already has a provider saved with an old password (Codename: Kaiju and AltMount both hold it). Headless Chromium, as the
// viewer, opens /usenet, gets a wrong password refused with the reason and nothing written, then saves the right one
// and sees it reach the fake AltMount; turns "Verify TLS certificates" off under Advanced and reads its warning; and
// sees AltMount's status line, "Connected, built in".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, USENET_LOGIN } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-USENET-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const OLD_PASSWORD = 'synthetic-old-news-password';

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
  world = await createUiWorld({ root, config: { healthChecks: { providers: [] } }, altmountBuiltIn: true });
  const { base, altmount, usenet } = world;
  const { token } = await world.setupUser();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
    return { status: r.status, body: await r.json() };
  };
  /** What Codename: Kaiju keeps in its file, and what it holds live, as the page reads it. */
  const kept = async () => ({ saved: world.savedProviders(), live: (await api('/api/usenet/provider')).body.provider });
  const inAltmount = () => {
    assert.equal(altmount.state.providers.length, 1, 'AltMount holds one provider');
    return altmount.state.providers[0];
  };
  const altmountHolds = async (password, what) => {
    for (const end = Date.now() + 5000; inAltmount().password !== password; await new Promise((r) => setTimeout(r, 50))) {
      if (Date.now() > end) assert.equal(inAltmount().password, password, what);
    }
  };

  // The provider as saved before this visit, with the password the viewer has since changed at their provider.
  usenet.account.password = OLD_PASSWORD;
  const seeded = await api('/api/usenet/provider', {
    method: 'POST',
    body: JSON.stringify({ host: usenet.host, port: usenet.port, useTLS: false, username: USENET_LOGIN.username, password: OLD_PASSWORD, connections: 30 }),
  });
  assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
  await altmountHolds(OLD_PASSWORD, 'AltMount got the seeded provider');
  usenet.account.password = USENET_LOGIN.password;

  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const heading = () => page.locator('main h1');
  const provider = () => page.getByRole('region', { name: /Usenet provider/ });
  const result = () => provider().getByRole('status').last();
  const save = () => provider().getByRole('button', { name: 'Save and test' }).click();
  const openUsenet = async () => {
    await page.goto(base + '/usenet');
    await heading().filter({ hasText: 'Usenet' }).waitFor();
    await provider().getByLabel('Server address').waitFor();
  };

  await check('the Usenet page shows the saved provider without its password, and AltMount says Connected, built in', async () => {
    await openUsenet();
    const p = provider();
    assert.equal(await p.getByLabel('Server address').inputValue(), usenet.host);
    assert.equal(await p.getByLabel('Port').inputValue(), String(usenet.port));
    assert.equal(await p.getByLabel('Username').inputValue(), USENET_LOGIN.username);
    assert.equal(await p.getByLabel('Password').inputValue(), '', 'the password is never sent back');
    assert.equal(await p.getByLabel(/Connections/).inputValue(), '30');
    const am = page.getByRole('region', { name: 'AltMount' });
    await am.getByText('Connected, built in').waitFor();
  });

  await check('a wrong password is refused with the reason, keeps what was typed, and nothing is written', async () => {
    const before = await kept();
    assert.equal(before.saved[0].password, OLD_PASSWORD);
    await provider().getByLabel('Password').fill('not-the-password');
    await save();
    await result().getByText('Login failed: the server rejected the password').waitFor();
    assert.equal(await provider().getByLabel('Password').inputValue(), 'not-the-password');
    assert.equal(await provider().getByLabel('Server address').inputValue(), usenet.host);
    assert.deepEqual(usenet.logins.at(-1), { username: USENET_LOGIN.username, ok: false }, 'the provider was asked');
    assert.deepEqual(await kept(), before, 'Codename: Kaiju kept the old provider');
    assert.equal(inAltmount().password, OLD_PASSWORD, 'AltMount still holds the old password');
  });

  await check('a changed password is tested, saved, and reaches the fake AltMount', async () => {
    await provider().getByLabel('Password').fill(USENET_LOGIN.password);
    await save();
    await result().getByText('Connected, 30 connections allowed').waitFor();
    assert.deepEqual(usenet.logins.at(-1), { username: USENET_LOGIN.username, ok: true });
    const k = await kept();
    assert.equal(k.saved.length, 1, 'still one provider, changed in place');
    assert.equal(k.saved[0].password, USENET_LOGIN.password);
    await altmountHolds(USENET_LOGIN.password, 'AltMount got the new password');
    assert.equal(altmount.state.providers.length, 1, 'AltMount updated its provider rather than adding one');
  });

  await check('another port asks for the password again, and the saved provider stays as it was', async () => {
    const before = await kept(), asked = usenet.logins.length;
    await openUsenet();
    await provider().getByLabel('Port').fill('564');
    await save();
    await provider().getByText('Enter the password for this account.').waitFor();
    assert.deepEqual([await kept(), usenet.logins.length], [before, asked]);
  });

  await check('"Verify TLS certificates" sits under Advanced, on; with TLS on, turning it off shows its warning', async () => {
    await openUsenet();
    const p = provider();
    const verify = () => p.getByRole('switch', { name: 'Verify TLS certificates' });
    const tls = p.getByRole('switch', { name: /Encrypted connection/ });
    assert.equal(await verify().count(), 0, 'Advanced starts closed');
    assert.equal(await tls.getAttribute('aria-checked'), 'false', 'the fake provider speaks no TLS');
    await tls.click();
    await p.getByRole('button', { name: /Advanced/ }).click();
    assert.equal(await verify().getAttribute('aria-checked'), 'true');
    assert.equal(await p.getByText(/Anyone between Codename: Kaiju and your provider/).count(), 0, 'no warning while it is on');
    await verify().click();
    await p.getByText(/Anyone between Codename: Kaiju and your provider/).waitFor();
    await p.getByText('Verify TLS certificates: Off').waitFor();
  });

  await check('with Encrypted connection (TLS) off, Advanced says the check applies only with TLS, and gives no warning', async () => {
    const p = provider();
    await p.getByRole('switch', { name: /Encrypted connection/ }).click();
    await p.getByText('Verify TLS certificates: only with TLS').waitFor();
    await p.getByText(/only when Encrypted connection \(TLS\) is on/).waitFor();
    assert.equal(await p.getByText(/Anyone between Codename: Kaiju and your provider/).count(), 0);
    assert.equal(await p.getByRole('switch', { name: 'Verify TLS certificates' }).getAttribute('aria-checked'), 'false', 'the setting itself is kept');
  });

  await check('saving with the TLS check off saves it in Codename: Kaiju and tells the built-in AltMount; a reload shows it off', async () => {
    await save();
    await result().getByText('Connected, 30 connections allowed').waitFor();
    assert.equal((await api('/api/usenet/provider')).body.provider.verifyTlsCertificates, false);
    for (const end = Date.now() + 5000; inAltmount().insecure_tls !== true; await new Promise((r) => setTimeout(r, 50))) {
      if (Date.now() > end) assert.equal(inAltmount().insecure_tls, true, 'AltMount accepts any certificate too');
    }
    await openUsenet();
    await provider().getByRole('button', { name: /Advanced/ }).click();
    assert.equal(await provider().getByRole('switch', { name: 'Verify TLS certificates' }).getAttribute('aria-checked'), 'false');
  });

  await check('a failed test leaves the TLS check as it was', async () => {
    const r = await api('/api/usenet/provider', {
      method: 'POST',
      body: JSON.stringify({ host: usenet.host, port: usenet.port, useTLS: false, username: USENET_LOGIN.username, password: 'not-the-password', connections: 30, verifyTlsCertificates: true }),
    });
    assert.equal(r.status, 422);
    assert.equal((await api('/api/usenet/provider')).body.provider.verifyTlsCertificates, false);
    assert.equal(inAltmount().insecure_tls, true);
  });

  await check('AltMount\'s state over HTTP', async () => {
    const r = await api('/api/usenet/altmount');
    assert.equal(r.status, 200);
    const { ok, state, builtIn } = r.body;
    assert.deepEqual({ ok, state, builtIn }, { ok: true, state: 'Connected, built in', builtIn: true });
    assert.equal((await fetch(base + '/api/usenet/altmount')).status, 401, 'it needs the login');
  });

  await check('when AltMount stops taking streams its line says so with the reason, and Check again finds it back', async () => {
    altmount.state.stremio.enabled = false;
    await openUsenet();
    const am = page.getByRole('region', { name: 'AltMount' });
    // AltMount answers but refuses Codename: Kaiju's streams: said in Codename: Kaiju's words, with what to do, never AltMount's own.
    await am.getByText('Not ready').waitFor();
    await am.getByText(/Restart Codename: Kaiju so it sets AltMount up again/).waitFor();
    assert.equal(await am.getByText(/Stremio|AltMount settings/).count(), 0, 'no AltMount wording the viewer cannot act on');
    assert.equal(await am.getByText('Connected, built in').count(), 0);
    altmount.state.stremio.enabled = true;
    await am.getByRole('button', { name: 'Check again' }).click();
    await am.getByText('Connected, built in').waitFor();
  });

  await check('when Codename: Kaiju knows why AltMount is not set up, its line says that, not "restart" (a restart repeats the same failed login)', async () => {
    const u = altmount.state.users[0];
    const saved = { ...u };
    Object.assign(u, { password: 'changed-elsewhere-synthetic', api_key: 'changed-elsewhere-synthetic' });
    try {
      const p = (await api('/api/usenet/provider')).body.provider;
      await api('/api/usenet/provider', { method: 'POST', body: JSON.stringify({ host: p.host, port: p.port, useTLS: p.useTLS, username: p.username, connections: p.connections }) });
      await openUsenet();
      const am = page.getByRole('region', { name: 'AltMount' });
      await am.getByText('Not set up').waitFor();
      await am.getByText(/Remove AltMount's config volume/).waitFor();
      assert.equal(await am.getByText(/Restart Codename: Kaiju/).count(), 0);
    } finally {
      Object.assign(u, saved);
      const p = (await api('/api/usenet/provider')).body.provider;
      await api('/api/usenet/provider', { method: 'POST', body: JSON.stringify({ host: p.host, port: p.port, useTLS: p.useTLS, username: p.username, connections: p.connections }) });
    }
  });

  await check('the search box finds the provider and the TLS check, and lands on each: Advanced opens for the switch', async () => {
    const box = page.getByRole('combobox', { name: /Search pages, indexers/ });
    const focusedTarget = () => page.evaluate(() => document.activeElement?.closest('[data-search-target]')?.getAttribute('data-search-target') ?? null);
    await page.goto(base + '/status');
    await heading().waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('verify tls');
    await page.getByRole('option', { name: /Verify TLS certificates/ }).waitFor();
    await page.keyboard.press('Enter');
    await heading().filter({ hasText: 'Usenet' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-search-target="usenet-verify-tls"]'));
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'switch', 'focus is on the switch itself');
    assert.equal(await provider().getByRole('switch', { name: 'Verify TLS certificates' }).isVisible(), true, 'Advanced opened');
    await box.click();
    await page.keyboard.type('password');
    await page.getByRole('option', { name: /Usenet provider/ }).click();
    await page.waitForFunction(() => document.activeElement?.closest('[data-search-target="usenet-provider"]'));
    assert.equal(await focusedTarget(), 'usenet-provider');
    assert.equal(await page.evaluate(() => document.activeElement?.id && document.querySelector(`label[for="${document.activeElement.id}"]`)?.textContent), 'Server address');
  });

  await check('the Usenet page has zero axe violations and no sideways scroll, light and dark, desktop and phone', async () => {
    const found = [];
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [1280, 'light'], [390, 'light'], [390, 'dark']]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await openUsenet();
      await provider().getByRole('button', { name: /Advanced/ }).click();
      await provider().getByLabel('Password').fill('not-the-password');
      await save();
      await result().getByText('Login failed').waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${colorScheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      assert.ok(m[0] <= m[1], `${width}: page is ${m[0]}px wide in ${m[1]}px`);
    }
    assert.deepEqual(found, []);
  });
  await ctx.close();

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
