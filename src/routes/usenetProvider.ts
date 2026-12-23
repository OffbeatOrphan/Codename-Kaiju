/**
 * The Usenet provider, entered once — /api/usenet/*, behind the login. Setup's Connect step and the Usenet page
 * use it.
 *   GET  /api/usenet/provider — Codename: Kaiju's provider as the form shows it (never the password), or null
 *   POST /api/usenet/provider — Save and test: logs in to the provider and, only when that works, saves it for the
 *                               Yamata Reactor and hands it over. The result is said in words.
 *                               `verifyTlsCertificates` (the Usenet page's Advanced), when sent, is tested and
 *                               saved with it; left out, the saved setting is used and kept.
 *   GET  /api/usenet/altmount — the Yamata Reactor's state in words for the Usenet page's rail, with its connections
 *                               (`reactor`). The path keeps its old name: a page already open still asks it.
 * Codename: Kaiju's provider is `appProvider` (its first switched-on main provider with an address); a save changes
 * that one, or adds it when there is none.
 * A save with no password keeps the saved one, so the form never needs it back; another server, port, TLS setting or
 * username needs the password again, so the saved one goes only where it was saved for.
 */

import { Router } from 'express';
import type { UsenetProvider } from '../types.js';
import type { LoginResult, UsenetLogin } from '../setup/loginResult.js';
import { appProvider } from '../config/providerCrud.js';
import type { BackendHealth, BackendId, BackendStatus } from '../backends/index.js';

interface UsenetProviderDeps {
  getProviders: () => UsenetProvider[];
  addProvider: (provider: Omit<UsenetProvider, 'id'>) => UsenetProvider;
  updateProvider: (id: string, updates: Partial<UsenetProvider>) => UsenetProvider;
  testLogin: (login: UsenetLogin) => Promise<LoginResult>;
  /** After a save: the Yamata Reactor gets it. Resolves to why it did not take it, or ''. */
  onProviderSaved: () => Promise<string>;
  /** "Verify TLS certificates" (one setting for every provider connection). */
  getVerifyTlsCertificates: () => boolean;
  setVerifyTlsCertificates: (on: boolean) => void;
  /** The Yamata Reactor's state: its own status (`ok`: it answers), and its health (null: none came). */
  altmount: () => Promise<Partial<BackendStatus> & { backend: BackendId; ok: boolean; reactor?: BackendHealth | null }>;
}

/** What the form shows. */
export interface ProviderView {
  host: string; port: number; useTLS: boolean; username: string; connections: number | null; hasPassword: boolean;
  verifyTlsCertificates: boolean;
}

const view = (p: UsenetProvider, verifyTlsCertificates: boolean): ProviderView => ({
  host: p.host, port: p.port, useTLS: p.useTLS !== false, username: p.username ?? '',
  connections: p.connections ?? null, hasPassword: !!p.password, verifyTlsCertificates,
});

const wholeNumber = (v: unknown, min: number, max: number): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? n : null;
};

export function createUsenetProviderRoutes(deps: UsenetProviderDeps): Router {
  const router = Router();
  const mainProvider = () => appProvider(deps.getProviders());

  router.get('/provider', (_req, res) => {
    const p = mainProvider();
    res.json({ provider: p ? view(p, deps.getVerifyTlsCertificates()) : null });
  });

  router.post('/provider', async (req, res) => {
    const body = req.body ?? {};
    const host = typeof body.host === 'string' ? body.host.trim() : '';
    const port = wholeNumber(body.port, 1, 65535);
    const connections = wholeNumber(body.connections, 1, 1000);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const useTLS = body.useTLS !== false;
    const verifyTlsCertificates = typeof body.verifyTlsCertificates === 'boolean' ? body.verifyTlsCertificates : deps.getVerifyTlsCertificates();
    const refuse = (message: string) => res.status(400).json({ ok: false, message });
    if (!host) return refuse('Enter the server address from your provider\'s welcome email.');
    if (port === null) return refuse('The port is a number from 1 to 65535 (usually 563 with TLS, 119 without).');
    if (connections === null) return refuse('Connections is a whole number from 1 to 1000: how many your plan allows.');

    const existing = mainProvider();
    const disablingTlsVerify = deps.getVerifyTlsCertificates() && !verifyTlsCertificates;
    let password = typeof body.password === 'string' ? body.password : '';
    if (!password && !disablingTlsVerify && existing && existing.host === host && existing.port === port && (existing.useTLS !== false) === useTLS && existing.username === username) password = existing.password;
    if ((username || (disablingTlsVerify && existing?.password)) && !password) return refuse('Enter the password for this account.');

    const tested = await deps.testLogin({ host, port, useTLS, username, password, verifyTlsCertificates });
    if (!tested.ok) return res.status(422).json({ ok: false, message: tested.message });

    const fields = { host, port, useTLS, username, password, connections };
    const saved = existing
      ? deps.updateProvider(existing.id, fields)
      : deps.addProvider({ name: host, ...fields, enabled: true, type: 'pool' });
    if (verifyTlsCertificates !== deps.getVerifyTlsCertificates()) deps.setVerifyTlsCertificates(verifyTlsCertificates);
    const problem = await deps.onProviderSaved();
    res.json({
      ok: true,
      message: `${tested.message}, ${connections} connections allowed`,
      ...(problem ? { warning: `Saved in Codename: Kaiju, but ${problem}` } : {}),
      provider: view(saved, verifyTlsCertificates),
    });
  });

  router.get('/altmount', async (_req, res) => {
    const { backend, ok, reactor } = await deps.altmount();
    res.json({
      ok, state: ok ? 'Running, built in' : 'Not answering', builtIn: true, backend, ...(reactor ? { reactor } : {}),
      ...(ok ? {} : { detail: 'The Yamata Reactor, which streams your videos, does not answer. If this stays, restart Codename: Kaiju, then check again.' }),
    });
  });

  return router;
}
