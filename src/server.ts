/**
 * HTTP Server
 *
 * Express app serving the React UI, Stremio addon manifest, and all API routes.
 * Default port: 1337 (override with PORT env var).
 */


import './utils/envFile.js';
import './utils/appLogFirst.js';
import './utils/noEnvProxy.js';
import express from 'express';
import { clearSearchCache, addonManifest, streamsFor } from './addon/index.js';
import { mountPlayerLinks } from './addon/stremioRoutes.js';
import { config, getIndexers, addIndexer, updateSettings, getProviders, addProvider, updateProvider } from './config/index.js';
import { runStaleIndexerStatsCleanup } from './statsTracker.js';
import { handleStream, clearProfileStreamState } from './play/index.js';
import { fetchFromIndexer } from './indexerFetch.js';
import { fetchIndexerCaps } from './parsers/newznabClient.js';
import { prefetchIndexerCaps } from './addon/searchOrchestrator.js';
import { settleSavedIndexers } from './indexers/indexerPlace.js';
import { hasAnyUsers, createUser, authenticateUser, generateToken, verifyToken, getUserById } from './auth/auth.js';
import * as login from './auth/auth.js';
import { createRecovery } from './auth/recovery.js';
import { createGuesses } from './auth/guesses.js';
import { refuseWhileFileUnreadable, requireAuth, unreadableFile, validateManifestKey, cutOpenRequests } from './auth/authMiddleware.js';
import { endProfileSessions } from './play/playEntry.js';
import { createProfileRoutes } from './routes/profiles.js';
import { profilesOf, addProfile, newProfileName, saveProfilePicks, changeProfile, deleteProfile, renewProfileLink, linksOf, rememberPlayerAddress, profileNameOf } from './config/deviceProfiles.js';
import { bindDetailedLog } from './utils/appLog.js';
import { requestContext } from './requestContext.js';
import { answerRouteErrors } from './routeErrors.js';
import { resolveBaseUrl } from './utils/urlHelpers.js';
import { UI_PAGE_PATH, OLD_UI_PATH } from './uiPages.js';
import { initAnimeDatabase, startDailyRefresh, getDatabaseStatus } from './anime/animeDatabase.js';
import { installShutdownHandlers } from './shutdown.js';
import path from 'path';
import { fileURLToPath } from 'url';

import { CODENAME_KAIJU_VERSION } from './version.js';

// Route modules
import { createAuthRoutes, createAccountRoutes } from './routes/auth.js';
import { createIndexerRoutes } from './routes/indexers.js';
import { createIndexerTableRoutes } from './routes/indexerTable.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createDistributorSettingsRoutes } from './routes/distributorSettings.js';
import { createPlayStreamRoutes } from './routes/play.js';
import { getActiveBackend } from './backends/index.js';
import { noSavedSecretsInWords } from './config/savedSecrets.js';
import { configData, configUnreadable, saveConfigFile, changeConfig, CONFIG_FILE, HELPER_FILE, NEWEST_VERSION_FILE, appProvider } from './config/index.js';
import { createStatusRoutes } from './routes/status.js';
import { createHealthHandler } from './routes/health.js';
import { clearCacheWith } from './status/clearCache.js';
import { createSetupRoutes } from './routes/setup.js';
import { createUsenetProviderRoutes } from './routes/usenetProvider.js';
import { createTitleLookupRoutes } from './routes/titleLookups.js';
import { testTmdbKey, testTvdbKey } from './lookups/keyTests.js';
import { startTvdbTokenRenewals } from './idResolver.js';
import { getSetupState, markSetupStarted, markSetupFinished, settingsEmptied } from './setup/setupState.js';
import { tryIt } from './setup/tryIt.js';
import { readHelperFile } from './setup/helperFile.js';
import { playerAddressOf } from './setup/installAddress.js';
import { pageHeaders, setStaticHeaders } from './securityHeaders.js';
import { settingsOnly, settingsPageOnly } from './setup/settingsAddress.js';
import { createAddressRoutes } from './routes/addresses.js';
import { createInstallRoutes } from './routes/install.js';
import { isNewer, isVersion, readNewestVersion } from './setup/newestVersion.js';
import { createVersionRoutes } from './routes/version.js';
import { checkYamataReactorReadiness, startStartupCheck } from './setup/startupCheck.js';
import { loginResult, type LoginResult, type UsenetLogin } from './setup/loginResult.js';
import { HelperRepair } from './setup/helperRepair.js';
import { Updating } from './setup/updating.js';
import { videoPlaying } from './play/playingFile.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 1337;

