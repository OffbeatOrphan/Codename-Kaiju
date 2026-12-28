// A Biome's answers in words: what Codename: Kaiju will do with them, step by step, and the line a folded question
// shows. The steps follow the list's own order (closest.ts): what counts least is given up first, so an extra goes
// before the service, and the service before color, source and sharpness.
import {
  HELD, heldOrder, stepsAway, withClosest,
  type AnySharpness, type BiomeDraft, type BiomePicks, type Color, type Extra, type Held, type HoldOn,
  type LastResort, type Levels, type ScreenColor, type ScreenSharpness, type Service, type Sharpness, type Source,
} from '../biome.ts';

export const SCREEN_SHARPNESS_NAMES: Record<ScreenSharpness, string> = { '4k': '4K', '1080p': '1080p', '720p': '720p', notSure: 'Not sure' };
export const SCREEN_COLOR_NAMES: Record<ScreenColor, string> = { dv: 'Dolby Vision', hdr: 'HDR', sdr: 'Normal color', notSure: 'Not sure' };
export const SHARPNESS_NAMES: Record<AnySharpness, string> = { '4k': '4K', '1440p': '1440p', '1080p': '1080p', '720p': '720p', lower: 'Below 720p' };
export const SOURCE_NAMES: Record<Source, string> = { remux: 'Remux', bluray: 'Smaller Blu-ray', web: 'Streaming' };
export const SERVICE_NAMES: Record<Service, string> = {
  hmax: 'HBO Max', nf: 'Netflix', atvp: 'Apple TV+', amzn: 'Amazon', dsnp: 'Disney+', hulu: 'Hulu', pcok: 'Peacock', pmtp: 'Paramount+',
};
export const COLOR_NAMES: Record<Color, string> = {
  dvHdr: 'Dolby Vision with HDR', dv: 'Dolby Vision without HDR', hdr: 'HDR without Dolby Vision', sdr: 'Normal color',
};
export const EXTRA_NAMES: Record<Extra, string> = { hybrid: 'Hybrid', imax: 'IMAX', longer: 'Longer cut', atmos: 'Atmos sound', trusted: 'Trusted group' };
export const LAST_RESORT_NAMES: Record<LastResort, string> = {
  cinema: 'Cinema recordings', threeD: '3D', burnedIn: 'Burned-in subtitles', aiUpscale: 'Upscaled by AI', badlyMade: 'Badly made copies',
};
export const HOLD_ON_NAMES: Record<HoldOn, string> = {
  sharpness: 'Sharpness', source: 'Where it’s from', color: 'Color', best: 'Let Codename: Kaiju find the best pick',
};

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
export const languageName = (code: string) => (code === 'es-419' ? 'Latin American Spanish' : languageNames.of(code) ?? code);

/** Inside a sentence a plain word loses its capital; a name (Remux, Hybrid, IMAX, HBO Max) keeps it. */
const inside = (words: string) => (/^(Smaller|Streaming|Normal|Longer|Trusted|Any|Below|Burned|Upscaled|Badly|Dubs|Not sure)/.test(words) ? words[0].toLowerCase() + words.slice(1) : words);
const listed = (words: string[], between = ', ') => words.map((w, i) => (i ? inside(w) : w)).join(between);
const andList = (items: string[]) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/** One level: "4K or 1080p". */
const oneOf = <T extends string>(names: Record<T, string>, level: T[], word = 'or') => listed(level.map((v) => names[v]), ` ${word} `);
/** All levels: "4K or 1080p, then 720p". */
const levelWords = <T extends string>(names: Record<T, string>, levels: Levels<T>, word = 'or') =>
  levels.map((level, i) => (i ? `then ${inside(oneOf(names, level, word))}` : oneOf(names, level, word))).join(', ');

/** "English, or else French or German". */
export const languageWords = (languages: Levels<string>) => languages.map((level) => level.map(languageName).join(' or ')).join(', or else ');

const gb = (n: number) => (n < 10 ? Number(n.toFixed(1)) : Math.round(n));
/** A size limit as the size of a film of two hours and an episode of three quarters. */
export const sizeWords = (gbPerHour: number) => `Films up to about ${gb(gbPerHour * 2)} GB, episodes up to about ${gb(gbPerHour * 0.75)} GB`;

/** What the screen itself blocks, in plain words. */
function screenNeverItems({ screenSharpness, screenColor }: BiomeDraft): string[] {
  const items: string[] = [];
  if (screenSharpness === '1080p') items.push('1440p', '4K');
  else if (screenSharpness === '720p') items.push('1080p', '1440p', '4K');
  if (screenColor === 'hdr') items.push('Dolby Vision without HDR');
  else if (screenColor === 'sdr') items.push('Dolby Vision', 'HDR');
  return items;
}

