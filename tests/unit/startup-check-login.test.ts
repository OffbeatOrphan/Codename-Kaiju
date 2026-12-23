// The start-up check's login when the provider refuses it: a 481 or 482 can mean "still in
// use" in words Codename: Kaiju does not know, so it is sent once more, a minute later; one that speaks of a wrong or failed
// login is sent once only, as more could lock the account.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createKaijuBackend, setKaijuBackendForTests } from '../../src/backends/index.js';
import { testUsenetLogin, type LoginResult } from '../../src/health/usenetLoginTest.js';
import { startStartupCheck } from '../../src/setup/startupCheck.js';
import { captureLogs } from './capture-logs.ts';

/** What the app makes of one login the provider answers with `line`, asked through the Yamata Reactor. */
async function answered(line: string): Promise<LoginResult> {
  const [, code, message] = /^(\d{3}) (.*)$/.exec(line)!;
  setKaijuBackendForTests({
    ...createKaijuBackend({ getProviders: () => [] }),
    loginTest: async () => (code === '281' ? { ok: true, message } : { ok: false, code: Number(code), message }),
  });
  try {
    return await testUsenetLogin({ host: 'news.example', port: 563, useTLS: true, username: 'made-up', password: 'made-up' });
  } finally {
    setKaijuBackendForTests(null);
  }
}

/** When each login was sent, in seconds after the start, and what the file says in the end. */
async function start(t: { mock: typeof import('node:test').mock }, ...lines: string[]) {
  const answers = await Promise.all(lines.map(answered));
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-'));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const sent: number[] = [];
    let over = false;
    // Its log lines stay off stdout, or Node's test runner can fail to read this file's results.
    await captureLogs(async () => {
      void startStartupCheck({
        configDir, version: '0.1.2', settingsLost: () => null, altmount: async () => ({ ok: true, message: '' }),
        providerLogin: () => ({ host: 'news.example', port: 563, useTLS: true, username: 'made-up', password: 'made-up' }),
        testLogin: async () => { sent.push(Date.now() / 1000); return answers[Math.min(sent.length, answers.length) - 1]; },
      }).then(() => { over = true; });
      for (let s = 0; s < 400 && !over; s++) {
        for (let i = 0; i < 20; i++) await Promise.resolve();
        t.mock.timers.tick(1000);
      }
    });
    return { sent, provider: JSON.parse(fs.readFileSync(path.join(configDir, 'startup-check.json'), 'utf8')).provider };
  } finally {
    t.mock.timers.reset();
    fs.rmSync(configDir, { recursive: true });
  }
}

for (const line of ['481 Max connection count reached', '482 Too many simultaneous sessions', '481 Too many users logged in', '481 Already logged in']) {
  test(`"${line}" is tried once more, a minute later and within the helper's 3 minutes`, async t => {
    const good = await start(t, line, '281 welcome');
    assert.equal(good.provider, 'logged in');
    assert.equal(good.sent.length, 2);
    assert.ok(good.sent[1] >= 60 && good.sent[1] <= 90, String(good.sent));
    const bad = await start(t, line);
    assert.deepEqual([bad.provider, bad.sent.length], ['failed', 2]);
  });
}

for (const line of ['481 Authentication failed', '481 Too many failed logins', '482 Invalid username or password', '481 Wrong login', '481 incorrect credentials']) {
  test(`"${line}" is sent once`, async t => {
    assert.deepEqual(await start(t, line), { sent: [0], provider: 'failed' });
  });
}
