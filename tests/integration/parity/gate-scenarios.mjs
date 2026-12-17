// The Distributor's gate at play time (src/play/gate.ts), in the play-time world with a fake Distributor in the place of
// Codename: Kaiju's own: a press of the Play entry and a clicked list entry, as a player makes them. Each scenario asserts
// on what the player gets, what reached fake AltMount and its queue, and which copies the Distributor still holds.
import assert from 'node:assert/strict';
import { assertBytes } from './bytes.mjs';
import { LOGIN } from './fake-altmount.mjs';
import { createFakeDistributor } from './fake-gate-distributor.mjs';
import { entryTitle, isPlayEntry, offered, offerMovie, play, until, withLogs, withSettings } from './play-time-scenarios.mjs';

const SLOW_IMPORT_MS = 15_000;

const tagOf = copy => copy.pieces[0].replace(/-s\d+@fake$/, '');
const held = d => [...d.copies.values()].map(c => tagOf(c.copy));
/** The gate's step lines of a Source, in order: ['gate_send send', 'gate_open bad']. */
const gateLines = (lines, title) => lines.filter(l => l.startsWith('[KAIJU-STEP] ')).map(l => JSON.parse(l.slice('[KAIJU-STEP] '.length)))
  .filter(l => l.step.startsWith('gate_') && l.title === title).map(l => `${l.step} ${l.ended}`);

/** Run fn(distributor) with a fake Distributor in use and an AltMount of Codename: Kaiju's own. A copy it refuses fails
 *  in fake AltMount at once, as one whose every piece is answered 430 does. */
async function withDistributor(w, fn) {
  const { distributor } = await w.load('distributor/index');
  const saved = w.configData.altmountBuiltIn;
  const d = createFakeDistributor({ onRefuse: c => w.backend.refusePieces(tagOf(c)), onForget: c => w.backend.refusePieces(tagOf(c), false) });
  w.configData.altmountBuiltIn = { ...LOGIN };
  d.install(distributor);
  try { return await fn(d); } finally {
    d.remove();
    w.configData.altmountBuiltIn = saved;
  }
}

/** The two ways to play a title's first Source: a press of the Play entry, and a click on its list entry (the Head
 *  start off, so the click walks on alone). */
const WAYS = {
  'play-entry': async (w, id) => play((await w.list('movie', id))[0].url),
  'list-entry': (w, id, first) => withSettings(w, { whenToResolve: 'on-tile-selection' }, async () =>
    play((await w.list('movie', id)).find(s => !isPlayEntry(s) && entryTitle(s) === first.title).url)),
};

/** A copy that does not play, then a good one: `go(d, first)` says how the first goes while the play waits. The good one
 *  plays; returns { id, first, lines, calls } (the title's id, and what the Distributor was asked for the first). */
async function secondPlays(w, way, tag, plan, go = async () => {}) {
  return withDistributor(w, async d => {
    const { id, sources: [first, ok] } = offerMovie(w, [{ tag }, { tag: `${tag}-ok` }]);
    d.plan(`${tag}-s`, plan);
    const { result: r, lines } = await withLogs(async () => {
      const [answer] = await Promise.all([WAYS[way](w, id, first), go(d, first)]);
      return answer;
    });
    assert.equal(r.status, 200);
    assertBytes(r.body, ok.media, 'the copy below plays');
    await until(() => held(d).join() === ok.tag, 'only the copy that plays stays registered');
    assert.equal(w.backend.queued(first.tag), undefined, 'the first left nothing in AltMount\'s queue');
    assert.equal(w.backend.queued(ok.tag), 'completed');
    const { copy } = d.checksOf(`${tag}-s`)[0];
    return { id, first, lines, calls: d.calls.filter(c => c.split(' ')[1] === copy.id).map(c => c.split(' ')[0]) };
  });
}

/** Whether the title's next list offers this Source: it is not dead. No Head start of that list goes on past a scenario. */
const alive = (w, id, source) => withSettings(w, { whenToResolve: 'on-tile-selection' }, () => offered(w, id, source));

const eachWay = scenario => Object.keys(WAYS).map(way => scenario(way));

