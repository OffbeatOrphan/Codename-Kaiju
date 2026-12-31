// The Indexers page's search results: your indexers (group Indexers, read from the server while signed
// in) and each one's Rate limits, the title lookups' keys and Add indexer. Each `target` names the `data-search-target` of the
// control on the page.
import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import type { SearchEntry } from '@/search/entries';
import { useAuth } from '@/auth/auth';
import { api } from '@/lib/api';

export const entries: SearchEntry[] = [
  { id: 'setting-tmdb-key', group: 'Settings', label: 'TMDB key', detail: 'Indexers, Finding titles', words: 'title lookups themoviedb api read access token', to: '/indexers', target: 'tmdb-key' },
  { id: 'setting-tvdb-key', group: 'Settings', label: 'TVDB key and PIN', detail: 'Indexers, Finding titles', words: 'title lookups thetvdb subscriber', to: '/indexers', target: 'tvdb-key' },
  { id: 'setting-survey', group: 'Settings', label: 'Survey', detail: 'Indexers, Searching', words: 'one indexer at a time fewer searches no downloads', to: '/indexers', target: 'survey' },
  { id: 'action-add-indexer', group: 'Actions', label: 'Add indexer', detail: 'Indexers', words: 'newznab preset manual new', to: '/indexers', target: 'add-indexer' },
];

/** Your indexers, by name, each landing on its row; and the Rate limits of each, landing on that section of its Edit. */
export function useEntries(): SearchEntry[] {
  const { status } = useAuth();
  // Read again on each page change, so an indexer added or removed is found as it is now.
  const { pathname } = useLocation();
  const [list, setList] = useState<{ name: string; enabled: boolean }[]>([]);
  useEffect(() => {
    if (status !== 'authenticated') return setList([]);
    let live = true;
    void api<{ name?: unknown; enabled?: unknown }[]>('/api/indexers').then((r) => {
      if (!live || r.status !== 200 || !Array.isArray(r.body)) return;
      setList(r.body.filter((i) => typeof i.name === 'string').map((i) => ({ name: i.name as string, enabled: i.enabled !== false })));
    });
    return () => {
      live = false;
    };
  }, [status, pathname]);
  const rows = list.map((i): SearchEntry => ({
    id: `indexer-${i.name}`,
    group: 'Indexers',
    label: i.name,
    detail: i.enabled ? 'Indexers' : 'Indexers, switched off',
    to: '/indexers',
    target: `indexer-${i.name}`,
  }));
  const limits = list.map((i): SearchEntry => ({
    id: `setting-rate-limits-${i.name}`,
    group: 'Settings',
    label: 'Rate limits',
    detail: `${i.name}, Edit`,
    words: 'burst requests per minute most at once cooldown searches downloads per day before a press',
    to: '/indexers',
    target: `rate-limits-${i.name}`,
  }));
  return [...rows, ...limits];
}
