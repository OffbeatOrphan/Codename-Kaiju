// Fake AltMount Backend for the Parity suite (contract: AltMount v0.4.0, replies in tests/fixtures/backends).
// POST /api/nzb/streams (multipart, nzb_url) + GET/HEAD /api/files/stream. Synthetic NZBs and media only.
// Contract: { name, requests[], addMovie(tag,title,media)->nzbUrl, submitsFor(tag), configure(configData) }.
import crypto from 'node:crypto';
import { serveBytes, serveHalfThenDrop, serveNothingThenDrop } from './serve-bytes.mjs';
import { fault } from './first-byte-fault.mjs';
import { nzbTag, rarVolumeCheck } from './fake-rar-rules.mjs';
import { scrambledRarSet } from './fake-nntp.mjs';

// A release name ending in one of these is filed by real AltMount v0.4.0 as a folder holding the file.
/**
 * What real AltMount v0.4.0 logged when it refused a Source. No text was kept for a bare
 * disc image, only that it failed.
 */
const ALTMOUNT_REFUSALS = {
  'compressed-7z': 'no valid files found in 7zip archive after filtering. Only uncompressed files are supported',
  'scrambled-rar4': 'all files failed validation',
  'disc-image': 'failed (no log text kept)',
};

/**
 * AltMount v0.4.0's Stremio episode matcher (`stremioEpisodeSelector.matches`, internal/api/nzb_stremio_handlers.go),
 * for a Source registered with `matchNames`: SxxEyy or NxNN, else a season token plus an episode token. It reads
 * `S0407` as season 40 (kipsilabs/altmount#1096).
 */
function altmountMatches(name, season, episode) {
  let explicit = false;
  for (const m of name.matchAll(/s0*(\d{1,2})((?:[ ._-]*e0*\d{1,3})+)/gi)) {
    explicit = true;
    if (Number(m[1]) === season && [...m[2].matchAll(/e0*(\d{1,3})/gi)].some(e => Number(e[1]) === episode)) return true;
  }
  for (const m of name.matchAll(/(?:^|[^0-9])0*(\d{1,2})x0*(\d{1,3})(?:[^0-9]|$)/gi)) {
    explicit = true;
    if (Number(m[1]) === season && Number(m[2]) === episode) return true;
  }
  if (explicit) return false;
  return [...name.matchAll(/\b(?:season|series|s)[ ._-]*0*(\d{1,2})/gi)].some(m => Number(m[1]) === season) &&
    [...name.matchAll(/\b(?:episode|ep|e)[ ._-]*0*(\d{1,3})/gi)].some(m => Number(m[1]) === episode);
}

const VIDEO_EXTS = ['.mkv', '.mp4', '.avi', '.m4v', '.ts', '.m2ts', '.wmv', '.webm', '.mov', '.mpg', '.mpeg'];

export const API_KEY = 'synthetic-altmount-key';
/** The login of an AltMount Codename: Kaiju owns: its queue routes take the JWT cookie of this login, not the API key. */
export const LOGIN = { username: 'codename-kaiju', password: 'synthetic-altmount-password' };
const JWT = 'synthetic-jwt';
const DOWNLOAD_KEY = crypto.createHash('sha256').update(API_KEY).digest('hex');

