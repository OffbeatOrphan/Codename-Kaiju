// The TVDB token kept fresh while Codename: Kaiju runs: fetched in the background at the start, renewed every 20 h, a
// failed renewal tried again each hour with the old token still in use, and a changed key's login never mixed with the
// old key's. The clock is faked; TVDB is a fake on loopback that gives each login a token of its own. The real
// server's start and the settings' saves are in tests/integration/tvdb-login.mjs.
// Run: npm run test:unit
import { test, after, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { configData } from '../../src/config/index.ts';
import { clearTvdbToken, getTvdbToken, resolveEpisodeCountFromTvdbId, startTvdbTokenRenewals } from '../../src/idResolver.ts';
import { captureLogs } from './capture-logs.ts';

const HOUR = 3_600_000;

const logins: string[] = []; // each login's key, as it came
let answered = 0;
let down = false;
let held: (() => void)[] | undefined; // while set, each login's answer waits here
let onPage: ((token: string, page: number) => number | Promise<number>) | undefined; // a show's episode page was asked: the status it answers
const pages: string[] = []; // each episode page asked, with its token
const tvdb = http.createServer((req, res) => {
  const page = /^\/v4\/series\/\d+\/episodes\/default\?page=(\d)$/.exec(req.url ?? '');
  if (page) {
    const token = String(req.headers.authorization).replace('Bearer ', ''), n = Number(page[1]);
    pages.push(`${n} ${token}`);
    void Promise.resolve(onPage?.(token, n) ?? 200).then(status => {
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ data: { episodes: [{ seasonNumber: 1, number: n + 1 }] }, links: { next: n < 2 ? `${tvdbBase}${req.url!.replace(/\d$/, String(n + 1))}` : null } }));
    });
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const { apikey } = JSON.parse(Buffer.concat(chunks).toString());
    logins.push(apikey);
    const token = `token-${logins.length}-of-${apikey}`;
    const isDown = down;
    const answer = () => {
      answered++;
      res.writeHead(isDown ? 503 : 200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(isDown ? { status: 'failure', message: 'REPLY-TEXT' } : { status: 'success', data: { token } }));
    };
    if (held) held.push(answer); else answer();
  });
});
await new Promise<void>(resolve => tvdb.listen(0, '127.0.0.1', resolve));
const tvdbBase = `http://127.0.0.1:${(tvdb.address() as AddressInfo).port}`;
const interceptor = axios.interceptors.request.use(cfg => {
  cfg.url = cfg.url?.replace('https://api4.thetvdb.com', tvdbBase);
  return cfg;
});
const savedSearchConfig = configData.searchConfig;
const useKey = (tvdbApiKey?: string) => { configData.searchConfig = tvdbApiKey ? { tvdbApiKey } : {}; };

let stop: (() => void) | undefined;
const start = () => { stop = startTvdbTokenRenewals(); };
beforeEach(() => {
  stop?.();
  clearTvdbToken();
  logins.length = 0;
  answered = 0;
  down = false;
  held = undefined;
  onPage = undefined;
  pages.length = 0;
});
after(() => {
  stop?.();
  axios.interceptors.request.eject(interceptor);
  configData.searchConfig = savedSearchConfig;
  tvdb.close();
});

/** Real time, kept from the faked clock: the fake TVDB's answers come over a real socket. */
const realTimeout = setTimeout;
const pause = (ms: number) => new Promise<void>(r => realTimeout(r, ms));
/** Wait until TVDB got `n` logins and answered them, and they were taken in; no more follow. */
async function settled(n: number): Promise<void> {
  for (let i = 0; i < 400 && (logins.length < n || (!held && answered < n)); i++) await pause(5);
  await pause(40);
  assert.equal(logins.length, n, `logins: ${logins}`);
}
/** Run `fn` on a faked clock, its log lines caught. */
async function onFakeClock(t: TestContext, fn: () => Promise<void>): Promise<string> {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  try { return await captureLogs(fn); } finally { t.mock.timers.reset(); }
}

test('the token is fetched at the start and renewed at 20 h, and a title uses the kept one', async t => {
  useKey('key-a');
  await onFakeClock(t, async () => {
    start();
    await settled(1);
    assert.equal(await getTvdbToken(), 'token-1-of-key-a');
    t.mock.timers.tick(20 * HOUR - 1);
    await settled(1);
    t.mock.timers.tick(1);
    await settled(2);
    assert.equal(await getTvdbToken(), 'token-2-of-key-a');
    t.mock.timers.tick(20 * HOUR);
    await settled(3);
    assert.equal(await getTvdbToken(), 'token-3-of-key-a', 'and again 20 h later');
    assert.equal(logins.length, 3, 'no title logged in');
  });
});

test('the old token stays in use until the renewal\'s has come', async t => {
  useKey('key-a');
  await onFakeClock(t, async () => {
    start();
    await settled(1);
    held = [];
    t.mock.timers.tick(20 * HOUR);
    await settled(2);
    assert.equal(await getTvdbToken(), 'token-1-of-key-a');
    held.splice(0).forEach(answer => answer());
    await pause(40);
    assert.equal(await getTvdbToken(), 'token-2-of-key-a');
  });
});

