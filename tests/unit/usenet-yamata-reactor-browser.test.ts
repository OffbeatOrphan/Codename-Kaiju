// Real browser test for the Usenet page (and Status backend wording) with the Yamata Reactor active.
// Starts the real server (src/server.ts) serving the built UI (ui/dist) with no BACKEND_ID (the default Backend) and a
// controllable stand-in Reactor program (KAIJU_REACTOR_BIN), then drives headless Chromium with Playwright and axe-core.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/usenet-yamata-reactor-browser.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { REPO_ROOT } from './redirect-config.ts';

const REACTOR_PROGRAM = `#!${process.execPath}
const fs = require('node:fs'), http = require('node:http');
const note = (what, body) => fs.appendFileSync(process.env.STANDIN_NOTES, JSON.stringify({ what, body }) + '\\n');
const readState = () => JSON.parse(fs.readFileSync(process.env.STANDIN_STATE, 'utf8'));
http.createServer((req, res) => {
  let text = '';
  req.on('data', d => { text += d; }).on('end', () => {
    const body = text ? JSON.parse(text) : undefined;
    if (req.url === '/v1/notices') return res.writeHead(200).flushHeaders();
    note(req.url, body);
    const st = readState();
    if (req.url === '/v1/config') {
      const conns = body?.providers?.[0]?.connections ?? 20;
      return res.writeHead(200).end(JSON.stringify({ providers: body?.providers?.length ?? 0, connections: conns }));
    }
    if (req.url === '/v1/health') {
      const pool = { plan: 20, playback: 12, open: 8, busy: 2, ...(st.loginError ? { login_error: st.loginError } : {}) };
      return res.writeHead(200).end(JSON.stringify({ configured: true, pool, providers: [], playing: st.playing === true, copies: st.playing ? 1 : 0 }));
    }
    if (req.url === '/v1/live') {
      return res.writeHead(200).end(JSON.stringify({ plan: 20, copies: st.playing ? [{ playing: true }] : [] }));
    }
    if (req.url === '/v1/login-test') {
      const ok = body?.password === st.acceptedPassword;
      return res.writeHead(200).end(JSON.stringify(ok ? { ok: true, message: 'ok' } : { ok: false, code: 481, message: '481 Authentication failed' }));
    }
    if (req.url === '/v1/cache/clear') {
      return res.writeHead(200).end(JSON.stringify({ scope: body?.scope ?? 'all', freedBytes: 1048576 }));
    }
    res.writeHead(404).end(JSON.stringify({ error: 'not found' }));
  });
}).listen(process.argv[process.argv.indexOf('-socket') + 1], () => { note('started'); console.log('ready'); });
process.stdin.resume().on('end', () => { note('stdin closed'); process.exit(0); });
`;

const OFFLINE_HOOK = `import dns from 'node:dns';
const lookup = dns.lookup;
dns.lookup = (host, ...rest) => (host === 'localhost' ? lookup(host, ...rest) : rest.at(-1)(Object.assign(new Error('offline'), { code: 'ENOTFOUND' })));`;

function launchChromium() {
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) return chromium.launch();
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(bin)) return chromium.launch({ executablePath: bin });
  }
  return chromium.launch();
}

const uiDist = path.join(REPO_ROOT, 'ui', 'dist');
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-usenet-yamata-browser-'));
after(() => fs.rmSync(app, { recursive: true, force: true }));

