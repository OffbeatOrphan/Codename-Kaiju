// What the browser tests of a Biome's nine questions share (biome-questions-browser, biome-questions-keyboard-browser): the
// real server serving the built settings app with its fakes on loopback, headless Chromium, and the questions' own words
// and controls. Importing it starts both before the file's tests, and stops them after.
import { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright';
import { REPO_ROOT } from './redirect-config.ts';

// What the code that runs in the page reads there; the tests are type-checked without a browser's names.
declare const document: any;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-biome-questions-'));
export let world: any;
let browser: Browser, token: string;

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
export async function api(method: string, address: string, body?: unknown) {
  const res = await fetch(world.base + address, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(res.status, 200, `${method} ${address}`);
  return await res.json() as any;
}
export const biomes = (): Promise<any[]> => api('GET', '/api/profiles');
export const answersOf = async (key: string) => (await biomes()).find((b) => b.key === key)?.picks;

export const FULL = {
  screenSharpness: '4k', screenColor: 'dv',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [['4k']], source: [['remux']], service: [], color: [], extras: [], maxGbPerHour: null,
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false }, holdOn: 'sharpness',
};
/** An added Biome with all its questions answered (`FULL`, with these in place of its own). */
export async function answered(name: string, picks: object = {}): Promise<string> {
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

export async function at(address: string, use: (page: Page) => Promise<void>, how: BrowserContextOptions & { signedOut?: boolean } = {}) {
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

export const ASKED = ['What can your screen play?', 'Which languages do you watch in?', 'How sharp should it be?', 'Where should it come from?', 'What kind of color?', 'What else would you like?',
  'Is there a limit on the file size?', 'Should Codename: Kaiju play these if there’s nothing else?', 'If you can’t have it all, what should Codename: Kaiju hold on to?'];
export const main = (page: Page) => page.locator('main');
export const button = (page: Page, name: string | RegExp) => main(page).getByRole('button', { name, exact: typeof name === 'string' });
/** A choice, by the words it starts with. */
export const choice = (page: Page, name: string) => main(page).getByRole('group').getByRole('button', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
export const press = async (page: Page, ...names: string[]) => { for (const n of names) await choice(page, n).first().click(); };
/** A question's line, by its short name (another's answer may hold the same word). */
export const line = (page: Page, name: string) => main(page).locator('h2 button').filter({ has: page.locator('.font-semibold').getByText(name, { exact: true }) });
export const openOnes = (page: Page) => main(page).locator('h2 button[aria-expanded=true] .font-display').allInnerTexts();
export const isOpen = (page: Page, i: number) => main(page).locator('h2 button[aria-expanded=true]', { hasText: ASKED[i] }).waitFor();
export const next = (page: Page) => button(page, 'Next');
/** Said among the questions (the panel beside them may say the same). */
export const said = (page: Page, text: string) => main(page).getByText(text, { exact: true }).first().waitFor();
/** What Codename: Kaiju will do, a line each. */
export const plan = (page: Page) => main(page).getByRole('region', { name: 'What Codename: Kaiju will do' }).innerText();
export const leaving = (page: Page) => page.getByRole('dialog', { name: 'Leave without saving?' });
export const menu = (page: Page, name: string) => page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name }).click();
export const focused = (page: Page) => page.evaluate(() => document.activeElement?.textContent ?? '');

export const PICKS = [['4K', 'Dolby Vision'], ['English', 'Original language'], ['4K'], ['Remux'], ['Any is fine'], ['Nothing else'], ['No limit'], [], ['Sharpness']];
/** Answers the questions from `from` up to (not with) `to`. */
export async function answer(page: Page, from: number, to: number) {
  for (let i = from; i < to; i++) {
    await isOpen(page, i);
    await press(page, ...PICKS[i]);
    await next(page).click();
  }
}
