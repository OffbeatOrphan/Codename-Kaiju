// Shared temp-folder redirect for unit tests that import modules reading/writing config/*.
// Keeps parallel unit tests isolated from the repo's config/ folder while still hitting real fs permissions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const REAL_CONFIG_DIR = path.join(REPO_ROOT, 'config');

export interface ConfigRedirect {
  tmpDir: string;
  real: {
    existsSync: typeof fs.existsSync;
    statSync: typeof fs.statSync;
    lstatSync: typeof fs.lstatSync;
    mkdirSync: typeof fs.mkdirSync;
    readFileSync: typeof fs.readFileSync;
    writeFileSync: typeof fs.writeFileSync;
    appendFileSync: typeof fs.appendFileSync;
    chmodSync: typeof fs.chmodSync;
    rmSync: typeof fs.rmSync;
    renameSync: typeof fs.renameSync;
    unlinkSync: typeof fs.unlinkSync;
  };
  restore(): void;
}

export function redirectConfigDir(
  prefix: string,
  hooks: { onRename?: (from: string, to: string) => void } = {}
): ConfigRedirect {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const mapPath = (p: fs.PathLike): fs.PathLike => {
    const s = String(p);
    if (s === REAL_CONFIG_DIR) return tmpDir;
    if (s.startsWith(REAL_CONFIG_DIR + path.sep)) return path.join(tmpDir, s.slice(REAL_CONFIG_DIR.length + 1));
    return p;
  };

  const real = {
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    lstatSync: fs.lstatSync,
    mkdirSync: fs.mkdirSync,
    readFileSync: fs.readFileSync,
    openSync: fs.openSync,
    writeFileSync: fs.writeFileSync,
    appendFileSync: fs.appendFileSync,
    chmodSync: fs.chmodSync,
    rmSync: fs.rmSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
  };

  mock.method(fs, 'existsSync', (p: fs.PathLike) => real.existsSync(mapPath(p)));
  mock.method(fs, 'statSync', (p: fs.PathLike, ...rest: unknown[]) =>
    (real.statSync as (...a: unknown[]) => fs.Stats)(mapPath(p), ...rest));
  mock.method(fs, 'lstatSync', (p: fs.PathLike, ...rest: unknown[]) =>
    (real.lstatSync as (...a: unknown[]) => fs.Stats)(mapPath(p), ...rest));
  mock.method(fs, 'mkdirSync', (p: fs.PathLike, ...rest: unknown[]) =>
    (real.mkdirSync as (...a: unknown[]) => unknown)(mapPath(p), ...rest));
  mock.method(fs, 'readFileSync', (p: fs.PathLike, ...rest: unknown[]) =>
    (real.readFileSync as (...a: unknown[]) => unknown)(mapPath(p), ...rest));
  mock.method(fs, 'openSync', (p: fs.PathLike, ...rest: unknown[]) =>
    (real.openSync as (...a: unknown[]) => number)(mapPath(p), ...rest));
  mock.method(fs, 'writeFileSync', (p: fs.PathLike, data: unknown, ...rest: unknown[]) =>
    (real.writeFileSync as (...a: unknown[]) => void)(mapPath(p), data, ...rest));
  mock.method(fs, 'appendFileSync', (p: fs.PathLike, data: unknown, ...rest: unknown[]) =>
    (real.appendFileSync as (...a: unknown[]) => void)(mapPath(p), data, ...rest));
  mock.method(fs, 'chmodSync', (p: fs.PathLike, mode: fs.Mode) => real.chmodSync(mapPath(p), mode));
  mock.method(fs, 'rmSync', (p: fs.PathLike, ...rest: unknown[]) =>
    (real.rmSync as (...a: unknown[]) => void)(mapPath(p), ...rest));
  mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    hooks.onRename?.(String(from), String(to));
    real.renameSync(mapPath(from), mapPath(to));
  });
  mock.method(fs, 'unlinkSync', (p: fs.PathLike) => real.unlinkSync(mapPath(p)));

  // The reads and writes that go on beside the app (the kept NZBs). Not undone by restore(): one that is still under
  // way then goes to the temp folder that is gone, never to the repo's config folder.
  const readdirSync = fs.readdirSync;
  mock.method(fs, 'readdirSync', (p: fs.PathLike, ...rest: unknown[]) =>
    (readdirSync as (...a: unknown[]) => unknown)(mapPath(p), ...rest));
  const later = fs.promises as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  for (const name of ['mkdir', 'stat', 'lstat', 'chmod', 'chown', 'open', 'readFile', 'writeFile', 'rm', 'unlink', 'utimes', 'lutimes']) {
    const asked = later[name].bind(fs.promises);
    later[name] = (p, ...rest) => asked(mapPath(p as fs.PathLike), ...rest);
  }
  const rename = later.rename.bind(fs.promises);
  later.rename = (from, to) => rename(mapPath(from as fs.PathLike), mapPath(to as fs.PathLike));

  return {
    tmpDir,
    real,
    restore() {
      mock.restoreAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
