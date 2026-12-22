// The .env file (Node's own loader, in place of the dotenv package): server.ts's very first import loads it, before the
// log that keeps its keys out (./utils/appLogFirst.js); a value the environment already sets is kept; without a .env
// Codename: Kaiju starts as before, saying nothing. Each start runs the server's own first imports in a process of its
// own, in a folder of its own.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/env-file.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SECRET = 'env-file-marked-secret-4471';

/** The modules a file imports, in order. */
const importsOf = (file: string): string[] =>
  [...fs.readFileSync(path.join(repo, 'src', file), 'utf8').matchAll(/^import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"];?$/gm)].map(m => m[1]);

/** server.ts's imports up to the log, run in a folder that holds `envFile` as its .env (none when undefined). */
function start(envFile: string | undefined, env: Record<string, string> = {}) {
  const imports = importsOf('server.ts');
  const firsts = imports.slice(0, imports.indexOf('./utils/appLogFirst.js') + 1)
    .map(m => pathToFileURL(path.join(repo, 'src', m.replace(/\.js$/, '.ts'))).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-env-file-'));
  try {
    if (envFile !== undefined) fs.writeFileSync(path.join(dir, '.env'), envFile);
    const code = `${firsts.map(m => `await import(${JSON.stringify(m)});`).join(' ')}
      console.log('PLAIN=' + process.env.KAIJU_ENV_TEST_PLAIN + ' SET=' + process.env.KAIJU_ENV_TEST_SET);
      console.log('KEY=' + process.env.KAIJU_ENV_TEST_KEY);`;
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(NODE_TEST_CONTEXT|NODE_OPTIONS)$/.test(k) && !k.startsWith('KAIJU_ENV_TEST_')));
    return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', code],
      { cwd: dir, env: { ...clean, ...env }, encoding: 'utf8', timeout: 60_000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the .env file is loaded first of all, before the log, by Node itself', () => {
  assert.deepEqual(importsOf('server.ts').slice(0, 2), ['./utils/envFile.js', './utils/appLogFirst.js']);
  assert.equal(importsOf('config/migrations.ts')[0], '../utils/envFile.js', 'the .env indexers are read from it');
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies.dotenv, undefined);
});

test('a .env file sets what the environment does not, and its keys are kept out of the log', () => {
  const r = start(`KAIJU_ENV_TEST_PLAIN=from-file\nKAIJU_ENV_TEST_SET=from-file\nKAIJU_ENV_TEST_KEY=${SECRET}\n`, { KAIJU_ENV_TEST_SET: 'from-env' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^PLAIN=from-file SET=from-env$/m);
  assert.match(r.stdout, /^KEY=/m);
  assert.ok(!r.stdout.includes(SECRET), `the key is kept out of the log: ${r.stdout}`);
});

test('without a .env file Codename: Kaiju starts as before and says nothing of it', () => {
  const r = start(undefined);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'PLAIN=undefined SET=undefined\nKEY=undefined\n');
});

test('a .env that can\'t be read is said in one line, and Codename: Kaiju starts all the same', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-env-file-folder-'));
  try {
    fs.mkdirSync(path.join(dir, '.env')); // a .env that is a folder: Node can't read it as a file
    const loader = pathToFileURL(path.join(repo, 'src', 'utils', 'envFile.ts')).href;
    const r = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', `await import(${JSON.stringify(loader)}); console.log('STARTED');`],
      { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'STARTED\n');
    assert.match(r.stderr, /^⚠️ {2}The \.env file couldn't be read, so none of its values are used: .+\n$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
