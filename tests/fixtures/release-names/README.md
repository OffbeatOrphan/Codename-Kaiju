# The release-name table

`table.tsv`: real release names, each with the title it is matched against and the answers the name rules give it. Search Flow's strict rule (`src/parsers/searchFlow.ts`, `tests/unit/search-flow.test.ts`) is tested on it, so they cannot drift: a change that changes an answer here changes the rule.

Tab-separated, one header line, then one row per release and title:

| Column | What it holds |
|---|---|
| `release` | The release name as the indexer sent it. |
| `type` | `movie` or `series`. |
| `label` | The title as it is searched for: a film's name, or a show's name and `S01E02`. |
| `date` | A film's release date, or an episode's air date (YYYY-MM-DD). |
| `other` | The title's other names (TMDB's), `\|`-separated; empty when none is needed. |
| `right` | `yes` when the release really is that title, `no` when it is another (judged by hand from the name). |
| `strict` | The strict rule's answer: `pass`, or its why, word for word. |
| `loose` | The loose rule's answer (Codename: Kaiju's inherited `isTextSearchMatch`): `keep` or `drop`. |

A row with `right` `yes`, `strict` not `pass` and `loose` `keep` is an obscure real release: Search Flow keeps it as a maybe, never drops it.

Where the names come from, all taken on 2026-11-24, holding no key or login:
- The first 38 rows: the names of the right-title tests, with the titles those tests match them against.
- The next 19: the release names of `film-tags.tsv` in the same folder not already above, with their film.
- The last 10: names from recorded indexer answers, of right films the strict rule does not pass (a German title around the name, `CE`, `SD`, `Remuxed`, `AKA`, a year after the video tags) and of wrong films that contain the name (a sequel, a film of the same name from another year).

Added later, at the end: five rows from the indexers' answers for Tom & Jerry Kids Show S04E29 of 2026-12-18: a season pack whose `&` was dropped (`Tom..Jerry`), as that show and as another one (Tom & Jerry), and the episode inside files of three episodes.

Then, for 0.9.0, two rows for a release that writes its episode with no E (`The.Wire.S0407`), as that episode and as the next one.

New rows go at the end. A maybe that played the right title adds its release here with the word it offers.
