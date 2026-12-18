// A fake Cinemeta (Stremio's title metadata) on loopback, so a scenario's title has a name and a year, as a real list
// has (Search Flow judges each release against them). It answers only the titles a scenario adds, with the
// reply captured from Cinemeta (tests/fixtures/cinemeta/), the title's own fields replaced; any other ID gets 404
// with Cinemeta's HTML page, so a title no scenario adds stays unnamed, as before there was a fake. A show is
// answered from the captured show reply, its videos made the show's episodes in Cinemeta's layout.
// Its catalog search by name answers the added titles of exactly that name (the name lookup's).
// It also answers the 15 proof titles (films and shows) with Cinemeta's own replies, captured for them
// (tests/fixtures/cinemeta/proof-titles.json, `{ path: reply }`), unless a scenario adds the same ID.

/** `capture`: the captured film reply ({ meta }); `showCapture`: the captured show reply; `proofTitles`: Cinemeta's
 *  replies by path (`/meta/series/tt….json`). Returns
 *  { url, add(imdbId, { name, year }), addShow(imdbId, { name, year, episodes: [{ season, episode }], country?, genres? }) }. */
export async function createFakeCinemeta(listen, capture, showCapture, proofTitles = {}) {
  const titles = new Map();
  const shows = new Map();
  const searched = []; // each catalog search's name, as asked
  const url = await listen((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    // A search by name (the name lookup, when no TMDB or TVDB key is set): the added titles of exactly that name,
    // as Cinemeta's catalog lists them. Written from the fields a trial recorded of real
    // answers (id, imdb_id, name, releaseInfo); no capture holds a whole reply.
    const search = /^\/catalog\/(movie|series)\/top\/search=([^/]+)\.json$/.exec(path);
    if (search) {
      searched.push(decodeURIComponent(search[2]));
      const query = decodeURIComponent(search[2]).toLowerCase();
      const metas = [...(search[1] === 'movie' ? titles : shows)].filter(([, t]) => t.name.toLowerCase() === query)
        .map(([id, t]) => ({ id, imdb_id: id, type: search[1], name: t.name, releaseInfo: t.year }));
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ metas }));
      return;
    }
    const m = /^\/meta\/(movie|series)\/([^/]+)\.json$/.exec(path);
    const t = m && (m[1] === 'movie' ? titles : shows).get(m[2]);
    if (!t && proofTitles[path]) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(proofTitles[path]));
      return;
    }
    if (!t) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot GET ${path.replace(/^\/meta/, '')}</pre>\n</body>\n</html>\n`);
      return;
    }
    const reply = m[1] === 'movie' ? capture : showCapture;
    const meta = { ...reply.meta, id: m[2], imdb_id: m[2], name: t.name, releaseInfo: t.year, year: t.year, behaviorHints: { ...reply.meta.behaviorHints, defaultVideoId: m[2] },
      ...(t.country ? { country: t.country } : {}), ...(t.genres ? { genres: t.genres } : {}) };
    if (m[1] === 'series') {
      const like = reply.meta.videos.find(v => v.season > 0);
      meta.videos = t.episodes.map(e => ({ ...like, name: `Episode ${e.episode}`, season: e.season, number: e.episode, episode: e.episode, id: `${m[2]}:${e.season}:${e.episode}` }));
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ...reply, meta }));
  });
  return {
    url,
    searched,
    add(imdbId, { name, year, country, genres }) { titles.set(imdbId, { name, year, country, genres }); },
    addShow(imdbId, { name, year, episodes, country, genres }) { shows.set(imdbId, { name, year, episodes, country, genres }); },
  };
}
