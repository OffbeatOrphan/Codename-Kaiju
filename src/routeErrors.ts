/**
 * Every route's failure is answered in words, and none ends Codename: Kaiju.
 *
 * Express 4 calls a route and drops the promise an async one returns, so a throw after an `await` (an indexer removed
 * during its Update test search, a config that can't be written) would be an unhandled rejection, and Node would end Codename: Kaiju,
 * plays in flight and all. `answerRouteErrors(app)`, called once after the last route, hands every route's rejected
 * promise to Express's error path, as Express 5 does itself, and answers it with `{ ok: false, message }`, the shape the
 * settings app reads. No route is wrapped by hand, so a new one is covered too. A route that knows what went wrong still
 * says it itself.
 */
import { createRequire } from 'node:module';
import type { Express, NextFunction, Request, Response } from 'express';

type Next = (err?: unknown) => void;
interface Layer { handle: (req: unknown, res: unknown, next: Next) => unknown }

/** Express 4's `Layer.prototype.handle_request` (express/lib/router/layer.js), plus: a returned promise that rejects
 *  goes to `next(err)`. */
function handleRequest(this: Layer, req: unknown, res: unknown, next: Next): void {
  const fn = this.handle;
  if (fn.length > 3) return next(); // an error handler: not run for a request (Express 4's own rule)
  try {
    const ret = fn(req, res, next) as Promise<unknown> | undefined;
    if (ret && typeof ret.catch === 'function') ret.catch((err) => next(err ?? new Error('the route failed')));
  } catch (err) {
    next(err);
  }
}

function catchRejectedRoutes(): void {
  let layer: { prototype: { handle_request: typeof handleRequest } };
  try {
    layer = createRequire(import.meta.url)('express/lib/router/layer.js');
  } catch {
    return; // Express 5 has no such file: it sends a route's rejected promise to the error path itself
  }
  layer.prototype.handle_request = handleRequest;
}

const words = (err: unknown) =>
  ((err instanceof Error ? err.message : String(err)).split('\n')[0].trim() || 'something failed').replace(/\.$/, '');

/** The error's own 4xx or 5xx (a body that isn't JSON is 400, a too-large one 413), as Express's own handler keeps it;
 *  else 500. */
function statusOf(err: unknown): number {
  const e = err as { status?: unknown; statusCode?: unknown } | null;
  const s = e?.status ?? e?.statusCode;
  return typeof s === 'number' && s >= 400 && s < 600 ? s : 500;
}

export function answerRouteErrors(app: Express): void {
  catchRejectedRoutes();
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    console.error(`❌ ${req.method} ${req.originalUrl} failed:`, err);
    if (res.headersSent) return next(err); // part of the answer went out: Express ends the connection
    const status = statusOf(err);
    res.status(status).json({ ok: false, message: status < 500
      ? `Codename: Kaiju couldn't take that request: ${words(err)}.`
      : `Codename: Kaiju hit an error: ${words(err)}. Try again; if it happens again, Codename: Kaiju's log says more.` });
  });
}
