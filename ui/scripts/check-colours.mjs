#!/usr/bin/env node
// The colour check: components use only Codename: Kaiju's role tokens. It refuses, in every
// .ts/.tsx/.css file of the settings app (src/app/, or the folder given), a Tailwind palette class (`text-red-500`,
// `bg-white`), a raw colour (`#c62a2f`, `rgb(…)`, `hsl(…)`, `oklch(…)`) and a named CSS colour in a style. tokens.css is
// the one file that holds raw colours. Comments are skipped, so a `#abc` written in one is not a colour.
// Usage: node scripts/check-colours.mjs [folder]   (exit 1 lists each problem as file:line)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PALETTE = 'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe';
const PREFIX = String.raw`(?:bg|text|border(?:-[xytrblse])?|ring(?:-offset)?|outline|fill|stroke|from|via|to|decoration|divide|placeholder|caret|accent|shadow|inset-shadow|inset-ring|drop-shadow|text-shadow)`;
const paletteClass = new RegExp(String.raw`(?<![\w-])${PREFIX}-(?:(?:${PALETTE})-\d{2,3}|black|white)(?:\/\d+)?(?![\w-])`);
const colourFn = /(?<![a-zA-Z0-9-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const anyHex = /#[0-9a-f]{3,8}(?![\w-])/i;
// In code a hex is a colour where one goes: an arbitrary Tailwind value, or anywhere inside a string (a style value
// such as "1px solid #c62a2f" or a gradient, a constant, an SVG colour attribute; not only
// a string that starts with the hex).
const codeHex = new RegExp(String.raw`(?:\[[^\]\s]*${anyHex.source}|['"\`][^'"\`]*${anyHex.source})`, 'i');
const NAMED = 'black|white|red|orange|yellow|green|blue|purple|pink|brown|gray|grey|silver|gold|navy|teal|olive|maroon|lime|aqua|cyan|magenta|fuchsia|indigo|violet|coral|salmon|tomato|crimson|khaki|beige|ivory|tan|plum|orchid|turquoise|chocolate|firebrick|darkred|darkgreen|darkblue|lightgray|lightgrey|darkgray|darkgrey|whitesmoke|gainsboro';
const COLOUR_PROPS = 'color|background|backgroundColor|background-color|borderColor|border-color|border|fill|stroke|outline|outlineColor|outline-color|boxShadow|box-shadow|textDecorationColor|caretColor|caret-color|accentColor|accent-color';
const namedInStyle = new RegExp(String.raw`(?:${COLOUR_PROPS})\s*:\s*['"\`]?[^'"\`;,}]*\b(?:${NAMED})\b`, 'i');
// A named colour in an SVG colour attribute (fill="white"); currentColor and none are not colours of their own.
const namedInSvg = new RegExp(String.raw`\b(?:fill|stroke|color|stopColor|floodColor)=['"{]+(?:${NAMED})\b`, 'i');

/** Blank out comments, keeping line breaks so line numbers still match. */
function withoutComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, (c, before) => before + ' '.repeat(c.length - before.length));
}

/** The problems in one file's text: [{ line, what }]. */
export function colourProblems(text, file) {
  const css = file.endsWith('.css');
  const problems = [];
  withoutComments(text).split('\n').forEach((line, i) => {
    const say = (what) => problems.push({ line: i + 1, what });
    const p = line.match(paletteClass);
    if (p) say(`Tailwind palette class "${p[0]}": use a role token (bg-surface, text-text-muted, …)`);
    if ((css ? anyHex : codeHex).test(line)) say('raw hex colour: use a role token');
    const f = line.match(colourFn);
    if (f) say(`raw colour "${f[0]}…)": use a role token`);
    if (namedInStyle.test(line) || (!css && namedInSvg.test(line))) say('named CSS colour: use a role token');
  });
  return problems;
}

function* files(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.(tsx?|css)$/.test(e.name) && e.name !== 'tokens.css') yield p;
  }
}

/** Every problem under `dir`, as "file:line: what". */
export function checkFolder(dir) {
  const out = [];
  for (const f of files(dir)) {
    for (const { line, what } of colourProblems(fs.readFileSync(f, 'utf8'), f)) out.push(`${path.relative(dir, f)}:${line}: ${what}`);
  }
  return out;
}

// Run as a script: compared as URLs, so a checkout path with a space or a symlink still runs the check.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const dir = path.resolve(process.argv[2] ?? 'src/app');
  const out = checkFolder(dir);
  if (out.length) {
    console.error(`Colour check: ${out.length} problem(s) in ${dir}. Components use only role tokens (src/app/tokens.css).`);
    for (const l of out) console.error('  ' + l);
    process.exit(1);
  }
  console.log(`Colour check: role tokens only in ${dir}`);
}
