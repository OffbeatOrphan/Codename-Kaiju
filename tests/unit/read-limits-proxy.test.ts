// The largest size of an NZB, through a proxy: the health check's download stops at the limit and is a Source failure,
// and an honest one, a small one here, is read and parsed (the large honest one is in read-limits.test.ts, without a proxy).
// Run: npm run test:unit
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, test } from 'node:test';
import { configData } from '../../src/config/index.ts';
import { clearProxyCache, probeSearchExitIp } from '../../src/proxy.ts';
import { downloadAndParseNzb } from '../../src/health/nzbParser.ts';
import { limits } from '../../src/limits.ts';
import { isSourceFailure } from '../../src/backends/types.ts';
import { captureLogs } from './capture-logs.ts';

const HEAD = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">';
const FILE = '<file poster="p" date="1" subject="a &quot;b.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="1" number="1">id@x</segment></segments></file>';
const CHUNK = 'x'.repeat(64 * 1024);
const savedMode = configData.proxyMode, savedUrl = configData.proxyUrl;
const origHttpsRequest = https.request;

const indexer = http.createServer((req, res) => {
  res.writeHead(200);
  res.write(HEAD);
  if ((req.url ?? '').startsWith('/honest')) { res.end(`${FILE}</nzb>`); return; }
  const pump = () => { while (!res.destroyed) if (!res.write(CHUNK)) { res.once('drain', pump); return; } };
  pump();
});
const proxy = http.createServer((_q, res) => { res.writeHead(405); res.end(); });
proxy.on('connect', (_req, socket) => {
  const up = net.connect((indexer.address() as net.AddressInfo).port, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
});

before(async () => {
  await new Promise<void>(r => indexer.listen(0, '127.0.0.1', () => r()));
  await new Promise<void>(r => proxy.listen(0, '127.0.0.1', () => r()));
  // The proxy's exit address is asked of a web service: answered here, so the test stays on this machine.
  https.request = ((_options: unknown, callback: (res: EventEmitter & { statusCode: number; headers: object }) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end() { queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
        callback(res); res.emit('data', Buffer.from('{"ip":"203.0.113.9"}')); res.emit('end');
      }); },
      destroy() {},
    });
    return req as unknown as ReturnType<typeof https.request>;
  }) as typeof https.request;
  syncBuiltinESMExports();
  configData.proxyMode = 'http';
  configData.proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
  clearProxyCache();
});
after(() => {
  https.request = origHttpsRequest; syncBuiltinESMExports();
  indexer.close(); proxy.close(); proxy.closeAllConnections?.(); indexer.closeAllConnections?.();
  configData.proxyMode = savedMode; configData.proxyUrl = savedUrl; clearProxyCache();
});

const url = (path: string) => `http://indexer.test:${(indexer.address() as net.AddressInfo).port}${path}`;

test('through a proxy, an NZB over the limit is a Source failure', async () => {
  const saved = limits.nzbBytes;
  limits.nzbBytes = 1024 * 1024;
  try {
    let err: unknown;
    await captureLogs(async () => {
      const stamp = await probeSearchExitIp(url('/endless?a'), 'test', 'Limit proxy');
      assert.ok(stamp);
      try { await downloadAndParseNzb(url('/endless?a'), 'ua', 'Limit proxy', stamp); } catch (e) { err = e; }
    });
    assert.ok(err, 'should have thrown');
    assert.equal(isSourceFailure(err), true, String(err));
  } finally { limits.nzbBytes = saved; }
});

test('through a proxy, an honest NZB is read and parsed', async () => {
  await captureLogs(async () => {
    const stamp = await probeSearchExitIp(url('/honest?a'), 'test', 'Limit proxy');
    const parsed = await downloadAndParseNzb(url('/honest?a'), 'ua', 'Limit proxy', stamp);
    assert.equal(parsed.files.length, 1);
  });
});
