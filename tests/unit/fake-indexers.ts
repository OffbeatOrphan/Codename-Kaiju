// Fake Newznab indexers for the Kaiju Search tests (Releases, the list deadline): each answers a name search
// with a set answer (a real one from tests/fixtures/indexer-answers/, or one built with `rss`), and
// every other query with an empty answer. `delayMs` makes one slow, as DrunkenSlug is beside NinjaCentral, or holds it.
import http from 'node:http';
import { after } from 'node:test';
import { configData } from '../../src/config/index.ts';
import { captureLogs } from './capture-logs.ts';

export const ANSWERS = 'tests/fixtures/indexer-answers';
const EMPTY = `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="0"/></channel></rss>`;

/** A fake indexer that answers every name search with `body` (`@@STANDIN@@` becomes its own address, as the
 *  stand-in served it), `delayMs` after it was asked (`Infinity`: held until `release()`), and every other query with
 *  an empty answer at once (`byId`: with this one). `answered()` says whether it has answered a name search yet, so a test orders events by
 *  it instead of by the clock. */
function fakeIndexer(body: string, delayMs = 0, byId = EMPTY) {
  const held: (() => void)[] = [];
  let answered = 0, letGo = false;
  const server = http.createServer((req, res) => {
    const p = new URL(req.url ?? '', 'http://x').searchParams;
    const base = `http://${req.headers.host}`;
    const search = p.get('t') === 'search';
    const answer = () => {
      if (search) answered++;
      res.writeHead(200, { 'Content-Type': 'text/xml;charset=UTF-8' });
      res.end((search ? body : byId).replaceAll('@@STANDIN@@', base));
    };
    if (search && delayMs === Infinity && !letGo) held.push(answer);
    else if (search && delayMs > 0 && delayMs !== Infinity) setTimeout(answer, delayMs); else answer();
  });
  return { server, answered: () => answered > 0, release: () => { letGo = true; held.splice(0).forEach(go => go()); } };
}

export const item = (title: string, guid: string, size: number) =>
  `<item><title>${title}</title><guid>${guid}</guid><link>@@STANDIN@@/getnzb/${guid}.nzb</link>`
  + `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><enclosure url="@@STANDIN@@/getnzb/${guid}.nzb" length="${size}" type="application/x-nzb"/>`
  + `<newznab:attr name="size" value="${size}"/></item>`;
export const rss = (items: string[]) => `<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">`
  + `<channel><newznab:response offset="0" total="${items.length}"/>${items.join('')}</channel></rss>`;

const servers: http.Server[] = [];
async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
}
after(() => servers.forEach(s => { s.closeAllConnections(); s.close(); }));

/** Run fn with Codename: Kaiju's console lines kept out of the test's output. */
export async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  let out: T | undefined;
  await captureLogs(async () => { out = await fn(); });
  return out as T;
}

const saved = { indexers: configData.indexers, searchConfig: configData.searchConfig, devDiagnostics: configData.devDiagnostics };
after(() => Object.assign(configData, saved));
/** The settings every Kaiju Search test starts from: Newznab, no title lookup keys (the search switches are fixed). */
export function plainSettings(): void {
  configData.searchConfig = {};
  configData.devDiagnostics = false;
}

/** Two indexers, NinjaCentral first, each asked by name only; `slugDelayMs` makes DrunkenSlug
 *  answer its name search that long after it was asked (`Infinity`: held until its `release()`). Returns DrunkenSlug's
 *  `answered()` and `release()`. */
export async function twoIndexers(ninja: string, slug: string, slugDelayMs = 0) {
  const slow = fakeIndexer(slug, slugDelayMs);
  configData.indexers = [
    { name: 'NinjaCentral', url: await listen(fakeIndexer(ninja).server), apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q'] } },
    { name: 'DrunkenSlug', url: await listen(slow.server), apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q'], tvSearchParams: ['q'] } },
  ];
  return { answered: slow.answered, release: slow.release };
}

/** One indexer (NinjaCentral) asked by IMDb ID, which it answers with `byId` at once, and by name, which it holds until
 *  `release()` and then answers with `byName`. `answered()`: whether it has answered by name. */
export async function oneIndexerByIdAndName(byId: string, byName: string) {
  const fake = fakeIndexer(byName, Infinity, byId);
  configData.indexers = [
    { name: 'NinjaCentral', url: await listen(fake.server), apiKey: 'k', enabled: true, caps: { movieSearchParams: ['q', 'imdbid'], tvSearchParams: ['q'] } },
  ];
  return { answered: fake.answered, release: fake.release };
}
