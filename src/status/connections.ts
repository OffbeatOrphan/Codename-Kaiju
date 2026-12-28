/**
 * The Status page's connections: the Yamata Reactor, the Usenet provider, the indexers and the
 * title lookups, each with its state in words and when it was last checked.
 *
 * A check asks each one the cheapest question that proves it answers: the Yamata Reactor's health, a login to the
 * provider through it, each indexer's caps, TMDB's configuration and a TVDB login. An indexer's last real search counts too, when it
 * came after the check: a wrong key often still answers caps, but not a search. Checks are kept for CHECK_TTL_MS, so the
 * page can be opened again and again without asking anyone; "Check again" asks at once.
 */
import { config, getIndexers, appProvider } from '../config/index.js';
import { NEEDS_A_LOGIN } from '../setup/loginResult.js';
import { getActiveBackend } from '../backends/index.js';
import { fetchIndexerCaps } from '../parsers/newznabClient.js';
import { indexerIsLocal } from '../indexers/indexerPlace.js';
import { getIndexerStats } from '../statsTracker.js';
import { tvdbLoginBody } from '../lookups/keyTests.js';
import type { UsenetProvider } from '../types.js';

export const CHECK_TTL_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 8_000;
const PROVIDER_TIMEOUT_MS = 10_000;

/** ok: works; warn: works in part; danger: does not work; off: not set up (or switched off). */
export type Tone = 'ok' | 'warn' | 'danger' | 'off';

export interface IndexerState {
  name: string;
  tone: 'ok' | 'danger';
  /** In words: "Answering", or why it fails. */
  message: string;
  checkedAt: string;
}

