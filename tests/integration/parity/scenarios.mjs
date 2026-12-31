// Parity scenarios: one shared set, that every Backend put behind the Backend slot must pass.
// Each scenario drives Codename: Kaiju's real stream route over HTTP and asserts only on what the player receives and on
// what the fake Backend and its indexer were asked: `grabsFor` NZBs fetched, `preparesFor` prepares asked for (a
// Backend's check can be one), `handedFor` hand-overs to play.
import assert from 'node:assert/strict';
import { assertBytes } from './bytes.mjs';
import { linkContents } from './links.mjs';
import { scrambledRarSet } from './fake-nntp.mjs';

const mediaFor = tag => Buffer.from(`Codename: Kaiju parity bytes for ${tag}: 0123456789abcdefghijklmnopqrstuvwxyz`);

function streamUrl(kaiju, nzbUrl, title) {
  const t = linkContents({ nzbUrl, title, indexerName: 'Parity' }, { ty: 'movie' });
  return `${kaiju}/stremio/synthetic-manifest/play/stream/movie.mkv?t=${t}`;
}

async function play(url, range) {
  const res = await fetch(url, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(10000) });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

function seriesUrl(kaiju, nzbUrl, title, season, episode, pack) {
  const t = linkContents({ nzbUrl, title, indexerName: 'Parity' }, { ty: 'series', season, episode, ...(pack ? { seasonpack: 1, epcount: 3 } : {}) });
  return `${kaiju}/stremio/synthetic-manifest/play/stream/series.mkv?t=${t}`;
}

const grabsFor = (backend, tag) => backend.grabs.filter(g => g.tag === tag).length;
/** Played once: its NZB fetched once and the Source handed over once. */
const assertPlayedOnce = (backend, tag) =>
  assert.deepEqual([grabsFor(backend, tag), backend.handedFor(tag)], [1, 1], `${tag}: one NZB fetched, handed over once`);

