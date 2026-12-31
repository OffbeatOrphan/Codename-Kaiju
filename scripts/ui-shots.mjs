#!/usr/bin/env node
// Screenshots of the settings app: every page in light and dark,
// at desktop and phone width, with axe and the overflow check beside them, to look over
// by eye. Not a pass/fail test; the browser suite (tests/integration/ui-shell.mjs) is.
//
// Usage: npm run ui:shots [-- --out <folder>] [-- <path> ...]
//   Builds nothing: run `npm run build && npm run build:ui` first. Starts the real server from a throwaway copy of
//   dist/ and ui/dist/ on its own config, with the browser suites' fakes on loopback (tests/integration/ui/world.mjs),
//   so it never touches config/ or another copy. Shots go to ui/.shots/ (gitignored) unless --out says otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const outAt = args.indexOf('--out');
const out = path.resolve(outAt >= 0 ? args.splice(outAt, 2)[1] : path.join(REPO, 'ui/.shots'));
// Create login first: it shows its form only on a fresh install, before any page below signs in. The Biome's questions
// before Install, which sets the Biome up.
const PATHS = args.length ? args : ['/setup/login', '/status', '/indexers', '/usenet', '/biomes', '/playback', '/setup/connect', '/setup/biome', '/install', '/setup/try', '/account'];
const CASES = [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark'], [1280, 'light'], [1920, 'dark']];

for (const need of ['dist/server.js', 'ui/dist/index.html']) {
  if (!fs.existsSync(path.join(REPO, need))) { console.error(`${need} is missing: run npm run build && npm run build:ui`); process.exit(2); }
}
// A throwaway root: the server keeps its config next to dist/, so it must not run from the repo.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ui-shots-'));
fs.cpSync(path.join(REPO, 'dist'), path.join(root, 'dist'), { recursive: true });
fs.cpSync(path.join(REPO, 'ui/dist'), path.join(root, 'ui/dist'), { recursive: true });
fs.cpSync(path.join(REPO, 'tests/integration/ui'), path.join(root, 'ui-world'), { recursive: true });
fs.cpSync(path.join(REPO, 'tests/integration/parity'), path.join(root, 'parity'), { recursive: true });
fs.copyFileSync(path.join(REPO, 'package.json'), path.join(root, 'package.json'));
fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
const { createUiWorld } = await import(path.join(root, 'ui-world/world.mjs'));

let world, browser;
const summary = [];
try {
  // Inside the try: when Chromium is missing, launch throws and the server and the copy still go.
  world = await createUiWorld({ root });
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP kaiju.example.net 127.0.0.1'] });
  fs.mkdirSync(out, { recursive: true });
  // A page that needs a state sets it up here: Connect needs a signed-in viewer, so its login is made the first
  // time it is shot; pages are shot one at a time in PATHS order, so Create login (first) is shot on a fresh install.
  let login = null;
  const call = (p, body) => fetch(world.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` }, body: JSON.stringify(body) }).then((r) => r.json());
  const signIn = async (page) => {
    login ??= await world.setupUser();
    await page.goto(world.base + '/status');
    await page.evaluate((t) => localStorage.setItem('auth_token', t), login.token);
  };
  // Account's password form is for a signed-in viewer; /account is shot last, after Create login.
  // The Usenet page shows the saved provider to a signed-in viewer.
  // Install shows its link (or asks for this machine's address, as at 127.0.0.1 here) once setup's parts passed: the
  // world has the provider and an indexer, so the fake TMDB key is saved and the Biome set up first.
  const withTmdb = async (page) => {
    await signIn(page);
    await call('/api/lookups/tmdb', { key: 'synthetic-tmdb-key' }); // the world's fake TMDB key (ui/world.mjs TMDB_KEY)
  };
  const withBiome = async (page) => {
    await withTmdb(page);
    await world.setUpBiome(login);
  };
  const before = { '/setup/connect': signIn, '/biomes': signIn, '/account': signIn, '/usenet': signIn, '/setup/biome': signIn, '/setup/try': signIn, '/install': withBiome, '/indexers': signIn, '/playback': signIn };
  // A page's extra states, each shot after the page itself as `<page>-<state>-<theme>-<width>`.
  // Indexers: a second indexer that refuses its key (the world's key-checking indexer), added once.
  let refusing = false, restingUrl = null;
  // Biomes: the ones its `added` state adds, once, and a temporary answered Biome deleted before each base shot.
  let biomesAdded = false;
  let editBiomeKey = null;
  const biomesBefore = async (page) => {
    await signIn(page);
    if (editBiomeKey) {
      await fetch(world.base + '/api/profiles/' + editBiomeKey, { method: 'DELETE', headers: { Authorization: `Bearer ${login.token}` } });
      editBiomeKey = null;
    }
  };
  before['/biomes'] = biomesBefore;
  // A newer Version is out: the Kaiju Version Helper's file, there only while the page loads, so no other shot has it.
  const newVersion = async (page) => {
    const file = path.join(root, 'config/newest-version.json');
    fs.writeFileSync(file, JSON.stringify({ version: '9.0.0', lookedAt: new Date().toISOString(), place: 'https://releases.invalid/list', notes: [
      '## Codename: Kaiju 9.0.0', '', 'Made-up notes for the shots.', '', '### What you need', '', '- A made-up computer', '', '### Install', '', 'A made-up line.', '', '### What is in it', '', '- **Faster lists:** a slow indexer no longer holds up the others.',
      '- **Playback:** a film that stopped halfway now goes on with the next Source.', '', '<details><summary>Every pull request in this Version (2)</summary>', '',
      '- #1 A made-up change', '- #2 Another made-up change', '', '</details>'].join('\n') }));
    await page.reload();
    await page.getByRole('region', { name: 'New Version' }).waitFor();
    fs.rmSync(file);
    await page.waitForLoadState('networkidle');
  };
  /** The Kaiju Version Helper cannot be repaired, from the page's next load. */
  const brokenHelper = (page) => {
    const url = 'https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download/v0.2.1/codename_kaiju.py';
    return page.route('**/api/helper', (r) => r.fulfill({ json: {
      line: `python3 -I -c "import urllib.request; urllib.request.urlretrieve('${url}', 'codename_kaiju.py')" && sudo python3 -I codename_kaiju.py repair v0.2.1` } }));
  };
  /** The line and the repair panel on one page; the next load has neither. */
  const both = async (page) => {
    await brokenHelper(page);
    await newVersion(page);
    await page.getByLabel('Repair line').waitFor();
    await page.unroute('**/api/helper');
  };
  const whatChanged = async (page) => {
    await page.getByRole('region', { name: 'New Version' }).getByRole('button', { name: 'What changed' }).click();
    await page.getByRole('dialog').waitFor();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1'); // its fade-in
  };
  /**
   * An update's states, in the words src/setup/updating.ts gives: `running` is Codename: Kaiju's number,
   * `answer` what /api/version says besides. Each stays until the next one, as a page with an update under way keeps asking.
   */
  const PASTE = `python3 -I -c "import urllib.request; urllib.request.urlretrieve('https://github.com/OffbeatOrphan/Codename-Kaiju/releases/download/v0.2.1/codename_kaiju.py', 'codename_kaiju.py')" && sudo python3 -I codename_kaiju.py repair v0.2.1`;
  const LOOKED = '2026-12-06T20:40:00Z';
  const newer = { version: '0.1.2', notes: 'Made-up notes.', line: true };
  const updateSays = (running, answer, then = async () => {}) => async (page) => {
    await page.unrouteAll();
    await page.route('**/health', (r) => r.fulfill({ json: { version: running } }));
    await page.route('**/api/version', (r) => r.fulfill({ json: { newest: null, before: null, update: null, last: null, running, ...answer } }));
    await page.route('**/api/helper', (r) => r.fulfill({ json: { line: answer.helperLine ?? null } }));
    await page.reload();
    await page.getByText(`Codename: Kaiju runs ${running}`).or(page.getByRole('region', { name: 'Update', exact: true })).first().waitFor();
    await page.waitForLoadState('networkidle');
    await then(page);
  };
  const working = (words) => ({ update: { phase: 'working', words, repairLine: PASTE } });
  const ended = (ok, words, failed = '', retry) => ({ update: { phase: 'done', ok, words, failed, retry }, last: { at: '2026-12-06T20:40:00Z', ok, words, failed } });
  const playingDialog = (button, call) => async (page) => {
    await page.route(`**/api/version/${call}`, (r) => r.fulfill({ status: 409, json: { playing: true, message: 'A video is playing.' } }));
    await page.getByRole('button', { name: button }).first().click();
    await page.getByRole('dialog').waitFor();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1'); // its fade-in
  };
  // What failed, in the helper's own sentences (installer/codename_kaiju.py): the words of Docker in them are up to 500 letters.
  const NO_LOGIN = 'Codename: Kaiju 0.1.2 could not log in to the Usenet provider: 481 Authentication failed. Codename: Kaiju 0.1.1 works again.';
  const DOCKER = `Error response from daemon: failed to resolve reference "ghcr.io/offbeatorphan/codename-kaiju@sha256:${'4f1c9a7e'.repeat(8)}": failed to do request: Head "https://ghcr.io/v2/offbeatorphan/codename-kaiju/manifests/sha256:${'4f1c9a7e'.repeat(8)}": dial tcp: lookup ghcr.io on 127.0.0.53:53: read udp 127.0.0.1:41822->127.0.0.53:53: i/o timeout; `.repeat(2).slice(0, 500);
  const updateStates = {
    'update-asks-playing': updateSays('0.1.1', { newest: newer }, playingDialog('Update now', 'update')),
    'update-not-started': updateSays('0.1.1', { newest: newer }, async (page) => {
      await page.route('**/api/version/update', (r) => r.fulfill({ status: 500, json: { message: "Not started: Codename: Kaiju couldn't write in its settings folder. Check that the computer's disk is not full, then try again." } }));
      await page.getByRole('region', { name: 'New Version' }).getByRole('button', { name: 'Update now' }).click();
      await page.getByText('Not started').waitFor();
    }),
    'update-working': updateSays('0.1.1', { newest: newer, ...working('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.') }),
    'update-going-back': updateSays('0.1.1', { newest: newer, ...working("The update to 0.1.2 didn't work. Going back to 0.1.1: Codename: Kaiju will be back in about a minute.") }),
    'update-once-more': updateSays('0.1.1', { newest: newer, ...working("The first try didn't work. Updating to 0.1.2 once more: this can take a few minutes.") }),
    'update-fresh-helper': updateSays('0.1.1', { newest: newer, ...working('The updater did not answer, so Codename: Kaiju fetched a fresh one. Updating to 0.1.2: this can take a few minutes.') }),
    'update-second-try-asks': updateSays('0.1.1', { newest: newer, update: { phase: 'asks', words: "The first try to update to 0.1.2 didn't work. A video is playing; it will stop for about a minute. Update anyway?",
      note: 'Without an answer, the update starts by itself once no video has played for 2 minutes, up to an hour after your click.' } }),
    'update-worked': updateSays('0.1.2', { before: '0.1.1', ...ended(true, 'Codename: Kaiju was updated to 0.1.2. Your settings are kept.') }),
    'update-went-back': updateSays('0.1.1', { newest: { ...newer, line: false }, ...ended(false, "The update to 0.1.2 didn't work, so Codename: Kaiju went back to 0.1.1. Your settings are kept.", NO_LOGIN, { what: 'update', to: '0.1.2' }) }),
    'update-went-back-long': updateSays('0.1.1', { newest: { ...newer, line: false }, ...ended(false, "The update to 0.1.2 didn't work, so Codename: Kaiju went back to 0.1.1. Your settings are kept.", `Codename: Kaiju 0.1.2 did not start: ${DOCKER} Codename: Kaiju 0.1.1 works again.`, { what: 'update', to: '0.1.2' }) }),
    'update-nothing-changed': updateSays('0.1.1', { newest: newer, ...ended(false, "The update to 0.1.2 didn't work. Nothing was changed.", 'Downloading Codename: Kaiju 0.1.2 took more than 30 minutes.', { what: 'update', to: '0.1.2' }) }),
    'update-nothing-changed-long': updateSays('0.1.1', { newest: newer, ...ended(false, "The update to 0.1.2 didn't work. Nothing was changed.", `Codename: Kaiju 0.1.2 could not be downloaded: ${DOCKER}`, { what: 'update', to: '0.1.2' }) }),
    'update-no-answer': updateSays('0.1.1', { newest: newer, helperLine: PASTE, ...ended(false, "The update to 0.1.2 didn't work. Nothing was changed.", 'The updater on the computer did not answer.', { what: 'update', to: '0.1.2' }) }),
    'update-not-back': updateSays('0.1.1', { newest: newer, ...working('Updating to 0.1.2: Codename: Kaiju will be back in about a minute.') }, async (page) => {
      await page.evaluate(() => { const now = performance.now.bind(performance); performance.now = () => now() + 16 * 60_000; });
      await page.route('**/api/version', (r) => r.abort());
      await page.getByRole('region', { name: 'Codename: Kaiju is not back' }).waitFor();
    }),
    'go-back': updateSays('0.1.2', { before: '0.1.1', last: ended(true, 'Codename: Kaiju was updated to 0.1.2. Your settings are kept.').last }),
    'go-back-asks-playing': updateSays('0.1.2', { before: '0.1.1' }, playingDialog('Go back to 0.1.1', 'go-back')),
    'go-back-working': updateSays('0.1.2', { before: '0.1.1', ...working('Going back to 0.1.1: Codename: Kaiju will be back in about a minute.') }),
    'go-back-worked': updateSays('0.1.1', { newest: { ...newer, line: false }, ...ended(true, 'Codename: Kaiju went back to 0.1.1, with the settings from before the update to 0.1.2.') }),
    'go-back-failed': updateSays('0.1.2', { before: '0.1.1', ...ended(false, "Going back to 0.1.1 didn't work. Codename: Kaiju still runs 0.1.2, with your settings.", 'Codename: Kaiju 0.1.1 did not answer. Codename: Kaiju 0.1.2 works again.', { what: 'go-back', to: '0.1.1' }) }),
    // Check now, in the states src/setup/lookNow.ts gives.
    'check-now': updateSays('0.1.1', { look: { lookedAt: LOOKED } }),
    'check-now-looking': updateSays('0.1.1', { look: { lookedAt: LOOKED, state: 'looking' } }),
    'check-now-newer': updateSays('0.1.1', { newest: newer, look: { lookedAt: LOOKED, state: 'newer', version: '0.1.2' } }),
    'check-now-none': updateSays('0.1.1', { before: '0.1.0', look: { lookedAt: LOOKED, state: 'none' } }),
    'check-now-failed': updateSays('0.1.1', { look: { lookedAt: LOOKED, state: 'failed' } }),
    'check-now-no-answer': updateSays('0.1.1', { look: { lookedAt: LOOKED, state: 'no answer' } }),
    'go-back-repair-first': updateSays('0.1.2', { before: '0.1.1', helperLine: PASTE }),
  };
  // Two Device profiles' links, the second's player still at an old address.
  const twoProfiles = { url: 'http://192.168.1.20:1337/stremio/synthetic-default-key/manifest.json', address: 'http://192.168.1.20:1337', from: 'helper',
    profiles: [
      { key: 'synthetic-default-key', name: 'King of the Kaiju', default: true, url: 'http://192.168.1.20:1337/stremio/synthetic-default-key/manifest.json' },
      { key: 'synthetic-tv-key', name: "Mom's TV", default: false, url: 'http://192.168.1.20:1337/stremio/synthetic-tv-key/manifest.json', tvAddress: 'http://192.168.1.31:1337' },
    ] };
  const CACHES = { video: { bytes: 2_254_857_830 }, search: { titles: 214, searches: 1068 }, nzb: { files: 312, bytes: 121_634_816 }, sources: { healthy: 41, dead: 9 } };
  const states = {
    // The name check switched off: its save answered here, so the server keeps the default for the next shot.
    '/playback': {
      'names-at-play': async (page) => {
        await page.route('**/api/settings', (r) => r.fulfill({ json: { play: { whenToResolve: 'on-results', oddNamesLookedUp: 'at-play' }, headStartDownloads: 3 } }));
        const sw = page.getByRole('switch', { name: 'Check Source names before showing the list' });
        await sw.click();
        await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
        // Drawn off before the shot: its state gone and its transitions (the track's colour, the thumb) finished.
        await page.waitForFunction((el) => el.getAttribute('aria-checked') === 'false' && !el.hasAttribute('data-checked')
          && el.getAnimations({ subtree: true }).every((a) => a.playState === 'finished'), await sw.elementHandle());
      },
      // A clicked entry that fails set to Stop (its save answered here too), and a number of seconds that is refused.
      'clicked-stop': async (page) => {
        await page.route('**/api/settings', (r) => r.fulfill({ json: { play: { whenToResolve: 'on-results', oddNamesLookedUp: 'before-list', clickedFails: 'stop', slowClickSeconds: 5 }, headStartDownloads: 3 } }));
        await page.reload(); // the state before this one said Saved too
        await page.getByRole('radio', { name: /^Stop/ }).click();
        await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
        await page.evaluate(() => window.scrollTo(0, 0));
      },
      'slow-seconds-refused': async (page) => {
        await page.reload(); // Pulse Hunt takes over again: the state before this one saved nothing on the server
        const clicking = page.getByRole('region', { name: 'Clicking a list entry' });
        await clicking.getByRole('spinbutton').fill('70');
        await clicking.getByRole('button', { name: 'Save' }).click();
        await clicking.getByText('Must be a whole number from 0 to 50.').waitFor();
        await page.evaluate(() => window.scrollTo(0, 0));
      },
      // The entry style's other two previews, picked as a draft.
      compact: async (page) => {
        await page.getByRole('radio', { name: /^Compact/ }).check();
        await page.getByText('Unsaved changes').waitFor();
        await page.evaluate(() => window.scrollTo(0, 0)); // the click scrolled; a full-page shot draws sticky parts where they are
      },
      'release-name': async (page) => {
        await page.getByRole('radio', { name: /^Release name/ }).check();
        await page.getByText('Unsaved changes').waitFor();
        await page.evaluate(() => window.scrollTo(0, 0)); // the click scrolled; a full-page shot draws sticky parts where they are
      },
    },
    '/status': { 'new-version': async (page) => { await signIn(page); await newVersion(page); }, // signed out, there is no line
      'what-changed': whatChanged,
      'new-version-and-repair': both,
      'not-now-fails': async (page) => {
        await newVersion(page);
        await page.route('**/api/version/not-now', (r) => r.fulfill({ status: 500, json: { message: "Not saved: Codename: Kaiju couldn't write its settings." } }));
        await page.getByRole('button', { name: 'Not now' }).click();
        await page.getByText('Not saved').waitFor();
      },
      // Plays through two Device profiles, labelled with each, and the second profile's link moved.
      profiles: async (page) => {
        await signIn(page);
        await page.route('**/api/install/link', (r) => r.fulfill({ json: twoProfiles }));
        await page.route('**/api/status', async (r) => {
          const json = await (await r.fetch()).json();
          const at = new Date(Date.now() - 5 * 60_000).toISOString();
          json.plays = [
            { at, title: 'A Synthetic Film (2026)', result: 'played', seconds: 4.2, release: 'A.Synthetic.Film.2026.1080p.WEB-DL', indexer: 'Fake indexer', failedSources: 0, profile: "Mom's TV" },
            { at, title: 'A Synthetic Show, S01E02', result: 'played', seconds: 6.8, release: 'A.Synthetic.Show.S01E02.2160p.WEB-DL', indexer: 'Fake indexer', failedSources: 1, profile: 'King of the Kaiju' },
          ];
          await r.fulfill({ json });
        });
        await page.reload();
        await page.getByText('A Synthetic Show, S01E02').waitFor();
      },
      // The caches with something in each, made up; then one just cleared.
      caches: async (page) => {
        await signIn(page);
        await page.unrouteAll();
        await page.route('**/api/status/caches', (r) => r.fulfill({ json: CACHES }));
        await page.reload();
        await page.getByText('214 titles, 1,068 searches').waitFor();
        await page.waitForLoadState('networkidle');
      },
      'cache-cleared': async (page) => {
        await page.route('**/api/status/clear-cache', (r) => r.fulfill({ json: { message: 'Cleared 312 NZB files.', caches: { ...CACHES, nzb: { files: 0, bytes: 0 } } } }));
        await page.getByRole('button', { name: 'Clear NZB file cache' }).click();
        await page.getByText('Cleared 312 NZB files.').waitFor();
      },
      'cache-not-cleared': async (page) => {
        await page.route('**/api/status/clear-cache', (r) => r.fulfill({ status: 500, json: { error: 'the Yamata Reactor could not clear its cache: the Yamata Reactor is not running' } }));
        await page.getByRole('button', { name: 'Clear all caches' }).click();
        await page.getByText(/^Not cleared/).waitFor();
        await page.unrouteAll();
      },
      // Clear history asking first, over the page with plays.
      'clear-history': async (page) => {
        await signIn(page);
        await page.route('**/api/status', async (r) => {
          const json = await (await r.fetch()).json();
          json.plays = [{ at: new Date(Date.now() - 5 * 60_000).toISOString(), title: 'A Synthetic Film (2026)', result: 'played', seconds: 4.2, release: 'A.Synthetic.Film.2026.1080p.WEB-DL', indexer: 'Fake indexer', failedSources: 0 }];
          await r.fulfill({ json });
        });
        await page.reload();
        await page.getByRole('button', { name: 'Clear history' }).click();
        await page.getByRole('dialog', { name: 'Clear the play history?' }).waitFor();
      },
      survey: async (page) => {
        await signIn(page);
        await page.unrouteAll();
        await page.route('**/api/config', async (r) => {
          const json = await (await r.fetch()).json();
          await r.fulfill({ json: { ...json, survey: true } });
        });
        await page.reload();
        await page.getByText('Survey is on: nothing plays or downloads.').waitFor();
        await page.waitForLoadState('networkidle');
      } },
    '/setup/connect': { 'new-version': newVersion },
    // The login: the recovery key after a change, "Forgot your login?" signed out, and the login an older copy still needs.
    '/account': {
      'new-key': async (page) => {
        const form = page.locator('form[data-search-target="password"]');
        await form.getByLabel('Current password', { exact: true }).fill(login.password);
        await form.getByRole('button', { name: 'Save login' }).click();
        await page.getByLabel('Recovery key', { exact: true }).waitFor();
        login.token = await page.evaluate(() => localStorage.getItem('auth_token'));
      },
      'new-version': newVersion,
      'new-version-and-repair': both,
      'after-not-now': async (page) => {
        await page.route('**/api/version', (r) => r.fulfill({ json: { newest: { version: '9.0.0', notes: 'Made-up notes.', line: false } } }));
        await page.reload();
        await page.getByText('Codename: Kaiju 9.0.0 is out').waitFor();
        await page.waitForLoadState('networkidle');
        await page.unroute('**/api/version');
      },
      ...updateStates,
      forgot: async (page) => {
        await page.unrouteAll();
        await page.evaluate(() => localStorage.removeItem('auth_token'));
        await page.reload();
        await page.getByRole('button', { name: 'Forgot your login?' }).click();
        await page.getByRole('dialog').waitFor();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1'); // its fade-in
      },
      'forgot-wait': async (page) => {
        await page.route('**/api/auth/recovery', (r) => r.fulfill({ status: 429, json: { error: 'Too many wrong tries.', wait: 60, field: 'proof' } }));
        await page.getByRole('dialog').getByLabel('Recovery key', { exact: true }).fill('ABCDE-FGHJK-MNPQR-STUVW-XYZ23');
        await page.getByRole('button', { name: 'Check' }).click();
        await page.getByText('Too many wrong tries', { exact: false }).waitFor();
      },
      // The sign-in: a wrong password that starts a wait, then the reminder of a short one, on a page and on Account.
      'sign-in-wait': async (page) => {
        await page.unrouteAll();
        await page.route('**/api/auth/login', (r) => r.fulfill({ status: 401, json: { error: 'Invalid username or password', wait: 60 } }));
        await page.reload();
        await page.getByLabel('Username').fill('viewer');
        await page.getByLabel('Password', { exact: true }).fill('wrong');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await page.getByText('Check both', { exact: false }).waitFor();
      },
      'short-password-line': async (page) => {
        await page.unrouteAll();
        const status = { status: 'authenticated', username: 'viewer', manifests: [], shortPassword: true };
        await page.goto(world.base + '/playback');
        await page.getByLabel('Username').waitFor(); // signed out, before the answers below say otherwise
        await page.route('**/api/auth/login', (r) => r.fulfill({ json: { token: login.token, shortPassword: true } }));
        await page.route('**/api/auth/status', (r) => r.fulfill({ json: status }));
        await page.getByLabel('Username').fill('viewer');
        await page.getByLabel('Password', { exact: true }).fill('four');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await page.getByRole('region', { name: 'Your password' }).waitFor();
        await page.waitForLoadState('networkidle');
      },
      'short-password': async (page) => {
        await page.getByRole('link', { name: 'Choose a longer one' }).click();
        await page.getByText('It still works', { exact: false }).waitFor();
        await page.waitForLoadState('networkidle');
      },
      'login-needed': async (page) => {
        await page.unrouteAll();
        await page.route('**/api/auth/status', (r) => r.fulfill({ json: { status: 'login_needed' } }));
        await page.reload();
        await page.locator('main h1').filter({ hasText: 'Create a login' }).waitFor();
        await page.evaluate(() => document.fonts.ready);
      },
      'login-needed-errors': async (page) => {
        await page.getByRole('button', { name: 'Create login' }).click();
        await page.getByText('Choose a username.', { exact: true }).waitFor();
      },
      'login-needed-key': async (page) => {
        await page.route('**/api/auth/setup', (r) => r.fulfill({ json: { token: 'made-up', recoveryKey: 'ABCDE-FGHJK-MNPQR-STUVW-XYZ23' } }));
        await page.getByLabel('Username').fill('viewer');
        for (const label of ['Password', 'Password again']) await page.getByLabel(label, { exact: true }).fill('synthetic-password');
        await page.getByRole('button', { name: 'Create login' }).click();
        await page.getByLabel('Recovery key', { exact: true }).waitFor();
      },
      // Two approved addresses, one just removed (its Undo).
      'web-addresses': async (page) => {
        for (const address of ['kaiju.example.org', 'laptop:8080']) await call('/api/addresses', { address });
        await page.unrouteAll();
        await page.evaluate((t) => localStorage.setItem('auth_token', t), login.token);
        await page.reload();
        await page.getByRole('button', { name: 'Remove laptop:8080' }).click();
        await page.getByText('Removed laptop:8080.').waitFor();
      },
      // The page at an address that is not approved, then the same on an installed computer (the helper's address known).
      'not-approved': async (page) => {
        await page.goto(`http://kaiju.example.net:${new URL(world.base).port}/account`);
      },
      'not-approved-installed': async (page) => {
        const file = path.join(root, 'config/helper.json');
        fs.writeFileSync(file, JSON.stringify({ address: '192.168.1.20', port: 1337 }));
        await page.reload();
        fs.rmSync(file);
      },
    },
    // Install with no address to tell (a container opened at localhost, no BASE_URL): the page asks for it.
    '/install': {
      // Two Device profiles, the second's player still at an old address (its row warns).
      profiles: async (page) => {
        await page.route('**/api/install/link', (r) => r.fulfill({ json: twoProfiles }));
        await page.reload();
        await page.getByText("the Mom's TV link no longer reaches", { exact: false }).waitFor();
      },
      // "New link" on the second profile: the warning that comes first, naming it; then the new link shown at once.
      'new-link-asks': async (page) => {
        await page.route('**/api/install/link', (r) => r.fulfill({ json: twoProfiles }));
        await page.reload();
        await page.getByRole('button', { name: "New link for Mom's TV" }).click();
        await page.getByRole('dialog').waitFor();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1'); // its fade-in
      },
      // The same, with Codename: Kaiju stopped meanwhile: what the dialog says when there is no answer.
      'new-link-no-answer': async (page) => {
        await page.unrouteAll();
        await page.route('**/api/install/link', (r) => r.fulfill({ json: twoProfiles }));
        await page.route('**/api/profiles/*/new-link', (r) => r.abort());
        await page.reload();
        await page.getByRole('button', { name: "New link for Mom's TV" }).click();
        await page.getByRole('button', { name: "Make a new link for Mom's TV" }).click();
        await page.getByText("Codename: Kaiju didn't answer.", { exact: false }).waitFor();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1');
      },
      'new-link-made': async (page) => {
        const renewed = { ...twoProfiles, profiles: twoProfiles.profiles.map((p) => p.key === 'synthetic-tv-key'
          ? { key: 'synthetic-new-key', name: p.name, default: false, url: 'http://192.168.1.20:1337/stremio/synthetic-new-key/manifest.json' } : p) };
        await page.unrouteAll();
        let done = false;
        await page.route('**/api/install/link', (r) => r.fulfill({ json: done ? renewed : twoProfiles }));
        await page.route('**/api/profiles/synthetic-tv-key/new-link', (r) => { done = true; return r.fulfill({ json: { key: 'synthetic-new-key', name: "Mom's TV" } }); });
        await page.reload();
        await page.getByRole('button', { name: "New link for Mom's TV" }).click();
        await page.getByRole('button', { name: "Make a new link for Mom's TV" }).click();
        await page.getByText('New link made.').waitFor();
        await page.waitForLoadState('networkidle');
      },
      'address-box': async (page) => {
        await page.route('**/api/install/link', (r) => r.fulfill({ json: { url: null, askAddress: true,
          why: "Codename: Kaiju runs in a container, so it can't see this computer's address on your network. Type the address below (for example http://192.168.1.20:1337), or open these settings from it." } }));
        await page.reload();
        await page.getByLabel("This computer's address", { exact: true }).waitFor();
      },
    },
    // The line to paste when the Kaiju Version Helper cannot be repaired, which every page shows.
    '/usenet': {
      'helper-broken': async (page) => {
        await brokenHelper(page);
        await page.reload();
        await page.getByLabel('Repair line').waitFor();
      },
      'copy-fails': async (page) => {
        await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('no clipboard')) } }));
        await page.getByRole('button', { name: 'Copy line' }).click();
        await page.getByText('Selected: press Ctrl+C').waitFor();
      },
    },
    '/indexers': {
      failing: async (page) => {
        if (!refusing) {
          refusing = true;
          await fetch(world.base + '/api/indexers', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
            body: JSON.stringify({ name: 'Digital Carnage Usenet Indexer Community Edition', url: world.keyedIndexer.url + '/api', apiKey: 'synthetic-wrong-key' }) });
        }
        await page.reload();
        await page.getByRole('button', { name: /Update API key/ }).waitFor();
      },
      // One that asked to be left alone, beside the one whose key is refused.
      resting: async (page) => {
        if (!restingUrl) {
          restingUrl = await world.restingIndexer();
          await call('/api/indexers', { name: 'Quiet Harbour', url: restingUrl, apiKey: 'synthetic-resting-key' });
          await call('/api/indexers/Quiet%20Harbour/try', {});
        }
        await page.reload();
        await page.getByText('Resting', { exact: true }).waitFor();
      },
      // The same three in an order: one Main, two backups, the last just chosen.
      backups: async (page) => {
        const long = 'Digital Carnage Usenet Indexer Community Edition';
        await call('/api/indexers/Quiet%20Harbour/backup', { place: 1 });
        await call(`/api/indexers/${encodeURIComponent(long)}/backup`, { place: 0 });
        await page.reload();
        await page.getByLabel(`Use as (${long})`).selectOption('Backup 2');
        await page.getByText('Saved', { exact: true }).waitFor();
      },
      edit: async (page) => {
        await page.getByRole('button', { name: /Update API key/ }).click();
        await page.getByRole('dialog').waitFor();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1'); // its fade-in
      },
      // Edit's Rate limits, open: some set, then a number refused.
      'rate-limits': async (page) => {
        const name = 'Digital Carnage Usenet Indexer Community Edition';
        await call(`/api/indexers/${encodeURIComponent(name)}/limits`, { rateLimits: { burst: 5, perMinute: 25, searchesPerDay: 1000 } });
        await page.reload();
        await page.getByRole('button', { name: /Update API key/ }).click();
        await page.getByRole('button', { name: /^Rate limits/ }).click();
        await page.getByLabel('Downloads before a press').scrollIntoViewIfNeeded();
        await page.waitForFunction(() => getComputedStyle(document.querySelector('[role=dialog]')).opacity === '1'); // its fade-in
      },
      'rate-limits-refused': async (page) => {
        await page.getByLabel('Requests per minute').fill('2.5');
        await page.getByRole('button', { name: 'Save rate limits' }).click();
        await page.getByText('Not saved').waitFor();
      },
      survey: async (page) => {
        await page.unrouteAll();
        await page.route('**/api/config', async (r) => {
          const json = await (await r.fetch()).json();
          await r.fulfill({ json: { ...json, survey: true } });
        });
        await page.reload();
        const sw = page.getByRole('switch', { name: 'Survey' });
        await sw.waitFor();
        await page.waitForFunction((el) => el.getAttribute('aria-checked') === 'true', await sw.elementHandle());
        await page.waitForLoadState('networkidle');
      },
    },
    // Biomes: two added (once), one with a long name and a note.
    '/biomes': { added: async (page) => {
      if (!biomesAdded) {
        biomesAdded = true;
        await call('/api/profiles', { name: "Mom's TV" });
        const long = await call('/api/profiles', { name: 'The bedroom projector by the window' });
        await fetch(world.base + '/api/profiles/' + long.key, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` }, body: JSON.stringify({ note: 'Only 720p plays smoothly on it.' }) });
      }
      await page.reload();
      await page.getByRole('link', { name: "Mom's TV", exact: true }).waitFor();
    },
    add: async (page) => {
      await page.getByRole('button', { name: 'Add a Biome' }).click();
      await page.waitForFunction(() => document.querySelector('[role=dialog] input')?.value);
    },
    details: async (page) => {
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Details of The bedroom projector by the window' }).click();
      await page.getByRole('dialog').getByText('Created').waitFor();
    },
    delete: async (page) => {
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: "Delete Mom's TV" }).click();
      await page.getByRole('dialog').waitFor();
    },
    'add-questions': async (page) => {
      await page.goto(world.base + '/biomes/new?name=Bedroom');
      await page.locator('main h1').filter({ hasText: 'Set up Bedroom' }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForLoadState('networkidle');
    },
    'add-sharpness-filtered': async (page) => {
      const pick = (name) => page.locator('main').getByRole('group').getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
      await pick('1080p');
      await pick('HDR');
      await page.locator('main').getByRole('button', { name: 'Next', exact: true }).click();
      await pick('English');
      await pick('Original language');
      await page.locator('main').getByRole('button', { name: 'Next', exact: true }).click();
      await page.locator('main h2 button[aria-expanded=true]').filter({ hasText: 'How sharp should it be?' }).waitFor();
    },
    'add-color-filtered': async (page) => {
      const pick = (name) => page.locator('main').getByRole('group').getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
      await pick('1080p');
      await page.locator('main').getByRole('button', { name: 'Next', exact: true }).click();
      await pick('Remux');
      await page.locator('main').getByRole('button', { name: 'Next', exact: true }).click();
      await page.locator('main h2 button[aria-expanded=true]').filter({ hasText: 'What kind of color?' }).waitFor();
    },
    'edit-questions': async (page) => {
      const created = await call('/api/profiles', { name: 'Bedroom Edit' });
      editBiomeKey = created.key;
      await fetch(world.base + `/api/profiles/${editBiomeKey}/picks`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
        body: JSON.stringify({
          picks: {
            screenSharpness: '4k', screenColor: 'dv',
            languages: [['en']], foreign: 'original', dubs: false,
            sharpness: [['4k'], ['1080p']], source: [['remux']], service: [],
            color: [['dvHdr'], ['hdr']], extras: [], maxGbPerHour: null,
            lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false },
            holdOn: 'sharpness',
          },
        }),
      });
      await page.goto(world.base + `/biomes/${editBiomeKey}`);
      await page.locator('main h1').filter({ hasText: 'Bedroom Edit' }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForLoadState('networkidle');
    },
    'edit-warning': async (page) => {
      await page.locator('main h2 button').filter({ has: page.locator('.font-semibold').getByText('Your screen', { exact: true }) }).click();
      const pick = (name) => page.locator('main').getByRole('group').getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
      await pick('720p');
      await pick('Normal color');
      await page.locator('main').getByText('Removed 4K and 1080p from Sharpness', { exact: false }).waitFor();
    },
    'edit-filtered': async (page) => {
      await page.locator('main').getByRole('button', { name: 'Done', exact: true }).click();
      await page.locator('main h2 button').filter({ has: page.locator('.font-semibold').getByText('Sharpness', { exact: true }) }).click();
      await page.locator('main h2 button[aria-expanded=true]').filter({ hasText: 'How sharp should it be?' }).waitFor();
    } },
  };
  for (const p of PATHS) {
    for (const [width, colorScheme] of CASES) {
      const ctx = await browser.newContext({ viewport: { width, height: width > 600 ? 900 : 844 }, colorScheme, reducedMotion: 'reduce' });
      const page = await ctx.newPage();
      await before[p]?.(page);
      await page.goto(world.base + p);
      await page.locator('main h1').waitFor();
      await page.evaluate(() => document.fonts.ready);
      await page.waitForLoadState('networkidle');
      const shoot = async (name) => {
        await page.screenshot({ path: path.join(out, name + '.png'), fullPage: true });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
        const contentX = await page.evaluate(() => document.querySelector('main')?.getBoundingClientRect().x);
        const axe = (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id} (${v.nodes.length})`);
        summary.push({ shot: name, contentX, overflow, axe });
      };
      const base = p.slice(1).replace(/\//g, '-');
      await shoot(`${base}-${colorScheme}-${width}`);
      for (const [state, set] of Object.entries(states[p] ?? {})) {
        await set(page);
        await shoot(`${base}-${state}-${colorScheme}-${width}`);
      }
      await ctx.close();
    }
  }
} finally {
  await browser?.close();
  await world?.stop();
  fs.rmSync(root, { recursive: true, force: true });
}
fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
const bad = summary.filter((s) => s.overflow || s.axe.length);
console.log(`${summary.length} shots in ${out}; ${bad.length ? 'problems: ' + bad.map((s) => `${s.shot} ${s.overflow ? 'overflow ' : ''}${s.axe.join(' ')}`).join('; ') : 'no overflow, no axe violations'}`);
const xs = {};
for (const s of summary) (xs[s.shot.split('-').at(-1)] ??= new Set()).add(s.contentX);
console.log('content x per width: ' + Object.entries(xs).map(([w, x]) => `${w} → ${[...x].join(', ')}`).join('; '));
