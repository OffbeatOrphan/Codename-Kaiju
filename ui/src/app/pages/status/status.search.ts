// The Status page's search results: its actions and its one setting. Each `target` names the `data-search-target` on the page.
import type { SearchEntry } from '@/search/entries';

export const entries: SearchEntry[] = [
  { id: 'action-clear-all', group: 'Actions', label: 'Clear all caches', detail: 'Status, Caches', words: 'clear cache everything empty unstick', to: '/status', target: 'clear-all' },
  { id: 'action-clear-video', group: 'Actions', label: 'Clear Video cache', detail: 'Status, Caches', words: 'cached films disk space size', to: '/status', target: 'clear-video' },
  { id: 'action-clear-search', group: 'Actions', label: 'Clear Search cache', detail: 'Status, Caches', words: 'saved searches titles lists', to: '/status', target: 'clear-search' },
  { id: 'action-clear-nzb', group: 'Actions', label: 'Clear NZB file cache', detail: 'Status, Caches', words: 'downloaded nzbs files disk space size', to: '/status', target: 'clear-nzb' },
  { id: 'action-clear-sources', group: 'Actions', label: 'Clear Source memory', detail: 'Status, Caches', words: 'healthy dead sources remembered cache', to: '/status', target: 'clear-sources' },
  { id: 'action-clear-history', group: 'Actions', label: 'Clear history', detail: 'Status, Recent plays', words: 'recent plays watched played forget delete', to: '/status', target: 'clear-history' },
  { id: 'action-check-connections', group: 'Actions', label: 'Check connections again', detail: 'Status, Connections', words: 'yamata reactor usenet provider tmdb tvdb recheck', to: '/status', target: 'check-connections' },
  {
    id: 'setting-detailed-log', group: 'Settings', label: 'Field Notes', detail: 'Status, Codename: Kaiju',
    words: 'logs titles release names usernames privacy fault help', to: '/status', target: 'detailed-log',
  },
];
