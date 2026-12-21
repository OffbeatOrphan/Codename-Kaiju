/**
 * Built-in AltMount. With ALTMOUNT_BUILT_IN on, Codename: Kaiju's compose file runs AltMount beside it
 * and Codename: Kaiju sets it up through AltMount's own HTTP API (calls proved against a real v0.4.0):
 * - registers AltMount's only user (`POST /api/auth/register`, public while AltMount has no users) with a password
 *   Codename: Kaiju generates and keeps in config.json (`altmountBuiltIn`);
 * - logs in (`POST /api/auth/login`; the token comes only as a `JWT` cookie) and keeps the user's API key
 *   (`altmountApiKey`), which the stream route checks;
 * - switches the Stremio integration on (`PATCH /api/config/stremio` with `{ stremio: { enabled: true } }`;
 *   it is off by default and the stream route answers 404 while it is);
 * - writes Codename: Kaiju's Usenet provider (`POST /api/providers`, then `PUT /api/providers/:id` when it changes).
 *   AltMount never returns a provider's password, so Codename: Kaiju keeps a digest of what it last wrote to tell a change.
 * While the Distributor is in use (src/distributor/) the last two steps are others: AltMount gets its own settings
 * (ALTMOUNT_SECTIONS), each section with the fields Codename: Kaiju does not set as AltMount showed them, and as its only
 * provider the Distributor's door, never beside an earlier real one. Both are read back. A provider save drops AltMount's
 * connections, so it waits while a video is being sent.
 * Every step reads first and writes only what differs, so a second start changes nothing.
 */

import crypto from 'node:crypto';
import { requireWebAddress } from '../webAddress.js';
import { config, configData, saveConfigFile, appProvider, type ConfigData } from '../config/index.js';
import { distributor } from '../distributor/index.js';
import { healthCheckConnectionCap } from '../health/nntpConnection.js';
import { videoBeingSent } from '../play/playingFile.js';
import { DEFAULT_PLAN_CONNECTIONS, isAltmountBuiltIn } from './altmountBuiltIn.js';

const REQUEST_TIMEOUT_MS = 15_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const LOGIN_AGAIN_MS = 200;
/** How often a provider save that waits for a film looks whether it ended. */
const FILM_LOOK_MS = 5_000;

/**
 * AltMount's max_connections: the plan's connections less what Codename: Kaiju's own checks may hold at once (their cap, 8
 * unless set), so the two together stay within the plan. Never under 1. A plan no bigger than the cap can't keep the rule: AltMount
 * then gets 1.
 */
function altmountConnections(plan: number | undefined): number {
  return Math.max(1, (plan && plan > 0 ? plan : DEFAULT_PLAN_CONNECTIONS) - healthCheckConnectionCap());
}

const USERNAME = 'codename-kaiju';

type Own = NonNullable<ConfigData['altmountBuiltIn']>;
type Values = Record<string, string | number | boolean>;

/** AltMount's own settings while the Distributor is in use. */
const ALTMOUNT_SECTIONS: Record<string, Values> = {
  import: {
    max_processor_workers: 4,
    queue_processing_interval_seconds: 1,
    max_download_prefetch: 10,
    stream_headroom_connections: 0,
    failed_item_retention_hours: 1,
    segment_sample_percentage: 1,
  },
  streaming: {
    max_prefetch: 60,
    read_timeout_seconds: 120,
  },
  segment_cache: {
    enabled: false,
    memory_mb: 256,
    max_size_gb: 10,
    expiry_hours: 24,
  },
  health: {
    enabled: false,
    acceptable_missing_segments_percentage: 0,
  },
  par2_repair: {
    enabled: false,
  },
  stremio: {
    enabled: true,
    nzb_ttl_hours: 1,
  },
  sabnzbd: {
    delete_guard_max_folders: 50,
  },
};
const ALTMOUNT_MEMORY_LIMIT_MB = 0;

/** What AltMount v0.4.0 never shows in GET /api/config: no read-back can prove these were kept. */
const NEVER_SHOWN = new Set(['failed_item_retention_hours', 'stream_inflight_requests', 'password']);

/**
 * The names of the wanted values AltMount does not hold. It leaves false, 0 and NEVER_SHOWN out of its answer: with
 * `trustUnseen` (Codename: Kaiju wrote them before, or just now) one left out counts as held.
 */
