// Setup's last step, Poke the Beast and install, and the Install page, through a real browser,
// plus the manifest link over HTTP. The real Codename: Kaiju server serves the built UI on a fresh install with
// nothing connected. Headless Chromium, as a first-time viewer, finds the step locked with its reason in words while the
// Usenet provider, the TMDB key, an indexer and the Biome are added one by one (over the same calls setup's pages use),
// then sees it open: Poke the Beast plays The Super Mario Bros. Movie by itself as a showing with no Player: it searches
// the fake indexer, hunts down the list as Pulse Hunt does (the top Source's articles are missing on the fake news
// server, so its check fails and the second plays), hands the Source to the fake Yamata Reactor and says what it proved; the
// Status page shows its showing. Finish setup ends on the Install page with the manifest link. The browser reaches
// Codename: Kaiju at a network name (codename-kaiju.lan, mapped to loopback), as a viewer on the LAN does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';
import { sentence } from './parity/try-it-title.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-TRY-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A fake Newznab indexer offering The Super Mario Bros. Movie, and a fake Cinemeta naming it'],
  results: [],
};

/** Forget the indexers' kept answers, as 30 minutes do: they are in memory only. Clear cache would forget the dead Sources
 *  too, which later steps need. */
const forgetAnswers = () => world.restart();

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

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};

/** GET a path with a chosen Host header, as a browser that reached Codename: Kaiju at that address sends. */
const getWithHost = (base, path, host, token) => new Promise((resolve, reject) => {
  const u = new URL(base + path);
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Host: host, Authorization: `Bearer ${token}` } }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => resolve({ status: res.statusCode, body, json: JSON.parse(body) }));
  });
  req.on('error', reject);
  req.end();
});

