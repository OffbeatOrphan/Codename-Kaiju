// The page of a Biome's eight questions in a real browser, at its own addresses: the real server serves the built
// settings app (npm run build && npm run build:ui first) with its fakes on loopback, and headless Chromium goes through the
// questions by mouse and by keyboard, in light and dark, on a desk and on a phone. What was saved is read back from the
// server's own API. The first set-up around /setup/biome is setup-biome-step.test.ts's.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/biome-questions-browser.test.ts
// UI_SHOTS=<folder> keeps a picture of each state.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { REPO_ROOT } from './redirect-config.ts';

// What the code that runs in the page reads there; the tests are type-checked without a browser's names.
declare const document: any, getComputedStyle: any;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-biome-questions-'));
const shots = process.env.UI_SHOTS;
let world: any, browser: Browser, token: string;

function launchChromium() {
  const own = [chromium.executablePath(), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((bin) => bin && fs.existsSync(bin));
  return chromium.launch(own ? { executablePath: own } : {});
}

before(async () => {
  for (const [from, to] of [['dist', 'dist'], ['ui/dist', 'ui/dist'], ['tests/integration/ui', 'ui-world'], ['tests/integration/parity', 'parity'], ['package.json', 'package.json']]) {
    fs.cpSync(path.join(REPO_ROOT, from), path.join(root, to), { recursive: true });
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  world = await (await import(path.join(root, 'ui-world/world.mjs'))).createUiWorld({ root });
  ({ token } = await world.setupUser());
  browser = await launchChromium();
});
after(async () => {
  await browser?.close();
  await world?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The settings API as the signed-in viewer. */
async function api(method: string, address: string, body?: unknown) {
  const res = await fetch(world.base + address, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(res.status, 200, `${method} ${address}`);
  return await res.json() as any;
}
const biomes = (): Promise<any[]> => api('GET', '/api/profiles');
const answersOf = async (key: string) => (await biomes()).find((b) => b.key === key)?.picks;

const FULL = {
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['4k']], source: [['remux']], service: [], color: [], extras: [], maxGbPerHour: null,
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false }, holdOn: 'sharpness',
};
/** An added Biome with all its questions answered (`FULL`, with these in place of its own). */
async function answered(name: string, picks: object = {}): Promise<string> {
  const { key } = await api('POST', '/api/profiles', { name });
  await api('PUT', `/api/profiles/${key}/picks`, { picks: { ...FULL, ...picks } });
  return key;
}

/** Each test finds only the default Biome, with no answers: no page takes those back, so its file is changed. */
afterEach(async () => {
  const [first, ...added] = await biomes();
  for (const { key } of added) await api('DELETE', `/api/profiles/${key}`);
  if (!first.setUp) return;
  await world.kill();
  const file = path.join(root, 'config/config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete config.filters.picks;
  fs.writeFileSync(file, JSON.stringify(config));
  await world.restart();
});

async function at(address: string, use: (page: Page) => Promise<void>, how: BrowserContextOptions & { signedOut?: boolean } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', locale: 'en-US', ...how });
  if (!how.signedOut) await context.addInitScript((t) => (globalThis as any).localStorage.setItem('auth_token', t), token);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(world.base + address);
    await page.locator('main h1').waitFor();
    await use(page);
    assert.deepEqual(errors, [], 'the page threw nothing');
  } finally {
    await context.close();
  }
}

const ASKED = ['Which languages do you watch in?', 'How sharp should it be?', 'Where should it come from?', 'What kind of color?', 'What else would you like?',
  'Is there a limit on the file size?', 'Should Codename: Kaiju play these if there’s nothing else?', 'If you can’t have it all, what should Codename: Kaiju hold on to?'];
const main = (page: Page) => page.locator('main');
const button = (page: Page, name: string | RegExp) => main(page).getByRole('button', { name, exact: typeof name === 'string' });
/** A choice, by the words it starts with. */
const choice = (page: Page, name: string) => main(page).getByRole('group').getByRole('button', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
const press = async (page: Page, ...names: string[]) => { for (const n of names) await choice(page, n).first().click(); };
/** A question's line, by its short name (another's answer may hold the same word). */
const line = (page: Page, name: string) => main(page).locator('h2 button').filter({ has: page.locator('.font-semibold').getByText(name, { exact: true }) });
const openOnes = (page: Page) => main(page).locator('h2 button[aria-expanded=true] .font-display').allInnerTexts();
const isOpen = (page: Page, i: number) => main(page).locator('h2 button[aria-expanded=true]', { hasText: ASKED[i] }).waitFor();
const next = (page: Page) => button(page, 'Next');
/** Said among the questions (the panel beside them may say the same). */
const said = (page: Page, text: string) => main(page).getByText(text, { exact: true }).first().waitFor();
/** What Codename: Kaiju will do, a line each. */
const plan = (page: Page) => main(page).getByRole('region', { name: 'What Codename: Kaiju will do' }).innerText();
const leaving = (page: Page) => page.getByRole('dialog', { name: 'Leave without saving?' });
const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name }).click();
const focused = (page: Page) => page.evaluate(() => document.activeElement?.textContent ?? '');

const PICKS = [['English', 'Original language'], ['4K'], ['Remux'], ['Any is fine'], ['Nothing else'], ['No limit'], [], ['Sharpness']];
/** Answers the questions from `from` up to (not with) `to`. */
async function answer(page: Page, from: number, to: number) {
  for (let i = from; i < to; i++) {
    await isOpen(page, i);
    await press(page, ...PICKS[i]);
    await next(page).click();
  }
}

test('nothing is picked at the start, one question is open at a time, and none is passed without an answer', () => at('/setup/biome', async (page) => {
  await main(page).getByRole('heading', { level: 1, name: 'Set up your Biome' }).waitFor();
  assert.equal(await line(page, 'Sharpness').isDisabled(), true, 'the ones after it are locked');
  assert.equal(await main(page).locator('[data-search-target^=biome-]').count(), 1, 'the search leads to an open question only, not to a locked one');
  for (let i = 0; i < 8; i++) {
    assert.deepEqual(await openOnes(page), [ASKED[i]]);
    await said(page, `${i} of 8 answered`);
    assert.equal(await main(page).locator('[aria-pressed=true], [aria-checked=true]').count(), 0, `nothing is picked in "${ASKED[i]}"`);
    assert.equal(await next(page).isDisabled(), i !== 6, 'Next, before an answer; the last resorts are all on Never');
    if (i === 0) {
      await press(page, 'English');
      assert.equal(await next(page).isDisabled(), true, 'foreign titles are not answered yet');
    }
    await press(page, ...(i === 0 ? PICKS[0].slice(1) : PICKS[i]));
    await next(page).click();
  }
  assert.deepEqual(await openOnes(page), []);
  await said(page, 'Your Biome is ready. You can change it any time.');
  assert.equal(await focused(page), 'Next step', 'the keyboard is at the last button');
}));

test('a question from before opens again, by Back and by its line, and one that lost its answer holds up the rest', () => at('/setup/biome', async (page) => {
  await answer(page, 0, 3);
  await button(page, 'Back').click();
  await isOpen(page, 2);
  assert.equal(await choice(page, 'Remux').getAttribute('aria-pressed'), 'true', 'its answer is still there');
  await line(page, 'Sharpness').click();
  assert.deepEqual(await openOnes(page), [ASKED[1]]);
  await press(page, '4K');
  assert.equal(await button(page, 'Done').isDisabled(), true);
  assert.equal(await line(page, 'Where it’s from').isDisabled(), true);
  await said(page, '1 of 8 answered');
  await press(page, '1080p', '720p');
  await button(page, 'Done').click();
  await isOpen(page, 3);
  await said(page, '1080p or 720p');
}));

test('dubs have a switch with the original language only, on Never at the start', () => at('/setup/biome', async (page) => {
  const dubs = main(page).getByRole('switch', { name: 'Dubs' });
  await press(page, 'English');
  assert.equal(await dubs.count(), 0);
  await press(page, 'Original language');
  assert.equal(await dubs.getAttribute('aria-checked'), 'false');
  assert.match(await dubs.innerText(), /Never/);
  await press(page, 'Dubbed');
  assert.equal(await dubs.count(), 0);
  await press(page, 'French');
  await button(page, /^French: equal to above/).click();
  await said(page, 'Subtitles in English or French');
  await press(page, 'French');
  await said(page, 'Subtitles in English');
  await press(page, 'Original language');
  await dubs.click();
  assert.match(await dubs.innerText(), /If nothing else/);
  await next(page).click();
  await said(page, 'English. Foreign ones in the original language, a dub if there’s nothing else');
}));

test('the streaming service is asked with streaming only, and must be answered', () => at('/setup/biome', async (page) => {
  await answer(page, 0, 2);
  await isOpen(page, 2);
  const which = main(page).getByRole('heading', { name: 'Which streaming service?' });
  await press(page, 'Remux');
  assert.equal(await which.count(), 0);
  await press(page, 'Streaming');
  await which.waitFor();
  assert.equal(await next(page).isDisabled(), true);
  await press(page, 'Any service');
  await next(page).click();
  await said(page, 'Remux or streaming');
}));

test('the size is said as a film and an episode, starts where a Remux fits, and warns below that', () => at('/setup/biome', async (page) => {
  await answer(page, 0, 5);
  await isOpen(page, 5);
  const slider = main(page).getByRole('slider', { name: 'The most a file may be' });
  const warning = main(page).getByText('Remux copies are usually bigger than this, so they’d wait behind the rest.');
  assert.equal(await slider.count(), 0);
  await press(page, 'Set a limit');
  await said(page, 'Films up to about 60 GB, episodes up to about 23 GB');
  assert.equal(await warning.count(), 0);
  await slider.press('ArrowLeft');
  assert.equal(await slider.getAttribute('aria-valuetext'), 'Films up to about 40 GB, episodes up to about 15 GB');
  await warning.waitFor();
  await next(page).click();
  assert.match(await line(page, 'File size').innerText(), /Films up to about 40 GB[^]*Remux copies are usually bigger/, 'folded, it warns too');
  await line(page, 'File size').click();
  await button(page, 'Take the limit off').click();
  assert.equal(await slider.count(), 0);
  assert.equal(await choice(page, 'No limit').getAttribute('aria-pressed'), 'true');
}));

test('the last resorts are switches, all on Never at the start and Never in the danger color', () => at('/setup/biome', async (page) => {
  await answer(page, 0, 6);
  await isOpen(page, 6);
  const switches = main(page).getByRole('switch');
  assert.deepEqual(await switches.evaluateAll((all: any[]) => all.map((s) => s.getAttribute('aria-checked'))), Array(5).fill('false'));
  const never = switches.getByText('Never', { exact: true });
  assert.equal(await never.count(), 5);
  assert.equal(await never.first().evaluate((e: any) => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--danger)';
    return getComputedStyle(e).color === getComputedStyle(probe).color;
  }), true);
  await main(page).getByRole('switch', { name: '3D' }).click();
  assert.equal(await never.count(), 4);
  await next(page).click();
  await said(page, 'Never: Cinema recordings, burned-in subtitles, upscaled by AI, badly made copies');
}));