function differences(got: Record<string, unknown> | undefined, wanted: Values, trustUnseen: boolean): string[] {
  return Object.keys(wanted).filter(k => {
    const value = got?.[k];
    if (value === undefined) return !(trustUnseen && (!wanted[k] || NEVER_SHOWN.has(k)));
    return value !== wanted[k];
  });
}

interface AltmountProviderBody {
  host: string; port: number; username: string; password: string; max_connections: number;
  tls: boolean; insecure_tls: boolean; enabled: boolean; is_backup_provider: boolean;
}

/** What AltMount should hold: Codename: Kaiju's provider (`appProvider`, the one the Usenet page shows), or nothing. */
function wantedProvider(): AltmountProviderBody | null {
  const p = appProvider(configData.healthChecks?.providers ?? []);
  if (!p) return null;
  return {
    host: p.host,
    port: p.port || 563,
    username: p.username ?? '',
    password: p.password ?? '',
    max_connections: altmountConnections(p.connections),
    tls: p.useTLS !== false,
    insecure_tls: configData.healthChecks?.verifyTlsCertificates === false,
    enabled: true,
    is_backup_provider: false,
  };
}

const digest = (x: unknown) => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');

interface Reply { status: number; body: any; cookie?: string }

function jwtFromCookie(setCookie: string | null): string | undefined {
  return /(?:^|[;,]\s*)JWT=([^;]+)/.exec(setCookie ?? '')?.[1];
}

async function request(base: string, method: string, path: string, opts: { body?: unknown; cookie?: string; timeoutMs?: number } = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.cookie) headers.Cookie = `JWT=${opts.cookie}`;
  let res: Response;
  try {
    res = await fetch(new URL(path, requireWebAddress(base)), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`AltMount is not reachable at ${base} (${(err as Error).message})`);
  }
  const text = await res.text().catch(() => '');
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, cookie: jwtFromCookie(res.headers.get('set-cookie')) };
}