// Titles, release names and usernames are in the log only with Field Notes on.
bindDetailedLog(() => config.detailedLog);

const app = express();
app.set('trust proxy', 1);

// Middleware
// The settings (every /api route and every page) are for Codename: Kaiju's own page, at an address it knows. Only the
// add-on's routes below, each behind its install key, answer every website: a Player's page can be anywhere.
const approvedAddresses = (): string[] => (Array.isArray(configData.approvedAddresses) ? configData.approvedAddresses : []);
const addresses = {
  known: () => [process.env.BASE_URL, configData.baseUrl, readHelperFile(HELPER_FILE).addressUrl, ...approvedAddresses()]
    .filter((a): a is string => typeof a === 'string'),
  helperAddress: () => readHelperFile(HELPER_FILE).addressUrl,
  port: PORT,
};
app.use('/api', settingsOnly(addresses));
// The settings app's own pages carry the security headers; what Players are answered does not.
const isSettingsPage = (reqPath: string) => /^\/(?:stremio\/?)?(?:index\.html)?$/.test(reqPath) || UI_PAGE_PATH.test(reqPath) || OLD_UI_PATH.test(reqPath);
app.use((req, res, next) => { if (isSettingsPage(req.path)) pageHeaders(res); next(); });
app.use(settingsPageOnly(addresses, path.join(__dirname, '..', 'ui', 'dist', 'index.html')));
// A save from an old settings page can still carry its regex and SEL rules (deleted: dropped on save), which can
// exceed Express's default 100 KB. 5 MB is headroom while still a hard cap against pathological payloads.
app.use(express.json({ limit: '5mb' }));
// Serve static files — hashed assets get long cache, non-hashed files (sw.js, index.html) get no-cache
const staticMiddleware = express.static('ui/dist', { setHeaders: setStaticHeaders });
app.use(staticMiddleware);
app.use('/stremio', staticMiddleware);

// Health check (public — used by Docker HEALTHCHECK). With a login or settings file that can't be read it still answers 200, so the
// Updater can tell which Version runs (one going back is tried until it answers), but never says "ok".
app.get('/health', createHealthHandler({
  unreadableStatus: () => unreadableFile()?.status,
  indexerCount: () => config.indexers.length,
  getDatabaseStatus,
  version: CODENAME_KAIJU_VERSION,
}));

// No /api answer holds a saved key or password, a failure's words neither.
app.use('/api', noSavedSecretsInWords);

// A login or settings file that can't be read: nothing under /api answers, and nothing is written over it.
app.use('/api', refuseWhileFileUnreadable);

// Wrong tries at the login, its reset and the Account page's current password share one count.
const guesses = createGuesses();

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
  guesses,
  login: { ...login, recovery: createRecovery({ providerPasswords: () => (config.healthChecks?.providers ?? []).map(p => p.password) }) },
}));

// Update now ran on a page an older Version gave without a login: that page waits to hear which Version runs, then loads
// itself again, as the one that asks for a login. /health says the same number to anyone.
app.get('/api/version', (_req, res, next) => (login.loginNeeded() ? res.json({ running: CODENAME_KAIJU_VERSION }) : next()));

// --- Auth middleware for all remaining /api/* routes ---
app.use('/api', requireAuth);

// --- Change the login (protected; the Account page) ---
app.use('/api', createAccountRoutes({ ...login, guesses }));

// --- Protected API routes ---

// The Indexers page's calls first: their paths are not indexer names.
app.use('/api/indexers', createIndexerTableRoutes({ fetchFromIndexer }));
app.use('/api/indexers', createIndexerRoutes({
  getIndexers,
  addIndexer,
  fetchIndexerCaps,
  fetchFromIndexer,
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
  configure: () => syncProvider(),
  inUse: () => true,
}));

/** After a provider save or a changed number: the Yamata Reactor gets the whole config. Resolves to why it did not take it, or ''. */
const syncProvider = async (): Promise<string> => {
  const failed = await getActiveBackend().configure?.();
  return failed ? `the Yamata Reactor didn't take it: ${failed}` : '';
};

// The Usenet page's two checks, which the start-up check runs too.
const verifyTlsCertificates = () => config.healthChecks?.verifyTlsCertificates !== false;

const testProviderLogin = async (s: UsenetLogin): Promise<LoginResult> => {
  const backend = getActiveBackend();
  if (!backend.loginTest) return loginResult({ ok: false, message: `the ${backend.label} has no login test` });
  return loginResult(await backend.loginTest({
    ...s,
    verifyTlsCertificates: s.verifyTlsCertificates ?? verifyTlsCertificates(),
  }));
};

