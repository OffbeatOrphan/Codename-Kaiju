// Backend slot boundary. AltMount is Codename: Kaiju's only Backend: every
// caller goes through getActiveBackend() (src/backends/), and the NzbDAV
// client code (job API, WebDAV client, library search, history and delete)
// is gone and must not come back. Its name is gone too: the play code
// lives in src/play/ and the stream routes under /play.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve('src');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

const rel = (file: string) => path.relative(SRC, file).split(path.sep).join('/');

test('the Backend slot holds one Backend, AltMount', () => {
  const backends = fs.readdirSync(path.join(SRC, 'backends')).filter(f => f.endsWith('.ts')).sort();
  assert.deepEqual(backends, ['altmount.ts', 'altmountBuiltIn.ts', 'altmountSetup.ts', 'capabilities.ts', 'firstByte.ts', 'index.ts', 'nzbCleanup.ts', 'nzbGrab.ts', 'sourceNzb.ts', 'types.ts']);
  const index = fs.readFileSync(path.join(SRC, 'backends/index.ts'), 'utf8');
  assert.match(index, /return createAltmountBackend\(buildAltmountSettings\(\)\);/);
  assert.doesNotMatch(index, /nzbdav/i, 'getActiveBackend has no NzbDAV branch');
});

test('no NzbDAV client code is left', () => {
  const gone = ['nzbdavApi', 'videoDiscovery', 'librarySearch', 'webdavClient', 'historyApi', 'staleFolderCleanup', 'deleteAllTargetsStore', 'bdmvResolver'];
  assert.ok(!fs.existsSync(path.join(SRC, 'nzbdav')), 'src/nzbdav/ is back');
  for (const mod of gone) assert.ok(!fs.existsSync(path.join(SRC, 'play', `${mod}.ts`)), `src/play/${mod}.ts is back`);
  assert.ok(!fs.existsSync(path.join(SRC, 'backends/nzbdav.ts')), 'src/backends/nzbdav.ts is back');
  const importRe = /(?:from\s+|import\()\s*['"]([^'"]+)['"]/g;
  const violations: string[] = [];
  for (const file of sourceFiles(SRC)) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(importRe)) {
      if (m[1] === 'webdav' || gone.includes(path.basename(m[1]).replace(/\.(js|ts)$/, ''))) violations.push(`${rel(file)} imports ${m[1]}`);
    }
  }
  assert.deepEqual(violations, []);
});

// Callers ask what the Backend can do (its capabilities,
// src/backends/capabilities.ts) rather than checking which Backend id is
// selected, so turning a capability on (the Play entry for AltMount)
// touches only src/backends/.
const ID_COMPARE_OWNERS = ['backends/', 'config/'];

test('only the Backend slot and config compare Backend ids', () => {
  const idCompareRe = /(?:[\w.]*backend[\w.]*|\.id)\s*[!=]==?\s*['"](?:nzbdav|altmount)['"]|['"](?:nzbdav|altmount)['"]\s*[!=]==?\s*[\w.]*backend/gi;
  const violations: string[] = [];
  for (const file of sourceFiles(SRC)) {
    if (ID_COMPARE_OWNERS.some(o => rel(file).startsWith(o))) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const m of line.matchAll(idCompareRe)) violations.push(`${rel(file)}:${i + 1} ${m[0]}`);
    });
  }
  assert.deepEqual(violations, [], 'ask backendCapabilities() / backend.capabilities instead of comparing Backend ids');
});

// The Backend's prepare gets its NZB through the one shared
// grab-then-hand-to-Backend step (src/backends/sourceNzb.ts), the single place
// Unscramble plugs in. The Backend never calls grabNzb itself.
const GRAB_OWNERS = ['backends/sourceNzb.ts', 'backends/nzbGrab.ts'];

test('only the shared step calls grabNzb', () => {
  const violations: string[] = [];
  for (const file of sourceFiles(SRC)) {
    if (GRAB_OWNERS.includes(rel(file))) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/\bgrabNzb\b/.test(line) && !/^\s*(\/\/|\*)/.test(line)) violations.push(`${rel(file)}:${i + 1}`);
    });
  }
  assert.deepEqual(violations, [], 'get the NZB from grabSourceNzb (src/backends/sourceNzb.ts) instead');
});

// The code does not say NzbDAV, except for the dead marks' old flag name read on load.
test('no NzbDAV name in src/ outside the dead marks\' old flag name', () => {
  const violations: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/nzbdav/i.test(line)) return;
      if (rel(file) === 'play/sourceMemory.ts' && /isNzbdavFailure/.test(line) && !/nzbdav/i.test(line.replace(/isNzbdavFailure/g, ''))) return;
      violations.push(`${rel(file)}:${i + 1}`);
    });
  }
  assert.deepEqual(violations, []);
});

test('the play routes are mounted under /play, and neither /api/play nor the old paths are', () => {
  const server = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
  const mounts = [...server.matchAll(/app\.use\('([^']+)'/g)].map(m => m[1]);
  // The install links' routes are mounted by mountPlayerLinks (addon/stremioRoutes.ts), which server.ts hands the play
  // routes: its mounts are written there once per link prefix.
  assert.match(server, /^mountPlayerLinks\(app, \{[\s\S]*?\n {2}playRoutes: createPlayStreamRoutes\(/m, 'server.ts hands the play routes to mountPlayerLinks');
  const links = fs.readFileSync(path.join(SRC, 'addon', 'stremioRoutes.ts'), 'utf8');
  const prefixes = [...(/for \(const prefix of \[([^\]]*)\]\)/.exec(links)?.[1] ?? '').matchAll(/'([^']*)'/g)].map(m => m[1]);
  const link = /const link = `\$\{prefix\}([^`]+)`/.exec(links)?.[1];
  assert.deepEqual([prefixes, link], [['/stremio', ''], '/:manifestKey'], 'the two install links');
  for (const m of links.matchAll(/app\.use\(`\$\{link\}([^`]*)`/g)) mounts.push(...prefixes.map(p => `${p}${link}${m[1]}`));
  for (const p of ['/stremio/:manifestKey/play', '/:manifestKey/play']) assert.ok(mounts.includes(p), `${p} is mounted`);
  assert.ok(!mounts.includes('/api/play'), '/api/play is gone');
  assert.deepEqual(mounts.filter(p => /nzbdav/i.test(p)), []);
});
