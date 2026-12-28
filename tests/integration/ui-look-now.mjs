// "Check now" on the Account page, through a real browser and the settings folder. The click leaves a request in
// config/look-request; the Kaiju Version Helper looks for a newer Version at once and answers in config/look-answer.json.
// The real Codename: Kaiju server is started as on a real computer, without the helper's files, as in development and the
// tests' copies; then the test writes them as the helper does. Both files are held against the written examples the
// helper's own suite reads too (tests/fixtures/look-now/examples.json, installer/test_look_now.py).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';
import { helperFiles, until } from './ui-world/helper-files.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-LOOK-NOW-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's files written by the test, as the Kaiju Version Helper writes them"],
  results: [],
};
let failed = false;
const check = async (id, fn) => {
  if (failed) return report.results.push({ id, status: 'skipped', reason: 'an earlier step failed; the steps build on each other' });
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    failed = true;
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const EXAMPLES = JSON.parse(fs.readFileSync(root + '/fixtures/look-now/examples.json', 'utf8'));
const NEWER = 'a newer Version is out', NONE = 'nothing newer is out', FAILED = 'the look failed';
const WORDS = {
  looking: 'Looking for a newer version…',
  [NEWER]: 'A newer version is out: 0.1.2.',
  [NONE]: 'This is the newest version.',
  [FAILED]: "Couldn't look for a newer version. Check the computer's internet connection, then try again.",
  silent: 'The updater on the computer did not answer. Try again in a few minutes.',
};

let world, browser;
try {
  const helper = helperFiles(root);
  const env = { CODENAME_KAIJU_VERSION: '0.1.1', ...helper.env };
  world = await createUiWorld({ root, env, config: { searchConfig: { tmdbApiKey: TMDB_KEY } } });
  const { token } = await world.setupUser();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', timezoneId: 'America/New_York' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const part = page.getByRole('region', { name: 'Version', exact: true }), button = part.getByRole('button', { name: 'Check now' });
  const says = (words) => part.getByRole('status').getByText(words, { exact: true }).waitFor();
  const open = async () => {
    const said = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/version');
    await page.goto(world.base + '/account');
    await (await said).finished();
    await part.getByText('Codename: Kaiju runs 0.1.1', { exact: true }).waitFor();
  };
  const call = (path = '', init = {}) => fetch(world.base + '/api/version' + path, {
    ...init, headers: { Authorization: `Bearer ${token}`, ...(init.method && { 'Content-Type': 'application/json' }), ...init.headers } });
  const look = async () => (await (await call()).json()).look;
  const request = helper.config + '/' + EXAMPLES.requestFile;
  /** The words of the request, once the click has left it; its id; and taken away, as the helper does. */
  const left = async () => {
    await until('the request', () => fs.existsSync(request));
    return fs.readFileSync(request, 'utf8');
  };
  const idIn = (words) => words.slice('look now '.length).trim();
  const take = async () => {
    const id = idIn(await left());
    fs.rmSync(request);
    return id;
  };
  /** The helper's answer, in an example's exact form; a look that got one told of the newest Version first. */
  const answer = (name, id, more = {}) => {
    const { version, lookedAt } = EXAMPLES.answers[name];
    if (name !== FAILED) helper.found(version, { lookedAt });
    helper.put(EXAMPLES.answerFile, { ...EXAMPLES.answers[name], request: id, ...more });
  };

  await check('without a helper there is no button, and a call leaves no request', async () => {
    await open();
    assert.equal(await button.count(), 0);
    const r = await call('/look', { method: 'POST', body: '{}' });
    assert.deepEqual([r.status, (await r.json()).look, fs.existsSync(request)], [200, null, false]);
  });

  await check('a click leaves the one request of the written examples, and a second click no other', async () => {
    helper.renew('helper-alive');
    await open();
    assert.equal(await part.getByText(/Last look/).count(), 0, 'no look yet');
    await button.focus();
    await page.keyboard.press('Enter');
    await says(WORDS.looking);
    const words = await left(), id = idIn(words);
    assert.match(id, /^[0-9a-f]{16}$/);
    assert.equal(words.replace(id, EXAMPLES.id), EXAMPLES.request);
    assert.equal(fs.statSync(request).mode & 0o777, 0o600);
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Check now', 'the keyboard stays on the button');
    await page.keyboard.press('Enter');
    assert.equal((await call('/look', { method: 'POST', body: '{}' })).status, 200);
    assert.equal(fs.readFileSync(request, 'utf8'), words);
    answer(NONE, await take());
    await says(WORDS[NONE]);
  });

  await check('each answer of the written examples is said in words, with when it looked in the browser\'s clock', async () => {
    let last;
    for (const [name, found] of [[NONE, 'none'], [NEWER, 'newer'], [FAILED, 'failed']]) {
      await button.click();
      await says(WORDS.looking);
      const id = await take();
      assert.notEqual(id, last, 'each click has an id of its own');
      last = id;
      answer(name, id);
      await says(WORDS[name]);
      assert.equal((await look()).state, found);
      const label = name === FAILED ? 'Last look that worked' : 'Last looked';
      await part.getByText(new RegExp(`^${label} 15 January(,| at) 03:02$`)).waitFor();
    }
    // The failed look left what was told before.
    await page.getByRole('region', { name: 'New version' }).getByText('Codename: Kaiju 0.1.2 is out', { exact: true }).waitFor();
  });

  await check('what the page of the Version before reads is all still there', async () => {
    const json = await (await call()).json();
    assert.deepEqual(Object.keys(json).sort(), ['before', 'last', 'look', 'newest', 'running', 'update']);
    assert.deepEqual([json.newest.version, json.newest.line, json.running, json.before, json.update, json.last], ['0.1.2', true, '0.1.1', null, null, null]);
  });

  await check('a later look goes over what came of the click', async () => {
    helper.found('0.1.2', { lookedAt: '2027-01-15T09:02:05Z' });
    await open();
    await part.getByText(/^Last looked 15 January(,| at) 04:02$/).waitFor();
    assert.equal(await part.getByRole('status').innerText(), '');
  });

  await check('an answer to another request or of another form is none; after 90 seconds the updater did not answer', async () => {
    await button.click();
    const id = idIn(await left());
    const good = { ...EXAMPLES.answers[NEWER], request: id };
    fs.writeFileSync(root + '/elsewhere.json', JSON.stringify(good));
    const file = helper.config + '/' + EXAMPLES.answerFile;
    for (const other of [{ ...good, request: EXAMPLES.id }, { ...good, request: undefined }, { ...good, found: 'maybe' }, { ...good, version: 'v9' },
      { ...good, version: null }, { ...good, lookedAt: 'today' }, [good], 'not json', '', null]) {
      if (other === null) {
        fs.rmSync(file);
        fs.symlinkSync(root + '/elsewhere.json', file);
      } else helper.put(EXAMPLES.answerFile, other);
      assert.equal((await look()).state, 'looking', JSON.stringify(other));
    }
    helper.ahead(EXAMPLES.seconds - 20);
    assert.deepEqual([(await look()).state, fs.existsSync(request)], ['looking', true]);
    helper.ahead(20);
    await says(WORDS.silent);
    assert.equal(fs.existsSync(request), false, 'taken back');
    await button.click(); // and it can be clicked again
    await says(WORDS.looking);
    answer(NEWER, await take(), { lookedAt: '2027-01-15T10:02:05Z' });
    await says(WORDS[NEWER]);
    helper.ahead(700);
    assert.equal((await look()).state, undefined, 'a page opened much later is not told of an old click');
  });

  await check('no sideways scroll and no axe violations, in light and dark, on a phone too, while it looks and after', async () => {
    const clean = async (what) => {
      for (const colorScheme of ['light', 'dark']) for (const width of [390, 1440]) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await page.setViewportSize({ width, height: 900 });
        assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), [], `${what} ${colorScheme} ${width}`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${what}: no sideways scroll at ${width}`);
        assert.ok((await button.boundingBox()).height >= 32, 'a button 32 px tall');
      }
    };
    await open();
    await button.click();
    await says(WORDS.looking);
    await clean('looking');
    answer(FAILED, await take(), { lookedAt: '2027-01-15T11:02:05Z' });
    await says(WORDS[FAILED]);
    await clean('failed');
  });

  await check('a settings folder that cannot be written is said', async () => {
    fs.chmodSync(helper.config, 0o555);
    try {
      await button.click();
      await part.getByRole('status').getByText(/^Not started: Codename: Kaiju couldn't write in its settings folder/).waitFor();
    } finally {
      fs.chmodSync(helper.config, 0o755);
    }
    assert.equal(fs.existsSync(request), false);
  });

  await check('signed out, or without a JSON body, nothing is left', async () => {
    const out = await fetch(world.base + '/api/version/look', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const form = await call('/look', { method: 'POST', body: 'a=b', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.deepEqual([out.status, form.status, fs.existsSync(request)], [401, 415, false]);
  });

  await check('while an update is under way there is no button, and a call leaves no request', async () => {
    helper.found('0.1.2');
    await open();
    await page.getByRole('region', { name: 'New version' }).getByRole('button', { name: 'Update now' }).click();
    await page.getByRole('region', { name: 'Update', exact: true }).waitFor();
    await button.waitFor({ state: 'detached' });
    const r = await call('/look', { method: 'POST', body: '{}' });
    assert.deepEqual([r.status, fs.existsSync(request)], [200, false]);
    helper.tell(helper.take(), 'nothing changed', '0.1.1', '0.1.2', 'A made-up reason.');
    await button.waitFor();
  });

  await check('when Codename: Kaiju itself stops answering, the page does not wait for ever', async () => {
    await open();
    await button.click();
    await says(WORDS.looking);
    await page.route('**/api/version', (r) => r.abort());
    await page.evaluate(() => { const now = performance.now.bind(performance); performance.now = () => now() + 101_000; });
    await says(WORDS.silent);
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
