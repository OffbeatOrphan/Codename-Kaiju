// The one more try, through a real browser and the settings folder: when the Kaiju Version
// Helper does not take a click within a minute, or the first try did not work, Codename: Kaiju fetches a fresh helper, leaves it
// in config/new-helper/ for the rescue program, and asks "update again to <number>". Once, within an hour of the click,
// and never while a video plays. Then it stops and says what failed. The real Codename: Kaiju server is started as an installed
// one is; the test writes the helper's files and stands in for GitHub.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
  id: 'INT-UI-UPDATE-AGAIN-001',
  boundaries: [...UI_WORLD_BOUNDARIES, "The helper's files written by the test, as the Kaiju Version Helper writes them", "Codename: Kaiju's 5-second look at the update comes every 50 ms, and its clock jumps ahead", "A stand-in for GitHub's Releases list and downloads"],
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


const FILES = ['codename_kaiju.py', 'codename-kaiju-version.json', 'codename-kaiju-version.json.sig'];
let listUp = true, listAsked = 0;
const github = http.createServer((req, res) => {
  if (!req.url.endsWith('/releases')) return res.end(req.url.slice(1)); // a file's text says which Release's it is
  listAsked++;
  res.writeHead(listUp ? 200 : 503).end(listUp ? JSON.stringify([{ tag_name: 'v0.1.2', draft: false, prerelease: false,
    assets: FILES.map((name) => ({ name, browser_download_url: `${gh}/v0.1.2/${name}` })) }]) : '');
});
await new Promise((r) => github.listen(0, '127.0.0.1', r));
const gh = `http://127.0.0.1:${github.address().port}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const LINE = `python3 -I -c "import urllib.request; urllib.request.urlretrieve('https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download/v0.1.2/codename_kaiju.py', 'codename_kaiju.py')" && sudo python3 -I codename_kaiju.py repair v0.1.2`;

let world, browser;
try {
  const helper = helperFiles(root);
  world = await createUiWorld({ root, env: { CODENAME_KAIJU_VERSION: '0.1.1', ...helper.env }, config: { searchConfig: { tmdbApiKey: TMDB_KEY } }, redirects: { 'https://api.github.com': gh } });
  const { token } = await world.setupUser();
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const line = page.getByRole('region', { name: 'New Version' }), going = page.getByRole('region', { name: 'Update', exact: true });
  const part = page.getByRole('region', { name: 'Version', exact: true }), repair = page.getByLabel('Repair line');
  const says = (words) => going.getByText(words, { exact: true }).waitFor();
  const FAILED = 'Codename: Kaiju 0.1.2 did not log in to the Usenet provider.';
  const WENT_BACK = "The update to 0.1.2 didn't work, so Codename: Kaiju went back to 0.1.1. Your settings are kept.";
  const ASKS = "The first try to update to 0.1.2 didn't work. A video is playing; it will stop for about a minute. Update anyway?";
  const ONCE_MORE = "The first try didn't work. Updating to 0.1.2 once more: this can take a few minutes.";
  /** A Codename: Kaiju with no update behind it, and a click on Update now on the Account page. */
  const click = async () => {
    await world.kill();
    helper.remove('update-click.json', 'update-result.json', 'update-request', 'new-helper', 'playing');
    const data = JSON.parse(fs.readFileSync(helper.config + '/config.json', 'utf8'));
    delete data.notNowVersion;
    helper.put('config.json', data);
    await world.restart();
    listUp = true;
    listAsked = 0;
    helper.renew('helper-alive');
    await page.goto(world.base + '/account');
    await line.getByRole('button', { name: 'Update now' }).click();
    await until('the request', () => helper.request() !== null);
  };
  /** The helper takes the request and the try ends with `state`. */
  const tried = (state, failed = FAILED) => {
    const taken = helper.take();
    helper.tell(taken, state, '0.1.1', '0.1.2', failed);
    return taken;
  };
  const again = () => until('"update again"', () => helper.request() === 'update again to 0.1.2\n');
  const nothingMore = async (why) => {
    await wait(700);
    assert.deepEqual([helper.request(), helper.has('new-helper')], [null, false], why);
  };
  helper.found('0.1.2');

  await check('a click a dead helper does not take within a minute gets a fresh helper, then "update again", and the update is done', async () => {
    await click();
    helper.ahead(50);
    await wait(500);
    assert.deepEqual([helper.request(), listAsked], ['update to 0.1.2\n', 0], 'not before the minute is over');
    helper.ahead(15);
    await again();
    assert.deepEqual(fs.readdirSync(helper.config + '/new-helper').sort(), FILES.slice().sort());
    assert.equal(fs.readFileSync(helper.config + '/new-helper/codename_kaiju.py', 'utf8'), 'v0.1.2/codename_kaiju.py');
    await says('The Kaiju Version Helper did not answer, so Codename: Kaiju fetched a fresh one. Updating to 0.1.2: this can take a few minutes.');
    helper.remove('new-helper');
    const taken = helper.take();
    assert.equal(taken.again, true);
    helper.tell(taken, 'updating', '0.1.1', '0.1.2');
    helper.ahead(1200);
    await wait(500);
    assert.deepEqual([helper.request(), await repair.count()], [null, 0], 'a long download is waited for');
    helper.tell(taken, 'updated', '0.1.1', '0.1.2');
    await says('Codename: Kaiju was updated to 0.1.2. Your settings are kept.');
  });

  await check('a first try that went back is tried once more, also when Codename: Kaiju was restarted; the same ending told twice is one ending; a second is never tried again', async () => {
    await click();
    const first = helper.take();
    helper.tell(first, 'going back', '0.1.1', '0.1.2');
    await says("The update to 0.1.2 didn't work. Going back to 0.1.1: Codename: Kaiju will be back in about a minute.");
    await world.kill();
    helper.tell(first, 'went back', '0.1.1', '0.1.2', FAILED);
    await world.restart();
    await again();
    assert.equal(listAsked, 1);
    await says(ONCE_MORE);
    helper.tell(first, 'went back', '0.1.1', '0.1.2', FAILED);
    helper.remove('new-helper');
    await wait(500);
    assert.deepEqual([helper.request(), listAsked], ['update again to 0.1.2\n', 1]);
    await says(ONCE_MORE);
    tried('went back');
    await says(WENT_BACK);
    await going.getByText(`What failed: ${FAILED}`, { exact: true }).waitFor();
    await going.getByText('To try 0.1.2 again, go to the Account page.', { exact: true }).waitFor();
    await part.getByRole('button', { name: 'Update now' }).waitFor(); // as that says
    await part.getByText(/^Last update, .*: The update to 0\.1\.2 didn't work, so Codename: Kaiju went back to 0\.1\.1\./).waitFor();
    await nothingMore('a second try is the last');
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
  });

  await check('after a going back the line does not offer that Version, also after a restart; the Account page does; a higher one is offered', async () => {
    await going.getByRole('button', { name: 'Close' }).click();
    await going.waitFor({ state: 'detached' });
    assert.equal(await line.count(), 0);
    await part.getByRole('button', { name: 'Update now' }).waitFor();
    helper.remove('update-result.json');
    await world.restart();
    await page.reload();
    await part.getByRole('button', { name: 'Update now' }).waitFor();
    assert.equal(await line.count(), 0);
    helper.found('0.1.3');
    await page.reload();
    await line.getByText('Codename: Kaiju 0.1.3 is out').waitFor();
    helper.found('0.1.2');
  });

  await check('a first try that changed nothing is tried once more too; when that changes nothing either, the line still offers it', async () => {
    await click();
    tried('nothing changed', 'The download failed.');
    await again();
    helper.remove('new-helper');
    const taken = tried('nothing changed', 'The download failed.');
    await says("The update to 0.1.2 didn't work. Nothing was changed.");
    await going.getByText('You can try again later with Update now.', { exact: true }).waitFor();
    // The helper's sentences with Docker's own words in them: whole on the Account page, the plain part in the line.
    const docker = `Error response from daemon: ${'words: of Docker '.repeat(40)}`.slice(0, 500).trim(), more = 'The details are on the Account page.';
    for (const [whole, short] of [
      [`Codename: Kaiju 0.1.2 could not be downloaded: ${docker}`, `Codename: Kaiju 0.1.2 could not be downloaded. ${more}`],
      [`Codename: Kaiju 0.1.2 did not start: ${docker} Codename: Kaiju 0.1.1 works again.`, `Codename: Kaiju 0.1.2 did not start. ${more}`],
      [`Codename: Kaiju 0.1.2 did not answer. Codename: Kaiju 0.1.1 runs again, but: Codename: Kaiju 0.1.1 did not reach AltMount: ${docker}`,
        `Codename: Kaiju 0.1.2 did not answer. Codename: Kaiju 0.1.1 runs again, but not everything works. ${more}`],
      ['x'.repeat(300), `${'x'.repeat(160)}… ${more}`],
      ['Codename: Kaiju 0.1.2 did not start: a short error', 'Codename: Kaiju 0.1.2 did not start: a short error'],
    ]) {
      helper.tell(taken, 'nothing changed', '0.1.1', '0.1.2', whole);
      await page.reload();
      await going.getByText(`What failed: ${short}`, { exact: true }).waitFor();
      await part.getByText(`What failed: ${whole}`, { exact: true }).waitFor();
    }
    helper.found('0.1.3'); // then 0.1.2 is no longer offered anywhere
    await page.reload();
    await says("The update to 0.1.2 didn't work. Nothing was changed.");
    assert.equal(await going.getByText(/again/).count(), 0);
    helper.found('0.1.2');
    await page.reload();
    await going.getByText('You can try again later with Update now.', { exact: true }).waitFor();
    await nothingMore('a second try is the last');
    await going.getByRole('button', { name: 'Close' }).click();
    await line.getByRole('button', { name: 'Update now' }).waitFor();
  });

  await check('over an hour after the click there is no second try', async () => {
    await click();
    const taken = helper.take();
    helper.tell(taken, 'updating', '0.1.1', '0.1.2');
    helper.ahead(3700);
    helper.tell(taken, 'went back', '0.1.1', '0.1.2', FAILED);
    await says(WENT_BACK);
    await nothingMore('an hour later');
    assert.equal(listAsked, 0);
  });

  await check('while a video plays the page asks the same question; Update anyway starts the second try', async () => {
    await click();
    helper.renew('playing');
    tried('went back');
    await says(ASKS);
    await going.getByText('Without an answer, the update starts by itself once no video has played for 2 minutes, up to an hour after your click.', { exact: true }).waitFor();
    await part.getByText('Waiting for your answer above', { exact: true }).waitFor();
    await nothingMore('not while a video plays');
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    await going.getByRole('button', { name: 'Update anyway' }).click();
    await again();
    await says(ONCE_MORE);
  });

  await check('Not now to that question ends it; unanswered for an hour it ends too', async () => {
    for (const end of ['Not now', 'an hour']) {
      await click();
      helper.renew('playing');
      tried('went back');
      await says(ASKS);
      if (end === 'Not now') await going.getByRole('button', { name: 'Not now' }).click();
      else helper.ahead(3700);
      await part.getByText(/^Last update, .*didn't work/).waitFor();
      await going.getByRole('button', { name: 'Update anyway' }).waitFor({ state: 'detached' });
      helper.remove('playing');
      helper.ahead(130);
      await nothingMore(end);
    }
  });

  await check('once no video has played for 2 minutes the second try starts by itself', async () => {
    await click();
    helper.renew('playing');
    tried('went back');
    await says(ASKS);
    helper.remove('playing'); // between two episodes
    await nothingMore('not at once');
    helper.ahead(125);
    await again();
  });

  await check('a fresh helper that cannot be fetched ends it with what failed', async () => {
    await click();
    listUp = false;
    tried('went back');
    await says(WENT_BACK);
    await nothingMore('no fresh helper');
    assert.equal(await repair.count(), 0, 'the helper answered');
  });

  await check('a helper that still does not answer: 10 minutes later it stops, and the page shows the line to paste until the helper is back', async () => {
    await click();
    helper.ahead(65);
    await again();
    helper.ahead(500);
    await wait(500);
    assert.equal(helper.request(), 'update again to 0.1.2\n');
    helper.ahead(110);
    await says("The update to 0.1.2 didn't work. Nothing was changed.");
    await going.getByText('What failed: The Kaiju Version Helper on the computer did not answer.', { exact: true }).waitFor();
    await repair.waitFor();
    assert.equal(await repair.inputValue(), LINE);
    assert.equal(helper.request(), null, 'a helper repaired later starts nothing');
    await part.getByText('Repair updates first').waitFor();
    assert.equal(await going.getByText(/try again/i).count(), 0, 'the repair comes first');
    await world.restart();
    helper.renew('helper-alive'); // alive, but the rescue program never took the fresh one
    await page.reload();
    await repair.waitFor();
    helper.remove('new-helper');
    await wait(200);
    await page.reload();
    await part.getByRole('button', { name: 'Update now' }).waitFor();
    assert.equal(await repair.count(), 0);
  });

  await check('Codename: Kaiju not back after 15 minutes: the open page shows the line to paste, and goes on by itself once it is back', async () => {
    await click();
    const taken = helper.take();
    helper.tell(taken, 'updating', '0.1.1', '0.1.2');
    const open = await ctx.newPage();
    await open.clock.install();
    await open.goto(world.base + '/account');
    const state = open.getByRole('region', { name: 'Update', exact: true });
    await state.waitFor();
    await world.kill();
    for (let i = 0; i < 14; i++) { await open.clock.fastForward(60_000); await wait(60); }
    assert.equal(await open.getByLabel('Repair line').count(), 0, 'not before 15 minutes');
    for (let i = 0; i < 2; i++) { await open.clock.fastForward(60_000); await wait(60); }
    const panel = open.getByRole('region', { name: 'Codename: Kaiju is not back' });
    await panel.waitFor({ timeout: 5000 });
    assert.equal(await open.getByLabel('Repair line').inputValue(), LINE);
    assert.equal(await state.count(), 0, 'nothing says it will be back in a minute');
    const about = open.getByRole('region', { name: 'Version', exact: true });
    assert.deepEqual([await about.getByText('Not back yet', { exact: true }).count(), await about.getByText('An update is under way').count()], [1, 0]);
    assert.deepEqual((await new AxeBuilder({ page: open }).analyze()).violations.map((v) => v.id), []);
    helper.tell(taken, 'went back', '0.1.1', '0.1.2', FAILED);
    helper.ahead(3700);
    await world.restart();
    await open.clock.fastForward(60_000);
    await state.getByText(WENT_BACK, { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await open.getByLabel('Repair line').count(), 0);
  });
  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close();
  if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
  await world?.stop();
  github.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
