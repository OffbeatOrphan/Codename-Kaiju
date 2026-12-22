// The production build and container runtime keep only what the running app serves:
// - The editable vector logo stays in ui/assets/icon.svg, never copied into ui/dist/, while ui/public/ keeps the
//   served runtime assets.
// - Production backend and UI builds emit no .js.map source maps.
// - Dockerfile Stage 4 strips unused package-manager tools from the running container while keeping node and wget.
// - Every base image is named by its tag and its fingerprint, and no npm install runs a package's own scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const TSC = join(REPO, 'node_modules/typescript/bin/tsc');
const VITE = join(REPO, 'ui/node_modules/vite/bin/vite.js');

function walk(dir: string, base: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full, base) : [relative(base, full)];
  });
}

const REQUIRED_PUBLIC_ASSETS = [
  'icon-512.png',
  'favicon.ico',
  'sw.js',
  'nzb_failure_video.mp4',
  'open_title_again_video.mp4',
];

test('editable vector logo lives in ui/assets/icon.svg and not in ui/public/', () => {
  const sourceSvg = join(REPO, 'ui/assets/icon.svg');
  assert.ok(existsSync(sourceSvg), 'ui/assets/icon.svg must exist as the editable vector logo');
  assert.match(readFileSync(sourceSvg, 'utf8'), /<svg\b/);
  assert.ok(!existsSync(join(REPO, 'ui/public/icon.svg')), 'ui/public/icon.svg must be moved out of served public assets');

  for (const asset of REQUIRED_PUBLIC_ASSETS) {
    assert.ok(existsSync(join(REPO, 'ui/public', asset)), `ui/public/${asset} must remain in ui/public/`);
  }
});

