// The Big app test on GitHub: it runs unless a change touches only notes, docs or what publishes a Version, and
// its suites are shared over lanes that together run every suite once. The workflow (integration-isolated.yml) calls
// scripts/big-test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(REPO, 'scripts/big-test.mjs');
const WORKFLOW = readFileSync(join(REPO, '.github/workflows/integration-isolated.yml'), 'utf8');
/** The folders whose changes skip the Big app test, as the script names them. */
const SKIPPED = readFileSync(SCRIPT, 'utf8').match(/\/\^\(([\w|]+)\)\\\/\//)![1].split('|');

function run(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

/** What `needed` answers for a commit that does `change` to a repo holding src/a.ts and docs/a.md. */
function neededAfter(change: (dir: string) => void, base = 'HEAD^1') {
  const dir = mkdtempSync(join(tmpdir(), 'ck-big-test-'));
  try {
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' });
    put(dir, 'src/a.ts'); put(dir, 'docs/a.md');
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'base');
    change(dir);
    git('add', '-A'); git('commit', '-qm', 'change', '--allow-empty');
    const r = run(dir, 'needed', base, 'HEAD');
    assert.equal(r.status, 0, r.err);
    return r.out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function put(dir: string, path: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), `${path}\n`);
}

test('a change to only notes or the folders the script skips skips the Big app test', () => {
  assert.ok(SKIPPED.includes('docs') && SKIPPED.includes('release'), SKIPPED.join(' '));
  const files = ['ABOUT.md', 'docs/a-decision.md', 'release/publishversion.py',
    ...SKIPPED.flatMap(f => [`${f}/docs/how.md`, `${f}/draw.py`, `${f}/fixtures/a b.json`])];
  assert.equal(neededAfter(dir => files.forEach(f => put(dir, f))), 'no');
});

for (const path of ['src/b.ts', 'ui/src/App.tsx', 'ui/README.md', 'package-lock.json', 'tests/integration/new.mjs', 'tests/fixtures/README.md',
  'installer/install.py', 'Dockerfile', '.github/workflows/ci.yml', 'scripts/big-test.mjs', 'somewhere/new.txt',
  'tests/integration/parity/steplines.py']) {
  test(`a change to ${path} runs it, also beside a note`, () => {
    assert.equal(neededAfter(dir => { put(dir, path); put(dir, 'docs/b.md'); }), 'yes');
  });
}

test('app code moved into docs/ runs it', () => {
  assert.equal(neededAfter(dir => renameSync(join(dir, 'src/a.ts'), join(dir, 'docs/a.ts'))), 'yes');
});

test('in doubt it runs: no base, a base git does not know, no changed file', () => {
  const note = (dir: string) => put(dir, 'docs/b.md');
  assert.equal(neededAfter(note, ''), 'yes');
  assert.equal(neededAfter(note, '0'.repeat(40)), 'yes');
  assert.equal(neededAfter(() => {}), 'yes');
});

test('the suites borrow no file of a folder whose changes skip them', () => {
  for (const script of ['in-namespace.sh', 'run-ci.sh']) {
    const borrowed = readFileSync(join(REPO, 'tests/integration', script), 'utf8').match(new RegExp(`(?:${SKIPPED.join('|')})/[\\w./-]+`, 'g')) ?? [];
    assert.deepEqual(borrowed, [], script);
  }
});

test("the workflow's lanes together run every suite once", () => {
  const lanes = JSON.parse(WORKFLOW.match(/lane: (\[.*\])/)![1]) as number[];
  const of = Number(WORKFLOW.match(/big-test\.mjs lane \$\{\{ matrix\.lane \}\} (\d+)/)![1]);
  assert.ok(WORKFLOW.includes(`name: Big app test (\${{ matrix.lane }} of ${of})`), "the lanes' names");
  assert.deepEqual(lanes, Array.from({ length: of }, (_, i) => i + 1));
  const ran = lanes.map(lane => run(REPO, 'lane', String(lane), String(of)).out.split(/\s+/));
  for (const suites of ran) assert.ok(suites[0], 'an empty lane would run every suite');
  const suites = readdirSync(join(REPO, 'tests/integration')).filter(f => f.endsWith('.mjs')).map(f => f.slice(0, -4));
  assert.deepEqual(ran.flat().sort(), suites.sort());
});

test('a lane that does not exist is refused, never an empty list', () => {
  for (const args of [['5', '4'], ['0', '4'], ['x', '4'], ['1'], []]) assert.notEqual(run(REPO, 'lane', ...args).status, 0, args.join(' '));
});
