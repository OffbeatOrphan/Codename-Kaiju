/**
 * Distributor tuning routes — /api/distributor-settings
 *
 *   GET    /api/distributor-settings       — Current effective values, defaults, saved overrides, and inUse flag
 *   PUT    /api/distributor-settings       — Validate, save overrides to config.json, and push to the Distributor
 *   DELETE /api/distributor-settings       — Reset all overrides to {} (defaults) and push to the Distributor
 *   POST   /api/distributor-settings/reset — Alias for DELETE /api/distributor-settings
 *
 * Never reads or returns `configData.distributor.altmountLogin` (secret).
 */

import { Router } from 'express';
import type { DistributorSettings } from '../config/schema.js';
import {
  DISTRIBUTOR_SETTINGS_DEFAULTS,
  effectiveDistributorSettings,
  parseDistributorSettings,
  pickDistributorOverrides,
} from '../config/distributorSettings.js';

export interface DistributorSettingsDeps {
  getOverrides: () => DistributorSettings | undefined;
  saveOverrides: (overrides: DistributorSettings) => void;
  /** Sends updated settings to the Distributor if running. Resolves to an error string, or '' on success. */
  configure: () => Promise<string>;
  inUse: () => boolean;
}

/** The Distributor is the Yamata Reactor to users. */
const toUsers = (message: string) => message.replace(/\bDistributor\b/g, 'Yamata Reactor');

async function applyToDistributor(configure: () => Promise<string>): Promise<string> {
  try {
    return toUsers((await configure()) || '');
  } catch (err) {
    return toUsers((err as Error).message || 'the Yamata Reactor could not be updated');
  }
}

export function createDistributorSettingsRoutes(deps: DistributorSettingsDeps): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    const overrides = pickDistributorOverrides(deps.getOverrides());
    res.json({
      settings: effectiveDistributorSettings(overrides),
      defaults: { ...DISTRIBUTOR_SETTINGS_DEFAULTS },
      overrides,
      inUse: deps.inUse(),
    });
  });

  router.put('/', async (req, res) => {
    let parsed: ReturnType<typeof parseDistributorSettings>;
    try {
      parsed = parseDistributorSettings(req.body);
    } catch (error) {
      return res.status(400).json({ error: (error as Error).message });
    }

    try {
      deps.saveOverrides(parsed.overrides);
    } catch (error) {
      return res.status(500).json({ error: (error as Error).message });
    }

    const problem = await applyToDistributor(deps.configure);
    res.json({
      settings: parsed.effective,
      defaults: { ...DISTRIBUTOR_SETTINGS_DEFAULTS },
      overrides: parsed.overrides,
      inUse: deps.inUse(),
      ...(problem ? { warning: `Saved, but ${problem}` } : {}),
    });
  });

  async function handleReset(_req: unknown, res: any) {
    try {
      deps.saveOverrides({});
    } catch (error) {
      return res.status(500).json({ error: (error as Error).message });
    }

    const problem = await applyToDistributor(deps.configure);
    res.json({
      settings: effectiveDistributorSettings({}),
      defaults: { ...DISTRIBUTOR_SETTINGS_DEFAULTS },
      overrides: {},
      inUse: deps.inUse(),
      ...(problem ? { warning: `Reset to defaults, but ${problem}` } : {}),
    });
  }

  router.delete('/', handleReset);
  router.post('/reset', handleReset);

  return router;
}