test('a reload goes on at the open question with the answers kept', () => at('/setup/biome', async (page) => {
  await answer(page, 0, 3);
  await isOpen(page, 3);
  await page.reload();
  await isOpen(page, 3);
  await said(page, '3 of 8 answered');
  await said(page, 'Remux');
}));

test('all eight questions, with the picker\'s orders: the panel follows every pick, and what is saved is what was answered', () => at('/setup/biome', async (page) => {
  assert.match(await plan(page), /This fills in as you go\.$/);
  await press(page, 'English', 'German');
  await main(page).getByRole('button', { name: 'Another language' }).click();
  await page.getByRole('menuitem', { name: 'Dutch' }).click();
  await button(page, 'Dutch: up').click();
  await press(page, 'Original language');
  await main(page).getByRole('switch', { name: 'Dubs' }).click();
  await next(page).click();

  await isOpen(page, 1);
  await press(page, '1080p', '4K');
  assert.match(await plan(page), /First\n+(4K or 1080p|1080p or 4K)\n/);
  await button(page, 'Put them in order').click();
  await button(page, '4K: up').click();
  assert.match(await plan(page), /First\n+4K\n+Not there\? Then\n+1080p\n/);
  assert.match(await plan(page), /subtitles in English, or else Dutch, or else German\. A dub only when there’s nothing else\./);
  await next(page).click();

  await isOpen(page, 2);
  await press(page, 'Streaming', 'Remux', 'Netflix', 'HBO Max');
  await button(page, 'Put them in order').first().click();
  assert.match(await plan(page), /First\n+4K, streaming, from Netflix or HBO Max\n/);
  await next(page).click();

  await isOpen(page, 3);
  await press(page, 'Dolby Vision with HDR', 'HDR without', 'Normal color');
  await button(page, 'Put them in order').click();
  await button(page, /^HDR without Dolby Vision: equal to above/).click();
  await next(page).click();

  await isOpen(page, 4);
  await press(page, 'IMAX', 'Atmos sound');
  assert.match(await plan(page), /IMAX and Atmos sound\n/);
  await next(page).click();

  await isOpen(page, 5);
  await press(page, 'Set a limit');
  await main(page).getByRole('slider').press('ArrowRight');
  await next(page).click();

  await isOpen(page, 6);
  assert.match(await plan(page), /Never\n+Cinema recordings, 3D,/);
  await main(page).getByRole('switch', { name: '3D' }).click();
  assert.match(await plan(page), /Never\n+Cinema recordings, burned-in subtitles,/);
  await next(page).click();

  await isOpen(page, 7);
  await press(page, 'Let Codename: Kaiju');
  await next(page).click();
  assert.equal((await biomes())[0].setUp, false, 'nothing is saved before the last button');
  await button(page, 'Next step').click();
  await main(page).getByRole('heading', { level: 1, name: 'Poke the Beast and install' }).waitFor();

  const [saved] = await biomes();
  assert.equal(saved.setUp, true);
  assert.deepEqual(saved.picks, {
    languages: [['en'], ['nl'], ['de']], foreign: 'original', dubs: true, sharpness: [['4k'], ['1080p']], source: [['web'], ['remux']], service: [['nf', 'hmax']],
    color: [['dvHdr', 'hdr'], ['sdr']], extras: [['imax', 'atmos']], maxGbPerHour: 40,
    lastResort: { cinema: false, threeD: true, burnedIn: false, aiUpscale: false, badlyMade: false }, holdOn: 'best',
  });
  await page.goto(world.base + '/biomes/default');
  await main(page).getByRole('heading', { level: 1, name: 'King of the Kaiju' }).waitFor();
  await said(page, '4K, then 1080p');
  await said(page, 'Dolby Vision with HDR or HDR without Dolby Vision, then normal color');
}));

