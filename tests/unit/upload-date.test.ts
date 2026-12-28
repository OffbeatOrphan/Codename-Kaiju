// Upload date parsing and deterministic oldest-valid merging across indexers and late Sources.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/upload-date.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePostedAt, oldestPostedAt, oldestPubDate, releasePostedAt } from '../../src/utils/uploadDate.ts';
import { mergeFound, mergeReleases } from '../../src/addon/kaijuSearch.ts';
import { deduplicateByUrl } from '../../src/addon/dedup.ts';
import { mergeLate } from '../../src/play/lateSources.ts';
import type { RegenerationCandidate } from '../../src/play/types.ts';

const OLD_RFC = 'Mon, 01 Jan 2024 00:00:00 +0000';
const OLD_ISO = '2024-01-01T00:00:00Z';
const OLD_MS = Date.UTC(2024, 0, 1, 0, 0, 0);
const NEW_RFC = 'Thu, 01 Jan 2026 00:00:00 GMT';
const NEW_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

test('parsePostedAt parses RFC-822 and ISO-8601 dates, preserves epoch zero, and drops missing or broken strings', () => {
  assert.equal(parsePostedAt(OLD_RFC), OLD_MS);
  assert.equal(parsePostedAt(OLD_ISO), OLD_MS);
  assert.equal(parsePostedAt('Thu, 01 Jan 1970 00:00:00 GMT'), 0);
  assert.equal(parsePostedAt(undefined), undefined);
  assert.equal(parsePostedAt(''), undefined);
  assert.equal(parsePostedAt('   '), undefined);
  assert.equal(parsePostedAt('not-a-date'), undefined);
});

test('oldestPostedAt and oldestPubDate pick the oldest valid date regardless of argument order', () => {
  assert.equal(oldestPostedAt(NEW_MS, OLD_MS), OLD_MS);
  assert.equal(oldestPostedAt(OLD_MS, NEW_MS), OLD_MS);
  assert.equal(oldestPostedAt(undefined, Number.NaN, Number.POSITIVE_INFINITY, OLD_MS), OLD_MS);
  assert.equal(oldestPostedAt(0, NEW_MS), 0);
  assert.equal(oldestPostedAt(undefined, Number.NaN), undefined);

  assert.equal(oldestPubDate(NEW_RFC, OLD_RFC), OLD_RFC);
  assert.equal(oldestPubDate(OLD_RFC, NEW_RFC), OLD_RFC);
  assert.equal(oldestPubDate('', OLD_RFC), OLD_RFC);
  assert.equal(oldestPubDate('broken', NEW_RFC), NEW_RFC);
  assert.equal(oldestPubDate(NEW_RFC, 'broken'), NEW_RFC);
  assert.equal(oldestPubDate('', 'broken'), undefined);
});

test('releasePostedAt uses the oldest valid date across a Release and its Sources', () => {
  assert.equal(
    releasePostedAt({
      pubDate: NEW_RFC,
      sources: [{ pubDate: NEW_RFC }, { pubDate: OLD_ISO }, { pubDate: 'broken' }],
    }),
    OLD_MS,
  );
  assert.equal(
    releasePostedAt({
      sources: [{ pubDate: OLD_ISO }, { pubDate: NEW_RFC }],
    }),
    OLD_MS,
  );
  assert.equal(releasePostedAt({ pubDate: '', sources: [{ pubDate: '' }, { pubDate: 'nope' }] }), undefined);
  assert.equal(releasePostedAt({ postedAt: OLD_MS, pubDate: NEW_RFC }), OLD_MS);
  assert.equal(releasePostedAt({ postedAt: Number.NaN, pubDate: OLD_RFC }), OLD_MS);
});

