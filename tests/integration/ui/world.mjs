// The world the settings app's browser tests run in: the real Codename: Kaiju server process
// (dist/server.js) serving the built UI (ui/dist), on its own config.json, with everything it talks to faked on
// loopback: the Yamata Reactor (fake-reactor.mjs: the server starts its program and talks to it over its socket), the
// Usenet provider (the fake news server), a Newznab indexer, TMDB and TVDB.
// TMDB and TVDB live at fixed https addresses, so the server starts with redirect-lookups.mjs, which sends those
// requests to the fakes. The page suites drive these fakes through the pages; the page addresses and the shell
// need only the server.
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createFakeReactor } from '../parity/fake-reactor.mjs';
import { startFakeNntp } from '../parity/fake-nntp.mjs';
import { createFakeTvdb, TVDB_KEY } from '../parity/fake-tvdb.mjs';
import net from 'node:net';

export const UI_WORLD_BOUNDARIES = [
  'The real server process (dist/server.js) serving the built UI (ui/dist) on its own config.json and users.json',
  'Fake Yamata Reactor, fake news server, fake Newznab indexer, fake TMDB and fake TVDB on loopback; fabricated keys',
  'Headless Chromium (Playwright) as the viewer',
];

export const TMDB_KEY = 'synthetic-tmdb-key';
export { TVDB_KEY };
export { TVDB_SUBSCRIBER } from '../parity/fake-tvdb.mjs';

/** A Newznab indexer that answers caps and finds nothing; `asked` lists each request's `t`. */
async function createFakeIndexer(listen) {
  const asked = [];
  const url = await listen((req, res) => {
    const t = new URL(req.url, 'http://127.0.0.1').searchParams.get('t');
    asked.push(t);
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(t === 'caps'
      ? '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
        + '<movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,imdbid,season,ep"/></searching></caps>'
      : '<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="0" offset="0"/></channel></rss>');
  });
  return { url: url + '/api', asked };
}

/** The viewer's key at the key-checking indexer. */
export const INDEXER_KEY = 'synthetic-indexer-viewer-key';

/**
 * A Newznab indexer that checks the key, as a real one does: a wrong key gets Newznab's error 100 with HTTP 200;
 * the right one gets caps and a search result with one release. `asked` lists each request as { t, apikey, path }.
 */
async function createKeyedIndexer(listen) {
  const asked = [];
  const url = await listen((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const t = u.searchParams.get('t'), apikey = u.searchParams.get('apikey');
    asked.push({ t, apikey, path: u.pathname });
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    if (apikey !== INDEXER_KEY) return res.end('<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Incorrect user credentials"/>');
    res.end(t === 'caps'
      ? '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
        + '<movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,tvdbid,season,ep"/></searching></caps>'
      : '<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="1" offset="0"/>'
        + '<item><title>Synthetic.Test.Release.1080p</title><guid>synthetic-1</guid></item></channel></rss>');
  });
  return { url, asked };
}

/** TMDB's API v3 as far as Codename: Kaiju uses it: the key check (configuration) and finding a title by IMDb id (nothing). */
async function createFakeTmdb(listen) {
  const asked = [];
  const url = await listen((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    asked.push(`${req.method} ${u.pathname}`);
    const key = u.searchParams.get('api_key') ?? (req.headers.authorization ?? '').replace(/^Bearer /, '');
    res.setHeader('Content-Type', 'application/json');
    if (key !== TMDB_KEY) {
      res.statusCode = 401;
      return res.end(JSON.stringify({ status_code: 7, status_message: 'Invalid API key: You must be granted a valid key.', success: false }));
    }
    if (u.pathname === '/3/configuration') return res.end(JSON.stringify({ images: {}, change_keys: [] }));
    if (u.pathname.startsWith('/3/find/')) return res.end(JSON.stringify({ movie_results: [], tv_results: [] }));
    res.statusCode = 404;
    res.end(JSON.stringify({ status_code: 34, status_message: 'The resource you requested could not be found.', success: false }));
  });
  return { url, asked };
}

