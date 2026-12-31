// UsenetPage Yamata Reactor rail and tuning model tests:
// - omits the two saved numbers the Yamata Reactor does not use
// - validates the 7 Yamata Reactor tuning settings that do something and builds clean payloads
// - derives every rail state: checking, running, connected in part, not answering, and a failed look
// - ensures zero "Distributor", "AltMount", or "NNTP" leak into Yamata Reactor user-facing text
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createDistributorSettingsRoutes } from '../../src/routes/distributorSettings.ts';
import { createUsenetProviderRoutes } from '../../src/routes/usenetProvider.ts';
import {
  ALL_YAMATA_NUMERIC_FIELDS,
  HIDDEN_YAMATA_TUNING_KEYS,
  YAMATA_TUNING_DEFAULTS,
  YAMATA_TUNING_GROUPS,
  deriveYamataReactorRailView,
  isYamataReactorBackend,
  parseTuningReply,
  playbackConnections,
  settingsToRestore,
  sanitizeUserFacingReactorText,
  redraftYamataTuning,
  toYamataTuningDraft,
  validateYamataTuningDraft,
} from '../../ui/src/app/usenet/yamataReactorModel.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FORBIDDEN_UI_TERMS = /\b(Distributor|AltMount|NNTP)\b/i;

test('Yamata Reactor tuning shows the numbers that do something, downloads and checks apart, and no other', () => {
  const keys = ALL_YAMATA_NUMERIC_FIELDS.map((f) => f.key);
  assert.deepEqual(keys, [
    'piece_inflight',
    'check_ahead_inflight',
    'stat_inflight',
    'big_hole_pieces',
    'gate_threshold',
    'slow_copy_sec',
    'retry_late_sec',
  ]);
  const [downloads, , checks] = ALL_YAMATA_NUMERIC_FIELDS;
  assert.deepEqual([downloads.label, checks.label], ['Piece downloads per connection', 'Piece checks per connection']);
  assert.match(checks.hint(YAMATA_TUNING_DEFAULTS), /^Default: 10 \(1–100\)\./);
  // CONTRACT.md: checked and not used.
  assert.deepEqual([...HIDDEN_YAMATA_TUNING_KEYS], ['gate_wait_sec', 'silent_provider_sec']);
});

test('validateYamataTuningDraft validates bounds and excludes hidden keys', () => {
  const validDraft = toYamataTuningDraft({ ...YAMATA_TUNING_DEFAULTS, piece_inflight: 6, check_ahead: false });
  const ok = validateYamataTuningDraft(validDraft);
  assert.deepEqual(ok.errors, {});
  assert.ok(ok.parsed);
  assert.equal(ok.parsed.piece_inflight, 6);
  assert.equal(ok.parsed.check_ahead, false);
  for (const hidden of HIDDEN_YAMATA_TUNING_KEYS) {
    assert.ok(!(hidden in ok.parsed), `payload must not include ${hidden}`);
  }

  const badRange = validateYamataTuningDraft({ ...validDraft, piece_inflight: '99', stat_inflight: '101', slow_copy_sec: '0.5' });
  assert.equal(badRange.parsed, undefined);
  assert.match(badRange.errors.stat_inflight ?? '', /between 1 and 100/);
  assert.match(badRange.errors.piece_inflight ?? '', /between 1 and 20/);
  assert.match(badRange.errors.slow_copy_sec ?? '', /between 1 and 10/);
});

