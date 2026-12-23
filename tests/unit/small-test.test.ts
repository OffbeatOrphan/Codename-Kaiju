// Small tests on GitHub (scripts/small-test.mjs, .github/workflows/ci.yml):
// app and release jobs skip changes that cannot affect them, and always run when in doubt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(REPO, 'scripts/small-test.mjs');
const WORKFLOW = readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8');
/** Folders whose changes skip the app job, as scripts/small-test.mjs names them. */
const APP_SKIPPED = readFileSync(SCRIPT, 'utf8').match(/APP_SKIP_DIR = \/\^\(([\w|]+)\)\\\/\//)![1].split('|');

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_')) env[k] = v;
  }
  return env;
}

function run(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: cleanGitEnv(), encoding: 'utf8' });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

function put(dir: string, path: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), `${path}\n`);
}

function neededAfter(part: 'app' | 'release' | 'docker' | 'rust' | 'reactor', change: (dir: string) => void, base = 'HEAD^1') {
  const dir = mkdtempSync(join(tmpdir(), 'ck-small-test-'));
  try {
    const env = cleanGitEnv();
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, env, stdio: 'ignore' });
    put(dir, 'src/a.ts'); put(dir, 'docs/a.md');
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
    change(dir);
    git('add', '-A'); git('commit', '-qm', 'change', '--allow-empty');
    const r = run(dir, 'needed', part, base, 'HEAD');
    assert.equal(r.status, 0, r.err);
    return r.out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Static repo-relative file paths read by tests/unit/*.ts via URL('../..', ...), join(REPO, ...), or path.resolve(...). */
function unitTestRepoReads(): string[] {
  const found = new Set<string>();
  const dir = join(REPO, 'tests/unit');
  for (const name of readdirSync(dir).filter(f => f.endsWith('.ts')).sort()) {
    const text = readFileSync(join(dir, name), 'utf8');
    for (const m of text.matchAll(/new URL\(['"]\.\.\/\.\.\/([^'"]+)['"],\s*import\.meta\.url\)/g)) found.add(m[1]);
    for (const m of text.matchAll(/join\(\s*REPO\s*,\s*['"]([^'"]+)['"]\s*\)/g)) found.add(m[1]);
    for (const m of text.matchAll(/path\.resolve\(\s*['"]([^'"]+)['"]\s*\)/g)) found.add(m[1]);
  }
  return [...found]
    .map(p => posix.normalize(p))
    .filter(p => !p.startsWith('..') && existsSync(join(REPO, p)) && statSync(join(REPO, p)).isFile())
    .sort();
}

