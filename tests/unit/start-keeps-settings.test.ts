// What a start does to the settings file, through the real server: every setting is kept as it was, and values the app
// does not know, such as what an older Version saved for AltMount, change nothing. They stay in the file, through a
// page's save too, and are in no answer, no line of the log and nothing the Yamata Reactor is told but its own numbers.
// A computer with no settings file gets one.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/start-keeps-settings.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { provider, startReactorServer } from './reactor-server.ts';
import { REPO_ROOT } from './redirect-config.ts';

/** Every kind of setting in use, each away from its default. */
const USED = {
  detailedLog: true,
  survey: true,
  indexers: [{ name: 'Mine', url: 'http://127.0.0.1:9/api', apiKey: 'synthetic-indexer-key', enabled: true, local: true, pagination: true, maxPages: 3, backup: true, backupLevel: 2,
    rateLimits: { perMinute: 20, searchesPerDay: 500 },
    caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }],
  healthChecks: { providers: [{ id: 'p', name: 'P', enabled: true, type: 'pool', ...provider }], verifyTlsCertificates: false },
  searchConfig: { tmdbApiKey: 'synthetic-tmdb-key' },
  play: { whenToResolve: 'on-tile-selection', oddNamesLookedUp: 'at-play', clickedFails: 'stop', slowClickSeconds: 12 },
  entryStyle: 'compact',
  filters: { sortOrder: ['size', 'quality', 'videoTag', 'visualTag', 'audioTag'], enabledPriorities: { resolution: { '480p': false } }, maxStreamsPerResolution: 4 },
  baseUrl: 'http://tv.example:1337',
  approvedAddresses: ['kaiju.example.net'],
  notNowVersion: '0.9.4',
  setupFinished: true,
};
const NUMBERS = { gate_threshold: 900 };
/** What an older Version saved for AltMount, each secret a word found nowhere else. */
const OLD = {
  altmountUrl: 'http://viewer:marked-address-login@altmount.example:8080',
  altmountApiKey: 'marked-api-key',
  altmountBuiltIn: { username: 'codename-kaiju', password: 'marked-built-in-password' },
};
const OLD_DISTRIBUTOR = { altmountLogin: { username: 'altmount', password: 'marked-distributor-password' } };
const OLD_NUMBERS = { kaiju_share_pct: 70, altmount_share_pct: 30, quiet_zone_ms: 95 };
const MARKED = /marked-|altmount\.example/;

/** Starts with this file and waits until the server is up and the Reactor has its settings. */
async function started(signal: AbortSignal, config: Record<string, unknown> | null, env?: Record<string, string>) {
  const server = await startReactorServer(signal, { ok: true }, { config, env });
  await server.says(/Codename: Kaiju is running!/);
  if (config) await server.askedTimes('/v1/config', 1);
  return server;
}

test('a start leaves a settings file as it was', { timeout: 60_000 }, async (t) => {
  const file = { ...USED, distributor: { settings: NUMBERS } };
  const server = await started(t.signal, file);
  try {
    await server.signUp();
    assert.deepEqual({ ...server.saved(), setupFinished: true }, file);
  } finally { await server.stop(); }
});

test('a file that still holds the old AltMount settings starts as any other', { timeout: 60_000 }, async (t) => {
  const distributor = { ...OLD_DISTRIBUTOR, settings: { ...NUMBERS, ...OLD_NUMBERS } };
  const file = { ...USED, ...OLD, distributor };
  // The server's own list of routes, so that every one that reads is asked.
  const list = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-routes-')), 'routes.json');
  t.after(() => fs.rmSync(path.dirname(list), { recursive: true, force: true }));
  const routeList = pathToFileURL(path.join(REPO_ROOT, 'tests/integration/ui/route-list.mjs')).href;
  const server = await started(t.signal, file, { NODE_OPTIONS: `--import ${routeList}`, KAIJU_TEST_ROUTE_LIST: list,
    ALTMOUNT_URL: 'http://viewer:marked-env-login@altmount.example:8080', ALTMOUNT_API_KEY: 'marked-env-key' });
  try {
    await server.signUp();
    assert.deepEqual({ ...server.saved(), setupFinished: true }, file, 'nothing is changed or deleted');

    const [told] = server.asked('/v1/config');
    assert.deepEqual([told.providers.length, told.providers[0].password, told.settings.gate_threshold], [1, provider.password, 900]);

    const page = await server.api('GET', '/api/config');
    assert.deepEqual([page.entryStyle, page.play, page.detailedLog, page.survey], ['compact', USED.play, true, true]);
    assert.deepEqual((await server.api('GET', '/api/distributor-settings')).overrides, NUMBERS);
    const reads = (JSON.parse(fs.readFileSync(list, 'utf8')) as { method: string; path: string }[]).filter(r => r.method === 'GET' && r.path.startsWith('/api/'));
    assert.ok(reads.some(r => r.path === '/api/usenet/provider') && reads.length > 10, 'the list holds the routes');
    const answers: unknown[] = [];
    for (const { path: url } of reads) answers.push([url, await server.call('GET', url)]);

    // A page's save writes the whole file again.
    answers.push(await server.api('PUT', '/api/settings', { entryStyle: 'releaseName', altmountApiKey: 'marked-sent-key' }));
    assert.deepEqual({ ...server.saved(), setupFinished: true }, { ...file, entryStyle: 'releaseName' }, 'only the setting the page saved is changed');

    assert.doesNotMatch(JSON.stringify(answers), MARKED, 'no answer shows them');
    assert.doesNotMatch(JSON.stringify(server.notes()), MARKED, 'the Reactor is not told them');
    assert.doesNotMatch(server.log(), MARKED, 'no line of the log names them');
    assert.doesNotMatch(server.log(), /altmount/i);
  } finally { await server.stop(); }
});

test('a computer with no settings file gets one', { timeout: 60_000 }, async (t) => {
  const server = await started(t.signal, null);
  try {
    assert.deepEqual(server.saved(), { indexers: [] });
  } finally { await server.stop(); }
});
