// The one delivery against fake AltMount: Codename: Kaiju serves the video itself. Pipe and direct are deleted:
// an old config that chose one of them, with its buffer sizes, User-Agents and cache and Source memory settings,
// loads without them and plays through the one delivery, and so does an old env naming a delivery. The Play entry has
// no switch, so the delivery answers a list entry with a 302 to its video route (/v), which a player follows
// (playThrough). Application modules are real; the Backend is fake. Checks what the player receives, and that seeking works.
// Every Source is checked when it is played: the fake news server holds their articles.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { createFakeAltmount } from './parity/fake-altmount.mjs';
import { API_KEY } from './parity/fake-altmount.mjs';
import { assertBytes } from './parity/bytes.mjs';
import { linkContents } from './parity/links.mjs';
import { useFakeNews } from './parity/fake-nntp.mjs';
import crypto from 'node:crypto';
const root = process.env.A4_APP_ROOT, output = process.env.INTEGRATION_RESULTS;
assert.ok(root && output && fs.existsSync(root + '/../app-import.started'));
assert.match(root, /codename-kaiju-a4-[^/]+\/positive\/work$/);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
const load = p => import(root + '/dist/' + p + '.js');
const report = { id: 'INT-ALTMOUNT-DELIVERY-001', backend: 'altmount', boundaries: ['Fake AltMount prepares at once and answers only the stream route and file route', 'Synthetic media bytes, not decodable video'] };
const servers = [];
const listen = async handler => { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); return 'http://127.0.0.1:' + s.address().port; };
try {
  // An old config, written before Codename: Kaiju loads it: direct delivery, both buffers, the User-Agents, and the search
  // cache and Source memory settings, each off its old default. An old env asks for direct too.
  const OLD = { playDeliveryMethod: 'direct', playStreamBufferMB: 16, playPipeBufferMB: 2, playCacheTimeouts: false,
    userAgents: { indexerSearch: 'Custom/1.0', nzbDownload: 'Custom/1.0', webdavOperations: 'Custom/1.0', general: 'Custom/1.0' },
    cacheEnabled: false, cacheTTL: 60, filterDeadNzbs: false,
    healthyNzbDbMode: 'storage', healthyNzbDbTTL: 60, healthyNzbDbMaxSizeMB: 1, deadNzbDbMode: 'time', deadNzbDbTTL: 60, deadNzbDbMaxSizeMB: 1 };
  fs.mkdirSync(root + '/config', { recursive: true });
  fs.writeFileSync(root + '/config/config.json', JSON.stringify({ indexers: [], ...OLD }));
  process.env.PLAY_DELIVERY_METHOD = 'direct';
  const backend = await createFakeAltmount(listen);
  const { config, configData } = await load('config/index');
  const loaded = { ...configData };
  backend.configure(configData);
  backend.useNews(await useFakeNews(configData, config));
  const { default: express } = await import(root + '/node_modules/express/index.js');
  const { handleStream } = await load('play/streamHandler');
  const { createPlayStreamRoutes } = await load('routes/play');
  const app = express();
  app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ config, handleStream }));
  const kaiju = await listen(app);
  const mediaFor = tag => Buffer.from(`Codename: Kaiju delivery bytes for ${tag}: 0123456789abcdefghijklmnopqrstuvwxyz`);
  const downloadKey = crypto.createHash('sha256').update(API_KEY).digest('hex');
  const tileUrl = (nzb, title) => `${kaiju}/stremio/synthetic-manifest/play/stream/movie.mkv?t=` + linkContents({ nzbUrl: nzb, title, indexerName: 'Delivery' }, { ty: 'movie' });
  const leaks = text => text.includes(API_KEY) || text.includes(downloadKey) || /download_key/i.test(text);
  const headerText = h => [...h.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
  const results = [];
  const check = async (id, fn) => { const before = backend.requests.length; try { await fn(); results.push({ id, status: 'pass' }); } catch (e) { results.push({ id, status: 'fail', error: String(e), requests: backend.requests.slice(before).slice(-15) }); } };
  const get = (url, range) => fetch(url, { headers: range ? { Range: range } : {}, redirect: 'manual', signal: AbortSignal.timeout(20000) });
  /** What a player gets from Codename: Kaiju's own delivery: the 302 to Codename: Kaiju's video route, followed with the same Range. */
  const playThrough = async (url, range) => {
    const r = await get(url, range);
    assert.equal(r.status, 302, 'Codename: Kaiju\'s own delivery redirects to its video route');
    await r.arrayBuffer();
    const loc = new URL(r.headers.get('location'), url);
    assert.equal(loc.origin, new URL(url).origin, 'to Codename: Kaiju, not the Backend');
    assert.match(loc.pathname, /\/play\/v$/, 'to the video route');
    assert.ok(!leaks(loc.href), 'key must not appear in the redirect');
    return get(loc.href, range);
  };

  await check('an-old-config-loses-the-delivery-buffer-user-agent-and-cache-settings', async () => {
    for (const k of Object.keys(OLD)) assert.equal(k in loaded, false, `${k} loaded`);
    const disk = JSON.parse(fs.readFileSync(root + '/config/config.json', 'utf8'));
    for (const k of Object.keys(OLD)) assert.equal(k in disk, false, `${k} on disk`);
  });

  await check('the-one-delivery-plays-seeks-hides-key', async () => {
    const media = mediaFor('one'), title = 'Codename.Kaiju.Delivery.one.2026.1080p.WEB-DL.H264';
    const url = tileUrl(backend.addMovie('one', title, media), title);
    const full = await playThrough(url);
    assert.equal(full.status, 200, 'should play through Codename: Kaiju, not AltMount');
    assertBytes(Buffer.from(await full.arrayBuffer()), media);
    assert.ok(!leaks(headerText(full.headers)), 'key must not appear in headers the player receives');
    const seek = await playThrough(url, 'bytes=10-29');
    assert.equal(seek.status, 206, 'seek should return 206');
    assertBytes(Buffer.from(await seek.arrayBuffer()), media.subarray(10, 30));
    assert.equal(seek.headers.get('content-range'), `bytes 10-29/${media.length}`);
    assert.ok(!leaks(headerText(seek.headers)), 'key must not appear in seek headers');
    const tail = await playThrough(url, 'bytes=40-');
    assert.equal(tail.status, 206, 'an open range returns 206');
    assertBytes(Buffer.from(await tail.arrayBuffer()), media.subarray(40));
    assert.equal(backend.submitsFor('one'), 1, 'seek should not resubmit');
  });

  Object.assign(report, { status: results.every(r => r.status === 'pass') ? 'pass' : 'fail', results });
} catch (e) { Object.assign(report, { status: 'fail', error: String(e?.stack || e) }); }
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log('INTEGRATION RESULT', JSON.stringify(report));
for (const s of servers) s.closeAllConnections();
process.exit(report.status === 'pass' ? 0 : 1);
