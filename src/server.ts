/**
 * HTTP Server
 *
 * Express app serving the React UI, Stremio addon manifest, and all API routes.
 * Default port: 1337 (override with PORT env var).
 */


import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import addonSDK from 'stremio-addon-sdk';
import addon, { clearSearchCache, addonManifest } from './addon/index.js';
import { config, getIndexers, addIndexer, updateSettings, getProviders, addProvider, updateProvider, deleteProvider, reorderProviders } from './config/index.js';
import { runStaleIndexerStatsCleanup } from './statsTracker.js';
import { handleStream, isStreamCached, saveCacheToDisk } from './play/index.js';
import { proxyFetch } from './proxy.js';
import { fetchIndexerCaps } from './parsers/newznabClient.js';
import { prefetchIndexerCaps } from './addon/searchOrchestrator.js';
import { hasAnyUsers, createUser, authenticateUser, generateToken, verifyToken, getUserById, getManifests } from './auth/auth.js';
import * as login from './auth/auth.js';
import { createRecovery } from './auth/recovery.js';
import { requireAuth, validateManifestKey } from './auth/authMiddleware.js';
import { requestContext } from './requestContext.js';
import { answerRouteErrors } from './routeErrors.js';
import { resolveBaseUrl } from './utils/urlHelpers.js';
import { UI_PAGE_PATH, OLD_UI_PATH } from './uiPages.js';
import { initAnimeDatabase, startDailyRefresh, stopDailyRefresh, getDatabaseStatus } from './anime/animeDatabase.js';
import path from 'path';
import { fileURLToPath } from 'url';

import { CODENAME_KAIJU_VERSION } from './version.js';

// Route modules
import { createAuthRoutes, createAccountRoutes } from './routes/auth.js';
import { createIndexerRoutes } from './routes/indexers.js';
import { createIndexerTableRoutes } from './routes/indexerTable.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createDistributorSettingsRoutes } from './routes/distributorSettings.js';
import { createPlayApiRoutes, createPlayStreamRoutes } from './routes/play.js';
import { createHealthCheckRoutes } from './routes/healthCheck.js';
import { builtInAltmountError, ensureBuiltInAltmount, startBuiltInAltmountSetup } from './backends/altmountSetup.js';
import { isAltmountBuiltIn } from './backends/altmountBuiltIn.js';
import { distributor } from './distributor/index.js';
import { getActiveBackend } from './backends/index.js';
import { configData, saveConfigFile, changeConfig, CONFIG_FILE, HELPER_FILE, NEWEST_VERSION_FILE, appProvider } from './config/index.js';
import { bindVerifyTlsCertificates } from './health/nntpConnection.js';
import { createStatusRoutes } from './routes/status.js';
import { clearReadyCache, forgetDeadSources } from './play/index.js';
import { createSetupRoutes } from './routes/setup.js';
import { createUsenetProviderRoutes } from './routes/usenetProvider.js';
import { createTitleLookupRoutes } from './routes/titleLookups.js';
import { testTmdbKey, testTvdbKey } from './lookups/keyTests.js';
import { clearTvdbToken } from './idResolver.js';
import { getSetupState, markSetupStarted, markSetupFinished } from './setup/setupState.js';
import { tryIt } from './setup/tryIt.js';
import { readHelperFile } from './setup/helperFile.js';
import { playerAddressOf } from './setup/installAddress.js';
import { createInstallRoutes } from './routes/install.js';
import { isNewer, isVersion, readNewestVersion } from './setup/newestVersion.js';
import { createVersionRoutes } from './routes/version.js';
import { testUsenetLogin } from './health/usenetLoginTest.js';
import { startStartupCheck } from './setup/startupCheck.js';
import { HelperRepair } from './setup/helperRepair.js';
import { Updating } from './setup/updating.js';
import { videoPlaying } from './play/playingFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const { getRouter } = addonSDK;
const PORT = process.env.PORT || 1337;

// TLS certificate checks for NNTP follow the current setting.
bindVerifyTlsCertificates(() => config.healthChecks?.verifyTlsCertificates !== false);

const app = express();
app.set('trust proxy', 1);

