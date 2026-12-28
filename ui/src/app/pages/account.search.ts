// The Account page's search results (through the search box). Each `target` names a `data-search-target` on
// the page: the login form (signed out, the sign-in stands there instead
// and the page's title takes focus), the Web addresses, the Version part and the credits.
import type { SearchEntry } from '@/search/entries';

export const entries: SearchEntry[] = [
  { id: 'setting-password', group: 'Settings', label: 'Change login', detail: 'Account, username and password', words: 'password username sign in', to: '/account', target: 'password' },
  { id: 'setting-web-addresses', group: 'Settings', label: 'Web addresses', detail: 'Account', words: 'custom address domain approve', to: '/account', target: 'web-addresses' },
  { id: 'setting-version', group: 'Settings', label: 'Version', detail: 'Account', words: 'update newest what changed release check now look', to: '/account', target: 'version' },
  { id: 'setting-credits', group: 'Settings', label: 'Credits', detail: 'Account', words: 'TMDB TheTVDB TVDB attribution', to: '/account', target: 'credits' },
];
