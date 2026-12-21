// Session token algorithm checks: only HS256 tokens are issued and accepted,
// verified directly and through the real HTTP callers (requireAuth and GET /api/auth/status).
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, test } from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import { redirectConfigDir } from './redirect-config.ts';

const redirected = redirectConfigDir('ck-auth-token-');

const auth = await import('../../src/auth/auth.ts');
const { requireAuth } = await import('../../src/auth/authMiddleware.ts');
const { createAuthRoutes } = await import('../../src/routes/auth.ts');
const { user } = await auth.createLogin('viewer', 'synthetic-password-1');
const { secret } = auth.markBasis();

const app = express();
app.use(express.json());
app.use('/api', createAuthRoutes({
  hasAnyUsers: auth.hasAnyUsers,
  createUser: auth.createUser,
  authenticateUser: auth.authenticateUser,
  generateToken: auth.generateToken,
  verifyToken: auth.verifyToken,
  getUserById: auth.getUserById,
}));
app.get('/api/protected', requireAuth, (req, res) => {
  res.json({ ok: true, userId: (req as any).user.userId });
});

const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as { port: number }).port;

after(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  redirected.restore();
});

async function getWithToken(route: string, token: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, json: await res.json() };
}

test('generateToken signs with HS256 and callers accept a valid HS256 token', async () => {
  const token = auth.generateToken(user, false);
  const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'HS256');
  assert.deepEqual(auth.verifyToken(token), {
    userId: user.id,
    username: user.username,
    shortPassword: false,
  });

  const statusRes = await getWithToken('/api/auth/status', token);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json.status, 'authenticated');

  const protectedRes = await getWithToken('/api/protected', token);
  assert.equal(protectedRes.status, 200);
  assert.equal(protectedRes.json.userId, user.id);
});

test('verifyToken, requireAuth, and GET /api/auth/status reject tokens signed with non-HS256 algorithms (none, HS384, HS512)', async () => {
  const payload = { userId: user.id, username: user.username, v: user.loginVersion ?? 0, short: false };

  const hs384 = jwt.sign(payload, secret, { algorithm: 'HS384', expiresIn: '30d' });
  const hs512 = jwt.sign(payload, secret, { algorithm: 'HS512', expiresIn: '30d' });
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const noneBody = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const algNone = `${noneHeader}.${noneBody}.`;

  for (const [label, badToken] of [['HS384', hs384], ['HS512', hs512], ['alg: none', algNone]] as const) {
    assert.equal(auth.verifyToken(badToken), null, `${label} token must be rejected by verifyToken`);

    const protectedRes = await getWithToken('/api/protected', badToken);
    assert.equal(protectedRes.status, 401, `${label} token must be rejected with 401 by requireAuth`);

    const statusRes = await getWithToken('/api/auth/status', badToken);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.status, 'login_required', `${label} token must be rejected by GET /api/auth/status`);
  }
});
