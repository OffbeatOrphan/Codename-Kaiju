// Direct vs. proxied addresses through proxyFetch, getAxiosProxyConfig, probeSearchExitIp, and verifyProxyCircuit:
// loopback addresses and localhost names go direct; other hosts go through the configured proxy.
// Run: npm run test:unit
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';
import { configData } from '../../src/config/index.ts';
import { BodyTooLargeError, limits } from '../../src/limits.ts';
import { runTestSearch } from '../../src/parsers/indexerTestSearch.ts';
import { fetchIndexerCaps } from '../../src/parsers/newznabClient.ts';
import { clearProxyCache, getAxiosProxyConfig, probeSearchExitIp, proxyFetch, verifyProxyCircuit } from '../../src/proxy.ts';
import { captureLogs } from './capture-logs.ts';

const savedMode = configData.proxyMode;
const savedUrl = configData.proxyUrl;
const origFetch = globalThis.fetch;
const origHttpsRequest = https.request;

const proxyConnects: string[] = [];
const directFetches: string[] = [];
let ipProbes = 0;
let onStallRequest: (() => void) | null = null;

const CAPS_XML = '<caps><searching><movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,tvdbid"/></searching></caps>';

const v4Server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (reqUrl.pathname === '/stall') {
    onStallRequest?.();
    req.on('close', () => { if (!res.writableEnded) res.end(); });
    return;
  }
  if (reqUrl.pathname === '/caps') {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(CAPS_XML);
    return;
  }
  if (reqUrl.pathname === '/redirect') {
    const to = reqUrl.searchParams.get('to');
    if (to) { res.writeHead(302, { Location: to }); res.end(); return; }
  }
  if (reqUrl.pathname === '/redirect-to-external-search') {
    res.writeHead(302, { Location: `http://indexer.example:${v4Port}/search-xml` });
    res.end();
    return;
  }
  if (reqUrl.pathname === '/redirect-to-external-stall') {
    res.writeHead(302, { Location: `http://indexer.example:${v4Port}/stall` });
    res.end();
    return;
  }
  if (reqUrl.pathname === '/search-xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end('<rss><channel><item><title>Sample</title></item></channel></rss>');
    return;
  }
  if (reqUrl.pathname === '/chain') {
    const hops = Number(reqUrl.searchParams.get('hops') ?? '0');
    const host = reqUrl.searchParams.get('host') ?? 'indexer.example';
    if (hops > 0) {
      res.writeHead(302, { Location: `http://${host}:${v4Port}/chain?hops=${hops - 1}&host=${encodeURIComponent(host)}` });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end('chain-ok');
    return;
  }
  if (reqUrl.pathname === '/oversized') {
    res.writeHead(200);
    res.end('x'.repeat(100));
    return;
  }
  res.writeHead(200);
  res.end('v4-ok');
});
const v6Server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url ?? '/', 'http://[::1]');
  if (reqUrl.pathname === '/caps') {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(CAPS_XML);
    return;
  }
  res.writeHead(200);
  res.end('v6-ok');
});
const proxyServer = http.createServer((_req, res) => { res.writeHead(405); res.end(); });

let v4Port = 0;
let v6Port = 0;

proxyServer.on('connect', (req, socket) => {
  proxyConnects.push(req.url ?? '');
  const upstream = net.connect(v4Port, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

const DIRECT_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '[::]', '[::ffff:7f00:1]', '0.0.0.0']);

before(async () => {
  await new Promise<void>(resolve => v4Server.listen(0, '127.0.0.1', resolve));
  await new Promise<void>(resolve => v6Server.listen(0, '::1', resolve));
  await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  v4Port = (v4Server.address() as net.AddressInfo).port;
  v6Port = (v6Server.address() as net.AddressInfo).port;
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  https.request = ((_options: unknown, callback: (res: EventEmitter & { statusCode: number; headers: object }) => void) => {
    ipProbes++;
    const req = Object.assign(new EventEmitter(), {
      end() {
        queueMicrotask(() => {
          const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
          callback(res);
          res.emit('data', Buffer.from('{"ip":"203.0.113.9"}'));
          res.emit('end');
        });
      },
      destroy() {},
    });
    return req as unknown as ReturnType<typeof https.request>;
  }) as typeof https.request;
  syncBuiltinESMExports();

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw);
    directFetches.push(u.hostname);
    if (u.hostname === 'sub.localhost') {
      const local = new URL(u.href);
      local.hostname = '127.0.0.1';
      return origFetch(local, init);
    }
    if (!DIRECT_LOCAL_HOSTS.has(u.hostname)) {
      return Promise.reject(new Error(`unexpected direct fetch to ${u.href}`));
    }
    return origFetch(input, init);
  }) as typeof fetch;

  configData.proxyMode = 'http';
  configData.proxyUrl = `http://127.0.0.1:${proxyPort}`;
  clearProxyCache();
});

