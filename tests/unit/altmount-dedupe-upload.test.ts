// Non-Distributor AltMount upload fallback deduplicates repeated positive <segment number="..."> entries
// (alongside SSEE episode renaming) before POSTing to /api/nzb/streams.
// Reaches the caller (createAltmountBackend().prepare without gateUpload).
// Run: node --import tsx --test --test-force-exit tests/unit/altmount-dedupe-upload.test.ts
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAltmountBackend } from '../../src/backends/altmount.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { captureLogs } from './capture-logs.ts';

let uploadedNzb = '';

/** Extract the `file` field's UTF-8 payload from a multipart/form-data request body. */
function extractMultipartFile(contentType: string, raw: Buffer): string {
  const m = /boundary=([^\s;]+)/i.exec(contentType);
  assert.ok(m, `expected multipart boundary in ${contentType}`);
  const text = raw.toString('utf8');
  const parts = text.split(`--${m[1]}`);
  const filePart = parts.find(p => p.includes('name="file"'));
  assert.ok(filePart, 'expected multipart "file" field');
  const sep = filePart.indexOf('\r\n\r\n');
  assert.ok(sep >= 0, 'expected header/body separator in file part');
  return filePart.slice(sep + 4).replace(/\r\n$/, '');
}

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    uploadedNzb = extractMultipartFile(req.headers['content-type'] ?? '', Buffer.concat(chunks));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      _queue_item_id: 99,
      _queue_status: 'completed',
      streams: [{ url: '/api/files/stream?path=/movies/Film.mkv' }],
    }));
  });
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

afterEach(() => { uploadedNzb = ''; });
after(() => {
  server.closeAllConnections();
  server.close();
});

test('non-Distributor AltMount upload deduplicates repeated positive segments on the scrubbed X-Men fixture', async () => {
  const xmen = readFileSync(
    new URL('../fixtures/nzbs/segments-listed-twice-framestor.nzb', import.meta.url),
    'utf8',
  );
  const singlePosting = xmen
    .split('\n')
    .filter(line => !line.includes('.2@fixture'))
    .join('\n');

  const nzbUrl = 'http://indexer.invalid/altmount-dedupe-xmen.nzb';
  cacheNzbContent(nzbUrl, xmen);

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await captureLogs(async () => {
    await backend.prepare({
      nzbUrl,
      title: 'X-Men.Days.of.Future.Past.2014.UHD.BluRay.2160p.DTS-HD.MA.7.1.HEVC.REMUX-FraMeSToR',
      indexerName: 'Parity',
    });
  });

  assert.equal(uploadedNzb.includes('.2@fixture'), false);
  assert.equal(uploadedNzb, singlePosting);
});

test('non-Distributor AltMount upload deduplicates segments alongside SSEE episode renaming and leaves <= 0 untouched', async () => {
  const pack =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n' +
    '  <file poster="p@x" date="1" subject="&quot;Signal.S0407.1080p.mkv&quot; yEnc (1/2)">\n' +
    '    <groups><group>alt.binaries.example</group></groups>\n' +
    '    <segments>\n' +
    '      <segment bytes="700000" number="0">z1@x</segment>\n' +
    '      <segment bytes="700000" number="0">z2@x</segment>\n' +
    '      <segment bytes="700000" number="1">e7-1a@x</segment>\n' +
    '      <segment bytes="700000" number="1">e7-1b@x</segment>\n' +
    '      <segment bytes="700000" number="2">e7-2a@x</segment>\n' +
    '      <segment bytes="700000" number="2">e7-2b@x</segment>\n' +
    '    </segments>\n' +
    '  </file>\n' +
    '  <file poster="p@x" date="1" subject="&quot;Signal.S0408.1080p.mkv&quot; yEnc (1/2)">\n' +
    '    <groups><group>alt.binaries.example</group></groups>\n' +
    '    <segments>\n' +
    '      <segment bytes="700000" number="1">e8-1a@x</segment>\n' +
    '      <segment bytes="700000" number="2">e8-2a@x</segment>\n' +
    '    </segments>\n' +
    '  </file>\n' +
    '</nzb>\n';

  const nzbUrl = 'http://indexer.invalid/altmount-dedupe-ssee.nzb';
  cacheNzbContent(nzbUrl, pack);

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await captureLogs(async () => {
    await backend.prepare({
      nzbUrl,
      title: 'Signal.S04.1080p',
      indexerName: 'Parity',
      episodePattern: 'S04E07',
    });
  });

  assert.ok(uploadedNzb.includes('Signal.S04E07.1080p.mkv'));
  assert.ok(uploadedNzb.includes('z1@x'));
  assert.ok(uploadedNzb.includes('z2@x'));
  assert.ok(uploadedNzb.includes('e7-1a@x'));
  assert.ok(uploadedNzb.includes('e7-2a@x'));
  assert.equal(uploadedNzb.includes('e7-1b@x'), false);
  assert.equal(uploadedNzb.includes('e7-2b@x'), false);
});

test('non-Distributor AltMount upload leaves a clean single-posting NZB byte-for-byte unchanged', async () => {
  const clean =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">\n' +
    '  <file poster="p@x" date="1" subject="&quot;Clean.2026.mkv&quot; yEnc (1/2)">\n' +
    '    <groups><group>alt.binaries.example</group></groups>\n' +
    '    <segments>\n' +
    '      <segment bytes="700000" number="1">c1@x</segment>\n' +
    '      <segment bytes="700000" number="2">c2@x</segment>\n' +
    '    </segments>\n' +
    '  </file>\n' +
    '</nzb>\n';

  const nzbUrl = 'http://indexer.invalid/altmount-dedupe-clean.nzb';
  cacheNzbContent(nzbUrl, clean);

  const backend = createAltmountBackend({ url: baseUrl, apiKey: 'test-key' });
  await captureLogs(async () => {
    await backend.prepare({
      nzbUrl,
      title: 'Clean.2026',
      indexerName: 'Parity',
    });
  });

  assert.equal(uploadedNzb, clean);
});
