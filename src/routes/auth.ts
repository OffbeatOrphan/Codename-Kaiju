/**
 * Auth routes — /api/auth/* and /api/account/*
 *
 * Public endpoints (no auth middleware):
 *   GET  /api/auth/status   — Check auth state (setup_required, login_required, authenticated) and whether sign-in is on
 *   POST /api/auth/setup    — The first login { username, password } (answers its recovery key, shown once), or
 *                             { noSignIn: true }: no sign-in, anyone on the network opens the settings
 *   POST /api/auth/login    — Authenticate and receive JWT
 *   GET  /api/auth/recovery — What "Forgot your login?" may offer ({ providerPassword })
 *   POST /api/auth/recovery/code — "Lost both?": a one-time code written to config/reset-code.txt and the log
 *   POST /api/auth/recovery — { proof, login?: { username, password }, signInOff?: true }: with only the proof, says
 *                             whether it is right; with a new login (or signInOff) it resets the sign-in and signs in.
 *                             Settings are untouched. src/auth/recovery.ts holds the proofs (no limit on tries).
 *
 * Protected (mounted after requireAuth), createAccountRoutes — the Account page:
 *   POST /api/account/login   — { currentPassword, username, newPassword? }: change the username and/or password
 *   POST /api/account/sign-in — { on: false, currentPassword } turns sign-in off; { on: true, username, password } turns
 *                               it on (only while off)
 * Every answer that makes a login carries a new token for this session and the new recovery key; errors say in words
 * what to do, with `field` naming the form field they belong to.
 */

import { Router, type Response } from 'express';
import type { User } from '../types.js';
import { MIN_PASSWORD_LENGTH, type LoginChange } from '../auth/auth.js';
import type { Proof, Recovery } from '../auth/recovery.js';

interface AuthDeps {
  hasAnyUsers: () => boolean;
  createUser: (username: string, password: string) => Promise<User>;
  authenticateUser: (username: string, password: string) => Promise<User | null>;
  generateToken: (user: User) => string;
  verifyToken: (token: string) => { userId: string; username: string } | null;
  getUserById: (id: string) => User | null;
  /** After a fresh install's first login is made: first-time setup has begun. */
  onFirstUserCreated?: () => void;
  /** Optional sign-in and "Forgot your login?"; without them the routes act as before. */
  login?: LoginDeps;
}

interface LoginDeps {
  signInOn: () => boolean;
  openUser: () => User | null;
  createLogin: (username: string, password: string) => Promise<{ user: User; recoveryKey: string }>;
  createWithoutSignIn: () => User;
  resetTarget: () => User | null;
  setLogin: (userId: string, login: { username: string; password: string } | null) => Promise<{ user: User; recoveryKey: string | null }>;
  recovery: Recovery;
}

