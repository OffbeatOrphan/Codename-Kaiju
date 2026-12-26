// A Biome's answers to its eight questions and what is known about a release: their shapes, the values each
// question allows, and the check of a set of answers. The server and the settings app's pages both use this file (the
// pages through ui/src/app/biome.ts), and the image builds the pages with this folder alone beside them: what a page
// uses here imports nothing from outside src/biome/, no Node, and only what an ES2020 browser has.

/** The languages a person can pick, by ISO code; Latin American Spanish is apart from Spain's. */
export const LANGUAGES = ['en', 'es', 'es-419', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'sv', 'no', 'da', 'fi', 'ja', 'ko', 'zh',
  'hi', 'ru', 'uk', 'cs', 'hu', 'th', 'id', 'tr', 'ar'] as const;
/** Foreign titles in the original language with subtitles, or dubbed. */
export const FOREIGN = ['original', 'dubbed'] as const;
export const SHARPNESS = ['4k', '1080p', '720p'] as const;
/** A Remux, a smaller Blu-ray, streaming. */
export const SOURCES = ['remux', 'bluray', 'web'] as const;
export const SERVICES = ['hmax', 'nf', 'atvp', 'amzn', 'dsnp', 'hulu', 'pcok', 'pmtp'] as const;
/** Dolby Vision with HDR, Dolby Vision without HDR, HDR without Dolby Vision, normal color. */
export const COLORS = ['dvHdr', 'dv', 'hdr', 'sdr'] as const;
export const EXTRAS = ['hybrid', 'imax', 'longer', 'atmos', 'trusted'] as const;
/** The size limits, in GB per hour; null is no limit. */
export const GB_PER_HOUR = [1, 2, 3, 5, 8, 12, 16, 20, 30, 40, 60, 80] as const;
/** What never plays unless it is switched on, and then only when there is nothing else. */
export const LAST_RESORTS = ['cinema', 'threeD', 'burnedIn', 'aiUpscale', 'badlyMade'] as const;
/** What to hold on to when not everything can be had; `best` is the copy closest to all of it. */
export const HOLD_ON = ['sharpness', 'source', 'color', 'best'] as const;

export type Language = (typeof LANGUAGES)[number];
export type Foreign = (typeof FOREIGN)[number];
export type Sharpness = (typeof SHARPNESS)[number];
export type Source = (typeof SOURCES)[number];
export type Service = (typeof SERVICES)[number];
export type Color = (typeof COLORS)[number];
export type Extra = (typeof EXTRAS)[number];
export type GbPerHour = (typeof GB_PER_HOUR)[number];
export type LastResort = (typeof LAST_RESORTS)[number];
export type HoldOn = (typeof HOLD_ON)[number];

/** Best level first; things on one level are equally good; [] means any. */
export type Levels<T> = T[][];

/** The answers of a Biome that is set up. */
export interface BiomePicks {
  /** Never empty: the main language, then the backups. */
  languages: Levels<Language>;
  foreign: Foreign;
  /** May a dub play when there is nothing else; only read with `original`. */
  dubs: boolean;
  sharpness: Levels<Sharpness>;
  source: Levels<Source>;
  /** Only with `web` in `source`. */
  service: Levels<Service>;
  color: Levels<Color>;
  extras: Levels<Extra>;
  maxGbPerHour: GbPerHour | null;
  /** False: never. */
  lastResort: Record<LastResort, boolean>;
  holdOn: HoldOn;
}

/** The answers so far: a question that is not answered yet has no key ([] is the answer "any"). */
export type BiomeDraft = Partial<BiomePicks>;

/** What a release's name and its indexer say about it. */
export interface ReleaseFacts extends Record<Extra | LastResort, boolean> {
  /** ISO codes, any language: the name's, else its indexer's; empty when neither says one. */
  languages: string[];
  /** The name says "several languages", whether or not they are named: the original is one of them. */
  severalLanguages: boolean;
  dubbed: boolean;
  subtitles: string[];
  /** `lower` is anything below 720p; Unknown when the name does not say it. */
  sharpness: Sharpness | '1440p' | 'lower' | 'Unknown';
  source: Source | 'other';
  service?: string;
  color: Color;
}