// Middleware
// Other websites may ask for everything but /api/version, whose clicks restart Codename: Kaiju and can drop settings: with
// sign-in off, any website open in the viewer's browser could send them. Its browser asks first there too, as they are
// JSON, and gets no yes. Codename: Kaiju's own page needs none, at whatever address it is opened.
app.use('/api/version', (_req, res, next) => { res.locals.ownPageOnly = true; next(); });
const anyWebsite = cors();
app.use((req, res, next) => (res.locals.ownPageOnly ? next() : anyWebsite(req, res, next)));
// A save from an old settings page can still carry its regex and SEL rules (deleted: dropped on save), which can
// exceed Express's default 100 KB. 5 MB is headroom while still a hard cap against pathological payloads.
app.use(express.json({ limit: '5mb' }));
// Serve static files — hashed assets get long cache, non-hashed files (sw.js, index.html) get no-cache
const staticMiddleware = express.static('ui/dist', {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('sw.js') || filePath.endsWith('registerSW.js') || filePath.endsWith('manifest.webmanifest')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
});
app.use(staticMiddleware);
app.use('/stremio', staticMiddleware);

// Health check (public — used by Docker HEALTHCHECK)
app.get('/health', (req, res) => {
  const animeDb = getDatabaseStatus();
  res.json({
    status: 'ok',
    indexers: config.indexers.length,
    animeDbLoaded: animeDb.loaded,
    animeDbLastRefresh: animeDb.lastRefresh,
    animeDbMappings: animeDb.totalMappings,
    version: CODENAME_KAIJU_VERSION,
  });
});

// --- Auth endpoints (public, no auth required) ---
// Mounted at /api so routes are /api/auth/status, /api/auth/setup, /api/auth/login
app.use('/api', createAuthRoutes({
  hasAnyUsers,
  createUser,
  authenticateUser,
  generateToken,
  verifyToken,
  getUserById,
  onFirstUserCreated: markSetupStarted,
  login: { ...login, recovery: createRecovery({ providerPasswords: () => (config.healthChecks?.providers ?? []).map(p => p.password) }) },
}));

// --- Auth middleware for all remaining /api/* routes ---
app.use('/api', requireAuth);

// --- Change the login, or turn sign-in on or off (protected; the Account page) ---
app.use('/api', createAccountRoutes(login));

// --- Protected API routes ---

// Shared stream deps (used by both API routes and key-protected stream proxy)
const playDeps = {
  config,
  handleStream,
  isStreamCached,
};

// The Indexers page's calls first: their paths are not indexer names.
app.use('/api/indexers', createIndexerTableRoutes({ proxyFetch }));
app.use('/api/indexers', createIndexerRoutes({
  getIndexers,
  addIndexer,
  fetchIndexerCaps,
  proxyFetch,
}));

app.use('/api', createSettingsRoutes({
  config,
  updateSettings,
}));

app.use('/api/distributor-settings', createDistributorSettingsRoutes({
  getOverrides: () => configData.distributor?.settings,
  saveOverrides: (settings) => changeConfig(() => {
    configData.distributor = { ...configData.distributor, settings };
    saveConfigFile(configData);
  }),
  // AltMount is told its share of the connections too.
  configure: async () => (distributor.inUse() ? syncProvider() : ''),
  inUse: () => distributor.inUse(),
}));

app.use('/api/play', createPlayApiRoutes(playDeps));

/** After a provider save: the Distributor gets it, then the built-in AltMount what is its own. */
const syncProvider = async (): Promise<string> => {
  const refused = await distributor.configure();
  // AltMount's set-up needs the Distributor's config: it tries again by itself.
  if (refused) void ensureBuiltInAltmount();
  const failed = refused || await ensureBuiltInAltmount();
  return failed && `the ${refused ? 'Distributor' : 'built-in AltMount'} didn't take it: ${failed}`;
};

app.use('/api/health-check', createHealthCheckRoutes({
  getProviders,
  addProvider,
  updateProvider,
  deleteProvider,
  reorderProviders,
  onProvidersChanged: syncProvider,
}));

// The Usenet page's two checks, which the start-up check runs too.
const verifyTlsCertificates = () => config.healthChecks?.verifyTlsCertificates !== false;
const altmountState = async () => {
  const s = await getActiveBackend().status();
  return { builtIn: isAltmountBuiltIn(), setupError: builtInAltmountError(), ok: s.ok, httpStatus: s.httpStatus, message: s.message };
};

