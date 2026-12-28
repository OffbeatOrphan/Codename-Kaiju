// The whole way once: someone new to Codename: Kaiju, from the first page to a film that plays. A real browser goes
// through the first set-up (login, Connect, the nine questions of Set up your Biome, Poke the Beast), and the install
// link it ends on is what the Player then uses: a plain HTTP client that adds the add-on, asks a film's list and presses
// Pulse Hunt. The list follows the answers, its first Source is dead, and the backup that plays is the one the answers
// name: the person holds on to the color, so a 1080p one in Dolby Vision with HDR goes before a 4K one without it, which
// any other answer to the last question would have played.
// The real server runs with its fakes on loopback; the film and the names of its releases are made up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { chromium } from 'playwright';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';
import { createFakeCinemeta } from './parity/fake-cinemeta.mjs';
import { createFakeTmdb } from './parity/fake-tmdb.mjs';
import { createReleaseIndexer } from './ui-world/release-indexer.mjs';
import { assertBytes } from './parity/bytes.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = {
  id: 'INT-UI-WHOLE-WAY-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A fake Newznab indexer, and a fake Cinemeta and a fake TMDB that know the films', 'A Player: plain HTTP requests to the install link the browser was shown'],
  results: [],
};

let failed = false;
const step = async (id, fn) => {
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

const GB = 1024 ** 3;
/** The film Poke the Beast plays by itself, and the made-up one the Player asks. */
const MARIO = 'tt6718170', FILM = 'tt9900990';
const release = (tag, tags, size, film = 'The.Harbor.Beast.2024') => ({ tag, title: `${film}.${tags}-${tag.toUpperCase()}`, size: size * GB });
const POKED = release('wwpoke', '2160p.UHD.BluRay.REMUX.DV.HDR10.H.265', 50, 'The.Super.Mario.Bros.Movie.2023');
const WANTED = release('wwwanted', '2160p.UHD.BluRay.REMUX.DV.HDR10.H.265', 70); // all that was asked for, but its articles are gone
const COLOR = release('wwcolor', '1080p.BluRay.REMUX.DV.HDR10.H.265', 25);
const SHARP = release('wwsharp', '2160p.UHD.BluRay.REMUX.HDR10.H.265', 60);
const PLAIN = release('wwplain', '1080p.BluRay.x264', 10);
const DV_ONLY = release('wwdvonly', '2160p.WEB-DL.DV.H.265', 26); // its colors come out wrong without Dolby Vision
const DUB = release('wwdub', 'GERMAN.2160p.UHD.BluRay.REMUX.DV.HDR10.H.265', 75);
const CINEMA = release('wwcinema', '1080p.HDCAM.x264', 4);
const OFFERED = [CINEMA, DUB, DV_ONLY, PLAIN, SHARP, COLOR, WANTED];
const media = (tag) => Buffer.from(`synthetic whole-way bytes ${tag}`);

/** The nine questions, and what this person presses at each: the last resorts stay on Never. */
const ANSWERS = [
  ['What can your screen play?', ['4K', 'Dolby Vision']],
  ['Which languages do you watch in?', ['English', 'Original language']],
  ['How sharp should it be?', ['4K']],
  ['Where should it come from?', ['Remux']],
  ['What kind of color?', ['Dolby Vision with HDR']],
  ['What else would you like?', ['Nothing else']],
  ['Is there a limit on the file size?', ['No limit']],
  ['Should Codename: Kaiju play these if there’s nothing else?', []],
  ['If you can’t have it all, what should Codename: Kaiju hold on to?', ['Color']],
];

let world, browser;
try {
  const indexer = await createReleaseIndexer(listen);
  const cinemeta = await createFakeCinemeta(listen, JSON.parse(fs.readFileSync(`${root}/fixtures/cinemeta/movie-tt7286456.json`, 'utf8')));
  cinemeta.add(MARIO, { name: 'The Super Mario Bros. Movie', year: '2023' });
  cinemeta.add(FILM, { name: 'The Harbor Beast', year: '2024' });
  // TMDB knows the film's original language, so a copy in another one is known to be a dub. It also answers Connect's key check.
  const tmdb = await createFakeTmdb((answer) => listen((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
    const keyed = searchParams.get('api_key') === TMDB_KEY || req.headers.authorization === `Bearer ${TMDB_KEY}`;
    if (pathname !== '/3/configuration' || !keyed) return answer(req, res);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ images: {}, change_keys: [] }));
  }), JSON.parse(fs.readFileSync(`${root}/fixtures/tmdb/proof-titles.json`, 'utf8')));
  tmdb.addFilm(FILM, { like: 'tt0457430', id: 9900990, title: 'The Harbor Beast', language: 'en', released: '2024-05-17', runtime: 118 });
  // A fresh install: no login, no provider, no TMDB key, no indexer.
  world = await createUiWorld({ root, config: { healthChecks: { providers: [] }, indexers: [] }, env: { UI_WORLD_TMDB: tmdb.url },
    redirects: { 'https://v3-cinemeta.strem.io': cinemeta.url } });
  const { base, backend, news } = world;
  backend.useNews(news);
  const offer = (list) => indexer.offer(list.map((r) => ({ ...r, link: backend.addMovie(r.tag, r.title, media(r.tag), { dead: r === WANTED }) })));
  offer([POKED]);

  // The browser reaches Codename: Kaiju by a name on the network, as a viewer does: its install link is then that name's.
  const lan = `http://codename-kaiju.lan:${new URL(base).port}`;
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP codename-kaiju.lan 127.0.0.1'] });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', locale: 'en-US' })).newPage();
  page.setDefaultTimeout(10_000);
  const main = page.locator('main');
  const at = async (path, title) => {
    await main.getByRole('heading', { level: 1, name: title, exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, path);
  };
  const button = (name, within = main) => within.getByRole('button', { name, exact: true });

  await step('a new user makes a login and connects the provider, the TMDB key and an indexer', async () => {
    await page.goto(lan + '/');
    await at('/setup/login', 'Create login');
    await page.getByLabel('Username').fill('stranger');
    await page.getByLabel('Password', { exact: true }).fill('synthetic-login-password');
    await page.getByLabel('Password again', { exact: true }).fill('synthetic-login-password');
    await button('Create login').click();
    await button('I kept it, go on', page).click();
    await at('/setup/connect', 'Connect');
    const provider = page.getByRole('region', { name: /Usenet provider/ });
    await provider.getByLabel('Server address').fill(news.host);
    await provider.getByLabel('Port').fill(String(news.port));
    const tls = provider.getByRole('switch', { name: /TLS/ });
    if (await tls.getAttribute('aria-checked') === 'true') await tls.click();
    await provider.getByLabel('Username').fill('kaiju');
    await provider.getByLabel('Password').fill('kaiju');
    await provider.getByLabel(/Connections/).fill('4');
    await button('Save and test', provider).click();
    await provider.getByRole('status').getByText('Connected, 4 connections allowed').waitFor();
    const tmdb = page.getByRole('region', { name: /TMDB key/ });
    await tmdb.getByLabel('API Read Access Token').fill(TMDB_KEY);
    await button('Save and test', tmdb).click();
    await tmdb.getByRole('status').getByText('Key works').waitFor();
    const first = page.getByRole('region', { name: /First indexer/ });
    await button('Not in the list? Enter it manually', first).click();
    await first.getByLabel('Name').fill('My indexer');
    await first.getByLabel('API address').fill(indexer.url);
    await first.getByLabel('API key').fill('synthetic-indexer-key');
    await button('Add and run a test search', first).click();
    await first.getByRole('status').getByText('My indexer is added. The test search worked.').waitFor();
    await button('Next: Set up your Biome').click();
    await at('/setup/biome', 'Set up your Biome');
  });

  await step('all nine questions are answered, one at a time, with nothing picked beforehand', async () => {
    for (const [i, [asked, picks]] of ANSWERS.entries()) {
      await main.getByText(`${i} of 9 answered`, { exact: true }).waitFor();
      await main.getByRole('button', { name: asked, exact: true }).and(main.locator('[aria-expanded=true]')).waitFor();
      if (picks.length) assert.equal(await main.getByRole('group').locator('button[aria-pressed=true]').count(), 0, `nothing is picked at "${asked}"`);
      for (const pick of picks) await main.getByRole('group').getByRole('button', { name: new RegExp(`^${pick}`) }).first().click();
      await button('Next').click();
    }
    await button('Next step').click();
    await at('/setup/try', 'Poke the Beast and install');
  });

  let link;
  await step('Poke the Beast plays its film, and Finish setup ends on the Install page with the link', async () => {
    await page.getByRole('region', { name: 'Poke the Beast' }).getByRole('status').getByText(/^Codename: Kaiju played The Super Mario Bros\. Movie \(2023\)/).waitFor({ timeout: 30_000 });
    await button('Finish setup').click();
    await at('/install', 'Install');
    link = await page.getByRole('textbox', { name: 'Manifest link' }).inputValue();
    assert.match(link, new RegExp(`^${lan}/stremio/[^/]+/manifest\\.json$`));
  });

  /** The Player's requests: the network name leads to this computer, which only the browser's resolver knows. */
  const player = (url) => fetch(url.replace(lan, base));
  const list = async () => {
    const r = await player(link.replace('manifest.json', `stream/movie/${FILM}.json`));
    assert.equal(r.status, 200);
    return (await r.json()).streams;
  };
  const titleOf = (stream) => JSON.parse(Buffer.from(new URL(stream.url).searchParams.get('t'), 'base64url').toString()).title;
  const plays = async (stream, what) => {
    const r = await player(stream.url);
    assert.equal(r.status, 200, what);
    assertBytes(Buffer.from(await r.arrayBuffer()), media(COLOR.tag), what);
  };

  let streams;
  await step('the Player adds the add-on by that link, and gets the film\'s list in the order of the answers, without the dub and the cinema recording', async () => {
    const manifest = await player(link);
    assert.equal(manifest.status, 200);
    assert.ok((await manifest.json()).resources.length > 0);
    offer(OFFERED);
    streams = await list();
    assert.deepEqual(streams.slice(1).map(titleOf), [WANTED, COLOR, SHARP, PLAIN, DV_ONLY].map((r) => r.title));
  });

  await step('the first Source is dead: Pulse Hunt plays the backup that holds on to the color, and so does a press of the dead one', async () => {
    await plays(streams[0], 'Pulse Hunt');
    assert.ok([...news.state.reads, ...news.state.stats].some((id) => id.startsWith(WANTED.tag)), 'the first Source was tried');
    assert.equal(backend.handedFor(WANTED.tag), 0, 'and never handed over to play');
    await plays(streams[1], 'the dead first entry');
    for (const never of [DUB, CINEMA, SHARP]) assert.equal(backend.handedFor(never.tag), 0, `${never.title} was not needed`);
  });

  await step('the Status page names the film, the backup that played and the Biome it came through', async () => {
    await page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: /^Status/ }).click();
    await at('/status', 'Status');
    const plays = page.getByRole('region', { name: 'Recent plays' });
    await plays.getByText('The Harbor Beast (2024)').first().waitFor();
    await plays.getByText(COLOR.title).first().waitFor();
    await plays.getByText('King of the Kaiju').first().waitFor();
  });
  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  await browser?.close().catch(() => {});
  await world?.stop().catch(() => {});
  servers.forEach((s) => { s.closeAllConnections?.(); s.close(); });
}
if (report.status !== 'pass' && world) report.log = world.log().slice(-6000);
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
