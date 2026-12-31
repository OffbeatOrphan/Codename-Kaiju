// The world the Play-time check's suites play in: Codename: Kaiju with Regeneration on, the default setup.
// The stream list is asked for through the addon's stream route and a fake indexer (as in discovery-stream),
// then played through the real play routes against the fake Yamata Reactor (fake-reactor.mjs), which asks the fake news
// server for each Source's articles. Application modules are real; indexer, news server and Backend are fake.
// One setup for every suite that plays in it (parity-play-time-check, parity-play-time-failures, parity-keep-alive,
// parity-go-back-preparing, parity-go-back-ready).
import { noneRests } from './no-rests.mjs';
import fs from 'node:fs';
import { createFakeReactor } from './fake-reactor.mjs';
import { useFakeNews } from './fake-nntp.mjs';
import { createFakeTvdb } from './fake-tvdb.mjs';
import { createFakeCinemeta } from './fake-cinemeta.mjs';
import { createFakeTmdb } from './fake-tmdb.mjs';
import { createFakeAnilist } from './fake-anilist.mjs';
import { createFakeAnimeLists } from './fake-anime-lists.mjs';

export const PLAY_TIME_BOUNDARIES = ['Fake indexer answers every search with the Sources a scenario offers for that IMDB id or name query', 'Fake news server holds the articles of healthy Sources only', 'Fake TVDB knows the shows a scenario adds and the 15 proof titles', 'Fake TMDB, AniList and the offline anime lists answer from replies captured for the 15 proof titles', 'Fake Yamata Reactor prepares at once unless a scenario slows it', 'Synthetic media bytes, not decodable video'];

/**
 * A Newznab indexer that answers a search with the Sources offered for its IMDB id, and a name query with those
 * offered for its text (`offerByName`, none unless offered); `searches` says when each came.
 * With `refuseGrabs` it also hands out its own NZB links (`nzbLink`) and refuses every grab of them, as an indexer at
 * its download limit does: `{ status: 429 }`, or `{ status: 200, body }` with a Newznab error payload as the body;
 * `grabbedTags` lists the tags of the grabs asked for (the fake Reactor's `grabs` holds each grab's times).
 * Without `refuseGrabs` it serves the copies it was given (`copy`, a Release's Source on this indexer): the same
 * NZB as the upload's link on the suite's indexer; a copy set to refuse (`refuse`) answers as `refuseGrabs` does, and a
 * link it does not know answers 404, as an indexer does for a removed NZB.
 * `slow(ms)` makes it answer every search that long after it was asked (0: at once), as a slower indexer does;
 * `Infinity` holds every answer until it is slowed less, which sends the held ones at once, so a test orders events
 * by it rather than by the clock. Each search's `answered` says when its answer went out.
 * `names` lists each search by name as asked ({ t, q, season, ep }), so a scenario sees the names Codename: Kaiju asked by.
 * Each search's `ids` are the IDs it was asked by, by their Newznab parameter (`{ tvdbid: '81189' }`; none for a name query).
 * Each search's `ua` is the User-Agent it came with (indexers see `Codename-Kaiju/<version>`).
 * `refuseSearches(how)` answers every search so from then on (`{ status: 500 }`, or `{ status: 200, body }` with a
 * Newznab error payload, such as "limit reached"), still counting it in `searches`; undefined answers again.
 * `answerCaps(xml)` answers `t=caps` with these caps (not counted as a search); without it a caps request is a search.
 * `down(on)` drops every request with no answer while on, as an address nothing listens on yet does (Codename:
 * Kaiju may start before an indexer).
 */
