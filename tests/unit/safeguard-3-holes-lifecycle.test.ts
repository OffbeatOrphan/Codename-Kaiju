// Safeguard 3a & 3b (TypeScript): streamOpened / hasBigHole / preparedAgain live on the Yamata Reactor
// backend (`src/backends/kaiju.ts`) and `src/play/playingFile.ts`.
// Explicit 3-value boundary tests (4, 5, 6 consecutive 430s) covering both the notice-listener lifecycle
// and end-to-end Rust `kaiju-distributor` check-ahead behavior.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/safeguard-3-holes-lifecycle.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redirectConfigDir } from './redirect-config.ts';
import { reactorForUnitTest } from '../integration/parity/reactor-binary.mjs';
import { captureLogs } from './capture-logs.ts';
import { standInReactor, until, type PrepareAnswer } from './stand-in-reactor.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('IdxA', 'RealIdx'); // the stand-in indexers here are on loopback: indexers added at a local address

redirectConfigDir('ck-s3-holes-');
process.env.BACKEND_ID = 'kaiju';

const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const kaijuMod = await import('../../src/backends/kaiju.ts');
const { videoSending, hasBigHole } = await import('../../src/play/playingFile.ts');
const { prepareStream } = await import('../../src/play/streamHandler.ts');
const { getOrCreateStream } = await import('../../src/play/streamCache.ts');
const { recall, remember, forgetDeadSources } = await import('../../src/play/sourceMemory.ts');
const { parseStepLine } = await import('../../src/utils/stepTiming.ts');

const SHOWING_OVER_MS = (kaijuMod as { SHOWING_OVER_MS?: number }).SHOWING_OVER_MS ?? 10 * 60_000;

const indexer = http.createServer((req, res) => {
  res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;film.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${req.url?.slice(1)}@x</segment></segments></file></nzb>`);
});
await new Promise<void>(done => indexer.listen(0, '127.0.0.1', done));
const nzbUrl = (id: string) => `http://127.0.0.1:${(indexer.address() as AddressInfo).port}/${id}.nzb`;

const answers = new Map<string, PrepareAnswer>();
const reactor = await standInReactor(asked => answers.get(asked.release.title) ?? {});
const backend = createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] });
setKaijuBackendForTests(backend);

const seenCopies = new Set<string>();
backend.onNotice(n => { seenCopies.add(n.copy); });
after(async () => {
  await backend.stop();
  reactor.close();
  indexer.close();
});

const film = (title: string, answer: PrepareAnswer = {}) => {
  answers.set(title, answer);
  return { nzbUrl: nzbUrl(title), title, indexerName: 'IdxA' };
};
const holeSteps = (logs: string, title: string) =>
  logs.split('\n').map(parseStepLine).filter(r => r?.step === 'check_ahead_hole' && r.title === title) as Record<string, unknown>[];

test('KaijuBackend owns streamOpened, hasBigHole, preparedAgain, and SHOWING_OVER_MS directly', () => {
  assert.equal(typeof (kaijuMod as Record<string, unknown>).SHOWING_OVER_MS, 'number');
  assert.equal(typeof (backend as unknown as Record<string, unknown>).streamOpened, 'function');
  assert.equal(typeof (backend as unknown as Record<string, unknown>).hasBigHole, 'function');
  assert.equal(typeof (backend as unknown as Record<string, unknown>).preparedAgain, 'function');
  assert.equal(typeof hasBigHole, 'function');
});

test('boundary 4 consecutive 430s: hole notice only, copy stays reusable after showing ends', async t => {
  const source = film('Boundary.Four.2026');
  let videoPath = '';
  const logs = await captureLogs(async () => {
    videoPath = (await getOrCreateStream(source, undefined, { verbose: false })).videoPath;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const end = videoSending(videoPath);
    await until(reactor.heard, 'backend listens to reactor notices');
    // 4 consecutive 430s produces only a "hole" notice at piece 50 (no big_hole).
    reactor.notice({ type: 'hole', copy: videoPath, missing: 1, at: 50, of: 100 });
    await until(() => seenCopies.has(videoPath), 'hole notice delivered');
    end();
    t.mock.timers.tick(SHOWING_OVER_MS + 1000);
  });
  t.mock.timers.reset();

  const steps = holeSteps(logs, source.title);
  assert.equal(steps.length, 1);
  assert.deepEqual(
    { result: steps[0].result, ok: steps[0].ok, at: steps[0].at, missing: steps[0].missing, of: steps[0].of },
    { result: 'hole', ok: true, at: 50, missing: 1, of: 100 },
  );
  assert.equal(hasBigHole(videoPath), false);
  assert.equal(backend.hasBigHole(videoPath), false);
  assert.ok(recall(source).ready, 'copy remains ready in sourceMemory');
  assert.equal(recall(source).dead, undefined, 'copy is not marked dead');
});

