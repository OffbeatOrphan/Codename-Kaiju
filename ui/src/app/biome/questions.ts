// The nine questions of a Biome, in the order they are asked: their words, when each counts as answered, the line a
// folded one shows, and what changes along with an answer. Pure: the page (QuestionsPage.tsx) only draws it.
import {
  EXTRAS, HOLD_ON, LANGUAGES, LAST_RESORTS, SCREEN_COLORS, SCREEN_SHARPNESS, screenPlaysColor, screenPlaysSharpness,
  SERVICES, SHARPNESS, SOURCES, COLORS,
  type BiomeDraft, type Color, type GbPerHour, type Language, type Levels, type Sharpness,
} from '../biome.ts';
import type { Choice } from './levels.ts';
import {
  COLOR_NAMES, EXTRA_NAMES, foldedAnswer, HOLD_ON_NAMES, languageName, LAST_RESORT_NAMES,
  SCREEN_COLOR_NAMES, SCREEN_SHARPNESS_NAMES, SERVICE_NAMES, SHARPNESS_NAMES, SOURCE_NAMES,
  type Question as QuestionId,
} from './words.ts';

export type { QuestionId };

/** The choices of a question: their names are words.ts's, the line under each is said here. */
const choices = <T extends string>(values: readonly T[], names: Record<T, string>, abouts?: Record<T, string>): Choice<T>[] =>
  values.map((value) => ({ value, name: names[value], ...(abouts ? { about: abouts[value] } : {}) }));

export const SCREEN_SHARPNESS_CHOICES = choices(SCREEN_SHARPNESS, SCREEN_SHARPNESS_NAMES, {
  '4k': 'Plays anything up to 4K',
  '1080p': 'Never plays 1440p or 4K',
  '720p': 'Never plays 1080p, 1440p or 4K',
  notSure: 'Blocks nothing',
});
export const SCREEN_COLOR_CHOICES = choices(SCREEN_COLORS, SCREEN_COLOR_NAMES, {
  dv: 'Plays every color type',
  hdr: 'Plays HDR and Dolby Vision with HDR, never Dolby Vision alone',
  sdr: 'Never plays HDR or Dolby Vision',
  notSure: 'Blocks nothing',
});
export const LANGUAGE_CHOICES = LANGUAGES.map((value): Choice<Language> => ({ value, name: languageName(value) }));
export const SHARPNESS_CHOICES = choices(SHARPNESS, SHARPNESS_NAMES, {
  '4k': 'The sharpest',
  '1080p': 'Sharp, and smaller files',
  '720p': 'Fine on a small screen',
});
export const SOURCE_CHOICES = choices(SOURCES, SOURCE_NAMES, {
  remux: 'Straight from the disc, huge files',
  bluray: 'Shrunk from the disc',
  web: 'From Netflix, Apple TV+ and so on',
});
export const SERVICE_CHOICES = choices(SERVICES, SERVICE_NAMES);
export const COLOR_CHOICES = choices(COLORS, COLOR_NAMES, {
  dvHdr: 'Shows as HDR where Dolby Vision can’t',
  dv: 'Nothing to fall back on',
  hdr: 'HDR10 or HDR10+',
  sdr: 'Neither of the two',
});
export const EXTRA_CHOICES = choices(EXTRAS, EXTRA_NAMES, {
  hybrid: 'The best parts of several sources',
  imax: 'The taller picture',
  longer: 'Extended, or the director’s',
  atmos: 'For a soundbar or receiver that has it',
  trusted: 'From the TRaSH Guides lists',
});
export const LAST_RESORT_CHOICES = choices(LAST_RESORTS, LAST_RESORT_NAMES, {
  cinema: 'Filmed in a cinema, or a cinema’s own copy',
  threeD: 'Two pictures side by side',
  burnedIn: 'They can’t be turned off',
  aiUpscale: 'Old video upscaled, remastered or recolored by AI',
  badlyMade: 'From uploaders known for poor quality',
});
export const HOLD_ON_CHOICES = choices(HOLD_ON, HOLD_ON_NAMES, {
  sharpness: 'Rather the sharpest one, wherever it’s from',
  source: 'Rather the right source, even if it’s less sharp',
  color: 'Rather the right color, even if it’s less sharp',
  best: 'The copy that comes closest to everything you asked for',
});

/** Only the sharpness choices this screen can play. */
export const sharpnessChoicesFor = (d: BiomeDraft): Choice<Sharpness>[] =>
  SHARPNESS_CHOICES.filter((c) => screenPlaysSharpness(d.screenSharpness, c.value));
