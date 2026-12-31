// Survey playback & Ambush paths through real HTTP routes and playingFile refcounting:
// - Cold press with Survey on -> 302 to /play/v?survey=1, zero NZB grabs, /play/v?survey=1 serves 200 and 206 bytes.
// - Pressing a tile or Pulse Hunt from a Survey-built list redirects to /play/v?survey=1 even right after an earlier play.
// - Concurrent Range streams on the same videoPath keep playsNow true past 5 minutes after one closes, so an actively
//   playing pre-Survey video is not cut off when Survey turns on.
// - stopUnpressed aborts unpressed Ambush sessions while sparing a claimed waiting press.
// - streamsFor with whenToResolve: 'on-results' and Survey on starts no Ambush.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/survey-play.test.ts
import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import axios, { type InternalAxiosRequestConfig } from 'axios';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';
import { assertBytes } from '../integration/parity/bytes.mjs';

const redirected = redirectConfigDir('ck-survey-play-');
const LAPTOP = 'laptop-key';
fs.writeFileSync(path.join(redirected.tmpDir, 'users.json'), JSON.stringify({
  version: 1,
  users: [{ id: 'one', name: 'One', createdAt: '2026-11-01T00:00:00.000Z', manifests: [{ id: LAPTOP, name: 'Laptop', createdAt: '2026-11-01T00:00:00.000Z' }] }],
}));

const { configData } = await import('../../src/config/index.ts');
const { createPlayStreamRoutes } = await import('../../src/routes/play.ts');
const { handleStream, SURVEY_VIDEO_PATH } = await import('../../src/play/streamHandler.ts');
const { playsNow, videoSending } = await import('../../src/play/playingFile.ts');
const { createRegenerationGroup } = await import('../../src/play/regeneration.ts');
const { linkRefsOf } = await import('../../src/play/streamLinks.ts');
const { encodeTileEnvelope } = await import('../../src/play/redirectHelpers.ts');
const { cancelAllPlayEntryWalks, claimSession, getSessionPromise, playEntryFromCandidates, pressWaitsOn, stopUnpressed } = await import('../../src/play/playEntry.ts');
const { clearSearchCache, streamsFor } = await import('../../src/addon/index.ts');
const { requestContext } = await import('../../src/requestContext.ts');
const { setKaijuBackendForTests } = await import('../../src/backends/index.ts');
const { clearReadyCache, forgetDeadSources } = await import('../../src/play/sourceMemory.ts');

const saved = { ...configData };
let appServer: http.Server;
let baseUrl = '';
let nzbServer: http.Server;
let nzbBase = '';
let nzbHits = 0;
let heldNzb: (() => void)[] = [];

const lookups = axios.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  const url = new URL(cfg.url ?? '');
  if (url.hostname === '127.0.0.1') return cfg;
  const id = /tt\d+/.exec(url.pathname)?.[0];
  if (id && url.host === 'v3-cinemeta.strem.io') {
    cfg.adapter = async () => ({
      data: { meta: { id, imdb_id: id, type: 'movie', name: `Survey Film ${id.slice(-4)}`, year: '2020', releaseInfo: '2020' } },
      status: 200, statusText: 'OK', headers: {}, config: cfg,
    });
  } else {
    cfg.adapter = async () => ({ data: {}, status: 404, statusText: 'Not Found', headers: {}, config: cfg });
  }
  return cfg;
});

before(async () => {
  nzbServer = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (url.startsWith('/api')) {
      res.end('<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="1"/>'
        + '<item><title>Survey.Film.1001.2020.1080p.WEB.H264-GRP</title><guid>s1001</guid><link>' + nzbBase + '/film.nzb</link>'
        + '<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><newznab:attr name="size" value="5000000000"/></item></channel></rss>');
      return;
    }
    nzbHits++;
    const finish = () => res.end('<?xml version="1.0"?><nzb><file subject="x"><segments><segment bytes="1" number="1">a@b</segment></segments></file></nzb>');
    if (url.includes('hold')) heldNzb.push(finish); else finish();
  });
  await new Promise<void>(r => nzbServer.listen(0, '127.0.0.1', r));
  nzbBase = `http://127.0.0.1:${(nzbServer.address() as AddressInfo).port}`;

  const app = express();
  app.use(`/:manifestKey/play`, createPlayStreamRoutes({ handleStream }));
  appServer = http.createServer(app);
  await new Promise<void>(r => appServer.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
});

