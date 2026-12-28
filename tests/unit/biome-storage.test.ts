// A Biome keeps its answers: asked and saved over HTTP through the settings API's own routes, for the default Biome (kept
// in config.json) and an added one (kept in users.json), and still there when Codename: Kaiju starts again.
// Each start is a process of its own over a throwaway copy of src/, whose config folder is its own, so the real files are
// written by the real startup and the repo's config/ is never touched. The whole server: INT-DEVICE-PROFILES-001.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { REPO_ROOT } from './redirect-config.ts';

const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-biome-storage-'));
fs.cpSync(path.join(REPO_ROOT, 'src'), path.join(app, 'src'), { recursive: true });
for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO_ROOT, f), path.join(app, f));
fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(app, 'node_modules'));
after(() => fs.rmSync(app, { recursive: true, force: true }));

const CONFIG = path.join(app, 'config', 'config.json'), USERS = path.join(app, 'config', 'users.json');
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data));

const SERVER = `
  const express = (await import('express')).default;
  const c = await import('./src/config/index.ts');
  const auth = await import('./src/auth/auth.ts');
  const profiles = await import('./src/config/deviceProfiles.ts');
  const { createProfileRoutes } = await import('./src/routes/profiles.ts');
  const { createSettingsRoutes } = await import('./src/routes/settings.ts');
  const { userId } = JSON.parse(process.env.TEST_USER);
  const app = express();
  app.use(express.json(), (req, _res, next) => { req.user = { userId }; next(); });
  app.use('/api/profiles', createProfileRoutes(profiles));
  app.use('/api', createSettingsRoutes({ config: c.config, updateSettings: c.updateSettings }));
  // What a list asked through this link is sorted by.
  app.get('/followed/:key', (req, res) => res.json(profiles.resultsSettingsFor(req.params.key)));
  const s = app.listen(0, '127.0.0.1', () => console.log('PORT ' + s.address().port));`;

let running: ChildProcess | undefined, base = '';
async function stop() {
  const child = running;
  running = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((r) => child.once('exit', r));
  child.kill();
  await ended;
}
async function start() {
  await stop();
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RESET_PASSWORD|NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)));
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', SERVER],
    { cwd: app, env: { ...clean, TEST_USER: JSON.stringify({ userId: 'viewer' }) }, stdio: ['ignore', 'pipe', 'pipe'] });
  running = child;
  let log = '';
  const port = await new Promise<string>((resolve, reject) => {
    const heard = (d: Buffer) => { log += d; const m = /PORT (\d+)/.exec(log); if (m) resolve(m[1]); };
    child.stdout.on('data', heard);
    child.stderr.on('data', heard);
    child.once('exit', (code) => reject(new Error(`the start crashed (${code}):\n${log}`)));
  });
  base = `http://127.0.0.1:${port}`;
}
async function api(method: string, at: string, body?: unknown) {
  const r = await fetch(base + at, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() as any };
}
const biomes = async () => (await api('GET', '/api/profiles')).json as any[];

/** The three old settings of the two Biomes there were before the update. */
const OLD = { sortOrder: ['size', 'quality', 'videoTag', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '720p': false } }, maxStreamsPerResolution: 2 };
const OLD_TV = { sortOrder: ['quality', 'videoTag', 'size', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '4k': false } } };
const NEW_OLD = { sortOrder: ['quality', 'size', 'videoTag', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '1080p': false } }, maxStreamsPerResolution: 7 };
const PICKS = {
  screenSharpness: '4k', screenColor: 'dv',
  languages: [['en'], ['nl', 'de']], foreign: 'original', dubs: false, sharpness: [['4k'], ['1080p']], source: [['remux', 'web']], service: [['nf']],
  color: [['dvHdr']], extras: [], maxGbPerHour: null, holdOn: 'best',
  lastResort: { cinema: false, threeD: false, burnedIn: true, aiUpscale: false, badlyMade: false },
};
const OTHER_PICKS = { ...PICKS, languages: [['fr']], sharpness: [], source: [['bluray']], service: [], maxGbPerHour: 20 };

