// The search box's page results: every page and setup step is found as a page, built or not.
import type { SearchEntry } from '@/search/entries';
import { pages, setupSteps } from '@/pages';

export const entries: SearchEntry[] = [
  ...pages.map((p): SearchEntry => ({ id: `page-${p.id}`, group: 'Pages', label: p.title, words: p.summary, to: p.path })),
  ...setupSteps.map((s): SearchEntry => ({
    id: `setup-${s.n}`, group: 'Pages', label: `Setup: ${s.title}`, detail: `Step ${s.n} of ${setupSteps.length}`, to: s.path,
  })),
];
