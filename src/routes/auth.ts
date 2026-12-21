/**
 * Auth routes — /api/auth/* and /api/account/*
 *
 * Public endpoints (no auth middleware):
 *   GET  /api/auth/status   — Check auth state: setup_required, login_needed (a user of an older Version's "No sign-in",
 *                             with no login yet), login_required or authenticated, then with a new `token` (a sign-in
 *                             lasts 30 days from here) and `shortPassword`: the password is shorter than a new one may be
 *   POST /api/auth/setup    — The first login { username, password } (answers its recovery key, shown once), on a
 *                             fresh install or while login_needed, then for the user that is there
 *   POST /api/auth/login    — Authenticate and receive JWT
 *   GET  /api/auth/recovery — What "Forgot your login?" may offer ({ providerPassword })
 *   POST /api/auth/recovery/code — "Lost both?": a one-time code written to config/reset-code.txt
 *   POST /api/auth/recovery — { proof, login?: { username, password } }: with only the proof, says whether it is right;
 *                             with a new login it resets the sign-in and signs in.
 *                             Settings are untouched. src/auth/recovery.ts holds the proofs.
 *
 * Protected (mounted after requireAuth), createAccountRoutes — the Account page:
 *   POST /api/account/login   — { currentPassword, username, newPassword? }: change the username and/or password
 * A right login (setup, login, a reset, the Account page) leaves a signed mark in the browser (src/auth/mark.ts), and opening
 * the settings keeps it for longer. Where a password or a proof is checked, wrong tries wait (src/auth/guesses.ts): 429 with the seconds left in `wait`, which
 * the wrong answer that starts a wait carries too.
 * Every answer that makes a login carries a new token for this session and the new recovery key; errors say in words
 * what to do, with `field` naming the form field they belong to.
 */

import { Router, type Response } from 'express';
import type { User } from '../types.js';
import { isShort, isTooLong, LOGIN_NEEDED, LoginExists, MIN_PASSWORD_LENGTH, PASSWORD_TOO_LONG, type LoginChange } from '../auth/auth.js';
import type { Proof, Recovery } from '../auth/recovery.js';
import { leaveMark, keepMark } from '../auth/mark.js';
import { createGuesses, stillWaiting, type Guesses } from '../auth/guesses.js';

interface AuthDeps {
  hasAnyUsers: () => boolean;
  createUser: (username: string, password: string) => Promise<User>;
  authenticateUser: (username: string, password: string) => Promise<User | null>;
  generateToken: (user: User, shortPassword?: boolean) => string;
  verifyToken: (token: string) => { userId: string; username: string; shortPassword?: boolean } | null;
  getUserById: (id: string) => User | null;
  /** After a fresh install's first login is made: first-time setup has begun. */
  onFirstUserCreated?: () => void;
  /** The wrong tries, one count with the Account page's. */
  guesses?: Guesses;
  /** A recovery key, the login an older copy lacks and "Forgot your login?"; without them the routes act as before. */
  login?: LoginDeps;
}

interface LoginDeps {
  loginNeeded: () => boolean;
  createLogin: (username: string, password: string) => Promise<{ user: User; recoveryKey: string }>;
  createMissingLogin: (username: string, password: string) => Promise<{ user: User; recoveryKey: string }>;
  resetTarget: () => User | null;
  setLogin: (userId: string, login: { username: string; password: string }) => Promise<{ user: User; recoveryKey: string }>;
  recovery: Recovery;
}

