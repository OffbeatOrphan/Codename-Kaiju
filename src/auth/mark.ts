/**
 * The mark: a right login leaves a signed mark in the browser (a cookie the pages can't read, sent only to /api). Wrong
 * tries from a browser with a mark are counted for that mark alone (src/auth/guesses.ts), so strangers behind the same
 * address, such as a reverse proxy's, can't make the owner wait.
 *
 * The mark opens nothing: no route takes it for a sign-in, and a sign-in is no mark. Only a right login makes a new one;
 * a right login from a browser that has one keeps it. One that was made up, changed, or signed by anything else counts as
 * none. One from before the login last changed ("old") still counts, and all of those share one count for the address.
 */

import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';
import crypto from 'crypto';
import { markBasis } from './auth.js';

const NAME = 'kaiju_mark';
const KIND = 'mark';
const LASTS_MS = 400 * 24 * 3600_000;

export type Whose = { browser: string } | 'old' | undefined;

const cookieOf = (req: Request): string | undefined => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (part.slice(0, at).trim() === NAME) return part.slice(at + 1).trim();
  }
  return undefined;
};

/** Whose mark this request carries: a browser's own, an old one, or none (nothing, or no good mark). */
export function whose(req: Request): Whose {
  const value = cookieOf(req);
  if (!value) return undefined;
  const { secret, version } = markBasis();
  try {
    const p = jwt.verify(value, secret, { algorithms: ['HS256'] }) as { k?: string; b?: string; v?: number };
    if (p.k !== KIND || typeof p.b !== 'string' || !p.b) return undefined;
    return (p.v ?? 0) === version ? { browser: p.b } : 'old';
  } catch {
    return undefined;
  }
}

/** Leave the mark: this browser's own when it has a good one, else a new one. Called after a right login only. */
export function leaveMark(req: Request, res: Response): void {
  const had = whose(req);
  const { secret, version } = markBasis();
  const browser = typeof had === 'object' ? had.browser : crypto.randomBytes(16).toString('hex');
  // No time inside: the same mark again is the same text.
  const value = jwt.sign({ k: KIND, b: browser, v: version }, secret, { algorithm: 'HS256', noTimestamp: true });
  res.cookie(NAME, value, { httpOnly: true, sameSite: 'strict', path: '/api', maxAge: LASTS_MS });
}

/** Opening the settings with a sign-in and a good mark of the current login gives the same mark more time. */
export function keepMark(req: Request, res: Response): void {
  if (typeof whose(req) === 'object') leaveMark(req, res);
}
