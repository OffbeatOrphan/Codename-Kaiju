// Monthly outdated and deprecated package check (scripts/package-staleness.mjs).
// A stand-in npm answers as `npm view <pkg> versions dist-tags --json` and
// `npm view <pkg>@<ver> deprecated --json` (npm 11.21, 2026-12-21) do: their JSON layouts
// when clean, when outdated/deprecated, on transient retries, and when the registry fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(REPO, 'scripts/package-staleness.mjs');

interface MockReply {
  status?: number;
  stdout?: string;
  stderr?: string;
}

interface PackageMeta {
  versions: string[];
  latest: string;
}

interface FolderFixture {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  locked?: Record<string, { version: string; deprecated?: string; name?: string }>;
  /** Registry metadata keyed by package name (or sequence of raw replies for retries/errors). */
  meta?: Record<string, PackageMeta | MockReply | MockReply[]>;
  /** Deprecation replies keyed by "<pkg>@<ver>" (string message, or raw reply/sequence). */
  deprecated?: Record<string, string | MockReply | MockReply[]>;
}

function makeLock(fixture: FolderFixture) {
  const packages: Record<string, Record<string, unknown>> = { '': { version: '0.6.0' } };
  for (const [key, info] of Object.entries(fixture.locked ?? {})) {
    const lockPath = key.startsWith('node_modules/') ? key : `node_modules/${key}`;
    packages[lockPath] = { ...info };
  }
  return { name: 'fixture', version: '0.6.0', lockfileVersion: 3, packages };
}

function normalizeMeta(fixture: FolderFixture) {
  const out: Record<string, MockReply[]> = {};
  for (const [name, locked] of Object.entries(fixture.locked ?? {})) {
    if (name.startsWith('node_modules/')) continue;
    if (!(name in (fixture.meta ?? {}))) {
      out[name] = [{
        status: 0,
        stdout: JSON.stringify({ versions: [locked.version], 'dist-tags': { latest: locked.version } }),
      }];
    }
  }
  for (const [name, entry] of Object.entries(fixture.meta ?? {})) {
    if (Array.isArray(entry)) {
      out[name] = entry;
    } else if ('versions' in entry && 'latest' in entry) {
      out[name] = [{
        status: 0,
        stdout: JSON.stringify({ versions: entry.versions, 'dist-tags': { latest: entry.latest } }),
      }];
    } else {
      out[name] = [entry];
    }
  }
  return out;
}

function normalizeDeprecated(fixture: FolderFixture) {
  const out: Record<string, MockReply[]> = {};
  for (const [spec, entry] of Object.entries(fixture.deprecated ?? {})) {
    if (Array.isArray(entry)) {
      out[spec] = entry;
    } else if (typeof entry === 'string') {
      out[spec] = [{ status: 0, stdout: JSON.stringify(entry) + '\n' }];
    } else {
      out[spec] = [entry];
    }
  }
  return out;
}

