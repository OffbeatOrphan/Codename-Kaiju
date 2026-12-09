// The shared grab step: Unscramble runs on the health-check
// providers after the grab, logs one line per prepare with the time taken,
// never throws for the Source, and uses the settings as they are.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { configData } from '../../src/config/index.ts';
import { cacheNzbContent } from '../../src/health/nzbContentCache.ts';
import { grabSourceNzb } from '../../src/backends/sourceNzb.ts';
import { scrambledRarSet, startFakeNntp, rar4FirstArticle } from '../integration/parity/fake-nntp.mjs';
import { isSourceFailure } from '../../src/backends/types.ts';
import { captureLogs } from './capture-logs.ts';
import { sevenZipSet } from './health-nzb.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';

const servers: Array<{ close(): Promise<void> }> = [];
const savedHealthChecks = configData.healthChecks;
after(async () => {
  configData.healthChecks = savedHealthChecks;
  for (const s of servers) await s.close();
});

/** Point the health-check providers at the given list (the settings as the step reads them). */
const useProviders = (providers: unknown[]) => { configData.healthChecks = { ...savedHealthChecks, providers } as typeof savedHealthChecks; };

let n = 0;
/** A Source whose NZB is already in the health-check cache (no indexer call). */
function cachedSource(nzb: string) {
  const nzbUrl = `http://indexer.invalid/nzb/${++n}`;
  cacheNzbContent(nzbUrl, nzb);
  return { nzbUrl, title: `Step Test ${n}`, indexerName: 'Parity' };
}

/** The step lines among the captured logs, parsed. */
const stepRecs = (logs: string) => logs.split('\n').map(l => parseStepLine(l)).filter((r): r is NonNullable<typeof r> => r !== null);

test('a Scrambled RAR set is Unscrambled on the health-check providers and logged with parts and ms', async () => {
  const set = scrambledRarSet({ base: 'step', parts: 5 });
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  useProviders([news.provider()]);
  let nzb = '';
  const logs = await captureLogs(async () => { ({ nzb } = await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 60000 })); });
  assert.notEqual(nzb, set.nzb, 'the uploaded NZB should be the Unscrambled one');
  assert.ok(nzb.includes('&quot;step.part01.rar&quot;') && nzb.includes('&quot;step.part05.rar&quot;'));
  assert.match(logs, /Unscrambled RAR set: 5 parts .*\(\d+ ms\)/);
});

test('when Unscramble cannot finish, the original goes up and the reason and ms are logged', async () => {
  const set = scrambledRarSet({ base: 'steprar4', parts: 5, firstArticle: () => rar4FirstArticle() });
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  useProviders([news.provider()]);
  let nzb = '';
  const logs = await captureLogs(async () => { ({ nzb } = await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 60000 })); });
  assert.equal(nzb, set.nzb, 'the original NZB should be uploaded unchanged');
  assert.match(logs, /Unscramble skipped \(not-rar5, 5 parts, \d+ ms\)/);
});

test('a part\'s first article missing: nothing goes up, a Source failure (dead), the step line says missing-article', async () => {
  // The set can never be put in order, and AltMount refuses its original as it does every
  // Scrambled RAR set, a refusal that marked it dead anyway after a wasted import.
  const set = scrambledRarSet({ base: 'stepmissing', parts: 5 });
  set.articles.delete(set.parts[0].firstId);
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  useProviders([news.provider()]);
  let thrown: unknown;
  const logs = await captureLogs(async () => {
    try { await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 60000 }); } catch (err) { thrown = err; }
  });
  assert.ok(thrown instanceof Error, 'the grab step throws: there is no NZB to upload');
  assert.equal(isSourceFailure(thrown), true, 'a Source failure: the Source is marked dead');
  assert.match(thrown.message, /missing-article.*not uploaded/);
  assert.deepEqual(stepRecs(logs).filter(r => r.step === 'unscramble').map(r => r.result), ['missing-article'], 'one Unscramble, no retry');
  assert.doesNotMatch(logs, /uploading the original NZB/);
});

