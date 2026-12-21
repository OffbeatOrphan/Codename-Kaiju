// The address the Install page builds the manifest link from. The configured base URL when one is set, else
// the address other devices on the network reach this machine at, never localhost or a container-internal address.
// The server's route (GET /api/install/link) is checked over HTTP in tests/integration/ui-try.mjs; this covers the
// network layouts that suite's sandbox (loopback only) cannot have.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type os from 'node:os';
import { installAddress, isLoopback, playerAddressOf, typedAddress } from '../../src/setup/installAddress.ts';

type Ifaces = ReturnType<typeof os.networkInterfaces>;
const v4 = (address: string, internal = false) => ({ address, family: 'IPv4' as const, internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: `${address}/24` });
const lo: Ifaces = { lo: [v4('127.0.0.1', true)] };
const lan: Ifaces = { ...lo, docker0: [v4('172.17.0.1')], eth0: [v4('192.168.1.20')] };
const container: Ifaces = { ...lo, eth0: [v4('172.18.0.3')] };
const facts = { protocol: 'http', port: 1337, interfaces: lan, inContainer: false };

test('the configured base URL wins, without a trailing slash', () => {
  assert.deepEqual(installAddress({ ...facts, baseUrl: 'https://kaiju.example.org/', requestHost: '192.168.1.20:1337' }),
    { base: 'https://kaiju.example.org', from: 'base-url' });
});

test("the Installer's helper's address comes after BASE_URL and a saved address, and before the browser's", () => {
  const helperUrl = 'http://192.168.1.20:1338';
  assert.deepEqual(installAddress({ ...facts, inContainer: true, interfaces: container, helperUrl, requestHost: 'localhost:1338' }),
    { base: helperUrl, from: 'helper' });
  assert.deepEqual(installAddress({ ...facts, helperUrl, requestHost: 'laptop.local:1338' }), { base: helperUrl, from: 'helper' });
  assert.deepEqual(installAddress({ ...facts, helperUrl, savedUrl: 'http://192.168.1.21:1338' }),
    { base: 'http://192.168.1.21:1338', from: 'saved' });
  assert.deepEqual(installAddress({ ...facts, helperUrl, baseUrl: 'https://kaiju.example.org' }),
    { base: 'https://kaiju.example.org', from: 'base-url' });
});

test('opened at a network address, the link uses that address and port', () => {
  assert.deepEqual(installAddress({ ...facts, requestHost: '192.168.1.20:8080' }), { base: 'http://192.168.1.20:8080', from: 'browser' });
  assert.deepEqual(installAddress({ ...facts, requestHost: 'laptop.local:1337' }), { base: 'http://laptop.local:1337', from: 'browser' });
});

test('opened at localhost on the machine itself, the link uses its LAN address, not a Docker bridge', () => {
  for (const requestHost of ['localhost:1337', '127.0.0.1:1337', '[::1]:1337']) {
    assert.deepEqual(installAddress({ ...facts, requestHost }), { base: 'http://192.168.1.20:1337', from: 'lan' });
  }
});

test('in a container opened at localhost, it says it cannot tell instead of giving an internal address', () => {
  const a = installAddress({ ...facts, interfaces: container, inContainer: true, requestHost: 'localhost:1337' });
  assert.equal(a.base, null);
  assert.match(String((a as { why: string }).why), /Type the address below/);
});

test("in a container, the container's own address is never used even when the browser came in on it", () => {
  const a = installAddress({ ...facts, interfaces: container, inContainer: true, requestHost: '172.18.0.3:1337' });
  assert.equal(a.base, null);
});

test('with no network address at all, it says so', () => {
  assert.equal(installAddress({ ...facts, interfaces: lo, requestHost: '127.0.0.1:1337' }).base, null);
});

