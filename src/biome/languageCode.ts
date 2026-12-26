// The one place that gives a language its ISO code: what a title's original language is called by TMDB and TVDB, and what
// a copy's indexer calls the languages in it, are compared as codes, so both are read here.

/** Longest word an indexer writes for one language ("Spanish (Latin America)"), with room to spare. */
export const MAX_LANGUAGE_WORD_LENGTH = 64;
const MAX_RAW_LANGUAGE_WORD_LENGTH = 128;

/** The two written forms of Norwegian are one choice, and so are the spoken forms of Chinese. */
const SAME = new Map<string, string>([['nb', 'no'], ['nn', 'no'], ['yue', 'zh']]);
/** Codes for no language, or for several without a name. */
const NO_LANGUAGE = new Set(['und', 'zxx', 'mul', 'mis']);
/** Names that English's own list of languages writes otherwise, and the places indexers write for Chinese. */
const NAMES = new Map<string, string>([
  ['mandarin', 'zh'], ['norwegian bokmal', 'no'], ['tagalog', 'fil'], ['cn', 'zh'], ['hk', 'zh'], ['tw', 'zh'],
]);

const inEnglish = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const LETTERS = [...'abcdefghijklmnopqrstuvwxyz'];
/** Every language's English name to its code: the two-letter ones, and Cantonese. An old code that stands for a newer
 *  one ("iw") gives the newer. */
const BY_NAME = new Map([...LETTERS.flatMap((a) => LETTERS.map((b) => a + b)), 'yue']
  .flatMap((code) => {
    const name = inEnglish.of(code);
    return name ? [[name.toLowerCase(), Intl.getCanonicalLocales(code)[0]] as const] : [];
  }));

/** A language's code of two or three letters, with or without a place ("en", "eng", "pt-BR"), as the one code the Biomes
 *  use for it, or undefined when it is none. */
export function isoLanguage(code: string): string | undefined {
  if (code.length > 16) return undefined;
  const [, letters, place] = /^([a-z]{2,3})(?:[-_]([a-z]{2}|[a-z]{4}|\d{3}))?$/i.exec(code) ?? [];
  if (!letters || NO_LANGUAGE.has(letters.toLowerCase())) return undefined;
  const { language, region } = new Intl.Locale(place ? `${letters}-${place}` : letters);
  const name = inEnglish.of(language)?.toLowerCase();
  if (!name) return undefined;
  // Every Spanish but Spain's is Latin America's
  if (language === 'es' && region && region !== 'ES') return 'es-419';
  // By its name, as a language can have two codes ("ak" and "tw")
  const one = BY_NAME.get(name) ?? language;
  return SAME.get(one) ?? one;
}

/** An indexer's word for a language as its code, or undefined when it is none. Indexers write names ("English", "Spanish
 *  (Latin America)"), codes and names of their own ("Unknown (he)"). */
export function languageCode(said: string): string | undefined {
  if (said.length > MAX_RAW_LANGUAGE_WORD_LENGTH) return undefined;
  const trimmed = said.trim();
  if (!trimmed || trimmed.length > MAX_LANGUAGE_WORD_LENGTH) return undefined;
  const lower = trimmed.toLowerCase();
  const open = lower.indexOf('(');
  let word = lower;
  let more = '';
  if (open >= 0) {
    if (!lower.endsWith(')')) return undefined;
    word = lower.slice(0, open).trimEnd();
    more = lower.slice(open + 1, -1);
    if (more.includes('(') || more.includes(')')) return undefined;
  }
  if (!word || word.includes(')')) return undefined;
  if (word === 'spanish' && more.includes('latin')) return 'es-419';
  const code = word === 'unknown' ? isoLanguage(more) : NAMES.get(word) ?? BY_NAME.get(word) ?? isoLanguage(word);
  return code && (SAME.get(code) ?? code);
}

/** Several of them, each code once; words that are no language are left out. */
export function languageCodes(said: readonly string[] = []): string[] {
  return [...new Set(said.map(languageCode).filter((code) => code !== undefined))];
}
