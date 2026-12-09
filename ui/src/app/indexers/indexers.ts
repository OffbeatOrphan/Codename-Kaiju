// Indexers for the settings app: the popular presets (address filled in, the viewer pastes only the key), the
// saved list, and Add and run a test search.
import { api } from '@/lib/api';
// The one preset list (name, Newznab address, where to find the key); its "Custom" entry is our manual entry.
import presetList from '../../indexerPresets.json';

export interface Preset {
  name: string;
  /** The Newznab API address. */
  url: string;
  /** Where the viewer finds their API key. */
  website: string;
}

export const presets: Preset[] = presetList
  .filter((p) => p.name !== 'Custom' && p.url)
  .map(({ name, url, website }) => ({ name, url, website }));

export interface IndexerInput {
  name: string;
  url: string;
  apiKey: string;
  website?: string;
}

export interface AddReply {
  ok: boolean;
  message: string;
}

/** The saved indexers' names, in order. */
export async function loadIndexerNames(): Promise<string[] | { error: string }> {
  const r = await api<{ name: string }[] | { message?: string; error?: string }>('/api/indexers');
  if (r.status !== 200 || !Array.isArray(r.body)) {
    const b = r.body as { message?: string; error?: string };
    return { error: b?.message ?? b?.error ?? `Codename: Kaiju answered ${r.status}.` };
  }
  return r.body.map((i) => i.name);
}

/** Add and run a test search: Codename: Kaiju searches the indexer with the key and adds it only when that works. */
export async function addIndexer(input: IndexerInput): Promise<AddReply> {
  const r = await api<Partial<AddReply> & { error?: string }>('/api/indexers/add', { method: 'POST', body: input });
  return {
    ok: r.status === 200 && r.body?.ok === true,
    message: r.body?.message ?? r.body?.error ?? `Codename: Kaiju answered ${r.status}.`,
  };
}
