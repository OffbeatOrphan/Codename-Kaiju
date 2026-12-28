// A play whose Biome was deleted since, on the Status page in a real browser: the real server serves the built settings
// app (npm run build && npm run build:ui first) with its fakes on loopback, over saved plays of a Biome that is gone.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/status-deleted-biome-browser.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import { REPO_ROOT } from './redirect-config.ts';

// What the code that runs in the page reads there; the tests are type-checked without a browser's names.
declare const localStorage: any;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-deleted-biome-'));
let world: any, browser: Browser;

before(async () => {
  for (const [from, to] of [['dist', 'dist'], ['ui/dist', 'ui/dist'], ['tests/integration/ui', 'ui-world'], ['tests/integration/parity', 'parity'], ['package.json', 'package.json']]) {
    fs.cpSync(path.join(REPO_ROOT, from), path.join(root, to), { recursive: true });
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  world = await (await import(path.join(root, 'ui-world/world.mjs'))).createUiWorld({ root });
  const own = [chromium.executablePath(), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((bin) => bin && fs.existsSync(bin));
  browser = await chromium.launch(own ? { executablePath: own } : {});
});
after(async () => {
  await browser?.close();
  await world?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a play of a deleted Biome says so in the app\'s own word, on screen and read aloud', async () => {
  const { token, manifestKey } = await world.setupUser();
  const api = async (method: string, address: string, body?: unknown) => {
    const res = await fetch(world.base + address, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(res.status, 200, `${method} ${address}`);
    return await res.json() as any;
  };
  const { key } = await api('POST', '/api/profiles', { name: 'Old projector' });
  await api('DELETE', `/api/profiles/${key}`);
  const play = (minutes: number, title: string, profileKey: string) =>
    ({ at: new Date(Date.now() - minutes * 60_000).toISOString(), title, result: 'played', seconds: 4.2, failedSources: 0, profileKey });
  fs.writeFileSync(path.join(root, 'config/plays.json'), JSON.stringify({ plays: [play(50, 'A Synthetic Film (2026)', key), play(5, 'A Synthetic Show, S01E02', manifestKey)] }));
  await world.restart(); // the saved plays are read as it starts

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  await context.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(world.base + '/status');
  const row = (title: string) => page.getByRole('region', { name: 'Recent plays' }).getByRole('listitem').filter({ hasText: title });
  /** The line that names the title and its Biome: all that is read aloud, and what is drawn of it. */
  const said = (title: string) => row(title).evaluate((li: any) => {
    const words = li.children[1].children[0], drawn = words.cloneNode(true);
    drawn.querySelectorAll('.sr-only').forEach((e: any) => e.remove());
    return { read: words.textContent, drawn: drawn.textContent };
  });
  await row('A Synthetic Film (2026)').waitFor();
  assert.deepEqual(await said('A Synthetic Film (2026)'), { read: 'A Synthetic Film (2026) · A deleted Biome', drawn: 'A Synthetic Film (2026) · A deleted Biome' });
  assert.deepEqual(await said('A Synthetic Show, S01E02'), { read: 'A Synthetic Show, S01E02 · Biome King of the Kaiju', drawn: 'A Synthetic Show, S01E02 · King of the Kaiju' });
  await context.close();
});
