// How the tests that need the real Rust program find it (tests/integration/parity/reactor-binary.mjs), and that GitHub's
// `Distributor test` runs every one of them with the program it built, where none can be skipped.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/reactor-binary.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findReactorBinary, reactorForUnitTest } from '../integration/parity/reactor-binary.mjs';
import { REPO_ROOT } from './redirect-config.ts';

test('a named program is the only one taken, and a unit test fails when it is missing', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reactor-binary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const debug = path.join(root, 'distributor/target/debug/kaiju-distributor');
  const other = path.join(root, 'other');
  const gone = { KAIJU_REACTOR_BIN: path.join(root, 'gone') };

  assert.throws(() => reactorForUnitTest(gone, root), /not found[\s\S]*\/gone/);
  const none = reactorForUnitTest({}, root);
  // The image itself has the program at /app: there nothing is skipped.
  if (!none.bin) assert.match(String(none.skip), /not built here/);

  fs.mkdirSync(path.dirname(debug), { recursive: true });
  for (const file of [debug, other]) fs.writeFileSync(file, '');
  assert.deepEqual(reactorForUnitTest({}, root), { bin: debug, skip: false });
  assert.equal(findReactorBinary({ KAIJU_REACTOR_BIN: other }, root), other);
  assert.throws(() => findReactorBinary(gone, root), /not found/, 'never another one in its place');
  assert.throws(() => reactorForUnitTest(gone, root), /not found/);
});

test('GitHub runs every test that needs the program, with the one it built', () => {
  const uses = (dir: string) => fs.readdirSync(path.join(REPO_ROOT, dir))
    .filter(f => /\.(?:test\.ts|mjs)$/.test(f) && !['reactor-binary.test.ts', 'reactor-binary.mjs', 'kaiju-reactor-world.mjs'].includes(f))
    .map(f => `${dir}/${f}`)
    .filter(f => /reactor-binary\.mjs|kaiju-reactor-world\.mjs/.test(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')));
  const files = [...uses('tests/integration/parity'), ...uses('tests/unit')].sort();
  assert.deepEqual(files, [
    'tests/integration/parity/episode-picking.mjs', 'tests/integration/parity/kaiju-archives.mjs',
    'tests/unit/safeguard-3-holes-lifecycle.test.ts', 'tests/unit/safeguard-3-tls-decouple.test.ts',
  ]);
  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/distributor.yml'), 'utf8');
  const job = workflow.split(/^(?=  [\w-]+:\n)/m).find(j => j.startsWith('  go:\n')) ?? '';
  const steps = job.split(/^(?=      - )/m);
  const step = steps.find(s => s.includes('--test-force-exit')) ?? '';
  assert.match(step, /KAIJU_REACTOR_BIN: \$\{\{ github\.workspace \}\}\/distributor\/target\/debug\/kaiju-distributor\n/);
  for (const file of files) assert.ok(step.includes(` ${file}`), file);
  assert.ok(steps.indexOf(step) > steps.findIndex(s => /run: cargo build --locked --bin kaiju-distributor\n/.test(s)), 'built first');
});