test('the service goes when streaming is taken out later', async () => {
  const key = await answered('Shimagon', { source: [['remux', 'web']], service: [['nf']] });
  await at(`/biomes/${key}`, async (page) => {
    await line(page, 'Where it’s from').click();
    await main(page).getByRole('heading', { name: 'Which streaming service?' }).waitFor();
    await press(page, 'Streaming');
    assert.equal(await main(page).getByRole('heading', { name: 'Which streaming service?' }).count(), 0);
    await button(page, 'Done').click();
    await said(page, 'Saved');
  });
  assert.deepEqual(await answersOf(key), { ...FULL, source: [['remux']], service: [] });
});

test('adding makes the Biome with its answers, after the last question only', () => at('/biomes/new?name=Shimagon', async (page) => {
  await main(page).getByRole('heading', { level: 1, name: 'Set up Shimagon' }).waitFor();
  await answer(page, 0, 8);
  assert.equal((await biomes()).length, 1, 'none is made on the way');
  await button(page, 'Add Shimagon').click();
  await main(page).getByRole('heading', { level: 1, name: 'Shimagon', exact: true }).waitFor();
  const [, added] = await biomes();
  assert.equal(added.name, 'Shimagon');
  assert.deepEqual(added.picks, FULL);
  assert.equal(new URL(page.url()).pathname, `/biomes/${added.key}`);
}));