export interface Connections {
  checkedAt: string;
  /** The Yamata Reactor, under the key every page and check reads it by. */
  altmount: { tone: Tone; state: string; detail?: string; label?: string };
  provider: { tone: Tone; state: string; detail?: string };
  indexers: { tone: Tone; state: string; detail?: string; list: IndexerState[]; off: number };
  lookups: { tone: Tone; state: string; detail?: string; tmdb: Tone; tvdb: Tone };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer in ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const words = (err: unknown) => (err instanceof Error ? err.message : String(err)).split('\n')[0].replace(/^Error:\s*/, '').trim();

async function checkBackend(): Promise<Connections['altmount']> {
  const backend = getActiveBackend();
  const s = await backend.status().catch((err) => ({ ok: false, message: words(err) }));
  if (s.ok) return { tone: 'ok', state: 'Connected', detail: s.message, label: backend.label };
  return { tone: 'danger', state: /not reachable|not answering/i.test(s.message) ? 'Not answering' : 'Not working', detail: s.message, label: backend.label };
}

async function checkProvider(): Promise<Connections['provider']> {
  const p = appProvider(config.healthChecks?.providers ?? []);
  if (!p) return { tone: 'off', state: 'Not set up', detail: 'Codename: Kaiju needs your Usenet provider to read releases.' };
  const backend = getActiveBackend();
  return checkProviderViaPool(p, async () => await backend.reactorHealth?.() ?? null, async prov => await backend.loginTest?.({
    host: prov.host,
    port: prov.port,
    useTLS: prov.useTLS !== false,
    username: prov.username ?? '',
    password: prov.password ?? '',
    verifyTlsCertificates: config.healthChecks?.verifyTlsCertificates !== false,
  }) ?? { ok: false, message: `the ${backend.label} has no login test` });
}

/** The provider as the Yamata Reactor has it, since nothing else talks to it. Its open connections prove
 *  the provider works; with none (it closes idle ones) it logs in once. */
async function checkProviderViaPool(
  p: UsenetProvider,
  getHealth: () => Promise<{ configured: boolean; open: number; loginError: string } | null>,
  testLogin: (prov: UsenetProvider) => Promise<{ ok: boolean; message: string; code?: number }>,
): Promise<Connections['provider']> {
  const notAnswering = (why: string): Connections['provider'] => ({ tone: 'danger', state: 'Not answering', detail: `${p.host}: ${why}` });
  const h = await getHealth();
  if (!h) return notAnswering('Codename: Kaiju\'s Yamata Reactor, which connects to it, is not running');
  if (!h.configured) return notAnswering('Codename: Kaiju\'s Yamata Reactor, which connects to it, does not have its login yet');
  if (h.open > 0) {
    return h.loginError ? { tone: 'warn', state: 'Connected in part', detail: `${p.host} refused one more connection: ${h.loginError}` }
      : { tone: 'ok', state: 'Connected', detail: p.host };
  }
  if (h.loginError) return { tone: 'danger', state: 'Login failed', detail: `${p.host}: ${h.loginError}` };
  const login = await withTimeout(testLogin(p), PROVIDER_TIMEOUT_MS, p.host).catch(err => ({ ok: false, message: words(err), code: 0 }));
  if (login.ok) return { tone: 'ok', state: 'Connected', detail: p.host };
  return login.code ? { tone: 'danger', state: 'Login failed', detail: `${p.host}: ${login.code === 480 ? NEEDS_A_LOGIN : login.message}` } : notAnswering(login.message);
}

/** An indexer was changed (a new key, switched, removed) on the Indexers page: the next read of the
 *  connections checks again instead of showing the last minute's check. */
export function noteIndexerChanged(): void {
  last = null;
}

/** The indexer's answer to a request, in words: its error description, or the request's failure. */
export async function checkIndexer(ix: { name: string; url: string; apiKey: string }): Promise<IndexerState> {
  const now = new Date().toISOString();
  let state: IndexerState;
  try {
    await withTimeout(indexerIsLocal(ix).then(local => fetchIndexerCaps(ix.url, ix.apiKey, local)), LOOKUP_TIMEOUT_MS, ix.name);
    state = { name: ix.name, tone: 'ok', message: 'Answering', checkedAt: now };
  } catch (err) {
    state = { name: ix.name, tone: 'danger', message: indexerWords(words(err)), checkedAt: now };
  }
  // A search after the check that failed says more than caps that answered.
  const last = getIndexerStats(ix.name)?.queryHistory?.at(-1);
  if (state.tone === 'ok' && last && !last.success && Date.parse(last.timestamp) > Date.now() - CHECK_TTL_MS * 10) {
    state = { name: ix.name, tone: 'danger', message: indexerWords(last.errorMessage || 'its last search failed'), checkedAt: last.timestamp };
  }
  return state;
}

/** "the indexer answered error 100: Incorrect user credentials" -> "Incorrect user credentials". */
function indexerWords(message: string): string {
  const m = /answered error \d+: (.+)$/.exec(message);
  return (m ? m[1] : message).replace(/https?:\/\/\S+/g, '').trim() || 'Not answering';
}

async function checkIndexers(): Promise<Connections['indexers']> {
  const all = getIndexers();
  const on = all.filter((i) => i.enabled !== false);
  const off = all.length - on.length;
  if (on.length === 0) {
    return { tone: all.length ? 'danger' : 'off', state: all.length ? 'All switched off' : 'None yet', detail: 'An indexer is where Codename: Kaiju finds releases.', list: [], off };
  }
  const list = await Promise.all(on.map(checkIndexer));
  const failing = list.filter((i) => i.tone === 'danger');
  const answering = list.length - failing.length;
  const parts = [`${answering} answering`, ...(failing.length ? [`${failing.length} failing`] : []), ...(off ? [`${off} off`] : [])];
  const tone: Tone = failing.length === 0 ? 'ok' : answering === 0 ? 'danger' : 'warn';
  const detail = failing.length ? failing.map((f) => `${f.name}: ${f.message}`).join('; ') : undefined;
  return { tone, state: parts.join(', '), detail, list, off };
}

async function checkTmdb(key: string): Promise<{ ok: boolean; why?: string }> {
  const bearer = key.length > 40 || key.startsWith('eyJ');
  const url = bearer ? 'https://api.themoviedb.org/3/configuration' : `https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(key)}`;
  try {
    const r = await fetch(url, { headers: bearer ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (r.ok) return { ok: true };
    return { ok: false, why: r.status === 401 ? 'TMDB says this key is not valid' : `TMDB answered ${r.status}` };
  } catch (err) {
    return { ok: false, why: `TMDB did not answer (${words(err)})` };
  }
}

async function checkTvdb(key: string, pin?: string): Promise<{ ok: boolean; why?: string }> {
  try {
    const r = await fetch('https://api4.thetvdb.com/v4/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(tvdbLoginBody(key, pin)), signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (r.ok) return { ok: true };
    return { ok: false, why: r.status === 401 ? 'TVDB says this key is not valid' : `TVDB answered ${r.status}` };
  } catch (err) {
    return { ok: false, why: `TVDB did not answer (${words(err)})` };
  }
}

export async function checkLookups(): Promise<Connections['lookups']> {
  const { tmdbApiKey, tvdbApiKey, tvdbPin } = config.searchConfig ?? {};
  const [tmdb, tvdb] = await Promise.all([tmdbApiKey ? checkTmdb(tmdbApiKey) : null, tvdbApiKey ? checkTvdb(tvdbApiKey, tvdbPin) : null]);
  const tmdbTone: Tone = !tmdb ? 'off' : tmdb.ok ? 'ok' : 'danger';
  const tvdbTone: Tone = !tvdb ? 'off' : tvdb.ok ? 'ok' : 'danger';
  const tvdbLine = !tvdb ? 'TVDB not set (optional)' : tvdb.ok ? 'TVDB connected' : tvdb.why!;
  if (!tmdb) return { tone: 'off', state: 'TMDB key needed', detail: 'Turns a title into the IDs indexers search by.', tmdb: tmdbTone, tvdb: tvdbTone };
  if (!tmdb.ok) return { tone: 'danger', state: 'TMDB key not working', detail: `${tmdb.why}. ${tvdbLine}`, tmdb: tmdbTone, tvdb: tvdbTone };
  return { tone: tvdbTone === 'danger' ? 'warn' : 'ok', state: 'TMDB connected', detail: tvdbLine, tmdb: tmdbTone, tvdb: tvdbTone };
}

let last: { at: number; value: Connections } | null = null;
let running: Promise<Connections> | null = null;

/** The connections, checked now when `fresh` or when the last check is older than CHECK_TTL_MS. One check at a time. */
export function getConnections({ fresh = false } = {}): Promise<Connections> {
  if (!fresh && last && Date.now() - last.at < CHECK_TTL_MS) return Promise.resolve(last.value);
  if (running) return running;
  running = (async () => {
    const [altmount, provider, indexers, lookups] = await Promise.all([checkBackend(), checkProvider(), checkIndexers(), checkLookups()]);
    const value: Connections = { checkedAt: new Date().toISOString(), altmount, provider, indexers, lookups };
    last = { at: Date.now(), value };
    return value;
  })().finally(() => { running = null; });
  return running;
}
