// The check of the packages Codename: Kaiju ships with (scripts/package-flaws.mjs, .github/workflows/package-flaws.yml).
// A stand-in npm answers as `npm audit --json` (npm 10.9, 2026-12-18) did: its reply's layout and, for no answer, its error's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(REPO, 'scripts/package-flaws.mjs');

const flaw = (name: string, id: string, severity: string) => ({
  name, severity, isDirect: false, effects: [], range: '<2.0.0', nodes: [`node_modules/${name}`], fixAvailable: true,
  via: [{ source: 1, name, dependency: name, title: `${name} has a flaw`, url: `https://github.com/advisories/${id}`, severity, range: '<2.0.0' }],
});
/** A package flagged only because it uses a flagged one: npm names that one, with no advisory of its own. */
const user = (name: string, of: string, severity: string) => ({ ...flaw(name, '', severity), via: [of] });
const reply = (...found: { name: string }[]) => ({
  auditReportVersion: 2, vulnerabilities: Object.fromEntries(found.map(f => [f.name, f])), metadata: { vulnerabilities: { total: found.length } },
});
const NO_ANSWER = { message: 'request to http://127.0.0.1:9/-/npm/v1/security/audits/quick failed', error: { summary: '', detail: '' } };

const reason = (folder: string, pkg: string, advisory: string) => ({ folder, package: pkg, advisory, reason: 'The app never loads it.' });

function check(app: object, settingsApp: object, reasons: object[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'ck-package-flaws-'));
  try {
    writeFileSync(join(dir, 'app.json'), JSON.stringify(app));
    writeFileSync(join(dir, 'ui.json'), JSON.stringify(settingsApp));
    writeFileSync(join(dir, 'reasons.json'), JSON.stringify(reasons));
    writeFileSync(join(dir, 'npm'), `#!/bin/sh\ncase "$PWD" in */ui) cat "${dir}/ui.json";; *) cat "${dir}/app.json";; esac\nexit 1\n`);
    chmodSync(join(dir, 'npm'), 0o755);
    const r = spawnSync(process.execPath, [SCRIPT, join(dir, 'reasons.json')], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, PACKAGE_FLAWS_WAIT_MS: '0' },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('no known flaw passes', () => {
  const r = check(reply(), reply());
  assert.equal(r.status, 0, r.out);
});

for (const severity of ['high', 'critical']) {
  test(`a new ${severity} flaw fails, and is named`, () => {
    const r = check(reply(flaw('left', 'GHSA-aaaa-bbbb-cccc', severity), user('right', 'left', severity)), reply());
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /left.*GHSA-aaaa-bbbb-cccc/);
  });
}

test("a new high flaw in the settings app's packages fails too", () => {
  const r = check(reply(), reply(flaw('left', 'GHSA-aaaa-bbbb-cccc', 'high')));
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /ui: left/);
});

test('a moderate or low flaw is named and passes', () => {
  const r = check(reply(flaw('left', 'GHSA-aaaa-bbbb-cccc', 'moderate'), flaw('up', 'GHSA-dddd-eeee-ffff', 'low')), reply());
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /GHSA-aaaa-bbbb-cccc/);
});

test('a flaw written down with its reason passes, and the reason is shown', () => {
  const r = check(reply(flaw('left', 'GHSA-aaaa-bbbb-cccc', 'high')), reply(), [reason('.', 'left', 'GHSA-aaaa-bbbb-cccc')]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /The app never loads it\./);
});

test('a reason covers only its own flaw, package and folder', () => {
  const found = flaw('left', 'GHSA-aaaa-bbbb-cccc', 'high');
  for (const other of [reason('.', 'left', 'GHSA-dddd-eeee-ffff'), reason('.', 'right', 'GHSA-aaaa-bbbb-cccc'), reason('ui', 'left', 'GHSA-aaaa-bbbb-cccc')]) {
    assert.equal(check(reply(found), reply(), [other]).status, 1);
  }
});

test('an entry without a reason covers nothing', () => {
  const r = check(reply(flaw('left', 'GHSA-aaaa-bbbb-cccc', 'high')), reply(), [{ ...reason('.', 'left', 'GHSA-aaaa-bbbb-cccc'), reason: ' ' }]);
  assert.equal(r.status, 1, r.out);
});

test('no answer about the flaws is no pass', () => {
  for (const [app, ui] of [[NO_ANSWER, reply()], [reply(), NO_ANSWER]]) {
    const r = check(app, ui);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /no answer/i);
  }
});

// The lock file's numbers are what npm asks about: a number that is not the file's own asks about another package.
for (const lock of ['package-lock.json', 'ui/package-lock.json']) {
  test(`${lock} gives each package the number of the file it installs`, () => {
    const packages: Record<string, { version?: string; resolved?: string }> = JSON.parse(readFileSync(join(REPO, lock), 'utf8')).packages;
    const wrong = Object.entries(packages).filter(([, p]) => p.resolved?.endsWith('.tgz') && !p.resolved.endsWith(`-${p.version}.tgz`)).map(([name]) => name);
    assert.deepEqual(wrong, []);
  });
}

// What scripts/unreachable-flaws.json says of tmp. When this fails, its reason no longer holds: update the package instead.
test("tmp is used only by the add-on SDK's command-line starter, which the app never loads", () => {
  const packages: Record<string, Record<string, Record<string, string> | undefined>> = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8')).packages;
  const usersOf = (name: string) => Object.entries(packages)
    .filter(([, p]) => ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(kind => p[kind]?.[name]))
    .map(([path]) => path);
  assert.deepEqual(usersOf('tmp'), ['node_modules/external-editor']);
  assert.deepEqual(usersOf('external-editor'), ['node_modules/inquirer']);
  assert.deepEqual(usersOf('inquirer'), ['node_modules/stremio-addon-sdk']);
  // The SDK as src/server.ts and src/addon/index.ts load it, with a router made, in a process of its own.
  const r = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `
    const { addonBuilder, getRouter } = require('stremio-addon-sdk');
    const addon = addonBuilder({ id: 'a.b', version: '1.0.0', name: 'a', description: 'a', resources: ['stream'], types: ['movie'], catalogs: [] });
    addon.defineStreamHandler(async () => ({ streams: [] }));
    getRouter(addon.getInterface());
    for (const file of Object.keys(require.cache)) console.log(file);`], { cwd: REPO, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const loaded = r.stdout.split('\n');
  assert.ok(loaded.some(file => file.includes('/stremio-addon-sdk/src/getRouter.js')), r.stdout);
  assert.deepEqual(loaded.filter(file => /\/node_modules\/(tmp|external-editor|inquirer)\//.test(file)), []);
});
