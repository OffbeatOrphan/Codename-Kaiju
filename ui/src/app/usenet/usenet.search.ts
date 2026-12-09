// The Usenet page's search results (through the search box). Each `target` names the `data-search-target` of
// the control on the page: the provider form's first field, and the "Verify TLS certificates" switch (Advanced opens).
import type { SearchEntry } from '@/search/entries';
import { SEARCH_TARGET } from './ProviderForm';

export const entries: SearchEntry[] = [
  { id: 'setting-usenet-provider', group: 'Settings', label: 'Usenet provider', detail: 'Usenet', words: 'server port password username login connections', to: '/usenet', target: SEARCH_TARGET.provider },
  { id: 'setting-verify-tls', group: 'Settings', label: 'Verify TLS certificates', detail: 'Usenet, Advanced', words: 'certificate ssl', to: '/usenet', target: SEARCH_TARGET.verifyTls },
];