/** A Biome's answers with "any" wherever that is one, for a suite that only needs setup's Biome step done. */
export const ANY_PICKS = {
  screenSharpness: '4k', screenColor: 'dv',
  languages: [['en']], foreign: 'original', dubs: false, sharpness: [], source: [], service: [], color: [], extras: [], maxGbPerHour: null,
  lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false }, holdOn: 'best',
};

/** The viewer's Usenet provider account on the fake login server. */
export const USENET_LOGIN = { username: 'synthetic-viewer', password: 'synthetic-news-password' };

/**
 * A Usenet provider that checks the login: it greets, then answers AUTHINFO with 281 only for the account's login
 * (USENET_LOGIN until a suite changes `account`, as a viewer does at their provider) and 481 otherwise, as a real
 * provider does. `logins` lists each attempt as { username, ok }.
 */
async function startFakeUsenetLogin() {
  const logins = [];
  const account = { ...USENET_LOGIN };
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    sock.write('200 fake provider ready\r\n');
    let buf = '', user = '';
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      const lines = buf.split('\r\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('AUTHINFO USER ')) { user = line.slice(14); sock.write('381 password required\r\n'); }
        else if (line.startsWith('AUTHINFO PASS ')) {
          const ok = user === account.username && line.slice(14) === account.password;
          logins.push({ username: user, ok });
          sock.write(ok ? '281 welcome\r\n' : '481 Authentication failed\r\n');
        } else if (line.startsWith('QUIT')) sock.end('205 bye\r\n');
        else sock.write('500 what\r\n');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    host: '127.0.0.1', port: server.address().port, logins, account,
    async close() { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(() => r())); },
  };
}

/**
 * Start the fakes, write Codename: Kaiju's config.json pointing at them (with `config` merged over it) and start the real
 * server. Returns { base, backend, news, indexer, tmdb, tvdb, usenet, setupUser(), setUpBiome(), giveOldSettings(), savedProviders(), kill(), restart(),
 * stop(), log() }.
 * - `usenet`: a provider that checks the login (USENET_LOGIN); not in the config.
 * - `backend`: the fake Yamata Reactor (fake-reactor.mjs). The server starts it as its own; `backend.configs` holds each
 *   config Codename: Kaiju gave it, with the Usenet provider it is to use.
 * - `keyedIndexer`: a Newznab indexer that checks the key (INDEXER_KEY); not in the config. `presetHosts`
 *   (origins such as 'https://api.nzbgeek.info') are sent to it, so an indexer preset's real address reaches it.
 * - `redirects`: more fixed https origins sent to fakes the suite runs ({ 'https://v3-cinemeta.strem.io': url }).
 * - `env`: more environment for the server, such as BASE_URL.
 * - `selfAliases`: origins such as 'http://192.168.1.20:1337' the server's own requests reach itself
 *   at, as a machine's LAN address does (the sandbox has loopback only).
 */
