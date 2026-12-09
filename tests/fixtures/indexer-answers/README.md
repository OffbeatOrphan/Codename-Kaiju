# Indexer search answers

Real name-search answers (`t=search&q=Girlfriends S04E04&cat=5000&extended=1`, HTTP 200, `text/xml;charset=UTF-8`), kept on 2026-11-24 by a proxy that recorded them. Links are the proxy's (`@@STANDIN@@/nzb/<base64url of the indexer's link>`); the indexer links hold `{KEY}` for the key, the account number (`i=`) is replaced by `{USER}`, and people's and the indexers' email addresses by `example.invalid` ones. Nothing else changed.

- `ninjacentral-search-girlfriends-s04e04.xml`: NinjaCentral, 7 items.
- `drunkenslug-search-girlfriends-s04e04.xml`: DrunkenSlug, 18 items.

`heavens-drunkenslug.xml` is another kind: DrunkenSlug's answer of 2026-12-01 to `q=Battle Through the Heavens` (total 742), trimmed to 25 of its 100 hits, the film's 15 and 10 others. Its links are the indexer's own, with `{USER}` and `{KEY}` in them too. `tests/unit/yearless-anime-film.test.ts` reads it.

The two of Girlfriends share uploads under different guids and links: `…squalor` at the same size, and `Girlfriends.S04E04.720p.HDTV.x264-REGRET`, which DrunkenSlug holds twice (0.11 % and 1.5 % from NinjaCentral's size). `tests/unit/releases.test.ts` serves them from two fake indexers: what Kaiju Search merges into one Release.

A test's indexer search is answered with them (a search answer, whatever it holds), and the Release rule's table (`tests/fixtures/release-rule/`) takes its pairs from them.