async function createFakeIndexer(listen, { refuseGrabs } = {}) {
  const offers = new Map(); // imdb id without "tt" -> [{ title, link, size }]
  const named = new Map(); // a name query's text (`q`) -> [{ title, link, size }]
  const requests = [];
  const searches = []; // { imdbid, ids, at, answered, ua }
  const names = []; // { t, q, season, ep }
  const held = []; // answers of searches held until the indexer is slowed less (see `slow`)
  const grabbedTags = [];
  let delayMs = 0;
  let searchRefusal; // how every search is answered while the indexer refuses them (refuseSearches)
  let capsXml; // the caps `t=caps` is answered with (answerCaps)
  let isDown = false; // every request dropped unanswered (down)
  const copies = new Map(); // tag -> { from: the upload's NZB link, refuse?: { status, body? } }
  const xml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const refuse = (res, how) => {
    if (how.body) {
      res.writeHead(how.status, { 'Content-Type': 'application/xml' });
      res.end(how.body);
    } else {
      res.writeHead(how.status, { 'Retry-After': '3600' });
      res.end('download limit reached');
    }
  };
  const url = await listen(async (req, res) => {
    if (isDown) { req.socket.destroy(); return; }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (capsXml && u.searchParams.get('t') === 'caps') {
      requests.push('caps');
      res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
      res.end(capsXml);
      return;
    }
    if (u.pathname.endsWith('.nzb')) {
      const tag = u.pathname.slice(1, -4);
      grabbedTags.push(tag);
      if (refuseGrabs) { refuse(res, refuseGrabs); return; }
      const copy = copies.get(tag);
      if (!copy) { res.writeHead(404); res.end(); return; }
      if (copy.refuse) { refuse(res, copy.refuse); return; }
      const nzb = await fetch(copy.from, { headers: { 'x-fake-copy': '1' } }).then(r => r.text());
      res.writeHead(200, { 'Content-Type': 'application/x-nzb' });
      res.end(nzb);
      return;
    }
    requests.push(u.searchParams.get('t'));
    const ids = Object.fromEntries([...u.searchParams].filter(([k]) => /^(imdb|tmdb|tvdb|tvmaze)id$/.test(k)));
    const search = { imdbid: u.searchParams.get('imdbid'), ids, at: Date.now(), answered: undefined, ua: req.headers['user-agent'] };
    searches.push(search);
    if (u.searchParams.get('q')) names.push({ t: u.searchParams.get('t'), q: u.searchParams.get('q'), season: u.searchParams.get('season'), ep: u.searchParams.get('ep') });
    if (searchRefusal) { search.answered = Date.now(); refuse(res, searchRefusal); return; }
    const q = u.searchParams.get('q');
    const items = (q === null ? offers.get(u.searchParams.get('imdbid')) : named.get(q)) ?? [];
    const cat = u.searchParams.get('t') === 'tvsearch' ? 5040 : 2040;
    res.setHeader('Content-Type', 'application/xml');
    const answer = `<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="${items.length}" offset="0"/>` +
      items.map(i => `<item><title>${xml(i.title)}</title><link>${xml(i.link)}</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>` +
        `<newznab:attr name="size" value="${i.size}"/><newznab:attr name="category" value="${cat}"/></item>`).join('') + '</channel></rss>';
    const send = () => { search.answered = Date.now(); res.end(answer); };
    if (delayMs === Infinity) held.push(send);
    else if (delayMs > 0) setTimeout(send, delayMs); else send();
  });
  return {
    url, requests, searches, names, grabbedTags, nzbLink: tag => `${url}/${tag}.nzb`,
    offer(imdbId, items) { offers.set(imdbId.replace(/^tt/, ''), items); },
    /** Answer the name query `q` (its exact text, e.g. "Show S01E02") with these Sources; others get none. */
    offerByName(q, items) { named.set(q, items); },
    refuseSearches(how) { searchRefusal = how; },
    answerCaps(xml) { capsXml = xml; },
    down(on) { isDown = on; },
    slow(ms) {
      delayMs = ms;
      if (ms !== Infinity) held.splice(0).forEach(send => send());
    },
    /** This indexer's copy of an upload whose NZB is at `from`: its own link. `refuse`: answer every grab of it so. */
    copy(tag, from, { refuse } = {}) { copies.set(tag, { from, refuse }); return `${url}/${tag}.nzb`; },
    /** Grabs of this copy answer so from now on (`{ status: 429 }`), or serve again (undefined). */
    refuseCopy(tag, how) { copies.get(tag).refuse = how; },
  };
}

/**
 * A switch on a fake title lookup source, so a scenario sees the list when it is slow or down: `hold(ms)` answers
 * each request that long after it came (0: at once), `down()` answers every request 503 until `up()`, and `answered()`
 * resolves once no held request is left unanswered. Returns { listen, hold, down, up, answered }: the fake listens
 * through `listen`.
 */
