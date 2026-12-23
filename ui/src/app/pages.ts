// Every page of the settings app with its address. The server answers each
// address with the app (src/uiPages.ts holds the same first path segments); the browser test loads every one.

export type PageId = 'status' | 'indexers' | 'usenet' | 'results' | 'playback' | 'install' | 'account';

export interface Page {
  id: PageId;
  path: string;
  title: string;
  /** One line under the title. */
  summary: string;
}

export const pages: Page[] = [
  { id: 'status', path: '/status', title: 'Status', summary: 'Whether everything plays, at a glance.' },
  { id: 'indexers', path: '/indexers', title: 'Indexers', summary: 'Where Codename: Kaiju searches for releases.' },
  { id: 'usenet', path: '/usenet', title: 'Usenet', summary: 'Your Usenet provider and the Yamata Reactor, which streams from it.' },
  { id: 'results', path: '/results', title: 'Results', summary: 'Which releases your player lists, and in what order.' },
  { id: 'playback', path: '/playback', title: 'Playback', summary: 'How Codename: Kaiju starts a play.' },
  { id: 'install', path: '/install', title: 'Install', summary: 'Add Codename: Kaiju to your player.' },
  { id: 'account', path: '/account', title: 'Account', summary: 'Your login, where these settings open, the version Codename: Kaiju runs, and the credits it owes.' },
];

export interface SetupStep {
  n: 1 | 2 | 3;
  path: string;
  title: string;
}

/** First-time setup: three screens, each at its own address. */
export const setupSteps: SetupStep[] = [
  { n: 1, path: '/setup/login', title: 'Create login' },
  { n: 2, path: '/setup/connect', title: 'Connect' },
  { n: 3, path: '/setup/try', title: 'Poke the Beast and install' },
];
