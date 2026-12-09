// The Play-time check of a Scrambled RAR set reads no part's first article but the one its header read takes:
// reading them all cost every such set's check up to its 15 s. Unscramble, in the prepare,
// reads every part's first article to put the set in order, and refuses the set when one is missing. Through
// checkSource, the check the Walk and a clicked list entry call, and grabSourceNzb, the prepare's grab step after it, on
// a set captured from a real release (tests/fixtures/nzbs/scrambled-set-framestor.nzb, 139 parts .10 to
// .148).
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { configData } from '../../src/config/index.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { checkSource } from '../../src/play/playTimeCheck.ts';
import { grabSourceNzb } from '../../src/backends/sourceNzb.ts';
import { isSourceFailure } from '../../src/backends/types.ts';
import { capturedScrambledSet, startFakeNntp } from '../integration/parity/fake-nntp.mjs';
import { captureLogs } from './capture-logs.ts';

const FIXTURE = readFileSync(new URL('../fixtures/nzbs/scrambled-set-framestor.nzb', import.meta.url), 'utf8');
const servers: Array<{ close(): Promise<void> }> = [];
const savedHealthChecks = configData.healthChecks;
after(async () => {
  configData.healthChecks = savedHealthChecks;
  for (const s of servers) await s.close();
});

type Part = { name: string; firstId: string };
let n = 0;
/** The captured set under a fresh tag, its NZB cached under a fresh URL, a fake news server holding every article as
 *  the only health-check provider. */
async function capturedSource() {
  const tag = `unit${++n}`;
  const set = capturedScrambledSet(FIXTURE, { tag });
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  configData.healthChecks = { ...savedHealthChecks, providers: [news.provider()] } as typeof savedHealthChecks;
  const nzbUrl = `http://indexer.invalid/scrambled/${tag}.nzb`;
  cacheNzbContent(nzbUrl, set.nzb);
  const nameOf = new Map<string, string>(set.parts.map((p: Part) => [p.firstId, p.name]));
  /** The part names whose first article was read (BODY) since `from` asks, in order. */
  const firstReads = (from = 0) => (news.state.reads as string[]).slice(from).filter(id => nameOf.has(id)).map(id => nameOf.get(id)!);
  const part = (suffix: string) => set.parts.find((p: Part) => p.name.endsWith(suffix)) as Part;
  return { set, news, source: { nzbUrl, title: `Scrambled ${tag}`, indexerName: 'Parity' }, firstReads, part };
}

test('the check reads no part\'s first article but its header\'s, and the prepare reads each other one once', async () => {
  const { set, news, source, firstReads, part } = await capturedSource();
  let result: Awaited<ReturnType<typeof checkSource>> | undefined;
  await captureLogs(async () => { result = await checkSource(source); });
  assert.equal(result?.status, 'verified_stored', result?.message);
  assert.deepEqual(firstReads(), [part('.10').name], 'the check reads one first article: the one its header read takes');
  const before = news.state.reads.length;
  let nzb = '';
  await captureLogs(async () => { ({ nzb } = await grabSourceNzb(source, { budgetMs: 60000 })); });
  const byPrepare = firstReads(before);
  assert.equal(byPrepare.length, set.parts.length - 1, 'Unscramble reads every other part\'s first article');
  assert.equal(new Set(byPrepare).size, byPrepare.length, 'each once');
  assert.ok(!byPrepare.includes(part('.10').name), 'and not the one the check read');
  assert.notEqual(nzb, set.nzb, 'the set goes up Unscrambled');
  assert.ok(nzb.includes('83c110c85b7a10dbe552390d02f8a068.part001.rar'), 'its parts renamed in real volume order');
});

test('a part whose first article answers STAT but not BODY passes the check, and the prepare refuses the set', async () => {
  const { news, source, part } = await capturedSource();
  news.body(part('.19').firstId, '430 no such article');
  let result: Awaited<ReturnType<typeof checkSource>> | undefined;
  await captureLogs(async () => { result = await checkSource(source); });
  assert.equal(result?.status, 'verified_stored', result?.message);
  let failure: unknown;
  await captureLogs(async () => { await grabSourceNzb(source, { budgetMs: 60000 }).catch(err => { failure = err; }); });
  assert.ok(isSourceFailure(failure), `a Source failure, the set dead: ${String(failure)}`);
  assert.match(String((failure as Error).message), /missing-article\): not uploaded/);
});
