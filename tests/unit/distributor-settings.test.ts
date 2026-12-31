// Distributor Tuning API & validation unit tests:
// Covers GET defaults, PUT valid settings (saved + persisted), PUT invalid values (400, by the Yamata Reactor's
// own ranges), non-fatal configure() errors, reset to defaults, and that the nine numbers and their defaults are those
// of its CONTRACT.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { changeConfig, CONFIG_FILE, configData, saveConfigFile } from '../../src/config/index.ts';
import {
  DISTRIBUTOR_SETTINGS_DEFAULTS,
  DISTRIBUTOR_SETTINGS_KEYS,
  parseDistributorSettings,
} from '../../src/config/distributorSettings.ts';
import { createDistributorSettingsRoutes } from '../../src/routes/distributorSettings.ts';
import * as v095 from '../fixtures/settings-0.9.5/distributorSettings.ts';

async function withServer(
  opts: { configure?: () => Promise<string> } = {},
  run: (ctx: {
    call: (method: string, path?: string, body?: unknown) => Promise<{ status: number; text: string; json: any }>;
    configureCalls: () => number;
  }) => Promise<void>,
): Promise<void> {
  const prevConfigData = structuredClone(configData);
  const hadConfigFile = fs.existsSync(CONFIG_FILE);
  const prevFileBytes = hadConfigFile ? fs.readFileSync(CONFIG_FILE) : null;

  let calls = 0;
  const app = express();
  app.use(express.json());
  app.use(
    '/api/distributor-settings',
    createDistributorSettingsRoutes({
      getOverrides: () => configData.distributor?.settings,
      saveOverrides: (settings) =>
        changeConfig(() => {
          configData.distributor = { ...configData.distributor, settings };
          saveConfigFile(configData);
        }),
      configure: async () => {
        calls++;
        return opts.configure ? opts.configure() : '';
      },
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  const call = async (method: string, suffix = '', body?: unknown) => {
    const res = await fetch(`${base}/api/distributor-settings${suffix}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };

  try {
    await run({ call, configureCalls: () => calls });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const k of Object.keys(configData)) delete (configData as unknown as Record<string, unknown>)[k];
    Object.assign(configData, prevConfigData);
    if (hadConfigFile && prevFileBytes !== null) fs.writeFileSync(CONFIG_FILE, prevFileBytes);
    else if (!hadConfigFile && fs.existsSync(CONFIG_FILE)) fs.unlinkSync(CONFIG_FILE);
  }
}

test('GET returns the exact defaults', async () => {
  await withServer({}, async ({ call }) => {
    const res = await call('GET');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.overrides, {});
    assert.deepEqual(res.json.defaults, DISTRIBUTOR_SETTINGS_DEFAULTS);
    assert.deepEqual(res.json.settings, {
      piece_inflight: 4,
      stat_inflight: 10,
      check_ahead_inflight: 500,
      gate_threshold: 300,
      slow_copy_sec: 4.5,
      gate_wait_sec: 2,
      retry_late_sec: 0.5,
      silent_provider_sec: 2,
      check_ahead: true,
      big_hole_pieces: 5,
    });
  });
});

test('PUT valid settings saves to configData, persists to disk and calls configure()', async () => {
  await withServer({}, async ({ call, configureCalls }) => {
    const updated = {
      piece_inflight: 8,
      stat_inflight: 20,
      check_ahead_inflight: 200,
      gate_threshold: 600,
      slow_copy_sec: 5.5,
      gate_wait_sec: 3,
      retry_late_sec: 0.75,
      silent_provider_sec: 4.5,
      check_ahead: false,
      big_hole_pieces: 8,
    };

    const putRes = await call('PUT', '', updated);
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json.warning, undefined);
    assert.equal(configureCalls(), 1);
    assert.deepEqual(putRes.json.settings, updated);
    assert.deepEqual(putRes.json.overrides, updated);
    assert.deepEqual(putRes.json.defaults, DISTRIBUTOR_SETTINGS_DEFAULTS);

    // Preserved in memory and persisted on disk
    assert.deepEqual(configData.distributor?.settings, updated);

    const disk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    assert.deepEqual(disk.distributor?.settings, updated);

    // Subsequent GET reflects saved settings
    const getRes = await call('GET');
    assert.equal(getRes.status, 200);
    assert.deepEqual(getRes.json.settings, updated);
    assert.deepEqual(getRes.json.overrides, updated);
  });
});

test('PUT accepts both ends of every range', async () => {
  await withServer({}, async ({ call }) => {
    const lowBounds = {
      piece_inflight: 1,
      stat_inflight: 1,
      check_ahead_inflight: 4,
      gate_threshold: 300,
      slow_copy_sec: 1,
      gate_wait_sec: 1,
      retry_late_sec: 0.1,
      silent_provider_sec: 0.2,
      check_ahead: false,
      big_hole_pieces: 1,
    };
    const lowRes = await call('PUT', '', lowBounds);
    assert.equal(lowRes.status, 200, lowRes.text);
    assert.deepEqual(lowRes.json.settings, lowBounds);

    const highBounds = {
      piece_inflight: 20,
      stat_inflight: 100,
      check_ahead_inflight: 1000,
      gate_threshold: 2000,
      slow_copy_sec: 10,
      gate_wait_sec: 10,
      retry_late_sec: 10,
      silent_provider_sec: 30,
      check_ahead: true,
      big_hole_pieces: 100,
    };
    const highRes = await call('PUT', '', highBounds);
    assert.equal(highRes.status, 200, highRes.text);
    assert.deepEqual(highRes.json.settings, highBounds);
  });
});

test('PUT rejects every out-of-range, cross-field, type, and unknown-key violation with HTTP 400 without saving', async () => {
  const invalidCases: [string, unknown][] = [
    ['non-object array body', [1, 2, 3]],
    ['unknown setting key', { bogus_setting: 5 }],
    ['AltMount\'s login, which is gone', { altmountLogin: { username: 'x', password: 'y' } }],
    ['AltMount\'s connection share, which is gone', { altmount_share_pct: 40 }],
    ['the other connection share', { kaiju_share_pct: 60 }],
    ['the quiet zone', { quiet_zone_ms: 120 }],
    ['piece_inflight below 1', { piece_inflight: 0 }],
    ['piece_inflight above 20', { piece_inflight: 21 }],
    ['piece_inflight non-integer', { piece_inflight: 4.5 }],
    ['stat_inflight below 1', { stat_inflight: 0 }],
    ['stat_inflight above 100', { stat_inflight: 101 }],
    ['check_ahead_inflight below 4', { check_ahead_inflight: 3 }],
    ['check_ahead_inflight above 1000', { check_ahead_inflight: 1001 }],
    ['check_ahead_inflight non-integer', { check_ahead_inflight: 4.5 }],
    ['gate_threshold below 300', { gate_threshold: 299 }],
    ['gate_threshold above 2000', { gate_threshold: 2001 }],
    ['the first step\'s number, which is gone', { send_threshold: 300 }],
    ['slow_copy_sec below 1', { slow_copy_sec: 0.9 }],
    ['slow_copy_sec above 10', { slow_copy_sec: 10.1 }],
    ['gate_wait_sec below 1', { gate_wait_sec: 0.5 }],
    ['gate_wait_sec above 10', { gate_wait_sec: 10.5 }],
    ['retry_late_sec below 0.1', { retry_late_sec: 0.05 }],
    ['retry_late_sec above 10', { retry_late_sec: 10.1 }],
    ['silent_provider_sec below 0.2', { silent_provider_sec: 0.19 }],
    ['silent_provider_sec above 30', { silent_provider_sec: 30.1 }],
    ['check_ahead non-boolean', { check_ahead: 'true' }],
    ['big_hole_pieces below 1', { big_hole_pieces: 0 }],
    ['big_hole_pieces above 100', { big_hole_pieces: 101 }],
    ['string instead of number', { gate_wait_sec: '2' }],
    ['null value', { slow_copy_sec: null }],
  ];

  await withServer({}, async ({ call, configureCalls }) => {
    configData.distributor = { settings: { piece_inflight: 6 } };

    for (const [label, payload] of invalidCases) {
      const res = await call('PUT', '', payload);
      assert.equal(res.status, 400, `${label}: expected 400, got ${res.status} (${res.text})`);
      assert.equal(typeof res.json.error, 'string', `${label}: expected error string`);
      assert.ok(res.json.error.length > 0, `${label}: non-empty error message`);
    }

    assert.equal(configureCalls(), 0, 'configure() is never called on invalid input');
    assert.deepEqual(configData.distributor?.settings, { piece_inflight: 6 }, 'existing settings untouched');
  });
});

test('non-fatal configure() error still saves settings and reports warning cleanly', async () => {
  await withServer(
    { configure: async () => 'the Distributor is not running' },
    async ({ call, configureCalls }) => {
      const res = await call('PUT', '', { piece_inflight: 6 });
      assert.equal(res.status, 200);
      assert.equal(configureCalls(), 1);
      assert.equal(res.json.settings.piece_inflight, 6);
      assert.match(res.json.warning, /Yamata Reactor is not running/);

      const disk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      assert.deepEqual(disk.distributor?.settings, { piece_inflight: 6 });
    },
  );
});

test('DELETE resets to the defaults; a PUT keeps every number it leaves out', async () => {
  await withServer({}, async ({ call, configureCalls }) => {
    configData.distributor = {
      settings: { piece_inflight: 12, check_ahead: false, retry_late_sec: 1.5 },
    };

    // Reset via DELETE
    const delRes = await call('DELETE');
    assert.equal(delRes.status, 200);
    assert.equal(configureCalls(), 1);
    assert.deepEqual(delRes.json.overrides, {});
    assert.deepEqual(delRes.json.settings, DISTRIBUTOR_SETTINGS_DEFAULTS);
    assert.deepEqual(configData.distributor?.settings, {});

    const diskAfterDelete = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    assert.deepEqual(diskAfterDelete.distributor?.settings, {});

    // A form that shows only some of the numbers saves those alone.
    assert.equal((await call('PUT', '', { big_hole_pieces: 15, retry_late_sec: 1.5 })).status, 200);
    const partial = await call('PUT', '', { big_hole_pieces: 5, piece_inflight: 8 });
    assert.equal(partial.status, 200);
    assert.deepEqual(partial.json.overrides, { piece_inflight: 8, retry_late_sec: 1.5 }, 'one back at its default is no override');
    assert.deepEqual(partial.json.settings, { ...DISTRIBUTOR_SETTINGS_DEFAULTS, piece_inflight: 8, retry_late_sec: 1.5 });
    assert.deepEqual(configData.distributor?.settings, partial.json.overrides);
    assert.equal((await call('PUT', '', {})).status, 200);
    assert.deepEqual(configData.distributor?.settings, partial.json.overrides);
  });
});

test('a saved number of the first step is ignored, and goes with the first save', async () => {
  await withServer({}, async ({ call }) => {
    const saved = { send_threshold: 700, piece_inflight: 6 } as Record<string, number>;
    configData.distributor = { settings: saved };
    const got = (await call('GET')).json;
    assert.deepEqual(got.overrides, { piece_inflight: 6 });
    assert.deepEqual(got.settings, { ...DISTRIBUTOR_SETTINGS_DEFAULTS, piece_inflight: 6 });

    // Below the old number: 0.9.5 refuses the two together.
    const put = await call('PUT', '', { gate_threshold: 400 });
    assert.equal(put.status, 200, put.text);
    const disk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).distributor.settings;
    assert.deepEqual(disk, { piece_inflight: 6, gate_threshold: 400 });
    assert.throws(() => v095.parseDistributorSettings({}, { ...saved, ...disk }), /Send threshold/, 'why it has to go');
  });
});

test('going back to 0.9.5: it takes the settings this Version saved, with its own default for the first step', async () => {
  await withServer({}, async ({ call }) => {
    const lowest = { piece_inflight: 1, stat_inflight: 1, gate_threshold: 300, slow_copy_sec: 1, gate_wait_sec: 1, retry_late_sec: 0.1, silent_provider_sec: 0.2, check_ahead: false, big_hole_pieces: 1 };
    const highest = { piece_inflight: 20, stat_inflight: 100, gate_threshold: 2000, slow_copy_sec: 10, gate_wait_sec: 10, retry_late_sec: 10, silent_provider_sec: 30, check_ahead: true, big_hole_pieces: 100 };
    for (const chosen of [lowest, highest, {}]) {
      configData.distributor = { settings: { send_threshold: 2000 } as Record<string, number> };
      // It does not know the check before a press: what is saved of that harms nothing there.
      assert.equal((await call('PUT', '', { ...chosen, check_ahead_inflight: 40 })).status, 200);
      const disk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).distributor.settings;
      const { effective } = v095.parseDistributorSettings({}, disk);
      const savedOverrides = Object.fromEntries(
        Object.entries(chosen).filter(([k, v]) => v !== DISTRIBUTOR_SETTINGS_DEFAULTS[k as keyof typeof DISTRIBUTOR_SETTINGS_DEFAULTS]),
      );
      assert.deepEqual(effective, { ...v095.DISTRIBUTOR_SETTINGS_DEFAULTS, ...savedOverrides });
      assert.equal(effective.send_threshold, 300);
    }
  });
});

// The reset is DELETE: the POST alias no page called is gone, and asking it changes nothing.
test('POST /reset is not a route: the overrides stay', async () => {
  await withServer({}, async ({ call, configureCalls }) => {
    configData.distributor = { settings: { piece_inflight: 12 } };
    const r = await call('POST', '/reset', {});
    assert.equal(r.status, 404);
    assert.deepEqual(configData.distributor?.settings, { piece_inflight: 12 });
    assert.equal(configureCalls(), 0);
  });
});

test('the numbers, their order and their defaults are those of the Yamata Reactor\'s CONTRACT.md', () => {
  const contract = ['distributor/CONTRACT.md', 'distributor/rust/CONTRACT.md'].find(f => fs.existsSync(f));
  assert.ok(contract, 'its CONTRACT.md is there');
  const line = fs.readFileSync(contract, 'utf8').split('\n').find(l => l.startsWith('- `settings`: '));
  assert.ok(line, `${contract} lists the settings`);
  const listed = [...line.matchAll(/`(\w+)` (true|false|\d+(?:\.\d+)?)(?=[,.])/g)].map(([, key, value]) => [key, JSON.parse(value)]);
  assert.equal(listed.length, 10);
  assert.deepEqual(listed, Object.entries(DISTRIBUTOR_SETTINGS_DEFAULTS));
  assert.deepEqual(listed.map(([key]) => key), [...DISTRIBUTOR_SETTINGS_KEYS]);
});

test('every number\'s range is the one the Yamata Reactor\'s own config.rs checks', () => {
  const rules = ['distributor/crates/reactor/src/config.rs', 'distributor/rust/crates/reactor/src/config.rs'].find(f => fs.existsSync(f));
  assert.ok(rules, 'its config.rs is there');
  const ranges = [...fs.readFileSync(rules, 'utf8').matchAll(/within\("(\w+)", s\.\w+, ([\d.]+), ([\d.]+)\)/g)].map(([, key, lo, hi]) => ({ key, lo: Number(lo), hi }));
  assert.deepEqual(ranges.map(r => r.key).sort(), DISTRIBUTOR_SETTINGS_KEYS.filter(k => k !== 'check_ahead').sort(), 'every number has a range');
  for (const { key, lo, hi } of ranges) {
    const most = Number(hi);
    assert.ok(Number.isFinite(most), `${key} goes up to a number: ${hi}`);
    const step = Number.isInteger(DISTRIBUTOR_SETTINGS_DEFAULTS[key as keyof typeof DISTRIBUTOR_SETTINGS_DEFAULTS]) && !key.endsWith('_sec') ? 1 : 0.001;
    for (const good of [lo, most]) assert.doesNotThrow(() => parseDistributorSettings({ [key]: good }), `${key} takes ${good}`);
    for (const bad of [lo - step, most + step]) assert.throws(() => parseDistributorSettings({ [key]: bad }), /must be between/, `${key} refuses ${bad}`);
  }
});