test('Forewatch is a group of its own, with the piece checks beside its number', () => {
  assert.deepEqual(YAMATA_TUNING_GROUPS.map((g) => g.title), ['Shared pool requests', 'Forewatch', 'Egress', 'Timeouts and pacing']);
  assert.equal(
    YAMATA_TUNING_GROUPS[1].onOff?.note,
    "Ambush gets a film ready. Forewatch then checks the rest of it in the background, so it doesn't stop halfway. It goes on while you watch.",
  );
  const [atOnce, checks, bigHole] = YAMATA_TUNING_GROUPS[1].fields;
  assert.deepEqual(
    [atOnce.label, checks.label, bigHole.label],
    ['Pieces to check at once before you press play', 'Piece checks per connection', 'Big hole threshold (pieces)'],
  );
  assert.match(checks.hint(YAMATA_TUNING_DEFAULTS), / The Egress check uses it too\.$/);
  assert.equal(
    bigHole.hint(YAMATA_TUNING_DEFAULTS),
    'Default: 5 (1–100). This many missing pieces in a row count as a big hole. Higher lets larger gaps pass; lower gives up on a copy sooner.',
  );
  assert.equal(
    atOnce.hint(YAMATA_TUNING_DEFAULTS),
    'Default: 500 (4–1,000). Every piece gets checked either way; a higher number is done sooner. Once you press play it drops to 4, so your film goes first.',
  );
});

test('the connections in the Forewatch line are the ones the Reactor says playback has, and none is made up', () => {
  const says = (reactor?: object) =>
    playbackConnections({ ok: true, state: 'Running, built in', backend: 'kaiju', reactor: reactor as never });
  assert.equal(playbackConnections(null), undefined, 'still looking');
  assert.equal(says({ configured: true, open: 0, plan: 100, playback: 50 }), 50);
  assert.equal(says({ configured: true, open: 0, plan: 4, playback: 3 }), 3);
  assert.equal(says(undefined), null, 'not running');
  assert.equal(says({ configured: true, open: 0, plan: 100 }), null, 'an older Reactor');
  assert.equal(says({ configured: true, open: 0, plan: 100, playback: 0 }), null, 'an older Reactor, through the server');
  // It says 50 while no provider can be asked.
  assert.equal(says({ configured: false, open: 0, plan: 0, playback: 50 }), null);
  assert.equal(says({ configured: true, open: 0, plan: 20, playback: 50 }), null);
});

test('with Forewatch off its numbers are not asked for or saved, and what was typed is kept for when it is on again', () => {
  const typed = { ...toYamataTuningDraft({}), check_ahead: false, check_ahead_inflight: '9999', big_hole_pieces: '7', piece_inflight: '6' };
  const off = validateYamataTuningDraft(typed);
  assert.deepEqual(off.errors, {}, 'no refusal for a number nobody sees');
  assert.equal(off.parsed?.check_ahead, false);
  assert.ok(!('check_ahead_inflight' in off.parsed!) && !('big_hole_pieces' in off.parsed!), 'left out, so the saved ones stay');
  assert.equal(off.parsed?.stat_inflight, 10, 'the piece checks stay in sight, for the Egress check, and are saved');
  assert.match(validateYamataTuningDraft({ ...typed, stat_inflight: '101' }).errors.stat_inflight ?? '', /between 1 and 100/);
  assert.match(validateYamataTuningDraft({ ...typed, check_ahead: true }).errors.check_ahead_inflight ?? '', /between 4 and 1000/);

  // After the save: the saved numbers, and the ones out of sight as they were typed.
  const saved = { ...YAMATA_TUNING_DEFAULTS, check_ahead: false, piece_inflight: 6 };
  assert.deepEqual(redraftYamataTuning(typed, saved), typed);
  // On again (a reset): all as saved.
  assert.deepEqual(redraftYamataTuning(typed, YAMATA_TUNING_DEFAULTS), toYamataTuningDraft(YAMATA_TUNING_DEFAULTS));
  assert.deepEqual(redraftYamataTuning(null, saved), toYamataTuningDraft(saved));
});