/** Static repo-relative file paths read by release/*.py and installer/*.py via os.path.join(REPO, ...) or os.path.join(HERE, '..', ...). */
function releaseRepoReads(): string[] {
  const found = new Set<string>();
  for (const folder of ['release', 'installer']) {
    const dir = join(REPO, folder);
    for (const name of readdirSync(dir).filter(f => f.endsWith('.py')).sort()) {
      const text = readFileSync(join(dir, name), 'utf8');
      for (const m of text.matchAll(/os\.path\.join\(\s*REPO\s*,([^)]+)\)/g)) {
        const parts = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(s => s[1]);
        if (parts.length > 0 && m[1].split(',').length === parts.length) found.add(posix.join(...parts));
      }
      for (const m of text.matchAll(/os\.path\.join\(\s*HERE\s*,\s*['"]\.\.['"]\s*,([^)]+)\)/g)) {
        const parts = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(s => s[1]);
        if (parts.length > 0 && m[1].split(',').length === parts.length) found.add(posix.join(...parts));
      }
    }
  }
  return [...found]
    .map(p => posix.normalize(p))
    .filter(p => !p.startsWith('..') && existsSync(join(REPO, p)) && statSync(join(REPO, p)).isFile())
    .sort();
}

test('app job skips changes to only docs, root *.md, release/, installer/ (and skipped folders)', () => {
  for (const folder of ['docs', 'release', 'installer']) {
    assert.ok(APP_SKIPPED.includes(folder), APP_SKIPPED.join(' '));
  }
  const files = ['ABOUT.md', 'docs/a.md', 'release/publishversion.py', 'installer/install.py',
    ...APP_SKIPPED.map(f => `${f}/sub/file.txt`)];
  assert.equal(neededAfter('app', dir => files.forEach(f => put(dir, f))), 'no');
});

for (const path of ['src/b.ts', 'ui/src/App.tsx', 'ui/README.md', 'package.json', 'package-lock.json',
  'tests/unit/a.test.ts', 'scripts/small-test.mjs', 'Dockerfile', '.dockerignore', 'tsconfig.json',
  'ui/vite.config.ts', 'scripts/docker-entrypoint.sh', 'scripts/verify-container.sh',
  '.github/workflows/ci.yml', 'DEVELOPING.md', 'INSTALLATION.md', 'docs/upstream/icons/pwa-512x512.png',
  'somewhere/unplaced.txt']) {
  test(`app job runs on ${path}, also beside a doc`, () => {
    assert.equal(neededAfter('app', dir => { put(dir, path); put(dir, 'docs/b.md'); }), 'yes');
  });
}

for (const path of ['Dockerfile', '.dockerignore', 'tsconfig.json', 'ui/vite.config.ts',
  'scripts/docker-entrypoint.sh', 'scripts/verify-container.sh', 'distributor/Cargo.lock',
  'distributor/crates/reactor/src/main.rs', 'somewhere/unplaced.txt']) {
  test(`docker smoke check runs on ${path}`, () => {
    assert.equal(neededAfter('docker', dir => { put(dir, path); put(dir, 'docs/b.md'); }), 'yes');
  });
}

for (const path of ['src/types.ts', 'src/server.ts', 'ui/src/App.tsx', 'docs/note.md', 'README.md',
  'release/publishversion.py', 'tests/unit/a.test.ts', '.github/workflows/ci.yml', 'distributor/CONTRACT.md']) {
  test(`docker smoke check skips ${path}`, () => {
    assert.equal(neededAfter('docker', dir => put(dir, path)), 'no');
  });
}

for (const path of ['distributor/crates/reactor/src/main.rs', 'distributor/Cargo.lock', 'distributor/rust-toolchain.toml',
  '.github/workflows/distributor.yml', 'scripts/small-test.mjs', 'somewhere/unplaced.txt']) {
  test(`the Rust checks run on ${path}`, () => {
    assert.equal(neededAfter('rust', dir => { put(dir, path); put(dir, 'docs/b.md'); }), 'yes');
  });
}

for (const path of ['distributor/CONTRACT.md', 'src/server.ts', '.github/workflows/ci.yml']) {
  test(`the Rust checks skip ${path}`, () => {
    assert.equal(neededAfter('rust', dir => put(dir, path)), 'no');
  });
}

for (const path of ['distributor/crates/reactor/src/main.rs', '.github/workflows/distributor.yml', 'scripts/small-test.mjs',
  'src/backends/kaiju.ts', 'src/play/streamHandler.ts', 'package-lock.json', 'package.json', 'tsconfig.json',
  'tests/integration/parity/kaiju-archives.mjs', 'tests/integration/parity/archive-builder.mjs',
  'tests/fixtures/archives/nested.7z', 'tests/unit/safeguard-3-tls-decouple.test.ts', 'tests/unit/stand-in-reactor.ts',
  'tests/unit/fixtures/self-signed-key.pem', 'somewhere/unplaced.txt']) {
  test(`the app's tests with the real Yamata Reactor run on ${path}`, () => {
    assert.equal(neededAfter('reactor', dir => { put(dir, path); put(dir, 'docs/b.md'); }), 'yes');
  });
}

for (const path of ['docs/b.md', 'ui/src/App.tsx', 'distributor/CONTRACT.md',
  'tests/integration/parity-altmount.mjs', 'tests/unit/gate.test.ts', 'release/publishversion.py', '.github/workflows/ci.yml']) {
  test(`the app's tests with the real Yamata Reactor skip ${path}`, () => {
    assert.equal(neededAfter('reactor', dir => put(dir, path)), 'no');
  });
}

test('docker smoke check runs when base and head are omitted', () => {
  const r = run(REPO, 'needed', 'docker');
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out, 'yes');
});

test('app job runs when app code is moved into docs/', () => {
  assert.equal(neededAfter('app', dir => renameSync(join(dir, 'src/a.ts'), join(dir, 'docs/a.ts'))), 'yes');
});

for (const path of ['release/publishversion.py', 'installer/codename_kaiju.py', 'tests/integration/parity/steplines.py',
  'package.json', 'package-lock.json', 'ui/package.json', 'ui/package-lock.json',
  '.github/workflows/ci.yml', 'docker-compose.yml', 'scripts/docker-entrypoint.sh',
  'scripts/small-test.mjs', 'somewhere/unplaced.txt']) {
  test(`release job runs on ${path}`, () => {
    assert.equal(neededAfter('release', dir => put(dir, path)), 'yes');
  });
}

for (const path of ['src/server.ts', 'ui/src/App.tsx', 'docs/note.md', 'README.md',
  'tests/unit/a.test.ts', 'tests/integration/parity-altmount.mjs', 'Dockerfile']) {
  test(`release job skips ${path}`, () => {
    assert.equal(neededAfter('release', dir => put(dir, path)), 'no');
  });
}

test('every repo file statically read by tests/unit/*.ts starts the app job', () => {
  const reads = unitTestRepoReads();
  assert.ok(reads.includes('DEVELOPING.md'), reads.join(', '));
  assert.ok(reads.includes('docs/upstream/icons/pwa-512x512.png'), reads.join(', '));
  for (const file of reads) {
    assert.equal(neededAfter('app', dir => put(dir, file)), 'yes', `app job would skip ${file}`);
  }
});

test('every repo file statically read by release/*.py and installer/*.py starts the release job', () => {
  const reads = releaseRepoReads();
  assert.ok(reads.includes('docker-compose.yml'), reads.join(', '));
  assert.ok(reads.includes('scripts/docker-entrypoint.sh'), reads.join(', '));
  for (const file of reads) {
    assert.equal(neededAfter('release', dir => put(dir, file)), 'yes', `release job would skip ${file}`);
  }
});

test('in doubt app, release, docker, rust and reactor run: no base, unknown base, empty diff', () => {
  const note = (dir: string) => put(dir, 'docs/b.md');
  for (const part of ['app', 'release', 'docker', 'rust', 'reactor'] as const) {
    assert.equal(neededAfter(part, note, ''), 'yes', `${part} empty base`);
    assert.equal(neededAfter(part, note, '0'.repeat(40)), 'yes', `${part} bad base`);
    assert.equal(neededAfter(part, () => {}), 'yes', `${part} empty diff`);
  }
});

test('workflow always runs the upstream guard on tracked files', () => {
  assert.match(WORKFLOW, /run: node scripts\/upstream-guard\.mjs\n/);
});

test('workflow runs container smoke verification conditionally inside the app job', () => {
  const appJob = /^  app:\n[\s\S]*?(?=^  release:\n)/m.exec(WORKFLOW)?.[0] ?? '';
  assert.ok(appJob.length > 0, 'ci.yml must define jobs.app');
  assert.match(appJob, /^    timeout-minutes: 20$/m);
  assert.match(appJob, /node scripts\/small-test\.mjs needed docker HEAD\^1 HEAD/);
  assert.match(appJob, /echo "docker_needed=\$docker_needed"/);
  assert.match(appJob, /if: steps\.scope\.outputs\.docker_needed == 'yes'\n\s+run: bash scripts\/verify-container\.sh/);
});

test('the Distributor workflow is one job, whose Rust checks run when they are needed', () => {
  const text = readFileSync(join(REPO, '.github/workflows/distributor.yml'), 'utf8');
  const jobs = text.slice(text.indexOf('\njobs:\n'));
  assert.deepEqual([...jobs.matchAll(/^    name: (.+)$/gm)].map(m => m[1]), ['Distributor test']); // .github/required-checks.txt names it
  assert.doesNotMatch(text, /setup-go|\bgo (?:vet|test|run)\b|gofmt|AltMount/);
  assert.match(jobs, /fetch-depth: 2\n/); // HEAD^1 is there to compare with
  assert.match(jobs, /^        working-directory: distributor$/m);
  for (const part of ['rust', 'reactor']) assert.ok(jobs.includes(`node scripts/small-test.mjs needed ${part} HEAD^1 HEAD`), part);
  const steps = jobs.split(/^(?=      - )/m).slice(1);
  const waitsFor = (part: string) => (s: string) => s.includes(`if: steps.scope.outputs.${part} != 'no'\n`);
  const rust = steps.filter(s => /\bcargo (?:fmt|clippy|test)\b/.test(s));
  const reactor = steps.filter(s => /rustup|rust-cache@|setup-node@|npm ci|cargo build|--test-force-exit/.test(s));
  assert.ok(rust.length === 3 && rust.every(waitsFor('rust')), 'the Rust tests wait for their answer');
  // Every change that needs the Rust tests needs these too.
  assert.ok(reactor.length === 6 && reactor.every(waitsFor('reactor')), 'what the app\'s tests with the real program need waits for theirs');
  for (const command of ['cargo fmt --check', 'cargo clippy --workspace --tests --locked -- -D warnings', 'cargo test --workspace --locked']) {
    assert.ok(rust.some(s => s.includes(`run: ${command}\n`)), command);
  }
});
