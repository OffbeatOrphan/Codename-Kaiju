#!/usr/bin/env node
// The upstream guard: nothing of Usenet Ultimate is left.
//
//   node scripts/upstream-guard.mjs [repo]           every tracked file: its name, its text, and its bytes
//   node scripts/upstream-guard.mjs --built [repo]   what ships: every file under dist/ and ui/dist/
//
// It refuses, in any case and with any separator: upstream's name, its play feature's name, its owner, the support
// links (Discord, Ko-fi, PayPal, Patreon, Buy Me a Coffee) and the crown, on one line or split over two (a comment's
// continuation marker dropped); and upstream's icons and PDFs by SHA-256, so a renamed copy still fails. Let through: the archive (docs/upstream/), and the named allow-list below, each entry
// with its reason and, where it can, the one line it allows. `npm run check` runs both.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const S = '(?:[\\s_.-]|%[0-9a-f]{2})*'; // any separator (URL-encoded too, as in a Markdown link), or none
const S1 = '(?:[\\s_.-]|%[0-9a-f]{2})+'; // at least one separator
export const PATTERNS = [
  ['upstream\'s name', new RegExp(`usenet${S}ultimate`, 'i')],
  ['upstream\'s play feature', new RegExp(`ultimate${S}fallback`, 'i')],
  ['upstream\'s owner', /dsmart33/i],
  ['a support link', new RegExp(`discord|\\bko${S}fi\\b|paypal|\\bpay${S1}pal\\b|patreon|buy${S}me${S}a${S}coffee`, 'i')],
  ['the crown', /👑/u],
];

/** Upstream's binary files, by SHA-256 (their copies are in docs/upstream/). */
export const UPSTREAM_FILES = {
  '6db5af108091c5ef35731e6ebee4b2aa6dbaba94e50b23c49a587e831ed4f7c1': 'apple-touch-icon-180x180.png (the crown)',
  'e03a4a9c7bb4641e5391e1f67d4f505a96c557dc8482a32b84c97954533f76c2': 'favicon.ico (the crown)',
  'a5924e4b5239a7b0408fe2d9dd61ae4b55f265564967cb470806f3bff0472490': 'pwa-512x512.png / maskable-icon-512x512.png (the crown)',
  '1ffab1eb13496fdc4976934f03c6b19d69b91b782f2ced7de030626a21055bf2': 'pwa-192x192.png (the crown)',
  '27a8c5795d7c9a22d879bbf544506bc6c1c42bf99fdb281d4900a0e3ed896bf3': 'pwa-64x64.png (the crown)',
  '5b84d7af969d671d35df94c3ca8da3fb92c761a29ca419fa2f8a400522c9859e': 'pwa-icon.svg (the crown)',
  '2b9dc199571654a0a4b2e1c27d38e75bdc5307c8161f8fcfd366a901e6dbbb8f': 'the v1.3.0 changelog PDF',
  'df3f0a1e795c4d9ad595a3d5f0303db2f82fe695690dea7d30011667d0ece34f': 'the v1.4.0 changelog PDF',
  '7d922d39e554011c07aeee43d0f8394baf8f24f8efad94aa3ee17bfa5931be6b': 'the v1.4.1 changelog PDF',
};

/** The archive: upstream's own files, kept as they were. */
const ARCHIVE = 'docs/upstream/';

/** The allow-list. `line`: the only lines of the file let through (absent: the whole file). */
export const ALLOWED = [
  { path: 'LICENSE', line: /^Copyright \(c\) 2026 Usenet Ultimate Contributors$/,
    why: 'MIT requires keeping upstream\'s copyright notice' },
  { path: 'package-lock.json', line: /^\s*"(type": "patreon|url": "https:\/\/www\.patreon\.com\/[\w-]+)",?$/,
    why: 'a dependency\'s own funding link (npm metadata), not upstream\'s' },
  { path: 'scripts/upstream-guard.mjs', why: 'the guard\'s own pattern list' },
  { path: 'tests/unit/upstream-guard.test.ts', why: 'the guard\'s test feeds it every pattern' },
];

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

/** Every finding in one file: `path[:line]: what`. */
export function findIn(path, buf) {
  const out = [];
  if (path.startsWith(ARCHIVE)) return out;
  const allowed = ALLOWED.filter(a => a.path === path);
  if (allowed.some(a => !a.line)) return out;
  for (const [what, re] of PATTERNS) if (re.test(path)) out.push(`${path}: ${what} in the file's name`);
  const hash = createHash('sha256').update(buf).digest('hex');
  if (UPSTREAM_FILES[hash]) out.push(`${path}: upstream's file (${UPSTREAM_FILES[hash]})`);
  if (isBinary(buf)) return out;
  const lines = buf.toString('utf8').split('\n');
  lines.forEach((text, i) => {
    for (const [what, re] of PATTERNS) {
      if (!re.test(text)) continue;
      if (allowed.some(a => a.line.test(text))) continue;
      out.push(`${path}:${i + 1}: ${what}: ${text.trim().slice(0, 160)}`);
    }
    // A name split over this line and the next (such as "Ultimate\n * Fallback" in a comment): joined
    // without the next line's comment marker, it is found where neither line has it alone.
    if (i + 1 >= lines.length) return;
    const next = lines[i + 1];
    const joined = `${text} ${next.replace(CONTINUATION, '')}`;
    for (const [what, re] of PATTERNS) {
      if (re.test(text) || re.test(next) || !re.test(joined)) continue;
      if (allowed.some(a => a.line.test(text) || a.line.test(next))) continue;
      out.push(`${path}:${i + 1}: ${what}, split over two lines: ${text.trim().slice(0, 80)} / ${next.trim().slice(0, 80)}`);
    }
  });
  return out;
}

/** A line's leading comment marker (` * `, `//`, `#`, `--`, `;`, `>`), dropped when it continues the line before. */
const CONTINUATION = /^\s*(?:\*|\/\/+|#+|--|;+|>+)?\s*/;

function tracked(repo) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: repo }).toString('utf8').split('\0').filter(Boolean)
    .filter(p => existsSync(join(repo, p)));
}

function walk(dir, repo) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(n => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p, repo) : [relative(repo, p)];
  });
}

function main(argv) {
  const built = argv.includes('--built');
  const repo = argv.find(a => !a.startsWith('--')) ?? process.cwd();
  const files = built
    ? [...walk(join(repo, 'dist'), repo), ...walk(join(repo, 'ui/dist'), repo)]
    : tracked(repo);
  const found = files.flatMap(p => findIn(p, readFileSync(join(repo, p))));
  if (found.length) {
    console.error(`Upstream guard: ${found.length} trace(s) of Usenet Ultimate ${built ? 'in the built output' : 'in tracked files'}:`);
    for (const f of found) console.error('  ' + f);
    console.error('Rename or remove them. An upstream name only a migration may keep goes in ALLOWED, with its reason.');
    return 1;
  }
  console.log(`Upstream guard: ${files.length} ${built ? 'built' : 'tracked'} files, no trace of Usenet Ultimate.`);
  return 0;
}

// Run as a script: compared as URLs, so a path with a space, an accent or a symlink still runs it (a plain
// 'file://' + path matches none of those, and the guard would exit 0 having checked nothing).
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
