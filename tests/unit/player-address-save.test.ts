// Alternating player addresses on one profile coalesce users.json writes instead of rewriting on every request,
// the deferred save timer is unref'd so it never keeps Node alive, and SIGTERM flushes queued updates.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { REPO_ROOT, redirectConfigDir } from './redirect-config.ts';

let usersRenameCount = 0;
const redirected = redirectConfigDir('ck-player-addr-', {
  onRename: (_from, to) => {
    if (path.basename(to) === 'users.json') usersRenameCount++;
  },
});

const auth = await import('../../src/auth/auth.ts');
const { linksOf, rememberPlayerAddress } = await import('../../src/config/deviceProfiles.ts');

const { user } = await auth.createLogin('viewer', 'synthetic-password-1');
const manifestKey = user.manifests[0].id;

after(() => redirected.restore());

function makeTempApp(): string {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-player-child-'));
  fs.cpSync(path.join(REPO_ROOT, 'src'), path.join(appDir, 'src'), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO_ROOT, f), path.join(appDir, f));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(appDir, 'node_modules'));
  fs.mkdirSync(path.join(appDir, 'config'));
  return appDir;
}

const cleanChildEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RESET_PASSWORD|NODE_TEST_CONTEXT|NODE_OPTIONS)/.test(k)));

test('first rememberPlayerAddress saves at once (clearing any armed timer), then alternating A <-> B coalesces into one deferred save', t => {
  const addrA = 'http://192.168.1.10:1337';
  const addrB = 'http://192.168.1.20:1337';

  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    usersRenameCount = 0;

    // A profile's first request arms lastUsedSaveTimer via updateManifestLastUsed, then persists first-seen playerAddress via commit()
    auth.updateManifestLastUsed(manifestKey);
    rememberPlayerAddress(manifestKey, addrA);
    assert.equal(linksOf(user.id)[0].playerAddress, addrA);
    assert.equal(usersRenameCount, 1, 'first seen playerAddress is written once so restarts preserve it');
    const initialSaved = JSON.parse(redirected.real.readFileSync(path.join(redirected.tmpDir, 'users.json'), 'utf8') as string);
    assert.equal(initialSaved.users[0].manifests[0].playerAddress, addrA);

    // Because commit() cleared the already-armed timer, 60 s later produces no redundant write
    t.mock.timers.tick(60_000);
    assert.equal(usersRenameCount, 1, 'commit() cancels any pending deferred timer so no redundant save fires 60 s later');

    // Subsequent alternating requests (B -> A -> B) never rewrite users.json synchronously
    usersRenameCount = 0;
    auth.updateManifestLastUsed(manifestKey);

    rememberPlayerAddress(manifestKey, addrB);
    assert.equal(linksOf(user.id)[0].playerAddress, addrB);
    auth.updateManifestLastUsed(manifestKey);

    rememberPlayerAddress(manifestKey, addrA);
    assert.equal(linksOf(user.id)[0].playerAddress, addrA);

    rememberPlayerAddress(manifestKey, addrB);
    assert.equal(linksOf(user.id)[0].playerAddress, addrB);

    assert.equal(usersRenameCount, 0, 'alternating B -> A -> B must not synchronously rewrite users.json');

    // One deferred save flushes the latest value after 60s
    t.mock.timers.tick(60_000);
    assert.equal(usersRenameCount, 1, 'coalesced into a single deferred users.json write');
    const saved = JSON.parse(redirected.real.readFileSync(path.join(redirected.tmpDir, 'users.json'), 'utf8') as string);
    assert.equal(saved.users[0].manifests[0].playerAddress, addrB);

    // Repeating the same unchanged address schedules no new write
    rememberPlayerAddress(manifestKey, addrB);
    t.mock.timers.tick(60_000);
    assert.equal(usersRenameCount, 1, 'unchanged address schedules no additional write');
  } finally {
    t.mock.timers.reset();
  }
});

test('deferred users.json save timer is unref\'d and does not keep Node alive', () => {
  const appDir = makeTempApp();
  try {
    const result = spawnSync(
      process.execPath,
      [
        '--import', 'tsx', '--input-type=module', '-e',
        [
          "const auth = await import('./src/auth/auth.ts');",
          "const dp = await import('./src/config/deviceProfiles.ts');",
          "const { user } = await auth.createLogin('viewer', 'synthetic-password-1');",
          "const key = user.manifests[0].id;",
          "auth.updateManifestLastUsed(key);",
          "dp.rememberPlayerAddress(key, 'http://192.168.1.10:1337');",
          "dp.rememberPlayerAddress(key, 'http://192.168.1.20:1337');",
          "console.log('EXITED_CLEANLY');",
        ].join(' '),
      ],
      { cwd: appDir, env: cleanChildEnv(), encoding: 'utf8', timeout: 5000 }
    );

    assert.equal(result.signal, null, `child process should exit promptly without timing out (stdout: ${result.stdout}, stderr: ${result.stderr})`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /EXITED_CLEANLY/);
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});

test('SIGTERM shutdown handler flushes a queued deferred playerAddress update to users.json before exit', () => {
  const appDir = makeTempApp();
  try {
    const result = spawnSync(
      process.execPath,
      [
        '--import', 'tsx', '--input-type=module', '-e',
        [
          "const fs = await import('node:fs');",
          "const auth = await import('./src/auth/auth.ts');",
          "const dp = await import('./src/config/deviceProfiles.ts');",
          "const { installShutdownHandlers } = await import('./src/shutdown.ts');",
          "installShutdownHandlers(async () => {});",
          "const { user } = await auth.createLogin('viewer', 'synthetic-password-1');",
          "const key = user.manifests[0].id;",
          "dp.rememberPlayerAddress(key, 'http://192.168.1.10:1337');",
          "dp.rememberPlayerAddress(key, 'http://192.168.1.20:1337');",
          "const before = JSON.parse(fs.readFileSync('./config/users.json', 'utf8')).users[0].manifests[0].playerAddress;",
          "if (before !== 'http://192.168.1.10:1337') throw new Error('expected deferred write before SIGTERM, got ' + before);",
          "process.kill(process.pid, 'SIGTERM');",
          "setTimeout(() => {}, 10_000);",
        ].join(' '),
      ],
      { cwd: appDir, env: cleanChildEnv(), encoding: 'utf8', timeout: 5000 }
    );

    assert.equal(result.signal, null, `child should handle SIGTERM and exit 0 (stdout: ${result.stdout}, stderr: ${result.stderr})`);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(appDir, 'config', 'users.json'), 'utf8'));
    assert.equal(saved.users[0].manifests[0].playerAddress, 'http://192.168.1.20:1337', 'SIGTERM flushed queued playerAddress to disk');
  } finally {
    fs.rmSync(appDir, { recursive: true, force: true });
  }
});
