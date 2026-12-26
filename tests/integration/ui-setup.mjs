// First-time setup through a real browser, plus the setup state over HTTP.
// The real Codename: Kaiju server serves the built UI on a fresh install (no user, no provider, no indexer, no TMDB key),
// starts the fake Yamata Reactor as its own, and has a fake Usenet provider that checks the login. Headless Chromium, as a first-time viewer, creates the login, enters the provider
// once, gets a wrong password refused with the reason and a right one connected, and reloads and comes back later to
// land on the first unfinished step. A second server on an existing install (an upgrade) checks setup counts as done.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, USENET_LOGIN, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-UI-SETUP-001', boundaries: UI_WORLD_BOUNDARIES, results: [] };

const LOGIN = { username: 'stranger', password: 'synthetic-login-password' };
const FRESH = { healthChecks: { providers: [] }, indexers: [] };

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

let world, upgraded, browser;
try {
  world = await createUiWorld({ root: root, config: FRESH });
  const { base, backend, usenet } = world;
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const heading = () => page.locator('main h1');
  const at = async (path, title) => {
    await heading().filter({ hasText: title }).waitFor();
    assert.equal(new URL(page.url()).pathname, path);
  };
  const api = async (path, init = {}) => {
    const token = await page.evaluate(() => localStorage.getItem('auth_token'));
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    return { status: r.status, body: await r.json() };
  };
  const provider = () => page.getByRole('region', { name: /Usenet provider/ });
  const fillProvider = async (password) => {
    const p = provider();
    await p.getByLabel('Server address').fill(usenet.host);
    await p.getByLabel('Port').fill(String(usenet.port));
    const tls = p.getByRole('switch', { name: /TLS/ });
    if (await tls.getAttribute('aria-checked') === 'true') await tls.click();
    await p.getByLabel('Username').fill(USENET_LOGIN.username);
    await p.getByLabel('Password').fill(password);
    await p.getByLabel(/Connections/).fill('30');
  };
  const result = () => provider().getByRole('status');

  await check('a fresh install opens on Create login, which says what the login is for', async () => {
    await page.goto(base + '/');
    await at('/setup/login', 'Create login');
    assert.equal(await page.getByRole('button', { name: /sign-in/i }).count(), 0, 'a login is the one way on');
    await page.getByText('the login for Codename: Kaiju', { exact: false }).first().waitFor();
    assert.match(await page.getByRole('navigation', { name: 'Pages' }).getByRole('link').first().textContent(), /^Setup\s*1 of 4$/);
  });

  await check('creating the login shows its recovery key once, then goes on to Connect, and the sidebar says Setup 2 of 4', async () => {
    await page.getByLabel('Username').fill(LOGIN.username);
    await page.getByLabel('Password', { exact: true }).fill(LOGIN.password);
    await page.getByLabel('Password again', { exact: true }).fill(LOGIN.password);
    await page.getByRole('button', { name: 'Create login' }).click();
    // Its recovery key shows once, to keep, before setup goes on.
    assert.match(await page.getByLabel('Recovery key', { exact: true }).textContent(), /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/);
    await page.getByRole('button', { name: 'I kept it, go on' }).click();
    await at('/setup/connect', 'Connect');
    assert.match(await page.getByRole('navigation', { name: 'Pages' }).getByRole('link').first().textContent(), /^Setup\s*2 of 4$/);
  });

  await check('the setup state says the login passed, the provider, TMDB key, indexer and Biome are needed, Install is locked', async () => {
    const r = await api('/api/setup/state');
    assert.equal(r.status, 200);
    const setupState = r.body;
    assert.deepEqual(setupState, {
      passed: { login: true, provider: false, tmdb: false, indexer: false, tvdb: false, biome: false },
      needed: ['provider', 'tmdb', 'indexer', 'biome'], installUnlocked: false, finished: false, next: '/setup/connect',
      desktopSleepsWhenPluggedIn: false, // no Installer's helper's file here
    });
    assert.equal((await fetch(base + '/api/setup/state')).status, 401, 'the state needs the login');
  });

  await check('a wrong password shows the reason by the form, keeps what was typed, and writes nothing', async () => {
    await fillProvider('not-the-password');
    await provider().getByRole('button', { name: 'Save and test' }).click();
    await result().getByText('Login failed: the server rejected the username or password. Check both.').waitFor();
    const p = provider();
    assert.equal(await p.getByLabel('Server address').inputValue(), usenet.host);
    assert.equal(await p.getByLabel('Port').inputValue(), String(usenet.port));
    assert.equal(await p.getByLabel('Username').inputValue(), USENET_LOGIN.username);
    assert.equal(await p.getByLabel('Password').inputValue(), 'not-the-password');
    assert.equal(await p.getByLabel(/Connections/).inputValue(), '30');
    assert.deepEqual(usenet.logins, [{ username: USENET_LOGIN.username, ok: false }], 'the provider was asked');
    assert.deepEqual(backend.configs.flatMap((c) => c.providers), [], 'the Yamata Reactor was given no provider');
    assert.deepEqual(world.savedProviders(), [], 'Codename: Kaiju kept nothing');
    assert.equal((await api('/api/usenet/provider')).body.provider, null, 'and holds nothing live');
    assert.equal((await api('/api/setup/state')).body.passed.provider, false);
  });

  await check('reloading mid-setup, or opening Codename: Kaiju again later, lands on Connect', async () => {
    await page.reload();
    await at('/setup/connect', 'Connect');
    await page.goto(base + '/');
    await at('/setup/connect', 'Connect');
    await page.goto(base + '/setup/login');
    await page.getByText('already has its login', { exact: false }).waitFor();
    await page.goto(base + '/setup/connect');
    await at('/setup/connect', 'Connect');
  });

  await check('the right password shows Connected, and Codename: Kaiju and the Yamata Reactor both get the provider', async () => {
    await fillProvider(USENET_LOGIN.password);
    await provider().getByRole('button', { name: 'Save and test' }).click();
    await result().getByText('Connected, 30 connections allowed').waitFor();
    const kept = world.savedProviders();
    assert.equal(kept.length, 1);
    assert.deepEqual(
      { host: kept[0].host, port: kept[0].port, useTLS: kept[0].useTLS, username: kept[0].username, password: kept[0].password, connections: kept[0].connections, enabled: kept[0].enabled, type: kept[0].type },
      { host: usenet.host, port: usenet.port, useTLS: false, ...USENET_LOGIN, connections: 30, enabled: true, type: 'pool' });
    const given = backend.configs.at(-1).providers;
    assert.equal(given.length, 1, 'the Yamata Reactor has one provider');
    // All of the plan's 30 connections: nothing but the Yamata Reactor talks to the provider.
    const { host, port, tls, username, password, connections } = given[0];
    assert.deepEqual({ host, port, tls, username, password, connections },
      { host: usenet.host, port: usenet.port, tls: false, ...USENET_LOGIN, connections: 30 });
  });

  await check('the setup state now says the provider passed', async () => {
    const r = await api('/api/setup/state');
    const setupState = r.body;
    assert.deepEqual(setupState, {
      passed: { login: true, provider: true, tmdb: false, indexer: false, tvdb: false, biome: false },
      needed: ['tmdb', 'indexer', 'biome'], installUnlocked: false, finished: false, next: '/setup/connect',
      desktopSleepsWhenPluggedIn: false,
    });
  });

  await check('a later visit signs in, shows the saved provider as passed without its password, and resumes at Connect', async () => {
    const later = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const p2 = await later.newPage();
    await p2.goto(base + '/');
    await p2.locator('main h1').filter({ hasText: 'Sign in' }).waitFor();
    await p2.getByLabel('Username').fill(LOGIN.username);
    await p2.getByLabel('Password').fill('wrong-login-password');
    await p2.getByRole('button', { name: 'Sign in' }).click();
    await p2.getByText('Wrong username or password').waitFor();
    await p2.getByLabel('Password').fill(LOGIN.password);
    await p2.getByRole('button', { name: 'Sign in' }).click();
    await p2.locator('main h1').filter({ hasText: 'Connect' }).waitFor();
    assert.equal(new URL(p2.url()).pathname, '/setup/connect');
    const prov = p2.getByRole('region', { name: /Usenet provider/ });
    await prov.getByText('Passed').first().waitFor();
    assert.equal(await prov.getByLabel('Server address').inputValue(), usenet.host);
    assert.equal(await prov.getByLabel('Username').inputValue(), USENET_LOGIN.username);
    assert.equal(await prov.getByLabel('Password').inputValue(), '', 'the password is never sent back');
    // Saving again without retyping the password keeps the saved one.
    await prov.getByRole('button', { name: 'Save and test' }).click();
    await prov.getByRole('status').getByText('Connected, 30 connections allowed').waitFor();
    await later.close();
  });

  await check('Connect with a result shown has zero axe violations and no sideways scroll, light and dark, desktop and phone', async () => {
    const found = [];
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await page.reload();
      await heading().filter({ hasText: 'Connect' }).waitFor();
      await fillProvider('not-the-password');
      await provider().getByRole('button', { name: 'Save and test' }).click();
      await result().getByText('Login failed').waitFor();
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${colorScheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      assert.ok(m[0] <= m[1], `${width}: page is ${m[0]}px wide in ${m[1]}px`);
    }
    assert.deepEqual(found, []);
  });
  await ctx.close();

  await check('an existing install (an upgrade, no setup record) counts as set up, and / opens Status', async () => {
    // The same users.json, and a config.json written before setup had steps: provider, indexer and TMDB key, no setup record.
    await world.stop();
    world = null;
    upgraded = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
    const login = await fetch(upgraded.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(LOGIN) });
    const { token } = await login.json();
    const r = await fetch(upgraded.base + '/api/setup/state', { headers: { Authorization: `Bearer ${token}` } });
    assert.deepEqual(await r.json(), {
      passed: { login: true, provider: true, tmdb: true, indexer: true, tvdb: false, biome: false },
      needed: ['biome'], installUnlocked: true, finished: true, next: '/status',
      desktopSleepsWhenPluggedIn: false,
    });
    const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const p = await c.newPage();
    await p.goto(upgraded.base + '/setup/connect');
    await p.getByLabel('Username').fill(LOGIN.username);
    await p.getByLabel('Password').fill(LOGIN.password);
    await p.getByRole('button', { name: 'Sign in' }).click();
    await p.getByRole('region', { name: /Usenet provider/ }).waitFor();
    await p.goto(upgraded.base + '/');
    await p.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    assert.equal(new URL(p.url()).pathname, '/status');
    await c.close();
  });

  await check('an upgraded install with no TMDB key and no indexer still gets its Install page', async () => {
    await upgraded.stop();
    upgraded = await createUiWorld({ root, config: { indexers: [] } });
    const { token } = await (await fetch(upgraded.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(LOGIN) })).json();
    const state = await (await fetch(upgraded.base + '/api/setup/state', { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal(state.finished, true);
    assert.equal(state.installUnlocked, true, JSON.stringify(state));
    const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    await c.addInitScript((t) => localStorage.setItem('auth_token', t), token);
    const p = await c.newPage();
    await p.goto(upgraded.base + '/install');
    await p.getByText("This computer's address", { exact: true }).or(p.getByRole('textbox', { name: 'Manifest link' })).first().waitFor();
    assert.equal(await p.getByRole('region', { name: 'Locked' }).count(), 0, 'not locked');
    await c.close();
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
  await upgraded?.stop();
}
if (report.status !== 'pass') report.server_output ??= (world ?? upgraded)?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
