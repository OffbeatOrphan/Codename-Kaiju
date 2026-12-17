// Stateful fake of the AltMount v0.4.0 API that Codename: Kaiju uses to set up its built-in AltMount:
// first-start registration, login, config sections, the Usenet providers, and the stream route's key check.
// Replies keep the layout of the real v0.4.0 replies captured (tests/fixtures/backends/altmount-v0.4.0-setup-*.json):
// every reply is `{ data, success: true }` or `{ error: { code, details, message }, success: false }`;
// the login's token comes only as a `JWT` cookie, and only that cookie unlocks the config and provider routes;
// `PATCH /api/config/<section>` reads `{ <section>: {...} }` over what is there: a field left out stays (a bare body changes
// nothing);
// `import.failed_item_retention_hours` and `providers[].stream_inflight_requests` are omitted from GET /api/config JSON;
// `POST /api/providers` ignores `stream_inflight_requests`, and `PATCH /api/config/providers` rebuilds the pool only when
// a watched provider field also changes; a provider reply never carries the password, only `password_set`. Only POST and
// PUT take a password: that PATCH ignores it, and each provider keeps the one stored for its id (none for a new id).
// min_connections_alive over max_connections is refused, also when the call names only one of them.
// Synthetic users and keys only.
import crypto from 'node:crypto';

const SECTIONS = new Set(['import', 'streaming', 'segment_cache', 'health', 'par2_repair', 'stremio', 'sabnzbd']);
const POST_PROVIDER_FIELDS = [
  'host', 'port', 'username', 'password', 'max_connections', 'min_connections_alive',
  'inflight_requests', 'stat_inflight_requests', 'tls', 'insecure_tls', 'enabled',
  'is_backup_provider', 'quota_bytes', 'max_article_age_days',
];
const PATCH_PROVIDER_FIELDS = ['id', ...POST_PROVIDER_FIELDS.filter(k => k !== 'password'), 'stream_inflight_requests'];
const refusedProvider = p => ((p.min_connections_alive ?? 0) > p.max_connections ? 'min_connections_alive must be between 0 and max_connections' : '');
const WATCHED_FIELDS = [
  'host', 'port', 'username', 'password', 'max_connections', 'min_connections_alive',
  'inflight_requests', 'stat_inflight_requests', 'tls', 'insecure_tls', 'enabled',
  'is_backup_provider', 'quota_bytes', 'max_article_age_days',
];

/**
 * Returns `{ handler, state, mutations, requests }`. `handler` is an http request listener; `state` holds
 * `users[{username,password,api_key}]`, config sections, `memory_limit_mb`, `providers[]` (with password and
 * stream_inflight_requests), `poolRebuilds`, and `activeStreamInflight`; `mutations` lists every request that
 * changed state, as 'METHOD path'.
 */