function sourceSwitch(listen) {
  let holdMs = 0, isDown = false, held = 0;
  let waiters = [];
  const done = () => { held--; if (held === 0) { const w = waiters; waiters = []; w.forEach(r => r()); } };
  return {
    listen: handler => listen((req, res) => {
      if (isDown) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('Service Unavailable'); return; }
      if (holdMs <= 0) return handler(req, res);
      held++;
      res.on('close', done);
      setTimeout(() => handler(req, res), holdMs);
    }),
    hold(ms) { holdMs = ms; },
    down() { isDown = true; },
    up() { isDown = false; },
    answered() { return held === 0 ? Promise.resolve() : new Promise(r => waiters.push(r)); },
  };
}

/**
 * Start Codename: Kaiju's real modules (from `root`/dist) with the fakes around them. Returns the world the scenarios take:
 * { root, kaiju, backend, reactor, news, indexer, second, refusing, limited, tvdb, cinemeta, tmdb, anilist, animeLists, tvmaze, list, forgetAnswers, config,
 * configData, stats, nzbFixture, load }; `load(path)` imports a module of Codename: Kaiju's (`play/walk`) for a
 * number it exports. `anime`: synthetic anime added to the offline lists (parity/fake-anime-lists.mjs, `added`), which
 * load at startup.
 */
