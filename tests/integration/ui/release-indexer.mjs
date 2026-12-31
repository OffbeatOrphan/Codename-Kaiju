// A Newznab indexer for the browser suites of setup's Poke the Beast (ui-try, ui-try-slow).

/** A Newznab indexer that answers caps, and every search with the releases offered (`offer`, read back as `offered`), one
 *  with a `when(search)` only when that is true;
 *  `searches` lists each. `hold()` keeps every search from now on waiting until the function it returns is called. Listens through `listen` (a suite's, closed with its servers). */
export async function createReleaseIndexer(listen) {
  let items = [];
  const searches = [];
  let held;
  const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const url = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const t = u.searchParams.get('t');
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    if (t === 'caps') {
      return res.end('<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes" supportedParams="q"/>'
        + '<movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,imdbid,season,ep"/></searching></caps>');
    }
    const search = { t, q: u.searchParams.get('q'), imdbid: u.searchParams.get('imdbid'), tmdbid: u.searchParams.get('tmdbid') };
    searches.push(search);
    await held;
    const found = items.filter((i) => !i.when || i.when(search));
    res.end(`<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response total="${found.length}" offset="0"/>`
      + found.map((i) => `<item><title>${xml(i.title)}</title><link>${xml(i.link)}</link><pubDate>Sat, 07 Nov 2026 00:00:00 GMT</pubDate>`
        + `<newznab:attr name="size" value="${i.size}"/><newznab:attr name="category" value="2040"/></item>`).join('')
      + '</channel></rss>');
  });
  return { url: url + '/api', searches, offer(list) { items = list; },
    hold() { let release; held = new Promise((r) => { release = r; }); return () => { held = undefined; release(); }; }, get offered() { return items; } };
}
