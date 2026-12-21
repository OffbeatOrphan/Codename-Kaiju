/**
 * A name's plain spellings: how the strict rule (`strictMatch`, ./searchFlow.ts) reads
 * a release name and a title's name alike, so that a release written in plain letters, with accents, or mis-decoded
 * still names its title. The maintainers' own checks have a
 * copy of it (`namefold`), the same in behavior. What holds the two together: both give every name of
 * tests/fixtures/name-spellings/spellings.json the spellings listed there, the checks' test compares this file's LATIN
 * and CP1252 tables with its own, and both answer every row of tests/fixtures/name-spellings/table.tsv. A name the list
 * does not try can still differ, as can letters one runtime's Unicode knows and the other's does not: a change here
 * puts the name that shows it in the list, and the maintainers change their copy with it.
 *
 * Plain is lower-case ASCII: mis-decoded text repaired first (UTF-8 read as Windows-1252 or Latin-1: `KuruluÅŸ` is
 * `Kuruluş`), then special letters to plain ones (LETTERS: ß to ss, ø to o, ł to l, æ to ae), accents off (ş to s, é to
 * e), apostrophes gone and `&` read as `and`. A name with ä, ø or å also has its spelt-out spelling (UMLAUTS, NORDIC:
 * ä as ae, ø as oe, å as aa), as German, Danish and Norwegian releases write them. No codec and no dependency: the
 * two code pages are a table here.
 */

/** What Windows-1252 shows for the bytes 0x80-0x9F. Latin-1 has control characters there, as Windows-1252 has for the
 *  five bytes it leaves undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D, as a browser reads them); every other byte is the
 *  character of its own number in both. */
export const CP1252: Readonly<Record<number, string>> = {
  0x80: '€', 0x82: '‚', 0x83: 'ƒ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x88: 'ˆ', 0x89: '‰', 0x8A: 'Š',
  0x8B: '‹', 0x8C: 'Œ', 0x8E: 'Ž', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—',
  0x98: '˜', 0x99: '™', 0x9A: 'š', 0x9B: '›', 0x9C: 'œ', 0x9E: 'ž', 0x9F: 'Ÿ',
};
const BYTE_OF = new Map(Object.entries(CP1252).map(([b, c]) => [c, Number(b)]));

/** The letters that take no accent off to become plain, as the lower case has them. */
const LETTERS: Readonly<Record<string, string>> = {
  'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ı': 'i', 'ħ': 'h', 'ŧ': 't',
};
/** German letters as a German release spells them without the dots: Einzelgänger as Einzelgaenger. */
const UMLAUTS: Readonly<Record<string, string>> = { 'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'Ä': 'Ae', 'Ö': 'Oe', 'Ü': 'Ue' };
/** Danish and Norwegian letters as their releases also spell them: Bølgen as Boelgen, Små as Smaa. */
const NORDIC: Readonly<Record<string, string>> = { 'ø': 'oe', 'Ø': 'Oe', 'å': 'aa', 'Å': 'Aa' };

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The byte that shows as character c when bytes are read as Windows-1252 or Latin-1; undefined for any other. */
function byteOf(c: string | undefined): number | undefined {
  if (c === undefined) return undefined;
  const n = c.codePointAt(0)!;
  return n < 0x100 ? n : BYTE_OF.get(c);
}

/**
 * Text with every mis-decoded character put back: a run of characters whose bytes, read as Windows-1252 or Latin-1,
 * make one UTF-8 character becomes that character (`KuruluÅŸ` -> `Kuruluş`, `AmÃ©lie` -> `Amélie`); any other character
 * stays.
 */
export function repair(text: string): string {
  const chars = [...text];
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const b = byteOf(chars[i]);
    const n = b === undefined ? 0 : b >= 0xC2 && b <= 0xDF ? 1 : b >= 0xE0 && b <= 0xEF ? 2 : b >= 0xF0 && b <= 0xF4 ? 3 : 0;
    const tail = chars.slice(i + 1, i + 1 + n).map(byteOf);
    if (n && tail.length === n && tail.every(t => t !== undefined && t >= 0x80 && t <= 0xBF)) {
      try {
        out.push(utf8.decode(new Uint8Array([b!, ...(tail as number[])])));
        i += n + 1;
        continue;
      } catch { /* not UTF-8 (an overlong form or a surrogate): the character stays */ }
    }
    out.push(chars[i]);
    i++;
  }
  return out.join('');
}

