// Pure view-model, field definitions, validation, and text rules for the Yamata Reactor
// rail and tuning controls on the Usenet page. Kept free of React and path aliases so
// both the settings app and Node unit tests import it directly.

import { parseNumbers, type NumericFieldSpec } from './tuningFields.ts';

export type EngineBackendId = 'kaiju';

export interface YamataReactorHealthView {
  configured: boolean;
  open: number;
  busy?: number;
  plan?: number;
  /** How many of the plan's connections playback may use. Left out by a Reactor that does not say. */
  playback?: number;
  playing?: number;
  copies?: number;
  loginError?: string;
}

export interface UsenetEngineStatus {
  ok: boolean;
  state: string;
  detail?: string;
  backend?: EngineBackendId;
  reactor?: YamataReactorHealthView;
}

export interface YamataTuningSettings {
  piece_inflight: number;
  stat_inflight: number;
  check_ahead_inflight: number;
  gate_threshold: number;
  slow_copy_sec: number;
  retry_late_sec: number;
  check_ahead: boolean;
  big_hole_pieces: number;
}

export type YamataTuningNumericKey = Exclude<keyof YamataTuningSettings, 'check_ahead'>;
export type YamataTuningDraft = Record<YamataTuningNumericKey, string> & { check_ahead: boolean };
export type YamataTuningFieldErrors = Partial<Record<YamataTuningNumericKey, string>>;

export interface YamataTuningState {
  settings: YamataTuningSettings;
  defaults: YamataTuningSettings;
  overrides: Partial<YamataTuningSettings>;
  /** The saved numbers the form does not show, as they came: a save leaves them, an Undo brings them back. */
  unshown: Record<string, unknown>;
  warning?: string;
}

export type YamataNumericFieldSpec = NumericFieldSpec<YamataTuningNumericKey, YamataTuningSettings>;

export interface YamataTuningGroupSpec {
  id: string;
  title: string;
  note?: string;
  /** The group's switch. While it is off, the fields it `hides` are neither shown nor saved. */
  onOff?: { key: 'check_ahead'; label: string; note: string; hides: readonly YamataTuningNumericKey[] };
  fields: readonly YamataNumericFieldSpec[];
}

export interface YamataReactorMetric {
  label: string;
  value: string;
}

export interface YamataReactorRailView {
  tone: 'ok' | 'warn' | 'danger' | 'off' | 'checking';
  state: string;
  summary: string;
  metrics: YamataReactorMetric[];
  canRetry: boolean;
}

/**
 * Saved numbers kept out of the Yamata Reactor tuning form: it checks them and does not use them (CONTRACT.md).
 */
export const HIDDEN_YAMATA_TUNING_KEYS = [
  'gate_wait_sec',
  'silent_provider_sec',
] as const;

export const YAMATA_TUNING_DEFAULTS: Readonly<YamataTuningSettings> = Object.freeze({
  piece_inflight: 4,
  stat_inflight: 10,
  check_ahead_inflight: 500,
  gate_threshold: 300,
  slow_copy_sec: 4.5,
  retry_late_sec: 0.5,
  check_ahead: true,
  big_hole_pieces: 5,
});

/** A number as the page writes it: 1,000. */
export const count = (n: number) => n.toLocaleString('en-US');