test("this machine's own addresses are 127.0.0.0 to 127.255.255.255, and no address beside them", () => {
  assert.equal(isLoopback('126.255.255.255'), false);
  assert.equal(isLoopback('127.0.0.0'), true);
  assert.equal(isLoopback('127.255.255.255'), true);
  assert.equal(isLoopback('128.0.0.0'), false);
});

test('a name that begins with 127. and a malformed address are not an address of this machine', () => {
  for (const host of ['127.example.com', '127.0.0.1.example.com', '127.', '127.0.0', '127.0.0.256', '127.0.0.1.1', '127.0.0.0/8', '']) {
    assert.equal(isLoopback(host), false, host);
  }
});

test("this machine's names and IPv6 addresses count however they are written", () => {
  for (const host of ['localhost', 'kaiju.localhost', '0.0.0.0', '::', '::1', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:7F00:1']) {
    assert.equal(isLoopback(host), true, host);
  }
  for (const host of ['::2', 'fd00::20', '::ffff:126.255.255.255', '::ffff:128.0.0.0', '::ffff:192.168.1.20', 'localhost.example.com']) {
    assert.equal(isLoopback(host), false, host);
  }
});

test("opened at this machine's own address, the link uses its LAN address however that was written", () => {
  for (const requestHost of ['127.1:1337', '127.0.0.1.:1337', '[0:0:0:0:0:0:0:1]:1337', '[::ffff:127.0.0.1]:1337']) {
    assert.deepEqual(installAddress({ ...facts, requestHost }), { base: 'http://192.168.1.20:1337', from: 'lan' }, requestHost);
    assert.equal(installAddress({ ...facts, interfaces: container, inContainer: true, requestHost }).base, null, requestHost);
  }
});

test('any other address is in the link as it was sent', () => {
  for (const host of ['192.168.1.20', '192.168.1.20:8080', 'laptop', 'laptop.local.:1337', 'kaiju.example.org', '[FD00:0::20]:1337', '[fd00::20]']) {
    assert.deepEqual(installAddress({ ...facts, requestHost: host }), { base: `http://${host}`, from: 'browser' });
  }
});

test('opened at a name that begins with 127., the link uses that name', () => {
  assert.deepEqual(installAddress({ ...facts, requestHost: '127.example.com:1337' }), { base: 'http://127.example.com:1337', from: 'browser' });
});

test("a typed address is refused when it is this machine's own, however it is written", () => {
  for (const typed of ['127.0.0.1:1337', '127.0.0.0', '127.255.255.255', '127.1', 'http://[::1]:1337', 'http://[0:0:0:0:0:0:0:1]:1337', 'http://[::ffff:127.0.0.1]:1337', 'localhost:1337']) {
    assert.match((typedAddress(typed) as { error: string }).error ?? '', /only works on this computer/, typed);
  }
  assert.match((typedAddress('127.0.0.256') as { error: string }).error ?? '', /isn't an address/);
  for (const typed of ['http://127.example.com:1337', 'http://126.255.255.255', 'http://128.0.0.0', 'http://[fd00::20]:1337']) {
    assert.deepEqual(typedAddress(typed), { base: typed });
  }
});

test("a player's address is kept unless it is this machine's own, however it is written", () => {
  for (const host of ['127.0.0.1:1337', '127.0.0.0', '127.255.255.255', '127.1:1337', '[::1]:1337', '[0:0:0:0:0:0:0:1]:1337', '[::ffff:127.0.0.1]:1337', '[::1%lo]:1337', 'localhost:1337']) {
    assert.equal(playerAddressOf(host, 'http'), undefined, host);
  }
  for (const host of ['127.example.com:1337', '126.255.255.255:1337', '128.0.0.0:1337', '192.168.1.20:1337', '[fd00::20]:1337']) {
    assert.equal(playerAddressOf(host, 'http'), `http://${host}`);
  }
});

test("a player's Host that is no address is not kept", () => {
  assert.equal(playerAddressOf('127.0.0.256:1337', 'http'), undefined);
});
