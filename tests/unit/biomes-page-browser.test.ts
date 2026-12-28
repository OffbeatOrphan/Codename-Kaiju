// The Biomes page in a real browser: the real server serves the built settings app (npm run build && npm run build:ui
// first) with its fakes on loopback, and headless Chromium, signed in, works the cards, the menu, the old address of
// Results and the search, in light and dark, on a desk and on a phone. Adding one to the end: INT-UI-BIOMES-001.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/biomes-page-browser.test.ts
// UI_SHOTS=<folder> keeps a picture of each state.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { REPO_ROOT } from './redirect-config.ts';

// What the code that runs in the page reads there; the tests are type-checked without a browser's names.
declare const document: any, localStorage: any, getComputedStyle: any;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-biomes-page-'));
const shots = process.env.UI_SHOTS;
let world: any, browser: Browser, token = '', tvKey = '';

const api = async (at: string, method = 'GET', body?: unknown) => {
  const r = await fetch(world.base + at, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return r.json() as Promise<any>;
};

before(async () => {
  for (const [from, to] of [['dist', 'dist'], ['ui/dist', 'ui/dist'], ['tests/integration/ui', 'ui-world'], ['tests/integration/parity', 'parity'], ['package.json', 'package.json']]) {
    fs.cpSync(path.join(REPO_ROOT, from), path.join(root, to), { recursive: true });
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  world = await (await import(path.join(root, 'ui-world/world.mjs'))).createUiWorld({ root });
  ({ token } = await world.setupUser());
  ({ key: tvKey } = await api('/api/profiles', 'POST', { name: 'Mom’s TV' }));
  const own = [chromium.executablePath(), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((bin) => bin && fs.existsSync(bin));
  browser = await chromium.launch(own ? { executablePath: own } : {});
});
after(async () => {
  await browser?.close();
  await world?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

async function at(address: string, use: (page: Page) => Promise<void>, how: BrowserContextOptions = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', locale: 'en-US', ...how });
  try {
    await context.addInitScript((t) => localStorage.setItem('auth_token', t), token);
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

const KING = 'King of the Kaiju', TV = 'Mom’s TV';
const cards = (page: Page) => page.getByRole('list', { name: 'Biomes' });
const card = (page: Page, name: string) => cards(page).getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
const isAt = (page: Page, address: string) => page.waitForURL(world.base + address);
const focused = (page: Page) => page.evaluate(() => (document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent ?? '').trim());

test('Biomes is in the menu in Results’ place, and the old address of Results leads to it', () => at('/results', async (page) => {
  await isAt(page, '/biomes');
  await page.getByRole('heading', { level: 1, name: 'Biomes' }).waitFor();
  assert.deepEqual(await page.getByRole('navigation', { name: 'Pages' }).getByRole('link').allInnerTexts(), ['Status', 'Indexers', 'Usenet', 'Biomes', 'Playback', 'Install', 'Account']);
}));

test('the default is first and wide with its tag, it has no Delete, and nothing about sorting is on the page', () => at('/biomes', async (page) => {
  await card(page, TV).waitFor();
  assert.deepEqual(await cards(page).getByRole('link').allInnerTexts(), [KING, TV]);
  await card(page, KING).getByText('Default', { exact: true }).waitFor();
  assert.equal(await card(page, TV).getByText('Default', { exact: true }).count(), 0);
  const [king, tv] = [(await card(page, KING).boundingBox())!, (await card(page, TV).boundingBox())!];
  assert.ok(king.width > 1.9 * tv.width, `${king.width} beside ${tv.width}`);
  for (const name of [KING, TV]) await card(page, name).getByText('Configure how movies and shows look here').waitFor();
  assert.deepEqual(await page.locator('main').getByRole('button').evaluateAll((all: any[]) => all.map((b) => b.getAttribute('aria-label') ?? b.textContent.trim())),
    [`Details of ${KING}`, `Rename ${KING}`, `Details of ${TV}`, `Rename ${TV}`, `Delete ${TV}`, 'Add a Biome']);
  assert.equal(await page.locator('main').getByRole('checkbox').count(), 0);
}));

test('the whole card opens its Biome, by mouse and by keyboard', () => at('/biomes', async (page) => {
  for (const [name, address] of [[KING, '/biomes/default'], [TV, `/biomes/${tvKey}`]]) {
    const box = (await card(page, name).boundingBox())!;
    const says = (await card(page, name).getByText('Configure how movies and shows look here').boundingBox())!;
    // A corner, the words, and the space above the buttons.
    for (const position of [
      { x: 3, y: box.height - 3 },
      { x: says.x - box.x + 20, y: says.y - box.y + says.height / 2 },
      { x: box.width - 40, y: 24 },
    ]) {
      await card(page, name).click({ position });
      await isAt(page, address);
      await page.goBack();
      await card(page, name).waitFor();
    }
    await card(page, name).getByRole('link').press('Enter');
    await isAt(page, address);
    await page.goBack();
    await card(page, name).waitFor();
  }
}));

test('Details, Rename and Delete do only their own thing, by mouse and by keyboard', () => at('/biomes', async (page) => {
  for (const [button, title] of [[`Details of ${TV}`, TV], [`Rename ${TV}`, `Rename ${TV}`], [`Delete ${TV}`, `Delete ${TV}?`]]) {
    for (const press of ['mouse', 'Enter', 'Space']) {
      const b = page.getByRole('button', { name: button, exact: true });
      await (press === 'mouse' ? b.click() : b.press(press));
      await page.getByRole('dialog', { name: title, exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/biomes');
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      assert.equal(await focused(page), button, 'the keyboard is back where it was');
    }
  }
}));

test('a Biome is renamed, keeps a note, and is deleted after a question', async () => {
  const { key } = await api('/api/profiles', 'POST', { name: 'Attic' });
  await at('/biomes', async (page) => {
    const dialog = page.getByRole('dialog');
    await page.getByRole('button', { name: 'Rename Attic' }).click();
    await dialog.getByLabel('Name').fill(TV);
    await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await dialog.getByText(`There is already a Biome named "${TV}".`).waitFor();
    await dialog.getByLabel('Name').fill('Cellar');
    await dialog.getByRole('button', { name: 'Rename', exact: true }).click();
    await page.getByRole('button', { name: 'Details of Cellar' }).click();
    await dialog.getByLabel('Note').fill('The old projector');
    await dialog.getByRole('button', { name: 'Save note' }).click();
    await dialog.getByText('Note saved').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    const saved = (await api('/api/profiles')).find((b: any) => b.key === key);
    assert.deepEqual([saved.name, saved.note], ['Cellar', 'The old projector']);
    await page.getByRole('button', { name: 'Delete Cellar' }).click();
    await dialog.getByText('Any player that uses its link will show no list until you install another Biome\'s link on it.').waitFor();
    await dialog.getByRole('button', { name: 'Delete Cellar' }).click();
    await dialog.waitFor({ state: 'detached' });
    await card(page, 'Cellar').waitFor({ state: 'detached' });
    assert.equal(await focused(page), 'Add a Biome');
    assert.deepEqual((await api('/api/profiles')).map((b: any) => b.name), [KING, TV]);
  });
});

test('Add asks for a free name, then opens the questions; cancelled or left halfway, no Biome is made', () => at('/biomes', async (page) => {
  const before = await api('/api/profiles');
  const dialog = page.getByRole('dialog', { name: 'Add a Biome' });
  const open = async () => {
    await page.getByRole('button', { name: 'Add a Biome' }).click();
    await page.waitForFunction(() => document.querySelector('[role=dialog] input')?.value);
  };
  await open();
  const offered = await dialog.getByLabel('Name').inputValue();
  assert.ok(offered && offered !== KING, `a kaiju name is filled in: ${offered}`);
  await dialog.getByLabel('Name').fill('  ');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByText('Give the Biome a name.').waitFor();
  await dialog.getByLabel('Name').fill(TV.toUpperCase());
  await dialog.getByLabel('Name').press('Enter');
  await dialog.getByText(`There is already a Biome named "${TV.toUpperCase()}".`).waitFor();
  await dialog.getByLabel('Name').fill('Attic & den');
  await dialog.getByLabel('Name').press('Enter');
  await page.getByRole('heading', { level: 1, name: 'Set up Attic & den' }).waitFor();
  await page.locator('main').getByRole('button', { name: 'Cancel' }).click();
  await isAt(page, '/biomes');
  await open();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('heading', { level: 1, name: /^Set up / }).waitFor();
  await page.goto(world.base + '/biomes');
  await card(page, KING).waitFor();
  assert.deepEqual(await api('/api/profiles'), before);
}));

test('the search finds the Biomes, Add and each of the nine questions, by other words too', () => at('/status', async (page) => {
  const find = async (typed: string, label: string) => {
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox', { name: /Search pages/ }).fill(typed);
    const option = page.getByRole('option').filter({ has: page.locator('[data-label]').getByText(label, { exact: true }) });
    await option.waitFor();
    return option;
  };
  for (const [typed, label] of [['your screen', 'Your screen'], ['language', 'Language'], ['sharp', 'Sharpness'], ['4k', 'Sharpness'], ['remux', 'Where it’s from'], ['netflix', 'Where it’s from'], ['color', 'Color'],
    ['dolby vision', 'Color'], ['extras', 'Extras'], ['file size', 'File size'], ['last resorts', 'Last resorts'], ['3d', 'Last resorts'], ['hold on', 'What matters most']]) {
    await (await find(typed, label)).click();
    await isAt(page, '/biomes/default');
    await page.goto(world.base + '/status');
  }
  await (await find('results', 'Your Biomes')).click();
  await isAt(page, '/biomes');
  await page.waitForFunction((name) => document.activeElement?.textContent === name, KING);
  await (await find('add a biome', 'Add a Biome')).click();
  await page.waitForFunction(() => document.activeElement?.textContent.trim() === 'Add a Biome');
}));

test('the menu on a phone says Biomes on the page and on a Biome’s own page', () => at('/biomes', async (page) => {
  await page.getByRole('button', { name: 'Pages, on Biomes' }).waitFor();
  await page.goto(world.base + '/biomes/default');
  await page.getByRole('button', { name: 'Pages, on Biomes' }).waitFor();
}, { viewport: { width: 390, height: 844 } }));

test('Biome cards use display font on titles, 14px callout text, and left-align wrapped actions on narrow screens', () => at('/biomes', async (page) => {
  await card(page, TV).waitFor();
  const titleFont = await card(page, KING).getByRole('link', { name: KING, exact: true }).evaluate((e: any) => getComputedStyle(e).fontFamily);
  assert.match(titleFont, /Bricolage Grotesque/, `expected display font on card title, got ${titleFont}`);
  const says = card(page, TV).getByText('Configure how movies and shows look here');
  const saysSize = await says.evaluate((e: any) => parseFloat(getComputedStyle(e).fontSize));
  assert.equal(saysSize, 14, 'callout text is 14px, not smaller than action buttons');
  const saysBox = (await says.boundingBox())!;
  const detailsBox = (await card(page, TV).getByRole('button', { name: `Details of ${TV}` }).boundingBox())!;
  assert.ok(detailsBox.y >= saysBox.y + saysBox.height - 2, 'actions wrap below callout on 390px phone');
  assert.ok(Math.abs(detailsBox.x - saysBox.x) <= 2, `wrapped actions should be left-aligned (details.x=${detailsBox.x}, says.x=${saysBox.x})`);
}, { viewport: { width: 390, height: 844 } }));

// These only look, each in a browser context of its own, so three go at once.
describe('how it looks', { concurrency: 3 }, () => {
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const width of [1440, 1280, 390]) {
      test(`a clean accessibility check with each dialog, nothing too wide, and every control reached by Tab with a ring: ${colorScheme}, ${width} wide`, async () => {
        await at('/biomes', async (page) => {
          const look = async (name: string) => {
            const { violations } = await new AxeBuilder({ page }).analyze();
            assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes[0]?.target}`), [], name);
            const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            assert.ok(over <= 0, `${name}: ${over}px too wide`);
            if (shots) await page.screenshot({ path: path.join(shots, `${name}-${colorScheme}-${width}.png`) });
          };
          await card(page, TV).waitFor();
          await look('cards');
          const want = await page.locator('main').locator('a, button').count();
          await page.locator('main h1').focus();
          for (let i = 0; i < want; i++) {
            await page.keyboard.press('Tab');
            const f = await page.evaluate(() => { const e = document.activeElement, s = getComputedStyle(e); return { inMain: !!e.closest('main'), ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2 }; });
            assert.deepEqual(f, { inMain: true, ring: true }, `control ${i + 1}, ${await focused(page)}`);
          }
          assert.equal(await focused(page), 'Add a Biome');
          for (const [name, button] of [['add', 'Add a Biome'], ['details', `Details of ${TV}`], ['rename', `Rename ${KING}`], ['delete', `Delete ${TV}`]]) {
            await page.getByRole('button', { name: button, exact: true }).click();
            await page.getByRole('dialog').waitFor();
            await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1');
            await look(name);
            await page.keyboard.press('Escape');
            await page.getByRole('dialog').waitFor({ state: 'detached' });
          }
        }, { colorScheme, viewport: { width, height: 900 } });
      });
    }
  }
});
