/**
 * Distributor Tuning settings — defaults, effective merge, and validation.
 *
 * Mirrors every default, type, and range rule in `distributor/internal/settings/settings.go`
 * so invalid numbers are refused in plain English before they reach config.json or the Distributor.
 */

import type { DistributorSettings } from './schema.js';

export type EffectiveDistributorSettings = Required<DistributorSettings>;

export const DISTRIBUTOR_SETTINGS_DEFAULTS: Readonly<EffectiveDistributorSettings> = Object.freeze({
  kaiju_share_pct: 60,
  altmount_share_pct: 40,
  piece_inflight: 4,
  stat_inflight: 10,
  send_threshold: 300,
  gate_threshold: 750,
  slow_copy_sec: 4.5,
  gate_wait_sec: 2,
  retry_late_sec: 0.5,
  silent_provider_sec: 2,
  quiet_zone_ms: 120,
  check_ahead: true,
  big_hole_pieces: 5,
});

export const DISTRIBUTOR_SETTINGS_KEYS = Object.keys(
  DISTRIBUTOR_SETTINGS_DEFAULTS,
) as readonly (keyof EffectiveDistributorSettings)[];

const ALLOWED_KEYS = new Set<string>(DISTRIBUTOR_SETTINGS_KEYS);

const INTEGER_FIELDS: ReadonlySet<keyof EffectiveDistributorSettings> = new Set([
  'kaiju_share_pct',
  'altmount_share_pct',
  'piece_inflight',
  'stat_inflight',
  'send_threshold',
  'gate_threshold',
  'quiet_zone_ms',
  'big_hole_pieces',
]);

const FLOAT_FIELDS: ReadonlySet<keyof EffectiveDistributorSettings> = new Set([
  'slow_copy_sec',
  'gate_wait_sec',
  'retry_late_sec',
  'silent_provider_sec',
]);

const LABELS: Record<keyof EffectiveDistributorSettings, string> = {
  kaiju_share_pct: 'Codename: Kaiju connection share (%)',
  altmount_share_pct: 'AltMount connection share (%)',
  piece_inflight: 'Body requests per connection',
  stat_inflight: 'Stat requests per connection',
  send_threshold: 'Send threshold (pieces)',
  gate_threshold: 'Pieces to check before letting it out',
  slow_copy_sec: 'Slow copy timeout (seconds)',
  gate_wait_sec: 'Longest time to hold a release (seconds)',
  retry_late_sec: 'Late check retry (seconds)',
  silent_provider_sec: 'Silent provider timeout (seconds)',
  quiet_zone_ms: 'Quiet zone (ms)',
  check_ahead: 'Check ahead while playing',
  big_hole_pieces: 'Big hole threshold (pieces)',
};

/** Returns only the valid known override fields from a stored settings object. */
export function pickDistributorOverrides(stored?: DistributorSettings): DistributorSettings {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  const out: DistributorSettings = {};
  for (const key of DISTRIBUTOR_SETTINGS_KEYS) {
    const value = stored[key];
    if (value === undefined) continue;
    if (key === 'check_ahead') {
      if (typeof value === 'boolean') out.check_ahead = value;
    } else if (INTEGER_FIELDS.has(key)) {
      if (typeof value === 'number' && Number.isInteger(value)) (out as Record<string, unknown>)[key] = value;
    } else if (FLOAT_FIELDS.has(key)) {
      if (typeof value === 'number' && Number.isFinite(value)) (out as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}

/** Merges stored overrides onto the Distributor's defaults (same merge order as settings.go UnmarshalJSON). */
export function effectiveDistributorSettings(stored?: DistributorSettings): EffectiveDistributorSettings {
  return { ...DISTRIBUTOR_SETTINGS_DEFAULTS, ...pickDistributorOverrides(stored) };
}

function assertInRange(key: keyof EffectiveDistributorSettings, value: number, lo: number, hi: number, detail?: string): void {
  if (value < lo || value > hi) {
    const extra = detail ? ` (${detail})` : '';
    throw new Error(`${LABELS[key]} must be between ${lo} and ${hi}${extra}; got ${value}.`);
  }
}

/**
 * Validates incoming Distributor settings against the exact rules in `distributor/internal/settings/settings.go`.
 * Omitted fields keep their defaults; only values that differ from defaults are kept in `overrides`.
 */
export function parseDistributorSettings(input: unknown): {
  effective: EffectiveDistributorSettings;
  overrides: DistributorSettings;
} {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('The Yamata Reactor\'s settings must be a JSON object.');
  }

  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Unknown Yamata Reactor setting: ${key}.`);
    }
  }

  const effective: EffectiveDistributorSettings = { ...DISTRIBUTOR_SETTINGS_DEFAULTS };

  for (const key of DISTRIBUTOR_SETTINGS_KEYS) {
    const value = raw[key];
    if (value === undefined) continue;

    if (key === 'check_ahead') {
      if (typeof value !== 'boolean') {
        throw new Error(`${LABELS[key]} must be true or false.`);
      }
      effective.check_ahead = value;
    } else if (INTEGER_FIELDS.has(key)) {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new Error(`${LABELS[key]} must be a whole number.`);
      }
      (effective as Record<string, unknown>)[key] = value;
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${LABELS[key]} must be a number.`);
      }
      (effective as Record<string, unknown>)[key] = value;
    }
  }

  // Exact validation order and bounds from distributor/internal/settings/settings.go:Validate()
  assertInRange('kaiju_share_pct', effective.kaiju_share_pct, 1, 99);
  assertInRange(
    'altmount_share_pct',
    effective.altmount_share_pct,
    1,
    100 - effective.kaiju_share_pct,
    'Codename: Kaiju and AltMount shares together cannot exceed 100%',
  );
  assertInRange('piece_inflight', effective.piece_inflight, 1, 20);
  assertInRange('stat_inflight', effective.stat_inflight, 1, 100);
  assertInRange('gate_threshold', effective.gate_threshold, 300, 2000);
  assertInRange(
    'send_threshold',
    effective.send_threshold,
    100,
    effective.gate_threshold,
    'cannot exceed the gate threshold',
  );
  assertInRange('slow_copy_sec', effective.slow_copy_sec, 1, 10);
  assertInRange('gate_wait_sec', effective.gate_wait_sec, 1, 10);
  assertInRange('retry_late_sec', effective.retry_late_sec, 0.1, 10);
  assertInRange('silent_provider_sec', effective.silent_provider_sec, 0.2, 30);
  assertInRange('quiet_zone_ms', effective.quiet_zone_ms, 0, 500);
  assertInRange('big_hole_pieces', effective.big_hole_pieces, 1, 100);

  const overrides: DistributorSettings = {};
  for (const key of DISTRIBUTOR_SETTINGS_KEYS) {
    if (effective[key] !== DISTRIBUTOR_SETTINGS_DEFAULTS[key]) {
      (overrides as Record<string, unknown>)[key] = effective[key];
    }
  }

  return { effective, overrides };
}