function postLogin(base: string, username: string, password: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Reply> {
  return request(base, 'POST', '/api/auth/login', { body: { username, password }, timeoutMs });
}

/** Log in to a built-in AltMount, twice when the first does not go through, and return its JWT cookie, or undefined. */
export async function loginAltmountJwt(base: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<string | undefined> {
  const own = configData.altmountBuiltIn;
  if (!own?.username || !own.password) return undefined;
  for (let tries = 1; ; tries++) {
    const reply = await postLogin(base, own.username, own.password, timeoutMs).catch(() => undefined);
    if (reply && reply.status >= 200 && reply.status < 300) return reply.cookie;
    if (tries === 2 || reply?.status === 401) return undefined; // a login it rejects stays rejected
    await new Promise(r => setTimeout(r, LOGIN_AGAIN_MS));
  }
}

const said = (r: Reply) => r.body?.error?.message || r.body?.error?.details || `status ${r.status}`;

function expectOk(r: Reply, what: string): any {
  if (r.status < 200 || r.status >= 300 || r.body?.success === false) throw new Error(`AltMount ${what} failed: ${said(r)}`);
  return r.body?.data;
}

/** How the door is written to AltMount, part of its digest: raised when a set-up already made must write it again, for what
 *  a read-back cannot prove. 2: the password with it. */
const DOOR_WRITTEN = 2;

/** The Distributor's door as AltMount's provider. */
const doorProvider = ({ host, port, username, password, connections }: NonNullable<ReturnType<typeof distributor.altmountDoor>>) => ({
  host, port, username, password,
  max_connections: connections,
  // AltMount's 0 means 2, or max_connections when that is less. A plain 2 would be kept, and would refuse a later provider
  // with 1 connection, as an older Version gives a small plan.
  min_connections_alive: 0,
  inflight_requests: 10,
  stat_inflight_requests: 100,
  stream_inflight_requests: 10,
  tls: false,
  insecure_tls: false,
  enabled: true,
  is_backup_provider: false,
  quota_bytes: 0,
  max_article_age_days: 0,
});

/** The Distributor in use: AltMount's own settings, then its door as the only provider, then both read back. */
async function setUpForDistributor(base: string, cookie: string, am: any, own: Own): Promise<void> {
  // AltMount is told of the door only once it has a login and a provider behind it.
  const refused = await distributor.configure();
  if (refused) throw new Error(`the Distributor has no config: ${refused}`);
  const patch = async (section: string, body: unknown, what: string) =>
    expectOk(await request(base, 'PATCH', `/api/config/${section}`, { cookie, body }), what);

  const settingsSig = digest({ sections: ALTMOUNT_SECTIONS, memory_limit_mb: ALTMOUNT_MEMORY_LIMIT_MB });
  let wrote = false;
  for (const [section, wanted] of Object.entries(ALTMOUNT_SECTIONS)) {
    if (differences(am?.[section], wanted, own.settingsSig === settingsSig).length === 0) continue;
    await patch(section, { [section]: { ...am?.[section], ...wanted } }, `${section} settings`);
    wrote = true;
  }
  if ((am?.memory_limit_mb ?? 0) !== ALTMOUNT_MEMORY_LIMIT_MB) {
    await patch('system', { memory_limit_mb: ALTMOUNT_MEMORY_LIMIT_MB }, 'memory limit');
    wrote = true;
  }

  // Null while Codename: Kaiju has no provider: AltMount gets none either.
  const door = distributor.altmountDoor();
  const wanted = door && doorProvider(door);
  let wroteProvider = false;
  if (wanted) {
    const held: Record<string, any>[] = am?.providers ?? [];
    const providerSig = digest({ door: DOOR_WRITTEN, ...wanted });
    const current = held.length === 1 && held[0].id === own.providerId && own.providerSig === providerSig
      && differences(held[0], wanted, true).length === 0;
    if (!current && videoBeingSent()) {
      console.log('🧩 AltMount: its provider is written once no video is being sent');
      passAfterFilm();
    } else if (!current) {
      // AltMount v0.4.0 takes a password only in these two calls: in the list below it keeps the one it has for the id.
      // It takes stream_inflight_requests only in the list, and only together with a change of another field: so these two
      // write one other number first. The list replaces the whole of AltMount's: any other provider goes.
      let id = (held.find(p => p.id === own.providerId) ?? held[0])?.id;
      const body = { ...wanted, inflight_requests: wanted.inflight_requests + 1 };
      if (id) {
        expectOk(await request(base, 'PUT', `/api/providers/${encodeURIComponent(id)}`, { cookie, body }), 'provider update');
      } else {
        id = expectOk(await request(base, 'POST', '/api/providers', { cookie, body }), 'provider write')?.id;
        if (!id) throw new Error('AltMount provider write returned no id');
      }
      await patch('providers', { providers: [{ ...wanted, id }] }, 'provider update');
      Object.assign(own, { providerId: id, providerSig });
      saveConfigFile(configData);
      wroteProvider = true;
      console.log('🧩 AltMount: the Distributor is its Usenet provider');
    }
  }
  if (!wrote && !wroteProvider) return;

  // Names only: a provider's values are its login.
  const now = expectOk(await request(base, 'GET', '/api/config', { cookie }), 'config read-back');
  const wrong = Object.entries(ALTMOUNT_SECTIONS).flatMap(([section, values]) => differences(now?.[section], values, true).map(k => `${section}.${k}`));
  if ((now?.memory_limit_mb ?? 0) !== ALTMOUNT_MEMORY_LIMIT_MB) wrong.push('memory_limit_mb');
  if (wrong.length === 0 && own.settingsSig !== settingsSig) {
    own.settingsSig = settingsSig;
    saveConfigFile(configData);
  }
  if (wanted && wroteProvider) {
    if (now?.providers?.length !== 1) wrong.push('providers');
    else wrong.push(...differences(now.providers[0], wanted, true).map(k => `provider.${k}`));
  }
  if (wrong.length > 0) throw new Error(`AltMount did not keep what it was given: ${wrong.join(', ')}`);
}

/** One full pass: user, key, then the Distributor's set-up or the Stremio switch and the provider. Idempotent. */
async function setUpOnce(): Promise<void> {
  const base = config.altmountUrl;
  if (!base) throw new Error('ALTMOUNT_URL is not set');
  let own = configData.altmountBuiltIn;
  if (!own) {
    // Kept before registering, so a stop between the two cannot lose the password.
    own = { username: USERNAME, password: crypto.randomBytes(24).toString('base64url') };
    configData.altmountBuiltIn = own;
    saveConfigFile(configData);
  }
  const reg = expectOk(await request(base, 'GET', '/api/auth/registration-status'), 'registration check');
  if (reg?.registration_enabled) {
    expectOk(await request(base, 'POST', '/api/auth/register', { body: { username: own.username, password: own.password } }), 'registration');
    console.log('🧩 AltMount: Codename: Kaiju registered its user');
  }
  const login = await postLogin(base, own.username, own.password);
  if (login.status === 401) {
    throw new Error('AltMount already has a user Codename: Kaiju did not make, and Codename: Kaiju cannot log in to it. Remove AltMount\'s config volume to let Codename: Kaiju set it up again.');
  }
  const user = expectOk(login, 'login')?.user;
  if (!login.cookie) throw new Error('AltMount login gave no token');
  if (user?.api_key && configData.altmountApiKey !== user.api_key) {
    configData.altmountApiKey = user.api_key;
    saveConfigFile(configData);
    console.log('🧩 AltMount: Codename: Kaiju keeps its API key');
  }
  const cookie = login.cookie;
  const am = expectOk(await request(base, 'GET', '/api/config', { cookie }), 'config read');
  if (distributor.inUse()) await setUpForDistributor(base, cookie, am, own);
  else await setUpForProvider(base, cookie, am, own);
  console.log('🧩 AltMount is set up (built in)');
}

/** The Distributor not in use: the Stremio switch, and Codename: Kaiju's own provider. */
async function setUpForProvider(base: string, cookie: string, am: any, own: Own): Promise<void> {
  if (am?.stremio?.enabled !== true) {
    const patched = expectOk(await request(base, 'PATCH', '/api/config/stremio', { cookie, body: { stremio: { enabled: true } } }), 'Stremio switch');
    if (patched?.stremio?.enabled !== true) throw new Error('AltMount did not switch its Stremio integration on');
    console.log('🧩 AltMount: Stremio integration switched on');
  }
  const wanted = wantedProvider();
  if (wanted) {
    const sig = digest(wanted);
    const present = (am?.providers ?? []).some((p: { id?: string }) => p.id === own.providerId);
    if (!present || own.providerSig !== sig) {
      const written = present
        ? expectOk(await request(base, 'PUT', `/api/providers/${encodeURIComponent(own.providerId!)}`, { cookie, body: wanted }), 'provider update')
        : expectOk(await request(base, 'POST', '/api/providers', { cookie, body: wanted }), 'provider write');
      own.providerId = written?.id ?? own.providerId;
      own.providerSig = sig;
      saveConfigFile(configData);
      console.log(`🧩 AltMount: Usenet provider ${present ? 'updated' : 'written'} (${wanted.host}:${wanted.port})`);
    }
  }
}

let chain: Promise<void> = Promise.resolve();
let lastError = '';
/** The next pass, when one is planned. */
let planned: NodeJS.Timeout | undefined;
let wait = FIRST_RETRY_MS;

/** A failed pass is tried again after a growing wait. */
function passLater(): void {
  if (planned) return;
  planned = setTimeout(() => void passUntilItWorks(), wait).unref();
  wait = Math.min(MAX_RETRY_MS, wait * 2);
}

/** A provider save put off for a film is made once no video is being sent. */
function passAfterFilm(): void {
  planned = setTimeout(() => {
    if (videoBeingSent()) passAfterFilm(); else void passUntilItWorks();
  }, FILM_LOOK_MS).unref();
}

async function passUntilItWorks(): Promise<void> {
  if (await ensureBuiltInAltmount()) passLater();
}

/** Runs one pass after any pass already running. Resolves to the pass's error message, or '' when it worked. While the
 *  Distributor is in use a failed one is tried again by itself. */
export function ensureBuiltInAltmount(): Promise<string> {
  if (!isAltmountBuiltIn()) return Promise.resolve('');
  const pass = async (): Promise<string> => {
    // This pass does what the planned one would: that one is planned again when this one fails.
    const again = planned !== undefined || distributor.inUse();
    clearTimeout(planned);
    planned = undefined;
    try {
      await setUpOnce();
      lastError = '';
      wait = FIRST_RETRY_MS;
    } catch (err) {
      const { message } = err as Error;
      if (message !== lastError) console.warn(`⚠️  AltMount setup: ${message}`);
      lastError = message;
      if (again) passLater();
    }
    return lastError;
  };
  const run = chain.then(pass);
  chain = run.then(() => {});
  return run;
}

/** The last setup pass's error in words, or '' when it worked (or none has failed). */
export function builtInAltmountError(): string {
  return lastError;
}

/** At startup: set AltMount up, trying again until it answers (compose starts both at once). Never throws. */
export function startBuiltInAltmountSetup(): void {
  if (isAltmountBuiltIn()) void passUntilItWorks();
}
