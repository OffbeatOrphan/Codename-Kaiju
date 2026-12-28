// Who may use the settings, over HTTP: Codename: Kaiju's own page, at an address Codename: Kaiju knows (this computer's
// own addresses and names, the saved address, BASE_URL, and those approved on the Account page). Every /api route is
// asked, from the running server's own list of routes (ui-world/route-list.mjs). Players are served at every address
// and from every website, as before. The browser's side is ui-address.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createUiWorld, UI_WORLD_BOUNDARIES, TMDB_KEY } from './ui-world/world.mjs';

const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const report = { id: 'INT-SETTINGS-ADDRESS-001',
  boundaries: [...UI_WORLD_BOUNDARIES, 'A browser or player: an HTTP client sending the headers one sends'], results: [] };
const check = async (id, fn) => {
  try {
    await fn();
    report.results.push({ id, status: 'pass' });
  } catch (e) {
    report.results.push({ id, status: 'fail', error: String(e?.stack || e).slice(0, 3000) });
  }
};

const ELSEWHERE = 'http://website.example';
const ROUTES = root + '/routes.json';
const env = { NODE_OPTIONS: `--import ${root}/ui-world/route-list.mjs`, KAIJU_TEST_ROUTE_LIST: ROUTES };

let world;
try {
  world = await createUiWorld({ root, env, config: { searchConfig: { tmdbApiKey: TMDB_KEY }, baseUrl: 'https://saved.example.org' } });
  const { port } = new URL(world.base);
  /** One request; a `json` body is sent as JSON, `body` as it is. */
  const ask = (path, { method = 'GET', headers = {}, json, body = json === undefined ? undefined : JSON.stringify(json) } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false,
      headers: { ...(json === undefined ? {} : { 'Content-Type': 'application/json' }), ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }), ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let j; try { j = JSON.parse(text); } catch { /* a page */ } resolve({ status: res.statusCode, headers: res.headers, text, json: j }); });
    });
    req.on('error', reject);
    req.end(body);
  });
  const post = (path, json, headers) => ask(path, { method: 'POST', json, headers });
  const refused = (r, what) => {
    assert.equal(r.status, 403, `${what}: ${r.status} ${r.text.slice(0, 300)}`);
    assert.equal(r.headers['access-control-allow-origin'], undefined, what);
    assert.match(r.json?.message ?? '', /^Codename: Kaiju/, what);
    assert.equal(r.json.error, r.json.message, what);
  };

  await check('before a login is made, another website can neither read the state nor make the login', async () => {
    refused(await ask('/api/auth/status', { headers: { Origin: ELSEWHERE } }), 'status');
    refused(await post('/api/auth/setup', { username: 'someone', password: 'synthetic-password' }, { Origin: ELSEWHERE }), 'setup');
    refused(await post('/api/auth/setup', { username: 'someone', password: 'synthetic-password' }, { Host: 'website.example' }), 'setup');
    assert.equal((await ask('/api/auth/status')).json.status, 'setup_required');
  });

  const user = await world.setupUser();
  const auth = { Authorization: `Bearer ${user.token}` };
  const saved = () => ['config.json', 'users.json'].map((f) => fs.readFileSync(`${root}/config/${f}`, 'utf8'));
  const apiRoutes = () => JSON.parse(fs.readFileSync(ROUTES, 'utf8')).filter((r) => /^\/api(\/|$)/.test(r.path))
    .map((r) => ({ ...r, path: r.path.replace(':name', 'Fake%20indexer').replace(/:\w+\??/g, user.manifestKey) }));

  await check('every /api route refuses another website and an address it does not know, and nothing is changed', async () => {
    const routes = apiRoutes();
    for (const known of ['GET /api/auth/status', 'POST /api/auth/login', 'POST /api/auth/recovery', 'POST /api/account/login', 'GET /api/indexers', 'PUT /api/settings',
      'POST /api/version/update', 'POST /api/install/address', 'GET /api/helper', `DELETE /api/profiles/${user.manifestKey}`]) {
      assert.ok(routes.some((r) => `${r.method} ${r.path}` === known), `${known} is in the server's list: ${routes.map((r) => `${r.method} ${r.path}`).join(', ')}`);
    }
    const before = saved();
    for (const { method, path } of routes) {
      const json = method === 'GET' ? undefined : {};
      for (const headers of [{ Origin: ELSEWHERE }, { Origin: 'null' }, { Origin: `http://127.0.0.1:1` }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
        { Host: 'website.example' }, { Host: `website.example:${port}`, Origin: `http://website.example:${port}` }, { 'X-Forwarded-Host': 'website.example' }]) {
        refused(await ask(path, { method, json, headers: { ...auth, ...headers } }), `${method} ${path} ${JSON.stringify(headers)}`);
      }
      const asked = await ask(path, { method: 'OPTIONS', headers: { Origin: ELSEWHERE, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'content-type,authorization' } });
      refused(asked, `asking first for ${method} ${path}`);
    }
    refused(await ask('/API/Auth/Status/', { headers: { Origin: ELSEWHERE } }), 'another spelling');
    refused(await ask('/api/no-such-route', { headers: { ...auth, Origin: ELSEWHERE } }), 'no such route');
    assert.deepEqual(saved(), before);
  });

  const signIn = (headers) => post('/api/auth/login', { username: user.username, password: user.password }, headers);
  /** The settings open at `host`: their page, a read and a sign-in, as a browser there sends them. */
  const openAt = async (host, protocol = 'http:', more = {}) => {
    const page = await ask('/account', { headers: { Host: host, ...more } });
    assert.deepEqual([page.status, page.text.includes('id="root"')], [200, true], `${host}: ${page.text.slice(0, 300)}`);
    assert.equal((await ask('/api/auth/status', { headers: { ...auth, Host: host, ...more } })).json.status, 'authenticated', host);
    const signed = await signIn({ Host: host, Origin: `${protocol}//${host}`, ...more });
    assert.equal(signed.status, 200, `${host}: ${signed.text}`);
  };
  const closedAt = async (host) => {
    refused(await ask('/api/auth/status', { headers: { ...auth, Host: host } }), host);
    for (const path of ['/', '//', '/account', '/setup/login', '/stremio/', '/stremio//', '/stremio//index.html', '/%69ndex.html', '/stremio/%69ndex.html', '//unknown-route']) {
      const page = await ask(path, { headers: { Host: host } });
      assert.equal(page.status, 403, `${path} at ${host}`);
      assert.match(page.headers['content-type'], /^text\/html/);
      assert.ok(page.text.includes(`<strong>${host}</strong>`) && page.text.includes('/account') && page.text.includes('Web addresses') && !page.text.includes('id="root"'), page.text);
    }
  };

  await check('the settings open at any IP address, at localhost, at the computer\'s own names and at the saved address, with nothing to set up', async () => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `192.168.1.20:${port}`, '10.0.0.5', '[fd00::20]:1337', `laptop:${port}`, 'laptop', `My-Laptop:${port}`,
      `laptop.local:${port}`, 'laptop.local.:1337', 'laptop.lan:1337', 'laptop.home:1337', 'laptop.home.arpa:1337', 'laptop.localdomain']) {
      const browser = new URL(`http://${host}`).host; // a browser sends a name in lower case
      await openAt(browser);
    }
    await openAt('saved.example.org', 'https:', { 'Sec-Fetch-Site': 'same-origin' });
    await openAt('saved.example.org', 'https:');
    await openAt('laptop:8443', 'https:');
  });

  await check('a name that only looks like one of those stays closed, and its page says how to approve it', async () => {
    for (const host of ['laptop.website.example', 'saved.example.org.website.example', 'evil-saved.example.org', '192.168.1.20.website.example:1337', 'localhost.website.example', '127.example.com', `127.example.com:${port}`, 'local.example', 'website.example']) await closedAt(host);
    const odd = await ask('/', { headers: { Host: '"><script>x</script>' } });
    assert.equal(odd.status, 403);
    assert.ok(!odd.text.includes('<script'), odd.text);
  });

  await check('the settings open behind a reverse proxy at home, whatever it hands on of the address', async () => {
    const inside = `127.0.0.1:${port}`;
    // The browser's address handed on beside the proxy's own.
    await openAt(inside, 'http:', { 'X-Forwarded-Host': 'laptop:8080', Origin: 'http://laptop:8080' });
    await openAt('laptop', 'http:', { 'X-Forwarded-Port': '8080', Origin: 'http://laptop:8080' });
    // Nothing handed on: the browser's own word, on https and at localhost.
    await openAt(inside, 'http:', { Origin: 'http://localhost:8080', 'Sec-Fetch-Site': 'same-origin' });
    // Nothing handed on and no word of the browser's (plain http): a sign-in says what to approve.
    const r = await signIn({ Host: inside, Origin: 'http://laptop:8080' });
    refused(r, 'an address the proxy hides');
    assert.ok(r.json.message.includes('http://laptop:8080') && r.json.message.includes('/account'), r.json.message);
  });

  await check('the settings app\'s pages carry the security headers and a player\'s answers are as they were', async () => {
    const SHUT = ['content-security-policy', 'x-frame-options', 'referrer-policy', 'permissions-policy'];
    const pages = [
      await ask('/'), await ask('/biomes'), await ask('/index.html'), await ask('/account'),
      await ask('/', { headers: { Host: 'website.example' } }),
      await ask('//', { headers: { Host: 'website.example' } }),
      await ask('//account', { headers: { Host: 'website.example' } }),
      await ask('/stremio//', { headers: { Host: 'website.example' } }),
      await ask('//unknown-route', { headers: { Host: 'website.example' } }),
    ];
    for (const page of pages) {
      assert.match(page.headers['content-type'], /^text\/html/);
      const csp = page.headers['content-security-policy'];
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /script-src 'self'(?:;|$)/);
      assert.match(csp, /font-src 'self' data:/);
      assert.equal(page.headers['x-frame-options'], 'DENY');
      assert.equal(page.headers['referrer-policy'], 'no-referrer');
      assert.equal(page.headers['x-content-type-options'], 'nosniff');
    }
    const file = (/src="(\/assets\/[^"]+\.js)"/.exec(pages[0].text) ?? [])[1];
    assert.ok(file, 'the page names its script');
    const asset = await ask(file);
    assert.equal(asset.headers['x-content-type-options'], 'nosniff', 'the app\'s own files');
    assert.notEqual(asset.headers['cache-control'], 'no-cache, no-store, must-revalidate', 'hashed assets stay cacheable');
    assert.equal(pages[2].headers['cache-control'], 'no-cache, no-store, must-revalidate', '/index.html is never cached');
    const sw = await ask('/sw.js');
    assert.equal(sw.status, 200);
    assert.equal(sw.headers['cache-control'], 'no-cache, no-store, must-revalidate', '/sw.js is never cached');
    assert.equal(sw.headers['x-content-type-options'], 'nosniff');
    for (const link of [`/stremio/${user.manifestKey}`, `/${user.manifestKey}`]) {
      const manifest = await ask(link + '/manifest.json');
      const list = await ask(link + '/stream/movie/tt0000001.json');
      const logo = await ask(new URL(manifest.json.logo).pathname);
      for (const answer of [manifest, list, logo]) {
        assert.equal(answer.status, 200);
        for (const h of SHUT) assert.equal(answer.headers[h], undefined, `${link}: ${h}`);
        assert.equal(answer.headers['access-control-allow-origin'], '*');
      }
    }
  });

  await check('a player is answered from every website and at every address: the add-on, its list, a play and its logo', async () => {
    const players = async () => {
      for (const link of [`/stremio/${user.manifestKey}`, `/${user.manifestKey}`]) {
        for (const headers of [{}, { Origin: 'https://web.stremio.com', 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null' }, { Host: 'tv.kaiju.example.net' }, { Host: 'laptop:1337', Origin: 'http://nuvio.example' }]) {
          const get = async (path) => {
            const r = await ask(link + path, { headers });
            assert.equal(r.headers['access-control-allow-origin'], '*', `${link}${path} ${JSON.stringify(headers)}`);
            return r;
          };
          const manifest = await get('/manifest.json');
          assert.deepEqual([manifest.status, typeof manifest.json?.id], [200, 'string']);
          const list = await get('/stream/movie/tt0000001.json');
          assert.deepEqual([list.status, Array.isArray(list.json?.streams)], [200, true], list.text);
          assert.notEqual((await get('/play/stream/pulse?t=unknown')).status, 403);
          const logo = await ask(new URL(manifest.json.logo).pathname, { headers });
          assert.deepEqual([logo.status, logo.headers['access-control-allow-origin']], [200, '*']);
          for (const path of ['/manifest.json', '/play/v']) {
            const asked = await ask(link + path, { method: 'OPTIONS', headers: { ...headers, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range' } });
            assert.deepEqual([asked.status, asked.headers['access-control-allow-origin'], asked.headers['access-control-allow-headers']], [204, '*', 'range']);
          }
        }
      }
      const health = await ask('/health', { headers: { Host: 'anything.example' } });
      assert.deepEqual([health.status, health.json.status, health.headers['access-control-allow-origin']], [200, 'ok', undefined]);
    };
    await players();
  });

  await check('what is no player\'s own answer is for no website: an /api address no route answers, Configure, a wrong key and a path no route answers', async () => {
    const none = (r, what, status) => {
      assert.equal(r.status, status, `${what}: ${r.status} ${r.text.slice(0, 200)}`);
      assert.equal(r.headers['access-control-allow-origin'], undefined, what);
    };
    const web = { Origin: 'https://web.stremio.com' };
    none(await ask('/api/no-such-route', { headers: auth }), 'GET /api/no-such-route', 404);
    none(await ask('/api/settings', { method: 'POST', headers: auth, json: {} }), 'POST /api/settings', 404);
    for (const link of [`/stremio/${user.manifestKey}`, `/${user.manifestKey}`]) {
      none(await ask(`${link}/configure`, { headers: web }), `${link}/configure`, 302);
      none(await ask(`${link}/unknown`, { headers: web }), `${link}/unknown`, 404);
    }
    for (const link of ['/stremio/00000000-0000-4000-8000-000000000000', '/00000000-0000-4000-8000-000000000000']) {
      for (const path of ['/manifest.json', '/configure', '/stream/movie/tt0000001.json', '/play/v']) {
        none(await ask(link + path, { headers: web }), link + path, 404);
      }
    }
  });

  await check('a change is taken as JSON only', async () => {
    const before = saved();
    for (const { method, path } of apiRoutes().filter((r) => r.method !== 'GET')) {
      for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain; application/json', 'application/jsonp', undefined]) {
        const r = await ask(path, { method, body: '{"address":"website.example"}', headers: { ...auth, ...(type ? { 'Content-Type': type } : {}) } });
        assert.equal(r.status, 415, `${method} ${path} ${type}: ${r.text.slice(0, 200)}`);
      }
    }
    assert.deepEqual(saved(), before);
    const ok = await ask('/api/addresses/remove', { method: 'POST', body: '{"address":"x"}', headers: { ...auth, 'Content-Type': 'application/json; charset=utf-8' } });
    assert.equal(ok.status, 200);
    assert.equal((await ask('/api/addresses/remove', { method: 'POST', headers: auth })).status, 200, 'a click that carries nothing');
  });

  await check('an address approved at home opens the settings, by itself and after a restart, until it is taken away', async () => {
    const custom = 'kaiju.example.net';
    await closedAt(custom);
    for (const [address, said] of [['', /^Type the address/], ['ftp://kaiju.example.net', /http/], ['http://localhost:1337', /\S/], ['not an address', /\S/], [7, /\S/]]) {
      const r = await post('/api/addresses', { address }, auth);
      assert.equal(r.status, 400, String(address));
      assert.match(r.json.message, said);
    }
    assert.equal((await post('/api/addresses', { address: custom })).status, 401, 'only signed in');
    const added = await post('/api/addresses', { address: `https://${custom.toUpperCase()}/account` }, auth);
    assert.deepEqual([added.status, added.json.approved], [200, [custom]], added.text);
    // The fake Usenet provider's password is a word of this address: saved secrets are taken out of messages, not this.
    assert.ok(custom.split('.').includes(world.savedProviders()[0].password));
    assert.equal(added.json.message, `Approved: these settings open at ${custom} too.`);
    assert.deepEqual((await post('/api/addresses', { address: custom }, auth)).json.approved, [custom], 'twice is once');
    await openAt(custom, 'https:');
    await openAt(`${custom}:8443`, 'https:');
    await closedAt(`other.${custom}`);
    refused(await ask('/api/auth/status', { headers: { Origin: `https://${custom}:9999` } }), 'another port there is another page');
    // A proxy that hides its address, on plain http: approved with its port.
    assert.deepEqual((await post('/api/addresses', { address: 'http://laptop:8080' }, auth)).json.approved, [custom, 'laptop:8080']);
    assert.equal((await signIn({ Origin: 'http://laptop:8080' })).status, 200);
    await world.restart();
    await openAt(custom, 'https:');
    const inUse = await post('/api/addresses/remove', { address: custom }, { ...auth, Host: custom });
    assert.equal(inUse.status, 409, 'not the address it is open at');
    assert.ok(inUse.json.message.startsWith(`You are using ${custom} now.`), inUse.text);
    const gone = await post('/api/addresses/remove', { address: custom }, auth);
    assert.deepEqual([gone.status, gone.json.approved], [200, ['laptop:8080']]);
    await closedAt(custom);
    assert.deepEqual((await ask('/api/addresses', { headers: auth })).json, { approved: ['laptop:8080'] });
    fs.chmodSync(root + '/config', 0o555);
    try {
      assert.equal((await post('/api/addresses', { address: custom }, auth)).status, 500);
      await closedAt(custom);
    } finally { fs.chmodSync(root + '/config', 0o755); }
  });

  report.status = report.results.every((r) => r.status === 'pass') ? 'pass' : 'fail';
} catch (e) {
  Object.assign(report, { status: 'fail', error: String(e?.stack || e) });
} finally {
  if (report.status !== 'pass') report.server_output = world?.log().slice(-4000);
  await world?.stop();
}
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
process.exit(report.status === 'pass' ? 0 : 1);
