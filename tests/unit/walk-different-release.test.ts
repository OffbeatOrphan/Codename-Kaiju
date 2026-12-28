// The Hunt's order after a dead copy: once a copy's check blocks it in this hunt, the next copy tried is of a release
// that has not failed in this hunt, while same-name re-uploads (a file extension aside) keep their relative order behind
// other releases and are still tried if needed. Non-dead failures (refused indexer, late NZB, check error, gone link,
// single-indexer NZB hole, prepare failure) do not defer other copies. Unchanged Walk rules still hold: sure before
// maybe, listedLast last, late Sources, library hits, backups, again re-grab, Gemini, 30-grab cap, no copy tried twice.
// Run: timeout 120 node --import tsx --test --test-force-exit tests/unit/walk-different-release.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Walk, WALK_MAX_GRABS, huntReleaseKey, type WalkDecision } from '../../src/play/walk.ts';
import { MAX_RELEASE_NAME_LENGTH } from '../../src/parsers/metadataParsers.ts';

interface FakeSource {
  title: string;
  maybe?: boolean;
  last?: boolean;
  indexers?: string[];
  hit?: string;
}

function walkOf(
  sources: FakeSource[],
  {
    inFlight = 1,
    open = false,
    backups = false,
    gemini = [],
    isDead = () => false,
  }: {
    inFlight?: number;
    open?: boolean;
    backups?: boolean;
    gemini?: [number, number][];
    isDead?: (index: number) => boolean;
  } = {},
) {
  const list = [...sources];
  const walk = new Walk({
    size: list.length,
    inFlight,
    open,
    backups,
    isDead,
    indexersOf: i => list[i].indexers ?? ['Alpha'],
    releaseKey: i => huntReleaseKey(list[i].title),
    hits: new Map(list.flatMap((s, i) => (s.hit ? [[i, s.hit] as const] : []))),
    isMaybe: i => list[i].maybe === true,
    isListedLast: i => list[i].last === true,
    isGemini: (ready, above) => gemini.some(([r, a]) => r === ready && a === above),
  });
  const insert = (at: number, late: FakeSource[]) => {
    list.splice(at, 0, ...late);
    return walk.on({ type: 'more', at, count: late.length });
  };
  return { walk, list, insert };
}

const kinds = (ds: WalkDecision[]) =>
  ds.map(d => ('index' in d ? `${d.type} ${d.index}` : 'end' in d ? `${d.type} ${d.end}` : d.type));

const blocked = (w: Walk, index: number, extra: { episodeOnly?: boolean; left?: readonly string[] } = {}) => {
  w.on({ type: 'grabbed', index });
  return w.on({ type: 'checked', index, verdict: 'blocked', ...extra });
};

const healthy = (w: Walk, index: number) => {
  w.on({ type: 'grabbed', index });
  return w.on({ type: 'checked', index, verdict: 'healthy' });
};

test('huntReleaseKey strips only known file extensions and reuses release-name cleanup', () => {
  const base = huntReleaseKey('Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP');
  for (const ext of ['.mkv', '.MKV', '.mp4', '.m4v', '.avi', '.m2ts', '.mov', '.wmv', '.mpg', '.mpeg', '.webm', '.flv', '.iso', '.nzb', '.mkv.nzb', '.mp4.nzb', '.MKV.NZB', '.mkv.mp4.nzb']) {
    assert.equal(huntReleaseKey(`Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP${ext}`), base, ext);
  }
  assert.equal(huntReleaseKey('Aurora 2025 2160p WEB-DL DDP5.1 H265-GRP.mkv '), base);
  assert.equal(huntReleaseKey('aurora_2025_2160p_web-dl_ddp5.1_h265-grp'), base);

  // Non-extension endings must NOT collapse distinct releases.
  for (const other of [
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.REPACK',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.PROPER',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.REUP',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.1',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP-1',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.v2',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.TS',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.mkv.ts',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.rar',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.r00',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.part1.rar',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.part1',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.001',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRP.mkv.1',
    'Aurora.2025.2160p.WEB-DL.DDP5.1.H265-GRPMKV',
  ]) {
    assert.notEqual(huntReleaseKey(other), base, other);
  }
});

