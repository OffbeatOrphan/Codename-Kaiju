/**
 * User Authentication Manager
 *
 * Manages user accounts with persistence to JSON file.
 * Handles password hashing, JWT tokens, and device manifest management.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import type { User, UsersData, Manifest } from '../types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const USERS_FILE = path.join(__dirname, '..', '..', 'config', 'users.json');

let usersData: UsersData = { jwtSecret: '', users: [] };

function loadUsersFile(): void {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const raw = fs.readFileSync(USERS_FILE, 'utf-8');
      usersData = JSON.parse(raw);
    }
  } catch (error) {
    console.warn('⚠️  Failed to load users.json:', (error as Error).message);
  }

  if (!usersData.jwtSecret) {
    usersData.jwtSecret = crypto.randomBytes(64).toString('hex');
    saveUsersFile();
  }

  // Migrate legacy manifestKey → manifests array
  let migrated = false;
  for (const user of usersData.users) {
    if ((user as any).manifestKey && !user.manifests) {
      user.manifests = [{
        id: (user as any).manifestKey,
        name: 'Main',
        createdAt: user.createdAt,
      }];
      migrated = true;
    }
    if (!user.manifests) {
      user.manifests = [];
    }
  }
  if (migrated) {
    saveUsersFile();
    console.log('✅ Migrated users to multi-manifest format');
  }
}

/** The config folder Codename: Kaiju keeps its files in (users.json, config.json, reset-code.txt). */
export const CONFIG_DIR = path.dirname(USERS_FILE);

function writeUsersFile(data: UsersData): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2));
}

function saveUsersFile(): void {
  writeUsersFile(usersData);
}

// Debounced save for lastUsedAt updates (avoids excessive disk I/O from Stremio polling)
let lastUsedSaveTimer: ReturnType<typeof setTimeout> | null = null;
function saveUsersFileDebounced(): void {
  if (lastUsedSaveTimer) return; // already scheduled
  lastUsedSaveTimer = setTimeout(() => {
    lastUsedSaveTimer = null;
    saveUsersFile();
  }, 60_000);
}

// Load on module init
loadUsersFile();

