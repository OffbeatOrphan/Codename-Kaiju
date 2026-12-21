// HEALTH_CHECK_NNTP_* env vars were removed: Usenet providers come from config.json only.
// Setting HEALTH_CHECK_NNTP_* must neither inject a provider nor mark an empty config as populated.
// Run: node --import tsx --test tests/unit/health-check-nntp-env-removed.test.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { config, configData } from '../../src/config/index.ts';
import type { UsenetProvider } from '../../src/types.ts';

const savedHealthChecks = configData.healthChecks;
after(() => {
  configData.healthChecks = savedHealthChecks;
});

const NNTP_ENV = {
  HEALTH_CHECK_NNTP_HOST: 'news.env.example',
  HEALTH_CHECK_NNTP_PORT: '563',
  HEALTH_CHECK_NNTP_TLS: 'true',
  HEALTH_CHECK_NNTP_USER: 'env-user',
  HEALTH_CHECK_NNTP_PASS: 'env-pass',
};

function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const prev = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('HEALTH_CHECK_NNTP_* env vars are ignored when configData.healthChecks is absent', () => {
  delete configData.healthChecks;
  withEnv(NNTP_ENV, () => {
    const hc = config.healthChecks;
    assert.ok(hc);
    assert.deepEqual(hc.providers, []);
    assert.equal(hc.verifyTlsCertificates, true);
    assert.ok(typeof hc.maxTotalConnections === 'number' && hc.maxTotalConnections > 0);
  });
});

test('HEALTH_CHECK_NNTP_* env vars are ignored and saved healthChecks.providers are preserved', () => {
  const savedProvider: UsenetProvider = {
    id: 'saved-1',
    name: 'Saved Pool',
    host: 'news.saved.example',
    port: 563,
    useTLS: true,
    username: 'saved-user',
    password: 'saved-password',
    enabled: true,
    type: 'pool',
  };
  configData.healthChecks = {
    providers: [savedProvider],
    maxTotalConnections: 12,
    verifyTlsCertificates: false,
  };
  withEnv(NNTP_ENV, () => {
    const hc = config.healthChecks;
    assert.ok(hc);
    assert.deepEqual(hc.providers, [savedProvider]);
    assert.equal(hc.maxTotalConnections, 12);
    assert.equal(hc.verifyTlsCertificates, false);
  });
});

test('startup does not log HEALTH_CHECK_NNTP_* as active overrides and counts empty config as emptied', () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-no-nntp-env-'));
  try {
    fs.cpSync(path.join(repo, 'src'), path.join(app, 'src'), { recursive: true });
    for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(repo, f), path.join(app, f));
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
    fs.mkdirSync(path.join(app, 'config'));
    fs.writeFileSync(path.join(app, 'config', 'config.json'), JSON.stringify({ indexers: [] }));

    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(HEALTH_CHECK_NNTP_|NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)),
    );
    const code = `
      const { config } = await import('./src/config/index.ts');
      const { settingsEmptied } = await import('./src/setup/setupState.ts');
      console.log('RESULT ' + JSON.stringify({ providers: config.healthChecks.providers, emptied: settingsEmptied(true) }));
    `;
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: app,
      env: { ...cleanEnv, ...NNTP_ENV },
      encoding: 'utf8',
    });
    const line = r.stdout.split('\n').find(l => l.startsWith('RESULT '));
    assert.ok(r.status === 0 && line, `startup failed (${r.status}):\n${r.stdout}${r.stderr}`);
    const parsed = JSON.parse(line.slice('RESULT '.length)) as { providers: unknown[]; emptied: boolean };
    assert.deepEqual(parsed.providers, []);
    assert.equal(parsed.emptied, true);
    assert.doesNotMatch(r.stdout + r.stderr, /HEALTH_CHECK_NNTP_/);
  } finally {
    fs.rmSync(app, { recursive: true, force: true });
  }
});
