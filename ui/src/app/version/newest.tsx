// The Version that is out and the update to it: Codename: Kaiju's word on both (/api/version), asked
// again as each page opens, for the line on every page and the Account page's Version part. Nothing without a newer
// Version, signed out, or without the Kaiju Version Helper (development and the tests' copies). While an update is under
// way Codename: Kaiju is asked every few seconds; it answers during the download, then not for about a minute. Once the
// update has ended and another Version answers, the page is loaded again, so that it is that Version's own. When
// Codename: Kaiju is not back after 15 minutes, the open page has the line to paste.
// After Check now it is asked every few seconds too, until it says what came of the look.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { useAuth } from '@/auth/auth';
import { api } from '@/lib/api';

export interface Newest {
  version: string;
  /** The Release's notes: not signed, so shown only as text (Notes.tsx). */
  notes: string;
  /** Whether the line shows. */
  line: boolean;
}

/** How an update goes ("asks": the second try waits while a video plays), in words (src/setup/updating.ts). */
export interface Update {
  phase: 'working' | 'asks' | 'done';
  ok?: boolean;
  words: string;
  failed?: string;
  note?: string;
  retry?: { what: 'update' | 'go-back'; to: string };
  repairLine?: string;
}

export interface LastUpdate {
  at: string;
  ok: boolean;
  words: string;
  failed: string;
}

/** Looking for a newer Version: when the helper last got an answer, and what came of Check now (src/setup/lookNow.ts). */
export interface Look {
  lookedAt: string | null;
  state?: 'looking' | 'newer' | 'none' | 'failed' | 'no answer';
  version?: string;
}

interface Answer {
  newest?: Newest | null;
  running?: string;
  before?: string | null;
  update?: Update | null;
  last?: LastUpdate | null;
  look?: Look | null;
  message?: string;
  playing?: boolean;
}

interface NewestVersion {
  newest: Newest | null;
  /** The Version that can be gone back to. */
  before: string | null;
  update: Update | null;
  last: LastUpdate | null;
  /** null without a helper that looks. */
  look: Look | null;
  /** The line to paste in a terminal: Codename: Kaiju is not back from the update. */
  notBack: string | null;
  /** A click's call to /api/version/<what>; returns what went wrong, in words, or that a video is playing. */
  send: (what: 'not-now' | 'update' | 'go-back' | 'close' | 'look', body?: object) => Promise<{ wrong?: string; playing?: boolean }>;
}

const ASK_MS = 3000;
const NOT_BACK_MS = 15 * 60_000;
/** Codename: Kaiju itself says after 90 seconds that no helper answered; when it says nothing either, the page does. */
const LOOK_MS = 100_000;
export const isUnderWay = (update?: Update | null) => update?.phase === 'working' || update?.phase === 'asks';
const Ctx = createContext<NewestVersion>({ newest: null, before: null, update: null, last: null, look: null, notBack: null, send: async () => ({}) });

export function NewestVersionProvider({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const { pathname } = useLocation();
  const [said, setSaid] = useState<Answer>({});
  const asked = useRef(0); // only the last question's answer counts
  const loaded = useRef<string>(undefined); // the Version this page is of
  const take = useCallback((a: Answer) => {
    loaded.current ??= a.running;
    if (a.running !== loaded.current && !isUnderWay(a.update)) return window.location.reload();
    setSaid(a);
  }, []);
  const answered = useRef(0); // by the clock that stands still while this computer sleeps
  const [away, setAway] = useState(false);
  const ask = useCallback(async () => {
    const mine = ++asked.current;
    const r = await api<Answer>('/api/version');
    if (r.status && r.status < 500) answered.current = performance.now();
    const silent = performance.now() - answered.current;
    setAway(silent >= NOT_BACK_MS);
    if (silent >= LOOK_MS) setSaid((s) => (s.look?.state === 'looking' ? { ...s, look: { ...s.look, state: 'no answer' } } : s));
    if (r.status === 200 && mine === asked.current) take(r.body);
  }, [take]);
  useEffect(() => {
    if (status === 'authenticated') return void ask();
    asked.current++;
    setSaid({});
  }, [status, pathname, ask]);
  const working = isUnderWay(said.update);
  const waiting = working || said.look?.state === 'looking';
  useEffect(() => {
    if (!waiting) return;
    let next: ReturnType<typeof setTimeout>;
    let over = false;
    const round = async () => {
      await ask();
      if (!over) next = setTimeout(round, ASK_MS);
    };
    next = setTimeout(round, ASK_MS);
    return () => {
      over = true;
      clearTimeout(next);
    };
  }, [waiting, ask]);
  const send: NewestVersion['send'] = async (what, body = {}) => {
    const r = await api<Answer>(`/api/version/${what}`, { method: 'POST', body });
    if (r.body.playing) return { playing: true };
    if (r.status !== 200) return { wrong: r.body.message ?? `Not done: Codename: Kaiju answered ${r.status}.` };
    asked.current++; // an answer still on its way is from before this
    answered.current = performance.now(); // a page can be open for hours without asking
    setAway(false);
    take(r.body);
    return {};
  };
  return <Ctx.Provider value={{ newest: said.newest ?? null, before: said.before ?? null, update: said.update ?? null, last: said.last ?? null, look: said.look ?? null, notBack: (working && away && said.update?.repairLine) || null, send }}>{children}</Ctx.Provider>;
}

export const useNewestVersion = () => useContext(Ctx);
