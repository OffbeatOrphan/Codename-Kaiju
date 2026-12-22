/**
 * User Authentication Manager
 *
 * Manages user accounts with persistence to JSON file.
 * Handles password hashing, JWT tokens, and device manifest management.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { User, UsersData, Manifest } from '../types.js';
import { keepOutOfLog, named } from '../utils/appLog.js';
import { replaceFile } from '../utils/replaceFile.js';
import { linkEnds } from './endedLinks.js';
import { wholeJson } from '../utils/wholeJson.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const USERS_FILE = path.join(__dirname, '..', '..', 'config', 'users.json');

let usersData: UsersData = { jwtSecret: '', users: [] };
keepOutOfLog(() => ({ settings: usersData, installKeys: usersData.users.flatMap(u => (u.manifests ?? []).flatMap(m => [m.id, ...(m.formerKeys ?? [])])) }));

/** A login file that is there but can't be read is no new copy: nothing is written, and the settings and links stay closed. */
export const USERS_UNREADABLE = 'Codename: Kaiju can\'t read its login file, config/users.json, so its settings and install links stay closed. It has left it as it is: mend or restore the file, then restart Codename: Kaiju.';
let unreadable = false;
export const usersUnreadable = (): boolean => unreadable;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A list of records, as `users` and each user's `manifests` are (an older Version's user has no `manifests`). */
const areRecords = (v: unknown): v is Record<string, unknown>[] => Array.isArray(v) && v.every(isRecord);

/** The login file's users, null when there is no file (a new copy), or why it can't be read, in words of our own. */
function readUsers(): UsersData | string | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(USERS_FILE);
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' ? null : message;
  }
  const json = wholeJson(bytes);
  if ('wrong' in json) return json.wrong;
  const read = json.value;
  if (!isRecord(read) || !areRecords(read.users)) return 'it is not a login file';
  if (!read.users.every(u => u.manifests === undefined || u.manifests === null || areRecords(u.manifests))) return 'its install links are not a list';
  return read as unknown as UsersData;
}

