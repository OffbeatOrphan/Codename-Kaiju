// tests/fixtures/nzbs/scrub.py, which makes a test fixture of a captured NZB: a segment it cannot read stops it. Left out
// without a word, it would make a hole the capture never had.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRUB = fileURLToPath(new URL('../fixtures/nzbs/scrub.py', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'scrub-nzb-'));
after(() => rmSync(dir, { recursive: true }));

function scrub(segments: string[], ...flags: string[]) {
  const from = join(dir, 'captured.nzb'), to = join(dir, 'fixture.nzb');
  rmSync(to, { force: true });
  writeFileSync(from, `<nzb>\n<file poster="a@b" subject="&quot;a.mkv&quot;">\n <segments>\n${segments.map(s => `  ${s}\n`).join('')} </segments>\n</file>\n</nzb>\n`);
  const run = spawnSync('python3', ['-I', SCRUB, ...flags, from, to], { encoding: 'utf8' });
  return { status: run.status, stderr: run.stderr, out: existsSync(to) ? readFileSync(to, 'utf8') : undefined };
}
const READ = '<segment bytes="10" number="1">one@news</segment>';

test('a capture whose segments all read is scrubbed, each segment kept', () => {
  const { status, out } = scrub([READ, '<segment bytes="10" number="2">two@news</segment>'], '--whole');
  assert.equal(status, 0);
  assert.equal(out?.match(/@fixture<\/segment>/g)?.length, 2);
  assert.doesNotMatch(out ?? '', /@news/);
});

for (const [what, segment] of [
  ['its number before its bytes', '<segment number="2" bytes="10">two@news</segment>'],
  ['no number', '<segment bytes="10">two@news</segment>'],
  ['single quotes', "<segment bytes='10' number='2'>two@news</segment>"],
]) {
  test(`a segment with ${what} stops it, whole or trimmed, and no fixture is written`, () => {
    for (const flags of [['--whole'], []]) {
      const { status, stderr, out } = scrub([READ, segment], ...flags);
      assert.notEqual(status, 0);
      assert.match(stderr, /1 of 2 segments of file 1/);
      assert.equal(out, undefined);
    }
  });
}

test('two postings of one segment number keep two message-ids, whole or trimmed', () => {
  const twice = Array.from({ length: 8 }, (_, i) => [
    `<segment bytes="10" number="${i + 1}">first-${i + 1}@news</segment>`,
    `<segment bytes="11" number="${i + 1}">second-${i + 1}@news</segment>`,
  ]).flat();
  for (const flags of [['--whole'], []]) {
    const { status, out } = scrub(twice, ...flags);
    assert.equal(status, 0);
    const ids = [...(out ?? '').matchAll(/number="(\d+)">([^<]+)</g)].map(m => [m[1], m[2]]);
    const numbers = new Set(ids.map(([n]) => n));
    assert.equal(ids.length, numbers.size * 2, 'each kept number keeps both postings');
    assert.equal(new Set(ids.map(([, id]) => id)).size, ids.length, 'and each posting its own message-id');
    assert.equal(numbers.size, flags.length ? 8 : 5);
    assert.doesNotMatch(out ?? '', /@news/);
  }
});
