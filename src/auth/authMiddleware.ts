/**
 * Authentication Middleware
 *
 * requireAuth - Protects API routes with JWT verification (or lets everyone in when sign-in is off)
 * validateManifestKey - Validates manifest key in Stremio URL paths
 */

import { Request, Response, NextFunction } from 'express';
import { verifyToken, getUserByManifestKey, getUserById, updateManifestLastUsed, openUser } from './auth.js';

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  // No sign-in (setup's choice or Account's): everyone is let in as the one user, whose install key the link uses.
  const open = openUser();
  if (open) {
    (req as any).user = { userId: open.id, username: open.username };
    next();
    return;
  }

  // Check Authorization header first, then fall back to query param (for SSE)
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.query.token as string | undefined);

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
  const { manifestKey } = req.params;
  if (!manifestKey || !getUserByManifestKey(manifestKey)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  updateManifestLastUsed(manifestKey);
  next();
}