const GB = 1024 ** 3;
let world, baseUrlWorld, browser;
try {
  const indexer = await createReleaseIndexer(listen);
  const cinemeta = await createFakeCinemeta(listen, JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/movie-tt7286456.json`, 'utf8')));
  cinemeta.add('tt6718170', { name: 'The Super Mario Bros. Movie', year: '2023' });
  // A fresh install with nothing connected: no provider, no TMDB key, no indexer.
  world = await createUiWorld({
    root,
    config: { healthChecks: { providers: [] }, indexers: [] },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
    selfAliases: ['http://192.168.1.20:1337'],
  });
  const { base, backend, news } = world;
  // Releases with NZBs: on top one whose articles the fake news server is missing (taken down: its check fails), then
  // `healthy`, the one Poke the Beast plays (from the second check on, the one above it is dead to the list).
  backend.useNews(news);
  const gone = { title: 'The.Super.Mario.Bros.Movie.2023.2160p.UHD.BluRay.REMUX.x265-CKGONE', size: 60 * GB };
  gone.link = backend.addMovie('ckgone', gone.title, Buffer.from('synthetic try-it bytes ckgone'), { dead: true });
  const healthy = { title: 'The.Super.Mario.Bros.Movie.2023.2160p.UHD.BluRay.x265-CKTOP', size: 20 * GB };
  healthy.link = backend.addMovie('cktop', healthy.title, Buffer.from('synthetic try-it bytes cktop'));
  const second = { title: 'The.Super.Mario.Bros.Movie.2023.1080p.BluRay.x264-CKTWO', size: 8 * GB };
  second.link = backend.addMovie('cktwo', second.title, Buffer.from('synthetic try-it bytes cktwo'));
  indexer.offer([gone, healthy]);

  const user = await world.setupUser();
  const { token, manifestKey } = user;
  const port = new URL(base).port;
  const lanBase = `http://codename-kaiju.lan:${port}`;
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP codename-kaiju.lan 127.0.0.1'] });
  const open = async (width = 1440, colorScheme = 'light') => {
    const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
    await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
    return { ctx, page: await ctx.newPage() };
  };
  const { page } = await open();
  const api = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
    return { status: r.status, json: await r.json() };
  };
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
  const lockedWith = async (reason) => {
    await page.goto(lanBase + '/setup/try');
    await page.locator('main h1').filter({ hasText: 'Poke the Beast and install' }).waitFor();
    const locked = page.getByRole('region', { name: 'Locked' });
    await locked.getByText(reason, { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Finish setup/ }).count(), 0, 'no way on while locked');
    assert.equal(indexer.searches.length, 0, 'Poke the Beast does not search while locked');
  };

  await check('locked with nothing connected: "Add your Usenet provider first"', async () => {
    await lockedWith('Add your Usenet provider first');
    // The Connect rail's steps give the same reason.
    await page.goto(lanBase + '/setup/connect');
    await page.getByText('Locked: Add your Usenet provider first', { exact: true }).waitFor();
    assert.equal((await post('/api/setup/try', {})).status, 409, 'the server refuses Poke the Beast while locked');
  });

  await check('with the provider passed: "Add the TMDB key first"', async () => {
    const r = await post('/api/usenet/provider', { host: news.host, port: news.port, useTLS: false, username: 'kaiju', password: 'kaiju', connections: 4 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await lockedWith('Add the TMDB key first');
  });

  await check('with the TMDB key passed: "Add an indexer first"', async () => {
    const r = await post('/api/lookups/tmdb', { key: TMDB_KEY });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await lockedWith('Add an indexer first');
  });

  await check('with an indexer passed: "Set up your Biome first", and the server refuses too', async () => {
    const r = await post('/api/indexers/add', { name: 'Release indexer', url: indexer.url, apiKey: 'synthetic-indexer-key' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    indexer.searches.length = 0; // the add's own test search
    await lockedWith('Set up your Biome first');
    assert.equal((await post('/api/setup/try', {})).status, 409);
    assert.equal((await post('/api/setup/finish', {})).status, 409);
  });

  await check('with the Biome set up the step opens: the top Source fails its check, the second plays, and Poke the Beast says played, names it and says one was skipped', async () => {
    await world.setUpBiome(user);
    const readsBefore = news.state.reads.length + news.state.stats.length;
    await page.goto(lanBase + '/setup/try');
    const tryIt = page.getByRole('region', { name: 'Poke the Beast' });
    await tryIt.getByText('The Super Mario Bros. Movie (2023)').first().waitFor();
    await tryIt.getByRole('status').getByText(/^Codename: Kaiju played The Super Mario Bros\. Movie \(2023\): video in \d+ s, from the 2nd Source; 1 was skipped\.$/).waitFor({ timeout: 30_000 });
    await tryIt.getByText(healthy.title).waitFor();
    await tryIt.getByText('2 Sources', { exact: true }).waitFor();
    assert.equal(await page.getByRole('region', { name: 'Locked' }).count(), 0);
    // Codename: Kaiju searched the title by itself, checked both Sources' articles on the news server, and handed the
    // healthy one over to play: a real video. The one whose articles are missing was never handed over.
    assert.ok(indexer.searches.some((s) => s.imdbid === '6718170' || /Mario/i.test(s.q ?? '')), JSON.stringify(indexer.searches));
    const asked = [...news.state.reads, ...news.state.stats].slice(readsBefore);
    assert.ok(asked.some((id) => id.startsWith('ckgone')), 'the top Source was checked: ' + JSON.stringify(asked));
    assert.ok(backend.handedFor('cktop') >= 1, 'the second Source was handed over to play');
    assert.equal(backend.handedFor('ckgone'), 0, 'the Source that failed its check was never handed over');
    await page.getByRole('button', { name: 'Finish setup' }).waitFor();
  });

  await check('the Yamata Reactor refuses the first healthy Source and the next plays: Poke the Beast says played', async () => {
    const refused = { title: 'The.Super.Mario.Bros.Movie.2023.2160p.UHD.BluRay.x265-CKREFUSED', size: 30 * GB };
    refused.link = backend.addRefused('ckrefused', refused.title);
    // A Source the Yamata Reactor has not prepared yet: one it has ready plays without waiting for the check above it.
    const next = { title: 'The.Super.Mario.Bros.Movie.2023.2160p.UHD.BluRay.x265-CKNEXT', size: 18 * GB };
    next.link = backend.addMovie('cknext', next.title, Buffer.from('synthetic try-it bytes cknext'));
    indexer.offer([refused, next]);
    await forgetAnswers();
    try {
      await page.getByRole('region', { name: 'Poke the Beast' }).getByRole('button', { name: 'Try again' }).click();
      await page.getByRole('region', { name: 'Poke the Beast' }).getByRole('status')
        .getByText(/^Codename: Kaiju played The Super Mario Bros\. Movie \(2023\): video in \d+ s, from the 2nd Source; 1 was skipped\.$/).waitFor({ timeout: 30_000 });
      assert.ok(backend.preparesFor('ckrefused') >= 1, 'the Yamata Reactor was asked for the first healthy Source, and refused it');
      assert.equal(backend.handedFor('ckrefused'), 0, 'and it was never handed over to play');
      assert.equal(backend.handedFor('cknext'), 1, 'the next one was');
    } finally { indexer.offer([gone, healthy]); }
  });

  // That the words are Pulse Hunt's, the reason a Player's press records for the same list, is try-it.mjs's check: here
  // the page shows the sentence of Poke the Beast's showing.
  await check('every Source failing fails: the page says so, with the reason of Poke the Beast\'s showing on the Status page', async () => {
    const lost = { title: 'The.Super.Mario.Bros.Movie.2023.1080p.WEB-DL.x264-CKLOST', size: 6 * GB };
    lost.link = backend.addMovie('cklost', lost.title, Buffer.from('synthetic try-it bytes cklost'), { dead: true });
    const balked = { title: 'The.Super.Mario.Bros.Movie.2023.1080p.WEB-DL.x264-CKBALKED', size: 5 * GB };
    balked.link = backend.addRefused('ckbalked', balked.title);
    indexer.offer([lost, balked]);
    await forgetAnswers();
    try {
      const tryIt = page.getByRole('region', { name: 'Poke the Beast' });
      await tryIt.getByRole('button', { name: 'Try again' }).click();
      const said = tryIt.getByRole('status').getByText(/^Found 2 Sources, but Codename: Kaiju could not play The Super Mario Bros\. Movie \(2023\): /);
      await said.waitFor({ timeout: 30_000 });
      const showing = (await api('/api/status')).json.plays[0];
      assert.equal(showing.result, 'failed', JSON.stringify(showing));
      assert.equal(showing.by, 'try-it', JSON.stringify(showing));
      assert.equal(await said.textContent(), `Found 2 Sources, but Codename: Kaiju could not play The Super Mario Bros. Movie (2023): ${sentence(showing.reason)}`);
    } finally { indexer.offer([gone, healthy]); }
  });

  await check('Poke the Beast skips a Source Codename: Kaiju knows is dead, as the list does', async () => {
    // A third Release the list would rank first, whose NZB Codename: Kaiju remembers dead: a mark it saved, read again at its
    // restart. Its articles are all there, so only the dead mark keeps it out.
    const dead = { title: 'The.Super.Mario.Bros.Movie.2023.2160p.UHD.BluRay.REMUX.x265-CKDEAD', size: 70 * GB };
    dead.link = backend.addMovie('ckdead', dead.title, Buffer.from('synthetic try-it bytes ckdead'));
    indexer.offer([dead, gone, healthy, second]);
    const marks = root + '/config/dead-nzbs.json';
    const saved = fs.existsSync(marks) ? JSON.parse(fs.readFileSync(marks, 'utf8')) : {};
    saved[dead.link] = { title: dead.title, indexerName: 'Release indexer', createdAt: Date.now(), expiresAt: 0, backend: 'kaiju',
      error: { message: 'Health check: articles missing', isBadSource: true, isTimeout: false, isEpisodeSpecific: false } };
    fs.writeFileSync(marks, JSON.stringify(saved));
    await world.restart();
    const searched = indexer.searches.length;
    const readsBefore = news.state.reads.length + news.state.stats.length;
    const r = await post('/api/setup/try', {});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(indexer.searches.length > searched, 'Poke the Beast searched again');
    // Neither dead Source is counted: the one remembered dead, nor the one whose check failed in Poke the Beast's first
    // showing (Poke the Beast's dead marks are any showing's).
    assert.equal(r.json.found, 2, 'the dead Sources are not counted: ' + JSON.stringify(r.json));
    assert.equal(r.json.played?.title, healthy.title, 'the Source the list keeps on top plays, not the dead one: ' + JSON.stringify(r.json));
    assert.equal(r.json.played?.place, 1, JSON.stringify(r.json));
    const asked = [...news.state.reads, ...news.state.stats].slice(readsBefore);
    assert.ok(!asked.some((id) => id.startsWith('ckdead')), 'the dead Source is never checked: ' + JSON.stringify(asked));
  });

  await check('Poke the Beast asks the backup indexer when the others\' sure Sources are all dead or hidden, as the list does', async () => {
    // The release indexer offers two sure Sources the list keeps neither of: the one Codename: Kaiju remembers dead (the
    // check before this one) and a cinema recording, which the Biome never plays. The backup indexer offers a live sure Source.
    const hidden = { title: 'The.Super.Mario.Bros.Movie.2023.1080p.HDCAM.x264-CKHID', size: 4 * GB };
    hidden.link = backend.addMovie('ckhid', hidden.title, Buffer.from('synthetic try-it bytes ckhid'));
    const dead = indexer.offered.find((i) => i.title.endsWith('-CKDEAD'));
    indexer.offer([dead, hidden]);
    await forgetAnswers();
    const backupIndexer = await createReleaseIndexer(listen);
    backupIndexer.offer([healthy]);
    const added = await post('/api/indexers/add', { name: 'Backup indexer', url: backupIndexer.url, apiKey: 'synthetic-backup-key' });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.equal((await post('/api/indexers/Backup%20indexer/backup', { place: 1 })).status, 200);
    try {
      const asked = backupIndexer.searches.length;
      const r = await post('/api/setup/try', {});
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(backupIndexer.searches.length > asked, 'the backup indexer was asked');
      assert.equal(r.json.found, 1, 'only the backup\'s Source is kept: ' + JSON.stringify(r.json));
      assert.equal(r.json.played?.title, healthy.title, 'the backup\'s sure Source plays: ' + JSON.stringify(r.json));
    } finally {
      await post('/api/indexers/Backup%20indexer/remove', {});
      indexer.offer([dead, gone, healthy, second]);
    }
  });

  await check('the manifest link uses the address the viewer reached, never localhost', async () => {
    const lan = await getWithHost(base, '/api/install/link', '192.168.1.20:1337', token);
    assert.deepEqual(lan.json, { url: `http://192.168.1.20:1337/stremio/${manifestKey}/manifest.json`, profiles: [{ key: manifestKey, name: 'King of the Kaiju', default: true, url: `http://192.168.1.20:1337/stremio/${manifestKey}/manifest.json` }], address: 'http://192.168.1.20:1337', from: 'browser' });
    // Opened at localhost on a machine with no network address (this sandbox: loopback only): no link, the reason.
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
      const local = await getWithHost(base, '/api/install/link', host, token);
      assert.equal(local.json.url, null, local.body);
      assert.ok(local.json.why, local.body);
      assert.doesNotMatch(local.body, /localhost|127\.0\.0\.1/);
    }
  });

  await check('Finish setup ends on the Install page with the manifest link and the address it used', async () => {
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await page.waitForURL(lanBase + '/install');
    await page.locator('main h1').filter({ hasText: 'Install' }).waitFor();
    const link = page.getByRole('textbox', { name: 'Manifest link' });
    assert.equal(await link.inputValue(), `${lanBase}/stremio/${manifestKey}/manifest.json`);
    await page.getByText(`Built from the address you opened Codename: Kaiju at, ${lanBase}`, { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Copy link' }).waitFor();
    const state = (await api('/api/setup/state')).json;
    assert.equal(state.finished, true);
    assert.equal(state.next, '/status');
    // The sidebar no longer shows setup, and / now opens Status.
    await page.goto(lanBase + '/');
    await page.waitForURL(lanBase + '/status');
  });

  await check('the Status page shows Poke the Beast\'s showing, marked as Poke the Beast\'s', async () => {
    const recent = page.getByRole('region', { name: 'Recent plays' });
    const row = recent.getByRole('listitem').filter({ hasText: 'The Super Mario Bros. Movie (2023)' }).filter({ hasText: 'Played in' }).first();
    await row.waitFor({ timeout: 30_000 });
    await row.getByText('· Poke the Beast').waitFor();
    await row.getByText(`${healthy.title} from `, { exact: false }).waitFor(); // the newest: the backup indexer's
    const { plays } = (await api('/api/status')).json;
    assert.ok(plays.every((p) => p.by === 'try-it'), 'every showing so far is Poke the Beast\'s: ' + JSON.stringify(plays));
  });

  await check('the search box finds the manifest link and lands on it', async () => {
    await page.goto(lanBase + '/status');
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('manifest');
    await page.getByRole('option', { name: /Manifest link/ }).waitFor();
    await page.keyboard.press('Enter');
    await page.waitForURL(lanBase + '/install');
    await page.waitForFunction(() => document.activeElement?.closest('[data-search-target="manifest-link"]'));
  });

  await check('axe is clean and nothing overflows on Poke the Beast and Install, light and dark, 1440 and 390', async () => {
    await forgetAnswers(); // the backup's step offered no Source that plays
    for (const colorScheme of ['light', 'dark']) {
      for (const width of [1440, 390]) {
        const { ctx, page: p } = await open(width, colorScheme);
        for (const path of ['/setup/try', '/install']) {
          await p.goto(lanBase + path);
          await p.locator('main h1').waitFor();
          if (path === '/setup/try') await p.getByRole('region', { name: 'Poke the Beast' }).getByRole('status').getByText(/^Codename: Kaiju played/).waitFor({ timeout: 30_000 });
          else await p.getByRole('textbox', { name: 'Manifest link' }).waitFor();
          const axe = await new AxeBuilder({ page: p }).analyze();
          assert.deepEqual(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`), [], `${path} ${colorScheme} ${width}`);
          const over = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          assert.ok(over <= 0, `${path} ${colorScheme} ${width} overflows by ${over}px`);
        }
        await ctx.close();
      }
    }
  });
  await check('opened at localhost with no address to tell, Install asks for this computer\'s address: prefilled from the browser, a local or silent address refused in words, one Codename: Kaiju answers at saved as the base URL, and the link shows', async () => {
    const { ctx, page: p } = await open();
    await p.goto(`http://localhost:${port}/install`);
    const box = p.getByLabel("This computer's address", { exact: true });
    assert.equal(await box.inputValue(), `http://localhost:${port}`, 'prefilled from what the browser shows');
    const save = p.getByRole('button', { name: 'Test and save' });
    await save.click();
    await p.getByText('That address only works on this computer.', { exact: false }).waitFor();
    await box.fill('192.168.1.21:1337');
    await save.click();
    await p.getByText("Not saved: Codename: Kaiju didn't answer at http://192.168.1.21:1337.", { exact: false }).waitFor();
    assert.equal(JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).baseUrl, undefined, 'nothing saved');
    await box.fill('http://192.168.1.20:1337/');
    await save.click();
    const link = p.getByRole('textbox', { name: 'Manifest link' });
    await link.waitFor();
    assert.equal(await link.inputValue(), `http://192.168.1.20:1337/stremio/${manifestKey}/manifest.json`);
    await p.getByText('Built from the address you saved, http://192.168.1.20:1337', { exact: false }).waitFor();
    assert.equal(JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).baseUrl, 'http://192.168.1.20:1337', 'saved as the base URL');
    // The saved address counts as BASE_URL does: the link is the same from any address.
    const anyHost = await getWithHost(base, '/api/install/link', '10.0.0.9:1337', token);
    assert.equal(anyHost.json.url, `http://192.168.1.20:1337/stremio/${manifestKey}/manifest.json`);
    await ctx.close();
  });

  await check('with BASE_URL set the link uses it, whatever address the viewer reached', async () => {
    // The same install restarted with BASE_URL (one server at a time: they share config/ and users.json).
    await world.stop();
    world = null;
    baseUrlWorld = await createUiWorld({ root, env: { BASE_URL: 'https://codename-kaiju.example.org/' } });
    const login = await fetch(baseUrlWorld.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user.username, password: user.password }) }).then((r) => r.json());
    const u = { token: login.token, manifestKey: login.manifests[0].id };
    assert.equal(u.manifestKey, manifestKey);
    for (const host of ['192.168.1.20:1337', `127.0.0.1:${new URL(baseUrlWorld.base).port}`]) {
      const r = await getWithHost(baseUrlWorld.base, '/api/install/link', host, u.token);
      assert.deepEqual(r.json, { url: `https://codename-kaiju.example.org/stremio/${u.manifestKey}/manifest.json`, profiles: [{ key: u.manifestKey, name: 'King of the Kaiju', default: true, url: `https://codename-kaiju.example.org/stremio/${u.manifestKey}/manifest.json` }], address: 'https://codename-kaiju.example.org', from: 'base-url' });
    }
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e), server_output: world?.log().slice(-4000) });
} finally {
  await browser?.close();
  await world?.stop();
  await baseUrlWorld?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
if (report.status !== 'pass') report.server_output ??= world?.log().slice(-4000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