app.use('/api/usenet', createUsenetProviderRoutes({
  getProviders,
  addProvider,
  updateProvider,
  testLogin: testUsenetLogin,
  onProviderSaved: syncProvider,
  getVerifyTlsCertificates: verifyTlsCertificates,
  setVerifyTlsCertificates: on => {
    configData.healthChecks = { providers: [], ...configData.healthChecks, verifyTlsCertificates: on };
    saveConfigFile(configData);
  },
  altmount: altmountState,
}));

app.use('/api/setup', createSetupRoutes({
  getSetupState: () => getSetupState(hasAnyUsers()),
  tryIt,
  finish: markSetupFinished,
  desktopSleepsWhenPluggedIn: () => readHelperFile(HELPER_FILE).desktopSleepsWhenPluggedIn === true,
}));

app.use('/api/install', createInstallRoutes({
  manifestKeyOf: (userId) => getManifests(userId)[0]?.id,
  savedAddress: () => configData.baseUrl,
  saveAddress: (base) => changeConfig(() => { configData.baseUrl = base; saveConfigFile(configData); }),
  helperAddress: () => readHelperFile(HELPER_FILE).addressUrl,
  playerAddress: () => configData.playerAddress,
}));

// The Kaiju Version Helper's repair: the line to paste in a terminal when nothing else helped, else null.
const helperRepair = new HelperRepair(path.dirname(CONFIG_FILE), CODENAME_KAIJU_VERSION);
app.get('/api/helper', (_req, res) => { res.json({ line: helperRepair.line() ?? updating.repairLine() }); });

// The Version that is out, from the Kaiju Version Helper's file, and the update to it.
const saveNotNow = (version: string) => changeConfig(() => { configData.notNowVersion = version; saveConfigFile(configData); });
const updating = new Updating({
  configDir: path.dirname(CONFIG_FILE),
  running: CODENAME_KAIJU_VERSION,
  playing: videoPlaying,
  fetchFreshHelper: () => helperRepair.fetchFreshHelper(),
  repairLine: (to) => helperRepair.repairLine(to),
  hideInLine: (version) => { if (!isVersion(configData.notNowVersion) || isNewer(version, configData.notNowVersion)) saveNotNow(version); },
});
app.use('/api/version', createVersionRoutes({
  running: CODENAME_KAIJU_VERSION,
  before: () => readHelperFile(HELPER_FILE).before,
  updating,
  playing: videoPlaying,
  newest: () => readNewestVersion(NEWEST_VERSION_FILE, CODENAME_KAIJU_VERSION),
  notNow: () => configData.notNowVersion,
  saveNotNow,
}));

app.use('/api/lookups', createTitleLookupRoutes({
  getSearchConfig: () => config.searchConfig ?? {},
  saveSearchConfig: (keys) => {
    updateSettings({ searchConfig: { ...config.searchConfig, ...keys } });
    // A new PIN with the same key needs a new login too.
    if ('tvdbPin' in keys) clearTvdbToken();
  },
  testTmdb: testTmdbKey,
  testTvdb: testTvdbKey,
}));

// The Status page: Clear cache forgets saved searches and remembered Sources (ready and dead); settings stay.
app.use('/api/status', createStatusRoutes({
  version: CODENAME_KAIJU_VERSION,
  clearCache: () => ({ searches: clearSearchCache(), sources: clearReadyCache() + forgetDeadSources() }),
}));

// --- The settings app's pages: each page address answers with the app, ahead of the manifest-key routes ---
const sendUiPage = (file: string) => (_req: express.Request, res: express.Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '..', 'ui', 'dist', file));
};
app.get(UI_PAGE_PATH, sendUiPage('index.html'));
app.get(OLD_UI_PATH, sendUiPage('index.html'));

// --- Key-protected proxy routes (no JWT auth, validated by manifest key) ---
// Mounted at both /:manifestKey/ (legacy) and /stremio/:manifestKey/ (recommended for reverse proxy setups)

const playRoutes = createPlayStreamRoutes(playDeps);
const stremioRouter = express.Router({ mergeParams: false });
// Serve manifest with absolute logo URL (Stremio doesn't resolve relative paths correctly)
stremioRouter.get('/manifest.json', (req, res) => {
  const baseUrl = requestContext.getStore()?.baseUrl || resolveBaseUrl(req);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ ...addonManifest, logo: `${baseUrl}/icon-512.png` }));
});
stremioRouter.use(getRouter(addon));

