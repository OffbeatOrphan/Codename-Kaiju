// Fake news server + synthetic Scrambled RAR sets. Loopback only.
// Serves made-up RAR5 first articles (yEnc) for BODY, counts reads and open
// connections. Shared by the Parity suites and the unit tests.
import net from 'node:net';
import { crc32 } from 'node:zlib';

const RAR5_SIGNATURE = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);

function vint(n) {
  const out = [];
  do { let b = n & 0x7f; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}

/**
 * First bytes of RAR5 volume `volume` (0-based): signature, main archive
 * header (volume flag; volume number field when volume > 0), then filler that
 * stands in for the file header and packed data.
 */
export function rar5FirstArticle(volume, fillerBytes = 300) {
  const archiveFlags = 0x01 | (volume > 0 ? 0x02 : 0);
  const body = [...vint(1), ...vint(0), ...vint(archiveFlags), ...(volume > 0 ? vint(volume) : [])];
  const header = Buffer.from([0, 0, 0, 0, ...vint(body.length), ...body]); // CRC32 not checked
  const filler = Buffer.alloc(fillerBytes);
  for (let i = 0; i < fillerBytes; i++) filler[i] = (volume * 31 + i * 7) & 0xff; // includes NUL, CR, LF, '='
  return Buffer.concat([RAR5_SIGNATURE, header, filler]);
}

/**
 * First bytes of RAR5 volume `volume` as a real Scrambled set has them: the
 * main archive header, then a stored file header for `name` (the video each
 * volume holds a piece of), then filler for its packed data. The health check
 * reads the file header; the volume number gives its place.
 */
export function rar5VideoFirstArticle(volume, name = 'synthetic.mkv', size = 9000000) {
  const plain = rar5FirstArticle(volume);
  const nameBytes = [...Buffer.from(name, 'utf8')];
  // Type 2 (file), header flags 0x02 (data area follows), data size, file flags 0,
  // unpacked size, attributes 0, compression info 0 (stored), host OS 0, name.
  const body = [...vint(2), ...vint(0x02), ...vint(750000), ...vint(0), ...vint(size), ...vint(0), ...vint(0), ...vint(0), ...vint(nameBytes.length), ...nameBytes];
  const fileHeader = Buffer.from([0, 0, 0, 0, ...vint(body.length), ...body]); // CRC32 not checked
  const mainEnd = plain.length - 300; // signature + main header; the rest is filler
  return Buffer.concat([plain.subarray(0, mainEnd), fileHeader, plain.subarray(mainEnd)]);
}

/** A RAR4 first article (old signature), for the "not RAR5" case. */
export function rar4FirstArticle() {
  return Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]), Buffer.alloc(100, 0x41)]);
}

/** yEnc-encode bytes into NNTP body lines (dot-stuffed). Supports single-part Buffer or multi-part `{ data, offset, fileSize, part, name }`. */
function yencLines(entry, fallbackName) {
  const isPart = !Buffer.isBuffer(entry) && entry && Buffer.isBuffer(entry.data);
  const data = isPart ? entry.data : entry;
  const offset = isPart ? entry.offset : 0;
  const fileSize = isPart ? entry.fileSize : data.length;
  const part = isPart ? (entry.part ?? 1) : 1;
  const name = isPart ? (entry.name ?? fallbackName) : fallbackName;
  const lines = [`=ybegin part=${part} line=128 size=${fileSize} name=${name}`, `=ypart begin=${offset + 1} end=${offset + data.length}`];
  let line = '';
  for (const byte of data) {
    const c = (byte + 42) & 0xff;
    if (c === 0x00 || c === 0x0a || c === 0x0d || c === 0x3d) line += '=' + String.fromCharCode((c + 64) & 0xff);
    else line += String.fromCharCode(c);
    if (line.length >= 128) { lines.push(line); line = ''; }
  }
  if (line) lines.push(line);
  const pcrc = isPart ? ` pcrc32=${crc32(data).toString(16).padStart(8, '0')}` : '';
  lines.push(`=yend size=${data.length} part=${part}${pcrc}`);
  return lines.map(l => (l.startsWith('.') ? '.' + l : l));
}