/** The answers of a Biome that is not set up: nothing picked, and every switch on Never. */
export function notSetUp(): BiomeDraft {
  return { dubs: false, lastResort: { cinema: false, threeD: false, burnedIn: false, aiUpscale: false, badlyMade: false } };
}

const MAX_SHOWN = 80;
function shown(v: unknown): string {
  let raw: string;
  try {
    raw = typeof v === 'string' && v.length > MAX_SHOWN ? JSON.stringify(v.slice(0, MAX_SHOWN)) : (JSON.stringify(v) ?? String(v));
  } catch {
    raw = String(v);
  }
  return raw.length > MAX_SHOWN ? `${raw.slice(0, MAX_SHOWN - 3)}...` : raw;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (allowed: readonly unknown[], v: unknown) => allowed.includes(v);
const notAChoice = (v: unknown) => `${shown(v)} is not one of the choices.`;

type Check = (answer: unknown, all: Record<string, unknown>) => string | null;

const oneOf = (allowed: readonly unknown[]): Check => (v) => (has(allowed, v) ? null : notAChoice(v));

const levelsOf = (allowed: readonly string[], unknown = notAChoice): Check => (levels) => {
  if (!Array.isArray(levels) || !levels.every(Array.isArray)) return 'the picks must be a list of levels.';
  if (levels.some((level) => !level.length)) return 'a level has nothing on it.';
  const picked: unknown[] = levels.flat();
  const wrong = picked.findIndex((v) => !has(allowed, v));
  if (wrong >= 0) return unknown(picked[wrong]);
  const twice = picked.find((v, i) => picked.indexOf(v) !== i);
  return twice === undefined ? null : `${shown(twice)} is picked twice.`;
};

const languages = levelsOf(LANGUAGES, (v) => `${shown(v)} is not a language Codename: Kaiju knows.`);
const services = levelsOf(SERVICES);

/** Each answer's name on the page and its check, in the order the questions are asked. */
const QUESTIONS: Record<keyof BiomePicks, [name: string, check: Check]> = {
  languages: ['Language', (v) => languages(v, {}) ?? ((v as unknown[]).length ? null : 'pick at least one.')],
  foreign: ['Movies and shows from another country', oneOf(FOREIGN)],
  dubs: ['Dubs', (v) => (typeof v === 'boolean' ? null : 'must be on or off.')],
  sharpness: ['Sharpness', levelsOf(SHARPNESS)],
  source: ['Where it’s from', levelsOf(SOURCES)],
  service: ['Streaming service', (v, all) => services(v, all)
    ?? ((v as unknown[]).length && !(all.source as unknown[][]).flat().includes('web') ? 'only with Streaming picked under Where it’s from.' : null)],
  color: ['Color', levelsOf(COLORS)],
  extras: ['Extras', levelsOf(EXTRAS)],
  maxGbPerHour: ['File size', oneOf([...GB_PER_HOUR, null])],
  lastResort: ['Last resorts', (v) => {
    if (!isObject(v)) return 'each must be on or off.';
    const extra = Object.keys(v).find((k) => !has(LAST_RESORTS, k));
    if (extra !== undefined) return notAChoice(extra);
    const unset = LAST_RESORTS.find((k) => typeof v[k] !== 'boolean');
    return unset ? `${shown(unset)} must be on or off.` : null;
  }],
  holdOn: ['What matters most', oneOf(HOLD_ON)],
};

/** What is wrong with a set of answers, in words; null when it is a full, right one (a `BiomePicks`). The first thing
 *  wrong is told, in the order the questions are asked. */
export function picksProblem(answers: unknown): string | null {
  if (!isObject(answers)) return 'The answers are missing.';
  const extra = Object.keys(answers).find((k) => !has(Object.keys(QUESTIONS), k));
  if (extra !== undefined) return `${shown(extra)} is not one of the questions.`;
  for (const [key, [name, check]] of Object.entries(QUESTIONS)) {
    const problem = answers[key] === undefined ? 'not answered yet.' : check(answers[key], answers);
    if (problem) return `${name}: ${problem}`;
  }
  return null;
}
