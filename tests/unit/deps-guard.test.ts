// The check before a test run (scripts/deps-guard.mjs): the right Node, and the packages package-lock.json names.
// Each case is a made-up checkout in a temporary folder, with the real script and package.json's real scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = 'scripts/deps-guard.mjs';
const NODE = Number(process.versions.node.split('.')[0]);

type Packages = Record<string, object>;
const LOCKED: Packages = {
  'node_modules/mothra': { version: '2.0.0' },
  'node_modules/mothra/node_modules/egg': { version: '1.1.0' },
  'node_modules/for-another-computer': { version: '1.0.0', optional: true },
};
const INSTALLED: Packages = {
  'node_modules/mothra': { version: '2.0.0' },
  'node_modules/mothra/node_modules/egg': { version: '1.1.0' },
};

interface Checkout { node?: number; installed?: Packages; ui?: Packages }

function inCheckout({ node = NODE, installed = INSTALLED, ui = INSTALLED }: Checkout, command: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ck-deps-guard-'));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  try {
    if (existsSync(join(REPO, SCRIPT))) cpSync(join(REPO, SCRIPT), join(dir, SCRIPT));
    cpSync(join(REPO, 'package.json'), join(dir, 'package.json'));
    write('Dockerfile', `ARG VERSION=\nFROM node:${node}-alpine AS runtime\n`);
    for (const [folder, packages] of [['', installed], ['ui/', ui]] as const) {
      write(`${folder}package-lock.json`, JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'made-up' }, ...LOCKED } }));
      write(`${folder}node_modules/.package-lock.json`, JSON.stringify({ lockfileVersion: 3, packages }));
      for (const [path, pkg] of Object.entries(packages)) write(`${folder}${path}/package.json`, JSON.stringify(pkg));
    }
    const r = spawnSync(command[0], command.slice(1), { cwd: dir, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const guard = (checkout: Checkout, ...folders: string[]) => inCheckout(checkout, [process.execPath, SCRIPT, ...folders]);

test('the right Node and the packages of the lockfile: passes and says nothing', () => {
  assert.deepEqual(guard({}, '.', 'ui'), { status: 0, out: '' });
});

test('an older package than the lockfile: refused, with both versions and what to run', () => {
  const { status, out } = guard({ installed: { ...INSTALLED, 'node_modules/mothra': { version: '1.9.0' } } });
  assert.equal(status, 1);
  assert.match(out, /mothra: 1\.9\.0 is installed, package-lock\.json has 2\.0\.0/);
  assert.match(out, /Run `npm ci`/);
});

test('a missing package: refused; a missing optional one (made for another computer) is fine', () => {
  const { status, out } = guard({ installed: { 'node_modules/mothra': { version: '2.0.0' } } });
  assert.equal(status, 1);
  assert.match(out, /mothra\/node_modules\/egg: not installed, package-lock\.json has 1\.1\.0/);
  assert.match(out, /Run `npm ci`/);
  assert.doesNotMatch(out, /for-another-computer/);
});

test('a package the lockfile no longer has: refused', () => {
  const { status, out } = guard({ installed: { ...INSTALLED, 'node_modules/left-over': { version: '3.0.0' } } });
  assert.equal(status, 1);
  assert.match(out, /left-over: 3\.0\.0 is installed, package-lock\.json does not have it/);
});

test('nothing installed at all: refused in a short message', () => {
  const { status, out } = guard({ installed: {} });
  assert.equal(status, 1);
  assert.match(out, /Run `npm ci`/);
});

test("the settings app's packages: checked when asked for, with its own command", () => {
  const stale = { ui: { ...INSTALLED, 'node_modules/mothra': { version: '1.9.0' } } };
  assert.equal(guard(stale).status, 0);
  const { status, out } = guard(stale, '.', 'ui');
  assert.equal(status, 1);
  assert.match(out, /Run `npm --prefix ui ci`/);
});

test("another Node than the Dockerfile's: refused, with both versions and how to switch", () => {
  const { status, out } = guard({ node: NODE + 1 });
  assert.equal(status, 1);
  assert.ok(out.includes(`This is Node ${process.versions.node}, but the tests need Node ${NODE + 1}`), out);
  assert.ok(out.includes(`nvm install ${NODE + 1}`), out);
});

test("every test command of package.json stops there, before it runs anything", () => {
  const scripts = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).scripts;
  for (const name of ['check', 'test:unit', 'typecheck:tests', 'test:integration', 'test:a4']) {
    const { status, out } = inCheckout({ installed: {} }, ['npm', 'run', name]);
    assert.notEqual(status, 0, name);
    assert.match(out, /The tests did not start/, `${name}: ${scripts[name]}`);
  }
});