/** Deterministic shuffle (fixed seed), so a failing run is repeatable. */
export function shuffled(list, seed = 7) {
  const a = [...list];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const xmlEscape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * A Scrambled RAR set: `parts` RAR5 volumes named `<base>.<n>` with n from
 * `startAt`, volumes shuffled across the names. Every part has 3 segments
 * listed out of order (first article = segment number 1). Also an .nfo and a
 * .par2 that must stay untouched. `tag` goes in a source-tag meta so the fake
 * Backends know the Source; `head` = extra <meta> elements. Each first article
 * holds a stored video's file header, as a real set's do, so the Play-time
 * check passes the set (a clicked Source is always checked).
 * Returns { nzb, articles: Map<messageId, Buffer>, parts: [{ name, volume, firstId }] }.
 */
export function scrambledRarSet({ base, parts, startAt = 10, width = 2, seed = 7, tag = base, head = '', firstArticle = rar5VideoFirstArticle }) {
  const volumes = shuffled([...Array(parts).keys()], seed);
  const articles = new Map();
  const list = volumes.map((volume, i) => {
    const name = `${base}.${String(startAt + i).padStart(width, '0')}`;
    const firstId = `${tag}-v${volume}-s1@fake`;
    articles.set(firstId, firstArticle(volume));
    return { name, volume, firstId };
  });
  const file = (name, ids) => `<file poster="poster@fake" date="1700000000" subject="${xmlEscape(`[1/${parts + 2}] - "${name}" yEnc (1/${ids.length})`)}">` +
    `<groups><group>alt.binaries.synthetic</group></groups><segments>` +
    ids.map(([n, id]) => `<segment bytes="750000" number="${n}">${id}</segment>`).join('') + `</segments></file>`;
  const files = [
    file(`${base}.nfo`, [[1, `${tag}-nfo@fake`]]),
    ...list.map(p => file(p.name, [[3, `${tag}-v${p.volume}-s3@fake`], [1, p.firstId], [2, `${tag}-v${p.volume}-s2@fake`]])),
    file(`${base}.par2`, [[1, `${tag}-par2@fake`]]),
  ];
  const nzb = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">\n` +
    `<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><head><meta type="name">${xmlEscape(base)}</meta><meta type="source-tag">${xmlEscape(tag)}</meta>${head}</head>\n${files.join('\n')}\n</nzb>\n`;
  return { nzb, articles, parts: list };
}

/**
 * A captured Scrambled RAR set (`xml`: an NZB from tests/fixtures/nzbs, scrubbed by scrub.py there), made
 * servable for one scenario: its message ids get `tag` in front, so two scenarios never share an article; a
 * source-tag meta names it for the fake Backends; each number-named part gets a real RAR5 volume number (shuffled with
 * `seed`: the capture keeps no article) and a stored video's file header in its first article; every other article
 * is filler. Returns what scrambledRarSet returns: { nzb, articles, parts: [{ name, volume, firstId }] }.
 */
export function capturedScrambledSet(xml, { tag, seed = 7 }) {
  const nzb = xml
    .replace(/(<segment\b[^>]*>)([^<]+@fixture)(<\/segment>)/g, `$1${tag}-$2$3`)
    .replace(/(<nzb\b[^>]*>)/, `$1<head><meta type="source-tag">${xmlEscape(tag)}</meta></head>`);
  const files = [...nzb.matchAll(/<file\b[^>]*\bsubject="([^"]*)"[^>]*>([\s\S]*?)<\/file>/g)].map(m => {
    const subject = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const segs = [...m[2].matchAll(/<segment\b[^>]*\bnumber="(\d+)"[^>]*>([^<]+)<\/segment>/g)]
      .map(s => ({ n: Number(s[1]), id: s[2].trim() })).sort((a, b) => a.n - b.n);
    return { name: /"([^"]+)"/.exec(subject)?.[1] ?? subject, ids: segs.map(s => s.id) };
  });
  const numbered = files.filter(f => /^.+\.\d{2,3}$/.test(f.name));
  const volumes = shuffled([...numbered.keys()], seed);
  const articles = new Map();
  for (const f of files) for (const id of f.ids) articles.set(id, Buffer.alloc(200, 0x41));
  const parts = numbered.map((f, i) => {
    articles.set(f.ids[0], rar5VideoFirstArticle(volumes[i]));
    return { name: f.name, volume: volumes[i], firstId: f.ids[0] };
  });
  return { nzb, articles, parts };
}

/**
 * Start a fake news server and make it Codename: Kaiju's only health-check provider
 * (Parity harnesses). `config` is Codename: Kaiju's config accessor (for defaults).
 */
export async function useFakeNews(configData, config) {
  const news = await startFakeNntp();
  configData.healthChecks = { ...config.healthChecks, providers: [news.provider()] };
  return news;
}

