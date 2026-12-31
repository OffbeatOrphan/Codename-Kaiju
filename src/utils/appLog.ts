/**
 * The app's log: the one place every line passes through, so that it can be shared for help.
 *
 * server.ts imports this file before anything else, and it takes over the process's output: each line is cleaned as it
 * is written, whoever wrote it. Always taken out: every saved key and password, install keys, and what follows the `?`
 * of a web address. An error is written as its message and stack, never with the request it carries.
 *
 * Field Notes (the `detailedLog` setting, off by default; Status page) decides about names. Off: no title, release
 * name, title ID or username. A call that writes one wraps it in `named()`; the rest is caught here as the line goes out
 * (a step line keeps only the words in STEP_WORDS, an address its site, and anything that reads as a title ID, a
 * release's name or a video file's is taken out). A new call that writes a name must use `named()`.
 *
 * Only the app does this. A module run on its own (a unit test, a brain tool) writes what it is given.
 */
import crypto from 'node:crypto';
import { format } from 'node:util';

export const HIDDEN = '***';
export const HIDDEN_NAME = '<name>';

let installed = false;
let detailed: () => boolean = () => !installed;

/** Read the Field Notes setting through `read` (server.ts binds it); until then the app's log is the short one. */
export function bindDetailedLog(read: () => boolean): void {
  detailed = read;
}

/** A title, a release or file name, a search's words or a username, as a log line may carry it. */
export function named(name: unknown): string {
  const clean = typeof name === 'string' ? withoutBracedPasswords(name) : name;
  if (typeof clean === 'string') rememberName(clean);
  return detailed() || clean === '' ? String(clean) : HIDDEN_NAME;
}

/** Words that describe a title (its year, countries, genres, length), as `named` but never looked for in other lines: a year
 *  alone is in every time. Without Field Notes they are left out. */
export const aboutTitle = (words: string): string => (detailed() ? words : '');

/** Names the app has written (last written last): another program's answer can repeat one, in words no pattern reads as a
 *  name. Each line is looked through for them as plain words: one pattern of them all, made again at every new name, held a
 *  long list up for seconds. */
const KNOWN_NAMES_MAX = 300;
const knownNames = new Set<string>();
function rememberName(name: string): void {
  const word = name.trim().toLowerCase();
  if (word.length < 4 || word.length > 200) return;
  knownNames.delete(word);
  knownNames.add(word);
  if (knownNames.size > KNOWN_NAMES_MAX) knownNames.delete(knownNames.values().next().value as string);
}

