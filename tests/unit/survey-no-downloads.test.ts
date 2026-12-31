// While the Survey is on no NZB is downloaded, whoever asks: the door refuses it before the indexer is asked. Nobody is at
// fault for it: no Source is dead, no indexer rests, and nothing counts for the day. Searches go on.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/survey-no-downloads.test.ts
import './own-config.ts';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { configData } from '../../src/config/index.ts';
import { cooldown } from '../../src/indexers/cooldown.ts';
import { askThroughDoor, fetchThroughDoor, IndexerNotAskedError, surveyBegan, type RequestKind } from '../../src/indexers/door.ts';
import { line } from '../../src/indexers/line.ts';
import { dayCounts } from '../../src/indexers/dayCounts.ts';
import { backupsOf, offerBackups } from '../../src/play/backupAsk.ts';
import { grabRelease } from '../../src/play/releaseGrab.ts';
import { recall } from '../../src/play/sourceMemory.ts';
import { isSourceFailure } from '../../src/backends/types.ts';
import { savedAsLocal } from './local-indexers.ts';

const asked: string[] = [];
const held: (() => void)[] = [];
let holding = false;
const server = http.createServer((req, res) => {
  asked.push(req.url!);
  const answer = () => res.end('<rss><channel></channel></rss>');
  if (holding) held.push(answer); else answer();
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(() => { configData.survey = false; server.closeAllConnections(); server.close(); });
savedAsLocal('Only');
beforeEach(() => { asked.length = 0; configData.survey = false; });

const door = (kind: RequestKind, indexer: string | undefined = 'Only') => ({ indexer, kind, for: { what: 'press' as const }, local: true, timeoutMs: 5000 });
const refusal = (e: unknown) => e instanceof IndexerNotAskedError && /Survey is on/.test(e.message);
/** With one download a day allowed, one that counted would have used it up. */
const countsNone = () => assert.equal(dayCounts.full('Only', 'grab'), undefined);
const limits = (rateLimits: object) => { configData.indexers.find(i => i.name === 'Only')!.rateLimits = rateLimits; };

test('a download is refused, with a saved indexer or none, and a search goes', async () => {
  configData.survey = true;
  await assert.rejects(fetchThroughDoor(`${base}/a.nzb`, door('grab')), refusal);
  await assert.rejects(fetchThroughDoor(`${base}/a.nzb`, { ...door('grab'), indexer: undefined }), refusal);
  assert.deepEqual(asked, []);
  await askThroughDoor(`${base}/api`, { ...door('search'), params: { t: 'search' } });
  assert.equal(asked.length, 1);
});

test('a refused Release is not dead, and its indexer does not rest', async () => {
  configData.survey = true;
  limits({ grabsPerDay: 1 });
  const source = { nzbUrl: `${base}/kept.nzb`, title: 'Quokkazilla.2026.1080p.WEB-DL-GRP', indexerName: 'Only' };
  await assert.rejects(grabRelease(source), e => !isSourceFailure(e) && /Survey is on/.test((e as Error).message));
  assert.equal(recall(source, undefined).dead, undefined);
  assert.equal(cooldown.standing('Only').is, 'open');
  countsNone();
  assert.deepEqual(asked, []);
});

test('a download that waits in the line leaves it as the Survey goes on, not counted', async () => {
  limits({ maxConcurrent: 1, grabsPerDay: 1 });
  holding = true;
  const first = askThroughDoor(`${base}/api`, { ...door('search'), params: { t: 'search' } });
  while (held.length === 0) await new Promise(r => setImmediate(r));
  const waits = assert.rejects(fetchThroughDoor(`${base}/late.nzb`, door('grab')), refusal);
  while (line.waitingFor('Only') === 0) await new Promise(r => setImmediate(r));
  configData.survey = true;
  surveyBegan();
  await waits;
  assert.equal(line.waitingFor('Only'), 0);
  countsNone();
  holding = false;
  held.shift()!();
  await first;
  assert.equal(asked.length, 1);
});

test('a hunt whose downloads are refused does not ask the backups for it', async () => {
  let backups = 0;
  offerBackups('its-showing', async () => { backups++; return { candidates: [] }; });
  const ask = backupsOf('its-showing')!;
  configData.survey = true;
  assert.deepEqual(await ask(), { candidates: [] });
  assert.equal(backups, 0);
  configData.survey = false;
  await ask();
  assert.equal(backups, 1);
});