const at = (rel: string) => path.join(app, rel);
const readNotes = () =>
  fs.existsSync(at('notes'))
    ? fs.readFileSync(at('notes'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { what: string; body?: any })
    : [];
const asked = (what: string) => readNotes().filter(n => n.what === what).map(n => n.body);
const readConfig = () => JSON.parse(fs.readFileSync(at('config/config.json'), 'utf8')) as any;
const setReactorState = (state: { acceptedPassword: string; playing: boolean; loginError?: string }) =>
  fs.writeFileSync(at('reactor-state.json'), JSON.stringify(state));

const HIDDEN_OVERRIDES = {
  gate_wait_sec: 3,
  silent_provider_sec: 8,
};

const SEEDED_PROVIDER = {
  host: '127.0.0.1',
  port: 119,
  useTLS: false,
  username: 'viewer-news',
  password: 'old-synthetic-password',
  connections: 20,
};

test('Usenet page with active Yamata Reactor: rail, tuning save/reset/undo preserving hidden keys, 1-provider form, plain words, and axe/layout', { timeout: 110_000 }, async t => {
  assert.ok(fs.existsSync(path.join(uiDist, 'index.html')), 'ui/dist/index.html is missing: run npm run build:ui first');

  fs.cpSync(path.join(REPO_ROOT, 'src'), at('src'), { recursive: true });
  fs.cpSync(uiDist, at('ui/dist'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO_ROOT, f), at(f));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), at('node_modules'));
  fs.writeFileSync(at('reactor.cjs'), REACTOR_PROGRAM, { mode: 0o755 });
  fs.writeFileSync(at('offline.mjs'), OFFLINE_HOOK);
  fs.mkdirSync(at('config'));
  fs.writeFileSync(at('config/config.json'), JSON.stringify({
    indexers: [],
    healthChecks: {
      providers: [{ id: 'p1', name: 'Primary', enabled: true, type: 'pool', ...SEEDED_PROVIDER }],
      verifyTlsCertificates: true,
    },
    distributor: { settings: { ...HIDDEN_OVERRIDES } },
  }));
  setReactorState({ acceptedPassword: 'new-synthetic-password', playing: true, loginError: '' });

  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise(r => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise(r => probe.close(r));

  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(BACKEND_ID|INDEXER_|HEALTH_CHECK_|ALTMOUNT|KAIJU_|NODE_TEST_CONTEXT|NODE_OPTIONS|BASE_URL)/.test(k)),
  );
  const server = spawn(process.execPath, ['--import', './offline.mjs', '--import', 'tsx', 'src/server.ts'], {
    cwd: app,
    signal: t.signal,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...cleanEnv,
      PORT: String(port),
      ALTMOUNT_BUILT_IN: 'true',
      KAIJU_REACTOR_BIN: at('reactor.cjs'),
      STANDIN_NOTES: at('notes'),
      STANDIN_STATE: at('reactor-state.json'),
    },
  });
  const ended = new Promise<number | null>(r => server.once('exit', r));
  server.on('error', () => {});
  let log = '';
  for (const s of [server.stdout, server.stderr]) s.on('data', d => { log += d; });
  const says = (line: RegExp) => new Promise<void>((resolve, reject) => {
    const check = () => { if (line.test(log)) resolve(); };
    for (const s of [server.stdout, server.stderr]) s.on('data', check);
    void ended.then(() => reject(new Error(`server exited before ${line}\n${log.slice(-3000)}`)));
    check();
  });

  const base = `http://127.0.0.1:${port}`;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

  try {
    await says(/is running!/);
    const setupRes = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'viewer', password: 'synthetic-password-12' }),
    });
    assert.equal(setupRes.status, 200);
    const { token } = (await setupRes.json()) as { token: string };
    const api = async (urlPath: string, init: RequestInit = {}) => {
      const r = await fetch(`${base}${urlPath}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      });
      return { status: r.status, body: (await r.json()) as any };
    };

    // 1. Verify GET /api/usenet/reactor returns active Yamata Reactor status + live metrics.
    const engineReply = await api('/api/usenet/reactor');
    assert.equal(engineReply.status, 200);
    assert.equal(engineReply.body.ok, true);
    assert.equal(engineReply.body.backend, 'kaiju');
    assert.equal(engineReply.body.state, 'Running, built in');
    const reactorHealth = engineReply.body.reactor;
    assert.deepEqual(reactorHealth, { configured: true, open: 8, busy: 2, plan: 20, playback: 12, playing: 1, loginError: '' });

    browser = await launchChromium();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    await ctx.addInitScript((tok: string) => localStorage.setItem('auth_token', tok), token);
    const page = await ctx.newPage();

    const providerRegion = () => page.getByRole('region', { name: /Usenet provider/ });
    const tuningRegion = () => page.getByRole('region', { name: /Yamata Reactor tuning/ });
    const railRegion = () => page.getByRole('region', { name: 'Yamata Reactor', exact: true });

    const openUsenet = async () => {
      await page.goto(`${base}/usenet`);
      await page.locator('main h1').filter({ hasText: 'Usenet' }).waitFor();
      await providerRegion().getByLabel('Server address').waitFor();
      await tuningRegion().getByLabel('Piece downloads per connection').waitFor();
    };

    // The start kept the numbers no page shows.
    const keptOverrides = Object.entries(HIDDEN_OVERRIDES);
    assert.deepEqual(readConfig().distributor?.settings, HIDDEN_OVERRIDES);

    await openUsenet();

    // 2. Rail shows the Yamata Reactor's metrics, and no other program's rail.
    await railRegion().getByText('Streams each Source').waitFor();
    await railRegion().getByText('Running, built in').waitFor();
    await railRegion().getByText('8 / 20 (2 busy)').waitFor();
    await railRegion().getByText('Playing').waitFor();
    assert.equal(await page.getByRole('region', { name: 'AltMount', exact: true }).count(), 0, 'no AltMount rail');

    // No legacy internal terms leaked into visible Usenet page text.
    const visibleText = await page.locator('main').innerText();
    assert.doesNotMatch(visibleText, /\b(Distributor|AltMount|NNTP)\b/i, 'Usenet page must not expose Distributor, AltMount, or NNTP');

    // 3. Hidden tuning keys must NOT appear on the Usenet tuning form.
    const tuningText = await tuningRegion().innerText();
    for (const forbiddenLabel of [
      'Early check threshold',
      'Longest time to hold a release',
      'Silent provider timeout',
      'connection share',
      'Quiet zone',
      'stat_inflight',
      'gate_wait_sec',
      'silent_provider_sec',
    ]) {
      assert.ok(!tuningText.toLowerCase().includes(forbiddenLabel.toLowerCase()), `hidden tuning control "${forbiddenLabel}" must not be shown`);
    }

    // 4. Invalid tuning input is rejected client-side without touching saved config.
    const configBeforeInvalid = readConfig().distributor?.settings;
    await tuningRegion().getByLabel('Pieces to check before letting it out').fill('100');
    await tuningRegion().getByRole('button', { name: 'Save', exact: true }).click();
    await tuningRegion().getByText('Fix the highlighted values before saving.').waitFor();
    assert.deepEqual(readConfig().distributor?.settings, configBeforeInvalid);

    // 4b. Forewatch reach line and live raise use the Reactor's playback connections on /usenet too.
    await tuningRegion().getByText('Up to 120 at once: 12 of your connections × 10 checks each.').waitFor();
    const forewatchAtOnce = tuningRegion().getByLabel('Pieces to check at once before you press play');
    const pieceChecks = tuningRegion().getByLabel('Piece checks per connection');
    const saveButton = tuningRegion().getByRole('button', { name: 'Save', exact: true });
    await forewatchAtOnce.fill('240');
    assert.equal(await pieceChecks.inputValue(), '20', 'raising Forewatch pieces raises piece checks per connection live on /usenet');
    await tuningRegion().getByText('240 at once needs Piece checks per connection at 20. It was 10.').waitFor();
    assert.equal(await saveButton.isDisabled(), true, 'Save waits for Keep or Go back on /usenet');
    await tuningRegion().getByRole('button', { name: 'Go back', exact: true }).click();
    assert.equal(await pieceChecks.inputValue(), '10', 'Go back restores piece checks per connection on /usenet');
    assert.equal(await saveButton.isDisabled(), false, 'Save is ready again after Go back on /usenet');

    // 5. Editing & saving raw tuning values reaches Reactor AND preserves omitted hidden keys.
    await tuningRegion().getByLabel('Piece downloads per connection').fill('6');
    assert.equal(await tuningRegion().getByLabel('Piece checks per connection').inputValue(), '10');
    await tuningRegion().getByLabel('Piece checks per connection').fill('12');
    await tuningRegion().getByLabel('Pieces to check before letting it out').fill('600');
    const checkAheadSwitch = tuningRegion().getByRole('switch', { name: 'Forewatch' });
    assert.equal(await checkAheadSwitch.getAttribute('aria-checked'), 'true');
    await checkAheadSwitch.click();
    assert.equal(await checkAheadSwitch.getAttribute('aria-checked'), 'false');
    await tuningRegion().getByRole('button', { name: 'Save', exact: true }).click();
    await tuningRegion().getByRole('status').getByText('Saved').waitFor();

    const lastReactorConfig = asked('/v1/config').at(-1);
    assert.equal(lastReactorConfig?.settings?.piece_inflight, 6);
    assert.equal(lastReactorConfig?.settings?.stat_inflight, 12);
    assert.equal(lastReactorConfig?.settings?.gate_threshold, 600);
    assert.equal(lastReactorConfig?.settings?.check_ahead, false);

    const savedAfterEdit = readConfig().distributor?.settings;
    assert.equal(savedAfterEdit.piece_inflight, 6);
    assert.equal(savedAfterEdit.gate_threshold, 600);
    assert.equal(savedAfterEdit.check_ahead, false);
    for (const [k, v] of keptOverrides) {
      assert.equal(savedAfterEdit[k], v, `omitted tuning override ${k} must not be reset on save`);
    }

    // Reload and verify edited values persist.
    await openUsenet();
    assert.equal(await tuningRegion().getByLabel('Piece downloads per connection').inputValue(), '6');
    assert.equal(await tuningRegion().getByLabel('Pieces to check before letting it out').inputValue(), '600');
    assert.equal(await tuningRegion().getByRole('switch', { name: 'Forewatch' }).getAttribute('aria-checked'), 'false');

    // 6. Reset to defaults + Undo restores BOTH visible edits and hidden overrides.
    await tuningRegion().getByRole('button', { name: 'Reset to defaults' }).click();
    await tuningRegion().getByRole('status').getByText('Reset to defaults').waitFor();
    assert.deepEqual(readConfig().distributor?.settings ?? {}, {});
    await tuningRegion().getByRole('button', { name: /^Undo/ }).click();
    await tuningRegion().getByRole('status').getByText('Restored previous settings').waitFor();
    const restoredConfig = readConfig().distributor?.settings;
    assert.equal(restoredConfig.piece_inflight, 6);
    assert.equal(restoredConfig.gate_threshold, 600);
    assert.equal(restoredConfig.check_ahead, false);
    for (const [k, v] of keptOverrides) {
      assert.equal(restoredConfig[k], v, `Undo must restore hidden override ${k}`);
    }

    // 7. 1-provider form remains intact under Yamata Reactor: wrong password refused, right password saved & pushed.
    assert.equal(await providerRegion().getByLabel('Server address').inputValue(), SEEDED_PROVIDER.host);
    assert.equal(await providerRegion().getByLabel('Port').inputValue(), String(SEEDED_PROVIDER.port));
    assert.equal(await providerRegion().getByLabel('Username').inputValue(), SEEDED_PROVIDER.username);
    assert.equal(await providerRegion().getByLabel('Password').inputValue(), '');
    assert.equal(await providerRegion().getByLabel(/Connections/).inputValue(), String(SEEDED_PROVIDER.connections));

    const configCallsBeforeBadLogin = asked('/v1/config').length;
    await providerRegion().getByLabel('Password').fill('wrong-synthetic-password');
    await providerRegion().getByRole('button', { name: 'Save and test' }).click();
    await providerRegion().getByRole('status').last().getByText('Login failed: the server rejected the username or password. Check both.').waitFor();
    assert.equal(await providerRegion().getByLabel('Password').inputValue(), 'wrong-synthetic-password', 'typed password stays on failure');
    assert.equal(asked('/v1/config').length, configCallsBeforeBadLogin, 'failed login must not push config to Reactor');
    assert.equal(readConfig().healthChecks.providers[0].password, SEEDED_PROVIDER.password);

    await providerRegion().getByRole('button', { name: /Advanced/ }).click();
    const verifyTls = providerRegion().getByRole('switch', { name: 'Verify TLS certificates' });
    assert.equal(await verifyTls.getAttribute('aria-checked'), 'true');
    await verifyTls.click();
    await providerRegion().getByLabel('Password').fill('new-synthetic-password');
    await providerRegion().getByRole('button', { name: 'Save and test' }).click();
    await providerRegion().getByRole('status').last().getByText('Connected, 20 connections allowed').waitFor();
    assert.equal(readConfig().healthChecks.providers.length, 1, 'still one provider in place');
    assert.equal(readConfig().healthChecks.providers[0].password, 'new-synthetic-password');
    assert.equal(readConfig().healthChecks.verifyTlsCertificates, false);
    assert.equal(asked('/v1/config').at(-1)?.providers?.[0]?.password, 'new-synthetic-password');

    // 8. Rail warns on Reactor loginError and recovers on Check again.
    setReactorState({ acceptedPassword: 'new-synthetic-password', playing: false, loginError: '481 Too many connections' });
    await openUsenet();
    await railRegion().getByText('Connected in part').waitFor();
    await railRegion().getByText('481 Too many connections').waitFor();
    setReactorState({ acceptedPassword: 'new-synthetic-password', playing: true, loginError: '' });
    await railRegion().getByRole('button', { name: 'Check again' }).click();
    await railRegion().getByText('Running, built in').waitFor();

    // 9. Status page with Yamata Reactor active labels the backend "Yamata Reactor" and has a Video cache.
    await page.goto(`${base}/status`);
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.getByRole('region', { name: 'Connections' }).getByText('Yamata Reactor', { exact: true }).waitFor();
    assert.equal(await page.getByRole('region', { name: 'Connections' }).getByText('AltMount').count(), 0);
    await page.getByRole('region', { name: 'Caches' }).getByText('Video cache', { exact: true }).waitFor();

    // The Playback page's Yamata Reactor section shows the same numbers, none of AltMount's, and saves them.
    const playbackForm = () => page.locator('[data-search-target="distributor-tuning"]');
    const openPlayback = async () => {
      await page.goto(`${base}/playback`);
      await playbackForm().getByLabel('Pieces to check before letting it out').waitFor();
    };
    await openPlayback();
    const playbackText = await page.locator('main').innerText();
    assert.doesNotMatch(playbackText, /\b(Distributor|AltMount|NNTP)\b|connection share|quiet zone/i);
    assert.equal(await playbackForm().getByLabel('Piece downloads per connection').inputValue(), '6');
    await playbackForm().getByLabel('Piece downloads per connection').fill('5');
    await playbackForm().getByRole('button', { name: 'Save', exact: true }).click();
    await playbackForm().getByRole('status').getByText('Saved').waitFor();
    assert.equal(asked('/v1/config').at(-1)?.settings?.piece_inflight, 5);
    for (const [k, v] of keptOverrides) assert.equal(readConfig().distributor?.settings[k], v, `the Playback page keeps ${k}`);

    // A failed look at which Backend runs is said, never taken for an answer; and each look at the numbers is asked for once.
    const asks: string[] = [];
    page.on('request', r => { if (r.method() === 'GET' && r.url().endsWith('/api/distributor-settings')) asks.push(r.url()); });
    const playbackWith = async (engine: { status: number; json: unknown }, ready: () => Promise<void>) => {
      asks.length = 0;
      await page.route('**/api/usenet/reactor', route => route.fulfill(engine));
      await page.goto(`${base}/playback`);
      await ready();
      await page.waitForLoadState('networkidle');
      await page.unroute('**/api/usenet/reactor');
      return asks.length;
    };
    const failed = page.getByText('Couldn\'t load the Yamata Reactor\'s settings: The server is busy.');
    assert.equal(await playbackWith({ status: 503, json: { error: 'The server is busy.' } }, () => failed.waitFor()), 0);
    assert.equal(await page.getByLabel('Pieces to check before letting it out').count(), 0, 'no form for a Backend nobody knows');
    const nameless = page.getByText('Couldn\'t load the Yamata Reactor\'s settings: Codename: Kaiju did not say what streams the videos.');
    assert.equal(await playbackWith({ status: 200, json: { ok: true, state: 'Connected, built in' } }, () => nameless.waitFor()), 0);

    // The Usenet page's rail says a failed look too, beside a tuning form that loaded, and Check again finds it back.
    await page.route('**/api/usenet/reactor', route => route.fulfill({ status: 503, json: { error: 'The server is busy.' } }));
    await openUsenet();
    await railRegion().getByText('Status unavailable').waitFor();
    await railRegion().getByText('The server is busy.').waitFor();
    assert.equal(await tuningRegion().getByText(/Saved for when/).count(), 0, 'the numbers are in use, whatever the look said');
    await page.unroute('**/api/usenet/reactor');
    await railRegion().getByRole('button', { name: 'Check again' }).click();
    await railRegion().getByText('Running, built in').waitFor();
    asks.length = 0;
    await openPlayback();
    assert.equal(asks.length, 1);

    // The search box lands on that form's first number.
    await page.goto(`${base}/status`);
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('distributor');
    await page.getByRole('option', { name: /Yamata Reactor/ }).first().click();
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    await page.waitForFunction(() => (globalThis as any).document.activeElement?.matches('[data-search-target="distributor-tuning"] input'));

    // 10. Zero axe violations, zero horizontal overflow, and consistent content x across desktop & mobile, light & dark.
    const a11yProblems: string[] = [];
    const contentXs = new Map<number, Set<number>>();
    for (const [route, ready] of [
      ['/usenet', async () => { await railRegion().getByText('Running, built in').waitFor(); await tuningRegion().getByLabel('Piece downloads per connection').waitFor(); }],
      ['/playback', async () => { await playbackForm().getByLabel('Pieces to check before letting it out').waitFor(); }],
      ['/status', async () => { await page.getByRole('region', { name: 'Connections' }).getByText('Yamata Reactor', { exact: true }).waitFor(); }],
    ] as const) {
      await page.goto(`${base}${route}`);
      await page.locator('main h1').waitFor();
      await ready();
      for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [1280, 'light'], [390, 'light'], [390, 'dark']] as const) {
        await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
        await page.emulateMedia({ colorScheme });
        // A switch between light and dark moves the colors over 1 ms, one level of the page after another: read before that,
        // the text still has the other scheme's color. Done when two frames in a row have nothing moving.
        await page.evaluate(async () => {
          const { document, requestAnimationFrame } = globalThis as any;
          for (let still = 0; still < 2;) {
            await new Promise(done => requestAnimationFrame(done));
            still = document.getAnimations().length === 0 ? still + 1 : 0;
          }
        });
        const axe = await new AxeBuilder({ page }).analyze();
        for (const v of axe.violations) a11yProblems.push(`${route} ${width} ${colorScheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
        const [scrollW, clientW, mainX] = await page.evaluate(() => {
          const doc = (globalThis as unknown as { document: { documentElement: { scrollWidth: number; clientWidth: number }; querySelector: (s: string) => { getBoundingClientRect: () => { x: number } } | null } }).document;
          return [
            doc.documentElement.scrollWidth,
            doc.documentElement.clientWidth,
            Math.round((doc.querySelector('main')?.getBoundingClientRect().x ?? -1) * 10) / 10,
          ];
        });
        assert.ok(scrollW <= clientW, `${route} ${width} ${colorScheme}: overflow ${scrollW}px > ${clientW}px`);
        const set = contentXs.get(width) ?? new Set<number>();
        set.add(mainX);
        contentXs.set(width, set);
      }
    }
    assert.deepEqual(a11yProblems, []);
    for (const [width, xs] of contentXs) {
      assert.equal(xs.size, 1, `content x at ${width}px must match across pages, got ${[...xs].join(', ')}`);
    }

    await ctx.close();
  } finally {
    await browser?.close();
    server.kill('SIGTERM');
    await ended;
  }
});
