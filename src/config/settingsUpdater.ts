/**
 * Settings Updater
 *
 * Handles the updateSettings function that applies bulk setting changes
 * from the UI settings panel.
 */

import type { SearchConfig } from '../types.js';
import { changeConfig, configData, saveConfigFile } from './schema.js';
import { dropDeletedSettings } from './deletedSettingsMigration.js';
import { foldResultsSettings, validateResultsSettings } from './resultsSettings.js';
import { foldEntryStyle, validateEntryStyle, type EntryStyle } from './entryStyle.js';

function applySettings(settings: {
  detailedLog?: boolean;
  searchConfig?: SearchConfig;
  filters?: any;
  entryStyle?: unknown;
  /** An old page's drag-to-build layout: saved as its nearest entry style. */
  streamDisplayConfig?: unknown;
  play?: {
    whenToResolve?: 'on-results' | 'on-tile-selection';
    oddNamesLookedUp?: 'before-list' | 'at-play';
  };
}): void {
  // The Results settings: an old page's save keeps the three and loses the rest (its movie and TV overrides
  // are not saved at all); a save the page could not have sent is refused in words before anything changes.
  const results = settings.filters !== undefined ? { filters: structuredClone(settings.filters) } : undefined;
  if (results) {
    foldResultsSettings(results);
    validateResultsSettings(results.filters);
  }
  // The entry style: an old page's layout is saved as its nearest style; a style Codename: Kaiju doesn't have is refused.
  const display: Record<string, unknown> = { entryStyle: settings.entryStyle, streamDisplayConfig: settings.streamDisplayConfig };
  if (settings.streamDisplayConfig === undefined) delete display.streamDisplayConfig;
  foldEntryStyle(display);
  if (display.entryStyle !== undefined) validateEntryStyle(display.entryStyle);
  if (settings.detailedLog !== undefined) configData.detailedLog = settings.detailedLog;
  if (settings.searchConfig !== undefined) {
    // A changed TVDB key or PIN: the kept token belongs to the old one, so it is dropped and a new one fetched at once
    // (after this save, by the new settings). Cached series episode data is keyed by tvdbId and stays: the same series
    // returns the same episodes whichever key fetched them.
    const saved = configData.searchConfig, next = settings.searchConfig;
    if ((saved?.tvdbApiKey ?? '') !== (next.tvdbApiKey ?? '') || (saved?.tvdbPin ?? '') !== (next.tvdbPin ?? '')) {
      console.log('🔗 TVDB key or PIN changed, dropping the old token');
      import('../idResolver.js').then(m => m.clearTvdbToken()).catch(() => {});
    }
    configData.searchConfig = settings.searchConfig;
  }
  if (results) configData.filters = results.filters;
  if (display.entryStyle !== undefined) {
    configData.entryStyle = display.entryStyle as EntryStyle;
  }
  if (settings.play !== undefined) {
    configData.play = { ...configData.play, ...settings.play };
  }

  // A page loaded before a setting was deleted may still send it (play.healthCheckIndexers,
  // healthChecks.maxTotalConnections, per-indexer timeouts): it is not saved.
  dropDeletedSettings({
    healthChecks: configData.healthChecks, play: configData.play, indexers: configData.indexers,
  });


  saveConfigFile(configData);
}

/** Save settings all or nothing: a save whose write fails leaves Codename: Kaiju's settings as they were (changeConfig). */
export function updateSettings(settings: Parameters<typeof applySettings>[0]): void {
  changeConfig(() => applySettings(settings));
}