export const scenarios = [
  {
    id: 'movie-plays',
    async run({ kaiju, backend }) {
      const media = mediaFor('movie');
      const title = 'Codename.Kaiju.Parity.Movie.2026.2160p.WEB-DL.H265';
      const nzb = backend.addMovie('movie', title, media);
      const r = await play(streamUrl(kaiju, nzb, title));
      assert.equal(r.status, 200, 'movie should play');
      assertBytes(r.body, media, 'delivered bytes should match the Backend media');
      assertPlayedOnce(backend, 'movie');
      // Codename: Kaiju grabs the NZB itself and hands that over; the Backend never gets the link.
      assert.ok(backend.nzbsFor('movie').every(x => x.startsWith('<?xml')), 'the Backend gets the NZB itself');
      assert.ok(!JSON.stringify(backend.calls).includes(nzb), 'and never its link');
    },
  },
  {
    // A release name that ends in a video extension is still a release: its Source must play.
    id: 'video-extension-name-plays',
    async run({ kaiju, backend }) {
      const media = mediaFor('mkvname');
      const title = 'Codename.Kaiju.Parity.MkvName.2026.2160p.WEB-DL.H265-GRP.mkv';
      const nzb = backend.addMovie('mkvname', title, media);
      const r = await play(streamUrl(kaiju, nzb, title));
      assert.equal(r.status, 200, 'a Source whose release name ends in .mkv should play');
      assertBytes(r.body, media, 'delivered bytes should match the Backend media');
      assertPlayedOnce(backend, 'mkvname');
    },
  },
  {
    // A sample or another video can come before the film in a release. The film plays, and so does a film with "Sample" in its own title.
    id: 'film-plays-not-its-sample',
    async run({ kaiju, backend }) {
      for (const [tag, title, beside] of [
        ['besidefilm', 'Codename.Kaiju.Parity.Unabomber.2026.2160p.WEB-DL.H265', 'A.Sample.mkv'],
        ['namedfilm', 'Codename.Kaiju.Parity.The.Sample.2026.2160p.WEB-DL.H265', 'Making.Of.mkv'],
      ]) {
        const media = mediaFor(tag);
        const nzb = backend.addMovieBeside(tag, title, media, beside, mediaFor(`${tag}-other`));
        const r = await play(streamUrl(kaiju, nzb, title));
        assert.equal(r.status, 200, `${title} should play`);
        assertBytes(r.body, media, `${title}: the film, not ${beside}`);
      }
    },
  },
  {
    id: 'byte-range-206',
    async run({ kaiju, backend }) {
      const media = mediaFor('range');
      const title = 'Codename.Kaiju.Parity.Range.2026.1080p.WEB-DL.H264';
      const nzb = backend.addMovie('range', title, media);
      const r = await play(streamUrl(kaiju, nzb, title), 'bytes=10-29');
      assert.equal(r.status, 206, 'range request should return 206');
      assertBytes(r.body, media.subarray(10, 30), 'range body should be the requested slice');
      assert.equal(r.headers.get('content-range'), `bytes 10-29/${media.length}`);
    },
  },
  {
    // A range past the end is NOT answered
    // with 416. Codename: Kaiju retries without Range and serves the whole file
    // from byte 0, so a player carrying a stale seek position across a Source
    // switch still recovers. Every Backend must match this.
    id: 'bad-range-full-file',
    async run({ kaiju, backend }) {
      const media = mediaFor('badrange');
      const title = 'Codename.Kaiju.Parity.BadRange.2026.1080p.WEB-DL.H264';
      const nzb = backend.addMovie('badrange', title, media);
      const r = await play(streamUrl(kaiju, nzb, title), `bytes=${media.length + 100}-`);
      assert.equal(r.status, 200, 'range past the end should fall back to the whole file');
      assertBytes(r.body, media, 'fallback body should be the whole file from byte 0');
    },
  },
  {
    // A Source the Backend already prepared is not prepared a second time.
    id: 'already-prepared',
    async run({ kaiju, backend }) {
      const media = mediaFor('again');
      const title = 'Codename.Kaiju.Parity.Again.2026.1080p.WEB-DL.H264';
      const nzb = backend.addMovie('again', title, media);
      const url = streamUrl(kaiju, nzb, title);
      const first = await play(url);
      assert.equal(first.status, 200, 'first play should work');
      const asked = backend.preparesFor('again');
      const second = await play(url);
      assert.equal(second.status, 200, 'second play should work');
      assertBytes(second.body, media, 'second play should deliver the same bytes');
      assert.equal(backend.preparesFor('again'), asked, 'an already-prepared Source must not be prepared again');
      assertPlayedOnce(backend, 'again');
    },
  },
  {
    id: 'episode-plays',
    async run({ kaiju, backend }) {
      const media = mediaFor('episode');
      const title = 'Codename.Kaiju.Parity.Show.S02E05.1080p.WEB-DL.H264';
      const nzb = backend.addSeries('episode', title, [{ season: 2, episode: 5, media }]);
      const r = await play(seriesUrl(kaiju, nzb, title, 2, 5, false));
      assert.equal(r.status, 200, 'single-episode Source should play');
      assertBytes(r.body, media);
      assertPlayedOnce(backend, 'episode');
    },
  },
  {
    // The pack holds three episodes; the player asked for E03 and must get E03's bytes.
    id: 'season-pack',
    async run({ kaiju, backend }) {
      const eps = [1, 2, 3].map(e => ({ season: 1, episode: e, media: mediaFor(`pack-e${e}`) }));
      const title = 'Codename.Kaiju.Parity.Pack.S01.1080p.WEB-DL.H264';
      const nzb = backend.addSeries('pack', title, eps);
      const r = await play(seriesUrl(kaiju, nzb, title, 1, 3, true));
      assert.equal(r.status, 200, 'season pack should play');
      assertBytes(r.body, eps[2].media, 'the requested episode, not another one');
      assertPlayedOnce(backend, 'pack');
      // The Backend is told which episode to pick.
      const { season, episode } = backend.prepares.at(-1).episode;
      assert.deepEqual({ season, episode }, { season: 1, episode: 3 });
    },
  },
  {
    // Scrambled RAR set: RAR5 parts named only by numbers, shuffled, starting at .10 like a real set. The Backend puts
    // the parts in order itself, so it gets the NZB as the indexer gave it.
    id: 'scrambled-rar-set-plays',
    async run({ kaiju, backend }) {
      const media = mediaFor('scrambled');
      const title = 'Codename.Kaiju.Parity.Scrambled.2026.2160p.WEB-DL.H265';
      const set = scrambledRarSet({ base: '9f3c1a7e5b2d4c6e8a0b', parts: 12, startAt: 10, tag: 'scrambled' });
      const nzb = backend.addScrambled('scrambled', title, media, set);
      const r = await play(streamUrl(kaiju, nzb, title));
      assert.equal(r.status, 200, 'Scrambled RAR set should play');
      assertBytes(r.body, media, 'delivered bytes should match the Backend media');
      assertPlayedOnce(backend, 'scrambled');
      assert.ok(backend.nzbsFor('scrambled').every(x => x === set.nzb), 'the NZB is handed over with nothing changed');
    },
  },
];