test('after a blocked check, the next copy tried is a different release; re-uploads keep order behind others and are still tried if needed', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.2160p.Remux-ONE' },
    { title: 'Comet.2024.2160p.Remux-ONE.mkv' },
    { title: 'Comet 2024 2160p Remux-ONE.mp4' },
    { title: 'Comet.2024.2160p.Remux-TWO' },
    { title: 'Comet.2024.2160p.Remux-THREE' },
  ], { inFlight: 1 });

  assert.deepEqual(kinds(walk.start()), ['grab 0']);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 3'], 'skips re-uploads 1 and 2 to try release TWO');
  assert.deepEqual(kinds(blocked(walk, 3)), ['markDead 3', 'grab 4'], 'tries release THREE next');
  assert.deepEqual(kinds(blocked(walk, 4)), ['markDead 4', 'grab 1'], 'falls back to first deferred re-upload in order');
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 2'], 'then second deferred re-upload in order');
  assert.deepEqual(kinds(healthy(walk, 2)), ['prepare 2']);
  assert.deepEqual(kinds(walk.on({ type: 'prepared', index: 2, videoPath: '/v/c.mkv' })), ['settle 2']);
  assert.deepEqual(walk.snapshot().map(m => m.index), [0, 1, 2, 3, 4], 'snapshot stays in list order');
});

test('healthy first copies follow list order with no extra grabs', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.2160p.Remux-ONE' },
    { title: 'Comet.2024.2160p.Remux-ONE.mkv' },
    { title: 'Comet.2024.2160p.Remux-TWO' },
  ], { inFlight: 3 });

  assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1', 'grab 2']);
  assert.deepEqual(kinds(healthy(walk, 0)), ['prepare 0']);
  assert.deepEqual(kinds(walk.on({ type: 'prepared', index: 0, videoPath: '/v/a.mkv' })), ['settle 0']);
  assert.equal(walk.grabCount, 3);
});

test('a blocked copy plays a healthy unfailed release immediately without waiting on deferred re-uploads, and skips count them', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.2160p.Remux-ONE' },
    { title: 'Comet.2024.2160p.Remux-ONE.mkv' },
    { title: 'Comet.2024.2160p.Remux-TWO' },
  ], { inFlight: 1 });

  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 2']);
  assert.deepEqual(kinds(healthy(walk, 2)), ['prepare 2']);
  assert.deepEqual(kinds(walk.on({ type: 'prepared', index: 2, videoPath: '/v/b.mkv' })), ['settle 2']);
  assert.equal(walk.skippedAbove(2), 2);
});

test('an episode-only blocked check also defers other copies of that release in this hunt', () => {
  const { walk } = walkOf([
    { title: 'Lantern.S01.1080p.WEB-DL-ONE' },
    { title: 'Lantern.S01.1080p.WEB-DL-ONE.mkv' },
    { title: 'Lantern.S01.1080p.WEB-DL-TWO' },
  ], { inFlight: 1 });

  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0, { episodeOnly: true })), ['markDead 0', 'grab 2']);
});

test('non-extension suffixes do not defer distinct releases', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.2160p.Remux-ONE' },
    { title: 'Comet.2024.2160p.Remux-ONE.REPACK' },
    { title: 'Comet.2024.2160p.Remux-ONE.TS' },
    { title: 'Comet.2024.2160p.Remux-TWO' },
  ], { inFlight: 1 });

  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 1']);
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 2']);
  assert.deepEqual(kinds(blocked(walk, 2)), ['markDead 2', 'grab 3']);
});

test('empty release names never collapse unrelated copies together', () => {
  const { walk } = walkOf([
    { title: '' },
    { title: '   ' },
    { title: 'Comet.2024.2160p.Remux-TWO' },
  ], { inFlight: 1 });

  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 1']);
});

