// The Big app test on GitHub (tests/integration; .github/workflows/integration-isolated.yml):
//   node scripts/big-test.mjs needed <base> <head>   prints "no" when the change touches only docs
//                                                    or what publishes a Version, else "yes"; in doubt (no base, git fails, nothing changed) "yes"
//   node scripts/big-test.mjs lane <n> <of>          prints the suites lane n of <of> runs; the lanes together run each once
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cannotBreakTheApp = path => /^(docs|release)\//.test(path) || /^[^/]+\.md$/.test(path);

function needed(base, head) {
  if (!base || !head) return true;
  // --no-renames: a file moved out of src/ counts as a change to src/.
  const diff = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', base, head, '--'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const changed = diff.status === 0 ? diff.stdout.split('\0').filter(Boolean) : [];
  return changed.length === 0 || !changed.every(cannotBreakTheApp);
}

/** Seconds a slow suite takes on GitHub; any other counts as OTHER. Only the balance hangs on these. */
const SECONDS = {
  'parity-keep-alive': 92, 'parity-stuck-nzb': 72, 'ui-try-slow': 67, 'try-it-slow': 66, 'parity-go-back-ready': 61,
  'parity-go-back-preparing': 60, 'parity-play-time-failures': 59, 'ui-shell': 54, 'parity-play-time-check': 41, 'parity-scrambled-set': 33,
  'parity-playing-file': 31, 'dev-switch-tuning': 30, 'title-lookup': 20,
};
const OTHER = 5;

function lane(n, of) {
  const seconds = suite => SECONDS[suite] ?? OTHER;
  const suites = readdirSync(fileURLToPath(new URL('../tests/integration', import.meta.url)))
    .filter(f => f.endsWith('.mjs')).map(f => f.slice(0, -4)).sort()
    .sort((a, b) => seconds(b) - seconds(a));
  const lanes = Array.from({ length: of }, () => ({ total: 0, suites: [] }));
  for (const suite of suites) {
    const shortest = lanes.reduce((a, b) => (b.total < a.total ? b : a));
    shortest.suites.push(suite);
    shortest.total += seconds(suite);
  }
  return lanes[n - 1].suites;
}

const [command, a, b] = process.argv.slice(2);
if (command === 'needed') {
  console.log(needed(a, b) ? 'yes' : 'no');
} else if (command === 'lane' && Number.isInteger(+a) && Number.isInteger(+b) && +a >= 1 && +a <= +b) {
  console.log(lane(+a, +b).join(' '));
} else {
  console.error('Usage: big-test.mjs needed <base> <head> | lane <n> <of>');
  process.exit(2);
}