// RESET_PASSWORD (upstream's reset, kept for old setups): RESET_PASSWORD=username:newpassword, or RESET_PASSWORD=newpassword
// with one user; restart, then remove it. The sign-in page's "Forgot your login?" is the way now (src/auth/recovery.ts).
async function checkPasswordReset(): Promise<void> {
  const resetValue = process.env.RESET_PASSWORD;
  if (!resetValue) return;
  if (usersData.users.length === 0) return;

  let targetUsername: string;
  let newPassword: string;

  if (resetValue.includes(':')) {
    const colonIndex = resetValue.indexOf(':');
    targetUsername = resetValue.slice(0, colonIndex);
    newPassword = resetValue.slice(colonIndex + 1);
  } else {
    // Single user shorthand — reset the only user
    if (usersData.users.length > 1) {
      console.error(`\n❌ Multiple users exist. Specify which user: RESET_PASSWORD=username:newpassword\n`);
      return;
    }
    targetUsername = usersData.users[0].username;
    newPassword = resetValue;
  }

  const user = usersData.users.find(
    u => u.username.toLowerCase() === targetUsername.toLowerCase()
  );
  if (!user) {
    console.error(`\n❌ User "${targetUsername}" not found. Cannot reset password.\n`);
    return;
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  commit(d => {
    const u = d.users.find(x => x.id === user.id)!;
    u.passwordHash = passwordHash;
    loginChanged(u); // signs out every browser signed in with the old password
    d.signIn = true;
  });
  console.warn(`\n⚠️  Password for "${user.username}" has been reset via RESET_PASSWORD env var.`);
  console.warn(`⚠️  REMOVE the RESET_PASSWORD variable now and restart! Next time, "Forgot your login?" on the sign-in page resets it.\n`);
}
// Top-level await is supported in ESM — ensures reset completes before server accepts requests
await checkPasswordReset();

/**
 * Change the users file all or nothing: `change` edits a copy, the copy is written, and only then does it become the
 * one in memory. A write that fails (a read-only or full config folder) throws and changes nothing, so a change the
 * page is told failed never half-happens (a password said "Not changed" never goes live in memory).
 */
function commit(change: (d: UsersData) => void): void {
  const next: UsersData = structuredClone(usersData);
  change(next);
  writeUsersFile(next);
  usersData = next;
}

/** A login change: tokens issued before it stop working (the one returned to the asking page is issued after). */
function loginChanged(u: User): void {
  u.loginVersion = (u.loginVersion ?? 0) + 1;
  u.passwordChangedAt = Math.floor(Date.now() / 1000);
}

export function hasAnyUsers(): boolean {
  return usersData.users.length > 0;
}

/** Whether opening the settings needs a sign-in. Off after setup's "No sign-in" or Account turning it off; a setup with a login and no such choice keeps it on. */
export function signInOn(): boolean {
  return usersData.signIn !== false;
}

/** With sign-in off, the one user the settings act as (its manifest key is the Install page's link). */
export function openUser(): User | null {
  return signInOn() ? null : usersData.users[0] ?? null;
}

/** A recovery key, made of letters and digits that can't be misread (no 0/O, 1/I/L), in five groups of five. */
const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function randomCode(groups: number, size = 5): string {
  const bytes = crypto.randomBytes(groups * size);
  const chars = [...bytes].map(b => KEY_ALPHABET[b % KEY_ALPHABET.length]).join('');
  return chars.match(new RegExp(`.{${size}}`, 'g'))!.join('-');
}
/** What was typed, as the code was made: case, spaces and dashes don't matter. */
export const normaliseCode = (typed: string): string => typed.toUpperCase().replace(/[^A-Z0-9]/g, '');

async function newRecoveryKey(): Promise<{ key: string; hash: string }> {
  const key = randomCode(5);
  return { key, hash: await bcrypt.hash(normaliseCode(key), 10) };
}

const usernameTaken = (d: UsersData, username: string, exceptId?: string) =>
  d.users.some(u => u.id !== exceptId && u.username.toLowerCase() === username.toLowerCase());

export async function createUser(username: string, password: string): Promise<User> {
  return (await createLogin(username, password)).user;
}

/** The first login (setup's Create login): sign-in on, with a new recovery key shown once. */
export async function createLogin(username: string, password: string): Promise<{ user: User; recoveryKey: string }> {
  if (usernameTaken(usersData, username)) throw new Error('Username already exists');
  const passwordHash = await bcrypt.hash(password, 10);
  const recovery = await newRecoveryKey();
  const now = new Date().toISOString();
  const user: User = {
    id: uuidv4(),
    username,
    passwordHash,
    manifests: [{ id: uuidv4(), name: 'Default', createdAt: now }],
    createdAt: now,
    recoveryKeyHash: recovery.hash,
  };
  commit(d => { d.users.push(user); d.signIn = true; });
  console.log(`✅ User created: ${username}`);
  return { user, recoveryKey: recovery.key };
}

/** Setup's "No sign-in": the user the settings act as, with its install key and no password. */
export function createWithoutSignIn(): User {
  const now = new Date().toISOString();
  const user: User = { id: uuidv4(), username: '', passwordHash: '', manifests: [{ id: uuidv4(), name: 'Default', createdAt: now }], createdAt: now };
  commit(d => { d.users.push(user); d.signIn = false; });
  console.log('✅ Set up with no sign-in: anyone on the network can open the settings');
  return user;
}

const passwordMatches = async (u: User, password: string) => !!u.passwordHash && bcrypt.compare(password, u.passwordHash);

export async function authenticateUser(username: string, password: string): Promise<User | null> {
  if (!signInOn()) return null;
  const user = usersData.users.find(
    u => u.username.toLowerCase() === username.toLowerCase()
  );
  if (!user) return null;
  return (await passwordMatches(user, password)) ? user : null;
}

/** The minimum password length, for the first login and for a change. */
export const MIN_PASSWORD_LENGTH = 4;

export type LoginChange =
  | { ok: true; user: User; recoveryKey: string }
  | { ok: false; field: 'currentPassword' | 'username'; error: string };

/**
 * Change the signed-in login's username and/or password (the Account page), confirmed by the current password. Every
 * token issued before the change stops working; the caller gets a new one for the session that made the change, and
 * a new recovery key replaces the old one. A blank new password keeps the current one.
 */
export async function changeLogin(userId: string, currentPassword: string, change: { username: string; newPassword?: string }): Promise<LoginChange> {
  const user = usersData.users.find(u => u.id === userId);
  if (!user || !(await passwordMatches(user, currentPassword))) return { ok: false, field: 'currentPassword', error: 'The current password is wrong.' };
  if (usernameTaken(usersData, change.username, userId)) return { ok: false, field: 'username', error: 'Another login has that username.' };
  const passwordHash = change.newPassword ? await bcrypt.hash(change.newPassword, 10) : user.passwordHash;
  const recovery = await newRecoveryKey();
  commit(d => {
    const u = d.users.find(x => x.id === userId)!;
    Object.assign(u, { username: change.username, passwordHash, recoveryKeyHash: recovery.hash });
    loginChanged(u);
  });
  console.log(`🔑 Login changed for ${change.username}`);
  return { ok: true, user: getUserById(userId)!, recoveryKey: recovery.key };
}

/** Account's "Turn sign-in off", confirmed by the current password: the login is forgotten, the install key kept. */
export async function turnSignInOff(userId: string, currentPassword: string): Promise<boolean> {
  const user = usersData.users.find(u => u.id === userId);
  if (!user || !(await passwordMatches(user, currentPassword))) return false;
  applyLogin(userId, null);
  return true;
}

/**
 * Set the one user's login (or none, for sign-in off), keeping its id and install key so the player's link still
 * works. Used by Account's "Turn sign-in on" and by a reset ("Forgot your login?"). Returns the new recovery key.
 */
export async function setLogin(userId: string, login: { username: string; password: string } | null): Promise<{ user: User; recoveryKey: string | null }> {
  if (!login) {
    applyLogin(userId, null);
    return { user: getUserById(userId)!, recoveryKey: null };
  }
  const passwordHash = await bcrypt.hash(login.password, 10);
  const recovery = await newRecoveryKey();
  applyLogin(userId, { username: login.username, passwordHash, recoveryKeyHash: recovery.hash });
  return { user: getUserById(userId)!, recoveryKey: recovery.key };
}

function applyLogin(userId: string, login: { username: string; passwordHash: string; recoveryKeyHash: string } | null): void {
  commit(d => {
    const u = d.users.find(x => x.id === userId)!;
    Object.assign(u, login ?? { username: '', passwordHash: '', recoveryKeyHash: undefined });
    if (!login) delete u.recoveryKeyHash;
    loginChanged(u);
    d.signIn = !!login;
  });
  console.log(login ? `🔑 Sign-in on, login ${login.username}` : '🔓 Sign-in off: anyone on the network can open the settings');
}

/** The user a reset acts on: the one with a login, or the first (Codename: Kaiju has one user). */
export function resetTarget(): User | null {
  return usersData.users[0] ?? null;
}

/** Whether `typed` is the recovery key of the user a reset acts on. */
export async function recoveryKeyMatches(typed: string): Promise<boolean> {
  const hash = resetTarget()?.recoveryKeyHash;
  return !!hash && !!normaliseCode(typed) && bcrypt.compare(normaliseCode(typed), hash);
}

export function getUserByManifestKey(key: string): User | null {
  return usersData.users.find(u => u.manifests.some(m => m.id === key)) || null;
}

export function getUserById(id: string): User | null {
  return usersData.users.find(u => u.id === id) || null;
}

export function generateToken(user: User): string {
  return jwt.sign(
    { userId: user.id, username: user.username, v: user.loginVersion ?? 0 },
    usersData.jwtSecret,
    { expiresIn: '7d' }
  );
}

export function verifyToken(token: string): { userId: string; username: string } | null {
  try {
    const payload = jwt.verify(token, usersData.jwtSecret) as { userId: string; username: string; iat?: number; v?: number };
    const user = usersData.users.find(u => u.id === payload.userId);
    if (!user || !signInOn()) return null;
    if ((payload.v ?? 0) !== (user.loginVersion ?? 0)) return null; // issued before the login changed, even in the same second
    if (user.passwordChangedAt && (payload.iat ?? 0) < user.passwordChangedAt) return null; // tokens made before loginVersion
    return { userId: payload.userId, username: user.username };
  } catch {
    return null;
  }
}

// ── Manifests ────────────────────────────────────────────────────────

export function getManifests(userId: string): Manifest[] {
  const user = usersData.users.find(u => u.id === userId);
  return user?.manifests ?? [];
}

export function updateManifestLastUsed(manifestKey: string): void {
  for (const user of usersData.users) {
    const manifest = user.manifests.find(m => m.id === manifestKey);
    if (manifest) {
      manifest.lastUsedAt = new Date().toISOString();
      saveUsersFileDebounced();
      return;
    }
  }
}