test('non-dead failures do not defer other copies of that release', () => {
  const sources: FakeSource[] = [
    { title: 'Comet.2024.2160p.Remux-ONE' },
    { title: 'Comet.2024.2160p.Remux-ONE.mkv' },
    { title: 'Comet.2024.2160p.Remux-TWO' },
  ];

  // Refused indexer grab failure.
  {
    const { walk } = walkOf(sources, { inFlight: 1 });
    walk.start();
    assert.deepEqual(kinds(walk.on({ type: 'grabFailed', index: 0, badSource: false, refused: ['Beta'] })), ['skipIndexer', 'grab 1']);
  }
  // Gone link grab failure.
  {
    const { walk } = walkOf(sources, { inFlight: 1 });
    walk.start();
    assert.deepEqual(kinds(walk.on({ type: 'grabFailed', index: 0, badSource: true, linkGone: true, refused: [] })), ['grab 1']);
  }
  // Bad NZB grab failure (not check-blocked).
  {
    const { walk } = walkOf(sources, { inFlight: 1 });
    walk.start();
    assert.deepEqual(kinds(walk.on({ type: 'grabFailed', index: 0, badSource: true, refused: [] })), ['markDead 0', 'grab 1']);
  }
  // Check error without an answer.
  {
    const { walk } = walkOf(sources, { inFlight: 1 });
    walk.start();
    walk.on({ type: 'grabbed', index: 0 });
    assert.deepEqual(kinds(walk.on({ type: 'checked', index: 0, verdict: 'error' })), ['grab 1']);
  }
  // Slow / late NZB timeout does not defer.
  {
    const { walk } = walkOf(sources, { inFlight: 2 });
    assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1']);
    assert.deepEqual(kinds(walk.on({ type: 'slow', index: 0 })), []);
  }
  // Hole in one indexer's NZB alone (with another indexer left or none left) does not defer re-uploads.
  {
    const { walk } = walkOf([
      { title: 'Comet.2024.2160p.Remux-ONE', indexers: ['Alpha', 'Beta'] },
      { title: 'Comet.2024.2160p.Remux-ONE.mkv' },
      { title: 'Comet.2024.2160p.Remux-TWO' },
    ], { inFlight: 1 });
    walk.start();
    assert.deepEqual(kinds(blocked(walk, 0, { left: ['Beta'] })), ['grab 0'], 're-grabs the same Release in place');
  }
  {
    const { walk } = walkOf(sources, { inFlight: 1 });
    walk.start();
    assert.deepEqual(kinds(blocked(walk, 0, { left: [] })), ['grab 1']);
  }
  // Prepare failure does not defer.
  {
    const { walk } = walkOf(sources, { inFlight: 1 });
    walk.start();
    healthy(walk, 0);
    assert.deepEqual(kinds(walk.on({ type: 'prepareFailed', index: 0, badSource: true })), ['markDead 0', 'grab 1']);
  }
});

test('no copy is tried twice across deferrals and fallbacks', () => {
  const { walk } = walkOf([
    { title: 'R.ONE' },
    { title: 'R.ONE.mkv' },
    { title: 'R.TWO' },
    { title: 'R.TWO.avi' },
    { title: 'R.THREE' },
    { title: 'R.ONE.mp4' },
  ], { inFlight: 2 });

  const grabbed: number[] = [];
  const track = (ds: WalkDecision[]) => {
    for (const d of ds) if (d.type === 'grab') grabbed.push(d.index);
    return ds;
  };
  track(walk.start());
  track(blocked(walk, 0));
  track(blocked(walk, 2)); // R.TWO dies while 3 (R.TWO.avi) is still untried
  track(blocked(walk, 1));
  track(blocked(walk, 4));
  track(blocked(walk, 3));
  track(blocked(walk, 5));
  assert.equal(grabbed.length, 6);
  assert.equal(new Set(grabbed).size, 6);
  assert.deepEqual(grabbed, [0, 1, 2, 4, 3, 5]);
});

test('sure-before-maybe holds: deferred sure re-upload goes before unfailed maybe and backups wait for it', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.2160p.Remux-ONE' },
    { title: 'Comet.2024.2160p.Remux-ONE.mkv' },
    { title: 'Comet.2024.1080p.WEB-DL-MAYBE', maybe: true },
  ], { inFlight: 1, backups: true });

  walk.start();
  const afterDead = blocked(walk, 0);
  assert.deepEqual(kinds(afterDead), ['markDead 0', 'grab 1'], 'deferred sure re-upload beats maybe, no backup ask yet');
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 2', 'askBackups'], 'backups asked only once all sure copies fail');
});

