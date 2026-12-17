// A stand-in for the Distributor's Go program, and the harness a test drives it by. The program is a child of the Codename:
// Kaiju under test: it speaks the real one's flags, `ready` on stdout, log lines on stderr, the end at the close of stdin
// and the HTTP API on its unix socket (distributor/internal/api/api.go). Over a second socket it tells the harness each
// thing that happens and does what it says, so a test waits on real events and never sleeps. It opens no NNTP door.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const PROGRAM = `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');

const argv = process.argv.slice(2);
function flag(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : '';
}
const socketPath = flag('-socket');
const ctrlPath = process.env.STANDIN_CTRL_SOCK;

const ctrl = net.createConnection(ctrlPath);
function send(msg) {
  if (!ctrl.destroyed) ctrl.write(JSON.stringify(msg) + '\\n');
}

let noticeRes = null;
const activeChecks = new Map();
let nextReqId = 1;
const pendingReplies = new Map();

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url || '/';
  const method = req.method || 'GET';

  if (method === 'GET' && url === '/v1/notices') {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.flushHeaders();
    noticeRes = res;
    if (process.env.STANDIN_NO_NOTICES) { res.end(); }
    res.on('close', () => {
      if (noticeRes === res) noticeRes = null;
      send({ kind: 'notices_closed' });
    });
    send({ kind: 'notices_open' });
    return;
  }

  const raw = await readBody(req);
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch {}

  if (method === 'POST' && url === '/v1/copies' && !(json && json.restore)) {
    const reqId = String(nextReqId++);
    activeChecks.set(reqId, res);
    res.on('close', () => {
      if (!res.writableEnded && activeChecks.delete(reqId)) {
        send({ kind: 'check_closed', reqId, copyId: json && json.id });
      }
    });
    send({ kind: 'check_request', reqId, json });
    return;
  }

  const reqId = String(nextReqId++);
  pendingReplies.set(reqId, res);
  send({ kind: 'http_request', reqId, method, url, json });
});

let buf = '';
ctrl.on('data', chunk => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line) continue;
    handleCmd(JSON.parse(line));
  }
});

