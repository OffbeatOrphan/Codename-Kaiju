// Nothing of Usenet Ultimate is left: the guard refuses upstream's names, links,
// support links and crown in any tracked file or file name, upstream's icons and PDFs by their bytes however they are
// named, and the same in the built output; it lets through only its named allow-list and the archive (docs/upstream/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const GUARD = join(REPO, 'scripts/upstream-guard.mjs');

/** Run the guard over a git repo holding `files` (`built`: over its dist/ and ui/dist/ instead). */
function guard(files: Record<string, string | Buffer>, built = false) {
  const dir = mkdtempSync(join(tmpdir(), 'ck-upstream-guard-'));
  try {
    const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    git('init', '-q');
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    git('add', '-A');
    const r = spawnSync(process.execPath, [GUARD, ...(built ? ['--built'] : []), dir], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a clean tree passes', () => {
  const r = guard({ 'README.md': '# Codename: Kaiju\n', 'src/a.ts': 'export const play = 1;\n' });
  assert.equal(r.status, 0, r.out);
});

test('every spelling of upstream\'s names, its owner, its support links and the crown is refused, with file and line', () => {
  for (const bad of ['Usenet Ultimate', 'usenet-ultimate', 'usenetultimate', 'Usenet_Ultimate', 'USENET ULTIMATE',
    'ultimateFallback', 'UltimateFallback', 'ULTIMATE_FALLBACK_X', 'Ultimate-Fallback', 'ultimate fallback',
    'join our Discord', 'ko-fi.com/x', 'Kofi', 'paypal.me/x', 'patreon.com/x', 'buymeacoffee.com/x', 'DSmart33', '👑 x']) {
    const r = guard({ 'docs/notes.md': `line one\nsays ${bad} here\n` });
    assert.equal(r.status, 1, `${bad}: ${r.out}`);
    assert.match(r.out, /docs\/notes\.md:2/, bad);
  }
});

test('the spellings the first guard let through are refused too: spaced, underscored and URL-encoded', () => {
  for (const bad of ['Buy Me a Coffee', 'buy_me_a_coffee', 'Ko fi', 'ko_fi', 'Ko-Fi', 'Pay Pal', 'pay_pal',
    '[notes](Usenet%20Ultimate%20v1.4.1.pdf)', 'Ultimate%20Fallback', 'Usenet%2DUltimate']) {
    const r = guard({ 'docs/notes.md': `line one\nsays ${bad} here\n` });
    assert.equal(r.status, 1, `${bad}: ${r.out}`);
  }
  // Words that merely contain the letters stay allowed.
  assert.equal(guard({ 'docs/notes.md': 'a kofinger, a payload, palpable text, repay palettes\n' }).status, 0);
});

test('the guard runs from a checkout path with a space in it, and still refuses, never exiting 0 having checked nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ck guard with space-'));
  try {
    const copy = join(dir, 'upstream-guard.mjs');
    writeFileSync(copy, readFileSync(GUARD));
    const repo = join(dir, 'my repo');
    mkdirSync(join(repo, 'docs'), { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'docs/notes.md'), 'says Usenet Ultimate here\n');
    spawnSync('git', ['add', '-A'], { cwd: repo });
    const r = spawnSync(process.execPath, [copy, repo], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /docs\/notes\.md:1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file named after upstream is refused', () => {
  const r = guard({ 'changelogs/Usenet Ultimate v1.4.1.txt': 'notes\n' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /changelogs\/Usenet Ultimate v1\.4\.1\.txt/);
});

test('upstream\'s icon is refused by its bytes under any name', () => {
  const crown = readFileSync(join(REPO, 'docs/upstream/icons/pwa-512x512.png'));
  const r = guard({ 'public/logo.png': crown });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /public\/logo\.png: upstream's file/);
});

test('the archive and the allow-list pass; an allowed file passes only its allowed lines', () => {
  assert.equal(guard({ 'docs/upstream/README.md': 'Usenet Ultimate, Discord, 👑\n' }).status, 0);
  assert.equal(guard({ 'LICENSE': 'MIT License\n\nCopyright (c) 2026 Usenet Ultimate Contributors\n' }).status, 0);
  const r = guard({ 'LICENSE': 'MIT License\n\nCopyright (c) 2026 Usenet Ultimate Contributors\nJoin the Usenet Ultimate Discord\n' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /LICENSE:4/);
});

test('the built output is checked too: a bundle carrying upstream\'s name fails', () => {
  assert.equal(guard({ 'dist/server.js': 'console.log("Codename: Kaiju")\n', 'ui/dist/assets/a.js': 'x="Codename: Kaiju"\n' }, true).status, 0);
  const r = guard({ 'ui/dist/assets/a.js': 'x="https://discord.gg/abc"\n' }, true);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /ui\/dist\/assets\/a\.js:1/);
});

test('no built file is allowed: the old-name migration is gone, so its compiled copy is refused too', () => {
  const old = 'export const OLD_PLAY_KEY = "ultimateFallback";\n';
  const r = guard({ 'dist/config/upstreamNames.js': old, 'dist/play/ultimateFallback.js': old }, true);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /dist\/config\/upstreamNames\.js:1: upstream's play feature/);
  assert.match(r.out, /dist\/play\/ultimateFallback\.js: upstream's play feature in the file's name/);
});

test('a name split over two lines is refused, a comment\'s continuation marker included', () => {
  for (const [name, body] of [
    ['src/a.ts', '/**\n * shared by the caches and Ultimate\n * Fallback.\n */\n'],
    ['src/b.ts', '// the Usenet\n// Ultimate addon\n'],
    ['installer/c.py', '# upstream\'s Ultimate\n#   Fallback\n'],
    ['docs/d.md', 'a paragraph about Usenet\nUltimate, wrapped\n'],
    ['docs/e.md', 'buy me\na coffee\n'],
  ]) {
    const r = guard({ [name]: body });
    assert.equal(r.status, 1, `${name}: ${r.out}`);
    assert.match(r.out, new RegExp(`${name.replace('.', '\\.')}:\\d`), name);
  }
  // Two lines that only end and begin with the letters stay allowed.
  assert.equal(guard({ 'docs/f.md': 'the ultimate\nanswer\nfallback is fine\n' }).status, 0);
});
