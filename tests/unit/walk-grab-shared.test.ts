// A clicked entry and the title's hunt that grab one NZB at the same moment download it once.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/walk-grab-shared.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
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
  const both = [walkGrab(`${base}/one.nzb`, 'One', '', 'Main'), walkGrab(`${base}/one.nzb`, 'One', '', 'Main', new AbortController().signal)];
  await until(() => asked.length > 0, 'the indexer is asked');
  send();
  await Promise.all(both);
  assert.equal(asked.length, 1);
});

test('the hunt is stopped while the clicked entry waits for the same NZB: the download goes on for it', async () => {
  asked = [];
  const hunt = new AbortController();
  const stopped = assert.rejects(walkGrab(`${base}/two.nzb`, 'Two', '', 'Main', hunt.signal), /stopped/);
  const clicked = walkGrab(`${base}/two.nzb`, 'Two', '', 'Main');
  await until(() => asked.length > 0, 'the indexer is asked');
  hunt.abort();
  await stopped;
  send();
  await clicked;
  assert.equal(asked.length, 1);
  assert.ok(getCachedNzbContent(`${base}/two.nzb`));
});

test('the only one that waits is stopped: the download is cut off', async () => {
  asked = [];
  const hunt = new AbortController();
  const stopped = assert.rejects(walkGrab(`${base}/three.nzb`, 'Three', '', 'Main', hunt.signal), /stopped/);
  await until(() => asked.length > 0, 'the indexer is asked');
  let cut = false;
  asked[0].once('close', () => { cut = true; });
  hunt.abort();
  await stopped;
  await until(() => cut, 'the connection is let go');
});