test('the form shows no number of a first step, and says the time limit is for the whole check', () => {
  const fields = Object.fromEntries(ALL_YAMATA_NUMERIC_FIELDS.map((f) => [f.key, f]));
  const said = ALL_YAMATA_NUMERIC_FIELDS.map((f) => `${f.label} ${f.hint(YAMATA_TUNING_DEFAULTS)}`).join(' ');
  assert.doesNotMatch(said, /early check/i);
  assert.match(fields.slow_copy_sec.hint(YAMATA_TUNING_DEFAULTS), /whole check/);
  // One an older Version saved is in no form, no save and no Undo.
  const state = parseTuningReply({ settings: { send_threshold: 700 }, overrides: { send_threshold: 700 } });
  assert.ok(!('send_threshold' in settingsToRestore(state)));
});

test('deriveYamataReactorRailView handles active Yamata Reactor states and metrics', () => {
  assert.equal(isYamataReactorBackend({ ok: true, state: 'Running, built in', backend: 'kaiju' }), true);
  assert.equal(isYamataReactorBackend({ ok: true, state: 'Connected, built in' }), false);

  const ready = deriveYamataReactorRailView({
    engine: {
      ok: true,
      state: 'Running, built in',
      backend: 'kaiju',
      reactor: { configured: true, open: 8, busy: 2, plan: 20, playing: 1, copies: 1 },
    },
  });
  assert.equal(ready.tone, 'ok');
  assert.equal(ready.state, 'Running, built in');
  assert.equal(ready.canRetry, false);
  assert.deepEqual(ready.metrics, [
    { label: 'Connections', value: '8 / 20 (2 busy)' },
    { label: 'Playing', value: '1' },
  ]);

  const warn = deriveYamataReactorRailView({
    engine: {
      ok: true,
      state: 'Running, built in',
      backend: 'kaiju',
      reactor: { configured: true, open: 4, plan: 20, loginError: '481 Max connections reached' },
    },
  });
  assert.equal(warn.tone, 'warn');
  assert.equal(warn.state, 'Connected in part');
  assert.match(warn.summary, /481 Max connections reached/);
  assert.equal(warn.canRetry, true);

  const down = deriveYamataReactorRailView({
    engine: {
      ok: false,
      state: 'Not answering',
      detail: 'Distributor is not running on NNTP socket',
      backend: 'kaiju',
    },
  });
  assert.equal(down.tone, 'danger');
  assert.equal(down.canRetry, true);
  assert.doesNotMatch(down.summary, FORBIDDEN_UI_TERMS);
  assert.match(down.summary, /Yamata Reactor/);
});

test('deriveYamataReactorRailView says it is checking until the engine answers, and a failed look is never taken for running', () => {
  const checking = deriveYamataReactorRailView({ engine: null });
  assert.deepEqual([checking.tone, checking.canRetry], ['checking', false]);

  const failed = deriveYamataReactorRailView({
    engine: { ok: false, state: 'Unknown', detail: 'Could not reach the Distributor' },
  });
  assert.deepEqual([failed.tone, failed.state, failed.canRetry], ['danger', 'Status unavailable', true]);
  assert.equal(failed.summary, 'Could not reach the Yamata Reactor');

  // An answer that does not say what streams the videos is a failed look too, even one that says ok.
  const nameless = deriveYamataReactorRailView({ engine: { ok: true, state: 'Connected, built in' } });
  assert.deepEqual([nameless.tone, nameless.state, nameless.canRetry], ['danger', 'Status unavailable', true]);
  assert.match(nameless.summary, /did not say what streams the videos/);
});