function runCheck(app: FolderFixture, ui: FolderFixture, extraArgs: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'ck-package-staleness-'));
  try {
    const repoDir = join(dir, 'repo');
    const uiDir = join(repoDir, 'ui');
    const binDir = join(dir, 'bin');
    mkdirSync(uiDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({
      name: 'fixture-app',
      version: '0.6.0',
      dependencies: app.dependencies ?? {},
      devDependencies: app.devDependencies ?? {},
    }));
    writeFileSync(join(repoDir, 'package-lock.json'), JSON.stringify(makeLock(app)));

    writeFileSync(join(uiDir, 'package.json'), JSON.stringify({
      name: 'fixture-ui',
      version: '0.6.0',
      dependencies: ui.dependencies ?? {},
      devDependencies: ui.devDependencies ?? {},
    }));
    writeFileSync(join(uiDir, 'package-lock.json'), JSON.stringify(makeLock(ui)));

    // Confirm neither folder has node_modules installed.
    assert.equal(existsSync(join(repoDir, 'node_modules')), false);
    assert.equal(existsSync(join(uiDir, 'node_modules')), false);

    const respPath = join(dir, 'responses.json');
    const countsDir = join(dir, 'counts');
    mkdirSync(countsDir, { recursive: true });
    writeFileSync(respPath, JSON.stringify({
      app: { meta: normalizeMeta(app), deprecated: normalizeDeprecated(app) },
      ui: { meta: normalizeMeta(ui), deprecated: normalizeDeprecated(ui) },
    }));

    // Stand-in npm supporting `npm view <pkg> versions dist-tags --json` and `npm view <pkg>@<ver> deprecated --json`.
    const fakeNpm = join(binDir, 'npm');
    writeFileSync(fakeNpm, `#!${process.execPath}
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const data = JSON.parse(fs.readFileSync(${JSON.stringify(respPath)}, 'utf8'));
const sideName = process.cwd().endsWith('/ui') ? 'ui' : 'app';
const side = data[sideName];
const [cmd, spec, field] = process.argv.slice(2);
if (cmd !== 'view') {
  process.stderr.write('unexpected npm command: ' + cmd + '\\n');
  process.exit(2);
}
const key = sideName + ':' + field + ':' + spec;
const keyFile = path.join(${JSON.stringify(countsDir)}, crypto.createHash('sha256').update(key).digest('hex') + '.cnt');
fs.appendFileSync(keyFile, '1\\n');
const idx = fs.readFileSync(keyFile, 'utf8').split('\\n').filter(Boolean).length - 1;

const table = field === 'deprecated' ? side.deprecated : side.meta;
const seq = table[spec];
if (!seq) {
  if (field === 'deprecated') process.exit(0);
  process.stderr.write('missing mock metadata for ' + spec + '\\n');
  process.exit(1);
}
const reply = seq[Math.min(idx, seq.length - 1)];
if (reply.stdout) process.stdout.write(reply.stdout);
if (reply.stderr) process.stderr.write(reply.stderr);
process.exit(reply.status ?? 0);
`);
    chmodSync(fakeNpm, 0o755);

    const r = spawnSync(process.execPath, [SCRIPT, '--root', repoDir, ...extraArgs], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH}`, PACKAGE_STALENESS_WAIT_MS: '0' },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('all runtime and dev packages up to date with no node_modules passes with clean summary', () => {
  const r = runCheck(
    {
      dependencies: { express: '^4.18.2' },
      devDependencies: { tsx: '^4.23.16' },
      locked: { express: { version: '4.22.3' }, tsx: { version: '4.23.16' } },
    },
    {
      dependencies: { react: '^19.3.1' },
      devDependencies: { vite: '^8.4.5' },
      locked: { react: { version: '19.3.1' }, vite: { version: '8.4.5' } },
    },
  );
  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, /0 minor\/patch updates, 0 deprecated, 0 major updates/);
});

test('catches outdated dependencies and devDependencies across . and ui without node_modules', () => {
  const r = runCheck(
    {
      dependencies: { axios: '^1.6.5' },
      devDependencies: { tsx: '^4.7.0', playwright: '1.66.1' },
      locked: {
        axios: { version: '1.22.0' },
        tsx: { version: '4.21.0' },
        playwright: { version: '1.66.1' },
      },
      meta: {
        axios: { versions: ['1.22.0', '1.22.1'], latest: '1.22.1' },
        tsx: { versions: ['4.21.0', '4.23.16'], latest: '4.23.16' },
        playwright: { versions: ['1.66.1', '1.67.0'], latest: '1.67.0' },
      },
    },
    {
      dependencies: { 'react-router': '^8.5.3' },
      devDependencies: { vite: '^8.4.0' },
      locked: {
        'react-router': { version: '8.5.3' },
        vite: { version: '8.4.0' },
      },
      meta: {
        'react-router': { versions: ['8.5.3', '8.5.5'], latest: '8.5.5' },
        vite: { versions: ['8.4.0', '8.4.5'], latest: '8.4.5' },
      },
    },
  );
  assert.equal(r.status, 1, r.out);
  assert.match(r.stdout, /axios: 1\.22\.0 -> 1\.22\.1 \(runtime\)/);
  assert.match(r.stdout, /playwright: 1\.66\.1 -> 1\.67\.0 \(dev\)/);
  assert.match(r.stdout, /tsx: 4\.21\.0 -> 4\.23\.16 \(dev\)/);
  assert.match(r.stdout, /react-router: 8\.5\.3 -> 8\.5\.5 \(runtime\)/);
  assert.match(r.stdout, /vite: 8\.4\.0 -> 8\.4\.5 \(dev\)/);
  assert.match(r.stdout, /5 minor\/patch updates, 0 deprecated, 0 major updates/);
});

test('major updates outside the current major (and 0.x minor jumps) are reported without failing', () => {
  const r = runCheck(
    {
      dependencies: { express: '^4.18.2', xml2js: '^0.6.2' },
      devDependencies: { '@types/node': '^24.19.5', typescript: '^5.3.3' },
      locked: {
        express: { version: '4.22.3' },
        xml2js: { version: '0.6.2' },
        '@types/node': { version: '24.19.5' },
        typescript: { version: '5.9.3' },
      },
      meta: {
        express: { versions: ['4.22.3', '5.3.0'], latest: '5.3.0' },
        xml2js: { versions: ['0.6.2', '0.7.0'], latest: '0.7.0' },
        '@types/node': { versions: ['24.19.5', '26.6.12'], latest: '26.6.12' },
        typescript: { versions: ['5.9.3', '7.1.2'], latest: '7.1.2' },
      },
    },
    {
      devDependencies: { typescript: '5.9' },
      locked: { typescript: { version: '5.9.3' } },
      meta: { typescript: { versions: ['5.9.3', '7.1.2'], latest: '7.1.2' } },
    },
  );
  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, /express: 4\.22\.3 -> latest 5\.3\.0 \(runtime\)/);
  assert.match(r.stdout, /xml2js: 0\.6\.2 -> latest 0\.7\.0 \(runtime\)/);
  assert.match(r.stdout, /@types\/node: 24\.19\.5 -> latest 26\.6\.12 \(dev\)/);
  assert.match(r.stdout, /0 minor\/patch updates, 0 deprecated, 5 major updates/);
});

test('catches a same-major patch update even when a newer major also exists', () => {
  const r = runCheck(
    {
      devDependencies: { '@types/node': '^24.19.5' },
      locked: { '@types/node': { version: '24.19.5' } },
      meta: {
        '@types/node': {
          versions: ['24.19.5', '24.19.6', '24.20.0-alpha.1', '26.6.12'],
          latest: '26.6.12',
        },
      },
    },
    {},
  );
  assert.equal(r.status, 1, r.out);
  assert.match(r.stdout, /@types\/node: 24\.19\.5 -> 24\.19\.6 \(dev, latest 26\.6\.12\)/);
  assert.match(r.stdout, /@types\/node: 24\.19\.5 -> latest 26\.6\.12 \(dev\)/);
  assert.match(r.stdout, /1 minor\/patch update, 0 deprecated, 1 major update/);
});

test('deprecated packages from lockfile and live registry in both . and ui fail and are deduplicated', () => {
  const r = runCheck(
    {
      dependencies: { 'old-direct': '^1.0.0', 'both-places': '^2.0.0' },
      locked: {
        'old-direct': { version: '1.0.0' },
        'both-places': { version: '2.0.0', deprecated: 'Old lockfile message' },
        'node_modules/old-direct/node_modules/nested-dep': { version: '0.4.0', deprecated: 'No longer maintained' },
      },
      deprecated: {
        'old-direct@1.0.0': 'Use new-direct instead',
        'both-places@2.0.0': 'Updated registry deprecation notice',
      },
    },
    {
      dependencies: { 'ui-old': '^3.0.0' },
      locked: {
        'ui-old': { version: '3.0.0' },
        'node_modules/ui-old/node_modules/@legacy/old-helper': {
          version: '1.2.3',
          deprecated: 'Moved to @modern/helper',
        },
      },
      deprecated: {
        'ui-old@3.0.0': 'Replaced by ui-new',
      },
    },
  );
  assert.equal(r.status, 1, r.out);
  assert.match(r.stdout, /old-direct@1\.0\.0 \(direct, registry\): Use new-direct instead/);
  assert.match(r.stdout, /both-places@2\.0\.0 \(direct, registry\): Updated registry deprecation notice/);
  assert.doesNotMatch(r.stdout, /Old lockfile message/);
  assert.match(r.stdout, /nested-dep@0\.4\.0 \(transitive, lockfile\): No longer maintained/);
  assert.match(r.stdout, /ui-old@3\.0\.0 \(direct, registry\): Replaced by ui-new/);
  assert.match(r.stdout, /@legacy\/old-helper@1\.2\.3 \(transitive, lockfile\): Moved to @modern\/helper/);
  assert.match(r.stdout, /0 minor\/patch updates, 5 deprecated, 0 major updates/);
});

test('recovers automatically when a transient npm registry error succeeds on retry', () => {
  const r = runCheck(
    {
      dependencies: { express: '^4.18.2' },
      locked: { express: { version: '4.22.3' } },
      meta: {
        express: [
          { status: 1, stderr: 'npm error ECONNRESET temporary reset' },
          { status: 0, stdout: JSON.stringify({ versions: ['4.22.3'], 'dist-tags': { latest: '4.22.3' } }) },
        ],
      },
      deprecated: {
        'express@4.22.3': [
          { status: 1, stderr: 'npm error ETIMEDOUT temporary timeout' },
          { status: 0, stdout: '' },
        ],
      },
    },
    {},
  );
  assert.equal(r.status, 0, r.out);
  assert.match(r.stdout, /0 minor\/patch updates, 0 deprecated, 0 major updates/);
});

test('--report-only exits 0 when stale or deprecated packages exist, but still fails on npm errors', () => {
  const stale = runCheck(
    {
      devDependencies: { tsx: '^4.7.0' },
      locked: { tsx: { version: '4.21.0' } },
      meta: { tsx: { versions: ['4.21.0', '4.23.16'], latest: '4.23.16' } },
    },
    {},
    ['--report-only'],
  );
  assert.equal(stale.status, 0, stale.out);
  assert.match(stale.stdout, /1 minor\/patch update/);

  const broken = runCheck(
    {
      dependencies: { express: '^4.18.2' },
      locked: { express: { version: '4.22.3' } },
      meta: { express: { status: 1, stdout: '', stderr: 'npm error ECONNREFUSED' } },
    },
    {},
    ['--report-only'],
  );
  assert.equal(broken.status, 1, broken.out);
  assert.match(broken.stderr, /ECONNREFUSED/);
});

test('exit 0 with invalid JSON and non-zero exit with empty or {} stdout fail loudly with stderr', () => {
  const badJson = runCheck(
    {
      dependencies: { express: '^4.18.2' },
      locked: { express: { version: '4.22.3' } },
      meta: { express: { status: 0, stdout: 'not json' } },
    },
    {},
  );
  assert.equal(badJson.status, 1, badJson.out);
  assert.match(badJson.stderr, /FAIL \..*express/i);

  const nonZeroEmpty = runCheck(
    {
      dependencies: { express: '^4.18.2' },
      locked: { express: { version: '4.22.3' } },
      meta: { express: { status: 1, stdout: '{}', stderr: 'npm error E404 registry unreachable' } },
    },
    {},
  );
  assert.equal(nonZeroEmpty.status, 1, nonZeroEmpty.out);
  assert.match(nonZeroEmpty.stderr, /E404 registry unreachable/);

  const viewBadJson = runCheck(
    {
      dependencies: { express: '^4.18.2' },
      locked: { express: { version: '4.22.3' } },
      deprecated: { 'express@4.22.3': { status: 0, stdout: '{bad' } },
    },
    {},
  );
  assert.equal(viewBadJson.status, 1, viewBadJson.out);
  assert.match(viewBadJson.stderr, /FAIL \..*express@4\.22\.3/i);
});

test('mixed-folder failure prints the healthy folder and fails with stderr for the broken one', () => {
  const r = runCheck(
    {
      dependencies: { express: '^4.18.2' },
      locked: { express: { version: '4.22.3' } },
    },
    {
      dependencies: { react: '^19.3.1' },
      locked: { react: { version: '19.3.1' } },
      meta: { react: { status: 1, stdout: '', stderr: 'npm error ENOTFOUND registry.npmjs.org' } },
    },
  );
  assert.equal(r.status, 1, r.out);
  assert.match(r.stdout, /\. \(app\):/);
  assert.match(r.stderr, /FAIL ui \(settings app\).*ENOTFOUND registry\.npmjs\.org/);
});

test('missing package-lock.json, missing --root value, and unknown CLI flag fail with clear errors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ck-package-staleness-err-'));
  try {
    mkdirSync(join(dir, 'ui'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{}');
    const missing = spawnSync(process.execPath, [SCRIPT, '--root', dir], {
      encoding: 'utf8',
      env: { ...process.env, PACKAGE_STALENESS_WAIT_MS: '0' },
    });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /FAIL \..*could not read package\.json or package-lock\.json/);

    const missingRoot = spawnSync(process.execPath, [SCRIPT, '--root'], { encoding: 'utf8' });
    assert.equal(missingRoot.status, 1);
    assert.match(missingRoot.stderr, /Missing directory after --root/);

    const badArg = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' });
    assert.equal(badArg.status, 1);
    assert.match(badArg.stderr, /Unknown argument: --bogus/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