test('boundary 5 consecutive 430s: active showing finishes uninterrupted, then marked dead and skipped on next play', async t => {
  const source = film('Boundary.Five.2026');
  let videoPath = '';
  const logs = await captureLogs(async () => {
    videoPath = (await getOrCreateStream(source, undefined, { verbose: false })).videoPath;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const endFirst = videoSending(videoPath);
    await until(reactor.heard, 'backend listens to reactor notices');
    reactor.notice({ type: 'hole', copy: videoPath, missing: 1, at: 50, of: 100 });
    reactor.notice({ type: 'big_hole', copy: videoPath, missing: 5, at: 50, of: 100 });
    reactor.notice({ type: 'hole', copy: 'sentinel-5', missing: 1, at: 1, of: 100 });
    await until(() => seenCopies.has('sentinel-5'), 'notices flushed');

    // While showing is active (including across seeks within SHOWING_OVER_MS), stream continues uninterrupted.
    assert.equal(hasBigHole(videoPath), false);
    assert.equal(recall(source).dead, undefined);
    endFirst();
    t.mock.timers.tick(SHOWING_OVER_MS - 1);
    const endSeek = videoSending(videoPath);
    t.mock.timers.tick(SHOWING_OVER_MS);
    assert.equal(hasBigHole(videoPath), false, 'still playing after seek');
    assert.equal(recall(source).dead, undefined, 'not marked dead mid-showing');
    endSeek();

    // 1 ms before SHOWING_OVER_MS: still alive; at SHOWING_OVER_MS: marked dead!
    t.mock.timers.tick(SHOWING_OVER_MS - 1);
    assert.equal(hasBigHole(videoPath), false);
    t.mock.timers.tick(1);
  });
  t.mock.timers.reset();

  const steps = holeSteps(logs, source.title);
  assert.deepEqual(
    steps.map(s => ({ result: s.result, ok: s.ok, at: s.at, missing: s.missing, of: s.of })),
    [
      { result: 'hole', ok: true, at: 50, missing: 1, of: 100 },
      { result: 'big_hole', ok: false, at: 50, missing: 5, of: 100 },
    ],
  );
  assert.equal(hasBigHole(videoPath), true);
  assert.equal(backend.hasBigHole(videoPath), true);
  assert.equal(recall(source).ready, undefined, 'evicted from ready memory');
  assert.match(recall(source).dead?.message ?? '', /5 pieces missing, a big hole at 50 of 100/);

  // Next play skips it as dead without re-preparing.
  const beforePrepares = reactor.prepares.length;
  await assert.rejects(
    () => getOrCreateStream(source, undefined, { verbose: false }),
    (err: Error) => /big hole at 50 of 100/.test(err.message),
  );
  assert.equal(reactor.prepares.length, beforePrepares, 'dead copy is skipped without preparing again');

  // After forgetting dead marks + cache clear, preparing again clears hasBigHole.
  forgetDeadSources();
  await backend.clearCache('all');
  await captureLogs(async () => { await prepareStream(source); });
  assert.equal(hasBigHole(videoPath), false);
  assert.equal(backend.hasBigHole(videoPath), false);
});

