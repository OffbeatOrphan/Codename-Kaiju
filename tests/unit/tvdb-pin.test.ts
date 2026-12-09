// Codename: Kaiju's TVDB login sends the subscriber PIN as `pin` when one is set, and leaves `pin` out when not, as
// TVDB's v4 spec asks ("Otherwise completely remove "pin" from your call"). Checked through the title resolver, the
// code that logs in when a search needs TVDB, against a fake TVDB on loopback that records each login's body.
// Run: npm run test:unit
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { configData } from '../../src/config/index.ts';
import { detectRemake, clearTvdbToken } from '../../src/idResolver.ts';
import { captureLogs } from './capture-logs.ts';

const logins: unknown[] = [];
const tvdb = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.url === '/v4/login') logins.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v4/login' ? { status: 'success', data: { token: 'synthetic-token' } } : { data: [] }));
  });
});
await new Promise<void>((resolve) => tvdb.listen(0, '127.0.0.1', resolve));
const tvdbBase = `http://127.0.0.1:${(tvdb.address() as AddressInfo).port}`;
const interceptor = axios.interceptors.request.use((cfg) => {
  cfg.url = cfg.url?.replace('https://api4.thetvdb.com', tvdbBase);
  return cfg;
});
const savedSearchConfig = configData.searchConfig;

let n = 0;
// The resolver's log lines are kept out of the test runner's output.
const lookUp = (title: string) => captureLogs(() => detectRemake(title));
beforeEach(() => {
  clearTvdbToken();
  logins.length = 0;
});
after(() => {
  axios.interceptors.request.eject(interceptor);
  configData.searchConfig = savedSearchConfig;
  tvdb.close();
});

test('with a PIN set, the login sends the key and the PIN', async () => {
  configData.searchConfig = { tvdbApiKey: 'synthetic-subscriber-key', tvdbPin: '1234' };
  await lookUp(`Pin Show ${++n}`);
  assert.deepEqual(logins, [{ apikey: 'synthetic-subscriber-key', pin: '1234' }]);
});

test('with no PIN, the login sends the key only, with no pin field at all', async () => {
  configData.searchConfig = { tvdbApiKey: 'synthetic-key' };
  await lookUp(`No Pin Show ${++n}`);
  assert.deepEqual(logins, [{ apikey: 'synthetic-key' }]);
  configData.searchConfig = { tvdbApiKey: 'synthetic-key', tvdbPin: '' };
  clearTvdbToken();
  await lookUp(`Empty Pin Show ${++n}`);
  assert.deepEqual(logins[1], { apikey: 'synthetic-key' });
});