export async function createPlayTimeWorld({ root, listen, anime }) {
  const load = p => import(root + '/dist/' + p + '.js');
  // Codename: Kaiju's address goes into the stream list's links (the request's baseUrl), so it listens first.
  let app;
  const kaiju = await listen((req, res) => app(req, res));
  const backend = await createFakeReactor(listen);
  const { config, configData } = await load('config/index');
  const news = await useFakeNews(configData, config);
  // Real archives (tests/fixtures/archives), copied next to the scenarios by in-namespace.sh.
  backend.useNews(news, { archiveFixture: name => fs.readFileSync(`${root}/fixtures/archives/${name}`) });
  const reactor = await backend.connect(load); // the app's side of it (src/backends/kaiju.ts)
  const indexer = await createFakeIndexer(listen);
  // Two more indexers that refuse every grab: one answers 429, one 200 with a Newznab error payload (code 500, its
  // request limit). Each joins the settings only in the scenarios that use it.
  const refusing = await createFakeIndexer(listen, { refuseGrabs: { status: 429 } });
  const limited = await createFakeIndexer(listen, { refuseGrabs: { status: 200, body: '<?xml version="1.0" encoding="UTF-8"?>\n<error code="500" description="Request limit reached"/>' } });
  // Caps saved as read, IMDb only: Kaiju Search asks each by IMDb and by name, and Codename: Kaiju does not ask the
  // fake for caps, which answers searches only; it answers a name query with nothing.
  const caps = { version: 2, movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q', 'imdbid'] };
  const indexerEntry = (name, url) => ({ name, url, apiKey: 'synthetic-indexer-key', enabled: true, caps });
  // A second indexer that serves its own links as the suite's does (Releases: the same upload on two indexers).
  const second = await createFakeIndexer(listen);
  second.entry = indexerEntry('Second', second.url);
  refusing.entry = indexerEntry('Refusing', refusing.url);
  limited.entry = indexerEntry('Limited', limited.url);
  Object.assign(configData, {
    indexers: [indexerEntry('Parity', indexer.url)],
    // The default setup: health checks on; everything else default. The Play entry
    // has no switch.
    healthChecks: { ...configData.healthChecks, enabled: true },
  });
  const fixture = name => JSON.parse(fs.readFileSync(`${root}/fixtures/${name}`, 'utf8'));
  // TVDB answers on loopback (the network is lo only); a scenario turns it on with the TVDB key (withTvdb). It knows the
  // shows a scenario adds and the 15 proof titles (their captured replies).
  // Each lookup source has its switch (sourceSwitch: `tvdb.source.hold(ms)`, `.down()`), as do Cinemeta and TMDB.
  const tvdbSource = sourceSwitch(listen);
  const tvdb = Object.assign(await createFakeTvdb(tvdbSource.listen, fixture('tvdb/proof-titles.json')), { source: tvdbSource });
  // Cinemeta on loopback too: it names the titles a scenario adds (cinemeta.add, a show cinemeta.addShow) and the 15
  // proof titles (their captured replies); the rest stay unnamed.
  const cinemetaSource = sourceSwitch(listen);
  const cinemeta = await createFakeCinemeta(cinemetaSource.listen, fixture('cinemeta/movie-tt7286456.json'), fixture('cinemeta/series-tt0804503.json'),
    fixture('cinemeta/proof-titles.json'));
  // TMDB, AniList and the offline anime lists: fakes from replies captured for the 15 proof titles
  // (tests/fixtures/tmdb, anilist, anime-lists). TMDB answers only with its key, which a scenario sets (withTmdb).
  cinemeta.source = cinemetaSource;
  const tmdbSource = sourceSwitch(listen);
  const tmdb = Object.assign(await createFakeTmdb(tmdbSource.listen, fixture('tmdb/proof-titles.json')), { source: tmdbSource });
  const anilist = await createFakeAnilist(listen, fixture('anilist/proof-titles.json'));
  const animeLists = await createFakeAnimeLists(listen, `${root}/fixtures/anime-lists`, anime);
  // TVmaze, which Codename: Kaiju asks nothing: an ID for any show, as its lookup by IMDb id answers one it knows.
  const tvmaze = { asked: [] };
  const tvmazeUrl = await listen((req, res) => {
    tvmaze.asked.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 4760, name: 'A synthetic show' }));
  });
  const { default: axios } = await import(root + '/node_modules/axios/index.js');
  axios.interceptors.request.use(cfg => {
    if (cfg.url) {
      cfg.url = animeLists.rewrite(cfg.url.replace('https://api4.thetvdb.com', tvdb.url).replace('https://v3-cinemeta.strem.io', cinemeta.url)
        .replace('https://api.themoviedb.org', tmdb.url).replace('https://graphql.anilist.co', anilist.url)
        .replace('https://api.tvmaze.com', tvmazeUrl));
    }
    return cfg;
  });
  // The offline anime lists load at startup, as server.ts loads them, from the fake lists.
  const { initAnimeDatabase } = await load('anime/animeDatabase');
  await initAnimeDatabase();
  const { default: express } = await import(root + '/node_modules/express/index.js');
  const { handleStream } = await load('play/streamHandler');
  const { createPlayStreamRoutes } = await load('routes/play');
  app = express();
  // The player's mount, as server.ts has it (Codename: Kaiju makes no self-request).
  app.use('/stremio/:manifestKey/play', createPlayStreamRoutes({ config, handleStream }));
  // Setup's Poke the Beast: its route as server.ts mounts it, with Poke the Beast as server.ts runs it; setup's lock is open.
  const { createSetupRoutes } = await load('routes/setup');
  const { tryIt } = await load('setup/tryIt');
  app.use('/api/setup', createSetupRoutes({ getSetupState: () => ({ installUnlocked: true }), tryIt, finish: () => {} }));
  const { streamsFor } = await load('addon/index');
  const { requestContext } = await load('requestContext');
  /** The stream list a player gets for a title (Stremio id, e.g. tt0000001 or tt0000002:1:2). */
  const list = async (type, id) => {
    const out = await requestContext.run({ baseUrl: kaiju, pathPrefix: '/stremio', manifestKey: 'synthetic-manifest' }, () => streamsFor(type, id));
    return out.streams;
  };
  /** Forget the indexers' kept answers, as 30 minutes do: the same search is sent again. What else is saved stays. */
  const { clearKeptSearches: forgetAnswers } = await load('indexers/searchCache');
  // Codename: Kaiju's stats (config/stats.json): a scenario that sets which indexer's NZB downloads were fastest starts them fresh.
  const stats = await load('statsTracker');
  // Captured NZBs (tests/fixtures/nzbs, scrubbed), copied next to the scenarios by in-namespace.sh.
  const nzbFixture = name => fs.readFileSync(`${root}/fixtures/nzbs/${name}`, 'utf8');
  return { root, kaiju, backend, reactor, news, indexer, second, refusing, limited, tvdb, cinemeta, tmdb, anilist, animeLists, tvmaze, list, forgetAnswers, config, configData, stats, nzbFixture, load, noneRests: () => noneRests(load) };
}