export const YAMATA_TUNING_GROUPS: readonly YamataTuningGroupSpec[] = [
  {
    id: 'connections',
    title: 'Shared pool requests',
    fields: [
      {
        key: 'piece_inflight',
        label: 'Piece downloads per connection',
        hint: (d) =>
          `Default: ${d.piece_inflight} (1–20). Pieces asked for at a time on each connection. Higher improves speed on fast providers; lower reduces stalls on stricter providers.`,
        integer: true,
        min: 1,
        max: 20,
        step: 1,
      },
    ],
  },
  {
    id: 'forewatch',
    title: 'Forewatch',
    onOff: {
      key: 'check_ahead',
      label: 'Forewatch',
      note: "Ambush gets a film ready. Forewatch then checks the rest of it in the background, so it doesn't stop halfway. It goes on while you watch.",
      hides: ['check_ahead_inflight', 'big_hole_pieces'],
    },
    fields: [
      {
        key: 'check_ahead_inflight',
        label: 'Pieces to check at once before you press play',
        hint: (d) =>
          `Default: ${count(d.check_ahead_inflight)} (4–1,000). Every piece gets checked either way; a higher number is done sooner. Once you press play it drops to 4, so your film goes first.`,
        integer: true,
        min: 4,
        max: 1000,
        step: 1,
      },
      {
        key: 'stat_inflight',
        label: 'Piece checks per connection',
        hint: (d) =>
          `Default: ${d.stat_inflight} (1–100). Checks whether a piece is there, asked at a time on each connection. Higher checks a release sooner on distant providers; lower is gentler on stricter providers. The Egress check uses it too.`,
        integer: true,
        min: 1,
        max: 100,
        step: 1,
      },
      {
        key: 'big_hole_pieces',
        label: 'Big hole threshold (pieces)',
        hint: (d) =>
          `Default: ${d.big_hole_pieces} (1–100). This many missing pieces in a row count as a big hole. Higher lets larger gaps pass; lower gives up on a copy sooner.`,
        integer: true,
        min: 1,
        max: 100,
        step: 1,
      },
    ],
  },
  {
    id: 'egress',
    title: 'Egress',
    note: "Every release waits here until enough of its pieces check out. Then it's let out to play.",
    fields: [
      {
        key: 'gate_threshold',
        label: 'Pieces to check before letting it out',
        hint: (d) =>
          `Default: ${d.gate_threshold} (300–2000). Verified pieces needed before it is let out to play. Higher catches more incomplete copies before playback; lower lets playback start sooner.`,
        integer: true,
        min: 300,
        max: 2000,
        step: 1,
      },
    ],
  },
  {
    id: 'timeouts',
    title: 'Timeouts and pacing',
    fields: [
      {
        key: 'slow_copy_sec',
        label: 'Slow copy timeout (seconds)',
        hint: (d) =>
          `Default: ${d.slow_copy_sec} (1–10). Time a copy gets to pass its whole check while you wait, before it gives way to the next one. Higher waits longer for slow providers; lower moves on sooner.`,
        integer: false,
        min: 1,
        max: 10,
        step: 0.1,
      },
      {
        key: 'retry_late_sec',
        label: 'Late check retry (seconds)',
        hint: (d) =>
          `Default: ${d.retry_late_sec} (0.1–10). Wait before asking another connection for a slow piece check. Higher avoids extra retries on high-latency links; lower recovers from a slow connection faster.`,
        integer: false,
        min: 0.1,
        max: 10,
        step: 0.1,
      },
    ],
  },
];

export const ALL_YAMATA_NUMERIC_FIELDS: readonly YamataNumericFieldSpec[] = YAMATA_TUNING_GROUPS.flatMap(
  (group) => group.fields,
);

export function isYamataReactorBackend(status: UsenetEngineStatus | null): boolean {
  return status?.backend === 'kaiju';
}

/** Said when an answer about the engine does not name it: a failed look. */
export const NO_BACKEND_NAMED = 'Codename: Kaiju did not say what streams the videos.';

/** Ensures internal wording never leaks into Yamata Reactor user-facing copy. */
export function sanitizeUserFacingReactorText(text: string): string {
  return text
    .replace(/\bDistributor\b/gi, 'Yamata Reactor')
    .replace(/\bNNTP\b/gi, 'Usenet');
}

export function pickYamataTuning(raw?: Partial<Record<string, unknown>> | null): YamataTuningSettings {
  const num = (key: YamataTuningNumericKey): number => {
    const val = raw?.[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : YAMATA_TUNING_DEFAULTS[key];
  };
  return {
    piece_inflight: num('piece_inflight'),
    stat_inflight: num('stat_inflight'),
    check_ahead_inflight: num('check_ahead_inflight'),
    gate_threshold: num('gate_threshold'),
    slow_copy_sec: num('slow_copy_sec'),
    retry_late_sec: num('retry_late_sec'),
    check_ahead: typeof raw?.check_ahead === 'boolean' ? raw.check_ahead : YAMATA_TUNING_DEFAULTS.check_ahead,
    big_hole_pieces: num('big_hole_pieces'),
  };
}

export function pickYamataOverrides(raw?: Partial<Record<string, unknown>> | null): Partial<YamataTuningSettings> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Partial<YamataTuningSettings> = {};
  for (const field of ALL_YAMATA_NUMERIC_FIELDS) {
    const val = raw[field.key];
    if (typeof val === 'number' && Number.isFinite(val)) out[field.key] = val;
  }
  if (typeof raw.check_ahead === 'boolean') out.check_ahead = raw.check_ahead;
  return out;
}

export interface TuningReply {
  settings?: Partial<Record<string, unknown>>;
  defaults?: Partial<Record<string, unknown>>;
  overrides?: Partial<Record<string, unknown>>;
  warning?: string;
  error?: string;
  message?: string;
}

export function parseTuningReply(body: TuningReply): YamataTuningState {
  const hidden: readonly string[] = HIDDEN_YAMATA_TUNING_KEYS;
  return {
    settings: pickYamataTuning(body.settings),
    defaults: pickYamataTuning(body.defaults),
    overrides: pickYamataOverrides(body.overrides),
    unshown: Object.fromEntries(Object.entries(body.overrides ?? {}).filter(([key]) => hidden.includes(key))),
    warning: body.warning ? sanitizeUserFacingReactorText(body.warning) : undefined,
  };
}

/** What an Undo of a reset saves again: the form's numbers and the ones it does not show. */
export function settingsToRestore(state: YamataTuningState): Record<string, unknown> {
  return { ...state.unshown, ...state.settings };
}

