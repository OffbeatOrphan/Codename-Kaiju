// The Results page's settings in the search box. Each `target` names the `data-search-target` on the
// page's control, which takes focus when the result is chosen.
import type { SearchEntry } from '@/search/entries';

export const entries: SearchEntry[] = [
  { id: 'setting-results-profiles', group: 'Settings', label: 'Biomes', detail: 'Results', words: 'screen TV laptop phone device profile biome add rename delete note default', to: '/results', target: 'results-profiles' },
  { id: 'setting-results-resolutions', group: 'Settings', label: 'Resolutions to show', detail: 'Results', words: '4K 1080p 720p quality hide', to: '/results', target: 'results-resolutions' },
  { id: 'setting-results-prefer', group: 'Settings', label: 'What to prefer', detail: 'Results', words: 'order sort resolution source size HDR audio', to: '/results', target: 'results-prefer' },
  { id: 'setting-results-per-resolution', group: 'Settings', label: 'Entries per resolution', detail: 'Results', words: 'limit how many', to: '/results', target: 'results-per-resolution' },
  { id: 'setting-results-entry-style', group: 'Settings', label: 'How the list looks', detail: 'Results', words: 'entry style stream display list entries look preview detailed compact release name', to: '/results', target: 'results-entry-style' },
];
