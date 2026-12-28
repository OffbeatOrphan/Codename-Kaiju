/**
 * Configuration Migrations
 *
 * Runs all one-time data migrations on startup:
 *  - .env indexer migration
 *  - The old Results settings → today's one set of three
 *
 * Any other setting Codename: Kaiju no longer has is left in the file as it is: nothing reads it.
 */

import '../utils/envFile.js';
import { configData, configUnreadable, saveConfigFile } from './schema.js';
import { foldResultsSettings } from './resultsSettings.js';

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

// The Results settings: one set of three; the movie and TV overrides, the rules and the other filters go.
if (foldResultsSettings(configData as unknown as Record<string, unknown>)) {
  saveConfigFile(configData);
  console.log('✅ Results settings: kept the resolutions, the prefer order and the entries per resolution; removed the movie and TV overrides, the regex and SEL rules and the other filters');
}
