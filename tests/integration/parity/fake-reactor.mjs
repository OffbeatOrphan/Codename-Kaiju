// Fake Yamata Reactor for the Parity suites: the Reactor's private socket (the contract is distributor's CONTRACT.md)
// and the indexer's NZB links beside it. It asks the fake news server (fake-nntp.mjs) for the articles of a Source
// before it says yes, on a connection of its own, as the real one does. Synthetic NZBs and media only.
// A suite that loads the app's modules uses `connect(load, config)`; one that starts the real server gives it `env()`:
// the program it starts then hands every call to this fake, and ends with the server as the real program does.
// The real program's own parity suites are kaiju-archives.mjs and episode-picking.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** A refusal's body, as the contract writes every one. */
const refusal = (reason, error, more = {}) => ({ error, isBadSource: false, sourceOnly: false, episodeOnly: false, reason, ...more });
const bad = (reason, error, more = {}) => ({ status: 422, body: refusal(reason, error, { isBadSource: true, ...more }) });
const unavailable = () => ({ status: 503, body: refusal('provider_unavailable', 'no provider gave an answer that can be used') });
const CANCELLED = { status: 409, body: refusal('cancelled', 'the job was cancelled') };
const NO_TIMINGS = { parseMs: 0, gateMs: 0, archiveMs: 0, durationMs: 0, totalMs: 0 };

const xmlEscape = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
const idsOf = prefix => [1, 2, 3].map(n => `${prefix}-s${n}@fake`);
const fileXml = (name, ids, place = '1/1', bytes = 750000) =>
  `<file poster="poster@fake" date="1700000000" subject="${xmlEscape(`[${place}] - "${name}" yEnc (1/${ids.length})`)}"><groups><group>alt.binaries.synthetic</group></groups><segments>` +
  ids.map((id, i) => `<segment bytes="${bytes}" number="${i + 1}">${id}</segment>`).join('') + `</segments></file>\n`;
const nzbXml = (tag, files) => `<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><head><meta type="source-tag">${tag}</meta></head>\n${files.join('')}</nzb>\n`;

/** The files of an NZB: their name, the articles their subject counts, and those listed. */
const filesOf = nzb => [...nzb.matchAll(/<file [^>]*subject="([^"]*)"[^>]*>([\s\S]*?)<\/file>/g)].map(([, subject, body]) => ({
  name: /&quot;(.*?)&quot;/.exec(subject)?.[1].replace(/&amp;/g, '&') ?? '',
  count: Number(/\(1\/(\d+)\)/.exec(subject)?.[1] ?? 0),
  segments: [...body.matchAll(/<segment [^>]*number="(\d+)"[^>]*>([^<]+)<\/segment>/g)].map(([, number, id]) => ({ number: Number(number), id })),
}));

/** The length a Matroska file's first bytes give (fake-video.mjs, `mkvHead`), in seconds; null when they give none. */
function lengthIn(bytes) {
  const at = bytes?.indexOf(Buffer.from([0x44, 0x89, 1, 0, 0, 0, 0, 0, 0, 8])) ?? -1;
  return at < 0 ? null : bytes.readDoubleBE(at + 10) / 1000;
}

/** Send commands to a news server, one at a time, after its greeting and the login. `ask(line)` gives its reply. */
async function newsConnection(provider, stop) {
  const sock = net.connect(provider.port, provider.host);
  const replies = [], waiting = [];
  let end = null, buffer = '';
  const over = error => { end ??= error; for (const w of waiting.splice(0)) w.reject(end); };
  sock.on('data', d => {
    buffer += d.toString('latin1');
    const lines = buffer.split('\r\n');
    buffer = lines.pop();
    for (const line of lines) { const w = waiting.shift(); if (w) w.resolve(line); else replies.push(line); }
  });
  sock.on('error', () => over(Object.assign(new Error('The server could not be reached.'), { unreachable: true })));
  sock.on('close', () => over(new Error('The server closed the connection.')));
  const close = () => sock.destroy();
  stop?.addEventListener('abort', close, { once: true });
  if (stop?.aborted) close();
  const reply = () => new Promise((resolve, reject) => {
    if (replies.length > 0) resolve(replies.shift()); else if (end) reject(end); else waiting.push({ resolve, reject });
  });
  const ask = line => { sock.write(`${line}\r\n`); return reply(); };
  const refused = said => { close(); return Object.assign(new Error(`The server rejected the login: ${said}. Check the username, password and account.`), { code: Number(said.slice(0, 3)) }); };
  await reply();
  if (provider.username) {
    const user = await ask(`AUTHINFO USER ${provider.username}`);
    const said = user.startsWith('381') ? await ask(`AUTHINFO PASS ${provider.password}`) : user;
    if (!said.startsWith('281')) throw refused(said);
  }
  return { ask, close };
}