test('UI production build omits icon.svg and .map files while keeping required public assets', () => {
  const viteConfig = readFileSync(join(REPO, 'ui/vite.config.ts'), 'utf8');
  assert.match(viteConfig, /\bsourcemap:\s*false\b/, 'ui/vite.config.ts must disable source maps');

  const outDir = mkdtempSync(join(tmpdir(), 'ck-ui-build-'));
  try {
    const r = spawnSync(process.execPath, [VITE, 'build', '--outDir', outDir, '--emptyOutDir'], {
      cwd: join(REPO, 'ui'),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `vite build failed:\n${r.stdout}\n${r.stderr}`);
    assert.ok(existsSync(join(outDir, 'index.html')), 'UI build must emit index.html');
    assert.ok(!existsSync(join(outDir, 'icon.svg')), 'UI build must not copy icon.svg into served output');

    for (const asset of REQUIRED_PUBLIC_ASSETS) {
      assert.ok(existsSync(join(outDir, asset)), `UI build must copy ${asset} from ui/public/`);
    }

    const uiMaps = walk(outDir, outDir).filter((p) => p.endsWith('.map'));
    assert.deepEqual(uiMaps, [], `UI build must not emit source maps: ${uiMaps.slice(0, 5).join(', ')}`);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('backend TypeScript build omits .js.map source maps', () => {
  const tsconfig = JSON.parse(readFileSync(join(REPO, 'tsconfig.json'), 'utf8'));
  assert.equal(tsconfig.compilerOptions?.sourceMap, false, 'tsconfig.json must not emit source maps');

  const outDir = mkdtempSync(join(tmpdir(), 'ck-backend-build-'));
  try {
    const r = spawnSync(process.execPath, [TSC, '-p', join(REPO, 'tsconfig.json'), '--outDir', outDir], {
      cwd: REPO,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `tsc failed:\n${r.stdout}\n${r.stderr}`);
    assert.ok(existsSync(join(outDir, 'server.js')), 'backend build must emit server.js');

    const backendMaps = walk(outDir, outDir).filter((p) => p.endsWith('.map'));
    assert.deepEqual(backendMaps, [], `backend build must not emit source maps: ${backendMaps.slice(0, 5).join(', ')}`);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Dockerfile build stages delete any .map files before Stage 4 copies dist', () => {
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8');
  const uiStage = /^FROM node:\S+ AS ui-builder[\s\S]*?(?=^FROM )/m.exec(dockerfile)?.[0] ?? '';
  const backendStage = /^FROM node:\S+ AS backend-builder[\s\S]*?(?=^FROM )/m.exec(dockerfile)?.[0] ?? '';
  const deleteMaps = /find\s+dist\s+-name\s+['"]\*\.map['"]\s+(?:-delete|-exec\s+rm\s+-f\s+\{\}\s+[+;])/;

  assert.match(uiStage, deleteMaps, 'ui-builder stage must delete any .map files from dist');
  assert.match(backendStage, deleteMaps, 'backend-builder stage must delete any .map files from dist');
});

test('Dockerfile Stage 4 runtime trims npm, corepack, and yarn while keeping node and wget', () => {
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8');
  const runtimeStage = /^FROM node:\S+ AS runtime[\s\S]*$/m.exec(dockerfile)?.[0] ?? '';
  assert.ok(runtimeStage.length > 0, 'Dockerfile must define a Node runtime stage');

  // Join backslash-continued lines so we check the single RUN layer that installs prod deps and trims leftovers.
  const joined = runtimeStage.replace(/\\\r?\n\s*/g, ' ');
  const installLayer = /^RUN\s+npm ci --omit=dev[^\n]*$/m.exec(joined)?.[0] ?? '';
  assert.ok(installLayer.length > 0, 'runtime stage must install production dependencies with npm ci --omit=dev');
  assert.match(installLayer, /npm cache clean --force/);

  for (const trimmed of [
    '/usr/local/lib/node_modules/npm',
    '/usr/local/lib/node_modules/corepack',
    '/usr/local/bin/npm',
    '/usr/local/bin/npx',
    '/usr/local/bin/corepack',
    '/usr/local/bin/yarn',
    '/usr/local/bin/yarnpkg',
    '/opt/yarn*',
    '/root/.npm',
  ]) {
    assert.ok(installLayer.includes(trimmed), `runtime install layer must remove ${trimmed}`);
  }

  assert.doesNotMatch(installLayer, /\/usr\/local\/bin\/node\b|\/usr\/bin\/wget\b|\bwget\b/, 'runtime trim must keep node and wget');
  assert.match(runtimeStage, /^HEALTHCHECK[\s\S]*\bwget\b.*\/health/m, 'HEALTHCHECK must keep using wget');
  assert.match(runtimeStage, /^CMD\s+\["node",\s*"dist\/server\.js"\]$/m, 'runtime CMD must keep running node dist/server.js');
});

test('Dockerfile names every base image by its tag and its fingerprint', () => {
  // A tag can be moved to another image; the fingerprint (the multi-platform index's sha256) cannot.
  const froms = readFileSync(join(REPO, 'Dockerfile'), 'utf8').match(/^FROM .*$/gm) ?? [];
  assert.equal(froms.length, 4, `Dockerfile must have its four stages: ${froms.join(' | ')}`);
  for (const from of froms) {
    assert.match(from, /^FROM (?:--platform=\S+ )?[a-z0-9./-]+:[\w.-]+@sha256:[0-9a-f]{64} AS [\w-]+$/, from);
  }
});

test('Dockerfile runs no package\'s own install scripts', () => {
  // Commands only: comment lines dropped, backslash-continued lines joined
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8').replace(/^\s*#.*$/gm, '').replace(/\\\r?\n\s*/g, ' ');
  // npm ci, npm install and npm i, also after --prefix <dir> or --prefix=<dir>
  const installs = dockerfile.match(/\bnpm (?:--prefix[= ]\S+ )?(?:ci|install|i)\b[^\n&;|]*/g) ?? [];
  assert.equal(installs.length, 3, `Dockerfile must install packages in three stages: ${installs.join(' | ')}`);
  for (const install of installs) assert.ok(install.split(/\s+/).includes('--ignore-scripts'), install);
});