const reactorState = async () => {
  const backend = getActiveBackend();
  const [status, reactor] = await Promise.all([backend.status(), backend.reactorHealth?.() ?? null]);
  return { ...status, backend: backend.id, reactor };
};

app.use('/api/usenet', createUsenetProviderRoutes({
  getProviders,
  addProvider,
  updateProvider,
  testLogin: testProviderLogin,
  onProviderSaved: syncProvider,
  getVerifyTlsCertificates: verifyTlsCertificates,
  setVerifyTlsCertificates: on => {
    configData.healthChecks = { providers: [], ...configData.healthChecks, verifyTlsCertificates: on };
    saveConfigFile(configData);
  },
  altmount: reactorState,
}));

app.use('/api/setup', createSetupRoutes({
  getSetupState: () => getSetupState(hasAnyUsers()),
  tryIt,
  finish: markSetupFinished,
  desktopSleepsWhenPluggedIn: () => readHelperFile(HELPER_FILE).desktopSleepsWhenPluggedIn === true,
}));

// Device profiles: each install link's own answers (src/config/deviceProfiles.ts).
const endProfile = (key: string) => { cutOpenRequests(key); endProfileSessions(key); clearProfileStreamState(key); };
app.use('/api/profiles', createProfileRoutes({ profilesOf, addProfile, newProfileName, changeProfile,
  // New answers count at once: what Pulse Hunt found by the old ones is forgotten, and a hunt by them ends.
  saveProfilePicks: (userId, key, picks) => { const saved = saveProfilePicks(userId, key, picks); if (saved) { endProfileSessions(key); clearProfileStreamState(key); } return saved; },
  deleteProfile: (userId, key) => deleteProfile(userId, key, endProfile),
  renewProfileLink: (userId, key) => renewProfileLink(userId, key, endProfile) }));

app.use('/api/install', createInstallRoutes({
  linksOf,
  savedAddress: () => configData.baseUrl,
  saveAddress: (base) => changeConfig(() => { configData.baseUrl = base; saveConfigFile(configData); }),
  helperAddress: () => readHelperFile(HELPER_FILE).addressUrl,
}));

// The owner's own addresses the settings also open at (the Account page).
app.use('/api/addresses', createAddressRoutes({
  approved: approvedAddresses,
  saveApproved: (list) => changeConfig(() => { configData.approvedAddresses = list; saveConfigFile(configData); }),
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
  saveSearchConfig: (keys) => updateSettings({ searchConfig: { ...config.searchConfig, ...keys } }),
  testTmdb: testTmdbKey,
  testTvdb: testTvdbKey,
}));

// The Status page. Its Clear cache forgets saved searches, remembered Sources and the Backend's cached video.
app.use('/api/status', createStatusRoutes({
  version: CODENAME_KAIJU_VERSION,
  clearCache: clearCacheWith(clearSearchCache),
  profileNameOf,
}));

// The end of /api: an address no route above answered is not found here, never read as an install key below.
app.use('/api', (_req, res) => { res.status(404).json({ error: 'Not found' }); });

// --- The settings app's pages: each page address answers with the app, ahead of the manifest-key routes ---
const sendUiPage = (file: string) => (_req: express.Request, res: express.Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '..', 'ui', 'dist', file));
};
app.get(UI_PAGE_PATH, sendUiPage('index.html'));
app.get(OLD_UI_PATH, sendUiPage('index.html'));

// --- Key-protected proxy routes (no JWT auth, validated by manifest key) ---
// Mounted at both /:manifestKey/ (legacy) and /stremio/:manifestKey/ (recommended for reverse proxy setups)

const contextMiddleware = (pathPrefix: string) => (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  requestContext.run({ manifestKey: req.params.manifestKey, baseUrl: resolveBaseUrl(req), pathPrefix }, () => next());
};

// The address a player reached the add-on at, kept as its Device profile's when it changes, for the address warning.
const rememberPlayerAddressOf = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  const address = playerAddressOf(req.get('host'), req.protocol);
  if (address) {
    try {
      rememberPlayerAddress(req.params.manifestKey, address);
    } catch (e) {
      console.warn(`[install] Couldn't keep the address a player reached Codename: Kaiju at: ${(e as Error).message}`);
    }
  }
  next();
};

