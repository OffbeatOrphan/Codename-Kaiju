// RESET_PASSWORD was removed in favour of "Forgot your login?" (src/auth/recovery.ts).
// Setting RESET_PASSWORD on startup must never alter an existing user's password or loginVersion.
// Run: node --import tsx --test tests/unit/auth-no-reset-password.test.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-no-reset-password-'));
fs.cpSync(path.join(repo, 'src'), path.join(app, 'src'), { recursive: true });
for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(repo, f), path.join(app, f));
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
fs.mkdirSync(path.join(app, 'config'));
after(() => fs.rmSync(app, { recursive: true, force: true }));

const USERS = path.join(app, 'config', 'users.json');
const ORIGINAL_PASSWORD = 'original-password-123';
const ATTEMPTED_PASSWORD = 'attempted-reset-456';
const ORIGINAL_HASH = bcrypt.hashSync(ORIGINAL_PASSWORD, 4);

function startWithResetEnv(resetValue: string) {
  const initial = {
    jwtSecret: 'synthetic-jwt-secret',
    signIn: true,
    deviceProfiles: true,
    users: [{
      id: 'user-1',
      username: 'alice',
      passwordHash: ORIGINAL_HASH,
      loginVersion: 2,
      createdAt: '2026-11-01T00:00:00.000Z',
      manifests: [{ id: '11111111-1111-4111-8111-111111111111', name: 'King of the Kaiju', createdAt: '2026-11-01T00:00:00.000Z' }],
    }],
  };
  fs.writeFileSync(USERS, JSON.stringify(initial, null, 2));
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(RESET_PASSWORD|NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)),
  );
  const code = `
    const auth = await import('./src/auth/auth.ts');
    const originalOk = !!(await auth.authenticateUser('alice', ${JSON.stringify(ORIGINAL_PASSWORD)}));
    const attemptedOk = !!(await auth.authenticateUser('alice', ${JSON.stringify(ATTEMPTED_PASSWORD)}));
    console.log('RESULT ' + JSON.stringify({ originalOk, attemptedOk }));
  `;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: app,
    env: { ...cleanEnv, RESET_PASSWORD: resetValue },
    encoding: 'utf8',
  });
  const line = r.stdout.split('\n').find(l => l.startsWith('RESULT '));
  assert.ok(r.status === 0 && line, `startup failed (${r.status}):\n${r.stdout}${r.stderr}`);
  const saved = JSON.parse(fs.readFileSync(USERS, 'utf8'));
  return {
    ...JSON.parse(line.slice('RESULT '.length)) as { originalOk: boolean; attemptedOk: boolean },
    savedHash: saved.users[0].passwordHash as string,
    savedLoginVersion: saved.users[0].loginVersion as number,
    log: r.stdout + r.stderr,
  };
}

for (const [label, value] of [
  ['single-user shorthand', ATTEMPTED_PASSWORD],
  ['username:password format', `alice:${ATTEMPTED_PASSWORD}`],
] as const) {
  test(`RESET_PASSWORD (${label}) does not alter the saved password on startup`, () => {
    const result = startWithResetEnv(value);
    assert.equal(result.originalOk, true, 'original password still signs in');
    assert.equal(result.attemptedOk, false, 'RESET_PASSWORD value does not sign in');
    assert.equal(result.savedHash, ORIGINAL_HASH, 'passwordHash is unchanged on disk');
    assert.equal(result.savedLoginVersion, 2, 'loginVersion is unchanged');
    assert.doesNotMatch(result.log, /has been reset via RESET_PASSWORD/i);
  });
}
