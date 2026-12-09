/**
 * The tuning numbers: the env-only values that change how Codename: Kaiju plays. They live in
 * this one list and work only with the dev switch on (`devDiagnostics`: on in development, off in a Version). With
 * it off each gives its default, and one startup line names those set and ignored. DEVELOPING.md explains each.
 *
 * The user settings env can set (SEARCH_TIMEOUT, the proxy, the health-check provider, AltMount's address,
 * CODENAME_KAIJU_USER_AGENT) are not tuning numbers and are not here.
 */
import { devSwitchOn } from '../utils/stepTiming.js';

export const TUNING_NUMBERS = [
  // The Backend prepare wait times: films, episodes, season packs.
  'PLAY_MOVIES_TIMEOUT', 'PLAY_TV_TIMEOUT', 'PLAY_SEASON_PACK_TIMEOUT',
  // The Sources the Play-time check checks at once.
  'PLAY_CANDIDATE_COUNT',
  // When the Play entry begins: the env override (the saved setting still applies).
  'PLAY_WHEN_TO_RESOLVE',
  // The AltMount prepare cap.
  'ALTMOUNT_PREPARE_TIMEOUT',
  // The 25 s switch to the next Source.
  'PLAY_FIRST_SOURCE_SWITCH_MS',
  // The reconnect limit of a play (STREAM_MAX_RECONNECTS works too) and its self-redirect limit.
  'PLAY_STREAM_MAX_RECONNECTS', 'STREAM_MAX_RECONNECTS', 'PLAY_MAX_SELF_REDIRECTS',
] as const;

export type TuningNumber = typeof TUNING_NUMBERS[number];

const isSet = (name: string): boolean => process.env[name] !== undefined && process.env[name] !== '';

/** A tuning number's env value when it is set and the dev switch is on; otherwise undefined, and its caller's default
 *  applies. */
export function tuningEnv(name: TuningNumber): string | undefined {
  return devSwitchOn() && isSet(name) ? process.env[name] : undefined;
}

/** A tuning number as an integer (parseInt) when it is set, the dev switch is on and it is at least `min`; otherwise
 *  `fallback`, its default. Each caller keeps its own range on top (accessors.ts clamps). */
export function tuningInt(name: TuningNumber, fallback: number, min = -Infinity): number {
  const raw = tuningEnv(name);
  const n = raw === undefined ? NaN : parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/** The startup line (config/index.ts): the tuning numbers set, named as ignored with the dev switch off and as active
 *  with it on; no line when none is set. */
export function logTuningNumbers(): void {
  const set = TUNING_NUMBERS.filter(isSet);
  if (set.length === 0) return;
  if (devSwitchOn()) {
    console.log(`⚙️  Tuning numbers active (the dev switch is on): ${set.join(', ')}`);
  } else {
    console.warn(`⚠️  Tuning numbers set but ignored, since the dev switch is off: ${set.join(', ')}. They work only in a development copy (DEVELOPING.md).`);
  }
}