beforeEach(async () => {
  fs.rmSync(path.join(app, 'config'), { recursive: true, force: true });
  fs.mkdirSync(path.join(app, 'config'));
  write(CONFIG, { indexers: [], filters: OLD });
  write(USERS, { jwtSecret: 'synthetic-jwt-secret', users: [{ id: 'viewer', username: 'viewer', passwordHash: 'synthetic', createdAt: '2026-11-01T00:00:00.000Z', manifests: [
    { id: 'default-key', name: 'King of the Kaiju', createdAt: '2026-11-01T00:00:00.000Z' },
    { id: 'tv-key', name: 'Mom\'s TV', createdAt: '2026-11-02T00:00:00.000Z', filters: OLD_TV },
  ] }] });
  await start();
});
afterEach(stop);

test('a Biome from before the update, and a new one, say they are not set up; the old ones keep their three settings', async () => {
  const added = await api('POST', '/api/profiles', { name: 'Bedroom' });
  assert.equal(added.json.setUp, false);
  assert.equal('picks' in added.json, false);
  assert.deepEqual((await biomes()).map((b) => [b.name, b.setUp, 'picks' in b]),
    [['King of the Kaiju', false, false], ['Mom\'s TV', false, false], ['Bedroom', false, false]]);
  assert.deepEqual((await biomes()).slice(0, 2).map((b) => b.filters), [OLD, OLD_TV]);
  assert.deepEqual(read(CONFIG).filters, OLD);
  assert.deepEqual(read(USERS).users[0].manifests[1].filters, OLD_TV);
});

test('each Biome\'s answers are saved, leave its three settings and the other Biomes alone, and are there after a restart', async () => {
  for (const [key, picks, filters] of [['default-key', PICKS, OLD], ['tv-key', OTHER_PICKS, OLD_TV]] as const) {
    const saved = await api('PUT', `/api/profiles/${key}/picks`, { picks });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual([saved.json.key, saved.json.setUp, saved.json.picks, saved.json.filters], [key, true, picks, filters]);
  }
  await api('POST', '/api/profiles', { name: 'Bedroom' });
  for (const when of ['now', 'after a restart', 'after another']) {
    const all = await biomes();
    assert.deepEqual(all.map((b) => [b.setUp, b.picks]), [[true, PICKS], [true, OTHER_PICKS], [false, undefined]], when);
    assert.deepEqual(all.slice(0, 2).map((b) => b.filters), [OLD, OLD_TV], when);
    assert.deepEqual((await api('GET', '/api/config')).json.filters, OLD, `the three old settings ${when}`);
    assert.deepEqual((await api('GET', '/followed/default-key')).json, { ...OLD, picks: PICKS }, `what its list goes by ${when}`);
    assert.deepEqual((await api('GET', '/followed/tv-key')).json, { ...OLD_TV, picks: OTHER_PICKS }, `what its list goes by ${when}`);
    await start();
  }
});

