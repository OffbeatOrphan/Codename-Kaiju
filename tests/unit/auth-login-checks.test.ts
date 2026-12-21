// Login and password checks through the auth module and routes.
// Redirects config/ writes to a temp folder so parallel unit tests stay isolated.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, mock, test } from 'node:test';
import bcrypt from 'bcryptjs';
import express from 'express';
import { redirectConfigDir } from './redirect-config.ts';

const redirected = redirectConfigDir('ck-auth-login-');

const auth = await import('../../src/auth/auth.ts');
const { createAuthRoutes, createAccountRoutes } = await import('../../src/routes/auth.ts');
const { createRecovery } = await import('../../src/auth/recovery.ts');
const { createGuesses } = await import('../../src/auth/guesses.ts');

const { user } = await auth.createLogin('viewer', 'synthetic-password-1');

let fakeNow = 0;
const recovery = createRecovery({ providerPasswords: () => ['provider-secret-pass'] });
const authRouter = createAuthRoutes({
  hasAnyUsers: auth.hasAnyUsers,
  createUser: auth.createUser,
  authenticateUser: auth.authenticateUser,
  generateToken: auth.generateToken,
  verifyToken: auth.verifyToken,
  getUserById: auth.getUserById,
  guesses: createGuesses(() => (fakeNow += 120_000)),
  login: {
    loginNeeded: auth.loginNeeded,
    createLogin: auth.createLogin,
    createMissingLogin: auth.createMissingLogin,
    resetTarget: auth.resetTarget,
    setLogin: auth.setLogin,
    recovery,
  },
});

let setupCalls = 0;
const freshSetupRouter = createAuthRoutes({
  hasAnyUsers: () => false,
  createUser: async (username, _password) => {
    setupCalls++;
    return { id: 'fresh-id', username, passwordHash: '', manifests: [], createdAt: new Date().toISOString() };
  },
  authenticateUser: auth.authenticateUser,
  generateToken: auth.generateToken,
  verifyToken: auth.verifyToken,
  getUserById: auth.getUserById,
});

const accountRouter = createAccountRoutes({
  changeLogin: auth.changeLogin,
  generateToken: auth.generateToken,
  guesses: createGuesses(() => (fakeNow += 120_000)),
});

const app = express();
app.use(express.json());
app.use('/api', authRouter);
app.use('/fresh', freshSetupRouter);
app.use('/acct', (req, _res, next) => {
  (req as any).user = { userId: user.id, username: user.username };
  next();
}, accountRouter);

const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as { port: number }).port;

after(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  redirected.restore();
});