/** What never plays, in the order the questions have it. */
function neverItems({ lastResort, foreign, dubs }: BiomeDraft, withDubs: boolean): string[] {
  const off = (Object.keys(LAST_RESORT_NAMES) as LastResort[]).filter((k) => lastResort && !lastResort[k]).map((k) => LAST_RESORT_NAMES[k]);
  return withDubs && foreign === 'original' && !dubs ? [...off, 'Dubs'] : off;
}
const neverWords = (answers: BiomeDraft, withDubs: boolean): string => listed(neverItems(answers, withDubs));

/** Plain words explaining picks removed from Sharpness or Color when the screen answer changed. */
export function removedWords(removed: { sharpness: Sharpness[]; color: Color[] }, next: BiomeDraft): string {
  const parts: string[] = [];
  if (removed.sharpness.length) {
    const names = andList(removed.sharpness.map((v) => SHARPNESS_NAMES[v]));
    const them = removed.sharpness.length === 1 ? 'it' : 'them';
    parts.push(`Removed ${names} from Sharpness because this screen can’t play ${them}.${next.sharpness?.length === 0 ? ' Sharpness is now Any.' : ''}`);
  }
  if (removed.color.length) {
    const names = andList(removed.color.map((v, i) => (i ? inside(COLOR_NAMES[v]) : COLOR_NAMES[v])));
    const them = removed.color.length === 1 ? 'it' : 'them';
    parts.push(`Removed ${names} from Color because this screen can’t show ${them}.${next.color?.length === 0 ? ' Color is now Any.' : ''}`);
  }
  return parts.join(' ');
}

/** The questions, by the answer each is about; screen color, foreign/dubs, and service belong to the question they are asked under. */
export type Question = Exclude<keyof BiomePicks, 'screenColor' | 'foreign' | 'dubs' | 'service'>;

/** The one line a question shows when it is folded; empty when it is not answered. */
export function foldedAnswer(question: Question, answers: BiomeDraft): string {
  const { screenSharpness, screenColor, languages, foreign, dubs, sharpness, source, service, color, extras, maxGbPerHour, holdOn } = answers;
  switch (question) {
    case 'screenSharpness': {
      if (!screenSharpness || !screenColor) return '';
      const sharp = screenSharpness === 'notSure' ? 'Sharpness: not sure' : `Up to ${SCREEN_SHARPNESS_NAMES[screenSharpness]}`;
      const col = screenColor === 'notSure' ? 'color: not sure' : inside(SCREEN_COLOR_NAMES[screenColor]);
      return `${sharp}, ${col}`;
    }
    case 'languages':
      if (!languages?.length || !foreign) return '';
      return `${languageWords(languages)}. ${foreign === 'dubbed' ? 'Foreign ones dubbed' : `Foreign ones in the original language${dubs ? ', a dub if there’s nothing else' : ', never a dub'}`}`;
    case 'sharpness':
      return sharpness ? levelWords(SHARPNESS_NAMES, sharpness) || 'Any' : '';
    case 'source':
      return source ? (levelWords(SOURCE_NAMES, source) || 'Any') + (hasStreaming(source.flat()) && service?.length ? `. ${levelWords(SERVICE_NAMES, service)}` : '') : '';
    case 'color':
      return color ? levelWords(COLOR_NAMES, color) || 'Any' : '';
    case 'extras':
      return extras ? levelWords(EXTRA_NAMES, extras, 'and') || 'Nothing else' : '';
    case 'maxGbPerHour':
      return maxGbPerHour === undefined ? '' : maxGbPerHour === null ? 'No limit' : sizeWords(maxGbPerHour);
    case 'lastResort':
      return answers.lastResort ? `Never: ${neverWords(answers, false) || 'nothing'}` : '';
    case 'holdOn':
      return holdOn ? HOLD_ON_NAMES[holdOn] : '';
  }
}

/** A piece of a step: `strong` is what is new in it, `quiet` what it shares with the step before. */
export interface PlanPart {
  text: string;
  look: 'strong' | 'plain' | 'quiet';
}
export interface PlanStep {
  kind: 'first' | 'next' | 'rest' | 'never';
  /** "First", "Not there? Then", "Never"… */
  when: string;
  parts: PlanPart[];
}
export interface Plan {
  intro: string;
  language?: string;
  steps: PlanStep[];
}

const hasStreaming = (sources: readonly string[] | undefined) => !!sources?.includes('web');

type Try = Partial<Record<Held, string[]>>;

/** Each mix of sharpness, source and color, in the order the list takes them. What no question names (1440p, below
 *  720p), anything the screen cannot play, and Dolby Vision without HDR, when it was not picked, are left out. */