test('nothing a page sends changes a Biome\'s three old settings, answered or not, or sets one up with answers sent beside them', async () => {
  const sent = { filters: { ...NEW_OLD, picks: PICKS } };
  const tryAll = async () => {
    // The old Results page's two saves: the default's, whose other settings a page still saves, and another Biome's, whose address is gone.
    const saved = await api('PUT', '/api/settings', { ...sent, entryStyle: 'compact' });
    assert.deepEqual([saved.status, saved.json.filters, saved.json.entryStyle], [200, OLD, 'compact']);
    for (const key of ['default-key', 'tv-key']) {
      assert.equal((await fetch(`${base}/api/profiles/${key}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sent) })).status, 404, key);
    }
  };
  await tryAll();
  assert.deepEqual((await biomes()).map((b) => [b.filters, b.setUp]), [[OLD, false], [OLD_TV, false]]);
  assert.deepEqual([read(CONFIG).filters, read(USERS).users[0].manifests[1].filters], [OLD, OLD_TV], 'on disk');
  await api('PUT', '/api/profiles/default-key/picks', { picks: OTHER_PICKS });
  await api('PUT', '/api/profiles/tv-key/picks', { picks: OTHER_PICKS });
  await tryAll();
  assert.deepEqual((await biomes()).map((b) => [b.filters, b.picks]), [[OLD, OTHER_PICKS], [OLD_TV, OTHER_PICKS]]);
});

test('wrong answers are refused in words and change nothing', async () => {
  await api('PUT', '/api/profiles/default-key/picks', { picks: PICKS });
  const before = [read(CONFIG), read(USERS)];
  const { holdOn: _, ...halfway } = PICKS;
  for (const key of ['default-key', 'tv-key']) {
    for (const [body, words] of [
      [{}, 'The answers are missing.'],
      [{ picks: { ...PICKS, languages: [] } }, 'Language: pick at least one.'],
      [{ picks: { ...PICKS, maxGbPerHour: 4 } }, 'File size: 4 is not one of the choices.'],
      [{ picks: halfway }, 'What matters most: not answered yet.'],
    ] as const) {
      const r = await api('PUT', `/api/profiles/${key}/picks`, body);
      assert.deepEqual([r.status, r.json], [400, { error: words }]);
    }
  }
  assert.deepEqual([read(CONFIG), read(USERS)], before);
  for (const [method, url, body] of [
    ['PUT', '/api/profiles/nobody/picks', { picks: PICKS }],
    ['PATCH', '/api/profiles/nobody', { name: 'Ghost' }],
    ['DELETE', '/api/profiles/nobody', undefined],
    ['POST', '/api/profiles/nobody/new-link', undefined],
  ] as const) {
    const nobody = await api(method, url, body);
    assert.deepEqual([nobody.status, nobody.json], [404, { error: 'No such Biome.' }], `${method} ${url}`);
  }
});

test('a renamed Biome and one with a new link keep their answers', async () => {
  for (const [key, picks] of [['default-key', PICKS], ['tv-key', OTHER_PICKS]] as const) {
    await api('PUT', `/api/profiles/${key}/picks`, { picks });
    assert.deepEqual((await api('PATCH', `/api/profiles/${key}`, { name: `Renamed ${key}` })).json.picks, picks);
    const renewed = (await api('POST', `/api/profiles/${key}/new-link`)).json;
    assert.deepEqual([renewed.key === key, renewed.setUp, renewed.picks], [false, true, picks]);
  }
});

test('saved answers that are damaged count as not set up, and stay in the file as they are', async () => {
  const damaged = { ...PICKS, sharpness: 'very' };
  await stop();
  write(CONFIG, { indexers: [], filters: { ...OLD, picks: damaged } });
  await start();
  assert.deepEqual((await biomes()).map((b) => [b.setUp, 'picks' in b]), [[false, false], [false, false]]);
  assert.deepEqual((await api('GET', '/followed/default-key')).json, OLD, 'its list goes by the old three');
  assert.deepEqual(read(CONFIG).filters.picks, damaged);
});

test('a Biome saved by Version 0.9.2 without screen answers keeps its name and link, reads as not set up, and falls back to its old settings', async () => {
  const { screenSharpness: _s, screenColor: _c, ...oldAnswers } = PICKS;
  await stop();
  write(CONFIG, { indexers: [], filters: { ...OLD, picks: oldAnswers } });
  write(USERS, { jwtSecret: 'synthetic-jwt-secret', users: [{ id: 'viewer', username: 'viewer', passwordHash: 'synthetic', createdAt: '2026-11-01T00:00:00.000Z', manifests: [
    { id: 'default-key', name: 'King of the Kaiju', createdAt: '2026-11-01T00:00:00.000Z' },
    { id: 'tv-key', name: "Mom's TV", createdAt: '2026-11-02T00:00:00.000Z', filters: { ...OLD_TV, picks: oldAnswers } },
  ] }] });
  await start();
  const all = await biomes();
  assert.deepEqual(all.map((b) => [b.key, b.name, b.setUp, 'picks' in b]), [
    ['default-key', 'King of the Kaiju', false, false],
    ['tv-key', "Mom's TV", false, false],
  ]);
  assert.deepEqual((await api('GET', '/followed/default-key')).json, OLD);
  assert.deepEqual((await api('GET', '/followed/tv-key')).json, OLD_TV);
});