async function postJson(route: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('authenticateUser runs a cost-10 bcrypt compare for unknown usernames as well as wrong passwords', async () => {
  const compareSpy = mock.method(bcrypt, 'compare');
  try {
    const missing = await auth.authenticateUser('no-such-user', 'wrong-password-1');
    assert.equal(missing, null);
    assert.equal(compareSpy.mock.callCount(), 1, 'unknown username still runs bcrypt.compare');
    assert.match(String(compareSpy.mock.calls[0].arguments[1]), /^\$2[aby]\$10\$/);

    const wrong = await auth.authenticateUser(user.username, 'wrong-password-1');
    assert.equal(wrong, null);
    assert.equal(compareSpy.mock.callCount(), 2, 'wrong password runs bcrypt.compare');
    assert.match(String(compareSpy.mock.calls[1].arguments[1]), /^\$2[aby]\$10\$/);

    const ok = await auth.authenticateUser(user.username, 'synthetic-password-1');
    assert.equal(ok?.id, user.id);
  } finally {
    compareSpy.mock.restore();
  }
});

test('POST /api/auth/login returns identical status and error wording for unknown username and wrong password', async () => {
  const missing = await postJson('/api/auth/login', { username: 'no-such-user', password: 'wrong-password-1' });
  const wrong = await postJson('/api/auth/login', { username: user.username, password: 'wrong-password-1' });
  assert.equal(missing.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(missing.json, wrong.json);
  assert.equal(missing.json.error, 'Invalid username or password');

  const nonString = await postJson('/api/auth/login', { username: 123, password: 'wrong-password-1' });
  assert.equal(nonString.status, 400);
  assert.equal(nonString.json.error, 'Username and password are required');
});

// 4-point plain-English numeric boundary passwords around bcrypt's 72-UTF-8-byte limit.
const EMPTY = '';
const BYTES_71_ASCII = 'a'.repeat(71);
const BYTES_72_ASCII = 'a'.repeat(72);
const BYTES_73_ASCII = 'a'.repeat(73);
const BYTES_71_ACCENT = 'a'.repeat(69) + 'é'; // 69 + 2 = 71 UTF-8 bytes
const BYTES_72_ACCENT = 'a'.repeat(70) + 'é'; // 70 + 2 = 72 UTF-8 bytes
const BYTES_73_ACCENT = 'a'.repeat(71) + 'é'; // 71 + 2 = 73 UTF-8 bytes (72 JS chars, 73 bytes)
const BYTES_71_EMOJI = '🦖'.repeat(17) + 'abc'; // 68 + 3 = 71 UTF-8 bytes
const BYTES_72_EMOJI = '🦖'.repeat(18); // 18 * 4 = 72 UTF-8 bytes
const BYTES_73_EMOJI = '🦖'.repeat(18) + 'a'; // 72 + 1 = 73 UTF-8 bytes

test('password byte-length boundary values match 0, 71, 72, and 73 UTF-8 bytes', () => {
  assert.equal(Buffer.byteLength(EMPTY, 'utf8'), 0);
  assert.equal(Buffer.byteLength(BYTES_71_ASCII, 'utf8'), 71);
  assert.equal(Buffer.byteLength(BYTES_72_ASCII, 'utf8'), 72);
  assert.equal(Buffer.byteLength(BYTES_73_ASCII, 'utf8'), 73);
  assert.equal(Buffer.byteLength(BYTES_71_ACCENT, 'utf8'), 71);
  assert.equal(Buffer.byteLength(BYTES_72_ACCENT, 'utf8'), 72);
  assert.equal(Buffer.byteLength(BYTES_73_ACCENT, 'utf8'), 73);
  assert.equal(Buffer.byteLength(BYTES_71_EMOJI, 'utf8'), 71);
  assert.equal(Buffer.byteLength(BYTES_72_EMOJI, 'utf8'), 72);
  assert.equal(Buffer.byteLength(BYTES_73_EMOJI, 'utf8'), 73);
});

test('setup enforces 4-point password byte boundaries (0, 71, 72, 73 bytes) including multi-byte UTF-8', async () => {
  setupCalls = 0;
  const empty = await postJson('/fresh/auth/setup', { username: 'viewer', password: EMPTY });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.field, 'password');

  for (const ok of [BYTES_71_ASCII, BYTES_72_ASCII, BYTES_71_ACCENT, BYTES_72_ACCENT, BYTES_71_EMOJI, BYTES_72_EMOJI]) {
    const r = await postJson('/fresh/auth/setup', { username: 'viewer', password: ok });
    assert.equal(r.status, 200, `expected 200 for ${Buffer.byteLength(ok, 'utf8')} bytes`);
  }
  const callsAfterValid = setupCalls;

  for (const tooLong of [BYTES_73_ASCII, BYTES_73_ACCENT, BYTES_73_EMOJI]) {
    const r = await postJson('/fresh/auth/setup', { username: 'viewer', password: tooLong });
    assert.equal(r.status, 400, `expected 400 for ${Buffer.byteLength(tooLong, 'utf8')} bytes`);
    assert.equal(r.json.field, 'password');
    assert.match(r.json.error, /72/);
  }
  assert.equal(setupCalls, callsAfterValid, 'over-length setup passwords never call createUser');

  const hashSpy = mock.method(bcrypt, 'hash');
  try {
    await assert.rejects(() => auth.createLogin('other-user', BYTES_73_ACCENT), /72/);
    await assert.rejects(() => auth.setLogin(user.id, { username: user.username, password: BYTES_73_ACCENT }), /72/);
    assert.equal(hashSpy.mock.callCount(), 0, 'createLogin and setLogin reject >72 bytes before bcrypt.hash');
  } finally {
    hashSpy.mock.restore();
  }
});

test('login enforces 4-point password byte boundaries without calling bcrypt on >72 bytes for existing or unknown users', async () => {
  await auth.setLogin(user.id, { username: user.username, password: BYTES_72_ACCENT });

  const compareSpy = mock.method(bcrypt, 'compare');
  try {
    // 0 bytes (empty)
    const empty = await postJson('/api/auth/login', { username: user.username, password: EMPTY });
    assert.equal(empty.status, 400);
    assert.equal(compareSpy.mock.callCount(), 0);

    // 71 bytes (limit - 1): compared, does not match 72-byte password
    const short71 = await auth.authenticateUser(user.username, BYTES_71_ACCENT);
    assert.equal(short71, null);
    assert.equal(compareSpy.mock.callCount(), 1);

    // 72 bytes (limit): matches
    const exact72 = await auth.authenticateUser(user.username, BYTES_72_ACCENT);
    assert.equal(exact72?.id, user.id);
    assert.equal(compareSpy.mock.callCount(), 2);

    // 73 bytes (limit + 1): rejected BEFORE bcrypt.compare for both existing and unknown users
    for (const tooLong of [BYTES_73_ASCII, BYTES_73_ACCENT, BYTES_73_EMOJI]) {
      assert.equal(await auth.authenticateUser(user.username, tooLong), null);
      assert.equal(await auth.authenticateUser('no-such-user', tooLong), null);
    }
    assert.equal(compareSpy.mock.callCount(), 2, 'over-length login passwords skip bcrypt.compare consistently');

    const routeExisting = await postJson('/api/auth/login', { username: user.username, password: BYTES_73_EMOJI });
    const routeUnknown = await postJson('/api/auth/login', { username: 'no-such-user', password: BYTES_73_EMOJI });
    assert.equal(routeExisting.status, 401);
    assert.equal(routeUnknown.status, 401);
    assert.equal(routeExisting.json.error, routeUnknown.json.error);
    assert.equal(compareSpy.mock.callCount(), 2);
  } finally {
    compareSpy.mock.restore();
  }
});

test('recovery enforces 4-point password byte boundaries and skips bcrypt on over-length recovery keys', async () => {
  const proof = { kind: 'provider-password', value: 'provider-secret-pass' };

  // 0 bytes
  const empty = await postJson('/api/auth/recovery', { proof, login: { username: user.username, password: EMPTY } });
  assert.equal(empty.status, 400);
  assert.equal(empty.json.field, 'password');

  // 71 bytes and 72 bytes (multi-byte) succeed
  for (const ok of [BYTES_71_EMOJI, BYTES_72_EMOJI]) {
    const r = await postJson('/api/auth/recovery', { proof, login: { username: user.username, password: ok } });
    assert.equal(r.status, 200, `expected 200 for ${Buffer.byteLength(ok, 'utf8')} bytes`);
  }

  // 73 bytes rejected before bcrypt.hash
  const hashSpy = mock.method(bcrypt, 'hash');
  const compareSpy = mock.method(bcrypt, 'compare');
  try {
    for (const tooLong of [BYTES_73_ASCII, BYTES_73_ACCENT, BYTES_73_EMOJI]) {
      const r = await postJson('/api/auth/recovery', { proof, login: { username: user.username, password: tooLong } });
      assert.equal(r.status, 400);
      assert.equal(r.json.field, 'password');
      assert.match(r.json.error, /72/);
    }
    assert.equal(hashSpy.mock.callCount(), 0, 'over-length recovery password skips bcrypt.hash');

    // 4-point boundary test on recovery-key proof through POST /api/auth/recovery (0, 71, 72, 73 bytes)
    const emptyProof = await postJson('/api/auth/recovery', { proof: { kind: 'recovery-key', value: EMPTY } });
    assert.equal(emptyProof.status, 403);
    assert.equal(compareSpy.mock.callCount(), 0, '0-byte recovery key skips bcrypt.compare');

    const proof71 = await postJson('/api/auth/recovery', { proof: { kind: 'recovery-key', value: 'A'.repeat(71) } });
    assert.equal(proof71.status, 403);
    assert.equal(compareSpy.mock.callCount(), 1, '71-byte recovery key reaches bcrypt.compare');

    const proof72 = await postJson('/api/auth/recovery', { proof: { kind: 'recovery-key', value: 'A'.repeat(72) } });
    assert.equal(proof72.status, 403);
    assert.equal(compareSpy.mock.callCount(), 2, '72-byte recovery key reaches bcrypt.compare');

    const proof73 = await postJson('/api/auth/recovery', { proof: { kind: 'recovery-key', value: 'A'.repeat(73) } });
    assert.equal(proof73.status, 403);
    assert.equal(compareSpy.mock.callCount(), 2, '73-byte recovery key skips bcrypt.compare');
  } finally {
    hashSpy.mock.restore();
    compareSpy.mock.restore();
  }
});

test('account password change enforces 4-point byte boundaries on newPassword and skips bcrypt on >72-byte currentPassword', async () => {
  await auth.setLogin(user.id, { username: user.username, password: BYTES_72_ASCII });

  // 0 bytes (empty newPassword keeps current password)
  const keepCurrent = await postJson('/acct/account/login', {
    username: user.username,
    currentPassword: BYTES_72_ASCII,
    newPassword: EMPTY,
  });
  assert.equal(keepCurrent.status, 200);

  // 71 bytes (multi-byte) succeeds
  const to71 = await postJson('/acct/account/login', {
    username: user.username,
    currentPassword: BYTES_72_ASCII,
    newPassword: BYTES_71_ACCENT,
  });
  assert.equal(to71.status, 200);

  // 72 bytes (multi-byte) succeeds
  const to72 = await postJson('/acct/account/login', {
    username: user.username,
    currentPassword: BYTES_71_ACCENT,
    newPassword: BYTES_72_EMOJI,
  });
  assert.equal(to72.status, 200);

  const hashSpy = mock.method(bcrypt, 'hash');
  const compareSpy = mock.method(bcrypt, 'compare');
  try {
    // 73 bytes newPassword rejected before bcrypt
    for (const tooLong of [BYTES_73_ASCII, BYTES_73_ACCENT, BYTES_73_EMOJI]) {
      const r = await postJson('/acct/account/login', {
        username: user.username,
        currentPassword: BYTES_72_EMOJI,
        newPassword: tooLong,
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.field, 'newPassword');
      assert.match(r.json.error, /72/);
    }
    assert.equal(hashSpy.mock.callCount(), 0);
    assert.equal(compareSpy.mock.callCount(), 0);

    // 73 bytes currentPassword rejected before bcrypt.compare
    const badCurrent = await postJson('/acct/account/login', {
      username: user.username,
      currentPassword: BYTES_73_ASCII,
      newPassword: 'synthetic-password-9',
    });
    assert.equal(badCurrent.status, 403);
    assert.equal(badCurrent.json.field, 'currentPassword');
    assert.equal(compareSpy.mock.callCount(), 0);
  } finally {
    hashSpy.mock.restore();
    compareSpy.mock.restore();
  }
});