export const gateScenarios = [
  ...eachWay(way => ({
    id: `a-good-copy-plays-from-the-${way}-cleaned-and-tagged-and-again-with-no-new-check`,
    run: w => withDistributor(w, async d => {
      const { id, sources: [good] } = offerMovie(w, [{ tag: `gate-good-${way}` }]);
      const { result: r, lines } = await withLogs(() => WAYS[way](w, id, good));
      assertBytes(r.body, good.media, 'it plays');
      assert.match(w.backend.uploadNames.at(-1), /\.kj-[0-9a-f]{8}$/, 'its tag ends the upload\'s name');
      assert.deepEqual(gateLines(lines, good.title), ['gate_send send', 'gate_open open']);
      const { id: copy } = d.checksOf(good.tag)[0].copy;
      await until(() => d.calls.includes(`playing ${copy} false`), 'its stream ended');
      assert.deepEqual(d.calls.filter(c => c.includes(copy)), [`check ${copy}`, `playing ${copy} true`, `playing ${copy} false`]);
      assertBytes((await WAYS[way](w, id, good)).body, good.media, 'it plays again');
      assert.equal(d.checks.length, 1, 'with no new check');
      assert.equal(w.backend.submitsFor(good.tag), 1);
    }),
  })),
  ...eachWay(way => ({
    id: `a-copy-that-turns-bad-while-altmount-prepares-it-gives-way-at-once-and-is-dead-${way}`,
    async run(w) {
      const tag = `gate-turns-${way}`;
      w.backend.slowImports(tag, SLOW_IMPORT_MS);
      try {
        const began = Date.now();
        const { id, first, lines, calls } = await secondPlays(w, way, tag, c => c.send(), async d => {
          await until(() => w.backend.queued(tag) === 'processing', 'AltMount prepares it');
          w.backend.slowImports(tag, 0); // the next one's import is not slow
          d.checksOf(`${tag}-s`)[0].bad();
        });
        assert.ok(Date.now() - began < SLOW_IMPORT_MS, 'the play did not wait for AltMount');
        assert.deepEqual(gateLines(lines, first.title), ['gate_send send', 'gate_open bad']);
        assert.deepEqual(calls, ['check', 'refuse', 'forget']);
        assert.equal(await alive(w, id, first), false, 'it is dead');
      } finally {
        w.backend.slowImports(tag, 0);
      }
    },
  })),
  ...eachWay(way => ({
    id: `a-copy-whose-gate-stays-shut-2-s-after-altmount-is-ready-gives-way-not-dead-${way}`,
    async run(w) {
      const tag = `gate-shut-${way}`;
      const { id, first, lines, calls } = await secondPlays(w, way, tag, c => c.send());
      assert.equal(w.backend.submitsFor(first.tag), 1, 'AltMount had it ready');
      assert.deepEqual(gateLines(lines, first.title), ['gate_send send', 'gate_open timeout']);
      assert.deepEqual(calls, ['check', 'refuse', 'forget']);
      assert.equal(await alive(w, id, first), true, 'it is not dead');
    },
  })),
  ...eachWay(way => ({
    id: `a-slow-copy-gives-way-not-dead-and-never-reaches-altmount-${way}`,
    async run(w) {
      const { id, first, lines, calls } = await secondPlays(w, way, `gate-slow-${way}`, c => c.slow());
      assert.deepEqual(gateLines(lines, first.title), ['gate_send slow']);
      assert.deepEqual(calls, ['check', 'forget']);
      assert.equal(w.backend.submitsFor(first.tag), 0);
      assert.equal(await alive(w, id, first), true, 'it is not dead');
    },
  })),
  {
    // Asking for a list starts its hunt (the Head start); asking for another title's ends it, and leaves nothing behind.
    id: 'another-titles-list-ends-the-head-start-and-its-copies-are-let-go',
    run: w => withDistributor(w, async d => {
      const tag = 'gate-left';
      const { id, sources: [left, below] } = offerMovie(w, [{ tag }, { tag: `${tag}-below` }]);
      const { id: nextId, sources: [next] } = offerMovie(w, [{ tag: 'gate-next' }]);
      w.backend.slowImports(tag, SLOW_IMPORT_MS);
      try {
        await withLogs(async () => {
          await w.list('movie', id);
          await until(() => w.backend.queued(tag) === 'processing', 'AltMount prepares it');
          assertBytes((await WAYS['play-entry'](w, nextId)).body, next.media, 'the other title plays');
        });
        await until(() => held(d).join() === next.tag, 'only the other title\'s copy is registered');
        assert.equal(w.backend.queued(tag), undefined, 'its job is gone from AltMount');
        for (const s of [left, below]) assert.equal(await alive(w, id, s), true, `${s.tag} is not dead`);
      } finally {
        w.backend.slowImports(tag, 0);
      }
    }),
  },
  {
    // A big hole found ahead of the viewer: the showing goes on, its copy marked dead only once it is over.
    id: 'a-big-hole-found-while-a-copy-plays-does-not-mark-it-dead-while-it-plays',
    run: w => withDistributor(w, async d => {
      const { id, sources: [copy] } = offerMovie(w, [{ tag: 'gate-hole' }]);
      const release = w.backend.holdStreams(copy.tag);
      try {
        const response = await fetch((await w.list('movie', id))[0].url, { signal: AbortSignal.timeout(30_000) });
        const registered = [...d.copies.values()][0];
        await until(() => registered.playing, 'the Distributor knows it plays');
        d.notice({ type: 'big_hole', copy: registered.copy.id, missing: 9, at: 2, of: 3 });
        assert.equal(await alive(w, id, copy), true, 'not dead while it plays');
        release();
        assertBytes(Buffer.from(await response.arrayBuffer()), copy.media, 'the showing goes on to its end');
        await until(() => !registered.playing, 'the Distributor knows it ended');
      } finally {
        release();
      }
    }),
  },
];