beforeEach(() => {
  proxyConnects.length = 0;
  directFetches.length = 0;
  ipProbes = 0;
  onStallRequest = null;
});

after(() => {
  globalThis.fetch = origFetch;
  https.request = origHttpsRequest;
  syncBuiltinESMExports();
  v4Server.close();
  v6Server.close();
  proxyServer.close();
  v4Server.closeAllConnections?.();
  v6Server.closeAllConnections?.();
  proxyServer.closeAllConnections?.();
  configData.proxyMode = savedMode;
  configData.proxyUrl = savedUrl;
  clearProxyCache();
});

test('names starting with 127. and other external hosts go through the configured proxy', async () => {
  for (const host of ['127.example.com', '127.0.0.1.example.com', 'localhost.example.com', 'indexer.example', '126.255.255.255', '128.0.0.0']) {
    proxyConnects.length = 0;
    directFetches.length = 0;
    const res = await proxyFetch(`http://${host}:${v4Port}/ping`, undefined, 'Indexer');
    assert.equal(res.ok, true, host);
    assert.equal(await res.text(), 'v4-ok', host);
    assert.deepEqual(proxyConnects, [`${host}:${v4Port}`], host);
    assert.deepEqual(directFetches, [], host);
  }
});

test('IPv6 loopback addresses go direct without using the proxy', async () => {
  for (const [host, port, expectedBody, expectedHost] of [
    ['[::1]', v6Port, 'v6-ok', '[::1]'],
    ['[0:0:0:0:0:0:0:1]', v6Port, 'v6-ok', '[::1]'],
    ['[::]', v6Port, 'v6-ok', '[::]'],
    ['[0:0:0:0:0:0:0:0]', v6Port, 'v6-ok', '[::]'],
    ['[::ffff:127.0.0.1]', v4Port, 'v4-ok', '[::ffff:7f00:1]'],
  ] as const) {
    proxyConnects.length = 0;
    directFetches.length = 0;
    const res = await proxyFetch(`http://${host}:${port}/ping`, undefined, 'Indexer');
    assert.equal(res.ok, true, host);
    assert.equal(await res.text(), expectedBody, host);
    assert.deepEqual(proxyConnects, [], host);
    assert.deepEqual(directFetches, [expectedHost], host);
  }
});

test('IPv4 loopback, 0.0.0.0, localhost, and *.localhost go direct without using the proxy', async () => {
  for (const [host, expectedHost] of [
    ['127.0.0.1', '127.0.0.1'],
    ['127.1', '127.0.0.1'],
    ['0.0.0.0', '0.0.0.0'],
    ['localhost', 'localhost'],
    ['sub.localhost', 'sub.localhost'],
  ] as const) {
    proxyConnects.length = 0;
    directFetches.length = 0;
    const res = await proxyFetch(`http://${host}:${v4Port}/ping`, undefined, 'Indexer');
    assert.equal(res.ok, true, host);
    assert.equal(await res.text(), 'v4-ok', host);
    assert.deepEqual(proxyConnects, [], host);
    assert.deepEqual(directFetches, [expectedHost], host);
  }
});

test('probeSearchExitIp and verifyProxyCircuit treat 127.example.com as proxied and loopback addresses as direct', async () => {
  await captureLogs(async () => {
    const stamp = await probeSearchExitIp(`http://127.example.com:${v4Port}/api`, 'test', 'Indexer', true);
    assert.match(stamp ?? '', /^[0-9a-f]{16}$/);
    assert.equal(ipProbes, 1);

    await verifyProxyCircuit(`http://127.example.com:${v4Port}/grab`, 'test', 'Indexer', stamp);
    assert.equal(ipProbes, 2);

    for (const url of [
      `http://[::1]:${v6Port}/api`,
      `http://[::]:${v6Port}/api`,
      `http://[0:0:0:0:0:0:0:0]:${v6Port}/api`,
      `http://[::ffff:127.0.0.1]:${v4Port}/api`,
      `http://127.0.0.1:${v4Port}/api`,
      `http://localhost:${v4Port}/api`,
      `http://sub.localhost:${v4Port}/api`,
    ]) {
      const beforeProbes: number = ipProbes;
      assert.equal(await probeSearchExitIp(url, 'test', 'Indexer', true), undefined, url);
      await verifyProxyCircuit(url, 'test', 'Indexer', undefined);
      assert.equal(ipProbes, beforeProbes, url);
    }
  });
});

