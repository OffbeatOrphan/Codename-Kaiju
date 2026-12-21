/**
 * Authentication Middleware
 *
 * requireAuth - Protects API routes with JWT verification
 * validateManifestKey - Validates manifest key in Stremio URL paths
 */

import { Request, Response, NextFunction } from 'express';
import { verifyToken, getUserByManifestKey, getUserById, updateManifestLastUsed, loginNeeded, LOGIN_NEEDED, usersUnreadable, USERS_UNREADABLE } from './auth.js';
import { configUnreadable } from '../config/schema.js';

/** The file of Codename: Kaiju's own that can't be read, the login file first, and the words for it; null when both were. */
export function unreadableFile(): { status: 'users_unreadable' | 'config_unreadable'; error: string } | null {
  if (usersUnreadable()) return { status: 'users_unreadable', error: USERS_UNREADABLE };
  const error = configUnreadable();
  return error === null ? null : { status: 'config_unreadable', error };
}

/** While the login or settings file can't be read, every /api answer says so but the status, which says it too in its own words. */
export function refuseWhileFileUnreadable(req: Request, res: Response, next: NextFunction): void {
  const file = unreadableFile();
  if (!file) return next();
  if (req.method === 'GET' && req.path === '/auth/status') {
    res.json(file);
    return;
  }
  res.status(503).json({ error: file.error });
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (loginNeeded()) {
    res.status(401).json({ error: LOGIN_NEEDED });
    return;
  }

  // From the header alone: an address, its query included, is kept in histories and logs.
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }

  const user = getUserById(payload.userId);
  if (!user) {
    res.status(401).json({ error: 'User not found' });
    return;
  }

  // Attach user info to request for downstream handlers
  (req as any).user = { userId: payload.userId, username: payload.username };
  next();
}

/** What each install link has open right now (a list being built, a video being sent), so a replaced link can cut it. */
const openUnder = new Map<string, Set<Response>>();

/** Cut every request still open under an install key: its connection is closed, so a video under way stops. */
export function cutOpenRequests(manifestKey: string): void {
  const open = openUnder.get(manifestKey);
  openUnder.delete(manifestKey);
  for (const res of open ?? []) res.destroy();
}

export function validateManifestKey(req: Request, res: Response, next: NextFunction): void {
  const file = unreadableFile();
  if (file) {
    res.status(503).json({ error: file.error }); // a Player is told why, not "not found"
    return;
  }
  const { manifestKey } = req.params;
  if (!manifestKey || !getUserByManifestKey(manifestKey)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  updateManifestLastUsed(manifestKey);
  const open = openUnder.get(manifestKey) ?? new Set<Response>();
  openUnder.set(manifestKey, open);
  open.add(res);
  res.once('close', () => { open.delete(res); if (!open.size && openUnder.get(manifestKey) === open) openUnder.delete(manifestKey); });
  next();
}