test('boundary 6 consecutive 430s (and duplicate big_hole notices): idempotent single log and single dead mark', async t => {
  const source = film('Boundary.Six.2026');
  let videoPath = '';
  const logs = await captureLogs(async () => {
    videoPath = (await getOrCreateStream(source, undefined, { verbose: false })).videoPath;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const end = videoSending(videoPath);
    await until(reactor.heard, 'backend listens to reactor notices');
    // First hole + big_hole at 5th missing piece, plus repeated/extra big_hole notices (6th piece / reconnect replay).
    reactor.notice({ type: 'hole', copy: videoPath, missing: 1, at: 50, of: 100 });
    reactor.notice({ type: 'big_hole', copy: videoPath, missing: 5, at: 50, of: 100 });
    reactor.notice({ type: 'big_hole', copy: videoPath, missing: 6, at: 50, of: 100 });
    reactor.notice({ type: 'hole', copy: 'sentinel-6a', missing: 1, at: 1, of: 100 });
    await until(() => seenCopies.has('sentinel-6a'), 'first batch flushed');
    end();
    t.mock.timers.tick(SHOWING_OVER_MS);

    // A late duplicate big_hole after the showing already ended must not double-log or overwrite the dead mark.
    reactor.notice({ type: 'big_hole', copy: videoPath, missing: 6, at: 50, of: 100 });
    reactor.notice({ type: 'big_hole', copy: videoPath, missing: 7, at: 70, of: 100 });
    reactor.notice({ type: 'hole', copy: 'sentinel-6b', missing: 1, at: 1, of: 100 });
    await until(() => seenCopies.has('sentinel-6b'), 'late batch flushed');
    t.mock.timers.tick(SHOWING_OVER_MS);
  });
  t.mock.timers.reset();

  const steps = holeSteps(logs, source.title);
  assert.equal(steps.filter(s => s.result === 'big_hole').length, 1, 'exactly one big_hole step line');
  assert.equal(hasBigHole(videoPath), true);
  assert.match(recall(source).dead?.message ?? '', /5 pieces missing, a big hole at 50 of 100/);
});

/** The notices sent so far are all heard once this one is. */
const heardAll = async (mark: string) => {
  reactor.notice({ type: 'hole', copy: mark, missing: 1, at: 1, of: 100 });
  await until(() => seenCopies.has(mark), `notices before ${mark} flushed`);
};

test('a big hole while a stream is open (open === 1) is logged and marks nothing; after it closes, dead at 10m00s and not at 9m59s', async t => {
  assert.equal(SHOWING_OVER_MS, 600_000);
  const source = film('Boundary.Open.2026');
  let videoPath = '';
  const logs = await captureLogs(async () => {
    videoPath = (await getOrCreateStream(source, undefined, { verbose: false })).videoPath;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const end = videoSending(videoPath);
    await until(reactor.heard, 'backend listens to reactor notices');
    reactor.notice({ type: 'big_hole', copy: videoPath, missing: 5, at: 50, of: 100 });
    await heardAll('sentinel-open');
    t.mock.timers.tick(3 * 600_000);
    assert.equal(hasBigHole(videoPath), false, 'however long the stream stays open');
    assert.ok(recall(source).ready);
    assert.equal(recall(source).dead, undefined);

    end();
    t.mock.timers.tick(599_999);
    assert.equal(hasBigHole(videoPath), false, 'open === 0 for 599_999 ms');
    assert.ok(recall(source).ready);
    assert.equal(recall(source).dead, undefined);
    t.mock.timers.tick(1);
    assert.equal(hasBigHole(videoPath), true, 'open === 0 for 600_000 ms');
    assert.equal(recall(source).ready, undefined);
    assert.ok(recall(source).dead);
  });
  t.mock.timers.reset();
  assert.deepEqual(holeSteps(logs, source.title).map(s => [s.result, s.ok, s.at]), [['big_hole', false, 50]]);
  // The Reactor's catalog still has the video: the dead mark is what keeps it from being found there.
  const before = reactor.prepares.length;
  await assert.rejects(() => getOrCreateStream(source, undefined, { verbose: false }), /big hole at 50 of 100/);
  assert.equal(reactor.prepares.length, before);
});

for (const played of [false, true]) {
  test(`a big hole of a ready video nobody watches (open === 0, no timer; ${played ? 'its showing was over' : 'never played'}) marks it dead at once`, async t => {
    const source = film(`Boundary.Idle.${played}.2026`);
    let videoPath = '';
    const logs = await captureLogs(async () => {
      videoPath = (await getOrCreateStream(source, undefined, { verbose: false })).videoPath;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      if (played) {
        videoSending(videoPath)();
        t.mock.timers.tick(600_000);
        assert.ok(recall(source).ready, 'no hole was known when its showing ended');
      }
      await until(reactor.heard, 'backend listens to reactor notices');
      reactor.notice({ type: 'big_hole', copy: videoPath, missing: 5, at: 50, of: 100 });
      await heardAll(`sentinel-idle-${played}`);
      assert.equal(hasBigHole(videoPath), true, 'with no time passed');
      assert.equal(recall(source).ready, undefined);
      assert.match(recall(source).dead?.message ?? '', /5 pieces missing, a big hole at 50 of 100/);
    });
    t.mock.timers.reset();
    assert.deepEqual(holeSteps(logs, source.title).map(s => s.result), ['big_hole']);
  });
}