test('proxyFetch re-evaluates direct vs. proxied routing on every redirect hop', async () => {
  await captureLogs(async () => {
    // Loopback -> external: initial hop direct, redirected hop through proxy.
    const toExternal = encodeURIComponent(`http://indexer.example:${v4Port}/ping`);
    const loopbackToExternal = await proxyFetch(`http://127.0.0.1:${v4Port}/redirect?to=${toExternal}`, undefined, 'Indexer');
    assert.equal(loopbackToExternal.ok, true);
    assert.equal(await loopbackToExternal.text(), 'v4-ok');
    assert.deepEqual(directFetches, ['127.0.0.1']);
    assert.deepEqual(proxyConnects, [`indexer.example:${v4Port}`]);

    // External -> loopback: initial hop through proxy, redirected hop direct.
    proxyConnects.length = 0;
    directFetches.length = 0;
    const toLoopback = encodeURIComponent(`http://127.0.0.1:${v4Port}/ping`);
    const externalToLoopback = await proxyFetch(`http://indexer.example:${v4Port}/redirect?to=${toLoopback}`, undefined, 'Indexer');
    assert.equal(externalToLoopback.ok, true);
    assert.equal(await externalToLoopback.text(), 'v4-ok');
    assert.deepEqual(proxyConnects, [`indexer.example:${v4Port}`]);
    assert.deepEqual(directFetches, ['127.0.0.1']);

    // External -> external: both hops through proxy, no direct fetch.
    proxyConnects.length = 0;
    directFetches.length = 0;
    const toOtherExternal = encodeURIComponent(`http://cdn.example:${v4Port}/ping`);
    const externalToExternal = await proxyFetch(`http://indexer.example:${v4Port}/redirect?to=${toOtherExternal}`, undefined, 'Indexer');
    assert.equal(externalToExternal.ok, true);
    assert.equal(await externalToExternal.text(), 'v4-ok');
    assert.deepEqual(proxyConnects, [`indexer.example:${v4Port}`, `cdn.example:${v4Port}`]);
    assert.deepEqual(directFetches, []);
  });
});

test('proxyFetch enforces the 5-redirect cap at 0, 4, 5, and 6 hops across loopback-to-external redirects', async () => {
  await captureLogs(async () => {
    for (const [hops, expectedOk, expectedStatus, expectedBody] of [
      [0, true, 200, 'chain-ok'],
      [4, true, 200, 'chain-ok'],
      [5, true, 200, 'chain-ok'],
      [6, false, 302, ''],
    ] as const) {
      proxyConnects.length = 0;
      directFetches.length = 0;
      const res = await proxyFetch(`http://127.0.0.1:${v4Port}/chain?hops=${hops}&host=indexer.example`, undefined, 'Indexer');
      assert.equal(res.ok, expectedOk, `hops=${hops}`);
      assert.equal(res.status, expectedStatus, `hops=${hops}`);
      assert.equal(await res.text(), expectedBody, `hops=${hops}`);
      assert.deepEqual(directFetches, ['127.0.0.1'], `hops=${hops}`);
      const expectedProxied = Math.min(hops, 5);
      assert.equal(proxyConnects.length, expectedProxied, `hops=${hops}`);
    }
  });
});

test('proxyFetch keeps maxBytes enforcement when a loopback redirect lands on an external host', async () => {
  await captureLogs(async () => {
    const toBig = encodeURIComponent(`http://indexer.example:${v4Port}/oversized`);
    await assert.rejects(
      () => proxyFetch(`http://127.0.0.1:${v4Port}/redirect?to=${toBig}`, { maxBytes: 10 }, 'Indexer'),
      BodyTooLargeError,
    );
    assert.deepEqual(directFetches, ['127.0.0.1']);
    assert.deepEqual(proxyConnects, [`indexer.example:${v4Port}`]);
  });
});

test('runTestSearch routes a loopback indexer redirect to an external host through the proxy', async () => {
  await captureLogs(async () => {
    const result = await runTestSearch(proxyFetch, `http://127.0.0.1:${v4Port}/redirect-to-external-search`, 'k', 'Indexer', 'ua');
    assert.equal(result.ok, true, result.message);
    assert.equal(result.results, 1);
    assert.deepEqual(directFetches, ['127.0.0.1']);
    assert.deepEqual(proxyConnects, [`indexer.example:${v4Port}`]);
  });
});

test('getAxiosProxyConfig bypasses the proxy for loopback URLs and proxies external URLs while keeping maxContentLength', () => {
  for (const url of [
    `http://127.0.0.1:${v4Port}/api`,
    `http://localhost:${v4Port}/api`,
    `http://[::1]:${v6Port}/api`,
    `http://sub.localhost:${v4Port}/api`,
    `http://[::ffff:127.0.0.1]:${v4Port}/api`,
  ]) {
    const cfg = getAxiosProxyConfig(url, 'Indexer');
    assert.equal(cfg.httpAgent, undefined, url);
    assert.equal(cfg.httpsAgent, undefined, url);
    assert.equal(cfg.maxContentLength, limits.indexerAnswerBytes, url);
  }

  for (const url of [
    'https://127.evil.example/api',
    'https://indexer.example/api',
    `http://127.example.com:${v4Port}/api`,
  ]) {
    const cfg = getAxiosProxyConfig(url, 'Indexer');
    assert.ok(cfg.httpAgent, url);
    assert.ok(cfg.httpsAgent, url);
    assert.equal(cfg.maxContentLength, limits.indexerAnswerBytes, url);
  }
});

