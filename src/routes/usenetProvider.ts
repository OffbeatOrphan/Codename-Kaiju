/**
 * The Usenet provider, entered once — /api/usenet/*, behind the login. Setup's Connect step and the Usenet page
 * use it.
 *   GET  /api/usenet/provider — Codename: Kaiju's provider as the form shows it (never the password), or null
 *   POST /api/usenet/provider — Save and test: logs in to the provider and, only when that works, saves it for the
 *                               Play-time check and writes it to the built-in AltMount. The result is said in words.
 *                               `verifyTlsCertificates` (the Usenet page's Advanced), when sent, is tested and
 *                               saved with it; left out, the saved setting is used and kept.
 *   GET  /api/usenet/altmount — AltMount's state in words for the Usenet page's status line.
 * Codename: Kaiju's provider is `appProvider` (its first switched-on main provider with an address); a save changes
 * that one, or adds it when there is none.
 * A save with no password keeps the saved one, so the form never needs it back; another server, port, TLS setting or
 * username needs the password again, so the saved one goes only where it was saved for.
 */

import { Router } from 'express';
import type { UsenetProvider } from '../types.js';
import type { LoginResult, UsenetLogin } from '../health/usenetLoginTest.js';
import { appProvider } from '../config/providerCrud.js';

interface UsenetProviderDeps {
  getProviders: () => UsenetProvider[];
  addProvider: (provider: Omit<UsenetProvider, 'id'>) => UsenetProvider;
  updateProvider: (id: string, updates: Partial<UsenetProvider>) => UsenetProvider;
  testLogin: (login: UsenetLogin) => Promise<LoginResult>;
  /** After a save: the Distributor and the built-in AltMount get it. Resolves to which did not take it and why, or ''. */
  onProviderSaved: () => Promise<string>;
  /** "Verify TLS certificates" (one setting for every provider connection, Codename: Kaiju's and AltMount's). */
  getVerifyTlsCertificates: () => boolean;
  setVerifyTlsCertificates: (on: boolean) => void;
  /** AltMount's state: whether Codename: Kaiju runs it, its last setup error, and whether it answers. */
  altmount: () => Promise<{ builtIn: boolean; setupError: string; ok: boolean; httpStatus: number; message: string }>;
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
    let password = typeof body.password === 'string' ? body.password : '';
    if (!password && existing && existing.host === host && existing.port === port && (existing.useTLS !== false) === useTLS && existing.username === username) password = existing.password;
    if (username && !password) return refuse('Enter the password for this account.');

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

  // The built-in AltMount is said in Codename: Kaiju's words, with what the viewer can do (they never open AltMount itself).
  // An AltMount of the viewer's own (not the built-in one) gets its check's message as it is.
  router.get('/altmount', async (_req, res) => {
    const a = await deps.altmount();
    const { builtIn } = a;
    if (a.ok) return res.json({ ok: true, state: builtIn ? 'Connected, built in' : 'Connected', builtIn });
    if (!builtIn) return res.json({ ok: false, state: 'Not answering', detail: a.message, builtIn });
    if (a.httpStatus === 500) {
      return res.json({ ok: false, state: 'Not answering', builtIn,
        detail: 'Codename: Kaiju can\'t reach the built-in AltMount. Check that it is running beside Codename: Kaiju (docker compose ps), then check again.' });
    }
    // Codename: Kaiju's own setup error names the fix (a restart repeats a failed setup); "restart" fits only Not ready.
    if (a.setupError) return res.json({ ok: false, state: 'Not set up', builtIn, detail: a.setupError });
    res.json({ ok: false, state: 'Not ready', builtIn,
      detail: 'The built-in AltMount answers but doesn\'t take Codename: Kaiju\'s streams. Restart Codename: Kaiju so it sets AltMount up again, then check again.' });
  });

  return router;
}
