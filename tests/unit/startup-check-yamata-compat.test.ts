// Start-up check compatibility when the Yamata Reactor runs with no AltMount container:
// startup-check.json still writes `altmount: "reached"` when the Yamata Reactor is ready so the
// helper's update check passes, while keeping AltMount mode unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  checkYamataReactorReadiness,
  startStartupCheck,
  startupBackendFields,
} from '../../src/setup/startupCheck.ts';
import { captureLogs } from './capture-logs.ts';

function readStartupCheck(configDir: string) {
  return JSON.parse(fs.readFileSync(path.join(configDir, 'startup-check.json'), 'utf8'));
}

test('startupBackendFields preserves altmount: "reached" for installer compatibility', () => {
  assert.deepEqual(startupBackendFields({ ok: true, message: 'Yamata Reactor is ready.' }), {
    altmount: 'reached',
  });
  assert.deepEqual(
    startupBackendFields({ ok: false, message: 'Codename: Kaiju could not reach the Yamata Reactor.' }),
    {
      altmount: 'not reached',
      altmountDetail: 'Codename: Kaiju could not reach the Yamata Reactor.',
    },
  );
});

test('checkYamataReactorReadiness treats a responding Yamata Reactor as ready with or without a provider', async () => {
  const readyConfigured = await checkYamataReactorReadiness(async () => ({ configured: true, open: 4 }));
  assert.equal(readyConfigured.ok, true);

  const readyFresh = await checkYamataReactorReadiness(async () => ({ configured: false, open: 0 }));
  assert.equal(readyFresh.ok, true);

  const notUp = await checkYamataReactorReadiness(async () => null);
  assert.equal(notUp.ok, false);
  assert.match(notUp.message, /Yamata Reactor/);
  assert.doesNotMatch(notUp.message, /AltMount|Distributor/i);

  const threw = await checkYamataReactorReadiness(async () => {
    throw new Error('socket closed');
  });
  assert.equal(threw.ok, false);
  assert.match(threw.message, /Yamata Reactor/);
  assert.match(threw.message, /socket closed/);
});

test('kaiju mode writes altmount: "reached" when Yamata Reactor is ready without calling altmount', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-kaiju-'));
  let altmountCalled = false;
  try {
    await captureLogs(() =>
      startStartupCheck({
        configDir,
        version: '0.9.0',
        reactorServes: true,
        settingsLost: () => null,
        altmount: async () => {
          altmountCalled = true;
          return { ok: false, message: 'no AltMount container' };
        },
        reactor: () => checkYamataReactorReadiness(async () => ({ configured: false, open: 0 })),
        providerLogin: () => null,
        testLogin: async () => {
          throw new Error('no login is sent');
        },
      }),
    );
    const file = readStartupCheck(configDir);
    assert.equal(altmountCalled, false, 'AltMount probe is never called when kaiju reactor check is used');
    assert.equal(file.version, '0.9.0');
    assert.equal(file.altmount, 'reached');
    assert.ok(!('altmountDetail' in file));
    assert.equal(file.provider, 'not set up');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('kaiju mode retries until Yamata Reactor becomes ready and updates startup-check.json to reached', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-kaiju-retry-'));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let attempts = 0;
    let done = false;
    await captureLogs(async () => {
      void startStartupCheck({
        configDir,
        version: '0.9.0',
        reactorServes: true,
        settingsLost: () => null,
        reactor: () =>
          checkYamataReactorReadiness(async () => {
            attempts += 1;
            return attempts >= 3 ? { configured: true, open: 2 } : null;
          }),
        providerLogin: () => ({
          host: 'news.example',
          port: 563,
          useTLS: true,
          username: 'made-up',
          password: 'made-up',
        }),
        testLogin: async () => ({ ok: true, message: 'Connected' }),
      }).then(() => {
        done = true;
      });

      for (let i = 0; i < 20; i++) await Promise.resolve();
      const first = readStartupCheck(configDir);
      assert.equal(first.altmount, 'not reached');
      assert.match(first.altmountDetail, /Yamata Reactor/);

      for (let s = 0; s < 30 && !done; s++) {
        for (let i = 0; i < 20; i++) await Promise.resolve();
        t.mock.timers.tick(1000);
      }
    });
    assert.equal(done, true);
    assert.equal(attempts, 3);
    const finalFile = readStartupCheck(configDir);
    assert.equal(finalFile.altmount, 'reached');
    assert.ok(!('altmountDetail' in finalFile));
    assert.equal(finalFile.provider, 'logged in');
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('altmount mode keeps existing AltMount reachability behavior intact', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-altmount-'));
  let reactorCalled = false;
  try {
    await captureLogs(() =>
      startStartupCheck({
        configDir,
        version: '0.8.0',
        reactorServes: false,
        settingsLost: () => null,
        altmount: async () => ({ ok: true, message: 'Connected' }),
        reactor: async () => {
          reactorCalled = true;
          return { ok: false, message: 'unused' };
        },
        providerLogin: () => null,
        testLogin: async () => {
          throw new Error('no login is sent');
        },
      }),
    );
    const file = readStartupCheck(configDir);
    assert.equal(reactorCalled, false, 'altmount mode ignores reactor probe');
    assert.equal(file.altmount, 'reached');
    assert.equal(file.provider, 'not set up');
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