const contextMiddleware = (pathPrefix: string) => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  requestContext.run({ manifestKey: req.params.manifestKey, baseUrl: resolveBaseUrl(req), pathPrefix }, () => next());
};

// The address a player reached the add-on at, kept in the settings when it changes, for the address warning.
const rememberPlayerAddress = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  const address = playerAddressOf(req.get('host'), req.protocol);
  if (address && address !== configData.playerAddress) {
    try {
      changeConfig(() => { configData.playerAddress = address; saveConfigFile(configData); });
    } catch (e) {
      console.warn(`[install] Couldn't keep the address a player reached Codename: Kaiju at: ${(e as Error).message}`);
    }
  }
  next();
};

// /stremio/ prefixed routes (recommended for new installations and reverse proxy setups)
// Must be mounted BEFORE root-level routes so /stremio/:manifestKey matches before /:manifestKey captures "stremio"
app.use('/stremio/:manifestKey/play', validateManifestKey, rememberPlayerAddress, playRoutes);
app.use('/stremio/:manifestKey', validateManifestKey, rememberPlayerAddress, contextMiddleware('/stremio'), stremioRouter);

// Root-level routes (legacy, still works for existing installations)
app.use('/:manifestKey/play', validateManifestKey, rememberPlayerAddress, playRoutes);
app.use('/:manifestKey', validateManifestKey, rememberPlayerAddress, contextMiddleware(''), stremioRouter);

// SPA fallback — serve index.html for all non-API, non-asset routes
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '..', 'ui', 'dist', 'index.html'));
});

// Last: any route's failure, an async one's too, is answered in words instead of ending Codename: Kaiju.
answerRouteErrors(app);

// Start server
// Clean up orphaned segment cache file from previous versions
import fs from 'fs';
try { fs.unlinkSync(path.join(__dirname, '..', 'config', 'segment-cache.json')); } catch {}

// Graceful shutdown — persist caches and stop the Distributor, for which it waits 3 s at most
const STOP_WAIT_MS = 3_000;
let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} received, saving caches...`);
  stopDailyRefresh();
  saveCacheToDisk();
  setTimeout(() => process.exit(0), STOP_WAIT_MS);
  void distributor.stop().finally(() => process.exit(0));
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Async startup: start the Distributor, load anime databases, then start listening
(async () => {
  // Start the Distributor before anything checks the provider or sets AltMount up.
  distributor.start();

  // The start-up check file for the helper: an earlier start's is removed before anything else, then
  // AltMount and the provider are checked in the background. It searches no indexer and plays nothing.
  void startStartupCheck({
    configDir: path.dirname(CONFIG_FILE),
    version: CODENAME_KAIJU_VERSION,
    altmount: altmountState,
    providerLogin: () => {
      const p = appProvider(getProviders());
      return p ? { host: p.host, port: p.port, useTLS: p.useTLS !== false, username: p.username ?? '', password: p.password ?? '',
        verifyTlsCertificates: verifyTlsCertificates() } : null;
    },
    testLogin: testUsenetLogin,
  });
  helperRepair.start();
  updating.start();

  try {
    await initAnimeDatabase();
    startDailyRefresh();
  } catch (err) {
    console.error('⚠️  Anime database initialization failed (addon will still work for IMDB IDs):', (err as Error).message);
  }

  // One-time best-effort migration. Fire-and-forget so it never blocks
  // listening; gated internally by a config version flag.
  runStaleIndexerStatsCleanup().catch(err =>
    console.error('Stale indexer stats cleanup error:', err)
  );

  // The built-in AltMount: set up through its API, tried again until it answers.
  startBuiltInAltmountSetup();

  // Each enabled Newznab indexer with no caps saved has them fetched now, so the first search need not wait.
  prefetchIndexerCaps().catch(err => console.error('Indexer caps fetch error:', err));

  app.listen(PORT, () => {
    console.log(`\n\u{1F680} Codename: Kaiju is running!\n`);
    console.log(`\u{1F3A8} Configuration UI: http://localhost:${PORT}`);
    console.log(`\u{1F4CB} Configured indexers: ${config.indexers.length} Newznab`);
    console.log(`\u{1F512} Auth: ${hasAnyUsers() ? 'Configured' : 'Setup required (first run)'}\n`);

    if (config.indexers.length === 0) {
      console.warn('\u26A0\uFE0F  No indexers configured! Please add indexers on the Indexers page\n');
    }

  });
})();