/** A new login as typed: a username and a password long enough. Null with the error in words when it can't be used. */
function readLogin(body: any, passwordField = 'password'): { username: string; password: string } | { field: string; error: string } {
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.[passwordField] === 'string' ? body[passwordField] : '';
  if (!username) return { field: 'username', error: 'Choose a username.' };
  if (password.length < MIN_PASSWORD_LENGTH) return { field: passwordField, error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
  if (isTooLong(password)) return { field: passwordField, error: PASSWORD_TOO_LONG };
  return { username, password };
}

const couldNotSave = (res: Response) =>
  res.status(500).json({ error: 'Not changed: Codename: Kaiju could not save the login. Check its config folder can be written, then try again.' });

/** The install keys a user's profiles have now. A key that was replaced stays in the file, never in an answer. */
const shown = (manifests: User['manifests']) => manifests.map(({ formerKeys: _kept, ...profile }) => profile);

export function createAuthRoutes(deps: AuthDeps): Router {
  const router = Router();
  const { hasAnyUsers, createUser, authenticateUser, generateToken, verifyToken, getUserById, login: L, guesses = createGuesses() } = deps;

  router.get('/auth/status', (req, res) => {
    if (!hasAnyUsers()) {
      return res.json({ status: 'setup_required' });
    }
    if (L?.loginNeeded()) {
      return res.json({ status: 'login_needed' });
    }

    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (!token) {
      return res.json({ status: 'login_required' });
    }

    const payload = verifyToken(token);
    if (!payload) {
      return res.json({ status: 'login_required' });
    }

    const user = getUserById(payload.userId);
    if (!user) {
      return res.json({ status: 'login_required' });
    }

    // Opening the settings renews the sign-in. One an older Version gave runs to its own end instead: it doesn't tell
    // whether the password is short, and signing in again does.
    const { shortPassword } = payload;
    const renewed = shortPassword === undefined ? {} : { token: generateToken(user, shortPassword), shortPassword };
    keepMark(req, res);
    res.json({ status: 'authenticated', username: user.username, manifests: shown(user.manifests), ...renewed });
  });

  router.post('/auth/setup', async (req, res) => {
    const exists = () => res.status(403).json({ error: 'Codename: Kaiju already has its login. Reload this page and sign in with it.' });
    const fresh = !hasAnyUsers();
    if (!fresh && !L?.loginNeeded()) return exists();
    const read = readLogin(req.body);
    if ('error' in read) return res.status(400).json(read);
    const { username, password } = read;
    try {
      const made = !L ? { user: await createUser(username, password), recoveryKey: undefined }
        : await (fresh ? L.createLogin : L.createMissingLogin)(username, password);
      if (fresh) deps.onFirstUserCreated?.(); // an older copy's setup stays as far as it was
      const token = generateToken(made.user);
      leaveMark(req, res);
      res.json({ token, username: made.user.username, manifests: shown(made.user.manifests), recoveryKey: made.recoveryKey });
    } catch (error) {
      if (error instanceof LoginExists) return exists();
      couldNotSave(res);
    }
  });

  router.post('/auth/login', async (req, res) => {
    if (L?.loginNeeded()) return res.status(409).json({ error: LOGIN_NEEDED });
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    const guess = guesses.begin(req);
    if (guess.wait) return stillWaiting(res, guess.wait);
    try {
      const user = await authenticateUser(username, password);
      if (!user) {
        return res.status(401).json({ error: 'Invalid username or password', wait: guess.wrong() });
      }

      guess.right();
      const shortPassword = isShort(password);
      leaveMark(req, res);
      res.json({ token: generateToken(user, shortPassword), username: user.username, manifests: shown(user.manifests), shortPassword });
    } catch (error) {
      guess.none();
      res.status(500).json({ error: 'Login failed' });
    }
  });

  if (!L) return router;

  router.get('/auth/recovery', (_req, res) => {
    res.json(L.recovery.offers());
  });

  router.post('/auth/recovery/code', (_req, res) => {
    if (!L.resetTarget() || L.loginNeeded()) return res.status(409).json({ error: LOGIN_NEEDED });
    try {
      L.recovery.issueCode();
      res.json({ ok: true, file: 'config/reset-code.txt' });
    } catch {
      res.status(500).json({ error: 'Codename: Kaiju could not write config/reset-code.txt. Check its config folder can be written.' });
    }
  });

  router.post('/auth/recovery', async (req, res) => {
    const body = req.body ?? {};
    const proof = body.proof as Proof;
    const target = L.resetTarget();
    if (!target || L.loginNeeded()) return res.status(409).json({ error: LOGIN_NEEDED });
    const guess = guesses.begin(req);
    if (guess.wait) return stillWaiting(res, guess.wait, 'proof');
    const checked = await L.recovery.check(proof);
    if (!checked.ok) {
      if (!checked.guess) guess.none();
      return res.status(checked.status).json({ error: checked.error, field: 'proof', wait: checked.guess ? guess.wrong() : undefined });
    }
    guess.right();
    if (body.login === undefined) return res.json({ ok: true });
    const login = readLogin(body.login);
    if ('error' in login) return res.status(400).json(login);
    try {
      const made = await L.setLogin(target.id, login);
      L.recovery.used(proof);
      leaveMark(req, res);
      res.json({ ok: true, token: generateToken(made.user), username: made.user.username, recoveryKey: made.recoveryKey });
    } catch {
      couldNotSave(res);
    }
  });

  return router;
}

interface AccountDeps {
  changeLogin: (userId: string, currentPassword: string, change: { username: string; newPassword?: string }) => Promise<LoginChange>;
  generateToken: (user: User, shortPassword?: boolean) => string;
  /** The wrong tries, one count with signing in. */
  guesses: Guesses;
}

/** The Account page's login changes, behind requireAuth. */
export function createAccountRoutes(deps: AccountDeps): Router {
  const router = Router();

  router.post('/account/login', async (req, res) => {
    const body = req.body ?? {};
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    if (!currentPassword) return res.status(400).json({ field: 'currentPassword', error: 'Enter your current password to confirm.' });
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!username) return res.status(400).json({ field: 'username', error: 'Choose a username.' });
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (newPassword && newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ field: 'newPassword', error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` });
    }
    if (newPassword && isTooLong(newPassword)) {
      return res.status(400).json({ field: 'newPassword', error: PASSWORD_TOO_LONG });
    }
    const guess = deps.guesses.begin(req);
    if (guess.wait) return stillWaiting(res, guess.wait, 'currentPassword');
    try {
      const r = await deps.changeLogin((req as any).user.userId, currentPassword, { username, newPassword: newPassword || undefined });
      if (!r.ok && r.field === 'currentPassword') return res.status(403).json({ field: r.field, error: r.error, wait: guess.wrong() });
      guess.right();
      if (!r.ok) return res.status(400).json({ field: r.field, error: r.error });
      const shortPassword = isShort(newPassword || currentPassword);
      leaveMark(req, res);
      res.json({ token: deps.generateToken(r.user, shortPassword), username: r.user.username, recoveryKey: r.recoveryKey, shortPassword });
    } catch {
      guess.none();
      couldNotSave(res);
    }
  });

  return router;
}