export function createAltmountSetupFake() {
  const state = {
    users: [],
    import: {
      max_processor_workers: 2,
      queue_processing_interval_seconds: 5,
      max_download_prefetch: 15,
      stream_headroom_connections: null,
      failed_item_retention_hours: 24,
      segment_sample_percentage: 10,
      keep_me: 'preserved',
    },
    streaming: { max_prefetch: 30, read_timeout_seconds: 60, keep_me: 'preserved' },
    segment_cache: { enabled: true, memory_mb: 128, max_size_gb: 5, expiry_hours: 12, keep_me: 'preserved' },
    health: { enabled: true, acceptable_missing_segments_percentage: 5, keep_me: 'preserved' },
    par2_repair: { enabled: true, keep_me: 'preserved' },
    stremio: { enabled: false, nzb_ttl_hours: 24, keep_me: 'preserved' },
    sabnzbd: { delete_guard_max_folders: 10, keep_me: 'preserved' },
    memory_limit_mb: 0,
    providers: /** @type {Record<string, any>[]} */ ([]),
    nextProviderId: 1,
    poolRebuilds: 0,
    activeStreamInflight: /** @type {number | null} */ (null),
  };
  const tokens = new Map(); // token -> username
  const mutations = [];
  const requests = [];

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const ok = (res, data, headers) => send(res, 200, { data, success: true }, headers);
  const err = (res, status, code, message, details = '') => send(res, status, { error: { code, details, message }, success: false });
  const userReply = u => ({ id: u.username, name: u.username, provider: 'direct', api_key: u.api_key, is_admin: true });
  const providerReply = p => {
    const { password, stream_inflight_requests, ...rest } = p;
    return {
      ...rest,
      password_set: !!password,
      inflight_requests: p.inflight_requests ?? 10,
      stat_inflight_requests: p.stat_inflight_requests ?? 100,
      last_rtt_ms: 0,
      last_speed_test_mbps: 0,
      skip_ping: false,
      keepalive_interval_seconds: 0,
      quota_bytes: p.quota_bytes ?? 0,
      quota_period_hours: 0,
    };
  };
  const configReply = () => {
    const { failed_item_retention_hours, ...importPublic } = state.import;
    return {
      auth: { login_required: true },
      import: importPublic,
      streaming: { ...state.streaming },
      segment_cache: { ...state.segment_cache },
      health: { ...state.health },
      par2_repair: { ...state.par2_repair },
      stremio: { ...state.stremio },
      sabnzbd: { ...state.sabnzbd },
      memory_limit_mb: state.memory_limit_mb,
      providers: state.providers.map(providerReply),
    };
  };
  const pick = (body, fields) => Object.fromEntries(fields.filter(k => body[k] !== undefined).map(k => [k, body[k]]));
  const readBody = req => new Promise(resolve => {
    let raw = '';
    req.on('data', d => { raw += d; });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({ raw }); } });
  });
  const loggedIn = req => {
    const token = /(?:^|;\s*)JWT=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    return token && tokens.has(token);
  };

  const handler = async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    requests.push(`${req.method} ${path}`);
    const mutated = () => mutations.push(`${req.method} ${path}`);

    if (req.method === 'GET' && path === '/live') return ok(res, { status: 'ok' });
    if (req.method === 'GET' && path === '/api/auth/registration-status') {
      return ok(res, { registration_enabled: state.users.length === 0, user_count: state.users.length });
    }
    if (req.method === 'POST' && path === '/api/auth/register') {
      const { username, password } = await readBody(req);
      if (state.users.length > 0) return err(res, 403, 'FORBIDDEN', 'User registration is disabled');
      if (!username || !password || password.length < 12) return err(res, 400, 'BAD_REQUEST', 'Password must be at least 12 characters long');
      const user = { username, password, api_key: crypto.randomBytes(24).toString('base64url') };
      state.users.push(user);
      mutated();
      return ok(res, { user: userReply(user), message: 'Registration successful. API key generated automatically.' });
    }
    if (req.method === 'POST' && path === '/api/auth/login') {
      const { username, password } = await readBody(req);
      const user = state.users.find(u => u.username === username && u.password === password);
      if (!user) return err(res, 401, 'UNAUTHORIZED', 'Invalid credentials');
      const token = crypto.randomBytes(16).toString('hex');
      tokens.set(token, username);
      return ok(res, { user: userReply(user), message: 'Login successful' },
        { 'Set-Cookie': `JWT=${token}; expires=Thu, 01 Jan 2099 00:00:00 GMT; domain=localhost; path=/; HttpOnly; SameSite=Lax` });
    }
    if (req.method === 'POST' && path === '/api/nzb/streams') {
      req.resume();
      if (!state.stremio.enabled) return err(res, 404, 'NOT_FOUND', 'Stremio endpoint not found', 'Stremio integration is disabled in configuration');
      if (!state.users.some(u => u.api_key === req.headers['x-api-key'])) return err(res, 401, 'UNAUTHORIZED', 'Invalid X-Api-Key');
      return err(res, 400, 'BAD_REQUEST', 'No file provided', 'Upload a .nzb file or provide nzb_url');
    }
    if (path.startsWith('/api/config') || path.startsWith('/api/providers')) {
      if (!loggedIn(req)) { req.resume(); return err(res, 401, 'UNAUTHORIZED', 'Authentication required'); }
      if (req.method === 'GET' && path === '/api/config') {
        return ok(res, configReply());
      }
      const secMatch = /^\/api\/config\/([^/]+)$/.exec(path);
      if (secMatch && req.method === 'PATCH') {
        const sec = secMatch[1];
        const body = await readBody(req);
        if (SECTIONS.has(sec)) {
          const next = body[sec];
          if (next && typeof next === 'object' && !Array.isArray(next)) {
            const merged = { ...state[sec], ...next };
            if (JSON.stringify(merged) !== JSON.stringify(state[sec])) {
              state[sec] = merged;
              mutated();
            }
          }
          return ok(res, configReply());
        }
        if (sec === 'system') {
          if (typeof body.memory_limit_mb === 'number' && body.memory_limit_mb !== state.memory_limit_mb) {
            state.memory_limit_mb = body.memory_limit_mb;
            mutated();
          }
          return ok(res, configReply());
        }
        if (sec === 'providers') {
          if (Array.isArray(body.providers)) {
            const next = body.providers.map(entry => {
              const id = entry.id || `provider_${state.nextProviderId++}`;
              return { ...pick(entry, PATCH_PROVIDER_FIELDS), id, password: state.providers.find(p => p.id === id)?.password ?? '' };
            });
            const refused = next.map(refusedProvider).find(Boolean);
            if (refused) return err(res, 400, 'VALIDATION_ERROR', 'Configuration validation failed', refused);
            const watchedChanged = next.length !== state.providers.length
              || next.some((p, i) => WATCHED_FIELDS.some(k => p[k] !== state.providers[i]?.[k]));
            state.providers = next;
            if (watchedChanged) {
              state.poolRebuilds++;
              state.activeStreamInflight = next[0]?.stream_inflight_requests ?? null;
            }
            mutated();
          }
          return ok(res, configReply());
        }
      }
      if (req.method === 'POST' && path === '/api/providers') {
        // Real AltMount v0.4.0 POST /api/providers ignores stream_inflight_requests.
        const p = { id: `provider_${state.nextProviderId++}`, ...pick(await readBody(req), POST_PROVIDER_FIELDS) };
        state.providers.push(p);
        state.poolRebuilds++;
        mutated();
        return ok(res, providerReply(p));
      }
      const m = /^\/api\/providers\/([^/]+)$/.exec(path);
      if (m && req.method === 'PUT') {
        const p = state.providers.find(x => x.id === m[1]);
        const body = await readBody(req);
        if (!p) return err(res, 404, 'NOT_FOUND', 'Provider not found');
        const next = { ...p, ...pick(body, POST_PROVIDER_FIELDS) };
        if (refusedProvider(next)) return err(res, 400, 'VALIDATION_ERROR', 'Configuration validation failed', refusedProvider(next));
        Object.assign(p, next);
        state.poolRebuilds++;
        mutated();
        return ok(res, providerReply(p));
      }
      req.resume();
      return err(res, 404, 'NOT_FOUND', 'Not found');
    }
    req.resume();
    return err(res, 404, 'NOT_FOUND', 'Not found');
  };

  return { handler, state, mutations, requests };
}
