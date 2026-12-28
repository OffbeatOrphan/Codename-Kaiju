// A Biome's nine questions by keyboard alone, in light and dark, on a desk and on a phone, with an accessibility check in
// every state. The real server serves the built settings app (npm run build && npm run build:ui first). By mouse, and all
// else about the page: biome-questions-browser.test.ts.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/biome-questions-keyboard-browser.test.ts
// UI_SHOTS=<folder> keeps a picture of each state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import {
  ASKED, at, biomes, button, focused, main, press, world,
} from './biome-questions-page.ts';

// What the code that runs in the page reads there; the tests are type-checked without a browser's names.
declare const document: any, getComputedStyle: any;

const shots = process.env.UI_SHOTS;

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
      const keys = [['4K', 'Dolby Vision'], ['English', 'French', 'Original language', 'Dubs'], ['4K', '1080p'], ['Remux', 'Streaming', 'Netflix'], ['Dolby Vision with HDR'], ['Hybrid', 'IMAX'],
        ['Set a limit'], ['3D'], ['Let Codename: Kaiju']];
      await main(page).locator('h2 button').first().focus();
      for (let i = 0; i < 9; i++) {
        assert.ok((await focused(page)).includes(ASKED[i]), `the keyboard is on "${ASKED[i]}"`);
        for (const words of keys[i]) await key(words);
        if (i === 6) {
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
