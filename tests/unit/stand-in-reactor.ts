// A stand-in Yamata Reactor for unit tests: its control socket (distributor/CONTRACT.md), a catalog that makes a
// second prepare of one key a library hit, and a note of every call. No Usenet, no program.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export interface PrepareAsked { jobId: string; key: string; release: { title: string; indexer?: string }; lane: string; episodes?: number }
export interface Prepared { fileId: string; name: string; durationSec: number | null; archiveKind: string }
export type PrepareAnswer = Partial<Prepared> | { status: number; body: Record<string, unknown> } | 'never';

const refusal = (reason: string, more: Record<string, unknown> = {}) =>
  ({ error: `refused: ${reason}`, isBadSource: false, sourceOnly: false, episodeOnly: false, reason, ...more });
/** A refusal the Source itself is at fault for. */
export const badSource = (reason: string, more: Record<string, unknown> = {}): PrepareAnswer =>
  ({ status: 422, body: refusal(reason, { isBadSource: true, ...more }) });

export async function standInReactor(answer: (asked: PrepareAsked) => PrepareAnswer | Promise<PrepareAnswer> = () => ({})) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reactor-'));
  const socketPath = path.join(dir, 'control.sock');
  const catalog = new Map<string, Record<string, unknown>>();
  const prepares: (PrepareAsked & { libraryHit: boolean })[] = [];
  const cancelled: string[] = [];
  const clears: string[] = [];
  const open = new Set<http.ServerResponse>();
  const login = { answer: { ok: true } as Record<string, unknown>, asked: [] as Record<string, unknown>[] };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      if (url.pathname === '/v1/prepare') {
        const known = catalog.get(body.key);
        prepares.push({ ...body, libraryHit: known !== undefined });
        if (known) return json(200, { ...known, libraryHit: true, timings: { parseMs: 0, gateMs: 0, archiveMs: 0, durationMs: 0, totalMs: 0 } });
        const said = await answer(body);
        if (said === 'never') return;
        if ('status' in said) return json(said.status, said.body);
        const made = {
          fileId: `f-${body.key.slice(0, 12)}`, key: body.key, name: `${body.release.title}.mkv`, size: 1000, mime: 'video/x-matroska',
          durationSec: null, archiveKind: 'plain', libraryHit: false, timings: { parseMs: 1, gateMs: 20, archiveMs: 30, durationMs: 4, totalMs: 55 }, ...said,
        };
        catalog.set(body.key, made);
        return json(200, made);
      }
      if (url.pathname === '/v1/prepared') {
        const known = catalog.get(url.searchParams.get('key') ?? '');
        return known ? json(200, { ...known, libraryHit: true }) : json(404, refusal('not_prepared'));
      }
      if (url.pathname.startsWith('/v1/jobs/')) {
        cancelled.push(url.pathname.slice('/v1/jobs/'.length));
        res.writeHead(204);
        return res.end();
      }
      if (url.pathname.startsWith('/v1/stream/')) {
        const id = decodeURIComponent(url.pathname.slice('/v1/stream/'.length));
        if (![...catalog.values()].some(p => p.fileId === id)) return json(404, refusal('unknown_file'));
        res.writeHead(206, { 'Content-Range': 'bytes 0-0/1000', 'Content-Length': '1' });
        return res.end('x');
      }
      if (url.pathname === '/v1/cache/clear') {
        clears.push(body.scope);
        if (body.scope === 'all') catalog.clear();
        return json(200, { scope: body.scope, freedBytes: 1024 });
      }
      if (url.pathname === '/v1/login-test') {
        login.asked.push(body);
        return json(200, login.answer);
      }
      if (url.pathname === '/v1/notices') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.flushHeaders();
        open.add(res);
        res.on('close', () => open.delete(res));
        return;
      }
      json(404, refusal('not_found'));
    });
  });
  await new Promise<void>(done => server.listen(socketPath, done));
  return {
    socketPath, prepares, cancelled, clears, login,
    /** Whether the app listens for notices now. */
    heard: () => open.size > 0,
    notice: (n: { type: 'hole' | 'big_hole'; copy: string; missing: number; at: number; of: number }) => { for (const res of open) res.write(`${JSON.stringify(n)}\n`); },
    close() { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Wait for what another event brings. */
export async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise(r => setImmediate(r)); // not a timer: a test may hold those
  }
}
