// The tuning numbers follow the dev switch. The play-time world proves each through
// the play (tests/integration/dev-switch-tuning.mjs); here: the self-redirect limit through the keep-alive that uses it,
// the user settings env can set working with the switch off, and the two files a user and a developer read.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Request } from 'express';
import { configData, config } from '../../src/config/index.ts';
import { keepAlive } from '../../src/play/keepAlive.ts';
import { userAgent } from '../../src/userAgent.ts';
import { TUNING_NUMBERS, tuningInt } from '../../src/config/tuning.ts';

const saved = { dev: configData.devDiagnostics, hc: configData.healthChecks };
after(() => { configData.devDiagnostics = saved.dev; configData.healthChecks = saved.hc; });

/** Run fn with these env vars set, then put the old values back. */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const old = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('the self-redirect limit follows the dev switch: a request after 3 self-redirects whose time is up', () => {
  // A request after a self-redirect has the ExoPlayer budget, 8 s; this one started 10 s ago.
  const timeUp = () => keepAlive({} as Request, 3, Date.now() - 10_000).timeUp();
  withEnv({ PLAY_MAX_SELF_REDIRECTS: '3' }, () => {
    configData.devDiagnostics = false;
    assert.equal(timeUp(), true, 'switch off: the limit is 500, so it answers with a self-redirect');
    configData.devDiagnostics = true;
    assert.equal(timeUp(), false, 'switch on: the limit the env sets is reached, so it waits on');
  });
});

test('a self-redirect limit below 1 or not a number keeps the default, 500 (tuningInt)', () => {
  const timeUp = () => keepAlive({} as Request, 3, Date.now() - 10_000).timeUp();
  configData.devDiagnostics = true;
  for (const value of ['0', '-3', 'many']) {
    withEnv({ PLAY_MAX_SELF_REDIRECTS: value }, () => {
      assert.equal(timeUp(), true, `${value}: the limit is 500, so it answers with a self-redirect`);
    });
  }
});

test('tuningInt: the value at or above its minimum with the dev switch on, else the fallback', () => {
  withEnv({ PLAY_CANDIDATE_COUNT: '7' }, () => {
    configData.devDiagnostics = false;
    assert.equal(tuningInt('PLAY_CANDIDATE_COUNT', 3), 3, 'switch off');
    configData.devDiagnostics = true;
    assert.equal(tuningInt('PLAY_CANDIDATE_COUNT', 3), 7, 'switch on');
    assert.equal(tuningInt('PLAY_CANDIDATE_COUNT', 3, 8), 3, 'below its minimum');
  });
  assert.equal(tuningInt('PLAY_CANDIDATE_COUNT', 3), 3, 'unset');
});

test('the slow-click time is a saved setting, 5 s when nothing is saved; its env number overrides it with the dev switch on only', () => {
  const play = configData.play;
  try {
    configData.devDiagnostics = false;
    configData.play = {};
    assert.equal(config.play!.slowClickSeconds, 5);
    configData.play = { slowClickSeconds: 12 };
    withEnv({ PLAY_FIRST_SOURCE_SWITCH_MS: '2000' }, () => {
      assert.equal(config.play!.slowClickSeconds, 12, 'switch off');
      configData.devDiagnostics = true;
      assert.equal(config.play!.slowClickSeconds, 2, 'switch on');
    });
    configData.play = { slowClickSeconds: 900 };
    assert.equal(config.play!.slowClickSeconds, 50, 'written by hand in config.json: still within a first request');
  } finally { configData.play = play; }
});

test('the numbers of the deleted video proxy and of AltMount\'s prepare are gone: set in env, nothing names or reads them', () => {
  for (const name of ['ALTMOUNT_PREPARE_TIMEOUT', 'PLAY_STREAM_MAX_RECONNECTS', 'STREAM_MAX_RECONNECTS']) {
    assert.ok(!(TUNING_NUMBERS as readonly string[]).includes(name), name);
  }
  assert.ok(!('altmountPrepareTimeout' in config));
});

test('the user settings env can set work with the dev switch off', () => {
  configData.devDiagnostics = false;
  delete configData.healthChecks;
  withEnv({
    SEARCH_TIMEOUT: '20',
    CODENAME_KAIJU_USER_AGENT: 'SomeAgent/1.0',
  }, () => {
    assert.equal(config.searchTimeoutOverride, 20, "the indexers' search timeout");
    assert.equal(userAgent(), 'SomeAgent/1.0', 'the User-Agent override');
  });
});

test('.env.example names no tuning number, and DEVELOPING.md explains each and the dev switch', () => {
  const example = fs.readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
  const developing = fs.readFileSync(new URL('../../DEVELOPING.md', import.meta.url), 'utf8');
  for (const name of TUNING_NUMBERS) {
    assert.ok(!new RegExp(`\\b${name}\\b`).test(example), `.env.example names ${name}`);
    assert.ok(developing.includes(`\`${name}\``), `DEVELOPING.md does not explain ${name}`);
  }
  assert.match(developing, /^## The dev switch$/m);
  assert.match(developing, /devDiagnostics/);
});
