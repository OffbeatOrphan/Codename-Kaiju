// Newly created secret-bearing config files (users.json, config.json) must be owner-only (0600),
// matching streamLinks.ts and recovery.ts. Existing files keep their mode on overwrite.
// Writes to config/users.json and config/config.json are redirected to a temp dir so parallel unit
// tests never race on the repo's shared config folder, while still hitting real fs permissions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, mock, after } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REAL_CONFIG_FILE = path.join(repoRoot, 'config', 'config.json');
const REAL_USERS_FILE = path.join(repoRoot, 'config', 'users.json');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-secret-mode-'));
const mapPath = (p: fs.PathLike): fs.PathLike => {
  const s = String(p);
  if (s === REAL_CONFIG_FILE || s.startsWith(`${REAL_CONFIG_FILE}.`)) return path.join(tmpDir, path.basename(s));
  if (s === REAL_USERS_FILE || s.startsWith(`${REAL_USERS_FILE}.`)) return path.join(tmpDir, path.basename(s));
  return p;
};

const real = {
  existsSync: fs.existsSync,
  statSync: fs.statSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  rmSync: fs.rmSync,
  renameSync: fs.renameSync,
  unlinkSync: fs.unlinkSync,
};

const prevUmask = process.umask(0o022);
mock.method(fs, 'existsSync', (p: fs.PathLike) => real.existsSync(mapPath(p)));
mock.method(fs, 'statSync', (p: fs.PathLike, ...rest: unknown[]) =>
  (real.statSync as (...a: unknown[]) => fs.Stats)(mapPath(p), ...rest));
mock.method(fs, 'readFileSync', (p: fs.PathLike, ...rest: unknown[]) =>
  (real.readFileSync as (...a: unknown[]) => unknown)(mapPath(p), ...rest));
mock.method(fs, 'writeFileSync', (p: fs.PathLike, data: unknown, ...rest: unknown[]) =>
  (real.writeFileSync as (...a: unknown[]) => void)(mapPath(p), data, ...rest));
mock.method(fs, 'rmSync', (p: fs.PathLike, ...rest: unknown[]) =>
  (real.rmSync as (...a: unknown[]) => void)(mapPath(p), ...rest));
mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) =>
  real.renameSync(mapPath(from), mapPath(to)));
mock.method(fs, 'unlinkSync', (p: fs.PathLike) => real.unlinkSync(mapPath(p)));

after(() => {
  mock.restoreAll();
  process.umask(prevUmask);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('newly created users.json gets mode 0o600', async () => {
  const usersPath = path.join(tmpDir, 'users.json');
  await import('../../src/auth/auth.ts');
  assert.equal(real.statSync(usersPath).mode & 0o777, 0o600);
});

test('newly created config.json gets mode 0o600, and overwrite preserves existing mode', async () => {
  const configPath = path.join(tmpDir, 'config.json');
  const { configData, saveConfigFile } = await import('../../src/config/schema.ts');
  assert.equal(real.statSync(configPath).mode & 0o777, 0o600);

  fs.chmodSync(configPath, 0o640);
  saveConfigFile(configData);
  assert.equal(real.statSync(configPath).mode & 0o777, 0o640);
});