mountPlayerLinks(app, {
  meta: { manifest: addonManifest, resolveBaseUrl, getContext: () => requestContext.getStore(), profileNameOf },
  addon: {
    // The manifest with an absolute logo URL (Stremio doesn't resolve relative paths correctly)
    manifest: (req) => ({ ...addonManifest, logo: `${requestContext.getStore()?.baseUrl || resolveBaseUrl(req)}/icon-512.png` }),
    streams: streamsFor,
  },
  playRoutes: createPlayStreamRoutes({ config, handleStream }),
  validateManifestKey,
  rememberPlayerAddressOf,
  contextMiddleware,
});

// SPA fallback — serve index.html for all non-API, non-asset routes
app.get('*', (req, res) => {
  pageHeaders(res);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '..', 'ui', 'dist', 'index.html'));
});

// Last: any route's failure, an async one's too, is answered in words instead of ending Codename: Kaiju.
answerRouteErrors(app);

// Start server
// Clean up orphaned segment cache file from previous versions
import fs from 'fs';
try { fs.unlinkSync(path.join(__dirname, '..', 'config', 'segment-cache.json')); } catch {}

// Graceful shutdown — persist caches and pending user updates, and stop the Backend
installShutdownHandlers(async () => { await getActiveBackend().stop?.(); });

// Async startup: start the Backend, load anime databases, then start listening
(async () => {
  getActiveBackend().start?.();

  // The start-up check file for the helper: an earlier start's is removed before anything else, then
  // the Yamata Reactor and the provider are checked in the background. It searches no indexer and plays nothing.
  void startStartupCheck({
    configDir: path.dirname(CONFIG_FILE),
    version: CODENAME_KAIJU_VERSION,
    settingsLost: () => unreadableFile()?.error ?? (settingsEmptied(hasAnyUsers())
      ? 'config/config.json holds no settings, though there is a login: no indexer, Usenet provider or TMDB or TVDB key.' : null),
    // The file's word for a Backend that is ready stays `altmount: 'reached'`: an 0.8.0 helper reads it before it keeps an update.
    reactorServes: true,
    reactor: () => checkYamataReactorReadiness(async () => await getActiveBackend().reactorHealth?.() ?? null),
    providerLogin: () => {
      const p = appProvider(getProviders());
      return p ? { host: p.host, port: p.port, useTLS: p.useTLS !== false, username: p.username ?? '', password: p.password ?? '',
        verifyTlsCertificates: verifyTlsCertificates() } : null;
    },
    testLogin: testProviderLogin,
  });
  helperRepair.start();
  updating.start();

  // TVDB's login, in the background: no title waits for it.
  startTvdbTokenRenewals();

  try {
    await initAnimeDatabase();
    startDailyRefresh();
  } catch (err) {
    console.error('⚠️  Anime database initialization failed (addon will still work for IMDB IDs):', (err as Error).message);
  }

  // It saves what it did in config.json: not with one that can't be read.
  if (!configUnreadable()) {
    // One-time best-effort migration. Fire-and-forget so it never blocks
    // listening; gated internally by a config version flag.
    runStaleIndexerStatsCleanup().catch(err =>
      console.error('Stale indexer stats cleanup error:', err)
    );
  }

  // Each saved indexer whose entry does not say whether it is a local one is settled from its address and saved, once.
  if (!configUnreadable()) settleSavedIndexers().catch(err => console.error('Indexer address check error:', err));

  // Each enabled Newznab indexer with no caps saved has them fetched now, so the first search need not wait.
  prefetchIndexerCaps().catch(err => console.error('Indexer caps fetch error:', err));

  app.listen(PORT, () => {
    console.log(`\n\u{1F680} Codename: Kaiju is running!\n`);
    console.log(`\u{1F3A8} Configuration UI: http://localhost:${PORT}`);
    console.log(`\u{1F4CB} Configured indexers: ${config.indexers.length} Newznab`);
    console.log(`\u{1F512} Auth: ${login.usersUnreadable() ? 'config/users.json can\'t be read: the settings stay closed and the file is left as it is' : !hasAnyUsers() ? 'Setup required (first run)' : login.loginNeeded() ? 'A login is needed: open the settings to make one' : 'Configured'}\n`);

    if (configUnreadable()) {
      console.warn('⚠️  config/config.json can\'t be read: the settings stay closed and the file is left as it is\n');
    } else if (config.indexers.length === 0) {
      console.warn('\u26A0\uFE0F  No indexers configured! Please add indexers on the Indexers page\n');
    }

  });
})();
