// The Account page's search results (through the search box). Each `target` names a `data-search-target` on
// the page: the login form (signed out, the sign-in stands there instead and the page's title takes focus), sign-in on
// or off, the Version part and the credits.
import type { SearchEntry } from '@/search/entries';

export const entries: SearchEntry[] = [
  { id: 'setting-password', group: 'Settings', label: 'Change login', detail: 'Account, username and password', words: 'password username sign in', to: '/account', target: 'password' },
  { id: 'setting-sign-in', group: 'Settings', label: 'Sign-in on or off', detail: 'Account', words: 'no sign-in login optional open', to: '/account', target: 'sign-in' },
  { id: 'setting-version', group: 'Settings', label: 'Version', detail: 'Account', words: 'update newest what changed release', to: '/account', target: 'version' },
  { id: 'setting-credits', group: 'Settings', label: 'Credits', detail: 'Account', words: 'TMDB TheTVDB TVDB attribution', to: '/account', target: 'credits' },
];
