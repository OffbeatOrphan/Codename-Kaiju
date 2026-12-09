// The Indexers page's "Used today" is what the indexer itself reports in a search reply, Newznab's
// <newznab:apilimits>. Indexers spell its names in different cases and leave out the limits they don't have; a reply
// without it reports nothing. Checked through the search reply reader the searchers use.
// Run: npm run test:unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNewznabXmlWithMeta } from '../../src/parsers/newznabClient.ts';

const reply = (limits: string) =>
  `<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>${limits}<newznab:response total="0" offset="0"/></channel></rss>`;

test('a reply with every count and limit reports them', async () => {
  const { apiLimits } = await parseNewznabXmlWithMeta(reply('<newznab:apilimits apiCurrent="16" apiMax="100" grabCurrent="3" grabMax="25"/>'));
  assert.deepEqual(apiLimits, { searches: 16, searchesMax: 100, downloads: 3, downloadsMax: 25 });
});

test('lower-case names and missing limits: the counts alone (DrunkenSlug reports no maximum)', async () => {
  const { apiLimits } = await parseNewznabXmlWithMeta(reply('<newznab:apilimits apicurrent="16" grabcurrent="8"/>'));
  assert.deepEqual(apiLimits, { searches: 16, searchesMax: undefined, downloads: 8, downloadsMax: undefined });
});

test('a reply without apilimits, or with nothing readable in it, reports nothing', async () => {
  assert.equal((await parseNewznabXmlWithMeta(reply(''))).apiLimits, undefined);
  assert.equal((await parseNewznabXmlWithMeta(reply('<newznab:apilimits apiCurrent="n/a"/>'))).apiLimits, undefined);
});
