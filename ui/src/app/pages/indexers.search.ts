// The Indexers page's search results: your indexers (group Indexers, read from the server while signed
// in), the title lookups' keys, Add indexer and the indexer proxy. Each `target` names the `data-search-target` of the
// control on the page.
import { useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import type { SearchEntry } from '@/search/entries';
import { useAuth } from '@/auth/auth';
import { api } from '@/lib/api';

export const entries: SearchEntry[] = [
  { id: 'setting-indexer-proxy', group: 'Settings', label: 'Indexer proxy', detail: 'Indexers, Advanced', to: '/indexers', target: 'indexer-proxy' },
  { id: 'setting-tmdb-key', group: 'Settings', label: 'TMDB key', detail: 'Indexers, Finding titles', words: 'title lookups themoviedb api read access token', to: '/indexers', target: 'tmdb-key' },
  { id: 'setting-tvdb-key', group: 'Settings', label: 'TVDB key and PIN', detail: 'Indexers, Finding titles', words: 'title lookups thetvdb subscriber', to: '/indexers', target: 'tvdb-key' },
  { id: 'action-add-indexer', group: 'Actions', label: 'Add indexer', detail: 'Indexers', words: 'newznab preset manual new', to: '/indexers', target: 'add-indexer' },
];

/** Your indexers, by name, each landing on its row. */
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
  return list.map((i) => ({
    id: `indexer-${i.name}`,
    group: 'Indexers',
    label: i.name,
    detail: i.enabled ? 'Indexers' : 'Indexers, switched off',
    to: '/indexers',
    target: `indexer-${i.name}`,
  }));
}
