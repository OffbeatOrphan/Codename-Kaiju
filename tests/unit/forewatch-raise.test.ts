// Forewatch's two numbers on the Yamata Reactor's form (ui/src/app/usenet/forewatch.ts): typing more pieces at once than
// the connections carry raises Piece checks per connection as you type, and waits for Keep or Go back; and the calm line
// while nothing waits. The page itself, with real keys: ui-playback.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  forewatchLine,
  forewatchNotice,
  forewatchReach,
  goBack,
  keepRaise,
  leaveNumbers,
  savedForm,
  switchForewatch,
  typeAtOnce,
  typeChecks,
  type ForewatchForm,
} from '../../ui/src/app/usenet/forewatch.ts';
import { YAMATA_TUNING_DEFAULTS, toYamataTuningDraft } from '../../ui/src/app/usenet/yamataReactorModel.ts';

const form = (atOnce = '500', checks = '10'): ForewatchForm => ({
  draft: { ...toYamataTuningDraft({}), check_ahead_inflight: atOnce, stat_inflight: checks },
  typing: null,
});
/** Every key of these values, one after another, as a person types them. */
const keys = (at: ForewatchForm, connections: number | null | undefined, ...values: string[]) =>
  values.reduce((f, value) => typeAtOnce(f, value, connections), at);
const both = (f: ForewatchForm) => [f.draft.check_ahead_inflight, f.draft.stat_inflight];

test('a number above what is reached raises the piece checks at each key, and the notice says from what', () => {
  let f = keys(form(), 50, '', '1', '10', '100');
  assert.deepEqual(both(f), ['100', '10']);
  assert.equal(forewatchNotice(f, 50), null, 'nothing waits while it is carried');
  f = keys(f, 50, '1000');
  assert.deepEqual(both(f), ['1000', '20']);
  assert.deepEqual(forewatchNotice(f, 50), {
    text: '1,000 at once needs Piece checks per connection at 20. It was 10.',
    keep: 'Keep 20',
    raised: true,
  });
  // Rounded up, and it follows both ways.
  assert.deepEqual(both(keys(f, 50, '501')), ['501', '11']);
  assert.deepEqual(both(keys(f, 50, '501', '730')), ['730', '15']);
  // What the first piece checks carry puts them back, and the notice goes.
  const low = keys(f, 50, '500');
  assert.deepEqual(both(low), ['500', '10']);
  assert.equal(forewatchNotice(low, 50), null);
});

test('Keep settles both numbers; Go back puts both back as they were before the typing began', () => {
  const up = keys(form('300'), 50, '', '1', '10', '100', '1000');
  const kept = keepRaise(up, 50);
  assert.deepEqual(both(kept), ['1000', '20']);
  assert.equal(forewatchNotice(kept, 50), null);
  assert.deepEqual(both(goBack(up)), ['300', '10'], 'not the last number on the way');
  assert.equal(forewatchNotice(goBack(up), 50), null);
  // After Keep the next typing starts from what was kept.
  assert.deepEqual(both(goBack(keys(kept, 25, '1000', '900'))), ['1000', '20']);
});

test('leaving the field ends that typing, unless the notice waits or the number cannot be used', () => {
  const settled = leaveNumbers(keys(form(), 50, '300'), 50);
  assert.deepEqual(both(goBack(keys(settled, 50, '1000'))), ['300', '10'], 'the next typing goes back to 300');
  const waiting = leaveNumbers(keys(form(), 50, '1000'), 50);
  assert.ok(forewatchNotice(waiting, 50));
  assert.deepEqual(both(goBack(waiting)), ['500', '10']);
  const empty = leaveNumbers(keys(form(), 50, ''), 50);
  assert.deepEqual(both(goBack(keys(empty, 50, '1000'))), ['500', '10'], 'never back to an empty field');
});

test('above what 100 piece checks carry, the most is offered', () => {
  const f = keys(form(), 2, '50', '500');
  assert.deepEqual(both(f), ['500', '100']);
  assert.deepEqual(forewatchNotice(f, 2), {
    text: 'Your plan reaches 200 at once at most, with Piece checks per connection at 100. It was 10.',
    keep: 'Use 200',
    raised: true,
  });
  const used = keepRaise(f, 2);
  assert.deepEqual(both(used), ['200', '100']);
  assert.equal(forewatchNotice(used, 2), null);
  assert.deepEqual(both(goBack(f)), ['500', '10']);
  // At 100 already there is nothing it was before.
  assert.deepEqual(forewatchNotice(keys(form('200', '100'), 2, '500'), 2), {
    text: 'Your plan reaches 200 at once at most, with Piece checks per connection at 100.',
    keep: 'Use 200',
    raised: false,
  });
  assert.equal(forewatchNotice(keys(form(), 12, '1000'), 12)?.keep, 'Keep 84', 'a plan of 20 reaches 1,000');
});

