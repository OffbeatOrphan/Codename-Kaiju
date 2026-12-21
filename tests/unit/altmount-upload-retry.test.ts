// AltMount v0.4.0 upload race workaround: retry POST /api/nzb/streams once after a short
// pause on HTTP 500 with error.message === "NZB processing failed", without retrying genuine
// import failures such as truncated RAR archives.
// Run: node --import tsx --test tests/unit/altmount-upload-retry.test.ts
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAltmountBackend } from '../../src/backends/altmount.js';
import { PrepareCancelledError, isSourceFailure } from '../../src/backends/types.js';
import { cacheNzbContent } from '../../src/health/nzbContentCache.js';

const MINIMAL_NZB = `<?xml version="1.0" encoding="UTF-8"?>
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <file poster="p@example" date="1700000000" subject="[1/1] - &quot;Film.2026.1080p.mkv&quot; yEnc (1/1)">
    <groups><group>alt.binaries.test</group></groups>
    <segments><segment bytes="1024" number="1">seg1@example</segment></segments>
  </file>
</nzb>`;

const RACE_500_BODY = JSON.stringify({
  error: { code: 'INTERNAL_SERVER_ERROR', details: '', message: 'NZB processing failed' },
  success: false,
});

const TRUNCATED_RAR_500_BODY = JSON.stringify({
  error: {
    code: 'INTERNAL_SERVER_ERROR',
    details: '',
    message: 'RAR archive "Film.2026.part001.rar" is truncated: followed 500 of 1000 volume bytes across 2 of 2 volumes',
  },
  success: false,
});

const VALIDATION_500_BODY = JSON.stringify({
  error: {
    code: 'INTERNAL_SERVER_ERROR',
    details: '',
    message: 'no files were successfully processed (all files failed validation)',
  },
  success: false,
});

let handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void = (_req, _body, res) => {
  res.writeHead(404);
  res.end();
};
const bodies: string[] = [];

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString('utf8');
  bodies.push(body);
  handler(req, body, res);
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const readyReply = (queueId = 99) => JSON.stringify({
  streams: [{ url: `${baseUrl}/api/files/stream?path=%2Fcomplete%2Fcodename-kaiju%2FFilm%2FFilm.2026.1080p.mkv&download_key=abc`, title: 'Film.2026.1080p.mkv', name: 'AltMount' }],
  _queue_item_id: queueId,
  _queue_status: 'streamable',
  _cached: false,
});

let seq = 0;
function cachedSource() {
  const nzbUrl = `http://127.0.0.1/unit-upload-retry-${++seq}.nzb`;
  cacheNzbContent(nzbUrl, MINIMAL_NZB);
  return { nzbUrl, title: 'Film.2026.1080p', contentType: 'movie' as const };
}

afterEach(() => {
  bodies.length = 0;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

test('retries once on HTTP 500 "NZB processing failed" and succeeds on the second attempt', async () => {
  let attempts = 0;
  handler = (_req, _body, res) => {
    attempts++;
    if (attempts === 1) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(RACE_500_BODY);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(readyReply(101));
  };

  const jobs: string[] = [];
  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  const prepared = await backend.prepare(cachedSource(), { onJob: id => jobs.push(id) });

  assert.equal(attempts, 2);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0], /filename="Film\.2026\.1080p\.nzb"/);
  assert.match(bodies[1], /filename="Film\.2026\.1080p\.nzb"/);
  assert.match(bodies[1], /seg1@example/);
  assert.equal(prepared.nzoId, '101');
  assert.equal(prepared.videoPath, '/complete/codename-kaiju/Film/Film.2026.1080p.mkv');
  assert.deepEqual(jobs, ['101']);
});

test('fails as a Source failure after one retry when both attempts return HTTP 500 "NZB processing failed"', async () => {
  let attempts = 0;
  handler = (_req, _body, res) => {
    attempts++;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(RACE_500_BODY);
  };

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await assert.rejects(
    () => backend.prepare(cachedSource()),
    err => isSourceFailure(err) && /NZB processing failed/.test((err as Error).message),
  );
  assert.equal(attempts, 2);
});

test('does not retry HTTP 500 with a truncated RAR archive error', async () => {
  let attempts = 0;
  handler = (_req, _body, res) => {
    attempts++;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(TRUNCATED_RAR_500_BODY);
  };

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await assert.rejects(
    () => backend.prepare(cachedSource()),
    err => isSourceFailure(err) && /truncated/.test((err as Error).message),
  );
  assert.equal(attempts, 1);
});

test('does not retry HTTP 500 with a genuine validation failure', async () => {
  let attempts = 0;
  handler = (_req, _body, res) => {
    attempts++;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(VALIDATION_500_BODY);
  };

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await assert.rejects(
    () => backend.prepare(cachedSource()),
    err => isSourceFailure(err) && /validation/.test((err as Error).message),
  );
  assert.equal(attempts, 1);
});

test('does not retry HTTP 500 "NZB processing failed" when preparation is cancelled', async () => {
  const stop = new AbortController();
  let attempts = 0;
  handler = (_req, _body, res) => {
    attempts++;
    stop.abort();
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(RACE_500_BODY);
  };

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await assert.rejects(
    () => backend.prepare(cachedSource(), { stop: stop.signal }),
    err => err instanceof PrepareCancelledError,
  );
  assert.equal(attempts, 1);
});

test('does not send a second upload when cancelled during the retry delay', async () => {
  const stop = new AbortController();
  let attempts = 0;
  handler = (_req, _body, res) => {
    attempts++;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(RACE_500_BODY);
    setTimeout(() => stop.abort(), 20);
  };

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await assert.rejects(
    () => backend.prepare(cachedSource(), { stop: stop.signal }),
    err => err instanceof PrepareCancelledError,
  );
  assert.equal(attempts, 1);
});
