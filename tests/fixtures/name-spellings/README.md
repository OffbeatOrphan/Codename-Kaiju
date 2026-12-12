# The name-spellings table

`table.tsv`: release names whose title's name is written in other letters than the title's own, each with the title
it is matched against and whether it is that title. A title rule that decides such a match, such as Codename: Kaiju's strict rule (`src/parsers/searchFlow.ts`), can be
tested on it.

Tab-separated, one header line, then one row per release and title:

| Column | What it holds |
|---|---|
| `language` | The language of the title's name. |
| `form` | How the release writes the name: `clean` (in the title's own letters), `accented` (with them, where the label has plain letters), `plain` (plain letters: ş as s, ß as ss, ø as o), `german` (ä as ae), `spelt out` (ø as oe, å as aa, as Danish and Norwegian releases write them), `garbled` (its UTF-8 read as Windows-1252: `KuruluÅŸ`), `garbled as Latin-1`, either `, accents dropped` (`KuruluAY`) or `, label plain` (the release garbled, the label in plain letters), or `another title` (a really different title, so `right` is `no`). |
| `release` | The release name. |
| `type` | `movie` or `series`. |
| `label` | The title as it is searched for: a film's name, or a show's name and `S01E02`. |
| `date` | A film's release date, or an episode's air date (YYYY-MM-DD). |
| `right` | `yes`: the strict rule passes it; `no`: it fails it. |

Where the rows come from: the first Turkish ones are a real release (`KuruluAY.Osman.S06E30...`, the show's native
name with its UTF-8 read as Windows-1252 and its accents then dropped) and that name written each other way. The rest are real titles in Turkish, German, French, Spanish, Polish, Czech,
Icelandic, Norwegian, Danish, Swedish, Romanian and romanised Japanese and Russian, with release names made in the same way: the garbled ones by
reading the name's UTF-8 as Windows-1252 (a browser's: its five undefined bytes as control characters) or Latin-1,
the accents then dropped by Unicode's decomposition. A stripped garble that holds a space (`Bølgen` as `BA lgen`) is no spelling of the name, since it cuts a word in two: its rows are `no`. Latin-1 rows hold control characters (0x80-0x9F) as they
are.

New rows go at the end.

`spellings.json`: names, each with the spellings `src/parsers/nameFold.ts` gives it, `spellings` and
`plain` (`plainSpellings`); its test reads it. One JSON object per line; a lone surrogate is written as
`\ud800`.