test('piece checks typed while the notice is up count, and it is worked out again from them', () => {
  const up = keys(form(), 50, '1000');
  // Too few: the field keeps what was typed, and the notice says what is needed.
  const few = typeChecks(up, '15');
  assert.deepEqual(both(few), ['1000', '15']);
  assert.deepEqual(forewatchNotice(few, 50), {
    text: '1,000 at once needs Piece checks per connection at 20. You typed 15.',
    keep: 'Use 20',
    raised: false,
  });
  assert.deepEqual(both(keepRaise(few, 50)), ['1000', '20']);
  assert.deepEqual(both(goBack(few)), ['500', '10']);
  // On the way to another number the field may be empty: the notice stays, and nothing is put into the field.
  const between = typeChecks(up, '');
  assert.equal(between.draft.stat_inflight, '');
  assert.equal(forewatchNotice(between, 50)?.text, '1,000 at once needs Piece checks per connection at 20.');
  // Enough: nothing waits.
  assert.equal(forewatchNotice(typeChecks(between, '25'), 50), null);
  // Typing the pieces again starts from their number, not from 10.
  assert.deepEqual(both(keys(few, 50, '750')), ['750', '15']);
  assert.deepEqual(both(keys(few, 50, '800')), ['800', '16']);
});

test('fewer piece checks alone raise nothing: only the line changes', () => {
  const f = typeChecks(form(), '4');
  assert.deepEqual(both(f), ['500', '4']);
  assert.equal(forewatchNotice(f, 50), null);
  assert.equal(forewatchLine(f.draft, 50), 'Up to 200 at once: 50 of your connections × 4 checks each.');
});

test('a number that cannot be used raises nothing, and neither do connections nobody knows', () => {
  for (const bad of ['', '3', '1001', '4.5', 'x']) {
    const f = keys(form(), 50, '1000', bad);
    assert.deepEqual(both(f), [bad, '10'], `"${bad}": the piece checks are back`);
    assert.equal(forewatchNotice(f, 50), null, bad);
  }
  for (const unknown of [null, undefined]) {
    const f = keys(form(), unknown, '1000');
    assert.deepEqual(both(f), ['1000', '10']);
    assert.equal(forewatchNotice(f, unknown), null);
  }
  const broken = keys(form('500', ''), 50, '1000');
  assert.deepEqual(both(broken), ['1000', ''], 'piece checks that cannot be used are left for their own error');
  assert.equal(forewatchNotice(broken, 50), null);
});

test('switched off while it waits, the piece checks are as before and nothing waits; on again, it asks again', () => {
  const up = keys(form(), 50, '1000');
  const off = switchForewatch(up, false, 50);
  assert.equal(off.draft.check_ahead, false);
  assert.equal(off.draft.stat_inflight, '10', 'the field that stays shows no number nobody agreed to');
  assert.equal(forewatchNotice(off, 50), null);
  const on = switchForewatch(off, true, 50);
  assert.deepEqual(both(on), ['1000', '20']);
  assert.equal(forewatchNotice(on, 50)?.keep, 'Keep 20');
  // Nothing waiting: the switch changes itself alone.
  assert.deepEqual(both(switchForewatch(switchForewatch(form('300', '7'), false, 50), true, 50)), ['300', '7']);
});

test('a save with Forewatch off keeps what waits for when it is on again, and Go back then ends at what was saved', () => {
  const off = typeChecks(switchForewatch(keys(form(), 50, '1000'), false, 50), '12');
  const saved = savedForm(off, { ...YAMATA_TUNING_DEFAULTS, check_ahead: false, stat_inflight: 12 });
  assert.deepEqual(both(saved), ['1000', '12'], 'the pieces as typed, the piece checks as saved');
  const on = switchForewatch(saved, true, 50);
  assert.deepEqual(both(on), ['1000', '20']);
  assert.deepEqual(both(goBack(on)), ['500', '12']);
  // Saved while on, or put back to the defaults: nothing waits, and the next typing starts from what was saved.
  const kept = savedForm(keepRaise(keys(form(), 50, '1000'), 50), { ...YAMATA_TUNING_DEFAULTS, check_ahead_inflight: 1000, stat_inflight: 20 });
  assert.equal(kept.typing, null);
  assert.deepEqual(savedForm(off, YAMATA_TUNING_DEFAULTS), form());
  assert.deepEqual(savedForm(null, YAMATA_TUNING_DEFAULTS), form());
});

test('the calm line names what is really done at once', () => {
  const line = (atOnce: string, checks: string, connections: number | null | undefined) => forewatchLine(form(atOnce, checks).draft, connections);
  assert.equal(line('500', '10', 50), 'Up to 500 at once: 50 of your connections × 10 checks each.');
  assert.equal(line('500', '10', 12), 'Up to 120 at once: 12 of your connections × 10 checks each.');
  assert.equal(line('300', '10', 50), 'Up to 300 at once: 50 of your connections × 10 checks each.');
  assert.equal(line('1000', '100', 50), 'Up to 1,000 at once: 50 of your connections × 100 checks each.');
  assert.equal(line('500', '1', 50), 'Up to 50 at once: 50 of your connections × 1 check each.');
  assert.equal(line('500', '10', 1), 'Up to 10 at once: 1 of your connections × 10 checks.');
  // Whether that is the number typed, or only what the connections reach: the page draws the two apart.
  assert.equal(forewatchReach(form('500', '10').draft, 50)?.reached, true);
  assert.equal(forewatchReach(form('120', '10').draft, 12)?.reached, true);
  assert.equal(forewatchReach(form('500', '10').draft, 12)?.reached, false);
  for (const unknown of [undefined, null, 0]) assert.equal(line('500', '10', unknown), '');
  for (const bad of ['', '3', '1001', '4.5', 'x']) assert.equal(line(bad, '10', 50), '', bad);
  for (const bad of ['', '0', '101', '1.5']) assert.equal(line('500', bad, 50), '', bad);
});