test('Yamata Reactor user-facing text never exposes Distributor, AltMount, or NNTP', () => {
  assert.equal(
    sanitizeUserFacingReactorText('The Distributor sent NNTP pieces.'),
    'The Yamata Reactor sent Usenet pieces.',
  );

  for (const group of YAMATA_TUNING_GROUPS) {
    assert.doesNotMatch(group.title, FORBIDDEN_UI_TERMS, `group title: ${group.title}`);
    if (group.note) assert.doesNotMatch(group.note, FORBIDDEN_UI_TERMS, `group note: ${group.note}`);
    for (const field of group.fields) {
      assert.doesNotMatch(field.label, FORBIDDEN_UI_TERMS, `field label: ${field.label}`);
      assert.doesNotMatch(field.hint(YAMATA_TUNING_DEFAULTS), FORBIDDEN_UI_TERMS, `field hint: ${field.key}`);
    }
  }

  for (const rel of [
    'ui/src/app/usenet/YamataReactorRail.tsx',
    'ui/src/app/usenet/YamataReactorTuning.tsx',
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    const withoutComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
    assert.doesNotMatch(withoutComments, FORBIDDEN_UI_TERMS, `${rel} must not contain Distributor, AltMount, or NNTP in code/JSX`);
  }
});

// ── The page's calls against the real routes ─────────────────────────

type ReactorState = Awaited<ReturnType<Parameters<typeof createUsenetProviderRoutes>[0]['reactorState']>>;
async function withRoutes(state: ReactorState, run: (call: (method: string, path: string, body?: unknown) => Promise<any>, saved: () => Record<string, unknown>) => Promise<void>, stored: Record<string, unknown> = {}) {
  let overrides = stored;
  const app = express();
  app.use(express.json());
  app.use('/api/usenet', createUsenetProviderRoutes({ reactorState: async () => state } as unknown as Parameters<typeof createUsenetProviderRoutes>[0]));
  app.use('/api/distributor-settings', createDistributorSettingsRoutes({ getOverrides: () => overrides, saveOverrides: s => { overrides = s as Record<string, unknown>; }, configure: async () => '' }));
  const server = http.createServer(app);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(async (method, at, body) => (await fetch(base + at, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json(), () => overrides);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
const REACTOR = { httpStatus: 200, backend: 'kaiju' } as const;

test('GET /api/usenet/reactor names the Reactor and its health, and the rail turns on with them', async () => {
  await withRoutes({ ...REACTOR, ok: true, message: 'ready', reactor: { configured: true, open: 8, busy: 2, plan: 20, playback: 12, playing: 1, loginError: '' } }, async call => {
    const engine = await call('GET', '/api/usenet/reactor');
    assert.equal(isYamataReactorBackend(engine), true);
    assert.equal(playbackConnections(engine), 12);
    const rail = deriveYamataReactorRailView({ engine });
    assert.deepEqual([rail.tone, rail.state], ['ok', 'Running, built in']);
    assert.deepEqual(rail.metrics, [{ label: 'Connections', value: '8 / 20 (2 busy)' }, { label: 'Playing', value: '1' }]);
  });
  await withRoutes({ ...REACTOR, ok: false, httpStatus: 503, message: 'Yamata Reactor is not answering', reactor: null }, async call => {
    const rail = deriveYamataReactorRailView({ engine: await call('GET', '/api/usenet/reactor') });
    assert.deepEqual([rail.tone, rail.state, rail.canRetry], ['danger', 'Not answering', true]);
    assert.match(rail.summary, /restart Codename: Kaiju/i, 'it says what to do');
  });
});

test('saving the tuning form keeps the saved numbers the form does not show, and Undo brings them all back after a reset', async () => {
  const stored = { gate_wait_sec: 3, silent_provider_sec: 8, piece_inflight: 8 };
  await withRoutes({ ...REACTOR, ok: true, message: '' }, async (call, saved) => {
    const before = parseTuningReply(await call('GET', '/api/distributor-settings'));
    const checked = validateYamataTuningDraft({ ...toYamataTuningDraft(before.settings), piece_inflight: '6' });
    const after = parseTuningReply(await call('PUT', '/api/distributor-settings', checked.parsed));
    assert.equal(after.settings.piece_inflight, 6);
    assert.deepEqual(saved(), { ...stored, piece_inflight: 6 });

    await call('DELETE', '/api/distributor-settings');
    assert.deepEqual(saved(), {});
    await call('PUT', '/api/distributor-settings', settingsToRestore(after));
    assert.deepEqual(saved(), { ...stored, piece_inflight: 6 });
  }, stored);
});