test('a held maybe leaves its slot to a deferred sure re-upload, not to another maybe', () => {
  const { walk, insert } = walkOf([
    { title: 'Comet.2024.Remux-ONE' },
    { title: 'Comet.2024.Remux-ONE.mkv' },
    { title: 'Comet.2024.Maybe-A', maybe: true },
    { title: 'Comet.2024.Maybe-B', maybe: true },
  ], { inFlight: 2, open: true });

  assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1']);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 2']);
  assert.deepEqual(kinds(healthy(walk, 2)), [], 'maybe 2 held while open');
  assert.deepEqual(kinds(insert(4, [{ title: 'Comet.2024.Maybe-C', maybe: true }])), [], 'only maybes left: held maybe keeps its slot');
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 3'], 'slot freed by 1 takes maybe 3');
  // Now with inFlight 1, a held maybe yields its slot to a deferred sure re-upload arriving late.
  const w2 = walkOf([
    { title: 'Comet.2024.Remux-ONE' },
    { title: 'Comet.2024.Maybe-A', maybe: true },
    { title: 'Comet.2024.Maybe-B', maybe: true },
  ], { inFlight: 1, open: true });
  w2.walk.start();
  assert.deepEqual(kinds(blocked(w2.walk, 0)), ['markDead 0', 'grab 1'], 'dead sure 0 enters maybe 1');
  assert.deepEqual(kinds(healthy(w2.walk, 1)), [], 'maybe 1 held while open, does not grab maybe 2');
  assert.deepEqual(kinds(w2.insert(2, [{ title: 'Comet.2024.Remux-ONE.mkv' }])), ['grab 2'], 'held maybe yields to late deferred sure re-upload');
});

test('listedLast holds: deferred non-listedLast sure re-upload goes before unfailed listedLast pack', () => {
  const { walk } = walkOf([
    { title: 'Show.S01E01.1080p-ONE' },
    { title: 'Show.S01E01.1080p-ONE.mkv' },
    { title: 'Show.S01.1080p-PACK', last: true },
    { title: 'Show.S01E01.1080p-TWO' },
  ], { inFlight: 1 });

  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 3'], 'unfailed non-listedLast TWO first');
  assert.deepEqual(kinds(blocked(walk, 3)), ['markDead 3', 'grab 1'], 'deferred non-listedLast ONE before listedLast pack');
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 2'], 'listedLast pack goes last');
});

test('late Sources join cleanly after deferred re-uploads: unfailed sure jumps ahead of deferred failed release', () => {
  const { walk, insert } = walkOf([
    { title: 'Comet.2024.Remux-ONE' },
    { title: 'Comet.2024.Remux-ONE.mkv' },
    { title: 'Comet.2024.Maybe', maybe: true },
  ], { inFlight: 1, open: true });

  walk.start();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 1']);
  // Insert a late sure copy of release TWO and a late re-upload of ONE before the maybe (index 2).
  assert.deepEqual(kinds(insert(2, [{ title: 'Comet.2024.Remux-ONE.avi' }, { title: 'Comet.2024.Remux-TWO' }])), []);
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 3'], 'late unfailed sure TWO goes before late failed-release ONE');
  assert.deepEqual(kinds(blocked(walk, 3)), ['markDead 3', 'grab 2'], 'then late failed-release sure ONE before maybe');
  assert.deepEqual(kinds(blocked(walk, 2)), ['markDead 2', 'grab 4'], 'then maybe');
  assert.deepEqual(kinds(walk.on({ type: 'closed' })), []);
});

test('library hits play without extra grabs when unfailed, and deferred library hits stay available as backups', () => {
  // Unfailed library hit jumped to after dead copy's re-upload is deferred.
  {
    const { walk } = walkOf([
      { title: 'Comet.2024.Remux-ONE' },
      { title: 'Comet.2024.Remux-ONE.mkv' },
      { title: 'Comet.2024.Remux-TWO', hit: '/v/two.mkv' },
    ], { inFlight: 1 });
    walk.start();
    assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'settle 2']);
    assert.equal(walk.grabCount, 1);
  }
  // Deferred library hit of failed release is still recorded as a backup when another release plays.
  {
    const { walk } = walkOf([
      { title: 'Comet.2024.Remux-ONE' },
      { title: 'Comet.2024.Remux-ONE.mkv', hit: '/v/one.mkv' },
      { title: 'Comet.2024.Remux-TWO' },
    ], { inFlight: 1 });
    walk.start();
    assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 2']);
    healthy(walk, 2);
    assert.deepEqual(kinds(walk.on({ type: 'prepared', index: 2, videoPath: '/v/two.mkv' })), ['settle 2', 'backup 1']);
  }
});

test('Gemini better-copy-first still plays a healthy Gemini ahead of a worse copy being checked', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.Remux-ONE' },
    { title: 'Comet.2024.Remux-ONE.mkv' },
    { title: 'Comet.2024.Remux-TWO' },
    { title: 'Comet.2024.Remux-THREE' },
  ], { inFlight: 2, gemini: [[3, 2]] });

  assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1']);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 2']);
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 3']);
  assert.deepEqual(kinds(healthy(walk, 3)), ['prepare 3'], 'Gemini of 2 plays ahead of 2 while 2 is still grabbed');
});

