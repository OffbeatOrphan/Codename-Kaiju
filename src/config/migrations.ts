/**
 * Configuration Migrations
 *
 * Runs all one-time data migrations on startup:
 *  - .env indexer migration
 *  - The indexer proxy's settings dropped, its address and login with them; told once when it was on
 *  - An old stream display layout → its nearest entry style
 *  - The old Results settings → today's one set of three
 *  - Deleted settings dropped (deletedSettingsMigration.ts); AltMount's own login and numbers too
 *  - The Ambush's one-time move
 *
 * Settings deleted before 0.2.0, the first release, are no longer dropped or converted here: 0.2.0 did that already,
 * and nothing reads them.
 */

import '../utils/envFile.js';
import { configData, configUnreadable, saveConfigFile } from './schema.js';
import { dropAltmountSettings, dropDeletedSettings, dropIndexerProxy, INDEXER_PROXY_ENV } from './deletedSettingsMigration.js';
import { foldResultsSettings } from './resultsSettings.js';
import { foldEntryStyle, ENTRY_STYLE_NAMES } from './entryStyle.js';
import { migrateToHeadStart } from './headStartMigration.js';

// Migrate from .env if config is empty and .env has indexers. A config.json that can't be read is not empty: nothing is
// migrated in its place.
if (!configUnreadable() && configData.indexers.length === 0) {
  const indexerUrls = process.env.INDEXER_URL?.split(',').map(s => s.trim()).filter(Boolean) || [];
  const indexerKeys = process.env.INDEXER_API_KEY?.split(',').map(s => s.trim()).filter(Boolean) || [];

  if (indexerUrls.length > 0) {
    configData.indexers = indexerUrls.map((url, index) => ({
      name: `Indexer ${index + 1}`,
      url,
      apiKey: indexerKeys[index] || '',
      enabled: true,
    }));

    saveConfigFile(configData);
    console.log('✅ Migrated indexers from .env to config.json');
  }
}

// The indexer proxy was removed: its settings go from an old config, its address and login with them, saved at once.
// When it was on, the user is told once (the save drops what told it) that indexer connections now go direct. Neither
// line names the address.
{
  const { dropped, wasOn } = dropIndexerProxy(configData as unknown as Record<string, unknown>);
  if (dropped) {
    saveConfigFile(configData);
    console.log(wasOn
      ? '🔓 The indexer proxy was removed: searches and NZB downloads now go straight to each indexer. Its saved address and login were deleted.'
      : '🧹 The indexer proxy was removed; its saved settings (it was off) were deleted');
  }
  const ignored = INDEXER_PROXY_ENV.filter(name => process.env[name] !== undefined && process.env[name] !== '');
  if (ignored.length > 0) {
    console.warn(`⚠️  Deprecated env vars set but ignored: ${ignored.join(', ')}. The indexer proxy was removed: searches and NZB downloads go straight to each indexer. Remove these from your environment.`);
  }
}

// The drag-to-build stream display is gone: an old custom layout becomes the nearest ready-made entry style.
{
  const style = foldEntryStyle(configData as unknown as Record<string, unknown>);
  if (style) {
    saveConfigFile(configData);
    console.log(`✅ Entry style: the old custom layout is now the ${ENTRY_STYLE_NAMES[style]} style`);
  }
}

// Deleted settings go from an old config (the one drop list, deletedSettingsMigration.ts).
{
  // The Results settings: one set of three; the movie and TV overrides, the rules and the other filters go.
  if (foldResultsSettings(configData as unknown as Record<string, unknown>)) {
    saveConfigFile(configData);
    console.log('✅ Results settings: kept the resolutions, the prefer order and the entries per resolution; removed the movie and TV overrides, the regex and SEL rules and the other filters');
  }
  if (dropDeletedSettings(configData as unknown as Record<string, unknown>)) {
    saveConfigFile(configData);
    console.log('✅ Removed deleted settings');
  }
  // Said nowhere: AltMount is gone, and these changed nothing else.
  if (dropAltmountSettings(configData as unknown as Record<string, unknown>)) saveConfigFile(configData);
}

// The Ambush: a config that saved the old default, the Play entry on a press, gets the new one once.
if (!configUnreadable()) {
  if (migrateToHeadStart(configData as unknown as Record<string, unknown>)) {
    saveConfigFile(configData);
    console.log('✅ The Play entry begins when the list is asked for (the Ambush)');
  }
}