test('adding can be cancelled, and then no Biome is made', () => at('/biomes/new?name=Shimagon', async (page) => {
  await answer(page, 0, 8);
  await button(page, 'Cancel').click();
  await page.waitForURL((u) => u.pathname === '/biomes');
  assert.equal((await biomes()).length, 1);
}));

test('/biomes/new without a name or with a taken name asks for a free name first', async () => {
  await at('/biomes/new', async (page) => {
    await main(page).getByRole('heading', { level: 1, name: 'Add a Biome' }).waitFor();
    const input = main(page).getByLabel('Name');
    await page.waitForFunction(() => !!(document.querySelector('main input') as any)?.value);
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    await input.fill('   ');
    await button(page, 'Continue').click();
    await said(page, 'Give the Biome a name.');
    await input.fill('King of the Kaiju');
    await button(page, 'Continue').click();
    await said(page, 'There is already a Biome named "King of the Kaiju".');
    await input.fill('Living room');
    await button(page, 'Continue').click();
    await main(page).getByRole('heading', { level: 1, name: 'Set up Living room' }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('name'), 'Living room');
  });
  await at('/biomes/new?name=King%20of%20the%20Kaiju', async (page) => {
    await main(page).getByRole('heading', { level: 1, name: 'Add a Biome' }).waitFor();
    await said(page, 'There is already a Biome named "King of the Kaiju".');
    assert.equal(await main(page).getByLabel('Name').inputValue(), 'King of the Kaiju');
    await button(page, 'Cancel').click();
    await page.waitForURL((u) => u.pathname === '/biomes');
  });
  assert.equal((await biomes()).length, 1);
});

