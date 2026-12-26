/**
 * Device profile routes — /api/profiles, behind the login (src/config/deviceProfiles.ts).
 *   GET  /api/profiles           — the signed-in user's profiles, the default first: [{ key, name, default, filters, setUp, picks?, createdAt, lastUsedAt?, note? }]
 *                                  (`setUp` false: its questions are not answered, and it has no `picks`)
 *   GET  /api/profiles/new-name  — { name }: the name a profile added now with no name would get, for Add's box
 *                                  (400 when every kaiju name and sequel is in use: the user types one)
 *   POST /api/profiles { name? } — a new profile, with its own install key and Codename: Kaiju's own three old settings, not set up;
 *                                  with no name, a kaiju name none of the user's profiles has
 *   PUT  /api/profiles/:key/picks { picks } — save one profile's answers, all of them (a BiomePicks, src/biome/picks.ts); its
 *                                  three old settings (`filters`) stay as they are: no call changes those
 *   PATCH /api/profiles/:key { name?, note? } — rename a profile (the default too: it stays the default) and/or change
 *                                  its note (blank: no note)
 *   DELETE /api/profiles/:key    — delete a profile; its link stops working (the default: 400, never deleted)
 *   POST /api/profiles/:key/new-link — replace the profile's install key (the default's too): the old link answers
 *                                  nothing at once, what it had under way is cut, and the profile keeps its place, name,
 *                                  note and settings; answers the profile with its new key
 * A refusal says why in words ({ error }): 400 for what can't be saved, 404 for a key that is no profile of this user's.
 */

import { Router, type Request } from 'express';
import type { DeviceProfile } from '../config/deviceProfiles.js';

interface ProfileDeps {
  profilesOf: (userId: string) => DeviceProfile[];
  addProfile: (userId: string, name: unknown) => DeviceProfile;
  newProfileName: (userId: string) => string;
  saveProfilePicks: (userId: string, key: string, picks: unknown) => DeviceProfile | null;
  changeProfile: (userId: string, key: string, sent: { name?: unknown; note?: unknown }) => DeviceProfile | null;
  deleteProfile: (userId: string, key: string) => boolean;
  /** Replace a profile's install key; what its old link had under way ends. Null: no such profile. */
  renewProfileLink: (userId: string, key: string) => DeviceProfile | null;
}

const userIdOf = (req: Request): string => (req as any).user?.userId;

export function createProfileRoutes(deps: ProfileDeps): Router {
  const router = Router();
  router.get('/', (req, res) => { res.json(deps.profilesOf(userIdOf(req))); });
  router.get('/new-name', (req, res) => {
    try {
      res.json({ name: deps.newProfileName(userIdOf(req)) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  router.post('/', (req, res) => {
    try {
      res.json(deps.addProfile(userIdOf(req), req.body?.name));
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  router.put('/:key/picks', (req, res) => {
    try {
      const saved = deps.saveProfilePicks(userIdOf(req), req.params.key, req.body?.picks);
      if (!saved) return res.status(404).json({ error: 'No such Biome.' });
      res.json(saved);
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  router.patch('/:key', (req, res) => {
    try {
      const saved = deps.changeProfile(userIdOf(req), req.params.key, { name: req.body?.name, note: req.body?.note });
      if (!saved) return res.status(404).json({ error: 'No such Biome.' });
      res.json(saved);
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  router.delete('/:key', (req, res) => {
    try {
      if (!deps.deleteProfile(userIdOf(req), req.params.key)) return res.status(404).json({ error: 'No such Biome.' });
      res.json({ deleted: req.params.key });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  router.post('/:key/new-link', (req, res) => {
    try {
      const renewed = deps.renewProfileLink(userIdOf(req), req.params.key);
      if (!renewed) return res.status(404).json({ error: 'No such Biome.' });
      res.json(renewed);
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });
  return router;
}
