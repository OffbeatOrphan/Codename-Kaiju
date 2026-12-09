// Process trace: what the whole process did while a piece of work ran (CPU, GC, event loop, heap).
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import perfHooks, { performance } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { startProcessTrace } from '../../src/utils/processTrace.ts';

// Hold the loop until the process has used `ms` of CPU: a loop timed by the wall clock gets less CPU than its
// time when other processes share the cores, and the trace measures CPU.
const busy = (ms: number) => {
  const from = process.cpuUsage();
  for (let used = 0; used < ms * 1000; used = (u => u.user + u.system)(process.cpuUsage(from))) { /* hold the loop */ }
};

test('a trace around work that holds the loop shows its CPU, the loop delay and a busy loop', async () => {
  const end = startProcessTrace();
  await new Promise(r => setTimeout(r, 10)); // let the delay histogram take a sample before the loop is held
  busy(80);
  await new Promise(r => setTimeout(r, 10));
  const t = end();
  assert.ok(t.cpu_ms >= 60, `cpu_ms ${t.cpu_ms}`);
  assert.ok(t.loop_max_ms >= 60, `loop_max_ms ${t.loop_max_ms}`);
  assert.ok(t.elu >= 0.5 && t.elu <= 1, `elu ${t.elu}`);
  assert.ok(t.heap_mb > 0);
});

// A busy machine really does hold an idle process up (elu 1 and 55 ms of loop delay around a plain wait), so an
// idle trace has no fixed limits. The same meters are read just outside and just inside the trace instead: its numbers
// lie between the two however late the process ran.
test('a trace around idle waiting shows the CPU and loop use of that wait only', async () => {
  const meters = () => ({ cpu: process.cpuUsage(), elu: performance.eventLoopUtilization() });
  const since = (from: ReturnType<typeof meters>) => {
    const cpu = process.cpuUsage(from.cpu);
    const { active, idle } = performance.eventLoopUtilization(from.elu);
    return { cpu: (cpu.user + cpu.system) / 1000, active, idle };
  };
  const outer0 = meters();
  const end = startProcessTrace();
  const inner0 = meters();
  await new Promise(r => setTimeout(r, 60));
  const inner = since(inner0);
  const t = end();
  const outer = since(outer0);
  assert.ok(t.cpu_ms >= inner.cpu - 1 && t.cpu_ms <= outer.cpu + 1, `cpu_ms ${t.cpu_ms}, not ${inner.cpu} to ${outer.cpu}`);
  const least = inner.active / (inner.active + outer.idle);
  const most = outer.active / (outer.active + inner.idle);
  assert.ok(t.elu >= least - 0.01 && t.elu <= most + 0.01, `elu ${t.elu}, not ${least} to ${most}`);
});

test('a loop that is never late shows no loop delay, and a late one its lateness', t => {
  // Stands in for Node's histogram: nanoseconds, with the 2 ms between samples held in every one.
  const delays = (max: number, p99: number) => {
    const mocked = t.mock.method(perfHooks, 'monitorEventLoopDelay', () => ({
      enable: () => true, disable: () => true, count: 30, max: max * 1e6, percentile: (p: number) => (p === 99 ? p99 : 0) * 1e6,
    }) as unknown as ReturnType<typeof perfHooks.monitorEventLoopDelay>);
    syncBuiltinESMExports(); // processTrace.ts imports it by name
    try {
      const { loop_max_ms, loop_p99_ms } = startProcessTrace()();
      return { loop_max_ms, loop_p99_ms };
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  };
  assert.deepEqual(delays(2.1, 2.1), { loop_max_ms: 0, loop_p99_ms: 0 });
  assert.deepEqual(delays(57, 12), { loop_max_ms: 55, loop_p99_ms: 10 });
});

test('garbage collection during the work is counted, and only in the trace it fell in', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const before = startProcessTrace()();
  assert.equal(before.gc_n, 0, 'a trace with no collection counts none');
  const end = startProcessTrace();
  gc(); gc();
  await new Promise(r => setImmediate(r)); // a trace ends one turn after its work (processTrace.ts)
  const t = end();
  assert.ok(t.gc_n >= 2, `gc_n ${t.gc_n}`);
  assert.ok(t.gc_ms >= 0);
});
