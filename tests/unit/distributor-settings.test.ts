// Distributor Tuning API & validation unit tests:
// Covers GET defaults, PUT valid settings (saved + persisted), PUT invalid values (400 matching
// distributor/internal/settings/settings.go), non-fatal configure() errors, reset to defaults,
// and verifying configData.distributor.altmountLogin is never leaked and always preserved.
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

const SECRET_LOGIN = { username: 'am-secret-user-01', password: 'super-secret-altmount-password-99' };

async function withServer(
  opts: { inUse?: boolean; configure?: () => Promise<string> } = {},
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
      inUse: () => opts.inUse ?? true,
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

function assertNoSecretLeak(rawText: string, allowKeyName = false): void {
  assert.equal(rawText.includes(SECRET_LOGIN.username), false, 'altmountLogin username must never leak');
  assert.equal(rawText.includes(SECRET_LOGIN.password), false, 'altmountLogin password must never leak');
  if (!allowKeyName) {
    assert.equal(rawText.includes('altmountLogin'), false, 'altmountLogin key must never appear in response');
  }
}

test('GET returns exact defaults from settings.go, inUse flag, and never leaks altmountLogin', async () => {
  await withServer({ inUse: true }, async ({ call }) => {
    configData.distributor = { altmountLogin: { ...SECRET_LOGIN } };

    const res = await call('GET');
    assert.equal(res.status, 200);
    assertNoSecretLeak(res.text);
    assert.equal(res.json.inUse, true);
    assert.deepEqual(res.json.overrides, {});
    assert.deepEqual(res.json.defaults, DISTRIBUTOR_SETTINGS_DEFAULTS);
    assert.deepEqual(res.json.settings, {
      kaiju_share_pct: 60,
      altmount_share_pct: 40,
      piece_inflight: 4,
      stat_inflight: 10,
      send_threshold: 300,
      gate_threshold: 750,
      slow_copy_sec: 4.5,
      gate_wait_sec: 2,
      retry_late_sec: 0.5,
      silent_provider_sec: 2,
      quiet_zone_ms: 120,
      check_ahead: true,
      big_hole_pieces: 5,
    });
  });
});

test('PUT valid settings saves to configData, persists to disk, calls configure(), preserves altmountLogin, and never leaks it', async () => {
  await withServer({ inUse: true }, async ({ call, configureCalls }) => {
    configData.distributor = { altmountLogin: { ...SECRET_LOGIN } };

    const updated = {
      kaiju_share_pct: 50,
      altmount_share_pct: 50,
      piece_inflight: 8,
      stat_inflight: 20,
      send_threshold: 250,
      gate_threshold: 600,
      slow_copy_sec: 5.5,
      gate_wait_sec: 3,
      retry_late_sec: 0.75,
      silent_provider_sec: 4.5,
      quiet_zone_ms: 150,
      check_ahead: false,
      big_hole_pieces: 8,
    };

    const putRes = await call('PUT', '', updated);
    assert.equal(putRes.status, 200);
    assertNoSecretLeak(putRes.text);
    assert.equal(putRes.json.warning, undefined);
    assert.equal(configureCalls(), 1);
    assert.deepEqual(putRes.json.settings, updated);
    assert.deepEqual(putRes.json.overrides, updated);
    assert.deepEqual(putRes.json.defaults, DISTRIBUTOR_SETTINGS_DEFAULTS);

    // Preserved in memory and persisted on disk
    assert.deepEqual(configData.distributor?.altmountLogin, SECRET_LOGIN);
    assert.deepEqual(configData.distributor?.settings, updated);

    const disk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    assert.deepEqual(disk.distributor?.settings, updated);
    assert.deepEqual(disk.distributor?.altmountLogin, SECRET_LOGIN);

    // Subsequent GET reflects saved settings and still hides altmountLogin
    const getRes = await call('GET');
    assert.equal(getRes.status, 200);
    assertNoSecretLeak(getRes.text);
    assert.deepEqual(getRes.json.settings, updated);
    assert.deepEqual(getRes.json.overrides, updated);
  });
});

test('PUT accepts boundary values matching settings.go exactly', async () => {
  await withServer({}, async ({ call }) => {
    const lowBounds = {
      kaiju_share_pct: 1,
      altmount_share_pct: 1,
      piece_inflight: 1,
      stat_inflight: 1,
      send_threshold: 100,
      gate_threshold: 300,
      slow_copy_sec: 1,
      gate_wait_sec: 1,
      retry_late_sec: 0.1,
      silent_provider_sec: 0.2,
      quiet_zone_ms: 0,
      check_ahead: false,
      big_hole_pieces: 1,
    };
    const lowRes = await call('PUT', '', lowBounds);
    assert.equal(lowRes.status, 200, lowRes.text);
    assert.deepEqual(lowRes.json.settings, lowBounds);

    const highBounds = {
      kaiju_share_pct: 99,
      altmount_share_pct: 1,
      piece_inflight: 20,
      stat_inflight: 100,
      send_threshold: 2000,
      gate_threshold: 2000,
      slow_copy_sec: 10,
      gate_wait_sec: 10,
      retry_late_sec: 10,
      silent_provider_sec: 30,
      quiet_zone_ms: 500,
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
    ['attempt to write altmountLogin', { altmountLogin: { username: 'x', password: 'y' } }],
    ['kaiju_share_pct below 1', { kaiju_share_pct: 0 }],
    ['kaiju_share_pct above 99', { kaiju_share_pct: 100, altmount_share_pct: 0 }],
    ['altmount_share_pct below 1', { altmount_share_pct: 0 }],
    ['kaiju + altmount share over 100 (explicit)', { kaiju_share_pct: 61, altmount_share_pct: 40 }],
    ['kaiju + altmount share over 100 (implicit default altmount=40)', { kaiju_share_pct: 70 }],
    ['piece_inflight below 1', { piece_inflight: 0 }],
    ['piece_inflight above 20', { piece_inflight: 21 }],
    ['piece_inflight non-integer', { piece_inflight: 4.5 }],
    ['stat_inflight below 1', { stat_inflight: 0 }],
    ['stat_inflight above 100', { stat_inflight: 101 }],
    ['gate_threshold below 300', { gate_threshold: 299 }],
    ['gate_threshold above 2000', { gate_threshold: 2001 }],
    ['send_threshold below 100', { send_threshold: 99 }],
    ['send_threshold above gate_threshold (explicit)', { gate_threshold: 500, send_threshold: 501 }],
    ['send_threshold above default gate_threshold (750)', { send_threshold: 751 }],
    ['slow_copy_sec below 1', { slow_copy_sec: 0.9 }],
    ['slow_copy_sec above 10', { slow_copy_sec: 10.1 }],
    ['gate_wait_sec below 1', { gate_wait_sec: 0.5 }],
    ['gate_wait_sec above 10', { gate_wait_sec: 10.5 }],
    ['retry_late_sec below 0.1', { retry_late_sec: 0.05 }],
    ['retry_late_sec above 10', { retry_late_sec: 10.1 }],
    ['silent_provider_sec below 0.2', { silent_provider_sec: 0.19 }],
    ['silent_provider_sec above 30', { silent_provider_sec: 30.1 }],
    ['quiet_zone_ms below 0', { quiet_zone_ms: -1 }],
    ['quiet_zone_ms above 500', { quiet_zone_ms: 501 }],
    ['quiet_zone_ms non-integer', { quiet_zone_ms: 120.5 }],
    ['check_ahead non-boolean', { check_ahead: 'true' }],
    ['big_hole_pieces below 1', { big_hole_pieces: 0 }],
    ['big_hole_pieces above 100', { big_hole_pieces: 101 }],
    ['string instead of number', { gate_wait_sec: '2' }],
    ['null value', { slow_copy_sec: null }],
  ];

  await withServer({}, async ({ call, configureCalls }) => {
    configData.distributor = { altmountLogin: { ...SECRET_LOGIN }, settings: { piece_inflight: 6 } };

    for (const [label, payload] of invalidCases) {
      const res = await call('PUT', '', payload);
      assert.equal(res.status, 400, `${label}: expected 400, got ${res.status} (${res.text})`);
      assert.equal(typeof res.json.error, 'string', `${label}: expected error string`);
      assert.ok(res.json.error.length > 0, `${label}: non-empty error message`);
      assertNoSecretLeak(res.text, label.includes('altmountLogin'));
    }

    assert.equal(configureCalls(), 0, 'configure() is never called on invalid input');
    assert.deepEqual(configData.distributor?.settings, { piece_inflight: 6 }, 'existing settings untouched');
    assert.deepEqual(configData.distributor?.altmountLogin, SECRET_LOGIN, 'altmountLogin untouched');
  });
});

test('non-fatal configure() error still saves settings and reports warning cleanly', async () => {
  await withServer(
    { inUse: true, configure: async () => 'the Distributor is not running' },
    async ({ call, configureCalls }) => {
      configData.distributor = { altmountLogin: { ...SECRET_LOGIN } };

      const res = await call('PUT', '', { piece_inflight: 6 });
      assert.equal(res.status, 200);
      assertNoSecretLeak(res.text);
      assert.equal(configureCalls(), 1);
      assert.equal(res.json.settings.piece_inflight, 6);
      assert.match(res.json.warning, /Yamata Reactor is not running/);

      const disk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      assert.deepEqual(disk.distributor?.settings, { piece_inflight: 6 });
    },
  );
});

test('reset to defaults via DELETE and via PUT {} clears overrides to {} while preserving altmountLogin', async () => {
  await withServer({ inUse: false }, async ({ call, configureCalls }) => {
    configData.distributor = {
      altmountLogin: { ...SECRET_LOGIN },
      settings: { piece_inflight: 12, check_ahead: false, quiet_zone_ms: 250 },
    };

    // Reset via DELETE
    const delRes = await call('DELETE');
    assert.equal(delRes.status, 200);
    assertNoSecretLeak(delRes.text);
    assert.equal(configureCalls(), 1);
    assert.deepEqual(delRes.json.overrides, {});
    assert.deepEqual(delRes.json.settings, DISTRIBUTOR_SETTINGS_DEFAULTS);
    assert.deepEqual(configData.distributor?.settings, {});
    assert.deepEqual(configData.distributor?.altmountLogin, SECRET_LOGIN);

    const diskAfterDelete = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    assert.deepEqual(diskAfterDelete.distributor?.settings, {});
    assert.deepEqual(diskAfterDelete.distributor?.altmountLogin, SECRET_LOGIN);

    // Save an override, then reset via PUT {}
    const saveRes = await call('PUT', '', { big_hole_pieces: 15 });
    assert.equal(saveRes.status, 200);
    assert.deepEqual(configData.distributor?.settings, { big_hole_pieces: 15 });

    const emptyPutRes = await call('PUT', '', {});
    assert.equal(emptyPutRes.status, 200);
    assertNoSecretLeak(emptyPutRes.text);
    assert.deepEqual(emptyPutRes.json.overrides, {});
    assert.deepEqual(emptyPutRes.json.settings, DISTRIBUTOR_SETTINGS_DEFAULTS);
    assert.deepEqual(configData.distributor?.settings, {});
    assert.deepEqual(configData.distributor?.altmountLogin, SECRET_LOGIN);
  });
});

interface GoField {
  goName: string;
  goType: 'int' | 'Seconds' | 'bool';
  jsonKey: string;
}

interface GoRange {
  jsonKey: string;
  loExpr: string;
  hiExpr: string;
}

function readGoSettings(): {
  fields: GoField[];
  defaults: Record<string, number | boolean>;
  ranges: GoRange[];
} {
  const goSource = fs.readFileSync(
    new URL('../../distributor/internal/settings/settings.go', import.meta.url),
    'utf8',
  );

  const structMatch = goSource.match(/type Settings struct \{([\s\S]*?)\n\}/);
  assert.ok(structMatch, 'type Settings struct found in settings.go');
  const fields: GoField[] = [];
  for (const m of structMatch[1].matchAll(/^\s+(\w+)\s+(int|Seconds|bool)\s+`json:"(\w+)"`/gm)) {
    fields.push({ goName: m[1], goType: m[2] as GoField['goType'], jsonKey: m[3] });
  }
  assert.ok(fields.length > 0, 'Settings struct fields parsed from settings.go');
  const byGoName = new Map(fields.map((f) => [f.goName, f]));

  const defaultMatch = goSource.match(/func Default\(\) Settings \{\s*return Settings\{([\s\S]*?)\n\t\}\s*\n\}/);
  assert.ok(defaultMatch, 'Default() Settings found in settings.go');
  const defaults: Record<string, number | boolean> = {};
  for (const m of defaultMatch[1].matchAll(/(\w+)\s*:\s*(true|false|-?\d+(?:\.\d+)?)/g)) {
    const field = byGoName.get(m[1]);
    assert.ok(field, `Default() field ${m[1]} exists in Settings struct`);
    defaults[field.jsonKey] = m[2] === 'true' ? true : m[2] === 'false' ? false : Number(m[2]);
  }

  const validateMatch = goSource.match(/func \(s Settings\) Validate\(\) error \{([\s\S]*?)\n\}/);
  assert.ok(validateMatch, 'Validate() error found in settings.go');
  const ranges: GoRange[] = [];
  for (const m of validateMatch[1].matchAll(/in\("(\w+)",\s*float64\(s\.\w+\),\s*([^,]+),\s*([^)]+\)?)\)/g)) {
    ranges.push({ jsonKey: m[1], loExpr: m[2].trim(), hiExpr: m[3].trim() });
  }
  assert.ok(ranges.length > 0, 'Validate() ranges parsed from settings.go');

  return { fields, defaults, ranges };
}

// The reset is DELETE: the POST alias no page called is gone, and asking it changes nothing.
test('POST /reset is not a route: the overrides stay', async () => {
  await withServer({ inUse: false }, async ({ call, configureCalls }) => {
    configData.distributor = { settings: { piece_inflight: 12 } };
    const r = await call('POST', '/reset', {});
    assert.equal(r.status, 404);
    assert.deepEqual(configData.distributor?.settings, { piece_inflight: 12 });
    assert.equal(configureCalls(), 0);
  });
});

test('settings.go fields, defaults, and ranges match src/config/distributorSettings.ts', () => {
  const { fields, defaults, ranges } = readGoSettings();

  assert.deepEqual(
    fields.map((f) => f.jsonKey),
    [...DISTRIBUTOR_SETTINGS_KEYS],
    'field list and order match settings.go',
  );
  assert.deepEqual(DISTRIBUTOR_SETTINGS_DEFAULTS, defaults, 'defaults match settings.go Default()');

  const fieldByKey = new Map(fields.map((f) => [f.jsonKey, f]));
  const numericKeys = fields.filter((f) => f.goType !== 'bool').map((f) => f.jsonKey);
  assert.deepEqual(
    [...ranges.map((r) => r.jsonKey)].sort(),
    [...numericKeys].sort(),
    'every numeric field in settings.go has a Validate() range',
  );

  for (const { jsonKey, loExpr, hiExpr } of ranges) {
    const field = fieldByKey.get(jsonKey);
    assert.ok(field && field.goType !== 'bool', `${jsonKey} is a numeric Settings field`);
    const lo = Number(loExpr);
    assert.ok(Number.isFinite(lo), `${jsonKey} lower bound "${loExpr}" is a number`);
    const eps = field.goType === 'int' ? 1 : 0.001;
    const belowLo = Number((lo - eps).toFixed(6));

    if (/^-?\d+(?:\.\d+)?$/.test(hiExpr)) {
      const hi = Number(hiExpr);
      const aboveHi = Number((hi + eps).toFixed(6));
      const base: Record<string, number> = {};
      if (jsonKey === 'kaiju_share_pct') base.altmount_share_pct = 1;
      if (jsonKey === 'gate_threshold') base.send_threshold = Math.min(defaults.send_threshold as number, lo);

      assert.doesNotThrow(() => parseDistributorSettings({ ...base, [jsonKey]: lo }), `${jsonKey} accepts Go min ${lo}`);
      assert.doesNotThrow(() => parseDistributorSettings({ ...base, [jsonKey]: hi }), `${jsonKey} accepts Go max ${hi}`);
      assert.throws(() => parseDistributorSettings({ ...base, [jsonKey]: belowLo }), `${jsonKey} rejects below Go min ${belowLo}`);
      assert.throws(() => parseDistributorSettings({ ...base, [jsonKey]: aboveHi }), `${jsonKey} rejects above Go max ${aboveHi}`);

      if (field.goType === 'int') {
        assert.throws(() => parseDistributorSettings({ ...base, [jsonKey]: lo + 0.5 }), `${jsonKey} rejects fractional value`);
      } else if (lo + 0.05 <= hi) {
        assert.doesNotThrow(() => parseDistributorSettings({ ...base, [jsonKey]: Number((lo + 0.05).toFixed(6)) }), `${jsonKey} accepts decimal value`);
      }
    } else if (hiExpr === 'float64(100-s.KaijuSharePct)') {
      assert.doesNotThrow(() => parseDistributorSettings({ kaiju_share_pct: 50, [jsonKey]: lo }), `${jsonKey} accepts Go min ${lo}`);
      assert.throws(() => parseDistributorSettings({ kaiju_share_pct: 50, [jsonKey]: belowLo }), `${jsonKey} rejects below Go min ${belowLo}`);
      for (const kaijuShare of [25, 60, 99]) {
        const hi = 100 - kaijuShare;
        assert.doesNotThrow(() => parseDistributorSettings({ kaiju_share_pct: kaijuShare, [jsonKey]: hi }), `${jsonKey} accepts ${hi} when kaiju_share_pct=${kaijuShare}`);
        assert.throws(() => parseDistributorSettings({ kaiju_share_pct: kaijuShare, [jsonKey]: hi + 1 }), `${jsonKey} rejects ${hi + 1} when kaiju_share_pct=${kaijuShare}`);
      }
    } else if (hiExpr === 'float64(s.GateThreshold)') {
      assert.doesNotThrow(() => parseDistributorSettings({ gate_threshold: 500, [jsonKey]: lo }), `${jsonKey} accepts Go min ${lo}`);
      assert.throws(() => parseDistributorSettings({ gate_threshold: 500, [jsonKey]: belowLo }), `${jsonKey} rejects below Go min ${belowLo}`);
      for (const gateThreshold of [300, 750, 2000]) {
        assert.doesNotThrow(() => parseDistributorSettings({ gate_threshold: gateThreshold, [jsonKey]: gateThreshold }), `${jsonKey} accepts ${gateThreshold} when gate_threshold=${gateThreshold}`);
        assert.throws(() => parseDistributorSettings({ gate_threshold: gateThreshold, [jsonKey]: gateThreshold + 1 }), `${jsonKey} rejects ${gateThreshold + 1} when gate_threshold=${gateThreshold}`);
      }
    } else {
      assert.fail(`unrecognized Go upper bound expression for ${jsonKey}: ${hiExpr}`);
    }
  }
});