/** An ask still waiting: not answered, and its connection not closed. */
export const isWaiting = ask => ask.answered === null && ask.closed === undefined;

/**
 * Start a fake news server. `articles`: Map<messageId, Buffer> (a missing id
 * answers 430). `delayMs` slows every BODY reply; `slow(prefix, ms)` slows every
 * reply for ids starting with prefix, or holds them (`Infinity`) until released. Records `reads` (message ids whose bodies
 * were asked for), `stats` (ids asked for with STAT), `asks` ({ id, kind, conn,
 * asked, answered, closed }: `kind` 'BODY' or 'STAT', `conn` the asking connection's index in `connections`, the rest
 * times in ms, per BODY or STAT; `closed`: when the asking
 * connection closed before the answer went out), `drops` ({ id, at } of BODY
 * asks answered by closing the connection, see `drop`), `connections`
 * ({ opened, closed, held, asked } per connection: `held`, its greeting held
 * back, see `hold`; `asked`, how many BODY or STAT asks it sent) and the
 * `peak` number of open connections, and `logins`: how many passwords were sent (AUTHINFO PASS).
 * Each event also has its place in the order the server saw them (`seq` below):
 * an ask's `seq`, `answeredSeq` and `closedSeq`, a drop's `seq`, a connection's `openedSeq` and `closedSeq`.
 */
