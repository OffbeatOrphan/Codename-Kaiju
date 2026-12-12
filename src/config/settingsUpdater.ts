/**
 * Settings Updater
 *
 * Handles the updateSettings function that applies bulk setting changes
 * from the UI settings panel.
 */

import { DEFAULT_ALTMOUNT_CATEGORY, type UsenetProvider, type SearchConfig } from '../types.js';
import { changeConfig, configData, saveConfigFile } from './schema.js';
import { dropDeletedSettings } from './deletedSettingsMigration.js';
import { foldResultsSettings, validateResultsSettings } from './resultsSettings.js';
import { foldEntryStyle, validateEntryStyle, type EntryStyle } from './entryStyle.js';

function applySettings(settings: {
  altmountUrl?: string;
  altmountApiKey?: string;
  altmountCategory?: string;
  proxyMode?: 'disabled' | 'http';
  proxyUrl?: string;
  proxyIndexers?: Record<string, boolean>;
  searchConfig?: SearchConfig;
  useTextSearch?: boolean;
  filters?: any;
  entryStyle?: unknown;
  /** An old page's drag-to-build layout: saved as its nearest entry style. */
  streamDisplayConfig?: unknown;
  healthChecks?: {
    providers?: UsenetProvider[];
    maxTotalConnections?: number;
    verifyTlsCertificates?: boolean;
  };
  play?: {
    whenToResolve?: 'on-results' | 'on-tile-selection';
    healthCheckIndexers?: Record<string, boolean>;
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
  if (settings.altmountUrl !== undefined) {
    configData.altmountUrl = settings.altmountUrl;
  }
  if (settings.altmountApiKey !== undefined) {
    configData.altmountApiKey = settings.altmountApiKey;
  }
  if (settings.altmountCategory !== undefined) {
    configData.altmountCategory = settings.altmountCategory.trim() || DEFAULT_ALTMOUNT_CATEGORY;
  }
  // Proxy mode / URL changes invalidate the searchExitIp baseline (each
  // proxy configuration has its own exit IP). Cached search results carry
  // stamps under the old config; on grab they'd fail-closed with
  // "VPN IP changed." In-flight Play entry sessions need to be cancelled so they
  // stop walking their backup chain against the dead proxy. Detect any of
  // these settings changing and reset everything downstream together.
  const proxyConfigChanged =
    (settings.proxyMode !== undefined && settings.proxyMode !== configData.proxyMode) ||
    (settings.proxyUrl !== undefined && settings.proxyUrl !== configData.proxyUrl) ||
    (settings.proxyIndexers !== undefined && JSON.stringify(settings.proxyIndexers) !== JSON.stringify(configData.proxyIndexers));

  if (settings.proxyMode !== undefined) {
    configData.proxyMode = settings.proxyMode;
  }
  if (settings.proxyUrl !== undefined) {
    configData.proxyUrl = settings.proxyUrl;
  }
  if (settings.proxyIndexers !== undefined) {
    configData.proxyIndexers = settings.proxyIndexers;
  }

  if (proxyConfigChanged) {
    console.log(`🔒 proxy configuration changed; clearing proxy cache, search cache, Regeneration groups, and in-flight Play entry sessions`);
    import('../proxy.js').then(m => m.clearProxyCache()).catch(() => {});
    import('../addon/index.js').then(m => m.clearSearchCache?.()).catch(() => {});
    import('../play/regeneration.js').then(m => m.clearRegenerationGroups?.()).catch(() => {});
    import('../play/playEntry.js').then(m => m.cancelAllPlayEntryWalks?.()).catch(() => {});
  }
  if (settings.searchConfig !== undefined) {
    // Clear the cached TVDB bearer token if the API key changed. The token is
    // cached for 23h and tied to the key it was issued with; without this, a
    // key swap keeps using the stale token until the cache expires (or until
    // the next 401 response triggers findOnTvdb's existing retry path).
    // Cached series episode data is keyed by tvdbId and doesn't need
    // invalidation: the same series returns the same episodes regardless of
    // which key fetched them.
    const prevTvdbKey = configData.searchConfig?.tvdbApiKey;
    const nextTvdbKey = settings.searchConfig.tvdbApiKey;
    if (prevTvdbKey !== nextTvdbKey) {
      console.log('🔗 TVDB API key changed, clearing cached token');
      import('../idResolver.js').then(m => m.clearTvdbToken?.()).catch(() => {});
    }
    // The search switches an old page still sends are dropped below (dropDeletedSettings).
    configData.searchConfig = settings.searchConfig;
  }
  if (results) configData.filters = results.filters;
  if (settings.healthChecks !== undefined) {
    // Preserve providers if not included (providers are managed via CRUD endpoints)
    const existingProviders = configData.healthChecks?.providers || [];
    configData.healthChecks = {
      ...settings.healthChecks,
      providers: settings.healthChecks.providers ?? existingProviders,
    };
  }
  if (display.entryStyle !== undefined) {
    configData.entryStyle = display.entryStyle as EntryStyle;
  }
  // Cache-clear narrowly, so unrelated tweaks don't purge useful search caches.
  let playIndexersChanged = false;
  if (settings.play !== undefined) {
    const prevHcIndexersJson = JSON.stringify(configData.play?.healthCheckIndexers ?? {});
    configData.play = { ...configData.play, ...settings.play };
    playIndexersChanged =
      JSON.stringify(configData.play?.healthCheckIndexers ?? {}) !== prevHcIndexersJson;
  }

  // A page loaded before a setting was deleted may still send it (the list-time checks, Auto-queue, backups, the search
  // methods; the search switches and Zyclops, deleted; the old Regeneration settings): it is not saved.
  dropDeletedSettings({
    healthChecks: configData.healthChecks, play: configData.play, searchConfig: configData.searchConfig,
    indexers: configData.indexers,
  });


  // Search cache only needs clearing when the set of vetting indexers changes.
  if (playIndexersChanged) {
    import('../addon/index.js').then(m => m.clearSearchCache()).catch(() => {});
  }

  saveConfigFile(configData);
}

/** Save settings all or nothing: a save whose write fails leaves Codename: Kaiju's settings as they were (changeConfig). */
export function updateSettings(settings: Parameters<typeof applySettings>[0]): void {
  changeConfig(() => applySettings(settings));
}
