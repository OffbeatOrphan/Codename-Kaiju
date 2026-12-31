// The production build and container runtime keep only what the running app serves:
// - The editable vector logo stays in ui/assets/icon.svg, never copied into ui/dist/, while ui/public/ keeps the
//   served runtime assets.
// - Production backend and UI builds emit no .js.map source maps.
// - The settings app builds from what its own stage copies, the server's modules it shares included.
// - The image has the MIT notice of the TRaSH Guides' group lists, in the built file that holds them.
// - The runtime stage strips unused package-manager tools from the running container while keeping node and wget.
// - Every base image is named by its tag and its fingerprint, and no npm install runs a package's own scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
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
  'survey_on_video.mp4',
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

test('the settings app type-checks with nothing but the files its image stage copies', () => {
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8');
  const uiStage = /^FROM node:\S+ AS ui-builder[\s\S]*?(?=^FROM )/m.exec(dockerfile)?.[0] ?? '';
  const workdir = /^WORKDIR (\S+)$/m.exec(uiStage)?.[1] ?? '';
  const root = mkdtempSync(join(tmpdir(), 'ck-ui-stage-'));
  try {
    for (const [, from] of uiStage.matchAll(/^COPY (.+)$/gm)) {
      const [to, ...sources] = from.split(/\s+/).reverse();
      for (const source of sources.map((s) => s.replace(/\*$/, ''))) {
        // As Docker: a folder's content goes into the target, a file goes in under its own name
        const target = join(root, resolve(workdir, to), source.endsWith('/') ? '' : basename(source));
        cpSync(join(REPO, source), target, { recursive: true, filter: (f) => !/^(node_modules|dist)$/.test(basename(f)) });
      }
    }
    const ui = join(root, workdir);
    symlinkSync(join(REPO, 'ui/node_modules'), join(ui, 'node_modules'));
    const r = spawnSync(process.execPath, [join(ui, 'node_modules/typescript/bin/tsc')], { cwd: ui, encoding: 'utf8' });
    assert.equal(r.status, 0, `tsc failed:\n${r.stdout}\n${r.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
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

    // The image copies this folder whole (COPY --from=backend-builder /app/dist)
    const groups = readFileSync(join(outDir, 'biome/releaseGroups.js'), 'utf8');
    assert.match(groups, /Copyright \(c\) 2021 TRaSH/, 'the group lists must ship with whose they are');
    assert.match(groups, /Permission is hereby granted, free of charge[\s\S]*THE SOFTWARE IS PROVIDED "AS IS"/, 'and with the whole MIT notice');

    const backendMaps = walk(outDir, outDir).filter((p) => p.endsWith('.map'));
    assert.deepEqual(backendMaps, [], `backend build must not emit source maps: ${backendMaps.slice(0, 5).join(', ')}`);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('Dockerfile build stages delete any .map files before Stage 5 copies dist', () => {
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8');
  const uiStage = /^FROM node:\S+ AS ui-builder[\s\S]*?(?=^FROM )/m.exec(dockerfile)?.[0] ?? '';
  const backendStage = /^FROM node:\S+ AS backend-builder[\s\S]*?(?=^FROM )/m.exec(dockerfile)?.[0] ?? '';
  const deleteMaps = /find\s+dist\s+-name\s+['"]\*\.map['"]\s+(?:-delete|-exec\s+rm\s+-f\s+\{\}\s+[+;])/;

  assert.match(uiStage, deleteMaps, 'ui-builder stage must delete any .map files from dist');
  assert.match(backendStage, deleteMaps, 'backend-builder stage must delete any .map files from dist');
});

test('Dockerfile Stage 5 runtime trims npm, corepack, and yarn while keeping node and wget', () => {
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

test('the Yamata Reactor is built on Alpine with the Rust its workspace names, and is the one program built beside the app', () => {
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8');
  const channel = /^channel = "([\d.]+)"$/m.exec(readFileSync(join(REPO, 'distributor/rust-toolchain.toml'), 'utf8'))![1];
  const stage = /^FROM rust:\S+ AS reactor-builder[\s\S]*?(?=^FROM )/m.exec(dockerfile)?.[0] ?? '';
  assert.ok(stage.startsWith(`FROM rust:${channel}-alpine`), `the image builds with another Rust than ${channel}: ${stage.split('\n')[0]}`);
  assert.equal(stage.match(/cargo build --release --locked -p reactor/g)?.length, 2, 'the packages first, then the program');

  // The first build's layer lasts only while no source of the reactor's own is copied before it
  const own = stage.indexOf('COPY distributor/crates/reactor/src/');
  assert.ok(own > stage.indexOf('cargo build'), 'the reactor\'s own source is copied after the packages are built');
  assert.doesNotMatch(stage.slice(0, own), /^COPY distributor\/(?:crates\/)?(?:reactor\/)? /m);

  // Every member of the workspace is there for the first build
  for (const crate of readdirSync(join(REPO, 'distributor/crates'))) {
    assert.match(stage.slice(0, own), new RegExp(`^COPY distributor/crates/${crate}/`, 'm'), `crates/${crate} is not copied`);
  }

  const copied = [...dockerfile.matchAll(/^COPY --from=(\S+-builder) (\S*kaiju-distributor) (\S+)$/gm)].map(m => m.slice(1));
  assert.deepEqual(copied, [
    ['reactor-builder', '/app/kaiju-distributor', '/app/kaiju-distributor'],
  ]);
  assert.match(stage, /&& install -D target\/release\/kaiju-distributor \/app\/kaiju-distributor$/m);
});

test('Dockerfile runs no package\'s own install scripts', () => {
  // Commands only: comment lines dropped, backslash-continued lines joined
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8').replace(/^\s*#.*$/gm, '').replace(/\\\r?\n\s*/g, ' ');
  // npm ci, npm install and npm i, also after --prefix <dir> or --prefix=<dir>
  const installs = dockerfile.match(/\bnpm (?:--prefix[= ]\S+ )?(?:ci|install|i)\b[^\n&;|]*/g) ?? [];
  assert.equal(installs.length, 3, `Dockerfile must install packages in three stages: ${installs.join(' | ')}`);
  for (const install of installs) assert.ok(install.split(/\s+/).includes('--ignore-scripts'), install);
});

test('Dockerfile runtime stage owns /app/config as node:node (0700) and declares USER node before ENTRYPOINT so non-root runs enforce umask 077', () => {
  const dockerfile = readFileSync(join(REPO, 'Dockerfile'), 'utf8');
  const runtimeStage = /^FROM node:\S+ AS runtime[\s\S]*$/m.exec(dockerfile)?.[0] ?? '';
  assert.ok(runtimeStage.length > 0, 'Dockerfile must define a runtime stage');

  assert.match(runtimeStage, /chown\s+-R\s+node:node\s+\/app\/config\b/, 'runtime stage must chown /app/config to node:node');
  assert.match(runtimeStage, /chmod\s+0?700\s+\/app\/config\b/, 'runtime stage must set /app/config mode 0700');

  const userMatch = /^USER\s+(\S+)\s*$/m.exec(runtimeStage);
  assert.ok(userMatch, 'runtime stage must set a non-root USER directive');
  assert.equal(userMatch[1], 'node', 'runtime USER must be node (UID 1000, matching docker-compose default)');
  const entrypointIdx = runtimeStage.search(/^ENTRYPOINT\b/m);
  assert.ok(entrypointIdx > (userMatch.index ?? Infinity), 'USER node must appear before ENTRYPOINT');

  const cfgDir = mkdtempSync(join(tmpdir(), 'ck-entrypoint-umask-'));
  const fakeBin = mkdtempSync(join(tmpdir(), 'ck-entrypoint-bin-'));
  try {
    // Simulate USER node (UID 1000) even if the test runner itself ever executes as UID 0.
    const idBin = join(fakeBin, 'id');
    spawnSync('/bin/sh', ['-c', 'printf "#!/bin/sh\\n[ \\"\\$*\\" = -u ] && echo 1000 || exec /usr/bin/id \\"\\$@\\"\\n" > "$1" && chmod 0755 "$1"', '--', idBin]);
    const r = spawnSync('/bin/sh', ['-c', 'umask 022; exec "$1" /bin/sh -c umask', '--', join(REPO, 'scripts/docker-entrypoint.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`, KAIJU_CONFIG_DIR: cfgDir },
    });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout.trim().split('\n').at(-1) ?? '', /^0*77$/, `non-root USER node run must set umask 077, got: ${r.stdout}`);
    const createdCfg = join(cfgDir, 'config.json');
    assert.ok(existsSync(createdCfg), 'entrypoint must create default config.json');
    assert.equal(statSync(createdCfg).mode & 0o777, 0o600, 'default config.json must be created with 0600 permissions');
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  }
});