test('a failed renewal leaves the old token in use and is tried again each hour', async t => {
  useKey('key-a');
  const logs = await onFakeClock(t, async () => {
    start();
    await settled(1);
    down = true;
    t.mock.timers.tick(20 * HOUR);
    await settled(2);
    assert.equal(await getTvdbToken(), 'token-1-of-key-a', 'the old token is still used');
    t.mock.timers.tick(HOUR - 1);
    await settled(2);
    t.mock.timers.tick(1);
    await settled(3);
    assert.equal(await getTvdbToken(), 'token-1-of-key-a');
    down = false;
    t.mock.timers.tick(HOUR);
    await settled(4);
    assert.equal(await getTvdbToken(), 'token-4-of-key-a');
    t.mock.timers.tick(20 * HOUR - 1);
    await settled(4);
    t.mock.timers.tick(1);
    await settled(5);
  });
  assert.match(logs, /TVDB login failed \(status 503\)/);
  assert.doesNotMatch(logs, /token-\d|key-a|REPLY-TEXT/, 'no token, key or reply in the log');
});

test('a start without TVDB: a title logs in itself, and the next try comes an hour later', async t => {
  useKey('key-a');
  down = true;
  await onFakeClock(t, async () => {
    start();
    await settled(1);
    assert.equal(await getTvdbToken(), null, 'the title\'s own login failed too');
    assert.equal(logins.length, 2);
    down = false;
    t.mock.timers.tick(HOUR);
    await settled(3);
    assert.equal(await getTvdbToken(), 'token-3-of-key-a');
    assert.equal(logins.length, 3);
  });
});

test('a title that finds no token joins the login already running', async () => {
  useKey('key-a');
  held = [];
  await captureLogs(async () => {
    start();
    await settled(1);
    const title = getTvdbToken();
    held!.splice(0).forEach(answer => answer());
    assert.equal(await title, 'token-1-of-key-a');
    assert.equal(logins.length, 1);
  });
});

test('a changed key: one new login at once, and a login still running with the old key never leaves its token behind', async t => {
  useKey('key-a');
  held = [];
  await onFakeClock(t, async () => {
    start();
    await settled(1);
    const title = getTvdbToken(); // waits on the old key's login
    useKey('key-b');
    clearTvdbToken();
    await settled(2);
    assert.deepEqual(logins, ['key-a', 'key-b']);
    const [old, fresh] = held!.splice(0);
    fresh();
    await pause(40);
    assert.equal(await getTvdbToken(), 'token-2-of-key-b');
    old(); // the old key's answer comes last
    assert.equal(await title, 'token-2-of-key-b', 'the title that waited gets the new key\'s token');
    await pause(40);
    assert.equal(await getTvdbToken(), 'token-2-of-key-b');
    held = undefined;
    t.mock.timers.tick(20 * HOUR);
    await settled(3); // one renewal, not one per key
    assert.equal(logins[2], 'key-b');
  });
});

test('with no key nothing is asked; a key set later is logged in at once; a removed key\'s renewals ask nothing', async t => {
  useKey();
  await onFakeClock(t, async () => {
    start();
    t.mock.timers.tick(48 * HOUR);
    await settled(0);
    useKey('key-a');
    clearTvdbToken();
    await settled(1);
    useKey();
    clearTvdbToken();
    t.mock.timers.tick(48 * HOUR);
    await settled(1);
    assert.equal(await getTvdbToken(), null);
  });
});

/** The key changes to key-b, as a save in the settings does. */
const changeKey = () => { useKey('key-b'); clearTvdbToken(); };

test('a key changed while a show\'s episode pages are read: the pages after it are asked with the new key\'s token', async () => {
  useKey('key-a');
  await captureLogs(async () => {
    start();
    await settled(1);
    onPage = (_token, page) => { if (page === 0) changeKey(); return 200; };
    assert.equal((await resolveEpisodeCountFromTvdbId(1, 1, 1))?.count, 3);
  });
  assert.deepEqual(pages, ['0 token-1-of-key-a', '1 token-2-of-key-b', '2 token-2-of-key-b']);
  assert.deepEqual(logins, ['key-a', 'key-b']);
});

test('TVDB refuses the old key\'s token after the new one has come: the new one is kept and used, with no more login', async () => {
  useKey('key-a');
  await captureLogs(async () => {
    start();
    await settled(1);
    onPage = async token => {
      if (token !== 'token-1-of-key-a') return 200;
      changeKey();
      await settled(2);
      return 401;
    };
    assert.equal((await resolveEpisodeCountFromTvdbId(2, 1, 1))?.count, 3);
    await settled(2);
    assert.equal(await getTvdbToken(), 'token-2-of-key-b');
  });
  assert.deepEqual(logins, ['key-a', 'key-b']);
});
