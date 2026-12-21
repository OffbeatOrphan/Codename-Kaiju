// A name's plain spellings (src/parsers/nameFold.ts), the checks' copy (`namefold`)
// ported for the strict rule. Both copies are held to the same list of names and their spellings
// (tests/fixtures/name-spellings/spellings.json) and the same table of releases (table.tsv).
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spellings, plainSpellings, plain, CP1252, hasOtherScript, isLeftoverOnly } from '../../src/parsers/nameFold.ts';
import { strictMatch, type FlowTitle } from '../../src/parsers/searchFlow.ts';

const [head, ...lines] = fs.readFileSync(new URL('../fixtures/name-spellings/table.tsv', import.meta.url), 'utf8').trimEnd().split('\n');
const cols = head.split('\t');
const rows = lines.map(l => Object.fromEntries(l.split('\t').map((v, i) => [cols[i], v])) as Record<string, string>);

/** A row's title as the strict rule takes it: a film's name and year, an episode's show, season, episode and air date. */
function titleOf(r: Record<string, string>): FlowTitle {
  if (r.type === 'movie') return { type: 'movie', name: r.label, year: r.date.slice(0, 4) };
  const m = /^(.*) S(\d+)E(\d+)$/.exec(r.label);
  assert.ok(m, `${r.label} names an episode`);
  return { type: 'series', name: m[1], season: Number(m[2]), episode: Number(m[3]), aired: r.date };
}

test('the strict rule gives every row of the shared name-spellings table its answer', () => {
  assert.ok(rows.length >= 124, 'the table holds its rows');
  const wrong = rows.filter(r => (strictMatch(r.release, titleOf(r)).ok ? 'yes' : 'no') !== r.right)
    .map(r => `${r.language} ${r.form}: ${r.release} as ${r.label} (${r.right} wanted)`);
  assert.deepEqual(wrong, [], `${wrong.length} of ${rows.length} rows wrong`);
});

test('every name of the shared list has its spellings, as the checks\' copy gives them', () => {
  // tests/fixtures/name-spellings/spellings.json: the checks' copy is held to the same list, so the two give one answer
  const list = JSON.parse(fs.readFileSync(new URL('../fixtures/name-spellings/spellings.json', import.meta.url), 'utf8')) as
    { name: string; spellings: string[]; plain: string[]; otherScript?: boolean }[];
  const answer = (name: string) => JSON.stringify([spellings(name), plainSpellings(name), plain(name), hasOtherScript(name)]);
  const wrong = list.filter(n => answer(n.name) !== JSON.stringify([n.spellings, n.plain, n.spellings[0], Boolean(n.otherScript)]))
    .map(n => `${JSON.stringify(n.name)}: ${answer(n.name)}`);
  assert.deepEqual(wrong, []);
});

test('a mixed-script name is leftover-only unless the full name appears in the release', () => {
  assert.equal(isLeftoverOnly('제로 A.D.: 새로운 시대', 'A.D.2026.1080p.VOSTFR.CAM.x264-FS'), true);
  assert.equal(isLeftoverOnly('제로 A.D.: 새로운 시대', '제로.A.D.새로운.시대.2026.1080p.WEB-DL.H264-GRP'), false);
  assert.equal(isLeftoverOnly('카3: 새로운 도전', '3.2017.HDRip.XviD.AC3-EVO'), true);
  assert.equal(isLeftoverOnly('카3: 새로운 도전', '카3.새로운.도전.2017.1080p.BluRay.x264-GRP'), false);
  assert.equal(isLeftoverOnly('Aquaman: Το Χαμένο Βασίλειο', 'Aquaman.2023.1080p.WEB-DL.H264-GRP'), true);
  assert.equal(isLeftoverOnly('Aquaman: Το Χαμένο Βασίλειο', 'Aquaman.Το.Χαμένο.Βασίλειο.2023.1080p.WEB-DL.H264-GRP'), false);
  // Pure-Latin and Common-modifier names are never leftover-only
  assert.equal(isLeftoverOnly('Kuruluş Osman', 'KuruluAY.Osman.S06E30.1080p.WEB-DL'), false);
  assert.equal(isLeftoverOnly('Titleː Subtitle', 'Title.Subtitle.2024.1080p.WEB-DL'), false);
  assert.equal(isLeftoverOnly('Oʼzbek', 'Ozbek.2024.1080p.WEB-DL'), false);
});

