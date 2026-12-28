// What startup-check.json says of the Yamata Reactor, for the helper to read after an update.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  checkYamataReactorReadiness,
  startStartupCheck,
} from '../../src/setup/startupCheck.ts';
import { captureLogs } from './capture-logs.ts';

function readStartupCheck(configDir: string) {
  return JSON.parse(fs.readFileSync(path.join(configDir, 'startup-check.json'), 'utf8'));
}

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

test('a Yamata Reactor that is ready is written as reached', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-kaiju-'));
  try {
    await captureLogs(() =>
      startStartupCheck({
        configDir,
        version: '0.9.0',
        settingsLost: () => null,
        reactor: () => checkYamataReactorReadiness(async () => ({ configured: false, open: 0 })),
        providerLogin: () => null,
        testLogin: async () => {
          throw new Error('no login is sent');
        },
      }),
    );
    const file = readStartupCheck(configDir);
    assert.equal(file.version, '0.9.0');
    assert.equal(file.reactor, 'reached');
    assert.ok(!('reactorDetail' in file));
    assert.equal(file.provider, 'not set up');
    assert.deepEqual(Object.keys(file), ['version', 'startedAt', 'checkedAt', 'reactor', 'provider']);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('the Yamata Reactor is asked again until it is ready, and the file then says reached', async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-kaiju-retry-'));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let attempts = 0;
    let done = false;
    await captureLogs(async () => {
      void startStartupCheck({
        configDir,
        version: '0.9.0',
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
      assert.equal(first.reactor, 'not reached');
      assert.match(first.reactorDetail, /Yamata Reactor/);

      for (let s = 0; s < 30 && !done; s++) {
        for (let i = 0; i < 20; i++) await Promise.resolve();
        t.mock.timers.tick(1000);
      }
    });
    assert.equal(done, true);
    assert.equal(attempts, 3);
    const finalFile = readStartupCheck(configDir);
    assert.equal(finalFile.reactor, 'reached');
    assert.ok(!('reactorDetail' in finalFile));
    assert.equal(finalFile.provider, 'logged in');
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});
