// "Codename: Kaiju <number> is out" on every settings page, through a real browser. On an
// installed computer the Kaiju Version Helper writes config/newest-version.json; Codename: Kaiju only reads it, as data. The
// real Codename: Kaiju server is started as on a real computer: first
// with no file (development and the tests' copies: nothing is shown), then the file written by the test while Codename: Kaiju
// runs, as the helper writes it at its own pace, then Codename: Kaiju restarted with its config folder kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-NEWEST-VERSION-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's file (config/newest-version.json) written by the test, as the Kaiju Version Helper writes it"],
  results: [],
};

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

const EVERY = ['/status', '/indexers', '/usenet', '/biomes', '/playback', '/install', '/account', '/setup/login', '/setup/connect', '/setup/biome', '/setup/try'];
const file = root + '/config/newest-version.json';
/** Written whole or not at all, as the helper writes it. */
const put = (text) => { fs.rmSync(file, { recursive: true, force: true }); fs.writeFileSync(file, text); };
/** Laid out as v0.1.0's Release. */
const NOTES = [
  '## Codename: Kaiju 0.1.2', '', 'A made-up Version.', '',
  '### What you need', '', '- A made-up computer', '',
  '### Install', '', '<!-- INSTALLER LINES: keep both lines as they are when rewriting the notes. -->',
  'Copy this line into a terminal:', '', '```sh', '# a remark in the shell lines', 'sudo python3 -I codename_kaiju.py install v0.1.2', '```', '',
  '#### Removing it', '', 'To remove Codename: Kaiju, copy another line.', '',
  '### What is new', '', '- **Faster lists** on `slow` indexers', '- A second thing', '',
  '### Installing on a second computer', '', 'A section of another name stays.', '',
  '<details><summary>A made-up fold</summary>', '', 'What the fold holds.', '', '</details>', '',
  '<!-- a remark for the one who writes the notes -->',
  '<img src="/made-up.png" onerror="window.ranNotes = true"><script>window.ranNotes = true</script>', '',
  '<details><summary>Every pull request in this Version (1)</summary>', '', '- #1 A made-up change', '', '</details>',
].join('\r\n');
const found = (version, more = {}) => ({ version, notes: NOTES, lookedAt: '2026-12-06T10:00:00Z', place: 'https://releases.invalid/list', ...more });
const helperFound = (version, more) => put(JSON.stringify(found(version, more)));

