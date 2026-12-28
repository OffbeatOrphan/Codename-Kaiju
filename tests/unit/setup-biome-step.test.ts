// "Set up your Biome", step 3 of 4 of the first set-up, in a real browser: the real server serves the built settings app
// (npm run build && npm run build:ui first) with its fakes on loopback. A new viewer goes from Connect through the eight
// questions to Poke the Beast, with a reload and a restart on the way; the last step is locked until then, by its address
// and by the server's own calls; and an install set up before there were questions is never sent to them.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/setup-biome-step.test.ts
// UI_SHOTS=<folder> keeps a picture of each state.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { REPO_ROOT } from './redirect-config.ts';

// What the code that runs in the page reads there; the tests are type-checked without a browser's names.
declare const document: any, localStorage: any;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-setup-biome-'));
const configFile = path.join(root, 'config/config.json');
const shots = process.env.UI_SHOTS;
let world: any, token: string, browser: Browser, page: Page;

before(async () => {
  for (const [from, to] of [['dist', 'dist'], ['ui/dist', 'ui/dist'], ['tests/integration/ui', 'ui-world'], ['tests/integration/parity', 'parity'], ['package.json', 'package.json']]) {
    fs.cpSync(path.join(REPO_ROOT, from), path.join(root, to), { recursive: true });
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  const { createUiWorld, TMDB_KEY } = await import(path.join(root, 'ui-world/world.mjs'));
  // Connect is done: the world's provider and indexer, and a TMDB key.
  world = await createUiWorld({ root, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  token = (await world.setupUser()).token;
  const own = [chromium.executablePath(), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((bin) => bin && fs.existsSync(bin));
  browser = await chromium.launch(own ? { executablePath: own } : {});
  page = await newPage();
});
after(async () => {
  await browser?.close();
  await world?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A browser of its own, signed in. */
async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', locale: 'en-US' });
  const p = await context.newPage();
  p.setDefaultTimeout(5000);
  await p.goto(world.base + '/health');
  await p.evaluate((t) => localStorage.setItem('auth_token', t), token);
  return p;
}
const call = async (at: string, method = 'GET', body?: unknown) => {
  const r = await fetch(world.base + at, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() as any };
};
const state = async () => (await call('/api/setup/state')).json;
const on = async (p: Page, address: string, title: string) => {
  await p.locator('main h1').filter({ hasText: title }).waitFor();
  assert.equal(new URL(p.url()).pathname, address);
};
const main = () => page.locator('main');
const button = (name: string) => main().getByRole('button', { name, exact: true });
const choose = (name: string) => main().getByRole('group').getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
const steps = (p: Page) => p.getByRole('list', { name: 'Setup steps' }).getByRole('listitem').allInnerTexts();
/** What each question is answered with; the last resorts are left as they are. */
const PICKS = [['4K', 'Dolby Vision'], ['English', 'Original language'], ['4K'], ['Remux'], ['Any is fine'], ['Nothing else'], ['No limit'], [], ['Sharpness']];
async function answer(from: number, to: number) {
  for (let i = from; i < to; i++) {
    await main().locator('h2 button[aria-expanded=true]').filter({ hasText: `${i + 1}` }).waitFor();
    for (const name of PICKS[i]) await choose(name);
    await button('Next').click();
  }
}
async function look(name: string) {
  for (const colorScheme of ['light', 'dark'] as const) for (const width of [1280, 390]) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 900 });
    const { violations } = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes[0]?.target}`), [], `${name} ${colorScheme} ${width}`);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(over <= 0, `${name}: ${over}px too wide at ${width}`);
    if (shots) await page.screenshot({ path: path.join(shots, `${name}-${colorScheme}-${width}.png`), fullPage: true });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1280, height: 900 });
}

test('with Connect done, set-up goes on at the Biome, and Connect\'s Next leads there', async () => {
  const s = await state();
  assert.deepEqual([s.passed.biome, s.needed, s.installUnlocked, s.finished, s.next], [false, ['biome'], false, false, '/setup/biome']);
  await page.goto(world.base + '/setup/connect');
  await main().getByText('Setup, step 2 of 4.', { exact: false }).waitFor();
  await main().getByText('Everything needed is connected.').waitFor();
  await button('Next: Set up your Biome').click();
  await on(page, '/setup/biome', 'Set up your Biome');
  await main().getByText('Setup, step 3 of 4.', { exact: false }).waitFor();
  await main().getByText('Your first one is King of the Kaiju.', { exact: false }).waitFor();
  assert.match(await page.getByRole('navigation', { name: 'Pages' }).getByRole('link').first().innerText(), /^Setup\s*3 of 4$/);
  const said = await steps(page);
  assert.equal(said.length, 4);
  assert.match(said[2], /3\. Set up your Biome\s+You are here/);
  assert.match(said[3], /4\. Poke the Beast and install\s+Locked: Set up your Biome first/);
  await main().getByRole('heading', { name: 'What Codename: Kaiju will do' }).waitFor();
});

test('the last step is locked in words by its address too, and leads back to the Biome', async () => {
  await page.goto(world.base + '/setup/try');
  await main().getByText('Setup, step 4 of 4.', { exact: false }).waitFor();
  const locked = page.getByRole('region', { name: 'Locked' });
  await locked.getByText('Set up your Biome first', { exact: true }).waitFor();
  assert.equal(await button('Finish setup').count(), 0);
  await look('locked');
  await page.goto(world.base + '/install');
  await locked.getByText('Set up your Biome first', { exact: true }).waitFor();
  for (const [at, method] of [['/api/setup/try', 'POST'], ['/api/setup/try', 'GET'], ['/api/setup/finish', 'POST']]) {
    const r = await call(at, method);
    assert.equal(r.status, 409, `${method} ${at}`);
    assert.match(r.json.message, /your Biome is set up/);
  }
  await locked.getByRole('button', { name: 'Go to Set up your Biome' }).click();
  await on(page, '/setup/biome', 'Set up your Biome');
});

test('half-way, a reload, a restart and a later visit go on at the open question', async () => {
  await answer(0, 4);
  const fifth = () => main().getByText('4 of 9 answered', { exact: true }).waitFor();
  await page.reload();
  await fifth();
  await world.restart();
  await page.goto(world.base + '/');
  await on(page, '/setup/biome', 'Set up your Biome');
  await fifth();
  const later = await page.context().newPage(); // a new tab: no history of the first
  await later.goto(world.base + '/');
  await on(later, '/setup/biome', 'Set up your Biome');
  await later.getByText('4 of 9 answered', { exact: true }).waitFor();
  await later.close();
  assert.equal((await state()).passed.biome, false, 'half a Biome is not set up');
  await look('half-way');
});

test('a draft from a damaged or older browser store loses only what is wrong in it', async () => {
  const p = await newPage();
  await p.evaluate(() => localStorage.setItem('setup_biome_draft', '{broken'));
  await p.goto(world.base + '/setup/biome');
  await p.getByText('0 of 9 answered', { exact: true }).waitFor();
  await p.evaluate(() => localStorage.setItem('setup_biome_draft', JSON.stringify({ screenSharpness: '1080p', screenColor: 'hdr', languages: [['en']], foreign: 'dubbed', sharpness: [['8k']], nonsense: 1 })));
  await p.reload();
  await p.getByText('2 of 9 answered', { exact: true }).waitFor();
  await p.evaluate(() => localStorage.setItem('setup_biome_draft', JSON.stringify({ screenSharpness: '1080p', screenColor: 'hdr', languages: [['en']], foreign: 'dubbed', sharpness: [['4k']], color: [['dv']], source: [['remux']], service: [['nf']] })));
  await p.reload();
  await p.getByText('2 of 9 answered', { exact: true }).waitFor();
  await p.context().close();
});

test('a save that fails is said, and the answers stay; then Next step opens Poke the Beast', async () => {
  await answer(4, 9);
  await page.route('**/api/profiles/*/picks', (r) => r.fulfill({ status: 500, json: { error: 'The disk is full.' } }));
  await button('Next step').click();
  await main().getByText('Not saved: The disk is full.', { exact: true }).waitFor();
  await page.unroute('**/api/profiles/*/picks');
  await button('Next step').click();
  await on(page, '/setup/try', 'Poke the Beast and install');
  await button('Finish setup').waitFor();
  assert.match((await steps(page))[2], /Set up your Biome\s+Done/);
  const s = await state();
  assert.deepEqual([s.passed.biome, s.needed, s.installUnlocked, s.finished, s.next], [true, [], true, false, '/setup/try']);
  const saved = (await call('/api/profiles')).json[0];
  assert.deepEqual([saved.default, saved.setUp, saved.picks.screenSharpness, saved.picks.screenColor, saved.picks.sharpness, saved.picks.source, saved.picks.color],
    [true, true, '4k', 'dv', [['4k']], [['remux']], []]);
  assert.equal(await page.evaluate(() => localStorage.getItem('setup_biome_draft')), null, 'the draft is gone with the save');
});

test('after a restart set-up goes on at the last step, and the Biome\'s step shows what was saved', async () => {
  await world.restart();
  const p = await newPage();
  await p.goto(world.base + '/');
  await on(p, '/setup/try', 'Poke the Beast and install');
  await p.goto(world.base + '/setup/biome');
  await p.getByText('Your Biome is ready. You can change it any time.', { exact: true }).waitFor();
  // Stale, empty, or invalid drafts in localStorage must never shadow an already-saved default Biome.
  for (const stale of [JSON.stringify({ languages: [['en']], foreign: 'original' }), '{}', '{"nonsense":1}', '[]']) {
    await p.evaluate((v) => localStorage.setItem('setup_biome_draft', v), stale);
    await p.reload();
    await p.getByText('Your Biome is ready. You can change it any time.', { exact: true }).waitFor();
  }
  await p.context().close();
});

test('BiomeStep shows a loading status line while profiles are loading', async () => {
  const p = await newPage();
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  await p.route('**/api/profiles', async (route) => {
    await hold;
    await route.continue();
  });
  const nav = p.goto(world.base + '/setup/biome');
  await p.getByRole('status').filter({ hasText: 'Loading your Biome…' }).waitFor();
  release();
  await nav;
  await p.getByText('Your Biome is ready. You can change it any time.', { exact: true }).waitFor();
  await p.context().close();
});

test('an install that finished its set-up before there were questions is never sent back into it', async () => {
  const written = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  for (const setupFinished of [true, undefined]) {
    await world.kill();
    const config = { ...written(), setupFinished };
    delete config.filters?.picks;
    fs.writeFileSync(configFile, JSON.stringify(config));
    await world.restart();
    assert.equal((await call('/api/profiles')).json[0].setUp, false);
    const s = await state();
    assert.deepEqual([s.passed.biome, s.installUnlocked, s.finished, s.next], [false, true, true, '/status']);
    const p = await newPage();
    await p.goto(world.base + '/');
    await on(p, '/status', 'Status');
    await p.goto(world.base + '/install');
    await p.getByText("This computer's address", { exact: true }).or(p.getByRole('textbox', { name: 'Manifest link' })).first().waitFor();
    assert.equal(await p.getByRole('region', { name: 'Locked' }).count(), 0);
    await p.context().close();
  }
});

test('saving the default Biome on /biomes/default clears any stale setup_biome_draft', async () => {
  const p = await newPage();
  await p.evaluate(() => localStorage.setItem('setup_biome_draft', JSON.stringify({ languages: [['en']], foreign: 'original' })));
  await p.goto(world.base + '/biomes/default');
  await on(p, '/biomes/default', 'Set up King of the Kaiju');
  for (let i = 0; i < 9; i++) {
    await p.locator('main h2 button[aria-expanded=true]').filter({ hasText: `${i + 1}` }).waitFor();
    for (const name of PICKS[i]) await p.locator('main').getByRole('group').getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
    await p.locator('main').getByRole('button', { name: 'Next', exact: true }).click();
  }
  await p.locator('main').getByRole('button', { name: 'Save', exact: true }).click();
  await p.locator('main').getByRole('heading', { level: 1, name: 'King of the Kaiju', exact: true }).waitFor();
  assert.equal(await p.evaluate(() => localStorage.getItem('setup_biome_draft')), null, 'setup_biome_draft cleared when default Biome is saved');
  await p.context().close();
});

test('CreateLoginStep clears any pre-existing setup_biome_draft in localStorage', async () => {
  const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-setup-login-draft-'));
  let freshWorld: any;
  try {
    for (const [from, to] of [['dist', 'dist'], ['ui/dist', 'ui/dist'], ['tests/integration/ui', 'ui-world'], ['tests/integration/parity', 'parity'], ['package.json', 'package.json']]) {
      fs.cpSync(path.join(REPO_ROOT, from), path.join(freshRoot, to), { recursive: true });
    }
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(freshRoot, 'node_modules'));
    const { createUiWorld } = await import(path.join(freshRoot, 'ui-world/world.mjs'));
    freshWorld = await createUiWorld({ root: freshRoot });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', locale: 'en-US' });
    try {
      const p = await ctx.newPage();
      p.setDefaultTimeout(5000);
      await p.goto(freshWorld.base + '/health');
      await p.evaluate(() => localStorage.setItem('setup_biome_draft', JSON.stringify({ languages: [['fr']], foreign: 'dubbed' })));
      await p.goto(freshWorld.base + '/setup/login');
      await on(p, '/setup/login', 'Create login');
      await p.getByLabel('Username', { exact: true }).fill('owner');
      await p.getByLabel('Password', { exact: true }).fill('synthetic-password-123');
      await p.getByLabel('Password again', { exact: true }).fill('synthetic-password-123');
      await p.getByRole('button', { name: 'Create login', exact: true }).click();
      await p.getByRole('button', { name: 'I kept it, go on', exact: true }).click();
      await on(p, '/setup/connect', 'Connect');
      assert.equal(await p.evaluate(() => localStorage.getItem('setup_biome_draft')), null, 'CreateLoginStep cleared stale setup_biome_draft');
    } finally {
      await ctx.close();
    }
  } finally {
    await freshWorld?.stop();
    fs.rmSync(freshRoot, { recursive: true, force: true });
  }
});