/** The failure video is a long video/mp4, much bigger than the synthetic media. */
function assertFailureVideo(r, media) {
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'video/mp4', 'player should get the failure video');
  assert.ok(r.body.length > media.length, 'failure video is not the Backend media');
}

const failureScenarios = [
  {
    // A clicked Source is checked before it is played. A dead Source is never handed over; the player gets the
    // failure video.
    id: 'clicked-dead-source-never-handed-over',
    async run({ kaiju, backend }) {
      const title = 'Codename.Kaiju.Parity.DeadClick.2026.1080p.WEB-DL.H264';
      const nzb = backend.addMovie('deadclick', title, mediaFor('deadclick'), { dead: true });
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), mediaFor('deadclick'));
      assert.ok(backend.preparesFor('deadclick') > 0, 'it was checked');
      assert.equal(backend.handedFor('deadclick'), 0, 'a Source the check found dead must not be handed over');
    },
  },
  {
    // A Source the Backend rejects: failure video, then marked dead (the repeat is
    // answered without asking the Backend again).
    id: 'rejected-source-failure-video-and-dead',
    async run({ kaiju, backend }) {
      const title = 'Codename.Kaiju.Parity.Rejected.2026.1080p.WEB-DL.H264';
      const nzb = backend.addRefused('rejected', title);
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), mediaFor('rejected'));
      const asked = backend.preparesFor('rejected');
      assert.ok(asked > 0);
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), mediaFor('rejected'));
      assert.equal(backend.preparesFor('rejected'), asked, 'a dead Source should not be asked for again');
    },
  },
  {
    // The Backend gave up because the providers were too slow: that is not the Source's fault. The player gets the
    // failure video, and the next press asks for it again.
    id: 'never-ready-failure-video-not-dead',
    async run({ kaiju, backend }) {
      const title = 'Codename.Kaiju.Parity.NeverReady.2026.1080p.WEB-DL.H264';
      const nzb = backend.addNeverReady('neverready', title);
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), mediaFor('neverready'));
      const asked = backend.preparesFor('neverready');
      assert.ok(!backend.calls.some(c => c.method === 'DELETE'), 'too slow is not a cancel');
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), mediaFor('neverready'));
      assert.ok(backend.preparesFor('neverready') > asked, 'a Source that was too slow is asked for again');
      assert.equal(backend.handedFor('neverready'), 0);
    },
  },
  {
    // Backend down: the player gets the failure video but the Source is NOT dead,
    // so it plays once the Backend is back.
    id: 'unreachable-backend-not-dead',
    async run({ kaiju, backend }) {
      const media = mediaFor('unreachable');
      const title = 'Codename.Kaiju.Parity.Unreachable.2026.1080p.WEB-DL.H264';
      const nzb = backend.addMovie('unreachable', title, media);
      backend.setDown(true);
      try {
        assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), media);
      } finally {
        backend.setDown(false);
      }
      const r = await play(streamUrl(kaiju, nzb, title));
      assert.equal(r.status, 200);
      assertBytes(r.body, media, 'Source should play once the Backend is reachable');
    },
  },
  // First byte fails with the providers unavailable, or the Backend drops the connection: failure video, but the Source
  // is NOT dead; once the Backend can serve the file the same Source plays.
  ...[['first-byte-unavailable-not-dead', 'unavailable'], ['first-byte-dropped-not-dead', 'drop']].map(([id, fault]) => ({
    id,
    async run({ kaiju, backend }) {
      const tag = `fb-${fault}`;
      const media = mediaFor(tag);
      const title = `Codename.Kaiju.Parity.FirstByte.${fault}.2026.1080p.WEB-DL.H264`;
      const nzb = backend.addFirstByteFault(tag, title, media, fault);
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), media);
      backend.setFirstByteFault(tag, null);
      const r = await play(streamUrl(kaiju, nzb, title));
      assert.equal(r.status, 200, 'the Source should still be alive after a first byte failure');
      assertBytes(r.body, media, 'Source should play once the file can be read');
    },
  })),
  {
    // First byte answers 404: a bad Source, marked dead as before. The repeat
    // is answered without asking the Backend again, even once the file is readable.
    id: 'first-byte-404-dead',
    async run({ kaiju, backend }) {
      const media = mediaFor('fb-404');
      const title = 'Codename.Kaiju.Parity.FirstByte.NotFound.2026.1080p.WEB-DL.H264';
      const nzb = backend.addFirstByteFault('fb-404', title, media, 'missing');
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), media);
      const asked = backend.preparesFor('fb-404');
      backend.setFirstByteFault('fb-404', null);
      assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), media);
      assert.equal(backend.preparesFor('fb-404'), asked, 'a 404 at the first byte should mark the Source dead');
    },
  },
  {
    // Indexer unavailable: the NZB grab gets a 429, so the player
    // gets the failure video, but the Source is NOT dead and nothing reached the
    // Backend; once the indexer answers again the same Source plays.
    id: 'indexer-unavailable-not-dead',
    async run({ kaiju, backend, playsEnded, noneRests }) {
      const media = mediaFor('ratelimited');
      const title = 'Codename.Kaiju.Parity.RateLimited.2026.1080p.WEB-DL.H264';
      const nzb = backend.addMovie('ratelimited', title, media);
      for (const status of [429, 503]) {
        backend.setIndexerDown(status);
        try {
          assertFailureVideo(await play(streamUrl(kaiju, nzb, title)), media);
        } finally {
          backend.setIndexerDown(0);
        }
        assert.equal(backend.preparesFor('ratelimited'), 0, `nothing should reach the Backend without an NZB (indexer ${status})`);
        await playsEnded(); // a click before that joins this play's Walk, which skips the indexer that refused
        await noneRests();
      }
      const r = await play(streamUrl(kaiju, nzb, title));
      assert.equal(r.status, 200, 'the Source should play once the indexer answers again');
      assertBytes(r.body, media);
      assert.equal(backend.handedFor('ratelimited'), 1);
    },
  },
  {
    // Every Backend logs the same shared steps, once each per play, one parseable line per step. The check comes first;
    // the one request covers the NZB's upload and its prepare, so its import_wait says so.
    id: 'step-timing-lines',
    async run({ kaiju, backend }) {
      const media = mediaFor('steptiming');
      const title = 'Codename.Kaiju.Parity.StepTiming.2026.1080p.WEB-DL.H264';
      const nzb = backend.addMovie('steptiming', title, media);
      const lines = [];
      const saved = console.log;
      console.log = (...a) => { lines.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
      let r;
      try { r = await play(streamUrl(kaiju, nzb, title)); } finally { console.log = saved; }
      assert.equal(r.status, 200, 'movie should play');
      const recs = lines.filter(l => l.startsWith('[KAIJU-STEP] ')).map(l => JSON.parse(l.slice('[KAIJU-STEP] '.length)));
      const mine = recs.filter(x => x.title === title || x.step === 'first_byte');
      const stepsOf = name => mine.filter(x => x.step === name);
      for (const name of ['play_check', 'nzb_fetch', 'import_wait', 'first_byte']) assert.equal(stepsOf(name).length, 1, `${name} should be logged once`);
      assert.equal(stepsOf('play_check')[0].ok, true);
      assert.equal(stepsOf('nzb_fetch')[0].source, 'Parity');
      assert.equal(stepsOf('upload').length, 0, 'no separate upload step');
      assert.equal(stepsOf('import_wait')[0].includes_upload, true);
      assert.ok(stepsOf('import_wait')[0].job, 'the job has a name');
      assert.equal(stepsOf('first_byte')[0].job, stepsOf('import_wait')[0].job, 'the first byte is of the same job');
      for (const x of mine) assert.equal(typeof x.ms, 'number');
      assert.doesNotMatch(lines.filter(l => l.startsWith('[KAIJU-STEP] ')).join('\n'), /apikey|api_key|https?:\/\//i, 'step lines carry no key or URL');
    },
  },
];
scenarios.push(...failureScenarios);

/** Run every scenario against one fake Backend. Returns per-scenario results. */
export async function runParity({ kaiju, backend, playsEnded, noneRests }) {
  const results = [];
  for (const s of scenarios) {
    const before = backend.calls.length;
    try {
      await s.run({ kaiju, backend, playsEnded, noneRests });
      results.push({ id: s.id, status: 'pass' });
    } catch (e) {
      results.push({ id: s.id, status: 'fail', error: String(e), calls: backend.calls.slice(before).slice(-15) });
    }
  }
  return results;
}
