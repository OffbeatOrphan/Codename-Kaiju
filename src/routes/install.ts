/**
 * Install routes — /api/install/* , behind the login.
 *   GET  /api/install/link — the manifest link a player on another device adds, and the address it was built from
 *     { url, address, from: 'base-url' | 'saved' | 'helper' | 'browser' | 'lan' }, or { url: null, why, askAddress: true } when no
 *     address other devices reach is known (src/setup/installAddress.ts). With `tvAddress` when the TV still uses another
 *     address (the address warning: the Install page and the Status page warn and show this link).
 *   POST /api/install/address { address } — the address typed on the Install page when it couldn't tell: checked, tested (Codename: Kaiju must answer its /health there) and only then saved as the base URL.
 *     The result is said in words.
 */

import { Router, type Request } from 'express';
import os from 'node:os';
import { installAddress, runsInContainer, staleTvAddress, typedAddress } from '../setup/installAddress.js';

interface InstallDeps {
  manifestKeyOf: (userId: string) => string | undefined;
  /** The address saved on this page (config's `baseUrl`). */
  savedAddress: () => string | undefined;
  saveAddress: (base: string) => void;
  /** The computer's address and port from the Installer's helper (its file, read fresh), when there is one. */
  helperAddress: () => string | undefined;
  /** The address a player last reached the add-on at, when one has. */
  playerAddress: () => string | undefined;
}

/** Whether a Codename: Kaiju answers at `base` (its public /health), within 5 s. */
async function answersAt(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) });
    return r.ok && (await r.json() as { status?: string }).status === 'ok';
  } catch {
    return false;
  }
}

export function createInstallRoutes(deps: InstallDeps): Router {
  const router = Router();
  router.get('/link', (req: Request, res) => {
    const key = deps.manifestKeyOf((req as any).user?.userId);
    if (!key) {
      res.json({ url: null, why: 'This login has no install key. Sign out and in again, then reload this page.' });
      return;
    }
    const helperUrl = deps.helperAddress();
    const a = installAddress({
      baseUrl: process.env.BASE_URL,
      savedUrl: deps.savedAddress(),
      helperUrl,
      requestHost: req.get('host'),
      protocol: req.protocol,
      port: Number(process.env.PORT) || 1337,
      interfaces: os.networkInterfaces(),
      inContainer: runsInContainer(),
    });
    if (a.base === null) {
      res.json({ url: null, why: a.why, askAddress: true });
      return;
    }
    const tvAddress = staleTvAddress({ linkBase: a.base, helperUrl, tvAddress: deps.playerAddress() });
    res.json({ url: `${a.base}/stremio/${key}/manifest.json`, address: a.base, from: a.from, ...(tvAddress ? { tvAddress } : {}) });
  });

  router.post('/address', async (req, res) => {
    const typed = typedAddress(req.body?.address);
    if ('error' in typed) return res.status(400).json({ ok: false, message: typed.error });
    if (!(await answersAt(typed.base))) {
      return res.status(422).json({
        ok: false,
        message: `Not saved: Codename: Kaiju didn't answer at ${typed.base}. Check the address and the port (the one your compose file publishes, 1337 unless you changed it).`,
      });
    }
    deps.saveAddress(typed.base);
    res.json({ ok: true, address: typed.base, message: `Saved: Codename: Kaiju answers at ${typed.base}.` });
  });
  return router;
}
