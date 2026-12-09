// Stateful fake of the AltMount v0.4.0 API that Codename: Kaiju uses to set up its built-in AltMount:
// first-start registration, login, the Stremio switch, the Usenet providers, and the stream route's key check.
// Replies keep the layout of the real v0.4.0 replies captured (tests/fixtures/backends/altmount-v0.4.0-setup-*.json):
// every reply is `{ data, success: true }` or `{ error: { code, details, message }, success: false }`;
// the login's token comes only as a `JWT` cookie, and only that cookie unlocks the config and provider routes;
// `PATCH /api/config/stremio` reads `{ stremio: {...} }` (a bare `{ enabled }` is accepted and changes nothing);
// a provider reply never carries the password, only `password_set`.
// Synthetic users and keys only.
import crypto from 'node:crypto';

/**
 * Returns `{ handler, state, mutations, requests }`. `handler` is an http request listener; `state` holds
 * `users[{username,password,api_key}]`, `stremio.enabled` and `providers[]` (with the password);
 * `mutations` lists every request that changed state, as 'METHOD path'.
 */
export function createAltmountSetupFake() {
  const state = { users: [], stremio: { enabled: false }, providers: [], nextProviderId: 1 };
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
    const { password, ...rest } = p;
    return { ...rest, password_set: !!password, inflight_requests: 10, stat_inflight_requests: 100, last_rtt_ms: 0,
      last_speed_test_mbps: 0, skip_ping: false, keepalive_interval_seconds: 0, quota_bytes: 0, quota_period_hours: 0 };
  };
  const PROVIDER_FIELDS = ['host', 'port', 'username', 'password', 'max_connections', 'tls', 'insecure_tls', 'enabled', 'is_backup_provider'];
  const pick = body => Object.fromEntries(PROVIDER_FIELDS.filter(k => body[k] !== undefined).map(k => [k, body[k]]));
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
        return ok(res, { auth: { login_required: true }, stremio: { ...state.stremio }, providers: state.providers.map(providerReply) });
      }
      if (req.method === 'PATCH' && path === '/api/config/stremio') {
        const body = await readBody(req);
        if (body.stremio && typeof body.stremio.enabled === 'boolean' && body.stremio.enabled !== state.stremio.enabled) {
          state.stremio.enabled = body.stremio.enabled;
          mutated();
        }
        return ok(res, { stremio: { ...state.stremio }, providers: state.providers.map(providerReply) });
      }
      if (req.method === 'POST' && path === '/api/providers') {
        const p = { id: `provider_${state.nextProviderId++}`, ...pick(await readBody(req)) };
        state.providers.push(p);
        mutated();
        return ok(res, providerReply(p));
      }
      const m = /^\/api\/providers\/([^/]+)$/.exec(path);
      if (m && req.method === 'PUT') {
        const p = state.providers.find(x => x.id === m[1]);
        const body = await readBody(req);
        if (!p) return err(res, 404, 'NOT_FOUND', 'Provider not found');
        Object.assign(p, pick(body));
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
