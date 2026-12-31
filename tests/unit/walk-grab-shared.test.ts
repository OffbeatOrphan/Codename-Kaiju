// A clicked entry and the title's hunt that grab one NZB at the same moment download it once.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/walk-grab-shared.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { redirectConfigDir } from './redirect-config.ts';
import { until } from './stand-in-reactor.ts';

const redirected = redirectConfigDir('ck-grab-shared-');
const { configData } = await import('../../src/config/index.ts');
const { walkGrab } = await import('../../src/backends/nzbGrab.ts');
const { getCachedNzbContent } = await import('../../src/health/nzbContentCache.ts');

let asked: http.ServerResponse[] = [];
const server = http.createServer((_req, res) => { asked.push(res); });
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const saved = configData.indexers;
configData.indexers = [{ name: 'Main', url: `${base}/api`, apiKey: 'k', enabled: true, local: true }] as never;
after(() => { configData.indexers = saved; server.closeAllConnections(); server.close(); redirected.restore(); });
const send = () => asked[0].end('<?xml version="1.0"?><nzb></nzb>');

test('two grabs of one NZB at the same moment are one download', async () => {
  asked = [];
  const both = [walkGrab(`${base}/one.nzb`, 'One', { indexerName: 'Main' }), walkGrab(`${base}/one.nzb`, 'One', { indexerName: 'Main', stop: new AbortController().signal })];
  await until(() => asked.length > 0, 'the indexer is asked');
  send();
  await Promise.all(both);
  assert.equal(asked.length, 1);
});

test('the hunt is stopped while the clicked entry waits for the same NZB: the download goes on for it', async () => {
  asked = [];
  const hunt = new AbortController();
  const stopped = assert.rejects(walkGrab(`${base}/two.nzb`, 'Two', { indexerName: 'Main', stop: hunt.signal }), /stopped/);
  const clicked = walkGrab(`${base}/two.nzb`, 'Two', { indexerName: 'Main' });
  await until(() => asked.length > 0, 'the indexer is asked');
  hunt.abort();
  await stopped;
  send();
  await clicked;
  assert.equal(asked.length, 1);
  assert.ok(await getCachedNzbContent(`${base}/two.nzb`));
});

test('the only one that waits is stopped: the download is cut off', async () => {
  asked = [];
  const hunt = new AbortController();
  const stopped = assert.rejects(walkGrab(`${base}/three.nzb`, 'Three', { indexerName: 'Main', stop: hunt.signal }), /stopped/);
  await until(() => asked.length > 0, 'the indexer is asked');
  let cut = false;
  asked[0].once('close', () => { cut = true; });
  hunt.abort();
  await stopped;
  await until(() => cut, 'the connection is let go');
});

test('a press that joins an Ambush\'s grab still in the indexer\'s line moves it up', async () => {
  asked = [];
  const urls: string[] = [];
  const note = (req: http.IncomingMessage) => { urls.push(req.url ?? ''); };
  server.on('request', note);
  (configData.indexers[0] as { rateLimits?: object }).rateLimits = { maxConcurrent: 1 };
  try {
    const ambush = { what: 'ambush' as const, pressed: new AbortController().signal };
    const never = () => new AbortController().signal;
    const all = [
      walkGrab(`${base}/under-way.nzb`, 'Under way', { indexerName: 'Main', stop: never(), asker: ambush }),
      walkGrab(`${base}/before.nzb`, 'Before', { indexerName: 'Main', stop: never(), asker: ambush }),
      walkGrab(`${base}/clicked.nzb`, 'Clicked', { indexerName: 'Main', stop: never(), asker: ambush }),
    ];
    await until(() => asked.length === 1, 'the first is asked');
    all.push(walkGrab(`${base}/clicked.nzb`, 'Clicked', { indexerName: 'Main' }));
    for (let i = 0; i < 3; i++) {
      await until(() => asked.length === i + 1, `download ${i + 1} is asked`);
      asked[i].end('<?xml version="1.0"?><nzb></nzb>');
    }
    await Promise.all(all);
    assert.deepEqual(urls, ['/under-way.nzb', '/clicked.nzb', '/before.nzb']);
  } finally {
    server.off('request', note);
    delete (configData.indexers[0] as { rateLimits?: object }).rateLimits;
  }
});

test('an Ambush\'s grab that is over, or was stopped, no longer listens for the press', async () => {
  const press = new AbortController(), ambush = { what: 'ambush' as const, pressed: press.signal };
  const listening = () => getEventListeners(press.signal, 'abort').length;
  asked = [];
  const done = walkGrab(`${base}/over.nzb`, 'Over', { indexerName: 'Main', stop: new AbortController().signal, asker: ambush });
  await until(() => asked.length > 0, 'the indexer is asked');
  assert.equal(listening(), 1);
  send();
  await done;
  assert.equal(listening(), 0, 'after its answer');

  asked = [];
  const hunt = new AbortController(), other = new AbortController().signal;
  const stopped = assert.rejects(walkGrab(`${base}/left.nzb`, 'Left', { indexerName: 'Main', stop: hunt.signal, asker: ambush }), /stopped/);
  const goesOn = walkGrab(`${base}/left.nzb`, 'Left', { indexerName: 'Main', stop: other, asker: { what: 'ambush', pressed: new AbortController().signal } });
  await until(() => asked.length > 0, 'the indexer is asked');
  hunt.abort();
  await stopped;
  assert.equal(listening(), 0, 'after a stop, though another waits for the same NZB');
  send();
  await goesOn;
});