let world, browser;
try {
  fs.rmSync(file, { force: true });
  const env = { CODENAME_KAIJU_VERSION: '0.1.1' };
  world = await createUiWorld({ root, env, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  const { token } = await world.setupUser();
  browser = await chromium.launch();
  const open = async ({ width = 1440, colorScheme = 'light', signedIn = true } = {}) => {
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: 'reduce' });
    if (signedIn) await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
    return { ctx, page: await ctx.newPage() };
  };
  const { page } = await open();
  const line = (p = page) => p.getByRole('region', { name: 'New Version' });
  /** Open a page and wait until Codename: Kaiju has said which Version is out. */
  const visit = async (path, p = page) => {
    const said = p.waitForResponse((r) => new URL(r.url()).pathname === '/api/version', { timeout: 5000 });
    await p.goto(world.base + path);
    await (await said).finished();
    await p.locator('main h1').waitFor();
    await p.waitForTimeout(50); // the answer's render
  };
  const shows = async (number, path = '/status') => {
    await visit(path);
    await line().getByText(`Codename: Kaiju ${number} is out`, { exact: true }).waitFor({ timeout: 5000 });
  };
  const showsNone = async (why, path = '/status') => {
    await visit(path);
    assert.equal(await line().count(), 0, why);
  };

  await check('without the helper\'s file no page shows a line', async () => {
    for (const path of EVERY) await showsNone(path, path);
  });

  await check('a newer Version in the file: every page shows the line, with What changed, Update now and Not now', async () => {
    helperFound('0.1.2');
    for (const path of EVERY) {
      await shows('0.1.2', path);
      assert.deepEqual(await line().getByRole('button').allTextContents(), ['What changed', 'Update now', 'Not now'], path);
    }
  });

  await check('What changed shows the notes as text: nothing in them runs or loads', async () => {
    const asked = [];
    page.on('request', (r) => asked.push(r.url()));
    await shows('0.1.2');
    await line().getByRole('button', { name: 'What changed' }).click();
    const dialog = page.getByRole('dialog', { name: 'What changed in Codename: Kaiju 0.1.2' });
    await dialog.waitFor();
    const text = await dialog.innerText();
    for (const part of ['Codename: Kaiju 0.1.2', 'A made-up Version.', 'What is new', 'Faster lists on slow indexers', 'A second thing',
      'Installing on a second computer', 'A section of another name stays.', 'A made-up fold', 'What the fold holds.',
      '<img src="/made-up.png" onerror="window.ranNotes = true"><script>window.ranNotes = true</script>']) {
      assert.ok(text.includes(part), `${part} in: ${text}`);
    }
    assert.doesNotMatch(text, /##|\*\*|`|details>|a remark for/, 'the notes\' marks are not read out');
    assert.equal(await dialog.locator('img, script, a').count(), 0);
    assert.equal(await page.evaluate(() => window.ranNotes), undefined);
    assert.deepEqual(asked.filter((u) => /made-up/.test(u)), []);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'What changed', 'focus goes back to what opened it');
  });

  await check('What changed leaves out what a person who has Codename: Kaiju does not need: What you need, Install and the list of pull requests', async () => {
    const read = async () => {
      await shows('0.1.2');
      await line().getByRole('button', { name: 'What changed' }).click();
      return page.getByRole('dialog').getByRole('group', { name: 'Notes' }).innerText();
    };
    const unwanted = /What you need|made-up computer|Install$|Copy this line|shell lines|sudo|Removing it|To remove|pull request|#1 /m;
    const text = await read();
    assert.doesNotMatch(text, unwanted);
    assert.match(text, /^A made-up Version\./, 'the first heading, which says what the dialog\'s title says, is left out');
    // At another level: up to the next heading of the same or a higher level, and a fold in the middle ends where it ends.
    helperFound('0.1.2', { notes: ['<details>', '<summary>Every pull request in this Version (1)</summary>', '', '- #1 A made-up change', '</details>', 'After the fold.',
      '## Install', 'Copy this line', '### What is in the box', 'sudo', '# Higher', 'Kept.', '## What you need ##', 'A made-up computer'].join('\n') });
    assert.deepEqual((await read()).split(/\n+/), ['After the fold.', 'Higher', 'Kept.']);
    helperFound('0.1.2');
  });

  await check('signed out, no line: what Codename: Kaiju runs and offers is behind the login', async () => {
    const out = await open({ signedIn: false });
    await out.page.goto(world.base + '/status');
    await out.page.getByRole('button', { name: 'Sign in' }).waitFor();
    assert.equal(await line(out.page).count(), 0);
    assert.equal((await fetch(world.base + '/api/version')).status, 401);
    await out.ctx.close();
  });

  await check('no newer Version, or a file of another form: no line', async () => {
    for (const version of [null, '0.1.1', '0.1.0', '0.0.9', '0.1.1-test.2']) {
      helperFound(version);
      await showsNone(`version ${version}`);
    }
    const good = JSON.stringify(found('0.1.2'));
    for (const text of ['', 'not json', 'null', '[]', '"0.1.2"', good.slice(0, -1), JSON.stringify({ version: '0.1.2' }),
      ...['v0.1.2', '0.1', '0.1.2\n', '0.1.2-beta.1', ' 0.1.2', 2, {}].map((v) => JSON.stringify(found(v))),
      JSON.stringify(found('0.1.2', { notes: { text: 'x' } })), JSON.stringify(found('0.1.2', { notes: 'x'.repeat(2 * 1024 * 1024) }))]) {
      put(text);
      await showsNone(`file ${text.slice(0, 80)}`);
    }
    fs.writeFileSync(root + '/elsewhere.json', good);
    fs.rmSync(file);
    fs.symlinkSync(root + '/elsewhere.json', file);
    await showsNone('a link is not followed');
    fs.rmSync(file);
    fs.mkdirSync(file);
    await showsNone('a folder');
  });

  await check('a later form that only adds to the file is read; numbers are compared as numbers', async () => {
    helperFound('0.1.10', { added: ['later'] });
    await shows('0.1.10');
  });

  await check('a Test Version is older than its Version and newer than the Test Version before it', async () => {
    env.CODENAME_KAIJU_VERSION = '0.1.1-test.2';
    await world.restart();
    helperFound('0.1.1-test.1');
    await showsNone('0.1.1-test.1 is older than 0.1.1-test.2');
    helperFound('0.1.1-test.10');
    await shows('0.1.1-test.10');
    helperFound('0.1.1');
    await shows('0.1.1');
    env.CODENAME_KAIJU_VERSION = '0.1.1';
    await world.restart();
  });

  await check('with the line, no axe violations, no sideways scroll and one left edge, in light and dark; long notes scroll by keyboard', async () => {
    helperFound('0.1.2', { notes: NOTES + '\n- #2 Another made-up change'.repeat(200) });
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      const o = await open({ width, colorScheme });
      for (const path of ['/status', '/account']) {
        await visit(path, o.page);
        await line(o.page).waitFor();
        const m = await o.page.evaluate(() => ({
          over: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          xs: ['section[aria-label="New version"]', '[role=search]', 'main'].map((s) => document.querySelector(s).getBoundingClientRect().x),
        }));
        assert.equal(m.over, false, `${path} ${width}: scrolls sideways`);
        assert.equal(new Set(m.xs).size, 1, `${path} ${width}: left edges ${m.xs}`);
        await line(o.page).getByRole('button', { name: 'What changed' }).click();
        await o.page.getByRole('dialog').waitFor();
        await o.page.keyboard.press('Tab');
        if (await o.page.evaluate(() => document.activeElement?.textContent === 'Close')) await o.page.keyboard.press('Tab');
        assert.equal(await o.page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Notes', 'Tab reaches the notes');
        await o.page.keyboard.press('End');
        await o.page.waitForFunction(() => document.activeElement.parentElement.scrollTop > 0, null, { timeout: 5000 });
        const inDialog = (await new AxeBuilder({ page: o.page }).analyze()).violations;
        await o.page.keyboard.press('Escape');
        await o.page.getByRole('dialog').waitFor({ state: 'detached' });
        const onPage = (await new AxeBuilder({ page: o.page }).analyze()).violations;
        assert.deepEqual([...inDialog, ...onPage].map((v) => `${v.id}: ${v.nodes[0]?.target}`), [], `${path} ${width} ${colorScheme}`);
      }
      await o.ctx.close();
    }
  });

  await check('Not now hides the line on every page, also after a restart, until a higher number is out; a lower one stays hidden', async () => {
    helperFound('0.1.2');
    await shows('0.1.2');
    await line().getByRole('button', { name: 'Not now' }).click();
    await line().waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'main', 'focus goes to the page, not nowhere');
    for (const path of EVERY) await showsNone(path, path);
    await world.restart();
    await showsNone('after a restart');
    helperFound('0.1.2-test.3');
    await showsNone('a lower number');
    helperFound('0.1.3');
    await shows('0.1.3');
  });

  await check('a Not now Codename: Kaiju cannot save says so and keeps the line', async () => {
    const config = root + '/config';
    fs.chmodSync(config, 0o555);
    try {
      await line().getByRole('button', { name: 'Not now' }).click();
      await line().getByRole('alert').filter({ hasText: 'Not saved' }).waitFor({ timeout: 5000 });
    } finally {
      fs.chmodSync(config, 0o755);
    }
    await shows('0.1.3');
  });

  await check('Not now is only for a number that is out: it can never hide a later Version', async () => {
    const notNow = (body) => fetch(world.base + '/api/version/not-now', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
    }).then((r) => r.status);
    for (const version of ['9.9.9', 'never', null, undefined]) assert.equal(await notNow({ version }), 400, String(version));
    await shows('0.1.3');
    // A page left open since 0.1.2 was out: its Not now is for 0.1.2, so 0.1.3 stays in the line.
    assert.equal(await notNow({ version: '0.1.2' }), 200);
    await shows('0.1.3');
  });

  const part = (p = page) => p.getByRole('region', { name: 'Version', exact: true });
  await check('the Account page shows the running Version, and the newest with its notes, also after Not now', async () => {
    await shows('0.1.3', '/account');
    const colour = (where) => where.getByRole('button', { name: 'Update now' }).evaluate((b) => getComputedStyle(b).backgroundColor);
    const strong = await colour(line());
    assert.notEqual(await colour(part()), strong, 'one strong Update now on the page: the line\'s');
    await line().getByRole('button', { name: 'Not now' }).click();
    await line().waitFor({ state: 'detached' });
    await visit('/account');
    assert.equal(await line().count(), 0);
    await part().getByText('Codename: Kaiju runs 0.1.1', { exact: true }).waitFor({ timeout: 5000 });
    await part().getByText('Codename: Kaiju 0.1.3 is out', { exact: true }).waitFor();
    assert.deepEqual(await part().getByRole('button').allTextContents(), ['What changed', 'Update now', 'Check now']);
    assert.equal(await colour(part()), strong, 'without the line, the Account page\'s is the strong one');
    await part().getByRole('button', { name: 'What changed' }).click();
    await page.getByRole('dialog', { name: 'What changed in Codename: Kaiju 0.1.3' }).getByText('A second thing').waitFor();
    await page.keyboard.press('Escape');
  });

  await check('without the file the Account page shows only the running Version', async () => {
    fs.rmSync(file);
    await visit('/account');
    await part().getByText('Codename: Kaiju runs 0.1.1', { exact: true }).waitFor();
    assert.equal(await part().getByRole('button').count(), 0);
    assert.equal(await page.getByText(/is out/).count(), 0);
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close();
  await world?.stop();
}
if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