export async function createUiWorld({ root, config = {}, presetHosts = [], redirects = {}, env = {}, selfAliases = [] }) {
  const servers = [];
  const listen = async (handler) => {
    const s = http.createServer(handler);
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    servers.push(s);
    return 'http://127.0.0.1:' + s.address().port;
  };
  if (!fs.existsSync(root + '/ui/dist/index.html')) throw new Error('UI-NOT-BUILT: ui/dist/index.html is missing (npm run test:integration builds it)');

  const backend = await createFakeReactor(listen);
  const news = await startFakeNntp();
  const indexer = await createFakeIndexer(listen);
  const tmdb = await createFakeTmdb(listen);
  const tvdb = await createFakeTvdb(listen);
  const usenet = await startFakeUsenetLogin();
  const keyedIndexer = await createKeyedIndexer(listen);

  const data = {
    healthChecks: { providers: [news.provider()] },
    indexers: [{ name: 'Fake indexer', url: indexer.url, apiKey: 'synthetic-indexer-key', enabled: true,
      caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] } }],
    ...config,
  };
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/config.json', JSON.stringify(data));

  const port = await listen(() => {}).then((u) => { servers.pop().close(); return Number(new URL(u).port); });
  let out = '';
  const base = `http://127.0.0.1:${port}`;
  let app;
  /** Start the real server on `port`, over the config folder as it is, and wait until it answers /health. */
  const start = async () => {
    app = spawn(process.execPath, ['--import', root + '/ui-world/redirect-lookups.mjs', root + '/dist/server.js'], {
      cwd: root,
      env: { ...process.env, PORT: String(port), ...backend.env(), UI_WORLD_TMDB: tmdb.url, UI_WORLD_TVDB: tvdb.url,
        UI_WORLD_REDIRECTS: JSON.stringify({ ...Object.fromEntries(presetHosts.map((h) => [h, keyedIndexer.url])), ...redirects,
          ...Object.fromEntries(selfAliases.map((a) => [a, base])) }),
        ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    app.stdout.on('data', (d) => { out += d; });
    app.stderr.on('data', (d) => { out += d; });
    for (const end = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 100))) {
      if (app.exitCode !== null) throw new Error('Codename: Kaiju exited at startup:\n' + out);
      if (await fetch(base + '/health').then((r) => r.ok, () => false)) break;
      if (Date.now() > end) throw new Error('Codename: Kaiju did not answer /health in 30 s:\n' + out);
    }
  };
  const kill = async () => {
    if (app.exitCode === null && app.signalCode === null) {
      const gone = new Promise((r) => app.once('exit', r));
      app.kill('SIGKILL');
      await gone;
    }
  };
  await start();

  return {
    base, backend, news, indexer, tmdb, tvdb, usenet, keyedIndexer,
    /** The address of a new indexer that asks to be left alone for 25 minutes, whatever it is asked. */
    restingIndexer: async () => `${await listen((_req, res) => { res.writeHead(429, { 'Retry-After': '1500' }); res.end('Too many requests'); })}/api`,
    /** Create Codename: Kaiju's first user through its API; returns { token, manifestKey }. */
    async setupUser(username = 'viewer', password = 'synthetic-password') {
      const r = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
      const j = await r.json();
      if (!r.ok) throw new Error('setup failed: ' + JSON.stringify(j));
      return { token: j.token, manifestKey: j.manifests[0].id, username, password };
    },
    /** Answer the default Biome's questions (setup's step 3) through the API, as the page does at the end. */
    async setUpBiome({ token, manifestKey }) {
      const r = await fetch(`${base}/api/profiles/${manifestKey}/picks`, { method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ picks: ANY_PICKS }) });
      if (!r.ok) throw new Error('the Biome was not set up: ' + await r.text());
    },
    /** Give an added Biome three old settings (which resolutions to show, what to prefer, entries per resolution), as one
     *  from before Version 0.9.2 has them in users.json: nothing in the app changes them. Restarts Codename: Kaiju. */
    async giveOldSettings(key, filters) {
      await kill();
      const file = root + '/config/users.json';
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      saved.users.flatMap((u) => u.manifests).find((m) => m.id === key).filters = filters;
      fs.writeFileSync(file, JSON.stringify(saved));
      await start();
    },
    /** The Usenet providers as Codename: Kaiju keeps them in its config.json: no settings answer says a password. */
    savedProviders: () => JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8')).healthChecks?.providers ?? [],
    log: () => out,
    /** Stop Codename: Kaiju alone; restart() starts it again. */
    kill,
    /** Restart Codename: Kaiju with its config folder kept: what it saved must survive. */
    async restart() {
      await kill();
      await start();
    },
    async stop() {
      await kill();
      await news.close();
      await usenet.close();
      backend.close();
      for (const s of servers) s.closeAllConnections?.(), s.close();
    },
  };
}
