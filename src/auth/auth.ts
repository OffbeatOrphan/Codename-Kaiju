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
import { keepOutOfLog, named } from '../utils/appLog.js';
import { replaceFile } from '../utils/replaceFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const USERS_FILE = path.join(__dirname, '..', '..', 'config', 'users.json');

let usersData: UsersData = { jwtSecret: '', users: [] };
keepOutOfLog(() => ({ settings: usersData, installKeys: usersData.users.flatMap(u => (u.manifests ?? []).map(m => m.id)) }));

/** A login file that is there but can't be read is no new copy: nothing is written, and the settings and links stay closed. */
export const USERS_UNREADABLE = 'Codename: Kaiju can\'t read its login file, config/users.json, so its settings and install links stay closed. It has left it as it is: mend or restore the file, then restart Codename: Kaiju.';
let unreadable = false;
export const usersUnreadable = (): boolean => unreadable;

function loadUsersFile(): void {
  if (fs.existsSync(USERS_FILE)) {
    try {
      const read = JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
      if (!read || typeof read !== 'object' || !Array.isArray(read.users)) throw new Error('it is not a login file');
      usersData = read;
    } catch (error) {
      unreadable = true;
      console.error(`\n❌ ${USERS_UNREADABLE} (${(error as Error).message})\n`);
      return;
    }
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
  // Device profiles: each user's install key, today's link, is the default profile, named King of the Kaiju.
  if (!usersData.deviceProfiles) {
    for (const user of usersData.users) if (user.manifests[0]) user.manifests[0].name = DEFAULT_PROFILE_NAME;
    usersData.deviceProfiles = true;
    saveUsersFile();
    if (usersData.users.length > 0) console.log(`✅ Device profiles: the install link is the default profile, "${DEFAULT_PROFILE_NAME}"`);
  }
}

/** The default Device profile's name: today's install link becomes it, and a new setup's first link has it. */
export const DEFAULT_PROFILE_NAME = 'King of the Kaiju';

/** The config folder Codename: Kaiju keeps its files in (users.json, config.json, reset-code.txt). */
export const CONFIG_DIR = path.dirname(USERS_FILE);

function writeUsersFile(data: UsersData): void {
  if (unreadable) throw new Error(USERS_UNREADABLE); // never over a file that could not be read
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
  replaceFile(USERS_FILE, JSON.stringify(data, null, 2), 0o600); // whole or not at all, as config.json is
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
    try {
      saveUsersFile();
    } catch (error) {
      console.warn(`⚠️  The install links' last use was not saved (${(error as NodeJS.ErrnoException).code ?? 'error'}): the next visit tries again`);
    }
  }, 60_000);
}

// Load on module init
loadUsersFile();

/** Whether a user can sign in: setup's old "No sign-in" and Account's old "off" left one with no username and password. */
function hasLogin(u: User): boolean {
  return !!u.username && !!u.passwordHash;
}

/** The minimum password length, for the first login and for a change. */
export const MIN_PASSWORD_LENGTH = 10;
/** Whether a password, one from an older Version, is shorter than that: it signs in, and the pages remind of it. */
export const isShort = (password: string): boolean => password.length < MIN_PASSWORD_LENGTH;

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
    console.error(`\n❌ User "${named(targetUsername)}" not found. Cannot reset password.\n`);
    return;
  }
  if (!hasLogin(user)) {
    console.error('\n❌ Codename: Kaiju has no login yet. Open its settings to make one, and remove RESET_PASSWORD.\n');
    return;
  }

  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    console.error(`\n❌ RESET_PASSWORD is too short: use at least ${MIN_PASSWORD_LENGTH} characters. The login stays as it was.\n`);
    return;
  }

  const passwordHash = await bcrypt.hash(newPassword, 10);
  commit(d => {
    const u = d.users.find(x => x.id === user.id)!;
    u.passwordHash = passwordHash;
    loginChanged(u); // signs out every browser signed in with the old password
    d.signIn = true;
  });
  console.warn(`\n⚠️  Password for "${named(user.username)}" has been reset via RESET_PASSWORD env var.`);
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

/** A copy an older Version ran with no sign-in: its user is there, with no login. The settings stay closed until one is made; its install links work. */
export function loginNeeded(): boolean {
  return usersData.users.length > 0 && !usersData.users.some(hasLogin);
}
/** For every refusal until then; a page left open since before the update shows it. */
export const LOGIN_NEEDED = 'Codename: Kaiju has no login yet. Reload this page to make one.';
/** Another browser made the login first. */
export class LoginExists extends Error {}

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
    manifests: [{ id: uuidv4(), name: DEFAULT_PROFILE_NAME, createdAt: now }],
    createdAt: now,
    recoveryKeyHash: recovery.hash,
  };
  commit(d => {
    if (d.users.length > 0) throw new LoginExists();
    d.users.push(user);
    d.signIn = true;
  });
  console.log(`✅ User created: ${named(username)}`);
  return { user, recoveryKey: recovery.key };
}

