// Loaded with `node --import` (NODE_OPTIONS) into the real Codename: Kaiju server: when it starts listening, it writes
// its own list of routes to KAIJU_TEST_ROUTE_LIST as [{ method, path }], so a suite can ask every route there is and a
// new one is never forgotten. Express 4 keeps a mounted router's path only as a pattern, so the path is noted as it is
// mounted.
import fs from 'node:fs';
import express from 'express';

const mountedAt = Symbol('mounted at');
const use = express.Router.use;
express.Router.use = function (...args) {
  const before = this.stack.length;
  const answer = use.apply(this, args);
  const first = typeof args[0] === 'function' ? '/' : args[0];
  for (const layer of this.stack.slice(before)) layer[mountedAt] = first;
  return answer;
};

const routesOf = (stack, prefix) => stack.flatMap((layer) => {
  if (layer.route) return Object.keys(layer.route.methods).map((m) => ({ method: m === '_all' ? 'POST' : m.toUpperCase(), path: (prefix + layer.route.path).replace(/(.)\/$/, '$1') }));
  if (!layer.handle?.stack) return [];
  const at = layer[mountedAt];
  return routesOf(layer.handle.stack, (prefix + at).replace(/\/$/, ''));
});

const listen = express.application.listen;
express.application.listen = function (...args) {
  fs.writeFileSync(process.env.KAIJU_TEST_ROUTE_LIST, JSON.stringify(routesOf(this._router.stack, '')));
  return listen.apply(this, args);
};