/** Text as lower-case ASCII, as it stands: special letters to plain ones, accents off, apostrophes gone, `&` as `and`. */
function fold(text: string): string {
  const lower = [...text.toLowerCase()].map(c => LETTERS[c] ?? c).join('');
  // lower case again after the decomposition, which gives some characters upper-case letters (™ as TM, № as No)
  return lower.normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase().replace(/['`]/g, '').replace(/&/g, ' and ');
}

/** The name as its UTF-8 bytes read as Windows-1252 (cp1252) or Latin-1: `Kuruluş` -> `KuruluÅŸ`. */
function misread(name: string, cp1252: boolean): string {
  return [...new TextEncoder().encode(name)].map(b => (cp1252 && CP1252[b]) || String.fromCodePoint(b)).join('');
}

/** Whether a letter of the name, mis-decoded and made plain, holds a space it does not hold as it is (`ø` read as `Ã¸`
 *  is `a `): that spelling cuts a word in two (`Bølgen` as `ba lgen`), so it is none. */
function splits(name: string, cp1252: boolean): boolean {
  return [...name].some(c => c.codePointAt(0)! > 0x7f && fold(misread(c, cp1252)).includes(' ') && !fold(c).includes(' '));
}

/** The letters past ASCII whose Unicode 16 name starts with LATIN (ª, º, modifier letters, fullwidth letters and the
 *  Kelvin and Ångström signs are not), as first and last code points. Both copies hold this table, so they agree on
 *  every name whatever Unicode their runtime knows. */
export const LATIN: readonly (readonly [number, number])[] = [
  [0x00C0, 0x00D6], [0x00D8, 0x00F6], [0x00F8, 0x02AF], [0x1D00, 0x1D25], [0x1D62, 0x1D65], [0x1D6B, 0x1D77],
  [0x1D79, 0x1D9A], [0x1E00, 0x1EFF], [0x2090, 0x209C], [0x2184, 0x2184], [0x2C60, 0x2C7C], [0x2C7E, 0x2C7F],
  [0xA722, 0xA76F], [0xA771, 0xA787], [0xA78B, 0xA7CD], [0xA7D0, 0xA7D1], [0xA7D3, 0xA7D3], [0xA7D5, 0xA7DC],
  [0xA7F5, 0xA7F7], [0xA7FA, 0xA7FF], [0xAB30, 0xAB5A], [0xAB60, 0xAB64], [0xAB66, 0xAB68], [0xFB00, 0xFB06],
  [0x1DF00, 0x1DF1E], [0x1DF25, 0x1DF2A],
];

/** Whether every letter of the name is a Latin one, ASCII or in LATIN (`Kuruluş Osman`, not `Ёлки`, `東京物語` or `Nº`). */
function latin(name: string): boolean {
  return [...name].every(c => {
    const n = c.codePointAt(0)!;
    return !/\p{L}/u.test(c) || n < 0x80 || LATIN.some(([a, b]) => a <= n && n <= b);
  });
}

const once = (names: string[]) => [...new Set(names)];

/** A letter whose script is not Latin, Common or Inherited (as the name lookup reads other scripts). */
const OTHER_SCRIPT = /(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}])\p{L}/u;

/** The name with its mis-decoded text repaired twice, so a name mis-decoded twice comes back too. */
const repaired = (name: string) => repair(repair(String(name ?? '')));

/** Whether the repaired name holds a letter of another script than Latin, after NFKD (so ordinals, fullwidth Latin,
 *  and Common/Inherited modifier letters like `ː` and `ʼ` are not other scripts). */
export function hasOtherScript(name: string): boolean {
  return OTHER_SCRIPT.test(repaired(name).normalize('NFKD'));
}

/** A repaired name as NFKC lower-case words, keeping letters of every script, marks and digits. */
function wholeWords(text: string): string {
  return repaired(text).normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)?.join(' ') ?? '';
}

/** Whether `name` holds another script's letters whose full form (NFKC lower-case words) does not appear in
 *  `release`: then its plain spelling holds only the stripped Latin or digit leftover, which must not make a release sure. */
export function isLeftoverOnly(name: string, release: string): boolean {
  if (!hasOtherScript(name)) return false;
  const whole = wholeWords(name);
  return !whole || !` ${wholeWords(release)} `.includes(` ${whole} `);
}

/** A name's first spelling (`spellings(name)[0]`), the one a release name is read by, without working out the others. */
export function plain(name: string): string {
  return fold(repaired(name));
}

/** The plain spellings of a repaired name: plain, German, Danish and Norwegian, each once. */
function plainOf(name: string): string[] {
  return once([fold(name), fold(name.replace(/[äöüÄÖÜ]/g, c => UMLAUTS[c])), fold(name.replace(/[øØåÅ]/g, c => NORDIC[c]))]);
}

/** The spellings a name has in a release that kept its letters right: the name repaired and made plain, then its
 *  German spelling, then its Danish and Norwegian one (`spellings`' first ones, without the mis-decoded ones), each
 *  once. */
export function plainSpellings(name: string): string[] {
  return plainOf(repaired(name));
}

/**
 * The plain spellings a name may take in a release name, each once: first the name itself, repaired and made plain
 * (`KuruluÅŸ Osman` -> `kurulus osman`), then its German spelling (`einzelgaenger`), then its Danish and Norwegian
 * one (`boelgen`, `smaa`), then the name mis-decoded, as Windows-1252 and as Latin-1, and made plain as a release
 * that lost its accents has it (`Kuruluş` -> `kuruluay`, `kurulua`). A release name is read by the first; a title's name fits a release by any of them. Only a name in Latin
 * letters gets the mis-decoded ones: another script's name, mis-decoded and made plain, is a letter or two (`שטיסל` as
 * `oe`) that a release of another title can hold. A mis-decoded spelling that cuts a word in two (`splits`) is left out.
 */
export function spellings(name: string): string[] {
  const text = repaired(name);
  const out = plainOf(text);
  if (latin(text)) for (const cp1252 of [true, false]) if (!splits(text, cp1252)) out.push(fold(misread(text, cp1252)));
  return once(out);
}