test('settings search on an unanswered Biome keeps the draft and leave guard intact', () => at('/biomes/default', async (page) => {
  await main(page).getByRole('heading', { level: 1, name: 'Set up King of the Kaiju' }).waitFor();
  await answer(page, 0, 1);
  await said(page, '1 of 8 answered');
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: /Search pages/ }).fill('language');
  await page.getByRole('option').filter({ has: page.locator('[data-label]').getByText('Language', { exact: true }) }).click();
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('Language'));

  await menu(page, 'Status');
  await leaving(page).getByText('Your answers for King of the Kaiju aren’t saved yet. They are saved after the last question.').waitFor();
  await leaving(page).getByRole('button', { name: 'Stay here' }).click();
  await leaving(page).waitFor({ state: 'detached' });

  await page.reload();
  await said(page, '1 of 8 answered');
}));

test('adding whose answers are not saved leaves no half Biome, and works at the next press', () => at('/biomes/new?name=Shimagon', async (page) => {
  await page.route('**/api/profiles/*/picks', (r) => r.fulfill({ status: 400, json: { error: 'Color: not answered yet.' } }), { times: 1 });
  await answer(page, 0, 8);
  await button(page, 'Add Shimagon').click();
  await said(page, 'Not saved: Color: not answered yet.');
  assert.equal((await biomes()).length, 1);
  await button(page, 'Add Shimagon').click();
  await main(page).getByRole('heading', { level: 1, name: 'Shimagon', exact: true }).waitFor();
  assert.deepEqual((await biomes()).map((b) => b.setUp), [false, true]);
}));

test('a Biome from before the update is asked from the start, and its page then shows the answers', async () => {
  const { key } = await api('POST', '/api/profiles', { name: 'Old TV' });
  await at(`/biomes/${key}`, async (page) => {
    await main(page).getByRole('heading', { level: 1, name: 'Set up Old TV' }).waitFor();
    await answer(page, 0, 8);
    await button(page, 'Save').click();
    await main(page).getByRole('heading', { level: 1, name: 'Old TV', exact: true }).waitFor();
    assert.deepEqual(await openOnes(page), []);
    await menu(page, 'Status');
    await page.waitForURL((u) => u.pathname === '/status');
  });
  assert.deepEqual(await answersOf(key), FULL);
});

test('later all are folded, and one is changed by itself', async () => {
  const key = await answered('Shimagon');
  await at(`/biomes/${key}`, async (page) => {
    await main(page).getByRole('heading', { level: 1, name: 'Shimagon', exact: true }).waitFor();
    assert.deepEqual(await openOnes(page), []);
    assert.equal(await main(page).locator('h2').getByText('Change', { exact: true }).count(), 8);
    assert.equal(await main(page).locator('[data-search-target^=biome-]').count(), 8);
    await line(page, 'Sharpness').click();
    assert.deepEqual(await openOnes(page), [ASKED[1]]);
    await press(page, '4K');
    await line(page, 'Color').click();
    await said(page, 'This one needs an answer first.');
    assert.deepEqual(await openOnes(page), [ASKED[1]]);
    await press(page, '720p');
    assert.match(await plan(page), /First\n+720p, Remux\n/, 'the panel follows');
    await button(page, 'Done').click();
    await said(page, 'Saved');
    assert.match(await line(page, 'Sharpness').innerText(), /720p\s+Saved\s+Change/);
    assert.deepEqual(await answersOf(key), { ...FULL, sharpness: [['720p']] }, 'the others are as they were');
    await menu(page, 'Status');
    await page.waitForURL((u) => u.pathname === '/status');
  });
});

