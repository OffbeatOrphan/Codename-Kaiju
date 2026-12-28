// Small tests on GitHub (.github/workflows/ci.yml):
//   node scripts/small-test.mjs needed app <base> <head>        prints "no" when only docs, root *.md, release/, installer/
//                                                               changed, else "yes"
//   node scripts/small-test.mjs needed release <base> <head>    prints "yes" when release/, installer/, parity Python,
//                                                               package files, .github/ or this script changed, else "no"
//   node scripts/small-test.mjs needed docker [<base> <head>]   prints "yes" when container-build inputs changed (or without refs), else "no"
//   node scripts/small-test.mjs needed rust <base> <head>       prints "yes" when distributor/, its workflow or this script
//                                                               changed, else "no" (.github/workflows/distributor.yml)
//   node scripts/small-test.mjs needed reactor <base> <head>    prints "yes" when `rust` does or what the app's tests with the
//                                                               real Yamata Reactor read changed, else "no" (the same file)
// In doubt (no base, git fails, nothing changed, a file nobody placed): runs everything.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

const KNOWN_DIR = /^(src|ui|distributor|tests|scripts|release|installer|\.github|docs)\//;
const KNOWN_ROOT = new Set([
  'Dockerfile', 'docker-compose.yml', 'package.json', 'package-lock.json',
  'tsconfig.json', 'tsconfig.test.json', '.dockerignore', '.gitignore', '.env.example', 'LICENSE',
]);
const knownPath = path => KNOWN_DIR.test(path) || KNOWN_ROOT.has(path) || /^[^/]+\.md$/.test(path);

// Files outside their own folders that app or release tests read directly.
const APP_READS = new Set(['DEVELOPING.md', 'INSTALLATION.md', 'docs/upstream/icons/pwa-512x512.png']);
const RELEASE_READS = new Set(['docker-compose.yml', 'scripts/docker-entrypoint.sh', 'scripts/small-test.mjs', 'tests/fixtures/look-now/examples.json']);
const DOCKER_TRIGGERS = new Set([
  'Dockerfile',
  '.dockerignore',
  'tsconfig.json',
  'ui/vite.config.ts',
  'scripts/docker-entrypoint.sh',
  'scripts/verify-container.sh',
]);

// The Yamata Reactor's workspace, but its pages. Only the image builds it on musl, so any other file there builds the image.
const rustSource = path => path.startsWith('distributor/') && !path.endsWith('.md');
const RUST_READS = new Set(['.github/workflows/distributor.yml', 'scripts/small-test.mjs']);

const APP_SKIP_DIR = /^(docs|release|installer)\//;
const appSkipped = path => !APP_READS.has(path) && !DOCKER_TRIGGERS.has(path) && (APP_SKIP_DIR.test(path) || /^[^/]+\.md$/.test(path));
const releaseTriggers = path =>
  /^(release|installer|\.github)\//.test(path)
  || /^tests\/integration\/parity\/[^/]+\.py$/.test(path)
  || /^(?:ui\/)?package(?:-lock)?\.json$/.test(path)
  || RELEASE_READS.has(path);
const dockerTriggers = path => DOCKER_TRIGGERS.has(path) || rustSource(path);
const rustTriggers = path => RUST_READS.has(path) || rustSource(path);
// The app's tests with the real Yamata Reactor (tests/unit/reactor-binary.test.ts lists them): the app and what they import.
const REACTOR_READS = /^(?:src|tests\/integration\/parity|tests\/fixtures|tests\/unit\/fixtures)\/|^tests\/unit\/(?:safeguard-3-|stand-in-reactor\.|redirect-config\.|capture-logs\.)|^(?:package(?:-lock)?|tsconfig)\.json$/;
const reactorTriggers = path => rustTriggers(path) || REACTOR_READS.test(path);

function changedFiles(base, head) {
  if (!base || !head) return null;
  // --no-renames: a file moved out of src/ counts as a change to src/.
  const diff = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', base, head, '--'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (diff.status !== 0) return null;
  const files = diff.stdout.split('\0').filter(Boolean);
  return files.length > 0 ? files : null;
}

function neededApp(base, head) {
  const changed = changedFiles(base, head);
  if (!changed || changed.some(p => !knownPath(p))) return true;
  return !changed.every(appSkipped);
}

function neededRelease(base, head) {
  const changed = changedFiles(base, head);
  if (!changed || changed.some(p => !knownPath(p))) return true;
  return changed.some(releaseTriggers);
}

function neededDocker(base, head) {
  const changed = changedFiles(base, head);
  if (!changed || changed.some(p => !knownPath(p))) return true;
  return changed.some(dockerTriggers);
}

function neededRust(base, head) {
  const changed = changedFiles(base, head);
  if (!changed || changed.some(p => !knownPath(p))) return true;
  return changed.some(rustTriggers);
}

function neededReactor(base, head) {
  const changed = changedFiles(base, head);
  if (!changed || changed.some(p => !knownPath(p))) return true;
  return changed.some(reactorTriggers);
}

const args = process.argv.slice(2);
const [command, a, b, c, d] = args;

if (command === 'needed' && a === 'app' && args.length === 4) {
  console.log(neededApp(b, c) ? 'yes' : 'no');
} else if (command === 'needed' && a === 'release' && args.length === 4) {
  console.log(neededRelease(b, c) ? 'yes' : 'no');
} else if (command === 'needed' && a === 'docker' && (args.length === 2 || args.length === 4)) {
  console.log(neededDocker(b, c) ? 'yes' : 'no');
} else if (command === 'needed' && a === 'rust' && args.length === 4) {
  console.log(neededRust(b, c) ? 'yes' : 'no');
} else if (command === 'needed' && a === 'reactor' && args.length === 4) {
  console.log(neededReactor(b, c) ? 'yes' : 'no');
} else {
  console.error('Usage: small-test.mjs needed <app|release|rust|reactor> <base> <head> | needed docker [<base> <head>]');
  process.exit(2);
}