function hideKnownNames(text: string): string {
  const low = text.toLowerCase();
  const found = [...knownNames].filter((name) => low.includes(name)).sort((a, b) => b.length - a.length);
  return found.reduce((out, name) => out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${quoted(name)}(?![\\p{L}\\p{N}])`, 'giu'), HIDDEN_NAME), text);
}

// --- What is saved and must not be written ---

export interface BoundedSecrets {
  readonly version: number;
  readonly values: ReadonlySet<string>;
}

export interface Secrets {
  /** Objects read through for fields named as a key or a password, and for usernames: the settings as they stand. */
  settings?: unknown;
  /** Install keys, each written as a short mark of its own so one profile's lines can be told from another's. */
  installKeys?: string[];
  secrets?: (string | undefined)[];
  /** Bounded LRU secrets (such as braced release passwords) whose evicted entries also leave the log matcher. */
  boundedSecrets?: BoundedSecrets;
  usernames?: (string | undefined)[];
}

const sources: (() => Secrets)[] = [];
/** What was seen stays known: a key changed or deleted a moment ago can still be in a line. */
const hidden = new Map<string, string>();
const boundedVersions = new Map<BoundedSecrets, number>();
const boundedHidden = new Map<string, string>();
const usernames = new Set<string>();
let matchHidden: RegExp | null = null;
let matchBounded: RegExp | null = null;
let matchUsernames: RegExp | null = null;

/** Keep what `read` gives out of the log; asked again for every line, so a key saved now is kept out from now on. */
export function keepOutOfLog(read: () => Secrets): void {
  sources.push(read);
}

const SECRET_FIELD = /(pass(word)?|password_?hash|api_?key|token|secret|pin)$/i;
const USERNAME_FIELD = /username$/i;
const MIN_LENGTH = 3;

export const quoted = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A short word is taken out only where it stands alone, or a three-letter password would eat half the log. */
export const alone = (s: string) => (s.length >= 8 ? quoted(s) : `(?<![\\p{L}\\p{N}])${quoted(s)}(?![\\p{L}\\p{N}])`);
const anyOf = (words: Iterable<string>) => {
  const list = [...words].sort((a, b) => b.length - a.length);
  return list.length ? new RegExp(list.map(alone).join('|'), 'gu') : null;
};

/** The ways a value is written: as it is, in a web address, in a form, in JSON and in base64. */
export function formsOf(value: string): string[] {
  const forms = [value, JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64')];
  try {
    const encoded = encodeURIComponent(value);
    forms.push(encoded, encoded.replace(/%../g, (hex) => hex.toLowerCase()), encoded.replace(/%20/g, '+'), encodeURI(value));
  } catch { /* half a character: no address can hold it */ }
  return forms;
}

function hide(value: string | undefined, as = HIDDEN): boolean {
  if (!value || value.length < MIN_LENGTH || hidden.has(value)) return false;
  for (const form of formsOf(value)) if (!hidden.has(form)) hidden.set(form, as);
  return true;
}

const profileMark = (key: string) => `profile-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 6)}`;

const plain = (encoded: string): string => {
  try { return decodeURIComponent(encoded); } catch { return encoded; }
};
const rawAndPlain = (s: string): string[] => (s ? [s, plain(s)] : []);

/** Raw `[key, value]` pairs from a query string, keeping unencoded `+` and reserved characters intact. */
export function rawQueryPairs(query: string): [string, string][] {
  if (!query) return [];
  const pairs: [string, string][] = [];
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = plain(part.slice(0, eq).replace(/\+/g, ' '));
    const value = part.slice(eq + 1);
    if (value) pairs.push([key, value]);
  }
  return pairs;
}

/** The secrets (login password or bare username, and query values) and username held in a web address. */
export function urlSecrets(address: string | undefined): { secrets: string[]; usernames: string[] } {
  if (!address || !URL.canParse(address)) {
    const login = address && /^[a-z][a-z0-9+.-]*:\/\/([^/?#@:]*)(?::([^/?#]*))?@/i.exec(address); // an address with a login in it (a proxy's)
    if (!login) return { secrets: [], usernames: [] };
    return {
      secrets: rawAndPlain(login[2] || login[1]),
      usernames: login[2] ? rawAndPlain(login[1]) : [],
    };
  }
  const u = new URL(address);
  return {
    secrets: [
      ...rawAndPlain(u.password || u.username),
      ...u.searchParams.values(),
      ...rawQueryPairs(u.search.slice(1)).map(([, v]) => v),
    ],
    usernames: u.password ? rawAndPlain(u.username) : [],
  };
}

function readSources(): void {
  let more = false, moreNames = false;
  const username = (name: unknown) => {
    if (typeof name !== 'string' || name.length < MIN_LENGTH || usernames.has(name)) return;
    usernames.add(name);
    moreNames = true;
  };
  const walk = (value: unknown, field: string): void => {
    if (typeof value === 'string') {
      if (SECRET_FIELD.test(field)) more = hide(value) || more;
      else if (USERNAME_FIELD.test(field)) username(value);
      else {
        const found = urlSecrets(value);
        for (const s of found.secrets) more = hide(s) || more;
        for (const name of found.usernames) username(name);
      }
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, Array.isArray(value) ? field : k);
    }
  };
  let boundedChanged = false;
  const seenBounded: BoundedSecrets[] = [];
  for (const read of sources) {
    let now: Secrets;
    try { now = read(); } catch { continue; }
    walk(now.settings, '');
    for (const key of now.installKeys ?? []) more = hide(key, profileMark(key)) || more;
    for (const s of now.secrets ?? []) more = hide(s) || more;
    if (now.boundedSecrets) {
      seenBounded.push(now.boundedSecrets);
      if (boundedVersions.get(now.boundedSecrets) !== now.boundedSecrets.version) {
        boundedVersions.set(now.boundedSecrets, now.boundedSecrets.version);
        boundedChanged = true;
      }
    }
    for (const name of now.usernames ?? []) username(name);
  }
  if (more) matchHidden = anyOf(hidden.keys());
  if (boundedChanged) {
    boundedHidden.clear();
    for (const b of seenBounded) {
      for (const value of b.values) {
        if (!value || value.length < MIN_LENGTH) continue;
        for (const form of formsOf(value)) if (!boundedHidden.has(form)) boundedHidden.set(form, HIDDEN);
      }
    }
    matchBounded = anyOf(boundedHidden.keys());
  }
  if (moreNames) matchUsernames = anyOf(usernames);
}

/** The keys and passwords given by the environment (the .env file). */
function fromEnvironment(): Secrets {
  const set = Object.entries(process.env).filter(([name]) => /(KEY|PASS|PASSWORD|SECRET|TOKEN|PIN)$/i.test(name));
  const users = Object.entries(process.env).filter(([name]) => /_USER(NAME)?$/i.test(name)).map(([, value]) => value);
  return {
    settings: Object.fromEntries(Object.entries(process.env).filter(([name]) => /URL|PROXY/i.test(name))),
    secrets: set.map(([, value]) => value),
    usernames: users,
  };
}

// --- Cleaning a line ---
// Any program's answer can be in a line, tens of thousands of characters long, and nothing else runs while it is cleaned.
// So each pattern reads a stretch of it once, from where the stretch starts, never again from each character in it.

/** An address, and what stands before it in the same stretch. A scheme starts with a letter that has no letter, digit or `_`
 *  before it, so every other letter (`(?<=\w)[a-z]`), digit and mark is passed over first. */
const ADDRESS = /(?<![a-z0-9+.-])((?:[0-9+.-]|(?<=\w)[a-z])*)\b([a-z][a-z0-9+.-]*):\/\/([^\s"'<>`]+)/gi;
/** A path with what follows its `?`, as a request's own address is written. */
const PATH_QUERY = /(?<![^\s"'<>`?])([^\s"'<>`?/]*\/[^\s"'<>`?]*)\?[^\s"'<>`]+/g;
const INSTALL_KEY_IN_PATH = /(\/(?:stremio\/)?)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/)/gi;
const LOGIN_HEADER = /\b(Basic|Bearer)\s+[\w+/=.~-]{6,}/g;
const KEY_IN_TEXT = /\b((?:api_?|download_?)key|password|passwd|token|secret)(=|["']?\s*:\s*["'])([^\s"'&,;)]+)/gi;
/** JSON that can't be read: Node's message quotes the text around the fault, which can be a saved key. Taken out from the
 *  line's first quote to the last one before these words, with the dots around them. */