export async function createFakeAltmount(listen) {
  const sources = new Map(); // tag -> { tag, title, files[{season,episode,media,path}], queueId, submits, completed }
  const requests = [];
  const submitKinds = []; // 'file' | 'nzb_url' per submit
  const submitFields = []; // { season, episode } per submit (strings as received, or undefined)
  const submitted = []; // tag per accepted submit, in order
  let base = '';
  let down = false;
  let indexerDown = 0; // HTTP status the NZB link answers while the indexer is "down" (0 = serves the NZB)
  const grabs = []; // { tag, asked, answered, closed } per NZB link fetched: the indexer's side of a grab
  const slowGrabs = new Map(); // tag prefix -> ms every NZB link of it waits before answering
  const stalledGrabs = new Map(); // tag -> a promise: its NZB stops halfway through the body until it resolves
  const slowImports = new Map(); // tag prefix -> ms an import of it takes
  const readyAt = new Map(); // tag -> when its slow import is done (one queue item, whoever uploads it)
  let nextQueueId = 1; // real AltMount queue ids are integers
  const queue = new Map(); // queue id -> { id, nzb_path, status, giveUp }: an upload's entry, until it is deleted
  const uploadNames = []; // the name of every upload, without .nzb
  const refused = new Set(); // tags whose pieces the Distributor answers 430 (refusePieces)
  const uploads = new Map(); // tag -> uploaded NZB texts
  const volumeOf = new Map(); // first-article id -> real RAR5 volume, for Scrambled RAR sets
  let news = null; // fake news server (useNews): Sources then get NZBs Codename: Kaiju's health check can read
  let fixture = () => { throw new Error('useNews was given no archive fixtures'); };

  /**
   * With a fake news server: an NZB naming one file, 3 segments, its articles on
   * the news server unless `dead` (articles missing, as on a real provider).
   */
  const checkableNzb = (tag, fileName, { dead = false, articleBytes = 750000 } = {}) => {
    const ids = [1, 2, 3].map(n => `${tag}-s${n}@fake`);
    if (!dead) for (const id of ids) news.articles.set(id, Buffer.alloc(200, 0x41));
    const subject = `[1/1] - &quot;${fileName.replace(/&/g, '&amp;')}&quot; yEnc (1/3)`;
    return `<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><head><meta type="source-tag">${tag}</meta></head>\n` +
      `<file poster="poster@fake" date="1700000000" subject="${subject}"><groups><group>alt.binaries.synthetic</group></groups><segments>` +
      ids.map((id, i) => `<segment bytes="${articleBytes}" number="${i + 1}">${id}</segment>`).join('') + `</segments></file>\n</nzb>\n`;
  };

  /**
   * With a fake news server: a season pack of loose videos laid out like the
   * edge2020 pack captured (tests/fixtures/nzbs/season-pack-loose-edge2020.nzb):
   * an obfuscated par2 first, then one file per episode in episode order, 3
   * segments each. The articles of the episodes in `deadEpisodes` are missing.
   */
  const checkablePackNzb = (tag, files, { deadEpisodes = [] } = {}) => {
    const fileXml = (name, idBase, dead, i, total) => {
      const ids = [1, 2, 3].map(n => `${tag}-${idBase}-s${n}@fake`);
      if (!dead) for (const id of ids) news.articles.set(id, Buffer.alloc(200, 0x41));
      const subject = `[${i}/${total}] - &quot;${name.replace(/&/g, '&amp;')}&quot; yEnc (1/3)`;
      return `<file poster="poster@fake" date="1700000000" subject="${subject}"><groups><group>alt.binaries.synthetic</group></groups><segments>` +
        ids.map((id, n) => `<segment bytes="750000" number="${n + 1}">${id}</segment>`).join('') + `</segments></file>\n`;
    };
    const total = files.length + 1;
    return `<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><head><meta type="source-tag">${tag}</meta></head>\n` +
      fileXml(`${crypto.createHash('md5').update(tag).digest('hex')}.par2`, 'par2', false, 1, total) +
      files.map((f, i) => fileXml(f.path.split('/').pop(), `e${f.episode}`, deadEpisodes.includes(f.episode), i + 2, total)).join('') + `</nzb>\n`;
  };

  base = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const path = u.pathname;
    requests.push({ method: req.method, path, range: req.headers.range || null });
    const json = (status, x) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(x)); };

    if (path.endsWith('.nzb')) {
      const tag = path.slice(1, -4);
      const grab = { tag, asked: Date.now(), answered: null };
      // Another fake indexer fetching the NZB it serves as its own copy is not a grab of this link.
      if (!req.headers['x-fake-copy']) grabs.push(grab);
      res.on('finish', () => { grab.answered = Date.now(); });
      res.on('close', () => { if (grab.answered === null) grab.closed = Date.now(); });
      const wait = [...slowGrabs].find(([prefix]) => tag.startsWith(prefix))?.[1];
      if (wait) await new Promise(r => setTimeout(r, wait));
      // A link the indexer does not know (addGone) answers 404, as an indexer does for a removed NZB.
      if (!sources.has(tag)) { res.writeHead(404); res.end(); return; }
      if (indexerDown && !req.headers['x-fake-copy']) { res.writeHead(indexerDown, { 'Retry-After': '60' }); res.end('indexer unavailable'); return; }
      res.writeHead(200, { 'Content-Type': 'application/x-nzb' });
      const listed = req.headers['x-fake-copy'] ? undefined : sources.get(tag).listed;
      const nzb = listed ?? sources.get(tag).nzb ?? `<nzb><file subject="${tag}"/></nzb>`;
      const stalled = stalledGrabs.get(tag);
      if (stalled) { res.write(nzb.slice(0, nzb.length / 2)); await stalled; res.end(nzb.slice(nzb.length / 2)); return; }
      res.end(nzb);
      return;
    }

    // Unreachable Backend: drop every Backend connection (the NZB link stays served, it is the indexer's).
    if (down) { req.destroy(); return; }

    // The queue routes: cancel takes a job being processed only (202), delete any other.
    if (req.method === 'POST' && path === '/api/auth/login') {
      let sent = '';
      for await (const c of req) sent += c;
      const { username, password } = JSON.parse(sent);
      if (username !== LOGIN.username || password !== LOGIN.password) return json(401, { success: false });
      res.setHeader('Set-Cookie', `JWT=${JWT}; Path=/; HttpOnly`);
      return json(200, { success: true });
    }
    if (path === '/api/queue' || path.startsWith('/api/queue/')) {
      if (!(req.headers.cookie ?? '').includes(`JWT=${JWT}`)) return json(401, { success: false });
      if (req.method === 'GET' && path === '/api/queue') return json(200, { success: true, data: [...queue.values()].map(({ id, nzb_path, status }) => ({ id, nzb_path, status })) });
      const [, id, cancel] = /^\/api\/queue\/(\d+)(\/cancel)?$/.exec(path) ?? [];
      const item = queue.get(Number(id));
      if (!item) return json(404, { success: false });
      if (req.method === 'POST' && cancel) {
        if (item.status !== 'processing') return json(409, { success: false });
        item.giveUp();
        setTimeout(() => { if (item.status === 'processing') item.status = 'failed'; }, 50); // its worker stops a moment later
        return json(202, { success: true });
      }
      if (req.method === 'DELETE' && !cancel) {
        if (item.status === 'processing') return json(409, { success: false });
        queue.delete(item.id);
        res.writeHead(204); res.end();
        return;
      }
    }

    if (req.method === 'POST' && path === '/api/nzb/streams') {
      // Codename: Kaiju can go away mid-upload (a suite stops it with SIGKILL): an unanswered read must not end the suite.
      const chunks = [];
      try { for await (const c of req) chunks.push(c); } catch { return; }
      const body = Buffer.concat(chunks).toString('latin1');
      const field = name => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`).exec(body)?.[1];
      if (req.headers['x-api-key'] !== API_KEY) return json(401, { error: 'unauthorized' });
      // Accept a `file` upload or an `nzb_url`; record which one Codename: Kaiju used.
      const fileMatch = /name="file"; filename="[^"]*"\r\nContent-Type: [^\r]*\r\n\r\n([\s\S]*?)\r\n--/.exec(body);
      const nzbUrl = field('nzb_url');
      if (!fileMatch && !nzbUrl) return json(400, { error: 'No file provided' });
      const uploadName = /name="file"; filename="([^"]*)"/.exec(body)?.[1]?.replace(/\.nzb$/i, '');
      let tag;
      if (fileMatch) { tag = nzbTag(fileMatch[1]); submitKinds.push('file'); uploads.set(tag, [...(uploads.get(tag) ?? []), fileMatch[1]]); }
      else {
        const fetched = await fetch(nzbUrl).catch(() => null);
        if (!fetched?.ok) return json(400, { error: 'could not fetch NZB' });
        tag = new URL(nzbUrl).pathname.slice(1, -4); submitKinds.push('nzb_url');
      }
      const src = sources.get(tag);
      if (!src) return json(400, { error: 'unknown NZB' });
      // Episode selection, as AltMount does it: a pack needs season+episode, and the answer is that episode's file.
      const season = field('season'), episode = field('episode');
      submitFields.push({ season, episode, timeout: field('timeout') });
      let file = src.files[0];
      let noMatch = false;
      if (src.files.length > 1 && src.matchNames && fileMatch) {
        // Real AltMount picks the episode by the file names in the NZB it got (from the subjects).
        if (!season || !episode) return json(400, { error: 'Episode not specified' });
        let matched;
        for (const [, subject, body] of fileMatch[1].matchAll(/<file [^>]*subject="([^"]*)"[^>]*>([\s\S]*?)<\/file>/g)) {
          const name = /&quot;(.*?)&quot;/.exec(subject)?.[1] ?? '';
          const n = Number(/-e(\d+)-s1@fake/.exec(body)?.[1]);
          const f = src.files.find(x => x.episode === n);
          if (f && altmountMatches(name, Number(season), Number(episode))) { matched = f; f.path = `/tv/${src.title}/${name}`; break; }
        }
        noMatch = !matched;
        file = matched ?? src.files[0];
      } else if (src.files.length > 1) {
        if (!season || !episode) return json(400, { error: 'Episode not specified' });
        file = src.files.find(f => String(f.season) === season && String(f.episode) === episode);
        if (!file) return json(400, { error: 'Episode not found in NZB' });
      } else if (season && episode && src.files[0].season != null && (String(file.season) !== season || String(file.episode) !== episode)) {
        return json(400, { error: 'Episode not found in NZB' });
      }
      src.submits++;
      submitted.push(tag);
      uploadNames.push(uploadName);
      // One queue item for every upload of the Source: reused once completed.
      const reused = queue.get(src.queueId);
      const item = reused?.status === 'completed' || reused?.status === 'processing' ? reused : { id: src.queueId, nzb_path: `/config/.nzbs/${uploadName}.nzb`, status: 'processing' };
      if (item !== reused) {
        item.ended = new Promise(resolve => { item.giveUp = () => resolve(true); item.finish = () => resolve(false); });
        queue.set(item.id, item);
      }
      const answer = (status, x) => { item.status = status === 200 ? 'completed' : status === 408 ? 'processing' : 'failed'; return json(status, x); };
      const failed = { error: 'NZB processing failed' };
      if (refused.has(tag)) return answer(500, failed);
      // Real AltMount v0.4.0 (as captured): an upload named like a video file is filed as a FOLDER with that name
      // holding the file of the same name. The reply offers the folder, which answers 400 "Cannot stream directory".
      let offered = file.path;
      if (src.files.length === 1 && uploadName && VIDEO_EXTS.some(e => uploadName.toLowerCase().endsWith(e))) {
        offered = `/complete/codename-kaiju/${uploadName}`;
        file.folder = offered;
        file.path = `${offered}/${uploadName}`;
      }
      // AltMount v0.4.0 RAR volume rules: a failed queue item, answered like any other.
      if (fileMatch && rarVolumeCheck(fileMatch[1], volumeOf)) return answer(500, { error: 'NZB processing failed' });
      // Articles gone from the news server: real AltMount's import probe fails the queue item
      // ("fast-fail segment check failed"), answered like any failed item.
      if (news && fileMatch && [...fileMatch[1].matchAll(/<segment\b[^>]*>([^<]+)<\/segment>/g)].some(m => !news.articles.has(m[1]))) {
        return answer(500, { error: 'NZB processing failed' });
      }
      // Scripted answer (status + body) for a Source, to exercise AltMount's other error answers.
      if (src.scripted) return answer(src.scripted.status, src.scripted.body);
      // Failed queue item: pinned handler answers 500 "NZB processing failed" (not 400/422).
      // A refused Source (addRefused) fails the same way; the reason is only in AltMount's log.
      if (src.rejected || src.refused) return answer(500, { error: 'NZB processing failed' });
      // Not ready in time: AltMount answers 408 with the queue ID; the queued work is NOT cancelled.
      if (src.neverReady) { await new Promise(r => setTimeout(r, 300)); return answer(408, { error: 'Timeout waiting for stream', details: src.queueId }); }
      // A slow import (slowImports): AltMount answers once the import is done, or 408 at the upload's own timeout
      // (the queued work goes on). Every upload of the Source waits for the same import.
      const importMs = [...slowImports].find(([prefix]) => tag.startsWith(prefix))?.[1];
      if (importMs && !src.completed) {
        if (!readyAt.has(tag)) readyAt.set(tag, Date.now() + importMs);
        const waitMs = readyAt.get(tag) - Date.now();
        const limitMs = Number(field('timeout')) * 1000;
        const late = limitMs > 0 && waitMs > limitMs;
        let timer;
        const gaveUp = waitMs > 0 && await Promise.race([new Promise(r => { timer = setTimeout(r, late ? limitMs : waitMs); }), item.ended]);
        clearTimeout(timer);
        if (gaveUp) { readyAt.delete(tag); return answer(500, failed); }
        if (late && gaveUp === undefined) return answer(408, { error: 'Timeout waiting for stream', details: src.queueId });
      }
      const cached = src.completed && reused !== undefined;
      src.completed = true;
      // No file of the pack matched (matchNames, or addArchive's noEpisodeFile): AltMount logs "No media file in
      // Stremio release matched the requested episode" and answers the completed item with no stream.
      if (noMatch || src.noEpisodeFile) return answer(200, { streams: [], _queue_item_id: src.queueId, _queue_status: 'completed', _cached: cached });
      // Pinned v0.4.0 StremioStreamsResponse: the queue fields sit next to `streams`.
      return answer(200, {
        streams: [offered, ...(src.beside ?? []).map(f => f.path)].sort().map(p => ({
          url: `${base}/api/files/stream?path=${encodeURIComponent(p)}&download_key=${DOWNLOAD_KEY}`,
          title: src.title, name: 'AltMount',
        })),
        _queue_item_id: src.queueId, _queue_status: src.queueStatus ?? (cached ? 'completed' : 'streamable'), _cached: cached,
      });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && path === '/api/files/stream') {
      if (u.searchParams.get('download_key') !== DOWNLOAD_KEY) { res.writeHead(401); res.end(); return; }
      const asked = u.searchParams.get('path');
      const done = [...sources.values()].filter(s => s.completed);
      if (done.some(s => s.files.some(f => f.folder && f.folder === asked))) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Cannot stream directory.'); return; }
      const filesOf = s => [...s.files, ...(s.beside ?? [])];
      const owner = done.find(s => filesOf(s).some(f => f.path === asked));
      const file = owner && filesOf(owner).find(f => f.path === asked);
      if (file && owner.fault) { fault(owner.fault, res, req); return; }
      // A stream that breaks mid-play (addMidStreamDrops): not the first-byte probe (bytes=0-0), which it answers.
      if (file && owner.midStreamDrops > 0 && req.method === 'GET' && req.headers.range !== 'bytes=0-0') {
        owner.midStreamDrops--;
        (owner.midStreamBroke ? serveNothingThenDrop : serveHalfThenDrop)(req, res, file.media);
        owner.midStreamBroke = true;
        return;
      }
      // A video still being sent (holdStreams): half its bytes at once, the rest once released, as a player that reads
      // the video as it plays keeps its request open. Not the first-byte probe (bytes=0-0), which it answers.
      if (file && owner.held && req.method === 'GET' && req.headers.range !== 'bytes=0-0') {
        const half = Math.ceil(file.media.length / 2);
        res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': file.media.length });
        res.write(file.media.subarray(0, half));
        owner.held.then(() => res.end(file.media.subarray(half)));
        return;
      }
      if (file) { serveBytes(req, res, file.media); return; }
    }
    res.writeHead(404); res.end();
  });

  return {
    name: 'altmount',
    requests,
    submitKinds,
    submitFields,
    /** Register a movie Source the fake will accept. Returns its NZB link. opts { file }: its video file's name, in
     *  the NZB and as AltMount files it (default: the release name in the NZB, the tag in AltMount). */
    addMovie(tag, title, media, opts = {}) {
      sources.set(tag, { tag, title, files: [{ media, path: `/movies/${title}/${opts.file ?? `${tag}.mkv`}` }], queueId: nextQueueId++, submits: 0, completed: false });
      if (news) sources.get(tag).nzb = checkableNzb(tag, opts.file ?? `${title}.mkv`, opts);
      return `${base}/${tag}.nzb`;
    },
    /** Register a movie Source with a second video beside the film (`file`, `besideFile`: their names). As real AltMount
     *  v0.4.0 does (`listStremioMediaFiles`), the reply offers both, sorted by name. */
    addMovieBeside(tag, title, media, file, besideFile, besideMedia) {
      // A film's size by the NZB's count: real AltMount drops a file named as a sample up to 200 MiB.
      const nzb = this.addMovie(tag, title, media, { file, articleBytes: 1_000_000_000 });
      sources.get(tag).beside = [{ media: besideMedia, path: `/movies/${title}/${besideFile}` }];
      return nzb;
    },
    /**
     * Register a TV Source: one episode, or a season pack when several. episodes: [{season, episode, media, name?}]
     * (name: the file's name without .mkv, as a daily show's pack names its files by aired date; default <title>.SxxEyy).
     * With a news server, opts { dead: true } leaves an episode's articles missing, and a pack's NZB names each
     * episode file, opts { deadEpisodes: [episode numbers] } leaving those episodes' articles missing. opts
     * { matchNames: true }: a pack's episode is picked as real AltMount v0.4.0 picks it, by the names in the uploaded NZB.
     */
    addSeries(tag, title, episodes, opts = {}) {
      const files = episodes.map(e => ({ ...e, path: `/tv/${title}/${e.name ?? `${title}.S${String(e.season).padStart(2, '0')}E${String(e.episode).padStart(2, '0')}`}.mkv` }));
      sources.set(tag, { tag, title, files, queueId: nextQueueId++, submits: 0, completed: false, matchNames: opts.matchNames === true });
      if (news) sources.get(tag).nzb = files.length > 1 ? checkablePackNzb(tag, files, opts) : checkableNzb(tag, `${title}.mkv`, opts);
      return `${base}/${tag}.nzb`;
    },
    /**
     * Register a Scrambled RAR set Source (set from scrambledRarSet, built with
     * tag = this tag). The fake applies AltMount v0.4.0's RAR volume rules to
     * the uploaded NZB, so it plays only when the parts are named in real order.
     */
    addScrambled(tag, title, media, set) {
      const nzb = this.addMovie(tag, title, media);
      sources.get(tag).nzb = set.nzb;
      for (const p of set.parts) volumeOf.set(p.firstId, p.volume);
      // With a news server the parts' later articles and the .nfo and .par2 are there too (the scenario
      // posts the first ones), so the play-time check can sample them and AltMount's probe finds them.
      if (news) {
        for (const p of set.parts) for (const n of [2, 3]) news.articles.set(`${tag}-v${p.volume}-s${n}@fake`, Buffer.alloc(200, 0x41));
        for (const id of [`${tag}-nfo@fake`, `${tag}-par2@fake`]) news.articles.set(id, Buffer.alloc(200, 0x41));
      }
      return nzb;
    },
    /**
     * Register a stored 7z set Source: a real stored 7z split in volumes (tests/fixtures/archives,
     * stored-split.7z.001 to .004, from make.sh), posted as `<title>.7z.001` ... in volume order, each
     * part's real bytes cut into three articles (a 7z keeps its header at the end), every article on
     * the news server. Real AltMount v0.4.0 streams a stored 7z (as in a real run), so it plays; a
     * compressed one is refused (addRefused).
     */
    addSevenZip(tag, title, media) {
      return this.addArchive(tag, title, media, [1, 2, 3, 4].map(n => ({ fixture: `stored-split.7z.00${n}`, name: `${title}.7z.00${n}` })));
    },
    /**
     * Register a Source of real archive files (tests/fixtures/archives), posted as `parts` [{ fixture, name }] in that
     * order, each part's bytes cut into three articles, every article on the news server. opts { noEpisodeFile: true }:
     * AltMount imports it and its matcher finds no file for the asked episode, so it answers with no stream, as real
     * AltMount v0.4.0 does.
     */
    addArchive(tag, title, media, parts, opts = {}) {
      if (!news) throw new Error('an archive Source needs the news server (useNews)');
      const nzb = this.addMovie(tag, title, media);
      const files = parts.map(({ fixture: name, name: posted }, p) => {
        const data = fixture(name);
        const size = Math.ceil(data.length / 3);
        const segs = [0, 1, 2].map(i => ({ id: `${tag}-p${p + 1}-s${i + 1}@fake`, bytes: data.subarray(i * size, (i + 1) * size) }));
        for (const s of segs) news.articles.set(s.id, s.bytes);
        const subject = `[${p + 1}/${parts.length}] - &quot;${posted.replace(/&/g, '&amp;')}&quot; yEnc (1/3)`;
        return `<file poster="poster@fake" date="1700000000" subject="${subject}"><groups><group>alt.binaries.synthetic</group></groups><segments>` +
          segs.map((s, i) => `<segment bytes="${s.bytes.length}" number="${i + 1}">${s.id}</segment>`).join('') + `</segments></file>\n`;
      });
      sources.get(tag).nzb = `<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><head><meta type="source-tag">${tag}</meta></head>\n` +
        files.join('') + `</nzb>\n`;
      sources.get(tag).noEpisodeFile = opts.noEpisodeFile === true;
      return nzb;
    },
    /** The suite's indexer leaves article `number` of the file whose name ends in `file` out of its NZB of this Source;
     *  another indexer's copy of it stays whole. */
    leaveOut(tag, file, number) {
      const source = sources.get(tag);
      source.listed = source.nzb.replace(/<file .*?<\/file>/gs, f => !f.includes(`${file}&quot;`) ? f
        : f.replace(new RegExp(`<segment [^>]*number="${number}">[^<]*</segment>`), ''));
      if (source.listed === source.nzb) throw new Error(`no article ${number} of a file ${file} in ${tag}'s NZB`);
    },
    /** Why real AltMount v0.4.0 would fail this NZB's RAR set, or null if it would accept it. */
    rarVolumeCheck(nzbText) { return rarVolumeCheck(nzbText, volumeOf); },
    /** The NZB texts Codename: Kaiju uploaded for a Source, in order. */
    uploadedNzbs(tag) { return uploads.get(tag) ?? []; },
    /** Register a Source whose queue item fails. */
    addRejected(tag, title) {
      // With a news server its articles are all there: it passes Codename: Kaiju's health check and AltMount still fails it.
      const nzb = this.addMovie(tag, title, Buffer.from('unused'));
      sources.get(tag).rejected = true;
      return nzb;
    },
    /**
     * Register a Source real AltMount v0.4.0 refuses: its queue
     * item fails. `kind`: 'compressed-7z', 'scrambled-rar4' or 'disc-image'.
     * `refusal(tag)` gives the reason AltMount logs.
     */
    addRefused(tag, title, kind) {
      if (!(kind in ALTMOUNT_REFUSALS)) throw new Error(`unknown refusal ${kind}`);
      const nzb = this.addMovie(tag, title, Buffer.from('unused'));
      sources.get(tag).refused = kind;
      if (news && kind === 'scrambled-rar4') {
        // Its RAR parts as posted: a real stored RAR4 set (tests/fixtures/archives) number-named out of
        // volume order, every article on the news server.
        const rar4 = ['rar4-stored.rar', 'rar4-stored.r00', 'rar4-stored.r01', 'rar4-stored.r02'];
        const set = scrambledRarSet({ base: `${tag}-rar4`, parts: 4, startAt: 10, tag, firstArticle: v => fixture(rar4[v]) });
        for (const [id, bytes] of set.articles) news.articles.set(id, bytes);
        for (const p of set.parts) for (const n of [2, 3]) news.articles.set(`${tag}-v${p.volume}-s${n}@fake`, Buffer.alloc(200, 0x41));
        sources.get(tag).nzb = set.nzb;
      } else if (news && kind === 'disc-image') {
        sources.get(tag).nzb = checkableNzb(tag, `${title}.iso`);
      } else if (news) {
        throw new Error(`no NZB for a ${kind} Source with a news server yet`);
      }
      return nzb;
    },
    refusal(tag) { return ALTMOUNT_REFUSALS[sources.get(tag)?.refused] ?? null; },
    /** Register a Source that never becomes ready (408 after a short wait). */
    addNeverReady(tag, title) {
      const nzb = this.addMovie(tag, title, Buffer.from('unused'));
      sources.get(tag).neverReady = true;
      return nzb;
    },
    /** Register a Source AltMount answers with a fixed status and JSON body. */
    addScripted(tag, title, status, body) {
      const nzb = this.addMovie(tag, title, Buffer.from('unused'));
      sources.get(tag).scripted = { status, body };
      return nzb;
    },
    /** Register a Source whose 200 answer reports a queue status that is not ready (e.g. 'queued'). */
    addNotReady(tag, title, queueStatus) {
      const nzb = this.addMovie(tag, title, Buffer.from('unused'));
      sources.get(tag).queueStatus = queueStatus;
      return nzb;
    },
    /**
     * Register a movie Source whose file the Backend cannot serve at the first byte:
     * mode 'bad-request' (400), 'drop' (connection dropped) or 'not-found' (404).
     * setFirstByteFault(tag, null) makes the file readable again.
     */
    addFirstByteFault(tag, title, media, mode) {
      const nzb = this.addMovie(tag, title, media);
      sources.get(tag).fault = mode;
      return nzb;
    },
    setFirstByteFault(tag, mode) { sources.get(tag).fault = mode; },
    /** Register a movie Source whose stream breaks halfway through its first read, then breaks before any byte on its
     *  next `drops - 1` reads (a player's read or Codename: Kaiju's reconnect: no film comes through, so each counts
     *  toward the reconnect limit), then serves the rest. */
    addMidStreamDrops(tag, title, media, drops) {
      const nzb = this.addMovie(tag, title, media);
      sources.get(tag).midStreamDrops = drops;
      return nzb;
    },
    /** Hold every video of this Source being sent: half its bytes go at once and the rest wait for the returned
     *  release(), so its play stays open as long as a test likes. */
    holdStreams(tag) {
      let release;
      sources.get(tag).held = new Promise(r => { release = r; });
      return () => { delete sources.get(tag).held; release(); };
    },
    /** The NZB link of a Source the indexer says is gone: every grab of it answers 404. */
    addGone(tag) { return `${base}/${tag}.nzb`; },
    /** Every NZB link fetched, in order: { tag, asked, answered, closed } (ms; answered null while it waits; closed
     *  when the grab hung up before its answer). */
    grabs,
    /** Make every NZB link whose tag starts with prefix wait ms before answering (0 = answer at once). */
    slowGrabs(prefix, ms) { if (ms > 0) slowGrabs.set(prefix, ms); else slowGrabs.delete(prefix); },
    /** Stall this Source's NZB: every grab gets the headers and half the body, and the rest only once the
     *  returned release() is called. */
    stallGrabs(tag) {
      let release;
      stalledGrabs.set(tag, new Promise(r => { release = r; }));
      return () => { stalledGrabs.delete(tag); release(); };
    },
    /** Make the import of every Source whose tag starts with prefix take ms from its first upload (0 = at once). */
    slowImports(prefix, ms) { if (ms > 0) slowImports.set(prefix, ms); else slowImports.delete(prefix); },
    /**
     * Give every Source registered from now on an NZB Codename: Kaiju's health check can
     * read, its articles on this fake news server (startFakeNntp). addMovie and
     * addSeries take { dead: true } for a Source whose articles are missing.
     * archiveFixture(name): the bytes of a real archive from tests/fixtures/archives.
     */
    useNews(server, { archiveFixture } = {}) { news = server; if (archiveFixture) fixture = archiveFixture; },
    /** The Distributor refuses this Source's pieces (or no longer does): its import fails at once, under way or new. */
    refusePieces(tag, on = true) {
      if (!on) { refused.delete(tag); return; }
      refused.add(tag);
      this.giveUp(tag);
    },
    /** A slow import of this Source under way ends now: failed (giveUp), or done (finishImport). */
    giveUp(tag) { if (this.queued(tag) === 'processing') queue.get(sources.get(tag).queueId).giveUp(); },
    finishImport(tag) { queue.get(sources.get(tag).queueId).finish(); },
    /** The Source's entry in AltMount's queue, if any: 'processing', 'completed' or 'failed'. */
    queued(tag) { return queue.get(sources.get(tag)?.queueId)?.status; },
    /** Tags of the Sources Codename: Kaiju submitted, in submit order, and the names they were uploaded under. */
    submitted,
    uploadNames,
    /** Make the Backend unreachable (true) or reachable again (false). */
    setDown(v) { down = v; },
    /** Make the indexer answer this HTTP status for every NZB link (0 = serve the NZB again). */
    setIndexerDown(status) { indexerDown = status; },
    submitsFor(tag) { return sources.get(tag)?.submits ?? 0; },
    /** Codename: Kaiju settings that point the AltMount Backend at this fake. */
    configure(configData) {
      Object.assign(configData, {
        altmountUrl: base, altmountApiKey: API_KEY, altmountCategory: 'codename-kaiju',
      });
      // The prepare cap is env only, a tuning number: it works only where the dev switch is on.
      process.env.ALTMOUNT_PREPARE_TIMEOUT = '20';
    },
  };
}
