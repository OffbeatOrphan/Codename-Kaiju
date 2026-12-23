// The Status page's search results: its actions and its one setting. Each `target` names the `data-search-target` on the page.
import type { SearchEntry } from '@/search/entries';

export const entries: SearchEntry[] = [
  { id: 'action-clear-cache', group: 'Actions', label: 'Clear cache', detail: 'Status, Codename: Kaiju', words: 'saved searches source memory unstick', to: '/status', target: 'clear-cache' },
  { id: 'action-clear-history', group: 'Actions', label: 'Clear history', detail: 'Status, Recent plays', words: 'recent plays watched played forget delete', to: '/status', target: 'clear-history' },
  { id: 'action-check-connections', group: 'Actions', label: 'Check connections again', detail: 'Status, Connections', words: 'yamata reactor usenet provider tmdb tvdb recheck', to: '/status', target: 'check-connections' },
  {
    id: 'setting-detailed-log', group: 'Settings', label: 'Field Notes', detail: 'Status, Codename: Kaiju',
    words: 'logs titles release names usernames privacy fault help', to: '/status', target: 'detailed-log',
  },
];
