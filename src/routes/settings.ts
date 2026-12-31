/**
 * Settings routes — /api/settings, /api/config, /api/entry-styles
 *
 * GET  /api/config              — The settings the pages show (how the list looks, the Ambush, the name lookup's setting, Field Notes)
 *                                 and the default Biome's three old settings, which nothing changes
 * PUT  /api/settings            — Save those (nothing else a body carries is saved)
 * GET  /api/entry-styles        — Each entry style's preview
 */

import { Router } from 'express';
import type { Config } from '../types.js';
import { withoutPicks } from '../config/resultsSettings.js';
import { entryStylePreviews } from '../addon/entryStylePreview.js';
import { SLOW_CLICK } from '../play/timeoutDefaults.js';

interface SettingsDeps {
  config: Config;
  updateSettings: (settings: Record<string, any>) => void;
}

/**
 * The settings the pages read (the reduced shape), and the default Biome's three old settings.
 * Connection settings (keys, providers, indexers) are saved only by their test-then-save calls.
 */
function buildConfigResponse(config: Config) {
  return {
    // The three alone: the default Biome's answers are /api/profiles'.
    filters: config.filters && withoutPicks(config.filters),
    entryStyle: config.entryStyle,
    // Field Notes: whether the log names titles, releases and usernames (the Status page's switch).
    detailedLog: config.detailedLog,
    survey: config.survey,
    // Only the saved settings: the wait times and the Sources checked at once are env only. The name lookup: when
    // odd Source names are looked up, before the list or at play.
    play: {
      whenToResolve: config.play?.whenToResolve, oddNamesLookedUp: config.play?.oddNamesLookedUp,
      clickedFails: config.play?.clickedFails, slowClickSeconds: config.play?.slowClickSeconds,
    },
    // What the Ambush costs, for the Playback page's switch: the NZBs it grabs a title, the Sources checked
    // at once (env only). Read only, and outside play so a save that sends the group back can't store it.
    headStartDownloads: config.play?.candidateCount,
  };
}

const WHEN_TO_RESOLVE = ['on-results', 'on-tile-selection'];
const ODD_NAMES_LOOKED_UP = ['before-list', 'at-play'];
const CLICKED_FAILS = ['pulse-hunt', 'stop'];

/**
 * What a page's save may change: the entry style, the Ambush, the name lookup's setting, what a clicked entry that fails or is slow does, and Field Notes. Anything else an old page sends is not saved, the old Results page's three settings among it. Refused in words when the Ambush's value isn't one Codename: Kaiju has.
 */
function pageSave(body: unknown): Record<string, unknown> {
  const b: Record<string, unknown> = body && typeof body === 'object' ? { ...(body as Record<string, unknown>) } : {};
  const out: Record<string, unknown> = {};
  if (b.entryStyle !== undefined) out.entryStyle = b.entryStyle;
  if (b.survey !== undefined) {
    if (typeof b.survey !== 'boolean') throw new Error('Survey is on or off (true or false).');
    out.survey = b.survey;
  }
  if (b.detailedLog !== undefined) {
    if (typeof b.detailedLog !== 'boolean') throw new Error('Field Notes is on or off (true or false).');
    out.detailedLog = b.detailedLog;
  }
  const play = (b.play ?? {}) as { whenToResolve?: unknown; oddNamesLookedUp?: unknown; clickedFails?: unknown; slowClickSeconds?: unknown };
  const saved: Record<string, unknown> = {};
  if (play.whenToResolve !== undefined) {
    if (!WHEN_TO_RESOLVE.includes(play.whenToResolve as string)) throw new Error('The Ambush is on (on-results) or off (on-tile-selection).');
    saved.whenToResolve = play.whenToResolve;
  }
  if (play.oddNamesLookedUp !== undefined) {
    if (!ODD_NAMES_LOOKED_UP.includes(play.oddNamesLookedUp as string)) throw new Error('Source names are checked before the list (before-list) or at play (at-play).');
    saved.oddNamesLookedUp = play.oddNamesLookedUp;
  }
  if (play.clickedFails !== undefined) {
    if (!CLICKED_FAILS.includes(play.clickedFails as string)) throw new Error('When a clicked entry fails, Pulse Hunt takes over (pulse-hunt) or nothing else plays (stop).');
    saved.clickedFails = play.clickedFails;
  }
  if (play.slowClickSeconds !== undefined) {
    const s = play.slowClickSeconds;
    if (!Number.isInteger(s) || (s as number) < 0 || (s as number) > SLOW_CLICK.maxSeconds) throw new Error(`The time a clicked entry gets alone is a whole number of seconds from 0 to ${SLOW_CLICK.maxSeconds}.`);
    saved.slowClickSeconds = s;
  }
  if (Object.keys(saved).length > 0) out.play = saved;
  return out;
}

export function createSettingsRoutes(deps: SettingsDeps): Router {
  const router = Router();
  const { config, updateSettings } = deps;

  // Configuration API endpoint for frontend
  router.get('/config', (_req, res) => {
    res.json(buildConfigResponse(config));
  });

  // A page's save
  function handleSettingsUpdate(req: any, res: any) {
    try {
      updateSettings(pageSave(req.body));
      res.json(buildConfigResponse(config));
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  // Each entry style's preview for the Playback page: a made-up list, written as a real stream list is.
  router.get('/entry-styles', (_req, res) => {
    res.json({ previews: entryStylePreviews() });
  });

  router.put('/settings', handleSettingsUpdate);

  return router;
}
