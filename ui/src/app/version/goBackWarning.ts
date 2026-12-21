/**
 * Rollback login warning: Versions before 0.5.0 allowed running with no login, and Go back restores
 * the settings copy from before the update, so going back to an older Version can reopen settings without a sign-in.
 */

const NUMBER = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-test\.(\d{1,9}))?$/;
const LOGIN_REQUIRED_FROM = [0, 5, 0, Infinity] as const;

/** Plain-English warning shown when Go back targets a Version before 0.5.0. */
export const NO_LOGIN_GO_BACK_WARNING =
  'Versions before 0.5.0 did not require a login: going back can reopen your settings with no sign-in.';

/** A Version's number in its parts, a Test Version's below its Version's; null when it is not one. */
function versionParts(version: unknown): readonly [number, number, number, number] | null {
  const m = typeof version === 'string' ? NUMBER.exec(version) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? Infinity : Number(m[4])] : null;
}

/** Whether `version` is a valid Version number strictly older than 0.5.0 (before login became mandatory). */
export function isBeforeMandatoryLogin(version: unknown): boolean {
  const p = versionParts(version);
  if (!p) return false;
  const at = p.findIndex((n, i) => n !== LOGIN_REQUIRED_FROM[i]);
  return at >= 0 && p[at] < LOGIN_REQUIRED_FROM[at];
}

/** The no-login warning sentence when `before` is older than 0.5.0, else null. */
export function goBackNoLoginWarning(before: unknown): string | null {
  return isBeforeMandatoryLogin(before) ? NO_LOGIN_GO_BACK_WARNING : null;
}

/** What Go back loses, for the confirmation dialog while a video plays. */
export function goBackLoses(running: string, before: unknown, extra?: string | null): string {
  return [`Settings changed since the update to ${running} are lost.`, extra, goBackNoLoginWarning(before)]
    .filter(Boolean)
    .join(' ');
}