beforeEach(() => {
  mock.timers.reset();
  cancelAllPlayEntryWalks();
  clearSearchCache();
  clearReadyCache();
  forgetDeadSources();
  nzbHits = 0;
  heldNzb = [];
  Object.assign(configData, {
    survey: false,
    devDiagnostics: false,
    searchConfig: {},
    play: { ...saved.play, whenToResolve: 'on-results' },
    indexers: [{
      name: 'Only', url: `${nzbBase}/api`, apiKey: 'k', enabled: true, local: true,
      caps: { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] },
    }],
  });
  setKaijuBackendForTests({
    id: 'kaiju',
    label: 'Yamata Reactor',
    capabilities: { playEntry: true },
    status: async () => ({ ok: true, message: 'ok' }),
    findPrepared: async () => null,
    stillPrepared: async () => true,
    check: async () => ({ inArchive: false, name: 'movie.mkv', numbers: {} }),
    prepare: async (s: { title: string }) => ({ nzoId: 'n1', videoPath: `vid-${s.title}`, videoSize: 1024 }),
    probe: async () => {},
    mediaRequest: (videoPath: string) => ({ url: new URL(`http://127.0.0.1/v1/stream/${videoPath}`), headers: {} }),
  } as never);
});

after(() => {
  mock.timers.reset();
  cancelAllPlayEntryWalks();
  axios.interceptors.request.eject(lookups);
  setKaijuBackendForTests(null);
  appServer.closeAllConnections();
  appServer.close();
  nzbServer.closeAllConnections();
  nzbServer.close();
  Object.assign(configData, saved);
  redirected.restore();
});

test('playingFile: closing a concurrent Range probe keeps playsNow true past 5 minutes while the main stream stays open', () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-31T12:00:00Z') });
  const main = videoSending('film-a');
  const probe = videoSending('film-a');
  probe(); // short MKV cue probe finishes 50 ms later
  mock.timers.tick(6 * 60_000);
  assert.equal(playsNow('film-a'), true, 'main stream is still open past 5 minutes');
  main();
  assert.equal(playsNow('film-a'), true, 'within 5-minute tail after last stream closes');
  mock.timers.tick(5 * 60_000);
  assert.equal(playsNow('film-a'), false, 'expired after 5 minutes with no open streams');
});

test('Survey on: cold press redirects 302 to /play/v?survey=1 with zero NZB grabs, and /play/v?survey=1 serves 200 and 206 video bytes', async () => {
  configData.survey = true;
  const src = { nzbUrl: `${nzbBase}/cold.nzb`, title: 'Cold.Film.2020.1080p.WEB.H264-GRP', indexerName: 'Only' };
  const [ref] = linkRefsOf([src]);
  const env = encodeTileEnvelope({ ref, ty: 'm', id: 'tt9990001' });

  const r = await fetch(`${baseUrl}/${LAPTOP}/play/stream/cold.mkv?t=${env}`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const loc = r.headers.get('location') ?? '';
  assert.match(loc, new RegExp(`/${LAPTOP}/play/v\\?survey=1$`));
  assert.equal(nzbHits, 0, 'no NZB downloaded');

  const expected = fs.readFileSync(SURVEY_VIDEO_PATH);
  const full = await fetch(loc);
  assert.equal(full.status, 200);
  assertBytes(Buffer.from(await full.arrayBuffer()), expected);

  const partial = await fetch(loc, { headers: { Range: 'bytes=0-1023' } });
  assert.equal(partial.status, 206);
  assertBytes(Buffer.from(await partial.arrayBuffer()), expected.subarray(0, 1024));
});

test('Survey on: pressing an entry from a Survey-built list still redirects to /play/v?survey=1 even right after an earlier play', async () => {
  const src = { nzbUrl: `${nzbBase}/played.nzb`, title: 'Played.Film.2020.1080p.WEB.H264-GRP', indexerName: 'Only' };
  const playCtx = { sessionKey: `${LAPTOP}:movie:tt9990002`, manifestKey: LAPTOP, type: 'movie' as const, imdbId: 'tt9990002' };
  // Simulate a prior play whose video just streamed within the last minute.
  const end = videoSending(`vid-${src.title}`);
  end();
  createRegenerationGroup('pre-group', [src], playCtx, false);
  const [ref] = linkRefsOf([src]);
  // Pre-Survey press caches delivery and resolves normally.
  const preEnv = encodeTileEnvelope({ ref, ty: 'm', id: 'tt9990002', fbg: 'pre-group' });
  const preRes = await fetch(`${baseUrl}/${LAPTOP}/play/stream/played.mkv?t=${preEnv}`, { redirect: 'manual' });
  assert.equal(preRes.status, 302);
  assert.match(preRes.headers.get('location') ?? '', /\/play\/v\?path=/);

  // Now Survey turns on and a Survey list builds a new group for the same title.
  configData.survey = true;
  createRegenerationGroup('survey-group', [src], playCtx, true);
  const surveyTileEnv = encodeTileEnvelope({ ref, ty: 'm', id: 'tt9990002', fbg: 'survey-group' });
  const tileRes = await fetch(`${baseUrl}/${LAPTOP}/play/stream/played.mkv?t=${surveyTileEnv}`, { redirect: 'manual' });
  assert.equal(tileRes.status, 302);
  assert.match(tileRes.headers.get('location') ?? '', /\/play\/v\?survey=1$/);

  const surveyHuntEnv = encodeTileEnvelope({ sk: playCtx.sessionKey, fbg: 'survey-group' });
  const huntRes = await fetch(`${baseUrl}/${LAPTOP}/play/stream/play-entry?t=${surveyHuntEnv}`, { redirect: 'manual' });
  assert.equal(huntRes.status, 302);
  assert.match(huntRes.headers.get('location') ?? '', /\/play\/v\?survey=1$/);
});

test('Survey on: an already-playing pre-Survey video with concurrent Range requests keeps playing past 5 minutes', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-31T12:00:00Z') });
  const src = { nzbUrl: `${nzbBase}/active.nzb`, title: 'Active.Film.2020.1080p.WEB.H264-GRP', indexerName: 'Only' };
  const playCtx = { sessionKey: `${LAPTOP}:movie:tt9990003`, manifestKey: LAPTOP, type: 'movie' as const, imdbId: 'tt9990003' };
  createRegenerationGroup('active-group', [src], playCtx, false);
  const [ref] = linkRefsOf([src]);
  const env = encodeTileEnvelope({ ref, ty: 'm', id: 'tt9990003', fbg: 'active-group' });

  const first = await fetch(`${baseUrl}/${LAPTOP}/play/stream/active.mkv?t=${env}`, { redirect: 'manual' });
  assert.equal(first.status, 302);
  assert.match(first.headers.get('location') ?? '', /\/play\/v\?path=/);

  const mainStream = videoSending(`vid-${src.title}`);
  const cueProbe = videoSending(`vid-${src.title}`);
  cueProbe(); // closes right away while mainStream keeps streaming
  configData.survey = true;
  mock.timers.tick(6 * 60_000);

  const reconnect = await fetch(`${baseUrl}/${LAPTOP}/play/stream/active.mkv?t=${env}`, { redirect: 'manual' });
  assert.equal(reconnect.status, 302);
  assert.match(reconnect.headers.get('location') ?? '', /\/play\/v\?path=/, 'active playback continues instead of redirecting to survey video');
  mainStream();
});