test('deselecting and re-selecting the same pick is not treated as an unsaved change', async () => {
  const key = await answered('Shimagon');
  await at(`/biomes/${key}`, async (page) => {
    let puts = 0;
    await page.route('**/api/profiles/*/picks', (r) => { puts++; return r.continue(); });
    await line(page, 'Sharpness').click();
    await press(page, '4K');
    await press(page, '4K');
    await button(page, 'Done').click();
    assert.deepEqual(await openOnes(page), []);
    assert.equal(puts, 0, 'Done with no real change sends no PUT /picks');
    assert.equal(await main(page).getByText('Saved', { exact: true }).count(), 0);

    await line(page, 'Sharpness').click();
    await press(page, '4K');
    await press(page, '4K');
    await menu(page, 'Status');
    await page.waitForURL((u) => u.pathname === '/status');
    assert.equal(await leaving(page).count(), 0, 'leaving with no real change asks nothing');
  });
});

test('a refused change is said, and stays on the page to try again', async () => {
  const key = await answered('Shimagon');
  await at(`/biomes/${key}`, async (page) => {
    await page.route('**/api/profiles/*/picks', (r) => r.abort(), { times: 1 });
    await line(page, 'Sharpness').click();
    await press(page, '1080p');
    await button(page, 'Done').click();
    await said(page, 'Not saved: Codename: Kaiju didn\'t answer. Check it is running, then try again.');
    assert.deepEqual(await openOnes(page), [ASKED[1]]);
    await button(page, 'Done').click();
    await said(page, 'Saved');
  });
  assert.deepEqual(await answersOf(key), { ...FULL, sharpness: [['4k', '1080p']] });
});

test('leaving with a change that is not saved asks first: by the menu, by Back and by a reload', async () => {
  const key = await answered('Shimagon');
  await at('/status', async (page) => {
    // Come to it from another page in the app, so that Back stays in the app.
    await page.evaluate((to) => { (globalThis as any).history.pushState({ idx: 1 }, '', to); }, `/biomes/${key}`);
    await page.reload();
    await line(page, 'Sharpness').click();
    await press(page, '1080p');

    await menu(page, 'Usenet');
    await leaving(page).getByText('Your change to Shimagon isn’t saved yet.').waitFor();
    assert.equal(await focused(page), 'Stay here');
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    await page.keyboard.press('Escape');
    await leaving(page).waitFor({ state: 'detached' });
    assert.equal(await choice(page, '1080p').getAttribute('aria-pressed'), 'true', 'the change is still there');

    await page.evaluate(() => { (globalThis as any).history.back(); });
    await leaving(page).getByRole('button', { name: 'Stay here' }).click();
    await leaving(page).waitFor({ state: 'detached' });
    assert.equal(new URL(page.url()).pathname, `/biomes/${key}`);

    const asked = page.waitForEvent('dialog');
    void page.evaluate(() => { (globalThis as any).location.reload(); }).catch(() => {});
    const dialog = await asked;
    assert.equal(dialog.type(), 'beforeunload');
    await dialog.dismiss();
    assert.equal(await choice(page, '1080p').getAttribute('aria-pressed'), 'true');

    await menu(page, 'Usenet');
    await leaving(page).getByRole('button', { name: 'Leave without saving' }).click();
    await page.waitForURL((u) => u.pathname === '/usenet');
  });
  assert.deepEqual(await answersOf(key), FULL);
});

test('leaving the questions half answered asks too', () => at('/biomes/new?name=Shimagon', async (page) => {
  await answer(page, 0, 3);
  await menu(page, 'Status');
  await leaving(page).getByText('Your answers for Shimagon aren’t saved yet. They are saved after the last question.').waitFor();
  await leaving(page).getByRole('button', { name: 'Leave without saving' }).click();
  await page.waitForURL((u) => u.pathname === '/status');
  assert.equal((await biomes()).length, 1);
}));

test('on a phone, the question on leaving comes in place of the Pages menu', () => at('/biomes/new?name=Shimagon', async (page) => {
  await press(page, 'English');
  await page.getByRole('button', { name: /^Pages/ }).click();
  await page.getByRole('menuitem', { name: 'Status' }).click();
  await leaving(page).waitFor();
  await page.getByRole('menu', { includeHidden: true }).waitFor({ state: 'detached' });
  await leaving(page).getByRole('button', { name: 'Stay here' }).click();
  await leaving(page).waitFor({ state: 'detached' });
  assert.equal(await choice(page, 'English').getAttribute('aria-pressed'), 'true');
}, { viewport: { width: 390, height: 800 } }));