/** What a player or the app's own look at the first byte gets of `media`: 206 for a good Range, else 200 and all of it. */
function streamAnswer(req, url, media) {
  const asked = url.searchParams.has('_norange') ? null : /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  let [start, end] = [0, media.length - 1];
  let partly = false;
  if (asked && (asked[1] || asked[2])) {
    const from = asked[1] ? Number(asked[1]) : Math.max(0, media.length - Number(asked[2]));
    const to = asked[1] && asked[2] ? Math.min(Number(asked[2]), media.length - 1) : media.length - 1;
    if (from <= to) { [start, end] = [from, to]; partly = true; }
  }
  return {
    status: partly ? 206 : 200,
    headers: { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/x-matroska', 'Content-Length': end - start + 1,
      ...(partly ? { 'Content-Range': `bytes ${start}-${end}/${media.length}` } : {}) },
    body: media.subarray(start, end + 1),
  };
}

export async function createFakeReactor(listen) {
  const sources = new Map(); // tag -> { tag, title, files: [{ season, episode, media, name }], nzb }
  const catalog = new Map(); // key -> { prepared, source, file }
  const jobs = new Map(); // jobId -> AbortController
  const calls = []; // { method, path, body } per call on the socket, the NZB left out
  const prepares = []; // { tag, jobId, key, lane, biome, episode, episodes, libraryHit, reason } per prepare asked for
  const configs = []; // what POST /v1/config brought, in order
  const given = new Map(); // tag -> the NZBs it was given to prepare
  const handed = []; // tag per Source handed over to play, in order: the app looked at its first byte
  const streams = []; // { tag, method, range, biome } per stream asked for
  const grabs = []; // { tag, asked, answered, closed } per NZB link fetched: the indexer's side of a grab
  const slowGrabs = new Map(); // tag prefix -> ms
  const stalledGrabs = new Map(); // tag -> a promise its NZB's second half waits for
  const slowPrepares = new Map(); // tag prefix -> ms
  const readyAt = new Map(); // tag -> when its slow prepare is done, whoever asks
  const held = new Set(); // { tag, finish } per slow prepare under way
  const noticed = new Set(); // the open notice streams
  const starts = []; // { args } per start of the program
  let news = null;
  let fixture = () => { throw new Error('useNews was given no archive fixtures'); };
  let down = false, indexerDown = 0, provider = null, configRefusal;
  const of = (map, tag) => [...map].find(([prefix]) => tag.startsWith(prefix))?.[1];
  const post = ids => { if (news) for (const id of ids) news.articles.set(id, Buffer.alloc(200, 0x41)); };

  const base = await listen(async (req, res) => {
    const tag = new URL(req.url, 'http://127.0.0.1').pathname.slice(1, -4);
    const copying = req.headers['x-fake-copy']; // another fake indexer fetching the NZB it serves as its own copy
    const grab = { tag, asked: Date.now(), answered: null };
    if (!copying) grabs.push(grab);
    res.on('finish', () => { grab.answered = Date.now(); });
    res.on('close', () => { if (grab.answered === null) grab.closed = Date.now(); });
    const wait = of(slowGrabs, tag);
    if (wait) await new Promise(r => setTimeout(r, wait));
    const source = sources.get(tag);
    if (!source) { res.writeHead(404); res.end(); return; } // an NZB the indexer removed (addGone)
    if (indexerDown && !copying) { res.writeHead(indexerDown, { 'Retry-After': '60' }); res.end('indexer unavailable'); return; }
    res.writeHead(200, { 'Content-Type': 'application/x-nzb' });
    const nzb = (copying ? undefined : source.listed) ?? source.nzb;
    const stalled = stalledGrabs.get(tag);
    if (!stalled) { res.end(nzb); return; }
    res.write(nzb.slice(0, nzb.length / 2));
    await stalled;
    res.end(nzb.slice(nzb.length / 2));
  });

  /** The file of `source` that is asked for, by its name: the app's own pattern when it sends one, else SxxEyy. */
  function wanted(source, { episode, release }) {
    if (source.files.length === 1) return source.files[0];
    if (!episode) return source.files.find(f => f.name === `${release?.title}.mkv`); // a film's own video, by its release's name
    const se = new RegExp(`S0*${episode.season}[ ._-]*E?0*${episode.episode}(?!\\d)`, 'i');
    const patterns = [se, ...(episode.pattern ? [new RegExp(episode.pattern, 'i')] : [])];
    return source.files.find(f => patterns.some(p => p.test(f.name)));
  }

  /** Prepare an NZB as the real one does: the asked file, whole on the news server. Gives { file } or a refusal. */
  async function look(body, nzb, source, stop) {
    if (!source) return bad('bad_nzb', 'the NZB cannot be read');
    const { tag } = source;
    if (!provider) return { status: 503, body: refusal('not_configured', 'no Usenet provider is set up') };
    const file = wanted(source, body);
    if (!file || source.noEpisodeFile) return bad('no_episode', 'the asked episode is not in it', { episodeOnly: true });
    const pack = source.files.length > 1;
    const mine = filesOf(nzb).filter(f => (pack ? f.name === file.name : !/\.(par2|nfo)$/.test(f.name)));
    for (const f of mine) {
      const missing = Array.from({ length: f.count }, (_, i) => i + 1).find(n => !f.segments.some(s => s.number === n));
      if (missing) return bad('nzb_hole', 'the NZB leaves out an article', { sourceOnly: true, episodeOnly: pack, hole: { file: f.name, article: missing } });
    }
    if (news) {
      let connection;
      try {
        connection = await newsConnection(provider, stop);
        for (const { id } of mine.flatMap(f => f.segments)) {
          const said = await connection.ask(`STAT <${id}>`);
          if (said.startsWith('430')) return bad('missing_articles', 'an article of it is on no provider', pack ? { episodeOnly: true } : {});
          if (!said.startsWith('223')) return unavailable();
        }
      } catch { return stop.aborted ? CANCELLED : unavailable(); } finally { connection?.close(); }
    }
    const ms = of(slowPrepares, tag);
    if (ms) {
      if (!readyAt.has(tag)) readyAt.set(tag, Date.now() + ms);
      await new Promise(done => {
        const job = { tag, finish: () => { clearTimeout(timer); held.delete(job); done(); } };
        const timer = setTimeout(job.finish, readyAt.get(tag) - Date.now());
        held.add(job);
        stop.addEventListener('abort', job.finish, { once: true });
      });
      if (stop.aborted) { readyAt.delete(tag); return CANCELLED; }
    }
    if (source.refused) return bad(source.refused, source.said ?? `refused: ${source.refused}`);
    if (source.neverReady) { await new Promise(r => setTimeout(r, 300)); return { status: 504, body: refusal('slow', 'the providers were too slow') }; }
    return { file };
  }

  async function prepare(body) {
    const nzb = Buffer.from(body.nzb, 'base64').toString('utf8');
    const tag = /<meta type="source-tag">([^<]*)<\/meta>/.exec(nzb)?.[1];
    const { jobId, key, lane, biome, episode, episodes } = body;
    const asked = { tag, jobId, key, lane, biome, episode, episodes, libraryHit: catalog.has(key) };
    prepares.push(asked);
    given.set(tag, [...(given.get(tag) ?? []), nzb]);
    if (asked.libraryHit) return { status: 200, body: { ...catalog.get(key).prepared, libraryHit: true, timings: NO_TIMINGS } };
    const job = new AbortController();
    jobs.set(jobId, job);
    const source = sources.get(tag);
    const { file, ...refused } = await look(body, nzb, source, job.signal);
    jobs.delete(jobId);
    if (!file) { asked.reason = refused.body.reason; return refused; }
    const prepared = {
      fileId: `f-${key.slice(0, 24)}`, key, name: file.name, size: file.media.length, mime: 'video/x-matroska',
      durationSec: lengthIn(news?.articles.get(filesOf(nzb).find(f => f.name === file.name)?.segments[0]?.id)),
      archiveKind: source.archiveKind ?? 'plain', libraryHit: false, timings: { parseMs: 1, gateMs: 20, archiveMs: 0, durationMs: 4, totalMs: 25 },
    };
    catalog.set(key, { prepared, source, file });
    return { status: 200, body: prepared };
  }

  async function loginTest(login) {
    try {
      const connection = await newsConnection(login);
      // Without a username nothing was sent yet, and a server may ask for a login only at the first question: as the real
      // one does, one is asked then, and only a 480 is a refusal.
      const said = login.username ? '' : await connection.ask('BODY <login-test@kaiju.invalid>').catch(() => '');
      connection.close();
      if (said.startsWith('480')) return { ok: false, code: 480, message: `The server refused the connection: ${said}` };
      return { ok: true };
    } catch (e) { return { ok: false, message: e.message, ...(e.code ? { code: e.code } : {}) }; }
  }

  function stream(req, res, url) {
    const id = decodeURIComponent(url.pathname.slice('/v1/stream/'.length));
    const known = [...catalog.values()].find(c => c.prepared.fileId === id);
    const say = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (!known) return say(404, refusal('unknown_file', 'no file of this id'));
    const { source, file: { media } } = known;
    const biome = url.searchParams.get('biome');
    streams.push({ tag: source.tag, method: req.method, range: req.headers.range ?? null, biome });
    if (req.method === 'GET' && biome === null) handed.push(source.tag);
    if (source.fault === 'drop') return req.socket.destroy();
    if (source.fault === 'missing') return say(404, refusal('missing_articles', 'the first byte asked for is on no provider', { isBadSource: true }));
    if (source.fault === 'unavailable') return say(503, unavailable().body);
    const { status, headers, body } = streamAnswer(req, url, media);
    const playing = req.method === 'GET' && biome !== null; // not the app's own look at the first byte
    if (playing && source.drops > 0) {
      source.drops--;
      const sent = source.broke ? 0 : Math.ceil(body.length / 2);
      source.broke = true;
      res.writeHead(status, headers);
      res.flushHeaders();
      if (sent === 0) { res.destroy(); return; }
      res.write(body.subarray(0, sent), () => setImmediate(() => res.destroy()));
      return;
    }
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    if (playing && source.held) {
      res.write(body.subarray(0, Math.ceil(body.length / 2)));
      void source.held.then(() => res.end(body.subarray(Math.ceil(body.length / 2))));
      return;
    }
    res.end(body);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-fake-reactor-'));
  const socketPath = path.join(dir, 'fake.sock');
  const server = http.createServer(async (req, res) => {
    if (down) { req.socket.destroy(); return; }
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; } // the app went away mid-call
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    calls.push({ method: req.method, path: url.pathname, body: body && { ...body, nzb: undefined } });
    const json = (status, x) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(x)); };
    const plan = provider?.connections ?? 0;
    // CONTRACT.md: half the plan, 12 to 50; of a plan of 4 to 9 all but one, of 10 to 13 all but two, of 26 only 12.
    const background = plan === 26 ? 12 : plan >= 10 ? plan - 2 : plan >= 4 ? plan - 1 : plan;
    const playback = !provider ? 50 : Math.min(background, Math.max(12, Math.min(50, Math.floor(plan / 2))));
    const at = `${req.method} ${url.pathname}`;
    if (url.pathname.startsWith('/v1/stream/')) return stream(req, res, url);
    if (at === 'POST /v1/prepare') { const said = await prepare(body); return json(said.status, said.body); }
    if (at === 'GET /v1/prepared') {
      const known = catalog.get(url.searchParams.get('key'));
      return known ? json(200, { ...known.prepared, libraryHit: true, timings: NO_TIMINGS }) : json(404, refusal('not_prepared', 'it is not prepared'));
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/v1/jobs/')) {
      const job = jobs.get(decodeURIComponent(url.pathname.slice('/v1/jobs/'.length)));
      if (!job) return json(404, refusal('unknown_job', 'no job of this id'));
      job.abort();
      res.writeHead(204);
      return res.end();
    }
    const raised = /^POST \/v1\/jobs\/([^/]+)\/raise$/.exec(at);
    if (raised) {
      if (!jobs.has(decodeURIComponent(raised[1]))) return json(404, refusal('unknown_job', 'no job of this id'));
      res.writeHead(204);
      return res.end();
    }
    if (at === 'POST /v1/config') {
      if (configRefusal) return json(400, refusal('bad_request', configRefusal));
      configs.push(body);
      provider = body.providers[0] ?? null;
      return json(200, { providers: body.providers.length, connections: plan || (provider?.connections ?? 0) });
    }
    if (at === 'POST /v1/login-test') return json(200, await loginTest(body));
    if (at === 'POST /v1/cache/clear') { if (body.scope === 'all') catalog.clear(); return json(200, { scope: body.scope, freedBytes: 1048576 }); }
    if (at === 'GET /v1/health') return json(200, { configured: provider !== null, pool: { plan, playback, open: 0, busy: 0 }, providers: [], playing: false, copies: catalog.size });
    if (at === 'GET /v1/live') return json(200, { plan, open: 0, busy: 0, by_copy: {}, other: 0, copies: [] });
    if (at === 'GET /v1/notices') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.flushHeaders();
      noticed.add(res);
      res.on('close', () => noticed.delete(res));
      return;
    }
    json(404, refusal('not_found', 'no such call'));
  });
  await new Promise(r => server.listen(socketPath, r));
  server.unref();

  /** The program the real server starts in the Reactor's place: it hands each connection to this fake. */
  const program = path.join(dir, 'kaiju-distributor');
  const startsFile = path.join(dir, 'starts');
  fs.writeFileSync(program, `#!${process.execPath}
const net = require('node:net'), args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(startsFile)}, JSON.stringify({ args }) + '\\n');
net.createServer(app => {
  const fake = net.connect(${JSON.stringify(socketPath)});
  app.pipe(fake).pipe(app);
  for (const [one, other] of [[app, fake], [fake, app]]) one.on('error', () => other.destroy()).on('close', () => other.destroy());
}).listen(args[args.indexOf('-socket') + 1], () => console.log('ready\\n🧭 Distributor: ready'));
process.stdin.resume().on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`, { mode: 0o755 });

  const add = (tag, title, files, more) => {
    sources.set(tag, { tag, title, files, ...more });
    return `${base}/${tag}.nzb`;
  };
  return {
    socketPath, calls, prepares, configs, handed, streams, grabs,
    /** Each start of the program by the real server: { args }. */
    starts: () => (fs.existsSync(startsFile) ? fs.readFileSync(startsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []),
    /** Environment that makes the real server start this fake as its Reactor. */
    env: () => ({ KAIJU_REACTOR_BIN: program }),
    /** Make this fake the Backend of the app's own modules (`load(path)` imports one). Gives the Backend. */
    async connect(load) {
      const { createKaijuBackend, setKaijuBackendForTests } = await load('backends/index');
      const backend = createKaijuBackend({ socketPath });
      setKaijuBackendForTests(backend);
      backend.start();
      const failed = await backend.configure();
      if (failed) throw new Error(`the fake Yamata Reactor took no config: ${failed}`);
      return backend;
    },
    /** Ask this fake news server (startFakeNntp) for articles; Sources added from now on have theirs there.
     *  archiveFixture(name): the bytes of a real archive from tests/fixtures/archives. */
    useNews(server, { archiveFixture } = {}) { news = server; if (archiveFixture) fixture = archiveFixture; },
    /** A film. opts { file }: its video file's name (default `<title>.mkv`); { dead }: its articles are missing. */
    addMovie(tag, title, media, { file = `${title}.mkv`, dead = false } = {}) {
      const ids = idsOf(tag);
      if (!dead) post(ids);
      return add(tag, title, [{ media, name: file }], { nzb: nzbXml(tag, [fileXml(file, ids)]) });
    },
    /** A film with another video beside it in its NZB, listed first. The film's file is named after its release. */
    addMovieBeside(tag, title, media, beside, besideMedia) {
      const files = [{ media: besideMedia, name: beside }, { media, name: `${title}.mkv` }];
      files.forEach((_, i) => post(idsOf(`${tag}-f${i + 1}`)));
      return add(tag, title, files, { nzb: nzbXml(tag, files.map((f, i) => fileXml(f.name, idsOf(`${tag}-f${i + 1}`), `${i + 1}/2`))) });
    },
    /** A film in a Scrambled RAR set (scrambledRarSet in fake-nntp.mjs, made with this `tag`). */
    addScrambled(tag, title, media, set) {
      post(filesOf(set.nzb).flatMap(f => f.segments.map(s => s.id)));
      for (const [id, bytes] of set.articles) news.articles.set(id, bytes);
      return add(tag, title, [{ media, name: `${title}.mkv` }], { nzb: set.nzb, archiveKind: 'scrambled-rar5' });
    },
    /** One episode, or a season pack when several: [{ season, episode, media, name? }] (name: the file's, without .mkv).
     *  opts { dead }: an episode's articles are missing; { deadEpisodes: [numbers] }: those of a pack's episodes are. */
    addSeries(tag, title, episodes, { dead = false, deadEpisodes = [] } = {}) {
      const two = n => String(n).padStart(2, '0');
      if (episodes.length === 1) return this.addMovie(tag, title, episodes[0].media, { dead });
      const files = episodes.map(e => ({ ...e, name: `${e.name ?? `${title}.S${two(e.season)}E${two(e.episode)}`}.mkv` }));
      post(idsOf(`${tag}-par2`));
      for (const f of files) if (!deadEpisodes.includes(f.episode)) post(idsOf(`${tag}-e${f.episode}`));
      const place = i => `${i}/${files.length + 1}`;
      return add(tag, title, files, { nzb: nzbXml(tag, [fileXml(`${crypto.createHash('md5').update(tag).digest('hex')}.par2`, idsOf(`${tag}-par2`), place(1)),
        ...files.map((f, i) => fileXml(f.name, idsOf(`${tag}-e${f.episode}`), place(i + 2)))]) });
    },
    /** Real archive files (tests/fixtures/archives) posted as `parts` [{ fixture, name }] in that order, each cut into
     *  three articles. opts { noEpisodeFile }: no file in it is the asked episode. */
    addArchive(tag, title, media, parts, { noEpisodeFile = false } = {}) {
      const files = parts.map(({ fixture: name, name: posted }, p) => {
        const data = fixture(name), size = Math.ceil(data.length / 3), ids = idsOf(`${tag}-p${p + 1}`);
        ids.forEach((id, i) => news.articles.set(id, data.subarray(i * size, (i + 1) * size)));
        return fileXml(posted, ids, `${p + 1}/${parts.length}`, size);
      });
      return add(tag, title, [{ media, name: `${title}.mkv` }], { nzb: nzbXml(tag, files), noEpisodeFile, archiveKind: /\.7z/.test(parts[0].name) ? '7z' : 'rar5' });
    },
    /** A film whose articles are all there and that the Reactor refuses for good, for `reason` (the contract's word).
     *  `said`: its words for it, which can repeat the release's name or the login. */
    addRefused(tag, title, reason = 'unsupported_archive', said) {
      const link = this.addMovie(tag, title, Buffer.from('unused'));
      Object.assign(sources.get(tag), { refused: reason, said });
      return link;
    },
    /** A film never ready in time: 504 `slow`, which is not its own fault. */
    addNeverReady(tag, title) {
      const link = this.addMovie(tag, title, Buffer.from('unused'));
      sources.get(tag).neverReady = true;
      return link;
    },
    /** A film whose stream gives no first byte: 'unavailable' (503), 'missing' (404, a bad Source) or 'drop'
     *  (the connection closes). setFirstByteFault(tag, null) makes it play. */
    addFirstByteFault(tag, title, media, fault) {
      const link = this.addMovie(tag, title, media);
      sources.get(tag).fault = fault;
      return link;
    },
    setFirstByteFault(tag, fault) { sources.get(tag).fault = fault; },
    /** A film whose stream breaks halfway through a player's first read, then before any byte on its next `drops - 1`. */
    addMidStreamDrops(tag, title, media, drops) {
      const link = this.addMovie(tag, title, media);
      sources.get(tag).drops = drops;
      return link;
    },
    /** The link of an NZB the indexer removed: 404. */
    addGone: tag => `${base}/${tag}.nzb`,
    /** The suite's indexer leaves article `number` of the file whose name ends in `file` out of its NZB of this Source;
     *  another indexer's copy of it stays whole. */
    leaveOut(tag, file, number) {
      const source = sources.get(tag);
      source.listed = source.nzb.replace(/<file .*?<\/file>/gs, f => !f.includes(`${file}&quot;`) ? f
        : f.replace(new RegExp(`<segment [^>]*number="${number}">[^<]*</segment>`), ''));
      if (source.listed === source.nzb) throw new Error(`no article ${number} of a file ${file} in ${tag}'s NZB`);
    },
    /** Every video of this Source sends half its bytes at once and the rest once the returned release() is called. */
    holdStreams(tag) {
      let release;
      sources.get(tag).held = new Promise(r => { release = r; });
      return () => { delete sources.get(tag).held; release(); };
    },
    /** NZB links whose tag starts with prefix wait ms before they answer (0: at once). */
    slowGrabs(prefix, ms) { if (ms > 0) slowGrabs.set(prefix, ms); else slowGrabs.delete(prefix); },
    /** This Source's NZB stops halfway through its body until the returned release() is called. */
    stallGrabs(tag) {
      let release;
      stalledGrabs.set(tag, new Promise(r => { release = r; }));
      return () => { stalledGrabs.delete(tag); release(); };
    },
    /** Sources whose tag starts with prefix take ms to prepare from the first ask, once their articles are found (0: at once). */
    slowPrepares(prefix, ms) { if (ms > 0) slowPrepares.set(prefix, ms); else slowPrepares.delete(prefix); },
    /** Whether a slow prepare of this Source is under way. */
    preparing: tag => [...held].some(job => job.tag === tag),
    /** The slow prepares under way of Sources whose tag starts with prefix are done now, as is every later one of theirs. */
    finishPrepares(prefix) {
      for (const tag of readyAt.keys()) if (tag.startsWith(prefix)) readyAt.set(tag, 0);
      for (const job of [...held]) if (job.tag.startsWith(prefix)) job.finish();
    },
    /** The Reactor refuses every config with these words (undefined: takes them again). */
    refuseConfigs(said) { configRefusal = said; },
    /** Every open notice stream gets this line: { type: 'hole' | 'big_hole', copy, missing, at, of }. */
    notice(n) { for (const res of noticed) res.write(`${JSON.stringify(n)}\n`); },
    /** The Reactor answers nothing (true), or does again (false). The NZB links stay served: they are the indexer's. */
    setDown(v) { down = v; if (v) server.closeAllConnections(); },
    /** Every NZB link answers this HTTP status (0: serves the NZB again). */
    setIndexerDown(status) { indexerDown = status; },
    /** How often the app handed this Source over to play. Its checks do not count, though each is a whole prepare. */
    handedFor: tag => handed.filter(t => t === tag).length,
    /** How often the Reactor was asked to prepare this Source, by a check or to play it, whatever came of it. */
    preparesFor: tag => prepares.filter(p => p.tag === tag).length,
    /** Nothing is prepared any more, as after its own store was emptied. */
    forgetPrepared: () => catalog.clear(),
    /** The NZBs it was given to prepare this Source, as they came. */
    nzbsFor: tag => given.get(tag) ?? [],
    close() { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
