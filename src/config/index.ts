/**
 * Configuration Manager — Barrel Export
 *
 * Import order matters: schema.ts loads the config file from disk,
 * then migrations.ts runs all one-time data migrations on the loaded data,
 * then the remaining modules are loaded (they all reference the shared configData).
 *
 * All public exports are re-exported here so that consumers can do:
 *   import { config, updateSettings, ... } from './config/index.js';
 */

// 1. Schema first — loads config from disk and initialises configData
export { configData, saveConfigFile, changeConfig, CONFIG_FILE, HELPER_FILE, NEWEST_VERSION_FILE, PLAYING_FILE } from './schema.js';
export type { ConfigData, DistributorSettings } from './schema.js';

// 2. Migrations — runs all one-time data migrations (side-effect import)
import './migrations.js';

// 3. Accessors — the main `config` object consumed by the app
export { config } from './accessors.js';
import { config as loadedConfig } from './accessors.js';
import { bindHealthCheckConnectionCap } from '../health/nntpConnection.js';
import { bindDevSwitch } from '../utils/stepTiming.js';
import { logTuningNumbers } from './tuning.js';
import { bindSavedBaseUrl } from '../utils/urlHelpers.js';
import { configData as savedConfig } from './schema.js';
// Every health-check connection (a Play-time check's, Unscramble's) follows the connection cap setting.
bindHealthCheckConnectionCap(() => loadedConfig.healthChecks?.maxTotalConnections);
// Every step line follows the dev switch: with it on, each line says so.
bindDevSwitch(() => loadedConfig.devDiagnostics);
// The tuning numbers follow the dev switch: one startup line names those set, ignored with it off.
logTuningNumbers();
// The base URL saved on the Install page counts as BASE_URL does, when BASE_URL isn't set.
bindSavedBaseUrl(() => savedConfig.baseUrl);

// 4. Indexer CRUD
export { getIndexers, addIndexer, updateIndexer, deleteIndexer, reorderIndexers } from './indexerCrud.js';

// 5. Settings updater
export { updateSettings } from './settingsUpdater.js';

// 6. Provider CRUD
export { getProviders, addProvider, updateProvider, deleteProvider, reorderProviders, appProvider } from './providerCrud.js';
