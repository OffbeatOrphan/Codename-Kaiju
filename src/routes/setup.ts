/**
 * Setup routes — /api/setup/* , behind the login.
 *   GET  /api/setup/state  — which setup parts have passed, whether Install is unlocked, and the step setup goes on at;
 *     with `desktopSleepsWhenPluggedIn`, whether the install found the computer sleeps by itself when plugged in
 *   POST /api/setup/try    — Poke the Beast: a showing with no Player; the result in words, or past the Slow showing's
 *                            60 s that it is still waiting for the video
 *   GET  /api/setup/try    — the answer of the Poke the Beast under way (once it is still waiting), or of the last one
 *   POST /api/setup/finish — setup's last step: marks setup finished (409 while Install is locked)
 */

import { Router, type Response } from 'express';
import type { SetupState } from '../setup/setupState.js';
import { SLOW_SHOWING_MS, stillWaiting, type TryResult } from '../setup/tryIt.js';

export function createSetupRoutes(deps: {
  getSetupState: () => SetupState;
  tryIt: () => Promise<TryResult>;
  finish: () => void;
  /** The install's check of the desktop's sleep setting, from the Installer's helper's file (false without it). */
  desktopSleepsWhenPluggedIn: () => boolean;
}): Router {
  const router = Router();
  router.get('/state', (_req, res) => {
    res.json({ ...deps.getSetupState(), desktopSleepsWhenPluggedIn: deps.desktopSleepsWhenPluggedIn() });
  });

  // One Try at a time: a second ask while one runs (a reload, a double click, the page asking again once it is still
  // waiting) gets the same answer. Until the Slow showing's 60 s an ask waits for the answer; past them it says Poke the Beast
  // is still waiting. Then a POST (the page opened again) is told so at once, and the page's GET waits for the video
  // (a showing has no time limit of Codename: Kaiju's).
  let running: { startedAt: number; done: Promise<TryResult> } | null = null;
  let last: TryResult | null = null;
  const answerOf = async (run: { startedAt: number; done: Promise<TryResult> }, follow: boolean): Promise<TryResult> => {
    const left = run.startedAt + SLOW_SHOWING_MS - Date.now();
    if (left <= 0) return follow ? run.done : stillWaiting();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), left); });
    const answer = await Promise.race([run.done, slow]);
    clearTimeout(timer);
    return answer ?? stillWaiting();
  };
  const locked = (res: Response): boolean => {
    if (deps.getSetupState().installUnlocked) return false;
    res.status(409).json({ message: 'Poke the Beast opens when the Usenet provider, the TMDB key and an indexer have passed, and your Biome is set up.' });
    return true;
  };
  router.post('/try', async (_req, res) => {
    if (locked(res)) return;
    if (!running) {
      const run = { startedAt: Date.now(), done: deps.tryIt().then(r => (last = r)).finally(() => { if (running === run) running = null; }) };
      running = run;
    }
    res.json(await answerOf(running, false));
  });
  router.get('/try', async (_req, res) => {
    if (locked(res)) return;
    if (running) res.json(await answerOf(running, true));
    else if (last) res.json(last);
    else res.status(404).json({ message: 'Poke the Beast has not run yet.' });
  });

  router.post('/finish', (_req, res) => {
    if (!deps.getSetupState().installUnlocked) {
      res.status(409).json({ message: 'Setup can finish once the Usenet provider, the TMDB key and an indexer have passed, and your Biome is set up.' });
      return;
    }
    deps.finish();
    res.json(deps.getSetupState());
  });
  return router;
}
