// The answers so far of setup's Biome step, kept in this browser: a reload, a restart of Codename: Kaiju or a later
// visit goes on where the viewer was. They are gone once the Biome is saved, or a new copy's login is made.
import { notSetUp, picksProblem, type BiomeDraft, type BiomePicks } from '@/biome';

const KEY = 'setup_biome_draft';

/** Full answers, to check one kept answer by itself: an answer is right when these are right with it in them. */
const RIGHT: BiomePicks = {
  ...(notSetUp() as Pick<BiomePicks, 'dubs' | 'lastResort'>),
  screenSharpness: 'notSure', screenColor: 'notSure',
  languages: [['en']], foreign: 'original', sharpness: [], source: [['web']], service: [], color: [], extras: [], maxGbPerHour: null, holdOn: 'best',
};

/** The kept answers, without any this Version doesn't know or that conflict with screen or source picks; null when there are none. */
export function keptDraft(): BiomeDraft | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!kept || typeof kept !== 'object' || Array.isArray(kept)) return null;
    const right = Object.entries(kept).filter(([question, answer]) => !picksProblem({ ...RIGHT, [question]: answer }));
    if (right.length === 0) return null;
    const draft: BiomeDraft = { ...notSetUp(), ...Object.fromEntries(right) };
    if (draft.sharpness !== undefined && picksProblem({ ...RIGHT, screenSharpness: draft.screenSharpness ?? 'notSure', sharpness: draft.sharpness })) {
      delete draft.sharpness;
    }
    if (draft.color !== undefined && picksProblem({ ...RIGHT, screenColor: draft.screenColor ?? 'notSure', color: draft.color })) {
      delete draft.color;
    }
    if (draft.service !== undefined && draft.source !== undefined && picksProblem({ ...RIGHT, source: draft.source, service: draft.service })) {
      delete draft.service;
    }
    if (draft.source !== undefined && draft.service === undefined) {
      draft.service = [];
    }
    return draft;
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
