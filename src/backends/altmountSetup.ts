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
 * Every step reads first and writes only what differs, so a second start changes nothing.
 */

import crypto from 'node:crypto';
import { config, configData, saveConfigFile, appProvider } from '../config/index.js';
import { healthCheckConnectionCap } from '../health/nntpConnection.js';

const REQUEST_TIMEOUT_MS = 15_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** The plan's connections when Codename: Kaiju's provider names none (the Usenet form shows the same 20). */
export const ALTMOUNT_DEFAULT_CONNECTIONS = 20;

/**
 * AltMount's max_connections: the plan's connections less what Codename: Kaiju's own checks may hold at once (their cap, 8
 * unless set), so the two together stay within the plan. Never under 1. A plan no bigger than the cap can't keep the rule: AltMount
 * then gets 1.
 */
function altmountConnections(plan: number | undefined): number {
  return Math.max(1, (plan && plan > 0 ? plan : ALTMOUNT_DEFAULT_CONNECTIONS) - healthCheckConnectionCap());
}

const USERNAME = 'codename-kaiju';

/** True when Codename: Kaiju owns its AltMount (the compose file sets ALTMOUNT_BUILT_IN). */
export function isAltmountBuiltIn(): boolean {
  const v = (process.env.ALTMOUNT_BUILT_IN ?? '').toLowerCase();
  return v === 'true' || v === '1';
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

async function request(base: string, method: string, path: string, opts: { body?: unknown; cookie?: string } = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.cookie) headers.Cookie = `JWT=${opts.cookie}`;
  let res: Response;
  try {
    res = await fetch(new URL(path, base), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`AltMount is not reachable at ${base} (${(err as Error).message})`);
  }
  const text = await res.text().catch(() => '');
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  const cookie = /(?:^|[;,]\s*)JWT=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  return { status: res.status, body, cookie };
}

const said = (r: Reply) => r.body?.error?.message || r.body?.error?.details || `status ${r.status}`;

function expectOk(r: Reply, what: string): any {
  if (r.status < 200 || r.status >= 300 || r.body?.success === false) throw new Error(`AltMount ${what} failed: ${said(r)}`);
  return r.body?.data;
}

/** One full pass: user, key, Stremio switch, provider. Idempotent. */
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
  const login = await request(base, 'POST', '/api/auth/login', { body: { username: own.username, password: own.password } });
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
  if (am?.stremio?.enabled !== true) {
    const patched = expectOk(await request(base, 'PATCH', '/api/config/stremio', { cookie, body: { stremio: { enabled: true } } }), 'Stremio switch');
    if (patched?.stremio?.enabled !== true) throw new Error('AltMount did not switch its Stremio integration on');
    console.log('🧩 AltMount: Stremio integration switched on');
  }
  const wanted = wantedProvider();
  if (wanted) {
    const sig = digest(wanted);
    const present = (am?.providers ?? []).some((p: { id?: string }) => p.id === own!.providerId);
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
  console.log('🧩 AltMount is set up (built in)');
}

let chain: Promise<void> = Promise.resolve();
let lastError = '';

/** Runs one pass after any pass already running. Resolves to the pass's error message, or '' when it worked. */
export function ensureBuiltInAltmount(): Promise<string> {
  if (!isAltmountBuiltIn()) return Promise.resolve('');
  const run = chain.then(setUpOnce).then(() => { lastError = ''; return ''; }, (err: Error) => {
    if (err.message !== lastError) console.warn(`⚠️  AltMount setup: ${err.message}`);
    lastError = err.message;
    return err.message;
  });
  chain = run.then(() => {});
  return run;
}

/** The last setup pass's error in words, or '' when it worked (or none has failed). */
export function builtInAltmountError(): string {
  return lastError;
}

/** At startup: set AltMount up, trying again until it answers (compose starts both at once). Never throws. */
export function startBuiltInAltmountSetup(): void {
  if (!isAltmountBuiltIn()) return;
  let wait = FIRST_RETRY_MS;
  const attempt = async () => {
    if (!(await ensureBuiltInAltmount())) return;
    setTimeout(attempt, wait).unref();
    wait = Math.min(MAX_RETRY_MS, wait * 2);
  };
  void attempt();
}