function triesOf(answers: BiomeDraft): Try[] {
  const unsaid = ['1440p', 'lower', ...(answers.color?.flat().includes('dv') ? [] : ['dv'])];
  let tries: { at: Try; away: number }[] = [{ at: {}, away: 0 }];
  for (const question of heldOrder(answers.holdOn)) {
    const levels: Levels<string> = withClosest(question, answers[question] ?? [], answers);
    const said = levels.map((level, i) => ({ level, away: stepsAway(levels, i) })).filter(({ level }) => !unsaid.includes(level[0]));
    if (said.length) tries = tries.flatMap((t) => said.map(({ level, away }) => ({ at: { ...t.at, [question]: level }, away: t.away + away })));
  }
  if (answers.holdOn === 'best') tries.sort((a, b) => a.away - b.away);
  return tries.map((t) => t.at);
}

const HELD_NAMES: Record<Held, Record<string, string>> = { sharpness: SHARPNESS_NAMES, source: SOURCE_NAMES, color: COLOR_NAMES };
const tryWords = (t: Try) => HELD.filter((q) => t[q]).map((q) => oneOf(HELD_NAMES[q], t[q]!));

const strong = (text: string): PlanPart => ({ text, look: 'strong' });
const plain = (text: string): PlanPart => ({ text, look: 'plain' });
const quiet = (text: string): PlanPart => ({ text, look: 'quiet' });
const next = (parts: PlanPart[]): PlanStep => ({ kind: 'next', when: 'Not there? Then', parts });

/** What Codename: Kaiju will do with these answers. */
export function planOf(answers: BiomeDraft): Plan {
  const { languages, foreign, dubs, sharpness, source, color, extras } = answers;
  const screenBlocked = screenNeverItems(answers);
  if (!sharpness && !source && !color && !extras) {
    return {
      intro: 'This fills in as you go.',
      steps: screenBlocked.length ? [{ kind: 'never', when: 'Never', parts: [plain(listed(screenBlocked))] }] : [],
    };
  }

  const tries = triesOf(answers);
  const [must, ...nice] = extras ?? [];
  // A service says something only about a streaming copy.
  const services = hasStreaming(source?.flat()) ? answers.service ?? [] : [];
  const from = (level: Service[]) => `from ${oneOf(SERVICE_NAMES, level)}`;
  const firstStreams = hasStreaming(tries[0].source);
  const wordsOf = (t: Try) => [...tryWords(t), ...(services.length && !firstStreams && hasStreaming(t.source) ? [from(services[0])] : [])];

  const first = listed([...tryWords(tries[0]), ...(services.length && firstStreams ? [from(services[0])] : []), ...(must ? [oneOf(EXTRA_NAMES, must, 'and')] : [])]);
  const ifPossible = nice.map((level) => inside(oneOf(EXTRA_NAMES, level, 'and'))).join(', then ');
  const without = (level: Extra[]) => `without ${inside(oneOf(EXTRA_NAMES, level))}`;
  const less = [
    ...[...(extras ?? [])].reverse().map(without),
    ...(services.length && firstStreams ? [...services.slice(1).map(from), 'from another service'] : []),
  ];

  const steps: PlanStep[] = [{ kind: 'first', when: 'First', parts: [strong(first || 'Any copy'), ...(ifPossible ? [quiet(`, and ${ifPossible} if possible`)] : [])] }];
  for (const words of less.slice(0, 3)) steps.push(next([strong(`The same, ${words}`)]));
  tries.slice(1, 4).forEach((t, i) => {
    const before = wordsOf(tries[i]);
    steps.push(next(wordsOf(t).flatMap((words, j) => [...(j ? [quiet(', ')] : []), (before.includes(words) ? quiet : strong)(j ? inside(words) : words)])));
  });
  if (tries.length > 4) steps.push({ kind: 'rest', when: 'And so on, down to', parts: [plain(listed(wordsOf(tries[tries.length - 1])))] });
  steps.push({ kind: 'rest', when: 'Still nothing?', parts: [plain('Anything else that plays')] });
  const never = listed([...screenBlocked, ...neverItems(answers, true)]);
  if (never) steps.push({ kind: 'never', when: 'Never', parts: [plain(never)] });

  const main = languages?.length ? languageWords(languages) : '';
  const language = !main || !foreign ? undefined
    : foreign === 'dubbed' ? `In ${main}, dubbed when it’s from another country.`
      : `In the original language, with subtitles in ${main}.${dubs ? ' A dub only when there’s nothing else.' : ''}`;
  return { intro: 'Your choices first. Codename: Kaiju finds the backups by itself.', ...(language ? { language } : {}), steps };
}
