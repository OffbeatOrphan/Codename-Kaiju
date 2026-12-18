// Codename: Kaiju's Usenet provider, entered once: what the server keeps and how Save and test answers.
import { api } from '@/lib/api';

export interface ProviderView {
  host: string;
  port: number;
  useTLS: boolean;
  username: string;
  connections: number | null;
  hasPassword: boolean;
  /** "Verify TLS certificates": one setting for Codename: Kaiju's and the built-in AltMount's provider connections. */
  verifyTlsCertificates: boolean;
}

export interface ProviderInput {
  host: string;
  port: number;
  useTLS: boolean;
  username: string;
  /** Empty keeps the saved password, with the same server, port and username. */
  password: string;
  connections: number;
  /** Left out (setup's Connect), the saved setting is used and kept. */
  verifyTlsCertificates?: boolean;
}

export interface SaveReply {
  ok: boolean;
  message: string;
  warning?: string;
  provider?: ProviderView;
}

export async function loadProvider(): Promise<{ provider: ProviderView | null } | { error: string }> {
  const r = await api<{
    provider?: ProviderView | null;
    message?: string;
    error?: string;
  }>('/api/usenet/provider');
  if (r.status !== 200)
    return {
      error: r.body?.message ?? r.body?.error ?? `Codename: Kaiju answered ${r.status}.`,
    };
  return { provider: r.body.provider ?? null };
}

/** Save and test: logs in to the provider; saves (Codename: Kaiju and the built-in AltMount) only when that works. */
export async function saveProvider(input: ProviderInput): Promise<SaveReply> {
  const r = await api<Partial<SaveReply> & { error?: string }>('/api/usenet/provider', { method: 'POST', body: input });
  return {
    ok: r.status === 200 && r.body?.ok === true,
    message: r.body?.message ?? r.body?.error ?? `Codename: Kaiju answered ${r.status}.`,
    warning: r.body?.warning,
    provider: r.body?.provider,
  };
}

export interface AltmountState {
  ok: boolean;
  /** "Connected, built in", "Not answering", "Not ready" or "Not set up". */
  state: string;
  detail?: string;
  /** Codename: Kaiju runs this AltMount. */
  builtIn?: boolean;
}

/** AltMount's state in words, for the Usenet page's status line. */
export async function loadAltmount(): Promise<AltmountState> {
  const r = await api<Partial<AltmountState> & { message?: string; error?: string }>('/api/usenet/altmount');
  if (r.status !== 200 || typeof r.body?.state !== 'string')
    return { ok: false, state: 'Unknown', detail: r.body?.message ?? r.body?.error ?? `Codename: Kaiju answered ${r.status}.` };
  return { ok: r.body.ok === true, state: r.body.state, detail: r.body.detail, builtIn: r.body.builtIn };
}