/** Only the color choices this screen can show. */
export const colorChoicesFor = (d: BiomeDraft): Choice<Color>[] =>
  COLOR_CHOICES.filter((c) => screenPlaysColor(d.screenColor, c.value));

const picked = <T>(levels: Levels<T> | undefined, v: T) => !!levels?.flat().includes(v);
export const wantsStreaming = (d: BiomeDraft) => picked(d.source, 'web');

/** Where the slider starts when a limit is asked for: room for a Remux when one is picked. */
export const firstLimit = (d: BiomeDraft): GbPerHour => (picked(d.source, 'remux') ? 30 : 12);

/** Whether the limit would hold back the Remux that is picked: one in 4K is about twice as big as one in 1080p. */
export function limitTooSmallForRemux(d: BiomeDraft): boolean {
  const in4k = !d.sharpness?.length || picked(d.sharpness, '4k');
  return d.maxGbPerHour != null && picked(d.source, 'remux') && d.maxGbPerHour < (in4k ? 30 : 16);
}

/** Which existing Sharpness or Color picks are ruled out by `change`. */
export function ruledOutBy(d: BiomeDraft, change: BiomeDraft): { sharpness: Sharpness[]; color: Color[] } {
  const next = { ...d, ...change };
  return {
    sharpness: next.sharpness ? next.sharpness.flat().filter((s) => !screenPlaysSharpness(next.screenSharpness, s)) : [],
    color: next.color ? next.color.flat().filter((c) => !screenPlaysColor(next.screenColor, c)) : [],
  };
}

/** The draft with new answers in it. Picks ruled out by the screen are removed, and the streaming service comes and goes with streaming. */
export function answer(d: BiomeDraft, change: BiomeDraft): BiomeDraft {
  const next = { ...d, ...change };
  if ('screenSharpness' in change && next.sharpness) {
    next.sharpness = next.sharpness.map((level) => level.filter((s) => screenPlaysSharpness(next.screenSharpness, s))).filter((level) => level.length);
  }
  if ('screenColor' in change && next.color) {
    next.color = next.color.map((level) => level.filter((c) => screenPlaysColor(next.screenColor, c))).filter((level) => level.length);
  }
  if ('source' in change) {
    if (!next.source) delete next.service;
    else if (!wantsStreaming(next)) next.service = [];
    else if (!wantsStreaming(d) || next.service === undefined) next.service = [];
  }
  for (const key of Object.keys(next) as (keyof BiomeDraft)[]) if (next[key] === undefined) delete next[key];
  return next;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  const ak = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const bk = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ak.length === bk.length && ak.every((k) => bk.includes(k) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Whether two drafts hold the same answers, whatever order their keys were written in. */
export const sameDraft = (a: BiomeDraft, b: BiomeDraft): boolean => sameValue(a, b);

export interface Question {
  id: QuestionId;
  /** Its short name, on the folded line. */
  name: string;
  ask: string;
  answered: (d: BiomeDraft) => boolean;
  /** The answer in one line. */
  said: (d: BiomeDraft) => string;
}

const question = (id: QuestionId, name: string, ask: string, answered = (d: BiomeDraft) => d[id] !== undefined): Question =>
  ({ id, name, ask, answered, said: (d) => foldedAnswer(id, d) });

export const QUESTIONS: Question[] = [
  question('screenSharpness', 'Your screen', 'What can your screen play?', (d) => !!d.screenSharpness && !!d.screenColor),
  question('languages', 'Language', 'Which languages do you watch in?', (d) => !!d.languages?.length && !!d.foreign),
  question('sharpness', 'Sharpness', 'How sharp should it be?'),
  question('source', 'Where it’s from', 'Where should it come from?', (d) => !!d.source && !!d.service),
  question('color', 'Color', 'What kind of color?'),
  question('extras', 'Extras', 'What else would you like?'),
  question('maxGbPerHour', 'File size', 'Is there a limit on the file size?'),
  question('lastResort', 'Last resorts', 'Should Codename: Kaiju play these if there’s nothing else?'),
  question('holdOn', 'What matters most', 'If you can’t have it all, what should Codename: Kaiju hold on to?'),
];

const unanswered = (d: BiomeDraft) => {
  const i = QUESTIONS.findIndex((q) => !q.answered(d));
  return i < 0 ? QUESTIONS.length : i;
};

/** How many questions are behind the person: never past one without an answer. */
export const passed = (d: BiomeDraft, reached: number) => Math.min(reached, unanswered(d));

/** Where a kept draft goes on. The last resorts are on Never before anyone has seen them, so they count only once the
 *  question after them is answered. */
export function resumeAt(d: BiomeDraft): number {
  const at = unanswered(d);
  return QUESTIONS[at]?.id === 'holdOn' ? at - 1 : at;
}
