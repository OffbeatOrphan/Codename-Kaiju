// Names are searched in Latin letters only: the one guard
// every name query passes through on its way to an indexer (`UsenetSearcher.search`, `t=search&q=`). A query with a
// letter outside Latin script, once accents are off, never leaves; it is dropped with one step line naming it. A Latin
// query, accents and all, goes out as before.
// Run: npm run test:unit
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { UsenetSearcher } from '../../src/parsers/usenetSearcher.ts';
import { parseStepLine } from '../../src/utils/stepTiming.ts';
import { captureLogs } from './capture-logs.ts';

const asked: string[] = [];
const EMPTY = '<?xml version="1.0"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="0"/></channel></rss>';
const server = http.createServer((req, res) => {
  asked.push(new URL(req.url ?? '', 'http://x').searchParams.get('q') ?? '');
  res.writeHead(200, { 'Content-Type': 'application/xml' });
  res.end(EMPTY);
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
after(() => server.close());
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
const searcher = () => new UsenetSearcher({ name: 'Guarded', url, apiKey: 'synthetic-key', enabled: true } as any);

test('a name query with a letter outside Latin script never leaves for the indexer, and one step line names it', async () => {
  for (const query of ['주간 합창 E02', 'Мой ёжик S01E02', 'Άλφα Ομάδα S01', '葬送のフリーレン 05', 'Frieren 葬送 05']) {
    asked.length = 0;
    let results: unknown[] = [];
    const lines = await captureLogs(async () => { results = await searcher().search(query, '5000'); });
    assert.deepEqual([results, asked], [[], []], `${query} is not sent`);
    const steps = lines.split("\n").map(parseStepLine).filter(Boolean) as Record<string, unknown>[];
    assert.deepEqual(steps.filter(s => s.step === 'search').map(s => [s.source, s.never_asked]), [['Guarded', query]], JSON.stringify(steps));
  }
});

test('a name query in Latin letters, accents and all, leaves as before', async () => {
  for (const query of ['Papírový dům S01E02', 'Sōsō no Furīren 05', 'Amelie 2001']) {
    asked.length = 0;
    await captureLogs(() => searcher().search(query, '5000'));
    assert.deepEqual(asked, [query]);
  }
});
