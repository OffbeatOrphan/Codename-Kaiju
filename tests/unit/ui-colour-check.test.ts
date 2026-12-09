// The settings app's components use only role tokens: the colour check, which the UI build
// runs before anything else, refuses a Tailwind palette class or a raw colour in a component, and passes the app as it is.
// tokens.css is the one file that holds raw colours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const CHECK = join(REPO, 'ui/scripts/check-colours.mjs');

function checkTree(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'ck-colour-check-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const r = spawnSync(process.execPath, [CHECK, dir], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const good = `export const A = () => <div className="bg-surface text-text-muted border-border-strong hover:bg-raised shadow-pop">ok</div>;\n`;

test('a component using only role tokens passes', () => {
  const r = checkTree({ 'A.tsx': good, 'tokens.css': ':root { --bg: #f7f9f8; --pop-shadow: 0 1px 2px rgb(0 0 0 / .2); }\n' });
  assert.equal(r.status, 0, r.out);
});

for (const [what, line] of [
  ['a Tailwind palette class', '<p className="text-red-500">x</p>'],
  ['a palette class behind a variant', '<p className="hover:bg-slate-100">x</p>'],
  ['black or white from the palette', '<p className="bg-white">x</p>'],
  ['a palette class with an opacity', '<p className="border-zinc-700/50">x</p>'],
  ['a hex colour in an arbitrary class', '<p className="bg-[#fafafa]">x</p>'],
  ['a hex colour in a style', '<p style={{ color: "#c62a2f" }}>x</p>'],
  ['an rgb colour in an arbitrary class', '<p className="shadow-[0_1px_2px_rgb(0_0_0/.2)]">x</p>'],
  ['an hsl colour', '<p style={{ color: "hsl(10 50% 50%)" }}>x</p>'],
  ['an oklch colour', '<p style={{ color: "oklch(0.7 0.1 30)" }}>x</p>'],
  ['a named CSS colour in a style', '<p style={{ background: "orange" }}>x</p>'],
  // Colours inside a longer value.
  ['a hex colour inside a border value', '<p style={{ border: "1px solid #c62a2f" }}>x</p>'],
  ['a hex colour inside a shadow value', '<p style={{ boxShadow: "0 0 0 2px #fff" }}>x</p>'],
  ['a hex colour inside a gradient', '<p style={{ background: "linear-gradient(#fff)" }}>x</p>'],
  ['a hex colour in a constant', 'const danger = "#c62a2f"; <p style={{ color: danger }}>x</p>'],
  ['a named colour in an SVG attribute', '<svg><path fill="white" /></svg>'],
] as const) {
  test(`the check refuses ${what} in a component, naming the file and line`, () => {
    const r = checkTree({ 'parts/B.tsx': `export const B = () => (\n  ${line}\n);\n` });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /parts\/B\.tsx:2/);
  });
}

test('the check refuses a raw colour in a stylesheet other than tokens.css', () => {
  const r = checkTree({ 'app.css': 'body { color: #1a211e; }\n' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /app\.css:1/);
});

test('the settings app as it is passes the check', () => {
  const r = spawnSync(process.execPath, [CHECK], { encoding: 'utf8', cwd: join(REPO, 'ui') });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('the UI build runs the check before it builds', () => {
  const pkg = JSON.parse(readFileSync(join(REPO, 'ui/package.json'), 'utf8'));
  assert.match(pkg.scripts.build, /^node scripts\/check-colours\.mjs && /);
});
