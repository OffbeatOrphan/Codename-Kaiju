// The list deadline: Kaiju Search answers as soon as any one search of an indexer holds a
// sure Source (Search Flow's sure), without waiting for a slower one; the slower ones' Sources come later
// (`late`), merged into their Releases. When no answer so far holds a sure Source it waits for every indexer, each
// bounded by its own timeout. Here NinjaCentral answers fast, DrunkenSlug slower.
// The fakes answer with real answers of both (tests/fixtures/indexer-answers/).
// Run: npm run test:unit
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { kaijuSearch, LATE_LOOKS_MS, type SearchContext } from '../../src/addon/searchOrchestrator.ts';
import { listRuleOf } from './list-rule-of.ts';
import { ANSWERS, item, rss, quiet, plainSettings, oneIndexerByIdAndName, twoIndexers } from './fake-indexers.ts';

beforeEach(plainSettings);

const girlfriends: SearchContext = { type: 'series', imdbId: 'tt0247102', title: 'Girlfriends', year: '2000', season: 4, episode: 4, isAnime: false };
const SQUALOR = 'Girlfriends.S04E04.You.Aint.Gotta.Go.Home.But.You.Know.the.Rest.WEB-DL.DDP2.0.H.264-squalor';
const REGRET = 'Girlfriends.S04E04.720p.HDTV.x264-REGRET';
const SLOW_MS = 1500;
const ninja = () => fs.readFileSync(`${ANSWERS}/ninjacentral-search-girlfriends-s04e04.xml`, 'utf8');
const slug = () => fs.readFileSync(`${ANSWERS}/drunkenslug-search-girlfriends-s04e04.xml`, 'utf8');

/** A Release as the test reads it: its name, and each Source's indexer and size. */
const shown = (r: { title: string; sources: { indexerName: string; size: number }[] }) =>
  `${r.title} ${r.sources.map(s => `${s.indexerName}:${s.size}`).join(' ')}`;

test('NinjaCentral answers fast with a sure Source: the search answers at its time, and DrunkenSlug\'s Sources come later, merged into their Releases', async () => {
  // DrunkenSlug is held until released, so "answered at NinjaCentral's time" is an order, not a time.
  const drunkenSlug = await twoIndexers(ninja(), slug(), Infinity);
  const answer = await quiet(() => kaijuSearch(girlfriends, listRuleOf(girlfriends)));

  assert.equal(drunkenSlug.answered(), false, 'answered at NinjaCentral\'s time: DrunkenSlug had not answered yet');
  assert.ok(answer.indexer.length > 0);
  assert.deepEqual([...new Set(answer.indexer.flatMap(r => r.sources.map((s: { indexerName: string }) => s.indexerName)))], ['NinjaCentral']);
  assert.ok(answer.late, 'the slower indexer\'s answer is still to come');
  assert.deepEqual(answer.notWaitedFor, ['DrunkenSlug'], 'the list went out without DrunkenSlug');

  drunkenSlug.release();
  const late = await quiet(() => answer.late!);
  assert.ok(drunkenSlug.answered(), 'the late answer holds DrunkenSlug\'s');
  const mine = late.indexer.filter(r => r.title === SQUALOR || r.title === REGRET).map(shown);
  assert.deepEqual(mine.sort(), [
    `${SQUALOR} NinjaCentral:193428257 DrunkenSlug:193428257`,
    `${REGRET} DrunkenSlug:600661974`,
    `${REGRET} NinjaCentral:609810415 DrunkenSlug:610490962`,
  ].sort(), 'a late Source joins its Release; an upload only DrunkenSlug has is a Release of its own');
  // The Releases already listed keep their place: the late list starts with them, in their order.
  assert.deepEqual(late.indexer.slice(0, answer.indexer.length).map(r => r.title), answer.indexer.map(r => r.title));
});

test('an indexer\'s search by ID finds a sure Source while its search by name is still out: the search answers at once, and what its name finds comes later', async () => {
  const GB = 1_000_000_000;
  const ctx: SearchContext = { type: 'movie', imdbId: 'tt0133093', title: 'The Matrix', year: '1999', isAnime: false };
  const BY_ID = 'The.Matrix.1999.1080p.BluRay.x264-AAA', BY_NAME = 'The.Matrix.1999.2160p.BluRay.x265-BBB';
  const one = await oneIndexerByIdAndName(rss([item(BY_ID, 'id-1', 8 * GB)]), rss([item(BY_NAME, 'name-1', 20 * GB)]));
  const answer = await quiet(() => kaijuSearch(ctx, listRuleOf(ctx)));

  assert.equal(one.answered(), false, 'its search by name had not answered');
  assert.deepEqual(answer.indexer.map(r => r.title), [BY_ID]);
  assert.equal(answer.notWaitedFor, undefined, 'the list holds a Source of it');

  one.release();
  const late = await quiet(() => answer.late!);
  assert.deepEqual(late.indexer.map(r => r.title), [BY_ID, BY_NAME], 'the Release already listed keeps its place');
  assert.deepEqual(await Promise.all(answer.looks!), LATE_LOOKS_MS.map(() => undefined), 'every search was in by the first look: nothing to look at');
});

test('a search still out after the list: the Head start\'s looks hold what had come by then', async () => {
  const GB = 1_000_000_000;
  const ctx: SearchContext = { type: 'movie', imdbId: 'tt0133093', title: 'The Matrix', year: '1999', isAnime: false };
  const BY_ID = 'The.Matrix.1999.1080p.BluRay.x264-AAA', BY_NAME = 'The.Matrix.1999.2160p.BluRay.x265-BBB';
  const one = await oneIndexerByIdAndName(rss([item(BY_ID, 'id-1', 8 * GB)]), rss([item(BY_NAME, 'name-1', 20 * GB)]));
  const answer = await quiet(() => kaijuSearch(ctx, listRuleOf(ctx)));
  const [first] = await Promise.all([answer.looks![0]]);
  assert.deepEqual(first!.map(r => r.title), [BY_ID], 'its search by name was still out');
  one.release();
  await quiet(() => answer.late!);
});

test('NinjaCentral answers fast with only a maybe: the search waits for DrunkenSlug and answers with both', async () => {
  const GB = 1_000_000_000;
  const MAYBE = 'Girlfriends.Uncut.S04E04.720p.HDTV.x264-AAA'; // the loose rule keeps it, the strict one does not
  const drunkenSlug = await twoIndexers(rss([item(MAYBE, 'nc-1', 2 * GB)]), slug(), SLOW_MS);
  const answer = await quiet(() => kaijuSearch(girlfriends, listRuleOf(girlfriends)));

  assert.ok(drunkenSlug.answered(), 'waited for DrunkenSlug: it had answered when the search did');
  assert.equal(answer.notWaitedFor, undefined);
  assert.ok(answer.indexer.some(r => r.title === MAYBE), 'NinjaCentral\'s maybe is listed');
  assert.ok(answer.indexer.some(r => r.title === SQUALOR), 'and DrunkenSlug\'s Sources');
});