test('a big hole found before the video is remembered as ready is not lost: it is dead once its first showing is over', async t => {
  // The first byte a prepare reads starts the Reactor's check ahead, so its notice can come before the play goes on.
  const source = film('Boundary.Early.2026');
  await captureLogs(async () => {
    const video = await backend.prepare(source, { lane: 'blocking' });
    await until(reactor.heard, 'backend listens to reactor notices');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    reactor.notice({ type: 'big_hole', copy: video.videoPath, missing: 5, at: 50, of: 100 });
    await heardAll('sentinel-early');
    backend.preparedAgain(video.videoPath);
    remember({ source, ready: video });
    const end = videoSending(video.videoPath);
    assert.equal(hasBigHole(video.videoPath), false);
    end();
    t.mock.timers.tick(600_000);
    assert.equal(hasBigHole(video.videoPath), true);
    assert.ok(recall(source).dead);
  });
  t.mock.timers.reset();
});

// End-to-end 4 / 5 / 6 consecutive 430s test against the REAL compiled Rust kaiju-distributor binary!
const RUST = reactorForUnitTest();

function yencEncode(id: string, data: Buffer, offset: number, totalSize: number): Buffer {
  // Simple CRC32 table for valid yEnc pcrc32
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const header = Buffer.from(
    `222 0 <${id}>\r\n=ybegin part=1 line=128 size=${totalSize} name=film.mkv\r\n=ypart begin=${offset + 1} end=${offset + data.length}\r\n`,
    'ascii',
  );
  const body: number[] = [];
  for (let i = 0; i < data.length; i += 128) {
    const start = body.length;
    for (let j = i; j < Math.min(i + 128, data.length); j++) {
      const enc = (data[j] + 42) & 0xff;
      if (enc === 0 || enc === 10 || enc === 13 || enc === 61) {
        body.push(61, (enc + 64) & 0xff);
      } else {
        body.push(enc);
      }
    }
    if (body[start] === 46) body.splice(start, 0, 46);
    body.push(13, 10);
  }
  const trailer = Buffer.from(`=yend size=${data.length} part=1 pcrc32=${crc.toString(16).padStart(8, '0')}\r\n.\r\n`, 'ascii');
  return Buffer.concat([header, Buffer.from(body), trailer]);
}

