/**
 * Settings routes — /api/settings, /api/config, /api/entry-styles
 *
 * GET  /api/config              — The settings the pages show (the Results settings, the Head start, the name lookup's setting)
 * PUT  /api/settings            — Save those (nothing else a body carries is saved)
 * POST /api/settings            — Update settings (backwards compatibility)
 * GET  /api/entry-styles        — Each entry style's preview
 */

import { Router } from 'express';
import type { Config } from '../types.js';
import { entryStylePreviews } from '../addon/entryStylePreview.js';

interface SettingsDeps {
  config: Config;
  updateSettings: (settings: Record<string, any>) => void;
}

/**
 * The settings the pages read (the reduced shape): the Results settings and the Head start.
 * Connection settings (keys, providers, indexers, AltMount) are saved only by their test-then-save calls.
 */
function buildConfigResponse(config: Config) {
  return {
    filters: config.filters,
    entryStyle: config.entryStyle,
    // Only the saved settings: the wait times and the Sources checked at once are env only. The name lookup: when
    // odd Source names are looked up, before the list or at play.
    play: { whenToResolve: config.play?.whenToResolve, oddNamesLookedUp: config.play?.oddNamesLookedUp },
    // What the Head start costs, for the Playback page's switch: the NZBs it grabs a title, the Sources checked
    // at once (env only). Read only, and outside play so a save that sends the group back can't store it.
    headStartDownloads: config.play?.candidateCount,
  };
}

const WHEN_TO_RESOLVE = ['on-results', 'on-tile-selection'];
const ODD_NAMES_LOOKED_UP = ['before-list', 'at-play'];

/**
 * What a page's save may change: the Results settings (an old page's layout too, folded into an entry style), the
 * Head start and the name lookup's setting. Anything else an old page sends is not saved. Refused in words when the Head start's value isn't one Codename: Kaiju has.
 */
function pageSave(body: unknown): Record<string, unknown> {
  const b: Record<string, unknown> = body && typeof body === 'object' ? { ...(body as Record<string, unknown>) } : {};
  const out: Record<string, unknown> = {};
  for (const k of ['filters', 'entryStyle', 'streamDisplayConfig']) if (b[k] !== undefined) out[k] = b[k];
  const play = (b.play ?? {}) as { whenToResolve?: unknown; oddNamesLookedUp?: unknown };
  const saved: Record<string, unknown> = {};
  if (play.whenToResolve !== undefined) {
    if (!WHEN_TO_RESOLVE.includes(play.whenToResolve as string)) throw new Error('The Head start is on (on-results) or off (on-tile-selection).');
    saved.whenToResolve = play.whenToResolve;
  }
  if (play.oddNamesLookedUp !== undefined) {
    if (!ODD_NAMES_LOOKED_UP.includes(play.oddNamesLookedUp as string)) throw new Error('Source names are checked before the list (before-list) or at play (at-play).');
    saved.oddNamesLookedUp = play.oddNamesLookedUp;
  }
  if (Object.keys(saved).length > 0) out.play = saved;
  return out;
}

export function createSettingsRoutes(deps: SettingsDeps): Router {
  const router = Router();
  const { config, updateSettings } = deps;

  // Configuration API endpoint for frontend
  router.get('/config', (req, res) => {
    res.json(buildConfigResponse(config));
  });

  // Shared handler for PUT and POST /settings
  function handleSettingsUpdate(req: any, res: any) {
    try {
      updateSettings(pageSave(req.body));
      res.json(buildConfigResponse(config));
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  // Each entry style's preview for the Results page: a made-up list, written as a real stream list is.
  router.get('/entry-styles', (req, res) => {
    res.json({ previews: entryStylePreviews() });
  });

  router.put('/settings', handleSettingsUpdate);
  // Keep POST for backwards compatibility
  router.post('/settings', handleSettingsUpdate);

  return router;
}
