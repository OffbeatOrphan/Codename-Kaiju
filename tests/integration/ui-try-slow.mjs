// Setup's Poke the Beast past the Slow showing's 60 s, through a real browser: the
// viewer's page says Poke the Beast is still waiting for the video (a reload then says so too), and once the video arrives it
// says Codename: Kaiju played the title, named slow. Its own suite: it waits out the 60 s in real time (each suite has the
// runner's 120 s).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { chromium } from 'playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-TRY-SLOW-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A fake Newznab indexer offering The Super Mario Bros. Movie, and a fake Cinemeta naming it'],
  results: [],
};

const servers = [];
const listen = async (handler) => {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return 'http://127.0.0.1:' + s.address().port;
};

/** How long fake AltMount takes to import the one Source: past the Slow showing's 60 s. */
const IMPORT_MS = 65_000;
const GB = 1024 ** 3;
let world, browser;
try {
  const indexer = await createReleaseIndexer(listen);
  const cinemeta = await createFakeCinemeta(listen, JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/movie-tt7286456.json`, 'utf8')));
  cinemeta.add('tt6718170', { name: 'The Super Mario Bros. Movie', year: '2023' });
  world = await createUiWorld({
    root,
    // The dev switch on: the wait times below are tuning numbers, set by env only with it on.
    config: { healthChecks: { providers: [] }, indexers: [], devDiagnostics: true },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url },
    // AltMount is given time for the slow import (env only): the movies' wait (0: no limit of Codename: Kaiju's) and
    // AltMount's own prepare timeout (the fake's setup sets 20 s).
    env: { PLAY_MOVIES_TIMEOUT: '0', ALTMOUNT_PREPARE_TIMEOUT: '120' },
  });
  const { base, backend, news } = world;
  backend.useNews(news);
  const slow = { title: 'The.Super.Mario.Bros.Movie.2023.2160p.UHD.BluRay.x265-CKSLOW', size: 20 * GB };
  slow.link = backend.addMovie('ckslow', slow.title, Buffer.from('synthetic try-it bytes ckslow'));
  backend.slowImports('ckslow', IMPORT_MS);
  indexer.offer([slow]);

  const { token } = await world.setupUser();
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
    return { status: r.status, json: await r.json() };
  };
  // Setup's three parts pass, as on Connect: the provider, the TMDB key and the indexer.
  for (const [path, body] of [
    ['/api/usenet/provider', { host: news.host, port: news.port, useTLS: false, username: 'kaiju', password: 'kaiju', connections: 4 }],
    ['/api/lookups/tmdb', { key: TMDB_KEY }],
    ['/api/indexers/add', { name: 'Release indexer', url: indexer.url, apiKey: 'synthetic-indexer-key' }],
  ]) {
    const r = await post(path, body);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
  }

  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((t) => localStorage.setItem('auth_token', t), token);
  const page = await ctx.newPage();
  const started = Date.now();
  await page.goto(base + '/setup/try');
  const status = page.getByRole('region', { name: 'Poke the Beast' }).getByRole('status');
  try {
    await status.getByText('Still waiting for the video of The Super Mario Bros. Movie (2023) after 60 s. If it arrives, Poke the Beast passes, as a slow showing.', { exact: true })
      .waitFor({ timeout: IMPORT_MS });
    const waited = Date.now() - started;
    assert.ok(waited >= 59_000, `said at the Slow showing's 60 s, not ${waited} ms`);
    report.results.push({ id: 'past 60 s the page says Poke the Beast is still waiting for the video', status: 'pass', ms: waited });
    // A reload past 60 s joins the same Poke the Beast: the page says at once that it is still waiting, not that it searches.
    await page.reload();
    await status.getByText('Still waiting for the video of The Super Mario Bros. Movie (2023) after 60 s. If it arrives, Poke the Beast passes, as a slow showing.', { exact: true })
      .waitFor({ timeout: 3_000 });
    report.results.push({ id: 'a reload past 60 s says Poke the Beast is still waiting, not "Searching…"', status: 'pass', ms: Date.now() - started });
    await status.getByText(/^Codename: Kaiju played The Super Mario Bros\. Movie \(2023\): video in 6\d s, a slow showing, from the 1st Source\.$/).waitFor({ timeout: 30_000 });
    await page.getByRole('region', { name: 'Poke the Beast' }).getByText(/^In 6\d s, slow$/).waitFor();
    report.results.push({ id: 'a video that then arrives passes, named slow', status: 'pass', ms: Date.now() - started });
  } catch (e) {
    report.results.push({ id: 'past 60 s the page says it is still waiting; a video that then arrives passes, named slow', status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
  report.status = report.results.length === 3 && report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close();
  if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
  await world?.stop();
  for (const s of servers) s.closeAllConnections?.(), s.close();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