/** A new login as typed: a username and a password long enough. Null with the error in words when it can't be used. */
function readLogin(body: any, passwordField = 'password'): { username: string; password: string } | { field: string; error: string } {
  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.[passwordField] === 'string' ? body[passwordField] : '';
  if (!username) return { field: 'username', error: 'Choose a username.' };
  if (password.length < MIN_PASSWORD_LENGTH) return { field: passwordField, error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
  return { username, password };
}

const couldNotSave = (res: Response) =>
  res.status(500).json({ error: 'Not changed: Codename: Kaiju could not save the login. Check its config folder can be written, then try again.' });

export function createAuthRoutes(deps: AuthDeps): Router {
  const router = Router();
  const { hasAnyUsers, createUser, authenticateUser, generateToken, verifyToken, getUserById, login: L } = deps;

  router.get('/auth/status', (req, res) => {
    if (!hasAnyUsers()) {
      return res.json({ status: 'setup_required' });
    }
    if (L && !L.signInOn()) {
      return res.json({ status: 'authenticated', signIn: false, manifests: L.openUser()?.manifests ?? [] });
    }

    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (!token) {
      return res.json({ status: 'login_required', signIn: true });
    }

    const payload = verifyToken(token);
    if (!payload) {
      return res.json({ status: 'login_required', signIn: true });
    }

    const user = getUserById(payload.userId);
    if (!user) {
      return res.json({ status: 'login_required', signIn: true });
    }

    res.json({ status: 'authenticated', signIn: true, username: user.username, manifests: user.manifests });
  });

  router.post('/auth/setup', async (req, res) => {
    if (hasAnyUsers()) {
      return res.status(403).json({ error: 'Setup already completed. Use login instead.' });
    }
    try {
      if (L && req.body?.noSignIn === true) {
        const user = L.createWithoutSignIn();
        deps.onFirstUserCreated?.();
        return res.json({ signIn: false, manifests: user.manifests });
      }
      const { username, password } = req.body ?? {};
      if (!username || !password) {
        return res.status(400).json({ error: 'Username and password are required' });
      }
      if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
      }
      const made = L ? await L.createLogin(username, password) : { user: await createUser(username, password), recoveryKey: undefined };
      deps.onFirstUserCreated?.();
      const token = generateToken(made.user);
      res.json({ token, username: made.user.username, manifests: made.user.manifests, recoveryKey: made.recoveryKey });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  router.post('/auth/login', async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ error: 'Username and password are required' });
      }

      const user = await authenticateUser(username, password);
      if (!user) {
        return res.status(401).json({ error: 'Invalid username or password' });
      }

      const token = generateToken(user);
      res.json({ token, username: user.username, manifests: user.manifests });
    } catch (error) {
      res.status(500).json({ error: 'Login failed' });
    }
  });

  if (!L) return router;

  router.get('/auth/recovery', (_req, res) => {
    res.json(L.recovery.offers());
  });

  router.post('/auth/recovery/code', (_req, res) => {
    if (!L.resetTarget()) return res.status(409).json({ error: 'Codename: Kaiju has no login yet: setup makes it.' });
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
    if (!target) return res.status(409).json({ error: 'Codename: Kaiju has no login yet: setup makes it.' });
    const checked = await L.recovery.check(proof);
    if (!checked.ok) return res.status(checked.status).json({ error: checked.error, field: 'proof' });
    const wantsOff = body.signInOff === true;
    if (!wantsOff && body.login === undefined) return res.json({ ok: true });
    let login: { username: string; password: string } | null = null;
    if (!wantsOff) {
      const read = readLogin(body.login);
      if ('error' in read) return res.status(400).json(read);
      login = read;
    }
    try {
      const made = await L.setLogin(target.id, login);
      L.recovery.used(proof);
      if (!login) return res.json({ ok: true, signIn: false });
      res.json({ ok: true, signIn: true, token: generateToken(made.user), username: made.user.username, recoveryKey: made.recoveryKey });
    } catch {
      couldNotSave(res);
    }
  });

  return router;
}

interface AccountDeps {
  signInOn: () => boolean;
  changeLogin: (userId: string, currentPassword: string, change: { username: string; newPassword?: string }) => Promise<LoginChange>;
  turnSignInOff: (userId: string, currentPassword: string) => Promise<boolean>;
  setLogin: (userId: string, login: { username: string; password: string } | null) => Promise<{ user: User; recoveryKey: string | null }>;
  generateToken: (user: User) => string;
}

/** The Account page's login changes, behind requireAuth (with sign-in off, it lets everyone in as the one user). */
export function createAccountRoutes(deps: AccountDeps): Router {
  const router = Router();

  router.post('/account/login', async (req, res) => {
    const body = req.body ?? {};
    if (!deps.signInOn()) return res.status(409).json({ error: 'Sign-in is off: turn it on to make a login.' });
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    if (!currentPassword) return res.status(400).json({ field: 'currentPassword', error: 'Enter your current password to confirm.' });
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!username) return res.status(400).json({ field: 'username', error: 'Choose a username.' });
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';
    if (newPassword && newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ field: 'newPassword', error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` });
    }
    try {
      const r = await deps.changeLogin((req as any).user.userId, currentPassword, { username, newPassword: newPassword || undefined });
      if (!r.ok) return res.status(r.field === 'currentPassword' ? 403 : 400).json({ field: r.field, error: r.error });
      res.json({ token: deps.generateToken(r.user), username: r.user.username, recoveryKey: r.recoveryKey });
    } catch {
      couldNotSave(res);
    }
  });

  router.post('/account/sign-in', async (req, res) => {
    const body = req.body ?? {};
    const userId = (req as any).user.userId;
    try {
      if (body.on === false) {
        if (!deps.signInOn()) return res.json({ signIn: false });
        const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
        if (!currentPassword) return res.status(400).json({ field: 'currentPassword', error: 'Enter your current password to confirm.' });
        if (!(await deps.turnSignInOff(userId, currentPassword))) return res.status(403).json({ field: 'currentPassword', error: 'The current password is wrong.' });
        return res.json({ signIn: false });
      }
      if (deps.signInOn()) return res.status(409).json({ error: 'Sign-in is already on.' });
      const read = readLogin(body);
      if ('error' in read) return res.status(400).json(read);
      const made = await deps.setLogin(userId, read);
      res.json({ signIn: true, token: deps.generateToken(made.user), username: made.user.username, recoveryKey: made.recoveryKey });
    } catch {
      couldNotSave(res);
    }
  });

  return router;
}
