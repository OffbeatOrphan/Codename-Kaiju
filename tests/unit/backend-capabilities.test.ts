// Pins what the Backend declares it can do, which one BACKEND_ID gives, and where its program is looked for.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activeBackendId, createBackend, getActiveBackend, resolveReactorBin } from '../../src/backends/index.ts';
import { backendCapabilities } from '../../src/backends/capabilities.ts';
import { reactorBinCandidates } from '../../src/backends/kaiju.ts';

const ENV = ['BACKEND_ID', 'KAIJU_REACTOR_BIN', 'KAIJU_DISTRIBUTOR_BIN'];
const saved = new Map(ENV.map(name => [name, process.env[name]]));
let root: string;
beforeEach(() => {
  for (const name of ENV) delete process.env[name];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reactor-bin-'));
});
afterEach(() => {
  for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  fs.rmSync(root, { recursive: true, force: true });
});

test('the Backend is the Yamata Reactor, which runs the Play entry and serves over its socket', () => {
  assert.equal(getActiveBackend().id, 'kaiju');
  assert.equal(getActiveBackend().label, 'Yamata Reactor');
  assert.equal(createBackend(), getActiveBackend(), 'one shared instance');
  assert.deepEqual({ ...backendCapabilities() }, { playEntry: true, socketStream: true });
  assert.deepEqual({ ...getActiveBackend().capabilities }, { ...backendCapabilities() });
});

test('a BACKEND_ID left over from an older Version (altmount) or unknown still gives the Yamata Reactor', () => {
  for (const id of ['altmount', 'nzbdav', '', ' kaiju ']) {
    process.env.BACKEND_ID = id;
    assert.equal(activeBackendId(), 'kaiju', JSON.stringify(id));
    assert.equal(getActiveBackend().id, 'kaiju');
  }
});

test('the program: the image\'s, its older place, then a build of this checkout, before and after distributor/rust/ moves up', () => {
  const app = path.join(root, 'app'), repo = path.join(root, 'repo');
  const candidates = reactorBinCandidates(app, repo);
  assert.deepEqual(candidates.map(c => path.relative(root, c)), [
    'app/kaiju-distributor',
    'app/yamata-reactor/kaiju-distributor',
    'repo/distributor/target/release/kaiju-distributor',
    'repo/distributor/target/debug/kaiju-distributor',
    'repo/distributor/rust/target/release/kaiju-distributor',
    'repo/distributor/rust/target/debug/kaiju-distributor',
  ]);
  assert.equal(resolveReactorBin(undefined, candidates), candidates[0], 'none is there: the image\'s place is named');
  // Last to first: each one there wins over those after it. A folder of that name is no program.
  fs.mkdirSync(candidates[0], { recursive: true });
  for (const bin of candidates.slice(1).reverse()) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '');
    assert.equal(resolveReactorBin(undefined, candidates), bin);
  }
  process.env.KAIJU_DISTRIBUTOR_BIN = '/named/by/the/older/name';
  assert.equal(resolveReactorBin(undefined, candidates), '/named/by/the/older/name');
  process.env.KAIJU_REACTOR_BIN = '/named/by/the/environment';
  assert.equal(resolveReactorBin(undefined, candidates), '/named/by/the/environment');
  assert.equal(resolveReactorBin('/asked/for', candidates), '/asked/for');
});
