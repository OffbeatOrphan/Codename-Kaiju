/**
 * The settings app's page addresses. Each answers with the app's page, ahead of the manifest-key
 * routes, which answer 404 JSON for any first path segment that isn't a manifest key. The app's own list is
 * ui/src/app/pages.ts; the browser test (tests/integration/ui-shell.mjs) loads every page it links.
 */
export const UI_PAGE_SEGMENTS = ['status', 'indexers', 'usenet', 'results', 'biomes', 'playback', 'install', 'account', 'setup'] as const;

/** A path the settings app answers: one of its pages, or below one (the setup steps). */
export const UI_PAGE_PATH = new RegExp(`^/(?:${UI_PAGE_SEGMENTS.join('|')})(?:/.*)?$`);

/** The old settings page's address: answered with the settings app, which says there is no page there. */
export const OLD_UI_PATH = /^\/old(?:\/.*)?$/;