export function toYamataTuningDraft(settings: Partial<YamataTuningSettings>): YamataTuningDraft {
  const merged = pickYamataTuning(settings);
  return {
    piece_inflight: String(merged.piece_inflight),
    stat_inflight: String(merged.stat_inflight),
    check_ahead_inflight: String(merged.check_ahead_inflight),
    gate_threshold: String(merged.gate_threshold),
    slow_copy_sec: String(merged.slow_copy_sec),
    retry_late_sec: String(merged.retry_late_sec),
    check_ahead: merged.check_ahead,
    big_hole_pieces: String(merged.big_hole_pieces),
  };
}

/** A group's fields that the form shows now. */
export const fieldsShown = ({ onOff, fields }: YamataTuningGroupSpec, draft: YamataTuningDraft) =>
  !onOff || draft[onOff.key] ? fields : fields.filter((field) => !onOff.hides.includes(field.key));

const shownFields = (draft: YamataTuningDraft) => YAMATA_TUNING_GROUPS.flatMap((group) => fieldsShown(group, draft));

/** The form's fields for newly saved settings. A number out of sight, before and after, stays as it was typed. */
export function redraftYamataTuning(before: YamataTuningDraft | null, settings: YamataTuningSettings): YamataTuningDraft {
  const after = toYamataTuningDraft(settings);
  if (!before) return after;
  const seen = new Set([...shownFields(before), ...shownFields(after)].map((field) => field.key));
  for (const { key } of ALL_YAMATA_NUMERIC_FIELDS) if (!seen.has(key)) after[key] = before[key];
  return after;
}

/** What a save sends: the numbers shown, and the switch. One out of sight is left out, so what is saved stays. */
export function validateYamataTuningDraft(draft: YamataTuningDraft): {
  parsed?: Partial<YamataTuningSettings>;
  errors: YamataTuningFieldErrors;
} {
  const { numbers, errors } = parseNumbers(shownFields(draft), draft);

  if (Object.keys(errors).length > 0) return { errors };

  return { errors, parsed: { ...numbers, check_ahead: draft.check_ahead } };
}

/**
 * How many connections playback has, as the Reactor says it; the page never works it out. Undefined while the look is
 * under way; null when it does not say (an older Reactor, or none running), and when it says the 50 it gives while no
 * provider can be asked: there is none, or the plan is smaller.
 */
export function playbackConnections(engine: UsenetEngineStatus | null): number | null | undefined {
  if (engine === null) return undefined;
  const { configured, playback, plan } = engine.reactor ?? {};
  return configured && playback && playback <= (plan ?? 0) ? playback : null;
}

function reactorMetricsOf(reactor?: YamataReactorHealthView): YamataReactorMetric[] {
  if (!reactor) return [];
  const metrics: YamataReactorMetric[] = [];
  if (typeof reactor.plan === 'number') {
    const busyPart = typeof reactor.busy === 'number' && reactor.busy > 0 ? ` (${reactor.busy} busy)` : '';
    metrics.push({ label: 'Connections', value: `${reactor.open} / ${reactor.plan}${busyPart}` });
  } else if (typeof reactor.open === 'number') {
    metrics.push({ label: 'Connections', value: String(reactor.open) });
  }
  if (typeof reactor.playing === 'number' && reactor.playing > 0) {
    metrics.push({ label: 'Playing', value: String(reactor.playing) });
  }
  return metrics;
}

export function deriveYamataReactorRailView({ engine }: { engine: UsenetEngineStatus | null }): YamataReactorRailView {
  if (engine === null) {
    return {
      tone: 'checking',
      state: 'Checking Yamata Reactor…',
      summary: '',
      metrics: [],
      canRetry: false,
    };
  }

  if (!isYamataReactorBackend(engine)) {
    return {
      tone: 'danger',
      state: 'Status unavailable',
      summary: sanitizeUserFacingReactorText(engine.detail || NO_BACKEND_NAMED),
      metrics: [],
      canRetry: true,
    };
  }

  const metrics = reactorMetricsOf(engine.reactor);
  if (!engine.ok) {
    return {
      tone: 'danger',
      state: sanitizeUserFacingReactorText(engine.state || 'Not answering'),
      summary: sanitizeUserFacingReactorText(
        engine.detail || 'Codename: Kaiju could not reach the Yamata Reactor. Check that it is running, then check again.',
      ),
      metrics,
      canRetry: true,
    };
  }
  if (engine.reactor?.loginError) {
    return {
      tone: 'warn',
      state: 'Connected in part',
      summary: sanitizeUserFacingReactorText(engine.reactor.loginError),
      metrics,
      canRetry: true,
    };
  }
  return {
    tone: 'ok',
    state: sanitizeUserFacingReactorText(engine.state || 'Running, built in'),
    summary: 'Codename: Kaiju runs the Yamata Reactor and gives it your provider; there is nothing to manage.',
    metrics,
    canRetry: false,
  };
}