function handleCmd(cmd) {
  if (cmd.cmd === 'reply') {
    const res = pendingReplies.get(cmd.reqId);
    pendingReplies.delete(cmd.reqId);
    if (!res || res.destroyed) return;
    const status = cmd.status ?? 204;
    if (cmd.body !== undefined) {
      const payload = typeof cmd.body === 'string' ? cmd.body : JSON.stringify(cmd.body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    } else {
      res.writeHead(status);
      res.end();
    }
    return;
  }
  if (cmd.cmd === 'check_head') {
    const res = activeChecks.get(cmd.reqId);
    if (!res || res.destroyed) return;
    res.writeHead(cmd.status ?? 200, { 'Content-Type': 'application/x-ndjson' });
    res.flushHeaders();
    if (cmd.body !== undefined) {
      res.end(typeof cmd.body === 'string' ? cmd.body : JSON.stringify(cmd.body));
      activeChecks.delete(cmd.reqId);
    }
    return;
  }
  if (cmd.cmd === 'check_write') {
    const res = activeChecks.get(cmd.reqId);
    if (!res || res.destroyed) return;
    res.write(cmd.chunk);
    return;
  }
  if (cmd.cmd === 'check_end') {
    const res = activeChecks.get(cmd.reqId);
    activeChecks.delete(cmd.reqId);
    if (!res || res.destroyed) return;
    res.end(cmd.chunk || '');
    return;
  }
  if (cmd.cmd === 'notice_write') {
    if (noticeRes && !noticeRes.destroyed) noticeRes.write(cmd.chunk);
    return;
  }
  if (cmd.cmd === 'stderr') {
    process.stderr.write(cmd.text);
    return;
  }
  if (cmd.cmd === 'crash') {
    process.exit(cmd.code ?? 1);
    return;
  }
}

server.listen(socketPath, () => {
  send({ kind: 'started', pid: process.pid, argv, socketPath });
  if (process.env.STANDIN_NEVER_READY) return;
  // Split "ready\\n" across two writes to prove stdout line buffering works.
  process.stdout.write('rea');
  setImmediate(() => process.stdout.write('dy\\n'));
});

process.stdin.resume();
process.stdin.on('end', () => {
  send({ kind: 'stdin_closed', pid: process.pid });
  server.close(() => {
    ctrl.end(() => process.exit(0));
  });
});
`;

/** @typedef {{ kind: string, [key: string]: any }} Message what a child said, `kind` first; `json`: what it was sent */
/** @typedef {{ msg: Message, send: (cmd: Record<string, unknown>) => void, gone: Promise<void> }} Heard a message, and its child */

export class FakeDistributor {
  /** Answers given by themselves, by 'METHOD /path': `{ status, body }`. The calls are heard all the same. Every other
   *  call waits for `reply`. @type {Map<string, { status: number, body?: unknown }>} */
  replies = new Map([
    ['PUT /v1/config', { status: 200, body: { altmount_connections: 12 } }],
    ['POST /v1/copies', { status: 204 }], // a copy restored: a check is heard as `check_request`
  ]);
  /** Everything heard, in order. @type {Message[]} */
  heard = [];
  /** @type {Heard[]} */ #queue = [];
  /** @type {{ wanted: (m: Message) => boolean, resolve: (h: Heard) => void }[]} */ #waiting = [];
  /** @type {net.Socket[]} */ #children = [];
  #server = net.createServer(socket => this.#child(socket));

  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir;
    this.binPath = path.join(dir, 'kaiju-distributor');
    /** What Codename: Kaiju's environment needs to run it. */
    this.env = { KAIJU_DISTRIBUTOR_BIN: this.binPath, STANDIN_CTRL_SOCK: path.join(dir, 'ctrl.sock') };
  }

  static async create() {
    const fake = new FakeDistributor(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-distributor-')));
    fs.writeFileSync(fake.binPath, PROGRAM, { mode: 0o755 });
    await new Promise(r => fake.#server.listen(fake.env.STANDIN_CTRL_SOCK, () => r(undefined)));
    return fake;
  }

  /** @param {net.Socket} socket */
  #child(socket) {
    this.#children.push(socket);
    socket.on('error', () => {});
    /** @type {Promise<void>} */
    const gone = new Promise(r => socket.once('close', () => r()));
    const send = (/** @type {Record<string, unknown>} */ cmd) => { if (!socket.destroyed) socket.write(JSON.stringify(cmd) + '\n'); };
    let buf = '';
    socket.on('data', chunk => {
      const lines = (buf + chunk.toString('utf8')).split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) this.#hear({ msg: JSON.parse(line), send, gone });
    });
  }

  /** @param {Heard} h */
  #hear(h) {
    this.heard.push(h.msg);
    const answer = h.msg.kind === 'http_request' && this.replies.get(`${h.msg.method} ${h.msg.url}`);
    if (answer) h.send({ cmd: 'reply', reqId: h.msg.reqId, ...answer });
    const i = this.#waiting.findIndex(w => w.wanted(h.msg));
    if (i >= 0) this.#waiting.splice(i, 1)[0].resolve(h); else this.#queue.push(h);
  }

  /** The next message of this kind, one heard before included, each given once.
   *  @param {string} kind @param {(m: Message) => boolean} [extra] @returns {Promise<Heard>} */
  waitFor(kind, extra = () => true) {
    const wanted = (/** @type {Message} */ m) => m.kind === kind && extra(m);
    const i = this.#queue.findIndex(h => wanted(h.msg));
    if (i >= 0) return Promise.resolve(this.#queue.splice(i, 1)[0]);
    return new Promise(resolve => { this.#waiting.push({ wanted, resolve }); });
  }

  /** The next call of this kind. @param {string} method @param {string} url */
  call(method, url) {
    return this.waitFor('http_request', m => m.method === method && m.url === url);
  }

  /** The next check of this copy. @param {string} id */
  check(id) {
    return this.waitFor('check_request', m => m.json.id === id);
  }

  async close() {
    for (const c of this.#children) c.destroy();
    await new Promise(r => this.#server.close(r));
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