/** The first login of a user who has none (`loginNeeded`): the same user, with its Device profiles and install links. */
export async function createMissingLogin(username: string, password: string): Promise<{ user: User; recoveryKey: string }> {
  return setLogin(usersData.users[0].id, { username, password }, true);
}

const passwordMatches = async (u: User, password: string) => !!u.passwordHash && bcrypt.compare(password, u.passwordHash);

export async function authenticateUser(username: string, password: string): Promise<User | null> {
  const user = usersData.users.find(
    u => u.username.toLowerCase() === username.toLowerCase()
  );
  if (!user) return null;
  return (await passwordMatches(user, password)) ? user : null;
}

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
  console.log(`🔑 Login changed for ${named(change.username)}`);
  return { ok: true, user: getUserById(userId)!, recoveryKey: recovery.key };
}

/**
 * Set the one user's login, keeping its id and install keys so the players' links still work: after "Forgot your
 * login?", or its first one (`first`: refused once there is one). Returns the new recovery key.
 */
export async function setLogin(userId: string, login: { username: string; password: string }, first = false): Promise<{ user: User; recoveryKey: string }> {
  const passwordHash = await bcrypt.hash(login.password, 10);
  const recovery = await newRecoveryKey();
  commit(d => {
    if (first && d.users.some(hasLogin)) throw new LoginExists();
    const u = d.users.find(x => x.id === userId)!;
    Object.assign(u, { username: login.username, passwordHash, recoveryKeyHash: recovery.hash });
    loginChanged(u);
    d.signIn = true; // an older Version reads it
  });
  console.log(`🔑 Login set for ${named(login.username)}`);
  return { user: getUserById(userId)!, recoveryKey: recovery.key };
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

/** What the browser's mark is signed with and tied to (src/auth/mark.ts): the secret, and how many times the login has changed. */
export function markBasis(): { secret: string; version: number } {
  return { secret: usersData.jwtSecret, version: usersData.users[0]?.loginVersion ?? 0 };
}

/** A sign-in: for 30 days, renewed each time the settings are opened (GET /api/auth/status), ended by a changed login. It
 *  carries whether the password it was made with is short: only its hash is kept, so no one can tell later. */
export function generateToken(user: User, shortPassword = false): string {
  return jwt.sign(
    { userId: user.id, username: user.username, v: user.loginVersion ?? 0, short: shortPassword },
    usersData.jwtSecret,
    { expiresIn: '30d' }
  );
}

/** `shortPassword` is undefined for a sign-in an older Version gave. */
export function verifyToken(token: string): { userId: string; username: string; shortPassword?: boolean } | null {
  try {
    const payload = jwt.verify(token, usersData.jwtSecret) as { userId: string; username: string; iat?: number; v?: number; short?: boolean };
    const user = usersData.users.find(u => u.id === payload.userId);
    if (!user || !hasLogin(user)) return null;
    if ((payload.v ?? 0) !== (user.loginVersion ?? 0)) return null; // issued before the login changed, even in the same second
    if (user.passwordChangedAt && (payload.iat ?? 0) < user.passwordChangedAt) return null; // tokens made before loginVersion
    return { userId: payload.userId, username: user.username, shortPassword: payload.short };
  } catch {
    return null;
  }
}

// ── Manifests ────────────────────────────────────────────────────────

export function getManifests(userId: string): Manifest[] {
  const user = usersData.users.find(u => u.id === userId);
  return user?.manifests ?? [];
}

/** Add a manifest (a Device profile's install key) to a user's list, last; written at once. Null: no such user. */
export function addManifest(userId: string, manifest: Manifest): Manifest | null {
  if (!usersData.users.some(u => u.id === userId)) return null;
  commit(d => { d.users.find(u => u.id === userId)!.manifests.push(manifest); });
  return getManifests(userId).find(m => m.id === manifest.id) ?? null;
}

/** Change one of a user's manifests, by its key; written at once. Null: the user has no such key. */
export function changeManifest(userId: string, key: string, change: (m: Manifest) => void): Manifest | null {
  if (!getManifests(userId).some(m => m.id === key)) return null;
  commit(d => { change(d.users.find(u => u.id === userId)!.manifests.find(m => m.id === key)!); });
  return getManifests(userId).find(m => m.id === key) ?? null;
}

/** Remove one of a user's manifests, by its key; written at once. Its link stops working. False: the user has no such key. */
export function removeManifest(userId: string, key: string): boolean {
  if (!getManifests(userId).some(m => m.id === key)) return false;
  commit(d => {
    const u = d.users.find(u => u.id === userId)!;
    u.manifests = u.manifests.filter(m => m.id !== key);
  });
  return true;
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