test('stopUnpressed aborts unpressed Ambush sessions while sparing a claimed waiting press', async () => {
  const settings = {
    whenToResolve: 'on-results' as const, candidateCount: 1,
    waitTimes: { movies: 30_000, tv: 30_000, seasonPack: 30_000 },
    oddNamesLookedUp: 'before-list' as const, clickedFails: 'pulse-hunt' as const, slowClickSeconds: 5,
  };
  const ambushKey = `${LAPTOP}:movie:tt9990010`;
  const pressKey = `${LAPTOP}:movie:tt9990011`;
  const ambushRun = playEntryFromCandidates(
    { sessionKey: ambushKey, manifestKey: LAPTOP, type: 'movie', imdbId: 'tt9990010' },
    [{ nzbUrl: `${nzbBase}/hold-ambush.nzb`, title: 'Hold.Ambush.2020.1080p.WEB.H264-GRP', indexerName: 'Only', flow: 'sure' }],
    settings,
  );
  const pressRun = playEntryFromCandidates(
    { sessionKey: pressKey, manifestKey: LAPTOP, type: 'movie', imdbId: 'tt9990011' },
    [{ nzbUrl: `${nzbBase}/hold-press.nzb`, title: 'Hold.Press.2020.1080p.WEB.H264-GRP', indexerName: 'Only', flow: 'sure' }],
    settings,
  );
  claimSession(pressKey);
  while (heldNzb.length < 2) await new Promise(r => setImmediate(r));
  assert.equal(pressWaitsOn(pressKey), true);
  assert.equal(pressWaitsOn(ambushKey), false);

  stopUnpressed();
  await ambushRun;
  assert.equal(pressWaitsOn(pressKey), true, 'claimed waiting press stays alive');

  while (heldNzb.length) heldNzb.shift()!();
  await pressRun;
  const resolved = await getSessionPromise(pressKey);
  assert.equal(resolved?.videoPath, 'vid-Hold.Press.2020.1080p.WEB.H264-GRP');
});

test('Survey on: streamsFor with Ambush on (whenToResolve: on-results) starts no Ambush and grabs no NZB', async () => {
  configData.survey = true;
  configData.play = { ...configData.play, whenToResolve: 'on-results' };
  const res = await requestContext.run({ baseUrl, pathPrefix: '', manifestKey: LAPTOP }, () => streamsFor('movie', 'tt8801001'));
  assert.ok(res.streams.length > 0);
  await new Promise(r => setImmediate(r));
  assert.equal(getSessionPromise(`${LAPTOP}:movie:tt8801001`), null, 'no Ambush session started');
  assert.equal(nzbHits, 0, 'no NZB grabbed by Ambush');
});
