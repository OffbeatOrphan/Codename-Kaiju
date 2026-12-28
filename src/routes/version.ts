/**
 * Version routes — /api/version, behind the login, and only for Codename: Kaiju's own page (src/server.ts).
 * What starts something must need a JSON body: that is what keeps another website's form from sending it.
 *   GET /api/version — { newest: { version, notes, line } } when the Kaiju Version Helper found a Version above the one
 *     Codename: Kaiju runs, else { newest: null }. `line` says whether every page shows "Codename: Kaiju <number> is out".
 *     Also how an update goes (src/setup/updating.ts): `update`, under way or ended and not closed yet, for every
 *     page; `last`, how the last one went, for the Account page; `running`, the Version that answers; `before`, the one that can be gone back to. The page of the
 *     Version before reads this answer too, as an update ends under it: only ever add to it.
 *     `look` (src/setup/lookNow.ts): when the helper last looked and what came of Check now; null without a helper.
 *   POST /api/version/update { version, anyway } — leave the request to update to the Version that is out. While a video
 *     plays it answers 409 { playing: true } and leaves nothing, unless `anyway`.
 *     `anyway` is also the answer to the second try's question (`update.phase` "asks").
 *   POST /api/version/go-back { version, anyway } — leave the request to go back to `before`; asks as the update does.
 *   POST /api/version/look — Check now: leave the request to look for a newer Version at once, and answer as the GET
 *     does, where the outcome is told once the helper answered. While an update is under way none is left.
 *   POST /api/version/close — how the update ended has been read; "Not now" to the second try's question.
 *   POST /api/version/not-now { version } — hide the line until a higher number is out; answers as the GET does. Only
 *     for a number that is out, so it never hides a later Version: there is no "never".
 */

import { Router, type Request, type Response } from 'express';
import { isNewer, isVersion, type NewestVersion } from '../setup/newestVersion.js';
import type { LookNow } from '../setup/lookNow.js';
import type { Updating } from '../setup/updating.js';

interface VersionDeps {
  running: string;
  /** The Version the helper says can be gone back to. */
  before: () => string | undefined;
  updating: Pick<Updating, 'updateTo' | 'goBackTo' | 'goOn' | 'view' | 'last' | 'close'>;
  looking: Pick<LookNow, 'ask' | 'view'>;
  /** Whether a video is playing. */
  playing: () => boolean;
  /** The Version above this one in the helper's file, read fresh. */
  newest: () => NewestVersion | null;
  /** The highest Version the user said Not now to (config's `notNowVersion`). */
  notNow: () => string | undefined;
  saveNotNow: (version: string) => void;
}

export function createVersionRoutes(deps: VersionDeps): Router {
  const router = Router();
  const before = () => {
    const version = deps.before();
    return isNewer(deps.running, version) ? version : null;
  };
  const answer = () => {
    const update = deps.updating.view(); // first: an ending it finds can hide the line
    const newest = deps.newest();
    const notNow = deps.notNow();
    return { newest: newest && { ...newest, line: !isVersion(notNow) || isNewer(newest.version, notNow) },
      running: deps.running, before: before() ?? null, update, last: deps.updating.last(), look: deps.looking.view() };
  };
  /** Leaves the request, unless a video plays and the user was not asked yet. */
  const begin = (req: Request, res: Response, leave: () => void) => {
    if (req.body.anyway !== true && deps.playing()) {
      res.status(409).json({ playing: true, message: 'A video is playing.' });
      return;
    }
    try {
      leave();
    } catch {
      res.status(500).json({ message: "Not started: Codename: Kaiju couldn't write in its settings folder. Check that the computer's disk is not full, then try again." });
      return;
    }
    res.json(answer());
  };
  router.get('/', (_req, res) => {
    res.json(answer());
  });
  router.post('/update', (req, res) => {
    const version: unknown = req.body?.version;
    const phase = deps.updating.view()?.phase;
    if (phase === 'working' || phase === 'asks') {
      if (phase === 'asks' && req.body?.anyway === true) deps.updating.goOn();
      res.json(answer());
      return;
    }
    if (!isVersion(version) || deps.newest()?.version !== version) {
      res.status(400).json({ message: 'Not started: that version is not the newest one. Reload this page.' });
      return;
    }
    begin(req, res, () => deps.updating.updateTo(version));
  });
  router.post('/go-back', (req, res) => {
    const version: unknown = req.body?.version;
    const phase = deps.updating.view()?.phase;
    if (phase === 'working' || phase === 'asks') {
      res.json(answer());
      return;
    }
    if (!isVersion(version) || before() !== version) {
      res.status(400).json({ message: "Not started: Codename: Kaiju can't go back to that version. Reload this page." });
      return;
    }
    begin(req, res, () => deps.updating.goBackTo(version));
  });
  router.post('/look', (_req, res) => {
    const phase = deps.updating.view()?.phase;
    try {
      if (phase !== 'working' && phase !== 'asks') deps.looking.ask();
    } catch {
      res.status(500).json({ message: "Not started: Codename: Kaiju couldn't write in its settings folder. Check that the computer's disk is not full, then try again." });
      return;
    }
    res.json(answer());
  });
  router.post('/close', (_req, res) => {
    try {
      deps.updating.close();
    } catch {
      res.status(500).json({ message: "Not closed: Codename: Kaiju couldn't write in its settings folder." });
      return;
    }
    res.json(answer());
  });
  router.post('/not-now', (req, res) => {
    const version: unknown = req.body?.version;
    const newest = deps.newest();
    if (!newest || !isVersion(version) || isNewer(version, newest.version)) {
      res.status(400).json({ message: 'Not saved: that version is not out. Reload this page.' });
      return;
    }
    const last = deps.notNow();
    if (!isVersion(last) || isNewer(version, last)) {
      try {
        deps.saveNotNow(version);
      } catch {
        res.status(500).json({ message: "Not saved: Codename: Kaiju couldn't write its settings." });
        return;
      }
    }
    res.json(answer());
  });
  return router;
}
