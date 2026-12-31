// Forewatch's two numbers on the Yamata Reactor's form: pieces to check at once, and piece checks per connection. Typing
// more pieces than the connections carry raises the piece checks at each key, and the form then waits for Keep or Go back.
// No React here, so that Node's unit tests import it directly.

import { ALL_YAMATA_NUMERIC_FIELDS, count, redraftYamataTuning, type YamataTuningDraft, type YamataTuningSettings } from './yamataReactorModel.ts';
import { parseNumbers } from './tuningFields.ts';

/** The typing of the pieces number that goes on: both fields as they were before it, for Go back. */
export interface ForewatchTyping {
  atOnce: string;
  checks: string;
  /** The piece checks the person last chose: those before, or what they typed there meanwhile. A raise starts from it. */
  chosen: string;
}

export interface ForewatchForm {
  draft: YamataTuningDraft;
  typing: ForewatchTyping | null;
}

/** What waits for an answer: the words, and the button that settles it (the other is Go back). */
export interface ForewatchNotice {
  text: string;
  keep: string;
  /** The piece checks field shows a number put there for them. */
  raised: boolean;
}

type Connections = number | null | undefined;
type Key = 'check_ahead_inflight' | 'stat_inflight';

const CHECKS = ALL_YAMATA_NUMERIC_FIELDS.find((f) => f.key === 'stat_inflight')!;

/** The number typed in one of the two fields; undefined when it can't be used, which Save says. */
function numberIn(key: Key, typed: string): number | undefined {
  const { integer, min, max } = ALL_YAMATA_NUMERIC_FIELDS.find((f) => f.key === key)!;
  return parseNumbers([{ key: 'typed', integer, min, max }], { typed }).numbers.typed;
}

/** The raise that this typing needs: `to` for the piece checks, and the pieces that are reached with it. */
function raiseOf(atOnce: string, chosen: string, connections: Connections): { to: number; pieces: number } | null {
  const wanted = numberIn('check_ahead_inflight', atOnce);
  const now = numberIn('stat_inflight', chosen);
  if (!connections || !wanted || !now) return null;
  const needed = Math.ceil(wanted / connections);
  if (needed <= now) return null;
  const to = Math.min(needed, CHECKS.max);
  return { to, pieces: Math.min(wanted, connections * to) };
}

const waiting = ({ draft, typing }: ForewatchForm, connections: Connections) =>
  typing && draft.check_ahead ? raiseOf(draft.check_ahead_inflight, typing.chosen, connections) : null;

const withNumbers = (draft: YamataTuningDraft, atOnce: string, checks: string): YamataTuningDraft => ({
  ...draft,
  check_ahead_inflight: atOnce,
  stat_inflight: checks,
});

/** A key in the pieces field: the piece checks go up with it, or back to what the person chose. */
export function typeAtOnce({ draft, typing }: ForewatchForm, atOnce: string, connections: Connections): ForewatchForm {
  const now = typing ?? { atOnce: draft.check_ahead_inflight, checks: draft.stat_inflight, chosen: draft.stat_inflight };
  const raise = raiseOf(atOnce, now.chosen, connections);
  return { draft: withNumbers(draft, atOnce, raise ? String(raise.to) : now.chosen), typing: now };
}

/** A key in the piece checks field: it shows what is typed, and a notice is worked out again from it. */
export function typeChecks({ draft, typing }: ForewatchForm, checks: string): ForewatchForm {
  const usable = numberIn('stat_inflight', checks) !== undefined;
  return { draft: { ...draft, stat_inflight: checks }, typing: typing && usable ? { ...typing, chosen: checks } : typing };
}

/** The person left one of the two fields: that typing is over, unless it waits for an answer or can't be used. */
export function leaveNumbers(form: ForewatchForm, connections: Connections): ForewatchForm {
  const open = !form.draft.check_ahead || numberIn('check_ahead_inflight', form.draft.check_ahead_inflight) === undefined;
  return open || waiting(form, connections) ? form : { ...form, typing: null };
}

/** The switch. Off, a raise nobody agreed to is taken out of the field that stays; on again, it is asked again. */
export function switchForewatch(form: ForewatchForm, on: boolean, connections: Connections): ForewatchForm {
  const { typing } = form;
  const draft = { ...form.draft, check_ahead: on };
  if (on) return typing ? typeAtOnce({ draft, typing }, draft.check_ahead_inflight, connections) : { draft, typing };
  return { draft: typing && waiting(form, connections) ? { ...draft, stat_inflight: typing.chosen } : draft, typing };
}

/** What waits for an answer now; null when nothing does. */
export function forewatchNotice(form: ForewatchForm, connections: Connections): ForewatchNotice | null {
  const raise = waiting(form, connections);
  if (!raise || !form.typing || !connections) return null;
  const { draft, typing } = form;
  const shown = numberIn('stat_inflight', draft.stat_inflight);
  const was =
    shown === undefined || typing.checks === String(raise.to) ? '' : shown === raise.to ? ` It was ${typing.checks}.` : ` You typed ${shown}.`;
  const raised = shown === raise.to && typing.chosen !== String(raise.to);
  const wanted = Number(draft.check_ahead_inflight);
  if (raise.pieces < wanted) {
    const most = count(raise.pieces);
    return { text: `Your plan reaches ${most} at once at most, with ${CHECKS.label} at ${raise.to}.${was}`, keep: `Use ${most}`, raised };
  }
  return {
    text: `${count(wanted)} at once needs ${CHECKS.label} at ${raise.to}.${was}`,
    keep: `${raised ? 'Keep' : 'Use'} ${raise.to}`,
    raised,
  };
}

/** Keep (or Use): both numbers are settled in the form. */
export function keepRaise(form: ForewatchForm, connections: Connections): ForewatchForm {
  const raise = waiting(form, connections);
  return raise ? { draft: withNumbers(form.draft, String(raise.pieces), String(raise.to)), typing: null } : form;
}

/** Go back: both numbers are as they were before the typing. */
export function goBack({ draft, typing }: ForewatchForm): ForewatchForm {
  return typing ? { draft: withNumbers(draft, typing.atOnce, typing.checks), typing: null } : { draft, typing };
}

/** The form for newly loaded or saved settings. What waits out of sight, before and after, still waits. */
export function savedForm(before: ForewatchForm | null, settings: YamataTuningSettings): ForewatchForm {
  const draft = redraftYamataTuning(before?.draft ?? null, settings);
  const { stat_inflight: checks } = draft;
  const unseen = before?.typing && !before.draft.check_ahead && !draft.check_ahead;
  return { draft, typing: unseen ? { ...before.typing!, checks, chosen: checks } : null };
}

/** How many are really checked at once: `reached` when that is the number typed. Null when there is nothing to go by. */
export function forewatchReach(draft: YamataTuningDraft, connections: Connections): { pieces: string; sum: string; reached: boolean } | null {
  const wanted = numberIn('check_ahead_inflight', draft.check_ahead_inflight);
  const checks = numberIn('stat_inflight', draft.stat_inflight);
  if (!connections || !wanted || !checks) return null;
  const carried = connections * checks;
  return {
    pieces: count(Math.min(wanted, carried)),
    sum: `${count(connections)} of your connections × ${checks} ${checks === 1 ? 'check' : 'checks'}${connections === 1 ? '' : ' each'}`,
    reached: wanted <= carried,
  };
}

/** The calm line while nothing waits. */
export function forewatchLine(draft: YamataTuningDraft, connections: Connections): string {
  const reach = forewatchReach(draft, connections);
  return reach ? `Up to ${reach.pieces} at once: ${reach.sum}.` : '';
}
