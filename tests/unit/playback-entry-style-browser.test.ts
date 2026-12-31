// Real browser test for moving "How the list looks" (Entry style + preview) from Results to Playback.
// Starts the real server (src/server.ts) serving the built UI (ui/dist) with a stand-in Reactor and loopback
// Newznab indexer, then drives headless Chromium with Playwright and axe-core in light and dark.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/playback-entry-style-browser.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { AxeBuilder } from '@axe-core/playwright';
import { REPO_ROOT } from './redirect-config.ts';
import { SLOW_CLICK } from '../../src/play/timeoutDefaults.ts';

const RELEASE = 'Neon.Horizon.2025.2160p.BluRay.REMUX.HEVC.HDR10+.TrueHD.Atmos-GALAXY';

const REACTOR_PROGRAM = `#!${process.execPath}
const http = require('node:http');
http.createServer((req, res) => {
  let text = '';
  req.on('data', d => { text += d; }).on('end', () => {
    if (req.url === '/v1/notices') return res.writeHead(200).flushHeaders();
    if (req.url === '/v1/config') return res.writeHead(200).end(JSON.stringify({ providers: 1, connections: 20 }));
    if (req.url === '/v1/health') return res.writeHead(200).end(JSON.stringify({ configured: true, pool: { plan: 20, open: 2, busy: 0 }, providers: [], playing: false, copies: 0 }));
    if (req.url === '/v1/live') return res.writeHead(200).end(JSON.stringify({ plan: 20, copies: [] }));
    res.writeHead(404).end(JSON.stringify({ error: 'not found' }));
  });
}).listen(process.argv[process.argv.indexOf('-socket') + 1], () => { console.log('ready'); });
process.stdin.resume().on('end', () => process.exit(0));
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
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-playback-entry-style-browser-'));
const servers: http.Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
  fs.rmSync(app, { recursive: true, force: true });
});

const at = (rel: string) => path.join(app, rel);

test('How the list looks on Playback: preview, draft/save/discard, search, old link redirects, absent from Biomes, and light/dark axe', { timeout: 110_000 }, async t => {
  assert.ok(fs.existsSync(path.join(uiDist, 'index.html')), 'ui/dist/index.html is missing: run npm run build:ui first');

  const indexerUrl = await new Promise<string>(resolve => {
    const s = http.createServer((req, res) => {
      const items = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('t') === 'movie' ? [RELEASE] : [];
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(
        '<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>'
        + `<newznab:response total="${items.length}" offset="0"/>`
        + items.map(title =>
          `<item><title>${title}</title><link>http://127.0.0.1:1/r.nzb</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
          + `<newznab:attr name="size" value="${5 * 1024 ** 3}"/><newznab:attr name="category" value="2040"/></item>`).join('')
        + '</channel></rss>',
      );
    });
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api`));
  });

  const cinemetaUrl = await new Promise<string>(resolve => {
    const s = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ meta: { id: 'tt9000001', type: 'movie', name: 'Neon Horizon', releaseInfo: '2025' } }));
    });
    servers.push(s);
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
  });

  fs.cpSync(path.join(REPO_ROOT, 'src'), at('src'), { recursive: true });
  fs.cpSync(uiDist, at('ui/dist'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO_ROOT, f), at(f));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), at('node_modules'));
  fs.writeFileSync(at('reactor.cjs'), REACTOR_PROGRAM, { mode: 0o755 });
  fs.writeFileSync(at('offline.mjs'), OFFLINE_HOOK);
  fs.mkdirSync(at('config'));
  fs.writeFileSync(at('config/config.json'), JSON.stringify({
    indexers: [{
      name: 'Finder',
      url: indexerUrl,
      apiKey: 'synthetic-indexer-key',
      enabled: true,
      caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] },
    }],
    healthChecks: {
      providers: [{ id: 'p1', name: 'Primary', enabled: true, type: 'pool', host: '127.0.0.1', port: 119, useTLS: false, username: 'viewer', password: 'synthetic-password', connections: 20 }],
    },
  }));

  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise(r => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise(r => probe.close(r));

  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(BACKEND_ID|INDEXER_|HEALTH_CHECK_|ALTMOUNT|KAIJU_|NODE_TEST_CONTEXT|NODE_OPTIONS|BASE_URL|CINEMETA_)/.test(k)),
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
      CINEMETA_BASE_URL: cinemetaUrl,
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

  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await says(/is running!/);
    const base = `http://127.0.0.1:${port}`;
    const setupRes = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'viewer', password: 'synthetic-password-123' }),
    });
    assert.equal(setupRes.status, 200);
    const { token, manifests } = (await setupRes.json()) as { token: string; manifests: { id: string }[] };
    const manifestKey = manifests[0].id;

    const api = async (p: string, init: RequestInit = {}) => {
      const r = await fetch(base + p, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } });
      return { status: r.status, body: (await r.json()) as any };
    };
    const setStyle = (entryStyle: string) => api('/api/settings', { method: 'PUT', body: JSON.stringify({ entryStyle }) });

    browser = await launchChromium();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' });
    await ctx.addInitScript(tok => localStorage.setItem('auth_token', tok), token);
    const page = await ctx.newPage();

    const section = () => page.getByRole('region', { name: 'How the list looks' });
    const style = (name: string) => page.getByRole('radio', { name: new RegExp(`^${name}`) });
    const preview = () => page.getByRole('figure', { name: 'In a player' });

    // 1. Playback page shows "How the list looks" + preview; draft, Save, reload, and stream list format.
    await page.goto(`${base}/playback`);
    await page.getByRole('radiogroup', { name: 'How the list looks' }).waitFor();
    assert.equal(await style('Detailed').isChecked(), true);
    await preview().getByText('🎬 Neon Horizon (2025)').first().waitFor();
    assert.match(
      await preview().getByText('In a player', { exact: true }).evaluate((e) => (globalThis as any).getComputedStyle(e).fontFamily),
      /Bricolage Grotesque/,
      'In a player heading uses Bricolage Grotesque (font-display)',
    );
    assert.equal(await preview().getByRole('listitem').count(), 3);

    await style('Release name').check();
    await preview().getByText(RELEASE).waitFor();
    await style('Compact').check();
    await preview().getByText('58.2 GB · GALAXY').waitFor();
    assert.equal(await preview().getByText('58.2 GB · GALAXY').evaluate(e => (globalThis as any).getComputedStyle(e).fontSize), '13px');
    await section().getByText('Unsaved changes').waitFor();
    assert.equal((await api('/api/config')).body.entryStyle, 'detailed', 'nothing saved before Save');

    // Toggling Ambush preserves the unsaved Entry style draft.
    const ambush = page.getByRole('switch', { name: 'Ambush' });
    const ambushBox = ambush.locator('xpath=ancestor::div[.//*[@role="status"]][1]');
    await ambush.click();
    await ambushBox.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal(await style('Compact').isChecked(), true, 'draft kept across Ambush save');
    await ambush.click();
    await ambushBox.getByRole('status').filter({ hasText: 'Saved' }).waitFor();

    await section().getByRole('button', { name: 'Save' }).click();
    await section().getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal((await api('/api/config')).body.entryStyle, 'compact');

    const streamRes = await fetch(`${base}/${manifestKey}/stream/movie/tt9000001.json`);
    assert.equal(streamRes.status, 200);
    const { streams } = (await streamRes.json()) as { streams: { name: string; title?: string; description?: string }[] };
    const hit = streams.find(s => (s.title ?? s.description ?? '').includes('GALAXY'));
    assert.deepEqual({ name: hit?.name, title: hit?.title ?? hit?.description }, { name: '4K', title: 'BluRay REMUX · HDR10+ · Atmos (TrueHD)\n5 GB · GALAXY' });

    await page.reload();
    await page.getByRole('radiogroup', { name: 'How the list looks' }).waitFor();
    assert.equal(await style('Compact').isChecked(), true);

    // 2. Discard changes + refused save + keyboard arrows.
    await style('Detailed').check();
    await section().getByText('Unsaved changes').waitFor();
    await section().getByRole('button', { name: 'Discard changes' }).click();
    assert.equal(await style('Compact').isChecked(), true);
    assert.equal(await section().getByText('Unsaved changes').count(), 0);

    await page.route('**/api/settings', r => r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Unknown entry style.' }) }));
    await style('Release name').check();
    await section().getByRole('button', { name: 'Save' }).click();
    await section().getByRole('status').filter({ hasText: 'Not saved: Unknown entry style.' }).waitFor();
    assert.equal(await style('Release name').isChecked(), true);
    await page.unroute('**/api/settings');
    await section().getByRole('button', { name: 'Discard changes' }).click();

    await style('Compact').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await style('Release name').isChecked(), true);
    await section().getByText('Unsaved changes').waitFor();
    await page.keyboard.press('ArrowUp');
    assert.equal(await style('Compact').isChecked(), true);
    assert.equal(await section().getByText('Unsaved changes').count(), 0);

    // 2b. A clicked list entry that fails, or is slow: both settings are for everyone, save at once or by their button,
    // and the seconds are there only while Pulse Hunt takes over.
    const clicking = page.getByRole('region', { name: 'Clicking a list entry' });
    const takesOver = clicking.getByRole('radio', { name: /^Pulse Hunt takes over/ }), stop = clicking.getByRole('radio', { name: /^Stop/ });
    const seconds = clicking.getByRole('spinbutton', { name: 'Seconds to wait for a slow Source' });
    const play = async () => (await api('/api/config')).body.play;
    await takesOver.waitFor();
    assert.deepEqual([await takesOver.isChecked(), await seconds.inputValue()], [true, String(SLOW_CLICK.defaultSeconds)], 'as Codename: Kaiju comes');
    await clicking.getByText(`Default: ${SLOW_CLICK.defaultSeconds}. `).waitFor();
    await seconds.fill(String(SLOW_CLICK.maxSeconds + 1));
    await clicking.getByRole('button', { name: 'Save' }).click();
    await clicking.getByText(`Must be a whole number from 0 to ${SLOW_CLICK.maxSeconds}.`).waitFor();
    assert.equal((await play()).slowClickSeconds, SLOW_CLICK.defaultSeconds, 'nothing saved');
    await seconds.fill('8');
    await clicking.getByRole('button', { name: 'Save' }).click();
    await clicking.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
    assert.equal((await play()).slowClickSeconds, 8);
    // With Stop there is nothing to prepare beside it, so the field goes. The seconds' own "Saved" can still stand until
    // then: the field's going says that the choice is saved. Seconds typed but not saved are there again after it.
    await seconds.fill('12');
    await stop.click();
    await seconds.waitFor({ state: 'detached' });
    assert.deepEqual([(await play()).clickedFails, (await play()).slowClickSeconds], ['stop', 8]);
    await takesOver.click();
    await seconds.waitFor();
    assert.deepEqual([await seconds.inputValue(), (await play()).slowClickSeconds], ['12', 8], 'typed seconds are kept, still not saved');
    await stop.click();
    await seconds.waitFor({ state: 'detached' });
    await page.reload();
    await stop.waitFor();
    assert.equal(await stop.isChecked(), true, 'still Stop after a reload');
    await page.route('**/api/settings', r => r.abort('connectionrefused'));
    await takesOver.click();
    await clicking.getByRole('status').filter({ hasText: 'Not saved' }).waitFor();
    assert.equal(await stop.isChecked(), true, 'it shows what is saved');
    await page.unroute('**/api/settings');
    await takesOver.click();
    await seconds.waitFor();
    assert.deepEqual([await seconds.inputValue(), (await play()).clickedFails], ['8', 'pulse-hunt']);

    // 3. The Biomes page, in Results' place, does not have "How the list looks" or its preview.
    await page.goto(`${base}/results`);
    await page.getByRole('list', { name: 'Biomes' }).waitFor();
    assert.equal(await page.getByRole('radiogroup', { name: 'How the list looks' }).count(), 0);
    assert.equal(await page.getByRole('figure', { name: 'In a player' }).count(), 0);

    // 4. Settings search finds "How the list looks" at Playback and focuses the saved style.
    await page.goto(`${base}/status`);
    await page.getByRole('combobox', { name: /Search pages, indexers/ }).click();
    await page.keyboard.type('entry style');
    const option = page.getByRole('option', { name: /How the list looks/ });
    await option.waitFor();
    assert.match(await option.textContent() ?? '', /Playback/);
    while (!(await page.getByRole('option', { name: /How the list looks/, selected: true }).count())) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (globalThis as any).document.activeElement?.matches('input[type=radio]') && (globalThis as any).location.pathname === '/playback');
    assert.match(await page.evaluate(() => (globalThis as any).document.activeElement.closest('label').textContent), /^Compact/);

    // 4b. Settings search finds "Yamata Reactor" on Playback and focuses its first control on first ready commit.
    await page.goto(`${base}/status`);
    await page.locator('main h1').filter({ hasText: 'Status' }).waitFor();
    await page.keyboard.press('/');
    await page.keyboard.type('distributor');
    const reactorOption = page.getByRole('listbox', { name: 'Search results' }).getByRole('option', { name: /Yamata Reactor/ });
    await reactorOption.waitFor();
    await page.keyboard.press('Enter');
    await page.locator('main h1').filter({ hasText: 'Playback' }).waitFor();
    await page.locator('[data-search-target="distributor-tuning"]').waitFor();
    await page.waitForFunction(() => Boolean((globalThis as any).document.activeElement?.closest('[data-search-target="distributor-tuning"]')));
    assert.equal(
      await page.locator('[data-search-target="distributor-tuning"]').getByLabel('Piece downloads per connection').evaluate(e => e === (globalThis as any).document.activeElement),
      true,
      'focus lands on Piece downloads per connection',
    );

    // 5. Old links redirect to Playback and focus the picked radio.
    for (const oldLink of ['/results/entry-style', '/results#results-entry-style', '/results#entry-style']) {
      await page.goto(`${base}${oldLink}`);
      await page.waitForFunction(() => (globalThis as any).location.pathname === '/playback' && (globalThis as any).document.activeElement?.matches('input[type=radio]'));
      assert.match(await page.evaluate(() => (globalThis as any).document.activeElement.closest('label').textContent), /^Compact/, oldLink);
    }

    // 6. Zero axe violations and zero overflow in light and dark, desktop and phone, with Unsaved changes open.
    const found: string[] = [];
    for (const [width, scheme] of [[1440, 'light'], [1440, 'dark'], [1280, 'light'], [390, 'light'], [390, 'dark']] as const) {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${base}/playback`);
      await page.getByRole('radiogroup', { name: 'How the list looks' }).waitFor();
      await style('Release name').check();
      await section().getByText('Unsaved changes').waitFor();
      const axe = await new AxeBuilder({ page }).analyze();
      for (const v of axe.violations) found.push(`${width} ${scheme}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target}`);
      const m = await page.evaluate(() => ({
        scroll: (globalThis as any).document.documentElement.scrollWidth,
        client: (globalThis as any).document.documentElement.clientWidth,
      }));
      assert.ok(m.scroll <= m.client, `at ${width} ${scheme}: overflow ${m.scroll} > ${m.client}`);
    }
    assert.deepEqual(found, []);

    await setStyle('detailed');
    await ctx.close();
  } finally {
    await browser?.close();
    server.kill('SIGTERM');
    await ended;
  }
});