test('fetchIndexerCaps sends loopback indexers directly and routes external indexers through the proxy', async () => {
  await captureLogs(async () => {
    for (const url of [
      `http://127.0.0.1:${v4Port}/caps`,
      `http://localhost:${v4Port}/caps`,
      `http://[::1]:${v6Port}/caps`,
    ]) {
      proxyConnects.length = 0;
      const caps = await fetchIndexerCaps(url, 'k', 'Indexer');
      assert.deepEqual(caps.movieSearchParams, ['q', 'imdbid'], url);
      assert.deepEqual(proxyConnects, [], url);
    }

    for (const [host, expectedConnect] of [
      ['127.example.com', `127.example.com:${v4Port}`],
      ['indexer.example', `indexer.example:${v4Port}`],
    ] as const) {
      proxyConnects.length = 0;
      const caps = await fetchIndexerCaps(`http://${host}:${v4Port}/caps`, 'k', 'Indexer');
      assert.deepEqual(caps.movieSearchParams, ['q', 'imdbid'], host);
      assert.deepEqual(proxyConnects, [expectedConnect], host);
    }
  });
});

/** Complete two loopback TCP handshakes/resets so any concurrently dialed socket on this host finishes its I/O turn. */
async function flushLoopbackIo(port: number): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await new Promise<void>(resolve => {
      const probe = net.connect(port, '127.0.0.1');
      probe.once('connect', () => { probe.destroy(); resolve(); });
      probe.once('error', () => resolve());
    });
  }
}

test('proxyFetch with an already-aborted signal rejects without dialing the proxy or emitting an uncaught error', async () => {
  const liveProxyPort = (proxyServer.address() as net.AddressInfo).port;
  await assert.rejects(
    () => proxyFetch(`http://indexer.example:${v4Port}/ping`, { signal: AbortSignal.abort() }, 'Indexer'),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  await flushLoopbackIo(liveProxyPort);
  assert.deepEqual(proxyConnects, []);

  // Also confirm against an unreachable proxy port that no connection is attempted and no uncaught error fires.
  const closedServer = net.createServer();
  await new Promise<void>(resolve => closedServer.listen(0, '127.0.0.1', resolve));
  const deadPort = (closedServer.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => closedServer.close(() => resolve()));

  const previousProxyUrl = configData.proxyUrl;
  try {
    configData.proxyUrl = `http://127.0.0.1:${deadPort}`;
    clearProxyCache();
    await assert.rejects(
      () => proxyFetch(`http://indexer.example:${v4Port}/ping`, { signal: AbortSignal.abort() }, 'Indexer'),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    await flushLoopbackIo(deadPort);
  } finally {
    configData.proxyUrl = previousProxyUrl;
    clearProxyCache();
  }
});

test('proxyFetch preserves TimeoutError abort reasons on proxied hops and through runTestSearch', async () => {
  await captureLogs(async () => {
    const preAborted = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
    await assert.rejects(
      () => proxyFetch(`http://indexer.example:${v4Port}/ping`, { signal: preAborted }, 'Indexer'),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    );
    assert.deepEqual(proxyConnects, []);

    const hopController = new AbortController();
    onStallRequest = () => hopController.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    const toStall = encodeURIComponent(`http://indexer.example:${v4Port}/stall`);
    await assert.rejects(
      () => proxyFetch(`http://127.0.0.1:${v4Port}/redirect?to=${toStall}`, { signal: hopController.signal }, 'Indexer'),
      (err: unknown) => err instanceof Error && err.name === 'TimeoutError',
    );
    assert.deepEqual(directFetches, ['127.0.0.1']);
    assert.deepEqual(proxyConnects, [`indexer.example:${v4Port}`]);

    proxyConnects.length = 0;
    directFetches.length = 0;
    const callerController = new AbortController();
    onStallRequest = () => callerController.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    const stalledSearch = await runTestSearch(
      (u, opts, ix) => proxyFetch(u, { ...opts, signal: callerController.signal }, ix),
      `http://127.0.0.1:${v4Port}/redirect-to-external-stall`,
      'k',
      'Indexer',
      'ua',
    );
    assert.equal(stalledSearch.ok, false);
    assert.match(stalledSearch.message, /no answer in 15 seconds/);
  });
});
