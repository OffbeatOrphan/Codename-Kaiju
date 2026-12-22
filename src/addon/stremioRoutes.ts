/**
 * Stremio add-on HTTP endpoints independent of the stream router:
 *   - GET /manifest.json — add-on manifest with absolute logo URL
 *   - GET /configure     — Stremio's "Configure" button target
 * and `mountPlayerLinks`, which mounts them, the stream list and the play routes under both install links.
 */
import express from 'express';
import { addonRouter, type AddonAnswers } from './addonRouter.js';
import { anyWebsite } from '../anyWebsite.js';
import { MANIFEST_PATH, PLAY_PATHS, STREAM_LIST_PATH } from './playerPaths.js';

export interface StremioMetaDeps {
  manifest: { name: string; [key: string]: unknown };
  resolveBaseUrl: (req: express.Request) => string;
  getContext: () => { manifestKey?: string; baseUrl?: string } | undefined;
  profileNameOf: (manifestKey: string) => string | undefined;
}

/** Format the Stremio manifest display name for a Biome, falling back cleanly when unnamed. */
function formatManifestName(baseName: string, profileName?: string): string {
  const trimmed = profileName?.trim();
  return trimmed ? `${baseName} · ${trimmed}` : baseName;
}

/** Build a Biome-specific manifest response object without mutating the base manifest. */
function buildProfileManifest<T extends { name: string }>(
  baseManifest: T,
  baseUrl: string,
  profileName?: string,
): T & { logo: string } {
  return {
    ...baseManifest,
    name: formatManifestName(baseManifest.name, profileName),
    logo: `${baseUrl}/icon-512.png`,
  };
}

/** Redirect Stremio's Configure button cleanly to the settings UI without leaking the install key. */
function handleConfigure(_req: express.Request, res: express.Response): void {
  res.removeHeader('Access-Control-Allow-Origin');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.redirect(302, '/');
}

/** Express router mounted behind `validateManifestKey` at both `/:manifestKey` and `/stremio/:manifestKey`. */
export function createStremioMetaRoutes(deps: StremioMetaDeps): express.Router {
  const router = express.Router({ mergeParams: false });

  // Serve manifest with Biome name and absolute logo URL (Stremio doesn't resolve relative paths correctly)
  router.get(MANIFEST_PATH, (req, res) => {
    const ctx = deps.getContext();
    const baseUrl = ctx?.baseUrl || deps.resolveBaseUrl(req);
    const profileName = ctx?.manifestKey ? deps.profileNameOf(ctx.manifestKey) : undefined;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(buildProfileManifest(deps.manifest, baseUrl, profileName)));
  });

  // Stremio's Configure button opens /:manifestKey/configure or /stremio/:manifestKey/configure
  router.get('/configure', handleConfigure);

  return router;
}

export interface PlayerLinkDeps {
  meta: StremioMetaDeps;
  addon: AddonAnswers;
  /** The play routes (`/play/stream`, `/play/v`). */
  playRoutes: express.Router;
  validateManifestKey: express.RequestHandler;
  rememberPlayerAddressOf: express.RequestHandler;
  /** The request's context (its install key, base address and link prefix) for the routes under a link. */
  contextMiddleware: (pathPrefix: string) => express.RequestHandler;
}

/** The answer to a path no route answered. */
const notFound: express.RequestHandler = (_req, res) => { res.status(404).json({ error: 'Not found' }); };

/** `inner` behind a router that lets any website read the answers to `paths` (GET, HEAD and a preflight): the same
 *  router level as `inner`'s own routes, so the paths match as theirs do. */
function forAnyWebsite(paths: string[], inner: express.Router, mergeParams: boolean): express.Router {
  const router = express.Router({ mergeParams });
  router.route(paths).get(anyWebsite).options(anyWebsite);
  router.use(inner);
  return router;
}

/** The routes a Player reaches through an install link, at `/stremio/:manifestKey` (mounted first, so its prefix is
 *  never read as a key) and `/:manifestKey` (the older link). server.ts mounts them after the `/api` routes' own 404, so
 *  an `/api` address is never read as an install key. The key is checked first: a wrong one is not found, for no
 *  website. Under a right key only a Player's own answers (the manifest, a stream list and a play, by GET, HEAD or a
 *  preflight) are for any website (`anyWebsite`); Configure, another method and a path no route answers are for none,
 *  and such a path is not found, never the settings app. */
export function mountPlayerLinks(app: express.Express, deps: PlayerLinkDeps): void {
  const addon = express.Router({ mergeParams: false });
  addon.use(createStremioMetaRoutes(deps.meta));
  addon.use(addonRouter(deps.addon));
  const stremioRouter = forAnyWebsite([MANIFEST_PATH, STREAM_LIST_PATH], addon, false);
  const playRouter = forAnyWebsite(Object.values(PLAY_PATHS), deps.playRoutes, true);
  const { validateManifestKey, rememberPlayerAddressOf } = deps;
  for (const prefix of ['/stremio', '']) {
    const link = `${prefix}/:manifestKey`;
    app.use(`${link}/play`, validateManifestKey, rememberPlayerAddressOf, playRouter, notFound);
    app.use(link, validateManifestKey, rememberPlayerAddressOf, deps.contextMiddleware(prefix), stremioRouter, notFound);
  }
}