const NOT_JSON = ' is not valid JSON';
function hideJsonSnippet(line: string): string {
  const first = line.indexOf('"');
  if (first < 0) return line;
  for (let said = line.lastIndexOf(NOT_JSON); said > first; said = line.lastIndexOf(NOT_JSON, said - 1)) {
    const last = line.endsWith('"...', said) ? said - 4 : said - 1;
    if (line[last] !== '"' || last <= first) continue;
    return `${line.slice(0, line.endsWith('...', first) ? first - 3 : first)}what was sent${line.slice(said)}`;
  }
  return line;
}

export const VIDEO_EXTENSIONS = 'mkv|mp4|m4v|avi|m2ts|mov|wmv|mpg|mpeg|webm|flv|iso|nzb';
const VIDEO_ENDING = new RegExp(`\\.(?:${VIDEO_EXTENSIONS})(?![\\p{L}\\p{N}])`, 'giu');
/** In each `stretch` of the text, what goes from the first `start` to the last video ending after it is written as `as`. */
function hideToVideoEnding(text: string, stretch: RegExp, start: RegExp, as: string): string {
  return text.replace(stretch, (words) => {
    const from = words.search(start);
    if (from < 0) return words;
    const ending = [...words.matchAll(VIDEO_ENDING)].at(-1);
    return ending && ending.index > from ? words.slice(0, from) + as + words.slice(ending.index + ending[0].length) : words;
  });
}
/** A video file's or an NZB's name, its spaces too: back to the last mark a sentence would put before it. */
const hideFileNames = (text: string) => hideToVideoEnding(text, /[^\n:()[\]"“”',/→—]+/gu, /[^\s…]/u, HIDDEN_NAME);
const hideFilePaths = (text: string) => hideToVideoEnding(text, /[^\n"“”]+/gu, /(?<![:/\w])\//iu, `/${HIDDEN_NAME}`);
const DOTTED = /[\p{L}\p{N}][\p{L}\p{N}._+&%~!'-]{6,}/gu;
const RELEASE_MARK = /(?:^|[._-])(?:s\d{1,3}(?:[._-]?e\d{1,4})?|\d{3,4}[pi]|[xh]\.?26[45]|web(?:-?dl|rip)?|blu-?ray|b[dr]rip|hdtv|remux|xvid|dvdrip)(?=$|[._-])/i;
const readsAsRelease = (word: string) => (word.match(/[._-]/g)?.length ?? 0) >= 2 && RELEASE_MARK.test(word);
const TITLE_ID = /\btt\d+\b/g;
const SERVICE_ID = /\b(tmdb|tvdb|kitsu|anidb|anilist|mal|imdb|id)([:=])\d+/gi;

function cleanAddress(scheme: string, rest: string, names: boolean): string {
  if (/^(file|node)$/i.test(scheme)) return `${scheme}://${rest}`;
  const at = rest.search(/[/?&#]/);
  const site = (at < 0 ? rest : rest.slice(0, at)).replace(/^.*@/, '');
  const path = at < 0 ? '' : rest.slice(at);
  if (!names) return `${scheme}://${site}`;
  // Some indexers begin the query with `&`, so it counts as one.
  const query = path.search(/[?&#]/);
  return `${scheme}://${site}${query < 0 ? path : `${path.slice(0, query)}?${HIDDEN}`}`;
}

const BRACED_OPEN = /(?:\{|%7B){2}/gi;
const BRACED_CLOSE = /(?:\}|%7D){2}/gi;

/** Replace every non-empty `{{…}}` (and URL-encoded `%7B%7B…%7D%7D`) in `text` in one linear pass. */
function replaceBraced(text: string, replacement: string): string {
  if (!text.includes('{') && !text.includes('%')) return text;
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    BRACED_OPEN.lastIndex = cursor;
    const open = BRACED_OPEN.exec(text);
    if (!open) break;
    const insideStart = open.index + open[0].length;
    BRACED_CLOSE.lastIndex = insideStart;
    const close = BRACED_CLOSE.exec(text);
    if (!close) break;
    const inside = text.slice(insideStart, close.index);
    const end = close.index + close[0].length;
    if (inside && inside !== HIDDEN) {
      out += text.slice(cursor, open.index) + replacement;
    } else {
      out += text.slice(cursor, end);
    }
    cursor = end;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

/** `text` with every `{{password}}` (or `%7B%7Bpassword%7D%7D`) masked as `{{***}}`. */
export function withoutBracedPasswords(text: string): string {
  return replaceBraced(text, `{{${HIDDEN}}}`);
}

/** `text` with every `{{password}}` (or `%7B%7Bpassword%7D%7D`) stripped out cleanly for display/persistence. */
export function stripBracedPasswords(text: string): string {
  const stripped = replaceBraced(text, '').trim();
  return stripped || (text.trim() ? `{{${HIDDEN}}}` : '');
}

/** A line's text with no key, password or address query, and with no name in it unless `names`. */
function cleanText(text: string, names: boolean): string {
  let out = text.includes(NOT_JSON) ? text.split('\n').map(hideJsonSnippet).join('\n') : text;
  if (matchHidden) out = out.replace(matchHidden, (found) => hidden.get(found) ?? HIDDEN);
  if (matchBounded) out = out.replace(matchBounded, (found) => boundedHidden.get(found) ?? HIDDEN);
  out = withoutBracedPasswords(out)
    .replace(ADDRESS, (_all, before: string, scheme: string, rest: string) => before + cleanAddress(scheme, rest, names))
    .replace(PATH_QUERY, `$1?${HIDDEN}`)
    .replace(INSTALL_KEY_IN_PATH, `$1${HIDDEN}`)
    .replace(LOGIN_HEADER, `$1 ${HIDDEN}`)
    .replace(KEY_IN_TEXT, `$1$2${HIDDEN}`);
  if (names) return out;
  if (matchUsernames) out = out.replace(matchUsernames, HIDDEN_NAME);
  out = hideKnownNames(out).replace(/\{"[^\n]*/g, '{…}'); // another program's answer, quoted whole or cut short
  return hideFileNames(hideFilePaths(out))
    .replace(DOTTED, (word) => (readsAsRelease(word) ? HIDDEN_NAME : word))
    .replace(TITLE_ID, '<id>')
    .replace(SERVICE_ID, '$1$2<id>');
}

// The step lines ([KAIJU-STEP] and JSON: src/utils/stepTiming.ts) stay JSON a tool can read.
const STEP_MARK = '[KAIJU-STEP] ';
/** A step line's parts: what stands before its JSON, the JSON and the line's end; null for any other line. */
function stepParts(line: string): { before: string; json: string; end: string } | null {
  const end = line.endsWith('\r') ? '\r' : '';
  const said = line.slice(0, line.length - end.length);
  const mark = said.indexOf(`${STEP_MARK}{`);
  if (mark < 0 || !said.endsWith('}') || /[\n\r\u2028\u2029]/.test(said)) return null;
  const at = mark + STEP_MARK.length;
  return { before: said.slice(0, at), json: said.slice(at), end };
}
/** The only fields of a step line whose words are written with Field Notes off. Numbers, yes and no always are. */
const STEP_WORDS = new Set(['step', 'source', 't', 'by', 'place', 'status', 'result', 'reason', 'why', 'ended', 'again', 'detail']);
/** Said by the app itself, so never mistaken for a saved word. */
const STEP_OWN = new Set(['step', 't']);

function cleanStep(value: unknown, field: string, names: boolean): unknown {
  if (typeof value === 'string') {
    if (STEP_OWN.has(field)) return value;
    return names || STEP_WORDS.has(field) ? cleanText(value, names) : undefined;
  }
  if (Array.isArray(value)) return value.map((v) => cleanStep(v, field, names)).filter((v) => v !== undefined);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanStep(v, k, names)]));
  return value;
}

function cleanLine(line: string, names: boolean): string {
  const step = stepParts(line);
  if (step) {
    try {
      return `${step.before}${JSON.stringify(cleanStep(JSON.parse(step.json), '', names))}${step.end}`;
    } catch { /* not a step line after all: cleaned as any other */ }
  }
  return cleanText(line, names);
}

/** What the log gets of `text`. */
export function cleanLog(text: string): string {
  if (!text.trim()) return text;
  readSources();
  const names = detailed();
  return text.split('\n').map((line) => (line ? cleanLine(line, names) : line)).join('\n');
}

// --- Taking over the output ---

/** An error in words: its stack, its code, and what caused it. Never its other fields: a failed request's error holds the
 *  whole request, its keys in headers and in pieces. */
function errorText(err: Error, depth = 0): string {
  const { code, errors, cause } = err as Error & { code?: unknown; errors?: unknown };
  const text = err.stack?.includes(err.message) ? err.stack : `${err.name}: ${err.message}`;
  const said = typeof code === 'string' && !text.includes(code) ? `${text}\n    code: ${code}` : text;
  if (depth >= 3) return said;
  const inner = [...(Array.isArray(errors) ? errors.slice(0, 5) : []), cause].filter((e): e is Error => e instanceof Error);
  return [said, ...inner.map((e) => `    cause: ${errorText(e, depth + 1)}`)].join('\n');
}

/** From here on every line of this process is cleaned. Once per process; server.ts's first import. */
export function installAppLog(): void {
  if (installed) return;
  installed = true;
  keepOutOfLog(fromEnvironment);

  for (const method of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => write(format(...args.map((a) => (a instanceof Error ? errorText(a) : a))));
  }
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (chunk: string, encoding?: unknown, done?: unknown) => boolean;
    stream.write = ((chunk: string | Uint8Array, encoding?: unknown, done?: unknown) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return typeof encoding === 'function' ? write(cleanLog(text), encoding) : write(cleanLog(text), 'utf8', done);
    }) as typeof stream.write;
  }
  // Node writes these two itself, past the streams above: an error nothing caught, which ends the app as before, and
  // its own warnings, which can quote an address.
  process.on('uncaughtException', (err) => {
    console.error('❌ Codename: Kaiju stopped on an error nothing caught:', err);
    process.exit(1);
  });
  process.removeAllListeners('warning');
  process.on('warning', (warning) => console.warn(`⚠️  Node: ${warning.name}: ${warning.message}`));
}