test('signed out, it asks to sign in first; a Biome that is gone says so', async () => {
  await at('/biomes/default', async (page) => {
    await main(page).getByRole('heading', { level: 1, name: 'Sign in' }).waitFor();
  }, { signedOut: true });
  await at('/biomes/no-such-key', async (page) => {
    await main(page).getByRole('heading', { level: 1, name: 'No such Biome' }).waitFor();
    const link = main(page).getByRole('link', { name: 'See your Biomes' });
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), '/biomes');
    const box = (await link.boundingBox())!;
    assert.ok(box.height >= 24, `See your Biomes link height ${box.height}px < 24px`);
  });
});

test('a Biome page has a Biomes back link above the title that returns to /biomes and respects unsaved changes', async () => {
  // Unanswered Biome (Ask)
  await at('/biomes/default', async (page) => {
    const back = main(page).getByRole('link', { name: 'Biomes', exact: true });
    await back.waitFor();
    assert.equal(await back.getAttribute('href'), '/biomes');
    assert.ok((await back.boundingBox())!.height >= 24);
    await back.click();
    await page.waitForURL((u) => u.pathname === '/biomes');
  });
  // Saved Biome (Edit)
  const key = await answered('Shimagon');
  await at(`/biomes/${key}`, async (page) => {
    const back = main(page).getByRole('link', { name: 'Biomes', exact: true });
    await back.waitFor();
    await line(page, 'Sharpness').click();
    await press(page, '1080p');
    await back.click();
    await leaving(page).getByText('Your change to Shimagon isn’t saved yet.').waitFor();
    await leaving(page).getByRole('button', { name: 'Leave without saving' }).click();
    await page.waitForURL((u) => u.pathname === '/biomes');
  });
});

for (const colorScheme of ['light', 'dark'] as const) {
  for (const width of [1280, 390]) {
    test(`by keyboard alone, with a clean accessibility check in every state: ${colorScheme}, ${width} wide`, () => at('/setup/biome', async (page) => {
      const look = async (name: string) => {
        const { violations } = await new AxeBuilder({ page }).analyze();
        assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes[0]?.target}`), [], name);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(over <= 0, `${name}: ${over}px too wide`);
        if (shots) await page.screenshot({ path: path.join(shots, `${name}-${colorScheme}-${width}.png`), fullPage: true });
      };
      /** Tab to the control whose words start so, see its focus ring, and press it. */
      const key = async (words: string, how = 'Space') => {
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press('Tab');
          const f = await page.evaluate(() => {
            const e = document.activeElement, s = getComputedStyle(e);
            return { words: (e.getAttribute('aria-label') ?? e.textContent).trim(), ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2 };
          });
          if (!f.words.startsWith(words)) continue;
          assert.ok(f.ring, `${words} has a focus ring`);
          return page.keyboard.press(how);
        }
        assert.fail(`Tab never reached "${words}"`);
      };
      const keys = [['English', 'French', 'Original language', 'Dubs'], ['4K', '1080p'], ['Remux', 'Streaming', 'Netflix'], ['Dolby Vision with HDR'], ['Hybrid', 'IMAX'],
        ['Set a limit'], ['3D'], ['Let Codename: Kaiju']];
      await main(page).locator('h2 button').first().focus();
      for (let i = 0; i < 8; i++) {
        assert.ok((await focused(page)).includes(ASKED[i]), `the keyboard is on "${ASKED[i]}"`);
        for (const words of keys[i]) await key(words);
        if (i === 5) {
          await key('The most a file may be', 'ArrowLeft');
          await main(page).getByText(/^Remux copies are usually bigger/).waitFor();
        }
        await look(`q${i + 1}`);
        await key('Next', 'Enter');
      }
      assert.equal(await focused(page), 'Next step');
      await look('ready');
      await page.keyboard.press('Enter');
      await main(page).getByRole('heading', { level: 1, name: 'Poke the Beast and install' }).waitFor();
      await page.goto(world.base + '/biomes/default');
      await main(page).getByRole('heading', { level: 1, name: 'King of the Kaiju' }).waitFor();
      await look('later');
    }, { colorScheme, viewport: { width, height: 900 } }));
  }
}