export async function startFakeNntp({ articles = new Map(), delayMs = 0 } = {}) {
  const state = { reads: [], stats: [], asks: [], drops: [], connections: [], open: 0, peak: 0, logins: 0 };
  let refusingLogins = false; // see `refuseLogins`
  const nextLogins = []; // see `answerLogins`
  // The order the server saw its events in: every event's place (the `*Seq` fields, `seq`) comes from one count, so two
  // events in the same millisecond still have an order (`Date.now()` alone ties them).
  let seq = 0;
  const slowed = new Map(); // id prefix -> ms (Infinity: held, see `slow`)
  let held = []; // { id, reply } of asks held until their prefix is slowed less
  const dropped = new Map(); // id prefix -> BODY asks left to drop
  const bodies = new Map(); // id prefix -> { answers, left }: what its next BODY asks are answered with instead (see `body`)
  let toHold = 0; // connections left whose greeting is held back
  const sockets = new Set();
  const server = net.createServer(sock => {
    state.open++; state.peak = Math.max(state.peak, state.open);
    sockets.add(sock);
    const conn = { opened: Date.now(), openedSeq: ++seq, closed: undefined, held: toHold > 0, asked: 0 };
    const connIndex = state.connections.push(conn) - 1;
    let counted = true;
    const mine = []; // this connection's asks
    const gone = () => {
      if (counted) { counted = false; state.open--; conn.closed = Date.now(); conn.closedSeq = ++seq; }
      sockets.delete(sock);
      for (const a of mine) if (isWaiting(a)) { a.closed = Date.now(); a.closedSeq = ++seq; }
    };
    sock.on('end', gone); sock.on('close', gone); sock.on('error', () => {});
    // A news server stalled under load: the connection is open, its greeting never comes.
    if (conn.held) { toHold--; return; }
    sock.write('200 fake news ready\r\n');
    let buf = '';
    sock.on('data', d => {
      buf += d.toString('latin1');
      const lines = buf.split('\r\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (line.startsWith('QUIT')) { gone(); sock.end('205 bye\r\n'); }
        else if (line.startsWith('AUTHINFO USER')) sock.write('381 more\r\n');
        else if (line.startsWith('AUTHINFO PASS')) {
          state.logins++;
          const answer = nextLogins.length ? nextLogins.shift() : refusingLogins ? '481 Authentication failed' : '281 ok';
          if (answer === null) sock.destroy(); else sock.write(answer + '\r\n');
        }
        else if (line.startsWith('BODY') || line.startsWith('STAT')) {
          const id = line.slice(line.indexOf('<') + 1, line.lastIndexOf('>'));
          const isBody = line.startsWith('BODY');
          // A dropped connection, as a news server under load closes one mid-read.
          const drop = isBody ? [...dropped.keys()].find(prefix => id.startsWith(prefix)) : undefined;
          if (drop !== undefined) {
            const left = dropped.get(drop) - 1;
            if (left > 0) dropped.set(drop, left); else dropped.delete(drop);
            state.drops.push({ id, at: Date.now(), seq: ++seq });
            sock.destroy();
            return;
          }
          conn.asked++;
          if (isBody) state.reads.push(id); else state.stats.push(id);
          const ask = { id, kind: isBody ? 'BODY' : 'STAT', conn: connIndex, asked: Date.now(), seq: ++seq, answered: null };
          state.asks.push(ask);
          mine.push(ask);
          const reply = () => {
            ask.answered = Date.now();
            if (sock.destroyed) return;
            const [prefix, rule] = (isBody ? [...bodies].find(([p]) => id.startsWith(p)) : undefined) ?? [];
            const instead = rule?.answers.length > 1 ? rule.answers.shift() : rule?.answers[0];
            if (rule && --rule.left <= 0) bodies.delete(prefix);
            if (instead === 'no answer') { ask.answered = null; return; }
            ask.answeredSeq = ++seq;
            if (instead === 'no data') { sock.write(`222 0 <${id}>\r\n.\r\n`); return; }
            if (instead === 'cut') { sock.destroy(); return; }
            if (instead !== undefined) { sock.write(`${instead}\r\n`); return; }
            const data = articles.get(id);
            if (!data) { sock.write('430 no such article\r\n'); return; }
            if (!isBody) { sock.write(`223 0 <${id}>\r\n`); return; }
            sock.write(Buffer.from(`222 0 <${id}>\r\n` + yencLines(data, id).join('\r\n') + '\r\n.\r\n', 'latin1'));
          };
          const wait = Math.max(isBody ? delayMs : 0, ...[...slowed].filter(([prefix]) => id.startsWith(prefix)).map(([, ms]) => ms));
          if (wait === Infinity) held.push({ id, reply });
          else if (wait > 0) setTimeout(reply, wait); else reply();
        } else sock.write('500 what\r\n');
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    host: '127.0.0.1',
    port,
    state,
    /** Served articles; scenarios add their sets here. */
    articles,
    /**
     * Answer every BODY and STAT for ids starting with `prefix` after `ms` (0 = no extra wait). `Infinity` holds them
     * unanswered until the prefix is slowed less (`slow(prefix, 0)`), which answers the held ones at once: a test
     * orders the answers by events instead of a wait that a loaded machine can outrun.
     */
    slow(prefix, ms) {
      if (ms > 0) slowed.set(prefix, ms); else slowed.delete(prefix);
      if (ms === Infinity) return;
      const release = held.filter(h => h.id.startsWith(prefix));
      held = held.filter(h => !h.id.startsWith(prefix));
      for (const h of release) h.reply();
    },
    /** Answer every login's password with 481, as a provider refusing the account does (`false`: take any login again). */
    refuseLogins(on = true) { refusingLogins = on; },
    /** The next logins' answers to their password, in order (null: the connection is cut); later ones as before. */
    answerLogins(...answers) { nextLogins.push(...answers); },
    /** Hold back the greeting of the next `times` connections (0 = hold none): each stays open and silent until Codename: Kaiju closes it. */
    hold(times) { toHold = times; },
    /** Close the connection, unanswered, on the next `times` BODY asks for ids starting with `prefix` (0 = stop dropping). */
    drop(prefix, times = Infinity) { if (times > 0) dropped.set(prefix, times); else dropped.delete(prefix); },
    /**
     * Answer the next `times` BODY asks for ids starting with `prefix` (every one, by default) with `answer` instead:
     * a reply line such as '430 no such article' or '403 internal fault', 'no data' (222 and an empty body),
     * 'no answer' (none ever comes: a read that times out) or 'cut' (the connection is closed); undefined
     * serves them again. A list answers the asks in turn, its last answer every ask after. STAT still answers by
     * whether the article is there, as a news server whose index and spool disagree does. A count is a 430 that lasts
     * a moment: the asks after it are served.
     */
    body(prefix, answer, times = Infinity) {
      if (answer === undefined || !(times > 0)) bodies.delete(prefix);
      else bodies.set(prefix, { answers: [answer].flat(), left: times });
    },
    /**
     * A Codename: Kaiju health-check provider pointing at this server.
     * @param {string} [name]
     * @returns {import('../../../src/types.js').UsenetProvider}
     */
    provider(name = 'Fake News') {
      return { id: `fake-${port}`, name, host: '127.0.0.1', port, useTLS: false, username: 'kaiju', password: 'kaiju', enabled: true, type: 'pool' };
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(r => server.close(() => r()));
    },
  };
}
