/**
 * The add-on's routes answer every website: a Player's page can be anywhere. The very headers the `cors` package's
 * defaults gave them: `Access-Control-Allow-Origin: *` on every answer, and a preflight (OPTIONS) answered at once
 * with 204, every method, the headers it asked for, and `Vary: Access-Control-Request-Headers`.
 */
import type { NextFunction, Request, Response } from 'express';

export function anyWebsite(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method !== 'OPTIONS') return next();
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
  res.vary('Access-Control-Request-Headers');
  const asked = req.headers['access-control-request-headers'];
  if (asked) res.setHeader('Access-Control-Allow-Headers', asked);
  res.statusCode = 204;
  res.setHeader('Content-Length', '0'); // Safari waits for a body without it
  res.end();
}