test('a release that holds a title\'s spelt-out name but is a sequel is read by that spelling, and is still another title', () => {
  // the table's `another title` rows for Børning, Død snø, Min søsters børn and Åsa-Nisse: the spelt-out name (ø as oe,
  // å as aa) is what lets the rule read the name at all; the rest of the rule must still say no
  for (const [release, name, year] of [['Boerning.2.2016.NORWEGIAN.1080p.BluRay.x264', 'Børning', '2014'],
    ['Doed.Snoe.2.2014.NORWEGIAN.1080p.BluRay.x264', 'Død snø', '2009'],
    ['Min.Soesters.Boern.i.Sneen.2002.DANISH.720p.WEB-DL', 'Min søsters børn', '2001'],
    ['Aasa-Nisse.paa.semester.1953.SWEDISH.720p.WEB-DL', 'Åsa-Nisse', '1949']]) {
    assert.deepEqual(strictMatch(release, { type: 'movie', name, year }),
      { ok: false, why: `the name "${name}" is not followed by a year (${year} wanted)` }, release);
  }
});

test('a title whose name is in another script does not fit by its mis-decoded spelling', () => {
  // TMDB's other names may be Hebrew or Arabic: mis-decoded and made plain they are a letter or two (שטיסל as `oe`)
  const shtisel: FlowTitle = { type: 'series', name: 'Shtisel', otherNames: ['שטיסל'], season: 1, episode: 1, aired: '2013-06-30' };
  assert.equal(strictMatch('Oe.S01E01.1080p.WEB', shtisel).ok, false);
  assert.equal(strictMatch('Uuo.2019.1080p.WEB', { type: 'movie', name: 'Heart', otherNames: ['قلب'], year: '2019' }).ok, false);
});

test('a name whose characters decompose to upper-case letters reads as on main: Room № 9 is Room No 9', () => {
  assert.equal(strictMatch('Room.No.9.2020.1080p.WEB', { type: 'movie', name: 'Room № 9', year: '2020' }).ok, true);
});

test('a name seen in a real search and its mis-decodings', () => {
  assert.deepEqual(spellings('Kuruluş Osman'), ['kurulus osman', 'kuruluay osman', 'kurulua osman']);
});

test('a mis-decoded name is repaired before it is made plain', () => {
  assert.equal(spellings('KuruluÅŸ.Osman')[0], 'kurulus.osman'); // read as Windows-1252
  assert.equal(spellings('KuruluÅ\u009f')[0], 'kurulus'); // read as Latin-1
  assert.equal(spellings('AmÃ©lie')[0], 'amelie');
  assert.equal(spellings('â€™')[0], ''); // a curly apostrophe, gone as an apostrophe is
});

test('a name in its own letters stays as it is before it is made plain', () => {
  for (const [name, plain] of [['Amélie', 'amelie'], ['São Paulo', 'sao paulo'], ['Ølstykke', 'olstykke'], ['À la', 'a la']]) {
    assert.equal(spellings(name)[0], plain);
  }
});

test('special letters become plain ones', () => {
  assert.equal(spellings('Straße Ærø Łódź Kızıl Þór Œuvre İstanbul')[0], 'strasse aero lodz kizil thor oeuvre istanbul');
});

test('German letters are also spelt as German releases spell them', () => {
  assert.deepEqual(spellings('Einzelgänger').slice(0, 2), ['einzelganger', 'einzelgaenger']);
});

test('Danish and Norwegian letters are also spelt as their releases spell them', () => {
  // ø as oe and å as aa, beside the plain o and a, as German writes ä as ae
  assert.deepEqual(spellings('Bølgen').slice(0, 2), ['bolgen', 'boelgen']);
  assert.deepEqual(spellings('Små ulykker').slice(0, 2), ['sma ulykker', 'smaa ulykker']);
  assert.deepEqual(plainSpellings('Øen Åen Hänsel'), ['oen aen hansel', 'oen aen haensel', 'oeen aaen hansel']);
});

test('a name in other letters than Latin has no mis-decoded spelling', () => {
  for (const name of ['שטיסל', 'قلب', 'Ёлки', '東京物語', 'Αλέξης Ζορμπάς', 'Ёлки 2 (Yolki 2)']) {
    assert.deepEqual(spellings(name), [spellings(name)[0]], name);
  }
});

test('the Windows-1252 table is the code page\'s own', () => {
  // WHATWG's windows-1252 decoder reads the five undefined bytes as control characters, as CP1252 leaves them
  const decoder = new TextDecoder('windows-1252');
  for (let b = 0x80; b < 0xA0; b++) assert.equal(CP1252[b] ?? String.fromCodePoint(b), decoder.decode(new Uint8Array([b])), b.toString(16));
});
