// The Playback page's search results. `target` names the `data-search-target` on the page. Its
// words leave out "indexer", so a search for indexers finds the Indexers page, not this switch.
import type { SearchEntry } from '@/search/entries';

export const entries: SearchEntry[] = [
  {
    id: 'setting-head-start', group: 'Settings', label: 'Ambush', detail: 'Playback',
    words: 'start checking when a title is opened downloads play entry', to: '/playback', target: 'head-start',
  },
  {
    id: 'setting-name-lookup', group: 'Settings', label: 'Check Source names before showing the list', detail: 'Playback',
    words: 'name lookup check imposter different title wrong film show odd names list', to: '/playback', target: 'name-lookup',
  },
  {
    id: 'setting-clicked-entry', group: 'Settings', label: 'Clicking a list entry', detail: 'Playback',
    words: 'clicked entry fails slow seconds wait stop pulse hunt takes over', to: '/playback', target: 'clicked-entry',
  },
  {
    id: 'setting-entry-style', group: 'Settings', label: 'How the list looks', detail: 'Playback',
    words: 'entry style stream display list entries look preview detailed compact release name', to: '/playback', target: 'entry-style',
  },
  {
    id: 'setting-distributor-tuning', group: 'Settings', label: 'Yamata Reactor', detail: 'Playback',
    words: 'distributor tuning usenet connection inflight threshold gate egress exit timeout', to: '/playback', target: 'distributor-tuning',
  },
  {
    id: 'setting-forewatch', group: 'Settings', label: 'Forewatch', detail: 'Playback, Yamata Reactor',
    words: 'check ahead piece checks per connection every piece missing pieces big hole threshold at once before you press play while you watch background', to: '/playback', target: 'forewatch',
  },
];
