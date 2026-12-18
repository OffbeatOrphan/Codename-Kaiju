/**
 * Authentication Middleware
 *
 * requireAuth - Protects API routes with JWT verification
 * validateManifestKey - Validates manifest key in Stremio URL paths
 */

import { Request, Response, NextFunction } from 'express';
import { verifyToken, getUserByManifestKey, getUserById, updateManifestLastUsed, loginNeeded, LOGIN_NEEDED, usersUnreadable, USERS_UNREADABLE } from './auth.js';

/** While the login file can't be read, every /api answer says so but the status, which says it too in its own words. */
export function refuseWhileUsersUnreadable(req: Request, res: Response, next: NextFunction): void {
  if (!usersUnreadable()) return next();
  if (req.method === 'GET' && req.path === '/auth/status') {
    res.json({ status: 'users_unreadable', error: USERS_UNREADABLE });
    return;
  }
  res.status(503).json({ error: USERS_UNREADABLE });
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

export function validateManifestKey(req: Request, res: Response, next: NextFunction): void {
  if (usersUnreadable()) {
    res.status(503).json({ error: USERS_UNREADABLE }); // a Player is told why, not "not found"
    return;
  }
  const { manifestKey } = req.params;
  if (!manifestKey || !getUserByManifestKey(manifestKey)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  updateManifestLastUsed(manifestKey);
  next();
}
