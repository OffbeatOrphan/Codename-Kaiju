// What the Yamata Reactor's Backend does between its socket and a play: one import_wait line a prepare, and a
// remembered video the Reactor no longer has is prepared again.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/kaiju-wave2-repairs.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { redirectConfigDir } from './redirect-config.ts';
import { standInReactor } from './stand-in-reactor.ts';

redirectConfigDir('ck-kaiju-w2-');
process.env.BACKEND_ID = 'kaiju';
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { prepareStream } = await import('../../src/play/streamHandler.ts');
const { recall, remember } = await import('../../src/play/sourceMemory.ts');
const { savedAsLocal } = await import('./local-indexers.ts');
savedAsLocal('I'); // the stand-in indexer here is on loopback: an indexer added at a local address

const NZB = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;Film.2024.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">a@x</segment></segments></file></nzb>';
let grabs = 0;
const indexer = http.createServer((_req, res) => { grabs++; res.end(NZB); });
await new Promise<void>(done => indexer.listen(0, '127.0.0.1', done));
const nzbUrl = (id: string) => `http://127.0.0.1:${(indexer.address() as AddressInfo).port}/${id}.nzb`;

const reactor = await standInReactor(() => ({ archiveKind: 'rar5' }));
const backend = createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] });
setKaijuBackendForTests(backend);
after(() => { reactor.close(); indexer.close(); });

test('a prepare writes one import_wait line, with the numbers the Reactor answered', async t => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...said: unknown[]) => { lines.push(said.join(' ')); });
  await backend.prepare({ nzbUrl: nzbUrl('one'), title: 'Film.2024', indexerName: 'I' }, { lane: 'blocking' });
  const steps = lines.filter(l => l.includes('"import_wait"')).map(l => JSON.parse(l.slice(l.indexOf('{'))));
  assert.equal(steps.length, 1);
  const { archive_kind, parse_ms, gate_ms, archive_ms, duration_ms } = steps[0];
  assert.deepEqual({ archive_kind, parse_ms, gate_ms, archive_ms, duration_ms }, { archive_kind: 'rar5', parse_ms: 1, gate_ms: 20, archive_ms: 30, duration_ms: 4 });
});

test('a remembered video the Reactor no longer has is asked for again, and not marked dead', async () => {
  const source = { nzbUrl: nzbUrl('two'), title: 'Film.2024.B', indexerName: 'I' };
  remember({ source, play: undefined, ready: { nzoId: 'j', videoPath: 'gone', videoSize: 9 } });
  assert.ok(recall(source).ready, 'the Reactor\'s own entry counts as the active Backend\'s');
  const before = grabs;
  const video = await prepareStream(source);
  assert.match(video.videoPath, /^f-/, 'it plays from a new prepare');
  assert.equal(grabs, before + 1, 'its NZB is grabbed for it');
  assert.equal(recall(source).dead, undefined);
});
