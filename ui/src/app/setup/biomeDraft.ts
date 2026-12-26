// The answers so far of setup's Biome step, kept in this browser: a reload, a restart of Codename: Kaiju or a later
// visit goes on where the viewer was. They are gone once the Biome is saved, or a new copy's login is made.
import { notSetUp, picksProblem, type BiomeDraft, type BiomePicks } from '@/biome';

const KEY = 'setup_biome_draft';

/** Full answers, to check one kept answer by itself: an answer is right when these are right with it in them. */
const RIGHT: BiomePicks = {
  ...(notSetUp() as Pick<BiomePicks, 'dubs' | 'lastResort'>),
  languages: [['en']], foreign: 'original', sharpness: [], source: [['web']], service: [], color: [], extras: [], maxGbPerHour: null, holdOn: 'best',
};

/** The kept answers, without any this Version doesn't know; null when there are none. */
export function keptDraft(): BiomeDraft | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!kept || typeof kept !== 'object' || Array.isArray(kept)) return null;
    const right = Object.entries(kept).filter(([question, answer]) => !picksProblem({ ...RIGHT, [question]: answer }));
    if (right.length === 0) return null;
    return { ...notSetUp(), ...Object.fromEntries(right) };
  } catch {
    return null;
  }
}

export function keepDraft(draft: BiomeDraft) {
  try {
    localStorage.setItem(KEY, JSON.stringify(draft));
  } catch {
    /* private window: the answers last this page only */
  }
}

export function forgetDraft() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing was kept */
  }
}
