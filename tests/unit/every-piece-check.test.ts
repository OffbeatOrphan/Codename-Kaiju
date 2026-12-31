// The check of every piece of the copy that would play: the app has the Yamata Reactor begin it when a hunt settles on
// its video, and ends it when the Head start ends.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/every-piece-check.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { redirectConfigDir } from './redirect-config.ts';
import { captureLogs } from './capture-logs.ts';
import { standInReactor, until } from './stand-in-reactor.ts';
import { savedAsLocal } from './local-indexers.ts';
savedAsLocal('I');

redirectConfigDir('ck-every-piece-');
const { createKaijuBackend, setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { config } = await import('../../src/config/index.ts');
const { clearResolvedSessions, dropSession, endProfileSessions, getSessionPromise, headStart, listAsked } = await import('../../src/play/playEntry.ts');
const { makePlayContext } = await import('../../src/play/playContext.ts');
const { recall } = await import('../../src/play/sourceMemory.ts');
const { hasBigHole } = await import('../../src/play/playingFile.ts');

const indexer = http.createServer((req, res) => {
  res.end(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="&quot;a.mkv&quot; yEnc (1/1)"><groups><group>g</group></groups><segments><segment bytes="100" number="1">${req.url?.slice(1)}@x</segment></segments></file></nzb>`);
});
await new Promise<void>(done => indexer.listen(0, '127.0.0.1', done));
const reactor = await standInReactor(() => ({}));
const backend = createKaijuBackend({ socketPath: reactor.socketPath, getProviders: () => [] });
setKaijuBackendForTests(backend);
const heard = new Set<string>();
backend.onNotice(n => { heard.add(n.copy); });
after(() => { reactor.close(); indexer.close(); });

let titles = 0;
/** A title of the Device profile whose Head start has its video ready. */
async function ready(manifestKey: string) {
  const n = ++titles;
  const source = { nzbUrl: `http://127.0.0.1:${(indexer.address() as AddressInfo).port}/f${n}.nzb`, title: `Checked.Film.${n}.2024`, indexerName: 'I', size: 1000 };
  const play = makePlayContext({ manifestKey, type: 'movie', imdbId: `tt800000${n}` });
  headStart(play, [source] as Parameters<typeof headStart>[1], config.play as unknown as Parameters<typeof headStart>[2]);
  const path = (await getSessionPromise(play.sessionKey)!).videoPath;
  await until(() => reactor.checks.includes(`POST ${path}`), 'its check began');
  return { source, play, path };
}
const ended = (path: string) => reactor.checks.filter(c => c === `DELETE ${path}`).length;
const quiet = () => new Promise(done => setTimeout(done, 100));

test('the video a Head start settles on is checked, until another title is asked for on that Device profile', async () => {
  await captureLogs(async () => {
    const { play, path, source } = await ready('tv');
    assert.equal(reactor.checkedAs.get(path)?.release?.title, source.title);
    listAsked('phone', 'phone-other-title');
    listAsked('tv', play.sessionKey);
    await quiet();
    assert.equal(ended(path), 0, 'another profile, and the same title, end nothing');
    listAsked('tv', 'tv-other-title');
    await until(() => ended(path) === 1, 'its check ended');
    listAsked('tv', 'tv-third-title');
    await quiet();
    assert.equal(ended(path), 1);

    // The title is opened again: its video is still the one that would play.
    headStart(play, [source] as Parameters<typeof headStart>[1], config.play as unknown as Parameters<typeof headStart>[2]);
    await until(() => reactor.checks.filter(c => c === `POST ${path}`).length === 2, 'it goes on');
  });
});

test('it ends when its copy is let go', async () => {
  await captureLogs(async () => {
    const one = await ready('den');
    await until(() => { clearResolvedSessions(); return ended(one.path) === 1; }, 'the sessions were cleared');
    const two = await ready('den');
    endProfileSessions('den');
    await until(() => ended(two.path) === 1, 'its link was replaced');
    const three = await ready('den');
    dropSession(three.play.sessionKey);
    await until(() => ended(three.path) === 1, 'its video can no longer be played');
  });
});

test('a big hole found before the press changes nothing for that press, and counts from the next list on', async () => {
  await captureLogs(async () => {
    const { source, path } = await ready('bed');
    await until(reactor.heard, 'the app listens to the Reactor');
    reactor.notice({ type: 'hole', copy: path, missing: 1, at: 50, of: 100 });
    reactor.notice({ type: 'big_hole', copy: path, missing: 5, at: 50, of: 100 });
    reactor.notice({ type: 'hole', copy: `last-${path}`, missing: 1, at: 1, of: 100 });
    await until(() => heard.has(`last-${path}`), 'the notices came');
    assert.equal(hasBigHole(path), false, 'a press plays it');
    assert.ok(recall(source).ready);
    listAsked('bed', 'bed-other-title');
    assert.equal(hasBigHole(path), true);
    assert.match(recall(source).dead?.message ?? '', /big hole at 50 of 100/);
  });
});

test('a small hole found before the press marks nothing', async () => {
  await captureLogs(async () => {
    const { source, path } = await ready('attic');
    await until(reactor.heard, 'the app listens to the Reactor');
    reactor.notice({ type: 'hole', copy: path, missing: 4, at: 50, of: 100 });
    await until(() => heard.has(path), 'the notice came');
    listAsked('attic', 'attic-other-title');
    assert.equal(hasBigHole(path), false);
    assert.equal(recall(source).dead, undefined);
  });
});