test('real Rust kaiju-distributor binary + KaijuBackend: 4, 5, 6 consecutive 430s end-to-end', { timeout: 60_000, skip: RUST.skip }, async () => {
  const PIECE = 1024;
  // Large enough (> default 300-piece gate) that consecutive unchecked pieces remain after prepare for check-ahead to probe.
  const PIECES = 2000;
  const TOTAL = PIECE * PIECES;
  const missingSet = new Set<string>();
  const askedByStat = new Set<string>();
  const pieceData = Buffer.alloc(PIECE, 0x41);

  const nntp = net.createServer(sock => {
    sock.on('error', () => {});
    sock.write('200 mock news ready\r\n');
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk.toString('latin1');
      const lines = buf.split('\r\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('AUTHINFO USER')) sock.write('381 pass\r\n');
        else if (line.startsWith('AUTHINFO PASS')) sock.write('281 ok\r\n');
        else if (line.startsWith('QUIT')) sock.end('205 bye\r\n');
        else if (line.startsWith('STAT ') || line.startsWith('BODY ')) {
          const [verb, rawId] = line.split(' ');
          const id = rawId.replace(/^<|>$/g, '');
          if (verb === 'STAT') askedByStat.add(id);
          if (missingSet.has(id)) {
            sock.write('430 no such article\r\n');
          } else if (verb === 'STAT') {
            sock.write(`223 0 <${id}>\r\n`);
          } else {
            const idx = Number(/p-(\d+)@/.exec(id)?.[1] ?? '0');
            sock.write(yencEncode(id, pieceData, idx * PIECE, TOTAL));
          }
        } else {
          sock.write('500 unknown\r\n');
        }
      }
    });
  });
  await new Promise<void>(r => nntp.listen(0, '127.0.0.1', r));
  const nntpPort = (nntp.address() as AddressInfo).port;

  const nzbFor = (tag: string): string => {
    const segs = Array.from({ length: PIECES }, (_, i) =>
      `<segment bytes="${PIECE}" number="${i + 1}">${tag}-p-${i}@x</segment>`).join('');
    return `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;${tag}.mkv&quot; yEnc (1/${PIECES})"><groups><group>g</group></groups><segments>${segs}</segments></file></nzb>`;
  };
  const nzbHttp = http.createServer((req, res) => {
    const tag = (req.url ?? '/t').replace(/^\//, '').replace(/\.nzb.*$/, '');
    res.end(nzbFor(tag));
  });
  await new Promise<void>(r => nzbHttp.listen(0, '127.0.0.1', r));
  const nzbPort = (nzbHttp.address() as AddressInfo).port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-s3-real-reactor-'));
  const realBackend = createKaijuBackend({
    binPath: RUST.bin,
    dataDir: path.join(tmp, 'data'),
    cacheDir: path.join(tmp, 'cache'),
    getProviders: () => [{
      id: 'mock', name: 'Mock', host: '127.0.0.1', port: nntpPort, useTLS: false,
      username: 'u', password: 'p', enabled: true, type: 'pool', connections: 4,
    }],
    getSettings: () => ({}),
  });
  setKaijuBackendForTests(realBackend);
  const realNotices: Array<{ type: string; copy: string; at: number; missing: number }> = [];
  realBackend.onNotice(n => { realNotices.push(n); });

  try {
    realBackend.start();
    assert.equal(await realBackend.configure(), '');

    for (const gone of [4, 5, 6] as const) {
      const tag = `real-gone-${gone}`;
      const source = { nzbUrl: `http://127.0.0.1:${nzbPort}/${tag}.nzb`, title: `Real.Gone.${gone}.2026`, indexerName: 'RealIdx' };
      // Prepare while all articles are present (so gate passes cleanly).
      missingSet.clear();
      askedByStat.clear();
      const prepared = await realBackend.prepare(source, { lane: 'blocking' });
      remember({ source, ready: prepared });

      // Inject `gone` consecutive 430s in a run the gate did not already verify (the gate's answers are remembered).
      let holeAt = -1;
      for (let i = 100; i + gone < PIECES; i++) {
        let unchecked = true;
        for (let k = 0; k < gone; k++) {
          if (askedByStat.has(`${tag}-p-${i + k}@x`)) {
            unchecked = false;
            break;
          }
        }
        if (unchecked) {
          holeAt = i;
          break;
        }
      }
      assert.ok(holeAt >= 100, `found ${gone} consecutive pieces outside the gate`);
      for (let i = holeAt; i < holeAt + gone; i++) missingSet.add(`${tag}-p-${i}@x`);

      const beforeCount = realNotices.length;
      const endStream = videoSending(prepared.videoPath);
      // Open a real viewer stream (with `biome`), which starts Rust check_ahead (unwatched probes do not).
      const req = realBackend.mediaRequest(prepared.videoPath);
      await new Promise<void>((resolve, reject) => {
        const clientReq = http.request({
          socketPath: req.socketPath,
          path: `${req.url.pathname}?biome=tv-1`,
          headers: { Range: 'bytes=0-0' },
        }, res => {
          res.resume();
          res.on('end', () => (res.statusCode === 200 || res.statusCode === 206 ? resolve() : reject(new Error(`stream status ${res.statusCode}`))));
        });
        clientReq.on('error', reject);
        clientReq.end();
      });

      // Wait until Rust check-ahead finishes checking every piece of this copy (`ahead + read + missing === PIECES`).
      const deadline = Date.now() + 10_000;
      for (;;) {
        const live = await realBackend.live();
        const row = live?.copies.find(c => c.id === prepared.videoPath);
        if (row && row.missing === gone && row.ahead + row.read + row.missing === PIECES) break;
        if (Date.now() > deadline) throw new Error(`check-ahead never finished for ${gone} missing`);
        await new Promise(r => setImmediate(r));
      }
      // Wait for expected notice(s) to arrive over the NDJSON socket.
      await until(
        () => realNotices.slice(beforeCount).some(n => n.copy === prepared.videoPath && n.type === (gone >= 5 ? 'big_hole' : 'hole')),
        `notices for ${gone}`,
      );
      endStream();

      const copyNotices = realNotices.slice(beforeCount).filter(n => n.copy === prepared.videoPath);
      const types = copyNotices.map(n => n.type);
      if (gone === 4) {
        assert.deepEqual(types, ['hole'], '4 consecutive 430s -> hole notice only');
      } else {
        assert.deepEqual(types, ['hole', 'big_hole'], `${gone} consecutive 430s -> single hole + single big_hole`);
      }
    }
  } finally {
    await realBackend.stop();
    setKaijuBackendForTests(backend);
    nntp.close();
    nzbHttp.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