/**
 * Run the grab step on the set's NZB with `news` as the only provider, the dev switch on unless `dev` is false (a
 * diagnostic field is written only with it on): what it threw, and its unscramble step lines.
 */
async function grabOf(set: { nzb: string }, news: { provider(): unknown }, { dev = true } = {}) {
  useProviders([news.provider()]);
  const savedDev = configData.devDiagnostics;
  configData.devDiagnostics = dev;
  let thrown: unknown;
  try {
    const logs = await captureLogs(async () => {
      try { await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 60000 }); } catch (err) { thrown = err; }
    });
    return { thrown, unscrambles: stepRecs(logs).filter(r => r.step === 'unscramble') };
  } finally {
    configData.devDiagnostics = savedDev;
  }
}

test('the unscramble step line names the read that failed: the part and the news server\'s answer', async () => {
  const set = scrambledRarSet({ base: 'stepwhy', parts: 5 });
  set.articles.delete(set.parts[2].firstId);
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  const { unscrambles } = await grabOf(set, news);
  assert.deepEqual(unscrambles.map(r => [r.result, r.why]), [['missing-article', `${set.parts[2].name}: Fake News: 430 no such article`]]);
  // With the dev switch off the line is a release's: no why.
  const { unscrambles: release } = await grabOf(set, news, { dev: false });
  assert.deepEqual(release.map(r => [r.result, 'why' in r]), [['missing-article', false]]);
});

test('only a 430 is a missing article: another answer is a read-error, retried once, not a Source failure', async () => {
  // RFC 3977: 430 is "no article with that message-id"; '403 internal fault' says the read failed, not the article.
  const set = scrambledRarSet({ base: 'step403', parts: 5 });
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  news.body(set.parts[1].firstId, '403 internal fault');
  const { thrown, unscrambles } = await grabOf(set, news);
  assert.ok(thrown instanceof Error && !isSourceFailure(thrown), 'a plain error: nothing is uploaded and the Source is kept');
  assert.deepEqual(unscrambles.map(r => [r.result, r.why]), [
    ['read-error', `${set.parts[1].name}: Fake News: 403 internal fault`],
    ['read-error', `${set.parts[1].name}: Fake News: 403 internal fault`],
  ]);
});

test('a first article with no data is missing-article: nothing goes up, a Source failure', async () => {
  // 222 and an empty body (AltMount's "First segment has no data"): it cannot give its volume's header.
  const set = scrambledRarSet({ base: 'stepnodata', parts: 5 });
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  news.body(set.parts[3].firstId, 'no data');
  const { thrown, unscrambles } = await grabOf(set, news);
  assert.equal(isSourceFailure(thrown), true, 'a Source failure: the set is dead');
  assert.deepEqual(unscrambles.map(r => [r.result, r.why]), [['missing-article', `${set.parts[3].name}: Fake News: no data`]]);
});

test('a missing first article is named so when another part\'s read failed first, and is not retried', async () => {
  // The first part's connection is dropped (a read-error) before the missing article is read: the read goes on and
  // the result is the fact, missing-article, with no retry.
  const set = scrambledRarSet({ base: 'stepboth', parts: 6 });
  set.articles.delete(set.parts[4].firstId);
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  news.drop(set.parts[0].firstId);
  const { thrown, unscrambles } = await grabOf(set, news);
  assert.equal(isSourceFailure(thrown), true, 'a Source failure: the set is dead');
  assert.deepEqual(unscrambles.map(r => [r.result, r.why]), [['missing-article', `${set.parts[4].name}: Fake News: 430 no such article`]]);
});

test('without a health-check provider, the original goes up and no-provider is logged', async () => {
  const set = scrambledRarSet({ base: 'stepnoprov', parts: 3 });
  useProviders([]);
  let nzb = '';
  const logs = await captureLogs(async () => { ({ nzb } = await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 60000 })); });
  assert.equal(nzb, set.nzb);
  assert.match(logs, /Unscramble skipped \(no-provider, 3 parts, \d+ ms\)/);
});

