// The Status page through a real browser: the real Codename: Kaiju server serves the built UI
// with its fakes on loopback (ui-world/world.mjs), plus one more indexer of this suite's own that refuses every request
// as a wrong API key does. Headless Chromium, signed in, reads the verdict and its one action, the connections, real
// plays made through the play route (one that plays, one that does not), Today, the caches and Clear history.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { linkContents } from './parity/links.mjs';
import { createUiWorld, UI_WORLD_BOUNDARIES } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-STATUS-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A second fake Newznab indexer that answers every request "Incorrect user credentials"'],
  results: [],
};

const check = async (id, fn) => {
  const started = Date.now();
  try {
    await fn();
    report.results.push({ id, status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

/** A Newznab indexer whose every answer is the error a wrong API key gets. */
async function createRefusingIndexer() {
  const s = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end('<?xml version="1.0" encoding="UTF-8"?>\n<error code="100" description="Incorrect user credentials"/>');
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}/api`, close: () => s.close() };
}

let world, browser, refusing;
try {
  refusing = await createRefusingIndexer();
  world = await createUiWorld({
    root,
    config: {
      searchConfig: { tmdbApiKey: 'synthetic-tmdb-key' },
    },
  });
  const { base } = world;
  const user = await world.setupUser();
  // The second indexer joins through the settings API, as a viewer adds one.
  const api = (path, init = {}) => fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}`, ...init.headers } });
  const added = await api('/api/indexers', { method: 'POST', body: JSON.stringify({ name: 'Refusing indexer', url: refusing.url, apiKey: 'wrong-key', enabled: true }) });
  assert.ok(added.ok, `indexer added: ${added.status} ${await added.text()}`);
  browser = await chromium.launch();
  /** A signed-in viewer (the token the old settings app's sign-in keeps). */
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    await ctx.addInitScript((token) => localStorage.setItem('auth_token', token), user.token);
    return { ctx, page: await ctx.newPage() };
  };
  const verdict = (page) => page.getByRole('region', { name: 'Verdict' });

  await check('with one failing indexer the verdict says so, and its one action goes to the Indexers page', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const v = verdict(page);
    await v.getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    await v.getByText(/Refusing indexer: .*Incorrect user credentials/).waitFor();
    const fix = v.getByRole('link', { name: 'Fix Refusing indexer' });
    await fix.click();
    await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/indexers');
    await ctx.close();
  });

  await check('with the Yamata Reactor down the verdict says nothing can play; when it is back, Check again says so', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    await verdict(page).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    world.backend.setDown(true);
    try {
      await page.getByRole('button', { name: 'Check again' }).click();
      const v = verdict(page);
      await v.getByText('Nothing can play: Yamata Reactor is not answering.').waitFor({ timeout: 30_000 });
      const connections = page.getByRole('region', { name: 'Connections' });
      await connections.getByRole('listitem').filter({ hasText: /^Yamata Reactor/ }).getByText('Not answering', { exact: true }).waitFor();
    } finally {
      world.backend.setDown(false);
    }
    await verdict(page).getByRole('button', { name: 'Check again' }).click();
    await verdict(page).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    await ctx.close();
  });

  // Two real presses of a list entry through the play route: one whose Source is healthy plays, one whose articles are
  // missing does not (the Play-time check blocks it, and the press ends on the failure video).
  world.backend.useNews(world.news);
  const links = {};
  const offer = (tag, title, opts) => {
    links[tag] = linkContents({ nzbUrl: world.backend.addMovie(tag, title, Buffer.alloc(64 * 1024, 7), opts), title, indexerName: 'Fake indexer' });
  };
  const press = async (tag, title, key = user.manifestKey) => {
    const t = links[tag];
    const ac = new AbortController();
    const r = await fetch(`${base}/${key}/play/stream/${encodeURIComponent(title)}?t=${t}`, { signal: ac.signal });
    assert.equal(r.status, 200, `${tag} answers with a video`);
    ac.abort();
  };
  const GOOD = 'Codename.Kaiju.Status.Good.2026.1080p.WEB-DL.H264-GRP';
  const DEAD = 'Codename.Kaiju.Status.Dead.2026.1080p.WEB-DL.H264-GRP';
  const TV_GOOD = 'Codename.Kaiju.Status.Tv.2026.1080p.WEB-DL.H264-GRP';
  offer('status-good', GOOD);
  offer('status-dead', DEAD, { dead: true });
  offer('status-tv', TV_GOOD);
  // Three whose video is still to come when the history is cleared: one that then plays, one that then fails, one pressed again.
  const COMING = ['plays', 'fails', 'again'].map((how) => ({ tag: `status-${how}`, title: `Codename.Kaiju.Status.Coming.${how}.2026.1080p.WEB-DL.H264-GRP` }));
  for (const { tag, title } of COMING) {
    if (tag === 'status-fails') links[tag] = linkContents({ nzbUrl: world.backend.addRefused(tag, title), title, indexerName: 'Fake indexer' });
    else offer(tag, title);
  }
  await world.restart(); // the server reads the links' Sources when it starts

  await check('recent plays show a play that played in N s and a failed play with its reason; Today counts them', async () => {
    await press('status-good', GOOD);
    await press('status-dead', DEAD);
    const { plays } = await (await api('/api/status')).json();
    const failed = plays.find((p) => p.title === DEAD);
    assert.ok(failed?.reason && failed.result === 'failed', `the failed play has a reason: ${JSON.stringify(plays)}`);
    assert.notEqual(failed.reason, 'No Source in the list could play', 'the reason is the play step line\'s, not the fallback words');
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const recent = page.getByRole('region', { name: 'Recent plays' });
    const deadRow = recent.getByRole('listitem').filter({ hasText: DEAD });
    await deadRow.getByText('Did not play').waitFor({ timeout: 30_000 });
    await deadRow.getByText(failed.reason).waitFor();
    const goodRow = recent.getByRole('listitem').filter({ hasText: GOOD });
    await goodRow.getByText(/^Played in \d+\.\d s$/).waitFor();
    const today = page.getByRole('region', { name: 'Today' });
    assert.match(await today.innerText(), /Plays[\s\S]*\b2\b[\s\S]*Did not play[\s\S]*\b1\b[\s\S]*Time until the video starts[\s\S]*\d\.\d s/);
    await ctx.close();
  });

  // A showing through each Device profile's link is labelled with that profile's name.
  await check('each play is labelled with the Device profile whose link it came through', async () => {
    const made = await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: "Mom's TV" }) });
    assert.equal(made.status, 200, await made.clone().text());
    const tv = await made.json();
    await press('status-tv', TV_GOOD, tv.key);
    const { plays } = await (await api('/api/status')).json();
    assert.deepEqual(plays.map((p) => [p.title, p.profile]), [[TV_GOOD, "Mom's TV"], [DEAD, 'King of the Kaiju'], [GOOD, 'King of the Kaiju']]);
    assert.ok(!JSON.stringify(plays).includes(tv.key), 'the Status page is not sent an install key');
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const recent = page.getByRole('region', { name: 'Recent plays' });
    await recent.getByRole('listitem').filter({ hasText: TV_GOOD }).getByText("Mom's TV", { exact: true }).waitFor({ timeout: 30_000 });
    await recent.getByRole('listitem').filter({ hasText: GOOD }).getByText('King of the Kaiju', { exact: true }).waitFor();
    assert.equal(await recent.getByRole('listitem').filter({ hasText: GOOD }).getByText("Mom's TV").count(), 0);
    await ctx.close();
  });

  await check('Caches shows what is in each; one cleared says what went and leaves the others; Clear all empties them', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const caches = page.getByRole('region', { name: 'Caches' });
    const line = (name) => caches.getByRole('listitem').filter({ hasText: name });
    const clear = (name) => caches.getByRole('button', { name: `Clear ${name}`, exact: true });
    // The plays above left their Sources remembered healthy, or dead, and their NZBs on disk.
    await line('NZB file cache').getByText(/^[1-9]\d* files?, [\d.]+ (B|KB|MB)$/).waitFor();
    await line('Source memory').getByText(/^[1-9]\d* healthy Sources?, [1-9]\d* dead$/).waitFor();
    await line('Search cache').getByText(/costs a new search/).waitFor();

    await clear('NZB file cache').click();
    await line('NZB file cache').getByText(/^Cleared [1-9]\d* NZB files?\.$/).waitFor();
    await line('NZB file cache').getByText('Empty', { exact: true }).waitFor();
    assert.equal(await clear('NZB file cache').evaluate((e) => e === document.activeElement), true, 'the focus stays on the button');
    await line('Source memory').getByText(/^[1-9]\d* healthy Sources?, [1-9]\d* dead$/).waitFor();

    await clear('Video cache').click();
    // The fake Yamata Reactor says it freed 1 MB at every press.
    await line('Video cache').getByText(/^Cleared [\d.]+ MB of video\.$/).waitFor();
    await line('Source memory').getByText(/^[1-9]\d* healthy Sources?, [1-9]\d* dead$/).waitFor();

    await clear('all caches').click();
    await line('All of them').getByText(/^Cleared [\d.]+ MB of video.* healthy and [1-9]\d* dead Sources?\. Settings stay\.$/).waitFor();
    for (const name of ['Search cache', 'NZB file cache', 'Source memory']) await line(name).getByText('Empty', { exact: true }).waitFor();
    await page.reload();
    await line('Source memory').getByText('Empty', { exact: true }).waitFor();
    await ctx.close();
  });

  await check('a page whose caches are still being counted shows its status all the same', async () => {
    const { ctx, page } = await open();
    let answer;
    const asked = new Promise((r) => { answer = r; });
    await page.route('**/api/status/caches', async (r) => { await asked; await r.continue(); });
    await page.goto(base + '/status');
    await verdict(page).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    const caches = page.getByRole('region', { name: 'Caches' });
    assert.equal(await caches.getByText('Counting…').count(), 4);
    answer();
    await caches.getByText('Counting…').first().waitFor({ state: 'detached' });
    await ctx.close();
  });

  await check('a clearing that gets no answer says so in whole sentences, with one full stop', async () => {
    const { ctx, page } = await open();
    await page.route('**/api/status/clear-*', (r) => r.abort());
    await page.goto(base + '/status');
    const failed = (within) => within.getByText(/^Not cleared\. /).textContent({ timeout: 10_000 });
    const caches = page.getByRole('region', { name: 'Caches' });
    await caches.getByRole('button', { name: 'Clear all caches', exact: true }).click();
    assert.match(await failed(caches), /[^.]\.$/);
    await page.getByRole('button', { name: 'Clear history', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /^Clear/ }).click();
    assert.match(await failed(dialog), /[^.]\.$/);
    await ctx.close();
  });

  await check('Field Notes is off as it comes, says what it writes, saves at once and stays on through a reload', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const sw = page.getByRole('switch', { name: 'Field Notes' });
    await sw.waitFor();
    assert.equal(await sw.getAttribute('aria-checked'), 'false');
    const described = () => sw.evaluate((e) => e.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id)?.textContent).join(' '));
    assert.match(await described(), /^Writes titles, release names and usernames to the log\. .*Keys and passwords are never written\.$/);
    const onDisk = () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).detailedLog;
    for (const on of [true, false]) {
      await sw.click();
      await page.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
      assert.equal(onDisk(), on);
      await page.reload();
      await sw.waitFor();
      assert.equal(await sw.getAttribute('aria-checked'), String(on), 'the same after a reload');
    }
    await page.goto(base + '/playback');
    await page.locator('main h1').first().waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('field notes');
    await page.getByRole('option', { name: /Field Notes/ }).waitFor();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'switch' && document.activeElement.closest('[data-search-target="detailed-log"]'));
    await ctx.close();
  });

  await check('with data, the page has no axe violations and no sideways scroll, light and dark, desktop and phone', async () => {
    const found = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [1280, 'light'], [390, 'light'], [390, 'dark']]) {
      const { ctx, page } = await open(width, scheme);
      await page.goto(base + '/status');
      await page.getByRole('region', { name: 'Recent plays' }).getByText('Did not play', { exact: true }).waitFor({ timeout: 30_000 });
      const r = await new AxeBuilder({ page }).analyze();
      for (const v of r.violations) found.push(`${width} ${scheme}: ${v.id} ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      if (m.scroll > m.client) found.push(`${width}: ${m.scroll}px wide in ${m.client}px`);
      if (width === 390) {
        // One column on a phone: every block starts at the same x.
        const xs = await page.evaluate(() => [...document.querySelectorAll('main section[aria-labelledby]')].map((e) => Math.round(e.getBoundingClientRect().x)));
        if (new Set(xs).size !== 1) found.push(`390: blocks at x ${xs}`);
      }
      await ctx.close();
    }
    assert.deepEqual(found, []);
  });

  await check('the search box finds each cache\'s Clear and Clear all, and a click puts focus on its button', async () => {
    const { ctx, page } = await open();
    for (const [typed, label, target] of [['clear cache', 'Clear all caches', 'clear-all'], ['video cache', 'Clear Video cache', 'clear-video'], ['search cache', 'Clear Search cache', 'clear-search'],
      ['nzb file', 'Clear NZB file cache', 'clear-nzb'], ['source memory', 'Clear Source memory', 'clear-sources']]) {
      await page.goto(base + '/indexers');
      await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
      await page.keyboard.press('/');
      await page.keyboard.type(typed);
      await page.getByRole('option', { name: label }).click();
      await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
      await page.waitForFunction((t) => document.activeElement?.getAttribute('data-search-target') === t, target);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), label);
    }
    await ctx.close();
  });

  // Last of the checks that need plays: the history is gone after it.
  await check('Clear history asks first, then empties the saved plays; a film under way and its link play on', async () => {
    const onDisk = () => fs.readFileSync(root + '/config/plays.json', 'utf8');
    const watching = await fetch(`${base}/${user.manifestKey}/play/stream/${encodeURIComponent(GOOD)}?t=${links['status-good']}`);
    assert.equal(watching.status, 200);
    const film = watching.body.getReader();
    let got = (await film.read()).value.length;
    const { ctx, page } = await open();
    await page.goto(base + '/status');
    const recent = page.getByRole('region', { name: 'Recent plays' });
    const clear = recent.getByRole('button', { name: 'Clear history' });
    const dialog = page.getByRole('dialog', { name: 'Clear the play history?' });
    await recent.getByText(DEAD).waitFor({ timeout: 30_000 });

    await clear.click();
    await dialog.getByText(/Every saved play goes/).waitFor();
    assert.deepEqual((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), []);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await clear.evaluate((e) => e === document.activeElement), true, 'focus is back on Clear history');
    assert.ok(onDisk().includes(DEAD), 'Cancel clears nothing');

    // A folder that can't be written to: it says so, and the plays stay, on the page and on the disk.
    fs.chmodSync(root + '/config', 0o555);
    try {
      await clear.click();
      await dialog.getByRole('button', { name: 'Clear history' }).click();
      await dialog.getByRole('alert').filter({ hasText: /^Not cleared\. .*settings folder/ }).waitFor();
    } finally {
      fs.chmodSync(root + '/config', 0o755);
    }
    assert.ok(onDisk().includes(DEAD));
    assert.equal((await (await api('/api/status')).json()).plays.length, 3);

    await dialog.getByRole('button', { name: 'Clear history' }).click();
    await recent.getByText('History cleared').waitFor();
    await recent.getByText(/^Nothing played yet/).waitFor();
    assert.equal(await recent.getByRole('listitem').count(), 0);
    assert.match(await page.getByRole('region', { name: 'Today' }).innerText(), /Plays[\s\S]*\b0\b[\s\S]*Did not play[\s\S]*\b0\b/);
    for (const title of [GOOD, DEAD, TV_GOOD]) assert.ok(!onDisk().includes(title), `${title} is off the disk`);

    // The film goes on to its end, and a seek in it is no new play.
    for (let r; !(r = await film.read()).done;) got += r.value.length;
    assert.equal(got, 64 * 1024);
    const seek = await fetch(watching.url, { headers: { Range: 'bytes=1000-1999' } });
    assert.equal(seek.status, 206);
    assert.equal((await seek.arrayBuffer()).byteLength, 1000);
    await press('status-good', GOOD);
    const now = await (await api('/api/status')).json();
    assert.deepEqual([now.plays, now.today], [[], { plays: 0, failed: 0, medianSeconds: null }]);

    // Still empty after a restart, and the Player's saved link still plays: a new play, the only one in the history.
    await world.restart();
    assert.deepEqual((await (await api('/api/status')).json()).plays, []);
    await press('status-good', GOOD);
    assert.deepEqual((await (await api('/api/status')).json()).plays.map((p) => p.title), [GOOD]);
    await ctx.close();
  });

  await check('a press from before Clear history stays out of it, whether its video comes or not; a press after it is recorded', async () => {
    const history = async () => (await (await api('/api/status')).json()).plays.map((p) => [p.title, p.result]);
    const clear = async () => assert.equal((await api('/api/status/clear-history', { method: 'POST' })).status, 200);
    const [plays, fails, again] = COMING;
    // Each one's NZB stops halfway until its release() is called, so its video comes, or fails, only after the clearing.
    const release = Object.fromEntries(COMING.map(({ tag }) => [tag, world.backend.stallGrabs(tag)]));
    /** Press an entry and wait until its NZB is being fetched: `video` is the bytes the Player gets, still to come. */
    const pressed = async ({ tag, title }, signal) => {
      const video = fetch(`${base}/${user.manifestKey}/play/stream/${encodeURIComponent(title)}?t=${links[tag]}`, { signal })
        .then(async (r) => { assert.equal(r.status, 200); return (await r.arrayBuffer()).byteLength; });
      video.catch(() => {});
      for (const until = Date.now() + 20_000; !world.backend.grabs.some((g) => g.tag === tag);) {
        assert.ok(Date.now() < until, `${tag}'s NZB asked for within 20 s`);
        await new Promise((r) => setTimeout(r, 25));
      }
      return { video };
    };

    // Its video comes after the clearing: it plays, and neither it nor a seek in it is written into the history.
    const film = await pressed(plays);
    await clear();
    release[plays.tag]();
    assert.equal(await film.video, 64 * 1024, 'the film itself is not touched');
    assert.deepEqual(await history(), [], 'it was pressed before the clearing');
    await press(plays.tag, plays.title);
    assert.deepEqual(await history(), [], 'a seek in it is no new play');
    assert.ok(!fs.readFileSync(root + '/config/plays.json', 'utf8').includes(plays.title), 'nor is it on the disk');

    // Its video never comes: no failed play is written either. Pressed again after that, it is a play of its own.
    const lost = await pressed(fails);
    await clear();
    release[fails.tag]();
    assert.notEqual(await lost.video, 64 * 1024, 'the failure video');
    assert.deepEqual(await history(), [], 'its failure is not written');
    await press(fails.tag, fails.title);
    assert.deepEqual(await history(), [[fails.title, 'failed']], 'pressed after the clearing: recorded');

    // Pressed, left, cleared and pressed again at once, its video still to come: the second press is recorded, once.
    const left = new AbortController();
    await pressed(again, left.signal);
    await clear();
    left.abort();
    const second = await pressed(again);
    release[again.tag]();
    assert.equal(await second.video, 64 * 1024);
    assert.deepEqual(await history(), [[again.title, 'played']]);
  });

  await check('the search box finds Clear history and Enter puts focus on its button, which asks', async () => {
    const { ctx, page } = await open();
    await page.goto(base + '/indexers');
    await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('clear history');
    await page.getByRole('option', { name: /Clear history/ }).waitFor();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-search-target') === 'clear-history');
    await page.keyboard.press('Enter');
    await page.getByRole('dialog', { name: 'Clear the play history?' }).waitFor();
    await ctx.close();
  });

  await check('Survey on: Status shows the one-line banner linking to the Survey switch, and hides it when off', async () => {
    assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ survey: true }) })).status, 200);
    const { ctx, page } = await open();
    try {
      await page.goto(base + '/status');
      await page.getByText('Survey is on: nothing plays or downloads.').waitFor({ timeout: 30_000 });
      await page.getByRole('link', { name: 'Switch Survey off' }).click();
      await page.locator('main h1').filter({ hasText: 'Indexers' }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/indexers');
    } finally {
      assert.equal((await api('/api/settings', { method: 'PUT', body: JSON.stringify({ survey: false }) })).status, 200);
      await ctx.close();
    }
    const { ctx: offCtx, page: offPage } = await open();
    await offPage.goto(base + '/status');
    await verdict(offPage).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    assert.equal(await offPage.getByText('Survey is on: nothing plays or downloads.').count(), 0);
    await offCtx.close();
  });

  await check('signed out, Status says so and signs in in place; then it shows the verdict', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    await page.goto(base + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await verdict(page).getByText('Sign in to see Status.').waitFor();
    await page.getByLabel('Username').fill(user.username);
    await page.getByLabel('Password').fill(user.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await verdict(page).getByText('Everything plays. One indexer is failing.').waitFor({ timeout: 30_000 });
    await ctx.close();
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
  refusing?.close();
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
