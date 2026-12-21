// The start-up check when Codename: Kaiju does not have its settings: no provider is then set up, which is a pass on a new
// copy, so the file must say that the settings are lost and that the provider failed (a helper from before `config` was
// written reads only that), and never "not set up".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startStartupCheck } from '../../src/setup/startupCheck.js';
import { captureLogs } from './capture-logs.ts';

async function says(lost: string | null) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-settings-'));
  try {
    await captureLogs(() => startStartupCheck({
      configDir, version: '0.1.2', settingsLost: () => lost, altmount: async () => ({ ok: true, message: '' }),
      providerLogin: () => null, testLogin: async () => { throw new Error('no login is sent'); },
    }));
    return JSON.parse(fs.readFileSync(path.join(configDir, 'startup-check.json'), 'utf8'));
  } finally {
    fs.rmSync(configDir, { recursive: true });
  }
}

test('settings that are lost are never reported as a good start', async () => {
  const file = await says('it can\'t read config.json');
  assert.deepEqual([file.config, file.configDetail], ['lost', 'it can\'t read config.json']);
  assert.deepEqual([file.provider, file.providerDetail], ['failed', 'it can\'t read config.json']);
});

test('a new copy with no provider yet is still a good start', async () => {
  const file = await says(null);
  assert.equal(file.provider, 'not set up');
  assert.ok(!('config' in file));
});
