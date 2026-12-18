/**
 * Address routes — /api/addresses, behind the login: the owner's own addresses the settings also open at, such as one
 * behind a reverse proxy (src/setup/settingsAddress.ts says which need no approval).
 *   GET  /api/addresses — { approved: [address] }
 *   POST /api/addresses { address } — approve one; answers the list. Nothing is tested: until it is approved the
 *     settings don't answer there.
 *   POST /api/addresses/remove { address } — take one away; not the one the page is open at, which would close under it.
 */

import { Router } from 'express';
import { typedAddress } from '../setup/installAddress.js';
import { approvable, openedAt } from '../setup/settingsAddress.js';

interface AddressesDeps {
  approved: () => string[];
  saveApproved: (list: string[]) => void;
}

export function createAddressRoutes(deps: AddressesDeps): Router {
  const router = Router();
  router.get('/', (_req, res) => {
    res.json({ approved: deps.approved() });
  });

  router.post('/', (req, res) => {
    const typed = typedAddress(req.body?.address);
    if ('error' in typed) return res.status(400).json({ ok: false, message: typed.error });
    const address = approvable(typed.base);
    const approved = deps.approved();
    if (!approved.includes(address)) deps.saveApproved([...approved, address]);
    res.json({ ok: true, approved: deps.approved(), message: `Approved: these settings open at ${address} too.` });
  });

  router.post('/remove', (req, res) => {
    const address: unknown = req.body?.address;
    const approved = deps.approved();
    if (typeof address === 'string' && approved.includes(address)) {
      if (openedAt(req, address)) {
        return res.status(409).json({ ok: false, message: `You are using ${address} now. Open these settings at this computer's own address to remove it.` });
      }
      deps.saveApproved(approved.filter(a => a !== address));
    }
    res.json({ ok: true, approved: deps.approved() });
  });
  return router;
}
