// Unit tests should wait for an observable event with a bounded timeout, not a fixed sleep
// (`await new Promise(r => setTimeout(r, 50))`). On a loaded runner, a fixed sleep flakes.
// Existing legacy waits are frozen at their current counts; any new fixed sleep fails here
// unless marked on the same line with `// sleep-ok: <reason>`.
// Run: node --import tsx --test --test-force-exit tests/unit/test-sleep-guard.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const UNIT_DIR = path.resolve('tests/unit');
const FIXED_SLEEP = /\bawait\s+new\s+Promise(?:\s*<[^>]*>)?\s*\(\s*(?:\(\s*)?(\w+)\s*\)?\s*=>\s*setTimeout\s*\(\s*\1\s*,\s*[^)]+\)\s*\)/;
const SLEEP_OK = /\/\/\s*sleep-ok:/i;

// Frozen legacy baseline (file -> max allowed unmarked bare sleep lines). Shrink as tests are refactored; never grow.
const LEGACY_MAX: Record<string, number> = {
  'health-connection-cap.test.ts': 1,
  'name-lookup.test.ts': 2,
  'process-trace.test.ts': 3,
  'step-timing.test.ts': 1,
  'unscramble-queue.test.ts': 3,
  'unscramble-unchanged.test.ts': 2,
  'video-proxy-reconnects.test.ts': 1,
};

function unmarkedSleepLines(text: string): number[] {
  const hits: number[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith('//')) continue;
    if (FIXED_SLEEP.test(line) && !SLEEP_OK.test(line)) {
      hits.push(i + 1);
    }
  }
  return hits;
}

test('detector flags bare fixed sleeps and allows event waits or sleep-ok comments', () => {
  assert.deepEqual(unmarkedSleepLines('await new Promise(r => setTimeout(r, 50));'), [1]);
  assert.deepEqual(unmarkedSleepLines('await new Promise<void>((resolve) => setTimeout(resolve, 100));'), [1]);
  assert.deepEqual(unmarkedSleepLines('await new Promise(r => setTimeout(r, 50)); // sleep-ok: measures elapsed timer'), []);
  assert.deepEqual(unmarkedSleepLines('// await new Promise(r => setTimeout(r, 50));'), []);
  assert.deepEqual(unmarkedSleepLines('const timer = setTimeout(() => reject(new Error("timeout")), 5000);'), []);
});

test('no new unmarked fixed sleeps in tests/unit', () => {
  const self = path.basename(import.meta.filename);
  const violations: string[] = [];
  for (const entry of fs.readdirSync(UNIT_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.test.ts') || entry.name === self) continue;
    const hits = unmarkedSleepLines(fs.readFileSync(path.join(UNIT_DIR, entry.name), 'utf8'));
    const allowed = LEGACY_MAX[entry.name] ?? 0;
    if (hits.length > allowed) {
      violations.push(`tests/unit/${entry.name}: ${hits.length} fixed sleep(s) at lines [${hits.join(', ')}] (allowed ${allowed})`);
    }
  }
  assert.deepEqual(violations, [], 'wait for an event instead of fixed setTimeout sleeps (or mark timer-only tests with // sleep-ok: <reason>)');
});