function loadUsersFile(): void {
  const read = readUsers();
  if (typeof read === 'string') {
    unreadable = true;
    console.error(`\n❌ ${USERS_UNREADABLE} What is wrong with it: ${read}.\n`);
    return;
  }
  if (read) usersData = read;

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

// Debounced save for lastUsedAt and playerAddress updates (avoids excessive disk I/O from Stremio polling)
let lastUsedSaveTimer: ReturnType<typeof setTimeout> | null = null;

function saveDeferredUsersFile(retryNote: string): void {
  try {
    saveUsersFile();
  } catch (error) {
    // Exact wording asserted by tests/integration/config-write-fails.mjs
    console.warn(`⚠️  The install links' last use was not saved (${(error as NodeJS.ErrnoException).code ?? 'error'})${retryNote}`);
  }
}

function saveUsersFileDebounced(): void {
  if (lastUsedSaveTimer) return; // already scheduled
  lastUsedSaveTimer = setTimeout(() => {
    lastUsedSaveTimer = null;
    saveDeferredUsersFile(': the next visit tries again');
  }, 60_000);
  lastUsedSaveTimer.unref();
}

/** Flush any pending deferred users.json save (called on graceful shutdown). */
export function flushPendingUsersSave(): void {
  if (!lastUsedSaveTimer) return;
  clearTimeout(lastUsedSaveTimer);
  lastUsedSaveTimer = null;
  saveDeferredUsersFile('');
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
  if (lastUsedSaveTimer) {
    clearTimeout(lastUsedSaveTimer);
    lastUsedSaveTimer = null;
  }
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

/** The maximum password length in UTF-8 bytes (matching bcrypt's 72-byte input limit). */
export const MAX_PASSWORD_BYTES = 72;
/** Plain-English error when a password exceeds MAX_PASSWORD_BYTES. */
export const PASSWORD_TOO_LONG = `Use at most ${MAX_PASSWORD_BYTES} bytes.`;
/** Whether a password exceeds the maximum UTF-8 byte length. */
export const isTooLong = (password: string): boolean =>
  password.length > MAX_PASSWORD_BYTES || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES;

/** The first login (setup's Create login): sign-in on, with a new recovery key shown once. */
export async function createLogin(username: string, password: string): Promise<{ user: User; recoveryKey: string }> {
  if (isTooLong(password)) throw new Error(PASSWORD_TOO_LONG);
  if (usernameTaken(usersData, username)) throw new Error('Username already exists');
  const passwordHash = await bcrypt.hash(password, 10);
  const recovery = await newRecoveryKey();
  const now = new Date().toISOString();
  const user: User = {
    id: crypto.randomUUID(),
    username,
    passwordHash,
    manifests: [{ id: crypto.randomUUID(), name: DEFAULT_PROFILE_NAME, createdAt: now }],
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

/** Cost-10 hash compared against when a username has no account, so login checks do matching work either way. */
const DUMMY_PASSWORD_HASH = '$2b$10$XNqevzI69TrPvr523XOXzueHuiKEsF0HRjPJuzRNWrPxygHqXNgKy';

const passwordMatches = async (u: User, password: string) =>
  !isTooLong(password) && !!u.passwordHash && bcrypt.compare(password, u.passwordHash);

export async function authenticateUser(username: string, password: string): Promise<User | null> {
  if (isTooLong(password)) return null;
  const user = usersData.users.find(
    u => u.username.toLowerCase() === username.toLowerCase()
  );
  if (!user || !user.passwordHash) {
    await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    return null;
  }
  return (await passwordMatches(user, password)) ? user : null;
}

export type LoginChange =
  | { ok: true; user: User; recoveryKey: string }
  | { ok: false; field: 'currentPassword' | 'username' | 'newPassword'; error: string };

/**
 * Change the signed-in login's username and/or password (the Account page), confirmed by the current password. Every
 * token issued before the change stops working; the caller gets a new one for the session that made the change, and
 * a new recovery key replaces the old one. A blank new password keeps the current one.
 */
export async function changeLogin(userId: string, currentPassword: string, change: { username: string; newPassword?: string }): Promise<LoginChange> {
  if (change.newPassword && isTooLong(change.newPassword)) {
    return { ok: false, field: 'newPassword', error: PASSWORD_TOO_LONG };
  }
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
  if (isTooLong(login.password)) throw new Error(PASSWORD_TOO_LONG);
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
  const code = normaliseCode(typed);
  return !!hash && !!code && !isTooLong(code) && bcrypt.compare(code, hash);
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
    { algorithm: 'HS256', expiresIn: '30d' }
  );
}

/** `shortPassword` is undefined for a sign-in an older Version gave. */
export function verifyToken(token: string): { userId: string; username: string; shortPassword?: boolean } | null {
  try {
    const payload = jwt.verify(token, usersData.jwtSecret, { algorithms: ['HS256'] }) as { userId: string; username: string; iat?: number; v?: number; short?: boolean };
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

/** Change one of a user's manifests, by its key; written at once unless `deferSave` coalesces the save. Null: the user has no such key. */
export function changeManifest(
  userId: string,
  key: string,
  change: (m: Manifest) => void,
  options?: { deferSave?: boolean }
): Manifest | null {
  const manifest = getManifests(userId).find(m => m.id === key);
  if (!manifest) return null;
  if (options?.deferSave) {
    change(manifest);
    saveUsersFileDebounced();
    return manifest;
  }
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
  linkEnds(key);
  return true;
}

/** The manifest that has or once had this install key (for a name in the plays' history); a former key opens nothing. */
export function manifestEverNamed(key: string): Manifest | undefined {
  for (const u of usersData.users) {
    const m = u.manifests.find(m => m.id === key || m.formerKeys?.includes(key));
    if (m) return m;
  }
  return undefined;
}

/** Give one of a user's manifests a fresh install key, keeping its place, name and settings; written at once. The old key
 *  answers nothing from then on, and goes to `formerKeys` so the log keeps it out after a restart too. The user's legacy
 *  `manifestKey` (read by an older Version) follows when it was that key. Null: the user has no such key. */
export function renewManifestKey(userId: string, key: string): Manifest | null {
  if (!getManifests(userId).some(m => m.id === key)) return null;
  const fresh = crypto.randomUUID();
  commit(d => {
    const u = d.users.find(u => u.id === userId)!;
    const m = u.manifests.find(m => m.id === key)!;
    m.formerKeys = [...(m.formerKeys ?? []), key];
    m.id = fresh;
    if (u.manifestKey === key) u.manifestKey = fresh;
  });
  linkEnds(key);
  return getManifests(userId).find(m => m.id === fresh) ?? null;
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