test('Unscramble takes at most min(15 s, the budget) and what it used comes out of the budget', async () => {
  const set = scrambledRarSet({ base: 'stepslow', parts: 8 });
  const news = await startFakeNntp({ articles: set.articles, delayMs: 5000 });
  servers.push(news);
  useProviders([news.provider()]);
  const started = Date.now();
  let result = { nzb: '', remainingMs: 0 };
  const logs = await captureLogs(async () => { result = await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 1000 }); });
  const took = Date.now() - started;
  assert.equal(result.nzb, set.nzb, 'the original NZB should be uploaded unchanged');
  assert.ok(took < 4000, `should stop at the 1 s budget, not wait out the 5 s server delay; took ${took} ms`);
  assert.ok(result.remainingMs >= 1 && result.remainingMs < 1000, `remaining budget ${result.remainingMs}`);
  assert.match(logs, /Unscramble skipped \(timeout, 8 parts, \d+ ms\)/);
});

test('a plain Source is not logged as skipped', async () => {
  const nzb = `<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file subject="&quot;Plain.2026.mkv&quot; yEnc (1/1)"><segments><segment bytes="1" number="1">p@fake</segment></segments></file></nzb>`;
  useProviders([]);
  let out = '';
  const logs = await captureLogs(async () => { ({ nzb: out } = await grabSourceNzb(cachedSource(nzb))); });
  assert.equal(out, nzb);
  assert.doesNotMatch(logs, /Unscrambl/);
});

// Step timing: the grab and Unscramble each log one step line per prepare (stepRecs, above).

test('the grab logs one nzb_fetch line and Unscramble one unscramble line with its answer', async () => {
  const set = scrambledRarSet({ base: 'steptime', parts: 5 });
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  useProviders([news.provider()]);
  const logs = await captureLogs(async () => { await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 60000 }); });
  const recs = stepRecs(logs);
  assert.deepEqual(recs.map(r => r.step), ['nzb_fetch', 'unscramble']);
  assert.equal(recs[0].source, 'Parity');
  assert.match(recs[0].title, /^Step Test \d+$/);
  assert.equal(recs[1].result, 'unscrambled');
  assert.equal(recs[1].parts, 5);
  assert.equal(typeof recs[1].ms, 'number');
});

test('a plain NZB logs unscramble with the not-scrambled answer; a skip logs its reason', async () => {
  const plain = `<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file subject="&quot;Plain.2026.mkv&quot; yEnc (1/1)"><segments><segment bytes="1" number="1">p@fake</segment></segments></file></nzb>`;
  useProviders([]);
  let logs = await captureLogs(async () => { await grabSourceNzb(cachedSource(plain)); });
  assert.deepEqual(stepRecs(logs).filter(r => r.step === 'unscramble').map(r => r.result), ['not-scrambled']);
  const set = scrambledRarSet({ base: 'steptimenoprov', parts: 3 });
  logs = await captureLogs(async () => { await grabSourceNzb(cachedSource(set.nzb)); });
  assert.deepEqual(stepRecs(logs).filter(r => r.step === 'unscramble').map(r => r.result), ['no-provider']);
});

test('a 7z set goes up as it is, its step line says not-scrambled, and no article is read', async () => {
  const set = sevenZipSet();
  const news = await startFakeNntp({ articles: set.articles });
  servers.push(news);
  useProviders([news.provider()]);
  let nzb = '';
  const logs = await captureLogs(async () => { ({ nzb } = await grabSourceNzb(cachedSource(set.nzb), { budgetMs: 60000 })); });
  assert.equal(nzb, set.nzb, 'the original NZB should be uploaded unchanged');
  assert.deepEqual(stepRecs(logs).filter(r => r.step === 'unscramble').map(r => [r.result, r.parts]), [['not-scrambled', 0]]);
  assert.equal(news.state.reads.length, 0, 'no first article should be read');
  assert.doesNotMatch(logs, /Unscramble skipped/);
});
