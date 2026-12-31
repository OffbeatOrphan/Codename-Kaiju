/**
 * Saved keys and passwords stay in Codename: Kaiju: no /api answer holds one, only whether one is saved.
 * - A route builds its answer from named fields, with `hasKey` or the like for a secret, and `shownAddress` for an
 *   address, which can hold a login of its own.
 * - `noSavedSecretsInWords`, in front of every /api route, takes them out of the messages: an indexer's refusal can
 *   repeat the key it was sent, and a failed request's error its whole address.
 * - A saved one is used only at the address it was saved for (`sameAddress`): a route given another asks for it again.
 * `tests/integration/saved-secrets.mjs` asks every route there is.
 */
import type { RequestHandler } from 'express';
import { config } from './accessors.js';
import { configData } from './schema.js';
import { alone, formsOf, quoted, urlSecrets } from '../utils/appLog.js';

/** An address without its login: up to the last @ before its path. One that can't be read may have it anywhere. */
const withoutLogin = (address: string): string =>
  address.replace(URL.canParse(address) ? /^([a-z][a-z0-9+.-]*:\/\/)?[^/\\?#]*@/i : /^([a-z][a-z0-9+.-]*:\/\/)?.*@/is, '$1');

/** An address without what can be secret in it: its login, and what follows its `?` or `#`. */
export const shownAddress = (address: string): string => withoutLogin(address.trim()).replace(/[?#].*$/s, '');

const written = (address: string): string => {
  const bare = address.trim();
  return (URL.canParse(bare) ? new URL(bare).href : bare).replace(/\/+$/, '');
};

/** Whether the address a page sent is the saved one: as saved, or as `shownAddress` showed it to the page. */
export const sameAddress = (sent: string, saved: string): boolean =>
  written(sent) === written(saved) || written(sent) === written(shownAddress(saved));

/** A path's piece this long can be a key: some indexers write it there. */
const KEY_IN_PATH = 16;

/** Path pieces long enough to be a key in an address, raw and percent-decoded (fragment and query stripped first). */
export function pathKeysOf(address: string): string[] {
  const noFrag = address.split('#', 1)[0];
  const at = noFrag.search(/[?&]/);
  const base = at < 0 ? noFrag : noFrag.slice(0, at);
  return base.split('/').slice(3).flatMap((piece) => {
    let decoded = piece;
    try { decoded = decodeURIComponent(piece); } catch { /* keep raw */ }
    return [piece, decoded].filter((p) => p.length >= KEY_IN_PATH);
  });
}

/** The secrets in an address: its login (password and username), its query's values, and long path keys. */
const secretsIn = (address: string | undefined): string[] => {
  if (!address) return [];
  const found = urlSecrets(address);
  return [...found.secrets, ...found.usernames, ...pathKeysOf(address)];
};

/** Every saved key and password, those set on this machine (the .env file) too. */
function savedSecrets(): string[] {
  const { tmdbApiKey, tvdbApiKey, tvdbPin } = config.searchConfig ?? {};
  const all = [
    ...configData.indexers.flatMap((i) => [i.apiKey, ...secretsIn(i.url)]),
    ...(configData.healthChecks?.providers ?? []).map((p) => p.password),
    tmdbApiKey, tvdbApiKey, tvdbPin,
  ];
  return [...new Set(all.filter((s): s is string => typeof s === 'string' && s.length >= 3))];
}


/** The addresses approved on the Account page: the page lists them, so a message names them whole, even when a word of
 *  one is also a password. */
const approvedAddresses = (): string[] => (Array.isArray(configData.approvedAddresses) ? configData.approvedAddresses : []);

/** Minimum length for case-insensitive matching so short words keep exact-case boundaries. */
const CASE_FOLD_MIN = 8;

function replaceUpTo(input: string, safeEnd: number, regex: RegExp, replacer: (found: string) => string): { text: string; safeEnd: number } {
  let out = '';
  let lastIndex = 0;
  let newSafeEnd = -1;
  for (const m of input.matchAll(regex)) {
    const idx = m.index!;
    if (idx >= safeEnd) {
      out += input.slice(lastIndex, safeEnd);
      newSafeEnd = out.length;
      out += input.slice(safeEnd);
      return { text: out, safeEnd: newSafeEnd };
    }
    out += input.slice(lastIndex, idx);
    out += replacer(m[0]);
    lastIndex = idx + m[0].length;
    if (lastIndex >= safeEnd) {
      newSafeEnd = out.length;
      out += input.slice(lastIndex);
      return { text: out, safeEnd: newSafeEnd };
    }
  }
  out += input.slice(lastIndex, safeEnd);
  newSafeEnd = out.length;
  out += input.slice(safeEnd);
  return { text: out, safeEnd: newSafeEnd };
}

function buildPattern(forms: string[], whole: Set<string>, flags: 'gu' | 'giu'): RegExp | null {
  if (!forms.length) return null;
  const patterns = [
    ...forms.map((s) => [s, alone(s)] as const),
    ...[...whole].map((a) => [a, `(?<![\\p{L}\\p{N}.-])${quoted(a)}(?![\\p{L}\\p{N}-])`] as const),
  ];
  return new RegExp(patterns.sort((a, b) => b[0].length - a[0].length).map(([, p]) => p).join('|'), flags);
}

/** A message without any saved key or password, as it is or as an address writes it. `open`: what it may name whole. */
function hideSaved(text: string, secrets: string[], open: string[], mask = '•••', safeEnd = text.length): { text: string; safeEnd: number } {
  const forms = new Set(secrets.flatMap(formsOf));
  if (!forms.size) return { text, safeEnd };
  const longForms = [...forms].filter((f) => f.length >= CASE_FOLD_MIN);
  const shortForms = [...forms].filter((f) => f.length < CASE_FOLD_MIN);
  const longLower = new Set(longForms.map((f) => f.toLowerCase()));
  const whole = new Set(open.filter((a) => !forms.has(a) && !longLower.has(a.toLowerCase())));
  const wholeLower = new Set([...whole].map((a) => a.toLowerCase()));

  let state = { text, safeEnd };
  const longRe = buildPattern(longForms, whole, 'giu');
  if (longRe) state = replaceUpTo(state.text, state.safeEnd, longRe, (found) => (wholeLower.has(found.toLowerCase()) ? found : mask));
  const shortRe = buildPattern(shortForms, whole, 'gu');
  if (shortRe) state = replaceUpTo(state.text, state.safeEnd, shortRe, (found) => (whole.has(found) ? found : mask));
  return state;
}

/** Maximum raw prefix scanned when cleaning and bounding a stored message. */
const MAX_SCRUB_SCAN_CHARS = 64 * 1024;

/** `text` with every saved key and password replaced by `mask` (approved addresses kept whole).
 *  When `maxChars` is given, cleans enough of the start to fill `maxChars` without cutting a secret at the scan edge,
 *  and caps the cleaned text to `maxChars` (ending in `…` when truncated). */
export function withoutSavedSecrets(text: string, maxChars?: number, mask = '•••'): string {
  const secrets = savedSecrets(), open = approvedAddresses();
  if (maxChars === undefined) return hideSaved(text, secrets, open, mask).text;
  const forms = new Set(secrets.flatMap(formsOf));
  if (!forms.size) return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
  let maxFormLen = 0;
  for (const f of forms) if (f.length > maxFormLen) maxFormLen = f.length;
  // Each replacement emits `mask.length` chars, so this prefix plus one overlap width guarantees at least `maxChars`
  // cleaned chars before the overlap whenever secrets fit inside MAX_SCRUB_SCAN_CHARS.
  const needed = Math.ceil(maxChars / Math.max(1, mask.length)) * maxFormLen + maxChars;
  const scanLimit = Math.min(text.length, Math.max(needed + maxFormLen, maxChars + maxFormLen), MAX_SCRUB_SCAN_CHARS);
  const truncated = scanLimit < text.length;
  const slice = truncated ? text.slice(0, scanLimit) : text;
  const safeEnd = truncated ? Math.max(0, scanLimit - maxFormLen) : slice.length;
  const cleaned = hideSaved(slice, secrets, open, mask, safeEnd);
  const out = cleaned.text.slice(0, cleaned.safeEnd);
  if (out.length > maxChars) return `${out.slice(0, maxChars - 1)}…`;
  return truncated ? `${out.slice(0, maxChars - 1)}…` : out;
}

/** The fields an answer says something in words in. The others are a page's own values: a username that is also a
 *  password must come back as it is, or the next save would save it changed. */
const WORDS = new Set(['message', 'error', 'detail', 'reason', 'warning', 'why', 'loginError', 'login_error']);

/** In front of every /api route: no message answers with a saved key or password. */
export const noSavedSecretsInWords: RequestHandler = (_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    const secrets = savedSecrets(), open = approvedAddresses();
    const clean = (value: unknown, field: string): unknown => {
      if (typeof value === 'string') return WORDS.has(field) ? hideSaved(value, secrets, open).text : value;
      if (Array.isArray(value)) return value.map((v) => clean(v, field));
      if (value && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)]));
      return value;
    };
    return json(clean(body, ''));
  };
  next();
};