test('mergeReleases picks the oldest valid pubDate in either indexer arrival order while keeping each Source date', () => {
  const title = 'Quiet.Harbor.2024.1080p.WEB-DL-AAAA';
  const alpha = { title, size: 10e9, indexerName: 'Alpha', link: 'http://a/1.nzb', pubDate: NEW_RFC };
  const beta = { title, size: 10e9, indexerName: 'Beta', link: 'http://b/1.nzb', pubDate: OLD_RFC };
  const missing = { title, size: 10e9, indexerName: 'Gamma', link: 'http://g/1.nzb', pubDate: '' };

  const ab = mergeReleases([alpha, beta]);
  const ba = mergeReleases([beta, alpha]);
  assert.equal(ab.length, 1);
  assert.equal(ba.length, 1);
  assert.equal(parsePostedAt(ab[0].pubDate), OLD_MS);
  assert.equal(parsePostedAt(ba[0].pubDate), OLD_MS);
  assert.deepEqual(ab[0].sources.map(s => [s.indexerName, s.pubDate]), [['Alpha', NEW_RFC], ['Beta', OLD_RFC]]);
  assert.deepEqual(ba[0].sources.map(s => [s.indexerName, s.pubDate]), [['Beta', OLD_RFC], ['Alpha', NEW_RFC]]);

  const ma = mergeReleases([missing, alpha]);
  const am = mergeReleases([alpha, missing]);
  assert.equal(parsePostedAt(ma[0].pubDate), NEW_MS);
  assert.equal(parsePostedAt(am[0].pubDate), NEW_MS);
});

test('mergeFound and deduplicateByUrl keep the oldest valid pubDate when merging the same link', () => {
  const title = 'Quiet.Harbor.2024.1080p.WEB-DL-AAAA';
  const older = { title, size: 10e9, indexerName: 'Alpha', link: 'http://a/same.nzb', pubDate: OLD_RFC };
  const newer = { title, size: 10e9, indexerName: 'Alpha', link: 'http://a/same.nzb', pubDate: NEW_RFC };
  const blank = { title, size: 10e9, indexerName: 'Alpha', link: 'http://a/same.nzb', pubDate: '' };

  assert.equal(parsePostedAt(mergeFound([newer, older])[0].pubDate), OLD_MS);
  assert.equal(parsePostedAt(mergeFound([older, newer])[0].pubDate), OLD_MS);
  assert.equal(parsePostedAt(mergeFound([blank, newer])[0].pubDate), NEW_MS);

  assert.equal(parsePostedAt(deduplicateByUrl([newer, older])[0].pubDate), OLD_MS);
  assert.equal(parsePostedAt(deduplicateByUrl([older, newer])[0].pubDate), OLD_MS);
  assert.equal(parsePostedAt(deduplicateByUrl([blank, older])[0].pubDate), OLD_MS);
});

test('mergeLate keeps the oldest valid postedAt across held and late candidates', () => {
  const make = (postedAt?: number): RegenerationCandidate => ({
    nzbUrl: 'http://a/1.nzb',
    title: 'Quiet.Harbor.2024.1080p.WEB-DL-AAAA',
    indexerName: 'Alpha',
    ...(postedAt !== undefined ? { postedAt } : {}),
  });

  const heldOlder = [make(OLD_MS)];
  assert.deepEqual(mergeLate(heldOlder, [make(NEW_MS)]), []);
  assert.equal(heldOlder[0].postedAt, OLD_MS);

  const heldNewer = [make(NEW_MS)];
  assert.deepEqual(mergeLate(heldNewer, [make(OLD_MS)]), []);
  assert.equal(heldNewer[0].postedAt, OLD_MS);

  const heldValidLateMissing = [make(OLD_MS)];
  assert.deepEqual(mergeLate(heldValidLateMissing, [make(undefined)]), []);
  assert.equal(heldValidLateMissing[0].postedAt, OLD_MS);

  const heldMissingLateValid = [make(undefined)];
  assert.deepEqual(mergeLate(heldMissingLateValid, [make(NEW_MS)]), []);
  assert.equal(heldMissingLateValid[0].postedAt, NEW_MS);

  const heldBothMissing = [make(undefined)];
  assert.deepEqual(mergeLate(heldBothMissing, [make(undefined)]), []);
  assert.equal('postedAt' in heldBothMissing[0], false);
});