test('a deferred re-upload entered later still keeps list order ahead of a lower in-flight copy', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.Remux-ONE' },
    { title: 'Comet.2024.Remux-TWO' },
    { title: 'Comet.2024.Remux-ONE.mkv' },
    { title: 'Comet.2024.Remux-THREE' },
    { title: 'Comet.2024.Remux-FOUR' },
  ], { inFlight: 2 });

  assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1']);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 3'], 'defers 2 (ONE.mkv) and enters 3 (THREE)');
  assert.deepEqual(kinds(blocked(walk, 1)), ['markDead 1', 'grab 4'], 'enters 4 (FOUR)');
  assert.deepEqual(kinds(blocked(walk, 3)), ['markDead 3', 'grab 2'], 'enters deferred 2 (ONE.mkv) beside still-grabbing 4 (FOUR)');
  assert.deepEqual(walk.snapshot().map(m => m.index), [0, 1, 2, 3, 4], 'snapshot keeps ascending list order');
  assert.deepEqual(kinds(healthy(walk, 2)), ['prepare 2'], '2 sits above 4 in list order so it plays without waiting for 4');
});

test('30-grab cap holds even with deferred re-uploads queued', () => {
  const sources: FakeSource[] = [
    { title: 'Dup.2024.Remux-ONE' },
    { title: 'Dup.2024.Remux-ONE.mkv' },
    ...Array.from({ length: 35 }, (_, i) => ({ title: `Unique.${i}.2024.Remux-GRP` })),
  ];
  const { walk } = walkOf(sources, { inFlight: 1 });
  walk.start();
  const seen: WalkDecision[] = [];
  let current = 0;
  for (let step = 0; step < 35; step++) {
    const ds = blocked(walk, current);
    seen.push(...ds);
    const nextGrab = ds.find(d => d.type === 'grab');
    if (!nextGrab) break;
    current = nextGrab.index;
  }
  assert.equal(walk.grabCount, WALK_MAX_GRABS);
  assert.ok(seen.some(d => d.type === 'ceiling' && d.grabs === WALK_MAX_GRABS));
  assert.ok(seen.some(d => d.type === 'settleNone' && d.end === 'ceiling'));
  assert.equal(walk.reached, 31, 'stopped at ceiling without consuming past the 30th grab');
});

test('a Release to grab again keeps priority ahead of unfailed releases and deferred re-uploads', () => {
  const { walk } = walkOf([
    { title: 'Comet.2024.Remux-ONE' },
    { title: 'Comet.2024.Remux-ONE.mkv' },
    { title: 'Comet.2024.Remux-HOLED', indexers: ['Alpha', 'Beta'] },
    { title: 'Comet.2024.Remux-TWO' },
  ], { inFlight: 2 });

  assert.deepEqual(kinds(walk.start()), ['grab 0', 'grab 1']);
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 2']);
  assert.deepEqual(kinds(blocked(walk, 2, { left: ['Beta'] })), ['grab 2'], 're-grabs HOLED ahead of TWO');
  assert.deepEqual(walk.grabCount, 4);
});

test('huntReleaseKey stays linear and length-bounded on long repeated-extension strings (including through Walk)', () => {
  const hostile = `${'.mkv'.repeat(16_000)}x`;
  const start = performance.now();
  const key = huntReleaseKey(hostile);
  const elapsed = performance.now() - start;
  assert.ok(key.length > 0 && key.length <= MAX_RELEASE_NAME_LENGTH, `huntReleaseKey must bound output length (got ${key.length})`);
  assert.equal(key, 'mkv'.repeat(128));
  assert.ok(elapsed < 50, `huntReleaseKey must stay linear on 64k repeating extensions (took ${elapsed.toFixed(1)}ms)`);

  const allExtStart = performance.now();
  assert.equal(huntReleaseKey('.mkv'.repeat(16_000)), '');
  assert.ok(performance.now() - allExtStart < 50, 'huntReleaseKey must stay linear on 64k all-extension strings');

  const { walk } = walkOf([
    { title: hostile },
    { title: `${hostile}.mkv.nzb` },
    { title: 'Comet.2024.2160p.Remux-TWO' },
  ], { inFlight: 1 });
  walk.start();
  const walkStart = performance.now();
  assert.deepEqual(kinds(blocked(walk, 0)), ['markDead 0', 'grab 2']);
  assert.ok(performance.now() - walkStart < 50, 'Walk releaseKey grouping must stay linear');
});
