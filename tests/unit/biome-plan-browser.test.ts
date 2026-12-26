// "What Codename: Kaiju will do" in a real browser, light and dark: the panel fills in with the answers, and Never
// stands out in the danger color, with a sign and its word as well. Vite builds a small page around the settings app's
// own panel (fixtures/biome-plan/). PLAN_SHOTS=<folder> keeps a picture of each.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/biome-plan-browser.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { REPO_ROOT } from './redirect-config.ts';

// What the code that runs in the page reads there; the tests are type-checked without a browser's names.
declare const document: any, getComputedStyle: any;

const ui = path.join(REPO_ROOT, 'ui');
const built = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-biome-plan-'));
let browser: Browser, server: http.Server, base: string;

function launchChromium() {
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) return chromium.launch();
  const own = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((bin) => fs.existsSync(bin));
  return chromium.launch(own ? { executablePath: own } : {});
}

before(async () => {
  // Vite is the settings app's package, not the root's.
  const vite = await import(pathToFileURL(path.join(ui, 'node_modules/vite/dist/node/index.js')).href);
  await vite.build({
    root: path.join(REPO_ROOT, 'tests/unit/fixtures/biome-plan'),
    configFile: path.join(ui, 'vite.config.ts'),
    logLevel: 'error',
    resolve: { alias: ['react', 'react-dom'].map((name) => ({ find: new RegExp(`^${name}(?=/|$)`), replacement: path.join(ui, 'node_modules', name) })) },
    build: { outDir: built, emptyOutDir: true },
  });
  const type: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  server = http.createServer((req, res) => {
    const name = new URL(req.url!, 'http://127.0.0.1').pathname;
    const file = path.join(built, name === '/' ? 'index.html' : name);
    if (!fs.existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': type[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = await launchChromium();
});
after(async () => {
  await browser?.close();
  server?.close();
  fs.rmSync(built, { recursive: true, force: true });
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`${colorScheme}: the panel fills in, and Never stands out by color, sign and word`, async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 900 }, colorScheme });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(base);
      const panel = page.getByRole('region', { name: 'What Codename: Kaiju will do' });
      assert.equal(await panel.getByRole('status').innerText(), 'This fills in as you go.');

      await page.getByRole('button', { name: 'Answer' }).click();
      const steps = panel.getByRole('listitem');
      await steps.first().waitFor();
      assert.match(await steps.first().innerText(), /^First\n4K, Remux, Dolby Vision with HDR, Hybrid, and IMAX if possible$/);
      const never = steps.last();
      assert.equal(await never.innerText(), 'Never\nCinema recordings, 3D, burned-in subtitles, upscaled by AI, badly made copies, dubs');
      const word = never.getByText('Never', { exact: true });
      const [shown, danger] = await word.evaluate((el: any) => {
        const probe = document.body.appendChild(document.createElement('i'));
        probe.style.color = 'var(--danger)';
        const both = [getComputedStyle(el).color, getComputedStyle(probe).color];
        probe.remove();
        return both;
      });
      assert.equal(shown, danger);
      assert.equal(await never.locator('svg').count(), 1, 'a sign beside the word');
      assert.equal(await panel.locator('svg').count(), 1, 'no other step has that sign');

      assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'nothing sideways');
      if (process.env.PLAN_SHOTS) await page.screenshot({ path: path.join(process.env.PLAN_SHOTS, `plan-${colorScheme}.png`), fullPage: true });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}
